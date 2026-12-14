package server_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"omp-artifacts-extension/relay/internal/collabweb"
	relayserver "omp-artifacts-extension/relay/internal/server"
)

func TestHealthShareAndArtifactEndpoints(t *testing.T) {
	s := newTestServer(t, relayserver.Config{EnableArtifacts: true, ShareMaxBytes: 32, ArtifactMaxBytes: 64})

	response, err := http.Get(s.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	var health map[string]any
	if err := json.NewDecoder(response.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || health["service"] != "omp-relay" {
		t.Fatalf("healthz status=%d body=%v", response.StatusCode, health)
	}
	if _, ok := health["storage"]; ok {
		t.Fatalf("healthz must not report storage usage: %v", health)
	}
	if _, ok := health["collab"]; ok {
		t.Fatalf("healthz must not report collab occupancy: %v", health)
	}
	if collabweb.Assets == nil {
		if _, ok := health["collabWeb"]; ok {
			t.Fatalf("healthz reported collabWeb without an embedded client: %v", health)
		}
	} else {
		meta, ok := health["collabWeb"].(map[string]any)
		proto, protoOK := meta["proto"].(float64)
		if !ok || !protoOK || meta["ref"] == "" || proto < 1 {
			t.Fatalf("healthz collabWeb = %v, want ref and proto", health["collabWeb"])
		}
	}
	invalidRole, err := http.Get(s.URL + "/r/relay_room_12345?role=unknown")
	if err != nil {
		t.Fatal(err)
	}
	_ = invalidRole.Body.Close()
	if invalidRole.StatusCode != http.StatusBadRequest {
		t.Fatalf("collab endpoint role validation status=%d, want 400", invalidRole.StatusCode)
	}

	sealedShare := bytes.Repeat([]byte{0x41}, 28)
	shareResponse := postBlob(t, s.URL+"/s", sealedShare, nil)
	if shareResponse.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(shareResponse.Body)
		t.Fatalf("share upload status=%d body=%s", shareResponse.StatusCode, body)
	}
	var shareResult struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(shareResponse.Body).Decode(&shareResult); err != nil {
		t.Fatal(err)
	}
	_ = shareResponse.Body.Close()
	if len(shareResult.ID) < 10 {
		t.Fatalf("invalid share id %q", shareResult.ID)
	}
	rawShare, status := getBytes(t, s.URL+"/s/"+shareResult.ID+"/raw")
	if status != http.StatusOK || !bytes.Equal(rawShare, sealedShare) {
		t.Fatalf("share raw status=%d body=%x", status, rawShare)
	}
	sharePage, status := getBytes(t, s.URL+"/s/"+shareResult.ID)
	if status != http.StatusOK || !bytes.Contains(sharePage, []byte("DecompressionStream")) || !bytes.Contains(sharePage, []byte("/raw")) {
		t.Fatalf("share viewer did not include client-side decryption app (status %d)", status)
	}
	tooLargeShare := postBlob(t, s.URL+"/s", bytes.Repeat([]byte{1}, 33), nil)
	if tooLargeShare.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized share status=%d, want 413", tooLargeShare.StatusCode)
	}
	_ = tooLargeShare.Body.Close()

	artifactV1 := bytes.Repeat([]byte{0x11}, 28)
	artifactHeaders := map[string]string{"X-Artifact-Title": "Relay report", "X-Artifact-Kind": "md", "X-Artifact-Note": "first version"}
	artifactResponse := postBlob(t, s.URL+"/a", artifactV1, artifactHeaders)
	if artifactResponse.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(artifactResponse.Body)
		t.Fatalf("artifact upload status=%d body=%s", artifactResponse.StatusCode, body)
	}
	var artifactResult struct {
		ID         string `json:"id"`
		Version    int    `json:"version"`
		WriteToken string `json:"writeToken"`
	}
	if err := json.NewDecoder(artifactResponse.Body).Decode(&artifactResult); err != nil {
		t.Fatal(err)
	}
	_ = artifactResponse.Body.Close()
	if artifactResult.ID == "" || artifactResult.Version != 1 || artifactResult.WriteToken == "" {
		t.Fatalf("artifact create result = %+v", artifactResult)
	}

	metaBytes, status := getBytes(t, s.URL+"/a/"+artifactResult.ID+"/meta")
	var manifest struct {
		Title    string `json:"title"`
		Kind     string `json:"kind"`
		Versions []struct {
			Version int    `json:"version"`
			Bytes   int    `json:"bytes"`
			Note    string `json:"note"`
		} `json:"versions"`
	}
	if err := json.Unmarshal(metaBytes, &manifest); err != nil || status != http.StatusOK {
		t.Fatalf("artifact metadata status=%d err=%v body=%s", status, err, metaBytes)
	}
	if manifest.Title != "Relay report" || manifest.Kind != "md" || len(manifest.Versions) != 1 || manifest.Versions[0].Version != 1 || manifest.Versions[0].Note != "first version" {
		t.Fatalf("artifact metadata = %+v", manifest)
	}
	artifactPage, status := getBytes(t, s.URL+"/a/"+artifactResult.ID)
	if status != http.StatusOK || !bytes.Contains(artifactPage, []byte(`src="/a/viewer.js"`)) || !bytes.Contains(artifactPage, []byte("class=\"topbar\"")) {
		t.Fatalf("artifact viewer missing shared viewer shell, status=%d", status)
	}
	viewerScript, status := getBytes(t, s.URL+"/a/viewer.js")
	if status != http.StatusOK || !bytes.Contains(viewerScript, []byte("AES-GCM")) {
		t.Fatalf("artifact viewer client missing decrypt path, status=%d", status)
	}

	badToken := putBlob(t, s.URL+"/a/"+artifactResult.ID, bytes.Repeat([]byte{0}, 65), map[string]string{
		"X-Artifact-Title": "unauthorized", "X-Artifact-Kind": "md", "X-Artifact-Write-Token": "AAAAAAAAAAAAAAAAAAAAAA",
	})
	if badToken.StatusCode != http.StatusForbidden {
		t.Fatalf("invalid artifact update token status=%d, want 403", badToken.StatusCode)
	}
	_ = badToken.Body.Close()

	artifactV2 := bytes.Repeat([]byte{0x22}, 29)
	updateHeaders := map[string]string{
		"X-Artifact-Title": "Relay report v2", "X-Artifact-Kind": "html", "X-Artifact-Note": "second version",
		"X-Artifact-Write-Token": artifactResult.WriteToken,
	}
	put := putBlob(t, s.URL+"/a/"+artifactResult.ID, artifactV2, updateHeaders)
	if put.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(put.Body)
		t.Fatalf("artifact version upload status=%d body=%s", put.StatusCode, body)
	}
	var versionResult struct {
		Version int `json:"version"`
	}
	if err := json.NewDecoder(put.Body).Decode(&versionResult); err != nil {
		t.Fatal(err)
	}
	_ = put.Body.Close()
	if versionResult.Version != 2 {
		t.Fatalf("new artifact version=%d, want 2", versionResult.Version)
	}
	metaBytes, status = getBytes(t, s.URL+"/a/"+artifactResult.ID+"/meta")
	if err := json.Unmarshal(metaBytes, &manifest); err != nil || status != http.StatusOK || manifest.Versions[1].Note != "second version" {
		t.Fatalf("artifact version note was not preserved: status=%d err=%v manifest=%+v", status, err, manifest)
	}
	secondRaw, status := getBytes(t, s.URL+"/a/"+artifactResult.ID+"/v/2/raw")
	if status != http.StatusOK || !bytes.Equal(secondRaw, artifactV2) {
		t.Fatalf("artifact v2 raw status=%d bytes=%x", status, secondRaw)
	}
	missingVersion, status := getBytes(t, s.URL+"/a/"+artifactResult.ID+"/v/3/raw")
	if status != http.StatusNotFound {
		t.Fatalf("unpublished version raw status=%d body=%s", status, missingVersion)
	}
	tooLargeArtifact := postBlob(t, s.URL+"/a", bytes.Repeat([]byte{1}, 65), artifactHeaders)
	if tooLargeArtifact.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized artifact status=%d, want 413", tooLargeArtifact.StatusCode)
	}
	_ = tooLargeArtifact.Body.Close()
	invalidKind := postBlob(t, s.URL+"/a", artifactV1, map[string]string{"X-Artifact-Title": "bad", "X-Artifact-Kind": "exe"})
	if invalidKind.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid artifact kind status=%d, want 400", invalidKind.StatusCode)
	}
	_ = invalidKind.Body.Close()
}

