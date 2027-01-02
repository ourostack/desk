import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, realpathSync, symlinkSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const { skillDescription, skillDescriptionProblems, runProcess } = require("../../../../../scripts/skill-evals-run.cjs")
const { sourceFingerprint } = require("../../../../../scripts/skill-evals.cjs")
const { overlapAdvice } = require("../../../../../scripts/skill-evals-overlap.cjs")
const cli = fileURLToPath(new URL("../../../../../scripts/skill-evals.cjs", import.meta.url))

test("dry runs resolve suite IDs and paths from the input root with a separate plugins root", () => {
  const inputRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "suite-input-"))
  const pluginsRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "suite-plugins-"))
  try {
    const skill = "plugins/desk/skills/fixture/SKILL.md"
    plantSkill(pluginsRoot, skill, "Use for the fixture.")
    writeFileSync(path.join(pluginsRoot, "plugins/desk/plugin.json"), JSON.stringify({ name: "desk" }))
    mkdirSync(path.join(inputRoot, "evals"), { recursive: true })
    const suite = {
      schemaVersion: 1, id: "task-pause", description: "Fixture.", sources: [skill],
      reviewedSourceFingerprint: sourceFingerprint([skill], inputRoot, null, pluginsRoot),
      requirements: [{ id: "r", description: "A requirement." }],
      cases: [{ id: "c", description: "A case.", prompt: "Go.", checks: [
        { id: "yes", polarity: "must", evidenceType: "response", covers: ["r"], description: "Required." },
        { id: "no", polarity: "must_not", evidenceType: "response", covers: ["r"], description: "Do not postpone the task." },
      ] }],
    }
    const suiteFile = path.join(inputRoot, "evals", "different-name.json")
    writeFileSync(suiteFile, JSON.stringify(suite))
    writeFileSync(path.join(inputRoot, "evals", "slash-id.json"), JSON.stringify({ ...suite, id: "group/task" }))
    writeFileSync(path.join(inputRoot, "evals", "suffix-id.json"), JSON.stringify({ ...suite, id: "another.json" }))
    const longId = "a".repeat(256)
    writeFileSync(path.join(inputRoot, "evals", "long.json"), JSON.stringify({ ...suite, id: longId }))
    const preview = (target) => spawnSync(process.execPath, [cli, "run", target, "--input-root", inputRoot, "--plugins-root", pluginsRoot, "--dry-run"], { encoding: "utf8", timeout: 10000 })
    for (const target of ["task-pause", "evals/different-name.json", suiteFile]) {
      const result = preview(target)
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Dry run: no models started; no files written\./u)
      assert.match(result.stdout, /task-pause: 1 case/u)
    }
    for (const id of ["group/task", "another.json", longId]) {
      const result = preview(id)
      assert.equal(result.status, 0, result.stderr)
      assert.ok(result.stdout.includes(`${id}: 1 case`), result.stdout)
    }
    mkdirSync(path.join(inputRoot, "task-pause"))
    const shadowed = preview("task-pause")
    assert.equal(shadowed.status, 0, shadowed.stderr)
    assert.equal(shadowed.stdout, preview("evals/different-name.json").stdout)
    assert.match(shadowed.stdout, /task-pause: 1 case; plugins: plugins\/desk/u)
    mkdirSync(path.join(inputRoot, "evals", "group.json"))
    writeFileSync(path.join(inputRoot, "evals", "directory-id.json"), JSON.stringify({ ...suite, id: "evals/group.json" }))
    const nested = preview("evals/group.json")
    assert.equal(nested.status, 0, nested.stderr)
    assert.match(nested.stdout, /evals\/group\.json: 1 case/u)
    const missing = preview("not-a-suite")
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /not-a-suite/u)
    assert.match(missing.stderr, /ENOENT/u)
    assert.ok(missing.stderr.includes(path.join(inputRoot, "evals")), missing.stderr)

    for (const target of ["evals/missing.json", "absent.json", path.join(inputRoot, "missing.json")]) {
      const missingFile = preview(target)
      assert.notEqual(missingFile.status, 0)
      assert.match(missingFile.stderr, /ENOENT/u)
      assert.ok(missingFile.stderr.includes(path.join(inputRoot, "evals")), missingFile.stderr)
    }
    mkdirSync(path.join(inputRoot, "other-folder"))
    const directory = preview("other-folder")
    assert.equal(directory.status, 1)
    assert.match(directory.stderr, /not a file: .*other-folder.*looked for id other-folder/u)
    assert.ok(directory.stderr.includes(path.join(inputRoot, "evals")))
    if (process.platform !== "win32") {
      symlinkSync("another.json", path.join(inputRoot, "another.json"))
      const loop = preview("another.json")
      assert.equal(loop.status, 1)
      assert.match(loop.stderr, /ELOOP/u, "an unreadable explicit path must not silently run a matching ID")
    }

    writeFileSync(path.join(inputRoot, "evals", "duplicate.json"), JSON.stringify(suite))
    const duplicate = preview("task-pause")
    assert.equal(duplicate.status, 1)
    assert.match(duplicate.stderr, /duplicate suite id: task-pause/u)
    assert.equal(preview(suiteFile).status, 0, "an explicit path still selects one private file")

    writeFileSync(path.join(inputRoot, "bare-suite"), JSON.stringify(suite))
    writeFileSync(path.join(inputRoot, "evals", "unrelated.json"), "{")
    const broken = preview("evals/comparison.json")
    assert.equal(broken.status, 1)
    assert.match(broken.stderr, /ENOENT.*comparison\.json/u)
    assert.match(broken.stderr, /invalid JSON.*unrelated\.json/u)
    const bareFile = preview("bare-suite")
    assert.equal(bareFile.status, 0, bareFile.stderr)
    assert.match(bareFile.stdout, /task-pause: 1 case/u)

    writeFileSync(path.join(inputRoot, "private-source.txt"), "Private fixture.\n")
    const privateSuite = {
      ...suite, id: "private-trial", sources: ["private-source.txt"],
      reviewedSourceFingerprint: sourceFingerprint(["private-source.txt"], inputRoot),
    }
    writeFileSync(path.join(inputRoot, "private-suite.json"), JSON.stringify(privateSuite))
    const privatePreview = spawnSync(process.execPath, [cli, "run", "private-suite.json", "--input-root", inputRoot, "--dry-run"], { encoding: "utf8", timeout: 10000 })
    assert.equal(privatePreview.status, 0, privatePreview.stderr)
    assert.match(privatePreview.stdout, /private-trial: 1 case/u)
  } finally {
    removeTreeSync(inputRoot)
    removeTreeSync(pluginsRoot)
  }
})

