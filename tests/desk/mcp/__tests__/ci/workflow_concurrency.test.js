// A new push to a pull request cancels the runs still going for its older commits, and nothing that must finish is ever cancelled.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const { load } = require("js-yaml")
const workflows = path.resolve(fileURLToPath(new URL("../../../../../.github/workflows", import.meta.url)))
const { PACE_MS } = await import(pathToFileURL(path.join(workflows, "..", "scripts", "main-turn.mjs")).href)
const read = (name) => load(fs.readFileSync(path.join(workflows, name), "utf8"))

test("the runtime packs are built for every shipped target", () => {
  const jobs = read("desk-mcp-tests.yml").jobs
  assert.deepEqual(jobs["desk-runtime-packs"].strategy.matrix.include.map(item => item.target).sort(), [
    "any-any-node-any",
  ])
})

test("the macOS checks job runs on a supported standard Apple-silicon image and leaves universal pack building to desk-runtime-packs", () => {
  const mac = read("desk-mcp-tests.yml").jobs["macos-checks"]
  assert.ok(["macos-latest", "macos-15", "macos-26"].includes(mac["runs-on"]), `${mac["runs-on"]} must be a supported standard ARM64 image`)
  const packs = mac.steps.filter(step => step.uses === "./.github/actions/build-runtime-pack").map(step => step.with)
  assert.deepEqual(packs, [])
})

// Every leg runs on every event: a pull request runs everything main runs (AGENTS.md, "CI tiers"), so a matrix names its legs outright.
function legs(job) {
  const matrix = job.strategy.matrix
  assert.equal(matrix.exclude, undefined, "no leg is dropped for a pull request")
  return Array.isArray(matrix.include) ? matrix.include.map((item) => item.os) : matrix.os
}

test("the real browser check runs on Linux and Windows here, and on macOS in the macOS checks job", () => {
  const jobs = read("desk-mcp-tests.yml").jobs
  assert.deepEqual([...jobs.browser.strategy.matrix.os].sort(), ["ubuntu-latest", "windows-latest"])
  assert.ok(jobs["ci-gate"].needs.includes("browser"))
})

test("each cancelled black-box leg can upload its own progress separately from ordinary results", () => {
  const { steps } = read("desk-mcp-tests.yml").jobs.blackbox
  const uploads = steps.filter(step => step.uses?.startsWith("actions/upload-artifact@"))
  const progress = uploads.find(step => step.with.path === "${{ runner.temp }}/blackbox-progress.jsonl")
  assert.ok(progress, "upload the progress file even when the tester could not write results")
  assert.equal(progress.if, "${{ cancelled() }}")
  assert.equal(progress.with.name, "blackbox-${{ runner.os }}-progress-attempt-${{ github.run_attempt }}")
  assert.equal(progress["continue-on-error"], true)
  assert.equal(progress["timeout-minutes"], 1)
  assert.equal(uploads.find(step => step.id === "keep-results").if, "${{ !cancelled() }}")
})

