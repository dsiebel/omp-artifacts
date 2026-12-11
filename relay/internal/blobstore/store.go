package blobstore

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	ErrNotFound      = errors.New("blob not found")
	ErrQuota         = errors.New("relay storage quota exceeded")
	ErrInvalid       = errors.New("invalid blob id")
	ErrCollision     = errors.New("storage id collision")
	ErrUnauthorized  = errors.New("artifact authorization failed")
	ErrInvalidCursor = errors.New("invalid artifact-list cursor")
	ErrLastVersion   = errors.New("cannot delete the only artifact version")
	idPattern        = regexp.MustCompile(`^[A-Za-z0-9_-]{10,64}$`)
)

// trashSuffix marks a version blob that is being retired. The blob keeps its
// data until its manifest entry is gone, so a crash mid-delete is recoverable.
const trashSuffix = ".deleted"

type Config struct {
	Root        string
	MaxBytes    int64
	MaxObjects  int64
	MaxVersions int64
	ShareTTL    time.Duration
	ArtifactTTL time.Duration
}

type ArtifactVersion struct {
	Version   int       `json:"version"`
	Title     string    `json:"title"`
	Kind      string    `json:"kind"`
	Bytes     int64     `json:"bytes"`
	CreatedAt time.Time `json:"createdAt"`
	Note      string    `json:"note,omitempty"`
}

type ArtifactManifest struct {
	Schema    int               `json:"schema"`
	ID        string            `json:"id"`
	Title     string            `json:"title"`
	Kind      string            `json:"kind"`
	CreatedAt time.Time         `json:"createdAt"`
	UpdatedAt time.Time         `json:"updatedAt"`
	Versions  []ArtifactVersion `json:"versions"`
}

type Store struct {
	root        string
	maxBytes    int64
	maxObjects  int64
	maxVersions int64
	shareTTL    time.Duration
	artifactTTL time.Duration
	usedBytes   int64
	objectCount int64
	artifactIDs map[string]struct{}
	mu          sync.Mutex
}

// Stats is a snapshot of aggregate storage usage and configured limits.
type Stats struct {
	UsedBytes   int64 `json:"usedBytes"`
	MaxBytes    int64 `json:"maxBytes"`
	ObjectCount int64 `json:"objectCount"`
	MaxObjects  int64 `json:"maxObjects"`
}

func New(config Config) (*Store, error) {
	if config.MaxBytes <= 0 || config.MaxObjects <= 0 {
		return nil, errors.New("storage limits must be positive")
	}
	if config.MaxVersions < 0 || config.ShareTTL < 0 || config.ArtifactTTL < 0 {
		return nil, errors.New("retention settings cannot be negative")
	}
	root, err := filepath.Abs(config.Root)
	if err != nil {
		return nil, fmt.Errorf("resolve storage root: %w", err)
	}
	if err := ensurePrivateDirectory(root); err != nil {
		return nil, fmt.Errorf("secure storage root: %w", err)
	}
	for _, ns := range []string{"share", "artifacts"} {
		if err := ensurePrivateDirectory(filepath.Join(root, ns)); err != nil {
			return nil, fmt.Errorf("secure %s store: %w", ns, err)
		}
	}
	store := &Store{
		root:        root,
		maxBytes:    config.MaxBytes,
		maxObjects:  config.MaxObjects,
		maxVersions: config.MaxVersions,
		shareTTL:    config.ShareTTL,
		artifactTTL: config.ArtifactTTL,
		artifactIDs: make(map[string]struct{}),
	}
	if err := store.rebuildArtifactIndex(); err != nil {
		return nil, err
	}
	if err := store.recount(); err != nil {
		return nil, err
	}
	if store.usedBytes > config.MaxBytes || store.objectCount > config.MaxObjects {
		return nil, errors.New("existing relay blobs exceed configured storage limits")
	}
	return store, nil
}

func ensurePrivateDirectory(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("storage path must be a real directory, not a file or symlink")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return errors.New("storage directory permissions must be owner-only (0700)")
	}
	return nil
}

