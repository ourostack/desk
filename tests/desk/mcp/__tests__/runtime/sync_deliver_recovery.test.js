import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, intercept, mkDiverged, requireLinear, write, card } from "./_sync_delivery.js"
import { blockedRef, deskPushNote, readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { catchUpBehind, deliver, deliveryPaths, mergeDeskText, readUndeliveredCommits, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"

test("a fetch that loses a loose object to a sibling finishes before another worker can see a block (#3312)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  const oid = bare(origin, ["rev-parse", "main:tasks/ship.md"]).trim()
  const object = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`
  const before = git(desk, ["rev-parse", "@{u}"])
  let fetches = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch") && ++fetches === 1) {
      // The sibling has unpacked the object, but has not advanced the tracking ref. Only another fetch can give us the new tip.
      git(desk, ["-c", "fetch.unpackLimit=100", "fetch", "-q", "--no-tags", "--refmap=", "origin", "refs/heads/main"])
      assert.equal(git(desk, ["rev-parse", "@{u}"]), before)
      assert.ok(existsSync(path.join(desk, object)))
      return { status: 128, stderr: `error: unable to write file ${object}: Permission denied\nfatal: failed to write object\nfatal: unpack-objects failed\n` }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, retryDelaysMs: [], spawnGit, fileProblem: () => assert.fail("not filed") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(fetches, 2)
  assert.equal(bare(origin, ["rev-list", "--count", "--merges", "main"]).trim(), "1")
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /- elsewhere[\s\S]*- here|- here[\s\S]*- elsewhere/u)
  assert.equal(bare(origin, ["show", "main:tasks/b.md"]), "b\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("fetch refuses missing, unreadable and unrelated objects and reports the retry's own failure (#3312)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const before = bare(origin, ["rev-parse", "main"]).trim()
  await commit(desk, "tasks/b.md", "b\n", "local")
  const object = `.git/objects/${before.slice(0, 2)}/${before.slice(2)}`
  const broken = `.git/objects/ab/${"1".repeat(38)}`
  await write(desk, broken, "not a Git object")
  const deny = file => `error: unable to write file ${file}: Permission denied`
  for (const [first, second, layout] of [
    [deny(`.git/objects/ab/${"0".repeat(38)}`)],
    [deny(broken)],
    [deny(path.join(elsewhere, object))],
    [deny(".git/index")],
    [`error: unable to write file ${object}: No space left on device`],
    [deny(object), undefined, { status: 128, stderr: "fatal: not a git repository" }],
    [deny(object), deny(object)],
    [deny(object), "fatal: Authentication failed"],
  ]) {
    let fetches = 0
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("fetch")) return { status: 128, stderr: ++fetches === 1 ? first : second }
      if (layout && args.includes("--git-path") && args.at(-1) === "objects") return layout
      return spawnSync(cmd, args, opts)
    }
    const outcome = deliver({ root: path.join(desk, "tasks"), spawnGit })
    assert.equal(outcome.state, "failed")
    assert.equal(outcome.reason, second === "fatal: Authentication failed" ? "auth_failed" : "fetch_failed")
    assert.equal(outcome.error, second ?? first)
    assert.equal(fetches, second ? 2 : 1, first)
  }
  assert.equal(bare(origin, ["rev-parse", "main"]).trim(), before)
})

test("an incomplete fetch after an object race cannot publish from a stale tracking ref (#3312)", async (t) => {
  const { origin, desk } = await mkDiverged()
  const tip = bare(origin, ["rev-parse", "main"]).trim()
  const object = `.git/objects/${tip.slice(0, 2)}/${tip.slice(2)}`
  const lock = path.join(desk, ".git", "refs", "remotes", "origin", "main.lock")
  git(desk, ["-c", "fetch.unpackLimit=100", "fetch", "-q", "--no-tags", "--refmap=", "origin", "refs/heads/main"])
  assert.ok(existsSync(path.join(desk, object)))
  assert.ok(!existsSync(lock))
  assert.notEqual(git(desk, ["rev-parse", "@{u}"]).trim(), tip)
  for (const [name, retry, reason] of [
    ["ref permission denied", { status: 1, stderr: `error: cannot lock ref 'refs/remotes/origin/main': Unable to create '${lock}': Permission denied` }, "fetch_failed"],
    ["zero exit after timeout", { status: 0, error: { code: "ETIMEDOUT" } }, "deadline"],
    ["zero exit with a signal", { status: 0, signal: "SIGTERM" }, "fetch_failed"],
  ]) await t.test(name, () => {
    let fetches = 0
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("fetch")) return ++fetches === 1 ? { status: 128, stderr: `error: unable to write file ${object}: Permission denied` } : retry
      if (args.includes("push")) assert.fail("attempted to publish from the stale tracking ref")
      return spawnSync(cmd, args, opts)
    }
    const outcome = deliver({ root: desk, spawnGit })
    assert.equal(fetches, 2)
    assert.equal(outcome.state, "failed")
    assert.equal(outcome.reason, reason)
    if (retry.stderr) assert.equal(outcome.error, retry.stderr)
  })
})

test("a fetch that loses the tracking branch to another worker's fetch uses what that one fetched, once its lock file is gone", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "saved\n", "desk: save")
  const lockFile = path.join(desk, ".git", "refs", "remotes", "origin", "main.lock")
  const refusal = (why) => intercept((args) => args.includes("fetch"), () => ({ status: 1, stdout: "", stderr: `error: cannot lock ref 'refs/remotes/origin/main': ${why}` }))
  const held = refusal(`Unable to create '${lockFile}': File exists.`)

  // A Git that crashed left its lock file: every look finds it, and the failure names it.
  writeFileSync(lockFile, "")
  let looks = 0
  const crashed = deliver({ root: desk, spawnGit: held, publicationClock: { now: Date.now, sleep: () => { looks += 1 } } })
  assert.equal(crashed.reason, "fetch_failed")
  assert.ok(crashed.error.includes(lockFile), crashed.error)
  assert.equal(looks, 2)

  // Another worker's fetch finishes while this one looks.
  assert.equal(deliver({ root: desk, spawnGit: held, publicationClock: { now: Date.now, sleep: () => unlinkSync(lockFile) } }).state, "delivered")
  await commit(desk, "tasks/more.md", "saved\n", "desk: save more")
  assert.equal(deliver({ root: desk, spawnGit: refusal("is at 1 but expected 2") }).state, "delivered")
  assert.deepEqual(subjectsOnOrigin(origin).slice(0, 2), ["desk: save more", "desk: save"])
})

test("a delivery clears the worktrees of push workers that ended, and leaves a running one's alone", async () => {
  const { desk } = await mkShared()
  const env = process.env
  const ended = spawnSync(process.execPath, ["-e", ""]).pid
  const left = deliveryPaths({ root: desk, env, pid: ended })
  const running = deliveryPaths({ root: desk, env, pid: process.ppid })
  for (const dir of [left.tree, left.scratch, running.tree]) mkdirSync(dir, { recursive: true })
  assert.equal(deliver({ root: desk, env }).state, "nothing")
  assert.deepEqual([left.tree, left.scratch, running.tree].map((dir) => existsSync(dir)), [false, false, true])
})

test("a commit made just after the worker's last check, is still pushed", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  let injected = false
  const lateCommit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!injected && args.includes("--cherry-pick") && result.stdout.trim() === "") {
      injected = true
      writeFileSync(path.join(desk, "tasks/late.md"), "late\n")
      git(desk, ["add", "--", "tasks/late.md"])
      git(desk, ["commit", "-q", "-m", "late", "--", "tasks/late.md"])
    }
    return result
  }
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: lateCommit }), { result: "ok" })
  assert.equal(injected, true)
  assert.equal(bare(origin, ["log", "-1", "--format=%s", "main"]).trim(), "late")
})

test("a write tool's note says the work is only local, how much and why, while the last push is blocked", async () => {
  const { desk } = await mkShared()
  const note = "Desk committed this card and is pushing it in the background."
  assert.deepEqual(deskPushNote({ root: desk, note }), { desk_note: note })
  updateSyncStatus(desk, process.env, { blocked: true, reason: "auth_failed", paths: [] })
  assert.deepEqual(deskPushNote({ root: desk, note }), { desk_note: note }, "a stale record with nothing local says nothing")
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  const blocked = deskPushNote({ root: desk, note })
  assert.equal(blocked.desk_unpushed, 2)
  assert.equal(blocked.desk_push_blocked, "auth_failed")
  assert.match(blocked.desk_note, /not on the remote yet: the last push failed because the remote refused this machine's credentials, so 2 local Desk commit\(s\) are only on this machine; to look further, call desk_status.*friction_add with \{"error_code":"desk_push_blocked"\}/u)
  assert.doesNotMatch(blocked.desk_note, /pushing it in the background/u)
  updateSyncStatus(desk, process.env, { blocked: true, reason: null, paths: "state.json" })
  assert.equal(deskPushNote({ root: desk, note }).desk_push_blocked, null)
  updateSyncStatus(desk, process.env, { reason: "conflict", paths: ["state.json"] })
  assert.match(deskPushNote({ root: desk, note }).desk_note, /could not resolve on its own: state\.json/u)
  assert.equal(deskPushNote({ root: desk, note, spawnGit: () => { throw new Error("boom") } }).desk_note, note)
  assert.equal(deskPushNote({ root: desk, note, spawnGit: () => ({ status: 1, stdout: "", stderr: "" }) }).desk_note, note)
})

test("desk_save's reply says its commit is only local, never that it is pushing, while the push is blocked", async () => {
  const { desk } = await mkShared()
  updateSyncStatus(desk, process.env, { blocked: true, reason: "unreachable", paths: [] })
  const result = await desk_save({ deskRoot: desk, input: { files: [{ path: "tasks/notes.md", content: "notes\n" }], message: "save notes" }, schedulePush: () => {} })
  assert.equal(result.desk_pushed, false)
  assert.equal(result.desk_unpushed, 1)
  assert.match(result.desk_note, /^desk: push: Desk committed this, but it is not on the remote yet: the last push failed because the remote could not be reached/u)
})

test("boot starts delivery for local commits unless the remote cannot be used, and says how many and why", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const started = []
  const scheduleDelivery = (args) => started.push(args)
  const ok = await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })
  assert.deepEqual(ok.unpushed, { count: 1, delivering: true, reason: null, paths: [] })
  assert.deepEqual(started.map((args) => args.debounceMs), [0])

  updateSyncStatus(desk, process.env, { blocked: true, reason: "conflict", paths: ["state.json"], delivered: "not a list" })
  assert.deepEqual((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed, { count: 1, delivering: true, reason: "conflict", paths: ["state.json"] })
  updateSyncStatus(desk, process.env, { blocked: true, reason: undefined, paths: "x", delivered: [] })
  assert.deepEqual((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed, { count: 1, delivering: true, reason: null, paths: [] })
  // #3846: once this clone has pushed, a block older than the only commit left here is about commits the remote has taken.
  const [before, after] = [-60_000, 60_000].map(ms => new Date(Date.now() + ms).toISOString())
  updateSyncStatus(desk, process.env, { blocked: true, reason: "conflict", paths: ["state.json"], unpushed: 1, at: after, ...blockedRef(desk) })
  assert.deepEqual((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed, { count: 1, delivering: true, reason: "conflict", paths: ["state.json"], failed_at: after })
  updateSyncStatus(desk, process.env, { at: before })
  assert.equal((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed.reason, "conflict", "nothing was pushed")
  git(desk, ["commit", "-q", "--allow-empty", "-m", "by hand"])
  git(desk, ["push", "-q", "origin", "HEAD:main"])
  await commit(desk, "tasks/b.md", "b\n", "b")
  assert.deepEqual((await syncWorkspace({ root: desk, env: process.env, scheduleDelivery })).unpushed, { count: 1, delivering: true, reason: null, paths: [] })
  updateSyncStatus(desk, process.env, { blocked: false, fetchedAt: 0 })

  git(desk, ["remote", "set-url", "origin", path.join(desk, "no-such-origin")])
  const offline = await syncWorkspace({ root: desk, env: process.env, scheduleDelivery, fileProblem: () => ({ file: "none" }) })
  assert.equal(offline.state, "unresolved")
  assert.deepEqual(offline.unpushed, { count: 1, delivering: false, reason: offline.cause, paths: [] })
  assert.ok(["unreachable", "auth_failed"].includes(offline.cause), offline.cause)
  assert.match(offline.diagnostic, /the remote cannot be used from this machine right now/u)
  assert.equal(started.length, 6, "nothing is started while the remote cannot be used")
})

test("a delivery keeps the delivered entries another writer records while it pushes", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  let injected = false
  let delivering = false
  // Inside the delivery, after the loop's read: the remote-tracking ref has moved, then another writer's entry lands and
  // the checkout is reported behind, so the delivered list is kept (a followed checkout clears it) and the loop writes its union.
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref") && !args.includes("HEAD")) delivering = true
    if (delivering && !injected && args.includes("rev-parse") && args.includes("HEAD")) {
      injected = true
      updateSyncStatus(desk, process.env, (current) => ({ delivered: [...(Array.isArray(current.delivered) ? current.delivered : []), "other-writer-entry"] }))
      return { status: 0, stdout: `${"0".repeat(40)}\n`, stderr: "" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.deepEqual(await runPushWorker({ root: desk, env: process.env, clock: instantClock, spawnGit, fileProblem: () => {} }), { result: "ok" })
  const delivered = readSyncStatus({ root: desk, env: process.env }).delivered
  assert.ok(delivered.includes("other-writer-entry"), JSON.stringify(delivered))
  assert.equal(delivered.length, 3, "the two pushed commits and the other writer's entry, each once")
})

test("boot asks the worker to verify an unreadable pending list without claiming a count", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const unreadable = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 1, stdout: "", stderr: "" }))
  const started = []
  const result = await syncWorkspace({ root: desk, env: process.env, spawnGit: unreadable, scheduleDelivery: request => started.push(request.root) })
  assert.deepEqual(started, [desk])
  assert.equal("unpushed" in result, false)
})

// A commit made while the fetch runs (after deliver captured its head) must not be acknowledged as delivered (#567).
async function mkArrivingCommit() {
  const shared = await mkShared()
  await commit(shared.desk, "tasks/before.md", "before\n", "before fetch")
  const captured = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  let arrived = null
  const spawnGit = (command, args, options) => {
    if (args.includes("fetch") && arrived === null) {
      writeFileSync(path.join(shared.desk, "tasks/during.md"), "during\n")
      git(shared.desk, ["add", "--", "tasks/during.md"])
      git(shared.desk, ["commit", "-q", "-m", "during fetch", "--", "tasks/during.md"])
      arrived = git(shared.desk, ["rev-parse", "HEAD"]).trim()
    }
    return spawnSync(command, args, options)
  }
  return { ...shared, captured, spawnGit, arrived: () => arrived }
}

test("deliver acknowledges only the commits inside its captured head when a commit arrives during the fetch", async () => {
  const { origin, desk, captured, spawnGit, arrived } = await mkArrivingCommit()

  const result = deliver({ root: desk, spawnGit })

  assert.equal(result.state, "delivered")
  assert.deepEqual(result.delivered, [captured])
  assert.ok(!result.delivered.includes(arrived()))
  assert.equal(bare(origin, ["rev-parse", "main"]).trim(), captured)
  assert.deepEqual(undeliveredCommits({ root: desk, delivered: result.delivered }), [arrived()], "the arriving commit is still owed")
})

test("the push worker delivers a commit that arrived during the fetch on its next run instead of suppressing it", async () => {
  const { origin, desk, spawnGit, arrived } = await mkArrivingCommit()
  const options = { root: desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, spawnGit }

  await runPushWorker(options)
  await runPushWorker(options)

  assert.equal(bare(origin, ["rev-parse", "main"]).trim(), arrived())
  assert.equal(bare(origin, ["show", "main:tasks/during.md"]), "during\n")
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("a pre-push hook tests the rebuilt tree that lands, not the shared checkout that has not caught up yet (#1680)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "trimmed\n", "trim shared notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const hook = path.join(desk, ".git", "hooks", "pre-push")
  writeFileSync(hook, "#!/bin/sh\ngrep -q trimmed notes/shared.md || { echo 'notes are over budget' >&2; exit 1; }\n", { mode: 0o755 })
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.ok(subjectsOnOrigin(origin).includes("desk: card update"))
})

test("a hook that refuses the rebuilt tree too still reports the push as rejected (#1680)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "trimmed\n", "trim shared notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.reason, "push_rejected", JSON.stringify(result))
  assert.equal(subjectsOnOrigin(origin).includes("desk: card update"), false)
})

test("when the full checkout of the rebuilt tree cannot be made, the hook's refusal is what is reported (#1680)", async () => {
  for (const step of ["add", "read-tree"]) {
    const { desk, elsewhere } = await mkShared()
    await commit(elsewhere, "notes/shared.md", "trimmed\n", "trim shared notes")
    git(elsewhere, ["push", "-q", "origin", "main"])
    writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")
    let seen = 0
    const broken = intercept((args) => args.includes(step) && (step === "add" ? args.includes("worktree") : true) && ++seen === 2, () => ({ status: 128, stdout: "", stderr: "fatal: boom\n" }))

    assert.equal(deliver({ root: desk, spawnGit: broken }).reason, "push_rejected", step)
  }
})

test("an add-commit whose exact files already landed on origin and were later edited counts as delivered (#2275, #2258)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const initialCard = card({ status: "processing", updated: "2026-12-04T10:00:00Z", progress: ["created"] })
  // Local add-commit adding .sh (executable), .tsv, and task.md.
  await write(desk, "lane/ship.sh", "#!/bin/sh\necho v1\n")
  await fs.chmod(path.join(desk, "lane/ship.sh"), 0o755)
  await write(desk, "lane/prs.tsv", "pr\tstate\n1\topen\n")
  await write(desk, "lane/task.md", initialCard)
  git(desk, ["add", "--", "lane/ship.sh", "lane/prs.tsv", "lane/task.md"])
  git(desk, ["commit", "-q", "-m", "add lane files"])
  // Plus an unrelated subsequent save that must not be stranded.
  await commit(desk, "tasks/unrelated.md", "unrelated save\n", "desk: unrelated save")

  // Simulate those exact files reaching origin via an earlier merged publish PR and then getting edited on origin.
  git(elsewhere, ["checkout", "-q", "-b", "desk/publish/pr-1"])
  await write(elsewhere, "lane/ship.sh", "#!/bin/sh\necho v1\n")
  await fs.chmod(path.join(elsewhere, "lane/ship.sh"), 0o755)
  await write(elsewhere, "lane/prs.tsv", "pr\tstate\n1\topen\n")
  await write(elsewhere, "lane/task.md", initialCard)
  git(elsewhere, ["add", "--", "lane/ship.sh", "lane/prs.tsv", "lane/task.md"])
  git(elsewhere, ["commit", "-q", "-m", "publish lane files"])
  git(elsewhere, ["checkout", "-q", "main"])
  git(elsewhere, ["merge", "-q", "--no-ff", "-m", "Merge publish PR #7151", "desk/publish/pr-1"])
  await commit(elsewhere, "lane/ship.sh", "#!/bin/sh\necho v2\n", "later edit ship.sh")
  await commit(elsewhere, "lane/prs.tsv", "pr\tstate\n1\tmerged\n", "later edit prs.tsv")
  await commit(elsewhere, "lane/task.md", card({ status: "done", updated: "2026-12-05T10:00:00Z", progress: ["created", "done"] }), "later edit task.md")
  git(elsewhere, ["push", "-q", "origin", "main"])

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })

  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  assert.equal(bare(origin, ["show", "main:lane/ship.sh"]), "#!/bin/sh\necho v2\n", "newer remote content is preserved")
  assert.equal(bare(origin, ["show", "main:lane/prs.tsv"]), "pr\tstate\n1\tmerged\n")
  assert.match(bare(origin, ["show", "main:lane/task.md"]), /^status: done$/mu)
  assert.equal(bare(origin, ["show", "main:tasks/unrelated.md"]), "unrelated save\n", "unrelated save landed")
})

test("a mixed add-commit preserves newer remote content for already-landed files while still delivering new files (#2275)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await write(desk, "lane/already.sh", "#!/bin/sh\necho v1\n")
  await write(desk, "lane/brand-new.sh", "#!/bin/sh\necho new\n")
  git(desk, ["add", "--", "lane/already.sh", "lane/brand-new.sh"])
  git(desk, ["commit", "-q", "-m", "mixed add"])

  await commit(elsewhere, "lane/already.sh", "#!/bin/sh\necho v1\n", "publish already.sh")
  await commit(elsewhere, "lane/already.sh", "#!/bin/sh\necho v2\n", "edit already.sh")
  git(elsewhere, ["push", "-q", "origin", "main"])

  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(outcome.skipped, [])
  assert.equal(bare(origin, ["show", "main:lane/already.sh"]), "#!/bin/sh\necho v2\n")
  assert.equal(bare(origin, ["show", "main:lane/brand-new.sh"]), "#!/bin/sh\necho new\n")
})

test("add/add conflicts never drop unpublished additions, mode changes, recreated files, or unreadable history (#2275)", async () => {
  // 1. Unrelated same-path addition (different content never on origin).
  const unrelated = await mkShared()
  await commit(unrelated.elsewhere, "lane/script.sh", "#!/bin/sh\necho remote\n", "remote script")
  git(unrelated.elsewhere, ["push", "-q", "origin", "main"])
  await commit(unrelated.desk, "lane/script.sh", "#!/bin/sh\necho local-unpublished\n", "local script")
  assert.deepEqual(deliver({ root: unrelated.desk }).skipped.map((s) => s.paths), [["lane/script.sh"]])

  // 2. Deleted and recreated on origin after earlier match: stops at D and refuses to drop local add.
  // Include a companion file in the earlier origin commit so cherry-pick patch-id doesn't skip the local commit before replay().
  const recreated = await mkShared()
  await write(recreated.elsewhere, "lane/script.sh", "#!/bin/sh\necho v1\n")
  await write(recreated.elsewhere, "lane/companion.txt", "companion\n")
  git(recreated.elsewhere, ["add", "--", "lane/script.sh", "lane/companion.txt"])
  git(recreated.elsewhere, ["commit", "-q", "-m", "add v1 with companion"])
  git(recreated.elsewhere, ["rm", "-q", "lane/script.sh"])
  git(recreated.elsewhere, ["commit", "-q", "-m", "delete script"])
  await commit(recreated.elsewhere, "lane/script.sh", "#!/bin/sh\necho recreated\n", "recreate script")
  git(recreated.elsewhere, ["push", "-q", "origin", "main"])
  await commit(recreated.desk, "lane/script.sh", "#!/bin/sh\necho v1\n", "local add v1")
  assert.deepEqual(deliver({ root: recreated.desk }).skipped.map((s) => s.paths), [["lane/script.sh"]])

  // 3. Unreadable git log fails safe and keeps the conflict unresolved.
  const unreadable = await mkShared()
  await write(unreadable.elsewhere, "lane/script.sh", "#!/bin/sh\necho v1\n")
  await write(unreadable.elsewhere, "lane/companion.txt", "companion\n")
  git(unreadable.elsewhere, ["add", "--", "lane/script.sh", "lane/companion.txt"])
  git(unreadable.elsewhere, ["commit", "-q", "-m", "add v1 with companion"])
  await commit(unreadable.elsewhere, "lane/script.sh", "#!/bin/sh\necho v2\n", "edit v2")
  git(unreadable.elsewhere, ["push", "-q", "origin", "main"])
  await commit(unreadable.desk, "lane/script.sh", "#!/bin/sh\necho v1\n", "local add v1")
  const failLog = intercept((args) => args.includes("log") && args.includes("--raw"), () => ({ status: 128, stdout: "", stderr: "fatal: unreadable\n" }))
  assert.deepEqual(deliver({ root: unreadable.desk, spawnGit: failLog }).skipped.map((s) => s.paths), [["lane/script.sh"]])
})

// #2187: concurrent task.md merges keep one **Next step:** paragraph instead of stacking duplicates,
// and an unreadable post-fetch rev-list fails cleanly as pending_unreadable instead of crashing deliver().
test("#2187: mergeDeskText reconciles **Next step:** to one paragraph instead of stacking duplicates", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const mk = (updated, nextLine, progress) => `---\ntitle: Work\nstatus: processing\nupdated: ${updated}\n---\n\n# Work\n\n${nextLine === null ? "" : `**Next step:** ${nextLine}\n\n`}## Progress log\n\n${progress.map((p) => `- ${p}`).join("\n")}\n`

  // Both sides changed **Next step:** — newer side wins, both progress entries stay, only one **Next step:** remains.
  const bothChanged = mergeDeskText({
    base: mk("2026-12-01T10:00:00Z", "Step 1.", ["started"]),
    ours: mk("2026-12-02T09:00:00Z", "Step 2 (remote).", ["started", "remote"]),
    theirs: mk("2026-12-02T10:00:00Z", "Step 3 (local).", ["started", "local"]),
    oursIsNewer: true,
    union,
  })
  assert.equal((bothChanged.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(bothChanged, /^\*\*Next step:\*\* Step 3 \(local\)\.$/mu)
  assert.match(bothChanged, /^- remote$/mu)
  assert.match(bothChanged, /^- local$/mu)

  // Only the older side changed **Next step:** while the newer side left it at base — older side's deliberate update wins.
  const olderOnlyChanged = mergeDeskText({
    base: mk("2026-12-01T10:00:00Z", "Step 1.", ["started"]),
    ours: mk("2026-12-02T09:00:00Z", "Step 2 (remote).", ["started", "remote"]),
    theirs: mk("2026-12-02T10:00:00Z", "Step 1.", ["started", "local"]),
    oursIsNewer: false,
    union,
  })
  assert.equal((olderOnlyChanged.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(olderOnlyChanged, /^\*\*Next step:\*\* Step 2 \(remote\)\.$/mu)

  // Newer side removed **Next step:** (e.g. finished card) while older side kept base — stays removed.
  const newerRemoved = mergeDeskText({
    base: mk("2026-12-01T10:00:00Z", "Step 1.", ["started"]),
    ours: mk("2026-12-02T09:00:00Z", "Step 1.", ["started", "remote"]),
    theirs: mk("2026-12-02T10:00:00Z", null, ["started", "done"]),
    oursIsNewer: false,
    union: (b, o, t) => t,
  })
  assert.equal((newerRemoved.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 0)

  // Add/add (empty base): keeps newer's **Next step:** or falls back to older's when newer omits it.
  const addBoth = mergeDeskText({
    base: "",
    ours: mk("2026-12-02T09:00:00Z", "From remote.", ["remote"]),
    theirs: mk("2026-12-02T09:00:00Z", "From local.", ["local"]),
    oursIsNewer: false,
    union,
  })
  assert.equal((addBoth.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(addBoth, /^\*\*Next step:\*\* From local\.$/mu)

  const addOlderOnly = mergeDeskText({
    base: "",
    ours: mk("2026-12-02T09:00:00Z", "From older.", ["older"]),
    theirs: mk("2026-12-02T09:00:00Z", null, ["newer"]),
    oursIsNewer: false,
    union,
  })
  assert.equal((addOlderOnly.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1)
  assert.match(addOlderOnly, /^\*\*Next step:\*\* From older\.$/mu)
})

test("#2187: repeated diverged task.md replays keep exactly one **Next step:** paragraph on origin", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const taskCard = (updated, nextStep, progress) => `---\ntitle: Ship it\nstatus: doing\nupdated: ${updated}\n---\n\n# Ship it\n\n**Next step:** ${nextStep}\n\n## Progress log\n\n${progress.map((line) => `- ${line}`).join("\n")}\n`
  await commit(elsewhere, "tasks/ship.md", taskCard("2026-12-01T10:00:00Z", "Initial step.", ["started"]), "seed next step")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["pull", "-q", "--ff-only"])

  await commit(elsewhere, "tasks/ship.md", taskCard("2026-12-02T08:00:00Z", "Remote step 1.", ["started", "remote 1"]), "remote 1")
  await commit(elsewhere, "tasks/ship.md", taskCard("2026-12-02T09:00:00Z", "Remote step 2.", ["started", "remote 1", "remote 2"]), "remote 2")
  git(elsewhere, ["push", "-q", "origin", "main"])

  await commit(desk, "tasks/ship.md", taskCard("2026-12-02T10:00:00Z", "Local step 1.", ["started", "local 1"]), "local 1")
  await commit(desk, "tasks/ship.md", taskCard("2026-12-02T11:00:00Z", "Local step 2.", ["started", "local 1", "local 2"]), "local 2")

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })
  assert.equal(result.result, "ok", JSON.stringify(result))
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.equal((landed.match(/^\*\*Next step:\*\*/gmu) ?? []).length, 1, `expected one Next step, got:\n${landed}`)
  assert.match(landed, /^\*\*Next step:\*\* Local step 2\.$/mu)
  assert.match(landed, /^- remote 2$/mu)
  assert.match(landed, /^- local 2$/mu)
})

test("#2187 / #2674: deliver fails closed as pending_unreadable with scrubbed exit code and stderr when rev-list fails after fetch", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  let fetched = false
  const failAfterFetch = (cmd, args, opts) => {
    const out = spawnSync(cmd, args, opts)
    if (args.includes("fetch")) fetched = true
    if (fetched && args.includes("--cherry-pick")) {
      return { status: 128, stdout: "", stderr: "fatal: unable to open '/Users/alice/secret-desk/.git/objects/pack/pack-1.idx': Permission denied\n" }
    }
    return out
  }
  const outcome = deliver({ root: desk, spawnGit: failAfterFetch })
  assert.equal(outcome.state, "failed")
  assert.equal(outcome.reason, "pending_unreadable")
  assert.equal(outcome.fetched, true)
  assert.equal(outcome.retried, false)
  assert.equal(outcome.error, "git rev-list exited 128: fatal: unable to open '<redacted path>': Permission denied")
  assert.doesNotMatch(outcome.error, /alice|secret-desk/u)
})

test("a timed-out rev-list can exit zero with partial stdout; neither it nor a truncated id is a pending list (#2989)", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/b.md", "b\n", "b")
  for (const [error, stdout] of [[{ code: "ETIMEDOUT" }, `${first}\n`], [null, `${first}\nabc`], [null, "abc\n"]]) {
    const spawnGit = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 0, error, stdout, stderr: "" }))
    assert.equal(undeliveredCommits({ root: desk, spawnGit }), null)
  }
})

