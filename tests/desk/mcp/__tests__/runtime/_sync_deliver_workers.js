import { strict as assert } from "node:assert"
import { promises as fs, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { deskPushReceipt, readSyncStatus, runPushWorker, runSyncPushCli, staleCheckoutWarning, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { catchUpBehind, deliver, deliveryPaths, removeWorktree, replay, runner, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, dirtyOtherWork, intercept, mkDiverged, snapshot, write, card } from "./_sync_delivery.js"

export function tests(test) {
test("the shared checkout never moves over another session's change or untracked file, and names what is in the way", async () => {
  const { desk } = await mkDiverged()
  await write(desk, "notes/remote.md", "another session's different file\n")
  const untracked = deliver({ root: desk })
  assert.equal(untracked.state, "delivered")
  assert.deepEqual(untracked.checkout, { state: "behind", reason: "local_changes", paths: ["notes/remote.md"] })
  assert.equal(await fs.readFile(path.join(desk, "notes/remote.md"), "utf8"), "another session's different file\n")

  const dirty = await mkShared()
  await commit(dirty.elsewhere, "notes/shared.md", "remote edit\n", "elsewhere edits notes")
  git(dirty.elsewhere, ["push", "-q", "origin", "main"])
  await commit(dirty.desk, "tasks/mine.md", "mine\n", "desk: local change")
  await write(dirty.desk, "notes/shared.md", "mid-edit\n")
  assert.deepEqual(deliver({ root: dirty.desk }).checkout, { state: "behind", reason: "local_changes", paths: ["notes/shared.md"] })
  assert.equal(await fs.readFile(path.join(dirty.desk, "notes/shared.md"), "utf8"), "mid-edit\n")
})

test("the checkout is left alone when its branch moved during delivery, and put back when the branch moves under the catch-up", async () => {
  const { desk } = await mkDiverged()
  const commitDuringPush = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push")) {
      writeFileSync(path.join(desk, "tasks/late.md"), "late\n")
      git(desk, ["add", "--", "tasks/late.md"])
      git(desk, ["commit", "-q", "-m", "late", "--", "tasks/late.md"])
    }
    return result
  }
  assert.deepEqual(deliver({ root: desk, spawnGit: commitDuringPush }).checkout, { state: "behind", reason: "moved" })

  const raced = await mkDiverged()
  const head = git(raced.desk, ["rev-parse", "HEAD"])
  const refuseMove = intercept((args) => args.includes("update-ref") && args.includes("-m"), () => ({ status: 1, stdout: "", stderr: "fatal: cannot lock ref" }))
  assert.deepEqual(deliver({ root: raced.desk, spawnGit: refuseMove }).checkout, { state: "behind", reason: "moved" })
  assert.equal(git(raced.desk, ["rev-parse", "HEAD"]), head)
  assert.equal(git(raced.desk, ["status", "--porcelain"]), "", "the files match the branch again")
})

test("a change the remote already has is nothing to deliver, and the checkout catches up", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/same.md", "same\n", "elsewhere same")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/same.md", "same\n", "desk same")
  const outcome = deliver({ root: desk })
  assert.deepEqual(outcome, { state: "nothing", delivered: [], skipped: [], checkout: { state: "caught_up" } })
})

test("sync-push asks Git, not a sibling's stale record, before it says the checkout is still behind", async () => {
  const { desk, elsewhere } = await mkShared()
  let said = ""
  const io = { stdout: { write: (line) => { said += line } }, stderr: { write: (line) => { said += line } } }
  const cli = (outcome) => runSyncPushCli({ argv: ["--root", desk], env: process.env, io, runWorker: async () => outcome })
  // A sibling recorded "behind" before another worker moved the checkout up: HEAD already holds the upstream tip.
  updateSyncStatus(desk, process.env, { checkout: { state: "behind", reason: "moved" } })
  assert.equal(await cli({ result: "ok" }), 0, said)
  assert.equal(await cli({ result: "behind", reason: "moved" }), 0, said)
  assert.doesNotMatch(said, /still behind/u)

  await commit(elsewhere, "tasks/later.md", "later\n", "elsewhere later")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q"])
  assert.equal(await cli({ result: "ok" }), 1)
  assert.match(said, /checkout is still behind: the checkout changed during sync/u)
  assert.equal(await cli({ result: "behind", reason: "index_unverified" }), 1)
  assert.match(said, /may not have finished installing the checkout index[\s\S]*Preserve the index, index\.lock/u)

  // #4057: a slow Git is named, whether or not a sibling has since replaced the record that holds the command.
  said = ""
  assert.equal(await cli({ result: "behind", reason: "git_timed_out" }), 1)
  assert.match(said, /a Git command did not answer in time[\s\S]*desk_doctor/u)
  const checkout = { state: "behind", reason: "git_timed_out", detail: "`git merge-base` did not answer within 600 seconds" }
  updateSyncStatus(desk, process.env, { checkout })
  assert.equal(await cli({ result: "behind", reason: "git_timed_out" }), 1)
  assert.match(said, /`git merge-base` did not answer within 600 seconds/u)
  assert.match(staleCheckoutWarning({ root: desk, env: process.env }), /out of date/u)
  git(desk, ["merge", "-q", "--ff-only", "origin/main"])
  assert.equal(staleCheckoutWarning({ root: desk, env: process.env }), null)
})

