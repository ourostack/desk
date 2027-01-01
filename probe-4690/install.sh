#!/bin/bash
# Run from an owned Desk worktree with both stable objects and Node >=22.18.
set -euo pipefail
umask 077
repo=$(git rev-parse --show-toplevel)
base=$(mktemp -d -p "$repo" .desk-observe-XXXXXXXX)
install_release() {
    local dir="$base/$1" sha="$2"
    test "$(git -C "$repo" log -1 --format=%s "$sha")" = "Release Desk $1"
    mkdir -p "$dir/bin" "$dir/install"
    git -C "$repo" archive "$sha:plugins/desk" | tar -xC "$dir/install"
    (cd "$dir"/install/mcp/artifacts/runtime-deps/*/any-any-node-any/* && sha256sum -c runtime-deps.sha256)
    tar -xzf "$dir"/install/mcp/artifacts/runtime-deps/*/any-any-node-any/*/runtime-deps.tgz -C "$dir/install/mcp" node_modules
    for tool in git node gzip; do ln -s "$(command -v "$tool")" "$dir/bin/$tool"; done
    git init -q --bare "$dir/stable.git"
    git --git-dir="$dir/stable.git" fetch --no-tags -q --depth=1 "file://$repo" "$sha:refs/heads/release"
    git --git-dir="$dir/stable.git" symbolic-ref HEAD refs/heads/release
    test "$(git --git-dir="$dir/stable.git" rev-parse HEAD)" = "$sha"
    echo "Installed Desk $1 $sha"
}
install_release 3.2.1653 43e8c308a277ba691a8754022a20cababf5e2df7
install_release 3.2.1654 fcc5fd82238ab928c9a41d21d2af0955bbd418fb
mkdir "$base/probe"
cp "$(dirname "$0")"/{observe.py,reads.cjs} "$base/probe/"
echo "Working directory: $base"
# For each version, from that directory:
# timeout -k 10s 850s env -i PATH=/usr/bin:/bin /usr/bin/python3 -B probe/observe.py VERSION
