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
const previewJob = workflow.jobs.preview
const step = job.steps.find(({ name }) => name === "Run the suites under --isolated")
const file = "evals/comparison.json"
const skill = "plugins/p/skills/read/SKILL.md"
const choices = ["main", "candidate"]
const api = { fail: assert.fail, validateReasoningEffort() {} }

test("hosted comparisons are marked Partial: and run from main, and the title names the ref and suites", () => {
  // The Partial: prefix (that the main-health gate reads) stays at the front; the ref and suites follow the workflow name, so a glance at
  // the runs list says whose run it is without opening it.
  assert.equal(workflow["run-name"], "${{ (inputs.suites_from == 'candidate' || inputs.plugins_from == 'candidate') && 'Partial: ' || '' }}${{ github.workflow }} — ${{ inputs.ref }} (${{ inputs.suites }})")
  assert.match(workflow["run-name"], /^\$\{\{ \(inputs\.suites_from == 'candidate' \|\| inputs\.plugins_from == 'candidate'\) && 'Partial: ' \|\| '' \}\}/u)
  assert.ok(workflow["run-name"].includes("${{ inputs.ref }}") && workflow["run-name"].includes("${{ inputs.suites }}"))
  assert.equal(job.if, "github.ref == 'refs/heads/main'")
  const [runner, wording] = job.steps.filter(({ uses }) => uses?.startsWith("actions/checkout@"))
  assert.equal(runner.with.ref, undefined)
  // The wording is the commit the preview checked, so a push to the branch in between can't change what runs.
  assert.equal(wording.with.ref, "${{ needs.preview.outputs.commit }}")
  assert.equal(previewJob.outputs.commit, "${{ steps.wording.outputs.commit }}")
  assert.equal(previewJob.steps.find(({ id }) => id === "wording").with.ref, "${{ steps.resolveref.outputs.ref }}")
  assert.equal(wording.with.path, "wording-under-test")
  assert.equal(step.env.SUITES_FROM, "${{ inputs.suites_from }}")
  assert.equal(step.env.PLUGINS_FROM, "${{ inputs.plugins_from }}")
})

test("print_replies is an opt-in that wires --print-replies into the run", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.print_replies.default, false)
  assert.equal(workflow.on.workflow_dispatch.inputs.print_replies.type, "boolean")
  assert.equal(step.env.PRINT_REPLIES, "${{ inputs.print_replies }}")
  assert.match(step.run, /\[ "\$PRINT_REPLIES" = "true" \] && opts\+=\(--print-replies\)/u)
  // Off by default, the flag is never added — a plain run keeps replies out of the public log.
  assert.equal(parseOptions([file, "--print-replies"], api).printReplies, true)
  assert.equal(parseOptions([file], api).printReplies, false)
})

test("a short commit SHA is expanded to its full SHA before the wording checkout", () => {
  // actions/checkout can't resolve a short SHA, so the wording checkout uses the resolved ref, and the resolve step takes the
  // raw input through an env var (never interpolated into the script) and expands it with scripts/eval-ref.cjs.
  const resolve = previewJob.steps.find(({ id }) => id === "resolveref")
  assert.ok(resolve, "a resolve-ref step exists")
  assert.equal(resolve.env.REF, "${{ inputs.ref }}")
  assert.match(resolve.run, /node scripts\/eval-ref\.cjs "\$REF"/u)
  assert.match(resolve.run, /GITHUB_OUTPUT/u)
  // Node is set up before the resolve step, since the step runs it.
  const names = previewJob.steps.map(({ name }) => name)
  assert.ok(names.indexOf("Set up Node") < names.indexOf("Resolve the ref (a short commit SHA becomes its full SHA)"), "Node is set up before the resolve step")
})

test("the cases input is declared optional and wired into the run step's env", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.cases.required, false)
  assert.equal(workflow.on.workflow_dispatch.inputs.cases.default, "")
  assert.equal(step.env.CASES, "${{ inputs.cases }}")
})