test("#3731: the stale checkout warning ends once Git shows the checkout is current, and says so when Git named no file", async () => {
  const { desk, elsewhere } = await mkShared()
  const since = new Date(Date.now() - 61 * 60_000).toISOString()
  const recorded = { checkout: { state: "behind", reason: "local_changes", since } }
  assert.equal(staleCheckoutWarning({ root: desk, env: process.env, recorded }), null)
  await commit(elsewhere, "tasks/later.md", "later\n", "elsewhere later")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q"])
  assert.match(staleCheckoutWarning({ root: desk, env: process.env, recorded }), /without naming a file/u)
  await write(desk, "draft.md", "a draft\n")
  updateSyncStatus(desk, process.env, { checkout: { ...recorded.checkout, paths: ["draft.md"] } })
  const receipt = deskPushReceipt({ root: desk, published: true })
  assert.equal(receipt.desk_push, "published")
  assert.match(receipt.desk_note, /^Desk \S+ is 1 commit behind the last fetched origin\/main\. Files read from this checkout are out of date\..*draft\.md/u)
})

// ---------------------------------------------------------------------------
// The worker's loop and races with other workers.
// ---------------------------------------------------------------------------

test("the worker reports an unreadable pending list as unknown, never as nothing to push, and stops a delivery that never finishes", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const unreadable = intercept((args) => args.includes("--cherry-pick"), () => ({ status: 1, stdout: "", stderr: "" }))
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: unreadable, fileProblem() {} }), { result: "blocked", reason: "pending_unreadable", unpushed: null })

  const sha = git(desk, ["rev-parse", "HEAD"]).trim()
  let filed = null
  // A push reports success but neither ref advances. Git still sees the same pending save on every read.
  const stuck = intercept(args => args.includes("push") || (args.includes("update-ref") && args.includes("refs/remotes/origin/main")),
    () => ({ status: 0, stdout: "", stderr: "" }))
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit: stuck, fileProblem: (args) => { filed = args } })
  assert.deepEqual(result, { result: "blocked", reason: "push_incomplete", unpushed: 1 })
  assert.equal(filed.reason, "push_incomplete")
  assert.match(filed.fixAttempt, /ran delivery up to 10 rounds/u)

  let reads = 0
  const fadingRead = intercept((args) => args.includes("--cherry-pick"), () => (reads++ < 1 ? { status: 0, stdout: `${sha}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" }))
  const offline = (cmd, args, opts) => (args.includes("fetch") ? { status: 128, stdout: "", stderr: "fatal: Could not read from remote repository.\n" } : fadingRead(cmd, args, opts))
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, retryDelaysMs: [], spawnGit: offline, fileProblem: () => assert.fail("not filed") }), { result: "blocked", reason: "unreachable", unpushed: null })
})

test("a sync whose last round pushes everything succeeds (#4026)", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "save 0")
  let pushes = 0
  const busy = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && ++pushes < 10) {
      const name = `tasks/late-${pushes}.md`
      writeFileSync(path.join(desk, name), "late\n")
      git(desk, ["add", "--", name])
      git(desk, ["commit", "-q", "-m", `save ${pushes}`, "--", name])
    }
    return result
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit: busy, fileProblem: () => assert.fail("not filed") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(pushes, 10)
  assert.equal(readSyncStatus({ root: desk }).blocked, false)
  assert.equal(subjectsOnOrigin(origin)[0], "save 9")
})

test("push workers that run at once deliver each commit once, and every one of them ends well", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
  const ends = await Promise.all([1, 2, 3].map(() => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], { stdio: ["ignore", "ignore", "pipe"] })
    let said = ""
    child.stderr.on("data", (chunk) => { said += chunk })
    child.on("close", (code) => resolve({ code, said }))
  })))
  assert.deepEqual(ends.map((end) => end.code), [0, 0, 0], JSON.stringify(ends))
  assert.equal(bare(origin, ["rev-list", "--count", "--merges", "main"]).trim(), "1")
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /- elsewhere[\s\S]*- here|- here[\s\S]*- elsewhere/u)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("another worker installing the same merge just before update-ref is a clean delivery (#3247)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  // Stop the publisher's checkout at the boundary where the other two workers see its merge.
  const branchUpdate = args => args.includes("update-ref") && args.includes("-m")
  const published = deliver({ root: desk, spawnGit: intercept(branchUpdate, () => ({ status: 1, stderr: "branch busy" })) })
  assert.equal(published.state, "delivered")
  assert.equal(published.checkout.state, "behind")
  const target = bare(origin, ["rev-parse", "main"])
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
  let lost
  const spawnGit = (cmd, args, opts) => {
    if (!branchUpdate(args)) return spawnSync(cmd, args, opts)
    const sibling = spawnSync(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], { encoding: "utf8" })
    assert.equal(sibling.status, 0, sibling.stderr)
    const moved = spawnSync(cmd, args, opts)
    lost = moved.status
    return moved
  }
  let text = ""
  const stream = { write(line) { text += line } }
  const code = await runSyncPushCli({
    argv: ["--root", desk, "--debounce-ms", "0"], io: { stdout: stream, stderr: stream },
    runWorker: options => runPushWorker({ ...options, spawnGit, fileProblem: () => assert.fail("must not file") }),
  })
  assert.ok(lost > 0, "Git refused the second worker's branch update")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), target)
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(bare(origin, ["rev-list", "--count", "--merges", "main"]).trim(), "1")
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /- elsewhere[\s\S]*- here|- here[\s\S]*- elsewhere/u)
  assert.equal(code, 0, text)
  assert.match(text, /up to date/u)
  assert.notEqual(readSyncStatus({ root: desk, env: process.env }).checkout?.state, "behind")
})

for (const [step, race] of [
  ["merge-base", "early draft"],
  // The move locks the index, so another worker can finish only before it does.
  ["index", "installed first"],
  ["update-ref", "dirty"],
  ["update-ref", "branch switch"],
  ["update-ref", "later fetch"],
  ["update-ref", "unreadable"],
]) test(`concurrent checkout readback: ${race} (#3247)`, async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "first delivery\n", "first delivery")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  const target = git(desk, ["rev-parse", "origin/main"])
  if (race === "later fetch") {
    await commit(elsewhere, "notes/shared.md", "later delivery\n", "later delivery")
    git(elsewhere, ["push", "-q"])
  }
  let installed = false
  const spawnGit = (cmd, args, opts) => {
    if (!installed && args.includes(step)) {
      installed = true
      assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
      if (race === "early draft") writeFileSync(path.join(desk, "another.md"), "untracked\n")
      if (race === "branch switch") git(desk, ["checkout", "-qb", "other", "--track", "origin/main"])
      if (race === "later fetch") git(desk, ["fetch", "-q"])
      if (race === "dirty") {
        writeFileSync(path.join(desk, "notes/shared.md"), "staged\n")
        git(desk, ["add", "notes/shared.md"])
        writeFileSync(path.join(desk, "notes/shared.md"), "draft\n")
        writeFileSync(path.join(desk, "another.md"), "untracked\n")
      }
    }
    const answer = spawnSync(cmd, args, opts)
    if (race === "unreadable" && installed && args.includes("status")) answer.error = { code: "ETIMEDOUT" }
    return answer
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.ok(installed)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), target)
  assert.equal(result.state, race === "installed first" ? "current" : "behind")
  if (race === "dirty") {
    assert.equal(git(desk, ["show", ":notes/shared.md"]), "staged\n")
    assert.equal(await fs.readFile(path.join(desk, "notes/shared.md"), "utf8"), "draft\n")
    assert.equal(await fs.readFile(path.join(desk, "another.md"), "utf8"), "untracked\n")
  } else if (race === "early draft") assert.equal(git(desk, ["status", "--porcelain"]), "?? another.md\n")
  else assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("a worker whose sibling moves the checkout to the same commit first finds it current and ends well", async () => {
  // The interleaving concurrent push workers can hit: both workers read the same branch and move the files, then the sibling's
  // compare-and-swap lands first, so this worker's own is refused while the branch already points where it was going.
  const siblingFirst = (root) => (cmd, args, opts) => {
    if (args.includes("update-ref") && args.includes("-m")) {
      const [target, head] = args.slice(-2)
      git(root, ["update-ref", "-m", "sibling worker catches up", "HEAD", target, head])
    }
    return spawnSync(cmd, args, opts)
  }
  const { origin, desk } = await mkDiverged()
  assert.deepEqual(deliver({ root: desk, spawnGit: siblingFirst(desk) }).checkout, { state: "current" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")

  const again = await mkDiverged()
  let said = ""
  const io = { stdout: { write: () => {} }, stderr: { write: (line) => { said += line } } }
  const runWorker = (options) => runPushWorker({ ...options, clock: instantClock, spawnGit: siblingFirst(again.desk), fileProblem: () => assert.fail("not filed") })
  assert.equal(await runSyncPushCli({ argv: ["--root", again.desk, "--debounce-ms", "0"], env: process.env, io, runWorker }), 0, said)
  assert.notEqual(readSyncStatus({ root: again.desk, env: process.env }).checkout?.state, "behind")
  assert.equal(git(again.desk, ["rev-parse", "HEAD"]), bare(again.origin, ["rev-parse", "main"]))
})

test("sync delivers waiting saves without querying the shared file monitor in the private replay (#3486)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "notes/remote.md", "local\n", "second")
  const monitor = path.join(desk, ".git", "monitor").replaceAll("\\", "/")
  writeFileSync(monitor, `#!/bin/sh
if test -f .git; then echo replay >> "$0.calls"; else echo shared >> "$0.calls"; fi
exit 1
`, { mode: 0o755 })
  git(desk, ["config", "core.fsmonitor", monitor])
  const before = await dirtyOtherWork(desk)
  const reports = []
  const result = await runPushWorker({ root: desk, clock: instantClock, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "ok" }, reports.join("\n"))
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  const notes = bare(origin, ["show", "main:notes/remote.md"])
  assert.match(notes, /^remote$/mu)
  assert.match(notes, /^local$/mu)
  assert.deepEqual(await snapshot(desk), before)
  assert.equal(git(desk, ["config", "core.fsmonitor"]).trim(), monitor)
  const calls = await fs.readFile(`${monitor}.calls`, "utf8")
  assert.match(calls, /^shared$/mu)
  assert.doesNotMatch(calls, /^replay$/mu)
})

test("both saves reach the remote once when a private pick times out with changes staged (#3454)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  const before = await dirtyOtherWork(desk)
  let attempts = 0
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) pushes++
    if (args.includes("cherry-pick") && args.at(-1) === local && ++attempts === 1) {
      // Leave Git's real index as it can be when the deadline falls between applying the patch and committing it.
      const staged = spawnSync(cmd, [...args.slice(0, -1), "--no-commit", local], opts)
      assert.equal(staged.status, 0, staged.stderr)
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const reports = []
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "ok" }, reports.join("\n"))
  assert.deepEqual(reports, [])
  assert.equal(attempts, 2)
  assert.equal(pushes, 1)
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["show", "main:tasks/more.md"]), "more\n")
  assert.equal(bare(origin, ["show", "main:notes/remote.md"]), "remote\n")
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.deepEqual(await snapshot(desk), before)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

test("a replay that times out twice is retried by the worker without publishing an uncertain pick (#4489)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  const before = await dirtyOtherWork(desk)
  const remote = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  let timeouts = 0
  let sleeps = 0
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) pushes++
    if (args.includes("cherry-pick") && args.at(-1) === local && timeouts < 2) {
      timeouts++
      const staged = spawnSync(cmd, [...args.slice(0, -1), "--no-commit", local], opts)
      assert.equal(staged.status, 0, staged.stderr)
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const clock = { sleep: async () => {
    if (timeouts !== 2) return
    sleeps++
    assert.equal(pushes, 0)
    assert.equal(bare(origin, ["rev-parse", "main"]), remote)
    assert.deepEqual(undeliveredCommits({ root: desk }), pending)
    assert.deepEqual(await snapshot(desk), before)
  } }
  const result = await runPushWorker({ root: desk, clock, spawnGit, retryDelaysMs: [0], findNewerScript: () => null, fileProblem: () => assert.fail("timeout is retryable") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(timeouts, 2)
  assert.ok(sleeps >= 1)
  assert.equal(pushes, 1)
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.deepEqual(await snapshot(desk), before)
})

test("repeated abort timeouts leave every save pending until a later retry (#4489)", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  await commit(desk, "state.json", "local\n", "local state")
  await commit(elsewhere, "state.json", "remote\n", "remote state")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const remote = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const before = await dirtyOtherWork(desk)
  let aborts = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) assert.fail("no push from an uncertain abort")
    if (args.includes("cherry-pick") && args.includes("--abort")) {
      aborts++
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, retryDelaysMs: [0], findNewerScript: () => null, fileProblem: () => assert.fail("timeout is retryable") })
  assert.deepEqual(result, { result: "blocked", reason: "deadline", unpushed: 2 })
  assert.equal(aborts, 4)
  assert.equal(bare(origin, ["rev-parse", "main"]), remote)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.deepEqual(await snapshot(desk), before)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)

  git(elsewhere, ["rm", "-q", "state.json"])
  git(elsewhere, ["commit", "-qm", "resolve upstream"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, fileProblem: () => assert.fail("not filed") }), { result: "ok" })
  assert.equal(bare(origin, ["show", "main:state.json"]), "local\n")
  assert.equal(subjectsOnOrigin(origin).filter(subject => subject === "desk: local change").length, 1)
  assert.equal(subjectsOnOrigin(origin).filter(subject => subject === "local state").length, 1)
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.deepEqual(await snapshot(desk), before)
})

