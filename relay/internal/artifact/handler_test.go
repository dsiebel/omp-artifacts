package artifact

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"

	"omp-artifacts-extension/relay/internal/blobstore"
)

func TestUploadRejectsInvalidMetadataAndBody(t *testing.T) {
	mux := newTestMux(t, 64, 1<<20, 20)
	validBody := bytes.Repeat([]byte{0x42}, 28)
	validHeaders := func() map[string]string {
		return map[string]string{
			"X-Artifact-Title": "Report",
			"X-Artifact-Kind":  "md",
		}
	}

	cases := []struct {
		name        string
		contentType string
		body        []byte
		headers     map[string]string
		wantStatus  int
	}{
		{
			name:        "wrong content type",
			contentType: "text/plain",
			body:        validBody,
			headers:     validHeaders(),
			wantStatus:  http.StatusUnsupportedMediaType,
		},
		{
			name:        "truncated ciphertext",
			contentType: "application/octet-stream",
			body:        validBody[:27],
			headers:     validHeaders(),
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "missing title",
			contentType: "application/octet-stream",
			body:        validBody,
			headers:     map[string]string{"X-Artifact-Kind": "md"},
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "control-only title",
			contentType: "application/octet-stream",
			body:        validBody,
			headers:     map[string]string{"X-Artifact-Title": "\x00\x01", "X-Artifact-Kind": "md"},
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "title over 200 runes",
			contentType: "application/octet-stream",
			body:        validBody,
			headers:     map[string]string{"X-Artifact-Title": strings.Repeat("a", 201), "X-Artifact-Kind": "md"},
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "note over 300 runes",
			contentType: "application/octet-stream",
			body:        validBody,
			headers: map[string]string{
				"X-Artifact-Title": "Report",
				"X-Artifact-Kind":  "md",
				"X-Artifact-Note":  strings.Repeat("n", 301),
			},
			wantStatus: http.StatusBadRequest,
		},
		{
			name:        "unknown kind",
			contentType: "application/octet-stream",
			body:        validBody,
			headers:     map[string]string{"X-Artifact-Title": "Report", "X-Artifact-Kind": "exe"},
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "malformed title percent encoding",
			contentType: "application/octet-stream",
			body:        validBody,
			headers:     map[string]string{"X-Artifact-Title": "UTF-8''%E5%AD%ZZ", "X-Artifact-Kind": "md"},
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "invalid UTF-8 in decoded title",
			contentType: "application/octet-stream",
			body:        validBody,
			headers:     map[string]string{"X-Artifact-Title": "UTF-8''%C3%28", "X-Artifact-Kind": "md"},
			wantStatus:  http.StatusBadRequest,
		},
		{
			name:        "malformed note percent encoding",
			contentType: "application/octet-stream",
			body:        validBody,
			headers: map[string]string{
				"X-Artifact-Title": "Report",
				"X-Artifact-Kind":  "md",
				"X-Artifact-Note":  "UTF-8''%ZZ",
			},
			wantStatus: http.StatusBadRequest,
		},
		{
			name:        "invalid UTF-8 in decoded note",
			contentType: "application/octet-stream",
			body:        validBody,
			headers: map[string]string{
				"X-Artifact-Title": "Report",
				"X-Artifact-Kind":  "md",
				"X-Artifact-Note":  "UTF-8''%C3%28",
			},
			wantStatus: http.StatusBadRequest,
		},
		{
			name:        "body over upload limit",
			contentType: "application/octet-stream",
			body:        bytes.Repeat([]byte{1}, 65),
			headers:     validHeaders(),
			wantStatus:  http.StatusRequestEntityTooLarge,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			response := request(mux, http.MethodPost, "/a", tc.body, tc.headers, tc.contentType)
			if response.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%q", response.Code, tc.wantStatus, response.Body.String())
			}
		})
	}
	if body, status := get(mux, "/a"); status != http.StatusOK || !strings.Contains(body, `"artifacts":[]`) {
		t.Fatalf("rejected uploads left artifacts in the store: status=%d body=%s", status, body)
	}

	response := request(mux, http.MethodPost, "/a", validBody, map[string]string{
		"X-Artifact-Title": "  A\x00B\tC  ",
		"X-Artifact-Kind":  " MD ",
		"X-Artifact-Note":  "  n\x00ote\t ",
	}, "application/octet-stream")
	if response.Code != http.StatusCreated {
		t.Fatalf("valid upload status = %d; body=%q", response.Code, response.Body.String())
	}
	receipt := decode[uploadReceipt](t, response)
	metaBytes, status := get(mux, "/a/"+receipt.ID+"/meta")
	if status != http.StatusOK {
		t.Fatalf("metadata status = %d", status)
	}
	manifest := decode[artifactManifest](t, metaBytes)
	if manifest.Title != "ABC" || manifest.Kind != "md" || len(manifest.Versions) != 1 || manifest.Versions[0].Note != "note" {
		t.Fatalf("normalized metadata = %+v", manifest)
	}
	raw, status := get(mux, "/a/"+receipt.ID+"/raw")
	if status != http.StatusOK || !bytes.Equal([]byte(raw), validBody) {
		t.Fatalf("raw upload status=%d bytes=%x", status, raw)
	}
}

