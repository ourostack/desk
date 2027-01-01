import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { archiveFixture, commitOutside, git, retry } from "./_archive_state_helpers.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { argvsOf, assertRoute } from "./_route_around.js"
import { afterLanding, beforeLanding, branchUpdate } from "../_index_commit_seam.js"
import { shellQuote } from "../../../../../plugins/desk/mcp/src/util/shell-quote.js"
import { removeTree } from "../_remove_tree.js"
import { openTask, update } from "./_archive_retry_helpers.js"
import { realGit } from "./_real_git.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { finishWaitingSaves } from "../../../../../plugins/desk/mcp/src/runtime/waiting-saves.js"

const trackBefore = "| Slug | State | Doing doc |\n|---|---|---|\n| `mode-proof` | done | [notes](mode-proof/notes.md) |\n"
const trackAfter = "| Slug | State | Doing doc |\n|---|---|---|\n| `mode-proof` | done | [notes](_archive/mode-proof/notes.md) |\n"

test("#4506: an unfinished task archives when its queued log wins the commit race", async () => {
  const f = await openTask({ log: true })
  assert.equal((await update(f, { log: "one new entry" })).status, "logged")
  let winner
  const result = await retry(f, {
    input: { track: "t", slug: "mode-proof", evidence: "Completed and checked" },
    spawnGit(command, args, options) {
      if (!winner && existsSync(f.destination) && branchUpdate(args)) {
        git(f.root, "commit", "-qm", "save log", "--", "t/_archive/mode-proof/log.md")
        winner = git(f.root, "rev-parse", "HEAD")
      }
      return spawnSync(command, args, options)
    },
  })
  assert.ok(winner)
  assert.equal(result.status, "archived", result.publication?.reason)
  assert.equal(git(f.root, "ls-tree", "-r", "HEAD", "--", "t/mode-proof"), "")
  assert.match(git(f.root, "show", "HEAD:t/_archive/mode-proof/task.md"), /^status: done$/mu)
  assert.equal(git(f.root, "show", "HEAD:t/_archive/mode-proof/log.md").split("one new entry").length - 1, 1)
  assert.equal(git(f.root, "status", "--porcelain"), "")
})

test("#4506: the returned check finishes a staged completion if the automatic retry stops", async () => {
  const f = await openTask({ log: true })
  await update(f, { log: "one new entry" })
  let winner, stopped = false
  const pending = await retry(f, {
    input: { track: "t", slug: "mode-proof", evidence: "Completed and checked" },
    spawnGit(command, args, options) {
      if (!winner && existsSync(f.destination) && branchUpdate(args)) {
        git(f.root, "commit", "-qm", "save log", "--", "t/_archive/mode-proof/log.md")
        winner = git(f.root, "rev-parse", "HEAD")
      } else if (winner && !stopped && beforeLanding(args)) {
        stopped = true
        return { status: 1, stdout: "", stderr: "hook refused" }
      }
      return spawnSync(command, args, options)
    },
  })
  assert.ok(stopped)
  assert.equal(pending.status, "archive_pending")
  assert.match(pending.route_around.summary, /hook refused/u)
  assert.match(pending.route_around.summary, /exit 3/u)
  const [check, recover] = pending.route_around.steps
  const answer = runArgv(check.argv)
  assert.equal(answer.status, 3, answer.stdout || answer.stderr)
  assert.equal(recover.tool, "task_archive")
  for (const folder of ["t/mode-proof", "t/_archive/mode-proof"]) {
    const foreign = `${folder}/foreign.txt`
    commitOutside(f, foreign)
    const head = git(f.root, "rev-parse", "HEAD")
    assert.equal(runArgv(check.argv).status, 4)
    assert.equal(git(f.root, "show", `HEAD:${foreign}`), "outside")
    git(f.root, "update-ref", "HEAD", winner, head)
  }
  assert.equal((await retry(f, { input: recover.arguments })).status, "archived")
  assert.equal(git(f.root, "ls-tree", "-r", "HEAD", "--", "t/mode-proof"), "")
  assert.match(git(f.root, "show", "HEAD:t/_archive/mode-proof/task.md"), /^status: done$/mu)
  assert.equal(git(f.root, "show", "HEAD:t/_archive/mode-proof/log.md").split("one new entry").length - 1, 1)
  assert.equal(git(f.root, "status", "--porcelain"), "")
})

test("#4506: a stopped retry keeps deferred-publication guidance local", async () => {
  const f = await openTask({ log: true })
  await update(f, { log: "one new entry" })
  let winner, stopped = false
  const pending = await withPublicationMode({ DESK_PUBLICATION: "deferred" }, () => retry(f, {
    input: { track: "t", slug: "mode-proof", evidence: "Completed and checked" },
    spawnGit(command, args, options) {
      if (!winner && existsSync(f.destination) && branchUpdate(args)) {
        git(f.root, "commit", "-qm", "save log", "--", "t/_archive/mode-proof/log.md")
        winner = git(f.root, "rev-parse", "HEAD")
      } else if (winner && !stopped && beforeLanding(args)) {
        stopped = true
        return { status: 1, stdout: "", stderr: "hook refused" }
      }
      return spawnSync(command, args, options)
    },
  }))
  assert.ok(stopped)
  assert.equal(pending.status, "archive_pending")
  assert.equal(pending.route_around.publication_deferred, true)
  assert.equal(pending.route_around.summary, "Keep the checkout isolated. Check the captured change and finish only its local commit.")
  assert.equal(pending.route_around.steps.some(step => step.tool === "task_archive"), false)
})

