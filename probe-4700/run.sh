#!/usr/bin/env bash
# From the repo root, with Node 26, npm, Git, Chrome and the deployment commits locally:
#   work=$(mktemp -d -p .)
#   bash probe-4700/run.sh "$work" after prepare
#   bash probe-4700/run.sh "$work" before prepare
#   bash probe-4700/run.sh "$work" before recovery  # repeat for after and other lanes
#   bash probe-4700/control.sh "$work"             # optional undeployed queue control
# Prepare restores lockfiles. Run batch one copy at a time. The test-only driver and
# loopback servers are common fixtures, extracted separately, never the product source.
# Each lane writes a fresh log to "$work"/{before,after}/results. Preserve it before
# repeating. For loads-first.log use EARLY_TRIAL=1 (21 stops rather than 23).
# The first alarm and loads observers exited normally, but editing the wrapper while
# they ran broke the outer shell after capture. Both lanes were run again cleanly.
set -euo pipefail
umask 077
scripts=$(cd "$(dirname "$0")" && pwd)
scratch=$(realpath "$1")
side=$2
case "$side" in
  before) rev=1b616e5c430d888d40a67f01b066da451ad51164 ;;
  after) rev=cb116f2e3c59716fcd8d8eed89917c5b3d1a3b5f ;;
  *) exit 2 ;;
esac
legacy=ddde24d3c23848412f6db453e9b9423ac99a2e2c
fixture=cb116f2e3c59716fcd8d8eed89917c5b3d1a3b5f
base="$scratch/$side"
app="$base/hosted/open"
lane=$3
if [ "$lane" = prepare ]; then
  mkdir -p "$base"/{home,tmp,legacy,results}
  if [ ! -d "$app" ]; then
    git archive "$rev" hosted plugins/desk | tar -x -C "$base"
    git archive "$legacy" hosted/open hosted/src hosted/package.json hosted/package-lock.json plugins/desk | tar -x -C "$base/legacy"
    (export HOME=$base/home TMPDIR=$base/tmp
      cd "$base/hosted"
      npm ci --no-audit --no-fund --omit=dev --ignore-scripts
      cd "$app" && npm ci --no-audit --no-fund --ignore-scripts
      cd "$base/legacy/hosted" && npm ci --no-audit --no-fund --omit=dev --ignore-scripts
      cd "$base/legacy/hosted/open" && npm ci --no-audit --no-fund --ignore-scripts)
  fi
  git archive "$fixture" tests/desk/mcp/__tests__/_remove_tree.js hosted/open/test/{service.js,sqlite.js,alarm-worker.js,newcomers-microsoft.js,sign-up-check.test.js} hosted/test/{provision-identity.test.js,fixtures/fake-cloud.mjs} | tar -x -C "$base"
  if [ "$side" = before ]; then
    # Browser driver only; not imported by the Worker or commands.
    cp -aT "$scratch/after/hosted/open/node_modules/playwright-core" "$base/browser-driver"
  fi
  exit 0
fi
case "$lane" in
  admin|monitor|alerts|recovery|alarm|queue|loads|upgrade|moves|catchup|online|batch|pages) ;;
  *) exit 2 ;;
esac
mkdir -p "$base/tmp/$lane" "$base/home/$lane"
tmp="$base/tmp/$lane"
case "$lane" in
  pages|monitor|moves)
    # Chrome's Unix-domain socket names must be shorter than 108 bytes.
    short=$(mktemp -d /tmp/local-desk.XXXXXXXX)
    ln -s "$tmp" "$short/t"
    trap 'unlink "$short/t"; rmdir "$short"' EXIT
    tmp=$short/t ;;
esac
cp "$scripts/observe.mjs" "$app/test/observe-$lane.mjs"
cp "$scripts/$lane.mjs" "$app/test/trial-$lane.mjs"
export GIT_PAGER=cat
(
  printf 'release=%s lane=%s node=%s utc=%s\n' "$rev" "$lane" "$(node -v)" "$(date -u +%FT%TZ)"
  git archive "$rev" hosted/open/src hosted/src hosted/public hosted/open/wrangler.jsonc hosted/open/migrations hosted/infra hosted/open/package-lock.json hosted/package-lock.json hosted/open/newcomers.mjs | tar -d -C "$base"
  if [ "$lane" = upgrade ]; then
    git archive "$legacy" hosted/open/src hosted/src hosted/open/package-lock.json | tar -d -C "$base/legacy"
    echo "seed=$legacy"
  fi
  if [ "$lane" = monitor ] && [ "$side" = after ]; then
    git archive "$rev" hosted/open/sign-up-check.mjs | tar -d -C "$base"
  fi
  cd "$app"
  timeout -k 15s 900s env -i PATH="$PATH" HOME="$base/home/$lane" TMPDIR="$tmp" \
    CI=1 WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false NO_UPDATE_NOTIFIER=1 GIT_CONFIG_NOSYSTEM=1 \
    CHROME=/usr/bin/google-chrome RELEASE="$rev" RESULTS="$base/results" EARLY_TRIAL="${EARLY_TRIAL:-0}" \
    node --no-warnings "test/observe-$lane.mjs" "$lane"
  echo 'observer exited 0'
) | tee "$base/results/$lane.log"
