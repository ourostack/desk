#!/usr/bin/env bash
# Run from the worktree root on Linux with unshare and the three release objects.
# bash probe-4677/run.sh 1653 archive     # or hold
# bash probe-4677/run.sh 1653 sync matrix direct     # or crew, crew-pr
# bash probe-4677/run.sh 1653 sync single crew before resume 1
# bash probe-4677/run.sh 1653 sync reblocked crew-pr
# Each invocation prints its own disposable root on stderr. Keep stdout for evidence.
# From the evidence directory: python3 capture.py archive hold sync crew
set -euo pipefail
umask 077
old=65f5567ff75de27f17d4676eb1e2cad596b28588
case "$1" in
  1652) ref=$old ;;
  1653) ref=43e8c308a277ba691a8754022a20cababf5e2df7 ;;
  1655) ref=20553d7b6ec628ee85fa4e2f7421b769d432d276 ;;
  *) exit 2 ;;
esac
root=$(mktemp -d "$PWD/.observer-4677.XXXXXXXX")
printf 'Scratch: %s\n' "$(basename "$root")" >&2
mkdir "$root/home" "$root/tmp"
git archive "$ref" plugins/desk | tar -x -C "$root"
cp probe-4677/*.mjs "$root/"
cd "$root"
mcp=plugins/desk/mcp
packs=("$mcp"/artifacts/runtime-deps/*/*/*/runtime-deps.tgz)
test "${#packs[@]}" = 1
(cd "$(dirname "${packs[0]}")" && sha256sum -c runtime-deps.sha256)
sha256sum "${packs[0]}" | cut -d' ' -f1
tar -xzf "${packs[0]}" -C "$mcp" node_modules
printf 'release %s  plugins/desk %s\n' "$ref" "$(git rev-parse "$ref:plugins/desk")"
git --version
shift
env -i HOME="$PWD/home" TMPDIR="$PWD/tmp" PATH="/usr/local/bin:/usr/bin:/bin" \
  XDG_STATE_HOME="$PWD/home/state" XDG_CACHE_HOME="$PWD/home/cache" \
  XDG_CONFIG_HOME="$PWD/home/config" XDG_DATA_HOME="$PWD/home/data" \
  GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0 LC_ALL=C \
  timeout -k 5 900 unshare -n -p -f --kill-child --mount-proc -- /usr/sbin/tini -- node observe.mjs "$@"
echo 'Offline PID namespace exited.'
