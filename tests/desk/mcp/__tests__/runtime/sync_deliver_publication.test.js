// Desk's own commits always reach the remote (#396). The background push worker used to rebase the shared checkout
// itself (`git pull --rebase --autostash`), so anything else in that checkout could stop every later push: an untracked
// file in the way of an incoming one, or a conflict on a task card while other sessions' files were dirty. Both
// incidents are reproduced here with real Git repositories: the local commits must land on the remote, and every other
// session's uncommitted file must be exactly as it was.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, dirtyOtherWork, intercept, mkDiverged, requireLinear, snapshot, write, card } from "./_sync_delivery.js"
import { deskPushNote, readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { blockedWords, deliver, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"

test("publishing a card between two edits preserves their shared history even when the checkout cannot follow (#3171)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const script = "scripts/at-home.sh"
  const task = "reports/ship/task.md"
  await commit(desk, script, "start\nold block\nend\n", "seed script")
  await commit(desk, task, card({ status: "processing", updated: "2026-12-22T09:00:00Z", progress: ["started"] }), "seed task")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, "incoming.md", "remote\n", "advance upstream")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const upstream = bare(origin, ["rev-parse", "main"]).trim()

  // An untracked file in the way keeps the writer on its own history after the push.
  await write(desk, "incoming.md", "local draft\n")
  await commit(desk, script, "start\nedited block\nend\n", "A")
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  let scheduled
  const update = await task_update({ deskRoot: desk, input: { track: "reports", slug: "ship", note: "Checked the script" }, schedulePush: request => { scheduled = request } })
  assert.equal(update.status, "updated")
  assert.equal(scheduled.root, desk)
  const saved = git(desk, ["rev-parse", "HEAD"]).trim()
  const flush = () => runPushWorker({ ...scheduled, clock: instantClock, fileProblem: () => assert.fail("unexpected push failure") })
  assert.deepEqual(await flush(), { result: "ok" })
  assert.match(bare(origin, ["show", `main:${task}`]), /Checked the script/u)
  assert.equal(bare(origin, ["show", `main:${script}`]), "start\nedited block\nend\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), saved)
  assert.equal(await fs.readFile(path.join(desk, "incoming.md"), "utf8"), "local draft\n")

  await commit(desk, script, "start\nend\n", "B")
  const second = git(desk, ["rev-parse", "HEAD"]).trim()
  await fs.rename(path.join(desk, "incoming.md"), path.join(desk, "draft.md"))
  git(desk, ["merge", "--no-edit", "origin/main"])
  assert.equal(git(desk, ["show", `HEAD:${script}`]), "start\nend\n")
  assert.equal(git(desk, ["merge-base", second, "origin/main"]).trim(), saved)
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(bare(origin, ["show", `main:${script}`]), "start\nend\n")
  assert.equal(bare(origin, ["show", "main:incoming.md"]), "remote\n")
  assert.deepEqual(bare(origin, ["rev-list", "--no-merges", `${upstream}..main`]).trim().split("\n"), [second, saved, first])
  const published = bare(origin, ["rev-parse", "main"])
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(bare(origin, ["rev-parse", "main"]), published)
  assert.equal(await fs.readFile(path.join(desk, "draft.md"), "utf8"), "local draft\n")
})

test("publishing past a real script conflict leaves its commit and contents local (#3171)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const script = "scripts/at-home.sh"
  await commit(desk, script, "original\n", "seed script")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, script, "remote\n", "upstream script")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, script, "local\n", "local script")
  const held = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/new.md", "saved\n", "desk: save")
  const before = await dirtyOtherWork(desk)
  const result = deliver({ root: desk })
  assert.deepEqual(result.skipped, [{ commit: held, paths: [script] }])
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "saved\n")
  assert.equal(bare(origin, ["show", `main:${script}`]), "remote\n")
  assert.equal(git(desk, ["show", `HEAD:${script}`]), "local\n")
  assert.deepEqual(await snapshot(desk), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), [held])
})

