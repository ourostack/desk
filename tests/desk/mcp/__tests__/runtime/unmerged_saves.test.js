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

test("a save unmerged past ten minutes is named in tool replies, boot and drains status", async () => {
  const { origin, desk, env } = await world("stuck")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- waiting", "save")
  const gh = fakeGh(origin, { pending: true })
  const started = Date.now()
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const url = "https://github.example/team/workspace/pull/1"
  const at = (minutes) => () => started + minutes * MINUTE
  assert.deepEqual(stuckSaves({ root: desk, env, now: at(9) }), [], "nothing is loud before ten minutes")
  const [stuck] = stuckSaves({ root: desk, env, now: at(11) })
  assert.equal(stuck.url, url)
  assert.ok(stuck.minutes >= 10)

  const reply = withStuckSaves({ status: "committed", desk_note: "pushing in the background" }, { root: desk, env, now: at(11) })
  assert.equal(reply.desk_unmerged_saves[0].pr, url)
  assert.match(reply.desk_unmerged_note, /not on main after \d+ min: https:\/\/github\.example\/team\/workspace\/pull\/1/u)
  assert.deepEqual(withStuckSaves({ status: "committed" }, { root: desk, env, now: at(9) }), { status: "committed" })

  const boot = formatBootText({ status: "ready", unmerged_saves: [{ url, minutes: 11 }] })
  assert.match(boot, /## Unmerged saves\n\n- https:\/\/github\.example\/team\/workspace\/pull\/1: not on main after 11 min/u)

  assert.equal(allStuckSaves({ env, now: at(11) })[0].url, url)
  const out = []
  const code = await runDrainsCli({ argv: ["status"], script: path.resolve("plugins/desk/mcp/scripts/drains.js"), env, now: at(11), io: { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } } })
  assert.equal(code, 0)
  assert.ok(JSON.parse(out.join("")).status.some((line) => line.startsWith("unmerged save: ") && line.includes(url)))
})

// Saves that cannot be settled stay recorded and named; each way out is exercised here.
test("settling leaves a save it cannot settle recorded, and forgets one that is gone", async () => {
  const { origin, seed, desk, env } = await world("waiting")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(origin, { pending: true })
  const head = await appendTo(desk, "- unique", "save")
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const url = "https://github.example/team/workspace/pull/1"
  const settle = (spawn, extra = {}) => settleSaves({ root: desk, env, spawnGit: spawn, clock: clockOf(), ...extra })
  const failing = (match) => (command, args, options) => (match(command, args) ? { status: 1 } : gh(command, args, options))

  // No fetch, no unreadable PR, nothing superseded and nothing conflicting: waiting each time.
  assert.deepEqual(settle(failing((command, args) => command === "git" && args.includes("fetch"))).waiting, [url])
  assert.deepEqual(settle(failing((command, args) => command === "gh" && args[1] === "view")).waiting, [url])
  assert.deepEqual(settle(gh).waiting, [url])
  const garbled = (command, args, options) => (command === "gh" && args[1] === "view" ? { status: 0, stdout: "not json" } : gh(command, args, options))
  assert.deepEqual(settle(garbled).waiting, [url])

  // The save's head is fetched from its branch when this clone lacks it.
  git(desk, ["reset", "-q", "--hard", onto])
  for (const ref of git(desk, ["for-each-ref", "--format=%(refname)", "refs/heads/desk", "refs/remotes/origin/desk"]).split("\n").filter(Boolean)) git(desk, ["update-ref", "-d", ref])
  git(desk, ["reflog", "expire", "--expire=now", "--all"])
  git(desk, ["gc", "-q", "--prune=now"])
  assert.deepEqual(settle(gh).waiting, [url])

  // A PR that closed on its own is forgotten.
  gh.prs.get(1).state = "CLOSED"
  assert.deepEqual(settle(gh), { closed: [], rebased: [], waiting: [] })
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
  assert.deepEqual(settle(gh), { closed: [], rebased: [], waiting: [] })
})

test("a save that main already contains is forgotten, and a failed close keeps it recorded", async () => {
  const { origin, seed, desk, env } = await world("merged")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(origin, { pending: true })
  const head = await appendTo(desk, "- landed", "save")
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const url = "https://github.example/team/workspace/pull/1"
  await appendTo(seed, "- landed", "another save said it first")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const refusing = (command, args, options) => (command === "gh" && args[1] === "close" ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: refusing, clock: clockOf() }).waiting, [url])
  git(origin, ["update-ref", "refs/heads/main", head])
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }), { closed: [], rebased: [], waiting: [] })
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
})

test("a deleted file and re-set frontmatter count as superseded only when main agrees", async () => {
  const { origin, seed, desk, env } = await world("kinds")
  // Main's later commits carry a later date than the save's.
  const later = new Date(Date.now() + 3600_000).toISOString()
  const write = async (root, file, text) => {
    await fs.writeFile(path.join(root, file), text)
    git(root, ["add", file])
    process.env.GIT_COMMITTER_DATE = later
    try { git(root, ["commit", "-q", "-m", `write ${file}`]) } finally { delete process.env.GIT_COMMITTER_DATE }
  }
  await write(seed, "gone.md", "x\n")
  await write(seed, "card.md", "---\nstatus: open\n---\nbody\n")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["pull", "-q", "--ff-only"])
  const onto = git(desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(origin, { pending: true })
  git(desk, ["rm", "-q", "gone.md"])
  await fs.writeFile(path.join(desk, "card.md"), "---\nstatus: done\n---\nbody\n")
  git(desk, ["add", "card.md"])
  git(desk, ["commit", "-q", "-m", "save"])
  const head = git(desk, ["rev-parse", "HEAD"])
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const url = "https://github.example/team/workspace/pull/1"

  // Main still has gone.md: not superseded.
  await write(seed, "card.md", "---\nstatus: cancelled\n---\nbody\n")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).waiting, [url])
  // Main deleted it too, and set the field again after the save: superseded.
  git(seed, ["rm", "-q", "gone.md"])
  git(seed, ["commit", "-q", "-m", "gone"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const outcome = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(outcome.closed, [url])
  assert.match(gh.prs.get(1).closedWith, /gone\.md is absent on main/u)
})

test("a conflicting save that cannot be rebuilt waits, and one whose new PR is still open is still replaced", async () => {
  const { origin, seed, desk, env } = await world("rebuild")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  const head = await appendTo(desk, "- mine", "save")
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const url = "https://github.example/team/workspace/pull/1"
  await appendTo(seed, "- theirs", "another save")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  // Rebuilding the new PR fails before GitHub makes it: the old one stays.
  const noCreate = (command, args, options) => (command === "gh" && args[1] === "create" ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: noCreate, clock: clockOf() }).waiting, [url])
  // A close that GitHub refuses leaves the old one waiting, though its replacement is made and recorded.
  const refusing = (command, args, options) => (command === "gh" && args[1] === "close" ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: refusing, clock: clockOf() }).waiting, [url])
  assert.equal(gh.prs.get(2).state, "OPEN")
  // The close goes through on the next settle; the replacement's checks are still pending, so it stays recorded.
  const outcome = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(outcome.rebased, [url])
  assert.equal(gh.prs.get(1).state, "CLOSED")
  assert.ok(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }).length > 0)
})

