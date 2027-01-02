// Main's ruleset (.github/rulesets/main-requires-ci.json, a copy of the live ruleset) requires four checks. A required check that never reports blocks a
// pull request forever, so each one must come from a workflow that runs on every pull request, and the "CI gate" job must wait
// for every other job in its workflow. A pull request runs every check main runs, the Windows suite included, so main's own run only confirms a merge.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import * as os from "node:os"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"
import { makeLegacyFixture } from "../../../../../evals/offline/__tests__/helpers/legacy-fixture.mjs"

const require = createRequire(import.meta.url)
const { load } = require("js-yaml")
const repo = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const workflow = (name) => load(readFileSync(path.join(repo, ".github/workflows", name), "utf8"))
const ruleset = JSON.parse(readFileSync(path.join(repo, ".github/rulesets/main-requires-ci.json"), "utf8"))
const required = ruleset.rules.find((rule) => rule.type === "required_status_checks").parameters.required_status_checks

// Skips only a pull request run that was cancelled, so a replaced run takes no runner for its gating jobs (#4585).
const UNLESS_CANCELLED = "${{ !cancelled() || github.event_name != 'pull_request' }}"

// The one required check whose name is an expression: it reports as "Windows suite" only for a pull request that is not a draft.
const WINDOWS_NAME = "${{ github.event_name != 'pull_request' && 'Windows suite runs separately' || github.event.pull_request.draft && 'Windows suite starts when this is ready' || 'Windows suite' }}"

test("every required check is a job in a workflow that runs on every pull request, and never skips", () => {
  const names = new Map()
  const requiredNames = new Set(required.map((check) => check.context))
  for (const file of ["desk-mcp-tests.yml", "validate-skills.yml"]) {
    const { on, jobs } = workflow(file)
    assert.ok("pull_request" in on, `${file} runs on pull requests`)
    // Any of these can leave a pull request without the check, which would then block it for good.
    for (const limit of ["paths", "paths-ignore", "branches", "branches-ignore"]) {
      assert.equal(on.pull_request?.[limit] ?? null, null, `${file} has no ${limit} limit on pull requests`)
    }
    // GitHub's default types are needed for every push to report; a longer list only adds runs.
    for (const type of on.pull_request?.types ? ["opened", "synchronize", "reopened"] : []) assert.ok(on.pull_request.types.includes(type), `${file} runs on ${type}`)
    for (const job of Object.values(jobs)) {
      if (job.name === WINDOWS_NAME) job.name = "Windows suite"
      // Other jobs may skip (the CI gate decides whether a skip was allowed); a required one never may.
      if (requiredNames.has(job.name)) assert.equal(job.if === undefined || job.if === "${{ always() }}" || job.if === UNLESS_CANCELLED, true, `${job.name} is not skipped by a condition`)
      names.set(job.name, file)
    }
  }
  // A required check must be able to fail the pull request, and no other job anywhere may report under the same name.
  for (const file of readdirSync(path.join(repo, ".github/workflows")).filter((name) => name.endsWith(".yml"))) {
    for (const [id, job] of Object.entries(workflow(file).jobs)) {
      // The called suite's own verdict shows as "Windows / ..." on a pull request, so it can't be taken for the required check.
      if (file === "desk-windows-suite.yml" && id === "windows-suite-result") continue
      if (job.name === WINDOWS_NAME) job.name = "Windows suite"
      if (requiredNames.has(job.name)) {
        assert.equal(names.get(job.name), file, `${file} job ${id} must not reuse the required check name ${job.name}`)
        assert.equal(job["continue-on-error"], undefined, `${job.name} must not continue on error`)
      }
    }
  }
  assert.deepEqual(required.map((check) => check.context).sort(), ["CI gate", "Claude Code plugin load", "Validate skills", "Windows suite"])
  for (const { context, integration_id: source } of required) {
    assert.ok(names.has(context), `${context} is a job name`)
    assert.equal(source, 15368, `${context} must come from GitHub Actions`)
  }
})

