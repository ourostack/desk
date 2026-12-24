#!/usr/bin/env bash
# Deploys the commit checked out here to hooks.ouro.bot and desk.ouro.bot, and fails unless that commit is what answers at both afterwards.
# Needs CLOUDFLARE_API_TOKEN with Workers Scripts Edit, plus D1 Edit when the commit brings a new D1 migration. The gateway's code travels as
# a Worker asset, so the container's image (hosted/Dockerfile: Node, Git, gh) is published only when it changes (README.md).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
version=$(git rev-parse HEAD)
# main.js runs only from its real path, and macOS's temporary folder is a symlink.
build=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$build"' EXIT

wrangler() { npx --yes wrangler@4.170.0 "$@"; }
live() { curl -fsS -o /dev/null -D - "$1" | tr -d '\r' | sed -n 's/^x-desk-version: //p' || true; }

# ship <wrangler config> <address that names the live version>
ship() {
  wrangler versions upload --config "$1" --tag "${version:0:12}" --message "$(git log -1 --format=%s | cut -c1-100)" --var "DESK_VERSION:$version" | tee "$build/upload.txt"
  wrangler versions deploy "$(sed -n 's/^Worker Version ID: //p' "$build/upload.txt")@100%" --config "$1" -y
  for _ in $(seq 60); do
    if [ "$(live "$2")" = "$version" ]; then echo "$2 runs $version"; return; fi
    sleep 5
  done
  echo "old-version-answers: $2 runs $(live "$2"), not $version" >&2
  exit 1
}

git archive HEAD hosted plugins/desk | tar -x -C "$build"
config="$build/hosted/cloudflare"
if ! git diff --quiet "$(live https://hooks.ouro.bot/healthz)" HEAD -- hosted/cloudflare/migrations; then
  wrangler d1 migrations apply ouro-desk-hosted --remote --config "$config/wrangler.hooks.jsonc"
fi
npm ci --omit=dev --silent --prefix "$build/hosted"
npm ci --omit=dev --silent --prefix "$build/plugins/desk/mcp"
ship "$config/wrangler.hooks.jsonc" https://hooks.ouro.bot/healthz

COPYFILE_DISABLE=1 tar --no-xattrs --exclude hosted/test -czf "$build/code.tgz" -C "$build" hosted plugins
# The code has to start before it goes live: the address below answers without it.
mkdir "$build/try"
tar -xzf "$build/code.tgz" -C "$build/try"
PORT=8099 DESK_SIGNING_KEY=$(openssl rand -hex 32) node "$build/try/hosted/src/main.js" 2> "$build/try.log" &
gateway=$!
for _ in $(seq 300); do curl -fsS http://127.0.0.1:8099/healthz > "$build/healthz" 2>/dev/null && break; sleep 0.2; done
kill "$gateway" || true
grep -qx ok "$build/healthz" || { cat "$build/try.log" >&2; echo "gateway-did-not-start: nothing was deployed to desk.ouro.bot" >&2; exit 1; }

mkdir "$build/hosted/public/code"
mv "$build/code.tgz" "$build/hosted/public/code/$version.tgz"
ship "$config/wrangler.jsonc" https://desk.ouro.bot/
