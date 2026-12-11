//go:build !relayweb

package collabweb

// Assets stays nil: this build carries no browser guest client. Use a release
// binary, build with -tags relayweb, or pass --web-root.
