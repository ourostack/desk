// Pinned-base settlement, pending-check continuation across moved main, mid-poll conflict rebase,
// and stuck-save sync scheduling (#2407, #2412). Real Git repositories; fake `gh` models GitHub's
// pinned `baseRefOid` and merge-commit endpoint.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, promises as fs } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { publishPullRequest } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { savesFor, settleSaves, stuckSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"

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
  const origin = await mkTempRoot(`desk-pubset-origin-${label}-`)
  git(origin, ["init", "-q", "--bare", "-b", "main"])
  const seed = await mkTempRoot(`desk-pubset-seed-${label}-`)
  git(seed, ["clone", "-q", origin, "."])
  git(seed, ["config", "user.email", "test@example.com"])
  git(seed, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(seed, "log.md"), "# Log\n\n- first\n")
  await fs.mkdir(path.join(seed, ".desk"))
  await fs.writeFile(path.join(seed, ".desk", "publication.json"), JSON.stringify(policy))
  git(seed, ["add", "."])
  git(seed, ["commit", "-q", "-m", "seed"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  const desk = await mkTempRoot(`desk-pubset-desk-${label}-`)
  git(desk, ["clone", "-q", origin, "."])
  git(desk, ["config", "user.email", "test@example.com"])
  git(desk, ["config", "user.name", "Test"])
  git(desk, ["branch", "-q", "--set-upstream-to", "origin/main"])
  const state = await mkTempRoot(`desk-pubset-state-${label}-`)
  return { origin, seed, desk, env: { ...process.env, XDG_STATE_HOME: state } }
}

async function appendTo(root, line, message) {
  await fs.appendFile(path.join(root, "log.md"), `${line}\n`)
  git(root, ["add", "log.md"])
  git(root, ["commit", "-q", "-m", message])
  return git(root, ["rev-parse", "HEAD"])
}

const clockOf = () => { let now = 0; return { now: () => (now += 100_000), sleep: () => {} } }

// GitHub pins a pull request's `baseRefOid` to the base commit it was opened against even after `main` moves ahead.
// Merging creates a real merge commit over current `main` and `pr.head`, matching GitHub's merge endpoint.
function pinnedBaseGh(origin, options = {}) {
  const prs = new Map()
  const main = () => git(origin, ["rev-parse", "refs/heads/main"])
  const view = (pr, operation = "view") => {
    const override = options.viewOverride?.(pr, operation) ?? {}
    return {
      number: pr.number, url: pr.url, state: pr.state, isDraft: false, headRefOid: pr.head,
      baseRefName: "main", baseRefOid: pr.base,
      mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
      mergeable: options.conflicting ? "CONFLICTING" : "MERGEABLE",
      ...override,
    }
  }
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
      return ok([...prs.values()].filter((pr) => pr.state === "OPEN").map((pr) => ({ ...view(pr, "list"), headRefName: pr.branch, createdAt: new Date(Date.now() - 480 * MINUTE).toISOString() })))
    }
    if (args[0] === "pr" && args[1] === "list") return ok(byBranch(args[args.indexOf("--head") + 1]) ? [view(byBranch(args[args.indexOf("--head") + 1]), "list")] : [])
    if (args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      const number = prs.size + 1
      prs.set(number, { number, branch, url: `https://github.example/team/workspace/pull/${number}`, state: "OPEN", labels: [], head: git(origin, ["rev-parse", `refs/heads/${branch}`]), base: main(), mergeCommit: null })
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
    if (args[0] === "api" && args.some((arg) => arg.includes("/status?"))) {
      return ok([{ statuses: options.pending ? [] : [{ context: "cit-check", state: "success" }] }])
    }
    if (args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) {
      return ok([{ check_runs: [{ id: 7, name: "workspace-policy", status: options.pending ? "in_progress" : "completed", conclusion: options.pending ? null : "success" }] }])
    }
    if (args[0] === "api" && args.includes("PUT")) {
      const pr = byRef(args[args.findIndex((arg) => /\/pulls\/\d+\/merge$/u.test(arg))].match(/pulls\/(\d+)/u)[1])
      const tip = main()
      const mergedTree = spawnSync("git", ["--git-dir", origin, "merge-tree", "--write-tree", tip, pr.head], { encoding: "utf8" })
      if (mergedTree.status !== 0) return { status: 1, stdout: "", stderr: "Pull Request is not mergeable" }
      const tree = mergedTree.stdout.trim().split("\n")[0]
      const mergeSha = spawnSync("git", ["--git-dir", origin, "commit-tree", tree, "-p", tip, "-p", pr.head, "-m", `Merge pull request #${pr.number}`], {
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_NAME: "GitHub", GIT_AUTHOR_EMAIL: "noreply@github.com", GIT_COMMITTER_NAME: "GitHub", GIT_COMMITTER_EMAIL: "noreply@github.com" },
      }).stdout.trim()
      git(origin, ["update-ref", "refs/heads/main", mergeSha, tip])
      pr.state = "MERGED"
      pr.mergeCommit = mergeSha
      return ok({ merged: true, sha: mergeSha })
    }
    if (args[0] === "api" && args.includes("DELETE")) return ok("")
    assert.fail(`unexpected gh call: ${args.join(" ")}`)
  }
  fake.prs = prs
  return fake
}

