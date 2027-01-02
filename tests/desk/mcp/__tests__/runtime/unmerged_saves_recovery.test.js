// Scoped publication ownership (#2140), DIRTY multi-commit rebase & conflict reporting (#2134),
// and mid-poll requalification recovery (#2125). Real Git repositories; fake `gh` merges into bare origin.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, promises as fs, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { publishPullRequest } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import { readSyncStatus, runPushWorker, schedulePush, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { setPushHold } from "../../../../../plugins/desk/mcp/src/runtime/push-hold.js"
import { savesFor, settleSaves, stuckLine, stuckSaves, withStuckSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"

const MINUTE = 60_000
const upstream = { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" }
const policy = { schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }

function git(root, args) {
  const location = existsSync(path.join(root, "HEAD")) ? ["--git-dir", root] : ["-C", root]
  const result = spawnSync("git", [...location, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

async function world(label) {
  const origin = await mkTempRoot(`desk-rec-origin-${label}-`)
  git(origin, ["init", "-q", "--bare", "-b", "main"])
  const seed = await mkTempRoot(`desk-rec-seed-${label}-`)
  git(seed, ["clone", "-q", origin, "."])
  git(seed, ["config", "user.email", "test@example.com"])
  git(seed, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(seed, "log.md"), "# Log\n\n- first\n")
  await fs.mkdir(path.join(seed, ".desk"))
  await fs.writeFile(path.join(seed, ".desk", "publication.json"), JSON.stringify(policy))
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "seed"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const desk = await mkTempRoot(`desk-rec-desk-${label}-`)
  git(desk, ["clone", "-q", origin, "."])
  git(desk, ["config", "user.email", "test@example.com"])
  git(desk, ["config", "user.name", "Test"])
  git(desk, ["branch", "-q", "--set-upstream-to", "origin/main"])
  const state = await mkTempRoot(`desk-rec-state-${label}-`)
  return { origin, seed, desk, env: { ...process.env, XDG_STATE_HOME: state } }
}

async function appendTo(root, line, message) {
  await fs.appendFile(path.join(root, "log.md"), `${line}\n`)
  git(root, ["add", "log.md"])
  git(root, ["commit", "-q", "-m", message])
  return git(root, ["rev-parse", "HEAD"])
}

function fakeGh(origin, options = {}) {
  const prs = new Map()
  const main = () => git(origin, ["rev-parse", "refs/heads/main"])
  const view = (pr) => ({
    number: pr.number, url: pr.url, state: pr.state, isDraft: false, headRefOid: pr.head, baseRefName: "main", baseRefOid: main(),
    mergeCommit: pr.state === "MERGED" ? { oid: pr.head } : null,
    mergeable: git(origin, ["rev-parse", `${pr.head}^`]) === main() ? "MERGEABLE" : options.conflicting ? "CONFLICTING" : "MERGEABLE",
  })
  const fake = (command, args, spawnOptions) => {
    if (command === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/team/workspace.git\n", stderr: "" }
      return spawnSync(command, args, spawnOptions)
    }
    assert.equal(command, "gh")
    const ok = (value) => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value) })
    const byBranch = (branch) => [...prs.values()].find((pr) => pr.branch === branch)
    const byRef = (ref) => [...prs.values()].find((pr) => pr.url === ref || String(pr.number) === ref)
    if (args[0] === "label") return ok("")
    if (args[0] === "pr" && args[1] === "list" && !args.includes("--head")) {
      return ok([...prs.values()].filter((pr) => pr.state === "OPEN").map((pr) => ({ ...view(pr), headRefName: pr.branch, createdAt: new Date(Date.now() - 480 * MINUTE).toISOString() })))
    }
    if (args[0] === "pr" && args[1] === "list") return ok(byBranch(args[args.indexOf("--head") + 1]) ? [view(byBranch(args[args.indexOf("--head") + 1]))] : [])
    if (args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      const number = prs.size + 1
      prs.set(number, { number, branch, url: `https://github.example/team/workspace/pull/${number}`, state: "OPEN", labels: [], head: git(origin, ["rev-parse", `refs/heads/${branch}`]) })
      return ok(prs.get(number).url)
    }
    if (args[0] === "api" && args.some((arg) => /\/issues\/\d+\/labels$/u.test(arg))) {
      const pr = byRef(args.find((arg) => /\/issues\/\d+\/labels$/u.test(arg)).match(/issues\/(\d+)/u)[1])
      pr.labels.push(args[args.indexOf("-f") + 1].slice("labels[]=".length))
      return ok(pr.labels.map((name) => ({ name })))
    }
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
    if (args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) return ok([{ check_runs: [{ id: 7, name: "workspace-policy", status: options.pending ? "in_progress" : "completed", conclusion: options.pending ? null : "success" }] }])
    if (args[0] === "api" && args.includes("PUT")) {
      const pr = byRef(args[args.findIndex((arg) => /\/pulls\/\d+\/merge$/u.test(arg))].match(/pulls\/(\d+)/u)[1])
      git(origin, ["update-ref", "refs/heads/main", pr.head, main()])
      pr.state = "MERGED"
      return ok({ merged: true, sha: pr.head })
    }
    if (args[0] === "api" && args.includes("DELETE")) return ok("")
    assert.fail(`unexpected gh call: ${args.join(" ")}`)
  }
  fake.prs = prs
  return fake
}

const clockOf = () => { let now = 0; return { now: () => (now += 100_000), sleep: () => {} } }

for (const tracked of [true, false]) test(`a feature checkout ${tracked ? "tracking main" : "without an upstream"} settles an earlier conflicting save with four-minute history without reviving withdrawn text (#4616)`, async () => {
  const { origin, seed, desk, env } = await world("feature-slow-history")
  env.COPILOT_AGENT_SESSION_ID = "feature-slow-history"
  const onto = git(desk, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(desk, "notes.md"), "shared notes\nwithdrawn line\n")
  git(desk, ["add", "notes.md"])
  const head = await appendTo(desk, "- mine", "earlier save")
  const options = { pending: true, conflicting: true }
  const gh = fakeGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  await fs.writeFile(path.join(seed, "notes.md"), "shared notes\nwithdrawn line\n")
  git(seed, ["add", "notes.md"])
  git(seed, ["commit", "-q", "-m", "remote had this version"])
  await fs.writeFile(path.join(seed, "notes.md"), "shared notes\nlater line\n")
  await fs.appendFile(path.join(seed, "log.md"), "- theirs\n")
  git(seed, ["commit", "-q", "-am", "withdraw old text and append theirs"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["checkout", "-q", "-b", "feature/work"])
  if (tracked) git(desk, ["branch", "--set-upstream-to", "origin/main"])
  await fs.writeFile(path.join(desk, "feature.md"), "feature work must stay local\n")
  git(desk, ["add", "feature.md"])
  git(desk, ["commit", "-q", "-m", "feature work"])
  const featureHead = git(desk, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(desk, "card.md"), "new card\n")
  git(desk, ["add", "card.md"])
  options.pending = false
  const historyMs = 4 * MINUTE
  const shortReads = []
  const patientReads = []
  const slow = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("log") && args.includes("--raw")) {
      if (opts.timeout < historyMs) {
        shortReads.push(opts.timeout)
        return { status: null, error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
      }
      patientReads.push(opts.timeout)
    }
    return gh(cmd, args, opts)
  }
  const started = performance.now()
  const card = publishCardCommit({ root: desk, env, relPaths: ["card.md"], message: "save card", defaultBranch: "main", spawnGit: slow, clock: clockOf() })
  assert.equal(card.ok, true, card.stderr)
  assert.ok(performance.now() - started < 30_000, "the card write does not wait four minutes")
  assert.ok(shortReads.length > 0, "the foreground encounters slow history")
  assert.deepEqual(patientReads, [], "the foreground keeps its short history limits")
  assert.equal(gh.prs.get(1).state, "OPEN")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), featureHead)
  const scheduled = []
  assert.equal(schedulePush({ root: desk, env, spawnWorker: request => scheduled.push(request) }), "pending")
  assert.equal(scheduled.length, 1, "the feature checkout schedules settlement")

  setPushHold(env, true)
  assert.equal((await runPushWorker({ root: desk, env, spawnGit: slow, clock: { sleep: async () => {} } })).reason, "pushes_held")
  assert.equal(gh.prs.get(1).state, "OPEN", "a push hold also holds settlement")
  setPushHold(env, false)
  options.pending = tracked
  let retriedChecks = false
  await runPushWorker({ root: desk, env, spawnGit: slow, debounceMs: 0, clock: { sleep: async ms => {
    if (ms > 0) {
      assert.equal(gh.prs.get(1).state, "CLOSED")
      assert.ok([...gh.prs.values()].some(pr => pr.number !== 1 && pr.state === "OPEN"), "the replacement awaits its checks")
      retriedChecks = true
      options.pending = false
    }
  } }, publicationClock: clockOf(),
    fileProblem: () => assert.fail("settlement should not file a problem") })
  assert.equal(retriedChecks, tracked, "replacement checks are retried without another card write")
  assert.ok(patientReads.length > 0, "background replay allows the four-minute history read")
  assert.equal(git(origin, ["show", "refs/heads/main:log.md"]), "# Log\n\n- first\n- theirs\n- mine")
  assert.equal(git(origin, ["show", "refs/heads/main:notes.md"]), "shared notes\nlater line")
  assert.equal(git(origin, ["show", "refs/heads/main:card.md"]), "new card")
  assert.equal(gh.prs.get(1).state, "CLOSED")
  assert.equal(git(desk, ["branch", "--show-current"]), "feature/work")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), featureHead)
  assert.equal(git(desk, ["show", "HEAD:feature.md"]), "feature work must stay local")
  assert.equal(spawnSync("git", ["--git-dir", origin, "cat-file", "-e", "refs/heads/main:feature.md"]).status, 128)
  assert.equal(schedulePush({ root: desk, env, spawnWorker: () => assert.fail("no publication remains") }), "skipped")
  const delivered = git(origin, ["rev-parse", "refs/heads/main"])
  await runPushWorker({ root: desk, env, spawnGit: gh, clock: { sleep: async () => {} }, publicationClock: clockOf() })
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), delivered, "another worker does not duplicate either line")
})

