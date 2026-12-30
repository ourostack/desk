#!/bin/sh
# Stands in for ssh: waits, then serves the local repository.
echo $$ > "$PROOF_PID"
sleep "$PROOF_DELAY"
shift
exec sh -c "$*"