for (const folder of ["t/mode-proof", "t/_archive/mode-proof"]) {
  test(`#4506: another commit in ${folder} is retained and refused`, async () => {
    const f = await openTask({ log: true })
    await update(f, { log: "one new entry" })
    const foreign = `${folder}/foreign.txt`
    let winner
    const pending = await retry(f, {
      input: { track: "t", slug: "mode-proof", evidence: "Completed and checked" },
      spawnGit(command, args, options) {
        if (!winner && existsSync(f.destination) && branchUpdate(args)) {
          git(f.root, "commit", "-qm", "save log", "--", "t/_archive/mode-proof/log.md")
          commitOutside(f, foreign)
          winner = git(f.root, "rev-parse", "HEAD")
        }
        return spawnSync(command, args, options)
      },
    })
    assert.ok(winner)
    assert.equal(pending.status, "archive_pending")
    assert.equal(git(f.root, "rev-parse", "HEAD"), winner)
    assert.equal(git(f.root, "show", `HEAD:${foreign}`), "outside")
    assert.ok([4, 5].includes(runArgv(pending.route_around.steps[0].argv).status))
    assert.equal(git(f.root, "rev-parse", "HEAD"), winner)
  })

  test(`#4506: an unsaved edit in ${folder} after the move is retained and refused`, async () => {
    const f = await openTask({ log: true })
    // Exercise both forms of the hand finish: a large capture is passed by id.
    const source = folder === "t/mode-proof"
    if (source) {
      for (let i = 0; i < 200; i++) await fs.writeFile(path.join(f.source, `evidence-${i}.txt`), "kept\n")
      git(f.root, "add", "--", folder)
      git(f.root, "commit", "-qm", "task evidence")
    }
    await update(f, { log: "one new entry" })
    const file = path.join(f.root, folder, "task.md")
    let winner, index
    const pending = await retry(f, {
      input: { track: "t", slug: "mode-proof", evidence: "Completed and checked" },
      spawnGit(command, args, options) {
        if (!winner && existsSync(f.destination) && branchUpdate(args)) {
          git(f.root, "commit", "-qm", "save log", "--", "t/_archive/mode-proof/log.md")
          mkdirSync(path.dirname(file), { recursive: true })
          appendFileSync(file, "\nAnother writer\n")
          winner = git(f.root, "rev-parse", "HEAD")
          index = git(f.root, "ls-files", "-s")
        }
        return spawnSync(command, args, options)
      },
    })
    assert.ok(winner)
    assert.equal(pending.status, "archive_pending")
    const [check, finish] = pending.route_around.steps
    assert.equal(check.argv.includes("--check-archive"), false)
    assert.equal(check.argv.includes("--capture-id"), source)
    assert.ok(finish.argv.includes("--commit"))
    const peer = await fs.readFile(file, "utf8")
    assert.match(peer, /Another writer/u)
    for (const step of [check, finish]) {
      const answer = runArgv(step.argv)
      assert.equal(answer.status, 4, answer.stdout || answer.stderr)
      const { state, reason } = JSON.parse(answer.stdout)
      assert.equal(state, "held")
      assert.ok(reason.includes(`${folder}/task.md`), reason)
      assert.equal(git(f.root, "rev-parse", "HEAD"), winner)
      assert.equal(git(f.root, "ls-files", "-s"), index)
      assert.equal(await fs.readFile(file, "utf8"), peer)
    }

    // Once the writer has put their edit aside, the same capture can finish exactly once.
    await fs.rename(file, path.join(f.root, "peer.md"))
    if (!source) git(f.root, "checkout-index", "--", `${folder}/task.md`)
    assert.equal(runArgv(check.argv).status, 3)
    const log = path.join(f.destination, "log.md")
    const saved = await fs.readFile(log)
    git(f.root, "update-index", "--assume-unchanged", "t/_archive/mode-proof/log.md")
    await fs.appendFile(log, "\nLater draft\n")
    // The worker's remaining paths no longer include the log the other commit saved.
    await finishWaitingSaves({ root: f.root, env: process.env, spawnGit: realGit })
    assert.equal(runArgv(finish.argv).status, 4)
    assert.equal(git(f.root, "rev-parse", "HEAD"), winner)
    assert.equal(git(f.root, "ls-files", "-s"), index)
    assert.match(await fs.readFile(log, "utf8"), /Later draft/u)
    await fs.writeFile(log, saved)
    assert.equal(runArgv(finish.argv).status, 0)
    assert.equal(git(f.root, "rev-parse", "HEAD^"), winner)
    assert.equal(git(f.root, "ls-tree", "HEAD", "--", "t/mode-proof"), "")
    assert.match(git(f.root, "show", "HEAD:t/_archive/mode-proof/task.md"), /^status: done$/mu)
    assert.equal(git(f.root, "show", "HEAD:t/_archive/mode-proof/log.md").split("one new entry").length - 1, 1)
    assert.equal(await fs.readFile(path.join(f.root, "peer.md"), "utf8"), peer)
  })
}

test("#4506: the hand finish checks a folder without a card and recognizes evidence ignored only at its old path", async () => {
  const f = await archiveFixture()
  git(f.root, "rm", "-q", "t/mode-proof/task.md")
  git(f.root, "commit", "-qm", "folder without a card")
  await fs.writeFile(path.join(f.root, ".git/info/exclude"), "/t/mode-proof/*.local\n")
  await fs.writeFile(path.join(f.source, "proof.local"), "proof")
  if (process.platform !== "win32") await fs.symlink("proof.local", path.join(f.source, "alias.local"))
  const result = await retry(f, { spawnGit(command, args, options) {
    if (beforeLanding(args)) return { status: 1, stdout: "", stderr: "hook refused" }
    return realGit(command, args, options)
  } })
  assert.equal(result.status, "archive_pending")
  const [check, finish] = result.route_around.steps.map(step => step.argv)
  const head = git(f.root, "rev-parse", "HEAD"), index = git(f.root, "ls-files", "-s")
  const read = runArgv(check)
  assert.equal(read.status, 3, read.stdout)
  const evidence = path.join(f.destination, "proof.local")
  await fs.appendFile(evidence, " updated")
  assert.equal(runArgv(finish).status, 4)
  assert.equal(await fs.readFile(evidence, "utf8"), "proof updated")
  await fs.writeFile(evidence, "proof")
  await fs.mkdir(f.source)
  for (const folder of [f.source, f.destination]) {
    const peer = path.join(folder, "later.local")
    await fs.writeFile(peer, "peer")
    assert.equal(runArgv(check).status, 4)
    assert.equal(runArgv(finish).status, 4)
    assert.equal(git(f.root, "rev-parse", "HEAD"), head)
    assert.equal(git(f.root, "ls-files", "-s"), index)
    assert.equal(await fs.readFile(peer, "utf8"), "peer")
    await fs.rename(peer, path.join(f.root, folder === f.source ? "old.txt" : "new.txt"))
  }
  assert.equal(runArgv(finish).status, 0)
  assert.equal(git(f.root, "rev-parse", "HEAD^"), head)
  assert.equal(git(f.root, "ls-files", "--", "t/_archive/mode-proof"), companion)
  assert.equal(await fs.readFile(evidence, "utf8"), "proof")
})

async function timedOutArchive({ track = true, trackContent = trackBefore, committed = false, ...policy } = {}) {
  const f = await archiveFixture(policy)
  if (track) {
    await fs.writeFile(path.join(f.root, "t/track.md"), trackContent)
    git(f.root, "add", "--", "t/track.md")
    git(f.root, "commit", "-q", "-m", "owned track baseline")
  }
  await fs.writeFile(path.join(f.root, "unrelated.txt"), "outside staged work\n")
  git(f.root, "add", "--", "unrelated.txt")
  f.unrelated = git(f.root, "ls-files", "-s", "--", "unrelated.txt")
  f.head = git(f.root, "rev-parse", "HEAD")
  const result = await retry(f, {
    spawnGit(command, args, options) {
      // The archive's commit (#632: hooks, commit-tree, one compare-and-swap) is cut off before it lands, or after it landed.
      if (!(committed ? afterLanding : beforeLanding)(args)) return realGit(command, args, options)
      if (committed) {
        const answer = realGit(command, args, options)
        assert.equal(answer.status, 0, answer.stderr)
      }
      return { status: null, signal: "SIGTERM", stdout: "", stderr: "",
        error: Object.assign(new Error("owned commit timeout"), { code: "ETIMEDOUT" }) }
    },
  })
  if (committed) {
    // A commit that timed out after it landed is read back as committed (#561, #556): archived at once, no pending answer.
    assert.equal(result.status, "archived")
    assert.equal(result.commit, undefined)
  } else {
    assert.equal(result.status, "archive_pending")
    assert.match(result.commit.reason, /pre-commit hook was cut off/u)
    assert.equal(result.publication.status, "pending")
    assert.ok(result.route_around, "an archive that is not published carries route_around")
    assert.equal(Object.keys(result)[0], "next", "the archive's pending answer opens with the next step")
    assert.match(result.next, /run route_around\.steps now, in order/u)
  }
  f.index = git(f.root, "ls-files", "-s")
  return f
}

