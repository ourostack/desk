#!/usr/bin/env bash
set -euo pipefail
api=repos/ourostack/desk/deployments
old=1b616e5c430d888d40a67f01b066da451ad51164
new=cb116f2e3c59716fcd8d8eed89917c5b3d1a3b5f
gh api "$api?environment=my-ouro-bot&per_page=100" --jq '.[]|[.environment,.sha,.created_at]|@tsv' |
  awk -v old="$old" -v new="$new" '$2==new{n=NR} n&&NR<=n+1{print} n&&NR==n+1&&$2==old{ok=1} END{exit !ok}'
for sha in "$new" "$old" ddde24d3c23848412f6db453e9b9423ac99a2e2c 4ff02f09e8dd388176a46484673fdaaa571a3763; do
  deployment=$(gh api "$api?environment=my-ouro-bot&sha=$sha" --jq '.[0].id')
  test -n "$deployment"
  gh api "$api/$deployment/statuses" --jq '.[]|select(.state=="success")|[.state,.created_at]|@tsv' |
    awk -v sha="$sha" '{print sha,$0} END{exit !NR}'
done
git merge-base --is-ancestor "$old" "$new"
for change in 5d3911fbda1cd39333f92db5e8e4e9e90db5a947 b91884de7b7b8a712a3a59036b7fd6b6e04f8d45 a04adeb4bcffd1a30f07c008127559ade737e809 0f811e10e0a7b75955dd1addc1c4c07690fb574b 3a106a70ff18c0aaa72ff0e5c158e3e952d64e23 611ed581ce8755a2ea526ed9d98b1bd8d097f44c "$new"; do
  git rev-list --first-parent "$old..$new" | grep -Fx "$change"
done