func TestArtifactEndpointCanBeDisabledWithoutDisablingCoreShare(t *testing.T) {
	s := newTestServer(t, relayserver.Config{EnableArtifacts: false})
	artifactResponse := postBlob(t, s.URL+"/a", bytes.Repeat([]byte{1}, 28), map[string]string{"X-Artifact-Title": "x", "X-Artifact-Kind": "md"})
	if artifactResponse.StatusCode != http.StatusNotFound {
		t.Fatalf("disabled artifact endpoint status=%d, want 404", artifactResponse.StatusCode)
	}
	_ = artifactResponse.Body.Close()
	shareResponse := postBlob(t, s.URL+"/s", bytes.Repeat([]byte{1}, 28), nil)
	if shareResponse.StatusCode != http.StatusCreated {
		t.Fatalf("share endpoint should stay enabled, status=%d", shareResponse.StatusCode)
	}
	_ = shareResponse.Body.Close()
}

func TestGlobalArtifactListIsPaginatedAndPublic(t *testing.T) {
	s := newTestServer(t, relayserver.Config{EnableArtifacts: true})
	for _, title := range []string{"Global report one", "Global report two", "Global report three"} {
		response := postBlob(t, s.URL+"/a", bytes.Repeat([]byte{0x31}, 28), map[string]string{
			"X-Artifact-Title": title, "X-Artifact-Kind": "md",
		})
		if response.StatusCode != http.StatusCreated {
			body, _ := io.ReadAll(response.Body)
			t.Fatalf("artifact create %q status=%d body=%s", title, response.StatusCode, body)
		}
		_ = response.Body.Close()
	}
	type item struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	type page struct {
		Artifacts  []item `json:"artifacts"`
		NextCursor string `json:"nextCursor"`
	}
	response, err := http.Get(s.URL + "/a?limit=2")
	if err != nil {
		t.Fatal(err)
	}
	var first page
	if err := json.NewDecoder(response.Body).Decode(&first); err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || len(first.Artifacts) != 2 || first.NextCursor == "" {
		t.Fatalf("first page status=%d body=%+v", response.StatusCode, first)
	}
	response, err = http.Get(s.URL + "/a?limit=2&cursor=" + first.NextCursor)
	if err != nil {
		t.Fatal(err)
	}
	var second page
	if err := json.NewDecoder(response.Body).Decode(&second); err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || len(second.Artifacts) != 1 || second.NextCursor != "" {
		t.Fatalf("second page status=%d body=%+v", response.StatusCode, second)
	}
	seen := map[string]struct{}{}
	for _, artifact := range append(first.Artifacts, second.Artifacts...) {
		seen[artifact.ID] = struct{}{}
	}
	if len(seen) != 3 {
		t.Fatalf("global pages returned %d ids, want 3", len(seen))
	}
	invalid, err := http.Get(s.URL + "/a?limit=501")
	if err != nil {
		t.Fatal(err)
	}
	_ = invalid.Body.Close()
	if invalid.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid list limit status=%d, want 400", invalid.StatusCode)
	}
}

