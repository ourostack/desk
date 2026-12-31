import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, intercept, mkDiverged, requireLinear, write, card } from "./_sync_delivery.js"
import { blockedRef, deskPushNote, deskPushReceipt, readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { catchUpBehind, deliver, deliveryPaths, mergeDeskText, readUndeliveredCommits, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"

// Runs a catch-up in its own process that dies, without unwinding, at a Git call: `when` is before or after that call.
function dieAt(desk, call, when, refuse = "nothing") {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      if (args.includes(${JSON.stringify(refuse)})) return { status: 128, stdout: "", stderr: "refused" }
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

async function passedByUpstream(latest = "three\n") {
  const { desk, elsewhere } = await behindBy(reshape)
  dieAt(desk, ["read-tree"], "after")
  await commit(elsewhere, "z.txt", latest, "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  return desk
}

for (const first of ["repairing"]) test(`#3802: retries after a Desk died while ${first} the checkout`, async t => {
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
      // Whose files are whose may be noted anew: somebody put these back after the first interruption.
      const targets = text => text.replace(/^(?:Written|Kept): .*\n/gmu, "")
      if (stop === "refused" || stop === "rolled back") assert.equal(targets(readFileSync(marker, "utf8")), targets(previous))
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

// A repair that dies as its Git starts to move the branch. The next sync clears its lock, and only then does that Git finish.
async function lateMove({ later, removes = false } = {}) {
  const { desk, elsewhere } = await behindBy(async root => {
    await write(root, "z.txt", "two\n")
    if (removes) unlinkSync(path.join(root, "old.txt"))
    else await write(root, "old.txt", "two\n")
    await write(root, "new.md", "added\n")
  })
  const head = git(desk, ["rev-parse", "HEAD"]).trim()
  const target = git(desk, ["rev-parse", "origin/main"]).trim()
  // Left by an earlier move, so this one is a repair. Its staged text is in no commit.
  await write(desk, "z.txt", "staged only\n")
  git(desk, ["add", "z.txt"])
  await write(desk, "z.txt", "two\n")
  dieAt(desk, ["update-ref", "-m"], "before")
  if (later) await later(desk, elsewhere)
  let moved = false
  const first = catchUpBehind({ root: desk, spawnGit(cmd, args, opts) {
    if (!moved && !existsSync(path.join(desk, ".git/index.lock"))) {
      moved = true
      git(desk, ["update-ref", "--no-deref", "refs/heads/main", target, head])
    }
    return spawnSync(cmd, args, opts)
  } })
  assert.ok(moved)
  assert.deepEqual([first.state, first.reason], ["behind", "moved"])
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), target)
  assert.equal(git(desk, ["diff", "--cached", "--name-status"]), `D\tnew.md\n${removes ? "A" : "M"}\told.txt\nM\tz.txt\n`)
  return { desk, elsewhere, marker: path.join(desk, ".git/index.desk-unfinished") }
}
const staged = desk => git(desk, ["diff", "--cached", "--name-only"])
const keptTexts = desk => git(desk, ["for-each-ref", "--format=%(refname)", "refs/desk/abandoned-index/"]).split("\n").filter(Boolean).map(ref => git(desk, ["show", `${ref}:z.txt`]))

test("#3731: finishes the index when a dead repair's Git moves the branch after its lock is cleared", async () => {
  const { desk, elsewhere, marker } = await lateMove()
  await write(desk, "mine.md", "mine\n")
  git(desk, ["add", "mine.md"])
  await write(desk, "old.txt", "my draft\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(staged(desk), "mine.md\n")
  assert.equal(git(desk, ["diff", "--name-only"]), "old.txt\n")
  assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "my draft\n")
  assert.ok(keptTexts(desk).includes("staged only\n"))
  assert.ok(!existsSync(marker))
  assert.deepEqual((await indexFiles(desk)), ["index"])

  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "three\n")
})

test("#3731: leaves a text that was staged and edited since such a move", async () => {
  const { desk } = await lateMove()
  await write(desk, "old.txt", "staged since\n")
  git(desk, ["add", "old.txt"])
  await write(desk, "old.txt", "edited since\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(staged(desk), "old.txt\n")
  assert.equal(git(desk, ["show", ":old.txt"]), "staged since\n")
})

test("#3731: finishes such a move once while a newer one is still waiting", async () => {
  const { desk, marker } = await lateMove({ later: async (root, elsewhere) => {
    await commit(elsewhere, "z.txt", "three\n", "a newer edit")
    git(elsewhere, ["push", "-q"])
    git(root, ["fetch", "-q"])
  } })
  const newer = git(desk, ["rev-parse", "origin/main"]).trim()
  writeFileSync(marker, readFileSync(marker, "utf8").replace("From: ", `${newer}\nFrom: `))
  await write(desk, "z.txt", "my draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["z.txt"])
  assert.equal(staged(desk), "z.txt\n")
  assert.doesNotMatch(readFileSync(marker, "utf8"), /From: |Landed: /u)
  git(desk, ["rm", "-q", "--cached", "new.md"])
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  assert.equal(staged(desk), "new.md\nz.txt\n")
})

test("#3731: keeps the note of such a move until its index is finished", async t => {
  const { desk, marker } = await lateMove()
  const index = path.join(desk, ".git/index")
  const before = readFileSync(index)
  const [, from, to] = /^From: (\S+) (\S+)$/mu.exec(readFileSync(marker, "utf8"))
  // An older Desk takes the first line for a target, so it must not be the one that landed.
  const note = `${from}\nmain\nLanded: ${from} ${to}\n`
  const waits = (options, ...expected) => {
    const result = catchUpBehind({ root: desk, ...options })
    assert.deepEqual([result.state, result.reason], expected)
    assert.deepEqual(readFileSync(index), before)
    assert.equal(readFileSync(marker, "utf8"), note)
  }
  await t.test("another writer holds the index", () => {
    writeFileSync(`${index}.lock`, "")
    waits({}, "behind", "moved")
    unlinkSync(`${index}.lock`)
  })
  const answering = (call, answer) => ({ spawnGit: (cmd, args, opts) => args.includes(call) ? answer : spawnSync(cmd, args, opts) })
  await t.test("Git is too slow to answer", () => {
    waits(answering("diff-index", { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }), "behind", "git_timed_out")
    assert.ok(!existsSync(`${index}.lock`))
  })
  // These may pass, but until they do the index is unfinished, so Desk doesn't call the desk current (#4384).
  for (const call of ["diff-index", "hash-object", "commit-tree", "update-index"]) await t.test(`${call} is refused`, () => {
    waits(answering(call, { status: 128, stdout: "", stderr: "refused" }), "behind", "index_unverified")
    assert.ok(!existsSync(`${index}.lock`))
  })
  await t.test("Git breaks off", () => {
    waits({ spawnGit(cmd, args, opts) {
      if (args.includes("diff-tree")) throw new Error("broke off")
      return spawnSync(cmd, args, opts)
    } }, "behind", "index_unverified")
    assert.ok(!existsSync(`${index}.lock`))
  })
  await t.test("the index cannot be locked", { skip: process.platform === "win32" || process.getuid() === 0 }, async () => {
    const folder = path.join(desk, ".git")
    await fs.chmod(folder, 0o555)
    try { waits({}, "behind", "index_unverified") } finally { await fs.chmod(folder, 0o755) }
  })
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(staged(desk), "")
})

test("#3731: keeps a rename and a deletion staged since such a move", async () => {
  for (const change of ["renamed", "deleted"]) {
    const { desk } = await lateMove()
    await fs.rename(path.join(desk, "new.md"), path.join(desk, "renamed.md"))
    if (change === "renamed") git(desk, ["add", "renamed.md"])
    else unlinkSync(path.join(desk, "renamed.md"))
    assert.equal(catchUpBehind({ root: desk }).state, "current")
    assert.equal(git(desk, ["status", "--porcelain"]), change === "renamed" ? "R  new.md -> renamed.md\n" : "D  new.md\n")
  }
})

test("#3731: finishes a deletion that such a move brought in, unless the file was put back", async () => {
  for (const back of [false, true]) {
    const { desk } = await lateMove({ removes: true })
    if (back) await write(desk, "old.txt", "put back\n")
    assert.equal(catchUpBehind({ root: desk }).state, "current")
    assert.equal(git(desk, ["status", "--porcelain"]), back ? "AM old.txt\n" : "")
  }
})

test("#3731: a checkout follows main while the index of such a move can't be finished, and finishes it once it can", async () => {
  const { desk, elsewhere, marker } = await lateMove()
  const spawnGit = (cmd, args, opts) => args.includes("commit-tree") ? { status: 128, stdout: "", stderr: "no identity" } : spawnSync(cmd, args, opts)
  await commit(elsewhere, "other.md", "other\n", "an unrelated file")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  // Stopped partway, that move is still on record beside the older one.
  dieAt(desk, ["read-tree", "-u"], "after", "commit-tree")
  assert.match(readFileSync(marker, "utf8"), /Landed: /u)
  assert.equal(readFileSync(marker, "utf8").includes(git(desk, ["rev-parse", "origin/main"]).trim()), true)
  const unfinished = catchUpBehind({ root: desk, spawnGit })
  assert.deepEqual([unfinished.state, unfinished.reason], ["behind", "index_unverified"])
  assert.equal(readFileSync(path.join(desk, "other.md"), "utf8"), "other\n")

  // A file that move didn't bring in was staged by somebody.
  git(desk, ["rm", "-q", "--cached", "other.md"])
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(staged(desk), "other.md\n")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.ok(!existsSync(marker))
})

test("#3731: a repair that upstream force-pushed away is forgotten, and its text put back by hand is kept", async () => {
  const { desk, elsewhere } = await behindBy(async root => {
    await write(root, "z.txt", "two\n")
    await write(root, "new.md", "added\n")
  })
  await write(desk, "z.txt", "two\n")
  dieAt(desk, ["update-ref", "-m"], "before")
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  await commit(elsewhere, "other.md", "other\n", "instead")
  git(elsewhere, ["push", "-qf"])
  git(desk, ["fetch", "-q"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
  await write(desk, "z.txt", "two\n")
  await write(desk, "new.md", "added\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(git(desk, ["status", "--porcelain"]), " M z.txt\n?? new.md\n")
})

test("#3731: a second repair that dies leaves the first one's index to be finished", async () => {
  const { desk, elsewhere, marker } = await lateMove()
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  await commit(elsewhere, "other.md", "other\n", "an unrelated file")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  git(desk, ["reset", "-q", "--", "z.txt"])
  await write(desk, "other.md", "other\n")
  await write(desk, "z.txt", "three\n")
  dieAt(desk, ["update-ref", "-m"], "before", "write-tree")
  const refused = (cmd, args, opts) => args.includes("write-tree") ? { status: 128, stdout: "", stderr: "refused" } : spawnSync(cmd, args, opts)
  await write(desk, "z.txt", "my draft\n")
  assert.equal(catchUpBehind({ root: desk, spawnGit: refused }).state, "behind")
  assert.equal(readFileSync(marker, "utf8").match(/^(?:From|Landed): /gmu).length, 2)
  await write(desk, "z.txt", "three\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.ok(!existsSync(marker))
})

test("#3731: a move on another branch leaves the note of such a repair whole", async () => {
  const { desk, elsewhere, marker } = await lateMove()
  const note = readFileSync(marker, "utf8")
  assert.match(note, /From: /u)
  const index = readFileSync(path.join(desk, ".git/index"))
  git(elsewhere, ["push", "-q", "origin", "HEAD:side"])
  git(desk, ["fetch", "-q"])
  git(desk, ["branch", "-q", "--track", "side", "origin/side"])
  git(elsewhere, ["checkout", "-qb", "side"])
  await commit(elsewhere, "side.md", "side\n", "on the side")
  git(elsewhere, ["push", "-q", "origin", "side"])
  git(desk, ["fetch", "-q"])
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/side"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(marker, "utf8"), note)
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/main"])
  writeFileSync(path.join(desk, ".git/index"), index)
  unlinkSync(path.join(desk, "side.md"))
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(staged(desk), "")
})

for (const reset of ["--mixed", "--hard"]) test(`#3731: after such a move, git reset ${reset} to a force-pushed main keeps the old text on disk`, async () => {
  const { desk, elsewhere, marker } = await lateMove()
  const spawnGit = (cmd, args, opts) => args.includes("commit-tree") ? { status: 128, stdout: "", stderr: "no identity" } : spawnSync(cmd, args, opts)
  const unfinished = catchUpBehind({ root: desk, spawnGit })
  assert.deepEqual([unfinished.state, unfinished.reason], ["behind", "index_unverified"])
  git(elsewhere, ["reset", "-q", "--hard", "HEAD~1"])
  await commit(elsewhere, "other.md", "other\n", "instead")
  git(elsewhere, ["push", "-qf"])
  git(desk, ["fetch", "-q"])
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "diverged")
  assert.ok(existsSync(marker))
  git(desk, ["reset", "-q", reset, "origin/main"])
  await write(desk, "other.md", "other\n")
  await write(desk, "z.txt", "two\n")
  await write(desk, "new.md", "added\n")
  assert.equal(catchUpBehind({ root: desk }).state, "current")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.equal(readFileSync(path.join(desk, "new.md"), "utf8"), "added\n")
  assert.ok(!existsSync(marker))
})

for (const moment of ["before Desk looks", "before Desk takes the lock"]) test(`#4384: a version staged over an interrupted write ${moment} stays, and the file is named until it's settled`, async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["update-ref", "-m"], "before")
  await fs.rm(path.join(desk, ".git/index.lock"), { force: true })
  await commit(elsewhere, "z.txt", "one\n", "put it back")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  let done = false
  const stage = () => {
    done = true
    const blob = spawnSync("git", ["-C", desk, "hash-object", "-w", "--stdin"], { input: "three\n", encoding: "utf8" }).stdout.trim()
    git(desk, ["update-index", "--cacheinfo", `100644,${blob},z.txt`])
  }
  if (moment === "before Desk looks") stage()
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!done && args.includes("hash-object") && !existsSync(path.join(desk, ".git/index.lock"))) stage()
    return result
  }
  catchUpBehind({ root: desk, spawnGit })
  assert.ok(done)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(git(desk, ["show", ":z.txt"]), "three\n")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  git(desk, ["restore", "--staged", "z.txt"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

for (const [what, call, answer, words, summary] of [
  ["Git refuses to back up its index", "commit-tree", { status: 128, stdout: "", stderr: "refused" }, /Desk has not updated it since/u, /stopped before its index was installed|could not/u],
  ["Git is too slow to compare it", "diff-index", { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }, /has not been able to check its files since/u, /^Git was too slow for Desk to check this checkout\./u],
]) test(`#4384: a level desk whose last update isn't finished because ${what} is not called current by status or a save, until a retry finishes it`, async () => {
  const { desk } = await lateMove()
  const checkout = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => args.includes(call) ? answer : spawnSync(cmd, args, opts) })
  assert.equal(checkout.state, "behind")
  const since = new Date(Date.now() - 3_601_000).toISOString()
  updateSyncStatus(desk, process.env, { checkout: { ...checkout, since } })
  const look = async () => {
    const full = await desk_status({ deskRoot: desk, env: process.env })
    return { full: full.sync.checkout_warning ?? "", compact: compactStatus(full), saved: deskPushReceipt({ root: desk, env: process.env, published: true }).desk_note ?? "" }
  }
  const stuck = await look()
  for (const said of [stuck.full, stuck.saved]) {
    assert.ok(said.includes(`Desk ${path.basename(desk)} is level with`), said)
    assert.ok(said.includes(since), said)
    assert.match(said, words)
  }
  assert.match(stuck.compact.summary, summary)
  await syncWorkspace({ root: desk, env: process.env, scheduleDelivery: () => null })
  assert.equal(staged(desk), "")
  const after = await look()
  assert.deepEqual([after.full, after.saved], ["", ""])
  assert.doesNotMatch(after.compact.summary, summary)
})

test("#4384: a version staged over an interrupted write stays staged when upstream moves on to another one", async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["update-ref", "-m"], "before")
  await fs.rm(path.join(desk, ".git/index.lock"), { force: true })
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  await write(desk, "z.txt", "three\n")
  git(desk, ["add", "z.txt"])
  await write(desk, "z.txt", "two\n")
  await commit(elsewhere, "z.txt", "four\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  for (const attempt of ["first", "next"]) {
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] }, attempt)
    assert.equal(git(desk, ["show", ":z.txt"]), "three\n")
    assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  }
  git(desk, ["commit", "-qm", "my version"])
  assert.equal(git(desk, ["show", "HEAD:z.txt"]), "three\n")
})

for (const refused of ["checkout location", "current staging", "earlier staging"]) test(`#4384: an interrupted journal waits when Git cannot verify ${refused}, preserving work until retry`, async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  const head = git(desk, ["rev-parse", "HEAD"]).trim()
  const prior = git(desk, ["rev-parse", "origin/main"]).trim()
  dieAt(desk, ["update-ref", "-m"], "before")
  await fs.rm(path.join(desk, ".git/index.lock"), { force: true })
  await commit(elsewhere, "z.txt", "three\n", "a newer edit")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, "mine.md", "staged by me\n")
  git(desk, ["add", "mine.md"])
  await write(desk, "old.txt", "my draft\n")
  await write(desk, "untracked.md", "not staged\n")
  const index = path.join(desk, ".git/index")
  const before = readFileSync(index)
  let rejected = 0
  const result = catchUpBehind({ root: desk, spawnGit(cmd, args, opts) {
    const comparison = args.includes("diff-index") && args.includes("--cached") && args.includes("--name-only") && !args.includes("--no-relative")
    if (refused === "checkout location" ? args.includes("--show-toplevel") : comparison && args.includes(refused === "current staging" ? head : prior)) {
      rejected++
      return { status: 128, stdout: "", stderr: "refused" }
    }
    return spawnSync(cmd, args, opts)
  } })
  assert.ok(rejected > 0)
  assert.deepEqual(result, { state: "behind", reason: "moved" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), head)
  assert.deepEqual(readFileSync(index), before)
  const marker = path.join(desk, ".git/index.desk-unfinished")
  assert.ok(readFileSync(marker, "utf8").includes(prior))
  const ownWork = () => {
    assert.equal(git(desk, ["diff", "--cached", "--name-only", "--", "mine.md"]), "mine.md\n")
    assert.equal(git(desk, ["show", ":mine.md"]), "staged by me\n")
    assert.equal(readFileSync(path.join(desk, "mine.md"), "utf8"), "staged by me\n")
    assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "my draft\n")
    assert.equal(readFileSync(path.join(desk, "untracked.md"), "utf8"), "not staged\n")
    assert.equal(git(desk, ["ls-files", "--", "untracked.md"]), "")
  }
  ownWork()
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), git(desk, ["rev-parse", "origin/main"]).trim())
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.equal(staged(desk), "mine.md\n")
  ownWork()
  assert.ok(!existsSync(marker))
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#4384: a failed journal repair is current after another writer settles its staging before verification", async () => {
  const { desk, marker } = await lateMove()
  await write(desk, "old.txt", "my draft\n")
  await write(desk, "untracked.md", "not staged\n")
  let rejected = false
  let settled = false
  const result = catchUpBehind({ root: desk, spawnGit(cmd, args, opts) {
    if (args.includes("commit-tree")) {
      rejected = true
      return { status: 128, stdout: "", stderr: "refused" }
    }
    if (rejected && args.includes("diff-index") && args.includes("--quiet")) {
      assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
      git(desk, ["restore", "--staged", "--", "new.md", "old.txt", "z.txt"])
      settled = true
    }
    return spawnSync(cmd, args, opts)
  } })
  assert.ok(rejected)
  assert.ok(settled)
  assert.deepEqual(result, { state: "current" })
  assert.equal(staged(desk), "")
  assert.ok(existsSync(marker))
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
  assert.ok(!existsSync(marker))
  assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "my draft\n")
  assert.equal(readFileSync(path.join(desk, "untracked.md"), "utf8"), "not staged\n")
  assert.equal(git(desk, ["ls-files", "--", "untracked.md"]), "")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