test("a policy-less or unreadable-policy repository leaves any save waiting without merge triggers", async () => {
  for (const conflicting of [true, false]) {
    const { origin, seed, desk, env } = await world("nopolicy")
    const onto = git(desk, ["rev-parse", "HEAD"])
    const gh = fakeGh(origin, { pending: true, conflicting })
    const head = await appendTo(desk, "- mine", "save")
    assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
    git(seed, ["pull", "-q", "origin", "main"])
    git(seed, ["rm", "-q", "-r", ".desk"])
    await appendTo(seed, "- theirs", "another save and no policy")
    git(seed, ["push", "-q", "origin", "HEAD:main"])
    assert.equal(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).waiting.length, 1)
    await fs.writeFile(path.join(seed, ".desk-x"), "")
    await fs.mkdir(path.join(seed, ".desk"))
    await fs.writeFile(path.join(seed, ".desk", "publication.json"), "{")
    git(seed, ["add", "."])
    git(seed, ["commit", "-q", "-m", "broken policy"])
    git(seed, ["push", "-q", "origin", "HEAD:main"])
    assert.equal(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).waiting.length, 1)
    assert.deepEqual(gh.prs.get(1).labels, [])
  }
})

test("a PR a rebuild replaced is closed as superseded or as rebuilt", () => {
  assert.match(abandonedComment({ target: "a".repeat(40), branch: "main" }), /Superseded: .* landed it directly or left nothing to add/u)
  assert.match(abandonedComment({ target: "a".repeat(40), branch: "main", publication: { url: "https://github.example/x/y/pull/9" } }), /Rebuilt on the newest main as https:\/\/github\.example\/x\/y\/pull\/9/u)
})

test("a settle that throws, an unreadable state, a corrupt status file and a non-object reply never break the caller", async () => {
  const { origin, desk, env } = await world("hostile")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const gh = fakeGh(origin, { pending: true })
  const head = await appendTo(desk, "- unique", "save")
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  const exploding = () => { throw new Error("spawn failed") }
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: exploding }), { closed: [], rebased: [], waiting: [] })

  // With two waiting saves, the one waiting longest is named first.
  savesFor({ root: desk, env, now: () => Date.now() - 30 * MINUTE }).record({ url: "https://github.example/team/workspace/pull/0", head, branch: "b", base: "main" })
  const later = () => Date.now() + 60 * MINUTE
  assert.deepEqual(stuckSaves({ root: desk, env, now: later }).map((save) => save.url.split("/").pop()), ["0", "1"])
  assert.deepEqual(allStuckSaves({ env, now: later }).map((save) => save.url.split("/").pop()), ["0", "1"])

  const dir = path.join(resolveDeskStateDir({ env }), "sync")
  await fs.writeFile(path.join(dir, "corrupt.status.json"), "{")
  assert.equal(allStuckSaves({ env, now: later }).length, 2, "the readable desk is still reported")
  assert.deepEqual(allStuckSaves({ env: { ...env, XDG_STATE_HOME: path.join(env.XDG_STATE_HOME, "missing") }, now: Date.now }), [])

  const blocked = path.join(env.XDG_STATE_HOME, "blocked")
  await fs.writeFile(blocked, "a file where the state directory should be")
  const hostile = { ...env, XDG_STATE_HOME: blocked }
  const receipt = { url: "https://github.example/team/workspace/pull/1", head, branch: "b", base: "main" }
  const track = savesFor({ root: desk, env: hostile, now: Date.now })
  track.record(receipt)
  track.clear(receipt)
  assert.deepEqual(stuckSaves({ root: desk, env: hostile, now: Date.now }), [])
  for (const reply of [null, "text", ["a"]]) assert.equal(withStuckSaves(reply, { root: desk, env }), reply)
  const noDesk = { status: "error" }
  assert.equal(withStuckSaves(noDesk, { root: undefined, env }), noDesk, "a call with no desk root has no saves to name")
})

test("a conflict Desk cannot resolve leaves the save waiting", async () => {
  const { origin, seed, desk, env } = await world("truecon")
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  await fs.writeFile(path.join(seed, "app.json"), "{}\n")
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "app"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["pull", "-q", "--ff-only"])
  await fs.writeFile(path.join(desk, "app.json"), "{\"a\":1}\n")
  git(desk, ["commit", "-q", "-am", "save"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const onto = git(desk, ["rev-parse", "HEAD^"])
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  await fs.writeFile(path.join(seed, "app.json"), "{\"b\":2}\n")
  git(seed, ["commit", "-q", "-am", "same line, different words"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).waiting, ["https://github.example/team/workspace/pull/1"])
  assert.equal(gh.prs.size, 1, "no second pull request is opened for a save that cannot be rebuilt")
})

// A pull request this desk never recorded (another machine's save, or a lost record) is found by looking at the repository.
async function unrecordedConflict(label, { mine, theirs }) {
  const { origin, seed, desk, env } = await world(label)
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await mine(desk)
  assert.throws(() => publish({ desk, env, gh, head, onto, track: false }), /checks still missing or pending/u)
  await theirs(seed)
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [], "nothing on this machine knows the pull request")
  return { origin, desk, env, gh, url: "https://github.example/team/workspace/pull/1" }
}

test("a publication whose publisher stopped before arming it is finished by settlement once it has been open past ten minutes", async () => {
  const { origin, desk, env } = await world("stranded")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- stranded", "save")
  const options = { pending: true }
  const gh = fakeGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto, track: false }), /checks still missing or pending/u)
  options.pending = false
  const fresh = (command, args, spawnOptions) => {
    const result = gh(command, args, spawnOptions)
    if (command === "gh" && args[1] === "list" && !args.includes("--head")) return { ...result, stdout: JSON.stringify(JSON.parse(result.stdout).map((pr) => ({ ...pr, createdAt: new Date().toISOString() }))) }
    return result
  }
  settleSaves({ root: desk, env, spawnGit: fresh, clock: clockOf() })
  assert.equal(gh.prs.get(1).state, "OPEN", "a pull request opened moments ago is left to its publisher")
  settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.equal(gh.prs.get(1).state, "MERGED")
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), head)
})

test("a conflicting log append nobody recorded is found, rebuilt on main and its old pull request closed", async () => {
  const { origin, desk, env, gh, url } = await unrecordedConflict("sweep-append", {
    mine: (desk) => appendTo(desk, "- mine", "save"),
    theirs: (seed) => appendTo(seed, "- theirs", "another save"),
  })
  const green = fakeGh(origin, { conflicting: true })
  green.prs.set(1, gh.prs.get(1))
  const outcome = settleSaves({ root: desk, env, spawnGit: green, clock: clockOf() })
  assert.deepEqual(outcome.rebased, [url])
  assert.equal(green.prs.get(1).state, "CLOSED")
  assert.match(green.prs.get(1).closedWith, /Rebased onto .* as https:\/\/github\.example\/team\/workspace\/pull\/2/u)
  const log = git(origin, ["show", "refs/heads/main:log.md"])
  assert.match(log, /- theirs\n- mine$/u, "both entries are on main")
})