test("#2674: deliver compares against the fetched onto commit so detaching HEAD or switching branches during fetch still delivers without moving the new HEAD", async () => {
  for (const switchDuringFetch of [
    (desk) => git(desk, ["checkout", "-q", "--detach", "HEAD"]),
    (desk) => git(desk, ["checkout", "-q", "-b", "untracked-wip"]),
  ]) {
    const { origin, desk, elsewhere } = await mkShared()
    await commit(elsewhere, "tasks/remote.md", "remote\n", "remote change")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await commit(desk, "tasks/local.md", "local\n", "local change")
    const beforeHead = git(desk, ["rev-parse", "HEAD"]).trim()

    let switched = false
    const spawnGit = (cmd, args, opts) => {
      const out = spawnSync(cmd, args, opts)
      if (!switched && args.includes("fetch")) {
        switched = true
        switchDuringFetch(desk)
      }
      return out
    }

    const outcome = deliver({ root: desk, spawnGit })
    assert.equal(outcome.state, "delivered", JSON.stringify(outcome))
    assert.deepEqual(outcome.checkout, { state: "other_branch" })
    assert.equal(bare(origin, ["show", "main:tasks/local.md"]), "local\n")
    assert.equal(bare(origin, ["show", "main:tasks/remote.md"]), "remote\n")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), beforeHead, "switched or detached HEAD must not be moved")
  }
})