test("independent skill and native Windows steps still run and report failures after another check fails", () => {
  const skills = workflow("validate-skills.yml").jobs.validate
  assert.equal(skills.name, "Validate skills")
  const setup = skills.steps.findIndex(step => step.run === "npm ci")
  assert.equal(skills.steps[setup].id, "dependencies")
  assert.equal(skills.steps[setup].if, undefined)
  assert.equal(skills.steps[setup]["continue-on-error"], undefined)
  for (const step of skills.steps.slice(setup + 1)) {
    assert.equal(step.if, "${{ !cancelled() && steps.dependencies.outcome == 'success' }}", step.name)
    assert.equal(step["continue-on-error"], undefined, step.name)
    assert.doesNotMatch(step.run, /&&/u, "one failing command must not hide another")
  }

  const windows = workflow("desk-mcp-tests.yml").jobs["desk-native-windows"]
  const cache = windows.steps.findIndex(step => step.with?.path === "plugins/desk/mcp/node_modules")
  const [restore, install, sources, ntfs, bootstrap, older, reexec] = windows.steps.slice(cache)
  assert.equal(restore.id, "node-modules")
  assert.equal(install.id, "install")
  assert.equal(install.run, "npm ci")
  assert.equal(install.if, "steps.node-modules.outputs.cache-hit != 'true'")
  assert.equal(sources.if, undefined)
  for (const step of [ntfs, bootstrap, older]) {
    assert.equal(step.if, "${{ !cancelled() && (steps.node-modules.outputs.cache-hit == 'true' || steps.install.outcome == 'success') }}", step.name)
  }
  assert.equal(older.id, "older-node")
  assert.equal(reexec.if, "${{ !cancelled() && steps.older-node.outcome == 'success' }}")
  for (const step of [install, sources, ntfs, bootstrap, older, reexec]) assert.equal(step["continue-on-error"], undefined, step.name)
})

test("only the required skill check rejects missing or stale receipts; Windows still rejects stale sources", { skip: process.platform === "win32" && "uses bash to run the workflow commands" }, t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-receipt-"))
  t.after(() => removeTreeSync(dir))
  mkdirSync(path.join(dir, "scripts"))
  copyFileSync(path.join(repo, "scripts/skill-evals.cjs"), path.join(dir, "scripts/skill-evals.cjs"))
  const { suite } = makeLegacyFixture(dir, "validate-ok")
  suite.cases[0].prompt = "A new request awaiting evaluation."
  writeFileSync(path.join(dir, "evals/fixture.json"), JSON.stringify(suite))
  const run = step => spawnSync("bash", ["-ec", step.run], { cwd: dir, encoding: "utf8" })
  const windows = workflow("desk-mcp-tests.yml").jobs["desk-native-windows"].steps.find(step => step.name === "Verify source-bound evaluation contracts on Windows")
  const receipts = workflow("validate-skills.yml").jobs.validate.steps.at(-1)
  const check = reason => {
    const sources = run(windows)
    assert.equal(sources.status, 0, sources.stderr)
    const rejected = run(receipts)
    assert.equal(rejected.status, 1, rejected.stdout)
    assert.match(rejected.stderr, /without a matching run receipt/u)
    assert.match(rejected.stderr, reason)
  }
  check(/fixture\.json is missing/u)
  copyFileSync(path.join(dir, "receipt.json"), path.join(dir, "evals/receipts/fixture.json"))
  check(/contractFingerprint does not match/u)
  removeTreeSync(path.join(dir, "evals/receipts"))
  check(/fixture\.json is missing/u)
  writeFileSync(path.join(dir, "source.txt"), "changed\n")
  const stale = run(windows)
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /reviewedSourceFingerprint does not match/u)
})

test("the CI gate waits for every test except the Windows suite with its own verdict, and records the PR's actual checkout", () => {
  const { jobs } = workflow("desk-mcp-tests.yml")
  const gate = jobs["ci-gate"]
  assert.equal(gate.name, "CI gate")
  const after = Object.keys(jobs).filter((id) => [jobs[id].needs ?? []].flat().includes("ci-gate"))
  assert.deepEqual(after, ["report-main-health"])
  assert.deepEqual([...gate.needs].sort(), Object.keys(jobs).filter((id) => !["ci-gate", "windows", "windows-suite-result", "main-windows", "release-checks", "start-release", ...after].includes(id)).sort())
  assert.equal(gate.if, UNLESS_CANCELLED, "it runs after a failed or skipped job, which would otherwise count as passing")
  assert.deepEqual(gate.permissions, {})
  const marker = gate.steps.at(-1)
  assert.equal(marker.name, "Tested pull request ${{ github.event.number }} on main at merge ${{ github.sha }}")
  assert.equal(marker.if, "github.event_name == 'pull_request' && github.base_ref == 'main'")
})