test("a receipt can exclude an ancestor even when every remaining pick succeeds (#3171)", async () => {
  const { origin, desk } = await mkDiverged()
  const excluded = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/new.md", "saved\n", "desk: save")
  const result = deliver({ root: desk, delivered: [excluded] })
  assert.deepEqual(result.skipped, [])
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "saved\n")
  assert.equal(bare(origin, ["rev-list", "main"]).includes(excluded), false)
  assert.equal(bare(origin, ["ls-tree", "main", "--", "tasks/mine.md"]), "")
})

test("a failed history check or merge write never pushes the private copies (#3171)", async () => {
  const { origin, desk } = await mkDiverged()
  const before = bare(origin, ["rev-parse", "main"])
  for (const step of ["--boundary", "commit-tree"]) {
    const refuse = intercept(args => args.includes(step), () => ({ status: 128, stdout: "", stderr: "failed" }))
    assert.equal(deliver({ root: desk, spawnGit: refuse }).reason, "replay_failed")
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
  }
})

async function mkReplacedCommit() {
  const { origin, desk } = await mkDiverged({ deskFile: "held.txt", deskContent: "original only\n" })
  const original = git(desk, ["rev-parse", "HEAD"]).trim()
  git(desk, ["checkout", "-qb", "replacement", "HEAD^"])
  await commit(desk, "tasks/allowed.md", "visible\n", "replacement save")
  git(desk, ["checkout", "-q", "main"])
  git(desk, ["replace", original, "replacement"])
  return { origin, desk, original }
}

test("a replacement commit can be delivered without exposing the original tree through a merge parent (#3171)", async () => {
  const { origin, desk, original } = await mkReplacedCommit()
  const result = deliver({ root: desk })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(bare(origin, ["show", "main:tasks/allowed.md"]), "visible\n")
  assert.equal(bare(origin, ["rev-list", "main"]).includes(original), false)
  assert.equal(bare(origin, ["log", "--format=%H", "main", "--", "held.txt"]), "")
})

test("losing a replacement during a timed-out pick never publishes the hidden original (#3454)", async () => {
  const { origin, desk, original } = await mkReplacedCommit()
  const before = bare(origin, ["rev-parse", "main"])
  let interrupted = false
  const spawnGit = (cmd, args, opts) => {
    if (!interrupted && args.includes("cherry-pick") && args.at(-1) === original) {
      interrupted = true
      git(desk, ["replace", "-d", original])
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.ok(interrupted)
  assert.equal(bare(origin, ["rev-list", "main"]).includes(original), false)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /ETIMEDOUT/u)
})

test("a remote requiring linear history gets one rejected merge, then a checked linear delivery (#3171)", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  const upstream = bare(origin, ["rev-parse", "main"]).trim()
  const original = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(elsewhere, "concurrent.md", "concurrent\n", "concurrent edit")
  const advanced = git(elsewhere, ["rev-parse", "HEAD"]).trim()
  const before = await dirtyOtherWork(desk)
  requireLinear(origin)
  const pushes = []
  const watch = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push")) {
      pushes.push(args.at(-1).split(":")[0])
      if (pushes.length === 1) git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return result
  }
  const flush = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: watch, retryDelaysMs: [], fileProblem: () => assert.fail("policy is not a Desk defect") })
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["rev-list", "--merges", `${upstream}..main`]), "")
  assert.equal(bare(origin, ["rev-parse", "main^"]).trim(), advanced)
  assert.deepEqual(await snapshot(desk), before)
  assert.deepEqual(await flush(), { result: "ok" })
  assert.equal(pushes.length, 2)
  assert.equal(git(desk, ["log", "-1", "--format=%P", pushes[0]]).trim(), `${upstream} ${original}`)
  assert.equal(pushes[1], bare(origin, ["rev-parse", "main"]).trim())
})

