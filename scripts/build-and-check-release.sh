#!/usr/bin/env bash
# Builds the Desk release on the checked-out tree and runs every check on the exact commit that would be pushed.
# The Desk release workflow (.github/workflows/desk-release.yml) and the release dry run in pull request CI
# (.github/workflows/desk-mcp-tests.yml) both call this script, so the two lists of steps cannot drift apart.
#
#   scripts/build-and-check-release.sh [--dry-run] [--skip-release-tests] [--stage auto|rc|stable]
#
# Run from the repository root with the Desk MCP dependencies installed (npm ci in plugins/desk/mcp) and a clean tree.
# Folds the pending changelog fragments with scripts/release-desk.cjs, commits the result, then checks that commit.
#   - A release run leaves the release commit on the checked-out branch.
#   - --skip-release-tests leaves out the release test step at the end. The release workflow passes it because the same step already ran in
#     the pull request's dry run; a dry run and any other caller run it.
#   - A --dry-run checks a detached commit and restores the tree. The required Validate skills job checks the pull
#     request's evaluation receipts once for all stages. A real release always checks them on the commit it ships.
# Environment: RELEASE_RUN_URL (named in the commit message; default "a release dry run"),
#   RELEASE_OUTPUT (a file that receives released=, summary=, sha= and base= lines; default none),
#   RELEASE_JSON (where release-desk.cjs writes its result; default a temporary file).
set -euo pipefail

dry_run=false
skip_release_tests=false
stage=auto
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true; shift ;;
    --skip-release-tests) skip_release_tests=true; shift ;;
    --stage)
      [ "$#" -ge 2 ] || { echo "usage: $0 [--dry-run] [--skip-release-tests] [--stage auto|rc|stable]" >&2; exit 2; }
      stage="$2"; shift 2 ;;
    *) echo "usage: $0 [--dry-run] [--skip-release-tests] [--stage auto|rc|stable]" >&2; exit 2 ;;
  esac
done
case "$stage" in
  auto|rc|stable) ;;
  *) echo "unsupported release stage $stage; use auto, rc or stable" >&2; exit 2 ;;
esac

test -z "$(git status --porcelain)" || { echo "::error::The working tree must be clean before the release is built."; exit 1; }
base="$(git rev-parse HEAD)"
original_ref="$(git symbolic-ref -q HEAD || true)"
throwaway=plugins/desk/changelog.d/zz-release-dry-run-throwaway.md
scratch="$(mktemp -d)"
release_json="${RELEASE_JSON:-$scratch/release.json}"
output() { [ -z "${RELEASE_OUTPUT:-}" ] || printf '%s\n' "$@" >> "$RELEASE_OUTPUT"; }

restore() {
  rm -rf "$scratch"
  [ "$dry_run" != true ] || rm -f "$throwaway"
  if [ "$dry_run" = true ]; then
    git reset --hard --quiet "$base"
    if [ -n "$original_ref" ]; then git checkout --quiet "${original_ref#refs/heads/}"; fi
  fi
}
trap restore EXIT
[ "$dry_run" != true ] || git checkout --quiet --detach

# A dry run with nothing pending would check nothing, so it folds a throwaway fragment: a pull request that changes only
# scripts, tests or workflows still proves the next release builds and passes. The fold deletes it, and restore removes it
# if the fold fails first.
if [ "$dry_run" = true ] && [ -z "$(git ls-files 'plugins/desk/changelog.d/*.md' | grep -v '/README\.md$' || true)" ]; then
  printf 'A throwaway fragment folded by the release dry run.\n' > "$throwaway"
fi
# A dry run on a branch behind the channel must not inherit a release it does not carry.
if git show-ref --verify --quiet refs/remotes/origin/release && git merge-base --is-ancestor refs/remotes/origin/release "$base"; then
  export RELEASE_PREVIOUS="$scratch/previous-changelog.md"
  git show refs/remotes/origin/release:plugins/desk/CHANGELOG.md > "$RELEASE_PREVIOUS"
fi
node scripts/release-desk.cjs --date "$(date -u +%F)" --stage "$stage" > "$release_json"
unset RELEASE_PREVIOUS
if [ "$(node -p 'require(process.argv[1]).released' "$release_json")" != "true" ]; then
  echo "No changelog fragment or stage transition is pending; nothing to release."
  output "released=false"
  exit 0
fi
summary="$(node -p 'const r = require(process.argv[1]); `Desk ${r.to} from ${r.fragments.length} changelog fragment(s): ${r.fragments.map((f) => f.split("/").pop()).join(", ")}`' "$release_json")"
version="$(node -p 'require(process.argv[1]).to' "$release_json")"
git add --all -- .claude-plugin plugins/desk tests/desk
git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
  commit --quiet --message "Release Desk $version" --message "$summary. Released by ${RELEASE_RUN_URL:-a release dry run}."
sha="$(git rev-parse HEAD)"

# The checks run on the commit that will be pushed: some list tracked files, which must not include the fragments the
# release deleted. The release commit has no pull request base, so the integrity check sees only the manifests.
test -z "$(git status --porcelain)"
if [ "$dry_run" != true ]; then
  node scripts/skill-evals.cjs validate
fi
env -u GITHUB_BASE_REF -u DESK_RELEASE_BASE node scripts/check-release-integrity.cjs
for check in validate-skills test-desk-docs test-desk-host-manifests test-desk-generated-artifacts test-desk-contracts; do
  node "scripts/$check.cjs"
done

if [ "$skip_release_tests" != true ]; then
  # A pattern that matches no file, or a run that counts no test, passes silently under node --test, which hid a release
  # whose Node tests matched none. Both fail here (the count is of passing tests; skipped ones do not count).
  patterns=(release activation artifacts docs scripts launch)
  globs=()
  for name in "${patterns[@]}"; do globs+=("../../../tests/desk/mcp/__tests__/$name/**/*.test.js"); done
  (
    cd plugins/desk/mcp
    for glob in "${globs[@]}"; do
      matched="$(node --no-warnings -e 'console.log(require("node:fs").globSync(process.argv[1]).length)' "$glob")"
      [ "$matched" -gt 0 ] || { echo "::error::The test pattern $glob matches no test file."; exit 1; }
    done
    tap="$scratch/tests.tap"
    node --import ../../../tests/desk/mcp/__tests__/_isolated_env.mjs --test \
      --test-reporter=spec --test-reporter-destination=stdout --test-reporter=tap --test-reporter-destination="$tap" "${globs[@]}"
    # Skipped and todo tests count in "# tests", and a file that registers no test counts as one pass, so only passes count.
    ran="$(sed -n 's/^# pass \([0-9][0-9]*\)$/\1/p' "$tap")"
    [ "${ran:-0}" -gt 0 ] || { echo "::error::The release test step passed ${ran:-0} tests; a step that passes no test is a failure."; exit 1; }
    echo "The release test step passed $ran tests."
  )
fi

output "released=true" "summary=$summary" "sha=$sha" "base=$base"
echo "The release of $version builds and passes every check."