function publish({ desk, env, gh, head, onto, prPolicy = policy }) {
  return publishPullRequest({ git: runner(gh, desk), spawnGit: gh, root: desk, upstream, head, onto, policy: prPolicy, clock: clockOf(), track: savesFor({ root: desk, env, now: Date.now }) })
}

test("settlement qualifies, labels merge-when-green, and merges a non-conflicting PR whose pinned baseRefOid is behind moved main (#2407, #2412)", async () => {
  const { origin, seed, desk, env } = await world("pinned-base-moved-main")
  const citPolicy = { schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy", "cit-check"] }
  await fs.writeFile(path.join(seed, ".desk", "publication.json"), JSON.stringify(citPolicy))
  git(seed, ["add", ".desk/publication.json"])
  git(seed, ["commit", "-q", "-m", "require cit-check too"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])
  git(desk, ["pull", "-q", "--ff-only"])
  const onto = git(desk, ["rev-parse", "HEAD"])

  await fs.writeFile(path.join(desk, "mine.md"), "my desk save\n")
  git(desk, ["add", "mine.md"])
  git(desk, ["commit", "-q", "-m", "save mine"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const options = { pending: true }
  const gh = pinnedBaseGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto, prPolicy: citPolicy }), /Not yet reported.*cit-check/u)
  assert.equal(gh.prs.get(1).base, onto)
  assert.deepEqual(gh.prs.get(1).labels, [])

  // An unrelated commit lands on `main`, so `main` moves past `pr.base` while PR #1 stays MERGEABLE with pinned `baseRefOid === onto`.
  await fs.writeFile(path.join(seed, "other.md"), "unrelated commit on main\n")
  git(seed, ["add", "other.md"])
  git(seed, ["commit", "-q", "-m", "unrelated move on main"])
  git(seed, ["push", "-q", "origin", "HEAD:main"])

  // Checks finish green on PR #1; settlement must label merge-when-green and merge PR #1 cleanly without opening a duplicate PR.
  options.pending = false
  const settled = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.deepEqual(settled.waiting, [])
  assert.equal(gh.prs.size, 1, "must merge the existing PR without opening a duplicate")
  assert.deepEqual(gh.prs.get(1).labels, ["merge-when-green"])
  assert.equal(gh.prs.get(1).state, "MERGED")
  assert.equal(git(origin, ["show", "refs/heads/main:mine.md"]), "my desk save")
  assert.equal(git(origin, ["show", "refs/heads/main:other.md"]), "unrelated commit on main")
  assert.deepEqual(stuckSaves({ root: desk, env, now: () => Date.now() + 60 * MINUTE }), [])
})