test("a duplicate save nobody recorded is closed as superseded with a link to where its content lives", async () => {
  const { origin, desk, env, gh, url } = await unrecordedConflict("sweep-duplicate", {
    mine: (desk) => appendTo(desk, "- same entry", "save"),
    theirs: async (seed) => { await appendTo(seed, "- same entry", "the same entry, saved elsewhere"); await appendTo(seed, "- later", "later") },
  })
  const outcome = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(outcome.closed, [url])
  assert.equal(gh.prs.get(1).state, "CLOSED")
  const main = git(origin, ["rev-parse", "refs/heads/main"])
  assert.match(gh.prs.get(1).closedWith, new RegExp(`Superseded.*https://github\\.example/team/workspace/blob/${main}/log\\.md`, "u"))
  assert.equal(gh.prs.size, 1, "no replacement is opened")
})

test("a real content conflict nobody recorded stays open and is reported with its file", async () => {
  const { desk, env, gh, url } = await unrecordedConflict("sweep-content", {
    mine: async (desk) => {
      await fs.writeFile(path.join(desk, "app.json"), "{\"a\":1}\n")
      git(desk, ["add", "."])
      git(desk, ["commit", "-q", "-m", "save"])
      return git(desk, ["rev-parse", "HEAD"])
    },
    theirs: async (seed) => {
      await fs.writeFile(path.join(seed, "app.json"), "{\"b\":2}\n")
      git(seed, ["add", "."])
      git(seed, ["commit", "-q", "-m", "other"])
    },
  })
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).waiting, [url])
  assert.equal(gh.prs.get(1).state, "OPEN")
  assert.equal(gh.prs.size, 1)
  const [stuck] = stuckSaves({ root: desk, env, now: Date.now })
  assert.equal(stuck.url, url)
  assert.match(stuckLine(stuck), /conflicts with main in app\.json/u)
  const reply = withStuckSaves({}, { root: desk, env, now: Date.now })
  assert.deepEqual(reply.desk_unmerged_saves[0].conflicts, ["app.json"])
  assert.match(formatBootText({ unmerged_saves: [stuck] }), /not on main after \d+ min, conflicting with main in app\.json\./u)
})

test("a pull request list GitHub cannot give, a non-GitHub remote and other pull requests leave the sweep harmless", async () => {
  const { origin, desk, env, gh, url } = await unrecordedConflict("sweep-quiet", {
    mine: (desk) => appendTo(desk, "- mine", "save"),
    theirs: (seed) => appendTo(seed, "- theirs", "another save"),
  })
  gh.prs.set(9, { number: 9, branch: "feature/x", url: "https://github.example/team/workspace/pull/9", state: "OPEN", labels: [], head: gh.prs.get(1).head })
  const unlisted = (command, args, options) => (command === "gh" && args[1] === "list" ? { status: 1, stdout: "", stderr: "" } : gh(command, args, options))
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: unlisted, clock: clockOf() }), { closed: [], rebased: [], waiting: [] })
  // Only the desk/publish branch is taken up, not another pull request that conflicts.
  const local = (command, args, options) => (command === "git" && args.includes("get-url") ? { status: 0, stdout: `${origin}\n`, stderr: "" } : gh(command, args, options))
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: local, clock: clockOf() }).rebased, [])
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() }).rebased, [url])
  assert.equal(gh.prs.get(9).state, "OPEN")
})

test("a duplicate save is closed as superseded even when the remote is not a GitHub address", async () => {
  const { origin, desk, env, gh, url } = await unrecordedConflict("local-remote", {
    mine: (desk) => appendTo(desk, "- same entry", "save"),
    theirs: (seed) => appendTo(seed, "- same entry", "the same entry, saved elsewhere"),
  })
  savesFor({ root: desk, env, now: Date.now }).record({ url, head: gh.prs.get(1).head, branch: gh.prs.get(1).branch, base: "main" })
  const local = (command, args, options) => (command === "git" && args.includes("get-url") ? { status: 0, stdout: `${origin}\n`, stderr: "" } : gh(command, args, options))
  assert.deepEqual(settleSaves({ root: desk, env, spawnGit: local, clock: clockOf() }).closed, [url])
})

test("the repository a gh command names comes from --repo or a pull request URL", () => {
  assert.deepEqual(repositoryOf(["pr", "view", "--repo", "github.com/gim-home/CIT"]), { host: "github.com", owner: "gim-home", repo: "CIT" })
  assert.deepEqual(repositoryOf(["pr", "close", "https://github.com/gim-home/CIT/pull/7"]), { host: "github.com", owner: "gim-home", repo: "CIT" })
  assert.equal(repositoryOf(["pr", "list"]), null)
  assert.equal(repositoryOf(["pr", "view", "--repo"]), null)
})

// #2055: a legacy receipt for a pull request far past Desk's commit limit is measured by settlement against the base GitHub reports
// for it; readers only show what was measured, and a failed or missing lookup says so instead of reading as a normal size.
// One fast-import graph holds 201 empty commits on main, so each case reads the same history with a different reported base.
async function legacyOversized(label) {
  const { origin, desk, env } = await world(label)
  const base = git(desk, ["rev-parse", "HEAD"])
  const stream = ["commit refs/heads/main", "committer T <t@example.com> 1700000000 +0000", "data 6", "save 0", `from ${base}`, ""]
  for (let index = 1; index <= 200; index += 1) stream.push("commit refs/heads/main", "committer T <t@example.com> 1700000000 +0000", `data ${String(`save ${index}`).length}`, `save ${index}`, "")
  const imported = spawnSync("git", ["-C", desk, "fast-import", "--quiet"], { input: `${stream.join("\n")}\n`, encoding: "utf8" })
  assert.equal(imported.status, 0, imported.stderr)
  const head = git(desk, ["rev-parse", "HEAD"])
  const chain = git(desk, ["rev-list", "--reverse", `${base}..${head}`]).split("\n")
  assert.equal(chain.length, 201)
  const gh = fakeGh(origin, { pending: true })
  const branch = `desk/publish/${head}`
  git(desk, ["push", "-q", "origin", `${head}:refs/heads/${branch}`])
  gh.prs.set(1, { number: 1, branch, url: "https://github.example/team/workspace/pull/1", state: "OPEN", labels: [], head })
  updateSyncStatus(desk, env, () => ({ unmerged_saves: [{ url: gh.prs.get(1).url, head, branch, base: "main", since: new Date(Date.now() - 480 * MINUTE).toISOString() }] }))
  // The PR as GitHub reports it, with whatever base and head the case needs.
  const reporting = (changes) => (command, args, options) => {
    const result = gh(command, args, options)
    return command === "gh" && args[1] === "view" ? { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), ...changes }) } : result
  }
  return { desk, env, gh, base, head, chain, reporting }
}
const stuckNow = ({ desk, env }) => stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE })
const settleWith = (world, spawnGit) => settleSaves({ root: world.desk, env: world.env, spawnGit, clock: clockOf() })

