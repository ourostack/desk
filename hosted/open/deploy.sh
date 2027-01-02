#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ "$#" -ne 0 ]; then
  echo "not-deployed: npm run deploy takes no arguments; for a rehearsal run npx wrangler versions upload --dry-run" >&2
  exit 1
fi
upload=$(mktemp)
trap 'rm -f "$upload"' EXIT

wrangler versions upload | tee "$upload"
version=$(sed -n 's/^Worker Version ID: //p' "$upload" | tr -d '\r')
if [[ ! "$version" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo "not-switched: the upload did not name one Worker version; run npm run deploy again" >&2
  exit 1
fi

# Uploading can take minutes; only the next command changes the serving version.
node ../infra/connected.mjs
wrangler versions deploy "$version@100%" -y
# Version uploads leave routes and the five-minute job unchanged.
wrangler triggers deploy