test("every job that checks out the repository recovers from a stalled checkout with the run's kept copy (#4077)", () => {
  const { jobs } = read("desk-mcp-tests.yml")
  const isCheckout = step => step.uses?.startsWith("actions/checkout@")
  const keep = jobs["checkout-copy"].steps
  const bundle = keep.find(step => step.id === "copy-bundle")
  const [copied, retry, shepherdCopied] = keep.filter(isCheckout)
  assert.deepEqual(copied.with, { path: "checkout-copy", "fetch-depth": 0, "persist-credentials": false }, "the copy holds every branch and tag")
  assert.deepEqual(retry.with, { ...copied.with, path: "checkout-copy-retry" }, "retry away from the stalled checkout")
  assert.equal(retry.if, "steps.copy-checkout.outcome == 'failure'")
  assert.equal(bundle["working-directory"], "${{ steps.copy-checkout.outcome == 'success' && 'checkout-copy' || 'checkout-copy-retry' }}")
  for (const step of keep) assert.equal(step["continue-on-error"], true, `${step.name}: a copy no job needed must not turn the run red`)
  assert.ok(keep.reduce((sum, step) => sum + step["timeout-minutes"], 0) < jobs["checkout-copy"]["timeout-minutes"], "a stalled copy ends as a failed step, not a cancelled job")

  const [wait, ...shared] = jobs["quick-checks"].steps.slice(1, 6)
  // A copy whose own first checkout stalled can come after a job that waited for Quick checks has already looked (#4222).
  const lateWait = jobs.browser.steps.find(step => step.name === "Wait for a late copy after a stalled checkout")
  const upload = keep.find(step => step.uses?.startsWith("actions/upload-artifact@"))
  assert.equal(shared[0].with.name, upload.with.name)

  const others = Object.entries(jobs).filter(([id, job]) => id !== "checkout-copy" && job.steps?.some(isCheckout))
  assert.ok(others.length >= 14, "the jobs were found")
  for (const [id, job] of others) {
    const checkouts = job.steps.filter(isCheckout)
    const [first, shepherd] = checkouts
    const at = job.steps.indexOf(first)
    assert.equal(first.id, "checkout", id)
    assert.deepEqual(checkouts.slice(1).map(step => step.id), id === "paired-shepherd" ? ["shepherd"] : [], `${id}: each checkout has its own copy to restore`)
    for (const step of checkouts) {
      assert.ok(step["timeout-minutes"] <= 2, `${id}: a stalled checkout must stop`)
      assert.equal(step["continue-on-error"], true, `${id}: a stalled checkout must reach the recovery`)
    }
    const besideCopy = [job.needs ?? []].flat().length === 0
    const steps = [besideCopy ? wait : lateWait, ...shared]
    const recovery = job.steps.slice(at + checkouts.length, at + checkouts.length + steps.length)
    assert.deepEqual(recovery, steps, `${id}: the shared recovery steps follow the checkout, before anything reads it`)
    assert.equal(job.permissions.actions, "read", `${id}: it has to look for the copy`)
    const spent = [...checkouts, ...recovery].reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0)
    assert.ok((job["timeout-minutes"] ?? 360) > spent, `${id}: its slowest recovery (${spent} minutes) must fit in the job`)
    if (shepherd) assert.deepEqual([shepherd.with.repository, shepherd.with.ref], [shepherdCopied.with.repository, shepherdCopied.with.ref], "the copy holds the Shepherd commit this job tests")
  }
  const [download, , again, restore] = shared
  const stalled = "(steps.checkout.outcome == 'failure' || steps.shepherd.outcome == 'failure')"
  assert.equal(download.if, `\${{ !cancelled() && ${stalled} }}`)
  assert.equal(wait["continue-on-error"], true, "an unread list still leaves the download to try")
  assert.deepEqual({ ...lateWait, name: wait.name, if: wait.if, "timeout-minutes": wait["timeout-minutes"] }, wait, "both waits look for the same copy")
  assert.equal(lateWait.if, download.if, "only a stalled checkout waits")
  const slowestCopy = ["copy-checkout", "copy-checkout-retry", "copy-bundle", "copy-shepherd", "copy-shepherd-bundle", undefined]
    .reduce((sum, id) => sum + keep.find(step => step.id === id)["timeout-minutes"], 0)
  assert.ok(lateWait["timeout-minutes"] + jobs.browser.steps[0]["timeout-minutes"] >= slowestCopy, "the wait outlasts the slowest copy that started with Quick checks")
  assert.ok(wait.run.includes(`artifacts?name=${upload.with.name}"`))
  assert.equal(again["continue-on-error"], undefined)
  assert.equal(restore.if, "${{ success() && steps.checkout.outcome == 'failure' }}")
  assert.equal(restore["continue-on-error"], undefined, "a failed recovery must stop the job")
  assert.equal(jobs["paired-shepherd"].steps[7].if, `\${{ success() && ${stalled} }}`, "restoring the repository removes Shepherd, so either stall restores it")
})

test("a coverage shard whose checkout stalls still leaves its watchdog time to report", () => {
  const job = read("desk-mcp-tests.yml").jobs["desk-mcp-coverage-shards"]
  const spent = job.steps.slice(0, 6).reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0)
  assert.ok(job["timeout-minutes"] - spent >= 15, "leave fourteen minutes for the watchdog and one for setup and reporting")
  const runs = job.steps.filter(step => step.run?.includes("npm run test:coverage -- --shard"))
  assert.equal(runs.length, 1)
  assert.match(runs[0].run, /sleep 840\b/u)
  assert.equal(runs[0].if, undefined, "a failed recovery must stop the shard")
  assert.equal(runs[0]["continue-on-error"], undefined)
})

test("a Windows shard whose checkout stalls restores the run's kept copy, leaving time for the shard (#3966)", () => {
  const { jobs } = read("desk-windows-suite.yml")
  const job = jobs["windows-suite"]
  const [first, wait, download, , retry, restore] = job.steps // windows_suite_gate.test.js checks the download's cleanup and retry
  assert.match(first.uses, /^actions\/checkout@/u)
  assert.equal(first["continue-on-error"], true)
  const spent = [first, wait, download, retry, restore].reduce((sum, step) => sum + step["timeout-minutes"], 0)
  assert.ok(job["timeout-minutes"] - spent >= 15, "a stalled checkout and its slowest recovery must still leave 15 minutes for setup and tests")
  assert.match(download.uses, /^actions\/download-artifact@/u)
  assert.equal(download.if, `\${{ !cancelled() && steps.${first.id}.outcome == 'failure' }}`)
  assert.equal(restore.if, `\${{ success() && steps.${first.id}.outcome == 'failure' }}`)
  assert.equal(restore["continue-on-error"], undefined, "a failed recovery must stop the shard")

  const { scope } = jobs
  const from = scope.steps.findIndex(step => step.with?.["fetch-depth"] === 0)
  const checkout = scope.steps[from]
  const bundle = scope.steps.find(step => step.id === "copy-bundle")
  const upload = scope.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"))
  assert.deepEqual(checkout.with, { path: bundle["working-directory"], ...first.with }, "the copy holds the history a shard's own checkout would")
  assert.equal(download.with.name, `\${{ inputs.checkout-copy || '${upload.with.name}' }}`, "a caller that skips the scope job names its own copy")
  assert.equal(job.needs, "scope", "on main and a dispatch every shard starts after the copy is kept")
  // A pull request's shards skip that job and use the caller's copy, which nothing makes them wait for.
  const late = read("desk-mcp-tests.yml").jobs.browser.steps.find(step => step.name === "Wait for a late copy after a stalled checkout")
  assert.equal(wait.if, `\${{ !cancelled() && steps.${first.id}.outcome == 'failure' && inputs.checkout-copy != '' }}`)
  assert.equal(wait.env.COPY, "${{ inputs.checkout-copy }}")
  assert.equal(wait.run.replace("name=$COPY", "name=desk-mcp-tests-checkout-copy"), late.run, "both waits look the same way")
  assert.deepEqual([wait["timeout-minutes"], wait["continue-on-error"]], [late["timeout-minutes"], true])
  assert.equal(job.permissions.actions, "read", "it has to look for the copy")
  for (const step of [bundle, upload]) assert.equal(step["continue-on-error"], true, "a copy no shard needed must not turn the run red")
  const limit = checkout["timeout-minutes"] + bundle["timeout-minutes"] + upload["timeout-minutes"]
  assert.ok(limit < scope["timeout-minutes"], "a stalled copy ends as a failed step; reaching the job's limit would cancel the run")
})

