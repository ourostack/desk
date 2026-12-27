import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, rmSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { commitWaitingLogs, waitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { commitIndexPaths, commitPaths, indexEntries } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { removeTree } from "../_remove_tree.js"

// A card or log publish may change only the paths it was asked for, regardless of unrelated index entries.

const git = (root, args) => {
  const where = root.endsWith(".git") ? ["--git-dir", root] : ["-C", root]
  const result = spawnSync("git", [...where, ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// A desk with 30 files on origin/main and a worktree on another branch, so card writes publish.
async function fixture(t, otherFiles = 30) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "desk-publish-guards-"))
  t.after(() => removeTree(base))
  const root = path.join(base, "desk")
  const origin = path.join(base, "origin.git")
  const lane = path.join(base, "lane")
  await fs.mkdir(root)
  git(base, ["init", "-q", "--bare", "-b", "main", origin])
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  await fs.mkdir(path.join(root, "t/card"), { recursive: true })
  await fs.writeFile(path.join(root, "t/card/task.md"), "card\n")
  await fs.writeFile(path.join(root, "t/card/log.md"), "old\n")
  for (let i = 0; i < otherFiles; i += 1) await fs.writeFile(path.join(root, `other-${i}.md`), `${i}\n`)
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["worktree", "add", "-q", "-b", "lane", lane, "origin/main"])
  return { root, lane, origin, base }
}

// What `task_update`'s `log` does: record the entry, then append it.
async function deskWrites(checkout, text) {
  assert.equal(recordLogEntry(checkout, "t/card/log.md", [text]), true)
  await fs.appendFile(path.join(checkout, "t/card/log.md"), text)
}

const filesOn = (origin) => git(origin, ["ls-tree", "-r", "--name-only", "main"]).split("\n").length

test("a requested path that is the repository root is refused and nothing is published", async (t) => {
  const { lane, origin } = await fixture(t)
  const before = git(origin, ["rev-parse", "main"])
  for (const rel of ["", "."]) {
    const result = publishCardCommit({ root: lane, relPaths: [rel], message: "wipe", defaultBranch: "main", spawnGit: spawnSync })
    assert.equal(result.ok, false)
    assert.match(result.stderr, /repository root/u)
  }
  assert.equal(git(origin, ["rev-parse", "main"]), before)
  assert.equal(filesOn(origin), 32)
})

test("a build that lost the remote's files is refused even when the requested card paths match", async (t) => {
  const { lane, origin } = await fixture(t)
  const before = git(origin, ["rev-parse", "main"])
  await fs.rm(path.join(lane, "t/card/log.md"))
  git(lane, ["add", "-A", "t/card/log.md"])
  // The private index vanishes just before the tree is written, the way a second publisher's cleanup removed it.
  const clobbering = (command, args, options) => {
    if (args.includes("write-tree") && options?.env?.GIT_INDEX_FILE) rmSync(options.env.GIT_INDEX_FILE, { force: true })
    return spawnSync(command, args, options)
  }
  const result = publishCardCommit({ root: lane, relPaths: ["t/card/log.md"], message: "log", defaultBranch: "main", spawnGit: clobbering })
  assert.equal(result.ok, false)
  assert.match(result.stderr, /outside the card/u)
  assert.equal(git(origin, ["rev-parse", "main"]), before)
  assert.equal(filesOn(origin), 32)
})

