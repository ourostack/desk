// What the private repository takes from the checkout, and that it leaves the checkout alone (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync, chmodSync, symlinkSync, readFileSync, readdirSync } from "node:fs"
import * as path from "node:path"
import { commit, git, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, work, status, upstreamMoves, unsavedRemote, good, BEHIND, bad, gitRunsConfiguredHooks, put } from "./_hook_refused.js"
import { deliveryPaths } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

test("a hook that changes repositories inside the desk changes them in the checkout only", async () => {
  const seen = (dir) => [["stash", "list"], ["reflog"], ["log", "--format=%s"], ["status", "--porcelain"], ["fsck", "--no-progress"]].map((args) => git(dir, args))
  for (const [label, body] of [
    ["stashes", "git -C clone stash -q && git -C clone stash pop -q"],
    ["commits", "git -C clone commit -q --allow-empty -m by-the-hook"],
  ]) {
    const { desk, elsewhere } = await mkShared()
    await upstreamMoves(elsewhere, "notes/remote.md")
    await good(desk)
    git(desk, ["init", "-q", "-b", "main", "clone"])
    const clone = path.join(desk, "clone")
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"]]) git(clone, ["config", key, value])
    await commit(clone, "own.md", "own\n", "own")
    writeFileSync(path.join(clone, "own.md"), "being written\n")
    const hook = await hookOn(desk, `${body}\nexit 1`)
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused", label)
    assert.ok(hook.runs() > 1, label)
    // What one run in the checkout leaves, and nothing from the runs in the copy. `fsck` fails when a log names an object that isn't there.
    const [stash, reflog, log, state] = seen(clone)
    assert.equal(stash, "", label)
    assert.equal(reflog.split("\n").filter((line) => /by-the-hook/u.test(line)).length, label === "commits" ? 1 : 0, label)
    assert.equal(log.split("\n").filter((line) => line === "by-the-hook").length, label === "commits" ? 1 : 0, label)
    assert.match(state, /own\.md/u, label)
  }
})

test("a branch named like Git's own folders keeps its log when a hook moves it", async () => {
  for (const name of ["lfs/topic", "objects/topic"]) {
    const { desk, elsewhere } = await mkShared()
    await upstreamMoves(elsewhere, "notes/remote.md")
    await good(desk)
    git(desk, ["branch", name])
    const lines = () => readFileSync(path.join(desk, ".git", "logs", "refs", "heads", name), "utf8").trim().split("\n").length
    const before = lines()
    const hook = await hookOn(desk, `git branch -f ${name} HEAD~1\ngit branch -f ${name} HEAD\nexit 1`)
    await work(desk)
    assert.ok(hook.runs() > 1)
    assert.equal(lines(), before + 2, name)
  }
})

test("a file that can't be named twice, or an absolute link, still finds the saves around it", { skip: process.platform === "win32" }, async () => {
  const tool = "#!/bin/sh\ncd \"$(dirname \"$0\")/../..\" && [ -f notes/remote.md ] && ! grep -q BAD tasks/mine.md\n"
  for (const [label, prepare] of [
    ["an absolute link", (desk) => { put(desk, "kept/bin/check", tool); mkdirSync(path.join(desk, "vendor")); symlinkSync(path.join(desk, "kept", "bin"), path.join(desk, "vendor", "bin")) }],
    ...(process.platform === "darwin" ? [["a locked file", (desk) => { put(desk, "vendor/bin/check", tool); spawnSync("chflags", ["uchg", path.join(desk, "vendor", "bin", "check")]) }]] : []),
  ]) {
    for (const save of [good, bad]) {
      const { origin, desk, elsewhere } = await mkShared()
      await unsavedRemote(desk, elsewhere, "notes/remote.md")
      prepare(desk)
      await hookOn(desk, "[ -x vendor/bin/check ] || exit 0\nexec \"$(cd vendor/bin && pwd -P)/check\"")
      await save(desk)
      try { await work(desk) } finally { spawnSync("chflags", ["nouchg", path.join(desk, "vendor", "bin", "check")]) }
      assert.equal(subjectsOnOrigin(origin).includes("mine"), save === good, label)
      assert.deepEqual(readdirSync(path.dirname(deliveryPaths({ root: desk, env: process.env }).tree)).filter((name) => name.endsWith(".deliver")), [], label)
    }
  }
})

