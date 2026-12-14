package artifact

import (
	"bytes"
	"strings"
	"testing"
)

func TestViewerPageInlinesSharedChrome(t *testing.T) {
	page, err := viewerPage()
	if err != nil {
		t.Fatalf("viewerPage: %v", err)
	}
	if bytes.Contains(page, chromeMarker) || bytes.Contains(page, modeMarker) {
		t.Fatal("viewer page markers were not replaced")
	}
	for _, want := range []string{
		`class="topbar"`,
		`id="content"`,
		`--bar-h`,
		`src="/a/viewer.js"`,
	} {
		if !strings.Contains(string(page), want) {
			t.Fatalf("viewer page does not contain %q", want)
		}
	}
	if strings.Contains(string(page), `<link rel="stylesheet"`) {
		t.Fatal("viewer page must inline the shared chrome stylesheet")
	}
}

func TestViewerScriptServesSharedClient(t *testing.T) {
	script, err := pages.ReadFile("web/viewer.js")
	if err != nil {
		t.Fatalf("read viewer.js: %v", err)
	}
	for _, want := range []string{"AES-GCM", `name="artifact-mode"`, "/meta", "srcdoc"} {
		if !strings.Contains(string(script), want) {
			t.Fatalf("viewer.js does not contain %q", want)
		}
	}
}