for (const [step, isStep] of Object.entries({
  "worktree add": args => args.includes("worktree") && args.includes("add"),
  "rev-parse": args => args.includes("info/sparse-checkout"),
  "read-tree": args => args.includes("read-tree") && args.includes("-mu"),
  "rev-list": args => args.includes("--boundary"),
})) test(`a replay whose git ${step} runs out of time is tried again and publishes every save once (#4489)`, async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const before = await dirtyOtherWork(desk)
  let interrupted = 0
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) pushes++
    if (isStep(args) && interrupted < 2 && !pushes) {
      interrupted++
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, retryDelaysMs: [0, 0], findNewerScript: () => null, fileProblem: () => assert.fail("a timeout is retried, not filed") })
  assert.deepEqual(result, { result: "ok" })
  assert.equal(interrupted, 2)
  assert.equal(pushes, 1)
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.deepEqual(await snapshot(desk), before)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

for (const [step, isStep] of Object.entries({
  "cat-file": args => args.includes("cat-file") && args.includes("blob"),
  "merge-file": args => args.includes("merge-file"),
  "ls-files": args => args.includes("ls-files") && args.includes("-u"),
  diff: args => args.includes("--diff-filter=U"),
  add: args => args.includes("add") && args.includes("--sparse"),
})) test(`a merge of two computers' edits whose git ${step} runs out of time publishes nothing until every line is there (#4489)`, async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere line"] }), "elsewhere card")
  await commit(elsewhere, "notes/free.md", "elsewhere note\n", "elsewhere note")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "desk line"] }), "desk card")
  await commit(desk, "notes/free.md", "desk note\n", "desk note")
  const remote = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const before = await dirtyOtherWork(desk)
  let late = true
  let timeouts = 0
  const spawnGit = (cmd, args, opts) => {
    if (!late || !isStep(args)) return spawnSync(cmd, args, opts)
    timeouts++
    return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
  }
  const run = clock => runPushWorker({ root: desk, clock, spawnGit, retryDelaysMs: [0], findNewerScript: () => null, fileProblem: () => assert.fail("a timeout is retried, not filed") })
  const held = async () => {
    assert.equal(bare(origin, ["rev-parse", "main"]), remote)
    assert.deepEqual(undeliveredCommits({ root: desk }), pending)
    assert.deepEqual(await snapshot(desk), before)
    assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  }
  assert.deepEqual(await run(instantClock), { result: "blocked", reason: "deadline", unpushed: 2 })
  assert.ok(timeouts >= 2, "the worker tried again")
  assert.match(readSyncStatus({ root: desk, env: process.env }).error, new RegExp(`^git ${step} failed \\(ETIMEDOUT`, "u"))
  await held()

  const recovering = { sleep: async () => {
    if (late) await held()
    late = false
  } }
  assert.deepEqual(await run(recovering), { result: "ok" })
  const text = name => bare(origin, ["show", `main:${name}`])
  for (const line of ["elsewhere line", "desk line"]) assert.equal(text("tasks/ship.md").split(line).length, 2, line)
  for (const line of ["elsewhere note", "desk note"]) assert.equal(text("notes/free.md").split(line).length, 2, line)
  for (const subject of ["desk card", "desk note"]) assert.equal(subjectsOnOrigin(origin).filter(name => name === subject).length, 1)
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.deepEqual(await snapshot(desk), before)
})