test("a legacy receipt not yet settled is named as not measured, not as a normal size", async () => {
  const world = await legacyOversized("legacy-unmeasured")
  const [save] = stuckNow(world)
  assert.equal(save.size, undefined)
  assert.match(stuckLine(save), /not verified \(not_measured_yet\)/u)
  const reply = withStuckSaves({ ok: true }, { root: world.desk, env: world.env, now: () => Date.now() + 60 * MINUTE })
  assert.equal(reply.desk_unmerged_saves[0].size_unverified, "not_measured_yet")
})

test("settlement counts a publication PR against the base GitHub reports for it, at exactly 200 and 201 and on a non-default base", async () => {
  const world = await legacyOversized("legacy-counts")
  settleWith(world, world.gh)
  const [over] = stuckNow(world)
  assert.deepEqual([over.size.commits, over.size.limit, over.size.base], [201, 200, world.base])
  const line = stuckLine(over)
  assert.match(line, /pull\/1 .*it has 201 commits \(measured .*\), over Desk's 200-commit publication limit/u)
  assert.match(line, /GitHub lists at most 250 commits for a pull request, so a check that reads its commits cannot see all of a larger one; run .*sync-push\.js.* to publish the pending work in batches of at most 200/u)
  assert.match(line, /does not rerun a check that already failed/u)
  const reply = withStuckSaves({ ok: true }, { root: world.desk, env: world.env, now: () => Date.now() + 60 * MINUTE })
  assert.deepEqual([reply.desk_unmerged_saves[0].commits, reply.desk_unmerged_saves[0].limit], [201, 200])

  settleWith(world, world.reporting({ baseRefOid: world.chain[0] }))
  assert.equal(stuckNow(world)[0].size.commits, 200)
  assert.doesNotMatch(stuckLine(stuckNow(world)[0]), /publication limit/u, "exactly the limit is within it")

  settleWith(world, world.reporting({ baseRefOid: world.chain[49], baseRefName: "release" }))
  assert.deepEqual([stuckNow(world)[0].size.commits, stuckNow(world)[0].size.base], [151, world.chain[49]], "a non-default base gives its own count, not main's")
})

test("a lookup that cannot be trusted replaces an old count with an explicit unknown", async () => {
  const world = await legacyOversized("legacy-unknown")
  settleWith(world, world.gh)
  assert.equal(stuckNow(world)[0].size.commits, 201)
  const unknown = (spawnGit, reason) => {
    settleWith(world, spawnGit)
    assert.deepEqual(stuckNow(world)[0].size, { unverified: reason })
    assert.match(stuckLine(stuckNow(world)[0]), new RegExp(`not verified \\(${reason}\\)`, "u"))
    assert.doesNotMatch(stuckLine(stuckNow(world)[0]), /it has \d+ commits/u)
    settleWith(world, world.gh)
    assert.equal(stuckNow(world)[0].size.commits, 201, "the next settlement measures it again")
  }
  unknown((command, args, options) => (command === "gh" && args[1] === "view" ? { status: 1, stdout: "", stderr: "" } : world.gh(command, args, options)), "pull_request_unreadable")
  unknown(world.reporting({ headRefOid: undefined }), "pull_request_head_unreported")
  unknown(world.reporting({ headRefOid: 7 }), "pull_request_head_unreported")
  unknown(world.reporting({ headRefOid: "f".repeat(40) }), "pull_request_head_changed")
  unknown(world.reporting({ baseRefOid: null }), "base_unknown")
  unknown(world.reporting({ baseRefOid: "f".repeat(40) }), "base_not_local")
})

// A regular file standing where the sync status folder is makes the write that records a size fail on every platform; the folder is put back on the next command, or when the run ends.
async function obstructStatus(env, spawnGit, run, trigger = (args) => args.includes("rev-list") && args.includes("--count") && !args.includes("--left-right")) {
  const dir = path.join(resolveDeskStateDir({ env }), "sync")
  const aside = `${dir}.aside-2055`
  let obstructed = false
  const restore = () => { if (obstructed) { rmSync(dir, { force: true }); renameSync(aside, dir); obstructed = false } }
  let measured = false
  const obstructing = (command, args, options) => {
    restore()
    if (!measured && trigger(args)) {
      measured = true
      renameSync(dir, aside)
      writeFileSync(dir, "in the way")
      obstructed = true
    }
    return spawnGit(command, args, options)
  }
  try { return await run(obstructing) } finally { restore() }
}

test("a size measurement that cannot be saved is reported by the sync worker on stderr, and the old count says when it was taken", async () => {
  const w = await legacyOversized("size-unsaved")
  const earlier = { commits: 201, limit: 200, base: w.base, root: w.desk, at: "2026-11-28T00:00:00.000Z" }
  updateSyncStatus(w.desk, w.env, (current) => ({ unmerged_saves: current.unmerged_saves.map((save) => ({ ...save, size: earlier })) }))
  const { desk, env } = w
  const gh = w.gh
  const written = []
  // Settlement runs before the worker's first publication round; the second wait it makes ends the run, which is not what is under test.
  let waits = 0
  const stop = new Error("stop after settlement")
  const clock = { now: Date.now, sleep: async () => { if (++waits > 1) throw stop } }
  await assert.rejects(obstructStatus(env, gh, (spawnGit) => runPushWorker({ root: desk, env, spawnGit, debounceMs: 0, retryDelaysMs: [], publicationClock: clockOf(), clock, stderr: { write: (text) => written.push(text) }, fileProblem: () => assert.fail("not a Desk defect") })), stop)
  assert.match(written.join(""), /\[desk-mcp\] unmerged saves: .*pull\/1: size not recorded .*Desk still shows the earlier count of 201, measured 2026-11-28T00:00:00\.000Z/u)
  const [save] = stuckNow({ desk, env })
  assert.equal(save.size.commits, 201)
  assert.match(stuckLine(save), /measured 2026-11-28T00:00:00\.000Z/u)
  const reply = withStuckSaves({ ok: true }, { root: desk, env, now: () => Date.now() + 60 * MINUTE })
  assert.equal(reply.desk_unmerged_saves[0].size_measured_at, "2026-11-28T00:00:00.000Z")
})

test("a first measurement that cannot be saved says no measurement exists, and a conflict write failing on the same status in that settlement does not hide it", async () => {
  const { origin, seed, desk, env } = await world("size-unsaved-conflict")
  const gh = fakeGh(origin, { pending: true, conflicting: true })
  await fs.writeFile(path.join(seed, "app.json"), "{}\n")
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "app"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["pull", "-q", "--ff-only"])
  await fs.writeFile(path.join(desk, "app.json"), "{\"a\":1}\n")
  git(desk, ["commit", "-q", "-am", "save"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const onto = git(desk, ["rev-parse", "HEAD^"])
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  await fs.writeFile(path.join(seed, "app.json"), "{\"b\":2}\n")
  git(seed, ["commit", "-q", "-am", "same line, different words"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  // The status folder stays blocked from the measurement until the settlement ends, so the conflict note's own write throws too.
  const dir = path.join(resolveDeskStateDir({ env }), "sync")
  const aside = `${dir}.aside-2055`
  let blocked = false
  const blocking = (command, args, options) => {
    if (!blocked && args.includes("rev-list") && args.includes("--count") && !args.includes("--left-right")) { blocked = true; renameSync(dir, aside); writeFileSync(dir, "in the way") }
    return gh(command, args, options)
  }
  let outcome
  try { outcome = settleSaves({ root: desk, env, spawnGit: blocking, clock: clockOf() }) } finally { if (blocked) { rmSync(dir, { force: true }); renameSync(aside, dir) } }
  assert.equal(blocked, true)
  assert.deepEqual(outcome.waiting, [])
  assert.equal(outcome.errors.length, 1)
  assert.match(outcome.errors[0], /pull\/1: size not recorded .*no measurement is recorded, so the size stays unverified/u)
  assert.doesNotMatch(outcome.errors[0], /earlier count/u)
  assert.match(settlementDiagnostic(outcome), /^\[desk-mcp\] unmerged saves: .*pull\/1/u)
})

// Amendment B (#2055): a size that could not be saved is kept in a separate, bounded warning record that every owner-facing reply reads.
const stuckAt = ({ desk, env }) => ({ root: desk, env, now: () => Date.now() + 60 * MINUTE })
const warningPath = (world) => syncWorker.syncWarningsPath({ root: world.desk, env: world.env })
const statusPath = (world) => syncWorker.syncStatusPath({ root: world.desk, env: world.env })
const warnUrl = (n) => `https://github.example/team/workspace/pull/${n}`
const warnOf = (world, n, reason = "disk full") => savesModule.recordSizeWarning({ root: world.desk, env: world.env, url: warnUrl(n), reason })

// Fails both the status write and the warning write at the measurement, then puts the folders back.
async function obstructBoth(env, spawnGit, run) {
  const sync = path.join(resolveDeskStateDir({ env }), "sync")
  const warnings = path.join(resolveDeskStateDir({ env }), "sync-warnings")
  let blocked = false
  const restore = () => { if (blocked) { rmSync(sync, { force: true }); renameSync(`${sync}.aside-2055`, sync); removeTreeSync(warnings); blocked = false } }
  const blocking = (command, args, options) => {
    if (!blocked && args.includes("rev-list") && args.includes("--count") && !args.includes("--left-right")) {
      blocked = true
      renameSync(sync, `${sync}.aside-2055`)
      writeFileSync(sync, "in the way")
      writeFileSync(warnings, "in the way")
    }
    return spawnGit(command, args, options)
  }
  try { return await run(blocking) } finally { restore() }
}

test("2055 warning: a failed refresh after a cached count within the limit is reported unverified with the PR and recovery, not as reassurance", async () => {
  const w = await legacyOversized("warn-cached")
  const cached = { commits: 199, limit: 200, base: w.base, root: w.desk, at: "2026-11-28T00:00:00.000Z" }
  updateSyncStatus(w.desk, w.env, (current) => ({ unmerged_saves: current.unmerged_saves.map((save) => ({ ...save, size: cached })) }))
  const outcome = await obstructStatus(w.env, w.gh, (spawnGit) => settleSaves({ root: w.desk, env: w.env, spawnGit, clock: clockOf() }))
  assert.equal(outcome.errors.length, 1)
  const reply = withStuckSaves({ ok: true }, stuckAt(w))
  const [save] = reply.desk_unmerged_saves
  assert.deepEqual([save.size_unverified, save.commits, save.size_measured_at], ["measurement_not_saved", 199, cached.at])
  assert.match(reply.desk_unmerged_note, /pull\/1 .*could not save a fresh measurement.*earlier count of 199 \(measured 2026-11-28T00:00:00\.000Z\) is historical, not current.*sync-push\.js/u)
  assert.equal(reply.desk_unmerged_warnings.entries[0].pr, warnUrl(1))
  assert.match(reply.desk_unmerged_note, /do not report it as verified/u)
})

test("2055 warning: a warning is reported with no saves listed, with an unreadable saves record, and an unreadable record is never read as clean", async () => {
  const w = await world("warn-reply")
  const clean = withStuckSaves({ ok: true }, stuckAt(w))
  assert.deepEqual(clean, { ok: true })
  warnOf(w, 7)
  const warned = withStuckSaves({ ok: true }, stuckAt(w))
  assert.equal(warned.desk_unmerged_saves, undefined)
  assert.deepEqual(warned.desk_unmerged_warnings.entries.map((entry) => entry.pr), [warnUrl(7)])
  assert.match(warned.desk_unmerged_note, /pull\/7: .*disk full/u)
  mkdirSyncFor(statusPath(w))
  writeFileSync(statusPath(w), "{ not json")
  const unreadable = withStuckSaves({ ok: true }, stuckAt(w))
  assert.equal(unreadable.desk_unmerged_warnings.saves_list, "unreadable")
  assert.match(unreadable.desk_unmerged_note, /cannot say there are no unmerged saves/u)
})

function mkdirSyncFor(file) { fsMkdirSync(path.dirname(file), { recursive: true }) }

test("2055 warning: only a missing warning record is none; malformed, wrong-shaped and unreadable ones are unverified", async () => {
  const w = await world("warn-kinds")
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "none")
  const file = warningPath(w)
  mkdirSyncFor(file)
  for (const text of ["{ not json", "[]", "null", JSON.stringify({ entries: "x" }), JSON.stringify({ entries: [{ url: 1 }], overflow: 0 })]) {
    writeFileSync(file, text)
    assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "unreadable", text)
    const reply = withStuckSaves({ ok: true }, stuckAt(w))
    assert.equal(reply.desk_unmerged_warnings.warnings, "unreadable", text)
    assert.match(reply.desk_unmerged_note, /record of size warnings is unreadable/u)
  }
  rmSync(file)
  spawnSync("mkdir", ["-p", file])
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "unreadable", "a directory in its place")
})

test("2055 warning: a malformed record is set aside and the new warning keeps the lost history explicit, never starting from empty", async () => {
  const w = await world("warn-lost")
  const file = warningPath(w)
  mkdirSyncFor(file)
  writeFileSync(file, "{ not json")
  warnOf(w, 1)
  const read = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  assert.deepEqual([read.state, read.entries.length, read.lost], ["present", 1, true])
  assert.match(withStuckSaves({ ok: true }, stuckAt(w)).desk_unmerged_note, /earlier warnings were lost/u)
})

test("2055 warning: at most 20 warnings are kept, a repeat for one PR replaces its entry, and overflow is counted and never clear", async () => {
  const w = await world("warn-cap")
  for (let n = 1; n <= 20; n += 1) warnOf(w, n)
  warnOf(w, 3, "again")
  let read = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  assert.deepEqual([read.entries.length, read.overflow], [20, 0])
  assert.equal(read.entries.filter((entry) => entry.url === warnUrl(3)).length, 1)
  warnOf(w, 21)
  warnOf(w, 22)
  read = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  assert.deepEqual([read.entries.length, read.overflow], [20, 2])
  const reply = withStuckSaves({ ok: true }, stuckAt(w))
  assert.equal(reply.desk_unmerged_warnings.overflow, 2)
  assert.match(reply.desk_unmerged_note, /2 more .*not listed/u)
})

test("2055 warning: clearing removes only the observed generation, even when a newer warning shares its time or the clock went back", async () => {
  const w = await world("warn-generation")
  warnOf(w, 1)
  warnOf(w, 2)
  const observed = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  savesModule.recordSizeWarning({ root: w.desk, env: w.env, url: warnUrl(1), reason: "newer", at: new Date(0) })
  savesModule.clearSizeWarnings({ root: w.desk, env: w.env, observed, url: warnUrl(1) })
  savesModule.clearSizeWarnings({ root: w.desk, env: w.env, observed, url: warnUrl(2) })
  const read = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  assert.deepEqual(read.entries.map((entry) => [entry.url, entry.reason]), [[warnUrl(1), "newer"]])
  for (let n = 3; n <= 23; n += 1) warnOf(w, n)
  const full = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  warnOf(w, 24)
  savesModule.clearSizeWarnings({ root: w.desk, env: w.env, observed: full, rootLevel: true })
  assert.ok(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).overflow > 0, "overflow noted after the observation survives it")
  savesModule.clearSizeWarnings({ root: w.desk, env: w.env, observed: syncWorker.readSyncWarnings({ root: w.desk, env: w.env }), rootLevel: true })
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).overflow, 0)
})