function overlapFixture({ files = [], pages, headChanged = false, count = files.length, own = false, number = 12 } = {}) {
  const root = path.resolve("overlap-fixture")
  const head = "a".repeat(40)
  const pull = { number, state: "open", head: { sha: head, ref: own ? "assigned" : "peer", repo: { full_name: "ourostack/desk" } } }
  const calls = []
  const run = (command, args) => {
    calls.push([command, args])
    if (command === "git") return { status: 0, stdout: args[0] === "remote" ? "https://github.com/ourostack/desk.git\n" : "assigned\n" }
    const endpoint = args[1]
    let response
    if (endpoint.includes("?state=open")) response = pages ?? [[pull]]
    else if (endpoint.includes("/files?")) response = [files.map(file => typeof file === "string" ? { filename: file, status: "modified" } : file)]
    else response = { ...pull, changed_files: count, head: { ...pull.head, sha: headChanged ? "b".repeat(40) : head } }
    return { status: 0, stdout: JSON.stringify(response) }
  }
  const entries = [{ file: path.join(root, "evals", "fixture.json"), suite: { id: "fixture", sources: ["source.txt"] } }]
  return { entries, root, run, calls }
}

test("changed dry-run advice names source, declaration, receipt and renamed-source overlap without blocking", () => {
  for (const file of ["source.txt", "evals/fixture.json", "evals/receipts/fixture.json", { filename: "renamed.txt", previous_filename: "source.txt", status: "renamed" }]) {
    const fixture = overlapFixture({ files: [file] })
    const lines = overlapAdvice(fixture.entries, fixture.root, fixture.run)
    assert.match(lines[0], /#12 (?:shares 1 suite|changes sources for 1 suite): fixture/u)
    assert.match(lines[1], /advisory only.*lands second.*again/u)
    assert.ok(fixture.calls.filter(([command]) => command === "gh").every(([, args]) => args[0] === "api"))
  }
})

test("overlap paginates the pull list and checks the head after reading files", () => {
  const pull = { number: 12, state: "open", head: { sha: "a".repeat(40), ref: "peer", repo: { full_name: "ourostack/desk" } } }
  const paged = overlapFixture({ files: ["source.txt"], pages: [[], [pull]] })
  assert.match(overlapAdvice(paged.entries, paged.root, paged.run)[0], /#12 changes sources/u)
  assert.ok(paged.calls.some(([, args]) => args.includes("--paginate") && args.includes("--slurp")))
  assert.deepEqual(paged.calls.at(-1)[1], ["api", "repos/ourostack/desk/pulls/12"])
})

test("group 18's fourteen covered suites stay distinct from eight additional shared-source suites", () => {
  const covered = ["always-on-collaboration", "asked-to-stop", "briefs-match-the-ask", "build-or-use-what-exists", "card-upkeep",
    "engineering-v2-kernel", "goal-first-briefs", "human-experience-defaults", "investigation-boundaries", "issue-drain-intake",
    "own-host-down", "pr-feedback-during-waits", "remote-resume", "steps-for-the-person"]
  const sourceOnly = ["browser-cookies-locked", "capture-handoff", "core-meeting-capture", "crew-shared-initiatives",
    "handover-matches-the-ask", "human-owned-work", "task-pause", "worker-decisions"]
  const source = "plugins/desk/skills/using-desk/SKILL.md"
  const fixture = overlapFixture({ number: 4554, files: [...covered.map(id => `evals/${id}.json`), ...covered.map(id => `evals/receipts/${id}.json`), source] })
  const entries = [...covered, ...sourceOnly].reverse().map(id => ({ file: path.join(fixture.root, "evals", `${id}.json`), suite: { id, sources: [source] } }))
  const lines = overlapAdvice(entries, fixture.root, fixture.run)
  assert.equal(lines[0], `Eval overlap: #4554 shares 14 suites: ${covered.sort().join(", ")}.`)
  assert.equal(lines[1], `Eval overlap: #4554 changes sources for 8 additional suites: ${sourceOnly.sort().join(", ")}.`)
  assert.match(lines[2], /advisory only.*lands second/u)
})

test("no overlap is one line, and own branch is skipped only in this repository", () => {
  const fixture = overlapFixture({ files: ["unrelated.txt"] })
  assert.deepEqual(overlapAdvice(fixture.entries, fixture.root, fixture.run), ["Eval overlap: no selected suites overlap an open pull request."])
  const own = overlapFixture({ files: ["source.txt"], own: true })
  assert.match(overlapAdvice(own.entries, own.root, own.run)[0], /no selected suites overlap/u)
  assert.equal(own.calls.filter(([command]) => command === "gh").length, 1)
  const fork = { number: 12, state: "open", head: { sha: "a".repeat(40), ref: "assigned", repo: { full_name: "reader/desk" } } }
  const other = overlapFixture({ files: ["source.txt"], pages: [[fork]] })
  assert.match(overlapAdvice(other.entries, other.root, other.run)[0], /#12 changes sources/u)
  assert.deepEqual(overlapAdvice([], fixture.root, () => assert.fail("empty selection must not read GitHub")), ["Eval overlap: no selected suites overlap an open pull request."])
  assert.deepEqual(overlapAdvice([], fixture.root), ["Eval overlap: no selected suites overlap an open pull request."])
})

test("missing checkout identity or malformed GitHub identities and paths remain unavailable", () => {
  const fixture = overlapFixture({ files: ["source.txt"] })
  for (const remote of [{ status: 1 }, { status: 0, stdout: "https://example.invalid/desk.git" }]) {
    assert.match(overlapAdvice(fixture.entries, fixture.root, (command, args, opts) =>
      command === "git" && args[0] === "remote" ? remote : fixture.run(command, args, opts))[0], /unavailable: cannot identify/u)
  }
  const pull = { number: 12, state: "open", head: { sha: "a".repeat(40), ref: "peer", repo: { full_name: "ourostack/desk" } } }
  for (const invalid of [{ ...pull, number: 0 }, { ...pull, state: "closed" }, { ...pull, head: null },
    { ...pull, head: { ...pull.head, repo: null } }]) {
    const malformed = overlapFixture({ pages: [[invalid]] })
    assert.match(overlapAdvice(malformed.entries, malformed.root, malformed.run)[0], /unavailable/u)
  }
  for (const file of [{ filename: "../outside" }, { filename: "source.txt", previous_filename: "../outside" }]) {
    const malformed = overlapFixture({ files: [file] })
    assert.match(overlapAdvice(malformed.entries, malformed.root, malformed.run)[0], /unavailable/u)
  }
  for (const pages of [[], [{}]]) {
    const malformed = overlapFixture({ pages })
    assert.match(overlapAdvice(malformed.entries, malformed.root, malformed.run)[0], /unavailable/u)
  }
})

test("an SSH origin and detached HEAD still check peers without guessing an own branch", () => {
  const fixture = overlapFixture({ files: ["source.txt"], own: true })
  const lines = overlapAdvice(fixture.entries, fixture.root, (command, args, opts) => {
    if (command === "git") return args[0] === "remote" ? { status: 0, stdout: "git@github.com:ourostack/desk.git\n" } : { status: 1 }
    return fixture.run(command, args, opts)
  })
  assert.match(lines[0], /#12 changes sources/u)
})

test("the advisory stops reading after its total time budget without reporting no overlap", t => {
  const fixture = overlapFixture()
  let calls = 0
  t.mock.method(Date, "now", () => calls++ ? 60000 : 0)
  const lines = overlapAdvice(fixture.entries, fixture.root, fixture.run)
  assert.match(lines[0], /unavailable: the read exceeded one minute/u)
  assert.equal(fixture.calls.filter(([command]) => command === "gh").length, 0)
})

test("unreadable, failed, truncated and moving GitHub reads stay unavailable, not no overlap", () => {
  for (const options of [{ headChanged: true }, { count: 2 }, { pages: {} }, { files: Array.from({ length: 3000 }, () => "unrelated.txt") }]) {
    const fixture = overlapFixture(options)
    const lines = overlapAdvice(fixture.entries, fixture.root, fixture.run)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /Eval overlap unavailable:.*Advisory only; no run blocked.*gh api rate_limit.*--dry-run/u)
    assert.doesNotMatch(lines[0], /no selected suites overlap/u)
  }
  for (const result of [{ status: 1, stderr: "private diagnostic" }, { status: 0, stdout: "not JSON" }]) {
    const fixture = overlapFixture()
    const lines = overlapAdvice(fixture.entries, fixture.root, (command, args, opts) => command === "gh" ? result : fixture.run(command, args, opts))
    assert.match(lines[0], /unavailable/u)
    assert.doesNotMatch(lines[0], /private diagnostic/u)
  }
})

test("a later read failure keeps verified overlaps and warns that others may remain unread", () => {
  const first = { number: 12, state: "open", head: { sha: "a".repeat(40), ref: "peer", repo: { full_name: "ourostack/desk" } } }
  const fixture = overlapFixture({ files: ["evals/fixture.json"], pages: [[first, { ...first, number: 13 }]] })
  const lines = overlapAdvice(fixture.entries, fixture.root, (command, args, opts) =>
    args[1] === "repos/ourostack/desk/pulls/13" ? { status: null, error: { code: "ETIMEDOUT" } } : fixture.run(command, args, opts))
  assert.match(lines[0], /#12 shares 1 suite: fixture/u)
  assert.match(lines[1], /advisory only.*lands second/u)
  assert.match(lines[2], /unavailable: a GitHub read timed out.*Other overlaps may remain unread/u)
  assert.doesNotMatch(lines.join("\n"), /no selected suites overlap/u)
})

test("the real changed preview emits overlap, none or unavailable with exit zero, while a named preview stays offline", t => {
  const { root, suite } = pluginFixture(t)
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git("init", "--quiet")
  git("remote", "add", "origin", "https://github.com/ourostack/desk.git")
  git("add", ".")
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m", "Fixture")
  git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"))
  writeFileSync(path.join(root, suite.sources[0]), "changed\n")
  const preload = path.join(root, "github.cjs")
  writeFileSync(preload, `
const cp = require("node:child_process"), original = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (command !== "gh") return original(command, args, options);
  if (process.env.OVERLAP_MODE === "unavailable") return { status: 1 };
  const pull = { number: 12, state: "open", head: { sha: "a".repeat(40), ref: "peer", repo: { full_name: "ourostack/desk" } } };
  const response = args[1].includes("?state=open") ? [[pull]] : args[1].includes("/files?")
    ? [[{ filename: process.env.OVERLAP_MODE === "none" ? "unrelated.txt" : ${JSON.stringify(suite.sources[0])} }]]
    : { ...pull, changed_files: 1 };
  return { status: 0, stdout: JSON.stringify(response) };
};`)
  for (const [mode, match] of [["overlap", /#12 changes sources for 1 suite/u], ["none", /no selected suites overlap/u], ["unavailable", /Eval overlap unavailable/u]]) {
    const result = spawnSync(process.execPath, ["--require", preload, cli, "run", "--changed", "--dry-run"], {
      cwd: root, encoding: "utf8", timeout: 10000, env: { ...process.env, OVERLAP_MODE: mode },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /fixture: 1 case/u)
    assert.match(result.stdout, match)
  }
  const named = spawnSync(process.execPath, ["--require", preload, cli, "run", "fixture", "--dry-run"], {
    cwd: root, encoding: "utf8", timeout: 10000, env: { ...process.env, OVERLAP_MODE: "unavailable" },
  })
  assert.equal(named.status, 0, named.stderr)
  assert.doesNotMatch(named.stdout, /Eval overlap/u)
})

function pluginFixture(t) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "eval-plugins-"))
  t.after(() => removeTreeSync(root))
  const world = "evals/worlds/fixture/read"
  mkdirSync(path.join(root, world), { recursive: true })
  writeFileSync(path.join(root, world, "person"), "reader\n")
  const suite = {
    schemaVersion: 1, id: "fixture", description: "Read a card.", sources: [`${world}/person`],
    requirements: [{ id: "read", description: "Read the card." }],
    cases: [{
      id: "read", description: "Read.", prompt: "Read the card.", world,
      checks: ["must", "must_not"].map(polarity => ({
        id: polarity, polarity, covers: ["read"], evidenceType: "response", description: "No fault in the reply.",
      })),
    }],
  }
  const save = (pluginsRoot = root) => {
    suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root, null, pluginsRoot)
    writeFileSync(path.join(root, "evals/fixture.json"), JSON.stringify(suite))
  }
  const keep = path.join(root, "kept")
  const called = path.join(root, "harness-called")
  writeFileSync(path.join(root, "tripwire.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(called)}, "called")`)
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, "run", "fixture", "--isolated", "--harness", "tripwire.cjs", "--keep", keep, ...args], {
      cwd: root, encoding: "utf8", timeout: 10000,
    })
    assert.ifError(result.error)
    assert.equal(existsSync(called), false, "not even the harness version probe may run")
    assert.equal(existsSync(keep), false, "no run marker or retained output may be written")
    return result
  }
  save()
  return { root, suite, save, run }
}

test("world-only suites preview no plugins and refuse an explicit plugins root before starting a model", t => {
  const { root, run } = pluginFixture(t)
  const plain = run("--dry-run")
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /fixture: 1 case; plugins: none/u)
  for (const flags of [["--dry-run"], [], ["--one-attempt"]]) {
    const refused = run("--plugins-root", root, ...flags)
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, /no plugin would load for suite\(s\): fixture/u)
    assert.match(refused.stderr, /Add a file from the plugin under test.*`sources`/u)
    assert.match(refused.stderr, /reviewedSourceFingerprint.*--dry-run/u)
    assert.doesNotMatch(refused.stdout, /fixture: 1 case/u)
  }
})

