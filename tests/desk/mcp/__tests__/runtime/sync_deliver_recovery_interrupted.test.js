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
