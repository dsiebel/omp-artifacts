# omp artifacts extension

Reusable local-first artifact publisher and viewer for omp. It publishes
versioned reports/documents to disk, serves a localhost index and renderer, and
keeps each artifact available as a plain file for later agent sessions.

This repository starts from the working extension previously installed at
`~/.omp/agent/extensions/artifacts.ts`. It has no runtime package dependencies;
omp provides the extension API and Bun runtime. The `omp.extensions` manifest in
`package.json` makes this directory loadable as an extension package.

## Install

Install from this repository. The `omp.extensions` manifest resolves
`./src/index.ts`; there is no build step.

```sh
omp plugin install 'https://github.com/dsiebel/omp-artifacts.git#v0.1.0'
```

Pin a tag or commit for reproducible hosts. `omp plugin upgrade omp-artifacts` only
moves the checkout when the recorded ref is a branch.

For local development, link the checkout instead:

```sh
omp plugin link "$PWD"
```

Or load it for one invocation without touching plugin state:

```sh
omp --no-extensions --extension "$PWD"
```

Register the extension once: an installed plugin package, a `config.yml`
`extensions` entry, and a copy under `~/.omp/agent/extensions/` are three different
absolute paths that each register the same tools. Remove the old per-user
`~/.omp/agent/extensions/artifacts.ts` when switching to the package.

## Releases

Releases follow [conventional commits](https://www.conventionalcommits.org) and
are automated with release-please. A `feat`, `fix`, or breaking-change commit on
`main` updates the release pull request; merging that pull request tags
`vX.Y.Z` and publishes the release.

Each release attaches prebuilt `omp-relay` binaries for Linux, macOS, and Windows
(`amd64` and `arm64`) plus `checksums.txt` to the
[releases page](https://github.com/dsiebel/omp-artifacts/releases). Install the
extension from the same tag:

```sh
omp plugin install 'https://github.com/dsiebel/omp-artifacts.git#v1.0.0'
```

## Capabilities

### Agent tools

- `publish` — publish inline text or a filesystem/`local://` source as a versioned
  artifact using the configured backend: local when no relay is configured, encrypted
  remote when `OMP_ARTIFACTS_REMOTE_URL`, `share.serverUrl`, or `collab.relayUrl` is
  configured. Supported kinds: `md`, `html`, `svg`, `csv`, `txt`, `json`, `png`,
  `jpeg`, `gif`, `webp`. Use `id` to add a version.
- `artifacts` — list/get from the same configured backend; remote list shows public
  relay metadata, while remote get decrypts artifacts this installation can access.

### Command

`/artifact` is the single artifact command. Bare source argument publishes to the
configured relay (local preview store when none is configured); subcommands manage
and open artifacts:

- `/artifact <path|local://name> [--title T] [--kind K] [--id ID] [--note N] [--update]`
  (or `/artifact publish <source> …`)
- `/artifact list [--limit N] [--cursor C]` lists the configured backend.
- `/artifact open [id]` opens a local artifact or one published by this installation.
- `/artifact serve` and `/artifact stop` manage the local viewer.

A source named like a subcommand needs a path prefix, e.g. `./list`.

### Storage and viewer

The default store is `~/.omp/artifacts/<id>/`, with a `manifest.json` and immutable
`v<n>.<ext>` files. The local viewer binds to `127.0.0.1:7490` by default. Its
index links to detail pages. Detail pages are the relay's own viewer application
(served locally in plaintext mode), so a local publish previews exactly how the
shared relay artifact renders — same top bar, version menu, download, source view
and layout — without running a relay. HTML renders full-bleed in a sandboxed
iframe; text keeps a readable column. The store persists independently of the
viewer process.

Environment overrides:

- `OMP_ARTIFACTS_DIR` — store directory
- `OMP_ARTIFACTS_PORT` — viewer port (default `7490`)
- `OMP_ARTIFACTS_HOST` — bind address (default `127.0.0.1`; keep loopback)
- `OMP_ARTIFACTS_AUTOSTART=1` — start the viewer at extension load
- `OMP_ARTIFACTS_REMOTE_URL` — relay artifact base, e.g. `https://relay.example.com/a`;
  overrides the relay derived from omp settings and selects remote for publish/list/get.


See `~/.omp/artifacts/README.md` in the existing local installation for fuller
route and security notes.

## Remote publishing

Backend selection is automatic and shared by the `publish` and `artifacts` tools and
their slash commands. `OMP_ARTIFACTS_REMOTE_URL` takes precedence; otherwise, the
extension uses the configured `share.serverUrl` relay, then `collab.relayUrl`. When
neither setting is explicitly configured, publish/list/get use the local store. There
is no per-command local/remote override.

Remote publishing encrypts documents client-side with AES-256-GCM before upload.
The extension saves the AES key and per-artifact write token in owner-only files
under `~/.omp/artifacts/.remote/`; those credentials are not included in the
returned viewer link. The relay returns random ids, so pass the remote id to add a
version.

`/artifact list` lists the configured backend. Remote listing exposes global
metadata (titles, kinds, notes, and version history) to all relay clients; content
remains encrypted. Remote `get` can decrypt an id published by this installation,
or a supplied viewer link. Decrypted remote files are cached under
`.remote-cache/` for ordinary `read`, `grep`, and other agent tools. A remote link
with only its 32-byte key is view-only; the local write token is required for
version updates. `/artifact open <id>` opens a remote artifact only when this
installation has its viewing key. The `serve` and `stop` subcommands continue to
manage the local viewer.

The extension adds no relay setting of its own. It reuses omp's configured
`share.serverUrl` (mapping its `/s` origin to the relay's `/a` artifact endpoint), or
`collab.relayUrl` (`wss://` maps to `https://`). `OMP_ARTIFACTS_REMOTE_URL` overrides
both and must point directly at `/a`.

## Development smoke check

Load this package by directory, publish a small test artifact, and isolate the
store and port from your normal local artifacts:

```sh
OMP_ARTIFACTS_DIR=/tmp/omp-artifacts-smoke \
OMP_ARTIFACTS_PORT=7492 \
omp --no-extensions --extension "$PWD" --no-session -p \
  'Use publish to create a small markdown artifact titled Package Smoke Test.'
```

The test artifact is written under `/tmp/omp-artifacts-smoke`; remove that
specific directory after the smoke check if desired.

## Go relay

`relay/` contains the standalone Go relay. It separates live collab rooms (`/r`),
encrypted session shares (`/s`), and the optional encrypted artifact add-on (`/a`).
Run instructions, wire behavior, storage/configuration limits, and the artifact upload
contract are in [`relay/README.md`](relay/README.md). Build and test with Go 1.27.4+:

```sh
cd relay
go test ./...
go run ./cmd/omp-relay
```

The browser collab guest client is embedded in release binaries, so `GET /` serves
the join page with no extra files or flags. Source builds can embed it with
`relay/scripts/build-collab-web.sh` plus `go build -tags relayweb`; otherwise `/`
shows an operator landing page. `--web-root` overrides the embedded client with a
static `collab-web/dist`.