test("an incomplete or duplicate stage cannot turn an edit into a deletion (#4657)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\nremote\n", "remote edit")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "notes/shared.md", "shared notes\nlocal\n", "local edit")
  const before = bare(origin, ["rev-parse", "main"])
  for (const [status, duplicate] of [[128, false], [0, false], [0, true]]) {
    const spawnGit = (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts)
      if (!args.includes("ls-files") || !args.includes("-u")) return result
      const [base, ours, theirs] = result.stdout.split("\0")
      assert.ok(theirs)
      return { ...result, status, stdout: duplicate ? `${result.stdout}${ours}\0` : `${base}\0${ours}\0` }
    }
    const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem() {} })
    assert.equal(result.result, "blocked")
    assert.equal(result.unpushed, 1)
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
  }
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, fileProblem() {} }), { result: "ok" })
  const text = bare(origin, ["show", "main:notes/shared.md"])
  for (const line of ["shared notes", "remote", "local"]) assert.equal(text.split(line).length, 2, line)
})

for (const step of ["log", "show"]) test(`losing a replacement during a private git ${step} timeout cannot publish the hidden next save (#3454)`, async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\nremote\n", "remote edit")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "notes/shared.md", "shared notes\nlocal\n", "local edit")
  await commit(desk, "hidden.txt", "original only\n", "hidden save")
  const original = git(desk, ["rev-parse", "HEAD"]).trim()
  git(desk, ["checkout", "-qb", "replacement", "HEAD^"])
  await commit(desk, "visible.md", "visible\n", "replacement save")
  git(desk, ["checkout", "-q", "main"])
  git(desk, ["replace", original, "replacement"])
  const before = bare(origin, ["rev-parse", "main"])
  let interrupted = false
  const spawnGit = (cmd, args, opts) => {
    if (!interrupted && args.includes(step) && args.includes(step === "log" ? "--raw" : "--format=%ct")) {
      interrupted = true
      git(desk, ["replace", "-d", original])
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, retryDelaysMs: [0], findNewerScript: () => null, fileProblem() {} })
  assert.ok(interrupted)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(result, { result: "blocked", reason: "replay_failed", unpushed: 2 })
})