func TestDeleteShareAndArtifactEndpoints(t *testing.T) {
	s := newTestServer(t, relayserver.Config{EnableArtifacts: true})

	shareResponse := postBlob(t, s.URL+"/s", bytes.Repeat([]byte{0x61}, 28), nil)
	if shareResponse.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(shareResponse.Body)
		t.Fatalf("share upload status=%d body=%s", shareResponse.StatusCode, body)
	}
	var shareResult struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(shareResponse.Body).Decode(&shareResult); err != nil {
		t.Fatal(err)
	}
	_ = shareResponse.Body.Close()

	deleted := deleteBlob(t, s.URL+"/s/"+shareResult.ID, nil)
	if deleted.StatusCode != http.StatusNoContent {
		body, _ := io.ReadAll(deleted.Body)
		t.Fatalf("share delete status=%d body=%s", deleted.StatusCode, body)
	}
	_ = deleted.Body.Close()
	if body, status := getBytes(t, s.URL+"/s/"+shareResult.ID+"/raw"); status != http.StatusNotFound {
		t.Fatalf("deleted share raw status=%d body=%s", status, body)
	}
	again := deleteBlob(t, s.URL+"/s/"+shareResult.ID, nil)
	_ = again.Body.Close()
	if again.StatusCode != http.StatusNotFound {
		t.Fatalf("second share delete status=%d, want 404", again.StatusCode)
	}

	artifactResponse := postBlob(t, s.URL+"/a", bytes.Repeat([]byte{0x62}, 28), map[string]string{
		"X-Artifact-Title": "delete me", "X-Artifact-Kind": "md",
	})
	if artifactResponse.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(artifactResponse.Body)
		t.Fatalf("artifact upload status=%d body=%s", artifactResponse.StatusCode, body)
	}
	var artifactResult struct {
		ID         string `json:"id"`
		WriteToken string `json:"writeToken"`
	}
	if err := json.NewDecoder(artifactResponse.Body).Decode(&artifactResult); err != nil {
		t.Fatal(err)
	}
	_ = artifactResponse.Body.Close()
	if artifactResult.ID == "" || artifactResult.WriteToken == "" {
		t.Fatalf("artifact create result = %+v", artifactResult)
	}

	unauthenticated := deleteBlob(t, s.URL+"/a/"+artifactResult.ID, nil)
	_ = unauthenticated.Body.Close()
	if unauthenticated.StatusCode != http.StatusForbidden {
		t.Fatalf("artifact delete without token status=%d, want 403", unauthenticated.StatusCode)
	}
	wrongToken := deleteBlob(t, s.URL+"/a/"+artifactResult.ID, map[string]string{"X-Artifact-Write-Token": "AAAAAAAAAAAAAAAAAAAAAA"})
	_ = wrongToken.Body.Close()
	if wrongToken.StatusCode != http.StatusForbidden {
		t.Fatalf("artifact delete with wrong token status=%d, want 403", wrongToken.StatusCode)
	}

	version := putBlob(t, s.URL+"/a/"+artifactResult.ID, bytes.Repeat([]byte{0x63}, 28), map[string]string{
		"X-Artifact-Title": "delete me", "X-Artifact-Kind": "md", "X-Artifact-Write-Token": artifactResult.WriteToken,
	})
	if version.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(version.Body)
		t.Fatalf("artifact version upload status=%d body=%s", version.StatusCode, body)
	}
	_ = version.Body.Close()

	versionDelete := deleteBlob(t, s.URL+"/a/"+artifactResult.ID+"/v/1", map[string]string{"X-Artifact-Write-Token": artifactResult.WriteToken})
	_ = versionDelete.Body.Close()
	if versionDelete.StatusCode != http.StatusNoContent {
		t.Fatalf("artifact version delete status=%d, want 204", versionDelete.StatusCode)
	}
	if body, status := getBytes(t, s.URL+"/a/"+artifactResult.ID+"/v/1/raw"); status != http.StatusNotFound {
		t.Fatalf("deleted version raw status=%d body=%s", status, body)
	}
	lastVersion := deleteBlob(t, s.URL+"/a/"+artifactResult.ID+"/v/2", map[string]string{"X-Artifact-Write-Token": artifactResult.WriteToken})
	_ = lastVersion.Body.Close()
	if lastVersion.StatusCode != http.StatusConflict {
		t.Fatalf("deleting the only version status=%d, want 409", lastVersion.StatusCode)
	}

	artifactDelete := deleteBlob(t, s.URL+"/a/"+artifactResult.ID, map[string]string{"X-Artifact-Write-Token": artifactResult.WriteToken})
	_ = artifactDelete.Body.Close()
	if artifactDelete.StatusCode != http.StatusNoContent {
		t.Fatalf("artifact delete status=%d, want 204", artifactDelete.StatusCode)
	}
	if body, status := getBytes(t, s.URL+"/a/"+artifactResult.ID+"/meta"); status != http.StatusNotFound {
		t.Fatalf("deleted artifact meta status=%d body=%s", status, body)
	}
}