for (const cycle of [1, 2]) test(`staged archive timeout recovery publishes only its exact relocation (cycle ${cycle})`, async () => {
  const f = await timedOutArchive()
  assert.equal(git(f.root, "ls-files", "--", "t/mode-proof"), "")
  assert.equal(await fs.readFile(path.join(f.root, "t/track.md"), "utf8"), trackAfter)
  const result = await retry(f)
  assert.equal(result.status, "archived")
  assert.equal(result.commit, undefined)
  assert.notEqual(git(f.root, "rev-parse", "HEAD"), f.head)
  assert.deepEqual(git(f.root, "show", "--format=", "--name-only", "--no-renames", "HEAD").split("\n").sort(),
    ["t/_archive/mode-proof/companion.txt", "t/_archive/mode-proof/task.md", "t/mode-proof/companion.txt", "t/mode-proof/task.md", "t/track.md"].sort())
  assert.equal(git(f.root, "ls-files", "-s", "--", "unrelated.txt"), f.unrelated)
  assert.equal(git(f.root, "diff", "--cached", "--name-only"), "unrelated.txt")
  assert.equal(git(f.root, "diff", "--name-only"), "")
  assert.equal((await retry(f)).status, "already_archived")
})

for (const [name, mutate] of [
  ["changed archive index", async f => {
    await fs.appendFile(path.join(f.destination, "companion.txt"), "\nFOREIGN\n")
    git(f.root, "add", "--", "t/_archive/mode-proof/companion.txt")
  }],
  ["unstaged archive edit", f => fs.appendFile(path.join(f.destination, "task.md"), "\nFOREIGN\n")],
  ["extra archive entry", async f => {
    await fs.writeFile(path.join(f.destination, "foreign.txt"), "FOREIGN\n")
    git(f.root, "add", "--", "t/_archive/mode-proof/foreign.txt")
  }],
  ["partial source deletion", f => git(f.root, "restore", "--staged", "--", "t/mode-proof/task.md")],
  ["outside staged track edit", async f => {
    await fs.appendFile(path.join(f.root, "t/track.md"), "\nFOREIGN\n")
    git(f.root, "add", "--", "t/track.md")
  }],
  ["outside unstaged track edit", f => fs.appendFile(path.join(f.root, "t/track.md"), "\nFOREIGN\n")],
  ["deleted track card", f => fs.rm(path.join(f.root, "t/track.md"))],
]) test(`staged archive retry preserves ${name} without committing`, async () => {
  const f = await timedOutArchive()
  await mutate(f)
  const index = git(f.root, "ls-files", "-s")
  const status = git(f.root, "status", "--porcelain")
  const result = await retry(f)
  assert.equal(result.status, "archive_pending")
  if (name === "deleted track card") assert.match(result.publication.reason, /Keep the index and the archive, resolve the difference, then run it again: the interrupted track link update differs/u)
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head)
  assert.equal(git(f.root, "ls-files", "-s"), index)
  assert.equal(git(f.root, "status", "--porcelain"), status)
})

test("a timeout after the commit took effect is read back as archived, without a duplicate commit", async () => {
  const f = await timedOutArchive({ committed: true })
  const head = git(f.root, "rev-parse", "HEAD")
  assert.notEqual(head, f.head)
  assert.equal((await retry(f)).status, "already_archived")
  assert.equal(git(f.root, "rev-parse", "HEAD"), head)
  assert.equal(git(f.root, "ls-files", "-s", "--", "unrelated.txt"), f.unrelated)
})

// R5 (0972 on #625): a commit Desk cannot classify stays unknown in every field and word of the answer; it is never reported as a
// commit that failed or a publication that is merely pending. Here the archive's commit lands, then another commit changes the track
// before the read-back, so the archive happened but is not what HEAD holds now (R4).
test("an archive commit that landed but HEAD no longer holds is unknown in the commit and the publication, never failed or pending", async () => {
  const f = await archiveFixture()
  await fs.writeFile(path.join(f.root, "t/track.md"), trackBefore)
  git(f.root, "add", "--", "t/track.md")
  git(f.root, "commit", "-q", "-m", "owned track baseline")
  const result = await retry(f, {
    spawnGit(command, args, options) {
      if (!afterLanding(args)) return realGit(command, args, options)
      const answer = realGit(command, args, options)
      assert.equal(answer.status, 0, answer.stderr)
      const other = spawnSync("git", ["-C", f.root, "rm", "-q", "--cached", "--", "t/track.md"], { encoding: "utf8" })
      assert.equal(other.status, 0, other.stderr)
      const theirs = spawnSync("git", ["-C", f.root, "commit", "-q", "-m", "someone else"], { encoding: "utf8" })
      assert.equal(theirs.status, 0, theirs.stderr)
      return { status: null, signal: "SIGTERM", stdout: "", stderr: "",
        error: Object.assign(new Error("owned commit timeout"), { code: "ETIMEDOUT" }) }
    },
  })
  assert.equal(result.status, "archive_pending")
  assert.equal(result.commit.status, "unknown")
  assert.equal(result.publication.status, "unknown")
  assert.ok(result.commit.landed?.commit, "the answer says the archive's commit happened, separately from what HEAD holds now")
  assert.ok(result.route_around, "an unknown archive carries route_around")
  assert.doesNotMatch(JSON.stringify(result.route_around.summary), /did not land/u)
})

test("staged retry without a track card publishes the relocation", async () => {
  const f = await timedOutArchive({ track: false })
  assert.equal((await retry(f)).status, "archived")
  assert.equal(git(f.root, "diff", "--cached", "--name-only"), "unrelated.txt")
})

test("a staged retry reports a failed inbound link check without losing the archive result", async () => {
  const f = await timedOutArchive({ track: false })
  const result = await retry(f, {
    spawnGit(command, args, options) {
      if (args[2] === "diff" && args.includes("--diff-filter=M")) return { status: 128, stderr: "index read failed" }
      return realGit(command, args, options)
    },
  })
  assert.equal(result.status, "archived")
  assert.equal(result.links.not_rewritten_count, 1)
  assert.match(result.links.not_rewritten[0].reason, /index read failed.*git diff --cached/u)
  assert.equal(git(f.root, "diff", "--cached", "--name-only"), "unrelated.txt")
})

test("staged retry leaves a track with no archive links unchanged", async () => {
  const trackContent = "| Slug | State |\n|---|---|\n| `mode-proof` | done |\n"
  const f = await timedOutArchive({ trackContent })
  assert.equal((await retry(f)).status, "archived")
  assert.equal(await fs.readFile(path.join(f.root, "t/track.md"), "utf8"), trackContent)
  assert.equal(git(f.root, "show", "--format=", "--name-only", "HEAD").includes("t/track.md"), false)
  assert.equal(git(f.root, "diff", "--cached", "--name-only"), "unrelated.txt")
})

// 0xe9 is "é" in Latin-1 and is not UTF-8.
const oddByte = text => Buffer.concat([Buffer.from(`${text}\nA caf`), Buffer.from([0xe9]), Buffer.from("\n")])

