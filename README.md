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
omp plugin install 'ssh://git@git.home.dsiebel.de/OSS/omp-artifacts.git#v0.1.0'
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

## Capabilities

### Agent tools

- `publish` — publish inline text or a filesystem/`local://` source as a versioned
  artifact. Supported kinds: `md`, `html`, `svg`, `csv`, `txt`, `json`, `png`,
  `jpeg`, `gif`, `webp`. Use `id` or `update: true` to add a version.
- `artifacts` — list artifacts or get a text artifact by id and version.

### Commands

- `/publish <path|local://name> [--title T] [--kind K] [--id slug] [--note N] [--update]`
- `/artifacts` opens the index; `/artifacts open <id>` opens one artifact;
  `/artifacts list`, `/artifacts serve`, and `/artifacts stop` manage the local viewer.

### Storage and viewer

The default store is `~/.omp/artifacts/<id>/`, with a `manifest.json` and immutable
`v<n>.<ext>` files. The local viewer binds to `127.0.0.1:7490` by default. Its
index links to rendered detail pages; HTML detail pages retain their sandboxed
iframe and `raw` link. The store persists independently of the viewer process.

Environment overrides:

- `OMP_ARTIFACTS_DIR` — store directory
- `OMP_ARTIFACTS_PORT` — viewer port (default `7490`)
- `OMP_ARTIFACTS_HOST` — bind address (default `127.0.0.1`; keep loopback)
- `OMP_ARTIFACTS_AUTOSTART=1` — start the viewer at extension load

See `~/.omp/artifacts/README.md` in the existing local installation for fuller
route and security notes.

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
contract are in [`relay/README.md`](relay/README.md). Build and test with Go 1.24+:

```sh
cd relay
go test ./...
go run ./cmd/omp-relay
```

The browser collab guest app is served from a static `collab-web/dist` supplied via
`--web-root`; without it, the relay serves an operator landing page and TUI clients
can still connect directly.