test("settlement rebases when a non-conflicting PR turns conflicting mid-poll, and leaves untrusted baseRefOid waiting (#2412)", async () => {
  const { origin, seed, desk, env } = await world("mid-poll-conflict")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- mine", "save")
  const options = { pending: true }
  const gh = pinnedBaseGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)

  await appendTo(seed, "- theirs", "conflicting append on main")
  git(seed, ["push", "-q", "origin", "HEAD:main"])

  options.pending = false
  let pr1Views = 0
  options.viewOverride = (pr, operation) => {
    if (pr.number !== 1 || operation !== "view") return {}
    pr1Views += 1
    return pr1Views === 1 ? { mergeable: "UNKNOWN" } : { mergeable: "CONFLICTING" }
  }
  const outcome = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.equal(pr1Views, 3, "settleList views UNKNOWN, publishPullRequest hits CONFLICTING, and qualifySave confirms CONFLICTING before rebasing")
  assert.deepEqual(outcome.rebased, [gh.prs.get(1).url])
  assert.equal(gh.prs.get(1).state, "CLOSED")
  assert.equal(gh.prs.get(2).state, "MERGED")
  assert.deepEqual(gh.prs.get(2).labels, ["merge-when-green"])
  const log = git(origin, ["show", "refs/heads/main:log.md"])
  assert.match(log, /- theirs/u)
  assert.match(log, /- mine/u)

  // Non-ancestor / untrusted baseRefOid on a non-conflicting PR does not trigger rebaseSave and stays waiting.
  const w2 = await world("non-ancestor-base")
  const onto2 = git(w2.desk, ["rev-parse", "HEAD"])
  const head2 = await appendTo(w2.desk, "- local", "local")
  const gh2 = pinnedBaseGh(w2.origin, { pending: false })
  assert.throws(() => publish({ desk: w2.desk, env: w2.env, gh: pinnedBaseGh(w2.origin, { pending: true }), head: head2, onto: onto2 }), /checks still missing or pending/u)
  const pr2 = { number: 1, branch: `desk/publish/${head2}`, url: "https://github.example/team/workspace/pull/1", state: "OPEN", labels: [], head: head2, base: "f".repeat(40), mergeCommit: null }
  gh2.prs.set(1, pr2)
  const unresolved = settleSaves({ root: w2.desk, env: w2.env, spawnGit: gh2, clock: clockOf() })
  assert.deepEqual(unresolved.waiting, [pr2.url])
  assert.equal(gh2.prs.size, 1, "untrusted baseRefOid stays waiting without rebasing")
})