// Each answer needs four minutes, every time, as an old commit-graph on a busy machine has taken.
for (const [step, isStep] of Object.entries({
  "merge-base": args => args.includes("merge-base"),
  log: args => args.includes("log") && args.includes("--raw"),
})) test(`a computer whose git ${step} is always slow still merges a save, and never brings back text the remote removed (#4489)`, async () => {
  let slow = 0
  const spawnGit = (cmd, args, opts) => {
    if (!isStep(args) || opts.timeout >= 240_000) return spawnSync(cmd, args, opts)
    slow++
    return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
  }
  const sync = async desk => {
    slow = 0
    assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit, retryDelaysMs: [], findNewerScript: () => null, fileProblem: () => assert.fail("not filed") }), { result: "ok" })
    assert.ok(slow > 0, "the slow answer was needed")
    assert.deepEqual(undeliveredCommits({ root: desk }), [])
  }

  const edited = await mkShared()
  await commit(edited.elsewhere, "notes/shared.md", "shared notes\nelsewhere line\n", "elsewhere note")
  git(edited.elsewhere, ["push", "-q", "origin", "main"])
  await commit(edited.desk, "notes/shared.md", "shared notes\ndesk line\n", "desk note")
  await sync(edited.desk)
  const merged = bare(edited.origin, ["show", "main:notes/shared.md"])
  for (const line of ["elsewhere line", "desk line"]) assert.equal(merged.split(line).length, 2, line)

  // The remote had the desk's version, then moved on from it. The desk's commit also holds a new file, so it's still a save to publish.
  const old = await mkShared()
  await commit(old.elsewhere, "notes/shared.md", "shared notes\nremoved line\n", "elsewhere had it")
  await commit(old.elsewhere, "notes/shared.md", "shared notes\nlater line\n", "elsewhere removed it")
  git(old.elsewhere, ["push", "-q", "origin", "main"])
  await write(old.desk, "notes/shared.md", "shared notes\nremoved line\n")
  await write(old.desk, "tasks/mine.md", "mine\n")
  git(old.desk, ["add", "--", "notes/shared.md", "tasks/mine.md"])
  git(old.desk, ["commit", "-qm", "desk save"])
  await sync(old.desk)
  assert.equal(bare(old.origin, ["show", "main:notes/shared.md"]), "shared notes\nlater line\n")
  assert.equal(bare(old.origin, ["show", "main:tasks/mine.md"]), "mine\n")
})

test("a replay whose git log never answers waits for it once, however many files conflict (#4489)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const names = ["one", "two", "three"].map(name => `notes/${name}.md`)
  const save = async (root, text) => {
    for (const name of names) await write(root, name, text)
    git(root, ["add", "--", ...names])
    git(root, ["commit", "-qm", text.trim()])
  }
  await save(elsewhere, "elsewhere line\n")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await save(desk, "desk line\n")
  const remote = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const limits = []
  const spawnGit = intercept(args => args.includes("log") && args.includes("--raw") && args.includes("-m"), () => ({ status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }))
  const timed = (cmd, args, opts) => {
    if (args.includes("log") && args.includes("--raw") && args.includes("-m")) limits.push(opts.timeout)
    return spawnGit(cmd, args, opts)
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit: timed, retryDelaysMs: [], findNewerScript: () => null, fileProblem: () => assert.fail("not filed") })
  assert.deepEqual(result, { result: "blocked", reason: "deadline", unpushed: 1 })
  assert.equal(limits.filter(limit => limit >= 240_000).length, 1)
  assert.match(readSyncStatus({ root: desk, env: process.env }).error, /^git log failed \(ETIMEDOUT/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), remote)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