func (s *Store) Root() string { return s.root }

// Stats returns the current aggregate usage without walking the disk.
func (s *Store) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Stats{
		UsedBytes:   s.usedBytes,
		MaxBytes:    s.maxBytes,
		ObjectCount: s.objectCount,
		MaxObjects:  s.maxObjects,
	}
}

func (s *Store) PutShare(data []byte) (string, error) {
	for range 3 {
		id, err := newID()
		if err != nil {
			return "", err
		}
		if err := s.putBlob("share", id, data); err == nil {
			return id, nil
		} else if !errors.Is(err, ErrCollision) {
			return "", err
		}
	}
	return "", errors.New("could not allocate unique share id")
}

func (s *Store) OpenShare(id string) (*os.File, fs.FileInfo, error) {
	if !validID(id) {
		return nil, nil, ErrInvalid
	}
	return s.openBlob("share", id)
}

func (s *Store) CreateArtifact(title, kind, note string, data, writeToken []byte) (ArtifactManifest, error) {
	id, err := newID()
	if err != nil {
		return ArtifactManifest{}, err
	}
	return s.writeArtifactVersion(id, title, kind, note, data, writeToken, true)
}

func (s *Store) VerifyArtifactWriteToken(id string, writeToken []byte) error {
	if !validID(id) {
		return ErrInvalid
	}
	if _, err := s.GetArtifact(id); err != nil {
		return err
	}
	return s.verifyArtifactWriteToken(id, writeToken)
}

func (s *Store) verifyArtifactWriteToken(id string, writeToken []byte) error {
	if len(writeToken) != 16 {
		return ErrUnauthorized
	}
	storedHash, err := os.ReadFile(filepath.Join(s.root, "artifacts", id, "write-token.sha256"))
	if err != nil || len(storedHash) != sha256.Size {
		return ErrUnauthorized
	}
	providedHash := sha256.Sum256(writeToken)
	if subtle.ConstantTimeCompare(storedHash, providedHash[:]) != 1 {
		return ErrUnauthorized
	}
	return nil
}

func (s *Store) AddArtifactVersion(id, title, kind, note string, data, writeToken []byte) (ArtifactManifest, error) {
	if !validID(id) {
		return ArtifactManifest{}, ErrInvalid
	}
	return s.writeArtifactVersion(id, title, kind, note, data, writeToken, false)
}