test("background worker keeps polling a pending PR across moved main without opening duplicates, and delivers new commits when HEAD changes (#2407, #2412)", async () => {
  for (const replayed of [false, true]) {
    const { origin, seed, desk, env } = await world(`worker-no-dup-${replayed ? "replay" : "ff"}`)
    if (replayed) {
      await fs.writeFile(path.join(seed, "before.md"), "before\n")
      git(seed, ["add", "before.md"])
      git(seed, ["commit", "-q", "-m", "remote ahead before local commit"])
      git(seed, ["push", "-q", "origin", "HEAD:main"])
    }
    await fs.writeFile(path.join(desk, "mine.md"), "my save\n")
    git(desk, ["add", "mine.md"])
    git(desk, ["commit", "-q", "-m", "save mine"])
    const options = { pending: true }
    const gh = pinnedBaseGh(origin, options)
    let retries = 0
    const result = await runPushWorker({
      root: desk, env, spawnGit: gh, debounceMs: 0, retryDelaysMs: [1],
      publicationClock: clockOf(),
      clock: {
        now: Date.now,
        sleep: async (ms) => {
          if (ms !== 1) return
          retries += 1
          if (retries === 1) {
            await fs.writeFile(path.join(seed, "moved.md"), "moved while checks pending\n")
            git(seed, ["add", "moved.md"])
            git(seed, ["commit", "-q", "-m", "main advances mid-queue"])
            git(seed, ["push", "-q", "origin", "HEAD:main"])
          }
          if (retries === 3) options.pending = false
        },
      },
      fileProblem: () => assert.fail("pending checks are not a Desk defect"),
    })
    assert.equal(result.result, "ok")
    assert.equal(retries, 3)
    assert.equal(gh.prs.size, 1, "must keep polling PR #1 instead of spawning duplicate PRs on moved main")
    assert.deepEqual(gh.prs.get(1).labels, ["merge-when-green"])
    assert.equal(gh.prs.get(1).state, "MERGED")
    assert.equal(git(origin, ["show", "refs/heads/main:mine.md"]), "my save")
    assert.equal(git(origin, ["show", "refs/heads/main:moved.md"]), "moved while checks pending")
  }

  // If a new local commit arrives while PR #1 is pending, the worker does not short-circuit and delivers the newer HEAD.
  const { origin, desk, env } = await world("worker-new-head")
  await fs.writeFile(path.join(desk, "first.md"), "first\n")
  git(desk, ["add", "first.md"])
  git(desk, ["commit", "-q", "-m", "first"])
  const options = { pending: true }
  const gh = pinnedBaseGh(origin, options)
  let retries = 0
  const result = await runPushWorker({
    root: desk, env, spawnGit: gh, debounceMs: 0, retryDelaysMs: [1],
    publicationClock: clockOf(),
    clock: {
      now: Date.now,
      sleep: async (ms) => {
        if (ms !== 1) return
        retries += 1
        if (retries === 1) {
          await fs.writeFile(path.join(desk, "second.md"), "second\n")
          git(desk, ["add", "second.md"])
          git(desk, ["commit", "-q", "-m", "second"])
          options.pending = false
        }
      },
    },
    fileProblem: () => assert.fail("pending checks are not a Desk defect"),
  })
  assert.equal(result.result, "ok")
  assert.equal(git(origin, ["show", "refs/heads/main:second.md"]), "second")

  // If settlement has a pending PR whose URL differs from the checkout's tracked publication, the worker delivers normally.
  const other = await world("worker-other-pending")
  await fs.writeFile(path.join(other.desk, "a.md"), "a\n")
  git(other.desk, ["add", "a.md"])
  git(other.desk, ["commit", "-q", "-m", "a"])
  const otherHead = git(other.desk, ["rev-parse", "HEAD"])
  const otherOpts = { pending: true }
  const otherGh = pinnedBaseGh(other.origin, otherOpts)
  assert.throws(() => publish({ desk: other.desk, env: other.env, gh: otherGh, head: otherHead, onto: git(other.desk, ["rev-parse", "HEAD^"]) }), /checks still missing or pending/u)
  await fs.writeFile(path.join(other.desk, "b.md"), "b\n")
  git(other.desk, ["add", "b.md"])
  git(other.desk, ["commit", "-q", "-m", "b"])
  updateSyncStatus(other.desk, other.env, { publication: { url: "https://github.example/team/workspace/pull/999", pending_checks: true } })
  const otherRes = await runPushWorker({
    root: other.desk, env: other.env, spawnGit: otherGh, debounceMs: 0, retryDelaysMs: [1],
    publicationClock: clockOf(),
    clock: { now: Date.now, sleep: async (ms) => { if (ms === 1) otherOpts.pending = false } },
    fileProblem: () => assert.fail("not a Desk defect"),
  })
  assert.equal(otherRes.result, "ok")
  assert.equal(git(other.origin, ["show", "refs/heads/main:b.md"]), "b")
})

