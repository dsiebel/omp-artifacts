package share

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"omp-artifacts-extension/relay/internal/blobstore"
)

func TestShareUploadViewRawAndDeleteLifecycle(t *testing.T) {
	mux := newTestMux(t, 64, 1<<20, 20)
	sealed := bytes.Repeat([]byte{0x51}, 28)

	invalidCases := []struct {
		name        string
		contentType string
		body        []byte
		wantStatus  int
	}{
		{name: "wrong content type", contentType: "text/plain", body: sealed, wantStatus: http.StatusUnsupportedMediaType},
		{name: "truncated share", contentType: "application/octet-stream", body: sealed[:27], wantStatus: http.StatusBadRequest},
		{name: "oversized share", contentType: "application/octet-stream", body: bytes.Repeat([]byte{1}, 65), wantStatus: http.StatusRequestEntityTooLarge},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			response := request(mux, http.MethodPost, "/s", tc.body, tc.contentType)
			if response.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%q", response.Code, tc.wantStatus, response.Body.String())
			}
		})
	}

	created := request(mux, http.MethodPost, "/s", sealed, "application/octet-stream")
	if created.Code != http.StatusCreated {
		t.Fatalf("upload status = %d; body=%q", created.Code, created.Body.String())
	}
	if cache := created.Header().Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("upload cache control = %q, want no-store", cache)
	}
	var receipt struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(created.Body.Bytes(), &receipt); err != nil || len(receipt.ID) < 10 {
		t.Fatalf("upload receipt = %q, err=%v", created.Body.String(), err)
	}

	page := request(mux, http.MethodGet, "/s/"+receipt.ID, nil, "")
	if page.Code != http.StatusOK || !strings.Contains(page.Body.String(), "DecompressionStream") {
		t.Fatalf("share viewer status=%d body=%q", page.Code, page.Body.String())
	}
	if page.Header().Get("Referrer-Policy") != "no-referrer" ||
		page.Header().Get("X-Content-Type-Options") != "nosniff" ||
		page.Header().Get("Cache-Control") != "no-store" ||
		!strings.Contains(page.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("share viewer headers = %v", page.Header())
	}

	raw := request(mux, http.MethodGet, "/s/"+receipt.ID+"/raw", nil, "")
	if raw.Code != http.StatusOK || !bytes.Equal(raw.Body.Bytes(), sealed) {
		t.Fatalf("share raw status=%d body=%x", raw.Code, raw.Body.Bytes())
	}
	if raw.Header().Get("Content-Type") != "application/octet-stream" ||
		raw.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" ||
		raw.Header().Get("X-Content-Type-Options") != "nosniff" ||
		raw.Header().Get("Content-Length") == "" {
		t.Fatalf("share raw headers = %v", raw.Header())
	}
	head := request(mux, http.MethodHead, "/s/"+receipt.ID+"/raw", nil, "")
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Length") == "" {
		t.Fatalf("share HEAD status=%d bodyLen=%d headers=%v", head.Code, head.Body.Len(), head.Header())
	}

	if response := request(mux, http.MethodGet, "/s/bad!id/raw", nil, ""); response.Code != http.StatusNotFound {
		t.Fatalf("invalid share id status = %d, want 404", response.Code)
	}
	if response := request(mux, http.MethodDelete, "/s/"+receipt.ID, nil, ""); response.Code != http.StatusNoContent {
		t.Fatalf("delete share status = %d; body=%q", response.Code, response.Body.String())
	}
	for _, path := range []string{"/s/" + receipt.ID, "/s/" + receipt.ID + "/raw"} {
		if response := request(mux, http.MethodGet, path, nil, ""); response.Code != http.StatusNotFound {
			t.Fatalf("deleted %s status = %d, want 404", path, response.Code)
		}
	}
	if response := request(mux, http.MethodDelete, "/s/"+receipt.ID, nil, ""); response.Code != http.StatusNotFound {
		t.Fatalf("second delete status = %d, want 404", response.Code)
	}
}

func TestShareQuotaExceededReturnsInsufficientStorage(t *testing.T) {
	mux := newTestMux(t, 64, 30, 20)
	first := request(mux, http.MethodPost, "/s", bytes.Repeat([]byte{1}, 28), "application/octet-stream")
	if first.Code != http.StatusCreated {
		t.Fatalf("first upload status = %d; body=%q", first.Code, first.Body.String())
	}
	over := request(mux, http.MethodPost, "/s", bytes.Repeat([]byte{2}, 28), "application/octet-stream")
	if over.Code != http.StatusInsufficientStorage || !strings.Contains(over.Body.String(), "quota") {
		t.Fatalf("over-quota upload status=%d body=%q", over.Code, over.Body.String())
	}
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

func request(mux http.Handler, method, path string, body []byte, contentType string) *httptest.ResponseRecorder {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, req)
	return recorder
}