test("#2674: deliver fails closed with scrubbed git rev-parse diagnostics when HEAD or fetched onto ref is unreadable or non-OID", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")

  const badHeadExit = intercept((args) => args[2] === "rev-parse" && args[3] === "HEAD", () => ({ status: 128, stdout: "", stderr: "fatal: bad object HEAD\n" }))
  const headFailed = deliver({ root: desk, spawnGit: badHeadExit })
  assert.equal(headFailed.state, "failed")
  assert.equal(headFailed.reason, "pending_unreadable")
  assert.equal(headFailed.fetched, false)
  assert.equal(headFailed.error, "git rev-parse exited 128: fatal: bad object HEAD")

  const emptyHead = intercept((args) => args[2] === "rev-parse" && args[3] === "HEAD", () => ({ status: 0, stdout: "\n", stderr: "" }))
  const headEmpty = deliver({ root: desk, spawnGit: emptyHead })
  assert.equal(headEmpty.state, "failed")
  assert.equal(headEmpty.reason, "pending_unreadable")
  assert.equal(headEmpty.fetched, false)
  assert.equal(headEmpty.error, "git rev-parse exited 0 (no stderr)")

  const badOntoExit = intercept((args) => args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main", () => ({ status: 128, stdout: "", stderr: "fatal: ambiguous argument 'refs/remotes/origin/secret': unknown revision\n" }))
  const ontoFailed = deliver({ root: desk, spawnGit: badOntoExit })
  assert.equal(ontoFailed.state, "failed")
  assert.equal(ontoFailed.reason, "pending_unreadable")
  assert.equal(ontoFailed.fetched, true)
  assert.equal(ontoFailed.error, "git rev-parse exited 128: fatal: ambiguous argument '<redacted ref>': unknown revision")
  assert.doesNotMatch(ontoFailed.error, /secret/u)

  const emptyOnto = intercept((args) => args[2] === "rev-parse" && args[3] === "refs/remotes/origin/main", () => ({ status: 0, stdout: "\n", stderr: "" }))
  const ontoEmpty = deliver({ root: desk, spawnGit: emptyOnto })
  assert.equal(ontoEmpty.state, "failed")
  assert.equal(ontoEmpty.reason, "pending_unreadable")
  assert.equal(ontoEmpty.fetched, true)
  assert.equal(ontoEmpty.error, "git rev-parse exited 0 (no stderr)")
})