test("session sync schedules settlement for unconflicted saves stuck past ten minutes even with nothing new locally (#2412)", async () => {
  const { origin, desk, env } = await world("sync-stuck-unconflicted")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head = await appendTo(desk, "- stranded save", "save")
  const gh = pinnedBaseGh(origin, { pending: true })
  assert.throws(() => publish({ desk, env, gh, head, onto }), /checks still missing or pending/u)
  updateSyncStatus(desk, env, { delivered: [head] })
  const scheduled = []
  const started = Date.now()
  await syncWorkspace({ scheduleDelivery: (call) => scheduled.push(call), root: desk, env, now: () => started + 5 * MINUTE })
  assert.equal(scheduled.length, 0, "a fresh waiting save (<10 min) does not schedule a worker on sync")
  await syncWorkspace({ scheduleDelivery: (call) => scheduled.push(call), root: desk, env, now: () => started + 15 * MINUTE })
  assert.equal(scheduled.length, 1, "an unconflicted save stuck past 10 min schedules settlement")
  updateSyncStatus(desk, env, (current) => ({ unmerged_saves: current.unmerged_saves.map((save) => ({ ...save, conflict: { files: ["app.json"] } })) }))
  await syncWorkspace({ scheduleDelivery: (call) => scheduled.push(call), root: desk, env, now: () => started + 30 * MINUTE })
  assert.equal(scheduled.length, 1, "a save already marked with a content conflict does not respawn workers on every sync")
})

test("queued local commits wait for the active pending PR without spawning duplicates, use short pending-check sleeps, and drain immediately on merge (#2683)", async () => {
  const { origin, desk, env } = await world("worker-queued-drain")
  await fs.writeFile(path.join(desk, "first.md"), "first\n")
  git(desk, ["add", "first.md"])
  git(desk, ["commit", "-q", "-m", "first"])
  const options = { pending: true }
  const gh = pinnedBaseGh(origin, options)
  const retrySleeps = []
  const result = await runPushWorker({
    root: desk, env, spawnGit: gh, debounceMs: 0,
    publicationClock: clockOf(),
    clock: {
      now: Date.now,
      sleep: async (ms) => {
        if (ms <= 100) return
        retrySleeps.push(ms)
        if (retrySleeps.length === 1) {
          // A second local commit arrives while PR #1 is still pending checks.
          await fs.writeFile(path.join(desk, "second.md"), "second\n")
          git(desk, ["add", "second.md"])
          git(desk, ["commit", "-q", "-m", "second"])
        }
        if (retrySleeps.length === 4) options.pending = false
      },
    },
    fileProblem: () => assert.fail("pending checks are not a Desk defect"),
  })
  assert.equal(result.result, "ok")
  // Production pending-check retries cap at 15 s (never 60 s).
  assert.deepEqual(retrySleeps, [2000, 5000, 10_000, 15_000])
  // Exactly 2 PRs total: PR #1 for first.md, then PR #2 for second.md opened immediately once PR #1 merged (no duplicate while pending!).
  assert.equal(gh.prs.size, 2)
  assert.equal(gh.prs.get(1).state, "MERGED")
  assert.equal(gh.prs.get(2).state, "MERGED")
  assert.equal(git(origin, ["show", "refs/heads/main:first.md"]), "first")
  assert.equal(git(origin, ["show", "refs/heads/main:second.md"]), "second")
  const status = readSyncStatus({ root: desk, env })
  assert.equal(status.blocked, false)
  assert.equal(status.unpushed, 0)
  // Both PRs exceeded 60 s under clockOf(), each counted once (never inflated across PR #1's retries).
  assert.equal(status.publication_slo_breaches, 2)
  assert.equal(status.publication.url, gh.prs.get(2).url)
})