// Runs the gate's own shell step against a made-up `needs` result, the way its Linux runner would. Windows has no reliable bash on PATH
// (it may be the WSL launcher), and the gate never runs there, so these two tests skip on Windows.
const hasJq = process.platform !== "win32" && spawnSync("jq", ["--version"]).status === 0
const jobIds = ["blackbox", "browser", "crew-member-binding", "paired-shepherd", "desk-mcp-coverage-shards", "offline-eval-tests", "eval-walls", "release-dry-run", "desk-mcp-tests", "desk-runtime-packs", "desk-native-windows", "macos-checks", "unused-code"]
function gateVerdict({ code, evals, quick = "success", results = {}, event = "pull_request" }) {
  const needs = { "quick-checks": { result: quick, outputs: quick === "success" ? { code: String(code), evals: String(evals) } : {} } }
  for (const id of [...jobIds, "checkout-copy"]) needs[id] = { result: results[id] ?? "success", outputs: {} }
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-ci-gate-"))
  try {
    const script = path.join(dir, "gate.sh")
    writeFileSync(script, workflow("desk-mcp-tests.yml").jobs["ci-gate"].steps[0].run)
    return spawnSync("bash", [script], { encoding: "utf8", env: { ...process.env, RESULTS: JSON.stringify(needs), EVENT: event } }).status
  } finally {
    removeTreeSync(dir)
  }
}
const skipped = (...ids) => Object.fromEntries(ids.map((id) => [id, "skipped"]))

test("the CI gate lets a pull request skip only the offline evals it cannot affect, and everything but the packs for a docs-only change", { skip: !hasJq && "needs bash and jq, as on the gate's Linux runner" }, () => {
  assert.equal(gateVerdict({ code: true, evals: false, results: skipped("offline-eval-tests", "eval-walls") }), 0)
  assert.equal(gateVerdict({ code: false, evals: false, results: skipped(...jobIds.filter((id) => id !== "desk-runtime-packs" && id !== "macos-checks")) }), 0, "docs only")
  assert.equal(gateVerdict({ code: false, evals: false, results: skipped(...jobIds) }), 1, "the packs never skip")
  assert.equal(gateVerdict({ code: true, evals: true, results: skipped("macos-checks") }), 0, "a pull request never waits for a macOS runner")
  assert.equal(gateVerdict({ code: true, evals: true, event: "push", results: skipped("macos-checks") }), 1, "main runs the macOS checks")
  assert.equal(gateVerdict({ code: true, evals: true }), 0, "everything ran")
  for (const lost of ["failure", "cancelled"]) assert.equal(gateVerdict({ code: true, evals: true, results: { "checkout-copy": lost } }), 0, "a copy of the code that no job needed")
})

test("the CI gate fails for a job that had to run but was skipped, failed or was cancelled, and for a failed Quick checks", { skip: !hasJq && "needs bash and jq, as on the gate's Linux runner" }, () => {
  assert.equal(gateVerdict({ code: true, evals: false, results: skipped("offline-eval-tests", "eval-walls", "desk-mcp-coverage-shards") }), 1)
  assert.equal(gateVerdict({ code: true, evals: true, results: skipped("offline-eval-tests") }), 1)
  assert.equal(gateVerdict({ code: true, evals: true, results: skipped("eval-walls") }), 1)
  assert.equal(gateVerdict({ code: true, evals: true, results: skipped("desk-native-windows") }), 1, "a pull request runs native Windows")
  assert.equal(gateVerdict({ code: true, evals: false, results: skipped("offline-eval-tests", "eval-walls", "release-dry-run") }), 1, "a pull request checks its changelog fragments")
  assert.equal(gateVerdict({ code: true, evals: false, results: { ...skipped("offline-eval-tests", "eval-walls"), browser: "failure" } }), 1)
  assert.equal(gateVerdict({ code: true, evals: true, results: { browser: "cancelled" } }), 1)
  assert.equal(gateVerdict({ code: true, evals: true, quick: "failure", results: skipped(...jobIds) }), 1)
})

