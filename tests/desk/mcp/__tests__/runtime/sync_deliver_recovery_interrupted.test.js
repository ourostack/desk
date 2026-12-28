import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, intercept, mkDiverged, requireLinear, write, card } from "./_sync_delivery.js"
import { blockedRef, deskPushNote, readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { catchUpBehind, deliver, deliveryPaths, mergeDeskText, readUndeliveredCommits, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"

// Runs a catch-up in its own process that dies, without unwinding, at a Git call: `when` is before or after that call.
function dieAt(desk, call, when, kill = false) {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: process.cwd(), spawnGit(cmd, args, opts) {
      const now = ${JSON.stringify(call)}.every(word => args.includes(word))
      if (now && ${when === "before"}) process.exit(79)
      const result = spawnSync(cmd, args, opts)
      if (now && result.status === 0) ${kill ? 'process.kill(process.pid, "SIGKILL")' : "process.exit(79)"}
      return result
    } })
  `], { cwd: desk, encoding: "utf8", timeout: 60_000 })
  if (kill) assert.equal(stopped.signal, "SIGKILL", stopped.stderr)
  else assert.equal(stopped.status, 79, stopped.stderr)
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

test("#3995: a save blocked by a killed sync names the recovery and can be saved after sync", { skip: process.platform === "win32" }, async () => {
  const { desk, elsewhere } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["read-tree"], "after", true)
  const lock = path.join(desk, ".git", "index.lock")
  assert.ok(existsSync(lock))
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "two\n")

  const input = { files: [{ path: "saved.md", content: "saved\n" }], message: "save after interrupted sync" }
  const first = await desk_save({ deskRoot: desk, input, schedulePush: () => {} })
  assert.equal(first.commit.status, "failed")
  assert.match(first.next, /session-sync\.js/u)
  assert.match(first.next, /desk_save/u)
  assert.equal(await fs.readFile(path.join(desk, "saved.md"), "utf8"), "saved\n")
  assert.equal(existsSync(lock), true)
  assert.notEqual(git(desk, ["log", "-1", "--format=%s"]).trim(), input.message)

  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/session-sync.js", import.meta.url))
  const synced = spawnSync(process.execPath, [script, "--root", desk], { encoding: "utf8", timeout: 60_000 })
  assert.equal(synced.status, 0, synced.stderr)
  assert.equal(synced.stdout.trim(), "")
  assert.equal(existsSync(lock), false)
  const retried = await desk_save({ deskRoot: desk, input: { paths: ["saved.md"], message: input.message }, schedulePush: () => {} })
  assert.equal(retried.status, "committed", JSON.stringify(retried))
  assert.equal(git(desk, ["show", "HEAD:saved.md"]), "saved\n")
  assert.equal(git(desk, ["show", "HEAD:z.txt"]), "two\n")
  assert.equal(deliver({ root: desk }).state, "delivered")
  assert.equal(git(elsewhere, ["fetch", "-q"]), "")
  assert.equal(git(elsewhere, ["show", "origin/main:saved.md"]), "saved\n")
})

for (const owner of ["live Desk", "another Git"]) test(`#3995: save and sync preserve the index lock of ${owner}`, { skip: process.platform === "win32" }, async () => {
  const { desk } = await behindBy(root => write(root, "z.txt", "two\n"))
  dieAt(desk, ["read-tree"], "after", true)
  const lock = path.join(desk, ".git", "index.lock")
  const original = await fs.readFile(lock, "utf8")
  const held = owner === "live Desk"
    ? Buffer.from(original.replace(/Desk process (\d+)/u, `Desk process ${process.pid}`).replace(/index\.desk-\d+/u, `index.desk-${process.pid}`))
    : await fs.readFile(path.join(desk, ".git", "index"))
  await fs.writeFile(lock, held)
  const first = await desk_save({ deskRoot: desk, input: { files: [{ path: "saved.md", content: "saved\n" }], message: "save" }, schedulePush: () => {} })
  assert.equal(first.status, "commit_failed", JSON.stringify(first))
  assert.match(first.next, /Do not remove any lock/u)
  assert.deepEqual(await fs.readFile(lock), held)
  await syncWorkspace({ root: desk, scheduleDelivery: () => {} })
  assert.deepEqual(await fs.readFile(lock), held)
  assert.equal(await fs.readFile(path.join(desk, "saved.md"), "utf8"), "saved\n")
})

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

for (const first of ["moving"]) test(`#3802: retries after a Desk died while ${first} the checkout`, async t => {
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
