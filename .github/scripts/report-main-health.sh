#!/usr/bin/env bash
# Keeps one open "main is red: <check>" issue, labelled red-main, while a check that runs on main after the merge fails there, and closes it
# when the check passes on main again. Pull requests run the same checks (AGENTS.md, "CI tiers"), so a failure here is a merge that interacts
# badly with another; this issue is how a red main reaches its owner, the PR clock, the next agent and the Desk release, which refuses to build while it is open. Run only on pushes to main, with GH_TOKEN allowed to write issues.
# Usage: report-main-health.sh "<check name>" <success|failure|cancelled|skipped> <run url> <commit sha> [workflow]
set -euo pipefail
check="$1"
result="$2"
run_url="$3"
sha="$4"
workflow="${5:-}"
if [ -z "$workflow" ] && [ -n "${GITHUB_WORKFLOW_REF:-}" ]; then
  ref_path="${GITHUB_WORKFLOW_REF%@*}"
  workflow="${ref_path##*/}"
fi
repo="${GITHUB_REPOSITORY:?}"
title="main is red: $check"
label="red-main"

open="$(gh issue list --repo "$repo" --state open --label "$label" --search "\"$title\" in:title" --json number,title --jq "map(select(.title == \"$title\")) | .[0].number // empty")"

if [ "$result" = "success" ]; then
  if [ -n "$open" ]; then
    # Main's runs finish out of order, so a green result closes the issue only when its commit carries every failure the issue
    # records. A compare that fails leaves the issue open.
    for failed in $(gh issue view "$open" --repo "$repo" --json body,comments --jq '[.body, .comments[].body] | map(scan("red-main-sha: ([0-9a-f]{40})") | .[0]) | unique | .[]'); do
      status="$(gh api "repos/$repo/compare/$failed...$sha" --jq .status || echo unknown)"
      if [ "$status" != "ahead" ] && [ "$status" != "identical" ]; then
        echo "Green on ${sha:0:12}, which does not carry the failure on ${failed:0:12} (compare: $status); the issue stays open."
        exit 0
      fi
    done
    gh issue close "$open" --repo "$repo" --comment "Green again on \`${sha:0:12}\`: $run_url"
  fi
  exit 0
fi
# A cancelled or skipped gate is not a verdict on main; only a failure opens the issue.
[ "$result" = "failure" ] || exit 0

# Main's runs finish out of order: if a newer commit on main carrying this commit already passed this check in this workflow,
# leave red-main untouched instead of opening a stale issue that the already-finished green run will never close.
# Any API lookup failure falls through and reports the failure so a real red main is never missed.
if [ -n "$workflow" ]; then
  compare_json="$(gh api "repos/$repo/compare/$sha...main" 2> /dev/null || true)"
  if [ -n "$compare_json" ] && printf '%s\n' "$compare_json" | jq -e '.status == "ahead"' > /dev/null 2>&1; then
    ahead_shas="$(printf '%s\n' "$compare_json" | jq -c 'if ((.ahead_by // 0) > 0 and (.commits | length) == (.ahead_by // 0)) then [.commits[].sha] else null end')"
    runs_json="$(gh api "repos/$repo/actions/workflows/$workflow/runs?branch=main&per_page=50" 2> /dev/null || true)"
    if [ -n "$runs_json" ]; then
      candidates="$(printf '%s\n' "$runs_json" | jq -r --arg sha "$sha" --argjson ahead "$ahead_shas" '
        (.workflow_runs // [])
        | map(select(
            .head_sha != $sha
            and (.head_branch == null or .head_branch == "main")
            and ($ahead == null or (.head_sha as $h | $ahead | index($h) != null))
            and (.event == "push" or (.event == "workflow_dispatch" and ((.display_title // "") | startswith("Partial:") | not)))
          ))
        | group_by(.head_sha)
        | map(sort_by(.created_at, .id) | last)
        | sort_by(.created_at, .id) | reverse
        | (if $ahead == null then .[0:10] else . end)
        | .[]
        | select((.status == "completed" and .conclusion == "success") or .status == "in_progress")
        | [.head_sha, (.id | tostring), .status, (.conclusion // "-"), (.html_url // "-")]
        | @tsv
      ' 2> /dev/null || true)"
      while IFS=$'\t' read -r cand_sha cand_id cand_status cand_conclusion cand_url; do
        [ -n "$cand_sha" ] || continue
        cand_compare="$(gh api "repos/$repo/compare/$sha...$cand_sha" --jq .status 2> /dev/null || echo unknown)"
        [ "$cand_compare" = "ahead" ] || continue
        if [ "$cand_status" = "completed" ] && [ "$cand_conclusion" = "success" ]; then
          echo "Failure on ${sha:0:12} is already superseded by green run on ${cand_sha:0:12}: $cand_url"
          exit 0
        fi
        if [ "$cand_status" = "in_progress" ]; then
          jobs_json="$(gh api --paginate "repos/$repo/actions/runs/$cand_id/jobs?per_page=100" 2> /dev/null || true)"
          if [ -n "$jobs_json" ] && printf '%s\n' "$jobs_json" | jq -se --arg check "$check" '
            [.[].jobs[]? | select(.name == $check)] | any(.status == "completed" and .conclusion == "success")
          ' > /dev/null 2>&1; then
            echo "Failure on ${sha:0:12} is already superseded by green $check job on ${cand_sha:0:12}: $cand_url"
            exit 0
          fi
        fi
      done <<< "$candidates"
    fi
  fi
fi

body="\`$check\` failed on main at \`${sha:0:12}\`: $run_url

Who fixes it (AGENTS.md, \"Red main\"): the author of the pull request that turned it red, within 30 minutes, by a fix or a revert. If that agent is gone, whoever reads this first reverts the commit. The Desk release ships nothing until main is green again.

<!-- red-main-sha: $sha -->"
if [ -n "$open" ]; then
  gh issue comment "$open" --repo "$repo" --body "$body"
else
  if ! gh label create "$label" --repo "$repo" --color B60205 --description "A check that runs on main after the merge is failing there" 2> /dev/null; then
    gh api "repos/$repo/labels/$label" --jq .name > /dev/null
  fi
  gh issue create --repo "$repo" --title "$title" --label "$label" --body "$body"
fi