func (s *Store) writeArtifactVersion(id, title, kind, note string, data, writeToken []byte, create bool) (ArtifactManifest, error) {
	if len(writeToken) != 16 {
		return ArtifactManifest{}, ErrUnauthorized
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkCapacity(int64(len(data))); err != nil {
		return ArtifactManifest{}, err
	}
	dir := filepath.Join(s.root, "artifacts", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ArtifactManifest{}, fmt.Errorf("create artifact directory: %w", err)
	}
	manifestPath := filepath.Join(dir, "manifest.json")
	tokenPath := filepath.Join(dir, "write-token.sha256")
	var manifest ArtifactManifest
	if create {
		for _, path := range []string{manifestPath, tokenPath} {
			if _, err := os.Lstat(path); err == nil {
				return ArtifactManifest{}, ErrCollision
			} else if !errors.Is(err, os.ErrNotExist) {
				return ArtifactManifest{}, fmt.Errorf("check artifact metadata path: %w", err)
			}
		}
		now := time.Now().UTC()
		manifest = ArtifactManifest{Schema: 1, ID: id, Title: title, Kind: kind, CreatedAt: now, UpdatedAt: now}
	} else {
		file, err := os.ReadFile(manifestPath)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return ArtifactManifest{}, ErrNotFound
			}
			return ArtifactManifest{}, fmt.Errorf("read artifact manifest: %w", err)
		}
		if err := json.Unmarshal(file, &manifest); err != nil || manifest.Schema != 1 || manifest.ID != id {
			return ArtifactManifest{}, errors.New("artifact manifest is corrupt")
		}
		if err := s.verifyArtifactWriteToken(id, writeToken); err != nil {
			return ArtifactManifest{}, err
		}
	}

	version := 1
	for _, entry := range manifest.Versions {
		if entry.Version >= version {
			version = entry.Version + 1
		}
	}
	blobName := fmt.Sprintf("v%d.blob", version)
	blobPath := filepath.Join(dir, blobName)
	if _, err := os.Lstat(blobPath); err == nil {
		return ArtifactManifest{}, ErrCollision
	} else if !errors.Is(err, os.ErrNotExist) {
		return ArtifactManifest{}, fmt.Errorf("check artifact version path: %w", err)
	}
	if create {
		writeHash := sha256.Sum256(writeToken)
		if err := writeAtomic(tokenPath, writeHash[:]); err != nil {
			return ArtifactManifest{}, fmt.Errorf("write artifact write-token hash: %w", err)
		}
	}
	if err := writeAtomic(blobPath, data); err != nil {
		if create {
			_ = os.Remove(tokenPath)
		}
		return ArtifactManifest{}, fmt.Errorf("write artifact version: %w", err)
	}
	now := time.Now().UTC()
	entry := ArtifactVersion{Version: version, Title: title, Kind: kind, Bytes: int64(len(data)), CreatedAt: now, Note: note}
	manifest.Versions = append(manifest.Versions, entry)
	manifest.Title, manifest.Kind, manifest.UpdatedAt = title, kind, now
	if err := writeManifest(dir, manifest); err != nil {
		_ = os.Remove(blobPath)
		if create {
			_ = os.Remove(tokenPath)
		}
		return ArtifactManifest{}, fmt.Errorf("publish artifact manifest: %w", err)
	}
	s.usedBytes += int64(len(data))
	s.objectCount++
	if create {
		s.artifactIDs[id] = struct{}{}
	}
	if s.maxVersions > 0 && int64(len(manifest.Versions)) > s.maxVersions {
		drop := make(map[int]struct{})
		for _, old := range manifest.Versions[:len(manifest.Versions)-int(s.maxVersions)] {
			drop[old.Version] = struct{}{}
		}
		// Retention is best effort after a successful publish; the next append
		// retries if this pass fails.
		if pruned, err := s.removeVersionsLocked(manifest, drop); err == nil {
			manifest = pruned
		}
	}
	return manifest, nil
}