function publish({ desk, env, gh, head, onto, track = true, clock = clockOf() }) {
  return publishPullRequest({ git: runner(gh, desk), spawnGit: gh, root: desk, upstream, head, onto, policy, clock, ...(track ? { track: savesFor({ root: desk, env, now: Date.now }) } : {}) })
}

async function makeCrewWorkspace(seed, desk) {
  await fs.mkdir(path.join(seed, "_meta"), { recursive: true })
  await fs.writeFile(path.join(seed, "_meta", "crew.json"), JSON.stringify({ schema_version: 1, name: "team" }))
  await fs.writeFile(path.join(seed, "_meta", "desks.md"), [
    "# Desks",
    "",
    "| Alias | Identity | Role |",
    "| --- | --- | --- |",
    "| alice | alice-gh | member |",
    "| bob | bob-gh | member |",
    "",
  ].join("\n"))
  await fs.mkdir(path.join(seed, "desks", "alice", "track", "task"), { recursive: true })
  await fs.mkdir(path.join(seed, "desks", "bob", "track", "task"), { recursive: true })
  await fs.writeFile(path.join(seed, "desks", "alice", "track", "task", "log.md"), "# Log\n\n- base\n")
  await fs.writeFile(path.join(seed, "desks", "bob", "track", "task", "log.md"), "# Log\n\n- base\n")
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "crew roster"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["pull", "-q", "--ff-only"])
}

