package collabweb_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"omp-artifacts-extension/relay/internal/collabweb"
)

func TestHandlerHidesBuildMetadata(t *testing.T) {
	assets := fstest.MapFS{
		"index.html":      {Data: []byte("index")},
		".relay-web.json": {Data: []byte(`{"ref":"abc","proto":3}`)},
	}
	recorder := httptest.NewRecorder()
	collabweb.Handler(assets).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/.relay-web.json", nil))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("metadata status = %d, want 404", recorder.Code)
	}
}
