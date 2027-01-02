// A Desk save always reaches the desk's main by itself, and when it cannot, everyone hears: every publication PR carries the
// merge-when-green label after policy qualification, a conflicting save is rebuilt on the newest main, a save that is
// already on main is closed as superseded with the evidence, and a save still unmerged after ten minutes is named in tool
// replies, boot and `drains status`. Real Git repositories; `gh` is a fake that merges into the bare origin.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, lstatSync, mkdirSync as fsMkdirSync, promises as fs, readFileSync, renameSync, symlinkSync, rmSync, writeFileSync } from "node:fs"
import { mkFakeRealRoot } from "../_fake_real_root.js"
import { removeTreeSync } from "../_remove_tree.js"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { publicationRecovery, publishPullRequest } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import * as syncWorker from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import * as savesModule from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { abandonedComment, allStuckSaves, hasSettledSave, repositoryOf, savesFor, settleSaves, settlementDiagnostic, stuckLine, stuckSaves, withStuckSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"

const MINUTE = 60_000
const upstream = { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" }
const policy = { schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }

function git(root, args) {
  const location = existsSync(path.join(root, "HEAD")) ? ["--git-dir", root] : ["-C", root]
  const result = spawnSync("git", [...location, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

// A bare origin whose main holds a log, and a desk clone of it.
async function world(label) {
  const origin = await mkTempRoot(`desk-saves-origin-${label}-`)
  git(origin, ["init", "-q", "--bare", "-b", "main"])
  const seed = await mkTempRoot(`desk-saves-seed-${label}-`)
  git(seed, ["clone", "-q", origin, "."])
  git(seed, ["config", "user.email", "test@example.com"])
  git(seed, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(seed, "log.md"), "# Log\n\n- first\n")
  await fs.mkdir(path.join(seed, ".desk"))
  await fs.writeFile(path.join(seed, ".desk", "publication.json"), JSON.stringify(policy))
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "seed"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const desk = await mkTempRoot(`desk-saves-desk-${label}-`)
  git(desk, ["clone", "-q", origin, "."])
  git(desk, ["config", "user.email", "test@example.com"])
  git(desk, ["config", "user.name", "Test"])
  git(desk, ["branch", "-q", "--set-upstream-to", "origin/main"])
  const state = await mkTempRoot(`desk-saves-state-${label}-`)
  return { origin, seed, desk, env: { ...process.env, XDG_STATE_HOME: state } }
}

async function appendTo(root, line, message) {
  await fs.appendFile(path.join(root, "log.md"), `${line}\n`)
  git(root, ["add", "log.md"])
  git(root, ["commit", "-q", "-m", message])
  return git(root, ["rev-parse", "HEAD"])
}

// A `gh` that keeps pull requests in memory and merges them into the bare origin's main by fast-forward.
function fakeGh(origin, options = {}) {
  const calls = []
  const prs = new Map()
  const fake = (command, args, spawnOptions) => {
    // Git is real; only the remote's address reads as a GitHub one.
    if (command === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/team/workspace.git\n", stderr: "" }
      return spawnSync(command, args, spawnOptions)
    }
    assert.equal(command, "gh")
    if (options.authFailed) return { status: 1, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" }
    calls.push(args)
    const ok = (value) => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value) })
    const main = () => git(origin, ["rev-parse", "refs/heads/main"])
    const byBranch = (branch) => [...prs.values()].find((pr) => pr.branch === branch)
    const byRef = (ref) => [...prs.values()].find((pr) => pr.url === ref || String(pr.number) === ref)
    if (args[0] === "label") return ok("")
    if (args[0] === "pr" && args[1] === "list" && !args.includes("--head")) {
      return ok([...prs.values()].filter((pr) => pr.state === "OPEN").map((pr) => ({ ...view(pr), headRefName: pr.branch, createdAt: new Date(Date.now() - 480 * 60_000).toISOString() })))
    }
    if (args[0] === "pr" && args[1] === "list") return ok(byBranch(args[args.indexOf("--head") + 1]) ? [view(byBranch(args[args.indexOf("--head") + 1]))] : [])
    if (args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      const number = prs.size + 1
      prs.set(number, { number, branch, url: `https://github.example/team/workspace/pull/${number}`, state: "OPEN", labels: [], head: git(origin, ["rev-parse", `refs/heads/${branch}`]) })
      return ok(prs.get(number).url)
    }
    if (args[0] === "pr" && args[1] === "edit") { byRef(args[2]).labels.push(args[args.indexOf("--add-label") + 1]); return ok("") }
    if (args[0] === "api" && args.some((arg) => /\/issues\/\d+\/labels$/u.test(arg))) {
      const pr = byRef(args.find((arg) => /\/issues\/\d+\/labels$/u.test(arg)).match(/issues\/(\d+)/u)[1])
      pr.labels.push(args[args.indexOf("-f") + 1].slice("labels[]=".length))
      return ok(pr.labels.map((name) => ({ name })))
    }
    if (args[0] === "pr" && args[1] === "merge") return options.autoMergeRefused ? { status: 1, stderr: "Auto merge is not allowed for this repository" } : ok("")
    if (args[0] === "pr" && args[1] === "view") return ok(view(byRef(args[2])))
    if (args[0] === "pr" && args[1] === "close") {
      const pr = byRef(args[2])
      pr.state = "CLOSED"
      pr.closedWith = args[args.indexOf("--comment") + 1]
      if (args.includes("--delete-branch")) git(origin, ["update-ref", "-d", `refs/heads/${pr.branch}`])
      return ok("")
    }
    if (args[0] === "api" && args.some((arg) => arg.includes("/rules/branches/"))) return ok([[]])
    if (args[0] === "api" && args.some((arg) => /\/branches\/[^/]+$/u.test(arg))) return ok({ protected: false })
    if (args[0] === "api" && args.some((arg) => arg.includes("/status?"))) return ok([{ statuses: [] }])
    if (args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) return ok([{ check_runs: [{ id: 7, name: "workspace-policy", status: options.pending ? "in_progress" : "completed", conclusion: options.pending ? null : options.failed ? "failure" : "success" }] }])
    if (args[0] === "api" && args.includes("PUT")) {
      const pr = byRef(args[args.findIndex((arg) => /\/pulls\/\d+\/merge$/u.test(arg))].match(/pulls\/(\d+)/u)[1])
      git(origin, ["update-ref", "refs/heads/main", pr.head, main()])
      pr.state = "MERGED"
      return ok({ merged: true, sha: pr.head })
    }
    assert.fail(`unexpected gh call: ${args.join(" ")}`)
  }
  // A pull request is conflicting when main no longer holds the commit it was built on.
  const view = (pr) => ({
    number: pr.number, url: pr.url, state: pr.state, isDraft: false, headRefOid: pr.head, baseRefName: "main", baseRefOid: main(),
    mergeCommit: pr.state === "MERGED" ? { oid: pr.head } : null,
    mergeable: git(origin, ["rev-parse", `${pr.head}^`]) === main() ? "MERGEABLE" : options.conflicting ? "CONFLICTING" : "MERGEABLE",
  })
  const main = () => git(origin, ["rev-parse", "refs/heads/main"])
  fake.calls = calls
  fake.prs = prs
  return fake
}

const clockOf = () => { let now = 0; return { now: () => (now += 100_000), sleep: () => {} } }

function publish({ desk, env, gh, head, onto, track = true, clock = clockOf() }) {
  return publishPullRequest({ git: runner(gh, desk), spawnGit: gh, root: desk, upstream, head, onto, policy, clock, ...(track ? { track: savesFor({ root: desk, env, now: Date.now }) } : {}) })
}

test("independent publication roots preserve unmatched card candidates and settle landed duplicates with evidence", async () => {
  const { origin, seed, desk, env } = await world("independent-roots")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const card = "work/saved/task.md"
  const text = "---\ntitle: saved\nstatus: processing\n---\n\nA card write that friction does not contain.\n"
  await fs.mkdir(path.dirname(path.join(desk, card)), { recursive: true })
  await fs.writeFile(path.join(desk, card), text)
  git(desk, ["add", card])
  git(desk, ["commit", "-q", "-m", "save card"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const options = { pending: true }
  const gh = fakeGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const first = gh.prs.get(1)

  await fs.mkdir(path.join(seed, "_meta"))
  await fs.writeFile(path.join(seed, "_meta", "friction.md"), "Unrelated friction.\n")
  git(seed, ["add", "_meta/friction.md"])
  git(seed, ["commit", "-q", "-m", "save friction"])
  const secondHead = git(seed, ["rev-parse", "HEAD"])
  options.pending = false
  publish({ desk: seed, env, gh, head: secondHead, onto })
  assert.equal(first.state, "OPEN", "root B must not close root A's unmatched candidate")
  assert.equal(git(origin, ["rev-parse", `refs/heads/${first.branch}`]), head)
  assert.equal(gh.prs.get(2).state, "MERGED")
  assert.notEqual(spawnSync("git", ["--git-dir", origin, "cat-file", "-e", `refs/heads/main:${card}`]).status, 0)
  assert.equal(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE })[0].url, first.url)

  await fs.mkdir(path.dirname(path.join(seed, card)), { recursive: true })
  await fs.writeFile(path.join(seed, card), text)
  git(seed, ["add", card])
  git(seed, ["commit", "-q", "-m", "land identical card"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const settled = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(settled.closed, [first.url])
  assert.match(first.closedWith, /Superseded: .*already on main.*work\/saved\/task\.md is identical on main/u)
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
  assert.notEqual(spawnSync("git", ["--git-dir", origin, "show-ref", "--verify", `refs/heads/${first.branch}`]).status, 0)
})

// #1749: a save whose exact content reached main as another commit is not "unmerged", and is settled without waiting for a later write.
test("a recorded save whose content reached main through another commit is not reported unmerged, and a sync schedules its settlement", async () => {
  const { origin, seed, desk, env } = await world("landed-elsewhere")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const card = "work/saved/task.md"
  const text = "---\ntitle: saved\n---\n\nLanded twice.\n"
  await fs.mkdir(path.dirname(path.join(desk, card)), { recursive: true })
  await fs.writeFile(path.join(desk, card), text)
  git(desk, ["add", card])
  git(desk, ["commit", "-q", "-m", "save card"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(origin, { pending: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const later = () => Date.now() + 60 * MINUTE
  const scheduled = []
  // Each sync is a minute later, so none reads the previous one's fetch as fresh.
  let tick = Date.now()
  const sync = () => { tick += MINUTE; return syncWorkspace({ scheduleDelivery: (options) => scheduled.push(options), root: desk, env, now: () => tick }) }

  await fs.mkdir(path.dirname(path.join(seed, card)), { recursive: true })
  await fs.writeFile(path.join(seed, card), "---\ntitle: saved\n---\n\nDifferent words.\n")
  git(seed, ["add", card])
  git(seed, ["commit", "-q", "-m", "differing card"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  await sync()
  assert.equal(stuckSaves({ root: desk, env, now: later }).length, 1, "differing content on main keeps the save listed")
  assert.equal(scheduled.length, 1, "this save's commit is still undelivered, so the worker runs as before")

  await fs.writeFile(path.join(seed, card), text)
  git(seed, ["add", card])
  git(seed, ["commit", "-q", "-m", "land identical card"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const unreadable = (command, args, options) => (command === "git" && args.includes("rev-parse") ? { status: 1, stdout: "", stderr: "" } : spawnSync(command, args, options))
  assert.equal(stuckSaves({ root: desk, env, now: later }).length, 1, "main not fetched yet: still listed")
  await sync()
  assert.equal(stuckSaves({ root: desk, env, now: later, spawnGit: unreadable }).length, 1, "an unreadable comparison stays listed")
  assert.equal(stuckSaves({ root: desk, env, now: later, spawnGit: () => { throw new Error("git is gone") } }).length, 1, "a failing comparison stays listed")
  assert.deepEqual(stuckSaves({ root: desk, env, now: later }), [], "proven equal to fetched main: not reported")
  assert.equal(gh.prs.get(1).state, "OPEN", "boot reads only; the worker closes the pull request")
  assert.equal(scheduled.length, 2)
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).closed, [gh.prs.get(1).url])
})

test("a sync with nothing to deliver schedules settlement only for a save fetched main already holds, and never when unreachable", async () => {
  const { origin, seed, desk, env } = await world("sync-settles")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- landed elsewhere", "save")
  const gh = fakeGh(origin, { pending: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  updateSyncStatus(desk, env, { delivered: [head] })
  const scheduled = []
  let tick = Date.now()
  const sync = (options = {}) => { tick += MINUTE; return syncWorkspace({ scheduleDelivery: (call) => scheduled.push(call), root: desk, env, now: () => tick, ...options }) }
  await sync()
  assert.equal(scheduled.length, 0, "a waiting save is not on main, so nothing to settle and no worker per sync")

  // Main gains every line the save adds, in another order and file shape: settlement may close it, boot must not hide it.
  await appendTo(seed, "- other", "another")
  await appendTo(seed, "- landed elsewhere", "same line, different file")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  await sync()
  assert.equal(scheduled.length, 0, "only exact content counts as proof before settlement")
  assert.equal(stuckSaves({ root: desk, env, now: () => tick + 60 * MINUTE }).length, 1)

  const identical = await world("sync-settles-identical")
  const same = await appendTo(identical.desk, "- landed elsewhere", "save")
  const gh2 = fakeGh(identical.origin, { pending: true })
  assert.throws(() => publish({ desk: identical.desk, env: identical.env, gh: gh2, head: same, onto: git(identical.desk, ["rev-parse", "HEAD~1"]) }), /checks still missing or pending/u)
  updateSyncStatus(identical.desk, identical.env, { delivered: [same] })
  await appendTo(identical.seed, "- landed elsewhere", "same content, another commit")
  git(identical.seed, ["push", "-q", "origin", "HEAD:main"])
  const again = (options) => { tick += MINUTE; return syncWorkspace({ scheduleDelivery: (call) => scheduled.push(call), root: identical.desk, env: identical.env, now: () => tick, ...options }) }
  await again()
  assert.equal(scheduled.length, 1, "diverged checkout with nothing undelivered")
  git(identical.desk, ["reset", "-q", "--hard", "origin/main"])
  await again()
  assert.equal(scheduled.length, 2, "checkout exactly at main")
  git(identical.desk, ["remote", "set-url", "origin", "/nonexistent/remote.git"])
  await again()
  assert.equal(scheduled.length, 2, "an unreachable remote cannot settle anything")
})

// #1749 review: only exact path identity hides a save; mode changes and failed reads do not, a deletion main also made does.
test("boot hides a landed save only on exact path identity: modes and failed reads keep it listed, a shared deletion hides it", async () => {
  const later = () => Date.now() + 60 * MINUTE
  let tick = Date.now()
  const fetchMain = (desk, env) => { tick += MINUTE; return syncWorkspace({ scheduleDelivery: () => {}, root: desk, env, now: () => tick }) }
  const failing = (needle) => (command, args, options) => (command === "git" && args.includes(needle) ? { status: 1, stdout: "", stderr: "" } : spawnSync(command, args, options))

  const modes = await world("mode-only")
  const onto = git(modes.desk, ["rev-parse", "HEAD"])
  git(modes.desk, ["update-index", "--chmod=+x", "log.md"])
  git(modes.desk, ["commit", "-q", "-m", "make executable"])
  const head = git(modes.desk, ["rev-parse", "HEAD"])
  assert.throws(() => publish({ desk: modes.desk, env: modes.env, gh: fakeGh(modes.origin, { pending: true }), head, onto }), /checks still missing or pending/u)
  await fs.writeFile(path.join(modes.seed, "other.md"), "unrelated\n")
  git(modes.seed, ["add", "other.md"])
  git(modes.seed, ["commit", "-q", "-m", "main moves on"])
  git(modes.seed, ["push", "-q", "origin", "HEAD:main"])
  await fetchMain(modes.desk, modes.env)
  assert.equal(git(modes.desk, ["rev-parse", "origin/main"]), git(modes.origin, ["rev-parse", "refs/heads/main"]), "main was fetched")
  assert.equal(git(modes.desk, ["rev-parse", "origin/main:log.md"]), git(modes.desk, ["rev-parse", `${head}:log.md`]), "main holds the same blob under another mode")
  assert.equal(stuckSaves({ root: modes.desk, env: modes.env, now: later }).length, 1, "same blob text on main but a mode-only change is not on main")

  const gone = await world("shared-deletion")
  await fs.writeFile(path.join(gone.desk, "gone.md"), "bye\n")
  git(gone.desk, ["add", "gone.md"])
  git(gone.desk, ["commit", "-q", "-m", "add gone"])
  git(gone.desk, ["push", "-q", "origin", "HEAD:main"])
  const base = git(gone.desk, ["rev-parse", "HEAD"])
  git(gone.desk, ["rm", "-q", "gone.md"])
  git(gone.desk, ["commit", "-q", "-m", "delete gone"])
  const deletion = git(gone.desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(gone.origin, { pending: true })
  assert.throws(() => publish({ desk: gone.desk, env: gone.env, gh, head: deletion, onto: base }), /checks still missing or pending/u)
  git(gone.seed, ["pull", "-q", "origin", "main"])
  git(gone.seed, ["rm", "-q", "gone.md"])
  git(gone.seed, ["commit", "-q", "-m", "delete gone elsewhere"])
  git(gone.seed, ["push", "-q", "origin", "HEAD:main"])
  await fetchMain(gone.desk, gone.env)
  assert.deepEqual(stuckSaves({ root: gone.desk, env: gone.env, now: later }), [], "main also deleted it")
  // Pathspec metacharacters are literal: main keeps `a[1].md` and lost only `a1.md`, so the save's deletion of `a[1].md` is not on main.
  const glob = await world("literal-path")
  for (const name of ["a[1].md", "a1.md"]) await fs.writeFile(path.join(glob.desk, name), `${name}\n`)
  git(glob.desk, ["add", "."])
  git(glob.desk, ["commit", "-q", "-m", "add both"])
  git(glob.desk, ["push", "-q", "origin", "HEAD:main"])
  const globBase = git(glob.desk, ["rev-parse", "HEAD"])
  git(glob.desk, ["rm", "-q", "a[1].md"])
  git(glob.desk, ["commit", "-q", "-m", "delete bracket file"])
  assert.throws(() => publish({ desk: glob.desk, env: glob.env, gh: fakeGh(glob.origin, { pending: true }), head: git(glob.desk, ["rev-parse", "HEAD"]), onto: globBase }), /checks still missing or pending/u)
  git(glob.seed, ["pull", "-q", "origin", "main"])
  git(glob.seed, ["rm", "-q", "a1.md"])
  git(glob.seed, ["commit", "-q", "-m", "delete the sibling only"])
  git(glob.seed, ["push", "-q", "origin", "HEAD:main"])
  await fetchMain(glob.desk, glob.env)
  assert.equal(stuckSaves({ root: glob.desk, env: glob.env, now: later }).length, 1, "a literal path main still holds is not absent")
  for (const needle of ["ls-tree", "--raw"]) {
    assert.equal(stuckSaves({ root: gone.desk, env: gone.env, now: later, spawnGit: failing(needle) }).length, 1, `a failed ${needle} read proves nothing, so the save stays listed`)
  }
})

test("a save whose head main contains, whose commit is gone, or whose main cannot be read is judged on local reads only", async () => {
  const later = () => Date.now() + 60 * MINUTE
  const { origin, desk, env } = await world("ancestor-and-unreadable")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- fast-forwarded", "save")
  assert.throws(() => publish({ desk, env, gh: fakeGh(origin, { pending: true }), head, onto }), /checks still missing or pending/u)
  const failing = (needle) => (command, args, options) => (command === "git" && args.includes(needle) ? { status: 1, stdout: "", stderr: "" } : spawnSync(command, args, options))
  const unfetched = () => stuckSaves({ root: desk, env, now: later, spawnGit: failing("--verify") }).length
  git(desk, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["fetch", "-q", "origin"])
  assert.equal(hasSettledSave({ root: desk, env }), true, "the save is an ancestor of fetched main; the real git runs by default")
  assert.deepEqual(stuckSaves({ root: desk, env, now: later }), [])
  assert.equal(unfetched(), 1, "an unreadable main proves nothing")
  assert.equal(stuckSaves({ root: desk, env, now: later, spawnGit: failing("-e") }).length, 1, "a save commit that is gone from the checkout proves nothing")
})

// #1749 review: the worker a landed save schedules settles every recorded save, so each must meet the same exact-proof guards.
test("the scheduled worker closes only the save main holds exactly; a mode-only save or one whose reads fail stays open", async () => {
  const { origin, seed, desk, env } = await world("worker-coexisting")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const options = { pending: true }
  const gh = fakeGh(origin, options)
  const savedFile = async (name, text) => { await fs.writeFile(path.join(desk, name), text); git(desk, ["add", name]); git(desk, ["commit", "-q", "-m", `save ${name}`]); return git(desk, ["rev-parse", "HEAD"]) }
  const landed = await savedFile("landed.md", "landed\n")
  assert.throws(() => publish({ desk, env, gh, head: landed, onto }), /checks still missing or pending/u)
  await fs.writeFile(path.join(seed, "mode.md"), "same text\n")
  git(seed, ["add", "mode.md"])
  git(seed, ["commit", "-q", "-m", "main has mode.md"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["fetch", "-q", "origin"])
  git(desk, ["reset", "-q", "--hard", "origin/main"])
  const mainWithMode = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["update-index", "--chmod=+x", "mode.md"])
  git(desk, ["commit", "-q", "-m", "make mode.md executable"])
  const modeOnly = git(desk, ["rev-parse", "HEAD"])
  assert.throws(() => publish({ desk, env, gh, head: modeOnly, onto: mainWithMode }), /checks still missing or pending/u)
  await fs.writeFile(path.join(seed, "landed.md"), "landed\n")
  git(seed, ["add", "landed.md"])
  git(seed, ["commit", "-q", "-m", "landed.md arrives through another commit"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const [landedPr, modePr] = [...gh.prs.values()]
  assert.notEqual(landedPr.url, modePr.url)

  const failing = (needle) => (command, args, options) => (command === "git" && args.includes(needle) ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  const clock = clockOf()
  for (const needle of ["diff-tree", "ls-tree"]) {
    assert.deepEqual(settleSaves({ root: desk, env, spawnGit: failing(needle), clock }).closed, [], `a failed ${needle} read closes nothing`)
  }

  // Either side of the landed file's blob failing to read is no proof, while the other side reads fine.
  const blobFailing = (side) => (command, args, options) => (command === "git" && args.includes("blob") && args.at(-1).startsWith(`${landed}:`) === (side === "head") ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  for (const side of ["head", "main"]) {
    assert.deepEqual(settleSaves({ root: desk, env, spawnGit: blobFailing(side), clock }).closed, [], `a failed ${side} blob read closes nothing`)
  }

  const scheduled = []
  let tick = Date.now()
  await syncWorkspace({ scheduleDelivery: (options) => scheduled.push(options), root: desk, env, now: () => (tick += MINUTE) })
  assert.equal(scheduled.length, 1, "the landed save schedules the worker")
  // The mode-only save is left to qualification, which ends the worker once its checks fail.
  const result = await runPushWorker({ ...scheduled[0], spawnGit: gh, retryDelaysMs: [1], publicationClock: clockOf(), clock: { now: Date.now, sleep: async () => { options.pending = false; options.failed = true } }, fileProblem: () => assert.fail("not a Desk defect") })
  assert.equal(result.result, "blocked")
  assert.equal(gh.prs.get(1).state, "CLOSED", "the exactly-landed save is closed")
  assert.equal(gh.prs.get(2).state, "OPEN", "the mode-only save is not on main")
  const recorded = readSyncStatus({ root: desk, env }).unmerged_saves.map((save) => save.url)
  assert.ok(!recorded.includes(landedPr.url) && recorded.includes(modePr.url), "the closed save is forgotten and the mode-only save stays recorded")
})

test("publication qualifies its checks and merges without asking gh for auto-merge", async () => {
  const { origin, desk, env } = await world("refused")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- second", "save")
  const gh = fakeGh(origin, { autoMergeRefused: true })
  const done = publish({ desk, env, gh, head, onto })
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), head)
  assert.deepEqual(gh.prs.get(1).labels, ["merge-when-green"])
  assert.equal(done.receipt.labelled, true)
  assert.ok(!gh.calls.some((args) => args[0] === "pr" && args[1] === "merge"), "only the qualified exact-head merge is requested")
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [], "a merged save is no longer waiting")
})

test("settlement requalifies a recorded nonconflicting save after its checks finish", async () => {
  const { origin, desk, env } = await world("eventual")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- delayed check", "save")
  const options = { pending: true }
  const gh = fakeGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  assert.deepEqual(gh.prs.get(1).labels, [])
  const waiting = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(waiting.waiting, [gh.prs.get(1).url])
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), onto)
  options.pending = false
  const settled = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(settled.waiting, [])
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), head)
  assert.equal(gh.prs.get(1).state, "MERGED")
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
})

test("the background worker keeps qualifying pending checks beyond its network retry budget", async () => {
  for (const retryDelaysMs of [[1], []]) {
    const { origin, desk, env } = await world("worker-eventual")
    const head = await appendTo(desk, "- delayed check", "save")
    const options = { pending: true }
    const gh = fakeGh(origin, options)
    let retries = 0
    const result = await runPushWorker({
      root: desk, env, spawnGit: gh, debounceMs: 0, retryDelaysMs,
      publicationClock: clockOf(),
      clock: { now: Date.now, sleep: async (ms) => { if (ms === (retryDelaysMs[0] ?? 60_000) && ++retries === 3) options.pending = false } },
      fileProblem: () => assert.fail("pending checks are not a Desk defect"),
    })

    assert.equal(result.result, "ok")
    assert.equal(retries, 3)
    assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), head)
    assert.equal(gh.prs.get(1).state, "MERGED")
  }
})

test("a pending-check worker stops with a visible failure when checks fail or authentication is refused", async () => {
  for (const failure of ["failed", "authFailed"]) {
    const { origin, desk, env } = await world("worker-failed")
    await appendTo(desk, "- cannot qualify", "save")
    const options = { pending: true }
    const gh = fakeGh(origin, options)
    let retries = 0
    const result = await runPushWorker({
      root: desk, env, spawnGit: gh, debounceMs: 0, retryDelaysMs: [1],
      publicationClock: clockOf(),
      clock: { now: Date.now, sleep: async (ms) => {
        if (ms === 1) { retries++; options.pending = false; options[failure] = true }
      } },
      fileProblem: () => assert.fail("failed qualification is not a Desk defect"),
    })
    assert.equal(result.result, "blocked")
    assert.equal(retries, 1, "a permanent refusal must not inherit pending-check retries")
    const status = readSyncStatus({ root: desk, env })
    assert.match(status.error, failure === "failed" ? /failed \(FAILURE\)/u : /gh auth status/u)
    assert.notEqual(status.publication?.pending_checks, true)
    assert.equal(gh.prs.get(1).state, "OPEN")
    assert.deepEqual(gh.prs.get(1).labels, [])
  }
})

test("a conflicting append is rebuilt on the newest main and merged, and the old pull request is closed", async () => {
  const { origin, seed, desk, env } = await world("conflict")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- mine", "save")
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), onto, "the save is not on main yet")
  await appendTo(seed, "- theirs", "another save")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const green = fakeGh(origin, { conflicting: true })
  green.prs.set(1, gh.prs.get(1))
  const outcome = settleSaves({ root: desk, env, spawnGit: green, clock: clockOf() })
  assert.deepEqual(outcome.rebased, ["https://github.example/team/workspace/pull/1"])
  const log = git(origin, ["show", "refs/heads/main:log.md"])
  assert.match(log, /- mine/u)
  assert.match(log, /- theirs/u)
  assert.equal(green.prs.get(1).state, "CLOSED")
  assert.match(green.prs.get(1).closedWith, /Rebased onto .* as https:\/\/github\.example\/team\/workspace\/pull\/2/u)
  assert.deepEqual(green.prs.get(2).labels, ["merge-when-green"])
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
})

test("a card write doesn't wait minutes for the history of an earlier conflicting save; the worker does (#4489)", async () => {
  const { origin, seed, desk, env } = await world("slow-history")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- mine", "save")
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  await appendTo(seed, "- theirs", "another save")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const green = fakeGh(origin, { conflicting: true })
  green.prs.set(1, gh.prs.get(1))
  const limits = []
  const slow = (command, args, options) => {
    if (command !== "git" || !args.includes("log") || !args.includes("--raw") || !args.includes("-m")) return green(command, args, options)
    limits.push(options.timeout)
    return options.timeout >= 240_000 ? green(command, args, options) : { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
  }
  const url = "https://github.example/team/workspace/pull/1"
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: slow, clock: clockOf() }).waiting, [url])
  assert.equal(limits.length, 1)
  assert.ok(limits[0] <= 60_000, `waited up to ${limits[0]} ms`)
  assert.equal(green.prs.get(1).state, "OPEN")

  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: slow, clock: clockOf(), patient: true }).rebased, [url])
  const log = git(origin, ["show", "refs/heads/main:log.md"])
  for (const line of ["- mine", "- theirs"]) assert.equal(log.split(line).length, 2, line)
})

test("a superseded save whose close is refused stays recorded and waiting", async () => {
  const { origin, seed, desk, env } = await world("superseded-refused")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- same line", "save")
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  await appendTo(seed, "- same line", "another save said it first")
  await appendTo(seed, "- later", "and a later one")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const refusing = (command, args, options) => (command === "gh" && args[1] === "close" ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  const outcome = settleSaves({ root: desk, env, spawnGit: refusing, clock: clockOf() })
  assert.deepEqual(outcome.closed, [])
  assert.deepEqual(outcome.waiting, ["https://github.example/team/workspace/pull/1"])
  assert.equal(gh.prs.get(1).state, "OPEN")
})

test("a save already on main is closed as superseded with the evidence", async () => {
  const { origin, seed, desk, env } = await world("superseded")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- same line", "save")
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  await appendTo(seed, "- same line", "another save said it first")
  await appendTo(seed, "- later", "and a later one")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const outcome = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(outcome.closed, ["https://github.example/team/workspace/pull/1"])
  assert.equal(gh.prs.get(1).state, "CLOSED")
  assert.match(gh.prs.get(1).closedWith, /Superseded: this save is already on main/u)
  assert.match(gh.prs.get(1).closedWith, /every line the save adds to log\.md is already on main/u)
  assert.equal(gh.prs.size, 1, "no new pull request is opened for it")
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
})
