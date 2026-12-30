// The private repository in which Desk asks a refusing hook again (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, counting, work, status, upstreamMoves, unsavedRemote, BEHIND, bad, good, REFUSE_BAD, put } from "./_hook_refused.js"
import { deliveryPaths } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

test("a hook finds every kind of untracked file where the checkout has it, and Desk removes none of them", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "clash.md")
  if (process.platform !== "win32") {
    symlinkSync("notes", path.join(elsewhere, "linked"))
    git(elsewhere, ["add", "linked"])
    git(elsewhere, ["commit", "-q", "-m", "a link"])
    git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
  }
  await unsavedRemote(desk, elsewhere, "mixed/remote.md")
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const put = (name, text) => { mkdirSync(path.dirname(path.join(desk, name)), { recursive: true }); writeFileSync(path.join(desk, name), text) }
  writeFileSync(path.join(desk, ".git", "info", "exclude"), "node_modules/\nclash.md\n")
  put("node_modules/one/two/deep.js", "deep\n")
  put("mixed/mine.txt", "beside\n")
  put("mixed/sub/inner.txt", "inner\n")
  put("tasks/loose.txt", "loose\n")
  put("clash.md", "my own\n")
  put(".own/.gitignore", "*\n")
  const files = ["node_modules/one/two/deep.js", "mixed/mine.txt", "mixed/sub/inner.txt", "tasks/loose.txt", ".own/.gitignore"]
  if (process.platform !== "win32") {
    rmSync(path.join(desk, "linked"))
    git(desk, ["rm", "-q", "--cached", "--", "linked"])
    put("linked/tracked.txt", "tracked\n")
    git(desk, ["add", "linked/tracked.txt"])
    put("linked/below.txt", "below\n")
    files.push("linked/below.txt")
    writeFileSync(`${desk}-outside.txt`, "outside\n")
    symlinkSync(path.join("..", `${path.basename(desk)}-outside.txt`), path.join(desk, "shortcut.txt"))
    symlinkSync(path.join("node_modules", "one"), path.join(desk, "shortcut"))
    symlinkSync("gone", path.join(desk, "dangling"))
  }
  const before = files.map((name) => readFileSync(path.join(desk, name), "utf8"))
  const seen = path.join(await mkTempRoot("desk-hook-saw-"), "saw")
  await hookOn(desk, `[ -f mixed/remote.md ] || exit 1
{ cat node_modules/one/two/deep.js mixed/mine.txt mixed/sub/inner.txt tasks/loose.txt clash.md
${process.platform === "win32" ? "" : "cat shortcut.txt shortcut/two/deep.js; [ -e notes/below.txt ] && echo escaped"}
git status --porcelain | grep -e node_modules -e .own
} > '${seen.replaceAll("\\", "/")}'
exit 0`)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
  assert.equal(readFileSync(seen, "utf8"), `deep\nbeside\ninner\nloose\nelsewhere\n${process.platform === "win32" ? "" : "outside\ndeep\n"}`)
  assert.deepEqual(files.map((name) => readFileSync(path.join(desk, name), "utf8")), before)
})

test("a copy an ended worker left behind is removed without the files it linked to", async () => {
  const { desk } = await mkDiverged()
  const kept = path.join(await mkTempRoot("desk-kept-"), "tools")
  mkdirSync(kept)
  writeFileSync(path.join(kept, "check"), "kept\n")
  const ended = spawnSync(process.execPath, ["-e", ""]).pid
  const { tree } = deliveryPaths({ root: desk, env: process.env, pid: ended })
  mkdirSync(path.join(tree, "sub"), { recursive: true })
  symlinkSync(kept, path.join(tree, "sub", "tools"), "junction")
  await work(desk)
  assert.equal(existsSync(tree), false)
  assert.equal(readFileSync(path.join(kept, "check"), "utf8"), "kept\n")
})

