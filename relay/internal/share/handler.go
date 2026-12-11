package share

import (
	"embed"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"

	"omp-artifacts-extension/relay/internal/blobstore"
	"omp-artifacts-extension/relay/internal/httpbody"
)

//go:embed web/share.html
var pages embed.FS

type Handler struct {
	store    *blobstore.Store
	maxBytes int64
}

func NewHandler(store *blobstore.Store, maxBytes int64) *Handler {
	return &Handler{store: store, maxBytes: maxBytes}
}

func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("POST /s", h.upload)
	mux.HandleFunc("GET /s/{id}/raw", h.raw)
	mux.HandleFunc("GET /s/{id}", h.view)
	mux.HandleFunc("DELETE /s/{id}", h.remove)
}

func (h *Handler) upload(w http.ResponseWriter, r *http.Request) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/octet-stream" {
		http.Error(w, "Content-Type must be application/octet-stream", http.StatusUnsupportedMediaType)
		return
	}
	data, err := httpbody.ReadLimited(w, r, h.maxBytes)
	if err != nil {
		switch httpbody.ErrorStatus(err) {
		case http.StatusRequestEntityTooLarge:
			http.Error(w, "sealed share exceeds upload limit", http.StatusRequestEntityTooLarge)
		case http.StatusRequestTimeout:
			http.Error(w, "share upload timed out", http.StatusRequestTimeout)
		default:
			http.Error(w, "could not read upload", http.StatusBadRequest)
		}
		return
	}
	if len(data) < 28 { // 12-byte IV + at least a 16-byte GCM tag
		http.Error(w, "sealed share is truncated", http.StatusBadRequest)
		return
	}
	id, err := h.store.PutShare(data)
	if err != nil {
		if errors.Is(err, blobstore.ErrQuota) {
			http.Error(w, "relay storage quota exceeded", http.StatusInsufficientStorage)
			return
		}
		http.Error(w, "could not store share", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, map[string]string{"id": id})
}

func (h *Handler) raw(w http.ResponseWriter, r *http.Request) {
	file, info, err := h.store.OpenShare(r.PathValue("id"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, file)
	}
}

func (h *Handler) view(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	file, _, err := h.store.OpenShare(id)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	_ = file.Close()
	page, err := pages.ReadFile("web/share.html")
	if err != nil {
		http.Error(w, "share viewer unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	_, _ = w.Write(page)
}

func (h *Handler) remove(w http.ResponseWriter, r *http.Request) {
	switch err := h.store.DeleteShare(r.PathValue("id")); {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, blobstore.ErrNotFound), errors.Is(err, blobstore.ErrInvalid):
		http.NotFound(w, r)
	default:
		http.Error(w, "could not delete share", http.StatusInternalServerError)
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