// #2134: mergeStateStatus DIRTY (even when mergeable is UNKNOWN) rebases append-only log.md cleanly,
// and multi-commit PRs replay all commits (and never falsely supersede/hide when an earlier commit is missing).
test("DIRTY pull requests rebase all commits in a multi-commit save onto newest main and never drop earlier commits (#2134)", async () => {
  const { origin, seed, desk, env } = await world("dirty-multi")
  const onto = git(desk, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(desk, "notes.md"), "# Notes\n\n- commit one\n")
  git(desk, ["add", "notes.md"])
  git(desk, ["commit", "-q", "-m", "save notes"])
  const head = await appendTo(desk, "- commit two", "save log")
  const options = { pending: true }
  const gh = fakeGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)

  // Main lands only commit two's line while missing commit one's notes.md: must NOT supersede or hide!
  await appendTo(seed, "- commit two", "only log line on main")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["fetch", "-q", "origin"])
  assert.equal(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }).length, 1, "missing earlier commit keeps save listed")

  // Main also adds another line so the PR conflicts; GitHub reports mergeable UNKNOWN + mergeStateStatus DIRTY.
  await appendTo(seed, "- theirs", "concurrent log append")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  options.pending = false
  const dirtyGh = (command, args, spawnOptions) => {
    const res = gh(command, args, spawnOptions)
    if (command === "gh" && args[0] === "pr" && (args[1] === "view" || args[1] === "list") && res.status === 0) {
      const parsed = JSON.parse(res.stdout)
      const patch = (pr) => (pr.number === 1 ? { ...pr, mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" } : pr)
      return { ...res, stdout: JSON.stringify(Array.isArray(parsed) ? parsed.map(patch) : patch(parsed)) }
    }
    return res
  }
  // A retry that returns only the first commit must not replace and close the original save (#3024).
  const firstOnly = `${git(desk, ["rev-parse", "HEAD^"])}\n`
  const timedOut = (cmd, args, opts) => args.includes("rev-list") && args.includes("--reverse")
    ? { status: 0, error: { code: "ETIMEDOUT" }, stdout: firstOnly }
    : dirtyGh(cmd, args, opts)
  const deferred = settleSaves({ root: desk, env, spawnGit: timedOut, clock: clockOf() })
  assert.deepEqual(deferred.waiting, ["https://github.example/team/workspace/pull/1"])
  assert.equal(gh.prs.get(1).state, "OPEN")
  assert.equal(gh.prs.size, 1)

  const outcome = settleSaves({ root: desk, env, spawnGit: dirtyGh, clock: clockOf() })
  assert.deepEqual(outcome.rebased, ["https://github.example/team/workspace/pull/1"])
  assert.equal(gh.prs.get(1).state, "CLOSED")
  assert.equal(gh.prs.get(2).state, "MERGED")
  assert.match(git(origin, ["show", "refs/heads/main:notes.md"]), /commit one/u, "first commit preserved")
  assert.match(git(origin, ["show", "refs/heads/main:log.md"]), /- commit two/u)
  assert.match(git(origin, ["show", "refs/heads/main:log.md"]), /- theirs/u)
})