func TestRetentionSweepExpiresSharesAndArtifacts(t *testing.T) {
	s := newTestServer(t, relayserver.Config{
		EnableArtifacts: true,
		ShareTTL:        40 * time.Millisecond,
		ArtifactTTL:     40 * time.Millisecond,
		SweepInterval:   5 * time.Millisecond,
	})
	shareResponse := postBlob(t, s.URL+"/s", bytes.Repeat([]byte{0x71}, 28), nil)
	var shareResult struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(shareResponse.Body).Decode(&shareResult); err != nil {
		t.Fatal(err)
	}
	_ = shareResponse.Body.Close()

	artifactResponse := postBlob(t, s.URL+"/a", bytes.Repeat([]byte{0x72}, 28), map[string]string{
		"X-Artifact-Title": "expiring", "X-Artifact-Kind": "md",
	})
	var artifactResult struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(artifactResponse.Body).Decode(&artifactResult); err != nil {
		t.Fatal(err)
	}
	_ = artifactResponse.Body.Close()

	waitFor(t, 2*time.Second, func() bool {
		_, status := getBytes(t, s.URL+"/s/"+shareResult.ID+"/raw")
		return status == http.StatusNotFound
	})
	waitFor(t, 2*time.Second, func() bool {
		_, status := getBytes(t, s.URL+"/a/"+artifactResult.ID+"/meta")
		return status == http.StatusNotFound
	})
}

