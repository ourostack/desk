# Desk changelog fragments

A pull request that changes Desk adds one fragment here and leaves every version surface and `CHANGELOG.md` alone. Parallel pull requests then never conflict on the changelog head or on the next version.

- Put the fragment directly in this folder, as one Markdown file named after the change, such as `coverage-shards.md`. The name must differ from every other open pull request's fragment and from any fragment still waiting here on `main`.
- Write the changelog paragraph or paragraphs the change deserves: what changed for the reader and why, with links relative to `plugins/desk/`. Leave out the version heading and the `Ships desk-mcp@…` line; the release adds both. Don't write the current Desk version number either: `scripts/test-refresh-superpowers.cjs` treats any file naming it as a version surface the release must bump, and fails the pull request. Do not use `#` or `##` headings, because the release writes the version heading; `###` and plain paragraphs are fine.
- Leave other fragments alone. A fragment already here belongs to a merged change, and only the release removes it.
- Changes only to the Desk tests, which live outside this plugin in `tests/desk/`, need no fragment.

After the merge, the [Desk release workflow](../../../.github/workflows/desk-release.yml) runs [`scripts/release-desk.cjs`](../../../scripts/release-desk.cjs) on a verified commit from `main`. It takes the next version on the current line (the next alpha or RC; the next patch after a stable release) on every release surface, folds that commit’s fragments into one `CHANGELOG.md` entry in name order and removes them. Later fragments stay on `main` for the next [verified release](../../../docs/ci.md). If a release fails, the workflow opens or comments on a "Desk release needs attention" issue, and a daily run releases whatever is still pending. `node scripts/check-release-integrity.cjs` enforces the rule on every pull request with the same fragment check the release uses: a Desk change needs a new fragment the release accepts and an unchanged version, and may not add anything else here or touch a pending fragment.

A maintainer can also dispatch the workflow with a stage: `auto` (the default) follows the current line, `rc` enters or continues the release-candidate line, and `stable` releases the plain `X.Y.Z` of the current alpha or RC.