func TestArtifactHeadersDecodeUTF8PercentEncoding(t *testing.T) {
	mux := newTestMux(t, 1<<20, 1<<20, 20)
	body := bytes.Repeat([]byte{0x42}, 28)
	title := "季度报告"
	note := "café — 初版"
	encoded := func(value string) string {
		return "UTF-8''" + url.PathEscape(value)
	}

	created := request(mux, http.MethodPost, "/a", body, map[string]string{
		"X-Artifact-Title": encoded(title),
		"X-Artifact-Kind":  "md",
		"X-Artifact-Note":  encoded(note),
	}, "application/octet-stream")
	if created.Code != http.StatusCreated {
		t.Fatalf("encoded create status = %d; body=%q", created.Code, created.Body.String())
	}
	receipt := decode[uploadReceipt](t, created)
	metaBytes, status := get(mux, "/a/"+receipt.ID+"/meta")
	if status != http.StatusOK {
		t.Fatalf("encoded create metadata status = %d", status)
	}
	manifest := decode[artifactManifest](t, metaBytes)
	if manifest.Title != title || manifest.Kind != "md" || len(manifest.Versions) != 1 ||
		manifest.Versions[0].Title != title || manifest.Versions[0].Note != note {
		t.Fatalf("encoded create metadata = %+v", manifest)
	}

	rawTitle := "季度报告 v2"
	rawNote := "café — 更新"
	updated := request(mux, http.MethodPut, "/a/"+receipt.ID, body, map[string]string{
		"X-Artifact-Title":       rawTitle,
		"X-Artifact-Kind":        "md",
		"X-Artifact-Note":        rawNote,
		"X-Artifact-Write-Token": receipt.WriteToken,
	}, "application/octet-stream")
	if updated.Code != http.StatusCreated {
		t.Fatalf("raw UTF-8 update status = %d; body=%q", updated.Code, updated.Body.String())
	}
	metaBytes, status = get(mux, "/a/"+receipt.ID+"/meta")
	if status != http.StatusOK {
		t.Fatalf("raw UTF-8 update metadata status = %d", status)
	}
	manifest = decode[artifactManifest](t, metaBytes)
	if manifest.Title != rawTitle || len(manifest.Versions) != 2 ||
		manifest.Versions[1].Title != rawTitle || manifest.Versions[1].Note != rawNote {
		t.Fatalf("raw UTF-8 update metadata = %+v", manifest)
	}

	encodedUpdateTitle := "季度报告 v3"
	encodedUpdateNote := "café — 再更新"
	encodedUpdate := request(mux, http.MethodPut, "/a/"+receipt.ID, body, map[string]string{
		"X-Artifact-Title":       encoded(encodedUpdateTitle),
		"X-Artifact-Kind":        "md",
		"X-Artifact-Note":        encoded(encodedUpdateNote),
		"X-Artifact-Write-Token": receipt.WriteToken,
	}, "application/octet-stream")
	if encodedUpdate.Code != http.StatusCreated {
		t.Fatalf("encoded update status = %d; body=%q", encodedUpdate.Code, encodedUpdate.Body.String())
	}
	metaBytes, status = get(mux, "/a/"+receipt.ID+"/meta")
	if status != http.StatusOK {
		t.Fatalf("encoded update metadata status = %d", status)
	}
	manifest = decode[artifactManifest](t, metaBytes)
	if manifest.Title != encodedUpdateTitle || len(manifest.Versions) != 3 ||
		manifest.Versions[2].Title != encodedUpdateTitle || manifest.Versions[2].Note != encodedUpdateNote {
		t.Fatalf("encoded update metadata = %+v", manifest)
	}
}

