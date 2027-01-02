import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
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

test("hosted comparisons and chosen-case runs are marked Partial: and run from main, and the title names the ref, models, effort and suites", () => {
  // The Partial: prefix (that the main-health gate reads) stays at the front, and a run of chosen cases writes no receipt, so it is
  // marked too: a dispatch naming a case main doesn't have yet must not turn main red; the ref, subject, judge, effort and suites follow the workflow
  // name, so the runs list shows whose run it is and a run on the wrong model is noticed without opening it (ourostack/desk#4050).
  assert.equal(workflow["run-name"], "${{ (inputs.suites_from == 'candidate' || inputs.plugins_from == 'candidate' || inputs.cases != '' || inputs.runner_commit != '') && 'Partial: ' || '' }}${{ github.workflow }} — ${{ inputs.ref }}${{ inputs.second_ref != '' && format(' and {0}', inputs.second_ref) || '' }}, subject ${{ inputs.subject_model }}, judge ${{ inputs.judge_model }}, ${{ inputs.reasoning_effort }} effort (${{ inputs.suites }})")
  assert.match(workflow["run-name"], /^\$\{\{ \(inputs\.suites_from == 'candidate' \|\| inputs\.plugins_from == 'candidate' \|\| inputs\.cases != '' \|\| inputs\.runner_commit != ''\) && 'Partial: ' \|\| '' \}\}/u)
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
    args.push("--plugins-root", plugins === "candidate" ? candidate : main)
    if (plugins === "main" && suites === "candidate") args.push("--allow-stale-sources")
    return args
  }

  // Run the shipped shell, capturing each invocation instead of starting models or verifying real receipts. A same-commit run writes a
  // receipt (noReceipt is false), so plant one on the `run` call for the find/verify step to pick up; a mixed run writes none.
  const plant = sameCommit ? `mkdir -p "${path.dirname(receipt)}"; printf '{}' > "${receipt}"` : "true"
  const capture = `node() { if [ "\${2:-}" = run ]; then ${plant}; : > "$keep/.judged-pass"; fi; command node -e 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))' "$@"; }`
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
function stepResult(main, { stub, env = {}, timeout = 10000 }) {
  const result = spawnSync("bash", ["-c", `${stub}\n${step.run}`], {
    cwd: main, encoding: "utf8", timeout,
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

test("main's skills with a change's suites always allow changed sources, and no other pairing does by itself", skipOffShell, t => {
  const main = folder(t, "main-side-")
  const allowed = (env) => {
    const stub = `node() { case "$*" in (*--allow-stale-sources*) echo "stale allowed";; esac; : > "$keep/.judged-pass"; }`
    const { status, stdout } = stepResult(main, { stub, env: { VERIFY_RECEIPTS: "false", ...env } })
    assert.equal(status, 0, stdout)
    return stdout.includes("stale allowed")
  }
  assert.equal(allowed({ PLUGINS_FROM: "main", SUITES_FROM: "candidate" }), true)
  assert.equal(allowed({ PLUGINS_FROM: "candidate", SUITES_FROM: "candidate" }), false)
  assert.equal(allowed({ PLUGINS_FROM: "candidate", SUITES_FROM: "main" }), false)
  assert.equal(allowed({ PLUGINS_FROM: "main", SUITES_FROM: "main" }), false)
  // With one try per case the preview refuses changed sources, so it has to make the same exception.
  const stub = `node() { echo "comparison: 1 case; review changed sources before running"; }`
  for (const [PLUGINS_FROM, status] of [["main", 0], ["candidate", 1]]) {
    assert.equal(previewResult(main, { stub, ONE_ATTEMPT: "true", SUITES_FROM: "candidate", PLUGINS_FROM }).status, status)
  }
})

test("verify_receipts reds the job when a receipt fails to verify", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-bad-"))
  try {
    const receipt = path.join(main, "evals/receipts/comparison.json")
    const stub = `node() { if [ "\${2:-}" = run ]; then mkdir -p "${path.dirname(receipt)}"; printf '{}' > "${receipt}"; : > "$keep/.judged-pass"; fi; if [ "\${2:-}" = verify ]; then return 1; fi; command node -e 'process.stdout.write("")' "$@"; }`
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
    const stub = `node() { : > "$keep/.judged-pass"; }`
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
    const stub = `node() { : > "$keep/.judged-pass"; }`
    const result = stepResult(main, { stub, env: { PLUGINS_FROM: "candidate" } })
    assert.equal(result.status, 0, `a mixed comparison legitimately writes no receipt:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /every case's checks passed/u)
  } finally {
    removeTreeSync(main)
  }
})

test("the cases input passes --case through to the run, and a plain run adds none", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "cases-"))
  try {
    // Echo each node invocation's argv so --case can be seen reaching the run call.
    const stub = `node() { : > "$keep/.judged-pass"; command node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@"; }`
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
    const stub = `node() { : > "$keep/.judged-pass"; }`
    const result = stepResult(main, { stub, env: { CASES: "one" } })
    assert.equal(result.status, 0, `a partial run writes no receipt by design and must not red:\n${result.stdout}\n${result.stderr}`)
  } finally {
    removeTreeSync(main)
  }
})

for (const [name, env, artifact, status, says = "", exit = 1] of [
  ["a comparison with failed cases ends green with a warning", { PLUGINS_FROM: "candidate" }, ".judged-failure", 0],
  ["a stale-source trial with failed cases ends green with a warning", { ALLOW_STALE: "true" }, ".judged-failure", 0],
  ["a run on a named runner with failed cases ends green with a warning", { RUNNER_COMMIT: "7".repeat(40) }, ".judged-failure", 0],
  ["a same-commit run with failed cases ends red", {}, ".judged-failure", 1],
  ["a trial where no case ran ends red", { ALLOW_STALE: "true" }, "", 1],
  ["a trial whose case was not judged ends red", { ALLOW_STALE: "true" }, "artifact", 1, "skill-evals: harness error in comparison (not a behavior failure; this case was not judged): the judge process exited 1"],
  ["a timeout beside a judged miss keeps a trial red", { PLUGINS_FROM: "candidate" }, "artifact", 1, "[0:30] UNFINISHED comparison: 0/1 check(s) passed across 1 case(s); 1 more case(s) did not finish\n  FAILED cache.location: wrong fallback\nskill-evals: suite(s) failed: comparison.\ncomparison: case other: the subject process timed out:"],
  ["raw output alone cannot turn a crashed trial green", { ALLOW_STALE: "true" }, "attempt.raw", 1],
  ["a partial verdict and failure text cannot stand in for a complete round", { PLUGINS_FROM: "candidate" }, "one.json", 1, "  FAILED cache.location: wrong fallback\nNo receipt written: a check failed outside the cases knownFailure names."],
  ["an interrupted runner stays red even after marking a judged miss", { ALLOW_STALE: "true" }, ".judged-failure", 1, "", 137],
]) {
  test(name, skipOffShell, () => {
    const main = mkdtempSync(path.join(realpathSync(tmpdir()), "trial-end-"))
    try {
      const stub = `node() {
        k=""; prev=""
        for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done
        [ -d "$k" ] && [ "\${DESK_EVAL_HOSTED_ROUND:-}" = 1 ] || return 2
        ${artifact ? `: > "$k/${artifact}"` : ""}
        echo "${says}" >&2
        return ${exit}
      }`
      const result = stepResult(main, { stub, env: { VERIFY_RECEIPTS: "false", ROUNDS: "2", ...env } })
      assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`)
      if (status === 0) assert.match(result.stdout, /::warning title=Trial: cases failed::2 suite round/u)
      else assert.doesNotMatch(result.stdout, /::warning title=Trial/u)
      if (says.includes("harness error")) assert.match(result.stdout, /round 2 — .*: a case was not judged/u)
      if (says.includes("UNFINISHED")) assert.match(result.stdout, /round 2 — .*: a case did not finish/u)
      if (["attempt.raw", "one.json"].includes(artifact) || exit === 137) assert.match(result.stdout, /round 2 — .*: incomplete result \(runner exit \d+, log exit 0\)/u)
    } finally {
      removeTreeSync(main)
    }
  })
}

test("an unchanged selection is a successful skip, not evidence or a reason to skip the next suite", skipOffShell, t => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "trial-skip-"))
  t.after(() => removeTreeSync(main))
  const stub = `node() { if [ "$3" = --changed ]; then : > "$keep/.no-suites"; else : > "$keep/.judged-pass"; fi; }`
  for (const verify of ["true", "false"]) {
    const skip = stepResult(main, { stub, env: { SUITES: "--changed", VERIFY_RECEIPTS: verify } })
    assert.equal(skip.status, 0, skip.stdout)
    assert.match(skip.stdout, /skipped: no suites changed/u)
    assert.doesNotMatch(skip.stdout, /checks passed|No receipt to verify/u)
  }
  const pair = stepResult(main, { stub, env: { SUITES: `--changed ${file}`, SECOND_REF: "other", VERIFY_RECEIPTS: "false" } })
  assert.equal(pair.status, 0, pair.stdout)
  assert.match(pair.stdout, /version A: 0 of 1, version B: 0 of 1\./u, "a skipped run isn't counted among a version's runs")
  const mixed = stepResult(main, { stub, env: { SUITES: `--changed ${file}` } })
  assert.equal(mixed.status, 1, mixed.stdout)
  assert.match(mixed.stdout, /No receipt to verify/u)
  for (const env of [{ SUITES: " " }, { ROUNDS: "0" }]) {
    const empty = stepResult(main, { stub, env: { VERIFY_RECEIPTS: "false", ...env } })
    assert.equal(empty.status, 1, empty.stdout)
    assert.match(empty.stdout, /No round started/u)
  }
})

test("a zero exit cannot stand in for a judgment, and a lost log never certifies a round", skipOffShell, t => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "trial-no-grade-"))
  t.after(() => removeTreeSync(main))
  for (const stub of [
    `node() { echo "every case's checks passed"; }`,
    `node() { : > "$keep/.no-suites"; }`,
    `node() { : > "$keep/.judged-pass"; }; tee() { cat; return 1; }`,
    `node() { : > "$keep/.judged-failure"; return 1; }; tee() { cat; return 1; }`,
  ]) {
    const result = stepResult(main, { stub, env: { ALLOW_STALE: "true", VERIFY_RECEIPTS: "false" } })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /round 1 — .*: incomplete result/u)
    assert.doesNotMatch(result.stdout, /::warning title=Trial|round 1 — .*: every case's checks passed/u)
  }
})

test("a known failure can finish successfully without claiming every check passed", skipOffShell, t => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "trial-known-"))
  t.after(() => removeTreeSync(main))
  const result = stepResult(main, { stub: `node() { : > "$keep/.known-failure"; }`, env: { VERIFY_RECEIPTS: "false" } })
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, /known failure/u)
  assert.doesNotMatch(result.stdout, /every case's checks passed/u)
})

test("a second invocation of the same suite cannot reuse an earlier failure marker", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "trial-repeat-"))
  try {
    const stub = `node() {
      k=""; prev=""
      for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done
      [ -d "$k" ] || return 2
      if [ ! -f first ]; then : > first; : > "$k/.judged-failure"; else : > "$k/attempt.raw"; fi
      return 1
    }`
    const result = stepResult(main, { stub, env: { SUITES: `${file} ${file}`, ALLOW_STALE: "true", VERIFY_RECEIPTS: "false" } })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /one or more cases failed[\s\S]+incomplete result/u)
    assert.doesNotMatch(result.stdout, /::warning title=Trial/u)
  } finally {
    removeTreeSync(main)
  }
})

test("a failed suite's receipt is disqualified while a sibling suite that passed every round keeps its commit wording", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-per-suite-"))
  try {
    // One run, two suites: a.json fails a round (plant its receipt and a keep artifact so it's a failed case, not an empty setup stop),
    // b.json passes every round (plant its receipt, exit 0). Each prints, but only a.json is disqualified.
    const stub = `node() { if [ "\${2:-}" = run ]; then base=$(basename "$3"); mkdir -p evals/receipts; printf '{}' > "evals/receipts/$base"; k=""; prev=""; for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done; if [ "$base" = a.json ]; then [ -n "$k" ] && : > "$k/artifact"; return 1; fi; : > "$k/.judged-pass"; return 0; fi; command node -e 'process.stdout.write("")' "$@"; }`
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
    const stub = `node() { if [ "\${2:-}" = run ]; then base=$(basename "$3" .json); mkdir -p evals/receipts; printf '{}' > "evals/receipts/$base.json"; k=""; prev=""; for a in "$@"; do [ "$prev" = --keep ] && k="$a"; prev="$a"; done; if [ "$base" = a ]; then [ -n "$k" ] && : > "$k/artifact"; return 1; fi; : > "$k/.judged-pass"; return 0; fi; command node -e 'process.stdout.write("")' "$@"; }`
    const result = stepResult(main, { stub, env: { SUITES: "a b" } })
    assert.equal(result.status, 1, `a run with a failed suite must red:\n${result.stdout}\n${result.stderr}`)
    assert.match(result.stdout, /receipt written this run: evals\/receipts\/a\.json — a round of this suite failed, so this receipt does not qualify — do not commit it/u)
    assert.match(result.stdout, /receipt written this run: evals\/receipts\/b\.json — commit it to the run's branch/u)
  } finally {
    removeTreeSync(main)
  }
})

test("one whole round with an unlisted miss hands its receipt over with the run's link, and stays red", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "receipt-kept-"))
  try {
    // The runner's side of it: a miss nobody had listed is named in the receipt, beside the link it was given.
    const stub = `node() {
      if [ "\${2:-}" = verify ]; then echo "VERIFIED $3"; return 0; fi
      mkdir -p evals/receipts
      printf '{\\n  "run": {\\n    "url": "%s",\\n    "unlistedMisses": [\\n      "one"\\n    ]\\n  }\\n}\\n' "$DESK_EVAL_RUN_URL" > "evals/receipts/$(basename "$3")"
      : > "$keep/.judged-failure"
      return 1
    }`
    const hosted = { GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "ourostack/desk", GITHUB_RUN_ID: "900", GITHUB_RUN_ATTEMPT: "2" }
    const kept = stepResult(main, { stub, env: hosted })
    assert.equal(kept.status, 1, kept.stdout)
    assert.match(kept.stdout, /receipt written this run: evals\/receipts\/comparison\.json — it doesn't qualify yet — keep it: once each case in unlistedMisses is measured and listed/u)
    assert.match(kept.stdout, /"url": "https:\/\/github\.com\/ourostack\/desk\/actions\/runs\/900\/attempts\/2"/u)
    assert.doesNotMatch(kept.stdout, /VERIFIED|did not verify|do not commit it/u)
    // The runner keeps no miss without a link, and only a run that tries each suite once gives it one.
    for (const [env, link] of [[{ ROUNDS: "2" }, ""], [{ SUITES: `${file} comparison` }, ""], [{ SUITES: `${file} other` }, "https://github.com/ourostack/desk/actions/runs/900/attempts/2"]]) {
      const several = stepResult(main, { stub, env: { ...hosted, ...env } })
      assert.equal(several.status, 1, several.stdout)
      assert.ok(several.stdout.includes(`"url": "${link}"`), several.stdout)
    }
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
  writeFileSync(path.join(dir, skill), `---\nname: read\ndescription: Read a card.\n---\n${plugins} wording\n`)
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
            id: polarity, polarity, covers: ["read"], evidenceType: "response", description: "No fault in the reply.",
          })),
        }],
      }))
    }

    const args = runArguments(t, trees, suites, plugins)
    const cwd = t.mock.method(process, "cwd", () => main)
    const options = parseOptions(args, { fail: assert.fail, validateReasoningEffort() {} })
    cwd.mock.restore()
    assert.equal(options.isolated, true)
    assert.equal(options.allowStaleSources, plugins === "main" && suites === "candidate")
    // The title distinguishes candidate runs from main; receipt eligibility distinguishes mixed trees.
    assert.equal(options.noReceipt, suites !== plugins)
    assert.equal(options.inputRoot ?? main, trees[suites])
    assert.equal(options.pluginsRoot ?? main, trees[plugins])

    const preview = () => spawnSync(process.execPath, [path.join(root, "scripts/skill-evals.cjs"), "run", ...args, "--dry-run"], {
      cwd: main, encoding: "utf8", timeout: 10000, env: { HOME: main },
    })
    const result = preview()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim().split("\n").at(-1), `${suites}: 1 case; plugins: plugins/p`, "dry run must name the loaded plugin without flagging the selected sources as changed")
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
    writeFileSync(path.join(trees[plugins], skill), `---\nname: read\ndescription: Read a card.\n---\nchanged after review\n`)
    const stale = preview()
    assert.equal(stale.status, 0, stale.stderr)
    assert.match(stale.stdout, /review changed sources before running/u)
    // The run refuses a skill nobody could find by its description, so the preview has to as well.
    writeFileSync(path.join(trees[plugins], skill), "no description\n")
    const undescribed = preview()
    assert.equal(undescribed.status, 1)
    assert.match(undescribed.stderr, /a skill under test has no usable description/u)
    const worldOnly = JSON.parse(readFileSync(suite, "utf8"))
    worldOnly.sources = worldOnly.sources.filter(source => !source.startsWith("plugins/"))
    worldOnly.reviewedSourceFingerprint = sourceFingerprint(worldOnly.sources, trees[suites])
    writeFileSync(suite, JSON.stringify(worldOnly))
    const noPlugin = preview()
    assert.equal(noPlugin.status, 1, noPlugin.stderr)
    assert.match(noPlugin.stderr, /no plugin would load.*Add a file from the plugin under test.*`sources`/u)
  })
}

const previewStep = previewJob.steps.find(({ name }) => name === "Preview every suite")

test("a Linux preview without the login has to pass before the run asks for its machine", () => {
  assert.equal(previewJob["runs-on"], "ubuntu-latest")
  assert.equal(job.needs, "preview")
  assert.equal(previewJob.if, job.if)
  assert.equal(previewJob.environment, undefined)
  assert.doesNotMatch(JSON.stringify(previewJob), /secrets\./u)
  // Both steps read every shared input from the same place.
  const { SUITES: previewed, RUNNER_COMMIT: runner, ...shared } = previewStep.env
  assert.equal(previewed, "${{ inputs.suites }}")
  assert.equal(runner, "${{ steps.resolverunner.outputs.commit }}")
  for (const [name, value] of Object.entries(shared)) assert.equal(value, step.env[name], name)
})

test("hosted previews and runs always name a plugins root, including comparisons using main's plugins", () => {
  for (const script of [previewStep.run, step.run]) {
    assert.match(script, /plugins_root="\$PWD"/u)
    assert.match(script, /\[ "\$PLUGINS_FROM" = "candidate" \] && plugins_root=/u)
    assert.match(script, /opts\+=\(--plugins-root "\$plugins_root"\)/u)
  }
  assert.match(previewStep.run, /echo "Version: \$tree \(plugins from \$PLUGINS_FROM, suites from \$SUITES_FROM\)\."/u)
})

test("each suite runs once, on the machine chosen for the run or the one it says it needs", skipOffShell, () => {
  const main = mkdtempSync(path.join(realpathSync(tmpdir()), "eval-machines-"))
  try {
    const chooser = previewJob.steps.find(({ id }) => id === "machines")
    for (const base of [main, path.join(main, "wording-under-test")]) mkdirSync(path.join(base, "evals"), { recursive: true })
    mkdirSync(path.join(main, "scripts"))
    symlinkSync(path.join(root, "scripts/eval-machines.cjs"), path.join(main, "scripts/eval-machines.cjs")) // a link, so coverage counts the real file
    writeFileSync(path.join(main, "evals/plain.json"), '{"id":"plain"}')
    writeFileSync(path.join(main, "evals/mac.json"), '{"id":"mac","machine":"macos"}')
    writeFileSync(path.join(main, "mac"), "not a suite")
    writeFileSync(path.join(main, "wording-under-test/evals/plain.json"), '{"id":"plain","machine":"macos"}')
    writeFileSync(path.join(main, "wording-under-test/evals/other.json"), '{"id":"group/task.json","machine":"macos"}')
    const machines = (MACHINE, SUITES, SUITES_FROM = "main", more = {}) => {
      const output = path.join(main, "output")
      writeFileSync(output, "")
      const result = spawnSync("bash", ["-e", "-c", chooser.run], { cwd: main, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output, MACHINE, SUITES, SUITES_FROM, ...more } })
      return result.status === 0 ? JSON.parse(readFileSync(output, "utf8").replace("machines=", "")) : result.stderr + result.stdout
    }
    assert.deepEqual(machines("suite", "evals/plain.json mac --changed"), [{ os: "ubuntu-latest", suites: "evals/plain.json --changed" }, { os: "macos-latest", suites: "mac" }])
    assert.deepEqual(machines("suite", "evals/plain.json", "candidate"), [{ os: "macos-latest", suites: "evals/plain.json" }], "the suite under test decides, not main's copy")
    assert.deepEqual(machines("suite", "group/task.json evals/other.json", "candidate"), [{ os: "macos-latest", suites: "group/task.json evals/other.json" }])
    assert.deepEqual(machines("macos", "plain\nmac"), [{ os: "macos-latest", suites: "plain mac" }])
    assert.deepEqual(machines("linux", "plain mac"), [{ os: "ubuntu-latest", suites: "plain mac" }], "the runner itself then refuses the suite that needs a Mac")
    // One job can't stop another, so a run that has to stop at the first missing verdict takes one machine only.
    const stops = { ONE_ATTEMPT: "true" }
    assert.deepEqual(machines("suite", "plain", "main", stops), [{ os: "ubuntu-latest", suites: "plain" }])
    assert.match(machines("suite", "plain mac", "main", stops), /These suites need two machines/u)
    const pair = { SECOND_REF: "other" }
    mkdirSync(path.join(main, "second-wording-under-test/evals"), { recursive: true })
    writeFileSync(path.join(main, "second-wording-under-test/evals/plain.json"), '{"id":"plain"}')
    assert.match(machines("suite", "plain", "candidate", pair), /ref and second_ref put these suites on different machines/u)
    assert.deepEqual(machines("macos", "plain mac", "candidate", pair), [{ os: "macos-latest", suites: "plain mac" }])
    assert.match(machines("windows", "plain"), /choose macos, linux or suite, not windows/u)
    assert.equal(job.strategy.matrix.include, "${{ fromJSON(needs.preview.outputs.machines) }}")
    assert.equal(job["runs-on"], "${{ matrix.os }}")
    assert.equal(step.env.SUITES, "${{ matrix.suites }}")
  } finally {
    removeTreeSync(main)
  }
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

// Two versions in turns, one try each, and encrypted transcripts (ourostack/desk#4207).
const sealStep = job.steps.find(({ name }) => name === "Encrypt the transcripts")
const uploadStep = job.steps.find(({ name }) => name === "Upload the encrypted transcripts")

function folder(t, name) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), name))
  t.after(() => removeTreeSync(dir))
  return dir
}

test("transcripts are encrypted and uploaded by steps without the login, whatever the run's result, and nothing else is uploaded", () => {
  const { inputs } = workflow.on.workflow_dispatch
  assert.deepEqual([inputs.second_ref.default, inputs.one_attempt.default, inputs.transcripts_key.default], ["", false, ""])
  const stopStep = job.steps.find(({ name }) => name === "Stop an eval that outlived its step")
  assert.ok(job.steps.indexOf(stopStep) < job.steps.indexOf(sealStep))
  for (const each of [stopStep, sealStep, uploadStep]) {
    assert.equal(each.if, "${{ always() && inputs.transcripts_key != '' }}")
    assert.ok(job.steps.indexOf(each) > job.steps.indexOf(step))
  }
  assert.deepEqual(job.steps.filter((each) => JSON.stringify(each).includes("secrets.")), [step])
  assert.deepEqual(job.steps.filter(({ uses }) => uses?.includes("upload-artifact")), [uploadStep])
  assert.equal(uploadStep.with.path, "${{ runner.temp }}/sealed-transcripts/*.sealed")
  assert.deepEqual(Object.keys(sealStep.env), ["TRANSCRIPTS_KEY"])
  assert.equal(step.env.TRANSCRIPTS_KEY, undefined)
})

test("two versions take turns from their own checkouts, B first in even rounds, and a judged miss stops nothing", skipOffShell, t => {
  const main = folder(t, "pair-turns-")
  const stub = `node() { : > "$keep/.judged-failure"; command node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@"; return 1; }`
  const pair = stepResult(main, { stub, env: { SECOND_REF: "other", PLUGINS_FROM: "candidate", SUITES_FROM: "candidate", SUITES: "a b", ROUNDS: "2", VERIFY_RECEIPTS: "true" } })
  assert.equal(pair.status, 0, `a judged miss is this run's result, not a fault:\n${pair.stdout}\n${pair.stderr}`)
  assert.match(pair.stdout, /::warning title=Trial: cases failed::8 suite round/u)
  assert.deepEqual([...pair.stdout.matchAll(/^::group::(.*)$/gmu)].map((match) => match[1]), [
    "round 1 — a, version A", "round 1 — a, version B", "round 1 — b, version A", "round 1 — b, version B",
    "round 2 — a, version B", "round 2 — a, version A", "round 2 — b, version B", "round 2 — b, version A",
  ])
  const calls = pair.stdout.split("\n").filter((line) => line.startsWith("[")).map((line) => JSON.parse(line).slice(2))
  const [A, B] = ["wording-under-test", "second-wording-under-test"].map((tree) => path.join(main, tree))
  assert.deepEqual(calls.map((call) => parseOptions(call, api)).map(({ inputRoot, pluginsRoot, oneAttempt, noReceipt }) => [inputRoot, pluginsRoot, oneAttempt, noReceipt]),
    [A, B, A, B, B, A, B, A].map((tree) => [tree, tree, true, true]))
  const keeps = calls.map((call) => path.basename(call[call.indexOf("--keep") + 1]).replace(/-[^-]+$/u, ""))
  assert.deepEqual(keeps, ["keep-r1A", "keep-r1B", "keep-r1A", "keep-r1B", "keep-r2B", "keep-r2A", "keep-r2B", "keep-r2A"])
})

test("under one_attempt a re-run of the job starts nothing", skipOffShell, t => {
  const stub = `node() { echo STARTED; }`
  for (const env of [{ ONE_ATTEMPT: "true" }, { SECOND_REF: "other" }]) {
    const again = stepResult(folder(t, "attempt-"), { stub, env: { ...env, GITHUB_RUN_ATTEMPT: "2" } })
    assert.equal(again.status, 1)
    assert.match(again.stdout, /::error title=Already ran/u)
    assert.doesNotMatch(again.stdout, /STARTED|::group::/u)
  }
})

test("the preview checks both versions, and refuses two that would run the same thing", skipOffShell, t => {
  const main = folder(t, "pair-preview-")
  const stub = `node() { command node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@"; }`
  const both = previewResult(main, { stub, SECOND_REF: "other", SUITES_FROM: "candidate" })
  assert.equal(both.status, 0, both.stderr)
  const versions = both.stdout.trim().split("\n").filter(line => line.startsWith("[")).map((line) => parseOptions(JSON.parse(line).slice(2), api))
  assert.deepEqual(versions.map(({ inputRoot }) => inputRoot), ["wording-under-test", "second-wording-under-test"].map((tree) => path.join(main, tree)))
  assert.deepEqual(versions.map(({ pluginsRoot }) => pluginsRoot), [main, main], "both previews explicitly select main's plugins so the empty-plugin guard applies")
  // A second version the run would refuse has to stop here, before the first has used its one try.
  const stale = `node() { case "$*" in (*/second-*) echo "comparison: 1 case; review changed sources before running";; (*) echo "comparison: 1 case";; esac; }`
  for (const [ALLOW_STALE, status] of [["false", 1], ["true", 0]]) {
    const changed = previewResult(main, { stub: stale, SECOND_REF: "other", SUITES_FROM: "candidate", ALLOW_STALE })
    assert.equal(changed.status, status, changed.stdout)
    assert.equal(/::error title=Changed sources::.* in second-wording-under-test /u.test(changed.stdout), status === 1)
  }
  assert.equal(previewResult(main, { stub: `node() { echo "review changed sources before running"; }` }).status, 0, "an ordinary run's preview still only says so")
  // Main's suites are checked as a whole, so a stale one nobody named would stop the second version after the first ran.
  for (const [ALLOW_STALE, status] of [["false", 1], ["true", 0]]) {
    const whole = previewResult(main, { stub, SECOND_REF: "other", PLUGINS_FROM: "candidate", ALLOW_STALE })
    assert.equal(whole.status, status, whole.stdout)
    assert.equal(/::error title=Changed sources::With suites_from main/u.test(whole.stdout), status === 1)
  }
  const same = previewResult(main, { stub, SECOND_REF: "other" })
  assert.equal(same.status, 1)
  assert.match(same.stdout, /::error title=Nothing to compare/u)
})

// The shipped shell and the real runner, with only the model and the isolation around it replaced. What the stand-in does is in its prompt.
const standIn = `
const fs = require("node:fs")
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("Stand-in 1.0.0"); process.exit(0) }
const prompt = args[args.indexOf("-p") + 1]
const judging = args.includes("-s")
fs.appendFileSync(process.env.STAND_IN_LOG, (judging ? "judge" : "subject") + "\\n")
if (judging && prompt.includes("JUDGE-FAILS")) process.exit(3)
else if (judging && prompt.includes("JUDGE-SILENT")) process.exit(0)
else if (judging && prompt.includes("JUDGE-HANGS")) setTimeout(() => {}, 60000)
else if (judging && prompt.includes("JUDGE-UNCLEAR")) console.log("It passed, I think.")
else if (judging && prompt.includes("JUDGE-CORRECTS")) {
  const checks = ["must", "must_not"].map((id) => ({ id, passed: true, evidence: "It answered." }))
  console.log(JSON.stringify({ checks: checks.slice(0, 1), _: null }) + "\\n\\nCorrection, full object:\\n\\n" + JSON.stringify({ checks }))
}
else if (judging) console.log(JSON.stringify({ checks: ["must", "must_not"].map((id) => ({ id, passed: true, evidence: "It answered." })) }))
else if (!prompt.includes("NO-REPLY")) {
  console.log(JSON.stringify({ type: "assistant.message", data: { content: "PRIVATE-WORDS" } }))
  if (prompt.includes("NEVER-ENDS")) setTimeout(() => {}, 60000)
}
`

// Runs the shipped shell and the real runner. Each version's cases get the prompts given here.
function pairedRun(main, prompts, env = {}) {
  writeFileSync(path.join(main, "stand-in.cjs"), standIn)
  const source = "plugins/p/plugin.json"
  for (const [version, tree] of [["A", "wording-under-test"], ["B", "second-wording-under-test"]]) {
    mkdirSync(path.join(main, tree, "evals"), { recursive: true })
    mkdirSync(path.dirname(path.join(main, tree, source)), { recursive: true })
    writeFileSync(path.join(main, tree, source), JSON.stringify({ name: "p" }))
    writeFileSync(path.join(main, tree, file), JSON.stringify({
      schemaVersion: 1, id: "comparison", description: "Compare.", sources: [source], reviewedSourceFingerprint: sourceFingerprint([source], path.join(main, tree)),
      requirements: [{ id: "answer", description: "Answer." }],
      cases: [prompts[version]].flat().map((prompt, index) => ({ id: `case-${index + 1}`, description: "Answer.", prompt, checks: ["must", "must_not"].map((polarity) => ({ id: index === 0 ? polarity : `${polarity}-${index + 1}`, polarity, covers: ["answer"], evidenceType: "response", description: "No fault in the answer." })) })),
    }))
  }
  const log = path.join(main, "calls")
  const stub = `node() {
    echo "Started: $1"
    shift
    args=()
    for a in "$@"; do if [ "$a" = --isolated ]; then args+=(--harness "$PWD/stand-in.cjs"); else args+=("$a"); fi; done
    command node "${path.join(root, "scripts/skill-evals.cjs")}" "\${args[@]}"
    code=$?
    ${env.RUNNER_COMMIT ? 'rm -f "$keep/.unread-verdict"' : ":"} # a runner from before #4367 leaves no such mark
    return $code
  }`
  const result = stepResult(main, { stub, timeout: 120000, env: { STAND_IN_LOG: log, SECOND_REF: "other", SUITES_FROM: "candidate", PLUGINS_FROM: "candidate", CASE_TIMEOUT: "10", SUITE_TIMEOUT: "60", KEEPS_TRANSCRIPTS: "true", VERIFY_RECEIPTS: "false", ...env } })
  return {
    ...result, shown: `${result.stdout}\n${result.stderr}`, roles: readFileSync(log, "utf8").trim().split("\n"),
    rounds: [...result.stdout.matchAll(/^::group::round (\d+) — .*?(?:, version ([AB]))?$/gmu)].map(([, round, side]) => `${round}${side ?? ""}`),
    lastLine: result.stdout.trim().split("\n").at(-1),
  }
}

test("a judge reply that can't be read is counted as unjudged, and both versions keep taking turns", skipOffShell, t => {
  const pair = pairedRun(folder(t, "pair-unread-"), { A: "Answer.", B: "JUDGE-UNCLEAR" }, { ROUNDS: "2" })
  assert.deepEqual(pair.rounds, ["1A", "1B", "2B", "2A"], pair.shown)
  assert.deepEqual(pair.roles, Array(4).fill(["subject", "judge"]).flat(), "no agent runs again and no judge is asked again")
  assert.equal(pair.stdout.match(/version B: counted as unjudged/gu)?.length, 2, pair.shown)
  assert.doesNotMatch(pair.stdout, /Stopped without a verdict/u)
  assert.equal(pair.lastLine, "::error title=Runs without a full verdict::version A: 0 of 2, version B: 2 of 2.")
  assert.equal(pair.status, 1, "a comparison with missing verdicts isn't a finished one")
})

test("a judge that corrects itself has given its verdict", skipOffShell, t => {
  const pair = pairedRun(folder(t, "pair-corrected-"), { A: "Answer.", B: "JUDGE-CORRECTS" }, { ROUNDS: "2" })
  assert.equal(pair.status, 0, pair.shown)
  assert.deepEqual(pair.rounds, ["1A", "1B", "2B", "2A"])
  assert.equal(pair.stdout.match(/: every case's checks passed/gu)?.length, 4, pair.shown)
  assert.equal(pair.lastLine, "Runs without a full verdict: version A: 0 of 2, version B: 0 of 2.")
})

for (const [name, prompt] of [
  ["the judge's process fails", "JUDGE-FAILS"],
  ["the judge times out", "JUDGE-HANGS"],
  ["the judge says nothing", "JUDGE-SILENT"],
  ["the agent gives no reply", "NO-REPLY"],
  ["one case's reply can't be read and another's agent gives none", ["JUDGE-UNCLEAR", "NO-REPLY"]],
]) test(`two versions stop when ${name}`, skipOffShell, t => {
  const pair = pairedRun(folder(t, "pair-stops-"), { A: prompt, B: "Answer." }, { ROUNDS: "2" })
  assert.deepEqual(pair.rounds, ["1A"], pair.shown)
  assert.match(pair.stdout, /::error title=Stopped without a verdict::round 1 — /u)
  assert.match(pair.lastLine, /version A: 1 of 1, version B: 0 of 0\./u)
  assert.equal(pair.status, 1)
})

test("one version under one_attempt still stops at a judge reply that can't be read", skipOffShell, t => {
  const single = pairedRun(folder(t, "single-unread-"), { A: "JUDGE-UNCLEAR", B: "Answer." }, { ROUNDS: "2", SECOND_REF: "", ONE_ATTEMPT: "true", ALLOW_STALE: "true" })
  assert.deepEqual(single.rounds, ["1"], single.shown)
  assert.deepEqual(single.roles, ["subject", "judge"])
  assert.match(single.stdout, /::error title=Stopped without a verdict::round 1/u)
  assert.doesNotMatch(single.stdout, /version [AB]/u)
  assert.equal(single.status, 1)
})

for (const [lost, order, roles] of [["A", ["A"], ["subject"]], ["B", ["A", "B"], ["subject", "judge", "subject"]]]) {
  test(`a run of version ${lost} without a verdict is kept, isn't tried again and stops both versions`, skipOffShell, t => {
    const main = folder(t, "pair-stop-")
    const result = pairedRun(main, { A: "Answer.", B: "Answer.", [lost]: "NEVER-ENDS" }, { ROUNDS: "4" })
    const { shown } = result
    assert.equal(result.status, 1, shown)
    assert.deepEqual([...result.stdout.matchAll(/^::group::round (.*)$/gmu)].map((match) => match[1]), order.map((version) => `1 — ${file}, version ${version}`), shown)
    assert.match(result.stdout, new RegExp(`::error title=Stopped without a verdict::round 1 — .*, version ${lost} `, "u"))
    assert.deepEqual(result.roles, roles, "no agent or judge started twice")

    // Then the shipped encrypt step, and the private key on the other side.
    const script = path.join(root, "scripts/eval-transcripts.cjs")
    const node = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })
    const key = path.join(main, "key.pem")
    const TRANSCRIPTS_KEY = node("key", key).stdout.trim()
    mkdirSync(path.join(main, "scripts"))
    symlinkSync(script, path.join(main, "scripts/eval-transcripts.cjs"))
    const sealed = spawnSync("bash", ["-e", "-c", sealStep.run], { cwd: main, encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: main, TRANSCRIPTS_KEY } })
    assert.equal(sealed.status, 0, sealed.stderr)
    const names = readdirSync(path.join(main, "sealed-transcripts"))
    assert.deepEqual(names.map((name) => name.slice(0, 8)), order.map((version) => `keep-r1${version}`))
    for (const name of names) {
      assert.match(result.stdout, new RegExp(`^Transcripts: ${name}$`, "mu"), "the log says which file is which run")
      const opened = node("open", key, path.join(main, "opened"), path.join(main, "sealed-transcripts", name))
      assert.equal(opened.status, 0, opened.stderr)
      const here = path.basename(name, ".sealed")
      const files = readdirSync(path.join(main, here), { recursive: true }).sort()
      assert.deepEqual(readdirSync(path.join(main, "opened", here), { recursive: true }).sort(), files)
      const raw = files.find((each) => each.endsWith("stdout.jsonl"))
      assert.ok(raw, files.join("\n"))
      const words = readFileSync(path.join(main, "opened", here, raw), "utf8")
      assert.match(words, /PRIVATE-WORDS/u, "even a run cut off at its time limit keeps what it had said")
      assert.equal(words, readFileSync(path.join(main, here, raw), "utf8"))
      assert.equal(files.filter((each) => each.endsWith(".json") && !each.includes(path.sep)).length, here.startsWith(`keep-r1${lost}`) ? 0 : 1, "only a judged run has a result")
    }
    assert.doesNotMatch(shown + sealed.stdout + sealed.stderr, /PRIVATE-WORDS/u)
  })
}

// A runner from an earlier commit of main, and its own time limits (ourostack/desk#4431).
const runnerCommit = "7".repeat(40)

function plantRunner(main, folder, source = readFileSync(path.join(root, "scripts/skill-evals-run.cjs"), "utf8")) {
  mkdirSync(path.join(main, folder, "scripts"), { recursive: true })
  writeFileSync(path.join(main, folder, "scripts/skill-evals-run.cjs"), source)
}

test("a named runner is checked against main before anything is checked out, both jobs use that one commit, and main's own checkout does the rest", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.runner_commit.default, "")
  const names = previewJob.steps.map(({ name }) => name)
  const resolve = previewJob.steps.find(({ id }) => id === "resolverunner")
  assert.ok(names.indexOf(resolve.name) < names.indexOf("Check out the named runner"))
  assert.ok(names.indexOf(resolve.name) < names.indexOf("Check out the wording under test"))
  assert.equal(previewJob.outputs.runner_commit, "${{ steps.resolverunner.outputs.commit }}")
  assert.equal(step.env.RUNNER_COMMIT, "${{ needs.preview.outputs.runner_commit }}")
  for (const [steps, ref] of [[previewJob.steps, previewStep.env.RUNNER_COMMIT], [job.steps, step.env.RUNNER_COMMIT]]) {
    const checkout = steps.find(({ name }) => name === "Check out the named runner")
    assert.equal(checkout.if, "inputs.runner_commit != ''")
    assert.deepEqual(checkout.with, { ref, path: "eval-runner", "persist-credentials": false })
    assert.deepEqual(steps.filter((each) => each !== step && each !== previewStep && each.run?.includes("eval-runner")), [], "no other step runs its code")
  }
})

test("the preview takes a runner commit only when it is on main, and hands on nothing otherwise", skipOffShell, t => {
  const main = folder(t, "runner-resolve-")
  const resolve = previewJob.steps.find(({ id }) => id === "resolverunner")
  mkdirSync(path.join(main, "scripts"))
  symlinkSync(path.join(root, "scripts/eval-ref.cjs"), path.join(main, "scripts/eval-ref.cjs"))
  writeFileSync(path.join(main, "gh"), `#!/bin/sh\ncase "$2" in (*/compare/*) echo "$STANDING";; (*) echo ${runnerCommit};; esac\n`, { mode: 0o755 })
  const output = path.join(main, "output")
  for (const [RUNNER_COMMIT, STANDING, status] of [["7777777", "behind", 0], [runnerCommit, "identical", 0], [runnerCommit, "diverged", 1], [runnerCommit, "ahead", 1], ["main", "identical", 1]]) {
    writeFileSync(output, "")
    const result = spawnSync("bash", ["-e", "-c", resolve.run], { cwd: main, encoding: "utf8", env: { PATH: `${main}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "f".repeat(40), RUNNER_COMMIT, STANDING } })
    assert.equal(result.status, status, `${RUNNER_COMMIT} ${STANDING}: ${result.stdout}${result.stderr}`)
    assert.equal(readFileSync(output, "utf8"), status === 0 ? `commit=${runnerCommit}\n` : "")
    assert.match(result.stdout, status === 0 ? new RegExp(`Runner commit: ${runnerCommit}`, "u") : /::error title=Runner refused::/u)
  }
})

test("a named runner and the runner's own limits change only the program, --no-receipt and --timeout-seconds", skipOffShell, t => {
  const main = folder(t, "runner-arguments-")
  plantRunner(main, "eval-runner")
  plantRunner(main, ".")
  const stub = `node() { : > "\${keep:-.}/.judged-pass"; command node -e 'console.log(JSON.stringify(process.argv.slice(1)))' "$@"; }`
  const call = ({ stdout, stderr }) => {
    const found = stdout.split("\n").filter((line) => line.startsWith("[")).map((line) => JSON.parse(line)).find((each) => each[1] === "run")
    assert.ok(found, stdout + stderr)
    const at = found.indexOf("--keep")
    return at < 0 ? found : found.toSpliced(at, 2)
  }
  const plain = ["scripts/skill-evals.cjs", "run", file, "--isolated", "--subject-model", "subject", "--judge-model", "judge", "--reasoning-effort", "medium", "--concurrency", "1", "--timeout-seconds", "10", "--suite-timeout-seconds", "30", "--plugins-root", main]
  const unlimited = plain.filter((each) => !["--timeout-seconds", "10"].includes(each))
  const named = (args) => ["eval-runner/scripts/skill-evals.cjs", ...args.slice(1)]
  for (const [env, previewed, ran] of [
    [{}, plain, plain],
    [{ CASE_TIMEOUT: "runner" }, unlimited, unlimited],
    [{ RUNNER_COMMIT: runnerCommit }, named(plain), [...named(plain), "--no-receipt"]],
    [{ RUNNER_COMMIT: runnerCommit, CASE_TIMEOUT: "runner" }, named(unlimited), [...named(unlimited), "--no-receipt"]],
  ]) {
    assert.deepEqual(call(previewResult(main, { stub, ...env })), [...previewed, "--dry-run"])
    const run = stepResult(main, { stub, env: { VERIFY_RECEIPTS: env.RUNNER_COMMIT ? "true" : "false", ...env } })
    assert.equal(run.status, 0, run.stdout)
    assert.deepEqual(call(run), ran)
    assert.equal(run.stdout.includes(`Runner: ${runnerCommit}`), "RUNNER_COMMIT" in env)
    assert.match(run.stdout, env.CASE_TIMEOUT ? /per-case limit the runner's own \(600s for the agent, 300s for the judge\), per-suite 30s\./u : /per-case limit 10s, per-suite 30s\./u)
  }
  assert.match(stepResult(main, { stub, env: { CASE_TIMEOUT: "runners" } }).stdout, /CASE_TIMEOUT must be a whole number/u)
})

test("an earlier runner's output can't give GitHub's log a command, and its exit still counts", skipOffShell, t => {
  const main = folder(t, "runner-log-")
  const stub = `node() { : > "$keep/.judged-pass"; printf '%s\\n' '::error::forged' '  ::add-mask::forged' 'a ##[error]forged' '\u00a0::error::forged' '\u0085::error::forged' '\u3000::error::forged'; printf 'bar\\r::error::forged\\n'; }`
  const run = stepResult(main, { stub, env: { RUNNER_COMMIT: runnerCommit, VERIFY_RECEIPTS: "false" } })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  for (const line of [": :error: :forged", "  : :add-mask: :forged", "a ## [error]forged", "\u00a0: :error: :forged", "\u0085: :error: :forged", "\u3000: :error: :forged", "bar\\r: :error: :forged"]) assert.ok(run.stdout.split("\n").includes(line), `${line}\n${run.stdout}`)
  assert.equal(stepResult(main, { stub: `node() { : > "$keep/.judged-pass"; return 137; }`, env: { RUNNER_COMMIT: runnerCommit, VERIFY_RECEIPTS: "false" } }).status, 1)
})

test("the preview refuses a runner too old for this workflow to read", skipOffShell, t => {
  const main = folder(t, "runner-old-")
  for (const source of ["// no such flag\n", 'const flag = "--one-attempt";\n']) {
    plantRunner(main, "eval-runner", source)
    const result = previewResult(main, { stub: `node() { echo STARTED; }`, RUNNER_COMMIT: runnerCommit })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /::error title=Runner too old::/u)
    assert.doesNotMatch(result.stdout, /STARTED/u)
    if (source.includes("--one-attempt")) assert.match(result.stdout, /Leave runner_commit empty.*plugin preflight/u)
  }
})

test("with an earlier runner two versions swap the lead, and a judge reply that can't be read stops both", skipOffShell, t => {
  const env = { RUNNER_COMMIT: runnerCommit, ROUNDS: "2" }
  const judged = pairedRun(folder(t, "runner-turns-"), { A: "Answer.", B: "Answer." }, env)
  assert.equal(judged.status, 0, judged.shown)
  assert.deepEqual(judged.rounds, ["1A", "1B", "2B", "2A"])
  assert.equal(judged.stdout.match(/^Started: eval-runner\/scripts\/skill-evals\.cjs$/gmu)?.length, 4, judged.shown)
  for (const [prompt, roles] of [["JUDGE-UNCLEAR", ["subject", "judge"]], ["NO-REPLY", ["subject"]]]) {
    const lost = pairedRun(folder(t, "runner-stops-"), { A: prompt, B: "Answer." }, env)
    assert.equal(lost.status, 1)
    assert.deepEqual(lost.rounds, ["1A"], lost.shown)
    assert.deepEqual(lost.roles, roles, "nothing is asked again")
    assert.match(lost.stdout, /::error title=Stopped without a verdict::round 1/u)
    assert.doesNotMatch(lost.shown, /PRIVATE-WORDS/u)
  }
})