// #2134: DIRTY PRs that cannot be automatically rebased report the conflict plainly everywhere (never "Desk retries qualification"),
// and clear the conflict marker once GitHub reports the PR mergeable again.
test("unrebasable DIRTY saves report the conflict plainly instead of retries qualification, and clear once mergeable (#2134)", async () => {
  const { origin, seed, desk, env } = await world("dirty-unrebasable")
  const base = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["checkout", "-q", "-b", "side"])
  await fs.writeFile(path.join(desk, "side.md"), "side\n")
  git(desk, ["add", "side.md"])
  git(desk, ["commit", "-q", "-m", "side"])
  const sideSha = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["checkout", "-q", "main"])
  await appendTo(desk, "- main-side", "main-side")
  git(desk, ["merge", "-q", "--no-ff", sideSha, "-m", "merge side"])
  const mergeHead = git(desk, ["rev-parse", "HEAD"])
  const options = { pending: true, conflicting: false }
  const gh = fakeGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head: mergeHead, onto: base }), /checks still missing or pending/u)
  await appendTo(seed, "- remote-move", "remote moves")
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  options.conflicting = true

  const outcome = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(outcome.waiting, ["https://github.example/team/workspace/pull/1"])
  const [stuck] = stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE })
  assert.match(stuckLine(stuck), /conflicts with main in .*side\.md|conflicts with main \(DIRTY\)/u)
  assert.doesNotMatch(stuckLine(stuck), /retries qualification/u)

  const dirtyNoFiles = { url: "https://github.example/team/workspace/pull/99", minutes: 45, conflict: { files: [], reason: "rebased replacement could not be published" } }
  assert.match(stuckLine(dirtyNoFiles), /conflicts with main \(DIRTY\), which Desk could not rebase automatically \(rebased replacement could not be published\)/u)
  assert.doesNotMatch(stuckLine(dirtyNoFiles), /retries qualification/u)
  assert.match(formatBootText({ status: "ready", unmerged_saves: [dirtyNoFiles] }), /conflicting with main \(DIRTY\)/u)
  const dirtyNoReason = { url: "https://github.example/team/workspace/pull/98", minutes: 45, conflict: { files: [] } }
  assert.match(stuckLine(dirtyNoReason), /conflicts with main \(DIRTY\), which Desk could not rebase automatically; open the pull request/u)
  updateSyncStatus(desk, env, { unmerged_saves: [{ url: dirtyNoFiles.url, head: mergeHead, branch: "b", base: "main", since: new Date(Date.now() - 45 * MINUTE).toISOString(), local: true, conflict: dirtyNoFiles.conflict }] })
  const reply = withStuckSaves({ status: "updated" }, { root: desk, env, now: Date.now })
  assert.equal(reply.desk_unmerged_saves[0].conflict_state, "dirty")
  assert.equal(reply.desk_unmerged_saves[0].conflict_reason, "rebased replacement could not be published")
  assert.doesNotMatch(reply.desk_unmerged_note, /retries qualification/u)

  // Also test dirty save without reason in withStuckSaves.
  updateSyncStatus(desk, env, { unmerged_saves: [{ url: dirtyNoReason.url, head: mergeHead, branch: "b", base: "main", since: new Date(Date.now() - 45 * MINUTE).toISOString(), local: true, conflict: { files: [] } }] })
  const replyNoReason = withStuckSaves({ status: "updated" }, { root: desk, env, now: Date.now })
  assert.equal(replyNoReason.desk_unmerged_saves[0].conflict_reason, undefined)

  // When a previously conflicting PR becomes mergeable again (e.g. resolved manually), settlement clears the stale conflict marker.
  updateSyncStatus(desk, env, {
    unmerged_saves: [
      { url: "https://github.example/team/workspace/pull/1", head: mergeHead, branch: gh.prs.get(1).branch, base: "main", since: new Date(Date.now() - 45 * MINUTE).toISOString(), local: true, conflict: { files: ["log.md"] } },
      { url: "https://github.example/team/workspace/pull/2", head: mergeHead, branch: "b2", base: "main", since: new Date(Date.now() - 45 * MINUTE).toISOString(), local: true },
    ],
  })
  options.conflicting = false
  settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  const after = readSyncStatus({ root: desk, env }).unmerged_saves.find((s) => s.url === "https://github.example/team/workspace/pull/1")
  assert.equal(after.conflict, undefined, "stale conflict cleared when GitHub reports mergeable")
})