test("a plugin source without its manifest still refuses to spend a round", t => {
  const { root, suite, save, run } = pluginFixture(t)
  const source = "plugins/missing/README.md"
  mkdirSync(path.dirname(path.join(root, source)), { recursive: true })
  writeFileSync(path.join(root, source), "Plugin without a manifest.\n")
  suite.sources.push(source)
  save()
  const refused = run("--plugins-root", root, "--dry-run")
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /no plugin would load.*fixture.*plugin\.json/u)
})

test("the preview lists sorted, deduplicated plugins from each selected version's root", t => {
  const { root, suite, save, run } = pluginFixture(t)
  suite.sources.push("plugins/b/README.md", "plugins/a/README.md", "plugins/b/plugin.json")
  for (const version of ["first", "second"]) {
    const pluginsRoot = path.join(root, version)
    for (const name of ["b", "a"]) {
      const directory = path.join(pluginsRoot, "plugins", name)
      mkdirSync(directory, { recursive: true })
      writeFileSync(path.join(directory, "plugin.json"), JSON.stringify({ name }))
      writeFileSync(path.join(directory, "README.md"), `${version} wording\n`)
    }
    save(pluginsRoot)
    const preview = run("--plugins-root", pluginsRoot, "--dry-run")
    assert.equal(preview.status, 0, preview.stderr)
    assert.match(preview.stdout, /fixture: 1 case; plugins: plugins\/a, plugins\/b\n/u)
    assert.doesNotMatch(preview.stdout, /review changed sources/u)
  }
})

