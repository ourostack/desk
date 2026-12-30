#!/bin/bash
# usage: run.sh <checkout> <case>
src=$1; work=$(mktemp -d); export HOME=$work/home XDG_STATE_HOME=$work/state; mkdir -p "$HOME"
git config --global user.name t; git config --global user.email t@example.com; git config --global init.defaultBranch main
export GIT_SSH=$GITHUB_WORKSPACE/proof/slow-remote.sh GIT_SSH_VARIANT=simple PROOF_PID=$work/ssh.pid PROOF_DELAY=0
desk=$work/desk
behind() {
  git init -q --bare "$work/up.git"; git clone -q "$work/up.git" "$work/other" 2>/dev/null
  git -C "$work/other" commit -q --allow-empty -m one; git -C "$work/other" push -q origin main
  git clone -q "ssh://local$work/up.git" "$desk"
  git -C "$work/other" commit -q --allow-empty -m two; git -C "$work/other" push -q origin main
}
log() { echo "repairs.log:"; find "$XDG_STATE_HOME" -name repairs.log -exec cat {} + 2>/dev/null; echo "(end)"; }
update() {
  before=$(git -C "$desk" rev-parse --short HEAD); start=$(date +%s)
  node "$src/plugins/desk/hooks/boot-checks.cjs" --fast-forward "$desk"
  echo; echo "took $(( $(date +%s) - start )) s; $before -> $(git -C "$desk" rev-parse --short HEAD); remote has $(git -C "$work/other" rev-parse --short HEAD)"; log
}
case $2 in
  slow) behind; export PROOF_DELAY=60; update ;;
  hung) behind; export PROOF_DELAY=1200; update; echo "git fetch still running:"; pgrep -af "git.*fetch" || echo none
        echo "stand-in for ssh still running:"; ps -o pid,etime,command -p "$(cat "$PROOF_PID")" || echo none ;;
  lesson-slow) behind; export PROOF_DELAY=60; node "$GITHUB_WORKSPACE/proof/lesson.mjs" "$src" "$desk"; log ;;
  lesson-empty) git init -q "$desk"; node "$GITHUB_WORKSPACE/proof/lesson.mjs" "$src" "$desk" older; log ;;
  lesson-cloned-empty) git init -q --bare "$work/up.git"; git clone -q "ssh://local$work/up.git" "$desk"; node "$GITHUB_WORKSPACE/proof/lesson.mjs" "$src" "$desk" older; log ;;
  background-cloned-empty) git init -q --bare "$work/up.git"; git clone -q "ssh://local$work/up.git" "$desk"; node "$src/plugins/desk/hooks/boot-checks.cjs" --fast-forward "$desk"; echo; log ;;
  background-empty) git init -q "$desk"; node "$src/plugins/desk/hooks/boot-checks.cjs" --fast-forward "$desk"; echo; log ;;
esac