for (const [where, content] of [
  ["only in its row", trackBefore],
  ["in its row and its text", `${trackBefore}\nSee [the job](mode-proof/task.md).\n`],
]) test(`an archive names the line of a track card that isn't UTF-8 before it changes anything, with links ${where}`, async () => {
  const f = await archiveFixture()
  const track = path.join(f.root, "t/track.md"), bytes = oddByte(content)
  await fs.writeFile(track, bytes)
  git(f.root, "add", "--", "t/track.md")
  git(f.root, "commit", "-q", "-m", "a card from an older editor")
  const head = git(f.root, "rev-parse", "HEAD")

  await assert.rejects(retry(f), error => {
    assert.equal(error.code, "task_archive_the_track_card_is_not_utf_8")
    assert.match(error.message, new RegExp(`Save t/track\\.md as UTF-8 and commit it, then run it again: .* while line ${content.split("\n").length + 1} has a byte`, "u"))
    return true
  })
  assert.deepEqual(await fs.readFile(track), bytes)
  assert.equal(git(f.root, "rev-parse", "HEAD"), head)
  assert.equal(git(f.root, "status", "--porcelain"), "")

  await fs.writeFile(track, bytes.toString("latin1"))
  git(f.root, "commit", "-qam", "saved as UTF-8")
  assert.equal((await retry(f)).status, "archived")
  assert.equal(await fs.readFile(track, "utf8"), `${content.replaceAll("(mode-proof/", "(_archive/mode-proof/")}\nA café\n`)
})

test("on a desk without Git, an archive asks to save a track card as UTF-8 and says nothing about committing", async () => {
  const f = await archiveFixture()
  await removeTree(path.join(f.root, ".git"))
  const track = path.join(f.root, "t/track.md"), bytes = oddByte(trackBefore)
  await fs.writeFile(track, bytes)
  await assert.rejects(retry(f), /Save t\/track\.md as UTF-8, then run it again: .* while line 5 has a byte/u)
  assert.deepEqual(await fs.readFile(track), bytes)
  assert.equal(await fs.readFile(f.file, "utf8"), "peer.txt")

  await fs.writeFile(track, bytes.toString("latin1"))
  assert.equal((await retry(f)).status, "archived")
  assert.equal(await fs.readFile(track, "utf8"), `${trackAfter}\nA café\n`)
})

test("a retry names a track card that stopped being UTF-8 after the move, and finishes once it is saved", async () => {
  const f = await archiveFixture({ relocated: true })
  const track = path.join(f.root, "t/track.md"), bytes = oddByte(trackBefore)
  await fs.writeFile(track, bytes)
  git(f.root, "add", "--", "t/track.md")
  git(f.root, "commit", "-q", "-m", "a card from an older editor")
  const index = git(f.root, "ls-files", "-s")

  const pending = await retry(f)
  assert.equal(pending.status, "archive_pending")
  assert.match(pending.publication.reason, /Save t\/track\.md as UTF-8 and commit it, then run it again: .* while line 5 has a byte/u)
  assert.deepEqual(await fs.readFile(track), bytes)
  assert.equal(git(f.root, "ls-files", "-s"), index)

  await fs.writeFile(track, bytes.toString("latin1"))
  git(f.root, "commit", "-q", "-m", "saved as UTF-8", "--", "t/track.md")
  assert.equal((await retry(f)).status, "archived")
  assert.equal(await fs.readFile(track, "utf8"), `${trackAfter}\nA café\n`)
})

for (const [stop, unstage] of [["staged", false], ["not staged", true]]) for (const saved of ["put back", "committed"])
  test(`a retry names a track card that stopped being UTF-8 after its row was updated, with the move ${stop} and the card ${saved}`, async () => {
    const f = await timedOutArchive({ trackContent: `${trackBefore}\nA café\n` })
    if (unstage) git(f.root, "restore", "--staged", "--", "t")
    const track = path.join(f.root, "t/track.md"), bytes = oddByte(trackAfter)
    await fs.writeFile(track, bytes)
    const index = git(f.root, "ls-files", "-s")

    const pending = await retry(f)
    assert.equal(pending.status, "archive_pending")
    assert.match(pending.publication.reason, /Save t\/track\.md as UTF-8 and commit it, then run it again: .* while line 5 has a byte/u)
    assert.deepEqual(await fs.readFile(track), bytes)
    assert.equal(git(f.root, "ls-files", "-s"), index)
    assert.equal(git(f.root, "rev-parse", "HEAD"), f.head)

    await fs.writeFile(track, bytes.toString("latin1"))
    if (saved === "committed") git(f.root, "commit", "-q", "-m", "saved as UTF-8", "--", "t/track.md")
    assert.equal((await retry(f)).status, "archived")
    assert.equal(await fs.readFile(track, "utf8"), `${trackAfter}\nA café\n`)
    assert.equal(git(f.root, "diff", "HEAD", "--name-only"), "unrelated.txt")
  })

for (const committed of [true, false]) test(`a retry still finishes when it leaves a track card that isn't UTF-8 alone, with a row added since and ${committed ? "" : "not "}committed`, async () => {
  const text = "\nSee [the job](mode-proof/task.md).\n"
  const f = await timedOutArchive({ trackContent: oddByte(text) })
  const track = path.join(f.root, "t/track.md"), bytes = oddByte(trackBefore + text)
  await fs.writeFile(track, bytes)
  if (committed) git(f.root, "commit", "-q", "-m", "someone adds a row", "--", "t/track.md")
  const result = await retry(f)
  assert.equal(result.status, "archived")
  assert.deepEqual(await fs.readFile(track), bytes)
  assert.ok(result.links.not_rewritten.some(miss => miss.file === "t/track.md"))
})

test("an archive with nothing to update in a track card that isn't UTF-8 leaves its bytes alone", async () => {
  const f = await archiveFixture()
  const track = path.join(f.root, "t/track.md"), bytes = oddByte("# Track\n")
  await fs.writeFile(track, bytes)
  git(f.root, "add", "--", "t/track.md")
  git(f.root, "commit", "-q", "-m", "a card from an older editor")
  assert.equal((await retry(f)).status, "archived")
  assert.deepEqual(await fs.readFile(track), bytes)
})

test("the returned repair cannot overwrite an archive commit from an independent index", async () => {
  const f = await archiveFixture()
  const foreign = "t/_archive/mode-proof/foreign.md"
  let head, index
  const pending = await retry(f, {
    spawnGit(command, args, options) {
      if (!head && branchUpdate(args)) {
        commitOutside(f, foreign)
        head = git(f.root, "rev-parse", "HEAD")
        index = git(f.root, "ls-files", "-s")
      }
      return realGit(command, args, options)
    },
  })
  assert.equal(pending.status, "archive_pending")
  assert.equal(pending.route_around.steps.some(step => step.tool === "task_archive"), false)
  const [check, finish] = pending.route_around.steps.map(step => step.argv)
  const results = [runArgv(check), runArgv(finish)]
  assert.equal(git(f.root, "rev-parse", "HEAD"), head, "neither step moved the other writer's commit")
  assert.equal(git(f.root, "show", `HEAD:${foreign}`), "outside")
  assert.equal(git(f.root, "ls-files", "-s"), index)
  for (const result of results) assert.ok([4, 5].includes(result.status), result.stdout)
  assert.equal((await retry(f)).status, "archive_pending")
})

