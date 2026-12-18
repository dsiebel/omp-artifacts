# omp relay (Go)

Standalone Go relay for omp collab, encrypted session shares, and the optional
artifact add-on. Go 1.27.4 or newer. The relay does not run agents or decrypt room
or document payloads.

## Run

Prebuilt binaries for Linux, macOS, and Windows (`amd64`, `arm64`) are attached
to each [release](https://github.com/dsiebel/omp-artifacts/releases). They embed
the browser collab guest, so `GET /` works without extra files or flags.

To build from source, run the relay directly (the operator landing page is served
at `/`) or build the browser guest first:

```sh
cd relay
go run ./cmd/omp-relay

# or, with the embedded browser guest
scripts/build-collab-web.sh
go run -tags relayweb ./cmd/omp-relay
```

Defaults: listen on `:7475`; persist encrypted data under `~/.omp/relay`; cap
session-share uploads at 1,000,000 bytes, artifact versions at 32 MiB, total
ciphertext at 5 GiB, stored blobs at 100,000, collab rooms at 1,024, and guests
per room at 256. Retention is off by default; see [Configuration](#configuration)
for TTL and version-count limits. Use `go build -o omp-relay ./cmd/omp-relay` for
a standalone executable.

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
| `GET /status` | JSON storage usage and collab occupancy |
| `GET /metrics` | Prometheus text gauges for storage usage and collab occupancy |
| `GET /r/<roomId>?role=host\|guest` | Collab WebSocket relay; opaque encrypted frames only |
| `POST /s` | Store an AES-256-GCM share blob; raw body, `application/octet-stream`; returns `{"id":"…"}` |
| `GET /s/<id>` | Client-side share viewer; key stays in URL fragment |
| `GET /s/<id>/raw` | Original encrypted share bytes |
| `DELETE /s/<id>` | Delete a share; 204 on success, 404 when absent |
| `GET /a?limit=<1..500>&cursor=<token>` | Global paginated list of public artifact metadata (default page size 100) |
| `POST /a` | Create an encrypted artifact version; returns id, v1, and a write token |
| `PUT /a/<id>` | Append an immutable version; requires that artifact's write token |
| `DELETE /a/<id>` | Delete an artifact and all its versions; requires the write token |
| `DELETE /a/<id>/v/<n>` | Delete one version; requires the write token; 409 if it is the only version |
| `GET /a/<id>` | Client-side artifact viewer, latest version |
| `GET /a/<id>/v/<n>` | Client-side artifact viewer for a version |
| `GET /a/<id>/meta` | Public artifact manifest (title/kind/size/version metadata) |
| `GET /a/<id>/raw`, `/a/<id>/v/<n>/raw` | Encrypted artifact bytes |
| `GET /` | Embedded collab-web browser guest; `--web-root` overrides it, and source builds without it serve an operator landing page |

Endpoint namespaces and disk storage are separate: session shares live under
`<data-dir>/share`, artifacts under `<data-dir>/artifacts`, and collab rooms exist
only in memory. `--disable-artifacts` disables `/a` without disabling collab or
`/share`.

Share ids are unguessable 144-bit capability tokens and the relay already serves
them unauthenticated, so `DELETE /s/<id>` needs no extra token: anyone holding the
share link can remove it. Artifact mutation always requires `X-Artifact-Write-Token`.
Deleted bytes are released immediately; version numbers keep increasing after a
delete, so `v4` can follow `v3` with `v1`/`v2` gone.

## Observability

`/healthz` reports only application health: `ok`, `service`, and `version`, plus
the embedded `collabWeb` build metadata. Capacity has its own endpoint so a quota
probe never changes the liveness contract. `GET /status` returns the live
snapshot:

```json
{
  "storage": {"usedBytes": 1234, "maxBytes": 5368709120, "objectCount": 2, "maxObjects": 100000},
  "collab": {"rooms": 1, "peers": 3, "maxRooms": 1024, "maxGuests": 256}
}
```

Storage counters come from the in-memory accounting the writer path already
enforces, so they include a restart's recounted state and never trigger a disk
walk. `/metrics` exposes the same values in Prometheus text format:

| Metric | Type | Meaning |
|---|---|---|
| `relay_storage_used_bytes` | gauge | Stored ciphertext bytes across `/s` and `/a` |
| `relay_storage_max_bytes` | gauge | Configured total ciphertext limit |
| `relay_storage_objects` | gauge | Stored blobs across `/s` and `/a` |
| `relay_storage_max_objects` | gauge | Configured blob count limit |
| `relay_collab_rooms` | gauge | Active collab rooms |
| `relay_collab_max_rooms` | gauge | Configured simultaneous room limit |
| `relay_collab_peers` | gauge | Connected peers, hosts included |
| `relay_collab_max_guests` | gauge | Configured guests per room limit |

`relay_collab_peers` counts hosts and guests across all rooms, while
`relay_collab_max_guests` is a per-room guest limit; do not derive utilization
from their ratio.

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

The `/` route serves the collab-web guest from
[oh-my-pi](https://github.com/can1357/oh-my-pi/tree/main/packages/collab-web).
Release binaries embed it: no second repository, bun toolchain, mounted volume, or
`--web-root` is needed at deploy time.

The client is built by `relay/scripts/build-collab-web.sh`, which fetches the
oh-my-pi commit pinned in [`collab-web.ref`](collab-web.ref), installs the
workspace, strips the upstream analytics tag, and writes `dist/` where the
`relayweb` build tag embeds it. Release automation runs the script before
goreleaser; locally:

```sh
cd relay
scripts/build-collab-web.sh
go build -tags relayweb -o omp-relay ./cmd/omp-relay
```

Keep the pinned ref in step with the omp CLI version operators run: the browser
guest and the host speak the same collab wire protocol. The build records the ref
and `COLLAB_PROTO` in `/healthz` under `collabWeb`, and a scheduled workflow
compares the pinned ref with the latest oh-my-pi release and opens a ref-bump PR
when the protocol changes. To bump manually, change the commit in
`collab-web.ref` and rebuild.

#### Client compatibility

The relay serves one client build, and a host rejects a guest whose `hello`
carries a different `COLLAB_PROTO`:

- Same protocol, different omp version: the browser guest works. Host frames it
  does not know are ignored, so it only misses newer UI.
- Different protocol: the guest ends with the host's
  `protocol mismatch: host speaks vN, guest sent vM` message. CLI and TUI guests
  on a matching omp version are unaffected.
- Mixed protocols on one relay: no single browser client can serve both. Serve a
  matching static client with `--web-root` and point `/collab` links at it with
  `collab.webUrl`, or split the fleets across relays.

`/healthz` reports the embedded build as
`"collabWeb": {"ref": "<commit>", "proto": <n>}` so operators can alert when it
lags the omp version they run.

`--web-root` still overrides the embedded client with any static `dist` directory,
for hosting the client separately or testing a local build. Plain `go build`
without the tag serves an operator landing page at `/`; `/r`, `/s`, and `/a` are
unaffected either way.

The page carries the room key and the decrypted transcript. The build rejects any
script `src` that is not same-origin relative, and the relay sends a
`Content-Security-Policy` that blocks external script and frame loads
(`script-src 'self' 'unsafe-inline'`, `connect-src 'self' ws: wss:`). Inline
script and style stay allowed for upstream's theme bootstrap and React style
attributes. Content-hashed JS/CSS bundles are cached immutably; `index.html` and
stable-named assets are revalidated. Remote images referenced by a transcript are
blocked by the same policy; `data:` and `blob:` images still render.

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
- `X-Artifact-Title: <title>` (1–200 printable characters; non-ASCII values may use RFC 8187 `UTF-8''<percent-encoded>` form)
- `X-Artifact-Kind: md|html|svg|csv|txt|json|png|jpeg|gif|webp|zip`
- Optional `X-Artifact-Note` (up to 300 characters; same header encoding applies)
- Body: `[12-byte IV][AES-256-GCM ciphertext+tag]` of the document bytes.

`POST /a` returns an id, version 1, and a fresh 16-byte base64url `writeToken`.
`PUT /a/<id>` requires that token in `X-Artifact-Write-Token`; the relay persists
only its SHA-256 hash, checks it in constant time, and rejects unauthenticated
version updates. Versions reuse the same AES key and write token. Keep the write
token local; a view-only link uses just the 32-byte AES key in its `#` fragment.
Combining the AES key and write token into a 48-byte full link grants update
capability to anyone who receives it.

`DELETE /a/<id>` removes the artifact and every version. `DELETE /a/<id>/v/<n>`
removes one version and returns `409` when it is the only one left; use the
artifact delete instead. Both require `X-Artifact-Write-Token` and answer `204` on
success.

The client can form `https://relay.example.com/a/<id>#<base64url-key>` from the
configured `https://relay.example.com/a` upload base. The viewer decrypts
in-browser and renders markdown/CSV/JSON/images; HTML is rendered in a sandboxed
iframe. `zip` bundles are parsed in the browser (STORE and DEFLATE entries,
validating paths, entry count, sizes, and a root `index.html`), then rendered in
the same sandboxed iframe; relative assets become `blob:` URLs and relative links
between archive HTML pages navigate inside the frame through validated messages.
ZIP bundles reject traversal, duplicate, absolute, or oversized paths/entries,
hide the source toggle, and download as the original `.zip`. The viewer's CSP keeps
external network loads blocked while allowing `blob:`/`data:` bundle assets. Its
chrome is a 44px top bar (title, kind, version menu, download, copy link, info)
above a full-height content area. The relay serves
`internal/artifact/web/viewer.html` and `viewer.js` (inlining `chrome.css`); run the
relay locally to preview viewer changes. Because `/raw` serves ciphertext, download
and source view act on the decrypted bytes in the browser; decrypted HTML is never
opened as a top-level document.

## Configuration

| Flag | Environment | Default |
|---|---|---|
| `--listen` | `OMP_RELAY_LISTEN` | `:7475` |
| `--data-dir` | `OMP_RELAY_DATA_DIR` | `~/.omp/relay` |
| `--web-root` | `OMP_RELAY_WEB_ROOT` | unset (embedded client) |
| `--tls-cert`, `--tls-key` | `OMP_RELAY_TLS_CERT`, `OMP_RELAY_TLS_KEY` | unset |
| `--share-max-bytes` | `OMP_RELAY_SHARE_MAX_BYTES` | `1000000` |
| `--artifact-max-bytes` | `OMP_RELAY_ARTIFACT_MAX_BYTES` | `33554432` |
| `--storage-max-bytes` | `OMP_RELAY_STORAGE_MAX_BYTES` | `5368709120` |
| `--storage-max-items` | `OMP_RELAY_STORAGE_MAX_ITEMS` | `100000` |
| `--max-versions-per-artifact` | `OMP_RELAY_MAX_VERSIONS_PER_ARTIFACT` | `0` (keep all) |
| `--share-ttl` | `OMP_RELAY_SHARE_TTL` | `0` (disabled) |
| `--artifact-ttl` | `OMP_RELAY_ARTIFACT_TTL` | `0` (disabled) |
| `--max-rooms` | `OMP_RELAY_MAX_ROOMS` | `1024` |
| `--max-guests` | `OMP_RELAY_MAX_GUESTS` | `256` |
| `--allowed-origins` | `OMP_RELAY_ALLOWED_ORIGINS` | empty (same-origin only) |
| `--disable-artifacts` | — | false |

Storage directories are owner-only on POSIX. The process refuses a configured data
root whose existing permissions expose it to group/other users; run one relay
process per data root. Uploads have a 30-second body-read deadline plus per-object
and aggregate size/item limits.

Retention is optional and off by default:

- `--share-ttl` deletes stored shares once their upload is older than the duration.
- `--artifact-ttl` deletes an artifact, including every version, once its last
  update is older than the duration.
- `--max-versions-per-artifact` prunes the oldest versions on append so churn
  cannot fill the quota. The latest version is always kept.

TTL flags take Go durations with explicit units, for example `--share-ttl=720h`;
a bare number is rejected. A sweep goroutine runs at one tenth of the shortest
configured TTL, between once a second and once an hour; it frees quota as it
deletes. Restarts recount disk usage, finish any interrupted version delete, and
expose an artifact directory left by an interrupted create to `DELETE /a/<id>`.
Configure TLS and operator-managed backups before exposing the relay publicly.

## Tests

```sh
cd relay
go test ./...
go test -race ./...
```

CI runs the unit tests and then repeats the release path on every pull request:
`scripts/build-collab-web.sh`, `go test -tags relayweb ./...`, and a tagged build.