for (const phase of ["apply", "continue", "skip", "abort"]) test(`the sync report identifies a timeout during ${phase} without naming the save (#3486)`, async () => {
  const root = await mkTempRoot("desk-replay-phase-")
  const local = "a".repeat(40)
  const upstream = "b".repeat(40)
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
  let timeouts = 0
  let switched = false
  const spawnGit = (cmd, args) => {
    assert.equal(cmd, "git")
    if (args.includes("push")) assert.fail("no push from an interrupted replay")
    if (args.includes("remote") || args.includes("branch.main.remote")) return ok("origin")
    if (args.includes("symbolic-ref")) return ok(args.includes("--short") ? "main" : switched && timeouts ? "refs/heads/other" : "refs/heads/main")
    if (args.includes("branch.main.merge")) return ok("refs/heads/main")
    if (args.includes("rev-list")) return ok(args.includes("--count") ? "1\n" : `${local}\n`)
    if (args.includes("rev-parse")) {
      if (args.includes("@{u}")) return ok("refs/remotes/origin/main")
      if (args.includes("--show-toplevel")) return ok(root)
      if (args.includes("--show-prefix")) return ok()
      if (args.includes("info/sparse-checkout")) return ok(path.join(root, "sparse-checkout"))
      return ok(args.includes("refs/remotes/origin/main") ? upstream : local)
    }
    if (args.includes("merge-base")) return { status: 1 }
    if (args.includes("show")) return ok("1\n")
    if (args.includes("diff-tree")) return ok(`${local}\0note.md\0/END\n`)
    if (args.includes("--cached")) return { status: phase === "skip" ? 0 : 1 }
    if (!args.includes("cherry-pick")) return ok()
    if (args.at(-1) !== (phase === "apply" ? local : `--${phase}`)) return { status: 1 }
    timeouts++
    return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" }, stderr: `fatal: bad object ${local}` }
  }
  const reports = []
  const result = await runPushWorker({ root, clock: instantClock, spawnGit, retryDelaysMs: [], fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "blocked", reason: "deadline", unpushed: 1 })
  assert.equal(timeouts, 2)
  assert.deepEqual(reports, [])
  assert.equal(readSyncStatus({ root }).error, `${phase}: git cherry-pick failed (ETIMEDOUT, signal SIGTERM, retried once): fatal: bad object <oid>`)
  if (phase === "apply") {
    switched = true
    timeouts = 0
    const moved = await runPushWorker({ root, clock: instantClock, spawnGit, retryDelaysMs: [], fileProblem: () => assert.fail("no filing") })
    assert.equal(moved.unpushed, null)
    assert.equal(readSyncStatus({ root }).blocked_ref, "main refs/remotes/origin/main")
  }
})

test("a second timeout anywhere in the same replay leaves the entire batch pending (#3454)", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "notes/remote.md", "local\n", "second")
  git(desk, ["commit", "-qm", "empty", "--allow-empty"])
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const reports = []
  const steps = ["--continue", "--skip"]
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) assert.fail("no push from an interrupted replay")
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("cherry-pick") || args.at(-1) !== steps[0]) return result
    assert.equal(result.status, 0, result.stderr)
    // Git may have advanced HEAD before losing its reply, or exited zero as the timer fired.
    const step = steps.shift()
    return { ...result, error: { code: "ETIMEDOUT" }, ...(step === "--continue" ? { status: null, signal: "SIGTERM" } : {}) }
  }
  const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, retryDelaysMs: [], fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(result, { result: "blocked", reason: "deadline", unpushed: 3 })
  assert.deepEqual(steps, [])
  assert.deepEqual(reports, [])
  assert.match(readSyncStatus({ root: desk }).error, /skip \(first timeout: continue\): git cherry-pick exited 0 .*ETIMEDOUT.*retried once/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

// `git commit-tree` can miss its deadline after writing the merge or before, and Node reports that with exit 0 (#4181) or as killed (#4195).
const LATE = { "exit 0": { status: 0, signal: null, error: { code: "ETIMEDOUT" } }, SIGTERM: { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } } }
for (const ending of Object.keys(LATE)) for (const written of [true, false]) {
  const lateMerge = (times) => {
    const seen = { commits: [], limits: [], pushes: 0 }
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("push")) seen.pushes++
      if (!args.includes("commit-tree")) return spawnSync(cmd, args, opts)
      seen.limits.push(opts.timeout)
      const late = seen.limits.length <= times
      const result = late && !written ? { stdout: "", stderr: "" } : spawnSync(cmd, args, opts)
      if (result.stdout) seen.commits.push(result.stdout.trim())
      return late ? { ...result, ...LATE[ending] } : result
    }
    return { seen, spawnGit }
  }
  const named = `${ending}, ${written ? "after" : "before"} writing the commit`

  test(`a merge commit that times out once (${named}) is made again and every save is published once`, async () => {
    const { origin, desk } = await mkDiverged()
    await commit(desk, "tasks/more.md", "more\n", "second")
    const { seen, spawnGit } = lateMerge(1)
    const reports = []
    const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
    assert.deepEqual([result, reports], [{ result: "ok" }, []])
    assert.equal(seen.limits.length, 2)
    assert.ok(seen.limits[1] > seen.limits[0], "the second try has more room")
    assert.equal(new Set(seen.commits).size, 1, "both tries name the same commit")
    assert.equal(seen.pushes, 1)
    assert.equal(bare(origin, ["rev-parse", "main"]).trim(), seen.commits[0])
    assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
    assert.deepEqual(["tasks/mine.md", "tasks/more.md", "notes/remote.md"].map(file => bare(origin, ["show", `main:${file}`])), ["mine\n", "more\n", "remote\n"])
    assert.deepEqual(undeliveredCommits({ root: desk }), [])
  })

  test(`a merge commit that times out twice (${named}) publishes nothing, and the next sync publishes every save once`, async () => {
    const { origin, desk } = await mkDiverged()
    await commit(desk, "tasks/more.md", "more\n", "second")
    const before = bare(origin, ["rev-parse", "main"])
    const pending = undeliveredCommits({ root: desk })
    const { seen, spawnGit } = lateMerge(2)
    const reports = []
    const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit, retryDelaysMs: [], fileProblem: ({ reason }) => reports.push(reason) })
    assert.deepEqual(result, { result: "blocked", reason: "deadline", unpushed: 2 })
    assert.deepEqual([seen.limits.length, seen.pushes, reports.length], [2, 0, 0])
    assert.match(readSyncStatus({ root: desk, env: process.env }).error, /^git commit-tree .*ETIMEDOUT.*retried once/u)
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
    assert.deepEqual(undeliveredCommits({ root: desk }), pending)

    assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, fileProblem() {} }), { result: "ok" })
    assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
    assert.deepEqual(["tasks/mine.md", "tasks/more.md", "notes/remote.md"].map(file => bare(origin, ["show", `main:${file}`])), ["mine\n", "more\n", "remote\n"])
    assert.deepEqual(undeliveredCommits({ root: desk }), [])
    assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
    assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  })
}

