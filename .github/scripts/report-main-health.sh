#!/usr/bin/env bash
# Keeps one open "main is red: <check>" issue, labelled red-main, while a check that runs on main after the merge fails there, and closes it
# when the check passes on main again. Pull requests run the same checks (AGENTS.md, "CI tiers"), so a failure here is a merge that interacts
# badly with another; this issue is how a red main reaches its owner, the PR clock, the next agent and the Desk release, which refuses to build while it is open. Run only on pushes to main, with GH_TOKEN allowed to write issues.
# Usage: report-main-health.sh "<check name>" <success|failure|cancelled|skipped> <run url> <commit sha> [workflow] [base sha]
# `base` is the commit main's previous test run started on: the issue lists every merge after it, because this run tested them together.
# An empty `base` means the turn script could not find it, so the issue says earlier merges may be included; leave it out when a run tests one merge.
set -euo pipefail
check="$1"
result="$2"
run_url="$3"
sha="$4"
workflow="${5:-}"
base="${6:-}"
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
        | select((.status == "completed" and .conclusion == "success") or .status == "in_progress" or (.status == "completed" and .conclusion == "failure"))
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
        # One run holds both suites, so a run still going, or one the other suite failed, can already have passed this check. Its jobs are named "<suite> / <check>".
        if [ "$cand_status" = "in_progress" ] || [ "$cand_conclusion" = "failure" ]; then
          jobs_json="$(gh api --paginate "repos/$repo/actions/runs/$cand_id/jobs?per_page=100" 2> /dev/null || true)"
          if [ -n "$jobs_json" ] && printf '%s\n' "$jobs_json" | jq -se --arg check "$check" '
            [.[].jobs[]? | select(.name == $check or (.name | endswith(" / " + $check)))] | any(.status == "completed" and .conclusion == "success")
          ' > /dev/null 2>&1; then
            echo "Failure on ${sha:0:12} is already superseded by green $check job on ${cand_sha:0:12}: $cand_url"
            exit 0
          fi
        fi
      done <<< "$candidates"
    fi
  fi
fi

covered=""
if [ -n "$base" ]; then
  # Walks first parents, so a merge's own branch commits and the release line are left out. Without a complete list the issue links the comparison instead.
  covered="$(gh api "repos/$repo/compare/$base...$sha" 2> /dev/null | jq -r --arg base "$base" --arg sha "$sha" '
    (.commits | map({key: .sha, value: .}) | from_entries) as $by
    | def walk($at): if $at == $base then empty elif $by[$at] == null then error("incomplete") else $by[$at], walk($by[$at].parents[0].sha) end;
    [walk($sha)]
    | "This run tested \(length) merge\(if length == 1 then "" else "s together, newest first" end):\n",
      (.[] | "- `\(.sha[0:12])` \(.commit.message | split("\n")[0]) (by \(.author.login // .commit.author.name))")
  ' 2> /dev/null)" || covered="This run tested every merge in https://github.com/$repo/compare/$base...$sha"
  covered="$covered

"
elif [ $# -ge 6 ]; then
  covered="This run may have tested earlier merges too, because the last commit tested before it could not be found when it started."
  # Finished runs only: one still going may have started after this one, and an older commit only makes the comparison longer.
  earlier="$(gh api "repos/$repo/actions/workflows/$workflow/runs?branch=main&event=push&status=completed&per_page=50" 2> /dev/null | jq -r --arg sha "$sha" '
    [.workflow_runs[] | select(.head_sha != $sha and (.conclusion == "success" or .conclusion == "failure"))] | sort_by(.run_number) | reverse | .[:10][].head_sha' 2> /dev/null || true)"
  for tested in $earlier; do
    if [ "$(gh api "repos/$repo/compare/$tested...$sha" --jq .status 2> /dev/null || true)" = "ahead" ]; then
      covered="$covered The last commit known to be tested before it is \`${tested:0:12}\`: https://github.com/$repo/compare/$tested...$sha"
      break
    fi
  done
  covered="$covered

"
fi

body="\`$check\` failed on main at \`${sha:0:12}\`: $run_url

${covered}Who fixes it (AGENTS.md, \"Red main\"): the author of the pull request that turned it red, within 30 minutes, by a fix or a revert. If that agent is gone, whoever reads this first reverts the commit. The Desk release ships nothing until main is green again.

<!-- red-main-sha: $sha -->"
if [ -n "$open" ]; then
  gh issue comment "$open" --repo "$repo" --body "$body"
else
  if ! gh label create "$label" --repo "$repo" --color B60205 --description "A check that runs on main after the merge is failing there" 2> /dev/null; then
    gh api "repos/$repo/labels/$label" --jq .name > /dev/null
  fi
  gh issue create --repo "$repo" --title "$title" --label "$label" --body "$body"
fi