func TestConfiguredCollabWebRootServed(t *testing.T) {
	webRoot := filepath.Join(t.TempDir(), "dist")
	if err := os.MkdirAll(webRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webRoot, "index.html"), []byte("collab-web-build"), 0o600); err != nil {
		t.Fatal(err)
	}
	s := newTestServer(t, relayserver.Config{WebRoot: webRoot})
	body, status := getBytes(t, s.URL+"/")
	if status != http.StatusOK || string(body) != "collab-web-build" {
		t.Fatalf("static web root status=%d body=%q", status, body)
	}
}

func TestDefaultRootAndCollabRoute(t *testing.T) {
	s := newTestServer(t, relayserver.Config{EnableArtifacts: true})
	root, status := getBytes(t, s.URL+"/")
	if status != http.StatusOK {
		t.Fatalf("default root status=%d", status)
	}
	if collabweb.Assets == nil {
		if !bytes.Contains(root, []byte("--web-root")) {
			t.Fatalf("default landing page missing --web-root guidance: %q", root)
		}
	} else if !bytes.Contains(root, []byte(`id="root"`)) {
		t.Fatalf("embedded collab-web client not served at /: %q", root)
	}
	response, err := http.Get(s.URL + "/r/relay_room_12345?role=invalid")
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid collab role status=%d, want 400", response.StatusCode)
	}
}