test("a refused pick with no operation to clean up leaves earlier saves pending", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick") && args.at(-1) === pending.at(-1)) return { status: 1, stderr: "error: unable to write file note.md: Permission denied" }
    if (args.includes("--skip") || args.includes("--abort") || args.includes("push")) assert.fail("no pick to finish or publish")
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /git cherry-pick exited 1.*Permission denied/u)
  const unreadable = (cmd, args, opts) => args.includes("CHERRY_PICK_HEAD")
    ? { status: 0, stdout: `${pending.at(-1)}\n`, error: { code: "ETIMEDOUT" } }
    : spawnGit(cmd, args, opts)
  assert.match(deliver({ root: desk, spawnGit: unreadable }).error, /CHERRY_PICK_HEAD.*ETIMEDOUT/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
})

test("a timeout aborting a conflict on the retry cannot publish earlier saves (#3454)", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "state.json", "local\n", "local state")
  await commit(elsewhere, "state.json", "remote\n", "remote state")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  const steps = [first, "--abort"]
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick") && args.at(-1) === steps[0]) {
      steps.shift()
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.deepEqual(steps, [])
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.equal(result.reason, "deadline")
  assert.match(result.error, /^abort \(first timeout: apply\): git cherry-pick failed .*ETIMEDOUT.*retried once/u)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

test("an empty Crew save cannot hide a failed abort after a timeout (#3454)", async () => {
  const desk = await mkTempRoot("desk-deliver-empty-")
  git(desk, ["init", "-q"])
  git(desk, ["config", "user.name", "Test"])
  git(desk, ["config", "user.email", "test@example.com"])
  for (const subject of ["base", "empty"]) git(desk, ["commit", "-qm", subject, "--allow-empty"])
  const [commit, onto] = git(desk, ["rev-list", "HEAD"]).trim().split("\n")
  let aborts = 0
  const spawnGit = intercept(args => args.includes("cherry-pick") && args.includes("--abort"), () => ++aborts === 1
    ? { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    : { status: 1, stderr: "fatal: cannot update HEAD: Permission denied" })
  const paths = deliveryPaths({ root: desk, env: process.env })
  const run = runner(spawnGit, desk)
  try {
    // Neither an incomplete index comparison nor an incomplete publication check proves the save is empty.
    for (const [flag, command] of [["--cached", "diff"], ["--no-replace-objects", "log"]]) {
      const delayed = intercept(args => args.includes(flag), () => ({ status: 0, stdout: "", error: { code: "ETIMEDOUT" } }))
      const stopped = replay({ git: run, spawnGit: delayed, paths, onto, commits: [commit], prefix: "", unread: [], originalObjects: true, recordSource: true })
      assert.equal(stopped.code, "deadline")
      assert.match(stopped.error, new RegExp(`^git ${command} .*ETIMEDOUT`, "u"))
      assert.equal(stopped.head, undefined)
    }
    const result = replay({ git: run, spawnGit, paths, onto, commits: [commit], prefix: "", unread: [], originalObjects: true, recordSource: true })
    assert.equal(aborts, 2)
    assert.match(result.error, /git cherry-pick exited 1.*retried once.*Permission denied/u)
  } finally {
    removeWorktree(run, paths)
  }
})

test("a private pick refused by Git runs again only after that index lock is gone", async (t) => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "tasks/more.md", "more\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  let tries = 0
  let release = false
  const locale = process.env.LC_ALL
  t.after(() => { if (locale === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = locale })
  process.env.LC_ALL = "de_DE.UTF-8"
  const contend = (cmd, args, opts) => {
    if (!args.includes("cherry-pick") || args.at(-1) !== local || ++tries > 1) return spawnSync(cmd, args, opts)
    assert.equal(opts.env.LC_ALL, "C")
    const lock = path.join(git(args[1], ["rev-parse", "--absolute-git-dir"]).trim(), "index.lock")
    writeFileSync(lock, "", { flag: "wx" })
    try {
      const result = spawnSync(cmd, args, opts)
      assert.notEqual(result.status, 0)
      return result
    } finally {
      if (release) unlinkSync(lock)
    }
  }
  const run = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: contend, fileProblem() {} })
  assert.deepEqual(await run(), { result: "blocked", reason: "replay_failed", unpushed: 2 })
  assert.equal(tries, 1)
  assert.equal(bare(origin, ["log", "-1", "--format=%s", "main"]).trim(), "elsewhere: remote change")
  release = true
  tries = 0
  assert.deepEqual(await run(), { result: "ok" })
  assert.equal(tries, 2)
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "desk: local change", "elsewhere: remote change", "seed notes", "seed card"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

// Workers replaying the same commits write identical objects to one store; on Windows the one that loses the race to finalize an object is
// refused while the winner's copy lands whole (#3043). Such a step runs again; a refusal whose object never landed, or that keeps coming, stops.
test("a replay step that lost the race to write an object another worker wrote runs again, and a write that stays refused stops", async () => {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "first")
  await commit(desk, "tasks/b.md", "b\n", "second")
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  const store = git(desk, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).trim()
  const refusal = (oid) => ({ status: 128, stdout: "", stderr: `error: unable to write file ${path.join(store, oid.slice(0, 2), oid.slice(2))}: Permission denied\nfatal: cherry-pick failed\n` })
  const before = bare(origin, ["rev-parse", "main"])
  const steps = {
    pick: (args) => args.includes("cherry-pick") && args.at(-1) === local,
    add: (args) => args.includes("add") && args.includes("--sparse"),
    continue: (args) => args.includes("cherry-pick") && args.at(-1) === "--continue",
    merge: (args) => args.includes("commit-tree"),
  }

  for (const [step, oid, refusals, outcome] of [
    ["pick", "0".repeat(40), 1, { result: "blocked", reason: "replay_failed", unpushed: 2 }],
    ["pick", local, 6, { result: "blocked", reason: "replay_failed", unpushed: 2 }],
  ]) {
    let tries = 0
    const refuse = (cmd, args, opts) => (steps[step](args) && ++tries ? refusal(oid) : spawnSync(cmd, args, opts))
    assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: refuse, fileProblem() {} }), outcome)
    assert.equal(tries, refusals, "a missing object is never retried, and a landed one only a bounded number of times")
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
    assert.match(readSyncStatus({ root: desk, env: process.env }).error, /git cherry-pick exited 128.*unable to write file/u)
  }

  const raced = new Set()
  const loseOnce = (cmd, args, opts) => {
    const step = Object.keys(steps).find((name) => steps[name](args))
    if (step && !raced.has(step)) {
      raced.add(step)
      return refusal(local)
    }
    return spawnSync(cmd, args, opts)
  }
  assert.deepEqual(await runPushWorker({ root: desk, clock: instantClock, spawnGit: loseOnce, fileProblem() {} }), { result: "ok" })
  assert.deepEqual([...raced].sort(), ["add", "continue", "merge", "pick"])
  assert.deepEqual(subjectsOnOrigin(origin), ["second", "first", "elsewhere", "seed notes", "seed card"])
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
})