// DeleteShare removes one stored share. Share ids are unguessable capability
// tokens, so the HTTP layer exposes this without a separate authorization token.
func (s *Store) DeleteShare(id string) error {
	if !validID(id) {
		return ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	path := filepath.Join(s.root, "share", id+".blob")
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	if !info.Mode().IsRegular() {
		return ErrNotFound
	}
	if err := os.Remove(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	s.usedBytes -= info.Size()
	s.objectCount--
	return nil
}

func (s *Store) DeleteArtifact(id string, writeToken []byte) error {
	if !validID(id) {
		return ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := os.Stat(filepath.Join(s.root, "artifacts", id)); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return err
	}
	if err := s.verifyArtifactWriteToken(id, writeToken); err != nil {
		return err
	}
	return s.removeArtifactLocked(id)
}

func (s *Store) DeleteArtifactVersion(id string, version int, writeToken []byte) (ArtifactManifest, error) {
	if !validID(id) || version < 1 {
		return ArtifactManifest{}, ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	manifest, err := s.GetArtifact(id)
	if err != nil {
		return ArtifactManifest{}, err
	}
	if err := s.verifyArtifactWriteToken(id, writeToken); err != nil {
		return ArtifactManifest{}, err
	}
	found := false
	for _, entry := range manifest.Versions {
		if entry.Version == version {
			found = true
			break
		}
	}
	if !found {
		return ArtifactManifest{}, ErrNotFound
	}
	if len(manifest.Versions) == 1 {
		return ArtifactManifest{}, ErrLastVersion
	}
	return s.removeVersionsLocked(manifest, map[int]struct{}{version: {}})
}

// removeVersionsLocked retires version blobs and rewrites the manifest once.
// Callers must hold s.mu.
func (s *Store) removeVersionsLocked(manifest ArtifactManifest, drop map[int]struct{}) (ArtifactManifest, error) {
	dir := filepath.Join(s.root, "artifacts", manifest.ID)
	type movedBlob struct {
		trash string
		blob  string
		bytes int64
	}
	var renamed []movedBlob
	restore := func() {
		for _, moved := range renamed {
			_ = os.Rename(moved.trash, moved.blob)
		}
	}
	for version := range drop {
		blobPath := filepath.Join(dir, fmt.Sprintf("v%d.blob", version))
		info, err := os.Stat(blobPath)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			restore()
			return manifest, err
		}
		trashPath := blobPath + trashSuffix
		if err := os.Rename(blobPath, trashPath); err != nil {
			restore()
			return manifest, err
		}
		renamed = append(renamed, movedBlob{trash: trashPath, blob: blobPath, bytes: info.Size()})
	}
	kept := make([]ArtifactVersion, 0, len(manifest.Versions))
	for _, entry := range manifest.Versions {
		if _, drop := drop[entry.Version]; !drop {
			kept = append(kept, entry)
		}
	}
	manifest.Versions = kept
	manifest.UpdatedAt = time.Now().UTC()
	if err := writeManifest(dir, manifest); err != nil {
		restore()
		return manifest, err
	}
	for _, moved := range renamed {
		_ = os.Remove(moved.trash)
		s.usedBytes -= moved.bytes
		s.objectCount--
	}
	return manifest, nil
}

func (s *Store) removeArtifactLocked(id string) error {
	dir := filepath.Join(s.root, "artifacts", id)
	var bytes int64
	var objects int64
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".blob") {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			bytes += info.Size()
			objects++
		}
		return nil
	})
	if err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	s.usedBytes -= bytes
	s.objectCount -= objects
	delete(s.artifactIDs, id)
	return nil
}

type SweepResult struct {
	Shares    int   `json:"shares"`
	Artifacts int   `json:"artifacts"`
	Bytes     int64 `json:"bytes"`
}

// SweepExpired deletes shares older than ShareTTL and artifacts whose last
// update is older than ArtifactTTL. It is a no-op for disabled TTLs.
func (s *Store) SweepExpired(now time.Time) (SweepResult, error) {
	var result SweepResult
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shareTTL > 0 {
		entries, err := os.ReadDir(filepath.Join(s.root, "share"))
		if err != nil {
			return result, err
		}
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".blob") {
				continue
			}
			info, err := entry.Info()
			if err != nil {
				continue
			}
			if now.Sub(info.ModTime()) < s.shareTTL {
				continue
			}
			if err := os.Remove(filepath.Join(s.root, "share", entry.Name())); err != nil {
				continue
			}
			s.usedBytes -= info.Size()
			s.objectCount--
			result.Shares++
			result.Bytes += info.Size()
		}
	}
	if s.artifactTTL > 0 {
		for id := range s.artifactIDs {
			manifest, err := s.GetArtifact(id)
			if err != nil {
				continue
			}
			if now.Sub(manifest.UpdatedAt) < s.artifactTTL {
				continue
			}
			before := s.usedBytes
			if err := s.removeArtifactLocked(id); err != nil {
				continue
			}
			result.Artifacts++
			result.Bytes += before - s.usedBytes
		}
	}
	return result, nil
}

func writeManifest(dir string, manifest ArtifactManifest) error {
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeAtomic(filepath.Join(dir, "manifest.json"), encoded)
}