test("every Windows suite checkout stops early, with a required recovery before its consumer (#4095)", () => {
  const { jobs } = read("desk-windows-suite.yml")
  const { scope, "windows-suite-result": verdict, "report-main-health": report } = jobs
  const checkouts = job => job.steps.filter(step => step.uses?.startsWith("actions/checkout@"))
  const recoveries = { scope: 2, "windows-suite": 1, "windows-suite-result": 1, "report-main-health": 2 }
  for (const [id, job] of Object.entries(jobs)) {
    const steps = checkouts(job)
    assert.equal(steps.length, recoveries[id] ?? 0, `${id}: every checkout needs a recovery or is itself a recovery`)
    for (const step of steps) assert.ok(step["timeout-minutes"] > 0 && step["timeout-minutes"] <= 2, `${id}: ${step.name}`)
    if (steps.length) assert.equal(steps[0]["continue-on-error"], true, `${id}: the first failure must reach recovery`)
    const spent = job.steps.reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0)
    assert.ok(job["timeout-minutes"] > spent, `${id}: recovery must leave time for the job's work`)
  }

  const [first, decide, retry, recovered, count, bundle, upload] = scope.steps
  assert.equal(decide.if, `steps.${first.id}.outcome == 'success'`)
  assert.equal(retry.if, `steps.${first.id}.outcome == 'failure' || steps.${decide.id}.outputs.code == 'true'`)
  assert.equal(retry["continue-on-error"], `\${{ steps.${first.id}.outcome == 'success' }}`, "both checkout attempts failing is fatal, but losing only the spare is not")
  assert.equal(recovered.if, `steps.${first.id}.outcome == 'failure'`)
  assert.deepEqual([recovered.run, recovered.env], [decide.run, decide.env])
  assert.equal(recovered["working-directory"], retry.with.path)
  assert.equal(count["working-directory"], `\${{ steps.${first.id}.outcome == 'success' && '.' || '${retry.with.path}' }}`)
  assert.equal(scope.outputs.code, `\${{ steps.${decide.id}.outputs.code || steps.${recovered.id}.outputs.code }}`)
  assert.equal(bundle.if, `steps.${retry.id}.outcome == 'success' && (steps.${decide.id}.outputs.code == 'true' || steps.${recovered.id}.outputs.code == 'true')`)
  assert.equal(upload.if, `steps.${bundle.id}.outcome == 'success'`)

  const [, checkout, download, clean, again, restore, results] = verdict.steps
  assert.equal(checkout.if, "needs.scope.outputs.code == 'true'")
  assert.equal(download.if, `\${{ !cancelled() && steps.${checkout.id}.outcome == 'failure' }}`)
  assert.equal(download.with.name, upload.with.name)
  assert.equal(download["continue-on-error"], true)
  assert.equal(clean.if, `\${{ !cancelled() && steps.${checkout.id}.outcome == 'failure' && steps.${download.id}.outcome == 'failure' }}`)
  assert.equal(again.if, clean.if)
  assert.deepEqual(again.with, download.with)
  assert.equal(again["continue-on-error"], undefined)
  assert.equal(restore.if, `\${{ success() && steps.${checkout.id}.outcome == 'failure' }}`)
  assert.equal(restore["continue-on-error"], undefined)
  assert.equal(results.if, checkout.if, "the shard verdict only runs after checkout or recovery succeeds")

  const [readReport, retryReport, runReport] = report.steps
  assert.equal(retryReport.if, `steps.${readReport.id}.outcome == 'failure'`)
  assert.equal(retryReport["continue-on-error"], undefined)
  assert.equal(retryReport.with["sparse-checkout"], readReport.with["sparse-checkout"])
  assert.equal(runReport["working-directory"], `\${{ steps.${readReport.id}.outcome == 'success' && '.' || '${retryReport.with.path}' }}`)
  assert.equal(runReport.if, undefined, "the reporter must run after a successful retry, even if scope kept no copy")
})

