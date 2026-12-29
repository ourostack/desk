// Whose files have a say when Desk asks a refusing hook about the saves as they would land (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, symlinkSync } from "node:fs"
import * as path from "node:path"
import { commit, git, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, work, status, show, toolIn, upstreamMoves, bad, good, REFUSE_BAD } from "./_hook_refused.js"

test("a save the hook refused is not published from a copy where the hook, or what it needs, is missing", async () => {
  // The helper is in no commit, so a clean copy of the saves does not have it.
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  mkdirSync(path.join(desk, ".tools"))
  writeFileSync(path.join(desk, ".tools", "check"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await hookOn(desk, "[ -x .tools/check ] || exit 0\nexec .tools/check")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)

  for (const make of [mkShared, mkDiverged]) {
    const own = await make()
    await commit(own.desk, "tasks/theirs.md", "theirs\n", "theirs")
    const hooks = path.join(own.desk, ".husky", "_")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, ".gitignore"), "*\n")
    writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    chmodSync(path.join(hooks, "pre-push"), 0o755)
    git(own.desk, ["config", "core.hooksPath", ".husky/_"])
    await work(own.desk)
    assert.equal(status(own.desk).reason, "hook_refused", make.name)
    assert.equal(subjectsOnOrigin(own.origin).includes("theirs"), false, make.name)
  }
})

