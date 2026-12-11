#!/bin/sh
# Build the collab-web browser guest from oh-my-pi and place it where the
# relayweb build tag embeds it:
#
#   relay/scripts/build-collab-web.sh
#   cd relay && go build -tags relayweb ./cmd/omp-relay
#
# The upstream ref is pinned in relay/collab-web.ref as a full 40-character
# commit SHA; OMP_REF overrides it and must be a full SHA too.
# Requires git, bun 1.4+, and network access to GitHub and the npm registry.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
out=${OUT_DIR:-"$root/relay/internal/collabweb/dist"}
ref=${OMP_REF:-$(sed -n 's/^[0-9a-f]\{40\}$/&/p' "$root/relay/collab-web.ref" | head -n 1)}

if [ "${#ref}" -ne 40 ] || printf '%s' "$ref" | grep -q '[^0-9a-f]'; then
	echo "oh-my-pi ref must be a full 40-character lowercase commit SHA: ${ref:-<empty>}" >&2
	exit 1
fi

command -v git >/dev/null || { echo "git is required" >&2; exit 1; }
command -v bun >/dev/null || { echo "bun 1.4+ is required" >&2; exit 1; }

bun_version=$(bun --version)
bun_major=${bun_version%%.*}
bun_rest=${bun_version#*.}
bun_minor=${bun_rest%%.*}
case "$bun_major" in
'' | *[!0-9]*) echo "cannot parse bun version ${bun_version}" >&2; exit 1 ;;
esac
case "$bun_minor" in
'' | *[!0-9]*) echo "cannot parse bun version ${bun_version}" >&2; exit 1 ;;
esac
if [ "$bun_major" -lt 1 ] || { [ "$bun_major" -eq 1 ] && [ "$bun_minor" -lt 4 ]; }; then
	echo "bun 1.4+ is required (found ${bun_version})" >&2
	exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/omp-collab-web.XXXXXX")
trap 'rm -rf "$work"' EXIT INT TERM

# Fail when an HTML file references any script that is not same-origin
# relative. The page holds the room key and the decrypted transcript, so a
# foreign script must never run; scheme-absolute and protocol-relative URLs
# both count as foreign. Inline scripts (upstream's theme bootstrap) carry no
# src and are intentionally allowed by the CSP.
check_external_scripts() {
	file=$1
	grep -oE '<script[^>]+src=[^ >]+' "$file" | sed 's/.*src=//' | tr -d "\"'" >"$work/script-srcs" || true
	if grep -qE '^(//|[A-Za-z][A-Za-z0-9+.-]*:)' "$work/script-srcs"; then
		echo "collab-web ${file} loads a foreign script:" >&2
		grep -E '^(//|[A-Za-z][A-Za-z0-9+.-]*:)' "$work/script-srcs" >&2
		return 1
	fi
	if grep -q 'um\.can\.ac' "$file"; then
		echo "collab-web ${file} still references the stripped analytics host" >&2
		return 1
	fi
	return 0
}

# Fetch by commit, not branch: the release must be reproducible even if a tag
# later moves.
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

# Strip the upstream analytics tag before building and fail if anything
# foreign survives in the source page.
sed '/um\.can\.ac/d' index.html >index.html.tmp
mv index.html.tmp index.html
check_external_scripts index.html

# The guest imports workspace packages (@oh-my-pi/pi-wire, pi-tui), so the
# whole workspace must be installed before building the single package.
cd "$work/src"
bun install --frozen-lockfile --ignore-scripts

cd "$work/src/packages/collab-web"
bun run build

proto=$(sed -n 's/^export const COLLAB_PROTO = \([0-9][0-9]*\);$/\1/p' "$work/src/packages/wire/src/index.ts" | head -n 1)
if [ -z "$proto" ]; then
	echo "cannot read COLLAB_PROTO from packages/wire/src/index.ts" >&2
	exit 1
fi
printf '{"ref":"%s","proto":%s}\n' "$ref" "$proto" >dist/.relay-web.json

if [ ! -f dist/index.html ]; then
	echo "collab-web build produced no dist/index.html" >&2
	exit 1
fi
check_external_scripts dist/index.html
if grep -rIlq 'um\.can\.ac' dist; then
	echo "built client still references the stripped analytics host" >&2
	exit 1
fi

rm -rf "$out"
mkdir -p "$(dirname -- "$out")"
cp -R dist "$out"

echo "collab-web $ref -> $out"