test("readUndeliveredCommits falls back to upstreamOf when remote fetch rules omit the branch, even with localized @{u} errors (#2206, #2674)", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/custom-refspec.md", "hello\n", "custom refspec")
  const sha = git(desk, ["rev-parse", "HEAD"]).trim()
  // Remote fetch rule no longer maps main, so `@{u}` fails even though `refs/remotes/origin/main` exists.
  git(desk, ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"])
  assert.deepEqual(readUndeliveredCommits({ root: desk }), { ok: true, commits: [sha] })
  // Localized non-English stderr on `@{u}` still falls back because `rev-parse --verify --quiet @{u}` fails.
  const localized = intercept(
    (args) => args.includes("--cherry-pick") && args.some((arg) => arg.startsWith("@{u}...")),
    () => ({ status: 128, stdout: "", stderr: "fatal: Upstream-Branch ist nicht als Remote-Tracking-Branch gespeichert\n" }),
  )
  assert.deepEqual(readUndeliveredCommits({ root: desk, spawnGit: localized }), { ok: true, commits: [sha] })
  assert.deepEqual(undeliveredCommits({ root: desk }), [sha])
  assert.deepEqual(await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  assert.equal(bare(origin, ["show", "main:tasks/custom-refspec.md"]), "hello\n")

  // When the named tracking ref itself is also missing, readUndeliveredCommits reports failure detail instead of guessing.
  git(desk, ["update-ref", "-d", "refs/remotes/origin/main"])
  const missing = readUndeliveredCommits({ root: desk })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.status, 128)
  assert.match(missing.failure.stderr, /not stored as a remote-tracking branch/u)
})

test("#2682: catchUpBehind, runPushWorker, and syncWorkspace advance a clean diverged default branch once its commits are delivered", async () => {
  // 1. Direct catchUpBehind on a diverged checkout whose local commits match origin as rebased copies.
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/remote.md", "remote\n", "remote change")
  await commit(elsewhere, "tasks/rebased.md", "rebased copy\n", "desk: rebased copy")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/rebased.md", "rebased copy\n", "desk: local copy")
  git(desk, ["fetch", "-q", "origin", "main"])
  const failedTip = intercept(args => args.at(-1) === "refs/remotes/origin/main^{commit}",
    () => ({ status: 128, stdout: git(desk, ["rev-parse", "origin/main"]) }))
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: failedTip }), { state: "diverged" })
  // Fail closed when rev-list cannot verify undelivered commits.
  const revListFails = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 128, stdout: "", stderr: "fatal: bad rev-list\n" }))
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: revListFails }), { state: "diverged" })
  // With all commits verified delivered, catchUpBehind advances local main to origin/main cleanly.
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), bare(origin, ["rev-parse", "main"]).trim())
  assert.equal(git(desk, ["status", "--porcelain"]), "")

  // 2. runPushWorker catches up when pending.commits is empty (e.g. a conflict-merged commit already in `delivered`
  //    whose earlier catch-up was blocked by a dirty file that has since been cleaned).
  const workerCase = await mkShared()
  await commit(workerCase.elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "remote line"] }), "elsewhere: ship")
  await commit(workerCase.elsewhere, "notes/shared.md", "shared notes\nremote edit\n", "elsewhere: notes")
  git(workerCase.elsewhere, ["push", "-q", "origin", "main"])
  await commit(workerCase.desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "local line"] }), "desk: ship done")
  await write(workerCase.desk, "notes/shared.md", "shared notes\ndirty local edit\n")
  // First push delivers the conflict-merged copy, while the dirty file stops catch-up and preserves local edits.
  assert.deepEqual(await runPushWorker({ root: workerCase.desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  assert.notEqual(git(workerCase.desk, ["rev-parse", "HEAD"]).trim(), bare(workerCase.origin, ["rev-parse", "main"]).trim())
  assert.equal(await fs.readFile(path.join(workerCase.desk, "notes/shared.md"), "utf8"), "shared notes\ndirty local edit\n")
  assert.ok(readSyncStatus({ root: workerCase.desk, env: process.env }).delivered.length > 0)
  // Once the dirty file is restored, the next push worker run sees 0 pending commits and advances local main to origin/main.
  git(workerCase.desk, ["checkout", "--", "notes/shared.md"])
  assert.deepEqual(await runPushWorker({ root: workerCase.desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  assert.equal(git(workerCase.desk, ["rev-parse", "HEAD"]).trim(), bare(workerCase.origin, ["rev-parse", "main"]).trim())
  assert.deepEqual(readSyncStatus({ root: workerCase.desk, env: process.env }).delivered, [])
  assert.equal(git(workerCase.desk, ["status", "--porcelain"]), "")

  // 3. syncWorkspace (session start) also catches up a clean diverged checkout whose commits are recorded in `delivered`.
  const syncCase = await mkShared()
  await commit(syncCase.elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "remote line"] }), "elsewhere: ship")
  await commit(syncCase.elsewhere, "notes/shared.md", "shared notes\nremote edit\n", "elsewhere: notes")
  git(syncCase.elsewhere, ["push", "-q", "origin", "main"])
  await commit(syncCase.desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "local line"] }), "desk: ship done")
  await write(syncCase.desk, "notes/shared.md", "shared notes\ndirty local edit\n")
  assert.deepEqual(await runPushWorker({ root: syncCase.desk, env: process.env, clock: instantClock, fileProblem: () => assert.fail("must not file") }), { result: "ok" })
  git(syncCase.desk, ["checkout", "--", "notes/shared.md"])
  updateSyncStatus(syncCase.desk, process.env, { fetchedAt: 0 })
  const synced = await syncWorkspace({ root: syncCase.desk, env: process.env, scheduleDelivery: () => assert.fail("nothing left to deliver") })
  assert.equal(synced.state, "synced")
  assert.equal(git(syncCase.desk, ["rev-parse", "HEAD"]).trim(), bare(syncCase.origin, ["rev-parse", "main"]).trim())
  assert.deepEqual(readSyncStatus({ root: syncCase.desk, env: process.env }).delivered, [])
})