function runArguments(t, { main, candidate }, suites, plugins) {
  const sameCommit = suites === plugins
  const root = suites === "main" ? main : candidate
  const receipt = path.join(root, "evals/receipts/comparison.json")

  // Windows may have no Bash or only the WSL launcher. Still exercise the real CLI and both source roots there.
  if (process.platform === "win32") {
    t.diagnostic("Testing the CLI directly on Windows; the hosted shell runs on macOS.")
    const args = [file, "--isolated"]
    if (suites === "candidate") args.push("--input-root", candidate)
    if (plugins === "candidate") args.push("--plugins-root", candidate)
    return args
  }

  // Run the shipped shell, capturing each invocation instead of starting models or verifying real receipts. A same-commit run writes a
  // receipt (noReceipt is false), so plant one on the `run` call for the find/verify step to pick up; a mixed run writes none.
  const plant = sameCommit ? `mkdir -p "${path.dirname(receipt)}"; printf '{}' > "${receipt}"` : "true"
  const capture = `node() { if [ "\${2:-}" = run ]; then ${plant}; fi; command node -e 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))' "$@"; }`
  const result = spawnSync("bash", ["-c", `${capture}\n${step.run}`], {
    cwd: main, encoding: "utf8", timeout: 10000,
    env: {
      PATH: process.env.PATH, HOME: main, RUNNER_TEMP: main, COPILOT_GITHUB_TOKEN: "synthetic",
      REF: "example", SUITES: file, SUITES_FROM: suites, PLUGINS_FROM: plugins,
      SUBJECT_MODEL: "subject", JUDGE_MODEL: "judge", REASONING_EFFORT: "medium",
      CONCURRENCY: "1", ROUNDS: "1", CASE_TIMEOUT: "10", SUITE_TIMEOUT: "30",
      ALLOW_STALE: String(workflow.on.workflow_dispatch.inputs.allow_stale_sources.default), VERIFY_RECEIPTS: "true",
      PRINT_REPLIES: String(workflow.on.workflow_dispatch.inputs.print_replies.default),
    },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const calls = result.stdout.split("\n").filter(line => line.startsWith("[")).map(line => JSON.parse(line))
  const [run, verify] = calls
  assert.deepEqual(run.slice(0, 4), [main, "scripts/skill-evals.cjs", "run", file])
  if (sameCommit) {
    // The receipt is verified with the receipt file (never the suite file) and the checkout root it was written for.
    assert.equal(calls.length, 2, result.stdout)
    assert.deepEqual(verify, [main, "scripts/skill-evals.cjs", "verify", receipt, root])
  } else {
    // A comparison writes no receipt, so there is nothing to verify and the suite file is never passed to verify.
    assert.equal(calls.length, 1, result.stdout)
  }
  return run.slice(3)
}

// Run the shipped shell with a custom node stub and settings, for the receipt-gating behaviors (not the model runs).
function stepResult(main, { stub, env = {} }) {
  const result = spawnSync("bash", ["-c", `${stub}\n${step.run}`], {
    cwd: main, encoding: "utf8", timeout: 10000,
    env: {
      PATH: process.env.PATH, HOME: main, RUNNER_TEMP: main, COPILOT_GITHUB_TOKEN: "synthetic",
      REF: "example", SUITES: file, SUITES_FROM: "main", PLUGINS_FROM: "main",
      SUBJECT_MODEL: "subject", JUDGE_MODEL: "judge", REASONING_EFFORT: "medium",
      CONCURRENCY: "1", ROUNDS: "1", CASE_TIMEOUT: "10", SUITE_TIMEOUT: "30",
      ALLOW_STALE: "false", VERIFY_RECEIPTS: "true", PRINT_REPLIES: "false", ...env,
    },
  })
  assert.ifError(result.error)
  return result
}

const skipOffShell = { skip: process.platform === "win32" ? "the shipped shell runs on macOS/Linux" : false }

test("verify_receipts reds the job when a receipt fails to verify", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-bad-"))
  try {
    const receipt = path.join(main, "evals/receipts/comparison.json")
    const stub = `node() { if [ "\${2:-}" = run ]; then mkdir -p "${path.dirname(receipt)}"; printf '{}' > "${receipt}"; fi; if [ "\${2:-}" = verify ]; then return 1; fi; command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub })
    assert.equal(result.status, 1, `a failing verify must red the job:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /did not verify/u)
  } finally {
    removeTreeSync(main)
  }
})

test("verify_receipts reds a passing same-commit run that writes no receipt", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-missing-"))
  try {
    const stub = `node() { command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub })
    assert.equal(result.status, 1, `a passing run that certifies nothing must red:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /[Nn]o receipt was written/u)
  } finally {
    removeTreeSync(main)
  }
})