test("conflicting replay edge cases: superseded zero-diff replay closes, failed worktree/rev-list/merge-base/head mark conflict", async () => {
  // 1. Conflicting PR whose replay onto main leaves zero diff (built.head === main) closes as superseded.
  const w1 = await world("dirty-empty-replay")
  const onto1 = git(w1.desk, ["rev-parse", "HEAD"])
  git(w1.desk, ["commit", "-q", "--allow-empty", "-m", "empty save"])
  const head1 = git(w1.desk, ["rev-parse", "HEAD"])
  const opt1 = { pending: true, conflicting: false }
  const gh1 = fakeGh(w1.origin, opt1)
  assert.throws(() => publish({ desk: w1.desk, env: w1.env, gh: gh1, head: head1, onto: onto1 }), /checks still missing or pending/u)
  await appendTo(w1.seed, "- remote moves", "remote moves")
  git(w1.seed, ["push", "-q", "origin", "HEAD:main"])
  opt1.conflicting = true
  // Git started the empty pick. If it refuses to skip it, the save stays open even though no file conflicted.
  const skipRefused = (cmd, args, opts) => cmd === "git" && args.includes("cherry-pick") && args.includes("--skip")
    ? { status: 1, stdout: "", stderr: "skip refused" }
    : gh1(cmd, args, opts)
  assert.deepEqual(settleSaves({ root: w1.desk, env: w1.env, spawnGit: skipRefused, clock: clockOf() }).waiting, ["https://github.example/team/workspace/pull/1"])
  assert.deepEqual(readSyncStatus({ root: w1.desk, env: w1.env }).unmerged_saves[0].conflict, { files: [], reason: "cherry-pick could not apply cleanly" })
  assert.equal(gh1.prs.get(1).state, "OPEN")

  const closeRefused = (cmd, args, opts) => (cmd === "gh" && args[1] === "close" ? { status: 1, stdout: "", stderr: "" } : gh1(cmd, args, opts))
  assert.deepEqual(settleSaves({ root: w1.desk, env: w1.env, spawnGit: closeRefused, clock: clockOf() }).waiting, ["https://github.example/team/workspace/pull/1"])
  assert.match(readSyncStatus({ root: w1.desk, env: w1.env }).unmerged_saves[0].conflict.reason, /superseded conflict could not be closed/u)
  assert.deepEqual(settleSaves({ root: w1.desk, env: w1.env, spawnGit: gh1, clock: clockOf() }).closed, ["https://github.example/team/workspace/pull/1"])

  // 2. Rebase failures: missing merge-base, failed rev-list, failed worktree add, unreadable rebased head, empty skip paths.
  const w2 = await world("dirty-failures")
  const onto2 = git(w2.desk, ["rev-parse", "HEAD"])
  const head2 = await appendTo(w2.desk, "- mine", "mine")
  const gh2 = fakeGh(w2.origin, { pending: true, conflicting: true })
  assert.throws(() => publish({ desk: w2.desk, env: w2.env, gh: gh2, head: head2, onto: onto2 }), /checks still missing or pending/u)
  await appendTo(w2.seed, "- theirs", "theirs")
  git(w2.seed, ["push", "-q", "origin", "HEAD:main"])

  const noMergeBase = (cmd, args, opts) => (cmd === "git" && args.includes("merge-base") && !args.includes("--is-ancestor") ? { status: 1, stdout: "", stderr: "" } : gh2(cmd, args, opts))
  settleSaves({ root: w2.desk, env: w2.env, spawnGit: noMergeBase, clock: clockOf() })
  assert.match(readSyncStatus({ root: w2.desk, env: w2.env }).unmerged_saves[0].conflict.reason, /common ancestor/u)
  assert.equal(stuckSaves({ root: w2.desk, env: w2.env, now: () => Date.now() + 60 * MINUTE, spawnGit: noMergeBase }).length, 1)

  const noRevList = (cmd, args, opts) => (cmd === "git" && args.includes("rev-list") && args.includes("--reverse") ? { status: 1, stdout: "", stderr: "" } : gh2(cmd, args, opts))
  settleSaves({ root: w2.desk, env: w2.env, spawnGit: noRevList, clock: clockOf() })
  assert.match(readSyncStatus({ root: w2.desk, env: w2.env }).unmerged_saves[0].conflict.reason, /rev-list returned no commits/u)

  const noWorktree = (cmd, args, opts) => (cmd === "git" && args.includes("worktree") && args.includes("add") ? { status: 1, stdout: "", stderr: "cannot create worktree" } : gh2(cmd, args, opts))
  settleSaves({ root: w2.desk, env: w2.env, spawnGit: noWorktree, clock: clockOf() })
  assert.match(readSyncStatus({ root: w2.desk, env: w2.env }).unmerged_saves[0].conflict.reason, /rebase worktree/u)

  const badHead = (cmd, args, opts) => (cmd === "git" && args.at(-2) === "rev-parse" && args.at(-1) === "HEAD" ? { status: 1, stdout: "", stderr: "" } : gh2(cmd, args, opts))
  settleSaves({ root: w2.desk, env: w2.env, spawnGit: badHead, clock: clockOf() })
  assert.match(readSyncStatus({ root: w2.desk, env: w2.env }).unmerged_saves[0].conflict.reason, /rebased commit/u)

  const emptySkip = (cmd, args, opts) => (cmd === "git" && args.includes("cherry-pick") && !args.includes("--abort") ? { status: 1, stdout: "", stderr: "failed" } : gh2(cmd, args, opts))
  settleSaves({ root: w2.desk, env: w2.env, spawnGit: emptySkip, clock: clockOf() })
  assert.match(readSyncStatus({ root: w2.desk, env: w2.env }).unmerged_saves[0].conflict.reason, /cherry-pick could not apply cleanly/u)

  // If the save entry was removed concurrently before markConflict runs, markConflict is a safe no-op.
  const vanishSave = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("worktree") && args.includes("add")) {
      updateSyncStatus(w2.desk, w2.env, { unmerged_saves: [] })
      return { status: 1, stdout: "", stderr: "gone" }
    }
    return gh2(cmd, args, opts)
  }
  settleSaves({ root: w2.desk, env: w2.env, spawnGit: vanishSave, clock: clockOf() })
  assert.deepEqual(readSyncStatus({ root: w2.desk, env: w2.env }).unmerged_saves, [])
})