func TestGlobalArtifactListIsPaginatedAndUnauthenticated(t *testing.T) {
	s := newTestServer(t, relayserver.Config{EnableArtifacts: true})
	for _, title := range []string{"Shared One", "Shared Two", "Shared Three"} {
		response := postBlob(t, s.URL+"/a", bytes.Repeat([]byte{0x51}, 28), map[string]string{
			"X-Artifact-Title": title, "X-Artifact-Kind": "md",
		})
		if response.StatusCode != http.StatusCreated {
			body, _ := io.ReadAll(response.Body)
			t.Fatalf("artifact create %q status=%d body=%s", title, response.StatusCode, body)
		}
		_ = response.Body.Close()
	}
	type listItem struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	type listResponse struct {
		Artifacts  []listItem `json:"artifacts"`
		NextCursor string     `json:"nextCursor"`
	}
	response, err := http.Get(s.URL + "/a?limit=2")
	if err != nil {
		t.Fatal(err)
	}
	var first listResponse
	if err := json.NewDecoder(response.Body).Decode(&first); err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || len(first.Artifacts) != 2 || first.NextCursor == "" {
		t.Fatalf("first global list page status=%d body=%+v", response.StatusCode, first)
	}
	response, err = http.Get(s.URL + "/a?limit=2&cursor=" + first.NextCursor)
	if err != nil {
		t.Fatal(err)
	}
	var second listResponse
	if err := json.NewDecoder(response.Body).Decode(&second); err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || len(second.Artifacts) != 1 || second.NextCursor != "" {
		t.Fatalf("second global list page status=%d body=%+v", response.StatusCode, second)
	}
	seen := map[string]struct{}{}
	for _, item := range append(first.Artifacts, second.Artifacts...) {
		seen[item.ID] = struct{}{}
	}
	if len(seen) != 3 {
		t.Fatalf("global pages returned %d unique artifacts, want 3", len(seen))
	}
	invalid, err := http.Get(s.URL + "/a?cursor=not-a-valid-cursor")
	if err != nil {
		t.Fatal(err)
	}
	_ = invalid.Body.Close()
	if invalid.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid cursor status=%d, want 400", invalid.StatusCode)
	}
}

func TestUnsafeRelayConfigurationRejected(t *testing.T) {
	_, err := relayserver.New(relayserver.Config{
		DataDir:        t.TempDir(),
		AllowedOrigins: []string{"*"},
	})
	if err == nil {
		t.Fatal("wildcard WebSocket origin accepted")
	}
	_, err = relayserver.New(relayserver.Config{DataDir: t.TempDir(), MaxRooms: -1})
	if err == nil {
		t.Fatal("negative room limit accepted")
	}
	_, err = relayserver.New(relayserver.Config{DataDir: t.TempDir(), ShareTTL: -time.Second})
	if err == nil {
		t.Fatal("negative share TTL accepted")
	}
	_, err = relayserver.New(relayserver.Config{DataDir: t.TempDir(), MaxVersionsPerArtifact: -1})
	if err == nil {
		t.Fatal("negative artifact version retention accepted")
	}
}