test("a hook that depends on the branch, the upstream or the Git folder still holds the save it refused", async () => {
  const TOOL = `#!/bin/sh\n${REFUSE_BAD}\n`
  const tool = (name) => `[ -x ${name} ] || exit 0\nexec ${name}`
  for (const [label, body, prepare] of [
    ["a staged tool", tool(".tools/check"), (desk) => { put(desk, ".tools/check", TOOL); git(desk, ["add", ".tools/check"]) }],
    ["a tool Git was told of", tool(".tools/check"), (desk) => { put(desk, ".tools/check", TOOL); git(desk, ["add", "-N", ".tools/check"]) }],
    ["a tool in the Git folder", tool(".git/tools/check"), (desk) => put(desk, ".git/tools/check", TOOL)],
    ["the branch", `[ "$(git symbolic-ref --short -q HEAD)" = main ] || exit 0\n${REFUSE_BAD}`],
    ["the upstream", `[ -n "$(git diff --name-only '@{u}...HEAD')" ] || exit 0\n${REFUSE_BAD}`],
    ["settings for one branch", REFUSE_BAD, (desk) => {
      renameSync(path.join(desk, ".git", "hooks"), path.join(desk, ".git", "own-hooks"))
      writeFileSync(path.join(desk, ".git", "for-main"), "[core]\n\thooksPath = .git/own-hooks\n")
      git(desk, ["config", "includeIf.onbranch:main.path", "for-main"])
    }],
    ["a submodule", tool("sub/check"), async (desk) => {
      const from = await mkTempRoot("desk-submodule-")
      git(from, ["init", "-q", "-b", "main"])
      git(from, ["config", "user.email", "test@example.com"])
      git(from, ["config", "user.name", "Test"])
      await commit(from, "check", TOOL, "tool")
      chmodSync(path.join(from, "check"), 0o755)
      git(from, ["commit", "-q", "--allow-empty", "-am", "it runs"])
      git(desk, ["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", from, "sub"])
      git(desk, ["commit", "-q", "-m", "a submodule"])
      chmodSync(path.join(desk, "sub", "check"), 0o755)
    }],
  ]) {
    for (const behind of [true, false]) {
      const { origin, desk, elsewhere } = await mkShared()
      if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
      await hookOn(desk, body)
      await prepare?.(desk)
      await bad(desk)
      await work(desk)
      const which = `${label}, ${behind ? "behind" : "not behind"}`
      assert.equal(status(desk).reason, "hook_refused", which)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), false, which)
      const again = counting()
      await work(desk, { spawnGit: again.spawnGit })
      assert.equal(again.seen.pushes, 0, which)
    }
  }
})

test("a desk whose settings name its own folder is copied, never written to", async () => {
  for (const where of ["--local", "--worktree"]) {
    const { origin, desk, elsewhere } = await mkShared()
    await unsavedRemote(desk, elsewhere, "notes/remote.md")
    await hookOn(desk, BEHIND)
    git(desk, ["config", "extensions.worktreeConfig", "true"])
    git(desk, ["config", where, "core.worktree", desk])
    await good(desk)
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), where)
    assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "half-written\n", where)
  }
})

test("a file Desk can't read or name twice neither holds good saves nor hides a tool", { skip: process.platform === "win32" }, async () => {
  for (const [label, prepare] of [
    ["an unreadable folder", (desk) => { put(desk, "locked/in.txt", "in\n"); chmodSync(path.join(desk, "locked"), 0o000) }],
    ["a looping link", (desk) => symlinkSync("loop", path.join(desk, "loop"))],
    ["a pipe", (desk) => spawnSync("mkfifo", [path.join(desk, "pipe")])],
  ]) {
    const { origin, desk, elsewhere } = await mkShared()
    await unsavedRemote(desk, elsewhere, "notes/remote.md")
    await hookOn(desk, BEHIND)
    await good(desk)
    prepare(desk)
    try { await work(desk) } finally { if (existsSync(path.join(desk, "locked"))) chmodSync(path.join(desk, "locked"), 0o755) }
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
  }
  const { origin, desk } = await mkShared()
  await bad(desk)
  put(desk, "locked/check", `#!/bin/sh\n${REFUSE_BAD}\n`)
  chmodSync(path.join(desk, "locked"), 0o311)
  await hookOn(desk, "[ -x locked/check ] || exit 0\nexec sh -c '! grep -q BAD tasks/mine.md'")
  try { await work(desk) } finally { chmodSync(path.join(desk, "locked"), 0o755) }
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)
})

test("a tool that looks for the repository around itself finds the saves as they would land", async () => {
  const tool = `const path = require("node:path"), fs = require("node:fs"), top = path.join(__dirname, "../..")
const read = (name) => { try { return fs.readFileSync(path.join(top, name), "utf8") } catch { return "" } }
process.exit(read("notes/shared.md").includes("half-written") || read("tasks/mine.md").includes("BAD") || !read(process.argv[2]) ? 1 : 0)\n`
  for (const [behind, save, lands] of [[true, good, true], [false, good, true], [true, bad, false]]) {
    const { origin, desk, elsewhere } = await mkShared()
    if (behind) await unsavedRemote(desk, elsewhere, "notes/remote.md")
    else writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    put(desk, "node_modules/chk/index.js", tool)
    writeFileSync(path.join(desk, ".git", "info", "exclude"), "node_modules/\n")
    await hookOn(desk, `[ -f node_modules/chk/index.js ] || exit 0\nexec node node_modules/chk ${behind ? "notes/remote.md" : "notes/shared.md"}`)
    await save(desk)
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), lands)
  }
})

test("asking the hook again leaves the person's stash, branches and staged edits alone", async () => {
  for (const behind of [true, false]) {
    const { desk, elsewhere } = await mkShared()
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    await good(desk)
    writeFileSync(path.join(desk, "notes", "shared.md"), "older\n")
    git(desk, ["stash", "-q"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "being written\n")
    const seen = () => [["stash", "list"], ["status", "--porcelain"], ["for-each-ref", "refs/heads"]].map((args) => git(desk, args))
    const before = seen()
    await hookOn(desk, "git stash -q --keep-index\ngit stash pop -q\ngit branch -f made-by-the-hook\ngit branch -D made-by-the-hook\nexit 1")
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused")
    assert.deepEqual(seen(), before)
    assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "being written\n")
  }
})
