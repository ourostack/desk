// The Desk release on main: pull requests leave changelog fragments, and scripts/release-desk.cjs turns the pending
// fragments into the next alpha on every release surface and one changelog entry.

import { strict as assert } from "node:assert"
import { test } from "node:test"
import { execFileSync, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"
import { gate, releaseCandidates, requestedRelease } from "../../../../../.github/scripts/release-gate.mjs"
import { makeLegacyFixture } from "../../../../../evals/offline/__tests__/helpers/legacy-fixture.mjs"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const require = createRequire(import.meta.url)
const script = path.join(repoRoot, "scripts", "release-desk.cjs")
const release = require(script)

// NODE_OPTIONS stripped: the CLI subprocess below is a real release run against a fixture checkout, not anything
// whose own coverage this suite needs to measure, so it has no reason to inherit the coverage runner's instrumentation.
const bareEnv = { ...process.env }
delete bareEnv.NODE_OPTIONS

const readRepo = (file) => readFileSync(path.join(repoRoot, file), "utf8")
const currentDesk = JSON.parse(readRepo("plugins/desk/.claude-plugin/plugin.json")).version
const mcpVersion = JSON.parse(readRepo("plugins/desk/mcp/package.json")).version
const fragmentDir = "plugins/desk/changelog.d"

// A copy of every file a release reads or writes.
function fixture(t, version = currentDesk) {
  const root = mkdtempSync(path.join(tmpdir(), "desk-release-"))
  t.after(() => removeTreeSync(root))
  for (const file of [...release.DESK_VERSION_FILES, release.CHANGELOG, "plugins/desk/mcp/package.json", ".claude-plugin/marketplace.json"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    copyFileSync(path.join(repoRoot, file), path.join(root, file))
  }
  mkdirSync(path.join(root, fragmentDir))
  writeFileSync(path.join(root, fragmentDir, "README.md"), "How to write a fragment.\n")
  if (version !== currentDesk) release.replaceVersion(root, release.DESK_VERSION_FILES, currentDesk, version)
  return root
}

function snapshot(root, relativePaths = path) {
  const files = {}
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files[relativePaths.relative(root, full).split(relativePaths.sep).join("/")] = readFileSync(full, "utf8")
    }
  }
  walk(root)
  return files
}

const fragment = (root, name, text) => writeFileSync(path.join(root, fragmentDir, name), text)

test("the released Copilot manifest carries only the latest declared public advisory, not a new ID per patch", (t) => {
  const initial = { name: "desk", version: "3.2.980", hooks: "./hooks/copilot-hooks.json" }
  const root = fixture(t, initial.version)
  const declaration = path.join(root, "plugins/desk/security-fix.txt")
  const manifest = path.join(root, "plugins/desk/plugin.json")
  writeFileSync(manifest, JSON.stringify(initial))
  const ship = (version, expected) => {
    fragment(root, "change.md", "An ordinary note mentioning a security fix and EXAMPLE-99.")
    release.releaseDesk({ root, date: "2026-12-01" })
    assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), { ...initial, version, ...expected })
  }
  ship("3.2.981", {})
  writeFileSync(declaration, "EXAMPLE-1.a_b\r\n")
  ship("3.2.982", { security_fix: "EXAMPLE-1.a_b" })
  ship("3.2.983", { security_fix: "EXAMPLE-1.a_b" })
  writeFileSync(declaration, "EXAMPLE-2\n")
  ship("3.2.984", { security_fix: "EXAMPLE-2" })
  const claude = JSON.parse(readFileSync(path.join(root, "plugins/desk/.claude-plugin/plugin.json"), "utf8"))
  assert.equal(Object.hasOwn(claude, "security_fix"), false)
})

test("snapshot preservation lookups use repository-relative keys for POSIX and Windows paths", (t) => {
  const root = fixture(t)
  const marketplace = readFileSync(path.join(root, ".claude-plugin/marketplace.json"), "utf8")
  const mcp = readFileSync(path.join(root, "plugins/desk/mcp/package.json"), "utf8")
  for (const relativePaths of [path.posix, path.win32]) {
    // Translate the actual fixture paths too: POSIX relative() must not receive a Windows-native spelling.
    const spelling = (file) => file.split(path.sep).join(relativePaths.sep)
    const files = snapshot(root, {
      sep: relativePaths.sep,
      relative: (from, to) => relativePaths.relative(spelling(from), spelling(to)),
    })
    assert.equal(files[".claude-plugin/marketplace.json"], marketplace)
    assert.equal(files["plugins/desk/mcp/package.json"], mcp)
    assert.equal(files["plugins/desk/changelog.d/README.md"], "How to write a fragment.\n")
    assert.ok(Object.keys(files).every((key) => !key.includes("\\")), "snapshot keys must use repository separators")
  }
})

test("the next alpha follows the current one and only alphas are released", () => {
  assert.equal(release.nextAlpha("3.2.0-alpha.9"), "3.2.0-alpha.10")
  assert.throws(() => release.nextAlpha("3.2.0"), /Desk version 3\.2\.0 is not an alpha release/u)
})

test("release policy follows the current line, explicitly promotes to RC, and refuses unsupported stages and versions", () => {
  for (const [version, stage, want] of [
    ["3.2.0-alpha.333", undefined, "3.2.0-alpha.334"],
    ["3.2.0-alpha.333", "auto", "3.2.0-alpha.334"],
    ["3.2.0-alpha.333", "rc", "3.2.0-rc.1"],
    ["3.2.0-rc.1", undefined, "3.2.0-rc.2"],
    ["3.2.0-rc.9", "rc", "3.2.0-rc.10"],
    ["3.2.0-alpha.355", "stable", "3.2.0"],
    ["3.2.0-rc.4", "stable", "3.2.0"],
    ["3.2.0", undefined, "3.2.1"],
    ["3.2.0", "auto", "3.2.1"],
    ["3.2.9", "stable", "3.2.10"],
    ["3.2.0", "rc", "3.2.1-rc.1"],
  ]) assert.equal(release.nextReleaseVersion(version, stage), want)
  for (const stage of ["alpha", "ga", "", null]) {
    assert.throws(() => release.nextReleaseVersion("3.2.0-rc.1", stage), /stage/u)
  }
  for (const version of ["invalid", "3.2.0-beta.1", "3.2.0-rc.01", "03.2.0-alpha.1", "3.2.0-alpha.1+build"]) {
    assert.throws(() => release.nextReleaseVersion(version, "rc"), /version/u)
  }
})