for (const [workflow, keeper, user] of [
  ["desk-windows-suite.yml", "scope", "windows-suite"],
  ["desk-windows-suite.yml", "scope", "windows-suite-result"],
  ["desk-mcp-tests.yml", "checkout-copy", "paired-shepherd"],
]) test(`${workflow} / ${user}: the kept checkout copy restores the tested commit, its history, branches and tags without the network`, { timeout: 60_000 }, (t) => {
  const { jobs } = read(workflow)
  const step = (job, name) => jobs[job].steps.find(step => step.id === name || step.name === name)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desk-checkout-copy-"))
  t.after(() => removeTreeSync(root))
  const [source, copy, shard, runnerTemp] = ["source", "copy", "shard", "runner-temp"].map(name => path.join(root, name))
  const runnerPath = value => value.replace("${{ runner.temp }}", runnerTemp)
  const downloadDir = runnerPath(step(user, "download-copy").with.path)
  const restore = step(user, "Check out the kept copy")
  for (const dir of [source, shard, downloadDir]) fs.mkdirSync(dir, { recursive: true })
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  const commit = (message) => git(source, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message)
  git(source, "init", "-qb", "main")
  fs.writeFileSync(path.join(source, "file.txt"), "tested\n")
  git(source, "add", "file.txt")
  commit("first")
  git(source, "tag", "v1")
  git(source, "checkout", "-q", "--detach")
  commit("the pull request's merge, which no branch holds")
  const tested = git(source, "rev-parse", "HEAD")
  git(root, "clone", "-q", source, copy)
  git(copy, "fetch", "-q", "origin", tested)

  // Reach neither GitHub nor the source: only the bundle is available to the shard.
  const env = { ...process.env, GITHUB_SHA: tested, GITHUB_SERVER_URL: "https://invalid.example", GITHUB_REPOSITORY: "o/r", GITHUB_WORKSPACE: root, BUNDLE_DIR: runnerPath(restore.env.BUNDLE_DIR) }
  const run = (cwd, script) => execFileSync("bash", ["-c", script], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  run(copy, step(keeper, "copy-bundle").run)
  const kept = [path.join(copy, "checkout.bundle"), path.join(root, "bundles", "checkout.bundle")].find(file => fs.existsSync(file))
  fs.renameSync(kept, path.join(downloadDir, "checkout.bundle"))
  fs.mkdirSync(path.join(shard, ".git"))
  fs.writeFileSync(path.join(shard, ".git", "shallow.lock"), "")
  fs.writeFileSync(path.join(shard, "left-behind.txt"), "")
  run(shard, restore.run)

  assert.equal(git(shard, "rev-parse", "HEAD"), tested)
  assert.deepEqual(fs.readdirSync(shard).sort(), [".git", "file.txt"])
  assert.equal(git(shard, "merge-base", "HEAD", "origin/main"), git(source, "rev-parse", "main"))
  assert.equal(git(shard, "rev-parse", "v1"), git(source, "rev-parse", "v1"))
  assert.equal(git(shard, "status", "--porcelain"), "")

  const bundleShepherd = step(keeper, "copy-shepherd-bundle")?.run
  if (!bundleShepherd) return
  run(copy, bundleShepherd)
  fs.renameSync(path.join(root, "bundles", "shepherd.bundle"), path.join(downloadDir, "shepherd.bundle"))
  fs.mkdirSync(path.join(shard, "paired-shepherd"))
  fs.writeFileSync(path.join(shard, "paired-shepherd", "left-behind.txt"), "")
  run(shard, step(user, "Check out the kept copy of Shepherd").run)
  assert.equal(git(path.join(shard, "paired-shepherd"), "rev-parse", "HEAD"), git(copy, "rev-parse", "HEAD"))
  assert.deepEqual(fs.readdirSync(path.join(shard, "paired-shepherd")).sort(), [".git", "file.txt"])
})

for (const [label, attempts, shepherd = {}] of [
  ["first checkout works", ["success"]],
  ["first checkout stalls and retry works", ["failure", "success"]],
  ["both checkouts stall", ["failure", "failure"]],
  ["Shepherd's checkout stalls", ["success"], { "copy-shepherd": "failure" }],
  ["Shepherd's bundle stalls after a retry", ["failure", "success"], { "copy-shepherd-bundle": "failure" }],
]) test(`checkout copy: ${label}`, (t) => {
  const { jobs } = read("desk-mcp-tests.yml")
  const steps = jobs["checkout-copy"].steps
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desk-copy-retry-"))
  t.after(() => removeTreeSync(root))
  const source = path.join(root, "source")
  const consumer = path.join(root, "consumer")
  fs.mkdirSync(source)
  fs.mkdirSync(consumer)
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  git(source, "init", "-qb", "main")
  fs.writeFileSync(path.join(source, "file.txt"), "tested\n")
  git(source, "add", "file.txt")
  git(source, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base")
  git(source, "checkout", "-q", "--detach")
  git(source, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "tested merge")
  const tested = git(source, "rev-parse", "HEAD")
  const outcomes = {}
  const runs = []
  const condition = (expression) => !expression || expression.split(" || ").some(part => {
    const match = /^steps\.([\w-]+)\.outcome == '(success|failure)'$/u.exec(part)
    assert.ok(match, `unsupported condition: ${part}`)
    return outcomes[match[1]] === match[2]
  })
  const env = { ...process.env, GITHUB_SHA: tested, GITHUB_WORKSPACE: root }
  for (const step of steps) {
    if (!condition(step.if)) {
      if (step.id) outcomes[step.id] = "skipped"
      continue
    }
    runs.push(step.id ?? "upload")
    if (step.id === "copy-checkout" || step.id === "copy-checkout-retry") {
      const outcome = attempts[step.id === "copy-checkout" ? 0 : 1]
      outcomes[step.id] = outcome
      if (outcome === "success") {
        git(root, "clone", "-q", source, step.with.path)
        git(path.join(root, step.with.path), "fetch", "-q", "origin", tested)
      } else {
        fs.mkdirSync(path.join(root, step.with.path))
        fs.writeFileSync(path.join(root, step.with.path, "partial.lock"), "")
      }
    } else if (step.id === "copy-shepherd" || step.id === "copy-shepherd-bundle") {
      outcomes[step.id] = shepherd[step.id] ?? "success"
    } else if (step.id === "copy-bundle") {
      const directory = outcomes["copy-checkout"] === "success" ? "checkout-copy" : "checkout-copy-retry"
      execFileSync("bash", ["-c", step.run], { cwd: path.join(root, directory), env, stdio: "pipe" })
      outcomes[step.id] = "success"
    } else {
      assert.equal(step.with["if-no-files-found"], "error")
      assert.ok(fs.existsSync(path.join(root, step.with.path, "checkout.bundle")), "upload contains the copy")
    }
  }
  assert.equal(runs.includes("copy-checkout-retry"), attempts[0] === "failure")
  const available = attempts.includes("success")
  assert.equal(runs.includes("upload"), available)
  assert.equal(runs.includes("copy-shepherd-bundle"), available && shepherd["copy-shepherd"] !== "failure")
  const restore = jobs["paired-shepherd"].steps.find(step => step.name === "Check out the kept copy")
  const result = spawnSync("bash", ["-c", restore.run], {
    cwd: consumer,
    env: { ...env, BUNDLE_DIR: path.join(root, "bundles"), GITHUB_SERVER_URL: "https://invalid.example", GITHUB_REPOSITORY: "o/r" },
    encoding: "utf8",
  })
  if (available) {
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(consumer, "rev-parse", "HEAD"), tested)
  } else {
    assert.notEqual(result.status, 0, "a missing copy cannot recover a stalled consumer")
  }
})

test("coverage shards need Node and a locked install, but never the Actions cache", () => {
  const { steps } = read("desk-mcp-tests.yml").jobs["desk-mcp-coverage-shards"]
  const [setup, install, shard] = steps.slice(6) // after checkout and its recovery
  assert.equal(setup.uses, "actions/setup-node@v4", "v4 only restores a package cache when asked; check the default on upgrade")
  assert.equal(setup.with.cache, undefined, "an unavailable cache must not hold up Node setup")
  assert.ok(!steps.some(step => step.uses?.startsWith("actions/cache")))
  assert.equal(install["working-directory"], "plugins/desk/mcp")
  assert.equal(install.run.trim(), "npm ci")
  assert.match(shard.run, /npm run test:coverage -- --shard/u)
  for (const step of [setup, install]) {
    assert.equal(step.if, undefined, `${step.name} must run before tests`)
    assert.equal(step["continue-on-error"], undefined, `${step.name} must stop the shard on failure`)
  }
})

test("the Crew member-binding tests run on Linux and Windows here (macOS in the macOS checks job), Windows with CRLF checkouts, and gate main", () => {
  const jobs = read("desk-mcp-tests.yml").jobs
  const job = jobs["crew-member-binding"]
  assert.deepEqual(legs(job, "push").sort(), ["ubuntu-latest", "windows-latest"])
  assert.ok(job.steps.some((step) => step.if === "runner.os == 'Windows'" && step.run === "git config --global core.autocrlf true"))
  const run = job.steps.find((step) => step.name === "Run the member-binding tests").run
  assert.match(run, /runtime\/crew_member_end_to_end\.test\.js/u)
  assert.match(run, /ci\/windows_hide\.test\.js/u)
  assert.ok(jobs["ci-gate"].needs.includes("crew-member-binding"))
})

for (const name of ["desk-mcp-tests.yml", "validate-skills.yml", "desk-windows-suite.yml", "hosted-tests.yml"]) {
  test(`${name} cancels superseded pull-request runs and lets main and dispatched runs finish`, () => {
    const { concurrency } = read(name)
    assert.ok(concurrency, "the workflow has a concurrency group")
    // Only a pull-request event cancels. A push to main and a manual dispatch each get a group of their own (the run id), so a later run never cancels one that must finish.
    assert.equal(concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}")
    assert.match(concurrency.group, /github\.event\.pull_request\.number \|\| github\.run_id/u)
    assert.match(concurrency.group, /github\.workflow/u)
  })
}

test("a replaced turn leaves no check on main: main-turn.yml queues the whole workflow, and starts the tests even when the turn script fails (#4055)", () => {
  const { on, concurrency, jobs } = read("main-turn.yml")
  assert.deepEqual(on.push, read("main-tests.yml").on.push, "a push that makes one run without the other is never tested, or waits for a run that doesn't exist")
  assert.equal(concurrency["cancel-in-progress"], false)
  assert.doesNotMatch(concurrency.group, /\$\{\{/u, "every turn shares one queue")
  assert.equal(jobs.turn.concurrency, undefined, "a queued job that is replaced puts a red cross on its commit")
  assert.ok(jobs.turn["timeout-minutes"] * 60_000 > PACE_MS + 10 * 60_000, "the job outlasts its wait")
  const [checkout, turn, fallback] = jobs.turn.steps
  assert.ok(checkout["continue-on-error"] && turn["continue-on-error"])
  assert.equal(fallback.if, "steps.turn.outcome != 'success'")
  // What the fallback does for each state its commit's run can be in; the runs are GitHub's successive answers.
  let refuse = 0
  const fall = (...answers) => {
    const fake = `refuse=\${REFUSE:-0}; answers=(${answers.map((answer) => `"${answer}"`).join(" ")}); n=0; sleep() { n=$((n + 1)); }
gh() { case "$*" in *POST*) [ "\${refuse:-0}" -le "$n" ] || return 1; echo "$*" ;; *) echo "\${answers[$n]:-\${answers[0]}}" ;; esac; }\n`
    const { status, stdout } = spawnSync("bash", ["-e", "-o", "pipefail", "-c", fake + fallback.run], { encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "s", REFUSE: String(refuse) } })
    return [status, /runs\/(\d+)\/rerun/u.exec(stdout)?.[1]]
  }
  if (process.platform === "win32") return
  assert.deepEqual(fall("5 1 skipped"), [0, "5"])
  assert.deepEqual(fall("5 1 null", "5 1 skipped"), [0, "5"], "an unfinished first attempt has tested nothing")
  assert.deepEqual(fall("5 2 null"), [0, undefined])
  assert.deepEqual(fall("5 1 null"), [1, undefined])
  assert.deepEqual(fall("null null null"), [1, undefined])
  refuse = 2
  assert.deepEqual(fall("5 1 skipped"), [0, "5"], "a request GitHub drops is asked again")
})

test("main-tests.yml skips its first attempt whole, then runs both suites on one commit and gives each what it needs", () => {
  const { on, concurrency, jobs } = read("main-tests.yml")
  assert.deepEqual(on.push.branches, ["main"])
  assert.equal(concurrency, undefined, "a group over the whole run would let a merge replace a run whose suites had started")
  assert.equal(jobs.base.if, "github.run_attempt > 1", "one job that runs in the first attempt would make it green, and green reads as tested")
  assert.ok(jobs.base.steps.every((step) => step["continue-on-error"] === true), "a fault in finding the base neither skips the suites nor reddens a passing run")
  const suite = read("desk-mcp-tests.yml").jobs
  assert.deepEqual(Object.keys(jobs), ["base", "linux"])
  assert.equal(jobs.linux.if, "${{ !cancelled() && github.run_attempt > 1 }}")
  assert.equal(jobs.linux.with.base, "${{ needs.base.outputs.base }}")
  assert.equal(suite["main-windows"].if, "github.event_name == 'push' && github.ref == 'refs/heads/main'")
  assert.equal(suite["main-windows"].needs, undefined, "main starts Windows beside Linux, not after it")
  assert.equal(suite["main-windows"].with.base, "${{ inputs.base }}")
  const callers = [jobs.linux, suite["main-windows"]]
  assert.deepEqual(callers.map((job) => job.uses).sort(), ["./.github/workflows/desk-mcp-tests.yml", "./.github/workflows/desk-windows-suite.yml"])
  const groups = new Set()
  for (const caller of callers) {
    const called = read(path.basename(caller.uses))
    assert.ok("base" in called.on.workflow_call.inputs)
    // The called file sees the caller's github.workflow and run id, so only its own text can tell the two groups apart.
    groups.add(called.concurrency.group)
    // GitHub refuses to start a workflow whose called jobs ask for more than the caller grants.
    for (const [id, job] of Object.entries(called.jobs)) {
      for (const [scope, access] of Object.entries(job.permissions ?? called.permissions ?? {})) {
        assert.ok(access === "none" || caller.permissions[scope] === access || caller.permissions[scope] === "write", `${caller.uses} ${id} needs ${scope}: ${access}`)
      }
    }
  }
  assert.equal(groups.size, 2, "two suites of one run in one group would wait for or replace each other")
})

test("the last Linux or Windows result wakes release without the Mac, which still gates main health", () => {
  const jobs = read("desk-mcp-tests.yml").jobs
  const verdict = jobs["release-checks"]
  assert.deepEqual([...verdict.needs].sort(), [
    ...jobs["ci-gate"].needs.filter(id => id !== "macos-checks"), "main-windows", "windows-suite-result",
  ].sort())
  assert.equal(verdict.if, "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}")
  assert.equal(verdict.name, "Release checks")
  assert.equal(jobs["main-windows"].name, "Main Windows")
  assert.ok(jobs["ci-gate"].needs.includes("macos-checks"))
  assert.equal(jobs["report-main-health"].needs, "ci-gate")
  const wake = jobs["start-release"]
  assert.deepEqual(Object.keys(jobs).filter(id => jobs[id].permissions?.actions === "write"), ["start-release"])
  assert.equal(wake.needs, "release-checks")
  assert.equal(wake.if, "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.release-checks.result == 'success' }}")
  assert.deepEqual(wake.permissions, { actions: "write" })
  assert.equal(wake.steps.length, 1)
  assert.equal(wake.steps[0].run, 'gh workflow run desk-release.yml --repo "$GITHUB_REPOSITORY" --ref main -f stage=auto')
  if (process.platform === "win32" || spawnSync("jq", ["--version"]).status !== 0) return
  for (const result of ["success", "cancelled", "skipped", "failure", "unknown"]) {
    const needs = Object.fromEntries(verdict.needs.map(id => [id, { result: id === "main-windows" ? result : "success" }]))
    const checked = spawnSync("bash", ["-ec", verdict.steps[0].run], { env: { ...process.env, RESULTS: JSON.stringify(needs) } })
    assert.equal(checked.status, result === "success" ? 0 : 1)
  }
})

test("the release workflow is never cancelled by a later run", () => {
  const { concurrency } = read("desk-release.yml")
  assert.notEqual(concurrency?.["cancel-in-progress"], true)
  assert.doesNotMatch(String(concurrency?.["cancel-in-progress"] ?? ""), /true|pull_request/u)
})

// One tier (AGENTS.md, "CI tiers"): a pull request runs every leg and job main runs.
test("a pull request runs every leg, so the release can trust its checks", () => {
  const jobs = read("desk-mcp-tests.yml").jobs
  for (const [id, all] of [
    ["browser", ["ubuntu-latest", "windows-latest"]],
    ["crew-member-binding", ["ubuntu-latest", "windows-latest"]],
    ["blackbox", ["ubuntu-latest", "windows-latest"]],
  ]) {
    assert.equal(jobs[id].needs, "quick-checks", id)
    assert.deepEqual([...legs(jobs[id])].sort(), all, `${id} runs every leg on a pull request and on main`)
  }
  assert.deepEqual(jobs["release-dry-run"].strategy.matrix.stage, ["auto", "rc", "stable"])
  assert.equal(jobs["release-dry-run"].strategy.matrix.exclude, undefined, "a pull request runs every release stage")
})

test("no job is skipped for a pull request except by what the change can affect, and every job but the packs and the macOS checks waits for Quick checks", () => {
  const jobs = read("desk-mcp-tests.yml").jobs
  assert.equal(jobs["desk-native-windows"].if, "needs.quick-checks.outputs.code == 'true'")
  assert.ok(jobs["ci-gate"].needs.includes("macos-checks"))
  // macOS runners are few (5 at once, shared account-wide), so the native macOS checks share one job. It waits for no job and decides
  // its own scope, and every test step in it carries that condition.
  const mac = jobs["macos-checks"]
  assert.equal(mac.needs, undefined)
  const scopeStep = mac.steps.find((step) => step.id === "scope")
  assert.equal(scopeStep.env.BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}")
  assert.match(scopeStep.run, /changed-scope\.mjs --outside "\$BASE" docs\/ SETUP\.md LICENSE/u)
  const gated = mac.steps.filter((step) => /os_protect\.test|DESK_BROWSER_REAL|crew_member_end_to_end|npm ci/u.test(JSON.stringify(step)))
  assert.equal(gated.length, 4, "native ACL, browser, install and Crew member-binding steps")
  for (const step of gated) assert.match(step.if, /steps\.scope\.outputs\.code == 'true'/u, step.name)
  for (const id of ["browser", "crew-member-binding", "blackbox", "desk-mcp-coverage-shards"]) {
    const job = jobs[id]
    const runners = [job["runs-on"], ...(job.strategy?.matrix?.os ?? []), ...(job.strategy?.matrix?.include ?? []).map((item) => item.os)]
    assert.ok(!runners.some((runner) => String(runner).startsWith("macos")), `${id} takes no macOS runner of its own`)
  }
  // The runtime packs wait for nothing, so a failing check elsewhere never stops pack production (production_runtime_pack.test.js).
  assert.equal(jobs["desk-runtime-packs"].if, undefined)
  assert.equal(jobs["desk-runtime-packs"].needs, undefined)
  for (const id of ["browser", "crew-member-binding", "paired-shepherd", "blackbox", "desk-mcp-coverage-shards", "unused-code", "release-dry-run"]) {
    assert.equal(jobs[id].if, "needs.quick-checks.outputs.code == 'true'", id)
  }
  assert.equal(jobs["offline-eval-tests"].if, "needs.quick-checks.outputs.evals == 'true'")
  // Only a pull request narrows: main and dispatches have no base, so everything runs there.
  const scope = jobs["quick-checks"].steps.find((step) => step.id === "scope")
  assert.equal(scope.env.BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}")
})

test("the Windows suite starts only through the Linux workflow, main-tests.yml or by hand, and a red main report follows a push", () => {
  const workflow = read("desk-windows-suite.yml")
  assert.equal("pull_request" in workflow.on, false, "a run of its own would not wait for the Ubuntu tests")
  for (const name of ["desk-windows-suite.yml", "desk-mcp-tests.yml"]) assert.equal("push" in read(name).on, false, `${name} would run beside main-tests.yml on every merge`)
  assert.ok("workflow_dispatch" in workflow.on)
  const report = workflow.jobs["report-main-health"]
  assert.equal(report.if, "${{ always() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}")
  assert.deepEqual(report.permissions, { actions: "read", contents: "read", issues: "write" })
  assert.match(report.steps.at(-1).run, /report-main-health\.sh "Windows suite" "\$RESULT" "\$RUN_URL" "\$GITHUB_SHA" "main-tests\.yml" "\$BASE"/u)
  const ciReport = read("desk-mcp-tests.yml").jobs["report-main-health"]
  assert.deepEqual(ciReport.permissions, { actions: "read", contents: "read", issues: "write" })
  assert.match(ciReport.steps.at(-1).run, /report-main-health\.sh "CI gate" "\$RESULT" "\$RUN_URL" "\$GITHUB_SHA" "main-tests\.yml" "\$BASE"/u)
})

// GitHub keeps one line per repository and runner name, oldest first, so main and its releases stood behind hundreds of pull request jobs
// (ourostack/.github#922). `ubuntu-26.04` and `windows-2025` are the same machines as the `-latest` names, in a line no pull request joins.
// A release has four short jobs in a row, so those have a third name and don't stand behind main's tests either.
test("main's tests, releases and the jobs that add up results don't wait in line with a pull request's tests", () => {
  const own = (linux) => `\${{ github.event_name == 'push' && 'ubuntu-26.04' || ${linux} }}`
  const both = "${{ github.event_name == 'push' && (matrix.os == 'windows-latest' && 'windows-2025' || 'ubuntu-26.04') || matrix.os }}"
  const shared = [own("'ubuntu-latest'"), own("matrix.runner"), both, "${{ github.event_name == 'push' && 'windows-2025' || 'windows-latest' }}"]
  for (const file of ["desk-mcp-tests.yml", "desk-windows-suite.yml"]) {
    for (const [id, job] of Object.entries(read(file).jobs)) {
      if (job.uses || id === "macos-checks") continue
      // These only add up what the others found, in under a minute. Behind the tests, a pull request that had failed waited half an hour more to say so.
      // The first two are what every test waits for, in under two minutes.
      if (file === "desk-mcp-tests.yml" && ["checkout-copy", "quick-checks", "desk-mcp-tests", "ci-gate", "windows-suite-result"].includes(id)) assert.equal(job["runs-on"], own("'ubuntu-24.04'"), id)
      else assert.ok(shared.includes(job["runs-on"]), `${file} ${id}: ${job["runs-on"]}`)
    }
  }
  for (const file of ["desk-release.yml", "main-tests.yml", "main-turn.yml", "rerun-lost-machine.yml", "ax-xray.yml", "validate-skills.yml"]) {
    for (const [id, job] of Object.entries(read(file).jobs)) if (!job.uses) assert.equal(job["runs-on"], "ubuntu-24.04", `${file} ${id}`)
  }
})

test("main's Linux test groups share machines, except in the runs that time each file, and every count is made the way its tests then run", () => {
  const { base, linux } = read("main-tests.yml").jobs
  assert.equal(base.outputs.share, "${{ steps.base.outputs.share }}")
  assert.equal(linux.with["share-machines"], "${{ needs.base.outputs.share == 'true' }}", "without an answer each group has its own machine")
  const marks = base.steps.slice(-2)
  for (const step of marks) assert.equal(step.if, "steps.base.outputs.share == 'false'", step.name)
  assert.equal(marks[1].with.name, "main-timing-run")
  const suite = read("desk-mcp-tests.yml")
  const { jobs } = suite
  const choice = "${{ github.event_name == 'pull_request' || inputs.share-machines || false }}"
  for (const id of ["shards", "windows-shards"]) assert.equal(jobs["quick-checks"].steps.find((step) => step.id === id).env.SHARE_MACHINES, choice, id)
  assert.equal(jobs["main-windows"].with["share-machines"], false, "a red main holds every release, so its Windows groups never share")
  assert.equal(jobs.windows.with["share-machines"], true)
  const windows = read("desk-windows-suite.yml")
  for (const { on } of [suite, windows]) assert.equal(on.workflow_call.inputs["share-machines"].default, false)
  const count = windows.jobs.scope.steps.find((step) => step.id === "shards")
  const run = windows.jobs["windows-suite"].steps.find((step) => step.name === "Run the suite (standard user)")
  for (const step of [count, run]) assert.equal(step.env.SHARE_MACHINES, "${{ inputs.share-machines || false }}", step.name)
  assert.match(run.run, /if \(\$env:SHARE_MACHINES -eq 'true'\) \{ \$command \+= ' --share' \}/u)
})
