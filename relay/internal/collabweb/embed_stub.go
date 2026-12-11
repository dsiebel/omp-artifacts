//go:build !relayweb

package collabweb

// Assets and Metadata stay zero: this build carries no browser guest client.
// Use a release binary, build with -tags relayweb, or pass --web-root.