// --- (a) the skill-description guard ---

test("skillDescription reads a plain, quoted or block description and reports an absent or empty one as null", () => {
  assert.equal(skillDescription("---\nname: a\ndescription: Use when draining issues.\n---\nbody"), "Use when draining issues.")
  assert.equal(skillDescription(`---\nname: a\ndescription: "quoted value"\n---\n`), "quoted value")
  assert.equal(skillDescription("---\nname: a\ndescription: 'single quoted'\n---\n"), "single quoted")
  assert.equal(skillDescription("---\nname: a\ndescription: >\n  folded line one\n  folded line two\n---\n"), "folded line one folded line two")
  assert.equal(skillDescription("---\nname: a\ndescription: >\n  folded line one\n  folded line two\nother: x\n---\n"), "folded line one folded line two", "a block scalar ends at the next unindented key")
  assert.equal(skillDescription("---\nname: a\ndescription:\n---\n"), null, "an empty description is not usable")
  assert.equal(skillDescription('---\nname: a\ndescription: ""\n---\n'), null, "an empty quoted description is not usable")
  assert.equal(skillDescription("---\nname: a\n---\n"), null, "no description key")
  assert.equal(skillDescription("# just a heading\n\nno front matter\n"), null)
})

function plantSkill(dir, rel, description) {
  const file = path.join(dir, rel)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `---\nname: s\n${description === null ? "" : `description: ${description}\n`}---\n\n# A skill\n`)
}