test("#2682: catchUp resolves multiple identical tracked and untracked files in one pass", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\npublished one\n", "elsewhere: shared")
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "published two"] }), "elsewhere: ship")
  await commit(elsewhere, "tasks/u1.md", "untracked one\n", "elsewhere: u1")
  await commit(elsewhere, "tasks/u2.md", "untracked two\n", "elsewhere: u2")
  git(elsewhere, ["push", "-q", "origin", "main"])

  // Two tracked files and two untracked files already hold the exact published bytes.
  await write(desk, "notes/shared.md", "shared notes\npublished one\n")
  await write(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "published two"] }))
  await write(desk, "tasks/u1.md", "untracked one\n")
  await write(desk, "tasks/u2.md", "untracked two\n")
  await commit(desk, "tasks/mine.md", "mine\n", "desk: local commit")

  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.equal(outcome.checkout.state, "caught_up", JSON.stringify(outcome.checkout))
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), bare(origin, ["rev-parse", "main"]).trim())
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

for (const [index, working] of [
  ["shared notes\n", "incoming\n"],
  ["intermediate\n", "incoming\n"],
  ["intermediate\n", "local draft\n"],
  ["unpublished\n", "incoming\n"],
]) test(`#3731: working ${working.trim()}, index ${index.trim()}`, async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "intermediate\n", "first revision")
  await commit(elsewhere, file, "incoming\n", "second revision")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const before = git(desk, ["rev-parse", "HEAD"])
  await write(desk, file, index)
  await write(desk, "other.md", "unrelated staged work\n")
  git(desk, ["add", "--", file, "other.md"])
  await write(desk, file, working)
  const result = catchUpBehind({ root: desk })
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), working)
  assert.equal(git(desk, ["show", ":other.md"]), "unrelated staged work\n")
  if (working === "local draft\n") {
    assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: [file] })
    assert.equal(git(desk, ["rev-parse", "HEAD"]), before)
    assert.equal(git(desk, ["show", `:${file}`]), index)
  } else {
    assert.equal(result.state, "caught_up")
    assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
    assert.equal(git(desk, ["status", "--porcelain", "--", file]), "")
    if (index === "unpublished\n") {
      const kept = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()
      assert.ok(kept)
      assert.equal(git(desk, ["show", `${kept}:${file}`]), index)
    }
  }
})

test("#3731: refusing the index backup leaves the unique staged version in place", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "incoming")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  await write(desk, file, "only in the index\n")
  git(desk, ["add", "--", file])
  await write(desk, file, "incoming\n")
  let refused = false
  const spawnGit = intercept(args => args.includes("update-ref") && args.some(arg => arg.startsWith("refs/desk/")), () => {
    refused = true
    return { status: 1, stdout: "", stderr: "cannot save index" }
  })
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit }), { state: "behind", reason: "local_changes", paths: [file] })
  assert.equal(refused, true)
  assert.equal(git(desk, ["show", `:${file}`]), "only in the index\n")
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "incoming\n")
})

test("#3731: name drafts that obstruct incoming folders and files, even after the first refusal", async () => {
  const { desk, elsewhere } = await mkShared()
  for (const file of ["a.md", "folder/child.md", "notes.txt"]) await write(elsewhere, file, "incoming\n")
  git(elsewhere, ["add", "."])
  git(elsewhere, ["commit", "-qm", "new files"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const drafts = ["a.md", "folder", "notes.txt/x.md", "notes.txt/y.md"]
  for (const file of drafts) await write(desk, file, "draft\n")
  const result = catchUpBehind({ root: desk })
  assert.deepEqual(result.paths, drafts)
  for (const file of drafts) assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "draft\n")
})

test("#3731: a switch to another branch at the same commit during comparison leaves both branches alone", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "incoming")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  const head = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["branch", "other"])
  await write(desk, file, "staged draft\n")
  git(desk, ["add", file])
  await write(desk, file, "incoming\n")
  let switched = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!switched && args.includes("hash-object")) {
      switched = true
      git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"])
    }
    return result
  }
  const checkout = catchUpBehind({ root: desk, spawnGit })
  assert.ok(switched)
  assert.equal(git(desk, ["rev-parse", "other"]), head)
  assert.equal(git(desk, ["rev-parse", "main"]), head)
  assert.equal(git(desk, ["show", `:${file}`]), "staged draft\n")
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "incoming\n")
  assert.equal(checkout.reason, "moved")
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
})

for (const tracked of [false, true]) test(`#3745: a later refusal or interruption preserves a matching ${tracked ? "tracked" : "untracked"} attributes file`, async () => {
  const { desk, elsewhere } = await mkShared()
  const attrs = "friends/.gitattributes"
  const file = path.join(desk, attrs)
  await commit(elsewhere, "z.txt", "1\n", "base")
  if (tracked) await commit(elsewhere, attrs, "old\n", "old attributes")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  git(desk, ["merge", "--ff-only", "-q", "origin/main"])
  await commit(elsewhere, attrs, "attr\n", "incoming attributes")
  await commit(elsewhere, "z.txt", "theirs\n", "incoming edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  if (tracked) {
    await write(desk, attrs, "unique staged attributes\n")
    git(desk, ["add", "--", attrs])
  }
  await write(desk, attrs, "attr\n")
  await fs.chmod(file, 0o751)
  const snapshot = async () => ({
    head: git(desk, ["rev-parse", "HEAD"]),
    index: git(desk, ["ls-files", "--stage", "-z"]),
    bytes: await fs.readFile(file, "utf8"),
    mode: (await fs.stat(file)).mode,
  })
  const before = await snapshot()
  await write(desk, "z.txt", "edited\n")
  const behind = { state: "behind", reason: "local_changes", paths: ["z.txt"] }
  assert.deepEqual(catchUpBehind({ root: desk }), behind)
  assert.deepEqual(await snapshot(), before)

  const resetDraft = () => git(desk, ["restore", "--worktree", "--", "z.txt"])
  resetDraft()
  let reads = 0
  const lateDraft = (cmd, args, opts) => {
    if (args.includes("read-tree") && ++reads === 2) writeFileSync(path.join(desk, "z.txt"), "late edit\n")
    return spawnSync(cmd, args, opts)
  }
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: lateDraft }), behind)
  assert.deepEqual(await snapshot(), before)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "late edit\n")

  resetDraft()
  const refuseRef = intercept(args => args.includes("update-ref") && args.includes("-m"), () => ({ status: 1, stderr: "branch busy" }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: refuseRef }).reason, "moved")
  assert.deepEqual(await snapshot(), before)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "1\n")

  // Exit without unwinding finally blocks at the boundary before the second read-tree.
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    let reads = 0
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      if (args.includes("read-tree") && ++reads === 2) process.exit(77)
      return spawnSync(cmd, args, opts)
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  assert.equal(stopped.status, 77, stopped.stderr)
  assert.deepEqual(await snapshot(), before)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "1\n")
})

test("#3745: a refused branch update keeps an already staged incoming version on the first checkout attempt", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "new notes")
  await commit(elsewhere, "z.txt", "new file\n", "another file")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, file, "incoming\n")
  git(desk, ["add", "--", file])
  const before = git(desk, ["ls-files", "--stage", "-z"])
  const head = git(desk, ["rev-parse", "HEAD"])
  const fail = intercept(args => args.includes("update-ref") && args.includes("-m"), () => ({ status: 1, stderr: "branch busy" }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: fail }).reason, "moved")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(git(desk, ["ls-files", "--stage", "-z"]), before)
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), "incoming\n")
  assert.equal(existsSync(path.join(desk, "z.txt")), false)
})

// Runs a catch-up in its own process that dies, without unwinding, at a Git call: `when` is before or after that call.
function dieAt(desk, call, when) {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      const now = ${JSON.stringify(call)}.every(word => args.includes(word))
      if (now && ${when === "before"}) process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (now && result.status === 0) process.exit(79)
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  assert.equal(stopped.status, 79, stopped.stderr)
}

const indexFiles = async desk => (await fs.readdir(path.join(desk, ".git"))).filter(name => name.startsWith("index"))

test("#3745: the next sync installs the index of a repair that died after the branch moved", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  await commit(elsewhere, file, "incoming\n", "new notes")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, file, "only in original index\n")
  await write(desk, "keep.md", "unrelated\n")
  git(desk, ["add", "--", file, "keep.md"])
  await write(desk, file, "incoming\n")
  dieAt(desk, ["update-ref", "-m"], "after")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(git(desk, ["show", `:${file}`]), "only in original index\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(git(desk, ["status", "--porcelain"]), "A  keep.md\n")
  const backup = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()
  assert.equal(git(desk, ["show", `${backup}:${file}`]), "only in original index\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3745: a matching file arriving once the move has locked the index survives a rejected branch update", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "friends/.gitattributes"
  const absolute = path.join(desk, file)
  await commit(elsewhere, file, "attr\n", "new attributes")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await fs.mkdir(path.dirname(absolute))
  let mode
  const head = git(desk, ["rev-parse", "HEAD"])
  let writer
  let expectedIndex
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref") && args.includes("-m")) return { status: 1, stderr: "branch busy" }
    if (!writer && args.includes("read-tree")) {
      writeFileSync(absolute, "attr\n", { mode: 0o641, flag: "wx" })
      mode = statSync(absolute).mode
      writer = spawnSync("git", ["-C", desk, "add", "--", file], { encoding: "utf8" })
      expectedIndex = git(desk, ["ls-files", "--stage", "-z"])
    }
    return spawnSync(cmd, args, opts)
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.match(writer.stderr, /index\.lock/u, "nothing can be staged between the snapshot and the move")
  assert.equal(result.reason, "moved")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(await fs.readFile(absolute, "utf8"), "attr\n")
  assert.equal((await fs.stat(absolute)).mode, mode)
  assert.equal(git(desk, ["ls-files", "--stage", "-z"]), expectedIndex)
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
})