test("a local hook, an unrelated rule or uncertain delivery cannot switch a push to linear history (#3171)", async () => {
  const { origin, desk } = await mkDiverged()
  const before = bare(origin, ["rev-parse", "main"])
  for (const kind of ["local", "other rule", "uncertain", "fatal exit", "wrong ref", "partial success"]) {
    const pushes = []
    const refuse = (cmd, args, opts) => {
      if (!args.includes("push")) return spawnSync(cmd, args, opts)
      const refspec = args.at(-1)
      pushes.push(refspec)
      const ref = kind === "wrong ref" ? refspec.replace("heads/main", "heads/other") : refspec
      const previous = kind === "partial success" ? `To mirror\n \t${refspec}\tupdated\nDone\n` : ""
      return {
        // A fatal Git exit cannot confirm rejection, even with a complete-looking status record.
        status: kind === "fatal exit" ? 128 : 1,
        error: kind === "uncertain" ? { code: "ETIMEDOUT" } : null,
        stdout: kind === "local" ? "" : `${previous}To origin\n!\t${ref}\t[remote rejected] (pre-receive hook declined)\nDone\n`,
        stderr: kind === "other rule" ? "remote: - Changes must be made through a pull request.\n" : "remote: - This branch must not contain merge commits.\n",
      }
    }
    assert.equal(deliver({ root: desk, spawnGit: refuse }).state, "failed", kind)
    assert.equal(new Set(pushes).size, 1, kind)
    if (kind !== "local") assert.equal(pushes.length, 1, kind)
    assert.equal(bare(origin, ["rev-parse", "main"]), before)
  }
})

test("incident 1: an untracked file matching an incoming tracked one never stops Desk's commits reaching the remote", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "_meta/factory.json", "{\"enabled\":true}\n", "track factory.json")
  git(elsewhere, ["push", "-q", "origin", "main"])

  // The same file sits untracked in the shared checkout, and Desk has committed card updates there since.
  await write(desk, "_meta/factory.json", "{\"enabled\":true}\n")
  const before = await dirtyOtherWork(desk)
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T21:03:00Z", progress: ["started", "card update one"] }), "desk: card update one")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update two")

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })

  assert.equal(result.result, "ok", JSON.stringify(result))
  const subjects = subjectsOnOrigin(origin)
  assert.ok(subjects.includes("desk: card update one"), subjects.join(", "))
  assert.ok(subjects.includes("desk: card update two"), subjects.join(", "))
  assert.ok(subjects.includes("track factory.json"), "nothing on the remote was rewritten")
  assert.deepEqual(await snapshot(desk), before, "other sessions' uncommitted files are untouched")
  assert.equal(existsSync(path.join(desk, ".git", "rebase-merge")), false)
  assert.equal(git(desk, ["stash", "list"]), "", "nothing was stashed")
  assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]), "the shared checkout followed the remote")
  assert.equal(git(desk, ["status", "--porcelain", "--", "_meta"]), "", "the identical untracked file is now the tracked one")
})

test("a tracked file whose working-tree bytes already equal the published ones does not hold the checkout behind (#1588)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\npublished elsewhere\n", "elsewhere: edit notes")
  git(elsewhere, ["push", "-q", "origin", "main"])

  // The published bytes sit in the working tree as an unstaged change, and another session has dirty work in a different file.
  await write(desk, "notes/shared.md", "shared notes\npublished elsewhere\n")
  await write(desk, "drafts/untracked.md", "untracked work in progress\n")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered")
  assert.equal(result.checkout.state, "caught_up", JSON.stringify(result.checkout))
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["status", "--porcelain", "--", "notes"]), "")
  assert.equal(await fs.readFile(path.join(desk, "drafts/untracked.md"), "utf8"), "untracked work in progress\n")
})

test("a tracked file whose working-tree bytes differ from the published ones still holds the checkout behind", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\npublished elsewhere\n", "elsewhere: edit notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await write(desk, "notes/shared.md", "shared notes\nmy own edit\n")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.checkout.state, "behind")
  assert.equal(result.checkout.reason, "local_changes")
  assert.equal(await fs.readFile(path.join(desk, "notes/shared.md"), "utf8"), "shared notes\nmy own edit\n")
})

