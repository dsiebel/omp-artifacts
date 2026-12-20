package artifact

import (
	"bytes"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"omp-artifacts-extension/relay/internal/blobstore"
	"omp-artifacts-extension/relay/internal/httpbody"
)

//go:embed web/viewer.html web/chrome.css web/viewer.js
var pages embed.FS

// The viewer page inlines its stylesheet and loads web/viewer.js, both served
// from the embedded filesystem; the extension has no local viewer.
var chromeMarker = []byte("/*{{chrome}}*/")

func viewerPage() ([]byte, error) {
	page, err := pages.ReadFile("web/viewer.html")
	if err != nil {
		return nil, err
	}
	if !bytes.Contains(page, chromeMarker) {
		return nil, errors.New("viewer.html is missing the shared chrome stylesheet marker")
	}
	chrome, err := pages.ReadFile("web/chrome.css")
	if err != nil {
		return nil, err
	}
	return bytes.Replace(page, chromeMarker, chrome, 1), nil
}

var allowedKinds = map[string]struct{}{
	"md": {}, "html": {}, "svg": {}, "csv": {}, "txt": {}, "json": {},
	"png": {}, "jpeg": {}, "gif": {}, "webp": {}, "zip": {},
}
var artifactTitleControl = regexp.MustCompile(`[\x00-\x1f\x7f]`)

type Handler struct {
	store    *blobstore.Store
	maxBytes int64
}

func NewHandler(store *blobstore.Store, maxBytes int64) *Handler {
	return &Handler{store: store, maxBytes: maxBytes}
}

func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /a", h.list)
	mux.HandleFunc("POST /a", h.create)
	mux.HandleFunc("PUT /a/{id}", h.addVersion)
	mux.HandleFunc("DELETE /a/{id}", h.remove)
	mux.HandleFunc("DELETE /a/{id}/v/{version}", h.removeVersion)
	mux.HandleFunc("GET /a/viewer.js", h.viewerScript)
	mux.HandleFunc("GET /a/{id}/meta", h.metadata)
	mux.HandleFunc("GET /a/{id}/raw", h.rawLatest)
	mux.HandleFunc("GET /a/{id}/v/{version}/raw", h.rawVersion)
	mux.HandleFunc("GET /a/{id}/v/{version}", h.view)
	mux.HandleFunc("GET /a/{id}", h.view)
}

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	limit := 0
	if value := r.URL.Query().Get("limit"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil {
			http.Error(w, "limit must be an integer between 1 and 500", http.StatusBadRequest)
			return
		}
		limit = parsed
	}
	artifacts, nextCursor, err := h.store.ListArtifacts(limit, r.URL.Query().Get("cursor"))
	if err != nil {
		if errors.Is(err, blobstore.ErrInvalidCursor) {
			http.Error(w, "invalid artifact list cursor or limit", http.StatusBadRequest)
		} else {
			http.Error(w, "could not list artifacts", http.StatusInternalServerError)
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"artifacts": artifacts, "nextCursor": nextCursor})
}

func (h *Handler) create(w http.ResponseWriter, r *http.Request) {
	title, kind, note, err := artifactHeaders(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	data, ok := h.readSealedBody(w, r)
	if !ok {
		return
	}
	writeToken := make([]byte, 16)
	if _, err := rand.Read(writeToken); err != nil {
		http.Error(w, "could not create artifact write token", http.StatusInternalServerError)
		return
	}
	manifest, err := h.store.CreateArtifact(title, kind, note, data, writeToken)
	if err != nil {
		h.writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"id": manifest.ID, "version": 1, "url": "/a/" + manifest.ID,
		"writeToken": base64.RawURLEncoding.EncodeToString(writeToken),
	})
}

