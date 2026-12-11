// Package collabweb serves the browser guest client for omp collab rooms.
//
// Release binaries embed the built client (see the relayweb build tag) so a
// single omp-relay binary serves / without any extra files. Builds without the
// embedded client serve the operator landing page instead; --web-root can
// always point at a separately built dist directory.
package collabweb

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"regexp"
)

// Assets is the collab-web dist embedded by release builds, or nil.
var Assets fs.FS

// Meta identifies the embedded client's oh-my-pi build: the pinned commit and
// the collab wire protocol it speaks. Hosts reject guests on a different
// protocol, so operators watch this for drift.
type Meta struct {
	Ref   string `json:"ref"`
	Proto int    `json:"proto"`
}

// Metadata is the embedded client's build metadata, zero when none is embedded.
var Metadata Meta

const metadataFile = ".relay-web.json"

// parseMetadata reads the build descriptor that the client build script writes
// into dist.
func parseMetadata(assets fs.FS) (Meta, error) {
	data, err := fs.ReadFile(assets, metadataFile)
	if err != nil {
		return Meta{}, fmt.Errorf("read collab-web metadata: %w", err)
	}
	var meta Meta
	if err := json.Unmarshal(data, &meta); err != nil {
		return Meta{}, fmt.Errorf("parse collab-web metadata: %w", err)
	}
	if meta.Ref == "" || meta.Proto < 1 {
		return Meta{}, errors.New("collab-web metadata must carry ref and proto")
	}
	return meta, nil
}

// Content-hashed JS/CSS bundles keep their hash in the name, so they can be
// cached forever. Images and other assets stay revalidated: stable-named files
// such as manifest.webmanifest can also be eight lowercase characters and must
// not be pinned for a year.
var hashedBundle = regexp.MustCompile(`^/[a-z0-9]{8}\.(?:js|css)$`)

// The page holds the room key and the decrypted transcript, so it must not load
// foreign code: external scripts and frames are blocked here, and the build
// script rejects a page that references a non-relative script. Inline script
// and style stay allowed for upstream's theme bootstrap and React style
// attributes, so this policy complements the build check rather than replacing
// it.
const contentSecurityPolicy = "default-src 'none'; script-src 'self' 'unsafe-inline'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
	"font-src 'self' data:; connect-src 'self' ws: wss:; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// Handler serves the static client from assets.
func Handler(assets fs.FS) http.Handler {
	files := http.FileServerFS(assets)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/"+metadataFile {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Security-Policy", contentSecurityPolicy)
		if hashedBundle.MatchString(r.URL.Path) {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	})
}