async function stageMove(root, from, to) {
  await fs.mkdir(path.dirname(path.join(root, to)), { recursive: true })
  git(root, ["mv", from, to])
}

// The move stopped part way: the rename stays staged, but the file is back at its old name and the new one is gone.
async function putBack(root, from, to) {
  await stageMove(root, from, to)
  await fs.rename(path.join(root, to), path.join(root, from))
}

async function archivedElsewhere({ elsewhere }) {
  await stageMove(elsewhere, "tasks/ship.md", "tasks/_archive/ship.md")
  await commit(elsewhere, "tasks/_archive/ship.md", card({ status: "done", updated: "2026-10-29T09:00:00Z", progress: ["archived"] }), "elsewhere: archive")
  git(elsewhere, ["push", "-q", "origin", "main"])
}

const kept = (desk) => git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim()

test("#3731: an identical incoming file does not clear an unrelated staged rename", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "incoming\n", "incoming notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await write(desk, "notes/shared.md", "incoming\n")
  await putBack(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  const before = git(desk, ["status", "--porcelain", "--", "tasks"])
  assert.equal(deliver({ root: desk }).checkout.state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks"]), before)
})

test("#3731: a concurrent save cannot get between the abandoned move backup and index repair", async () => {
  const shared = await mkShared()
  const { desk } = shared
  await archivedElsewhere(shared)
  await putBack(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  const file = "tasks/ship.md"
  const late = git(desk, ["rev-parse", "HEAD:notes/shared.md"]).trim()
  let writer
  const spawnGit = (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.some(arg => arg.startsWith("refs/desk/abandoned-index/"))) {
      writer = spawnSync("git", ["-C", desk, "update-index", "--add", "--cacheinfo", `100644,${late},${file}`], { encoding: "utf8" })
    }
    return answer
  }
  const { checkout } = deliver({ root: desk, spawnGit })
  assert.ok(writer)
  if (writer.status === 0) assert.equal(git(desk, ["rev-parse", `:${file}`]).trim(), late)
  else {
    assert.match(writer.stderr, /index\.lock/u)
    assert.equal(checkout.state, "caught_up")
  }
})

test("a staged move whose files were put back does not hold the checkout behind, and the old index is kept under a ref", async () => {
  const shared = await mkShared()
  const { origin, desk } = shared
  await archivedElsewhere(shared)
  await putBack(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  // Someone's work stays staged: a move put back over an edited file, and a staged new file.
  await putBack(desk, "notes/shared.md", "notes/_moved/shared.md")
  await write(desk, "notes/shared.md", "shared notes\nedited after the move\n")
  await write(desk, "drafts/staged.md", "staged by another session\n")
  git(desk, ["add", "--", "drafts/staged.md"])
  const others = git(desk, ["status", "--porcelain", "--", "notes", "drafts"])
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")

  const result = deliver({ root: desk })

  assert.equal(result.checkout.state, "caught_up", JSON.stringify(result.checkout))
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]))
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks"]), "")
  assert.equal(git(desk, ["status", "--porcelain", "--", "notes", "drafts"]), others)
  assert.match(git(desk, ["ls-tree", "-r", "--name-only", kept(desk), "--", "tasks"]), /tasks\/_archive\/ship\.md/u)
})