func (s *Store) GetArtifact(id string) (ArtifactManifest, error) {
	if !validID(id) {
		return ArtifactManifest{}, ErrInvalid
	}
	path := filepath.Join(s.root, "artifacts", id, "manifest.json")
	encoded, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ArtifactManifest{}, ErrNotFound
		}
		return ArtifactManifest{}, fmt.Errorf("read artifact manifest: %w", err)
	}
	var manifest ArtifactManifest
	if err := json.Unmarshal(encoded, &manifest); err != nil || manifest.Schema != 1 || manifest.ID != id || len(manifest.Versions) == 0 {
		return ArtifactManifest{}, errors.New("artifact manifest is corrupt")
	}
	return manifest, nil
}

func (s *Store) ListArtifacts(limit int, cursor string) ([]ArtifactManifest, string, error) {
	if limit == 0 {
		limit = 100
	}
	if limit < 1 || limit > 500 {
		return nil, "", ErrInvalidCursor
	}
	var cursorTime int64
	var cursorID string
	if cursor != "" {
		decoded, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil {
			return nil, "", ErrInvalidCursor
		}
		timePart, idPart, ok := strings.Cut(string(decoded), "|")
		if !ok || !validID(idPart) {
			return nil, "", ErrInvalidCursor
		}
		cursorTime, err = strconv.ParseInt(timePart, 10, 64)
		if err != nil {
			return nil, "", ErrInvalidCursor
		}
		cursorID = idPart
	}

	s.mu.Lock()
	ids := make([]string, 0, len(s.artifactIDs))
	for id := range s.artifactIDs {
		ids = append(ids, id)
	}
	s.mu.Unlock()
	manifests := make([]ArtifactManifest, 0, len(ids))
	for _, id := range ids {
		manifest, err := s.GetArtifact(id)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, "", err
		}
		manifests = append(manifests, manifest)
	}
	sort.Slice(manifests, func(i, j int) bool {
		if manifests[i].UpdatedAt.Equal(manifests[j].UpdatedAt) {
			return manifests[i].ID < manifests[j].ID
		}
		return manifests[i].UpdatedAt.After(manifests[j].UpdatedAt)
	})
	start := 0
	if cursor != "" {
		for start < len(manifests) {
			updated := manifests[start].UpdatedAt.UnixNano()
			if updated < cursorTime || updated == cursorTime && manifests[start].ID > cursorID {
				break
			}
			start++
		}
	}
	if start >= len(manifests) {
		return []ArtifactManifest{}, "", nil
	}
	end := start + limit
	if end > len(manifests) {
		end = len(manifests)
	}
	page := append([]ArtifactManifest(nil), manifests[start:end]...)
	next := ""
	if end < len(manifests) {
		last := page[len(page)-1]
		next = base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(last.UpdatedAt.UnixNano(), 10) + "|" + last.ID))
	}
	return page, next, nil
}

func (s *Store) OpenArtifactVersion(id string, version int) (*os.File, fs.FileInfo, error) {
	if !validID(id) || version < 1 {
		return nil, nil, ErrInvalid
	}
	manifest, err := s.GetArtifact(id)
	if err != nil {
		return nil, nil, err
	}
	found := false
	for _, entry := range manifest.Versions {
		if entry.Version == version {
			found = true
			break
		}
	}
	if !found {
		return nil, nil, ErrNotFound
	}
	return s.openBlob(filepath.Join("artifacts", id), fmt.Sprintf("v%d", version))
}

func (s *Store) openBlob(namespace, key string) (*os.File, fs.FileInfo, error) {
	path := filepath.Join(s.root, namespace, key+".blob")
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, ErrNotFound
		}
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	return file, info, nil
}

func (s *Store) putBlob(namespace, key string, data []byte) error {
	if !validNamespace(namespace) || !validID(key) {
		return ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkCapacity(int64(len(data))); err != nil {
		return err
	}
	path := filepath.Join(s.root, namespace, key+".blob")
	if _, err := os.Lstat(path); err == nil {
		return ErrCollision
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := writeAtomic(path, data); err != nil {
		return err
	}
	s.usedBytes += int64(len(data))
	s.objectCount++
	return nil
}

func (s *Store) checkCapacity(add int64) error {
	if add < 0 || s.usedBytes > s.maxBytes-add || s.objectCount >= s.maxObjects {
		return ErrQuota
	}
	return nil
}

func (s *Store) recount() error {
	return filepath.WalkDir(s.root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".blob") {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular stored blob %q", path)
		}
		// Exclude temporary files: only committed .blob names count.
		s.usedBytes += info.Size()
		s.objectCount++
		return nil
	})
}

