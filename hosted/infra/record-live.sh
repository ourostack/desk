#!/usr/bin/env bash
# record-live.sh <environment> <name> [commit]: tells GitHub that a deploy of this commit (the one checked out, unless named) is live.
# The list of released fixes to try reads it (.github/workflows/see-it-working.yml). Needs jq and a signed-in gh.
set -euo pipefail
trap '[ $? = 0 ] || echo "record-refused: GitHub has no record that $2 runs this commit" >&2' EXIT
commit=${3:-$(git rev-parse HEAD)}
id=$(jq -n --arg environment "$1" --arg name "$2 deploy of ${commit:0:8}" --arg ref "$commit" \
  '{$ref, $environment, description: $name, auto_merge: false, required_contexts: []}' |
  gh api repos/ourostack/desk/deployments --input - --jq .id)
gh api "repos/ourostack/desk/deployments/$id/statuses" -f state=success --silent
echo "recorded: $2 runs $commit"
