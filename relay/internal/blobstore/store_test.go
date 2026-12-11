package blobstore

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestShareAndArtifactNamespacesAndVersions(t *testing.T) {
	store, err := New(privateTempDir(t), 1<<20, 20)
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
	store, err := New(root, 1<<20, 20)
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
	reopened, err := New(root, 1<<20, 20)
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
	store, err := New(root, 10, 2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.PutShare([]byte("123456")); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateArtifact("small", "txt", "", []byte("12345"), []byte("0123456789abcdef")); !errors.Is(err, ErrQuota) {
		t.Fatalf("cross-endpoint quota error = %v, want ErrQuota", err)
	}
	reopened, err := New(root, 10, 2)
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
	store, err := New(privateTempDir(t), 100, 10)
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
	if _, err := New(root, 4, 10); err == nil {
		t.Fatal("New accepted existing storage larger than configured quota")
	}
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not enforceable on Windows")
	}
	unsafeRoot := t.TempDir()
	if err := os.Chmod(unsafeRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := New(unsafeRoot, 100, 10); err == nil {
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
	store, err := New(privateTempDir(t), 1<<20, 20)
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