test("verify_receipts stays green for a comparison run that writes no receipt", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-mixed-"))
  try {
    const stub = `node() { command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub, env: { PLUGINS_FROM: "candidate" } })
    assert.equal(result.status, 0, `a mixed comparison legitimately writes no receipt:\n${result.stdout}\n${result.stderr}`)
  } finally {
    removeTreeSync(main)
  }
})

test("the cases input passes --case through to the run, and a plain run adds none", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "cases-"))
  try {
    // Echo each node invocation's argv so --case can be seen reaching the run call.
    const stub = `node() { command node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@"; }`
    const runCallFrom = (result) => result.stdout.split("\n").filter((l) => l.startsWith("[")).map((l) => JSON.parse(l)).find((a) => a[1] === "run")
    const chosen = stepResult(main, { stub, env: { CASES: "one,two", VERIFY_RECEIPTS: "false" } })
    assert.equal(chosen.status, 0, chosen.stderr)
    const runCall = runCallFrom(chosen)
    assert.ok(runCall, `a run call was captured:\n${chosen.stdout}`)
    const at = runCall.indexOf("--case")
    assert.ok(at >= 0 && runCall[at + 1] === "one,two", `--case one,two must pass through: ${JSON.stringify(runCall)}`)
    // With no cases, --case is never added — a full suite run is unchanged.
    const plain = stepResult(main, { stub, env: { VERIFY_RECEIPTS: "false" } })
    assert.equal(runCallFrom(plain).includes("--case"), false, `a plain run adds no --case: ${JSON.stringify(runCallFrom(plain))}`)
  } finally {
    removeTreeSync(main)
  }
})

test("verify_receipts does not red a partial (cases) run that legitimately writes no receipt", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "cases-receipt-"))
  try {
    const stub = `node() { command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub, env: { CASES: "one" } })
    assert.equal(result.status, 0, `a partial run writes no receipt by design and must not red:\n${result.stdout}\n${result.stderr}`)
  } finally {
    removeTreeSync(main)
  }
})

for (const [name, env, planted, status, says = ""] of [
  ["a comparison with failed cases ends green with a warning", { PLUGINS_FROM: "candidate" }, true, 0],
  ["a stale-source trial with failed cases ends green with a warning", { ALLOW_STALE: "true" }, true, 0],
  ["a same-commit run with failed cases ends red", {}, true, 1],
  ["a trial where no case ran ends red", { ALLOW_STALE: "true" }, false, 1],
  ["a trial whose case was not judged ends red", { ALLOW_STALE: "true" }, true, 1, "skill-evals: harness error in comparison (not a behavior failure; this case was not judged): the judge process exited 1"],
]) {
  test(name, skipOffShell, () => {
    const main = mkdtempSync(path.join(realpathSync(tmpdir()), "trial-end-"))
    try {
      // A failed case leaves something in the keep folder; a suite that stopped in setup leaves it empty.
      const stub = `node() { k=""; prev=""; for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done; ${planted ? '[ -n "$k" ] && : > "$k/artifact"; ' : ""}echo "${says}" >&2; return 1; }`
      const result = stepResult(main, { stub, env: { VERIFY_RECEIPTS: "false", ROUNDS: "2", ...env } })
      assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`)
      if (status === 0) assert.match(result.stdout, /::warning title=Trial: cases failed::2 suite round/u)
      else assert.doesNotMatch(result.stdout, /::warning title=Trial/u)
      if (says) assert.match(result.stdout, /round 2 — .*: a case was not judged/u)
    } finally {
      removeTreeSync(main)
    }
  })
}

test("a failed suite's receipt is disqualified while a sibling suite that passed every round keeps its commit wording", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-per-suite-"))
  try {
    // One run, two suites: a.json fails a round (plant its receipt and a keep artifact so it's a failed case, not an empty setup stop),
    // b.json passes every round (plant its receipt, exit 0). Each prints, but only a.json is disqualified.
    const stub = `node() { if [ "\${2:-}" = run ]; then base=$(basename "$3"); mkdir -p evals/receipts; printf '{}' > "evals/receipts/$base"; k=""; prev=""; for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done; if [ "$base" = a.json ]; then [ -n "$k" ] && : > "$k/artifact"; return 1; fi; return 0; fi; command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub, env: { SUITES: "evals/a.json evals/b.json" } })
    assert.equal(result.status, 1, `a run with a failed suite must red:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /receipt written this run: evals\/receipts\/a\.json — a round of this suite failed, so this receipt does not qualify — do not commit it/u)
    assert.match(result.stdout, /receipt written this run: evals\/receipts\/b\.json — commit it to the run's branch/u)
  } finally {
    removeTreeSync(main)
  }
})