func TestWriteTokenAndVersionViewRoutes(t *testing.T) {
	mux := newTestMux(t, 1<<20, 1<<20, 20)
	v1 := bytes.Repeat([]byte{0x11}, 28)
	create := request(mux, http.MethodPost, "/a", v1, map[string]string{
		"X-Artifact-Title": "Report",
		"X-Artifact-Kind":  "md",
	}, "application/octet-stream")
	if create.Code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%q", create.Code, create.Body.String())
	}
	created := decode[uploadReceipt](t, create)
	if created.WriteToken == "" {
		t.Fatal("create response did not include a write token")
	}
	wrongToken := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x77}, 16))

	updateCases := []struct {
		name  string
		token string
		want  int
	}{
		{name: "missing token", token: "", want: http.StatusForbidden},
		{name: "malformed token", token: "not*valid", want: http.StatusForbidden},
		{name: "short token", token: base64.RawURLEncoding.EncodeToString([]byte("short")), want: http.StatusForbidden},
		{name: "wrong token", token: wrongToken, want: http.StatusForbidden},
	}
	for _, tc := range updateCases {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{
				"X-Artifact-Title": "Report",
				"X-Artifact-Kind":  "md",
			}
			if tc.token != "" {
				headers["X-Artifact-Write-Token"] = tc.token
			}
			response := request(mux, http.MethodPut, "/a/"+created.ID, bytes.Repeat([]byte{0x22}, 28), headers, "application/octet-stream")
			if response.Code != tc.want {
				t.Fatalf("status = %d, want %d; body=%q", response.Code, tc.want, response.Body.String())
			}
		})
	}

	v2 := bytes.Repeat([]byte{0x22}, 28)
	v3 := bytes.Repeat([]byte{0x33}, 28)
	for _, update := range []struct {
		label string
		body  []byte
	}{{"v2", v2}, {"v3", v3}} {
		response := request(mux, http.MethodPut, "/a/"+created.ID, update.body, map[string]string{
			"X-Artifact-Title":       "Report " + update.label,
			"X-Artifact-Kind":        "md",
			"X-Artifact-Note":        update.label,
			"X-Artifact-Write-Token": created.WriteToken,
		}, "application/octet-stream")
		if response.Code != http.StatusCreated {
			t.Fatalf("append %s status = %d; body=%q", update.label, response.Code, response.Body.String())
		}
	}
	deleted := request(mux, http.MethodDelete, "/a/"+created.ID+"/v/2", nil, map[string]string{
		"X-Artifact-Write-Token": created.WriteToken,
	}, "")
	if deleted.Code != http.StatusNoContent {
		t.Fatalf("delete v2 status = %d; body=%q", deleted.Code, deleted.Body.String())
	}

	page, status := get(mux, "/a/"+created.ID)
	if status != http.StatusOK {
		t.Fatalf("latest view status = %d", status)
	}
	for _, want := range []string{
		`<script src="/a/viewer.js"></script>`,
		"topbar",
	} {
		if !strings.Contains(page, want) {
			t.Fatalf("viewer page missing %q", want)
		}
	}
	if strings.Contains(page, "/*{{chrome}}*/") {
		t.Fatal("viewer page still contains the chrome stylesheet marker")
	}

	latestPage := getHeadered(mux, "/a/"+created.ID)
	if latestPage.Code != http.StatusOK {
		t.Fatalf("viewer status = %d", latestPage.Code)
	}
	if latestPage.Header().Get("Cache-Control") != "no-store" ||
		latestPage.Header().Get("Referrer-Policy") != "no-referrer" ||
		latestPage.Header().Get("X-Content-Type-Options") != "nosniff" ||
		!strings.Contains(latestPage.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("viewer security headers = %v", latestPage.Header())
	}

	// Version numbers stay monotonic across deletion, so v3 must still render
	// even though only two versions remain.
	if response := getHeadered(mux, "/a/"+created.ID+"/v/3"); response.Code != http.StatusOK {
		t.Fatalf("valid version view status = %d, want 200", response.Code)
	}
	for _, path := range []string{
		"/a/" + created.ID + "/v/2",
		"/a/" + created.ID + "/v/4",
		"/a/" + created.ID + "/v/0",
		"/a/" + created.ID + "/v/nope",
	} {
		if response := getHeadered(mux, path); response.Code != http.StatusNotFound {
			t.Fatalf("%s status = %d, want 404", path, response.Code)
		}
	}

	raw := getHeadered(mux, "/a/"+created.ID+"/raw")
	if raw.Code != http.StatusOK || !bytes.Equal(raw.Body.Bytes(), v3) {
		t.Fatalf("latest raw status=%d bytes=%x", raw.Code, raw.Body.Bytes())
	}
	if raw.Header().Get("Content-Type") != "application/octet-stream" ||
		raw.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" ||
		raw.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("raw headers = %v", raw.Header())
	}
	head := request(mux, http.MethodHead, "/a/"+created.ID+"/raw", nil, nil, "")
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Length") == "" {
		t.Fatalf("HEAD raw status=%d bodyLen=%d headers=%v", head.Code, head.Body.Len(), head.Header())
	}
	killedRaw := getHeadered(mux, "/a/"+created.ID+"/v/2/raw")
	if killedRaw.Code != http.StatusNotFound {
		t.Fatalf("deleted version raw status = %d, want 404", killedRaw.Code)
	}

	script := getHeadered(mux, "/a/viewer.js")
	if script.Code != http.StatusOK || script.Body.Len() == 0 ||
		script.Header().Get("Cache-Control") != "no-store" ||
		script.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("viewer.js status=%d len=%d headers=%v", script.Code, script.Body.Len(), script.Header())
	}
}