// #2140: Crew workspace ownership scoping prevents adopting or listing a teammate's publish PRs as own saves,
// while still recovering this person's own stranded/conflicting saves (and healing legacy adopted foreign saves).
test("Crew workspace settlement and session boot list only this person's own publications, never a teammate's (#2140)", async () => {
  const { origin, seed, desk, env } = await world("crew-scope")
  await makeCrewWorkspace(seed, desk)
  const onto = git(desk, ["rev-parse", "HEAD"])

  await fs.appendFile(path.join(seed, "desks", "bob", "track", "task", "log.md"), "- bob entry\n")
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "bob save"])
  const bobHead = git(seed, ["rev-parse", "HEAD"])
  git(seed, ["push", "-q", "origin", `${bobHead}:refs/heads/desk/publish/${bobHead}`])
  git(seed, ["reset", "-q", "--hard", onto])

  await fs.appendFile(path.join(desk, "desks", "alice", "track", "task", "log.md"), "- alice entry\n")
  git(desk, ["add", "."])
  git(desk, ["commit", "-q", "-m", "alice save"])
  const aliceHead = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["push", "-q", "origin", `${aliceHead}:refs/heads/desk/publish/${aliceHead}`])

  const prs = new Map([
    [1, { number: 1, branch: `desk/publish/${bobHead}`, url: "https://github.example/team/workspace/pull/1", state: "OPEN", labels: [], head: bobHead, author: { login: "bob-gh" } }],
    [2, { number: 2, branch: `desk/publish/${aliceHead}`, url: "https://github.example/team/workspace/pull/2", state: "OPEN", labels: [], head: aliceHead, author: { login: "alice-gh" } }],
  ])
  const ghBase = fakeGh(origin, { pending: true })
  const crewGh = (command, args, spawnOptions) => {
    if (command === "gh" && args[0] === "pr" && args[1] === "list" && !args.includes("--head")) {
      const mainOid = git(origin, ["rev-parse", "refs/heads/main"])
      return {
        status: 0,
        stdout: JSON.stringify([...prs.values()].filter((p) => p.state === "OPEN").map((pr) => ({
          number: pr.number, url: pr.url, state: pr.state, isDraft: false,
          headRefName: pr.branch, headRefOid: pr.head, baseRefName: "main", baseRefOid: mainOid,
          mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
          createdAt: new Date(Date.now() - 480 * MINUTE).toISOString(),
          ...(pr.author ? { author: pr.author } : {}),
        }))),
      }
    }
    if (command === "gh" && args[0] === "pr" && args[1] === "view") {
      const pr = [...prs.values()].find((p) => p.url === args[2] || String(p.number) === args[2])
      const mainOid = git(origin, ["rev-parse", "refs/heads/main"])
      return {
        status: 0,
        stdout: JSON.stringify({
          number: pr.number, url: pr.url, state: pr.state, isDraft: false,
          headRefOid: pr.head, baseRefName: "main", baseRefOid: mainOid,
          mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
          ...(pr.author ? { author: pr.author } : {}),
        }),
      }
    }
    return ghBase(command, args, spawnOptions)
  }

  // Test member resolution via DESK_IDENTITY (populates member.identity) as well as DESK_PERSON.
  const aliceIdentityEnv = { ...env, DESK_IDENTITY: "alice-gh" }
  const outcome = settleSaves({ root: desk, env: aliceIdentityEnv, spawnGit: crewGh, clock: clockOf() })
  assert.deepEqual(outcome.waiting, ["https://github.example/team/workspace/pull/2"], "only Alice's stranded PR is adopted, never Bob's")
  assert.deepEqual(stuckSaves({ root: desk, env: aliceIdentityEnv, now: Date.now }).map((s) => s.url), ["https://github.example/team/workspace/pull/2"])
  assert.equal(prs.get(1).state, "OPEN", "Bob's PR is untouched")

  // Legacy foreign entry (no local: true) already recorded in status.json is hidden at boot AND pruned by settlement without closing Bob's PR.
  const aliceEnv = { ...env, DESK_PERSON: "alice" }
  git(desk, ["fetch", "-q", "origin", `refs/heads/desk/publish/${bobHead}`])
  updateSyncStatus(desk, aliceEnv, {
    unmerged_saves: [
      { url: prs.get(1).url, head: bobHead, branch: prs.get(1).branch, base: "main", since: new Date(Date.now() - 320 * MINUTE).toISOString() },
      { url: "https://github.example/team/workspace/pull/77", head: aliceHead, branch: "b", base: "main", since: new Date(Date.now() - 320 * MINUTE).toISOString(), author: "bob-gh" },
    ],
  })
  assert.deepEqual(stuckSaves({ root: desk, env: aliceEnv, now: Date.now }), [], "teammate's saves are hidden locally before settlement even runs")
  settleSaves({ root: desk, env: aliceEnv, spawnGit: crewGh, clock: clockOf() })
  assert.equal(prs.get(1).state, "OPEN", "pruning never closes Bob's PR on GitHub")
  assert.ok(!readSyncStatus({ root: desk, env: aliceEnv }).unmerged_saves.some((s) => s.url === prs.get(1).url))

  // Unresolved Crew member adopts nothing and hides adopted/authored entries.
  const unknownEnv = { ...env, DESK_IDENTITY: "stranger-gh" }
  updateSyncStatus(desk, unknownEnv, {
    unmerged_saves: [
      { url: prs.get(1).url, head: bobHead, branch: prs.get(1).branch, base: "main", since: new Date(Date.now() - 320 * MINUTE).toISOString(), adopted: true },
      { url: "https://github.example/team/workspace/pull/78", head: bobHead, branch: "b", base: "main", since: new Date(Date.now() - 320 * MINUTE).toISOString(), author: "bob-gh" },
    ],
  })
  assert.deepEqual(stuckSaves({ root: desk, env: unknownEnv, now: Date.now }), [])
  settleSaves({ root: desk, env: unknownEnv, spawnGit: crewGh, clock: clockOf() })
  assert.ok(!readSyncStatus({ root: desk, env: unknownEnv }).unmerged_saves.some((s) => s.url === prs.get(2).url))

  // Crew mode without author field: adopts Alice's commit (all paths under desks/alice/), refuses Bob's commit (desks/bob/).
  // Also refuses a PR whose author matches Alice if its commit touches Bob's desk.
  prs.get(1).author = undefined
  prs.get(2).author = undefined
  prs.set(3, { number: 3, branch: `desk/publish/${bobHead}`, url: "https://github.example/team/workspace/pull/3", state: "OPEN", labels: [], head: bobHead, author: { login: "alice-gh" } })
  updateSyncStatus(desk, aliceEnv, { unmerged_saves: [] })
  const noAuthorOutcome = settleSaves({ root: desk, env: aliceEnv, spawnGit: crewGh, clock: clockOf() })
  assert.deepEqual(noAuthorOutcome.waiting, ["https://github.example/team/workspace/pull/2"])

  // Crew mode with missing upstream or throwing git in stuckSaves degrades gracefully.
  updateSyncStatus(desk, aliceEnv, { unmerged_saves: [{ url: prs.get(2).url, head: aliceHead, branch: prs.get(2).branch, base: "main", since: new Date(Date.now() - 320 * MINUTE).toISOString() }] })
  assert.equal(stuckSaves({ root: desk, env: aliceEnv, now: Date.now, spawnGit: () => { throw new Error("git gone") } }).length, 1)
  const noUpstream = (cmd, args, opts) => (cmd === "git" && args.includes("symbolic-ref") ? { status: 1, stdout: "", stderr: "" } : spawnSync(cmd, args, opts))
  assert.equal(stuckSaves({ root: desk, env: aliceEnv, now: Date.now, spawnGit: noUpstream }).length, 1)
  const badDiffTree = (cmd, args, opts) => (cmd === "git" && args.includes("diff-tree") ? { status: 1, stdout: "", stderr: "" } : spawnSync(cmd, args, opts))
  assert.equal(stuckSaves({ root: desk, env: aliceEnv, now: Date.now, spawnGit: badDiffTree }).length, 1)
})