test("2055 warning: a measurement that is saved clears its warning; one that could not be saved, or whose receipt vanished, does not", async () => {
  const w = await legacyOversized("warn-clear")
  warnOf(w, 1)
  await obstructStatus(w.env, w.gh, (spawnGit) => settleSaves({ root: w.desk, env: w.env, spawnGit, clock: clockOf() }))
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).entries.length, 1, "a failed save leaves the warning")
  let removed = false
  settleSaves({ root: w.desk, env: w.env, clock: clockOf(), spawnGit: (command, args, options) => {
    if (!removed && args.includes("rev-list") && args.includes("--count") && !args.includes("--left-right")) { removed = true; updateSyncStatus(w.desk, w.env, { unmerged_saves: [] }) }
    return w.gh(command, args, options)
  } })
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).entries.length, 1, "a receipt that vanished was not measured")
  updateSyncStatus(w.desk, w.env, { unmerged_saves: [{ url: warnUrl(1), head: w.head, branch: `desk/publish/${w.head}`, base: "main", since: new Date(Date.now() - 480 * MINUTE).toISOString() }] })
  settleWith(w, w.gh)
  assert.equal(stuckNow(w)[0].size.commits, 201)
  assert.deepEqual(withStuckSaves({ ok: true }, stuckAt(w)).desk_unmerged_warnings, undefined)
})

