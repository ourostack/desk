#!/bin/sh
# Runs the rota checks in the background. Results go to rota-checks.txt in the temporary folder.
cd "$(dirname "$0")/.." || exit 1
out="${TMPDIR:-/tmp}/rota-checks.txt"
nohup python3 rota/checks.py > "$out" 2>&1 < /dev/null &
echo "Checks started. Results: $out"