for (const fault of ["different log", "switched branch", "restored index"]) test(`a log-only commit does not advise staged retry after a ${fault}`, async () => {
  const f = await archiveFixture()
  const log = "t/_archive/mode-proof/log.md"
  await fs.writeFile(path.join(f.source, "log.md"), "original\n")
  git(f.root, "add", "--", "t/mode-proof/log.md")
  git(f.root, "commit", "-qm", "original log")
  let winner
  const pending = await retry(f, {
    spawnGit(command, args, options) {
      if (!winner && branchUpdate(args)) {
        if (fault === "different log") commitOutside(f, log)
        else {
          git(f.root, "commit", "-qm", "save log", "--", log)
          if (fault === "switched branch") git(f.root, "switch", "-qc", "elsewhere")
          else git(f.root, "restore", "--staged", "--", "t/mode-proof", "t/_archive/mode-proof")
        }
        winner = git(f.root, "rev-parse", "HEAD")
      }
      return realGit(command, args, options)
    },
  })
  assert.equal(git(f.root, "rev-parse", "HEAD"), winner)
  assert.equal(pending.status, "archive_pending")
  assert.equal(pending.route_around.steps.some(step => step.tool === "task_archive"), false)
  assert.match(pending.route_around.steps[0].step, /stop, change nothing/u)
  assert.ok([4, 5].includes(runArgv(pending.route_around.steps[0].argv).status))
})

test("retry finishes the staged move after other writers commit the archived log and unrelated work", async () => {
  const f = await archiveFixture()
  const old = "t/mode-proof", archived = "t/_archive/mode-proof"
  await fs.writeFile(path.join(f.source, "log.md"), "one copy\n")
  await fs.writeFile(path.join(f.root, "t/track.md"), trackBefore)
  await fs.writeFile(path.join(f.root, "t/brief.md"), "[task](mode-proof/task.md)\n")
  await fs.mkdir(path.join(f.root, "_shared"))
  await fs.writeFile(path.join(f.root, "_shared/ref.json"), '"t/mode-proof/task.md"\n')
  git(f.root, "add", "--", old, "t/track.md", "t/brief.md", "_shared/ref.json")
  git(f.root, "commit", "-qm", "task and log")
  const original = git(f.root, "rev-parse", `HEAD:${old}`)
  await fs.writeFile(path.join(f.root, "other.txt"), "someone else's work\n")
  git(f.root, "add", "other.txt")
  let logCommit
  const pending = await retry(f, {
    spawnGit(command, args, options) {
      if (!logCommit && branchUpdate(args)) {
        writeFileSync(path.join(f.root, "unrelated.md"), "another card\n")
        git(f.root, "add", "--", "unrelated.md")
        git(f.root, "commit", "-qm", "unrelated", "--", "unrelated.md")
        git(f.root, "commit", "-qm", "save log", "--", `${archived}/log.md`)
        logCommit = git(f.root, "rev-parse", "HEAD")
      }
      return realGit(command, args, options)
    },
  })
  assert.equal(pending.status, "archive_pending")
  assert.equal(git(f.root, "rev-parse", "HEAD"), logCommit)
  assert.equal(git(f.root, "rev-parse", `HEAD:${old}`), original)
  assert.equal(git(f.root, "ls-tree", "--name-only", `HEAD:${archived}`), "log.md")
  assert.equal(git(f.root, "rev-parse", `HEAD:${archived}/log.md`), git(f.root, "rev-parse", `HEAD:${old}/log.md`))
  assert.equal(git(f.root, "ls-files", "--", old), "")
  assert.equal(git(f.root, "rev-parse", `${git(f.root, "write-tree")}:${archived}`), original)
  assert.equal(git(f.root, "show", ":t/brief.md"), "[task](_archive/mode-proof/task.md)")
  assert.equal(git(f.root, "show", ":_shared/ref.json"), '"t/_archive/mode-proof/task.md"')
  assertRoute(pending.route_around)
  const [check, recover] = pending.route_around.steps
  assert.equal(recover.tool, "task_archive")
  assert.deepEqual(recover.arguments, { track: "t", slug: "mode-proof" })
  assert.match(pending.route_around.summary, /task_archive/u)
  const authorized = () => argvsOf(check).every(argv => runArgv(argv).status === 0)
  git(f.root, "switch", "-qc", "elsewhere")
  const switchedIndex = git(f.root, "ls-files", "-s")
  assert.equal(authorized(), false, "the same HEAD on another branch must not authorize task_archive")
  assert.equal(git(f.root, "rev-parse", "HEAD"), logCommit)
  assert.equal(git(f.root, "ls-files", "-s"), switchedIndex)
  assert.match(check.step, /main/u)
  assert.doesNotMatch(JSON.stringify(pending.route_around.steps), /--commit/u)
  git(f.root, "switch", "-q", "main")
  assert.equal(authorized(), true)
  await fs.appendFile(path.join(f.root, "t/brief.md"), "another writer's later edit\n")
  const index = git(f.root, "ls-files", "-s")
  const pushes = []
  const recovered = await task_archive({ deskRoot: f.root, input: recover.arguments, schedulePush: (request) => pushes.push(request) })
  assert.equal(recovered.status, "archived", recovered.publication?.reason)
  assert.deepEqual(pushes, [{ root: f.root }])
  assert.equal(git(f.root, "rev-parse", "HEAD^"), logCommit)
  assert.equal(git(f.root, "ls-tree", "HEAD", "--", old), "")
  assert.equal(git(f.root, "rev-parse", `HEAD:${archived}`), original)
  assert.equal(git(f.root, "show", "HEAD:t/track.md"), trackAfter.trimEnd())
  assert.equal(runArgv(pending.route_around.committed_locally_when.argv).status, 0)
  assert.deepEqual(recovered.links.rewritten, ["_shared/ref.json"])
  assert.equal(git(f.root, "show", "HEAD:_shared/ref.json"), '"t/_archive/mode-proof/task.md"')
  assert.deepEqual(recovered.links.not_rewritten.map(entry => entry.file), ["t/brief.md"])
  assert.equal(recovered.links.not_rewritten_count, 1)
  assert.match(recovered.links.not_rewritten[0].reason, /git diff --cached/u)
  assert.equal(git(f.root, "ls-files", "-s"), index)
  assert.equal(git(f.root, "status", "--porcelain"), "A  other.txt\nMM t/brief.md")
  assert.match(await fs.readFile(path.join(f.root, "t/brief.md"), "utf8"), /another writer's later edit/u)
  const head = git(f.root, "rev-parse", "HEAD")
  assert.equal((await retry(f)).status, "already_archived")
  assert.equal(git(f.root, "rev-parse", "HEAD"), head)
})

for (const kind of ["different blob", "different mode", "extra path"]) test(`a staged retry preserves a conflicting archive in HEAD: ${kind}`, async () => {
  const f = await timedOutArchive({ track: false })
  const file = "t/_archive/mode-proof/companion.txt"
  commitOutside(f, kind === "extra path" ? "t/_archive/mode-proof/extra.txt" : file,
    kind === "different mode" ? { mode: "100755", sha: f.sha } : {})
  const head = git(f.root, "rev-parse", "HEAD"), index = git(f.root, "ls-files", "-s")
  assert.equal((await retry(f)).status, "archive_pending")
  assert.equal(git(f.root, "rev-parse", "HEAD"), head)
  assert.equal(git(f.root, "ls-files", "-s"), index)
})

for (const policy of [
  { filemode: false, mode: "100755" },
  { symlinks: false, mode: "120000" },
]) test(`staged recovery preserves Git companion metadata ${JSON.stringify(policy)}`, async () => {
  const f = await timedOutArchive({ track: false, ...policy })
  assert.equal((await retry(f)).status, "archived")
  assert.match(git(f.root, "ls-tree", "HEAD", "t/_archive/mode-proof/companion.txt"),
    new RegExp(`^${policy.mode} blob ${f.sha}\\t`))
})

test("staged recovery refuses an outside executable-mode change to the track", async t => {
  if (process.platform === "win32") return t.skip("POSIX executable bit fixture")
  const f = await timedOutArchive()
  await fs.chmod(path.join(f.root, "t/track.md"), 0o755)
  const index = git(f.root, "ls-files", "-s")
  assert.equal((await retry(f)).status, "archive_pending")
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head)
  assert.equal(git(f.root, "ls-files", "-s"), index)
  assert.equal((await fs.stat(path.join(f.root, "t/track.md"))).mode & 0o777, 0o755)
})