test("2055 warning: a receipt resolved as merged takes only its own observed warning with it", async () => {
  const w = await legacyOversized("warn-terminal")
  warnOf(w, 1)
  warnOf(w, 9)
  settleWith(w, w.reporting({ state: "MERGED" }))
  assert.deepEqual(readSyncStatus({ root: w.desk, env: w.env }).unmerged_saves, [])
  assert.deepEqual(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).entries.map((entry) => entry.url), [warnUrl(9)])
})

test("2055 warning: when the warning cannot be saved either, the report says no durable record exists", async () => {
  const w = await legacyOversized("warn-dual")
  const outcome = await obstructBoth(w.env, w.gh, (spawnGit) => settleSaves({ root: w.desk, env: w.env, spawnGit, clock: clockOf() }))
  assert.equal(outcome.errors.length, 1)
  assert.match(outcome.errors[0], /size not recorded .*the warning could not be saved either, so nothing durable tells the owner; only this message does/u)
})

test("2055 warning: boot and drains status carry the same warnings", async () => {
  const w = await world("warn-callers")
  warnOf(w, 5)
  const note = savesModule.ownerWarningNote({ root: w.desk, env: w.env })
  assert.match(note, /pull\/5: .*disk full/u)
  assert.match(formatBootText({ status: "ready", unmerged_warnings: note }), /## Unmerged saves\n\n.*pull\/5/u)
  const out = []
  const code = await runDrainsCli({ argv: ["status"], script: path.resolve("plugins/desk/mcp/scripts/drains.js"), env: w.env, now: () => Date.now(), io: { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } } })
  assert.equal(code, 0)
  assert.ok(JSON.parse(out.join("")).status.some((line) => line.includes("unmerged save size unverified") && line.includes("pull/5")))
  mkdirSyncFor(statusPath(w))
  writeFileSync(statusPath(w), "{ not json")
  assert.match(savesModule.ownerWarningNote({ root: w.desk, env: w.env }), /cannot say there are no unmerged saves/u)
})

test("2055 warning: drains status gives the recovery command for a warning with no receipt and for one beside an empty primary record", async () => {
  const status = async (w) => {
    const out = []
    const code = await runDrainsCli({ argv: ["status"], script: path.resolve("plugins/desk/mcp/scripts/drains.js"), env: w.env, now: () => Date.now(), io: { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } } })
    assert.equal(code, 0)
    return JSON.parse(out.join("")).status.filter((line) => line.includes("size unverified"))
  }
  const a = await world("warn-drains-a")
  warnOf(a, 5)
  const f = await world("warn-drains-f")
  warnOf(f, 6)
  mkdirSyncFor(statusPath(f))
  writeFileSync(statusPath(f), "{}\n")
  for (const [w, n] of [[a, 5], [f, 6]]) {
    const lines = await status(w)
    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes(`pull/${n}`))
    assert.ok(lines[0].includes(publicationRecovery(w.desk)), lines[0])
    assert.match(lines[0], /does not rerun a check that already failed/u)
  }
})

test("2055 warning: under a test run, a warning write to a real state home is refused as a no-op and creates nothing", async (t) => {
  const fakeReal = mkFakeRealRoot("desk-saves-warning-fake-real-")
  t.after(() => removeTreeSync(fakeReal))
  const env = { HOME: fakeReal }
  assert.equal(savesModule.recordSizeWarning({ root: fakeReal, env, url: warnUrl(9), reason: "disk full" }), null)
  assert.equal(existsSync(path.join(fakeReal, ".local")), false)
})

test("2055 warning: a card write that settles saves first reports a size that could not be saved on its own stderr", async () => {
  const w = await legacyOversized("size-unsaved-card-write")
  await fs.mkdir(path.join(w.desk, "t"), { recursive: true })
  await fs.writeFile(path.join(w.desk, "t", "card.md"), "card\n")
  const written = []
  const realWrite = process.stderr.write
  const realState = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = w.env.XDG_STATE_HOME
  process.stderr.write = (text) => { written.push(String(text)); return true }
  try {
    await obstructStatus(w.env, w.gh, async (spawnGit) => { publishCardCommit({ root: w.desk, relPaths: ["t"], message: "card", defaultBranch: "main", spawnGit, clock: clockOf() }) })
  } finally {
    process.stderr.write = realWrite
    if (realState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = realState
  }
  assert.match(written.join(""), /\[desk-mcp\] unmerged saves: .*pull\/1: size not recorded/u)
})

test("2055 warning: a regular file where the warning or status folder should be is reported by drains status as unreadable, never as nothing to report", async () => {
  const w = await world("warn-obstructed")
  const base = resolveDeskStateDir({ env: w.env })
  const status = async () => {
    const out = []
    const code = await runDrainsCli({ argv: ["status"], script: path.resolve("plugins/desk/mcp/scripts/drains.js"), env: w.env, now: () => Date.now(), io: { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } } })
    assert.equal(code, 0)
    return JSON.parse(out.join("")).status.filter((line) => /unmerged saves/u.test(line))
  }
  assert.deepEqual(await status(), [], "nothing obstructed, nothing to report")
  fsMkdirSync(base, { recursive: true })
  writeFileSync(path.join(base, "sync-warnings"), "in the way")
  writeFileSync(path.join(base, "sync"), "in the way")
  const lines = await status()
  assert.equal(lines.length, 2)
  assert.match(lines.join("\n"), /record of size warnings.* is unreadable, so sizes cannot be called verified/u)
  assert.match(lines.join("\n"), /folder of status records is unreadable, so Desk cannot say there are no unmerged saves/u)
  assert.match(savesModule.ownerWarningNote({ root: w.desk, env: w.env }), /record of size warnings is unreadable/u)
})

