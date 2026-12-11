package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"omp-artifacts-extension/relay/internal/server"
)

func main() {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatalf("resolve home directory: %v", err)
	}
	defaultData := filepath.Join(home, ".omp", "relay")
	if value := os.Getenv("OMP_RELAY_DATA_DIR"); value != "" {
		defaultData = value
	}
	listen := flag.String("listen", envOr("OMP_RELAY_LISTEN", ":7475"), "HTTP/WebSocket listen address")
	dataDir := flag.String("data-dir", defaultData, "persistent share/artifact storage directory")
	webRoot := flag.String("web-root", os.Getenv("OMP_RELAY_WEB_ROOT"), "collab-web static dist directory (overrides the embedded browser client)")
	tlsCert := flag.String("tls-cert", os.Getenv("OMP_RELAY_TLS_CERT"), "TLS certificate file; use with --tls-key")
	tlsKey := flag.String("tls-key", os.Getenv("OMP_RELAY_TLS_KEY"), "TLS private key file; use with --tls-cert")
	shareMax := flag.Int64("share-max-bytes", envInt64("OMP_RELAY_SHARE_MAX_BYTES", 1_000_000), "maximum encrypted session share size")
	artifactMax := flag.Int64("artifact-max-bytes", envInt64("OMP_RELAY_ARTIFACT_MAX_BYTES", 32<<20), "maximum encrypted artifact version size")
	storageMax := flag.Int64("storage-max-bytes", envInt64("OMP_RELAY_STORAGE_MAX_BYTES", 5<<30), "maximum total stored ciphertext bytes across /s and /a")
	storageItems := flag.Int64("storage-max-items", envInt64("OMP_RELAY_STORAGE_MAX_ITEMS", 100_000), "maximum stored blobs across /s and /a")
	maxVersions := flag.Int64("max-versions-per-artifact", envNonNegativeInt64("OMP_RELAY_MAX_VERSIONS_PER_ARTIFACT", 0), "retain at most this many versions per artifact (0 keeps all)")
	shareTTL := flag.Duration("share-ttl", envDuration("OMP_RELAY_SHARE_TTL", 0), "delete stored shares older than this duration, e.g. 720h (0 disables)")
	artifactTTL := flag.Duration("artifact-ttl", envDuration("OMP_RELAY_ARTIFACT_TTL", 0), "delete artifacts not updated within this duration (0 disables)")
	maxRooms := flag.Int("max-rooms", int(envInt64("OMP_RELAY_MAX_ROOMS", 1024)), "maximum simultaneous collab rooms")
	maxGuests := flag.Int("max-guests", int(envInt64("OMP_RELAY_MAX_GUESTS", 256)), "maximum concurrent guests per collab room")
	origins := flag.String("allowed-origins", os.Getenv("OMP_RELAY_ALLOWED_ORIGINS"), "comma-separated additional browser Origin hosts or scheme://host values")
	disableArtifacts := flag.Bool("disable-artifacts", false, "disable the add-on /a artifact endpoint; /r and /s remain enabled")
	flag.Parse()

	allowedOrigins := splitNonEmpty(*origins)
	relay, err := server.New(server.Config{
		ListenAddr:             *listen,
		DataDir:                expandHome(*dataDir, home),
		WebRoot:                expandHome(*webRoot, home),
		TLSCert:                expandHome(*tlsCert, home),
		TLSKey:                 expandHome(*tlsKey, home),
		ShareMaxBytes:          *shareMax,
		ArtifactMaxBytes:       *artifactMax,
		StorageMaxBytes:        *storageMax,
		StorageMaxItems:        *storageItems,
		MaxVersionsPerArtifact: *maxVersions,
		ShareTTL:               *shareTTL,
		ArtifactTTL:            *artifactTTL,
		MaxRooms:               *maxRooms,
		MaxGuests:              *maxGuests,
		AllowedOrigins:         allowedOrigins,
		EnableArtifacts:        !*disableArtifacts,
	})
	if err != nil {
		log.Fatalf("configure relay: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	serveErr := make(chan error, 1)
	go func() { serveErr <- relay.ListenAndServe() }()
	if *tlsCert == "" {
		log.Printf("warning: serving without TLS; remote browser clients require HTTPS/WSS (use a TLS reverse proxy or --tls-cert/--tls-key)")
	}
	log.Printf("omp relay listening on %s; data directory %s", *listen, expandHome(*dataDir, home))
	log.Printf("endpoints: /r/<roomId>?role=host|guest, POST|GET|DELETE /s[/<id>], POST|PUT|GET|DELETE /a[/<id>]")
	select {
	case <-ctx.Done():
		relay.Shutdown()
	case err := <-serveErr:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("relay server: %v", err)
		}
	}
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func envInt64(key string, fallback int64) int64 {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 {
		log.Fatalf("invalid %s value %q", key, value)
	}
	return parsed
}

func envNonNegativeInt64(key string, fallback int64) int64 {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed < 0 {
		log.Fatalf("invalid %s value %q", key, value)
	}
	return parsed
}

func envDuration(key string, fallback time.Duration) time.Duration {
	value := os.Getenv(key)
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed < 0 {
		log.Fatalf("invalid %s value %q", key, value)
	}
	return parsed
}

func splitNonEmpty(value string) []string {
	var out []string
	for _, item := range strings.Split(value, ",") {
		if item = strings.TrimSpace(item); item != "" {
			out = append(out, item)
		}
	}
	return out
}

func expandHome(value, home string) string {
	if value == "~" {
		return home
	}
	if strings.HasPrefix(value, "~/") {
		return filepath.Join(home, value[2:])
	}
	return value
}
