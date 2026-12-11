// Package collabweb serves the browser guest client for omp collab rooms.
//
// Release binaries embed the built client (see the relayweb build tag) so a
// single omp-relay binary serves / without any extra files. Builds without the
// embedded client serve the operator landing page instead; --web-root can
// always point at a separately built dist directory.
package collabweb

import (
	"io/fs"
	"net/http"
	"regexp"
)

// Assets is the collab-web dist embedded by release builds, or nil.
var Assets fs.FS

// Hashed bundles keep their content hash in the name, so they can be cached
// forever. Everything else (index.html, favicons, manifest) stays revalidated.
var hashedBundle = regexp.MustCompile(`^/[a-z0-9]{8}\.[a-z0-9]+$`)

// The page holds the room key and the decrypted transcript, so it must not run
// foreign code. Upstream's analytics tag is stripped at build time; this policy
// keeps the guarantee even if a future build reintroduces one.
const contentSecurityPolicy = "default-src 'none'; script-src 'self' 'unsafe-inline'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
	"font-src 'self' data:; connect-src 'self' ws: wss:; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

// Handler serves the static client from assets.
func Handler(assets fs.FS) http.Handler {
	files := http.FileServerFS(assets)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", contentSecurityPolicy)
		if hashedBundle.MatchString(r.URL.Path) {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, r)
	})
}
