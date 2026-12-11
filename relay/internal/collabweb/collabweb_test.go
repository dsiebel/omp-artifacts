package collabweb_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"omp-artifacts-extension/relay/internal/collabweb"
)

func TestHandlerServesIndexWithPolicy(t *testing.T) {
	assets := fstest.MapFS{
		"index.html": {Data: []byte("<div id=root></div>")},
	}
	recorder := httptest.NewRecorder()
	collabweb.Handler(assets).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/", nil))

	response := recorder.Result()
	body, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK || !strings.Contains(string(body), `id=root`) {
		t.Fatalf("index status=%d body=%q", response.StatusCode, body)
	}
	if policy := response.Header.Get("Content-Security-Policy"); !strings.Contains(policy, "connect-src 'self' ws: wss:") {
		t.Fatalf("content security policy = %q", policy)
	}
	if cache := response.Header.Get("Cache-Control"); cache != "no-cache" {
		t.Fatalf("index cache control = %q", cache)
	}
}

func TestHandlerCachesHashedBundlesOnly(t *testing.T) {
	assets := fstest.MapFS{
		"index.html":           {Data: []byte("index")},
		"a1b2c3d4.js":          {Data: []byte("bundle")},
		"a1b2c3d4.css":         {Data: []byte("styles")},
		"a1b2c3d4.png":         {Data: []byte("image")},
		"favicon.ico":          {Data: []byte("icon")},
		"manifest.webmanifest": {Data: []byte("{}")},
	}
	handler := collabweb.Handler(assets)

	cases := map[string]string{
		"/a1b2c3d4.js":          "public, max-age=31536000, immutable",
		"/a1b2c3d4.css":         "public, max-age=31536000, immutable",
		"/a1b2c3d4.png":         "no-cache",
		"/favicon.ico":          "no-cache",
		"/manifest.webmanifest": "no-cache",
	}
	for path, want := range cases {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s status=%d", path, recorder.Code)
		}
		if cache := recorder.Header().Get("Cache-Control"); cache != want {
			t.Fatalf("%s cache control=%q, want %q", path, cache, want)
		}
	}
}