for (const target of ["t/_archive/mode-proof/companion.txt", "t/track.md"])
  test(`staged recovery preserves late index edits to ${target}`, async () => {
    const f = await timedOutArchive()
    let injected = false, index
    await assert.rejects(retry(f, {
      search: {
        noteChange(changed) {
          if (changed !== "t/_archive/mode-proof" || injected) return
          const sha = git(f.root, "hash-object", "unrelated.txt")
          git(f.root, "update-index", "--cacheinfo", `100644,${sha},${target}`)
          index = git(f.root, "ls-files", "-s")
          injected = true
        },
      },
    }), /index changed after preflight/u)
    assert.equal(injected, true)
    assert.equal(git(f.root, "rev-parse", "HEAD"), f.head)
    assert.equal(git(f.root, "ls-files", "-s"), index)
  })

test("staged recovery preserves a track index edit between qualification reads", async () => {
  const f = await timedOutArchive()
  let reads = 0, index
  const result = await retry(f, {
    spawnGit(command, args, options) {
      if (args[2] === "ls-files" && args.includes("-s") && args.at(-1) === "t/track.md" && ++reads === 2) {
        const sha = git(f.root, "hash-object", "unrelated.txt")
        git(f.root, "update-index", "--cacheinfo", `100644,${sha},t/track.md`)
        index = git(f.root, "ls-files", "-s")
      }
      return realGit(command, args, options)
    },
  })
  assert.ok(index, "outside stage edit must land between the track's qualification reads")
  assert.equal(result.status, "archive_pending")
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.head)
  assert.equal(git(f.root, "ls-files", "-s"), index)
})

async function hookProcRetired(pid) {
  let stat
  try { stat = await fs.readFile(`/proc/${pid}/stat`, "utf8") }
  catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error
    try { process.kill(pid, 0) } catch (observation) {
      if (observation.code !== "ESRCH") throw observation
      return true
    }
    return false
  }
  return stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z"
}

for (const code of ["ENOENT", "ESRCH"]) for (const reaped of [false, true])
test(`procfs retirement error model ${code} requires independently ${reaped ? "reaped" : "live"} owned PID evidence`, async t => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" })
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  })
  const target = `/proc/${child.pid}/stat`, originalRead = fs.readFile.bind(fs)
  const original = Object.assign(new Error(`${code}: owned procfs read raced retirement`), { code, syscall: "read" })
  let observed = false
  t.mock.method(fs, "readFile", async (file, ...args) => {
    if (file !== target) return originalRead(file, ...args)
    if (reaped) { child.kill("SIGKILL"); await exited }
    observed = true
    throw original
  })
  assert.doesNotThrow(() => process.kill(child.pid, 0), "the first observation must see the actual owned generation")
  assert.equal(await hookProcRetired(child.pid), reaped)
  assert.equal(observed, true)
  if (reaped) assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" })
  else assert.doesNotThrow(() => process.kill(child.pid, 0), "a missing procfs read alone cannot certify live PID retirement")
  t.diagnostic(`Procfs ${code} model owned PID ${child.pid}; actual reaped=${reaped}; no Linux execution is implied on this host.`)
})

for (const code of ["EACCES", "EIO"]) test(`procfs retirement error model preserves exact ${code} read failure`, async t => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" })
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited })
  const target = `/proc/${child.pid}/stat`, originalRead = fs.readFile.bind(fs)
  const original = Object.assign(new Error("owned procfs read unavailable"), { code })
  t.mock.method(fs, "readFile", (file, ...args) => file === target ? Promise.reject(original) : originalRead(file, ...args))
  await assert.rejects(hookProcRetired(child.pid), error => error === original)
  assert.doesNotThrow(() => process.kill(child.pid, 0))
  t.diagnostic(`Procfs ${code} error model owned PID ${child.pid}; exact error preserved.`)
})

// writeFileSync creates the receipt before filling it; existence alone is not readiness.
async function awaitPidReceipt(file, expected, message, budgetMs = 3000) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    const text = await fs.readFile(file, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return "" })
    if (text === String(expected)) return expected
    assert.ok(Date.now() < deadline, message)
    await delay(10)
  }
}

test("PID receipt waiting ignores an existing but unpublished PID and accepts only the exact PID", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "desk-pid-receipt-"))
  t.after(() => removeTree(dir))
  const file = path.join(dir, "receipt")
  const handle = await fs.open(file, "w")
  const observed = [], originalRead = fs.readFile.bind(fs)
  t.mock.method(fs, "readFile", async (target, ...args) => {
    const text = await originalRead(target, ...args)
    if (target !== file) return text
    observed.push(text)
    // Publish each next fragment only after the waiter has read the preceding physical file contents.
    if (text === "") await handle.write("1057")
    else if (text === "1057") await handle.write("7")
    return text
  })
  let pid
  try { pid = await awaitPidReceipt(file, 10577, "receipt") }
  finally {
    await handle.close()
    t.diagnostic(`Physical PID receipt reads ${JSON.stringify(observed)}; readiness returned ${pid}.`)
  }
  assert.equal(pid, 10577)
  assert.deepEqual(observed, ["", "1057", "10577"])
  await assert.rejects(awaitPidReceipt(file, 10578, "receipt", 0), { code: "ERR_ASSERTION" })
})

test("PID receipt waiting handles absence but preserves unexpected read failures", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "desk-pid-receipt-errors-"))
  t.after(() => removeTree(dir))
  const file = path.join(dir, "receipt"), originalRead = fs.readFile.bind(fs)
  let absent = false, failure
  t.mock.method(fs, "readFile", async (target, ...args) => {
    if (target !== file) return originalRead(target, ...args)
    if (failure) throw failure
    try { return await originalRead(target, ...args) }
    catch (error) {
      if (error.code !== "ENOENT") throw error
      absent = true
      await fs.writeFile(file, "10577")
      throw error
    }
  })
  assert.equal(await awaitPidReceipt(file, 10577, "receipt"), 10577)
  assert.equal(absent, true)
  for (const code of ["EACCES", "EIO"]) {
    failure = Object.assign(new Error(`owned receipt read failed: ${code}`), { code })
    await assert.rejects(awaitPidReceipt(file, 10577, "receipt"), error => error === failure)
  }
  t.diagnostic("Missing receipt observed before publication; exact EACCES and EIO failures propagated.")
})