test("a failed Git pick is not a content conflict and never publishes a partial replay", async () => {
  const { origin, desk } = await mkDiverged()
  await commit(desk, "notes/remote.md", "local\n", "second")
  git(desk, ["commit", "-qm", "empty", "--allow-empty"])
  const before = bare(origin, ["rev-parse", "main"])
  const local = git(desk, ["rev-parse", "HEAD"]).trim()
  for (const step of [local, "--continue", "--skip"]) {
    const refuse = intercept(args => args.includes("cherry-pick") && args.at(-1) === step,
      () => ({ status: 128, stdout: "", stderr: "fatal: unable to create '/Users/alice/desk/index.lock': Permission denied\n" }))
    const result = await runPushWorker({ root: desk, clock: instantClock, spawnGit: refuse, fileProblem() {} })
    assert.deepEqual(result, { result: "blocked", reason: "replay_failed", unpushed: 3 }, step)
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), local)
    const status = readSyncStatus({ root: desk, env: process.env })
    assert.match(status.error, /git cherry-pick exited 128.*Permission denied/u)
    assert.doesNotMatch(status.error, /alice/u)
    assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  }
})

test("workers with another time zone and clock rebuild the same commits as the same ids", async (t) => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T11:00:00Z", progress: ["started", "elsewhere"] }), "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T12:00:00Z", progress: ["started", "here"] }), "conflicts")
  await commit(desk, "tasks/b.md", "b\n", "applies")
  git(desk, ["fetch", "-q"])
  const onto = git(desk, ["rev-parse", "origin/main"]).trim()
  const commits = undeliveredCommits({ root: desk })
  const build = (pid, mergeHead) => replay({ git: runner(spawnSync, desk), spawnGit: spawnSync, paths: deliveryPaths({ root: desk, env: process.env, pid }), onto, commits, prefix: "", unread: [], mergeHead })
  const first = build(1)
  const merged = build(2, commits.at(-1))
  assert.deepEqual(first.skipped, [])
  assert.equal(git(desk, ["rev-parse", `${merged.head}^2`]).trim(), commits.at(-1))
  const zone = process.env.TZ
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })
  process.env.TZ = "Asia/Tokyo"
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(build(3).head, first.head)
  assert.equal(build(4, commits.at(-1)).head, merged.head)
})

test("a remote that accepts only known committer emails takes a rebuilt save, whose author and committer are the person saving", async () => {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  const saver = "saver@example.com"
  git(desk, ["config", "user.email", saver])
  git(desk, ["config", "user.name", "Saver"])
  const known = [saver, git(elsewhere, ["config", "user.email"]).trim()]
  const hook = path.join(origin, "hooks", "pre-receive")
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  for email in $(git log --format=%ce "$new" --not --all); do
    case "$email" in ${known.join("|")}) ;; *) echo "unknown committer $email" >&2; exit 1 ;; esac
  done
done
`, { mode: 0o755 })
  // The rule is live: a committer it does not know is refused.
  await commit(elsewhere, "notes/remote.md", "advance\n", "advance base")
  const stranger = spawnSync("git", ["-C", elsewhere, "-c", "user.email=desk@localhost", "commit", "-q", "--allow-empty", "-m", "stranger"], { encoding: "utf8" })
  assert.equal(stranger.status, 0, stranger.stderr)
  assert.match(spawnSync("git", ["-C", elsewhere, "push", "-q", "origin", "main"], { encoding: "utf8" }).stderr, /unknown committer desk@localhost/u)
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  git(elsewhere, ["push", "-q", "origin", "main"])

  // Replayed onto the remote's new commit.
  await commit(desk, "tasks/mine.md", "saved\n", "desk: save")
  assert.equal(deliver({ root: desk }).state, "delivered")
  assert.equal(bare(origin, ["log", "-1", "--format=%s %an %ae %cn %ce", "main^2"]).trim(), `desk: save Saver ${saver} Saver ${saver}`)
  assert.equal(bare(origin, ["log", "-1", "--format=%an %ae %cn %ce", "main"]).trim(), `Saver ${saver} Saver ${saver}`)
})
}