test("2055 warning: a missing file is absence only when its folder chain is usable; an obstruction that reports ENOENT is unreadable", async () => {
  const w = await world("warn-enoent-obstruction")
  const base = resolveDeskStateDir({ env: w.env })
  fsMkdirSync(base, { recursive: true })
  const file = path.join(base, "sync-warnings", "k.json")
  assert.deepEqual(syncWorker.readCheckedObject(file), { state: "none" }, "no store at all is absence")
  fsMkdirSync(path.join(base, "sync-warnings"), { recursive: true })
  assert.deepEqual(syncWorker.readCheckedObject(file), { state: "none" }, "an empty store is absence")
  removeTreeSync(path.join(base, "sync-warnings"))
  // A link to nothing makes the open report ENOENT on every platform, as a regular file in the way does on Windows.
  symlinkSync(path.join(base, "nowhere-2055"), path.join(base, "sync-warnings"), "junction")
  assert.deepEqual(syncWorker.readCheckedObject(file), { state: "unreadable" })
  assert.match(savesModule.ownerWarningLines({ env: w.env }).join("\n"), /record of size warnings is unreadable/u)
  assert.match(savesModule.ownerWarningNote({ root: w.desk, env: w.env }), /record of size warnings is unreadable/u)
  // The record itself being a link to nothing, in a usable folder, is not absence either.
  removeTreeSync(path.join(base, "sync-warnings"))
  fsMkdirSync(path.join(base, "sync-warnings"), { recursive: true })
  symlinkSync(path.join(base, "nowhere-2055"), file)
  assert.deepEqual(syncWorker.readCheckedObject(file), { state: "unreadable" })
  assert.deepEqual(syncWorker.readCheckedObject(path.join(base, "sync-warnings", "other.json")), { state: "none" }, "a record that is simply not there beside it is still absence")
  assert.match(savesModule.ownerWarningLines({ env: w.env }).join("\n"), /record of size warnings \(k\) is unreadable/u)
  symlinkSync(path.join(base, "nowhere-2055"), path.join(base, "sync"), "junction")
  assert.match(savesModule.ownerWarningLines({ env: w.env }).join("\n"), /folder of status records is unreadable/u)
})

test("2055 warning: a warning record held by another live process refuses the update with a coded error and changes nothing", async () => {
  const w = await world("warn-locked")
  warnOf(w, 5)
  const file = warningPath(w)
  const start = "2026-11-30T00:00:00.000Z"
  writeFileSync(`${file}.lock`, `${JSON.stringify({ token: "held", pid: process.ppid, start })}\n`)
  assert.throws(() => syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, (current) => ({ ...current, overflow: 9 }), { waitMs: 20, processStart: () => start }), /sync_warning_record_locked/u)
  rmSync(`${file}.lock`)
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).overflow, 0)
})

test("2055 warning: clearing an observed warning whose record has since been corrupted leaves a lost marker, not absence", async () => {
  const w = await world("warn-corrupt-clear")
  warnOf(w, 7)
  const observed = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  assert.equal(observed.state, "present")
  writeFileSync(warningPath(w), "{ not json")
  savesModule.clearSizeWarnings({ root: w.desk, env: w.env, observed, url: warnUrl(7) })
  const after = syncWorker.readSyncWarnings({ root: w.desk, env: w.env })
  assert.equal(after.state, "present")
  assert.equal(after.lost, true)
  assert.match(savesModule.ownerWarningLines({ env: w.env }).join("\n"), /earlier size warnings were lost/u)
})

test("2055 warning: drains status names a primary status record that is valid JSON of the wrong shape and still reports the valid desk", async () => {
  const w = await world("warn-primary-shape")
  warnOf(w, 8)
  const dir = path.join(resolveDeskStateDir({ env: w.env }), "sync")
  fsMkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "badshape.status.json"), "null\n")
  writeFileSync(path.join(dir, "badlist.status.json"), "[]\n")
  const out = []
  const code = await runDrainsCli({ argv: ["status"], script: path.resolve("plugins/desk/mcp/scripts/drains.js"), env: w.env, now: () => Date.now(), io: { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } } })
  assert.equal(code, 0)
  const lines = JSON.parse(out.join("")).status.filter((line) => /unmerged save/u.test(line))
  assert.match(lines.join("\n"), /status record \(badshape\.status\.json\) is unreadable/u)
  assert.match(lines.join("\n"), /status record \(badlist\.status\.json\) is unreadable/u)
  assert.match(lines.join("\n"), new RegExp(`${warnUrl(8)}: its latest size measurement could not be saved`, "u"))
})

test("2055 warning: an unreadable warning record stays visible when the update fails, and is replaced atomically with its bytes kept when it succeeds", async () => {
  const w = await world("warn-atomic")
  warnOf(w, 9)
  const file = warningPath(w)
  writeFileSync(file, "{ not json")
  const circular = {}
  circular.self = circular
  assert.throws(() => syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, () => { throw new Error("callback failed") }), /callback failed/u)
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "unreadable", "a throwing callback leaves the unreadable record, not absence")
  assert.throws(() => syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, () => circular))
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "unreadable", "a failed write leaves the unreadable record, not absence")
  assert.equal(syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, () => null).lost, true)
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).lost, true)
  const kept = (await fs.readdir(path.dirname(file))).filter((name) => name.includes(".invalid-"))
  assert.equal(kept.length, 1)
  assert.equal(await fs.readFile(path.join(path.dirname(file), kept[0]), "utf8"), "{ not json")
})