for (const next of ["puts the file back", "changes it again"]) test(`#4384: words Git leaves out when it stores an interrupted write are kept when upstream ${next}`, async () => {
  const { desk, elsewhere } = await mkShared()
  const publish = async text => {
    for (const name of ["note.md", "crlf.md"]) await write(elsewhere, name, text)
    git(elsewhere, ["add", "-A"])
    git(elsewhere, ["commit", "-qm", text.trim()])
    git(elsewhere, ["push", "-q"])
    git(desk, ["fetch", "-q"])
  }
  await write(elsewhere, ".gitattributes", "note.md ident\ncrlf.md text eol=crlf\n")
  await publish("starting text\n")
  git(desk, ["pull", "-q", "--ff-only"])
  await publish("older $Id$\n")
  dieAt(desk, ["update-ref", "-m"], "before")
  await fs.rm(path.join(desk, ".git/index.lock"), { force: true })
  const text = name => readFileSync(path.join(desk, name), "utf8")
  const genuine = text("note.md")
  assert.match(genuine, /^older \$Id: [0-9a-f]+ \$\n$/u)
  const mine = "older $Id: local draft only $\n"
  await write(desk, "note.md", mine)
  const latest = next === "puts the file back" ? "starting text\n" : "newer text\n"
  await publish(latest)
  const result = catchUpBehind({ root: desk })
  assert.equal(text("note.md"), mine)
  assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: ["note.md"] })
  await write(desk, "note.md", genuine)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(text("note.md"), latest)
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(text("crlf.md"), latest.replace("\n", "\r\n"))
})