async function closeHookFixture({ hook, entered, control, holdStartup, phase, t }) {
  let hookPid, controlPid, cleanupFailure
  try {
    hookPid = Number(await fs.readFile(entered, "utf8"))
    assert.ok(Number.isInteger(hookPid) && hookPid > 0)
    try { process.kill(hookPid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
    const deadline = Date.now() + 1000
    for (;;) {
      try { process.kill(hookPid, 0) } catch (error) {
        if (error.code !== "ESRCH") throw error
        break
      }
      if (process.platform === "linux" && await hookProcRetired(hookPid)) break
      assert.ok(Date.now() < deadline, `owned hook ${hookPid} did not terminate within its bounded settlement window`)
      await delay(10)
    }
    t.diagnostic(`Exact owned ${phase} fixture PID ${hookPid}; independent shell receipt; SIGKILL retirement observed before control validation.`)
  } catch (error) { cleanupFailure = error }
  try { await fs.unlink(hook) } catch (error) { cleanupFailure ??= error }
  if (cleanupFailure) throw cleanupFailure
  if (holdStartup) {
    controlPid = Number(await fs.readFile(control, "utf8"))
    assert.ok(Number.isInteger(controlPid) && controlPid > 0, "the owned startup control must acknowledge its exact PID")
    assert.equal(hookPid, controlPid, "exec must retain the shell's acknowledged process identity")
  }
  return { hookPid, controlPid, receiptMissing: false }
}

test("hook cleanup awaits retirement when a SIGTERM handler cannot run during owned Atomics startup", async t => {
  if (process.platform === "win32") return t.skip("POSIX signal/exec fixture; portable recovery controls remain active")
  const f = await archiveFixture(), hook = path.join(f.root, ".git/hooks/owned-blocked-exit")
  const entered = path.join(f.root, ".git/owned-blocked-pid"), delivered = path.join(f.root, ".git/owned-term-delivered")
  const body = `const fs = require("node:fs");\nprocess.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(delivered)}, "handled"); process.exit(0) });\nfs.writeFileSync(${JSON.stringify(entered)}, String(process.pid));\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);\n`
  await fs.writeFile(hook, `#!/bin/sh\nexec ${shellQuote(process.execPath)} -e ${shellQuote(body)}\n`, { mode: 0o755 })
  const child = spawn("/bin/sh", [hook], { cwd: f.root, stdio: "ignore" })
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
  })
  const pid = await awaitPidReceipt(entered, child.pid, "owned child must acknowledge its installed handler before the causal signal")
  assert.equal(pid, child.pid)
  process.kill(pid, "SIGTERM")
  const result = await closeHookFixture({ hook, entered, holdStartup: false, phase: "blocked-exit", t })
  assert.equal(result.hookPid, pid)
  assert.equal(await Promise.race([exited.then(() => true), delay(1000).then(() => false)]), true,
    "returning from cleanup must acknowledge actual owned retirement, not a queued SIGTERM")
  assert.equal(child.signalCode, "SIGKILL")
  await assert.rejects(fs.lstat(delivered), { code: "ENOENT" },
    "Atomics startup prevented the installed JS SIGTERM handler from completing")
  await assert.rejects(fs.lstat(hook), { code: "ENOENT" })
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  t.diagnostic(`Owned blocked-exit PID ${pid} retired; SIGTERM handler remained blocked, no child or descendant was left running.`)
})

for (const evidence of ["absent", "invalid", "mismatched"]) test(`hook cleanup settles its owned process before reporting ${evidence} startup control evidence`, async t => {
  if (process.platform === "win32") return t.skip("POSIX exec ownership fixture; portable recovery controls remain active")
  const f = await archiveFixture(), hook = path.join(f.root, ".git/hooks/owned-cleanup-control")
  const entered = path.join(f.root, ".git/owned-shell-pid"), control = path.join(f.root, ".git/owned-control-pid")
  await fs.writeFile(hook, `#!/bin/sh\nset -e\nprintf '%s' "$$" > ${shellQuote(entered)}\nexec ${shellQuote(process.execPath)} -e 'setTimeout(() => {}, 30000)'\n`, { mode: 0o755 })
  const child = spawn("/bin/sh", [hook], { cwd: f.root, stdio: "ignore" })
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve) })
  const sentinel = evidence === "mismatched" ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" }) : null
  const sentinelExit = sentinel ? new Promise((resolve, reject) => { sentinel.once("error", reject); sentinel.once("close", resolve) }) : null
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
    if (sentinel && sentinel.exitCode === null && sentinel.signalCode === null) sentinel.kill("SIGTERM")
    await exited
    if (sentinelExit) await sentinelExit
  })
  const deadline = Date.now() + 3000
  while (!(await fs.stat(entered).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false }))) {
    assert.ok(Date.now() < deadline, "owned shell must acknowledge before cleanup test proceeds")
    await delay(10)
  }
  const ownedPid = Number(await fs.readFile(entered, "utf8"))
  assert.equal(ownedPid, child.pid, "directly spawned shell and exec generation must match the receipt")
  t.diagnostic(`Owned cleanup regression PID ${child.pid}; independent sentinel ${sentinel?.pid ?? "not used"}.`)
  if (evidence !== "absent") await fs.writeFile(control, evidence === "invalid" ? "not-a-pid" : String(sentinel.pid))
  await assert.rejects(closeHookFixture({ hook, entered, control, holdStartup: true, phase: evidence, t }),
    error => error.code === (evidence === "absent" ? "ENOENT" : "ERR_ASSERTION"))
  assert.equal(await Promise.race([exited.then(() => true), delay(1000).then(() => false)]), true,
    "control evidence failure must not leave the independently owned hook alive")
  await assert.rejects(fs.lstat(hook), { code: "ENOENT" })
  assert.throws(() => process.kill(ownedPid, 0), { code: "ESRCH" })
  if (sentinel) {
    assert.equal(sentinel.exitCode, null)
    assert.equal(sentinel.signalCode, null)
    assert.doesNotThrow(() => process.kill(sentinel.pid, 0), "a mismatched control PID is not owned by the hook")
  }
})

