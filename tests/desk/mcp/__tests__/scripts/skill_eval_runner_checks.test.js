import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const { skillDescription, skillDescriptionProblems, runProcess } = require("../../../../../scripts/skill-evals-run.cjs")
const { sourceFingerprint } = require("../../../../../scripts/skill-evals.cjs")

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
        { id: "no", polarity: "must_not", evidenceType: "response", covers: ["r"], description: "Forbidden." },
      ] }],
    }
    const suiteFile = path.join(inputRoot, "evals", "different-name.json")
    writeFileSync(suiteFile, JSON.stringify(suite))
    writeFileSync(path.join(inputRoot, "evals", "slash-id.json"), JSON.stringify({ ...suite, id: "group/task" }))
    writeFileSync(path.join(inputRoot, "evals", "suffix-id.json"), JSON.stringify({ ...suite, id: "another.json" }))
    const cli = require.resolve("../../../../../scripts/skill-evals.cjs")
    const preview = (target) => spawnSync(process.execPath, [cli, "run", target, "--input-root", inputRoot, "--plugins-root", pluginsRoot, "--dry-run"], { encoding: "utf8" })
    for (const target of ["task-pause", "evals/different-name.json", suiteFile]) {
      const result = preview(target)
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Dry run: no models started; no files written\./u)
      assert.match(result.stdout, /task-pause: 1 case/u)
    }
    for (const id of ["group/task", "another.json"]) {
      const result = preview(id)
      assert.equal(result.status, 0, result.stderr)
      assert.ok(result.stdout.includes(`${id}: 1 case`), result.stdout)
    }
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

    writeFileSync(path.join(inputRoot, "bare-suite"), JSON.stringify(suite))
    writeFileSync(path.join(inputRoot, "evals", "unrelated.json"), "{")
    const bareFile = preview("bare-suite")
    assert.equal(bareFile.status, 0, bareFile.stderr)
    assert.match(bareFile.stdout, /task-pause: 1 case/u)

    writeFileSync(path.join(inputRoot, "private-source.txt"), "Private fixture.\n")
    const privateSuite = {
      ...suite, id: "private-trial", sources: ["private-source.txt"],
      reviewedSourceFingerprint: sourceFingerprint(["private-source.txt"], inputRoot),
    }
    writeFileSync(path.join(inputRoot, "private-suite.json"), JSON.stringify(privateSuite))
    const privatePreview = spawnSync(process.execPath, [cli, "run", "private-suite.json", "--input-root", inputRoot, "--dry-run"], { encoding: "utf8" })
    assert.equal(privatePreview.status, 0, privatePreview.stderr)
    assert.match(privatePreview.stdout, /private-trial: 1 case/u)
  } finally {
    removeTreeSync(inputRoot)
    removeTreeSync(pluginsRoot)
  }
})

const cli = fileURLToPath(new URL("../../../../../scripts/skill-evals.cjs", import.meta.url))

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
        id: polarity, polarity, covers: ["read"], evidenceType: "response", description: "Check the reply.",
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