test("an item in the Git folder that nobody can read does not hold good saves", { skip: process.platform === "win32" }, async () => {
  for (const make of [(at) => writeFileSync(at, "x"), (at) => mkdirSync(at)]) {
    const { origin, desk, elsewhere } = await mkShared()
    await unsavedRemote(desk, elsewhere, "notes/remote.md")
    await hookOn(desk, BEHIND)
    await good(desk)
    const at = path.join(desk, ".git", "locked")
    make(at)
    chmodSync(at, 0o000)
    try { await work(desk) } finally { chmodSync(at, 0o700) }
    assert.ok(subjectsOnOrigin(origin).includes("mine"))
  }
})

test("a folder a hook locks in the copy doesn't stop the save that landed from being recorded", { skip: process.platform === "win32" }, async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await unsavedRemote(desk, elsewhere, "notes/remote.md")
  await good(desk)
  await hookOn(desk, `${BEHIND}\nmkdir -p out/deep && touch out/deep/log && chmod 000 out/deep`)
  assert.equal((await work(desk)).result, "ok")
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("wherever the hook is kept, accepted saves land from behind and ambiguous refusals stay local", async () => {
  const places = {
    "the repository's own folder": (desk) => path.join(desk, ".git", "hooks"),
    "an ignored folder": (desk) => { git(desk, ["config", "core.hooksPath", ".husky/_"]); return path.join(desk, ".husky", "_") },
    "a folder elsewhere": (desk) => { git(desk, ["config", "core.hooksPath", `${desk}-hooks`]); return `${desk}-hooks` },
    "a tracked folder": (desk) => { git(desk, ["config", "core.hooksPath", ".githooks"]); return path.join(desk, ".githooks") },
    ...(gitRunsConfiguredHooks() ? { "Git's own settings": null } : {}),
  }
  for (const [place, folder] of Object.entries(places)) {
    for (const [body, lands] of [["exit 0", true], ["[ -f notes/remote.md ] || exit 1\nexit 0", false], ["exit 1", false]]) {
      const { origin, desk, elsewhere } = await mkShared()
      const script = `#!/bin/sh\n${body}\n`
      if (folder === null) {
        writeFileSync(`${desk}-hook.sh`, script, { mode: 0o755 })
        git(desk, ["config", "hook.mine.event", "pre-push"])
        git(desk, ["config", "hook.mine.command", `sh '${`${desk}-hook.sh`.replaceAll("\\", "/")}'`])
      } else {
        const dir = folder(desk)
        mkdirSync(dir, { recursive: true })
        if (place === "an ignored folder") writeFileSync(path.join(dir, ".gitignore"), "*\n")
        writeFileSync(path.join(dir, "pre-push"), script, { mode: 0o755 })
        if (place === "a tracked folder") { git(desk, ["add", ".githooks"]); git(desk, ["commit", "-q", "--no-verify", "-m", "hook"]) }
      }
      await upstreamMoves(elsewhere, "notes/remote.md")
      await commit(desk, "tasks/mine.md", "mine\n", "mine")
      await work(desk)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), lands, `${place}: ${body}`)
      if (!lands) assert.equal(status(desk).reason, "hook_refused", place)
    }
  }
})

test("a folder beside the hook holds nothing back, and a refusal is still remembered", async () => {
  const { desk } = await mkShared()
  const hook = await hookOn(desk, "exit 1")
  mkdirSync(path.join(desk, ".git", "hooks", "pre-push.d"))
  await good(desk)
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(hook.runs(), runs)
})

test("a hook that takes itself away while it refuses holds nothing back", async () => {
  const { origin, desk } = await mkShared()
  await hookOn(desk, "rm -f .git/hooks/pre-push\nexit 1")
  await good(desk)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a hooks folder that is missing or isn't a folder holds nothing back", async () => {
  for (const make of [() => {}, (place) => writeFileSync(place, "not a folder\n")]) {
    const { origin, desk } = await mkShared()
    git(desk, ["config", "core.hooksPath", `${desk}-hooks`])
    make(`${desk}-hooks`)
    await commit(desk, "tasks/mine.md", "mine\n", "mine")
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"))
  }
})
