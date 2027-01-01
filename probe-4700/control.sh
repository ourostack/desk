#!/usr/bin/env bash
set -euo pipefail
umask 077
scripts=$(cd "$(dirname "$0")" && pwd)
base=$(realpath "$1")/control
rev=26a044919612f4902c85d62dcf533f7fb69c8b6a
fixture=cb116f2e3c59716fcd8d8eed89917c5b3d1a3b5f
mkdir -p "$base"/{tmp,home,results}
if [ ! -d "$base/hosted" ]; then
  git archive "$rev" hosted plugins/desk | tar -x -C "$base"
fi
if [ ! -d "$base/hosted/open/node_modules" ]; then
  (export HOME=$base/home TMPDIR=$base/tmp
    cd "$base/hosted"
    npm ci --no-fund --no-audit --ignore-scripts --omit=dev
    cd open
    npm ci --no-fund --no-audit --ignore-scripts)
fi
git archive "$fixture" tests/desk/mcp/__tests__/_remove_tree.js hosted/open/test/{service.js,sqlite.js} plugins/desk/mcp/src/util/remove-retry.js | tar -x -C "$base"
cp "$scripts/observe.mjs" "$base/hosted/open/test/observe-queue.mjs"
cp "$scripts/queue.mjs" "$base/hosted/open/test/trial-queue.mjs"
(
  printf 'unreleased-control=%s lane=queue node=%s utc=%s\n' "$rev" "$(node -v)" "$(date -u +%FT%TZ)"
  git archive "$rev" hosted/open/src hosted/src hosted/open/wrangler.jsonc hosted/open/migrations hosted/open/package-lock.json hosted/package-lock.json | tar -d -C "$base"
  cd "$base/hosted/open"
  timeout -k 15s 480s env -i PATH="$PATH" HOME="$base/home" TMPDIR="$base/tmp" \
    CI=1 WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false GIT_CONFIG_NOSYSTEM=1 \
    CONTROL="$rev" node --no-warnings test/observe-queue.mjs queue
  echo 'observer exited 0'
) | tee "$base/results/queue.log"