test("two overlapping publishers preserve both captures and never share a private index file", async (t) => {
  const { lane, origin, base } = await fixture(t)
  await fs.writeFile(path.join(lane, "t/card/log.md"), "new\n")
  await fs.writeFile(path.join(lane, "t/card/task.md"), "new card\n")
  await fs.writeFile(path.join(lane, "other-0.md"), "user\n")
  git(lane, ["add", "t/card/log.md", "t/card/task.md", "other-0.md"])
  const staged = git(lane, ["ls-files", "-s", "--", "other-0.md"])
  const module = new URL("../../../../../plugins/desk/mcp/src/util/main-publish.js", import.meta.url).href
  // Both processes have populated their indexes before either writes its tree. A shared index name would now
  // mix their captures or disappear when the other process finishes.
  const worker = `
    import { spawnSync } from "node:child_process"
    import { existsSync, writeFileSync } from "node:fs"
    import { publishCardCommit } from ${JSON.stringify(module)}
    const [root, rel, ready, peer] = process.argv.slice(1)
    const indexes = new Set()
    let met = false
    const watching = (command, args, options) => {
      if (options?.env?.GIT_INDEX_FILE) indexes.add(options.env.GIT_INDEX_FILE)
      if (!met && args.includes("write-tree") && options?.env?.GIT_INDEX_FILE) {
        writeFileSync(ready, "ready")
        const deadline = Date.now() + 10000
        while (!existsSync(peer)) {
          if (Date.now() >= deadline) throw new Error("peer publisher never reached the build")
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        }
        met = true
      }
      return spawnSync(command, args, options)
    }
    const result = publishCardCommit({ root, relPaths: [rel], message: rel, defaultBranch: "main", spawnGit: watching })
    console.log(JSON.stringify({ result, indexes: [...indexes], met }))
  `
  const launch = (rel, ready, peer) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker, lane, rel, path.join(base, ready), path.join(base, peer)], { timeout: 30000, windowsHide: true })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`publisher exited ${code}: ${stderr}`))
      else {
        try { resolve(JSON.parse(stdout)) } catch (error) { reject(error) }
      }
    })
  })
  const answers = await Promise.all([
    launch("t/card/log.md", "log-ready", "card-ready"),
    launch("t/card/task.md", "card-ready", "log-ready"),
  ])
  for (const answer of answers) {
    assert.equal(answer.met, true)
    assert.equal(answer.result.ok, true, answer.result.stderr)
  }
  assert.notEqual(answers[0].indexes[0], answers[1].indexes[0])
  assert.equal(git(origin, ["show", "main:t/card/log.md"]), "new")
  assert.equal(git(origin, ["show", "main:t/card/task.md"]), "new card")
  assert.equal(git(origin, ["show", "main:other-0.md"]), "0")
  assert.equal(filesOn(origin), 32)
  assert.equal(git(lane, ["ls-files", "-s", "--", "other-0.md"]), staged)
})

const outsideLog = (root, ref) => git(root, ["ls-tree", "-r", ref]).split("\n").filter((line) => !line.endsWith("\tt/card/log.md"))

for (const [label, others, surviving, subdir] of [
  ["small HEAD", 10, 0, false],
  ["under half of HEAD", 30, 0, false],
  ["over 1000 surviving entries", 2030, 1000, false],
  ["subdirectory root", 30, 0, true],
]) {
  for (const publication of [false, true]) test(`${label}: a reconstructed index saves only the log ${publication ? "remotely" : "locally"}`, async (t) => {
    const { root, lane, origin } = await fixture(t, others)
    const checkout = publication ? lane : root
    const before = outsideLog(checkout, "HEAD")
    git(checkout, ["read-tree", "--empty"])
    if (surviving) git(checkout, ["add", "--", ...Array.from({ length: surviving }, (_, i) => `other-${i}.md`)])
    await fs.writeFile(path.join(checkout, "other-0.md"), "user's staged work\n")
    git(checkout, ["add", "other-0.md"])
    const staged = git(checkout, ["ls-files", "-s", "--", "other-0.md"])
    await deskWrites(checkout, "new\n")
    const cwd = subdir ? path.join(checkout, "t/card") : checkout
    assert.equal(commitWaitingLogs(cwd), "committed")
    assert.deepEqual(outsideLog(checkout, "HEAD"), before)
    assert.deepEqual(outsideLog(origin, "main"), before)
    assert.equal(git(checkout, ["show", "HEAD:t/card/log.md"]), "old\nnew")
    assert.equal(git(origin, ["show", "main:t/card/log.md"]), publication ? "old\nnew" : "old")
    assert.equal(git(checkout, ["ls-files", "-s", "--", "other-0.md"]), staged)
  })
}

