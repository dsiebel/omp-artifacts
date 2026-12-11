package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"omp-artifacts-extension/relay/internal/artifact"
	"omp-artifacts-extension/relay/internal/blobstore"
	"omp-artifacts-extension/relay/internal/collab"
	"omp-artifacts-extension/relay/internal/collabweb"
	"omp-artifacts-extension/relay/internal/share"
)

type Config struct {
	ListenAddr             string
	DataDir                string
	WebRoot                string
	TLSCert                string
	TLSKey                 string
	ShareMaxBytes          int64
	ArtifactMaxBytes       int64
	StorageMaxBytes        int64
	StorageMaxItems        int64
	MaxVersionsPerArtifact int64
	ShareTTL               time.Duration
	ArtifactTTL            time.Duration
	SweepInterval          time.Duration
	MaxRooms               int
	MaxGuests              int
	AllowedOrigins         []string
	EnableArtifacts        bool
}

type Server struct {
	httpServer *http.Server
	hub        *collab.Hub
	store      *blobstore.Store
	config     Config
	stopSweep  context.CancelFunc
	sweepDone  chan struct{}
}

// Stats is a point-in-time snapshot of relay capacity and usage.
type Stats struct {
	Storage blobstore.Stats `json:"storage"`
	Collab  collab.Stats    `json:"collab"`
}

// Stats reports storage usage and live collab occupancy.
func (s *Server) Stats() Stats {
	return Stats{Storage: s.store.Stats(), Collab: s.hub.Stats()}
}

func New(config Config) (*Server, error) {
	if config.ListenAddr == "" {
		config.ListenAddr = ":7475"
	}
	if config.DataDir == "" {
		return nil, errors.New("data directory is required")
	}
	if config.ShareMaxBytes < 0 || config.ArtifactMaxBytes < 0 || config.StorageMaxBytes < 0 || config.StorageMaxItems < 0 || config.MaxVersionsPerArtifact < 0 {
		return nil, errors.New("storage size and item limits cannot be negative")
	}
	if config.ShareTTL < 0 || config.ArtifactTTL < 0 || config.SweepInterval < 0 {
		return nil, errors.New("retention durations cannot be negative")
	}
	if config.ShareMaxBytes == 0 {
		config.ShareMaxBytes = 1_000_000
	}
	if config.ArtifactMaxBytes == 0 {
		config.ArtifactMaxBytes = 32 << 20
	}
	if config.StorageMaxBytes == 0 {
		config.StorageMaxBytes = 5 << 30
	}
	if config.StorageMaxItems == 0 {
		config.StorageMaxItems = 100_000
	}
	if config.MaxRooms < 0 || config.MaxGuests < 0 {
		return nil, errors.New("room and guest limits cannot be negative")
	}
	if config.MaxGuests <= 0 {
		config.MaxGuests = 256
	}
	for _, origin := range config.AllowedOrigins {
		if strings.TrimSpace(origin) == "*" {
			return nil, errors.New("wildcard WebSocket origins are unsafe; configure explicit origins")
		}
	}
	if (config.TLSCert == "") != (config.TLSKey == "") {
		return nil, errors.New("TLS certificate and key must be provided together")
	}
	if config.WebRoot != "" {
		root, err := filepath.Abs(config.WebRoot)
		if err != nil {
			return nil, fmt.Errorf("resolve collab web root: %w", err)
		}
		info, err := os.Stat(filepath.Join(root, "index.html"))
		if err != nil || !info.Mode().IsRegular() {
			return nil, fmt.Errorf("collab web root %q must contain a regular index.html", root)
		}
		config.WebRoot = root
	}
	store, err := blobstore.New(blobstore.Config{
		Root:        config.DataDir,
		MaxBytes:    config.StorageMaxBytes,
		MaxObjects:  config.StorageMaxItems,
		MaxVersions: config.MaxVersionsPerArtifact,
		ShareTTL:    config.ShareTTL,
		ArtifactTTL: config.ArtifactTTL,
	})
	if err != nil {
		return nil, err
	}
	hub := collab.New(collab.Config{MaxRooms: config.MaxRooms, MaxGuests: config.MaxGuests, OriginPatterns: config.AllowedOrigins})
	mux := http.NewServeMux()
	server := &Server{
		hub:    hub,
		store:  store,
		config: config,
		httpServer: &http.Server{
			Addr:              config.ListenAddr,
			Handler:           requestHeaders(mux),
			ReadHeaderTimeout: 5 * time.Second,
			IdleTimeout:       90 * time.Second,
			MaxHeaderBytes:    64 << 10,
		},
	}
	mux.HandleFunc("GET /healthz", healthz)
	mux.HandleFunc("GET /status", server.status)
	mux.HandleFunc("GET /metrics", server.metrics)
	mux.Handle("GET /r/{roomID}", hub)
	share.NewHandler(store, config.ShareMaxBytes).Register(mux)
	if config.EnableArtifacts {
		artifact.NewHandler(store, config.ArtifactMaxBytes).Register(mux)
	}
	mux.Handle("/", webHandler(config.WebRoot))
	server.startRetention()
	return server, nil
}
func (s *Server) Handler() http.Handler { return s.httpServer.Handler }

