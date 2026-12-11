package blobstore

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestShareAndArtifactNamespacesAndVersions(t *testing.T) {
	store, err := New(Config{Root: privateTempDir(t), MaxBytes: 1 << 20, MaxObjects: 20})
	if err != nil {
		t.Fatal(err)
	}
	shareBytes := []byte("encrypted session bytes")
	shareID, err := store.PutShare(shareBytes)
	if err != nil {
		t.Fatal(err)
	}
	if len(shareID) < 10 || isHexID(shareID) {
		t.Fatalf("share id %q does not satisfy public-id requirements", shareID)
	}
	shareFile, shareInfo, err := store.OpenShare(shareID)
	if err != nil {
		t.Fatal(err)
	}
	if err := compareFile(shareFile, shareBytes); err != nil {
		t.Fatal(err)
	}
	_ = shareFile.Close()
	if shareInfo.Size() != int64(len(shareBytes)) {
		t.Fatalf("share size = %d, want %d", shareInfo.Size(), len(shareBytes))
	}

	writeToken := []byte("0123456789abcdef")
	first, err := store.CreateArtifact("Quarterly Report", "md", "first", []byte("encrypted v1"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	second, err := store.AddArtifactVersion(first.ID, "Quarterly Report", "html", "second", []byte("encrypted v2"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == shareID || second.ID != first.ID || len(second.Versions) != 2 {
		t.Fatalf("unexpected ids/version count: share=%s first=%+v second=%+v", shareID, first, second)
	}
	if second.Kind != "html" || second.Title != "Quarterly Report" || second.Versions[1].Version != 2 || second.Versions[1].Note != "second" {
		t.Fatalf("latest artifact metadata not updated: %+v", second)
	}
	if _, err := store.AddArtifactVersion(first.ID, "Quarterly Report", "md", "unauthorized", []byte("unauthorized"), []byte("xxxxxxxxxxxxxxxx")); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("wrong write token error = %v, want ErrUnauthorized", err)
	}
	artifactFile, _, err := store.OpenArtifactVersion(first.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := compareFile(artifactFile, []byte("encrypted v1")); err != nil {
		t.Fatal(err)
	}
	_ = artifactFile.Close()
	manifest, err := store.GetArtifact(first.ID)
	if err != nil || len(manifest.Versions) != 2 {
		t.Fatalf("manifest versions=%d err=%v", len(manifest.Versions), err)
	}
	listed, next, err := store.ListArtifacts(100, "")
	if err != nil || len(listed) != 1 || listed[0].ID != first.ID || next != "" {
		t.Fatalf("global list = %d artifacts, next=%q, err=%v", len(listed), next, err)
	}
}

func TestGlobalArtifactListPaginationAndRestart(t *testing.T) {
	root := privateTempDir(t)
	store, err := New(Config{Root: root, MaxBytes: 1 << 20, MaxObjects: 20})
	if err != nil {
		t.Fatal(err)
	}
	writeToken := []byte("0123456789abcdef")
	ids := make(map[string]struct{})
	for _, title := range []string{"First", "Second", "Third"} {
		manifest, err := store.CreateArtifact(title, "md", "", []byte("encrypted bytes"), writeToken)
		if err != nil {
			t.Fatal(err)
		}
		ids[manifest.ID] = struct{}{}
	}
	if len(ids) != 3 {
		t.Fatalf("created artifact ids = %d, want 3", len(ids))
	}
	firstPage, cursor, err := store.ListArtifacts(2, "")
	if err != nil || len(firstPage) != 2 || cursor == "" {
		t.Fatalf("first page len=%d cursor=%q err=%v", len(firstPage), cursor, err)
	}
	secondPage, next, err := store.ListArtifacts(2, cursor)
	if err != nil || len(secondPage) != 1 || next != "" {
		t.Fatalf("second page len=%d next=%q err=%v", len(secondPage), next, err)
	}
	for _, m := range append(firstPage, secondPage...) {
		if _, exists := ids[m.ID]; !exists {
			t.Fatalf("unexpected listed artifact %q", m.ID)
		}
	}
	reopened, err := New(Config{Root: root, MaxBytes: 1 << 20, MaxObjects: 20})
	if err != nil {
		t.Fatal(err)
	}
	recovered, _, err := reopened.ListArtifacts(100, "")
	if err != nil || len(recovered) != 3 {
		t.Fatalf("reopened global list len=%d err=%v", len(recovered), err)
	}
	if _, _, err := reopened.ListArtifacts(2, "not-a-cursor"); !errors.Is(err, ErrInvalidCursor) {
		t.Fatalf("invalid cursor error = %v, want ErrInvalidCursor", err)
	}
}

func TestQuotaSharedAcrossEndpointsAndSurvivesRestart(t *testing.T) {
	root := privateTempDir(t)
	store, err := New(Config{Root: root, MaxBytes: 10, MaxObjects: 2})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.PutShare([]byte("123456")); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateArtifact("small", "txt", "", []byte("12345"), []byte("0123456789abcdef")); !errors.Is(err, ErrQuota) {
		t.Fatalf("cross-endpoint quota error = %v, want ErrQuota", err)
	}
	reopened, err := New(Config{Root: root, MaxBytes: 10, MaxObjects: 2})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.CreateArtifact("small", "txt", "", []byte("1234"), []byte("0123456789abcdef")); err != nil {
		t.Fatalf("artifact should fit persisted remaining quota: %v", err)
	}
	if _, err := reopened.AddArtifactVersion(mustID(t, reopened), "small", "txt", "", []byte("x"), []byte("0123456789abcdef")); !errors.Is(err, ErrQuota) {
		t.Fatalf("object-count limit error = %v, want ErrQuota", err)
	}
}

func TestRejectsUnsafeIdsAndOverQuotaStartup(t *testing.T) {
	store, err := New(Config{Root: privateTempDir(t), MaxBytes: 100, MaxObjects: 10})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.OpenShare("../../etc/passwd"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unsafe share id error = %v, want ErrInvalid", err)
	}
	if _, err := store.GetArtifact("../etc"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unsafe artifact id error = %v, want ErrInvalid", err)
	}
	root := privateTempDir(t)
	if err := os.MkdirAll(filepath.Join(root, "share"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "share", "existing.blob"), []byte("12345"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{Root: root, MaxBytes: 4, MaxObjects: 10}); err == nil {
		t.Fatal("New accepted existing storage larger than configured quota")
	}
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not enforceable on Windows")
	}
	unsafeRoot := t.TempDir()
	if err := os.Chmod(unsafeRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{Root: unsafeRoot, MaxBytes: 100, MaxObjects: 10}); err == nil {
		t.Fatal("New accepted a group/world-accessible storage root")
	}
	info, err := os.Stat(unsafeRoot)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o755 {
		t.Fatalf("New changed existing parent permissions to %04o", info.Mode().Perm())
	}
}

func TestDeleteShareAndArtifactFreesQuota(t *testing.T) {
	store, err := New(Config{Root: privateTempDir(t), MaxBytes: 10, MaxObjects: 1})
	if err != nil {
		t.Fatal(err)
	}
	shareID, err := store.PutShare([]byte("123456"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteShare(shareID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.OpenShare(shareID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted share open error = %v, want ErrNotFound", err)
	}
	if err := store.DeleteShare(shareID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second share delete error = %v, want ErrNotFound", err)
	}
	writeToken := []byte("0123456789abcdef")
	artifact, err := store.CreateArtifact("report", "md", "", []byte("1234"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteArtifact(artifact.ID, []byte("xxxxxxxxxxxxxxxx")); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("artifact delete with wrong token error = %v, want ErrUnauthorized", err)
	}
	if err := store.DeleteArtifact(artifact.ID, writeToken); err != nil {
		t.Fatal(err)
	}
	if _, err := store.GetArtifact(artifact.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted artifact get error = %v, want ErrNotFound", err)
	}
	if err := store.DeleteArtifact(artifact.ID, writeToken); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second artifact delete error = %v, want ErrNotFound", err)
	}
	// An interrupted create leaves a token and blob without a manifest; it must
	// still be deletable and release quota.
	orphan, err := store.CreateArtifact("orphan", "md", "", []byte("1234"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(store.Root(), "artifacts", orphan.ID, "manifest.json")); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteArtifact(orphan.ID, writeToken); err != nil {
		t.Fatalf("orphan artifact delete: %v", err)
	}
	if _, err := store.PutShare(make([]byte, 10)); err != nil {
		t.Fatalf("quota was not released by deletes: %v", err)
	}
}

func TestDeleteArtifactVersionKeepsNumberingMonotonic(t *testing.T) {
	store, err := New(Config{Root: privateTempDir(t), MaxBytes: 1 << 20, MaxObjects: 50})
	if err != nil {
		t.Fatal(err)
	}
	writeToken := []byte("0123456789abcdef")
	created, err := store.CreateArtifact("report", "md", "", []byte("v1"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range []string{"v2", "v3"} {
		if _, err := store.AddArtifactVersion(created.ID, "report", "md", "", []byte(data), writeToken); err != nil {
			t.Fatal(err)
		}
	}
	manifest, err := store.DeleteArtifactVersion(created.ID, 2, writeToken)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.Versions) != 2 || manifest.Versions[0].Version != 1 || manifest.Versions[1].Version != 3 {
		t.Fatalf("versions after deleting v2 = %+v, want v1 and v3", manifest.Versions)
	}
	if _, _, err := store.OpenArtifactVersion(created.ID, 2); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted version open error = %v, want ErrNotFound", err)
	}
	if _, err := store.DeleteArtifactVersion(created.ID, 1, []byte("xxxxxxxxxxxxxxxx")); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("version delete with wrong token error = %v, want ErrUnauthorized", err)
	}
	if _, err := store.DeleteArtifactVersion(created.ID, 9, writeToken); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing version delete error = %v, want ErrNotFound", err)
	}
	appended, err := store.AddArtifactVersion(created.ID, "report", "md", "", []byte("v4"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	if last := appended.Versions[len(appended.Versions)-1]; last.Version != 4 {
		t.Fatalf("next version = %d, want 4 after a hole", last.Version)
	}
	if _, err := store.DeleteArtifactVersion(created.ID, 1, writeToken); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DeleteArtifactVersion(created.ID, 3, writeToken); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DeleteArtifactVersion(created.ID, 4, writeToken); !errors.Is(err, ErrLastVersion) {
		t.Fatalf("deleting the only version error = %v, want ErrLastVersion", err)
	}
	if file, _, err := store.OpenArtifactVersion(created.ID, 4); err != nil {
		t.Fatalf("latest version after deletes: %v", err)
	} else {
		_ = file.Close()
	}
}

func TestMaxVersionsRetentionKeepsNewest(t *testing.T) {
	root := privateTempDir(t)
	store, err := New(Config{Root: root, MaxBytes: 16, MaxObjects: 3, MaxVersions: 2})
	if err != nil {
		t.Fatal(err)
	}
	writeToken := []byte("0123456789abcdef")
	created, err := store.CreateArtifact("report", "md", "", []byte("v1xx"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range []string{"v2xx", "v3xx"} {
		if _, err := store.AddArtifactVersion(created.ID, "report", "md", "", []byte(data), writeToken); err != nil {
			t.Fatal(err)
		}
	}
	manifest, err := store.GetArtifact(created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.Versions) != 2 || manifest.Versions[0].Version != 2 || manifest.Versions[1].Version != 3 {
		t.Fatalf("retained versions = %+v, want v2 and v3", manifest.Versions)
	}
	if _, _, err := store.OpenArtifactVersion(created.ID, 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("pruned version open error = %v, want ErrNotFound", err)
	}
	if _, err := store.CreateArtifact("fits", "txt", "", []byte("12345678"), writeToken); err != nil {
		t.Fatalf("pruned bytes were not released: %v", err)
	}
	if _, err := store.CreateArtifact("overflow", "txt", "", []byte("x"), writeToken); !errors.Is(err, ErrQuota) {
		t.Fatalf("quota after pruning error = %v, want ErrQuota", err)
	}
}

func TestSweepExpiredSharesAndArtifacts(t *testing.T) {
	root := privateTempDir(t)
	store, err := New(Config{Root: root, MaxBytes: 64, MaxObjects: 10, ShareTTL: time.Hour, ArtifactTTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	writeToken := []byte("0123456789abcdef")
	oldShare, err := store.PutShare([]byte("old-share"))
	if err != nil {
		t.Fatal(err)
	}
	freshShare, err := store.PutShare([]byte("new-share"))
	if err != nil {
		t.Fatal(err)
	}
	artifact, err := store.CreateArtifact("old", "md", "", []byte("old-artifact"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(filepath.Join(root, "share", oldShare+".blob"), old, old); err != nil {
		t.Fatal(err)
	}
	manifest, err := store.GetArtifact(artifact.ID)
	if err != nil {
		t.Fatal(err)
	}
	manifest.UpdatedAt = old
	if err := writeManifest(filepath.Join(root, "artifacts", artifact.ID), manifest); err != nil {
		t.Fatal(err)
	}
	result, err := store.SweepExpired(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if result.Shares != 1 || result.Artifacts != 1 {
		t.Fatalf("sweep result = %+v, want 1 share and 1 artifact", result)
	}
	if _, _, err := store.OpenShare(oldShare); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired share open error = %v, want ErrNotFound", err)
	}
	if file, _, err := store.OpenShare(freshShare); err != nil {
		t.Fatalf("fresh share was swept: %v", err)
	} else {
		_ = file.Close()
	}
	if _, err := store.GetArtifact(artifact.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expired artifact get error = %v, want ErrNotFound", err)
	}
	if _, err := store.PutShare(make([]byte, 55)); err != nil {
		t.Fatalf("swept bytes were not released: %v", err)
	}
	if _, err := store.PutShare([]byte("x")); !errors.Is(err, ErrQuota) {
		t.Fatalf("quota after sweep error = %v, want ErrQuota", err)
	}

	disabled, err := New(Config{Root: privateTempDir(t), MaxBytes: 100, MaxObjects: 10})
	if err != nil {
		t.Fatal(err)
	}
	keep, err := disabled.PutShare([]byte("keep"))
	if err != nil {
		t.Fatal(err)
	}
	if result, err := disabled.SweepExpired(time.Now().Add(240 * time.Hour)); err != nil || result.Shares != 0 {
		t.Fatalf("disabled TTL sweep result=%+v err=%v, want no-op", result, err)
	}
	if file, _, err := disabled.OpenShare(keep); err != nil {
		t.Fatalf("share swept with TTL disabled: %v", err)
	} else {
		_ = file.Close()
	}
}

func TestRecoverInterruptedVersionDelete(t *testing.T) {
	root := privateTempDir(t)
	writeToken := []byte("0123456789abcdef")
	store, err := New(Config{Root: root, MaxBytes: 4, MaxObjects: 50})
	if err != nil {
		t.Fatal(err)
	}
	manifest, err := store.CreateArtifact("report", "md", "", []byte("v1"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.AddArtifactVersion(manifest.ID, "report", "md", "", []byte("v2"), writeToken); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "artifacts", manifest.ID)
	// Crash after the blob rename but before the manifest rewrite: restore it.
	if err := os.Rename(filepath.Join(dir, "v1.blob"), filepath.Join(dir, "v1.blob.deleted")); err != nil {
		t.Fatal(err)
	}
	reopened, err := New(Config{Root: root, MaxBytes: 4, MaxObjects: 50})
	if err != nil {
		t.Fatal(err)
	}
	if file, _, err := reopened.OpenArtifactVersion(manifest.ID, 1); err != nil {
		t.Fatalf("listed version was not restored: %v", err)
	} else {
		_ = file.Close()
	}
	if _, err := reopened.PutShare([]byte("x")); !errors.Is(err, ErrQuota) {
		t.Fatalf("restored blob bytes not counted by recount: %v", err)
	}
	// Crash after the manifest rewrite: finish removing the retired blob.
	manifest, err = reopened.GetArtifact(manifest.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "v1.blob"), filepath.Join(dir, "v1.blob.deleted")); err != nil {
		t.Fatal(err)
	}
	manifest.Versions = manifest.Versions[1:]
	if err := writeManifest(dir, manifest); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{Root: root, MaxBytes: 4, MaxObjects: 50}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "v1.blob.deleted")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("retired blob still present: %v", err)
	}
}

func TestRecoveryRefusesCorruptManifestWithTrash(t *testing.T) {
	root := privateTempDir(t)
	writeToken := []byte("0123456789abcdef")
	store, err := New(Config{Root: root, MaxBytes: 1 << 20, MaxObjects: 10})
	if err != nil {
		t.Fatal(err)
	}
	manifest, err := store.CreateArtifact("report", "md", "", []byte("v1"), writeToken)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "artifacts", manifest.ID)
	if err := os.Rename(filepath.Join(dir, "v1.blob"), filepath.Join(dir, "v1.blob.deleted")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{Root: root, MaxBytes: 1 << 20, MaxObjects: 10}); err == nil {
		t.Fatal("New recovered over a corrupt manifest instead of failing closed")
	}
	if _, err := os.Stat(filepath.Join(dir, "v1.blob.deleted")); err != nil {
		t.Fatalf("recovery destroyed the recoverable blob: %v", err)
	}
}

func compareFile(file *os.File, want []byte) error {
	got, err := io.ReadAll(file)
	if err != nil {
		return err
	}
	if string(got) != string(want) {
		return errors.New("stored bytes differ")
	}
	return nil
}

func mustID(t *testing.T, store *Store) string {
	t.Helper()
	manifests, err := os.ReadDir(filepath.Join(store.Root(), "artifacts"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range manifests {
		if !entry.IsDir() {
			continue
		}
		if _, err := store.GetArtifact(entry.Name()); err == nil {
			return entry.Name()
		}
	}
	t.Fatal("no artifact id found")
	return ""
}

// privateTempDir mirrors the owner-only data root the relay requires. Go 1.27
// creates t.TempDir subdirectories with mode 0777&umask, which is 0755 under
// the usual umask; production roots are created 0700.
func privateTempDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestStatsReportUsageAndLimits(t *testing.T) {
	store, err := New(Config{Root: privateTempDir(t), MaxBytes: 1 << 20, MaxObjects: 20})
	if err != nil {
		t.Fatal(err)
	}
	empty := store.Stats()
	if empty.UsedBytes != 0 || empty.ObjectCount != 0 || empty.MaxBytes != 1<<20 || empty.MaxObjects != 20 {
		t.Fatalf("empty stats = %+v", empty)
	}
	if _, err := store.PutShare([]byte("12345")); err != nil {
		t.Fatal(err)
	}
	after := store.Stats()
	if after.UsedBytes != 5 || after.ObjectCount != 1 {
		t.Fatalf("stats after one share = %+v", after)
	}
}