test("a save is held when the hook refused it with a tool the clean copy lacks, and says so (#4247)", async () => {
  for (const [label, ignored] of [["untracked", false], ["ignored", true]]) {
    const { origin, desk } = await mkDiverged()
    if (ignored) writeFileSync(path.join(desk, ".git", "info", "exclude"), ".tools\n")
    mkdirSync(path.join(desk, ".tools"))
    writeFileSync(path.join(desk, ".tools", "check"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const hook = await hookOn(desk, "[ -x .tools/check ] || exit 0\nexec .tools/check")
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused", label)
    assert.equal(subjectsOnOrigin(origin).includes("desk: local change"), false, label)
    assert.match(await show(desk), /refused these saves[^]*depends on one of those files/u, label)
    const runs = hook.runs()
    await work(desk)
    assert.equal(hook.runs(), runs, label)
    writeFileSync(path.join(desk, ".tools", "check"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    assert.equal((await work(desk, { retryRefused: true })).result, "ok", label)
    assert.ok(subjectsOnOrigin(origin).includes("desk: local change"), label)
  }
})

test("an unsaved edit of any kind to a tracked file does not hold back saves that are fine without it", async () => {
  const kinds = {
    changed: [(desk) => writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n"), "grep -q half-written notes/shared.md && exit 1\nexit 0"],
    deleted: [(desk) => rmSync(path.join(desk, "notes", "shared.md")), "[ -e notes/shared.md ] || exit 1\nexit 0"],
    ...(process.platform === "win32" ? {} : {
      linked: [(desk) => { rmSync(path.join(desk, "notes", "shared.md")); symlinkSync("gone.md", path.join(desk, "notes", "shared.md")) }, "[ -L notes/shared.md ] && exit 1\nexit 0"],
    }),
  }
  const both = (desk) => {
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    git(desk, ["add", "notes/shared.md"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "more\n")
  }
  const undone = (desk) => { both(desk); git(desk, ["restore", "--source=HEAD", "--worktree", "notes/shared.md"]) }
  kinds["both staged and not"] = [both, "git diff --cached | grep -q half-written && exit 1\nexit 0"]
  kinds["staged, then put back"] = [undone, "git diff --cached --quiet || exit 1\nexit 0"]
  for (const [kind, [edit, body]] of Object.entries(kinds)) {
    for (const make of [mkShared, mkDiverged]) {
      for (const tool of make === mkDiverged && kind.includes("staged") ? ["none", "refuses"] : ["none"]) {
        const label = `${kind}, ${make.name}, tool ${tool}`
        const { origin, desk } = await make()
        await commit(desk, "tasks/whole.md", "whole\n", "whole")
        if (tool !== "none") toolIn(desk, "exit 1")
        edit(desk)
        const state = () => [git(desk, ["status", "--porcelain"]), git(desk, ["diff", "--cached"]), git(desk, ["diff"])]
        const before = state()
        await hookOn(desk, `if [ -x .tools/check ]; then .tools/check || exit 1; fi\n${body}`)
        await work(desk)
        assert.equal(subjectsOnOrigin(origin).includes("whole"), tool === "none", label)
        if (tool === "none") assert.deepEqual(state(), before, label)
        else assert.equal(status(desk).reason, "hook_refused", label)
      }
    }
  }
})

// It could as well be a tool the hook needs, and Desk can't tell which, so the saves stay and the person is told what decided it.
test("a new file no commit holds that upsets the hook keeps the saves here, and Desk says such a file decided it", async () => {
  for (const [label, stage] of [["untracked", () => {}], ["staged", (desk) => git(desk, ["add", "new.md"])]]) {
    const { origin, desk } = await mkShared()
    await commit(desk, "tasks/whole.md", "whole\n", "whole")
    writeFileSync(path.join(desk, "new.md"), "half-written\n")
    stage(desk)
    await hookOn(desk, "[ ! -e new.md ]")
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused", label)
    assert.equal(subjectsOnOrigin(origin).includes("whole"), false, label)
    assert.match(await show(desk), /no commit holds, untracked or only staged/u, label)
    git(desk, ["rm", "-q", "--cached", "--ignore-unmatch", "new.md"])
    rmSync(path.join(desk, "new.md"))
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("whole"), label)
  }
})

test("a save stays here when Desk can't rebuild the checkout the hook refused it in, or can't reach the remote to ask", async () => {
  for (const [label, stop, reason] of [
    ["unlisted files", () => (args) => args.includes("ls-files") && args.includes("--directory"), "hook_refused"],
    ["no Git folder", () => (args) => args.includes("--path-format=absolute") && args.at(-1) === "--absolute-git-dir", "hook_refused"],
    ["a copy that is the desk itself", () => (args, desk) => args.includes("--path-format=absolute") && args.at(-1) === "--show-toplevel" && { status: 0, stdout: `${desk}\n`, stderr: "" }, "hook_refused"],
    ["the checkout's own files", () => (args) => args.includes("checkout-index") && args.includes("--all"), "hook_refused"],
    ["unlisted edits", () => (args) => args.includes("diff") && args.includes("--ignore-submodules") && !args.includes("--diff-filter=A"), "hook_refused"],
    ["every second copy", () => { let copies = 0; return (args) => args.includes("config") && args.includes("core.fsmonitor") && ++copies % 2 === 0 }, "hook_refused"],
    ["every third copy", () => { let copies = 0; return (args) => args.includes("config") && args.includes("core.fsmonitor") && ++copies % 3 === 0 }, "hook_refused"],
    ["remote gone", () => { let pushes = 0; return (args) => args.includes("push") && ++pushes > 1 }, "unreachable"],
  ]) {
    const { origin, desk } = await mkDiverged()
    const stops = stop()
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, "grep -q half-written notes/shared.md && exit 1\nexit 0")
    const spawnGit = (cmd, args, opts) => {
      const stopped = stops(args, desk)
      if (typeof stopped === "object") return stopped
      return stopped ? { status: 128, stdout: "", stderr: "fatal: unable to access 'x': Could not resolve host: x\n" } : spawnSync(cmd, args, opts)
    }
    await work(desk, { spawnGit })
    assert.equal(status(desk).reason, reason, label)
    assert.equal(subjectsOnOrigin(origin).includes("desk: local change"), false, label)
    await work(desk, { retryRefused: true })
    assert.ok(subjectsOnOrigin(origin).includes("desk: local change"), label)
  }
})

test("an edit to a file Git was told not to look at does not hold back saves that are fine without it", async () => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"]) for (const behind of [true, false]) for (const save of [good, bad]) {
    const { origin, desk, elsewhere } = await mkShared()
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    git(desk, ["update-index", flag, "notes/shared.md"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, `! grep -q half-written notes/shared.md && ${REFUSE_BAD}`)
    await save(desk)
    await work(desk)
    const which = `${flag}, ${behind ? "behind" : "not behind"}, ${save.name}`
    assert.equal(subjectsOnOrigin(origin).includes("mine"), save === good, which)
    assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "half-written\n", which)
    assert.match(git(desk, ["ls-files", "-v", "notes/shared.md"]), flag === "--skip-worktree" ? /^S/u : /^h/u, which)
  }
})
