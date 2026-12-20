# omp artifacts extension

Reusable artifact publisher for omp. It encrypts versioned reports/documents in
the extension, publishes them to a configured relay, and reads them back for agents;
the relay serves the browser viewer. There is no local artifact backend: with no
relay configured, publishing reports how to configure or locally run one.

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

- `artifacts` — the one artifact tool, with `action`:
  - `publish` — encrypt and publish inline text or a filesystem/`local://` source as
    a versioned artifact on the configured relay (`OMP_ARTIFACTS_REMOTE_URL`,
    `share.serverUrl`, or `collab.relayUrl`). With no relay configured it fails and
    names the options. Supported kinds: `md`, `html`, `svg`, `csv`, `txt`, `json`,
    `png`, `jpeg`, `gif`, `webp`, `zip`. Use `id` to add a version. A directory
    `source` must contain a root `index.html`; it is bundled deterministically as
    kind `zip` (omit `kind` or pass `kind: "zip"`), while a plain `.zip` file is
    published as-is and validated by the viewer.
  - `list` (default) — public relay metadata.
  - `get` — decrypt an artifact this installation has the key for, or one named by a
    viewer link.
  - `delete` — delete an owned artifact (requires its id), or one version with
    `version`; uses the locally saved write token and cleans up local credentials,
    state, and cached files.

### Command

`/artifact` is the single artifact command. Bare source argument publishes to the
configured relay; subcommands list, open, and delete artifacts:

- `/artifact <path|local://name> [--title T] [--kind K] [--id ID] [--note N] [--update]`
  (or `/artifact publish <source> …`); a directory source containing root
  `index.html` becomes a `zip` bundle
- `/artifact list [--limit N] [--cursor C]` lists the relay.
- `/artifact open <id>` opens an artifact this installation holds a viewing key for.
- `/artifact delete <id> [--version N]` deletes an owned artifact, or one version,
  using the locally saved write token.

A source named like a subcommand needs a path prefix, e.g. `./list`.

### Configuration and state

The extension has no artifact store of its own. It keeps the relay view keys and
write tokens in owner-only files under `~/.omp/artifacts/.remote/`, and caches
decrypted downloads under `.remote-cache/` for ordinary `read`, `grep`, and other
agent tools.

Environment overrides:

- `OMP_ARTIFACTS_DIR` — credential/cache root (default `~/.omp/artifacts`)
- `OMP_ARTIFACTS_REMOTE_URL` — relay artifact base, e.g. `https://relay.example.com/a`;
  overrides the relay derived from omp settings

## Remote publishing

Relay selection is shared by the `artifacts` tool and the `/artifact` command.
`OMP_ARTIFACTS_REMOTE_URL` takes precedence; otherwise the extension uses the
configured `share.serverUrl` relay, then `collab.relayUrl`. With none configured,
both fail and report these options. There is no local backend or per-command
override.

Remote publishing encrypts documents client-side with AES-256-GCM before upload.
The extension saves the AES key and per-artifact write token in owner-only files
under `~/.omp/artifacts/.remote/`; those credentials are not included in the
returned viewer link. The relay returns random ids, so pass the remote id to add a
version.

Directory sources publish as multi-file `zip` artifacts. The directory must
contain a root `index.html`; all regular files are packed in sorted order with
forward-slash relative paths. Symlinks and special files are rejected, and a
bundle is limited to 2,000 entries and 32 MiB uncompressed and archived. The
viewer unpacks the bundle in the browser and renders `index.html` in a sandboxed
iframe, rewriting relative CSS/script/image/font/media references and resolving
relative links between HTML pages so multi-page reports keep working without
external network access. For `zip` artifacts the source toggle is hidden and
download serves the original `.zip`.

`/artifact list` lists the relay. Listing exposes global
metadata (titles, kinds, notes, and version history) to all relay clients; content
remains encrypted. Remote `get` can decrypt an id published by this installation,
or a supplied viewer link. Decrypted remote files are cached under
`.remote-cache/` for ordinary `read`, `grep`, and other agent tools. A remote link
with only its 32-byte key is view-only; the local write token is required for
version updates and deletion. Deleting the whole artifact removes its local
credentials and cache; deleting a single version removes only that version's cached
file. `/artifact open <id>` opens a remote artifact only when this installation has
its viewing key.

The extension adds no relay setting of its own. It reuses omp's configured
`share.serverUrl` (mapping its `/s` origin to the relay's `/a` artifact endpoint), or
`collab.relayUrl` (`wss://` maps to `https://`). `OMP_ARTIFACTS_REMOTE_URL` overrides
both and must point directly at `/a`.

## Development smoke check

Run the relay locally, then point the extension at it; `go run` is the supported
way to preview the shared viewer without deploying a relay:

```sh
cd relay
go run ./cmd/omp-relay --listen 127.0.0.1:7475 --data-dir /tmp/omp-relay-smoke &

OMP_ARTIFACTS_DIR=/tmp/omp-artifacts-smoke \
OMP_ARTIFACTS_REMOTE_URL=http://127.0.0.1:7475/a \
omp --no-extensions --extension "$PWD" --no-session -p \
  'Use publish to create a small markdown artifact titled Package Smoke Test.'
```

Open the returned viewer URL, or list artifacts from an omp session pointed at the
same relay:

```sh
OMP_ARTIFACTS_REMOTE_URL=http://127.0.0.1:7475/a \
omp --no-extensions --extension "$PWD" --no-session -p '/artifact list'
```

Remove the two `/tmp` directories and stop the relay afterward.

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