test("#3731: a staged move still on disk blocks checkout without clearing an unrelated put-back rename", async () => {
  const shared = await mkShared()
  const { desk } = shared
  await archivedElsewhere(shared)
  await stageMove(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  await write(desk, "tasks/_archive/ship.md", card({ status: "doing", updated: "2026-10-28T10:00:00Z", progress: ["started", "mine"] }))
  git(desk, ["add", "--", "tasks/_archive/ship.md"])
  await putBack(desk, "notes/shared.md", "notes/_moved/shared.md")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")
  const mine = git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"])
  const unrelated = git(desk, ["status", "--porcelain", "--", "notes"])

  const result = deliver({ root: desk })

  assert.equal(result.checkout.state, "behind")
  assert.equal(result.checkout.reason, "local_changes")
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"]), mine)
  assert.equal(git(desk, ["status", "--porcelain", "--", "notes"]), unrelated)
  assert.equal(kept(desk), "")
})

for (const step of ["write-tree", "update-ref", "update-index"]) test(`a staged move is never cleared when the index cannot be kept first (${step} refused)`, async () => {
  const shared = await mkShared()
  const { desk } = shared
  await archivedElsewhere(shared)
  await putBack(desk, "tasks/ship.md", "tasks/_archive/ship.md")
  await commit(desk, "tasks/other.md", card({ status: "doing", updated: "2026-10-28T21:04:00Z", progress: ["new card"] }), "desk: card update")
  const before = git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"])
  const refused = intercept((args) => args.includes(step) && (step !== "update-ref" || args.some((arg) => arg.startsWith("refs/desk/"))), () => ({ status: 1, stdout: "", stderr: "refused" }))

  const result = deliver({ root: desk, spawnGit: refused })

  assert.equal(result.checkout.state, "behind")
  assert.equal(git(desk, ["status", "--porcelain", "--", "tasks/ship.md", "tasks/_archive"]), before)
})

test("incident 2: a task card conflict while other files are dirty resolves itself and Desk's commit reaches the remote", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  // The operator signs off on another machine: newer progress line, but an older update time than the desk's own write.
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "operator signed off"] }), "elsewhere: sign-off")
  git(elsewhere, ["push", "-q", "origin", "main"])

  const before = await dirtyOtherWork(desk)
  await commit(desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "desk archived the work"] }), "desk: mark done")

  const result = await runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {} })

  assert.equal(result.result, "ok", JSON.stringify(result))
  const subjects = subjectsOnOrigin(origin)
  assert.ok(subjects.includes("desk: mark done"), subjects.join(", "))
  assert.ok(subjects.includes("elsewhere: sign-off"), "nothing on the remote was rewritten")
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.match(landed, /^- operator signed off$/mu, "both progress lines are kept")
  assert.match(landed, /^- desk archived the work$/mu, "both progress lines are kept")
  assert.match(landed, /^status: done$/mu, "the newer frontmatter wins")
  assert.match(landed, /^updated: 2026-10-29T14:00:00Z$/mu)
  assert.doesNotMatch(landed, /<<<<<<<|>>>>>>>/u)
  assert.deepEqual(await snapshot(desk), before, "other sessions' uncommitted files are untouched")
  assert.equal(git(desk, ["stash", "list"]), "", "nothing was stashed")
  assert.equal(git(desk, ["rev-parse", "HEAD"]), bare(origin, ["rev-parse", "main"]), "the shared checkout followed the remote")
})

// ---------------------------------------------------------------------------
// Delivery, piece by piece.
// ---------------------------------------------------------------------------

async function enablePullRequests(shared, policy = { schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }) {
  await commit(shared.elsewhere, ".desk/publication.json", JSON.stringify(policy), "require checked pull requests")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])
}