test("the Windows suite starts for a pull request that is not a draft, after every check that runs only on Ubuntu passed", () => {
  const { on, jobs } = workflow("desk-mcp-tests.yml")
  const { windows } = jobs
  assert.ok(on.pull_request.types.includes("ready_for_review"), "marking a draft ready starts the suite it went without")
  assert.equal(windows.uses, "./.github/workflows/desk-windows-suite.yml")
  assert.deepEqual(windows.with, {
    "judged-by-caller": true,
    "share-machines": true,
    shards: "${{ needs.quick-checks.outputs.windows-shards }}",
    "shard-list": "${{ needs.quick-checks.outputs.windows-shard-list }}",
    "checkout-copy": jobs["checkout-copy"].steps.at(-1).with.name,
  }, "a pull request runs every file")
  assert.equal(windows["continue-on-error"], undefined)
  // A Windows leg here would make the suite wait for a Windows machine before asking for one per shard.
  // A copy of the code that couldn't be kept mustn't stop the suite, because each job then checks out for itself.
  const ubuntu = Object.keys(jobs).filter((id) => !["ci-gate", "report-main-health", "windows", "windows-suite-result", "checkout-copy", "release-checks", "start-release"].includes(id) && (String(jobs[id]["runs-on"]).match(/\|\| 'ubuntu-(?:latest|24\.04)' \}\}$/u) || id === "desk-runtime-packs"))
  assert.deepEqual([...windows.needs].sort(), ubuntu.filter((id) => id !== "desk-mcp-coverage-shards").sort())
  const condition = windows.if.replace(/\s+/gu, " ")
  for (const part of ["!cancelled()", "github.event_name == 'pull_request'", "!github.event.pull_request.draft", "needs.quick-checks.outputs.code == 'true'", "needs.desk-mcp-tests.result == 'success'", "!contains(needs.*.result, 'failure')", "!contains(needs.*.result, 'cancelled')"]) assert.ok(condition.includes(part), part)
  assert.doesNotMatch(condition, /\|\|/u, "every part has to hold")
  const called = workflow("desk-windows-suite.yml")
  for (const [id, job] of Object.entries(called.jobs)) {
    for (const [scope, access] of Object.entries(job.permissions ?? called.permissions)) assert.ok([access, "write"].includes(windows.permissions[scope]), `${id} needs ${scope}: ${access}, or GitHub refuses to start the workflow`)
  }
})

test("the shards start without the scope job when the caller has counted them, and never without a count", () => {
  const quick = workflow("desk-mcp-tests.yml").jobs["quick-checks"]
  const count = quick.steps.find((step) => step.id === "windows-shards")
  const { on, jobs } = workflow("desk-windows-suite.yml")
  assert.equal(count.run, jobs.scope.steps.find((step) => step.id === "shards").run, "both count the same way")
  assert.equal(count.if, undefined, "a skipped count would leave the suite without its shards")
  assert.equal(quick.outputs["windows-shards"], "${{ steps.windows-shards.outputs.shards }}")
  assert.equal(quick.outputs["windows-shard-list"], "${{ steps.windows-shards.outputs.shard-list }}")
  for (const input of ["shards", "shard-list", "checkout-copy"]) assert.equal(on.workflow_call.inputs[input].default, "")

  const suite = jobs["windows-suite"]
  const holds = (condition, { shards, result = "skipped", code, cancelled = false }) => Function("inputs", "needs", "cancelled", `return Boolean(${condition.replace(/^\$\{\{|\}\}$/gu, "")})`)({ shards }, { scope: { result, outputs: { code } } }, () => cancelled)
  assert.equal(holds(jobs.scope.if, { shards: "98" }), false)
  assert.equal(holds(jobs.scope.if, { shards: "" }), true, "main and a dispatch count their own")
  assert.equal(holds(suite.if, { shards: "98" }), true)
  assert.equal(holds(suite.if, { shards: "98", cancelled: true }), false)
  assert.equal(holds(suite.if, { shards: "", result: "success", code: "true" }), true)
  assert.equal(holds(suite.if, { shards: "", result: "success", code: "false" }), false)
  assert.equal(holds(suite.if, { shards: "", result: "failure", code: "true" }), false, "a count that failed starts nothing")
})

