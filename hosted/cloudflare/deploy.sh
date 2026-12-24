#!/usr/bin/env bash
# Deploys the commit checked out here to hooks.ouro.bot, desk.ouro.bot and crew.ouro.bot, and fails unless that commit is what answers at each afterwards.
# The new version stays only if it can sign in, save and read a desk (../infra/save-check.mjs); otherwise they go back to the versions
# they ran before. Going back restores the code and settings, not the container's image or a D1 migration.
# Needs CLOUDFLARE_API_TOKEN with Workers Scripts Edit, plus D1 Edit when the commit brings a new D1 migration. The gateway's code travels as
# a Worker asset, so the container's image (hosted/Dockerfile: Node, Git, gh) is published only when it changes (README.md).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
version=$(git rev-parse HEAD)
# main.js runs only from its real path, and macOS's temporary folder is a symlink.
build=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$build"' EXIT

wrangler() { npx --yes wrangler@4.170.0 "$@"; }
live() { curl -sS -o /dev/null -D - "$1" | tr -d '\r' | sed -n 's/^x-desk-version: //p' || true; }

serving() { wrangler deployments status --json --config "$1" | jq -er '.versions | max_by(.percentage).version_id'; }

# ship <wrangler config> <address that names the live version>...
ship() {
  wrangler versions upload --config "$1" --tag "${version:0:12}" --message "$(git log -1 --format=%s | cut -c1-100)" --var "DESK_VERSION:$version" | tee "$build/upload.txt"
  wrangler versions deploy "$(sed -n 's/^Worker Version ID: //p' "$build/upload.txt")@100%" --config "$1" -y
  for address in "${@:2}"; do
    for _ in $(seq 60); do
      if [ "$(live "$address")" = "$version" ]; then echo "$address runs $version"; continue 2; fi
      sleep 5
    done
    echo "old-version-answers: $address runs $(live "$address"), not $version" >&2
    exit 1
  done
}

[ -s ~/.ouro/probe-hosted-check.json ] || { echo "no-check-sign-in: nothing was deployed, because the new version could not be checked" >&2; exit 1; }
git archive HEAD hosted plugins/desk | tar -x -C "$build"
config="$build/hosted/cloudflare"
if ! git diff --quiet "$(live https://hooks.ouro.bot/healthz)" HEAD -- hosted/cloudflare/migrations; then
  wrangler d1 migrations apply ouro-desk-hosted --remote --config "$config/wrangler.hooks.jsonc"
fi
npm ci --omit=dev --silent --prefix "$build/hosted"
npm ci --omit=dev --silent --prefix "$build/plugins/desk/mcp"
hooks_before=$(serving "$config/wrangler.hooks.jsonc")
desk_before=$(serving "$config/wrangler.jsonc")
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
ship "$config/wrangler.jsonc" https://desk.ouro.bot/ https://crew.ouro.bot/

if ! node hosted/infra/save-check.mjs --real --version "$version"; then
  wrangler versions deploy "$desk_before@100%" --config "$config/wrangler.jsonc" -y
  wrangler versions deploy "$hooks_before@100%" --config "$config/wrangler.hooks.jsonc" -y
  for _ in $(seq 60); do [ "$(live https://desk.ouro.bot/)" != "$version" ] && break; sleep 5; done
  before=$(live https://desk.ouro.bot/)
  # The restored version's own check also replaces the containers that started on the bad one.
  git show "$before:hosted/infra/save-check.mjs" > "$build/save-check.mjs" || cp hosted/infra/save-check.mjs "$build/"
  if node "$build/save-check.mjs" --real --version "$before"; then
    echo "rolled-back: $version can't save, so desk.ouro.bot runs $before again, which can" >&2
  else
    echo "rolled-back-and-down: $version can't save, and neither can $before, which desk.ouro.bot runs again" >&2
  fi
  exit 1
fi
