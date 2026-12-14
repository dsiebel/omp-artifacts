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
	if bytes.Contains(page, chromeMarker) {
		t.Fatal("shared chrome marker was not replaced")
	}
	for _, want := range []string{
		`class="topbar"`,
		`id="content"`,
		`--bar-h`,
		`id="menu"`,
		"AES-GCM",
	} {
		if !strings.Contains(string(page), want) {
			t.Fatalf("viewer page does not contain %q", want)
		}
	}
	if strings.Contains(string(page), `<link rel="stylesheet"`) {
		t.Fatal("viewer page must inline the shared chrome stylesheet")
	}
}
