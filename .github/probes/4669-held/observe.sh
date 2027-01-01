#!/bin/bash
# Run from a new private scratch directory with the two stable commits in
# objects.git, the official portable Node tarball and this file beside held.mjs.
set -euo pipefail
umask 077
v=$1
case "$v" in
  3.2.1651) sha=2416c739177ad6bc7a6b4bdd3a00af584c3aaed3 ;;
  3.2.1652) sha=65f5567ff75de27f17d4676eb1e2cad596b28588 ;;
  *) exit 2 ;;
esac
dir="$PWD/final-$v"
mkdir "$dir"
cp held.mjs "$dir"
node=node-v22.22.0-linux-x64.tar.xz
echo "9aa8e9d2298ab68c600bd6fb86a6c13bce11a4eca1ba9b39d79fa021755d7c37  $node" | sha256sum -c -
tar -xJf "$node" --strip-components=1 -C "$dir" node-v22.22.0-linux-x64/bin/node
git --git-dir=objects.git archive "$sha" plugins/desk | tar -xf - -C "$dir"
tree=$(git --git-dir=objects.git rev-parse "$sha:plugins/desk")
cd "$dir"
mcp=plugins/desk/mcp
pack="$mcp/artifacts/runtime-deps/1.4.0-alpha.6/any-any-node-any/465a2804aa5f912d228fcd7d8141960f3a3f7dc6acdbb4f42a9a790394271cb4"
(cd "$pack" && sha256sum -c runtime-deps.sha256)
tar -xzf "$pack/runtime-deps.tgz" -C "$mcp" --wildcards 'node_modules/*'
printf 'Stable %s %s plugins/desk %s\n' "$v" "$sha" "$tree"
sha256sum held.mjs bin/node "$pack/runtime-deps.tgz" "$mcp/package-lock.json"
rc=0
timeout --kill-after=10s 600s env -i PATH="$PWD/bin:/usr/local/bin:/usr/bin:/bin" HOME="$PWD" TMPDIR="$PWD" \
  node held.mjs followup "$PWD" "$PWD/observations" "$v" > "$v.jsonl" 2> "$v.stderr" || rc=$?
printf 'Desk %s exit %s\n' "$v" "$rc"
if test -s "$v.stderr"; then tail -18 "$v.stderr" >&2; fi
if test -s observations/process.json; then
  group=$(jq -r '.parent' observations/process.json)
  if ps -eo pgid= | awk -v group="$group" '$1 == group { found=1 } END { exit !found }'; then
    echo 'Observation group still running' >&2
    exit 1
  fi
  echo 'Observation process group exited'
fi
wc -l "$v.jsonl"
sha256sum "$v.jsonl"
exit "$rc"