for (const unreadable of [false, true]) test(`#3745: a timed-out branch update that landed leaves a ${unreadable ? "recoverable" : "consistent"} index`, async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  const absolute = path.join(desk, file)
  await commit(elsewhere, file, "incoming\n", "new notes")
  await commit(elsewhere, "z.txt", "arrived\n", "another change")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, file, "staged only\n")
  await write(desk, "keep.md", "unrelated\n")
  git(desk, ["add", "--", file, "keep.md"])
  await write(desk, file, "incoming\n")
  await fs.chmod(absolute, 0o751)
  const mode = (await fs.stat(absolute)).mode
  let landed = false
  const timeout = { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
  const spawnGit = (cmd, args, opts) => {
    if (landed && unreadable && (args.includes("rev-parse") || args.includes("status"))) return timeout
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes("-m") && result.status === 0) {
      landed = true
      return timeout
    }
    return result
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.ok(landed)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(await fs.readFile(absolute, "utf8"), "incoming\n")
  assert.equal((await fs.stat(absolute)).mode, mode)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "arrived\n")
  assert.equal(git(desk, ["show", ":keep.md"]), "unrelated\n")
  const backup = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()
  assert.equal(git(desk, ["show", `${backup}:${file}`]), "staged only\n")
  if (unreadable) {
    assert.equal(result.reason, "index_unverified")
    assert.equal(git(desk, ["show", `:${file}`]), "staged only\n")
    const attempt = catchUpBehind({ root: desk })
    assert.equal(attempt.reason, "index_unverified")
    assert.match(attempt.fix, /index\.lock.*git diff --cached/iu)
    const worker = await runPushWorker({ root: desk, clock: instantClock, fileProblem: () => assert.fail("must not file") })
    assert.equal(worker.result, "behind")
    const status = compactStatus(await desk_status({ deskRoot: desk }))
    assert.equal(status.state, "degraded")
    assert.match(status.fix, /index\.lock.*git diff --cached/iu)
    assert.doesNotMatch(status.sync, /in sync/iu)
    const sync = await syncWorkspace({ root: desk, env: process.env, scheduleDelivery: () => assert.fail("must not start a worker") })
    assert.equal(sync.state, "unresolved")
    assert.match(sync.diagnostic, /index\.lock.*git diff --cached/isu)
    assert.equal(git(desk, ["show", `:${file}`]), "staged only\n")
    assert.ok(existsSync(path.join(desk, ".git/index.lock")))
  } else {
    assert.equal(result.state, "caught_up")
    assert.equal(git(desk, ["show", `:${file}`]), "incoming\n")
    assert.equal(git(desk, ["show", ":z.txt"]), "arrived\n")
    assert.equal(catchUpBehind({ root: desk }).state, "current")
    assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
  }
})

async function behindBy(change, config = []) {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "z.txt", "one\n", "a file to change")
  await commit(elsewhere, "old.txt", "a file to move, long enough for Git to see a rename\n", "a file to move")
  git(elsewhere, ["push", "-q"])
  git(desk, ["pull", "-q", "--ff-only"])
  for (const [key, value] of config) git(desk, ["config", key, value])
  await change(elsewhere)
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "incoming"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  return { desk, elsewhere }
}

const reshape = async elsewhere => {
  await write(elsewhere, "z.txt", "two\n")
  await write(elsewhere, "new file.md", "added\n")
  await fs.mkdir(path.join(elsewhere, "old"), { recursive: true })
  git(elsewhere, ["mv", "old.txt", "old/moved.txt"])
}

for (const when of ["before", "after"]) for (const [name, config] of [["", []], [" with CRLF files", [["core.autocrlf", "true"]]]]) {
  test(`#3745: a Desk that dies ${when} an ordinary move writes its files${name} stops neither the next catch-up nor a save`, async () => {
    const { desk } = await behindBy(reshape, config)
    dieAt(desk, ["read-tree"], when)
    assert.ok((await indexFiles(desk)).includes("index.lock"))
    assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
    assert.equal(git(desk, ["status", "--porcelain"]), "")
    assert.deepEqual(await indexFiles(desk), ["index"])
    await commit(desk, "saved.md", "saved\n", "a later save")
  })
}

test("#3745: a dead Desk's lock goes even after a save has moved the branch", async () => {
  const { desk } = await behindBy(reshape)
  dieAt(desk, ["read-tree"], "before")
  const saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save that needs no index"]).trim()
  git(desk, ["update-ref", "refs/heads/main", saved])
  catchUpBehind({ root: desk })
  assert.ok(!(await indexFiles(desk)).includes("index.lock"))
  await commit(desk, "saved.md", "saved\n", "a later save")
})

test("#3745: a catch-up leaves a lock alone while its Desk, that Desk's Git call or another Git writer may still be using it", async () => {
  const { desk } = await behindBy(reshape)
  dieAt(desk, ["read-tree"], "before")
  const lock = path.join(desk, ".git", "index.lock")
  const dead = await fs.readFile(lock, "utf8")
  const refuses = async (text) => {
    await fs.writeFile(lock, text)
    assert.equal(catchUpBehind({ root: desk }).state, "behind")
    assert.equal(await fs.readFile(lock, "utf8"), text)
    assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  }
  await refuses("another Git writer's index")
  await refuses(dead.replace(/(process |desk-)\d+/gu, `$1${process.pid}`))
  const writing = path.join(desk, ".git", `${/index\.desk-\d+/u.exec(dead)[0]}.lock`)
  writeFileSync(writing, "")
  await refuses(dead)
  // A Git call that stopped with its Desk, as in a power cut, leaves a lock that nothing will finish.
  const old = new Date(Date.now() - 60 * 60_000)
  await fs.utimes(writing, old, old)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3745: another Git writer's lock on a current checkout is not reported as an unfinished update", async () => {
  const { desk } = await mkShared()
  await write(desk, "draft.md", "staged\n")
  git(desk, ["add", "draft.md"])
  await write(desk, ".git/index.lock", "")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
})

test("#3745: an edit made in the same second as the last index write, and of the same size, stops the move", async () => {
  const { desk } = await behindBy(reshape)
  const file = path.join(desk, "z.txt")
  const index = path.join(desk, ".git", "index")
  // Git recorded this size and time; the index was written in that same second.
  const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000)
  await fs.utimes(file, second, second)
  git(desk, ["config", "core.trustctime", "false"])
  git(desk, ["config", "core.checkStat", "minimal"])
  git(desk, ["update-index", "--refresh"])
  await fs.utimes(index, second, second)
  writeFileSync(file, "0ne\n")
  await fs.utimes(file, second, second)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(await fs.readFile(file, "utf8"), "0ne\n")
})

test("#3745: a save that lands during the move leaves nothing staged, keeps a staged file, and the next catch-up is not blocked", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  git(desk, ["add", "new file.md"])
  let saved
  const spawnGit = (cmd, args, opts) => {
    if (!saved && args.includes("read-tree")) {
      saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save that needs no index"]).trim()
      git(desk, ["update-ref", "refs/heads/main", saved])
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "moved")
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), saved)
  assert.equal(git(desk, ["status", "--porcelain"]), "A  \"new file.md\"\n")
  assert.equal(await fs.readFile(path.join(desk, "new file.md"), "utf8"), "added\n")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  git(desk, ["rm", "-q", "--cached", "new file.md"])
  assert.equal(deliver({ root: desk }).checkout.state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3745: a dead Desk's move finishes when it turned a file into a folder and upstream has moved on since", async () => {
  const { desk, elsewhere } = await behindBy(async elsewhere => {
    await write(elsewhere, "z.txt", "two\n")
    git(elsewhere, ["rm", "-q", "old.txt"])
    await write(elsewhere, "old.txt/inside.md", "a folder now\n")
  })
  dieAt(desk, ["read-tree"], "after")
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "@{u}"]))
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3731: a missing file beside a matching one does not stop the move", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  unlinkSync(path.join(desk, "z.txt"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3745: a repair that cannot put its files back after a save lands releases the index and keeps the edit", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  let edited = false
  const spawnGit = (cmd, args, opts) => {
    if (!edited && args.includes("update-ref") && args.includes("-m")) {
      edited = true
      const saved = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a save that needs no index"]).trim()
      git(desk, ["update-ref", "refs/heads/main", saved])
      writeFileSync(path.join(desk, "z.txt"), "an edit in the meantime\n")
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "moved")
  assert.ok(edited)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "an edit in the meantime\n")
  assert.deepEqual((await indexFiles(desk)).sort(), ["index", "index.desk-unfinished"])
  await commit(desk, "saved.md", "saved\n", "a later save")
  assert.deepEqual(deliver({ root: desk }).checkout, { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "an edit in the meantime\n")
})

test("#3745: while another Desk moves the checkout, no file is blamed", async () => {
  const { desk } = await behindBy(reshape)
  await write(desk, "new file.md", "added\n")
  let sibling
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("read-tree")) sibling ??= catchUpBehind({ root: desk })
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "caught_up")
  assert.deepEqual(sibling, { state: "behind", reason: "moved" })
})

// A Desk died after writing z.txt for one commit, and upstream has changed z.txt again since.
async function passedByUpstream(latest = "three\n") {
  const { desk, elsewhere } = await behindBy(reshape)
  dieAt(desk, ["read-tree"], "after")
  await commit(elsewhere, "z.txt", latest, "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  return desk
}

test("#3802: a crash after installing the index but before moving the branch survives a newer edit", async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["update-ref", "-m"], "before")
  assert.equal(git(desk, ["show", "HEAD:z.txt"]), "one\n")
  assert.equal(git(desk, ["show", ":z.txt"]), "two\n")
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
})