func TestUploadAcceptsZipKind(t *testing.T) {
	mux := newTestMux(t, 64, 1<<20, 20)
	body := bytes.Repeat([]byte{0x42}, 28)
	created := request(mux, http.MethodPost, "/a", body, map[string]string{
		"X-Artifact-Title": "Bundle",
		"X-Artifact-Kind":  "zip",
	}, "application/octet-stream")
	if created.Code != http.StatusCreated {
		t.Fatalf("zip upload status = %d; body=%q", created.Code, created.Body.String())
	}
	receipt := decode[uploadReceipt](t, created)
	meta, status := get(mux, "/a/"+receipt.ID+"/meta")
	if status != http.StatusOK {
		t.Fatalf("zip metadata status = %d; body=%q", status, meta)
	}
	manifest := decode[struct {
		Kind string `json:"kind"`
	}](t, meta)
	if manifest.Kind != "zip" {
		t.Fatalf("zip artifact kind = %q, want zip", manifest.Kind)
	}
}

func TestQuotaExceededReturnsInsufficientStorage(t *testing.T) {
	mux := newTestMux(t, 64, 30, 20)
	created := request(mux, http.MethodPost, "/a", bytes.Repeat([]byte{1}, 28), map[string]string{
		"X-Artifact-Title": "first",
		"X-Artifact-Kind":  "md",
	}, "application/octet-stream")
	if created.Code != http.StatusCreated {
		t.Fatalf("first upload status = %d; body=%q", created.Code, created.Body.String())
	}
	overCreate := request(mux, http.MethodPost, "/a", bytes.Repeat([]byte{2}, 28), map[string]string{
		"X-Artifact-Title": "second",
		"X-Artifact-Kind":  "md",
	}, "application/octet-stream")
	if overCreate.Code != http.StatusInsufficientStorage || !strings.Contains(overCreate.Body.String(), "quota") {
		t.Fatalf("over-quota create status=%d body=%q", overCreate.Code, overCreate.Body.String())
	}
	receipt := decode[uploadReceipt](t, created)
	overUpdate := request(mux, http.MethodPut, "/a/"+receipt.ID, bytes.Repeat([]byte{2}, 28), map[string]string{
		"X-Artifact-Title":       "first",
		"X-Artifact-Kind":        "md",
		"X-Artifact-Write-Token": receipt.WriteToken,
	}, "application/octet-stream")
	if overUpdate.Code != http.StatusInsufficientStorage {
		t.Fatalf("over-quota update status=%d body=%q", overUpdate.Code, overUpdate.Body.String())
	}
}

type uploadReceipt struct {
	ID         string `json:"id"`
	Version    int    `json:"version"`
	WriteToken string `json:"writeToken"`
}

type artifactManifest struct {
	Title    string `json:"title"`
	Kind     string `json:"kind"`
	Versions []struct {
		Version int    `json:"version"`
		Title   string `json:"title"`
		Note    string `json:"note"`
	} `json:"versions"`
}

func newTestMux(t *testing.T, handlerMaxBytes, storageMaxBytes, storageMaxObjects int64) *http.ServeMux {
	t.Helper()
	root := t.TempDir()
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	store, err := blobstore.New(blobstore.Config{
		Root:       root,
		MaxBytes:   storageMaxBytes,
		MaxObjects: storageMaxObjects,
	})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	NewHandler(store, handlerMaxBytes).Register(mux)
	return mux
}

func request(mux http.Handler, method, path string, body []byte, headers map[string]string, contentType string) *httptest.ResponseRecorder {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, req)
	return recorder
}

func get(mux http.Handler, path string) (string, int) {
	recorder := getHeadered(mux, path)
	return recorder.Body.String(), recorder.Code
}

func getHeadered(mux http.Handler, path string) *httptest.ResponseRecorder {
	return request(mux, http.MethodGet, path, nil, nil, "")
}

func decode[T any](t *testing.T, value any) T {
	t.Helper()
	var out T
	var data []byte
	switch v := value.(type) {
	case string:
		data = []byte(v)
	case *httptest.ResponseRecorder:
		data = v.Body.Bytes()
	default:
		t.Fatalf("unsupported decode input %T", value)
	}
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("decode JSON: %v; body=%s", err, data)
	}
	return out
}