test("a suite named by id, not file, still has its failed round's receipt disqualified", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-by-id-"))
  try {
    // SUITES are given by id ("a b"), the way a dispatch may name them. The runner still writes each
    // receipt at evals/receipts/<id>.json, so the note loop must match the recorded failure by id too.
    const stub = `node() { if [ "\${2:-}" = run ]; then base=$(basename "$3" .json); mkdir -p evals/receipts; printf '{}' > "evals/receipts/$base.json"; k=""; prev=""; for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done; if [ "$base" = a ]; then [ -n "$k" ] && : > "$k/artifact"; return 1; fi; return 0; fi; command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub, env: { SUITES: "a b" } })
    assert.equal(result.status, 1, `a run with a failed suite must red:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /receipt written this run: evals\/receipts\/a\.json — a round of this suite failed, so this receipt does not qualify — do not commit it/u)
    assert.match(result.stdout, /receipt written this run: evals\/receipts\/b\.json — commit it to the run's branch/u)
  } finally {
    removeTreeSync(main)
  }
})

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

const previewStep = previewJob.steps.find(({ name }) => name === "Preview every suite")

test("a Linux preview without the login has to pass before the run asks for a Mac", () => {
  assert.equal(previewJob["runs-on"], "ubuntu-latest")
  assert.equal(job.needs, "preview")
  assert.equal(previewJob.if, job.if)
  assert.equal(previewJob.environment, undefined)
  assert.doesNotMatch(JSON.stringify(previewJob), /secrets\./u)
  // Both steps read every shared input from the same place.
  for (const [name, value] of Object.entries(previewStep.env)) assert.equal(value, step.env[name], name)
})

function previewResult(main, { stub = "", ...env }) {
  const result = spawnSync("bash", ["-e", "-c", `${stub}\n${previewStep.run}`], {
    cwd: main, encoding: "utf8", timeout: 20000,
    env: {
      PATH: process.env.PATH, HOME: main, SUITES: file, CASES: "", SUITES_FROM: "main", PLUGINS_FROM: "main",
      SUBJECT_MODEL: "subject", JUDGE_MODEL: "judge", REASONING_EFFORT: "medium",
      CONCURRENCY: "1", CASE_TIMEOUT: "10", SUITE_TIMEOUT: "30", ...env,
    },
  })
  assert.ifError(result.error)
  return result
}

test("the preview gives each suite the run's own arguments plus --dry-run", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "preview-arguments-"))
  try {
    const stub = `node() { command node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@"; }`
    const calls = ({ stdout }) => stdout.split("\n").filter((line) => line.startsWith("[")).map((line) => JSON.parse(line)).filter((call) => call[1] === "run")
    const env = { SUITES: "evals/a.json evals/b.json", SUITES_FROM: "candidate", PLUGINS_FROM: "candidate", CASES: "one,two" }
    const previews = calls(previewResult(main, { stub, ...env }))
    const runs = calls(stepResult(main, { stub, env: { ...env, VERIFY_RECEIPTS: "false" } }))
    const withoutKeep = (call) => { const at = call.indexOf("--keep"); return at < 0 ? call : call.toSpliced(at, 2) }
    assert.equal(previews.length, 2)
    assert.deepEqual(previews, runs.map((call) => [...withoutKeep(call), "--dry-run"]))
  } finally {
    removeTreeSync(main)
  }
})

test("the preview stops on a case its suite doesn't have, after checking every suite", skipOffShell, () => {
  const missing = previewResult(root, { SUITES: "asked-to-stop issue-drain-intake", CASES: "no-such-case" })
  assert.equal(missing.status, 1, missing.stdout)
  assert.match(missing.stderr, /asked-to-stop has no case no-such-case; choose from /u)
  assert.match(missing.stderr, /issue-drain-intake has no case no-such-case; choose from /u)
  assert.match(missing.stdout, /::error title=Suite can't start::asked-to-stop can't start/u)
  const present = previewResult(root, { SUITES: "asked-to-stop" })
  assert.equal(present.status, 0, present.stderr)
  assert.match(present.stdout, /asked-to-stop: \d+ cases/u)
})