func newTestServer(t *testing.T, config relayserver.Config) *httptest.Server {
	t.Helper()
	config.DataDir = t.TempDir()
	// The relay only accepts owner-only storage roots, and Go 1.27's
	// t.TempDir creates 0777&umask.
	if err := os.Chmod(config.DataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if config.ShareMaxBytes == 0 {
		config.ShareMaxBytes = 1 << 20
	}
	if config.ArtifactMaxBytes == 0 {
		config.ArtifactMaxBytes = 1 << 20
	}
	if config.StorageMaxBytes == 0 {
		config.StorageMaxBytes = 8 << 20
	}
	if config.StorageMaxItems == 0 {
		config.StorageMaxItems = 100
	}
	service, err := relayserver.New(config)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(service.Handler())
	t.Cleanup(func() {
		service.Shutdown()
		server.Close()
	})
	return server
}

func deleteBlob(t *testing.T, url string, headers map[string]string) *http.Response {
	return sendBlob(t, http.MethodDelete, url, nil, headers)
}

func waitFor(t *testing.T, timeout time.Duration, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s", timeout)
}

func postBlob(t *testing.T, url string, data []byte, headers map[string]string) *http.Response {
	return sendBlob(t, http.MethodPost, url, data, headers)
}

func putBlob(t *testing.T, url string, data []byte, headers map[string]string) *http.Response {
	return sendBlob(t, http.MethodPut, url, data, headers)
}

func sendBlob(t *testing.T, method, url string, data []byte, headers map[string]string) *http.Response {
	t.Helper()
	request, err := http.NewRequest(method, url, bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/octet-stream")
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func getBytes(t *testing.T, url string) ([]byte, int) {
	t.Helper()
	response, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return body, response.StatusCode
}

type relayStatus struct {
	Storage struct {
		UsedBytes   int64 `json:"usedBytes"`
		MaxBytes    int64 `json:"maxBytes"`
		ObjectCount int64 `json:"objectCount"`
		MaxObjects  int64 `json:"maxObjects"`
	} `json:"storage"`
	Collab struct {
		Rooms     int `json:"rooms"`
		Peers     int `json:"peers"`
		MaxRooms  int `json:"maxRooms"`
		MaxGuests int `json:"maxGuests"`
	} `json:"collab"`
}

func TestStatusAndMetricsExposeStorageUsage(t *testing.T) {
	s := newTestServer(t, relayserver.Config{StorageMaxBytes: 1 << 10, StorageMaxItems: 7})

	status := fetchRelayStatus(t, s.URL)
	if status.Storage.UsedBytes != 0 || status.Storage.ObjectCount != 0 || status.Storage.MaxBytes != 1<<10 || status.Storage.MaxObjects != 7 {
		t.Fatalf("empty storage stats = %+v", status.Storage)
	}
	if status.Collab.Rooms != 0 || status.Collab.Peers != 0 || status.Collab.MaxRooms != 1024 || status.Collab.MaxGuests != 256 {
		t.Fatalf("empty collab stats = %+v", status.Collab)
	}

	share := postBlob(t, s.URL+"/s", bytes.Repeat([]byte{0x41}, 28), nil)
	_ = share.Body.Close()
	if share.StatusCode != http.StatusCreated {
		t.Fatalf("share upload status=%d", share.StatusCode)
	}
	status = fetchRelayStatus(t, s.URL)
	if status.Storage.UsedBytes != 28 || status.Storage.ObjectCount != 1 {
		t.Fatalf("storage stats after upload = %+v", status.Storage)
	}

	response, err := http.Get(s.URL + "/metrics")
	if err != nil {
		t.Fatal(err)
	}
	metrics, err := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("metrics status=%d err=%v", response.StatusCode, err)
	}
	if contentType := response.Header.Get("Content-Type"); !strings.HasPrefix(contentType, "text/plain; version=0.0.4") {
		t.Fatalf("metrics content-type = %q", contentType)
	}
	for _, want := range []string{
		"\n# TYPE relay_storage_used_bytes gauge\n",
		"\nrelay_storage_used_bytes 28\n",
		"\nrelay_storage_max_bytes 1024\n",
		"\nrelay_storage_objects 1\n",
		"\nrelay_storage_max_objects 7\n",
		"\nrelay_collab_rooms 0\n",
		"\nrelay_collab_max_rooms 1024\n",
		"\nrelay_collab_peers 0\n",
		"\nrelay_collab_max_guests 256\n",
	} {
		if !bytes.Contains(metrics, []byte(want)) {
			t.Fatalf("metrics missing %q:\n%s", want, metrics)
		}
	}
}

func fetchRelayStatus(t *testing.T, baseURL string) relayStatus {
	t.Helper()
	response, err := http.Get(baseURL + "/status")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status endpoint returned %d", response.StatusCode)
	}
	var status relayStatus
	if err := json.NewDecoder(response.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	return status
}
