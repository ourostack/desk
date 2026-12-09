---
name: verification-before-completion
description: Use before claiming work is complete, fixed, or passing, or before committing or opening a PR
---

# Verification Before Completion

Run a fresh verification command and inspect its full output before claiming work passes, is fixed, or is complete.

## Gate

Before stating any completion or pass claim:

1. Identify the command that directly proves the claim.
2. Run the full command against the current state (not an earlier run or partial subset).
3. Read the complete output, exit code, and failure count.
4. State the actual status backed by that output — never extrapolate from a linter, a previous run, or an unverified subagent report.

## What Counts as Evidence

| Claim | Required evidence | Insufficient |
|-------|-------------------|--------------|
| Tests pass | Fresh test command output with 0 failures | Earlier run, subset only, "should pass" |
| Linter clean | Fresh linter output with 0 errors | Partial check |
| Build succeeds | Fresh build command exiting 0 | Linter clean, logs look fine |
| Bug fixed | Reproducing check passes on current code | Code edited without running check |
| Regression test works | Observed failing without fix, passing with fix | Passing once after fix |
| Subagent completed | VCS diff and command output inspected | Subagent's "done" text alone |
| Requirements met | Checked against each requested item | Passing tests alone |

Apply this before any completion claim, commit, PR creation, task handoff, or status update implying success.