test("the required Windows check passes only when every Windows test passed or only docs changed", { skip: process.platform === "win32" && "runs on Linux only" }, () => {
  const job = workflow("desk-mcp-tests.yml").jobs["windows-suite-result"]
  assert.equal(job.name, WINDOWS_NAME)
  assert.equal(job.if, UNLESS_CANCELLED, "GitHub counts a skipped required check as passed")
  assert.deepEqual(job.needs, ["quick-checks", "windows"])
  const verdict = (env) => spawnSync("bash", ["-e", "-c", job.steps[0].run], { encoding: "utf8", env: { ...process.env, EVENT: "pull_request", DRAFT: "false", QUICK: "success", CODE: "true", SHARDS: "2", ...env } })
  assert.equal(verdict({ WINDOWS: "success" }).status, 0)
  assert.equal(verdict({ WINDOWS: "skipped", CODE: "false" }).status, 0, "docs only")
  for (const env of [{ WINDOWS: "failure" }, { WINDOWS: "cancelled" }, { WINDOWS: "" }, { WINDOWS: "success", SHARDS: "" }, { WINDOWS: "skipped", QUICK: "failure", CODE: "" }, { WINDOWS: "skipped", QUICK: "failure", CODE: "false" }]) assert.equal(verdict(env).status, 1, JSON.stringify(env))
  const waited = verdict({ WINDOWS: "skipped" })
  assert.equal(waited.status, 1)
  assert.match(waited.stdout, /did not start, because a job they wait for failed or was cancelled/u)
  assert.equal(verdict({ WINDOWS: "skipped", DRAFT: "true" }).status, 0, "a draft reports under another name")
  assert.equal(verdict({ WINDOWS: "skipped", EVENT: "workflow_dispatch", DRAFT: "" }).status, 0, "so does a run started by hand")
})

test("the required Windows check judges the shards' results with the same steps as the called suite, which skips its own verdict", () => {
  const caller = workflow("desk-mcp-tests.yml").jobs["windows-suite-result"]
  const called = workflow("desk-windows-suite.yml")
  const verdict = called.jobs["windows-suite-result"]
  assert.equal(verdict.if, "${{ always() && !inputs.judged-by-caller }}", "main and a dispatch still get the called suite's verdict")
  assert.equal(called.on.workflow_call.inputs["judged-by-caller"].default, false)
  const judged = "!cancelled() && github.event_name == 'pull_request' && !github.event.pull_request.draft && needs.windows.result != 'skipped'"
  // The checkout and shard verdict are shared; each workflow restores the copy kept by its own producer.
  const expected = [verdict.steps[1], ...verdict.steps.slice(-4)].map((step) => {
    const extra = step.if.replace("needs.scope.outputs.code == 'true'", "")
    const copy = { ...step, if: `\${{ ${judged}${extra} }}` }
    if (copy.run) copy.run = copy.run.replace("${{ needs.scope.outputs.shards }}", "${{ needs.quick-checks.outputs.windows-shards }}").replace('"$ONLY_FILES"', '""')
    delete copy.env
    return copy
  })
  // The caller's checkout also recovers from a stall, as every checkout in that workflow does (workflow_concurrency.test.js).
  const [checkout, ...rest] = expected
  const at = caller.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"))
  assert.equal(at, 1)
  assert.deepEqual(caller.steps[at], checkout)
  assert.deepEqual(caller.steps.slice(-rest.length), rest)
  assert.equal(caller["continue-on-error"], undefined)
  assert.equal(caller.permissions.contents, "read")
})

test("only a deploy key may push past the ruleset, and a repository admin may bypass it only through a pull request", () => {
  // GitHub refuses the workflow token as a bypass actor, so the release push uses a deploy key. The admin role (id 5) can repair a
  // broken gate by merging a pull request, while nobody can push to main directly.
  assert.deepEqual(ruleset.bypass_actors, [
    { actor_id: null, actor_type: "DeployKey", bypass_mode: "always" },
    { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" },
  ])
  assert.deepEqual(ruleset.conditions.ref_name.include, ["~DEFAULT_BRANCH"])
  assert.equal(ruleset.enforcement, "active")
})

test("the release push job reads the deploy key from the release environment, in a step of its own", () => {
  const { jobs } = workflow("desk-release.yml")
  assert.equal(jobs.push.environment, "release")
  const holders = jobs.push.steps.filter((step) => JSON.stringify(step.env ?? {}).includes("DESK_RELEASE_DEPLOY_KEY"))
  assert.deepEqual(holders.map((step) => step.name), ["Write the deploy key"])
  const push = jobs.push.steps.find((step) => step.name === "Verify and push the release")
  assert.match(push.run, /trap 'rm -f "\$key"' EXIT/u)
  assert.equal(push.env.DEPLOY_KEY, undefined)
})