test("solo desk filters foreign author PRs when local gh hosts.yml names signed-in logins (#2140)", async () => {
  const { origin, desk, env } = await world("solo-author")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- save", "save")
  git(desk, ["push", "-q", "origin", `${head}:refs/heads/desk/publish/${head}`])
  const ghConfigDir = await mkTempRoot("desk-rec-gh-config-")
  await fs.writeFile(path.join(ghConfigDir, "hosts.yml"), "github.com:\n  user: owner-login\n  users:\n    owner-login:\n")
  const soloEnv = { ...env, GH_CONFIG_DIR: ghConfigDir }
  const gh = fakeGh(origin, { pending: true })
  const authoredGh = (command, args, spawnOptions) => {
    if (command === "gh" && args[0] === "pr" && args[1] === "list" && !args.includes("--head")) {
      return {
        status: 0,
        stdout: JSON.stringify([
          { number: 1, url: "https://github.example/team/workspace/pull/1", state: "OPEN", isDraft: false, headRefName: `desk/publish/${head}`, headRefOid: head, baseRefName: "main", baseRefOid: onto, mergeable: "MERGEABLE", createdAt: new Date(Date.now() - 480 * MINUTE).toISOString(), author: { login: "other-user" } },
          { number: 2, url: "https://github.example/team/workspace/pull/2", state: "OPEN", isDraft: false, headRefName: `desk/publish/${head}`, headRefOid: head, baseRefName: "main", baseRefOid: onto, mergeable: "MERGEABLE", createdAt: new Date(Date.now() - 480 * MINUTE).toISOString(), author: { login: "owner-login" } },
        ]),
      }
    }
    if (command === "gh" && args[0] === "pr" && args[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ number: 2, url: args[2], state: "OPEN", isDraft: false, headRefOid: head, baseRefName: "main", baseRefOid: onto, mergeable: "MERGEABLE", author: { login: "owner-login" } }) }
    }
    return gh(command, args, spawnOptions)
  }
  const outcome = settleSaves({ root: desk, env: soloEnv, spawnGit: authoredGh, clock: clockOf() })
  assert.deepEqual(outcome.waiting, ["https://github.example/team/workspace/pull/2"])
  updateSyncStatus(desk, soloEnv, {
    unmerged_saves: [{ url: "https://github.example/team/workspace/pull/1", head, branch: "b", base: "main", since: new Date(Date.now() - 480 * MINUTE).toISOString(), author: "other-user" }],
  })
  assert.deepEqual(stuckSaves({ root: desk, env: soloEnv, now: Date.now }), [])
})