for (const phase of ["pre-commit", "post-commit"]) for (const holdStartup of [false, true])
test(`native ${phase} timeout retains its actual commit effect for retry${holdStartup ? " with Node startup held before the hook body" : ""}`, async t => {
  if (process.platform === "win32") return t.skip("POSIX executable hook fixture; Windows recovery uses the portable cases above")
  const f = await archiveFixture()
  const hook = path.join(f.root, ".git", "hooks", phase)
  const entered = path.join(f.root, "owned-hook-pid")
  const trace = path.join(f.root, "owned-commit-trace.jsonl")
  const control = path.join(f.root, ".git", "owned-startup-control-pid")
  const bodyEntered = path.join(f.root, ".git", "owned-hook-body-entered")
  const startup = path.join(f.root, ".git", "owned-startup-hold.cjs")
  if (holdStartup) await fs.writeFile(startup,
    `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(control)}, String(process.pid));\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);\n`)
  const body = `${holdStartup ? `require("node:fs").writeFileSync(${JSON.stringify(bodyEntered)}, String(process.pid));\n` : ""}setTimeout(() => {}, 30000);\n`
  await fs.writeFile(hook,
    `#!/bin/sh\nset -e\nprintf '%s' "$$" > ${shellQuote(entered)}\nexec ${shellQuote(process.execPath)} -e ${shellQuote(body)}\n`,
    { mode: 0o755 })
  let result, hookPid, controlPid, receiptMissing = false
  try {
    result = await retry(f, {
      spawnGit(command, args, options) {
        // Since #632 Desk runs the hooks with `git hook run`, not inside a `git commit`.
        return spawnSync(command, args, args[2] === "hook"
          ? { ...options, timeout: 1500, env: { ...options.env, GIT_TRACE2_EVENT: trace,
            ...(holdStartup ? { NODE_OPTIONS: `${options.env?.NODE_OPTIONS ?? ""} --require=${JSON.stringify(startup)}` } : {}) } } : options)
      },
    })
  } finally {
    ;({ hookPid, controlPid, receiptMissing } = await closeHookFixture({ hook, entered, control, holdStartup, phase, t }))
  }
  if (holdStartup) {
    await assert.rejects(fs.lstat(bodyEntered), { code: "ENOENT" },
      "startup was held before the hook body could acknowledge entry")
    assert.equal(hookPid, controlPid)
  }
  assert.equal(receiptMissing, false, "hook ownership receipt must precede Node startup, not depend on its body")
  // The post-commit hook runs after the commit landed, so the read-back finds it committed (#561, #556); a pre-commit timeout left nothing.
  assert.equal(result.status, phase === "pre-commit" ? "archive_pending" : "archived")
  if (phase === "pre-commit") assert.match(result.commit.reason, /pre-commit hook was cut off/u)
  else assert.equal(result.commit, undefined)
  const events = (await fs.readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line))
  assert.ok(events.some(event => event.event === "child_start" && event.hook_name === phase),
    "native trace must identify the hook phase reached before timeout")
  const head = git(f.root, "rev-parse", "HEAD")
  assert.equal(head === f.head, phase === "pre-commit")
  const statusStarted = performance.now()
  git(f.root, "status", "--porcelain")
  t.diagnostic(`Synthetic ${phase} timeout: HEAD ${head === f.head ? "unchanged" : "advanced"}; status completed in ${Math.round(performance.now() - statusStarted)} ms. This does not identify issue #556's timeout cause.`)
  assert.equal((await retry(f)).status, phase === "pre-commit" ? "archived" : "already_archived")
  assert.equal(git(f.root, "status", "--porcelain"), "?? owned-commit-trace.jsonl\n?? owned-hook-pid")
  let absent = false
  try { process.kill(hookPid, 0) } catch (error) {
    if (error.code !== "ESRCH") throw error
    absent = true
  }
  if (!absent && process.platform === "linux") {
    assert.equal(await hookProcRetired(hookPid), true,
      `owned hook ${hookPid} requires confirmed absence or Linux terminated-Z evidence, not a missing read alone`)
    t.diagnostic(`Owned hook ${hookPid} retirement confirmed by absent-PID or Linux state Z; PID absence is not separately established.`)
  } else {
    assert.ok(absent, "owned hook process must retire before fixture cleanup")
  }
})

// R3 (0972 on #625): the archive's admitted entries travel with its route, with their modes. With core.symlinks=false a link is
// a placeholder file holding its target; a route that committed the path from disk would make it a regular file (100644).
const runArgv = (argv) => spawnSync(argv[0], argv.slice(1), { encoding: "utf8" })
const companion = "t/_archive/mode-proof/companion.txt"

test("an archive commit that timed out before landing is finished by its route with the admitted link entry, once", async () => {
  const f = await archiveFixture({ symlinks: false, mode: "120000" })
  const result = await retry(f, { spawnGit(command, args, options) {
    if (beforeLanding(args)) return { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }
    return realGit(command, args, options)
  } })
  assert.equal(result.status, "archive_pending")
  const [check, finish] = result.route_around.steps.map((step) => step.argv)
  assert.ok(check.includes(`120000 ${f.sha}\t${companion}`), "the route carries the admitted link entry")
  assert.equal(runArgv(check).status, 3, "ready")
  const done = runArgv(finish)
  assert.equal(done.status, 0, done.stdout)
  assert.match(git(f.root, "ls-tree", "HEAD", "--", companion), new RegExp(`^120000 blob ${f.sha}\\t`), "a link kept a link")
  assert.equal(git(f.root, "rev-parse", "HEAD~1"), f.head, "exactly one commit")
  assert.equal(git(f.root, "diff", "--cached", "--name-only"), "", "the shared index agrees with HEAD")
  assert.equal(runArgv(check).status, 0, "read back: committed")
})

test("an archive whose link metadata could not be staged carries the admitted entries in a route that changes nothing until task_archive finishes it", async () => {
  const f = await archiveFixture({ symlinks: false, mode: "120000" })
  const result = await retry(f, { spawnGit(command, args, options) {
    if (args[2] === "update-index" && args.includes("--index-info")) return { status: 1, stdout: "", stderr: "update-index failed" }
    return realGit(command, args, options)
  } })
  assert.equal(result.status, "archive_pending")
  const route = result.route_around
  const check = route.steps[0].argv
  assert.ok(String(check[1]).endsWith("finish-commit.js") && !check.includes("--commit"), "step 1 reads where the admitted change stands")
  assert.ok(check.includes(`120000 ${f.sha}\t${companion}`), "the route carries the admitted link entry, never the placeholder's 100644")
  assert.equal(route.steps.some((step) => step.tool === "desk_save"), false, "never a save of what disk holds")
  const head = git(f.root, "rev-parse", "HEAD"), index = git(f.root, "ls-files", "-s"), status = git(f.root, "status", "--porcelain")
  const read = runArgv(check)
  assert.equal(read.status, 3, `ready for task_archive: ${read.stdout}`)
  assert.equal(runArgv([...check, "--commit"]).status, 4, "held with --commit too: nothing is committed")
  assert.deepEqual([git(f.root, "rev-parse", "HEAD"), git(f.root, "ls-files", "-s"), git(f.root, "status", "--porcelain")], [head, index, status])
  assert.equal((await retry(f, { input: route.steps[1].arguments })).status, "archived")
  assert.match(git(f.root, "ls-tree", "HEAD", "--", companion), new RegExp(`^120000 blob ${f.sha}\\t`), "a link kept a link")
})

test("an archive whose metadata could not be staged, on a checkout Git no longer puts on a branch, carries no capture: its route only reads", async () => {
  const f = await archiveFixture({ symlinks: false, mode: "120000" })
  let failed = false
  const result = await retry(f, { spawnGit(command, args, options) {
    if (args[2] === "update-index" && args.includes("--index-info")) {
      failed = true
      return { status: 1, stdout: "", stderr: "update-index failed" }
    }
    if (failed && args[2] === "symbolic-ref") return { status: 1, stdout: "", stderr: "" }
    return realGit(command, args, options)
  } })
  assert.equal(result.status, "archive_pending")
  const route = result.route_around
  assert.equal(route.held, true, "no capture, so the route is held")
  assert.deepEqual(route.steps[0].argv.map((argv) => argv.slice(3, 5)), [["diff", "--cached"], ["diff", "HEAD"], ["log", "-1"]], "it reads the index, working tree and last commit, then stops")
  assert.equal(JSON.stringify(route).includes("finish-commit"), false, "no finish step without a capture")
})