function publicationServer(shared, { failed = false, missing = false, moveBaseDuringChecks = false } = {}) {
  let head
  let number = null
  let moved = false
  let refusing = failed
  const pushes = []
  const merges = []
  const closed = []
  let elapsed = 0
  const clock = { now: () => elapsed, sleep: (ms) => { elapsed += ms } }
  const pr = () => ({
    number, url: "https://github.com/example/workspace/pull/42", state: "OPEN", isDraft: false,
    headRefOid: head, baseRefName: "main", baseRefOid: bare(shared.origin, ["rev-parse", "main"]).trim(),
  })
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.com/example/workspace.git\n", stderr: "" }
      if (args.includes("push")) {
        const refspec = args.at(-1)
        pushes.push(refspec)
        head = refspec.split(":")[0]
      }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(cmd, "gh")
    let response
    if (args.includes("list")) response = number === null ? [] : [pr()]
    else if (args.includes("create")) {
      number = 42
      return { status: 0, stdout: pr().url + "\n", stderr: "" }
    } else if (args.includes("view")) {
      // Another writer's pull request merges while this one's checks run.
      if (moveBaseDuringChecks && !moved) {
        moved = true
        writeFileSync(path.join(shared.elsewhere, "notes/during-checks.md"), "merged meanwhile\n")
        git(shared.elsewhere, ["add", "--", "notes/during-checks.md"])
        git(shared.elsewhere, ["commit", "-q", "-m", "merged meanwhile", "--", "notes/during-checks.md"])
        git(shared.elsewhere, ["push", "-q", "origin", "main"])
      }
      response = pr()
    } else if (args[0] === "pr" && args[1] === "close") {
      closed.push(args[2])
      return { status: 0, stdout: "", stderr: "" }
    } else if (args.includes(`repos/example/workspace/commits/${head}/status?per_page=100`)) {
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      response = [{ statuses: [] }]
    } else if (args.includes(`repos/example/workspace/commits/${head}/check-runs?filter=latest&per_page=100`)) {
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      response = [{ check_runs: missing ? [] : [{ id: 4242, name: "workspace-policy", status: "completed", conclusion: refusing ? "failure" : "success" }] }]
    } else if (args.includes("repos/example/workspace/rules/branches/main?per_page=100")) {
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      response = [[]]
    } else if (args.includes("repos/example/workspace/branches/main")) response = { protected: false }
    else if (args.includes("PUT")) {
      merges.push(head)
      bare(shared.origin, ["update-ref", "refs/heads/main", head])
      response = { merged: true, sha: head }
    } else assert.fail(`unexpected publication call: ${args.join(" ")}`)
    return { status: 0, stdout: JSON.stringify(response), stderr: "" }
  }
  return { spawnGit, clock, pushes, merges, closed, heal: () => { refusing = false } }
}

for (const replayed of [false, true]) {
  test(`published PR policy delivers the actual ${replayed ? "replayed" : "captured"} SHA through a checked branch, never a main push`, async () => {
    const shared = await mkShared()
    await enablePullRequests(shared)
    const before = await dirtyOtherWork(shared.desk)
    if (replayed) {
      await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    const base = bare(shared.origin, ["rev-parse", "main"]).trim()
    await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
    const captured = git(shared.desk, ["rev-parse", "HEAD"]).trim()
    const server = publicationServer(shared)
    const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
    assert.equal(result.state, "delivered", JSON.stringify(result))
    assert.equal(server.pushes.length, 1)
    const [candidate, target] = server.pushes[0].split(":")
    assert.match(target, /^refs\/heads\/desk\/publish\/[0-9a-f]{40}$/u)
    assert.equal(candidate === captured, !replayed)
    assert.equal(bare(shared.origin, ["rev-parse", `${candidate}^`]).trim(), base)
    assert.deepEqual(server.merges, [candidate])
    assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
    assert.deepEqual(await snapshot(shared.desk), before)
  })
}

test("a base that moves while the checks run is qualified again on the new base by the same delivery, and the abandoned pull request is closed", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { moveBaseDuringChecks: true })
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(server.pushes.length, 2, "a fresh candidate was built on the new base")
  assert.equal(server.closed.length, 1)
  assert.equal(server.merges.length, 1)
  assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
  assert.equal(bare(shared.origin, ["show", "main:notes/during-checks.md"]), "merged meanwhile\n")
  assert.equal(bare(shared.origin, ["rev-parse", `${server.merges[0]}^`]).trim(), git(shared.elsewhere, ["rev-parse", "HEAD"]).trim())
})

// A Git read inside the replay worktree (not the desk) that the clock cuts off: `times` times, then it answers.
function cutReadsInReplay(shared, server, times) {
  let cut = 0
  return (cmd, args, opts) => {
    if (cmd === "git" && args[1] !== shared.desk && args.at(-2) === "rev-parse" && args.at(-1) === "HEAD" && cut < times) {
      cut += 1
      return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
    }
    return server.spawnGit(cmd, args, opts)
  }
}