test("stable releases the plain version from an alpha or RC with or without fragments, and auto after it moves to the next patch", (t) => {
  for (const from of ["3.2.0-alpha.333", "3.2.0-rc.2"]) {
    const root = fixture(t, from)
    const result = release.releaseDesk({ root, date: "2026-10-25", stage: "stable" })
    assert.deepEqual(result, { released: true, from, to: "3.2.0", fragments: [] })
    for (const file of release.DESK_VERSION_FILES) {
      const text = readFileSync(path.join(root, file), "utf8")
      assert.doesNotMatch(text, release.versionToken(from), file)
      assert.match(text, release.versionToken("3.2.0"), file)
    }
    assert.match(readFileSync(path.join(root, release.CHANGELOG), "utf8"), /^# desk plugin — changelog\n\n## 3\.2\.0 — 2026-10-25\n\n\S/u)
    assert.deepEqual(release.releaseDesk({ root, date: "2026-10-25", stage: "stable" }), { released: false, fragments: [] })
    assert.deepEqual(release.releaseDesk({ root, date: "2026-10-25" }), { released: false, fragments: [] })
    fragment(root, "after-stable.md", "A fix after stable.\n")
    assert.deepEqual(release.releaseDesk({ root, date: "2026-10-26" }), {
      released: true, from: "3.2.0", to: "3.2.1", fragments: [`${fragmentDir}/after-stable.md`],
    })
    assert.match(readFileSync(path.join(root, release.CHANGELOG), "utf8"), /^# desk plugin — changelog\n\n## 3\.2\.1 — 2026-10-26\n\nA fix after stable\./u)
  }
  const root = fixture(t, "3.2.0-rc.2")
  fragment(root, "last-fix.md", "A last fix.\n")
  assert.equal(release.releaseDesk({ root, date: "2026-10-25", stage: "stable" }).to, "3.2.0")
})

test("empty alpha promotion couples every Desk surface, leaves other plugins and MCP alone, and repeated RC dispatch is inert", (t) => {
  const root = fixture(t, "3.2.0-alpha.333")
  const before = snapshot(root)
  const result = release.releaseDesk({ root, date: "2026-10-20", stage: "rc" })
  assert.deepEqual(result, { released: true, from: "3.2.0-alpha.333", to: "3.2.0-rc.1", fragments: [] })
  for (const file of release.DESK_VERSION_FILES) {
    const text = readFileSync(path.join(root, file), "utf8")
    assert.doesNotMatch(text, release.versionToken("3.2.0-alpha.333"), file)
    assert.match(text, release.versionToken("3.2.0-rc.1"), file)
  }
  assert.equal(readFileSync(path.join(root, ".claude-plugin/marketplace.json"), "utf8"), before[".claude-plugin/marketplace.json"])
  assert.equal(readFileSync(path.join(root, "plugins/desk/mcp/package.json"), "utf8"), before["plugins/desk/mcp/package.json"])
  assert.match(readFileSync(path.join(root, release.CHANGELOG), "utf8"), /^# desk plugin — changelog\n\n## 3\.2\.0-rc\.1 — 2026-10-20\n\n\S/u)
  const promoted = snapshot(root)
  for (const stage of ["rc", "auto"]) {
    assert.deepEqual(release.releaseDesk({ root, date: "2026-10-21", stage }), { released: false, fragments: [] })
    assert.deepEqual(snapshot(root), promoted)
  }
  fragment(root, "rc-fix.md", "A candidate fix.\n")
  assert.deepEqual(release.releaseDesk({ root, date: "2026-10-21" }), {
    released: true, from: "3.2.0-rc.1", to: "3.2.0-rc.2", fragments: [`${fragmentDir}/rc-fix.md`],
  })
  fragment(root, "another-fix.md", "Another candidate fix.\n")
  assert.equal(release.releaseDesk({ root, date: "2026-10-21", stage: "rc" }).to, "3.2.0-rc.3")
})

test("RC promotion refuses malformed or stale surfaces and invalid stages without any write, even without fragments", (t) => {
  for (const [breakFixture, stage, pattern] of [
    [() => {}, "alpha", /stage/u],
    [(root) => writeFileSync(path.join(root, "plugins/desk/.claude-plugin/plugin.json"), '{"version":"invalid"}'), "rc", /version/u],
    [(root) => writeFileSync(path.join(root, "plugins/desk/agency.json"), "{}\n"), "rc", /stale/u],
    [(root) => writeFileSync(path.join(root, "plugins/desk/agency.json"), "{}\n"), "stable", /stale/u],
    [(root) => writeFileSync(path.join(root, "plugins/desk/agency.json"), '{"version":"3.2.0-alpha.333"'), "rc", /JSON/u],
    [(root) => writeFileSync(path.join(root, release.CHANGELOG), "# Broken\n"), "rc", /title/u],
  ]) {
    const root = fixture(t, "3.2.0-alpha.333")
    breakFixture(root)
    const before = snapshot(root)
    assert.throws(() => release.releaseDesk({ root, date: "2026-10-20", stage }), pattern)
    assert.deepEqual(snapshot(root), before)
  }
  const root = fixture(t, "3.2.0-beta.1")
  const before = snapshot(root)
  assert.throws(() => release.releaseDesk({ root, date: "2026-10-20", stage: "stable" }), /version/u)
  assert.deepEqual(snapshot(root), before)
})

test("a stale coupling-date surface refuses RC promotion before writing any version", (t) => {
  const root = fixture(t, "3.2.0-alpha.333")
  const file = path.join(root, "tests/desk/mcp/__tests__/release/release_coupling.test.js")
  writeFileSync(file, readFileSync(file, "utf8").replace(/const expectedReleaseDate = "[^"]*"/u, 'const staleReleaseDate = "2026-10-19"'))
  const before = snapshot(root)
  assert.throws(() => release.releaseDesk({ root, date: "2026-10-20", stage: "rc" }), /expectedReleaseDate.*stale/u)
  assert.deepEqual(snapshot(root), before)
})

test("with no pending fragment nothing is released and nothing changes", (t) => {
  const root = fixture(t)
  fragment(root, "notes.txt", "not a fragment\n")
  const before = snapshot(root)
  assert.deepEqual(release.releaseDesk({ root, date: "2026-10-01" }), { released: false, fragments: [] })
  assert.deepEqual(snapshot(root), before)
  removeTreeSync(path.join(root, fragmentDir))
  assert.deepEqual(release.pendingFragments(root), [])
})

test("the next release refuses missing, older or conflicting channel history before changing the tree", (t) => {
  const root = fixture(t, "3.2.980")
  const history = "## 3.2.980 — 2026-12-01\n\nEarlier.\n"
  writeFileSync(path.join(root, release.CHANGELOG), release.CHANGELOG_HEADER + history)
  fragment(root, "fix.md", "A fix.")
  const before = snapshot(root)
  for (const previous of ["", `${release.CHANGELOG_HEADER}## 3.2.979 — 2026-12-03\n\n${history}`, `${release.CHANGELOG_HEADER}## 3.2.981 — 2026-12-02\n\nConflicting notes.\n`]) {
    assert.throws(() => release.releaseDesk({ root, date: "2026-12-06", previous }), /stable release/u)
    assert.deepEqual(snapshot(root), before)
  }
})

test("the CLI continues a newer stable changelog without repeating the earlier release", (t) => {
  const main = fixture(t, "3.2.980")
  const channel = fixture(t, "3.2.980")
  const history = `${release.CHANGELOG_HEADER}## 3.2.980 — 2026-12-01\n\nEarlier.\n`
  for (const root of [main, channel]) writeFileSync(path.join(root, release.CHANGELOG), history)
  fragment(channel, "ready.md", "Already shipped.")
  release.releaseDesk({ root: channel, date: "2026-12-02" })
  fragment(main, "later.md", "Ready now.")

  const saved = process.env.RELEASE_PREVIOUS
  let output = ""
  try {
    process.env.RELEASE_PREVIOUS = path.join(channel, release.CHANGELOG)
    assert.equal(release.main(["--root", main, "--date", "2026-12-03"], { stdout: { write: (text) => { output += text } } }), 0)
  } finally {
    if (saved === undefined) delete process.env.RELEASE_PREVIOUS
    else process.env.RELEASE_PREVIOUS = saved
  }
  assert.equal(JSON.parse(output).to, "3.2.982")
  assert.equal(JSON.parse(readFileSync(path.join(main, "plugins/desk/plugin.json"), "utf8")).version, "3.2.982")
  assert.deepEqual(readFileSync(path.join(main, release.CHANGELOG), "utf8").match(/## \S+|Already shipped\.|Ready now\.|Earlier\./gu),
    ["## 3.2.982", "Ready now.", "## 3.2.981", "Already shipped.", "## 3.2.980", "Earlier."])
})

test("pending fragments become the next alpha on every surface and one changelog entry", (t) => {
  const root = fixture(t)
  const previousChangelog = readFileSync(path.join(root, release.CHANGELOG), "utf8")
  fragment(root, "zebra-fix.md", "The zebra fix.\n\nIts second paragraph.\n")
  fragment(root, "alpha-feature.md", "\nThe alpha feature, with a [link](docs/x.md).\n")
  fragment(root, "notes.txt", "not a fragment\n")
  const next = release.nextReleaseVersion(currentDesk)

  const result = release.releaseDesk({ root, date: "2026-10-01" })
  assert.deepEqual(result, {
    released: true,
    from: currentDesk,
    to: next,
    fragments: [`${fragmentDir}/alpha-feature.md`, `${fragmentDir}/zebra-fix.md`],
  })
  for (const file of release.DESK_VERSION_FILES) {
    const text = readFileSync(path.join(root, file), "utf8")
    assert.doesNotMatch(text, release.versionToken(currentDesk), file)
    assert.match(text, release.versionToken(next), file)
  }
  assert.match(readFileSync(path.join(root, "tests/desk/mcp/__tests__/release/release_coupling.test.js"), "utf8"), /const expectedReleaseDate = "2026-10-01"/u)
  assert.equal(
    readFileSync(path.join(root, release.CHANGELOG), "utf8"),
    `# desk plugin — changelog\n\n## ${next} — 2026-10-01\n\nThe alpha feature, with a [link](docs/x.md).\n\nThe zebra fix.\n\nIts second paragraph.\n\nShips \`desk-mcp@${mcpVersion}\`.\n\n${previousChangelog.slice(release.CHANGELOG_HEADER.length)}`,
  )
  // The folded fragments are gone; the folder's README and anything that is not a fragment stay.
  assert.deepEqual(readdirSync(path.join(root, fragmentDir)).sort(), ["README.md", "notes.txt"])
  assert.deepEqual(release.releaseDesk({ root, date: "2026-10-01" }), { released: false, fragments: [] })
})

// Git conflicts on changes to neighbouring lines. When the version sat right above a description, every release made
// an open pull request that edits that description conflict (#486 was rebased three times).
test("a release merges cleanly with a pull request that edits any description on a release surface", (t) => {
  const root = fixture(t)
  const base = Object.fromEntries(release.DESK_VERSION_FILES.map((file) => [file, readFileSync(path.join(root, file), "utf8")]))
  fragment(root, "change.md", "A change.\n")
  release.releaseDesk({ root, date: "2026-10-01" })
  const work = mkdtempSync(path.join(tmpdir(), "desk-release-merge-"))
  t.after(() => removeTreeSync(work))
  let edited = 0
  for (const file of release.DESK_VERSION_FILES.filter((name) => name.endsWith(".json"))) {
    const ours = base[file].replace(/^(\s*"description": ")/gmu, (match) => { edited += 1; return `${match}Edited. ` })
    const sides = { base: base[file], ours, theirs: readFileSync(path.join(root, file), "utf8") }
    for (const [name, text] of Object.entries(sides)) writeFileSync(path.join(work, name), text)
    const merged = spawnSync("git", ["merge-file", "-p", path.join(work, "ours"), path.join(work, "base"), path.join(work, "theirs")], { encoding: "utf8" })
    assert.equal(merged.status, 0, `${file}: a release bump conflicts with a description edit; keep the version line away from description lines\n${merged.stdout}`)
    if (ours !== base[file]) assert.match(merged.stdout, /"description": "Edited\. /u, file)
    assert.equal(JSON.parse(merged.stdout).version ?? null, JSON.parse(sides.theirs).version ?? null, file)
  }
  assert.ok(edited >= 3, "the plugin manifests have descriptions to edit")
})

test("a bad fragment, advisory ID, date or changelog stops the release before any file changes, and a stale surface list stops it loudly", (t) => {
  for (const [breakFixture, date, pattern] of [
    [(root) => fragment(root, "empty.md", " \n\n"), "2026-10-01", /changelog\.d\/empty\.md is empty/u],
    [(root) => fragment(root, "heading.md", "Intro.\n\n## 9.9.9 — someday\n"), "2026-10-01", /heading\.md has a # or ## heading/u],
    [(root) => fragment(root, "title.md", "# Title\n"), "2026-10-01", /title\.md has a # or ## heading/u],
    [(root) => writeFileSync(path.join(root, "plugins/desk/security-fix.txt"), "\n"), "2026-10-01", /security-fix\.txt.*public advisory ID/u],
    [(root) => writeFileSync(path.join(root, "plugins/desk/security-fix.txt"), "EXAMPLE-1\nEXAMPLE-2"), "2026-10-01", /security-fix\.txt.*public advisory ID/u],
    [(root) => mkdirSync(path.join(root, "plugins/desk/security-fix.txt")), "2026-10-01", /security-fix\.txt.*regular file/u],
    [(root) => writeFileSync(path.join(root, release.CHANGELOG), "# Changes\n"), "2026-10-01", /CHANGELOG\.md must begin with its title/u],
    [() => {}, "October 1st", /the release date must be YYYY-MM-DD: October 1st/u],
    [(root) => mkdirSync(path.join(root, fragmentDir, "dir.md")), "2026-10-01", /changelog\.d\/dir\.md is not a regular file/u],
  ]) {
    const root = fixture(t)
    fragment(root, "good.md", "A good change.\n")
    breakFixture(root)
    const before = snapshot(root)
    assert.throws(() => release.releaseDesk({ root, date }), pattern)
    assert.deepEqual(snapshot(root), before)
  }
  // A stale surface list is found before any surface is rewritten, so no file is left half released.
  const root = fixture(t)
  fragment(root, "good.md", "A good change.\n")
  writeFileSync(path.join(root, "plugins/desk/agency.json"), "{}\n")
  const before = snapshot(root)
  assert.throws(() => release.releaseDesk({ root, date: "2026-10-01" }), /plugins\/desk\/agency\.json does not name version .*; the release surface list is stale/u)
  assert.deepEqual(snapshot(root), before)
})

test("one fragment rule serves the release and the pull request check", (t) => {
  const root = fixture(t)
  const problem = (file, dir) => release.fragmentProblem(root, file, dir)
  fragment(root, "good.md", "A change.\n\n### Details\n")
  assert.equal(problem(`${fragmentDir}/good.md`), null)
  assert.match(problem(`${fragmentDir}/README.md`), /README\.md is not a changelog fragment/u)
  assert.match(problem(`${fragmentDir}/missing.md`), /missing\.md is not a regular file/u)
  assert.match(problem(`${fragmentDir}/sub/good.md`), /is not directly in plugins\/desk\/changelog\.d\//u)
  assert.match(problem("plugins/other/changelog.d/good.md"), /is not directly in plugins\/desk\/changelog\.d\//u)
  mkdirSync(path.join(root, "plugins/other/changelog.d"), { recursive: true })
  writeFileSync(path.join(root, "plugins/other/changelog.d/good.md"), "Another plugin's change.\n")
  assert.equal(problem("plugins/other/changelog.d/good.md", "plugins/other/changelog.d"), null)
})

test("the CLI takes --date and --root, prints the result and reports errors on stderr", (t) => {
  assert.throws(() => release.parseArgs(["--bogus", "x"]), /unknown or incomplete argument: --bogus/u)
  assert.throws(() => release.parseArgs(["--date"]), /unknown or incomplete argument: --date/u)
  const defaults = release.parseArgs([])
  assert.match(defaults.date, /^\d{4}-\d{2}-\d{2}$/u)
  assert.equal(defaults.root, repoRoot)

  const root = fixture(t)
  let output = ""
  assert.equal(release.main(["--root", root, "--date", "2026-10-02"], { stdout: { write: (text) => { output += text } } }), 0)
  assert.deepEqual(JSON.parse(output), { released: false, fragments: [] })

  fragment(root, "cli.md", "Released from the command line.\n")
  const success = spawnSync(process.execPath, [script, "--root", root, "--date", "2026-10-02"], { encoding: "utf8", env: bareEnv })
  assert.equal(success.status, 0, success.stderr)
  assert.equal(JSON.parse(success.stdout).to, release.nextReleaseVersion(currentDesk))
  const failure = spawnSync(process.execPath, [script, "--root", root, "--date", "tomorrow"], { encoding: "utf8", env: bareEnv })
  assert.equal(failure.status, 1)
  assert.match(failure.stderr, /the release date must be YYYY-MM-DD: tomorrow/u)
  // The repository's own fragments folder keeps its instructions, and a real checkout has nothing to release by default here.
  assert.ok(existsSync(path.join(repoRoot, fragmentDir, "README.md")))
})

test("CLI stage defaults to auto, promotes with rc, and rejects invalid stage without writes", (t) => {
  assert.equal(release.parseArgs([]).stage, "auto")
  const root = fixture(t, "3.2.0-alpha.333")
  const run = (stage) => spawnSync(process.execPath, [script, "--root", root, "--date", "2026-10-20", "--stage", stage], { encoding: "utf8", env: bareEnv })
  const before = snapshot(root)
  const invalid = run("alpha")
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /stage/u)
  assert.deepEqual(snapshot(root), before)
  const promoted = run("rc")
  assert.equal(promoted.status, 0, promoted.stderr)
  assert.equal(JSON.parse(promoted.stdout).to, "3.2.0-rc.1")
  assert.deepEqual(JSON.parse(run("rc").stdout), { released: false, fragments: [] })
})

const releaseWorkflow = () => {
  const text = readRepo(".github/workflows/desk-release.yml")
  return { text, workflow: require("js-yaml").load(text) }
}

// Git Bash truncates long -c arguments. Run the same workflow body from a file outside the fixture checkout.
const bashPath = (file) => file.split(path.sep).join("/")
function pushScript(dir, body) {
  const file = path.join(dir, "verify-and-push.sh")
  writeFileSync(file, body)
  return bashPath(file)
}

const stepNamed = (job, name) => {
  const found = job.steps.find((step) => step.name === name)
  assert.ok(found, `missing step: ${name}`)
  return found
}

test("manual release stage is a choice defaulting to auto and survives a handoff", () => {
  const { workflow } = releaseWorkflow()
  const input = { ...workflow.on.workflow_dispatch.inputs.stage }
  delete input.description
  assert.deepEqual(input, {
    type: "choice", options: ["auto", "rc", "stable"], default: "auto", required: true,
  })
  const build = stepNamed(workflow.jobs.build, "Build and check the release")
  const push = stepNamed(workflow.jobs.push, "Verify and push the release")
  const expression = "${{ github.event_name == 'workflow_dispatch' && inputs.stage || 'auto' }}"
  assert.equal(build.env.RELEASE_STAGE, expression)
  assert.equal(push.env.RELEASE_STAGE, expression)
  const handoffs = push.run.split("\n").filter((line) => line.includes("gh workflow run desk-release.yml"))
  assert.equal(handoffs.length, 1)
  for (const line of handoffs) {
    for (const stage of ["auto", "rc", "stable"]) {
      const result = spawnSync("bash", ["-c", `gh() { printf '%s\\n' "$@"; }\n${line}`], {
        encoding: "utf8", env: { ...bareEnv, RELEASE_STAGE: stage, GITHUB_REPOSITORY: "fixture/desk" },
      })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(result.stdout.trim().split("\n"), [
        "workflow", "run", "desk-release.yml", "--repo", "fixture/desk", "--ref", "main", "-f", `stage=${stage}`,
      ])
    }
  }
})

test("build stage validation and release invocation promote controlled fixtures without running destructive build cleanup", (t) => {
  const text = sharedScript()
  // Execute only argument parsing and the actual staging command; never the helper's git/cleanup lifecycle on this Mac.
  const preflight = text.slice(text.indexOf("set -euo pipefail"), text.indexOf('test -z "$(git status'))
  const invocation = text.split("\n").find((line) => line.startsWith("node scripts/release-desk.cjs "))
  assert.ok(invocation)
  const root = fixture(t, "3.2.0-alpha.333")
  mkdirSync(path.join(root, "scripts"))
  copyFileSync(script, path.join(root, "scripts/release-desk.cjs"))
  const run = (...args) => spawnSync("bash", ["-c", `${preflight}\nrelease_json="$RELEASE_JSON"\n${invocation}`, "fixture", ...args], {
    cwd: root, encoding: "utf8", env: { ...bareEnv, RELEASE_JSON: path.join(root, "release.json") },
  })
  const before = snapshot(root)
  const invalid = run("--stage", "alpha")
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr)
  assert.match(invalid.stderr, /stage/u)
  assert.deepEqual(snapshot(root), before)
  for (const args of [["--stage"], ["--unknown"], ["--dry-run", "extra"]]) {
    assert.equal(run(...args).status, 2, args.join(" "))
    assert.deepEqual(snapshot(root), before)
  }
  assert.equal(run().status, 0)
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, "release.json"), "utf8")), { released: false, fragments: [] })
  assert.equal(run("--stage", "rc").status, 0)
  assert.equal(JSON.parse(readFileSync(path.join(root, "release.json"), "utf8")).to, "3.2.0-rc.1")
  assert.equal(run("--stage", "rc", "--dry-run").status, 0)
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, "release.json"), "utf8")), { released: false, fragments: [] })
})

function sharedScript() {
  return readFileSync(path.join(repoRoot, "scripts", "build-and-check-release.sh"), "utf8")
}

test("release setup installs all committed dependency sets before running native acceptance", () => {
  const { workflow } = releaseWorkflow()
  const setup = workflow.jobs.build.steps
  const acceptance = setup.findIndex(step => step.name === "Build and check the release")
  const dependencySteps = setup.slice(0, acceptance).filter(step => step.run?.startsWith("npm ci"))
  const installed = []
  for (const step of dependencySteps) {
    const result = spawnSync("node", ["-e",
      `const args = process.argv.slice(1); const prefix = args.indexOf("--prefix");
       console.log(JSON.stringify({ command: args[0], root: prefix < 0 ? process.env.FIXTURE_CWD : args[prefix + 1] }));`,
      ...step.run.split(/\s+/u).slice(1)], {
      encoding: "utf8", env: { ...bareEnv, FIXTURE_CWD: step["working-directory"] ?? "." },
    })
    assert.equal(result.status, 0, result.stderr)
    installed.push(JSON.parse(result.stdout))
  }
  assert.deepEqual(installed, [
    { command: "ci", root: "plugins/desk/mcp" },
  ], "the actual release job must establish native dependencies before acceptance, just like the PR dry run")
})

test("a waiting release run is replaced only by a run that does its work", () => {
  const { workflow } = releaseWorkflow()
  const { concurrency, jobs } = workflow
  assert.equal(concurrency["cancel-in-progress"], false)
  assert.equal(concurrency.queue, undefined, "queue: max kept releases hours behind runs with nothing to do (#4012)")
  const [, prefix, expression] = concurrency.group.match(/^([\w-]+)\$\{\{ (.+) \}\}$/u)
  const group = (event_name, { stage, email, message, run_attempt = 1 } = {}) => prefix + Function("github", "inputs", "startsWith", `return ${expression}`)(
    { event_name, run_attempt, run_id: 77, event: { head_commit: { author: { email }, message } } }, { stage }, (text, start) => String(text).startsWith(start))
  const bot = "41898282+github-actions[bot]@users.noreply.github.com"
  const automatic = group("push", { email: "dev@example.com", message: "Release Desk faster (#1)" })
  for (const other of [group("workflow_run"), group("schedule"), group("workflow_dispatch", { stage: "auto" })]) assert.equal(other, automatic)
  const groups = [automatic, group("workflow_dispatch", { stage: "rc" }), group("workflow_dispatch", { stage: "stable" }), group("push", { email: bot, message: "Release Desk 3.2.1" }), group("push", { run_attempt: 2 })]
  assert.equal(new Set(groups).size, 5, "a requested stage, the release's own push and a re-run never replace, or are replaced by, an automatic release")
  // Any automatic run can stand in for the merge's own, so all of them accept a merge's pull request checks as proof.
  const event = stepNamed(jobs["main-ci"], "Decide whether main may be released now").env.EVENT.match(/^\$\{\{ (.+) \}\}$/u)[1]
  const judged = (event_name, stage) => Function("github", "inputs", `return ${event}`)({ event_name }, { stage })
  for (const run of [["push"], ["workflow_run"], ["schedule"], ["workflow_dispatch", "auto"]]) assert.equal(judged(...run), "push")
  for (const stage of ["rc", "stable"]) assert.equal(judged("workflow_dispatch", stage), "workflow_dispatch")
  const title = workflow["run-name"].match(/^\$\{\{ (.+) \}\}$/u)[1]
  const named = (event_name, stage) => Function("github", "inputs", "format", `return ${title}`)({ event_name }, { stage }, (text, value) => text.replace("{0}", value))
  for (const stage of ["rc", "stable"]) assert.equal(requestedRelease("o/r", (route) => route.includes("/jobs") ? { jobs: [{ name: jobs.push.name, status: "queued" }] } : { workflow_runs: [{ status: "queued", display_title: named("workflow_dispatch", stage) }] }), true, "the gate recognises the name the workflow gives a requested release")
  assert.equal(jobs.push.name, "Push the Desk release to main", "the gate reads this job to see that a requested release is done")
  assert.equal(jobs.resume.needs, "push")
  assert.equal(jobs.resume.if, "always() && github.event_name == 'workflow_dispatch' && inputs.stage != 'auto' && needs.push.outputs.handed_off != 'true'", "the automatic runs it held start again even when the requested release fails")
  assert.match(jobs.resume.steps[0].run, /-f stage=auto$/u)
  assert.equal(named("workflow_dispatch", "auto"), "")
  assert.equal(named("push"), "")
  assert.deepEqual(jobs.announce.concurrency, { group: "desk-release-marking", "cancel-in-progress": false, queue: "max" }, "two runs marking together would comment twice")
})

test("publication requires a fresh read-only verdict for the original input even when main has not moved", () => {
  const { jobs } = releaseWorkflow().workflow
  assert.ok(jobs.confirm, "the initial gate cannot detect a red verdict during the build")
  assert.deepEqual(jobs.confirm.needs, ["main-ci", "build"])
  assert.deepEqual(jobs.confirm.permissions, jobs["main-ci"].permissions)
  assert.equal(jobs.confirm.if, "needs.build.outputs.released == 'true'")
  assert.ok(jobs.push.needs.includes("confirm"))
  const step = stepNamed(jobs.confirm, "Recheck the release input")
  assert.equal(step.env.PROOF, "${{ needs.main-ci.outputs.proof }}")
  assert.equal(step.env.PREVIOUS_ATTEMPTS, "${{ needs.main-ci.outputs.watch }}")
  assert.equal(jobs["main-ci"].outputs.watch, "${{ steps.gate.outputs.watch }}")
  const proof = "a".repeat(40)
  for (const [answer, success] of [["exit 1", false], ["echo release=false", false], [`echo release=true; echo head=${"b".repeat(40)}`, false], [`echo release=true; echo head=${proof}; echo full=true`, true]]) {
    const result = spawnSync("bash", ["-c", `git() { echo "$PROOF"; }\nnode() { ${answer}; }\n${step.run}`], {
      encoding: "utf8", timeout: 10000, env: { ...bareEnv, PROOF: proof, EVENT: "schedule", GITHUB_REPOSITORY: "fixture/desk", GITHUB_OUTPUT: "/dev/null" },
    })
    assert.equal(result.status === 0, success, result.stdout + result.stderr)
  }
})

test("the release workflow runs on main and daily, checks the release, pushes it and reports a failure", () => {
  const { text, workflow } = releaseWorkflow()
  assert.deepEqual(workflow.on.push, { branches: ["main"], paths: ["plugins/desk/changelog.d/**"] })
  assert.ok("workflow_dispatch" in workflow.on)
  assert.match(workflow.on.schedule[0].cron, /\S/u)
  assert.deepEqual(workflow.permissions, {})
  assert.deepEqual(Object.keys(workflow.jobs), ["main-ci", "build", "confirm", "push", "resume", "announce", "report"])
  // The release never waits for a run. main-ci decides from the pull request's checks, main's finished runs and the "main is red" issues, and a held release starts again when main's run finishes.
  const mainCi = workflow.jobs["main-ci"]
  assert.deepEqual(mainCi.permissions, { actions: "read", contents: "read", issues: "read", "pull-requests": "read" })
  assert.equal(mainCi.env.SELF_PUSH, workflow.jobs.build.env.SELF_PUSH)
  const gate = stepNamed(mainCi, "Decide whether main may be released now").run
  assert.match(gate, /node \.github\/scripts\/release-gate\.mjs --repo "\$GITHUB_REPOSITORY" --head "\$judged"/u)
  assert.doesNotMatch(gate, /sleep|poll/iu, "the release never waits for main's CI")
  assert.deepEqual(workflow.on.workflow_run, { workflows: ["main-tests.yml", "desk-mcp-tests.yml", "desk-windows-suite.yml"].map((file) => require("js-yaml").load(readRepo(`.github/workflows/${file}`)).name), types: ["completed"], branches: ["main"] })
  assert.equal(workflow.jobs.build.needs, "main-ci")
  assert.equal(workflow.jobs.build.if, "needs.main-ci.outputs.release == 'true'", "a held release builds nothing")
  assert.match(stepNamed(workflow.jobs.build, "Release the commit main-ci checked").run, /git checkout --quiet -B main "\$CHECKED"/u)
  // The release's own push builds and pushes nothing, but still marks, so a marking failure in the pushing run is retried.
  const buildJob = workflow.jobs.build
  assert.equal(buildJob.if, "needs.main-ci.outputs.release == 'true'", "the build job runs for the release's own push too (main-ci releases it), so the marking that needs it runs")
  assert.equal(buildJob.env.SELF_PUSH, "${{ github.event_name == 'push' && github.event.head_commit.author.email == '41898282+github-actions[bot]@users.noreply.github.com' && startsWith(github.event.head_commit.message, 'Release Desk ') }}")
  for (const step of buildJob.steps) {
    if (step.name === "Skip the release's own push") assert.equal(step.if, "env.SELF_PUSH == 'true'")
    else if (step.name === "Hand the checked release commit to the push job") assert.equal(step.if, "steps.release.outputs.released == 'true'")
    else assert.equal(step.if, "env.SELF_PUSH != 'true'", step.name)
  }
  assert.match(sharedScript(), /user\.email="41898282\+github-actions\[bot\]@users\.noreply\.github\.com"[\s\S]*commit --quiet --message "Release Desk \$version"/u, "the skip names the author and subject the release commit really has")
  assert.equal(workflow.jobs.push.if, "needs.build.outputs.released == 'true'", "a skipped build pushes nothing")
  assert.match(workflow.jobs.announce.if, /^always\(\) && needs\.build\.result == 'success' && \(needs\.push\.result == 'success' \|\| needs\.push\.result == 'skipped'\)/u, "marking runs when the build was skipped")
  assert.equal(workflow.jobs.report.if, "always() && contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled')", "a run in which nothing failed takes no runner to say so, so the next release doesn't wait for one (#4012)")
  const build = stepNamed(workflow.jobs.build, "Build and check the release").run
  assert.match(build, /scripts\/build-and-check-release\.sh --skip-release-tests --stage "\$RELEASE_STAGE"$/mu, "the release test step already ran in the pull request's dry run")
  assert.match(sharedScript(), /node scripts\/release-desk\.cjs --date/u)
  assert.match(sharedScript(), /node scripts\/check-release-integrity\.cjs/u)
  const report = workflow.jobs.report
  assert.deepEqual(report.needs, ["main-ci", "build", "confirm", "push", "announce"])
  assert.deepEqual(report.permissions, { issues: "write" })
  assert.match(stepNamed(report, "Report the failed release").run, /gh issue create --repo "\$GITHUB_REPOSITORY" --title "\$ISSUE_TITLE"/u)
  const refused = stepNamed(report, "Report the failed release").run.split(/\n(?=(?:el)?if |else$)/u).find(branch => branch.includes("needs.confirm.result"))
  assert.match(refused ?? "", /built but not published/u, "a release main turned red under is not reported as a broken release (#4082)")
  assert.doesNotMatch(refused, /fix the cause on main/u)
  // The close is announce's last step, so it needs no job of its own and a run whose marking failed leaves the issue open. announce doesn't run
  // when the release was refused, failed or handed to a new run: its fragments are still pending.
  const { announce } = workflow.jobs
  assert.equal(announce.steps.at(-1).name, "Close the release issue after a successful run")
  assert.equal(announce.steps.at(-1).if, "needs.main-ci.outputs.tip != ''", "the release's own push judged nothing, so it can't resolve another run's failure; a failed step before it stops it too")
  assert.equal(announce.env.ISSUE_TITLE, report.env.ISSUE_TITLE, "the issue closed is the one a failure opens")
  assert.equal(announce.env.RUN_URL, report.env.RUN_URL)
  assert.doesNotMatch(text, /pull_request/u, "the release never runs for an unmerged pull request")
  assert.doesNotMatch(text, /--force/u, "a release never overwrites main")
})

test("the release workflow checks every release surface in a read-only job and pushes the checked commit from a job that runs no dependency or repository code", () => {
  const { workflow } = releaseWorkflow()
  const { build, push, report } = workflow.jobs
  // Steps in one job share a runner, so the job that installs dependencies holds only a read token.
  assert.deepEqual(build.permissions, { contents: "read" })
  assert.deepEqual(push.permissions, { contents: "write", actions: "write" })
  assert.doesNotMatch(JSON.stringify(build), /github\.token|secrets\./u, "the build job never receives a write credential")
  for (const job of [build, push]) assert.equal(stepNamed(job, "Check out main").with["persist-credentials"], false)
  // The release and the pull request dry run run the same script, so the checks below are the checks of both.
  assert.match(stepNamed(build, "Build and check the release").run, /scripts\/build-and-check-release\.sh --skip-release-tests --stage "\$RELEASE_STAGE"$/mu)
  const checks = sharedScript()
  for (const check of ["check-release-integrity", "validate-skills", "test-desk-docs", "test-desk-host-manifests", "test-desk-generated-artifacts", "test-desk-contracts"]) {
    assert.match(checks, new RegExp(check, "u"), check)
  }
  for (const folder of ["release", "activation", "artifacts", "docs", "scripts", "launch"]) {
    assert.match(checks, new RegExp(`^\\s*patterns=\\(.*\\b${folder}\\b.*\\)$`, "mu"), folder)
  }
  assert.match(stepNamed(build, "Build and check the release").run, /git bundle create "\$RUNNER_TEMP\/desk-release\/release\.bundle" refs\/heads\/main "\^\$base"/u)
  assert.match(checks, /output "released=true" "summary=\$summary" "sha=\$sha" "base=\$base"/u)
  // The push job uses only actions and git: no npm, no node and no script from the repository.
  assert.deepEqual(push.needs, ["main-ci", "build", "confirm"])
  assert.equal(push.if, "needs.build.outputs.released == 'true'")
  for (const step of push.steps) {
    assert.ok(step.uses === undefined || /^actions\/(checkout|download-artifact)@v4$/u.test(step.uses), step.uses)
    assert.doesNotMatch(step.run ?? "", /\bnpm\b|\bnode\b|\bnpx\b|\b(?:ba)?sh scripts\/|\.\/[\w./-]+/u, step.name)
  }
  const verify = stepNamed(push, "Verify and push the release")
  assert.equal(verify.env.SHA, "${{ needs.build.outputs.sha }}")
  assert.match(verify.run, /\[ "\$\(git rev-list --parents -n 1 "\$SHA"\)" = "\$SHA \$BASE" \]/u, "the pushed commit is one commit on the base build checked")
  assert.match(verify.run, /git diff --no-renames --name-status "\$BASE" "\$SHA"/u, "the pushed commit changes only release surfaces and fragments")
  assert.match(verify.run, /git -c core\.hooksPath=\/dev\/null push --atomic --porcelain --no-verify origin "\$\{refspecs\[@\]\}"/u, "the push sends the recorded commit with hooks disabled")
  assert.equal(verify.env.CHECKED, "${{ needs.main-ci.outputs.head }}")
  assert.equal(verify.env.VERIFIED, "${{ needs.main-ci.outputs.proof }}")
  assert.equal(verify.env.TIP, "${{ needs.main-ci.outputs.tip }}")
  assert.equal(verify.env.FULL, "${{ needs.confirm.outputs.full }}")
  assert.equal(verify.env.CONFIRMED, "${{ needs.confirm.outputs.current }}")
  assert.equal(verify.env.WATCH, "${{ needs.confirm.outputs.watch }}")
  assert.equal(workflow.jobs.confirm.outputs.watch, "${{ steps.check.outputs.watch }}")
  assert.equal(verify.env.LAST, "${{ needs.main-ci.outputs.last }}")
  assert.match(verify.run, /if \[\[ "\$version" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$ \]\]; then refspecs\+=\("\$SHA:refs\/heads\/release"\); fi/u, "only a stable release moves the release channel")
  assert.doesNotMatch(verify.run, /HEAD:main/u)
  assert.match(verify.run, /::add-mask::\$credential/u)
  assert.match(verify.run, /grep -qE \$'\^!\\t\[0-9a-f\]\{40\}:refs\/heads\/main\\t.*\(fetch first\|non-fast-forward\)/u, "only git's porcelain refusal line for main counts as main having moved")
  assert.match(verify.run, /non-fast-forward[\s\S]*hand_off "main moved/u, "a refusal because main moved starts a release on the new main")
  // The allowlist is read, not run, from the release script, so it can never drift from the surfaces the release bumps.
  const release = require(script)
  const allowed = [...verify.run.matchAll(/git show "\$BASE:scripts\/release-desk\.cjs" \| sed -n '([^']+)'/gu)]
  assert.equal(allowed.length, 1)
  const listed = spawnSync("sed", ["-n", allowed[0][1], path.join(repoRoot, "scripts", "release-desk.cjs")], { encoding: "utf8" }).stdout.trim().split("\n")
  assert.deepEqual(listed.sort(), [...release.DESK_VERSION_FILES, release.CHANGELOG].sort())
  assert.equal(report.permissions.issues, "write")
})

test("the release workflow marks every released pull request that lacks the mark, once, even on a run with nothing to release", () => {
  const { workflow } = releaseWorkflow()
  const { announce } = workflow.jobs
  assert.deepEqual(announce.needs, ["main-ci", "build", "push"])
  assert.match(announce.if, /needs\.build\.result == 'success'/u)
  assert.match(announce.if, /needs\.build\.outputs\.released != 'true' \|\| needs\.push\.result == 'success'/u, "a run with nothing to release still catches up; a failed confirmation does not")
  assert.match(announce.if, /needs\.push\.outputs\.handed_off != 'true'/u)
  assert.deepEqual(announce.permissions, { contents: "read", issues: "write", "pull-requests": "write" })
  assert.doesNotMatch(JSON.stringify(announce), /secrets\.|DEPLOY_KEY|\bnpm\b|\bnode\b/u, "marking holds no deploy key and runs no dependency or repository code")
  const checkout = stepNamed(announce, "Check out main")
  assert.equal(checkout.with["persist-credentials"], false)
  assert.equal(checkout.with["fetch-depth"], 0)
  const run = stepNamed(announce, "Comment on and label every released pull request that lacks the label").run
  assert.match(run, /--search "-label:\$LABEL merged:>=\$since"/u, "only recent pull requests")
  assert.match(run, /since="\$\{MARK_SINCE:-\$\(date -u -d '30 days ago' \+%F\)\}"/u)
  assert.match(run, /--author='\^github-actions\\\[bot\\\] <41898282\\\+github-actions\\\[bot\\\]@users\\\.noreply\\\.github\\\.com>\$'/u, "the bot's exact author")
  assert.match(run, /--grep='\^Release Desk \[0-9\]'/u, "the carrying release is found by its subject")
  assert.match(run, /grep -qxF -- "\$body"/u, "a rerun does not comment twice")
  assert.equal(announce.env.LABEL, "released")
})

// Runs the marking step for real against a scratch history and a fake gh.
function markingRun({ commentsOn = {}, mark }) {
  const { workflow } = releaseWorkflow()
  const run = stepNamed(workflow.jobs.announce, "Comment on and label every released pull request that lacks the label").run
  const dir = mkdtempSync(path.join(tmpdir(), "announce-"))
  const git = (...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  git("init", "-q", "-b", "main")
  const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com"
  const commit = (name, message, email = "u@example.com") => spawnSync("git", ["-C", dir, "-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-q", "--allow-empty", "-m", message], { encoding: "utf8" })
  const shaOf = {}
  for (const [name, message] of mark.history) {
    if (name === "bot") commit("github-actions[bot]", message, BOT_EMAIL)
    else if (name === "spoof") commit("github-actions[bot]", message)
    else commit("Dev", message)
    shaOf[message] = git("rev-parse", "HEAD").stdout.trim()
  }
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  const ghLog = path.join(dir, "gh.log")
  const listing = mark.unlabeled.map(([number, message]) => `echo "${number} ${shaOf[message]}"`).join("\n")
  const commentCases = Object.entries(commentsOn).map(([number, body]) => `  *"/issues/${number}/comments"*"--jq"*) echo "${body}" ;;`).join("\n")
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh
echo "$*" >> "${ghLog}"
case "$*" in
  "pr list"*) ${listing || ":"} ;;
${commentCases}
esac
${mark.failOn ? `case "$*" in *"${mark.failOn}"*) exit 1 ;; esac` : ""}
`, { mode: 0o755 })
  const env = { ...process.env, RUNNER_TEMP: dir, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_STEP_SUMMARY: path.join(dir, "summary"), LABEL: "released", MARK_SINCE: "2026-09-06" }
  const result = spawnSync("bash", ["-c", run], { cwd: dir, env, encoding: "utf8" })
  const calls = existsSync(ghLog) ? readFileSync(ghLog, "utf8") : ""
  removeTreeSync(dir)
  return { result, calls }
}
const HISTORY = [["bot", "Release Desk 3.2.0-alpha.1"], ["dev", "first (#10)"], ["dev", "second (#11)"], ["bot", "Release Desk 3.2.0-alpha.2"], ["dev", "third (#12)"], ["bot", "Release Desk 3.2.0-alpha.3"], ["spoof", "Release Desk 3.2.0-alpha.9 by a person using the bot name (#13)"], ["bot", "Not a release (#15)\n\nRelease Desk 3.2.0-alpha.8 only in the body"], ["bot", "Release Desk 3.2.0-alpha.1; rm -rf"], ["dev", "unreleased (#14)"]]

test("an ancestor release ships only the checked tree, keeps later work on main and advances again without repeating a version or note", (t) => {
  const root = fixture(t, "3.2.980")
  const work = mkdtempSync(path.join(tmpdir(), "desk-publication-"))
  t.after(() => removeTreeSync(work))
  const { jobs } = releaseWorkflow().workflow
  const env = { ...bareEnv, GIT_ALLOW_PROTOCOL: "file", GITHUB_REPOSITORY: "fixture/desk", RELEASE_STAGE: "auto",
    PUSH_TOKEN: "fixture", RUN_URL: "fixture", LABEL: "released", MARK_SINCE: "2026-10-01" }
  const run = (cwd, command, args, extra = {}) => execFileSync(command, args, {
    cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
  }).trim()
  const git = (cwd, ...args) => run(cwd, "git", ["-c", "user.name=Tester", "-c", "user.email=t@example.com", ...args])
  const commit = (subject, ...args) => {
    git(root, "add", "--all")
    git(root, ...args, "commit", "-qm", subject)
    return git(root, "rev-parse", "HEAD")
  }
  mkdirSync(path.join(root, "scripts"))
  makeLegacyFixture(root, "validate-ok")
  for (const name of ["build-and-check-release.sh", "release-desk.cjs", "check-release-integrity.cjs", "skill-evals.cjs"]) {
    copyFileSync(path.join(repoRoot, "scripts", name), path.join(root, "scripts", name))
  }
  // The full package checks need the rest of the repo. Record which commit the shared helper hands them.
  for (const name of ["validate-skills", "test-desk-docs", "test-desk-host-manifests", "test-desk-generated-artifacts", "test-desk-contracts"]) {
    writeFileSync(path.join(root, "scripts", `${name}.cjs`), `require("node:fs").appendFileSync(process.env.PROOF, require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"]))`)
  }
  writeFileSync(path.join(root, release.CHANGELOG), `${release.CHANGELOG_HEADER}## 3.2.980 — 2026-12-01\n\nEarlier.\n`)
  git(root, "init", "-q", "-b", "main")
  commit("Release Desk 3.2.980", "-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com")
  git(root, "branch", "release")
  writeFileSync(path.join(root, "plugins/desk/security-fix.txt"), "EXAMPLE-1\n")
  fragment(root, "ready.md", "Ready change.")
  const ready = commit("Ready (#10)")
  fragment(root, "later.md", "Later change.")
  writeFileSync(path.join(root, "later.txt"), "pending")
  const later = commit("Later (#11)")
  const origin = path.join(work, "origin.git")
  git(root, "clone", "--bare", "--quiet", root, origin)
  const publish = (name, passed) => {
    const build = path.join(work, `${name}-build`)
    const push = path.join(work, `${name}-push`)
    git(work, "clone", "--quiet", origin, build)
    const tip = git(build, "rev-parse", "HEAD")
    const decision = gate({
      repo: "fixture/desk", head: tip, event: "push",
      api: (route) => route.includes("/pulls") ? [] : ({ workflow_runs: !route.includes("main-tests.yml") ? [] : [{ id: 1, head_branch: "main", head_sha: passed, created_at: "2026-12-01T01:00:00Z", event: "push", status: "completed", conclusion: "success" }] }),
      redMain: () => [], candidates: () => releaseCandidates(tip, build),
    })
    assert.equal(decision.sha, passed)
    const extra = {
      TIP: tip, CHECKED: decision.sha, FULL: "true", LAST: git(build, "rev-parse", "origin/release"), RUNNER_TEMP: bashPath(path.join(work, name)), PROOF: bashPath(path.join(work, `${name}-proof`)),
      GITHUB_STEP_SUMMARY: bashPath(path.join(work, `${name}-summary`)), GITHUB_OUTPUT: bashPath(path.join(work, `${name}-output`)),
    }
    mkdirSync(extra.RUNNER_TEMP)
    git(build, "update-ref", "refs/remotes/origin/release", tip)
    run(build, "bash", ["-c", stepNamed(jobs.build, "Release the commit main-ci checked").run], extra)
    assert.equal(git(build, "rev-parse", "origin/release"), extra.LAST, "a release made since main-ci does not fail the build")
    run(build, "bash", ["-c", stepNamed(jobs.build, "Build and check the release").run], extra)
    const output = Object.fromEntries(readFileSync(extra.GITHUB_OUTPUT, "utf8").trim().split(/\r?\n/u).map((line) => line.split("=")))
    assert.equal(output.base, passed)
    assert.deepEqual(readFileSync(extra.PROOF, "utf8").trim().split(/\r?\n/u), Array(5).fill(output.sha))
    if (name === "first") {
      writeFileSync(path.join(root, "during-build.txt"), "pending")
      commit("Main moved during the build")
      git(root, "push", "--quiet", origin, "main")
      writeFileSync(path.join(root, "during-push.txt"), "pending")
      commit("Main moved during the first atomic push")
    }
    git(work, "clone", "--quiet", origin, push)
    const verify = stepNamed(jobs.push, "Verify and push the release").run
    const race = `git() {
      if [[ "$*" == *"push --atomic"* && ! -e "$RUNNER_TEMP/moved" ]]; then
        command git -C "$SOURCE" push --quiet "$ORIGIN" main
        touch "$RUNNER_TEMP/moved"
      fi
      command git "$@"
    }`
    const reads = `gh() {
      [ "$1" = api ] || exit 91
      if [[ "$2" == */runs/77/attempts/2/jobs* ]]; then
        [[ "$2" == *'?per_page=50' && "$3" == --paginate && "$4" == --slurp ]] || { echo 'HTTP 502' >&2; return 1; }
        if [ -n "\${DISPATCH_SHA:-}" ]; then
          jq -nc --arg sha "$DISPATCH_SHA" --arg state "$DISPATCH_JOB" '
            [{total_count:1,jobs:[{id:1,run_id:77,run_attempt:2,head_sha:$sha,status:"completed",
              name:(if $state == "missing" then "Quick checks" else "macOS checks" end),
              conclusion:(if $state == "missing" then "success" else $state end)}]}]'
          return
        fi
        local status=queued conclusion=null
        if [[ "\${LATE:-}" == before || ( "\${LATE:-}" == retry && -e "$RUNNER_TEMP/moved" ) ]]; then
          status=completed; conclusion='"failure"'
        fi
        jq -nc --arg sha "$BASE" --arg status "$status" --argjson result "$conclusion" --arg change "\${LATE:-}" '
          [{id:1,name:"Linux / macOS checks",status:$status,conclusion:$result},
           {id:2,name:"Linux / Release checks",status:"completed",conclusion:(if $change=="skipped" then "skipped" else "success" end)},
           {id:3,name:"Linux / Main Windows / Windows suite",status:"completed",conclusion:"success"}]
          | map(select((.id|tostring) != $change) | . + {run_id:77,run_attempt:2,head_sha:$sha})
          | [range(4;215) | {id:.,run_id:77,run_attempt:2,head_sha:$sha,name:"Shard",status:"completed",conclusion:"success"}] + .
          | . as $jobs | [range(0;length;50) as $i | {total_count:length,jobs:$jobs[$i:$i+50]}]
          | if $change == "short" then .[1].jobs |= .[1:] else . end'
        return
      fi
      if [[ "$2" == */runs/77 ]]; then
        if [ -n "\${DISPATCH_SHA:-}" ]; then
          printf '{"id":77,"run_attempt":2,"head_sha":"%s","head_branch":"main","event":"workflow_dispatch","path":".github/workflows/desk-mcp-tests.yml","status":"queued","conclusion":null}\\n' "$DISPATCH_SHA"
          return
        fi
        printf '{"id":77,"run_attempt":%s,"head_sha":"%s","head_branch":"main","event":"push","path":".github/workflows/main-tests.yml","status":"queued","conclusion":null}\\n' "\${ATTEMPT:-2}" "$BASE"
        return
      fi
      if [[ -n "\${DISPATCH_SHA:-}" && "$2" == */desk-mcp-tests.yml/*"head_sha=$DISPATCH_SHA"* ]]; then
        printf '{"total_count":%s,"workflow_runs":[{"id":77,"run_attempt":2,"head_sha":"%s","created_at":"2026-12-01T01:00:00Z","head_branch":"main","event":"workflow_dispatch","display_title":"Full","status":"queued","conclusion":null}]}\\n' "\${COUNT:-1}" "$DISPATCH_SHA" | jq -r "$4"
        return
      fi
      [[ -n "\${FAILED:-}" && "$2" == *"head_sha=$FAILED"* ]] || { echo none; return; }
      if [[ "$2" == */main-tests.yml/* ]]; then echo "2026-12-01T01:00:00Z failure"
      elif [ -n "\${DISPATCHED:-}" ]; then echo "$DISPATCHED success"
      else echo none; fi
    }`
    const args = [pushScript(extra.RUNNER_TEMP, `${reads}\n${name === "first" ? race : ""}\n${verify}`)]
    const inputs = { ...extra, BASE: output.base, VERIFIED: passed, SHA: output.sha, SUMMARY: output.summary, SOURCE: bashPath(root), ORIGIN: bashPath(origin), CONFIRMED: tip }
    assert.throws(() => run(push, "bash", args, { ...inputs, CHECKED: "e".repeat(40) }), "build cannot substitute its own base")
    if (name === "first") {
      assert.throws(() => run(push, "bash", args, { ...inputs, LAST: ready }), (error) => error.status === 91, "must hand off when another stage released during the build")
      for (const unsafe of [{ FULL: "false" }, { RELEASE_STAGE: "rc" }]) {
        assert.throws(() => run(push, "bash", args, { ...inputs, ...unsafe }), (error) => error.status === 91, "must hand off an unsafe stage or PR-only proof")
      }
      const changed = path.join(work, "changed")
      git(work, "clone", "--quiet", origin, changed)
      fragment(changed, "ready.md", "Changed on main.")
      git(changed, "commit", "-qam", "Edit an old fragment")
      assert.throws(() => run(changed, "bash", args, inputs), (error) => error.stdout.includes("fragment changed on main"))
      const failed = git(push, "rev-parse", "HEAD")
      assert.throws(() => run(push, "bash", args, { ...inputs, FAILED: passed }), (error) => error.stdout.includes(`main failed on ${passed}`), "a new failed run on the proof itself stops the push")
      for (const DISPATCH_SHA of [passed, failed]) {
        for (const DISPATCH_JOB of ["failure", "skipped", "missing"]) {
          assert.throws(() => run(push, "bash", args, { ...inputs, DISPATCH_SHA, DISPATCH_JOB, CONFIRMED: failed }),
            (error) => error.stdout.includes("since confirmation"), `a late ${DISPATCH_JOB} Mac on ${DISPATCH_SHA} blocks publication`)
        }
      }
      assert.throws(() => run(push, "bash", args, { ...inputs, DISPATCH_SHA: passed, DISPATCH_JOB: "success", COUNT: "101" }),
        (error) => error.stderr.includes("Incomplete workflow history"))
      const watched = { ...inputs, WATCH: `77:2:${passed}:ready` }
      for (const change of [{ LATE: "before" }, { ATTEMPT: "3" }, { LATE: "1" }, { LATE: "2" }, { LATE: "3" }, { LATE: "skipped" }, { LATE: "short" }, { LATE: "retry" }]) {
        assert.throws(() => run(push, "bash", args, { ...watched, ...change }), (error) => error.stdout.includes("since confirmation"), JSON.stringify(change))
        assert.equal(git(origin, "rev-parse", "release"), extra.LAST)
        assert.equal(git(origin, "rev-parse", "main"), change.LATE === "retry" ? git(root, "rev-parse", "main") : failed)
      }
      assert.throws(() => run(push, "bash", args, { ...inputs, FAILED: failed, CONFIRMED: failed }), (error) => error.stdout.includes(`main failed on ${failed}`))
      assert.equal(git(origin, "rev-parse", "release"), extra.LAST, "a failure visible on the second attempt holds both refs")
      const earlier = { ...inputs, FAILED: failed, CONFIRMED: failed, DISPATCHED: "2026-12-01T00:00:00Z" }
      assert.throws(() => run(push, "bash", args, earlier), (error) => error.stdout.includes(`main failed on ${failed}`), "a dispatched pass older than main's failure does not clear it")
      Object.assign(inputs, { FAILED: failed, DISPATCHED: "2026-12-01T02:00:00Z", WATCH: watched.WATCH })
    }
    run(push, "bash", args, inputs)
    assert.equal(git(origin, "rev-parse", "release"), output.sha)
    assert.equal(git(origin, "rev-parse", "release^"), passed)
    const mark = stepNamed(jobs.announce, "Comment on and label every released pull request that lacks the label").run
    const fake = `gh() { case "$*" in "pr list"*) printf '%s\\n' '10 ${ready}' '11 ${later}';; *) echo "$*" >> "$RUNNER_TEMP/calls";; esac; }`
    run(origin, "bash", ["-c", `${fake}\n${mark}`], extra)
    return readFileSync(path.join(extra.RUNNER_TEMP, "calls"), "utf8")
  }
  const first = publish("first", ready)
  assert.equal(JSON.parse(git(origin, "show", "release:plugins/desk/plugin.json")).security_fix, "EXAMPLE-1")
  assert.match(first, /issues\/10\/comments --field body=Released in Desk 3\.2\.981/u)
  assert.doesNotMatch(first, /issues\/11\//u)
  const newest = git(root, "rev-parse", "HEAD")
  assert.equal(git(origin, "rev-parse", "main^1"), newest)
  assert.equal(git(origin, "rev-parse", "main^2"), git(origin, "rev-parse", "release"))
  assert.equal(git(origin, "diff", "--name-status", newest, "main"), `D\t${fragmentDir}/ready.md`)
  assert.equal(git(origin, "ls-tree", "--name-only", "release", "during-build.txt", "during-push.txt", "later.txt", `${fragmentDir}/later.md`), "")
  const record = git(origin, "rev-parse", "main")
  const probe = path.join(work, "probe")
  git(work, "clone", "--quiet", origin, probe)
  assert.deepEqual(releaseCandidates(record, probe), [], "the old tip does not carry the release made on its sibling")
  const second = publish("second", record)
  assert.equal(JSON.parse(git(origin, "show", "release:plugins/desk/plugin.json")).security_fix, "EXAMPLE-1")
  assert.match(second, /issues\/10\/comments --field body=Released in Desk 3\.2\.981/u)
  assert.match(second, /issues\/11\/comments --field body=Released in Desk 3\.2\.982/u)
  assert.equal(git(origin, "rev-parse", "main"), git(origin, "rev-parse", "release"))
  assert.equal(git(origin, "show", "release:later.txt"), "pending")
  assert.deepEqual(git(origin, "show", `release:${release.CHANGELOG}`).match(/## \S+|(?:Ready|Later) change\./gu),
    ["## 3.2.982", "Later change.", "## 3.2.981", "Ready change.", "## 3.2.980"])
})

test("actual workflow catch-up marks RC-carried PRs with their first bot release and rejects spoofed or inexact RC subjects", () => {
  const mark = {
    history: [
      ["dev", "carried by first RC (#20)"],
      ["spoof", "Release Desk 3.2.0-rc.90"],
      ["bot", "Release Desk 3.2.0-rc.91 trailing text"],
      ["bot", "Not a release\n\nRelease Desk 3.2.0-rc.92"],
      ["bot", "Release Desk 3.2.0-rc.1"],
      ["dev", "carried by next RC (#21)"],
      ["bot", "Release Desk 3.2.0-rc.2"],
      ["dev", "not released (#22)"],
      ["spoof", "Release Desk 3.2.0-rc.93"],
      ["bot", "Release Desk 3.2.0-rc.94 trailing text"],
      ["bot", "Not another release\n\nRelease Desk 3.2.0-rc.95"],
    ],
    unlabeled: [[20, "carried by first RC (#20)"], [21, "carried by next RC (#21)"], [22, "not released (#22)"]],
  }
  const { result, calls } = markingRun({ mark })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const lines = calls.trim().split("\n")
  for (const [number, version] of [[20, "3.2.0-rc.1"], [21, "3.2.0-rc.2"]]) {
    assert.ok(lines.includes(`api --method POST repos/o/r/issues/${number}/comments --field body=Released in Desk ${version}`), calls)
    assert.ok(lines.includes(`api --method POST repos/o/r/issues/${number}/labels --raw-field labels[]=released`), calls)
  }
  assert.doesNotMatch(calls, /issues\/22\/(comments|labels)/u)
  assert.doesNotMatch(calls, /body=Released in Desk 3\.2\.0-rc\.9[0-5]/u)
  const repeated = markingRun({ mark, commentsOn: { 20: "Released in Desk 3.2.0-rc.1", 21: "Released in Desk 3.2.0-rc.2" } })
  assert.equal(repeated.result.status, 0, repeated.result.stdout + repeated.result.stderr)
  assert.doesNotMatch(repeated.calls, /--method POST repos\/o\/r\/issues\/2[01]\/comments/u)
  for (const number of [20, 21]) {
    assert.ok(repeated.calls.includes(`api --method POST repos/o/r/issues/${number}/labels --raw-field labels[]=released`), repeated.calls)
  }
})

test("marking accepts a plain stable version subject and still rejects lookalikes", () => {
  const mark = {
    history: [
      ["dev", "stable carried (#30)"],
      ["spoof", "Release Desk 3.2.0"],
      ["bot", "Release Desk 3.2.0 trailing text"],
      ["bot", "Release Desk 3.2.0"],
      ["dev", "after stable (#31)"],
      ["bot", "Release Desk 3.2.1"],
    ],
    unlabeled: [[30, "stable carried (#30)"], [31, "after stable (#31)"]],
  }
  const { result, calls } = markingRun({ mark })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const lines = calls.trim().split("\n")
  for (const [number, version] of [[30, "3.2.0"], [31, "3.2.1"]]) {
    assert.ok(lines.includes(`api --method POST repos/o/r/issues/${number}/comments --field body=Released in Desk ${version}`), calls)
  }
})

test("marking labels each unlabeled released pull request with the first release after it, and skips unreleased ones", () => {
  const { result, calls } = markingRun({ mark: { history: HISTORY, unlabeled: [[10, "first (#10)"], [11, "second (#11)"], [12, "third (#12)"], [14, "unreleased (#14)"], [13, "Release Desk 3.2.0-alpha.9 by a person using the bot name (#13)"]] } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(calls, /label create released --repo o\/r /u)
  for (const [number, version] of [[10, "alpha.2"], [11, "alpha.2"], [12, "alpha.3"]]) {
    assert.match(calls, new RegExp(`--method POST repos/o/r/issues/${number}/comments --field body=Released in Desk 3\\.2\\.0-${version.replace(".", "\\.")}`, "u"), `#${number}`)
    assert.match(calls, new RegExp(`--method POST repos/o/r/issues/${number}/labels --raw-field labels\\[\\]=released`, "u"), `#${number}`)
  }
  // #13 sits after the last release by a person's commit that merely quotes a release subject; #14 is after it too.
  assert.doesNotMatch(calls, /issues\/1[34]\/(comments|labels)/u)
})

test("announce failed on one release, the next release succeeds: the earlier release's pull requests are marked with their own version", () => {
  // Alpha.2's marking failed (nothing was labeled). A later run, after alpha.3, still finds #10 and #11 unlabeled and marks them alpha.2.
  const failed = markingRun({ mark: { history: HISTORY, unlabeled: [[10, "first (#10)"]], failOn: "/issues/10/labels" } })
  assert.notEqual(failed.result.status, 0, "a failed label call fails the job, so the issue stays open")
  const caught = markingRun({ mark: { history: HISTORY, unlabeled: [[10, "first (#10)"], [11, "second (#11)"]] } })
  assert.equal(caught.result.status, 0, caught.result.stderr)
  assert.match(caught.calls, /issues\/10\/comments --field body=Released in Desk 3\.2\.0-alpha\.2/u)
  assert.match(caught.calls, /issues\/11\/labels/u)
})

test("marking is safe to repeat: an existing comment is not repeated, and nothing to mark is a clean run", () => {
  const { result, calls } = markingRun({ commentsOn: { 10: "Released in Desk 3.2.0-alpha.2" }, mark: { history: HISTORY, unlabeled: [[10, "first (#10)"]] } })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(calls, /--method POST repos\/o\/r\/issues\/10\/comments/u)
  assert.match(calls, /--method POST repos\/o\/r\/issues\/10\/labels/u)
  const none = markingRun({ mark: { history: HISTORY, unlabeled: [] } })
  assert.equal(none.result.status, 0, none.result.stderr)
  assert.doesNotMatch(none.calls, /POST|label create/u)
})

test("CI dry-runs auto, RC and stable on every pull request and on main through the full shared helper, and the CI gate waits for them", () => {
  const tests = require("js-yaml").load(readRepo(".github/workflows/desk-mcp-tests.yml"))
  const job = tests.jobs["release-dry-run"]
  // Every stage runs on every pull request, so the release can trust the pull request's dry runs.
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { stage: ["auto", "rc", "stable"] } })
  assert.equal(job.name, "Release dry run (${{ matrix.stage }})")
  assert.equal(job["timeout-minutes"], 20)
  assert.deepEqual(job.permissions, { actions: "read", contents: "read" })
  assert.equal(job["continue-on-error"], undefined)
  assert.equal(job.if, "needs.quick-checks.outputs.code == 'true'")
  const step = stepNamed(job, "Build and check the release without keeping it")
  assert.equal(step.env.RELEASE_STAGE, "${{ matrix.stage }}")
  for (const stage of job.strategy.matrix.stage) {
    // Capture the real workflow shell command's arguments only; the destructive full helper runs in CI, not here.
    const result = spawnSync("bash", ["-c", `scripts/build-and-check-release.sh() { printf '%s\\n' "$@"; }\n${step.run}`], {
      encoding: "utf8", env: { ...bareEnv, RELEASE_STAGE: stage },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split("\n"), ["--dry-run", "--stage", stage])
  }
  assert.deepEqual(tests.jobs["ci-gate"].needs, [
    "checkout-copy", "quick-checks", "blackbox", "browser", "crew-member-binding", "paired-shepherd", "desk-mcp-coverage-shards",
    "offline-eval-tests", "eval-walls", "release-dry-run", "desk-mcp-tests", "desk-runtime-packs",
    "desk-native-windows", "macos-checks", "unused-code",
  ])
  assert.equal(tests.jobs["ci-gate"].name, "CI gate")
  assert.equal(tests.jobs["ci-gate"].if, "${{ !cancelled() || github.event_name != 'pull_request' }}")
  const release = stepNamed(releaseWorkflow().workflow.jobs.build, "Build and check the release").run
  assert.match(release, /scripts\/build-and-check-release\.sh --skip-release-tests --stage "\$RELEASE_STAGE"$/mu)
  assert.doesNotMatch(release, /--dry-run/u)
  assert.doesNotMatch(step.run, /--skip-release-tests/u, "the pull request's dry run runs the release test step the release then skips")
})

test("the shared release script fails a test step that matches no file or runs no test", () => {
  const text = sharedScript()
  assert.match(text, /matches no test file/u)
  assert.match(text, /\[ "\$\{ran:-0\}" -gt 0 \]/u)
})

// Runs the real script in a temporary repository whose release scripts are stubs, so the dry run's own behaviour is exercised.
function dryRunRepo({ tests }) {
  const root = mkdtempSync(path.join(tmpdir(), "dry-run-"))
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  put("scripts/build-and-check-release.sh", readRepo("scripts/build-and-check-release.sh"))
  put("scripts/release-desk.cjs", `const fs = require("node:fs"); const dir = "plugins/desk/changelog.d";
const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".md") && n !== "README.md") : [];
if (found.length) { for (const n of found) fs.rmSync(dir + "/" + n); fs.writeFileSync("plugins/desk/released.txt", "x"); }
console.log(JSON.stringify({ released: found.length > 0, to: "9.9.9-alpha.1", fragments: found.map((n) => dir + "/" + n) }));\n`)
  for (const name of ["check-release-integrity", "validate-skills", "test-desk-docs", "test-desk-host-manifests", "test-desk-generated-artifacts", "test-desk-contracts"]) put(`scripts/${name}.cjs`, "")
  put(".claude-plugin/marketplace.json", "{}\n")
  put("plugins/desk/changelog.d/README.md", "readme\n")
  put("plugins/desk/mcp/package.json", "{}\n")
  put("tests/desk/mcp/__tests__/_isolated_env.mjs", "")
  for (const name of ["release", "activation", "artifacts", "docs", "scripts", "launch"]) put(`tests/desk/mcp/__tests__/${name}/a.test.js`, tests)
  const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("add", "--all")
  git("commit", "-q", "-m", "start")
  return { root, git, head: () => git("rev-parse", "HEAD").stdout.trim() }
}
const runDryRun = (repo) => spawnSync("bash", ["scripts/build-and-check-release.sh", "--dry-run"], { cwd: repo.root, encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT")) })

test("a missing evaluation receipt allows the dry run but blocks the release even when release tests are skipped", t => {
  const repo = dryRunRepo({ tests: 'require("node:test")("t", () => {})\n' })
  t.after(() => removeTreeSync(repo.root))
  copyFileSync(path.join(repoRoot, "scripts/skill-evals.cjs"), path.join(repo.root, "scripts/skill-evals.cjs"))
  const { suite } = makeLegacyFixture(repo.root, "validate-ok")
  suite.cases[0].prompt = "A new request awaiting evaluation."
  writeFileSync(path.join(repo.root, "evals/fixture.json"), JSON.stringify(suite))
  fragment(repo.root, "pending.md", "Pending change.")
  repo.git("add", "--all")
  repo.git("commit", "-qm", "Change an evaluated prompt")
  const dry = runDryRun(repo)
  assert.equal(dry.status, 0, dry.stdout + dry.stderr)
  assert.match(dry.stdout, /release test step passed/u)
  const release = spawnSync("bash", ["scripts/build-and-check-release.sh", "--skip-release-tests"], { cwd: repo.root, encoding: "utf8", env: bareEnv })
  assert.equal(release.status, 1, release.stdout + release.stderr)
  assert.match(release.stderr, /without a matching run receipt .*fixture\.json is missing/u)
})

test("a dry run with no fragment pending still folds and checks a throwaway fragment, then restores the tree", () => {
  const repo = dryRunRepo({ tests: 'require("node:test")("t", () => {})\n' })
  const before = repo.head()
  const result = runDryRun(repo)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /builds and passes every check/u)
  assert.equal(repo.head(), before)
  assert.equal(repo.git("status", "--porcelain").stdout, "")
  assert.equal(repo.git("branch", "--show-current").stdout.trim(), "main")
  removeTreeSync(repo.root)
})

test("a dry run whose release tests are all skipped fails, because only passing tests count", () => {
  const repo = dryRunRepo({ tests: 'require("node:test")("t", { skip: true }, () => {})\n' })
  const result = runDryRun(repo)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /passed 0 tests/u)
  assert.equal(repo.git("status", "--porcelain").stdout, "")
  removeTreeSync(repo.root)
})

// Runs the actual `Verify and push the release` workflow step against a real fixture bundle and scripted git-push outcomes.
function pushFixture(t, { marketplaceAtBase } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "desk-push-"))
  t.after(() => removeTreeSync(root))
  const repo = path.join(root, "repo")
  const runnerTemp = path.join(root, "runner-temp")
  mkdirSync(path.join(repo, "plugins/desk"), { recursive: true })
  mkdirSync(path.join(repo, "scripts"), { recursive: true })
  mkdirSync(path.join(runnerTemp, "desk-release"), { recursive: true })
  const git = (...args) => {
    const res = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" })
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  const rules = (marketplace) => writeFileSync(path.join(repo, "scripts/release-desk.cjs"),
    `const DESK_VERSION_FILES = [\n${marketplace ? '  ".claude-plugin/marketplace.json",\n' : ""}  "plugins/desk/plugin.json",\n];\nconst CHANGELOG = "plugins/desk/CHANGELOG.md";\n`)
  rules(marketplaceAtBase)
  const catalog = path.join(repo, ".claude-plugin/marketplace.json")
  if (marketplaceAtBase !== undefined) {
    mkdirSync(path.dirname(catalog))
    writeFileSync(catalog, '{"version":"3.2.980"}\n')
  }
  writeFileSync(path.join(repo, "plugins/desk/plugin.json"), '{\n  "version": "3.2.980"\n}\n')
  writeFileSync(path.join(repo, "plugins/desk/CHANGELOG.md"), "# desk plugin — changelog\n")
  git("init", "-q", "-b", "main")
  git("add", "--all")
  git("commit", "-q", "-m", "base")
  const base = git("rev-parse", "HEAD")
  git("update-ref", "refs/remotes/origin/release", base)
  git("branch", "release", base)
  git("remote", "add", "origin", repo)
  if (marketplaceAtBase !== undefined) writeFileSync(catalog, '{"version":"3.2.981"}\n')
  writeFileSync(path.join(repo, "plugins/desk/plugin.json"), '{\n  "version": "3.2.981"\n}\n')
  writeFileSync(path.join(repo, "plugins/desk/CHANGELOG.md"), "# desk plugin — changelog\n\n## 3.2.981 — 2026-12-09\n")
  git("add", "--all")
  git("-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-q", "-m", "Release Desk 3.2.981")
  const sha = git("rev-parse", "HEAD")
  git("bundle", "create", path.join(runnerTemp, "desk-release/release.bundle"), "refs/heads/main", `^${base}`)
  git("reset", "--hard", "--quiet", base)
  if (marketplaceAtBase !== undefined) {
    rules(!marketplaceAtBase)
    git("commit", "-qam", "Change marketplace release rules")
  }
  const tip = git("rev-parse", "HEAD")

  const stepRun = stepNamed(releaseWorkflow().workflow.jobs.push, "Verify and push the release").run
  const wrapper = `
git() {
  local args=("$@") idx=0
  while [ "$idx" -lt "\${#args[@]}" ]; do
    if [ "\${args[$idx]}" = "-c" ]; then idx=$((idx + 2)); continue; fi
    break
  done
  if [ "\${args[$idx]:-}" != "push" ]; then
    command git "$@"
    return $?
  fi
  local count=0
  if [ -f "$PUSH_STATE_DIR/count" ]; then count="$(cat "$PUSH_STATE_DIR/count")"; fi
  count=$((count + 1))
  printf '%s\\n' "$count" > "$PUSH_STATE_DIR/count"
  printf '%s\\n' "$*" >> "$PUSH_STATE_DIR/push.log"
  if [ -f "$PUSH_STATE_DIR/stdout.$count" ]; then cat "$PUSH_STATE_DIR/stdout.$count"; fi
  if [ -f "$PUSH_STATE_DIR/stderr.$count" ]; then cat "$PUSH_STATE_DIR/stderr.$count" >&2; fi
  local exit_code=0
  if [ -f "$PUSH_STATE_DIR/exit.$count" ]; then exit_code="$(cat "$PUSH_STATE_DIR/exit.$count")"; fi
  return "$exit_code"
}
gh() {
  if [ "$1" = api ]; then echo none; return; fi
  printf '%s\\n' "$*" >> "$PUSH_STATE_DIR/gh.log"
}
sleep() { printf '%s\\n' "$*" >> "$PUSH_STATE_DIR/sleep.log"; }
${stepRun}
`
  let seq = 0
  const runScenario = (attempts, env = {}) => {
    seq += 1
    const stateDir = path.join(root, `state-${seq}`)
    mkdirSync(stateDir, { recursive: true })
    const outputFile = path.join(stateDir, "github-output")
    const summaryFile = path.join(stateDir, "github-summary")
    writeFileSync(outputFile, "")
    writeFileSync(summaryFile, "")
    attempts.forEach((attempt, idx) => {
      const n = idx + 1
      writeFileSync(path.join(stateDir, `exit.${n}`), String(attempt.exit ?? 0))
      if (attempt.stdout !== undefined) writeFileSync(path.join(stateDir, `stdout.${n}`), attempt.stdout)
      if (attempt.stderr !== undefined) writeFileSync(path.join(stateDir, `stderr.${n}`), attempt.stderr)
    })
    const result = spawnSync("bash", [pushScript(stateDir, wrapper)], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...bareEnv,
        RUNNER_TEMP: bashPath(runnerTemp),
        PUSH_STATE_DIR: bashPath(stateDir),
        PUSH_TOKEN: "fixture-token",
        GH_TOKEN: "fixture-token",
        GITHUB_REPOSITORY: "ourostack/desk",
        GITHUB_OUTPUT: bashPath(outputFile),
        GITHUB_STEP_SUMMARY: bashPath(summaryFile),
        SHA: sha,
        BASE: base,
        TIP: tip,
        CHECKED: base,
        VERIFIED: base,
        LAST: base,
        FULL: "true",
        CONFIRMED: tip,
        GIT_ALLOW_PROTOCOL: "file",
        SUMMARY: "Desk 3.2.981 from 1 changelog fragment(s): fixture.md",
        RELEASE_STAGE: "auto",
        ...env,
      },
    })
    const readLines = (name) => {
      const full = path.join(stateDir, name)
      return existsSync(full) ? readFileSync(full, "utf8").trim().split(/\r?\n/u).filter(Boolean) : []
    }
    return {
      result,
      pushes: readLines("push.log"),
      sleeps: readLines("sleep.log"),
      ghCalls: readLines("gh.log"),
      output: readFileSync(outputFile, "utf8"),
      summary: readFileSync(summaryFile, "utf8"),
    }
  }
  return { git, sha, base, runScenario }
}

test("publication judges marketplace changes by the checked ancestor's release rules, not the newer tip's", (t) => {
  const older = pushFixture(t, { marketplaceAtBase: true })
  const allowed = older.runScenario([{}])
  assert.equal(allowed.result.status, 0, allowed.result.stdout + allowed.result.stderr)
  assert.equal(allowed.pushes.length, 1)
  assert.ok(allowed.pushes[0].includes(`${older.sha}:refs/heads/release`))
  const newer = pushFixture(t, { marketplaceAtBase: false }).runScenario([{}])
  assert.equal(newer.pushes.length, 0)
  assert.match(newer.result.stdout, /marketplace\.json .*not a release surface/u)
})

test("a release from another stage during the build hands off instead of failing or publishing", (t) => {
  for (const moved of ["channel", "history"]) {
    const { git, base, runScenario } = pushFixture(t)
    let tip = base
    if (moved === "channel") {
      git("commit", "-q", "--allow-empty", "-m", "another release")
      git("update-ref", "refs/remotes/origin/release", "HEAD")
      git("reset", "--hard", "--quiet", base)
    } else {
      git("commit", "-q", "--allow-empty", "-m", "later work")
      tip = git("rev-parse", "HEAD")
      git("rm", "-q", "plugins/desk/CHANGELOG.md")
      git("commit", "-q", "-m", "an RC changed the history")
    }
    const { result, pushes, ghCalls, output } = runScenario([{}], { TIP: tip, CONFIRMED: tip })
    assert.equal(result.status, 0, `${moved}: ${result.stdout}${result.stderr}`)
    assert.deepEqual(pushes, [], moved)
    assert.deepEqual(ghCalls, ["workflow run desk-release.yml --repo ourostack/desk --ref main -f stage=auto"], moved)
    assert.match(output, /^handed_off=true\r?$/mu, moved)
  }
})

test("release push retries once with logging only on exact remote fatal error in commit_refs_rules", (t) => {
  const { sha, runScenario } = pushFixture(t)
  const transientPush = {
    exit: 1,
    stdout: `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (fatal error in commit_refs_rules\n)\n!\t${sha}:refs/heads/release\t[remote rejected] (fatal error in commit_refs_rules\n)\n`,
    // Git's sideband pads remote lines with trailing spaces (observed in run 48190841256).
    stderr: "remote: fatal error in commit_refs_rules        \nerror: failed to push some refs to 'github.com:ourostack/desk.git'\n",
  }

  // 1. Transient failure on attempt 1 followed by success on attempt 2 logs the retry and succeeds.
  const recovered = runScenario([transientPush, { exit: 0, stdout: "To github.com:ourostack/desk.git\nDone\n" }])
  assert.equal(recovered.result.status, 0, recovered.result.stdout + recovered.result.stderr)
  assert.equal(recovered.pushes.length, 2, "retries once after the exact transient error")
  assert.equal(recovered.pushes[0], recovered.pushes[1], "retry sends the exact same atomic push arguments")
  assert.match(recovered.pushes[0], new RegExp(`--atomic --porcelain --no-verify origin ${sha}:refs/heads/main ${sha}:refs/heads/release$`, "u"))
  assert.deepEqual(recovered.sleeps, ["5"])
  assert.deepEqual(recovered.ghCalls, [])
  assert.match(recovered.result.stdout, /::warning::.*fatal error in commit_refs_rules.*retrying once after 5s\./u)
  assert.match(recovered.summary, /fatal error in commit_refs_rules.*retrying once after 5s\./u)
  assert.match(recovered.summary, /Released Desk 3\.2\.981.*moved the release channel to it\./u)

  // 2. Two consecutive transient failures stop after attempt 2 and exit non-zero (no infinite retry).
  const repeated = runScenario([transientPush, transientPush, { exit: 0 }])
  assert.equal(repeated.result.status, 1, repeated.result.stdout + repeated.result.stderr)
  assert.equal(repeated.pushes.length, 2, "never attempts a third push")
  assert.deepEqual(repeated.sleeps, ["5"])
  assert.deepEqual(repeated.ghCalls, [])
  assert.match(repeated.result.stdout, /::error::The release push was refused on attempt 2:/u)

  // 3. Ordinary ruleset rejections (including one mentioning the phrase inside a rule bullet) fail immediately with zero retries.
  for (const stderr of [
    "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - Changes must be made through a pull request.\nerror: failed to push some refs to 'github.com:ourostack/desk.git'\n",
    "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - fatal error in commit_refs_rules\nerror: failed to push some refs to 'github.com:ourostack/desk.git'\n",
    "remote: fatal error in commit_refs_rules: unexpected suffix\nerror: failed to push some refs to 'github.com:ourostack/desk.git'\n",
  ]) {
    const denied = runScenario([{ exit: 1, stdout: `!\t${sha}:refs/heads/main\t[remote rejected] (GH013)\n`, stderr }, { exit: 0 }])
    assert.equal(denied.result.status, 1, stderr)
    assert.equal(denied.pushes.length, 1, `must not retry: ${stderr}`)
    assert.deepEqual(denied.sleeps, [])
    assert.deepEqual(denied.ghCalls, [])
    assert.match(denied.result.stdout, /::error::The release push was refused:/u)
  }

  // 4. Non-fast-forward / fetch-first refusals hand off immediately on attempt 1 with zero retries.
  const moved = runScenario([
    { exit: 1, stdout: `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[rejected] (non-fast-forward)\nDone\n`, stderr: "error: failed to push some refs\n" },
    { exit: 0 },
  ])
  assert.equal(moved.result.status, 0, moved.result.stdout + moved.result.stderr)
  assert.equal(moved.pushes.length, 1, "must not retry when main moved")
  assert.deepEqual(moved.sleeps, [])
  assert.equal(moved.ghCalls.length, 1)
  assert.match(moved.output, /^handed_off=true\r?$/mu)

  // 5. If main moves during the retry delay, attempt 2 still hands off cleanly.
  const movedOnRetry = runScenario([
    transientPush,
    { exit: 1, stdout: `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[rejected] (fetch first)\nDone\n`, stderr: "error: failed to push some refs\n" },
  ])
  assert.equal(movedOnRetry.result.status, 0, movedOnRetry.result.stdout + movedOnRetry.result.stderr)
  assert.equal(movedOnRetry.pushes.length, 2)
  assert.deepEqual(movedOnRetry.sleeps, ["5"])
  assert.equal(movedOnRetry.ghCalls.length, 1)
  assert.match(movedOnRetry.output, /^handed_off=true\r?$/mu)
})

test("release push hands off on both client-side and server-side main races and fails loudly on real push errors", (t) => {
  const { sha, base, runScenario } = pushFixture(t)
  const newMain = "ebb664ca8fd56485c4d7061bafb7312802ee668f"

  // Exact atomic-push porcelain output and stderr from Desk release run 49896475561 (#2791).
  const observedLockRace = runScenario([
    {
      exit: 1,
      stdout: [
        "To github.com:ourostack/desk.git",
        " \tb48656c8f79487be566fb4469c1f329835aa079a:refs/heads/release\t6368b331e..b48656c8f",
        "!\tb48656c8f79487be566fb4469c1f329835aa079a:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at ebb664ca8fd56485c4d7061bafb7312802ee668f but expected 312ebdf937bcf27feed311dc12a6132f52dececd)",
        "Done",
      ].join("\n") + "\n",
      stderr: [
        "remote: Bypassed rule violations for refs/heads/main:        ",
        "remote: ",
        "remote: - 6 of 6 required status checks are expected.        ",
        "remote: ",
        "error: failed to push some refs to 'github.com:ourostack/desk.git'",
      ].join("\n") + "\n",
    },
    { exit: 0 },
  ])
  assert.equal(observedLockRace.result.status, 0, observedLockRace.result.stdout + observedLockRace.result.stderr)
  assert.equal(observedLockRace.pushes.length, 1, "server-side CAS race hands off immediately without retrying")
  assert.deepEqual(observedLockRace.sleeps, [])
  assert.deepEqual(observedLockRace.ghCalls, ["workflow run desk-release.yml --repo ourostack/desk --ref main -f stage=auto"])
  assert.match(observedLockRace.output, /^handed_off=true\r?$/mu)
  assert.match(observedLockRace.summary, /main moved while this release was pushed/u)

  // Server-side lock race on retry attempt 2 after a transient ruleset error still hands off cleanly.
  const transientPush = {
    exit: 1,
    stdout: `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (fatal error in commit_refs_rules\n)\n`,
    stderr: "remote: fatal error in commit_refs_rules        \nerror: failed to push some refs\n",
  }
  const lockRaceOnRetry = runScenario([
    transientPush,
    { exit: 1, stdout: `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at ${newMain} but expected ${base})\n!\t${sha}:refs/heads/release\t[remote rejected] (atomic push failed)\nDone\n`, stderr: "error: failed to push some refs\n" },
  ])
  assert.equal(lockRaceOnRetry.result.status, 0, lockRaceOnRetry.result.stdout + lockRaceOnRetry.result.stderr)
  assert.equal(lockRaceOnRetry.pushes.length, 2)
  assert.deepEqual(lockRaceOnRetry.sleeps, ["5"])
  assert.equal(lockRaceOnRetry.ghCalls.length, 1)
  assert.match(lockRaceOnRetry.output, /^handed_off=true\r?$/mu)

  // Real push failures (lock failure on release ref, auth error) must fail loudly without handing off.
  for (const [label, attempt] of [
    ["lock failure on release ref", { exit: 1, stdout: `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (atomic push failed)\n!\t${sha}:refs/heads/release\t[remote rejected] (cannot lock ref 'refs/heads/release': is at ${newMain} but expected ${base})\nDone\n`, stderr: "error: failed to push some refs\n" }],
    ["auth error", { exit: 128, stdout: "", stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n" }],
  ]) {
    const failed = runScenario([attempt, { exit: 0 }])
    assert.equal(failed.result.status, 1, `${label}: must fail loudly`)
    assert.equal(failed.pushes.length, 1, `${label}: must not retry`)
    assert.deepEqual(failed.sleeps, [], label)
    assert.deepEqual(failed.ghCalls, [], `${label}: must not hand off`)
    assert.doesNotMatch(failed.output, /handed_off=true/u, label)
    assert.match(failed.result.stdout, /::error::The release push was refused:/u, label)
  }

  // Exercise the exact handoff `if ... grep -qE ...` line from desk-release.yml across every boundary case in one shell.
  const stepRun = stepNamed(releaseWorkflow().workflow.jobs.push, "Verify and push the release").run
  const conditionLine = stepRun.split("\n").find((line) => line.includes("fetch first|non-fast-forward"))
  assert.ok(conditionLine, "missing push-handoff condition in Verify and push the release")
  const cases = [
    ["observed run 49896475561", true, `To github.com:ourostack/desk.git\n \tb48656c8f79487be566fb4469c1f329835aa079a:refs/heads/release\t6368b331e..b48656c8f\n!\tb48656c8f79487be566fb4469c1f329835aa079a:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at ${newMain} but expected 312ebdf937bcf27feed311dc12a6132f52dececd)\nDone`],
    ["fetch first", true, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[rejected] (fetch first)\n!\t${sha}:refs/heads/release\t[rejected] (atomic push failed)\nDone`],
    ["non-fast-forward", true, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[rejected] (non-fast-forward)\n!\t${sha}:refs/heads/release\t[rejected] (atomic push failed)\nDone`],
    ["server-side lock race with atomic abort", true, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at ${newMain} but expected ${base})\n!\t${sha}:refs/heads/release\t[remote rejected] (atomic push failed)\nDone`],
    ["ruleset violation GH013", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (GH013)\nDone`],
    ["protected branch hook", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (protected branch hook declined)\nDone`],
    ["empty stdout auth error", false, ""],
    ["lock failure on release ref", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (atomic push failed)\n!\t${sha}:refs/heads/release\t[remote rejected] (cannot lock ref 'refs/heads/release': is at ${newMain} but expected ${base})\nDone`],
    ["non-CAS lock file error on main", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': Unable to create 'refs/heads/main.lock': File exists.)\nDone`],
    ["mismatched inner ref name", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/release': is at ${newMain} but expected ${base})\nDone`],
    ["non-hex SHA in lock message", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at not-a-sha but expected ${base})\nDone`],
    ["trailing text after expected SHA", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (cannot lock ref 'refs/heads/main': is at ${newMain} but expected ${base} extra)\nDone`],
    ["arbitrary remote rejected text", false, `To github.com:ourostack/desk.git\n!\t${sha}:refs/heads/main\t[remote rejected] (pre-receive hook declined)\nDone`],
  ]
  const harness = `
set -euo pipefail
check_case() {
  local result="$1"
  ${conditionLine.trim()}
    printf 'MATCH\\n'
  else
    printf 'NO_MATCH\\n'
  fi
}
for arg in "$@"; do check_case "$arg"; done
`
  const evaluated = spawnSync("bash", ["-c", harness, "fixture", ...cases.map(([, , output]) => output)], { encoding: "utf8", env: bareEnv })
  assert.equal(evaluated.status, 0, evaluated.stdout + evaluated.stderr)
  const verdicts = evaluated.stdout.trim().split(/\r?\n/u)
  assert.equal(verdicts.length, cases.length)
  cases.forEach(([label, expected], index) => {
    assert.equal(verdicts[index], expected ? "MATCH" : "NO_MATCH", `${label}: expected ${expected ? "MATCH" : "NO_MATCH"}, got ${verdicts[index]}`)
  })
})
