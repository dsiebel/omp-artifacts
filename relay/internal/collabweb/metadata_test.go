package collabweb

import (
	"strings"
	"testing"
	"testing/fstest"
)

func TestParseMetadata(t *testing.T) {
	assets := fstest.MapFS{
		".relay-web.json": {Data: []byte(`{"ref":"e72481be4275d2151a5fff7580d8d7eaf5b0cdec","proto":3}`)},
	}
	meta, err := parseMetadata(assets)
	if err != nil {
		t.Fatal(err)
	}
	if meta.Ref != "e72481be4275d2151a5fff7580d8d7eaf5b0cdec" || meta.Proto != 3 {
		t.Fatalf("metadata = %+v", meta)
	}
}

func TestParseMetadataRejectsIncompleteBuilds(t *testing.T) {
	cases := map[string]fstest.MapFS{
		"missing": {},
		"invalid": {".relay-web.json": {Data: []byte(`{"ref":""}`)}},
		"garbage": {".relay-web.json": {Data: []byte(`not json`)}},
	}
	for name, assets := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := parseMetadata(assets); err == nil || !strings.Contains(err.Error(), "collab-web metadata") {
				t.Fatalf("error = %v, want a metadata error", err)
			}
		})
	}
}
