#!/bin/sh
# Build the collab-web browser guest from oh-my-pi and place it where the
# relayweb build tag embeds it:
#
#   relay/scripts/build-collab-web.sh
#   cd relay && go build -tags relayweb ./cmd/omp-relay
#
# The upstream ref is pinned in relay/collab-web.ref; override with OMP_REF.
# Requires git, bun 1.4+, and network access to GitHub and the npm registry.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
out=${OUT_DIR:-"$root/relay/internal/collabweb/dist"}
ref=${OMP_REF:-$(sed -n 's/^[0-9a-f]\{40\}$/&/p' "$root/relay/collab-web.ref" | head -n 1)}

if [ -z "$ref" ]; then
	echo "no oh-my-pi ref: set OMP_REF or fill relay/collab-web.ref" >&2
	exit 1
fi

command -v git >/dev/null || { echo "git is required" >&2; exit 1; }
command -v bun >/dev/null || { echo "bun 1.4+ is required" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/omp-collab-web.XXXXXX")
trap 'rm -rf "$work"' EXIT INT TERM

# Fetch by commit, not branch: the release must be reproducible even if the
# tag later moves.
git init -q "$work/src"
git -C "$work/src" remote add origin https://github.com/can1357/oh-my-pi
git -C "$work/src" fetch -q --depth 1 origin "$ref"
git -C "$work/src" checkout -q FETCH_HEAD

head=$(git -C "$work/src" rev-parse HEAD)
if [ "$head" != "$ref" ]; then
	echo "checked out $head, expected $ref" >&2
	exit 1
fi

cd "$work/src/packages/collab-web"

# The page holds the room key and the decrypted transcript, so it must not load
# foreign code. Upstream's index.html carries an analytics tag; strip it and
# fail the build if any external script survives.
sed '/um\.can\.ac/d' index.html >index.html.tmp
mv index.html.tmp index.html
if grep -qE '<script[^>]+src="https?:' index.html || grep -q 'um\.can\.ac' index.html; then
	echo "collab-web index.html still loads a foreign script" >&2
	exit 1
fi

# The guest imports workspace packages (@oh-my-pi/pi-wire, pi-tui), so the
# whole workspace must be installed before building the single package.
cd "$work/src"
bun install --frozen-lockfile --ignore-scripts

cd "$work/src/packages/collab-web"
bun run build

if [ ! -f dist/index.html ]; then
	echo "collab-web build produced no dist/index.html" >&2
	exit 1
fi
if grep -rIlq 'um\.can\.ac' dist; then
	echo "built client still references the stripped analytics host" >&2
	exit 1
fi

rm -rf "$out"
mkdir -p "$(dirname -- "$out")"
cp -R dist "$out"

echo "collab-web $ref -> $out"