test("settlement tracks pending rebased replacements without spawning duplicates and refreshes main across multi-save sweeps (#2683)", async () => {
  const { origin, seed, desk, env } = await world("worker-rebased-pending")
  await fs.writeFile(path.join(desk, "a.md"), "a\n")
  git(desk, ["add", "a.md"])
  git(desk, ["commit", "-q", "-m", "a"])
  let pr1Conflicting = false
  const options = {
    pending: true,
    viewOverride: (pr) => (pr.number === 1 && pr1Conflicting ? { mergeable: "CONFLICTING" } : {}),
  }
  const gh = pinnedBaseGh(origin, options)
  // Initial pending PR #1, then main advances conflictingly with PR #1 so settlement rebases PR #1 -> PR #2 (still pending!).
  let round = 0
  const result = await runPushWorker({
    root: desk, env, spawnGit: gh, debounceMs: 0, retryDelaysMs: [1],
    publicationClock: clockOf(),
    clock: {
      now: Date.now,
      sleep: async (ms) => {
        if (ms !== 1) return
        round += 1
        if (round === 1) {
          await appendTo(seed, "- remote", "remote move")
          git(seed, ["push", "-q", "origin", "HEAD:main"])
          pr1Conflicting = true
        }
        if (round === 2) {
          // PR #1 was rebased into PR #2 (still pending); worker must keep qualifying PR #2, not open PR #3.
          assert.equal(gh.prs.size, 2)
          assert.equal(gh.prs.get(1).state, "CLOSED")
          assert.equal(gh.prs.get(2).state, "OPEN")
          options.pending = false
        }
      },
    },
    fileProblem: () => assert.fail("not a Desk defect"),
  })
  assert.equal(result.result, "ok")
  assert.equal(gh.prs.size, 2, "must not spawn PR #3 while rebased PR #2 is pending")
  assert.equal(gh.prs.get(2).state, "MERGED")
  assert.equal(git(origin, ["show", "refs/heads/main:a.md"]), "a")
  const status = readSyncStatus({ root: desk, env })
  assert.equal(status.publication.url, gh.prs.get(2).url)
  assert.equal(typeof status.last_push_at, "string")
})

test("multi-save settlement refreshes main after merging save #1 before checking save #2 (#2683)", async () => {
  const { origin, desk, env } = await world("multi-save-refresh-main")
  const onto = git(desk, ["rev-parse", "HEAD"])
  const head1 = await appendTo(desk, "- first save", "first")
  const options = { pending: true }
  const gh = pinnedBaseGh(origin, options)
  assert.throws(() => publish({ desk, env, gh, head: head1, onto }), /checks still missing or pending/u)
  const head2 = await appendTo(desk, "- second save", "second")
  assert.throws(() => publish({ desk, env, gh, head: head2, onto }), /checks still missing or pending/u)
  options.pending = false
  const settled = settleSaves({ root: desk, env, spawnGit: gh, clock: clockOf() })
  assert.equal(settled.merged.length, 2)
  assert.equal(gh.prs.get(1).state, "MERGED")
  assert.equal(gh.prs.get(2).state, "MERGED")
  const log = git(origin, ["show", "refs/heads/main:log.md"])
  assert.match(log, /- first save/u)
  assert.match(log, /- second save/u)

  // A rebased replacement whose check fails (not pending) does not enter outcome.pending.
  const wFail = await world("rebase-failed-check")
  const ontoFail = git(wFail.desk, ["rev-parse", "HEAD"])
  const headFail = await appendTo(wFail.desk, "- mine", "mine")
  const ghFail = pinnedBaseGh(wFail.origin, { pending: true })
  assert.throws(() => publish({ desk: wFail.desk, env: wFail.env, gh: ghFail, head: headFail, onto: ontoFail }), /checks still missing or pending/u)
  await appendTo(wFail.seed, "- theirs", "theirs")
  git(wFail.seed, ["push", "-q", "origin", "HEAD:main"])
  const failingReplacement = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "api" && args.some((arg) => arg.includes("/check-runs"))) {
      return { status: 0, stdout: JSON.stringify([{ check_runs: [{ id: 7, name: "workspace-policy", status: "completed", conclusion: "failure" }] }]) }
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === ghFail.prs.get(1).url) {
      const res = ghFail(cmd, args, opts)
      return { ...res, stdout: JSON.stringify({ ...JSON.parse(res.stdout), mergeable: "CONFLICTING" }) }
    }
    return ghFail(cmd, args, opts)
  }
  const failOutcome = settleSaves({ root: wFail.desk, env: wFail.env, spawnGit: failingReplacement, clock: clockOf() })
  assert.deepEqual(failOutcome.rebased, [ghFail.prs.get(1).url])
  assert.equal(failOutcome.pending, undefined)
})