test("2055 warning: boot names the size of a stuck save from its own receipt even with no sibling warning", () => {
  const url = "https://github.example/team/workspace/pull/4"
  const unknown = formatBootText({ status: "ready", unmerged_saves: [{ url, minutes: 12, size: { unverified: "fetch_failed" } }] })
  assert.match(unknown, /pull\/4: not on main after 12 min.*not verified \(fetch_failed\)/u)
  const never = formatBootText({ status: "ready", unmerged_saves: [{ url, minutes: 12 }] })
  assert.match(never, /not verified \(not_measured_yet\)/u)
  const over = formatBootText({ status: "ready", unmerged_saves: [{ url, minutes: 12, size: { commits: 300, limit: 200, at: "2026-11-30T00:00:00.000Z", root: "/desk" } }] })
  assert.match(over, /it has 300 commits \(measured 2026-11-30T00:00:00\.000Z\), over Desk's 200-commit publication limit/u)
  assert.match(over, /batches of at most 200/u)
  const cached = formatBootText({ status: "ready", unmerged_saves: [{ url, minutes: 12, size: { commits: 199, limit: 200, at: "2026-11-30T00:00:00.000Z" }, warning: { at: "2026-11-30T01:00:00.000Z", reason: "x" } }] })
  assert.match(cached, /earlier count of 199 \(measured 2026-11-30T00:00:00\.000Z\) is historical, not current/u)
})

test("2055 warning: an unreadable warning record is never replaced when its backup cannot be made, and the failure is coded", async () => {
  const w = await world("warn-backup-fails")
  warnOf(w, 11)
  const file = warningPath(w)
  writeFileSync(file, "{ not json")
  // The backup's name carries the time; a time with a path separator names a folder that does not exist, so the copy itself fails (portable, no chmod).
  const real = Date.prototype.toISOString
  Date.prototype.toISOString = () => "no-such-folder/now"
  try {
    assert.throws(() => syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, (current) => current), /sync_warning_backup_failed/u)
  } finally {
    Date.prototype.toISOString = real
  }
  assert.equal(await fs.readFile(file, "utf8"), "{ not json", "the original bytes are still the authoritative record")
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "unreadable")
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left")
  assert.equal(syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, (current) => current).lost, true, "with the backup possible again the replacement is installed")
})

test("2055 warning: the backup of an unreadable warning record survives pruning even when older backups sort after it, and the bound holds", async () => {
  const w = await world("warn-backup-retained")
  warnOf(w, 12)
  const file = warningPath(w)
  const dir = path.dirname(file)
  writeFileSync(file, "{ not json")
  // Backups from a clock that ran ahead: their names sort after any backup made now.
  for (const n of [1, 2, 3]) writeFileSync(`${file}.invalid-9999-12-31T00-00-00.000Z-0000000${n}`, `old ${n}`)
  assert.equal(syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, (current) => current).lost, true)
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "present", "the original is replaced only after its bytes are kept")
  const backups = await Promise.all((await fs.readdir(dir)).filter((name) => name.includes(".invalid-")).map((name) => fs.readFile(path.join(dir, name), "utf8")))
  assert.equal(backups.length, 3, "retention stays bounded")
  assert.ok(backups.includes("{ not json"), "the replaced record's bytes are in a kept backup")
})

test("2055 warning: a record written before the desk folder was kept, or holding only an overflow count, still reports without a wrong command", async () => {
  const w = await world("warn-legacy-record")
  warnOf(w, 5)
  const file = warningPath(w)
  const record = JSON.parse(readFileSync(file, "utf8"))
  delete record.root
  writeFileSync(file, JSON.stringify(record))
  assert.match(savesModule.ownerWarningLines({ env: w.env }).join("\n"), /run .*<the desk folder>.* to publish pending work/u)
  writeFileSync(file, JSON.stringify({ entries: [], overflow: 3, lost: false, token: "t" }))
  const lines = savesModule.ownerWarningLines({ env: w.env })
  assert.deepEqual(lines, ["unmerged saves: 3 more size warnings were not listed"])
})

test("2055 warning: a size that cannot be counted from local objects is reported with its reason", async () => {
  const world = await legacyOversized("legacy-uncountable")
  settleWith(world, (command, args, options) => (args.includes("rev-list") && args.includes("--count") ? { status: 1, stdout: "", stderr: "" } : world.gh(command, args, options)))
  assert.deepEqual(stuckNow(world)[0].size, { unverified: "count_failed" })
  const missing = "e".repeat(40)
  updateSyncStatus(world.desk, world.env, (current) => ({ unmerged_saves: current.unmerged_saves.map((save) => ({ ...save, head: missing })) }))
  settleWith(world, world.reporting({ headRefOid: missing }))
  assert.deepEqual(stuckNow(world)[0].size, { unverified: "head_not_local" })
})

test("2055 warning: boot text keeps a warning note beside stuck saves", () => {
  const text = formatBootText({ status: "ready", unmerged_saves: [{ url: warnUrl(1), minutes: 12 }], unmerged_warnings: "unmerged saves: a note" })
  assert.match(text, /- unmerged saves: a note/u)
})

test("2055 warning: a receipt that cannot be cleared stays listed and its warning stays; a size sentence is built for each shape of record", async () => {
  const w = await legacyOversized("warn-uncleared")
  warnOf(w, 1)
  await obstructStatus(w.env, w.reporting({ state: "MERGED" }), (spawnGit) => settleSaves({ root: w.desk, env: w.env, spawnGit, clock: clockOf() }), (args) => args.includes("view"))
  assert.equal(readSyncStatus({ root: w.desk, env: w.env }).unmerged_saves.length, 1, "the receipt that could not be cleared is still listed")
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).entries.length, 1)
  const at = "2026-11-28T00:00:00.000Z"
  assert.match(savesModule.sizeClause({ url: "u", warning: { at: null, reason: "r" }, size: { unverified: "fetch_failed" } }), /no current count is known$/u)
  assert.match(savesModule.sizeClause({ url: "u", size: { commits: 201, limit: 200, at } }), /rerun it$/u)
  updateSyncStatus(w.desk, w.env, (current) => ({ unmerged_saves: current.unmerged_saves.map((save) => ({ ...save, size: undefined })) }))
  const reply = withStuckSaves({ ok: true }, stuckAt(w))
  assert.equal(reply.desk_unmerged_saves[0].commits, undefined)
})

test("2055 warning: an unreadable or overflowed warning record applies to a stuck save with no entry of its own", async () => {
  const w = await world("warn-root-level")
  warnOf(w, 5)
  const file = warningPath(w)
  writeFileSync(file, JSON.stringify({ entries: [], overflow: 3, lost: false, token: "t" }))
  updateSyncStatus(w.desk, w.env, { unmerged_saves: [{ url: warnUrl(1), head: "a".repeat(40), branch: "b", base: "main", since: new Date(Date.now() - 480 * MINUTE).toISOString() }] })
  assert.match(stuckNow(w)[0].warning.reason, /not kept or were lost/u)
  writeFileSync(file, "{ not json")
  assert.match(stuckNow(w)[0].warning.reason, /unreadable/u)
})

test("2055 warning: a dangling link where the warning record should be is replaced, with nothing to back up", async () => {
  const w = await world("warn-dangling-record")
  const file = warningPath(w)
  fsMkdirSync(path.dirname(file), { recursive: true })
  symlinkSync(path.join(path.dirname(file), "nowhere"), file)
  assert.equal(syncWorker.readSyncWarnings({ root: w.desk, env: w.env }).state, "unreadable")
  assert.equal(syncWorker.updateSyncWarnings({ root: w.desk, env: w.env }, (current) => current).lost, true)
  assert.equal(lstatSync(file).isFile(), true)
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((name) => name.includes(".invalid-")), [])
})