// #2125: settlement requalifies cleanly when main advances mid-qualification (merge on new main, rebase if conflicting,
// clear if closed externally, or wait if re-fetch/re-view/second qualification fails).
test("settlement retries requalification when main advances mid-poll, rebasing if now conflicting (#2125)", async () => {
  const wA = await world("requalify-clean")
  const ontoA = git(wA.desk, ["rev-parse", "HEAD"])
  const headA = await appendTo(wA.desk, "- stranded clean", "save")
  const optA = { pending: true }
  const ghA = fakeGh(wA.origin, optA)
  assert.throws(() => publish({ desk: wA.desk, env: wA.env, gh: ghA, head: headA, onto: ontoA }), /checks still missing or pending/u)
  optA.pending = false
  let movedA = false
  const racingA = (cmd, args, opts) => {
    if (!movedA && cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "1") {
      movedA = true
      writeFileSync(path.join(wA.seed, "unrelated.md"), "other\n")
      git(wA.seed, ["add", "unrelated.md"])
      git(wA.seed, ["commit", "-q", "-m", "main moved"])
      git(wA.seed, ["push", "-q", "origin", "HEAD:main"])
    }
    return ghA(cmd, args, opts)
  }
  const outA = settleSaves({ root: wA.desk, env: wA.env, spawnGit: racingA, clock: clockOf() })
  assert.deepEqual(outA.waiting, [])
  assert.equal(ghA.prs.get(1).state, "MERGED")

  const wB = await world("requalify-conflict")
  const ontoB = git(wB.desk, ["rev-parse", "HEAD"])
  const headB = await appendTo(wB.desk, "- mine", "save")
  const optB = { pending: true, conflicting: false }
  const ghB = fakeGh(wB.origin, optB)
  assert.throws(() => publish({ desk: wB.desk, env: wB.env, gh: ghB, head: headB, onto: ontoB }), /checks still missing or pending/u)
  optB.pending = false
  let movedB = false
  const racingB = (cmd, args, opts) => {
    if (!movedB && cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "1") {
      movedB = true
      optB.conflicting = true
      writeFileSync(path.join(wB.seed, "log.md"), "# Log\n\n- first\n- theirs\n")
      git(wB.seed, ["commit", "-q", "-am", "main conflicted"])
      git(wB.seed, ["push", "-q", "origin", "HEAD:main"])
    }
    return ghB(cmd, args, opts)
  }
  const outB = settleSaves({ root: wB.desk, env: wB.env, spawnGit: racingB, clock: clockOf() })
  assert.deepEqual(outB.rebased, ["https://github.example/team/workspace/pull/1"])
  assert.equal(ghB.prs.get(1).state, "CLOSED")
  assert.equal(ghB.prs.get(2).state, "MERGED")

  for (const scenario of ["closed", "fetchFail", "viewBad", "secondFail"]) {
    const wC = await world(`requalify-${scenario}`)
    const ontoC = git(wC.desk, ["rev-parse", "HEAD"])
    const headC = await appendTo(wC.desk, "- item", "save")
    const optC = { pending: true }
    const ghC = fakeGh(wC.origin, optC)
    assert.throws(() => publish({ desk: wC.desk, env: wC.env, gh: ghC, head: headC, onto: ontoC }), /checks still missing or pending/u)
    optC.pending = false
    let triggered = false
    let fetches = 0
    const racingC = (cmd, args, opts) => {
      if (cmd === "git" && args.includes("fetch")) {
        fetches += 1
        if (scenario === "fetchFail" && fetches >= 2) return { status: 1, stdout: "", stderr: "offline" }
      }
      if (!triggered && cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "1") {
        triggered = true
        writeFileSync(path.join(wC.seed, "other.md"), "move\n")
        git(wC.seed, ["add", "other.md"])
        git(wC.seed, ["commit", "-q", "-m", "move"])
        git(wC.seed, ["push", "-q", "origin", "HEAD:main"])
        if (scenario === "secondFail") optC.pending = true
      } else if (triggered && cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2].startsWith("https://")) {
        if (scenario === "closed") ghC.prs.get(1).state = "MERGED"
        if (scenario === "viewBad") return { status: 0, stdout: "bad json" }
      }
      return ghC(cmd, args, opts)
    }
    const outC = settleSaves({ root: wC.desk, env: wC.env, spawnGit: racingC, clock: clockOf() })
    assert.deepEqual(outC.waiting, scenario === "closed" ? [] : ["https://github.example/team/workspace/pull/1"], scenario)
  }
})

// #2125: worktree publication via main-publish.js retries on requalify when main moves mid-checks and closes abandoned PRs.
test("publishCardCommit retries on requalify when main moves during checks and closes the abandoned PR (#2125)", async () => {
  for (const sameTree of [false, true]) {
    const { origin, seed, desk } = await world(`main-pub-requalify-${sameTree ? "same" : "new"}`)
    git(desk, ["checkout", "-q", "-b", "feature/work"])
    await fs.writeFile(path.join(desk, "card.md"), "saved content\n")
    git(desk, ["add", "card.md"])
    const gh = fakeGh(origin)
    let moved = false
    const racing = (cmd, args, opts) => {
      if (!moved && cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "1") {
        moved = true
        if (sameTree) {
          writeFileSync(path.join(seed, "card.md"), "saved content\n")
          git(seed, ["add", "card.md"])
        } else {
          writeFileSync(path.join(seed, "other.md"), "other\n")
          git(seed, ["add", "other.md"])
        }
        git(seed, ["commit", "-q", "-m", "main moved"])
        git(seed, ["push", "-q", "origin", "HEAD:main"])
      }
      return gh(cmd, args, opts)
    }
    const result = publishCardCommit({ root: desk, relPaths: ["card.md"], message: "save card", defaultBranch: "main", spawnGit: racing, clock: clockOf() })
    assert.equal(result.ok, true, result.stderr)
    assert.equal(gh.prs.get(1).state, "CLOSED", "abandoned PR is closed once replacement lands")
    assert.match(gh.prs.get(1).closedWith, sameTree ? /Superseded/u : /Rebuilt on the newest main as .*pull\/2/u)
    if (!sameTree) assert.equal(gh.prs.get(2).state, "MERGED")
  }

  // Exhausting all PUSH_ATTEMPTS on continuous requalify returns a clean failure rather than looping forever.
  const { origin, seed, desk } = await world("main-pub-requalify-exhaust")
  git(desk, ["checkout", "-q", "-b", "feature/work"])
  await fs.writeFile(path.join(desk, "card.md"), "saved content\n")
  git(desk, ["add", "card.md"])
  const gh = fakeGh(origin)
  let seq = 0
  const alwaysMoving = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
      seq += 1
      writeFileSync(path.join(seed, `other-${seq}.md`), `move ${seq}\n`)
      git(seed, ["add", "."])
      git(seed, ["commit", "-q", "-m", `move ${seq}`])
      git(seed, ["push", "-q", "origin", "HEAD:main"])
    }
    return gh(cmd, args, opts)
  }
  const exhausted = publishCardCommit({ root: desk, relPaths: ["card.md"], message: "save card", defaultBranch: "main", spawnGit: alwaysMoving, clock: clockOf() })
  assert.equal(exhausted.ok, false)
  assert.match(exhausted.stderr, /conflicts with or is behind main/u)
})