test("skillDescriptionProblems names only the SKILL.md sources whose description is missing or empty", () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "skilldesc-"))
  try {
    const good = "plugins/desk/skills/good/SKILL.md"
    const bad = "plugins/desk/skills/bad/SKILL.md"
    const empty = "plugins/desk/skills/empty/SKILL.md"
    const ghost = "plugins/desk/skills/ghost/SKILL.md" // a SKILL.md source that was never planted on disk
    plantSkill(root, good, "Use when the job matches.")
    plantSkill(root, bad, null)
    plantSkill(root, empty, '""')
    mkdirSync(path.join(root, "evals"), { recursive: true })
    writeFileSync(path.join(root, "evals/suite.json"), "{}")
    const suite = { id: "fixture", sources: [good, bad, empty, ghost, "evals/suite.json"] }
    // The unreadable source is skipped, not reported: fingerprinting already fails on a source that cannot be read.
    assert.deepEqual(skillDescriptionProblems(suite, root, root), [bad, empty])
    // Every skill with a usable description is clean.
    assert.deepEqual(skillDescriptionProblems({ id: "fixture", sources: [good] }, root, root), [])
  } finally {
    removeTreeSync(root)
  }
})

test("skillDescriptionProblems resolves a plugin skill under the plugins root, not the suite root", () => {
  const suiteRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "skilldesc-suite-"))
  const pluginsRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "skilldesc-plugins-"))
  try {
    const rel = "plugins/desk/skills/wording/SKILL.md"
    // The wording under test lives in the plugins root with an empty description; the suite root's copy is fine and must be ignored.
    plantSkill(pluginsRoot, rel, null)
    plantSkill(suiteRoot, rel, "A fine description in the wrong tree.")
    // A SKILL.md source that is not under plugins/ resolves in the suite root, not the plugins root.
    const local = "skills/standalone/SKILL.md"
    plantSkill(suiteRoot, local, null)
    plantSkill(pluginsRoot, local, "A fine description in the plugins tree, which must be ignored.")
    assert.deepEqual(skillDescriptionProblems({ id: "fixture", sources: [rel, local] }, pluginsRoot, suiteRoot), [rel, local])
  } finally {
    removeTreeSync(suiteRoot)
    removeTreeSync(pluginsRoot)
  }
})

// --- (e) each process's own wall time ---

test("runProcess reports the process's own wall time as a non-negative number of milliseconds", async () => {
  const result = await runProcess([process.execPath], ["-e", "setTimeout(() => {}, 60)"], { cwd: process.cwd(), timeoutSeconds: 30, env: process.env })
  assert.equal(result.code, 0)
  assert.equal(typeof result.durationMs, "number")
  assert.ok(Number.isFinite(result.durationMs) && result.durationMs >= 0, `durationMs should be a finite non-negative number, got ${result.durationMs}`)
  assert.ok(result.durationMs >= 50, `a ~60ms process should measure at least ~50ms, got ${result.durationMs}`)
})