// startRetention starts the TTL sweep when a TTL is configured. It runs from
// New so embedders and tests get retention without calling ListenAndServe.
func (s *Server) startRetention() {
	if s.config.ShareTTL <= 0 && s.config.ArtifactTTL <= 0 {
		return
	}
	interval := s.config.SweepInterval
	if interval <= 0 {
		interval = retentionInterval(s.config.ShareTTL, s.config.ArtifactTTL)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.stopSweep = cancel
	s.sweepDone = make(chan struct{})
	go func() {
		defer close(s.sweepDone)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				result, err := s.store.SweepExpired(time.Now())
				if err != nil {
					log.Printf("relay retention sweep: %v", err)
					continue
				}
				if result.Shares > 0 || result.Artifacts > 0 {
					log.Printf("relay retention sweep removed %d shares and %d artifacts (%d bytes)", result.Shares, result.Artifacts, result.Bytes)
				}
			}
		}
	}()
}

// retentionInterval sweeps at a tenth of the shortest TTL, at least once a
// second and at most hourly.
func retentionInterval(ttls ...time.Duration) time.Duration {
	interval := time.Hour
	for _, ttl := range ttls {
		if ttl > 0 && ttl/10 < interval {
			interval = ttl / 10
		}
	}
	if interval < time.Second {
		interval = time.Second
	}
	return interval
}

func (s *Server) ListenAndServe() error {
	if s.config.TLSCert != "" {
		return s.httpServer.ListenAndServeTLS(s.config.TLSCert, s.config.TLSKey)
	}
	return s.httpServer.ListenAndServe()
}

func (s *Server) Shutdown() {
	if s.stopSweep != nil {
		s.stopSweep()
		<-s.sweepDone
	}
	s.hub.CloseAll()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = s.httpServer.Shutdown(ctx)
}

func healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	payload := map[string]any{"ok": true, "service": "omp-relay", "version": 1}
	if collabweb.Metadata.Ref != "" {
		payload["collabWeb"] = collabweb.Metadata
	}
	_ = json.NewEncoder(w).Encode(payload)
}

// status reports storage usage and live collab occupancy for operators.
func (s *Server) status(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s.Stats())
}

// metrics exposes storage and collab gauges in Prometheus text exposition
// format without pulling in a client library.
func (s *Server) metrics(w http.ResponseWriter, _ *http.Request) {
	stats := s.Stats()
	gauges := []struct {
		name  string
		help  string
		value int64
	}{
		{"relay_storage_used_bytes", "Stored ciphertext bytes across shares and artifacts.", stats.Storage.UsedBytes},
		{"relay_storage_max_bytes", "Configured maximum total stored ciphertext bytes.", stats.Storage.MaxBytes},
		{"relay_storage_objects", "Stored blobs across shares and artifacts.", stats.Storage.ObjectCount},
		{"relay_storage_max_objects", "Configured maximum stored blobs.", stats.Storage.MaxObjects},
		{"relay_collab_rooms", "Active collab rooms.", int64(stats.Collab.Rooms)},
		{"relay_collab_max_rooms", "Configured maximum simultaneous collab rooms.", int64(stats.Collab.MaxRooms)},
		{"relay_collab_peers", "Connected collab peers, hosts included.", int64(stats.Collab.Peers)},
		{"relay_collab_max_guests", "Configured maximum guests per collab room.", int64(stats.Collab.MaxGuests)},
	}
	var body strings.Builder
	for _, gauge := range gauges {
		fmt.Fprintf(&body, "# HELP %s %s\n# TYPE %s gauge\n%s %d\n", gauge.name, gauge.help, gauge.name, gauge.name, gauge.value)
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(body.String()))
}

func requestHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func webHandler(root string) http.Handler {
	if root != "" {
		return http.FileServer(http.Dir(root))
	}
	if collabweb.Assets != nil {
		return collabweb.Handler(collabweb.Assets)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>omp relay</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:48rem;margin:4rem auto;padding:0 1rem}code{background:#eee;padding:.1rem .3rem}</style></head><body><h1>omp relay is running</h1><p>Collab WebSocket, session sharing, and the optional artifact API are available.</p><p>This binary was built without the browser collab guest. Use a release binary, run <code>relay/scripts/build-collab-web.sh</code> and rebuild with <code>-tags relayweb</code>, or point <code>--web-root</code> at a built <code>packages/collab-web/dist</code>.</p><p>CLI clients can connect directly to <code>/r/&lt;roomId&gt;?role=host|guest</code>.</p></body></html>`))
	})
}