test("a replayed commit whose id Git could not read in time is never published: nothing is pushed and no branch name is built from nothing", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const truncated = (cmd, args, opts) => args[1] !== shared.desk && args.at(-2) === "rev-parse" && args.at(-1) === "HEAD"
    ? { status: 0, stdout: "abc123\n" }
    : server.spawnGit(cmd, args, opts)
  for (const spawnGit of [cutReadsInReplay(shared, server, 99), truncated]) {
    const result = deliver({ root: shared.desk, spawnGit, publicationClock: server.clock })
    assert.equal(result.state, "failed")
    assert.equal(result.reason, "deadline")
    assert.deepEqual(server.pushes, [])
    assert.equal(git(shared.desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  }
})

test("a Git read the clock cut off once is asked again, and the delivery goes through", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const result = deliver({ root: shared.desk, spawnGit: cutReadsInReplay(shared, server, 1), publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.match(server.pushes[0], /^[0-9a-f]{40}:refs\/heads\/desk\/publish\/[0-9a-f]{40}$/u)
})

for (const replayed of [false, true]) {
  test(`failed PR checks preserve the ${replayed ? "replayed" : "captured"} save and never advance main`, async () => {
    const shared = await mkShared()
    await enablePullRequests(shared)
    if (replayed) {
      await commit(shared.elsewhere, "notes/remote.md", "advance\n", "advance base")
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    const base = bare(shared.origin, ["rev-parse", "main"])
    await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
    const server = publicationServer(shared, { failed: true })
    const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
    assert.equal(result.state, "failed")
    assert.match(result.error, /workspace-policy.*Fix:.*gh pr checks/u)
    assert.equal(bare(shared.origin, ["rev-parse", "main"]), base)
    assert.equal(git(shared.desk, ["show", "HEAD:tasks/mine.md"]), "saved\n")
    assert.deepEqual(server.merges, [])
    assert.equal(git(shared.desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
  })
}

test("a refused publication is rebuilt on the repaired main by the next delivery (#1597)", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { failed: true })
  const refused = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(refused.state, "failed")
  const stale = server.pushes[0].split(":")[0]

  await commit(shared.elsewhere, "notes/repair.md", "repaired\n", "repair main")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  server.heal()
  const later = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })

  assert.equal(later.state, "delivered", JSON.stringify(later))
  const rebuilt = server.merges.at(-1)
  assert.notEqual(rebuilt, stale, "the refused candidate was not retried")
  assert.equal(bare(shared.origin, ["rev-parse", `${rebuilt}^`]).trim(), git(shared.elsewhere, ["rev-parse", "HEAD"]).trim())
  assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
})

test("the push worker publishes again after main is repaired when the first branch push was refused by the remote's guard (#1597)", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  // The remote's guard refuses any publication branch built on a main that lacks the repair.
  const hook = path.join(shared.origin, "hooks", "pre-receive")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\nwhile read old new ref; do\n  case \"$ref\" in refs/heads/desk/publish/*) git cat-file -e \"$new:notes/repair.md\" 2>/dev/null || { echo 'guard: stale allowlist' >&2; exit 1; } ;; esac\ndone\n", { mode: 0o755 })
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const options = { root: shared.desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, spawnGit: server.spawnGit, publicationClock: server.clock }

  const refused = await runPushWorker(options)
  assert.equal(refused.result, "blocked")
  assert.equal(refused.reason, "publication_blocked")
  assert.deepEqual(server.merges, [])

  await commit(shared.elsewhere, "notes/repair.md", "repaired\n", "repair main")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  const later = await runPushWorker(options)

  assert.equal(later.result, "ok", JSON.stringify(later))
  assert.equal(bare(shared.origin, ["show", "main:tasks/mine.md"]), "saved\n")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).blocked, false)
})

test("missing required PR checks time out with recovery instead of counting as green", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  const base = bare(shared.origin, ["rev-parse", "main"])
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { missing: true })
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.match(result.error, /workspace-policy.*Fix:/u)
  assert.equal(bare(shared.origin, ["rev-parse", "main"]), base)
  assert.deepEqual(server.merges, [])
})