for (const interrupted of [false, true]) test(`#3802: restoring the original file before publishing a save${interrupted ? " and timing out on the ordinary retry" : ""}`, async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["read-tree"], "after")
  await write(desk, "z.txt", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["z.txt"])
  await commit(desk, "saved.md", "saved\n", "an intervening save")
  git(desk, ["restore", "--worktree", "--", "z.txt"])
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (interrupted && args[1] === desk && args.includes("read-tree") && args.includes("-u") && result.status === 0)
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    return result
  }
  const pushed = deliver({ root: desk, spawnGit })
  assert.equal(pushed.state, "delivered")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  if (interrupted) {
    assert.equal(pushed.checkout.reason, "index_unverified")
    const reverted = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "origin/main", "-m", "undo the update"]).trim()
    git(desk, ["update-ref", "refs/remotes/origin/main", reverted])
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
    assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  } else assert.deepEqual(pushed.checkout, { state: "caught_up" })
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

for (const first of ["moving", "repairing"]) test(`#3802: retries after a Desk died while ${first} the checkout`, async t => {
  const { desk, elsewhere } = await behindBy(async root => {
    await write(root, "old.txt", "two\n")
    await write(root, "z.txt", "two\n")
  })
  if (first === "repairing") await write(desk, "z.txt", "two\n")
  dieAt(desk, ["read-tree"], "after")
  assert.ok(readFileSync(path.join(desk, ".git/index.lock"), "utf8").includes(`is ${first} `))
  await write(desk, "z.txt", "draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["z.txt"])
  await commit(desk, "saved.md", "saved\n", "save")
  await write(elsewhere, "old.txt", "three\n")
  await write(elsewhere, "z.txt", "three\n")
  git(elsewhere, ["commit", "-qam", "newer versions"])
  await commit(elsewhere, "saved.md", "saved\n", "published copy")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  const revert = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "origin/main", "-m", "undo the update"]).trim()
  const copies = await mkTempRoot("desk-retry-")
  for (const retry of ["moving", "repairing"]) for (const stop of [
    "refused", "before writes", "partial", "after writes", "branch check", "ref readback",
    "rollback failed", "rolled back", "before ref", "after ref", "ref timeout after install", "installed",
  ]) await t.test(`${retry}: ${stop}`, async () => {
    const root = path.join(copies, `${retry}-${stop}`)
    await fs.cp(desk, root, { recursive: true, preserveTimestamps: true })
    if (retry === "moving") git(root, ["restore", "--worktree", "--", "old.txt", "z.txt"])
    else await write(root, "z.txt", "two\n")
    const lock = path.join(root, ".git/index.lock")
    const marker = path.join(root, ".git/index.desk-unfinished")
    const previous = readFileSync(marker, "utf8")
    const timeout = { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    const refused = { status: 128, stderr: "refused" }
    let started = false
    let rejected = false
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("read-tree") && args.includes("-u")) {
        if (rejected && stop === "rollback failed") return refused
        if (!started) {
          started = true
          assert.ok(readFileSync(lock, "utf8").includes(`is ${retry} `))
          if (stop === "refused") return refused
          if (stop === "before writes") return timeout
          if (stop === "partial") {
            writeFileSync(path.join(root, "old.txt"), "three\n")
            return timeout
          }
          if (stop === "after writes") {
            assert.equal(spawnSync(cmd, args, opts).status, 0)
            return timeout
          }
        }
      }
      if (started && stop === "branch check" && args.includes("symbolic-ref")) return refused
      if (stop !== "installed" && args.includes("update-ref") && args.includes("-m")) {
        if (stop === "ref timeout after install") {
          assert.equal(spawnSync(cmd, args, opts).status, 0)
          return timeout
        }
        rejected = true
        return refused
      }
      if (rejected && stop === "ref readback" && args.includes("--verify")) return refused
      return spawnSync(cmd, args, opts)
    }
    if (stop === "before ref" || stop === "after ref") {
      dieAt(root, ["update-ref", "-m"], stop === "before ref" ? "before" : "after")
      assert.equal(git(root, ["show", "HEAD:z.txt"]), stop === "before ref" ? "one\n" : "three\n")
      assert.equal(existsSync(lock), retry === "repairing")
    } else {
      const installed = stop === "installed" || stop === "ref timeout after install"
      assert.equal(catchUpBehind({ root, spawnGit }).state, installed ? "caught_up" : "behind")
      assert.ok(started)
      if (stop === "refused" || stop === "rolled back") assert.equal(readFileSync(marker, "utf8"), previous)
      if (installed) assert.ok(!existsSync(marker))
    }
    if (existsSync(lock)) await fs.utimes(lock, 1, 1)
    git(root, ["update-ref", "refs/remotes/origin/main", revert])
    assert.deepEqual(catchUpBehind({ root }), { state: "caught_up" })
    assert.equal(git(root, ["rev-parse", "HEAD"]).trim(), revert)
    assert.equal(readFileSync(path.join(root, "z.txt"), "utf8"), "one\n")
    assert.equal(readFileSync(path.join(root, "saved.md"), "utf8"), "saved\n")
    assert.equal(git(root, ["status", "--porcelain"]), "")
    assert.deepEqual(await indexFiles(root), ["index"])
  })
})

test("#3802: a failed rollback of a resumed repair records the version it just wrote", async () => {
  const desk = await passedByUpstream()
  await write(desk, "new file.md", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["new file.md"])
  await commit(desk, "saved.md", "saved\n", "an intervening save")
  await write(desk, "new file.md", "added\n")
  let refused = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("desk: catch up with delivered commits")) refused = true
    if (refused && (args.includes("update-ref") || args.includes("read-tree"))) return { status: 128, stderr: "refused" }
    return spawnSync(cmd, args, opts)
  }
  const pushed = deliver({ root: desk, spawnGit })
  assert.equal(pushed.state, "delivered")
  assert.equal(pushed.checkout.state, "behind")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  const reverted = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "origin/main", "-m", "revert"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/main", reverted])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

for (const progress of ["before any write", "after one file", "after both files"]) test(`#3802: upstream reverts a resumed repair that timed out ${progress}`, async () => {
  const { desk, elsewhere } = await behindBy(async root => {
    await write(root, "old.txt", "two\n")
    await write(root, "z.txt", "two\n")
  })
  dieAt(desk, ["read-tree"], "after")
  await write(elsewhere, "old.txt", "three\n")
  await write(elsewhere, "z.txt", "three\n")
  git(elsewhere, ["commit", "-qam", "newer incoming files"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, "z.txt", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["z.txt"])
  await commit(desk, "saved.md", "saved\n", "an intervening save")
  await write(desk, "z.txt", "two\n")
  if (progress === "before any write") {
    // The original Desk marker contained only the target, without a branch.
    await write(desk, ".git/index.desk-unfinished", git(desk, ["rev-parse", "origin/main^"]))
    requireLinear(git(desk, ["remote", "get-url", "origin"]).trim())
  }
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("read-tree") && args.includes("-u") && args[1] === desk) {
      if (progress === "after one file") writeFileSync(path.join(desk, "old.txt"), "three\n")
      if (progress === "after both files") assert.equal(spawnSync(cmd, args, opts).status, 0)
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const pushed = deliver({ root: desk, spawnGit })
  assert.equal(pushed.state, "delivered")
  assert.equal(pushed.checkout.state, "behind")
  assert.equal(await fs.readFile(path.join(desk, "old.txt"), "utf8"), progress === "before any write" ? "two\n" : "three\n")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), progress === "after both files" ? "three\n" : "two\n")
  if (progress === "after one file") {
    await write(desk, "z.txt", "another draft\n")
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
    assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "another draft\n")
    await write(desk, "z.txt", "two\n")
  }
  const reverted = git(desk, ["commit-tree", "HEAD^{tree}", "-p", "origin/main", "-m", "revert both"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/main", reverted])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(await fs.readFile(path.join(desk, "old.txt"), "utf8"), git(desk, ["show", "HEAD:old.txt"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

for (const edited of [false, true]) test(`#3802: a save after the index was installed does not leave a reverted write staged${edited ? " after resolving a draft" : ""}`, async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["update-ref", "-m"], "before")
  await commit(desk, "saved.md", "saved\n", "an intervening save")
  await write(desk, "draft.md", "keep staged\n")
  git(desk, ["add", "draft.md"])
  if (edited) await write(desk, "z.txt", "a real draft\n")
  await commit(elsewhere, "z.txt", "one\n", "undo the change")
  git(elsewhere, ["push", "-q"])
  const { checkout } = deliver({ root: desk })
  if (edited) {
    const blocked = { state: "behind", reason: "local_changes", paths: ["z.txt"] }
    assert.deepEqual(checkout, blocked)
    assert.deepEqual(catchUpBehind({ root: desk }), blocked)
    assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "a real draft\n")
    assert.equal(git(desk, ["show", ":z.txt"]), "two\n")
    await write(desk, "z.txt", "one\n")
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  } else assert.deepEqual(checkout, { state: "caught_up" })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "A  draft.md\n")
  assert.equal(git(desk, ["show", ":draft.md"]), "keep staged\n")
})

test("#3802: a folder replacing a file deleted here and upstream names the untracked drafts inside", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "d/old.txt", "one\n", "original")
  git(elsewhere, ["push", "-q"])
  git(desk, ["pull", "-q", "--ff-only"])
  git(elsewhere, ["rm", "-q", "d/old.txt"])
  git(elsewhere, ["commit", "-qm", "delete upstream"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  git(desk, ["rm", "-q", "d/old.txt"])
  await write(desk, ".git/info/exclude", "d/old.txt/ignored\n")
  await write(desk, "d/old.txt/x", "a draft\n")
  await write(desk, "d/old.txt/sub/y", "another draft\n")
  await write(desk, "d/old.txt/ignored", "ignored\n")
  const before = git(desk, ["status", "--porcelain"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["d/old.txt/sub/y", "d/old.txt/x"] })
  assert.equal(git(desk, ["status", "--porcelain"]), before)
  assert.equal(await fs.readFile(path.join(desk, "d/old.txt/x"), "utf8"), "a draft\n")
  assert.equal(await fs.readFile(path.join(desk, "d/old.txt/sub/y"), "utf8"), "another draft\n")
})

