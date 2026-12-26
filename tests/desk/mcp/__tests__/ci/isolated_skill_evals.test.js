import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const { load } = require("js-yaml")
const root = fileURLToPath(new URL("../../../../..", import.meta.url))
const { sourceFingerprint } = require(path.join(root, "scripts/skill-evals.cjs"))
const { parseOptions } = require(path.join(root, "scripts/skill-evals-run.cjs"))
const workflow = load(readFileSync(path.join(root, ".github/workflows/isolated-skill-evals.yml"), "utf8"))
const job = workflow.jobs.run
const step = job.steps.find(({ name }) => name === "Run the suites under --isolated")
const file = "evals/comparison.json"
const skill = "plugins/p/skills/read/SKILL.md"
const choices = ["main", "candidate"]

test("hosted comparisons are marked Partial: and run from main", () => {
  assert.equal(workflow["run-name"], "${{ (inputs.suites_from == 'candidate' || inputs.plugins_from == 'candidate') && 'Partial: ' || '' }}${{ github.workflow }}")
  assert.equal(job.if, "github.ref == 'refs/heads/main'")
  const [runner, wording] = job.steps.filter(({ uses }) => uses?.startsWith("actions/checkout@"))
  assert.equal(runner.with.ref, undefined)
  assert.equal(wording.with.ref, "${{ inputs.ref }}")
  assert.equal(wording.with.path, "wording-under-test")
  assert.equal(step.env.SUITES_FROM, "${{ inputs.suites_from }}")
  assert.equal(step.env.PLUGINS_FROM, "${{ inputs.plugins_from }}")
})

function runArguments(t, { main, candidate }, suites, plugins) {
  // Windows may have no Bash or only the WSL launcher. Still exercise the real CLI and both source roots there.
  if (process.platform === "win32") {
    t.diagnostic("Testing the CLI directly on Windows; the hosted shell runs on macOS.")
    const args = [file, "--isolated"]
    if (suites === "candidate") args.push("--input-root", candidate)
    if (plugins === "candidate") args.push("--plugins-root", candidate)
    return args
  }

  // Run the shipped shell, capturing both invocations instead of starting models or verifying real receipts.
  const capture = `node() { command node -e 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))' "$@"; }`
  const result = spawnSync("bash", ["-c", `${capture}\n${step.run}`], {
    cwd: main, encoding: "utf8", timeout: 10000,
    env: {
      PATH: process.env.PATH, HOME: main, RUNNER_TEMP: main, COPILOT_GITHUB_TOKEN: "synthetic",
      REF: "example", SUITES: file, SUITES_FROM: suites, PLUGINS_FROM: plugins,
      SUBJECT_MODEL: "subject", JUDGE_MODEL: "judge", REASONING_EFFORT: "medium",
      CONCURRENCY: "1", ROUNDS: "1", CASE_TIMEOUT: "10", SUITE_TIMEOUT: "30",
      ALLOW_STALE: String(workflow.on.workflow_dispatch.inputs.allow_stale_sources.default), VERIFY_RECEIPTS: "true",
    },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const calls = result.stdout.split("\n").filter(line => line.startsWith("[")).map(line => JSON.parse(line))
  assert.equal(calls.length, 2, result.stdout)
  const [run, verify] = calls
  assert.deepEqual(run.slice(0, 4), [main, "scripts/skill-evals.cjs", "run", file])
  assert.deepEqual(verify, [main, "scripts/skill-evals.cjs", "verify", file])
  return run.slice(3)
}

function plantSources(dir, suites, plugins) {
  for (const tree of choices) {
    const world = path.join(dir, "evals/worlds", tree, "read")
    mkdirSync(world, { recursive: true })
    writeFileSync(path.join(world, "person"), `${suites}\n`)
  }
  mkdirSync(path.dirname(path.join(dir, skill)), { recursive: true })
  writeFileSync(path.join(dir, "plugins/p/plugin.json"), JSON.stringify({ name: "p" }))
  writeFileSync(path.join(dir, skill), `${plugins} wording\n`)
}

for (const suites of choices) for (const plugins of choices) {
  test(`hosted evals: ${suites} suites and worlds, ${plugins} wording and fingerprint`, t => {
    const main = mkdtempSync(path.join(realpathSync(tmpdir()), "hosted evals-"))
    t.after(() => removeTreeSync(main))
    const trees = { main, candidate: path.join(main, "wording-under-test") }
    // A single tree with the expected bytes gives an independent reference for the two-checkout fingerprint.
    const expected = path.join(main, "expected")
    plantSources(expected, suites, plugins)
    for (const [tree, dir] of Object.entries(trees)) {
      plantSources(dir, tree, tree)
      const world = `evals/worlds/${tree}/read`
      const sources = [skill, `${world}/person`]
      writeFileSync(path.join(dir, file), JSON.stringify({
        schemaVersion: 1, id: tree, description: "Compare wording.", sources, reviewedSourceFingerprint: sourceFingerprint(sources, expected),
        requirements: [{ id: "read", description: "Read the card." }],
        cases: [{
          id: "read", description: "Read.", prompt: `Read the ${tree} card.`, world,
          checks: ["must", "must_not"].map(polarity => ({
            id: polarity, polarity, covers: ["read"], evidenceType: "response", description: "Check the reply.",
          })),
        }],
      }))
    }

    const args = runArguments(t, trees, suites, plugins)
    const options = parseOptions(args, { fail: assert.fail, validateReasoningEffort() {} })
    assert.equal(options.isolated, true)
    assert.equal(options.allowStaleSources, false)
    // The title distinguishes candidate runs from main; receipt eligibility distinguishes mixed trees.
    assert.equal(options.noReceipt, suites !== plugins)
    assert.equal(options.inputRoot ?? main, trees[suites])
    assert.equal(options.pluginsRoot ?? main, trees[plugins])

    const preview = () => spawnSync(process.execPath, [path.join(root, "scripts/skill-evals.cjs"), "run", ...args, "--dry-run"], {
      cwd: main, encoding: "utf8", timeout: 10000, env: { HOME: main },
    })
    const result = preview()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim().split("\n").at(-1), `${suites}: 1 case`, "dry run must not flag the selected sources as changed")
    const missingFile = path.join(main, "missing")
    const suite = path.join(trees[suites], file)
    renameSync(suite, missingFile)
    const absent = preview()
    assert.equal(absent.status, 1, "must not borrow the suite from the other checkout")
    assert.match(absent.stderr, suites === "main" ? /no eval suites found/u : /ENOENT.*comparison\.json/u)
    renameSync(missingFile, suite)
    for (const [dir, source] of [[trees[plugins], skill], [trees[suites], `evals/worlds/${suites}/read/person`]]) {
      const target = path.join(dir, source)
      renameSync(target, missingFile)
      const missing = preview()
      assert.equal(missing.status, 1, `must not borrow ${source} from the other checkout`)
      assert.equal(missing.stderr.trim(), `skill-evals: missing source: ${source}`)
      renameSync(missingFile, target)
    }
    writeFileSync(path.join(trees[plugins], skill), "changed after review\n")
    const stale = preview()
    assert.equal(stale.status, 0, stale.stderr)
    assert.match(stale.stdout, /review changed sources before running/u)
  })
}
