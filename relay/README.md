# omp relay (Go)

Standalone Go relay for omp collab, encrypted session shares, and the optional
artifact add-on. Go 1.24 or newer. The relay does not run agents or decrypt room
or document payloads.

## Run

Prebuilt binaries for Linux, macOS, and Windows (`amd64`, `arm64`) are attached
to each [release](https://github.com/dsiebel/omp-artifacts/releases). To build
from source:

```sh
cd relay
go run ./cmd/omp-relay
```

Defaults: listen on `:7475`; persist encrypted data under `~/.omp/relay`; cap
session-share uploads at 1,000,000 bytes, artifact versions at 32 MiB, total
ciphertext at 5 GiB, stored blobs at 100,000, collab rooms at 1,024, and guests
per room at 256. Use `go build -o omp-relay ./cmd/omp-relay` for a standalone executable.

Configure omp to use it:

```yaml
collab:
  relayUrl: wss://relay.example.com
  webUrl: https://relay.example.com
share:
  serverUrl: https://relay.example.com/s
```

Use TLS directly with `--tls-cert` and `--tls-key`, or terminate TLS at a reverse
proxy. Public browser clients require HTTPS/WSS. If the collab web app is hosted on
a different origin, pass its exact origin with `--allowed-origins` (comma-separated
for multiple origins).

## Routes

| Route | Behavior |
|---|---|
| `GET /healthz` | JSON liveness response |
| `GET /r/<roomId>?role=host\|guest` | Collab WebSocket relay; opaque encrypted frames only |
| `POST /s` | Store an AES-256-GCM share blob; raw body, `application/octet-stream`; returns `{"id":"…"}` |
| `GET /s/<id>` | Client-side share viewer; key stays in URL fragment |
| `GET /s/<id>/raw` | Original encrypted share bytes |
| `GET /a?limit=<1..500>&cursor=<token>` | Global paginated list of public artifact metadata (default page size 100) |
| `POST /a` | Create an encrypted artifact version; returns id, v1, and a write token |
| `PUT /a/<id>` | Append an immutable version; requires that artifact's write token |
| `GET /a/<id>` | Client-side artifact viewer, latest version |
| `GET /a/<id>/v/<n>` | Client-side artifact viewer for a version |
| `GET /a/<id>/meta` | Public artifact manifest (title/kind/size/version metadata) |
| `GET /a/<id>/raw`, `/a/<id>/v/<n>/raw` | Encrypted artifact bytes |
| `GET /` | Configured collab-web build, or an operator landing page when no build is configured |

Endpoint namespaces and disk storage are separate: session shares live under
`<data-dir>/share`, artifacts under `<data-dir>/artifacts`, and collab rooms exist
only in memory. `--disable-artifacts` disables `/a` without disabling collab or
`/share`.

## Collab protocol

The relay follows the [upstream collab relay contract](https://github.com/can1357/oh-my-pi/blob/main/docs/collab.md)
and the protocol exercised by `packages/collab-web/scripts/local-relay.ts` in the
omp source checkout. The host creates the room; guests joining a missing room close
with `4004`; a duplicate host closes with `4009`; full guest rooms close with `4029`;
host admission at the configured room limit closes with `1013`. Peer 0 is the host. Every binary frame
starts with a 4-byte unsigned big-endian peer id. Host peer 0 frames broadcast to
guests; a nonzero host peer id targets one guest. Guest frames have their first
four bytes rewritten to the assigned peer id and are forwarded to the host.
The relay does not inspect encrypted frame bodies. Text control messages to the
host are `peer-joined` / `peer-left`; host disconnect sends `room-closed` and
closes guests with `4001`.

Open sockets are pinged every 30 seconds and retired after a 10-second missed-pong
deadline, so a silent network loss does not preserve a stale room indefinitely.

Per-peer outbound queues are bounded. A slow peer is disconnected rather than
blocking other guests or the host. Room state is transient and disappears when
the host disconnects or the relay stops.

### Browser guest

The `/` route serves the built static collab-web client when `--web-root` points
to its `dist` directory. Build that client from the omp source checkout with
`bun run build` in `packages/collab-web`, then start the Go relay with, for example:

```sh
./omp-relay --web-root /path/to/oh-my-pi/packages/collab-web/dist
```

Without `--web-root`, `/` is an operator page; CLI `/join` and TUI clients still
use the WebSocket relay.

## Share contract

`POST /s` accepts the existing omp share format: `[12-byte IV][AES-256-GCM
ciphertext+tag]`, where the plaintext is gzip-compressed session JSON. The 32-byte
base64url key is not uploaded; omp puts it after `#` in the share link. The
browser viewer fetches `/s/<id>/raw`, decrypts and decompresses locally. The
relay enforces the same 1,000,000-byte sealed-blob cap as the share client.

The bundled Go viewer renders a compact transcript view from the decrypted
session snapshot; it does not reproduce the full `/export` HTML renderer/tool
cards. The raw encrypted blob and link format remain compatible with omp's
`/share` client.

## Artifact add-on contract

Artifacts are a separate `/a` add-on and can be disabled independently of the
core `/r` and `/s` endpoints. Blobs are encrypted; artifact titles, kinds, notes,
sizes, and version history are public metadata.

`GET /a` returns a global paginated list; it accepts `limit` from 1–500 (default
100) and a `cursor` from the prior page. Listing is intentionally public and
global; it never returns content keys or write tokens.

Create with `POST /a` or append with `PUT /a/<id>`:

- `Content-Type: application/octet-stream`
- `X-Artifact-Title: <title>` (1–200 printable characters)
- `X-Artifact-Kind: md|html|svg|csv|txt|json|png|jpeg|gif|webp`
- Optional `X-Artifact-Note` (up to 300 characters)
- Body: `[12-byte IV][AES-256-GCM ciphertext+tag]` of the document bytes.

`POST /a` returns an id, version 1, and a fresh 16-byte base64url `writeToken`.
`PUT /a/<id>` requires that token in `X-Artifact-Write-Token`; the relay persists
only its SHA-256 hash, checks it in constant time, and rejects unauthenticated
version updates. Versions reuse the same AES key and write token. Keep the write
token local; a view-only link uses just the 32-byte AES key in its `#` fragment.
Combining the AES key and write token into a 48-byte full link grants update
capability to anyone who receives it.

The client can form `https://relay.example.com/a/<id>#<base64url-key>` from the
configured `https://relay.example.com/a` upload base. The viewer decrypts
in-browser and renders markdown/CSV/JSON/images; HTML is rendered in a sandboxed
iframe.

## Configuration

| Flag | Environment | Default |
|---|---|---|
| `--listen` | `OMP_RELAY_LISTEN` | `:7475` |
| `--data-dir` | `OMP_RELAY_DATA_DIR` | `~/.omp/relay` |
| `--web-root` | `OMP_RELAY_WEB_ROOT` | unset |
| `--tls-cert`, `--tls-key` | `OMP_RELAY_TLS_CERT`, `OMP_RELAY_TLS_KEY` | unset |
| `--share-max-bytes` | `OMP_RELAY_SHARE_MAX_BYTES` | `1000000` |
| `--artifact-max-bytes` | `OMP_RELAY_ARTIFACT_MAX_BYTES` | `33554432` |
| `--storage-max-bytes` | `OMP_RELAY_STORAGE_MAX_BYTES` | `5368709120` |
| `--storage-max-items` | `OMP_RELAY_STORAGE_MAX_ITEMS` | `100000` |
| `--max-rooms` | `OMP_RELAY_MAX_ROOMS` | `1024` |
| `--max-guests` | `OMP_RELAY_MAX_GUESTS` | `256` |
| `--allowed-origins` | `OMP_RELAY_ALLOWED_ORIGINS` | empty (same-origin only) |
| `--disable-artifacts` | — | false |

Storage directories are owner-only on POSIX. The process refuses a configured data
root whose existing permissions expose it to group/other users; run one relay
process per data root. Uploads have a 30-second body-read deadline plus per-object
and aggregate size/item limits. Configure TLS and operator-managed backups/retention
before exposing the relay publicly; this initial version has no TTL/expiry job.

## Tests

```sh
cd relay
go test ./...
go test -race ./...
```
