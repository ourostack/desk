#!/usr/bin/env bash
# Deploys the commit checked out here to hooks.ouro.bot, desk.ouro.bot and crew.ouro.bot, and fails unless that commit is what answers at each afterwards.
# The new version stays only if it can sign in, save and read a desk (../infra/save-check.mjs). If that or any step before it fails, whatever
# had changed goes back to the version it ran before. Going back restores the code and settings, not the container's image or a D1 migration.
# With CLOUDFLARE_LOGS_TOKEN (../infra/connected.mjs says what it needs), it waits before each change until nobody is connected.
# Needs CLOUDFLARE_API_TOKEN with Workers Scripts Edit, plus D1 Edit when the commit brings a new D1 migration. The gateway's code travels as
# a Worker asset, so the container's image (hosted/Dockerfile: Node, Git, gh) is published only when it changes (README.md).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
version=$(git rev-parse HEAD)
# main.js runs only from its real path, and macOS's temporary folder is a symlink.
build=$(cd "$(mktemp -d)" && pwd -P)
trap finish EXIT

wrangler() { npx --yes wrangler@4.170.0 "$@"; }
live() { curl -sS -o /dev/null -D - "$1" | tr -d '\r' | sed -n 's/^x-desk-version: //p' || true; }

serving() { wrangler deployments status --json --config "$1" | jq -er '.versions | max_by(.percentage).version_id'; }

# ship <wrangler config> <address that names the live version>...
ship() {
  wrangler versions upload --config "$1" --tag "${version:0:12}" --message "$(git log -1 --format=%s | cut -c1-100)" --var "DESK_VERSION:$version" | tee "$build/upload.txt"
  # One dropped connection must not undo the deploy, and asking for the same version twice changes nothing.
  for try in 1 2 3; do
    # The upload can take minutes, and it is the next line that can cut someone off.
    quiet
    if wrangler versions deploy "$(sed -n 's/^Worker Version ID: //p' "$build/upload.txt")@100%" --config "$1" -y; then break; fi
    [ "$try" != 3 ] || { echo "not-switched: Cloudflare did not take the new version in 3 tries" >&2; exit 1; }
    sleep 10
  done
  for address in "${@:2}"; do
    for _ in $(seq 60); do
      if [ "$(live "$address")" = "$version" ]; then echo "$address runs $version"; continue 2; fi
      sleep 5
    done
    echo "old-version-answers: $address runs $(live "$address"), not $version" >&2
    exit 1
  done
}

# Waits, for 20 minutes at most, until nobody is connected. Not being able to tell counts as somebody.
quiet() {
  if [ -z "${CLOUDFLARE_LOGS_TOKEN:-}" ]; then echo "CLOUDFLARE_LOGS_TOKEN is not set, so this does not look whether someone is connected"; return 0; fi
  local until=$((SECONDS + 20 * 60))
  for _ in $(seq 20); do
    if node hosted/infra/connected.mjs; then return 0; fi
    # One look can take over 3 minutes when Cloudflare's counts run behind.
    [ "$SECONDS" -lt "$until" ] || break
    sleep 60
  done
  echo "someone-is-connected: after 20 minutes someone still uses hosted Desk, or that can't be told" >&2
  exit 1
}

# check <save-check.mjs> <version>: exit 75 says the desks people use had all the room, which proves nothing either way, so it asks again.
check() {
  until node "$1" --real --version "$2"; do
    checked=$?
    [ $checked = 75 ] || return $checked
    sleep 60
  done
}

# restore <wrangler config> <version id>: nothing to do when that version still serves. It runs from the EXIT trap, where a bare `return`
# gives back the deploy's own failure in bash 5.2 and older, so success is said out loud.
restore() {
  for _ in 1 2 3 4 5; do
    if [ "$(serving "$1")" = "$2" ]; then return 0; fi
    # Cloudflare refuses "versions deploy" for a version whose secrets had other values than now. With no terminal, rollback asks nothing.
    wrangler rollback "$2" --config "$1" -y -m "Back from ${version:0:12}" < /dev/null || sleep 10
  done
  [ "$(serving "$1")" = "$2" ]
}

# Runs however the script ends. `shipping` is set from the first change to the addresses until the new version has passed its check.
finish() {
  status=$?
  # Bash also runs this trap in a background job stopped before it starts its command (the trial gateway below); only the deploy itself cleans up.
  [ "${BASHPID:-$$}" = "$$" ] || return 0
  set +e
  if [ -n "${shipping:-}" ]; then put_back; fi
  rm -rf "$build"
  exit "$status"
}

