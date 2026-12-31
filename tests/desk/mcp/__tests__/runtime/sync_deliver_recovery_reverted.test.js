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

for (const progress of ["before any write", "after one file", "after both files"]) test(`#3802: upstream reverts a resumed repair that timed out ${progress}`, async () => {
  const { desk, elsewhere } = await behindBy(async root => {
    await write(root, "old.txt", "two\n")
    await write(root, "z.txt", "two\n")
  })
  dieAt(desk, ["read-tree"], "after")
  // Windows can reuse the exited child's PID during the next push. Make its lock predate this boot.
  await fs.utimes(path.join(desk, ".git/index.lock"), 1, 1)
  await write(elsewhere, "old.txt", "three\n")
  await write(elsewhere, "z.txt", "three\n")
  git(elsewhere, ["commit", "-qam", "newer incoming files"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  await write(desk, "z.txt", "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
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

test("#3802: a failed check keeps the record of a move that upstream has force-pushed away, and a good one uses it", async () => {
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
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "three\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

// A sync dies part way to a commit that upstream then force-pushes away. `keep` is what the new history holds.
async function forcePushed(keep, died = [["read-tree"], "after"]) {
  const { desk, elsewhere } = await behindBy(reshape)
  const original = git(desk, ["rev-parse", "HEAD"]).trim()
  const recorded = git(desk, ["rev-parse", "origin/main"]).trim()
  dieAt(desk, ...died)
  git(elsewhere, ["reset", "-q", "--hard", original])
  if (keep) await commit(elsewhere, "z.txt", keep, "a rewritten change")
  git(elsewhere, ["push", "-q", "--force"])
  git(desk, ["fetch", "-q"])
  return { desk, recorded }
}

// The next sync clears the dead one's lock and keeps its record, but fails before it can use it.
function clearLock(desk) {
  catchUpBehind({ root: desk, spawnGit: intercept(args => args.includes("--is-ancestor"), () => ({ status: 128 })) })
  assert.ok(!existsSync(path.join(desk, ".git/index.lock")))
}

async function assertLevel(desk, z) {
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), z)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "origin/main"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.ok(existsSync(path.join(desk, "old.txt")))
  assert.ok(!existsSync(path.join(desk, "new file.md")))
  assert.deepEqual(await indexFiles(desk), ["index"])
}

for (const [upstream, keep] of [["changes the file differently", "three\n"], ["goes back to this commit", null]])
  for (const [stopped, died] of [["writing its files", [["read-tree"], "after"]], ["installing its index", [["update-ref", "-m"], "before"]]])
    for (const saved of [false, true]) test(`#3802: a sync that died after ${stopped} catches up when a force-push ${upstream}${saved ? ", with a later save" : ""}`, async () => {
      const { desk } = await forcePushed(keep, died)
      if (saved) {
        clearLock(desk)
        await commit(desk, "saved.md", "saved\n", "a later save")
        assert.equal(deliver({ root: desk }).state, "delivered")
        assert.equal(git(desk, ["show", "origin/main:saved.md"]), "saved\n")
      }
      const { state } = catchUpBehind({ root: desk })
      assert.ok(["caught_up", "current"].includes(state), state)
      await assertLevel(desk, keep ?? "one\n")
      assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
    })

for (const draft of ["a real draft\n", "two\nand a line of mine\n"]) test(`#3802: a force-push after a sync that died keeps ${JSON.stringify(draft)} and names it`, async () => {
  const { desk } = await forcePushed("three\n")
  await write(desk, "z.txt", draft)
  const blocked = { state: "behind", reason: "local_changes", paths: ["z.txt"] }
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), draft)
  await write(desk, "z.txt", "one\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  await assertLevel(desk, "three\n")
})

test("#3802: a force-push back to this commit keeps a draft and undoes the other files a dead sync wrote", async () => {
  const { desk } = await forcePushed(null)
  await write(desk, "z.txt", "a real draft\n")
  assert.notEqual(catchUpBehind({ root: desk }).state, "behind")
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "a real draft\n")
  assert.equal(git(desk, ["status", "--porcelain"]), " M z.txt\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3802: a force-push back to this commit moves nothing when a dead sync's files are already undone and another file has a draft", async () => {
  const { desk } = await forcePushed(null)
  clearLock(desk)
  git(desk, ["reset", "-q", "--hard"])
  git(desk, ["clean", "-fdq"])
  await write(desk, "old.txt", "a real draft\n")
  assert.deepEqual((await indexFiles(desk)).sort(), ["index", "index.desk-unfinished"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
  assert.equal(await fs.readFile(path.join(desk, "old.txt"), "utf8"), "a real draft\n")
  assert.equal(git(desk, ["status", "--porcelain"]), " M old.txt\n")
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3802: a force-push back to this commit names a draft of a file a dead sync staged, and keeps the record until its files are undone", async () => {
  const { desk } = await forcePushed(null, [["update-ref", "-m"], "before"])
  await write(desk, "z.txt", "a real draft\n")
  const blocked = { state: "behind", reason: "local_changes", paths: ["z.txt"] }
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.deepEqual(catchUpBehind({ root: desk }), blocked)
  assert.equal(await fs.readFile(path.join(desk, "z.txt"), "utf8"), "a real draft\n")
  assert.deepEqual((await indexFiles(desk)).sort(), ["index", "index.desk-unfinished"])
  await write(desk, "z.txt", "one\n")
  assert.notEqual(catchUpBehind({ root: desk }).state, "behind")
  await assertLevel(desk, "one\n")
})

test("#3802: an index that a dead repair was still copying is never installed after a force-push back to this commit", async () => {
  const { desk } = await forcePushed(null, [["update-ref", "-m"], "before"])
  dieAt(desk, ["read-tree", "-u"], "before")
  const prepared = (await indexFiles(desk)).find(name => /^index\.desk-\d+$/u.test(name))
  await fs.truncate(path.join(desk, ".git", prepared), 40)
  assert.notEqual(catchUpBehind({ root: desk }).state, "behind")
  await assertLevel(desk, "one\n")
})

test("#3802: a checkout reset to an unrelated history that upstream force-pushed drops the record", async () => {
  const { desk } = await forcePushed("three\n", [["update-ref", "-m"], "before"])
  clearLock(desk)
  const unrelated = git(desk, ["commit-tree", "origin/main^{tree}", "-m", "a new root"]).trim()
  git(desk, ["push", "-q", "--force", "origin", `${unrelated}:refs/heads/main`])
  git(desk, ["fetch", "-q"])
  git(desk, ["reset", "-q", "--hard", "origin/main"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
  assert.deepEqual(await indexFiles(desk), ["index"])
})

test("#3802: a file is kept and named once Git has pruned the commit that a force-push removed", async () => {
  const { desk, recorded } = await forcePushed("three\n")
  await write(desk, "new file.md", "a draft\n")
  clearLock(desk)
  git(desk, ["reflog", "expire", "--expire=now", "--all"])
  git(desk, ["prune", "--expire=now"])
  assert.notEqual(spawnSync("git", ["-C", desk, "cat-file", "-e", recorded]).status, 0)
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