func (h *Handler) addVersion(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validID(id) {
		http.NotFound(w, r)
		return
	}
	writeToken, ok := artifactWriteToken(w, r)
	if !ok {
		return
	}
	if err := h.store.VerifyArtifactWriteToken(id, writeToken); err != nil {
		h.writeStoreError(w, err)
		return
	}
	title, kind, note, err := artifactHeaders(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	data, ok := h.readSealedBody(w, r)
	if !ok {
		return
	}
	manifest, err := h.store.AddArtifactVersion(id, title, kind, note, data, writeToken)
	if err != nil {
		h.writeStoreError(w, err)
		return
	}
	version := manifest.Versions[len(manifest.Versions)-1].Version
	writeJSON(w, http.StatusCreated, map[string]any{"id": manifest.ID, "version": version, "url": "/a/" + manifest.ID})
}

func (h *Handler) remove(w http.ResponseWriter, r *http.Request) {
	writeToken, ok := artifactWriteToken(w, r)
	if !ok {
		return
	}
	if err := h.store.DeleteArtifact(r.PathValue("id"), writeToken); err != nil {
		h.writeStoreError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) removeVersion(w http.ResponseWriter, r *http.Request) {
	version, err := strconv.Atoi(r.PathValue("version"))
	if err != nil || version < 1 {
		http.NotFound(w, r)
		return
	}
	writeToken, ok := artifactWriteToken(w, r)
	if !ok {
		return
	}
	if _, err := h.store.DeleteArtifactVersion(r.PathValue("id"), version, writeToken); err != nil {
		if errors.Is(err, blobstore.ErrLastVersion) {
			http.Error(w, "cannot delete the only artifact version; delete the artifact instead", http.StatusConflict)
			return
		}
		h.writeStoreError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func artifactWriteToken(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	writeToken, err := base64.RawURLEncoding.DecodeString(r.Header.Get("X-Artifact-Write-Token"))
	if err != nil || len(writeToken) != 16 {
		http.Error(w, "a valid X-Artifact-Write-Token is required", http.StatusForbidden)
		return nil, false
	}
	return writeToken, true
}

func (h *Handler) readSealedBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/octet-stream" {
		http.Error(w, "Content-Type must be application/octet-stream", http.StatusUnsupportedMediaType)
		return nil, false
	}
	data, err := httpbody.ReadLimited(w, r, h.maxBytes)
	if err != nil {
		switch httpbody.ErrorStatus(err) {
		case http.StatusRequestEntityTooLarge:
			http.Error(w, "encrypted artifact exceeds upload limit", http.StatusRequestEntityTooLarge)
		case http.StatusRequestTimeout:
			http.Error(w, "artifact upload timed out", http.StatusRequestTimeout)
		default:
			http.Error(w, "could not read upload", http.StatusBadRequest)
		}
		return nil, false
	}
	if len(data) < 28 {
		http.Error(w, "encrypted artifact is truncated", http.StatusBadRequest)
		return nil, false
	}
	return data, true
}

func decodeHeaderValue(header, value string) (string, error) {
	const prefix = "UTF-8''"
	if len(value) >= len(prefix) && strings.EqualFold(value[:len(prefix)], prefix) {
		decoded, err := url.PathUnescape(value[len(prefix):])
		if err != nil {
			return "", fmt.Errorf("%s has malformed percent-encoding", header)
		}
		if !utf8.ValidString(decoded) {
			return "", fmt.Errorf("%s is not valid UTF-8", header)
		}
		return decoded, nil
	}
	return value, nil
}

func artifactHeaders(r *http.Request) (string, string, string, error) {
	rawTitle, err := decodeHeaderValue("X-Artifact-Title", r.Header.Get("X-Artifact-Title"))
	if err != nil {
		return "", "", "", err
	}
	title := strings.TrimSpace(artifactTitleControl.ReplaceAllString(rawTitle, ""))
	if title == "" || !utf8.ValidString(title) || len([]rune(title)) > 200 {
		return "", "", "", errors.New("X-Artifact-Title must contain 1 to 200 printable characters")
	}
	kind := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Artifact-Kind")))
	if _, ok := allowedKinds[kind]; !ok {
		return "", "", "", errors.New("X-Artifact-Kind must be one of md, html, svg, csv, txt, json, png, jpeg, gif, webp, zip")
	}
	rawNote, err := decodeHeaderValue("X-Artifact-Note", r.Header.Get("X-Artifact-Note"))
	if err != nil {
		return "", "", "", err
	}
	note := strings.TrimSpace(artifactTitleControl.ReplaceAllString(rawNote, ""))
	if !utf8.ValidString(note) {
		return "", "", "", errors.New("X-Artifact-Note must be valid UTF-8")
	}
	if len([]rune(note)) > 300 {
		return "", "", "", errors.New("X-Artifact-Note cannot exceed 300 characters")
	}
	return title, kind, note, nil
}

func (h *Handler) metadata(w http.ResponseWriter, r *http.Request) {
	manifest, err := h.store.GetArtifact(r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, manifest)
}

func (h *Handler) rawLatest(w http.ResponseWriter, r *http.Request) {
	manifest, err := h.store.GetArtifact(r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, err)
		return
	}
	h.rawVersionNumber(w, r, manifest.ID, manifest.Versions[len(manifest.Versions)-1].Version)
}

func (h *Handler) rawVersion(w http.ResponseWriter, r *http.Request) {
	version, err := strconv.Atoi(r.PathValue("version"))
	if err != nil || version < 1 {
		http.NotFound(w, r)
		return
	}
	h.rawVersionNumber(w, r, r.PathValue("id"), version)
}

func (h *Handler) rawVersionNumber(w http.ResponseWriter, r *http.Request, id string, version int) {
	file, info, err := h.store.OpenArtifactVersion(id, version)
	if err != nil {
		h.writeStoreError(w, err)
		return
	}
	defer file.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("Content-Disposition", "inline")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, file)
	}
}

func (h *Handler) viewerScript(w http.ResponseWriter, r *http.Request) {
	script, err := pages.ReadFile("web/viewer.js")
	if err != nil {
		http.Error(w, "artifact viewer unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.Method != http.MethodHead {
		_, _ = w.Write(script)
	}
}

func (h *Handler) view(w http.ResponseWriter, r *http.Request) {
	manifest, err := h.store.GetArtifact(r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, err)
		return
	}
	if raw := r.PathValue("version"); raw != "" {
		version, err := strconv.Atoi(raw)
		if err != nil || version < 1 {
			http.NotFound(w, r)
			return
		}
		found := false
		for _, entry := range manifest.Versions {
			if entry.Version == version {
				found = true
				break
			}
		}
		if !found {
			http.NotFound(w, r)
			return
		}
	}
	page, err := viewerPage()
	if err != nil {
		http.Error(w, "artifact viewer unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline' blob: data:; style-src 'self' 'unsafe-inline' blob: data:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; frame-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(page)
}

func (h *Handler) writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, blobstore.ErrNotFound), errors.Is(err, blobstore.ErrInvalid):
		http.Error(w, "not found", http.StatusNotFound)
	case errors.Is(err, blobstore.ErrUnauthorized):
		http.Error(w, "invalid artifact authorization token", http.StatusForbidden)
	case errors.Is(err, blobstore.ErrQuota):
		http.Error(w, "relay storage quota exceeded", http.StatusInsufficientStorage)
	default:
		http.Error(w, "artifact storage error", http.StatusInternalServerError)
	}
}

func validID(id string) bool {
	if len(id) < 10 || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
