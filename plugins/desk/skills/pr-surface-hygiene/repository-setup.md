# Opt-in repository visual-proof check

For repository maintainers: adopt this only with explicit approval to change this repository's template and workflows. It does not change user-wide rules, repository permissions or required-check settings.

1. Read the existing template and workflow conventions. Merge the [visual-proof section](resources/pull-request-template.md) into the repository's existing PR template rather than replacing it.
2. Copy [check-visual-proof.cjs](check-visual-proof.cjs) to `.github/scripts/check-pr-visual-proof.cjs` and [the workflow example](resources/pr-visual-proof.yml) to `.github/workflows/pr-visual-proof.yml`, adapting action pins and runner policy to the repository. Review and merge those files through the normal contribution path. The pull request that adds them fails this check, because its base doesn't have the checker yet; once that one merges, a pull request already open gets the check at its next push. Editing its description may not start one before then, so push to each open pull request before you make the check required.
3. Exercise an empty body, a real inline image and a specific nonvisual reason on a test PR within the approved scope. Confirm that editing the body reruns the check and removing proof fails it. A maintainer can then make `PR visual proof` required under the repository's normal settings process; installing the files alone does not make it required.

The workflow starts on `pull_request`, for pull requests from forks too. GitHub [blocks `pull_request_target` in public repositories by default](https://docs.github.com/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target): a workflow that starts on it ends in `startup_failure`, and a required check on it never reports.

What a pull request can and can't change about the check:

- **It can change the workflow.** GitHub runs the workflow file from the pull request merged with its base, so a pull request that edits `.github/workflows/pr-visual-proof.yml` can make its own check pass. Look at any change to that file before you merge.
- **It can't change the checker.** As long as the workflow is unchanged, the job checks out the tip of the base branch and runs the checker from there, so an edit to `check-pr-visual-proof.cjs` counts only once it has merged. Keep `base.ref`: `base.sha` can be older than the checker on a pull request that was already open.
- **The workflow as written gives it no secrets or write access.** It uses no secrets, its token can only read contents, and the checkout doesn't keep the token. It never checks out or runs the pull request's own code, never puts the description into a shell command, and doesn't upload or fetch images.
- **A branch in the same repository can give itself more.** Somebody who can push a branch can edit the workflow to ask for write access or use repository secrets, and that runs before anyone reviews it. This is true of every `pull_request` workflow. GitHub keeps [pull requests from forks](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#how-permissions-are-calculated-for-a-workflow-job) read-only and without secrets by default, even if they edit the file.

Keep these boundaries when you adapt it. A pull request that conflicts with its base starts no run until the conflict is fixed, and GitHub may hold a new contributor's first run until a maintainer [approves it](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/approve-runs-from-forks).

The check enforces presence, not truth. CI cannot infer that a change is nonvisual, verify an image's pixels, guarantee reviewer access or establish that a synthetic capture proves private behavior. Human review must confirm the reason against the full diff or inspect the actual capture under [PSH-010](SKILL.md#psh-010--visual-proof-blocks-creation-and-readiness). Local preparation supplies `--visual-change yes` for visible work so that a reason cannot bypass it. Keep malformed or unsupported markup blocked until it is replaced with a plain inline image.

To check an existing draft locally without network access or writes:

```sh
node .github/scripts/check-pr-visual-proof.cjs --body /path/to/pr-body.md --visual-change yes
```

For the [PSH-010 draft exception](SKILL.md#psh-010--visual-proof-blocks-creation-and-readiness), verify the full diff, approved routes and draft status independently. Use `--visual-change pr-ci-only --draft` on the body. With `--event <file> --visual-change pr-ci-only`, the checker takes draft status only from `pull_request.draft: true` on a draft-compatible event. Never infer classification from the body or hardcode it in a workflow. The example workflow leaves classification unknown, so it stays red on a pending note until the author replaces it with the capture. For readiness or review, check the saved body with `--visual-change yes` and no `--draft`.

Exit `0` means accepted presence for that action only; `1` means missing or conflicting proof; `2` means invalid input or a read/parse failure. For wholly nonvisual work, use `--visual-change no` and an accurate standalone `No visual change: ...` line.