test("#3745: finishing a dead Desk's move leaves main alone once another branch is checked out", async () => {
  const desk = await passedByUpstream()
  const main = git(desk, ["rev-parse", "main"])
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/feature"])
  git(desk, ["update-ref", "refs/heads/feature", main.trim()])
  git(desk, ["branch", "-q", "-u", "origin/main"])
  assert.equal(catchUpBehind({ root: desk }).state, "other_branch")
  assert.equal(git(desk, ["rev-parse", "main"]), main)
  assert.equal(git(desk, ["diff", "--cached", "--name-only"]), "")
})

test("#3745: sessions that sync at once finish a dead Desk's move, even when upstream has moved on", async () => {
  const desk = await passedByUpstream()
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const code = `import { catchUpBehind } from ${JSON.stringify(module.href)}; catchUpBehind({ root: process.cwd() })`
  const ends = await Promise.all([1, 2, 3, 4, 5].map(() => new Promise(resolve => {
    spawn(process.execPath, ["--input-type=module", "-e", code], { cwd: desk, stdio: "ignore" }).on("close", resolve)
  })))
  assert.deepEqual(ends, [0, 0, 0, 0, 0])
  assert.match(catchUpBehind({ root: desk }).state, /^(?:caught_up|current)$/u)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  catchUpBehind({ root: desk })
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3745: a draft that stops a dead Desk's move from finishing does not leave its files stuck afterwards", async () => {
  const desk = await passedByUpstream()
  await write(desk, "new file.md", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["new file.md"] })
  unlinkSync(path.join(desk, "new file.md"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

for (const latest of ["three\n", "one\n"]) test(`#3802: a draft, a save and ${latest === "one\n" ? "an upstream revert" : "a newer edit"} after an interrupted checkout`, async () => {
  const desk = await passedByUpstream(latest)
  await write(desk, "new file.md", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["new file.md"] })
  assert.equal(await fs.readFile(path.join(desk, "new file.md"), "utf8"), "a draft\n")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  await commit(desk, "saved.md", "saved\n", "a later save")
  await write(desk, "new file.md", "added\n")
  const pushed = deliver({ root: desk })
  assert.equal(pushed.state, "delivered")
  assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved\n")
  assert.deepEqual(pushed.checkout, { state: "caught_up" })
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "origin/main"]))
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), latest)
  assert.equal(await fs.readFile(path.join(desk, "saved.md"), "utf8"), "saved\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3802: an interrupted checkout cannot overwrite a later draft of the same file", async () => {
  const desk = await passedByUpstream()
  await write(desk, "new file.md", "still editing\n")
  const blocked = { state: "behind", reason: "local_changes", paths: ["new file.md"] }
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  await commit(desk, "saved.md", "saved\n", "a later save")
  assert.equal(deliver({ root: desk }).state, "delivered")
  const head = git(desk, ["rev-parse", "HEAD"])
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  await write(desk, "new file.md", "added\n")
  await write(desk, "z.txt", "a real draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "a real draft\n")
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  await write(desk, "z.txt", "two\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3802: sync drops a move abandoned upstream without adopting the file it left behind", async () => {
  const desk = await passedByUpstream()
  const previous = git(desk, ["rev-parse", "origin/main"])
  const rewritten = git(desk, ["commit-tree", "origin/main^{tree}", "-p", "HEAD", "-m", "rewritten upstream"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/main", rewritten])
  const interrupted = intercept(args => args.includes("--is-ancestor") && args.at(-1) === rewritten,
    () => ({ status: null, signal: "SIGTERM" }))
  catchUpBehind({ root: desk, spawnGit: interrupted })
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  const refetched = intercept(args => args.includes("rev-parse") && args.at(-1) === "refs/remotes/origin/main",
    () => ({ status: 0, stdout: previous }))
  catchUpBehind({ root: desk, spawnGit: refetched })
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

for (const probe of ["local ancestry", "remote ancestry", "file comparison"]) test(`#3802: push and sync defer an upstream revert on failed ${probe}`, async () => {
  const desk = await passedByUpstream("one\n")
  const recorded = git(desk, ["rev-parse", "origin/main^"]).trim()
  await write(desk, "new file.md", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["new file.md"])
  await commit(desk, "saved.md", "saved\n", "a later save")
  await write(desk, "new file.md", "added\n")
  const head = git(desk, ["rev-parse", "HEAD"]).trim()
  const spawnGit = (cmd, args, opts) => {
    const fail = probe === "file comparison"
      ? args.includes("hash-object") && opts.input?.split("\n").includes("z.txt")
      : args.includes("--is-ancestor") && args.at(-2) === recorded && (args.at(-1) === head) === (probe === "local ancestry")
    return fail ? { status: 128, stderr: "cannot read object" } : spawnSync(cmd, args, opts)
  }
  const pushed = deliver({ root: desk, spawnGit })
  assert.equal(pushed.state, "delivered")
  assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved\n")
  assert.equal(pushed.checkout.state, "behind")
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "behind")
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), head)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3802: a one-shot index lookup failure or incomplete comparison cannot advance past a reverted write", async () => {
  const desk = await passedByUpstream("one\n")
  const recorded = git(desk, ["rev-parse", "origin/main^"]).trim()
  await write(desk, "new file.md", "draft\n")
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  await commit(desk, "saved.md", "saved\n", "a later save")
  await write(desk, "new file.md", "added\n")
  const head = git(desk, ["rev-parse", "HEAD"])
  const failFirstLookup = () => {
    let failed = false
    return intercept(args => !failed && args.includes("--git-path") && args.at(-1) === "index", () => {
      failed = true
      return { status: 128, stderr: "index path unavailable" }
    })
  }
  const pushed = deliver({ root: desk, spawnGit: failFirstLookup() })
  assert.equal(pushed.state, "delivered")
  assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved\n")
  assert.equal(pushed.checkout.state, "behind")
  assert.equal(pushed.checkout.reason, "index_unverified")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  assert.equal(catchUpBehind({ root: desk, spawnGit: failFirstLookup() }).reason, "index_unverified")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  for (const failed of [
    args => args.includes("merge-base") && !args.includes("--is-ancestor"),
    args => args.includes("diff-tree") && args.at(-1) === recorded,
    args => args.includes("diff-tree") && args.at(-2) === recorded,
    args => args.includes("diff-index") && args.includes(recorded),
    args => args.includes("hash-object"),
    args => args.includes("write-tree"),
  ]) {
    const spawnGit = intercept(failed, args => args.includes("hash-object") ? { status: 0, stdout: "" } : { status: 128 })
    assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "behind")
    assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
    assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")
  }
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3802: a reverted rename restores a deleted file without adopting a different link", { skip: process.platform === "win32" }, async () => {
  const { desk, elsewhere } = await behindBy(async root => {
    git(root, ["mv", "old.txt", "renamed.txt"])
    await fs.symlink("z.txt", path.join(root, "link"))
  })
  dieAt(desk, ["read-tree"], "after")
  git(elsewhere, ["mv", "renamed.txt", "old.txt"])
  git(elsewhere, ["commit", "-qm", "undo rename"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  const link = path.join(desk, "link")
  unlinkSync(link)
  await fs.symlink("notes/shared.md", link)
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["link"])
  await commit(desk, "saved.md", "saved\n", "a later save")
  assert.equal(deliver({ root: desk }).checkout.state, "behind")
  assert.equal(await fs.readlink(link), "notes/shared.md")
  unlinkSync(link)
  await fs.symlink("z.txt", link)
  const unreadable = intercept(args => args.includes("hash-object") && args.includes("--stdin"), () => ({ status: 128 }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: unreadable }).state, "behind")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3802: a legacy lock still resumes, and a newer record survives the first move", async () => {
  const desk = await passedByUpstream()
  const lock = path.join(desk, ".git/index.lock")
  const marker = path.join(desk, ".git/index.desk-unfinished")
  await fs.writeFile(lock, (await fs.readFile(lock, "utf8")).split("\n")[0] + "\n")
  const latest = git(desk, ["rev-parse", "origin/main"])
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes("refs/heads/main")) writeFileSync(marker, latest)
    return result
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "caught_up")
  assert.equal(await fs.readFile(marker, "utf8"), latest)
  assert.equal(catchUpBehind({ root: desk, inspectOnly: true }).state, "current")
  assert.ok(existsSync(marker))
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(await indexFiles(desk), ["index"])
  await fs.writeFile(marker, "not a commit\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.deepEqual(await indexFiles(desk), ["index"])
  await fs.mkdir(marker)
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
})

test("#3802: a feature branch with its own upstream cannot retire main's interrupted move", async () => {
  const desk = await passedByUpstream()
  const main = git(desk, ["rev-parse", "main"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/feature", main])
  git(desk, ["update-ref", "refs/heads/feature", main])
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/feature"])
  git(desk, ["branch", "-q", "-u", "origin/feature"])
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.ok((await indexFiles(desk)).includes("index.desk-unfinished"))
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/main"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3731: a file where the target changes a folder's file is named, and kept", async () => {
  const { desk, elsewhere } = await behindBy(elsewhere => write(elsewhere, "d/x.md", "one\n"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  await write(elsewhere, "d/x.md", "two\n")
  await write(elsewhere, "same.md", "same\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "more"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, "same.md", "same\n")
  await removeTree(path.join(desk, "d"))
  await write(desk, "d", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["d"] })
  assert.equal(await fs.readFile(path.join(desk, "d"), "utf8"), "a draft\n")
})