for (const publication of [false, true]) test(`20 declared deletions in a 32-file HEAD preserve unrelated staged work ${publication ? "remotely" : "locally"}`, async (t) => {
  const { root, lane, origin } = await fixture(t)
  await fs.mkdir(path.join(root, "declared"))
  for (let i = 0; i < 20; i += 1) git(root, ["mv", `other-${i}.md`, `declared/other-${i}.md`])
  git(root, ["commit", "-qm", "folder"])
  git(root, ["push", "-q", "origin", "main"])
  git(lane, ["merge", "--ff-only", "origin/main"])
  const checkout = publication ? lane : root
  const outsideFolder = (where, ref) => git(where, ["ls-tree", "-r", ref]).split("\n").filter((line) => !line.includes("\tdeclared/"))
  const before = outsideFolder(checkout, "HEAD")
  await fs.writeFile(path.join(checkout, "other-20.md"), "user\n")
  git(checkout, ["add", "other-20.md"])
  const staged = git(checkout, ["ls-files", "-s", "--", "other-20.md"])
  await removeTree(path.join(checkout, "declared"))
  git(checkout, ["add", "-A", "--", "declared"])
  const result = commitPaths(checkout, ["declared"], "deliberate deletion", spawnSync)
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(checkout, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").length, 12)
  assert.equal(filesOn(origin), publication ? 12 : 32)
  assert.deepEqual(outsideFolder(checkout, "HEAD"), before)
  assert.deepEqual(outsideFolder(origin, "main"), before)
  assert.equal(git(checkout, ["show", "HEAD:other-20.md"]), "20")
  assert.equal(git(checkout, ["ls-files", "-s", "--", "other-20.md"]), staged)
})

for (const damaged of ["missing", "corrupt"]) test(`${damaged} real index cannot delete undeclared local or remote files`, async (t) => {
  const { root, lane, origin } = await fixture(t)
  for (const checkout of [root, lane]) {
    const before = outsideLog(checkout, "HEAD")
    const index = path.join(git(checkout, ["rev-parse", "--absolute-git-dir"]), "index")
    await deskWrites(checkout, "new\n")
    if (damaged === "missing") await fs.rm(index)
    else await fs.writeFile(index, "not an index")
    if (damaged === "corrupt") {
      assert.equal(commitPaths(checkout, ["t/card/log.md"], "log", spawnSync).ok, false)
      assert.equal(commitWaitingLogs(checkout), "commit_failed")
      assert.deepEqual(waitingLogs(checkout), ["t/card/log.md"])
      assert.equal(git(origin, ["show", "main:t/card/log.md"]), "old")
    } else {
      assert.equal(commitWaitingLogs(checkout), "committed")
      assert.equal(git(checkout, ["show", "HEAD:t/card/log.md"]), "old\nnew")
    }
    assert.deepEqual(outsideLog(checkout, "HEAD"), before)
    assert.deepEqual(outsideLog(origin, "main"), before)
  }
})

test("a lost private local index is held even when the captured deletion matches", async (t) => {
  const { root, origin } = await fixture(t)
  const before = git(root, ["rev-parse", "HEAD"])
  await fs.rm(path.join(root, "t/card/log.md"))
  git(root, ["add", "-A", "--", "t/card/log.md"])
  const staged = git(root, ["ls-files", "-s"])
  const clobbering = (command, args, options) => {
    if (args.includes("write-tree") && options?.env?.GIT_INDEX_FILE) rmSync(options.env.GIT_INDEX_FILE, { force: true })
    return spawnSync(command, args, options)
  }
  const result = commitIndexPaths(root, ["t/card/log.md"], indexEntries(root, ["t/card/log.md"], spawnSync), "delete log", clobbering)
  assert.equal(result.ok, false)
  assert.match(result.stderr, /changed what would be committed/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), before)
  assert.equal(git(origin, ["rev-parse", "main"]), before)
  assert.equal(git(root, ["ls-files", "-s"]), staged)
})

test("a build Git cannot compare with the remote is refused", async (t) => {
  const { lane, origin } = await fixture(t)
  const before = git(origin, ["rev-parse", "main"])
  await fs.writeFile(path.join(lane, "t/card/log.md"), "new\n")
  git(lane, ["add", "t/card/log.md"])
  const failing = (command, args, options) => (args.includes("diff-tree") ? { status: 1, stdout: "", stderr: "boom" } : spawnSync(command, args, options))
  const result = publishCardCommit({ root: lane, relPaths: ["t/card/log.md"], message: "log", defaultBranch: "main", spawnGit: failing })
  assert.equal(result.ok, false)
  assert.match(result.stderr, /diff-tree/u)
  assert.equal(git(origin, ["rev-parse", "main"]), before)
})