test("an outgoing policy deletion cannot restore direct-main delivery", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  git(shared.desk, ["rm", "-q", ".desk/publication.json"])
  git(shared.desk, ["commit", "-q", "-m", "remove policy"])
  const server = publicationServer(shared, { failed: true })
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.match(server.pushes[0], /:refs\/heads\/desk\/publish\//u)
  assert.deepEqual(server.merges, [])
})

test("malformed published PR policy fails before any push", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared, { schema_version: 1, mode: "pull-request", required_checks: [] })
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const result = deliver({ root: shared.desk, spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.match(result.error, /^Fix \.desk\/publication\.json through a PR, then run .*: /u)
  assert.deepEqual(server.pushes, [])
})

test("a member subdirectory still uses the repository-root publication policy", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "desks/example/tasks/mine.md", "saved\n", "desk: save in member desk")
  const server = publicationServer(shared)
  const result = deliver({ root: path.join(shared.desk, "desks/example"), spawnGit: server.spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.match(server.pushes[0], /:refs\/heads\/desk\/publish\//u)
})

test("a blocked PR publication reaches save-note recovery with its actual PR receipt", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared, { failed: true })
  const result = await runPushWorker({ root: shared.desk, env: process.env, spawnGit: server.spawnGit, clock: instantClock,
    fileProblem: () => assert.fail("a failed workspace check is not a new Desk defect") })
  assert.equal(result.result, "blocked")
  const note = deskPushNote({ root: shared.desk, env: process.env, note: "publishing" })
  assert.equal(note.desk_publication.url, "https://github.com/example/workspace/pull/42")
  assert.match(note.desk_note, /not merged.*workspace-policy.*Fix:.*gh pr checks/u)
})

test("publication refusal before PR creation and legacy missing-receipt status remain blocked", async () => {
  const shared = await mkShared()
  await enablePullRequests(shared)
  await commit(shared.desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const spawnGit = (cmd, args, opts) => cmd === "gh" ? { status: 1, stdout: "", stderr: "private diagnostic" } : server.spawnGit(cmd, args, opts)
  const result = deliver({ root: shared.desk, spawnGit, publicationClock: server.clock })
  assert.equal(result.state, "failed")
  assert.equal(result.publication, null)
  assert.match(result.error, /Fix: run node .*sync-push/u)
  updateSyncStatus(shared.desk, process.env, { blocked: true, reason: "publication_blocked" })
  const note = deskPushNote({ root: shared.desk, env: process.env, note: "publishing" })
  assert.equal(note.desk_publication, null)
  assert.match(note.desk_note, /not merged/u)
})

test("a rebuilt commit whose sources' dates Git cannot read is still delivered, and its pull request's receipt says so", async () => {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  await enablePullRequests(shared)
  await commit(elsewhere, "notes/remote.md", "advance\n", "advance base")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/mine.md", "saved\n", "desk: save")
  const server = publicationServer(shared)
  const noDates = (cmd, args, opts) => (args.some((arg) => String(arg).startsWith("--format=%ct")) ? { status: 128, stdout: "", stderr: "read failed" } : server.spawnGit(cmd, args, opts))
  const result = deliver({ root: desk, spawnGit: noDates, publicationClock: server.clock })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.match(result.publication.date_unread, /git show.*read failed/u)
  assert.ok(subjectsOnOrigin(origin).includes("desk: save"))
})

test("blockedWords names each recorded reason in plain words, with the paths it concerns", () => {
  assert.equal(blockedWords("auth_failed"), "the remote refused this machine's credentials")
  assert.equal(blockedWords("conflict", ["state.json"]), "a conflict Desk could not resolve on its own: state.json")
  assert.equal(blockedWords("odd_reason"), "the push failed (odd_reason)")
  assert.equal(blockedWords(null), "the push failed (reason unknown)")
})
