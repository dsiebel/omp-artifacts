//go:build relayweb

package collabweb

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var dist embed.FS

func init() {
	sub, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
	meta, err := parseMetadata(sub)
	if err != nil {
		panic(err)
	}
	Assets = sub
	Metadata = meta
}