// Let Git write the config so a native Windows path's backslashes are escaped for it.
function writeHooksConfig(config, hooks, spawn = spawnSync) {
  const written = spawn("git", ["config", "--file", config, "core.hooksPath", hooks], { encoding: "utf8" })
  if (written.error || written.status !== 0) throw new Error(`git config failed: ${written.error?.message ?? written.stderr}`)
}

const shPath = (p) => p.replace(/\\/gu, "/")

// The race needs Git's `preparing` reference-transaction hook (Git 2.54+), so ask this Git whether it runs one rather than compare versions.
// A probe that cannot run at all throws: only a clean run without the hook means "unsupported". CI must have such a Git (see the test).
async function preparingHookSupported(base, lane, spawn = spawnSync) {
  const hooks = path.join(base, "probe-hooks")
  const flag = path.join(base, "probe-ran")
  await fs.mkdir(hooks)
  await fs.writeFile(path.join(hooks, "reference-transaction"), `#!/bin/sh\n[ "$1" = preparing ] && : > '${shPath(flag)}'\nexit 0\n`, { mode: 0o755 })
  const config = path.join(base, "probe.gitconfig")
  writeHooksConfig(config, hooks)
  const ran = spawn("git", ["-C", lane, "update-ref", "refs/desk-test/probe", "HEAD"], { env: { ...process.env, GIT_CONFIG_GLOBAL: config }, encoding: "utf8" })
  if (ran.error || ran.status !== 0) throw new Error(`hook probe failed: ${ran.error?.message ?? ran.stderr}`)
  try {
    await fs.access(flag)
    return true
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
}

test("the hook probe and its config writer handle Windows-style paths and an unsupported Git (#2080)", async (t) => {
  const { lane, base } = await fixture(t)
  const config = path.join(base, "win.gitconfig")
  writeHooksConfig(config, "D:\\deskstd-tmp\\fixture\\probe-hooks")
  assert.equal(git(base, ["config", "--file", config, "core.hooksPath"]), "D:\\deskstd-tmp\\fixture\\probe-hooks")
  assert.equal(shPath("D:\\a\\b"), "D:/a/b")
  const old = (command, args, options) => spawnSync(command, args, { ...options, env: { ...options.env, GIT_CONFIG_GLOBAL: path.join(base, "none") } })
  assert.equal(await preparingHookSupported(base, lane, old), false)
  await removeTree(path.join(base, "probe-hooks"))
  await assert.rejects(preparingHookSupported(base, lane, () => ({ status: 128, stderr: "fatal" })), /hook probe failed/u)
})

test("a publisher moving the shared tracking ref during the fetch does not fail this publication (#2080)", async (t) => {
  const probe = await fixture(t)
  if (!(await preparingHookSupported(probe.base, probe.lane))) {
    assert.ok(!process.env.CI, "CI needs a Git whose reference-transaction hook runs in the preparing state (2.54+)")
    t.skip("this Git has no preparing reference-transaction hook (needs 2.54+)")
    return
  }
  const { lane, origin, base } = await fixture(t)
  const seed = git(origin, ["rev-parse", "main"])
  const other = path.join(base, "other")
  git(base, ["clone", "-q", origin, other])
  git(other, ["config", "user.email", "test@example.com"])
  git(other, ["config", "user.name", "Test"])
  await fs.writeFile(path.join(other, "remote-only.md"), "remote\n")
  git(other, ["add", "."])
  git(other, ["commit", "-qm", "Remote moved"])
  git(other, ["push", "-q", "origin", "main"])
  const moved = git(origin, ["rev-parse", "main"])
  // Another publisher advances the shared tracking ref to a commit it already holds after this fetch read the ref's old value and before it
  // takes the ref's lock. Git runs the `preparing` hook in exactly that window, and only a global config reaches the fetch alone.
  git(lane, ["fetch", "-q", "--refmap=", "origin", "+refs/heads/main:refs/desk-test/published-elsewhere"])
  await fs.writeFile(path.join(other, "remote-later.md"), "later\n")
  git(other, ["add", "."])
  git(other, ["commit", "-qm", "Remote moved again"])
  git(other, ["push", "-q", "origin", "main"])
  const hooks = path.join(base, "hooks")
  await fs.mkdir(hooks)
  const flag = path.join(base, "hook-ran")
  await fs.writeFile(path.join(hooks, "reference-transaction"), `#!/bin/sh\n[ "$1" = preparing ] && [ ! -e '${shPath(flag)}' ] || exit 0\n: > '${shPath(flag)}'\nunset GIT_DIR\ngit -C '${shPath(lane)}' update-ref refs/remotes/origin/main ${moved}\n`, { mode: 0o755 })
  await fs.writeFile(path.join(lane, "t/card/log.md"), "new\n")
  git(lane, ["add", "t/card/log.md"])
  const config = path.join(base, "hook.gitconfig")
  writeHooksConfig(config, hooks)
  const racing = (command, args, options) => spawnSync(command, args, args.includes("fetch") ? { ...options, env: { ...options.env, GIT_CONFIG_GLOBAL: config } } : options)
  const result = publishCardCommit({ root: lane, relPaths: ["t/card/log.md"], message: "log", defaultBranch: "main", spawnGit: racing })
  await fs.access(path.join(base, "hook-ran"))
  assert.equal(result.ok, true, result.stderr)
  assert.equal(git(origin, ["show", "main:t/card/log.md"]), "new")
  assert.equal(git(origin, ["show", "main:remote-only.md"]), "remote")
  assert.equal(git(origin, ["show", "main:remote-later.md"]), "later")
  assert.notEqual(seed, moved)
})

// #3460: remote publication takes a card's own path literally and keeps an awkward-but-valid name whole. A card folder literally
// named `[ab]` must publish only itself, never its sibling `a`; a card or checkout folder whose name has a leading space (a name
// Windows and POSIX both allow) must reach its own path, not one `git rev-parse --show-prefix`'s `.trim()` would corrupt, nor a
// name the first-tab `splitEntry` would cut. Without `:(literal)` the ls-files read globbed `[ab]` onto `a`; with `.trim()` the
// leading space was eaten off the prefix.
test("#3460: publication is literal for [ab], keeps a leading-space card path, and does not trim the prefix", async (t) => {
  const { lane, origin } = await fixture(t)
  await fs.mkdir(path.join(lane, "[ab]"), { recursive: true })
  await fs.mkdir(path.join(lane, "a"), { recursive: true })
  await fs.mkdir(path.join(lane, " space"), { recursive: true })
  await fs.mkdir(path.join(lane, " sub", "card"), { recursive: true })
  await fs.writeFile(path.join(lane, "[ab]/task.md"), "bracket card\n")
  await fs.writeFile(path.join(lane, "a/task.md"), "sibling\n")
  await fs.writeFile(path.join(lane, " space/task.md"), "leading space card\n")
  await fs.writeFile(path.join(lane, " sub/card/task.md"), "card under a leading-space folder\n")
  git(lane, ["add", "-A"])

  // Publish only the bracket card: the glob sibling `a` must not come along.
  let before = git(origin, ["rev-parse", "main"])
  const bracket = publishCardCommit({ root: lane, relPaths: ["[ab]/task.md"], message: "publish [ab]", defaultBranch: "main", spawnGit: spawnSync })
  assert.equal(bracket.ok, true, JSON.stringify(bracket))
  const changedByBracket = git(origin, ["diff", "--name-only", before, "main"]).split("\n").filter(Boolean)
  assert.deepEqual(changedByBracket, ["[ab]/task.md"], `the bracket publish globbed onto a sibling: ${JSON.stringify(changedByBracket)}`)

  // A leading-space card publishes under its own path, untrimmed.
  const spaced = publishCardCommit({ root: lane, relPaths: [" space/task.md"], message: "publish space", defaultBranch: "main", spawnGit: spawnSync })
  assert.equal(spaced.ok, true, JSON.stringify(spaced))
  assert.equal(git(origin, ["show", "main: space/task.md"]), "leading space card", "the leading-space card was not published at its own path")

  // A checkout whose prefix has a leading space must not have it trimmed away (rev-parse --show-prefix).
  const prefixed = publishCardCommit({ root: path.join(lane, " sub"), relPaths: ["card/task.md"], message: "publish under space prefix", defaultBranch: "main", spawnGit: spawnSync })
  assert.equal(prefixed.ok, true, JSON.stringify(prefixed))
  assert.equal(git(origin, ["show", "main: sub/card/task.md"]), "card under a leading-space folder", "the leading-space prefix was trimmed, so the card published at the wrong path")
})