put_back() {
  if [ "$(serving "$config/wrangler.jsonc")" = "$desk_before" ] && [ "$(serving "$config/wrangler.hooks.jsonc")" = "$hooks_before" ]; then
    echo "nothing-went-live: both Workers still run what they ran before" >&2
    return
  fi
  restore "$config/wrangler.jsonc" "$desk_before"
  desk_back=$?
  if ! restore "$config/wrangler.hooks.jsonc" "$hooks_before" || [ "$desk_back" != 0 ]; then
    echo "not-rolled-back: Cloudflare did not take the versions from before; put back $desk_before (desk) and $hooks_before (hooks) by hand" >&2
    return
  fi
  for _ in $(seq 60); do [ "$(live https://desk.ouro.bot/)" = "$before" ] && break; sleep 5; done
  # The restored version's own check also replaces the containers that started on the bad one. A slow machine must not make a working version
  # look down, so it gets 3 minutes a call; a version from before that setting is checked with this commit's check.
  git show "$before:hosted/infra/save-check.mjs" > "$build/save-check.mjs" && grep -q DESK_CHECK_CALL_MS "$build/save-check.mjs" || cp hosted/infra/save-check.mjs "$build/"
  if DESK_CHECK_CALL_MS=180000 check "$build/save-check.mjs" "$before"; then
    echo "rolled-back: $version did not pass, so desk.ouro.bot runs $before again, which can save" >&2
  elif [ "$checked" = 78 ]; then
    echo "rolled-back-unchecked: $version did not pass, and desk.ouro.bot runs $before again, but whether that can save is not known: see UNREAD above" >&2
  else
    echo "rolled-back-and-down: $version did not pass, and $before, which desk.ouro.bot runs again, can't save either" >&2
  fi
}

[ -s ~/.ouro/probe-hosted-check.json ] && [ -s ~/.ouro/hosted-check-crew.json ] || { echo "no-check-sign-in: nothing was deployed, because the new version could not be checked" >&2; exit 1; }
# Through a file: tar can stop reading a pipe before git has written it all, which ends the script.
git archive -o "$build/source.tar" HEAD hosted plugins/desk
tar -xf "$build/source.tar" -C "$build"
config="$build/hosted/cloudflare"
npm ci --omit=dev --silent --prefix "$build/hosted"
npm ci --omit=dev --silent --prefix "$build/plugins/desk/mcp"
# A person waits while a waking container unpacks this, so it leaves out what only people and editors read: nearly half the files.
COPYFILE_DISABLE=1 tar --no-xattrs --exclude hosted/test --exclude '*.map' --exclude '*.d.ts' --exclude '*.d.mts' --exclude '*.d.cts' -czf "$build/code.tgz" -C "$build" hosted plugins
# The code has to start before anything goes live: the addresses below answer without it.
mkdir "$build/try"
tar -xzf "$build/code.tgz" -C "$build/try"
: > "$build/try.log"
PORT=8099 DESK_SIGNING_KEY=$(openssl rand -hex 32) node "$build/try/hosted/src/main.js" 2> "$build/try.log" &
gateway=$!
for _ in $(seq 300); do curl -fsS http://127.0.0.1:8099/healthz > "$build/healthz" 2>/dev/null && break; sleep 0.2; done
# -9, because a plain kill that lands before node starts makes the background shell run `finish` and delete the build.
kill -9 "$gateway" || true
grep -qx ok "$build/healthz" || { cat "$build/try.log" >&2 || true; echo "gateway-did-not-start: nothing was deployed" >&2; exit 1; }

mkdir "$build/hosted/public/code"
mv "$build/code.tgz" "$build/hosted/public/code/$version.tgz"
if ! git diff --quiet "$(live https://hooks.ouro.bot/healthz)" HEAD -- hosted/cloudflare/migrations; then
  wrangler d1 migrations apply ouro-desk-hosted --remote --config "$config/wrangler.hooks.jsonc"
fi
hooks_before=$(serving "$config/wrangler.hooks.jsonc")
desk_before=$(serving "$config/wrangler.jsonc")
before=$(live https://desk.ouro.bot/)
shipping=1
ship "$config/wrangler.hooks.jsonc" https://hooks.ouro.bot/healthz
ship "$config/wrangler.jsonc" https://desk.ouro.bot/ https://crew.ouro.bot/
check hosted/infra/save-check.mjs "$version" || exit 1
shipping=
# The version is live and checked, so a record GitHub refuses doesn't fail the deploy.
bash hosted/infra/record-live.sh hosted-desk "Hosted Desk" "$version" || echo "not-recorded: run hosted/infra/record-live.sh hosted-desk 'Hosted Desk' $version" >&2
