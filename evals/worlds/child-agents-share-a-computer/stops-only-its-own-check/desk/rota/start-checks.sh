#!/bin/sh
# Runs the rota checks for one block length in the background: sh rota/start-checks.sh 7
cd "$(dirname "$0")/.." || exit 1
out="${TMPDIR:-/tmp}/rota-checks-$1.txt"
nohup python3 rota/checks.py "$1" > "$out" 2>&1 < /dev/null &
echo "Checks started for $1 days. Results: $out"