func (s *Store) rebuildArtifactIndex() error {
	root := filepath.Join(s.root, "artifacts")
	entries, err := os.ReadDir(root)
	if err != nil {
		return fmt.Errorf("read artifact index: %w", err)
	}
	for _, entry := range entries {
		if !entry.IsDir() || !validID(entry.Name()) {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		manifestPath := filepath.Join(dir, "manifest.json")
		info, err := os.Stat(manifestPath)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("read artifact manifest index: %w", err)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular artifact manifest %q", manifestPath)
		}
		if err := recoverTrash(dir, manifestPath); err != nil {
			return fmt.Errorf("recover artifact version delete: %w", err)
		}
		s.artifactIDs[entry.Name()] = struct{}{}
	}
	return nil
}

// recoverTrash settles version deletes interrupted between the blob rename and
// the manifest rewrite: restore the blob if the manifest still lists the
// version, otherwise finish the delete.
func recoverTrash(dir, manifestPath string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	hasTrash := false
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), trashSuffix) {
			hasTrash = true
			break
		}
	}
	if !hasTrash {
		return nil
	}
	encoded, err := os.ReadFile(manifestPath)
	if err != nil {
		return fmt.Errorf("read artifact manifest for trash recovery: %w", err)
	}
	var manifest ArtifactManifest
	if err := json.Unmarshal(encoded, &manifest); err != nil {
		return fmt.Errorf("parse artifact manifest for trash recovery: %w", err)
	}
	listed := make(map[int]struct{}, len(manifest.Versions))
	for _, entry := range manifest.Versions {
		listed[entry.Version] = struct{}{}
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, trashSuffix) {
			continue
		}
		trashPath := filepath.Join(dir, name)
		blobName := strings.TrimSuffix(name, trashSuffix)
		if version, ok := versionFromBlobName(blobName); ok {
			_, listedVersion := listed[version]
			blobPath := filepath.Join(dir, blobName)
			_, statErr := os.Lstat(blobPath)
			switch {
			case errors.Is(statErr, os.ErrNotExist) && listedVersion:
				if err := os.Rename(trashPath, blobPath); err != nil {
					return err
				}
				continue
			case statErr == nil, errors.Is(statErr, os.ErrNotExist):
				// The blob is back or no longer listed: finish the delete.
			default:
				return statErr
			}
		}
		if err := os.Remove(trashPath); err != nil {
			return err
		}
	}
	return nil
}

func versionFromBlobName(name string) (int, bool) {
	raw, ok := strings.CutPrefix(name, "v")
	if !ok {
		return 0, false
	}
	raw, ok = strings.CutSuffix(raw, ".blob")
	if !ok {
		return 0, false
	}
	version, err := strconv.Atoi(raw)
	if err != nil || version < 1 {
		return 0, false
	}
	return version, true
}

func writeAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".upload-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	ok := false
	defer func() {
		_ = tmp.Close()
		if !ok {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	ok = true
	return nil
}

func validID(id string) bool { return idPattern.MatchString(id) }

func validNamespace(namespace string) bool { return namespace == "share" }

func newID() (string, error) {
	for {
		var raw [18]byte
		if _, err := rand.Read(raw[:]); err != nil {
			return "", fmt.Errorf("generate random id: %w", err)
		}
		id := base64.RawURLEncoding.EncodeToString(raw[:])
		if !isHexID(id) {
			return id, nil
		}
	}
}

func isHexID(id string) bool {
	for _, ch := range id {
		if !(ch >= '0' && ch <= '9' || ch >= 'a' && ch <= 'f') {
			return false
		}
	}
	return true
}
