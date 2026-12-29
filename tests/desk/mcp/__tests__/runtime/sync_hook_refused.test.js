// #4217: a pre-push hook on this machine can refuse Desk's saves. Desk says so, keeps the saves and the refusal, and tries again only
// when something the refusal depended on has changed.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, instantClock, logBacklog, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { SECRET, hookOn, REFUSE, counting, work, status, show, upstreamMoves, good } from "./_hook_refused.js"
import { deskPushReceipt, runPushWorker, runSyncPushCli } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

test("twenty refused saves are tried by one worker, then left alone until the remote, the saves or the hook change", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  const entries = logBacklog(desk, 20)
  const hook = await hookOn(desk, REFUSE)

  const first = counting()
  assert.equal((await work(desk, { spawnGit: first.spawnGit })).reason, "hook_refused")
  const refused = status(desk)
  assert.equal(refused.reason, "hook_refused")
  assert.equal(JSON.stringify(refused).includes(SECRET), false, "what the hook printed is not kept")
  const runs = hook.runs()

  for (let round = 0; round < 2; round += 1) {
    const later = counting()
    assert.equal((await work(desk, { spawnGit: later.spawnGit })).reason, "hook_refused")
    assert.deepEqual(later.seen, { picks: 0, pushes: 0 })
  }
  assert.equal(hook.runs(), runs)
  assert.equal(undeliveredCommits({ root: desk }).length, 20)
  assert.deepEqual(status(desk).hook_refusal, refused.hook_refusal)
  assert.equal(status(desk).at, refused.at, "a look that pushed nothing does not make the refusal newer")

  await upstreamMoves(elsewhere, "notes/again.md")
  await work(desk)
  assert.ok(hook.runs() > runs, "a changed remote is tried")
  const afterTip = hook.runs()

  await commit(desk, "tasks/one-more.md", "more\n", "one more")
  await work(desk)
  assert.ok(hook.runs() > afterTip, "a new save is tried")
  assert.equal(status(desk).blocked, true)

  hook.write("exit 0")
  assert.equal((await work(desk)).result, "ok")
  assert.equal(status(desk).blocked, false)
  assert.equal(status(desk).hook_refusal, undefined)
  for (const subject of [...entries, "one more"]) assert.ok(subjectsOnOrigin(origin).includes(subject), subject)
})

test("saves that need no replay are refused once too, until an edit nobody saved changes", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const hook = await hookOn(desk, "grep -q repaired notes/shared.md || exit 1\nexit 0")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)

  writeFileSync(path.join(desk, "notes", "shared.md"), "repaired\n")
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a refusal is not remembered when Desk could not show the hook the saves as they would land", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  await hookOn(desk, "[ -f notes/remote.md ] || exit 1\nexit 0")
  const spawnGit = (cmd, args, opts) => args.includes("config") && args.includes("core.fsmonitor")
    ? { status: 128, stdout: "", stderr: "fatal: No space left on device\n" }
    : spawnSync(cmd, args, opts)
  await work(desk, { spawnGit })
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a repair made while the hook runs is tried, and a file the hook writes each time is not a repair", async () => {
  for (const [label, repair, refuses] of [
    ["the edit", "git checkout -q -- notes/shared.md", "grep -q half-written notes/shared.md || exit 0"],
    ["the hook", "printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/next && chmod +x .git/hooks/next && mv .git/hooks/next .git/hooks/pre-push", ":"],
  ]) {
    const { origin, desk } = await mkShared()
    await commit(desk, "tasks/mine.md", "mine\n", "mine")
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, `${refuses}\n${repair}\nexit 1`)
    await work(desk)
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
  }
  const { desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const hook = await hookOn(desk, "echo looked >> hook.log\nexit 1")
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)
  writeFileSync(path.join(desk, "notes", "shared.md"), "another edit\n")
  await work(desk)
  assert.ok(hook.runs() > runs)
})

test("a refusal is recorded whatever state the unsaved edits are in", async () => {
  for (const [label, edit] of [
    ["folder is now a file", (desk) => { removeTreeSync(path.join(desk, "tasks", "sub")); writeFileSync(path.join(desk, "tasks", "sub"), "file\n") }],
    ["file is now a folder", (desk) => { rmSync(path.join(desk, "notes", "shared.md")); mkdirSync(path.join(desk, "notes", "shared.md")); writeFileSync(path.join(desk, "notes", "shared.md", "in.md"), "in\n") }],
    ["renamed", (desk) => git(desk, ["mv", "notes/shared.md", "notes/moved.md"])],
  ]) {
    for (const make of [mkShared, mkDiverged]) {
      const { desk } = await make()
      await commit(desk, "tasks/sub/a.md", "a\n", "a")
      edit(desk)
      const hook = await hookOn(desk, "exit 1")
      await work(desk)
      assert.equal(status(desk).reason, "hook_refused", label)
      const runs = hook.runs()
      await work(desk)
      assert.equal(hook.runs(), runs, label)
      assert.match(JSON.stringify(deskPushReceipt({ root: desk, schedulePush: () => "pending", note: "Pushing." })), /--show-refusal/u, label)
    }
  }
})

test("a refusal is remembered when the next step of the same run fails", async () => {
  const { origin, desk } = await mkDiverged()
  const hook = await hookOn(desk, "exit 1")
  let refused = false
  const spawnGit = (cmd, args, opts) => {
    if (refused && args.includes("fetch")) return { status: 128, stdout: "", stderr: "fatal: unable to access 'x': Could not resolve host: x\n" }
    if (args.includes("push")) refused = true
    return spawnSync(cmd, args, opts)
  }
  await work(desk, { spawnGit })
  assert.equal(status(desk).reason, "unreachable")
  const runs = hook.runs()
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(hook.runs(), runs)
  assert.equal(subjectsOnOrigin(origin).includes("desk: local change"), false)
})

test("a sync somebody runs by hand tries a refused push again, and a background one does not", async () => {
  const { desk } = await mkDiverged()
  const hook = await hookOn(desk, `test -f '${path.join(desk, "allowed")}' || exit 1`)
  await work(desk)
  const runs = hook.runs()
  const said = []
  const io = { stdout: { write: (text) => said.push(text) }, stderr: { write: (text) => said.push(text) } }
  const runWorker = (options) => runPushWorker({ ...options, clock: instantClock, fileProblem: () => {} })
  await runSyncPushCli({ argv: ["--root", desk, "--debounce-ms", "0"], env: process.env, runWorker, io })
  assert.equal(hook.runs(), runs)
  assert.match(said.join(""), /pre-push hook refused it/u)
  assert.match(said.join(""), /--show-refusal/u)

  writeFileSync(path.join(desk, "allowed"), "")
  await runSyncPushCli({ argv: ["--root", desk], env: process.env, runWorker, io })
  assert.ok(hook.runs() > runs)
  assert.equal(status(desk).blocked, false)
})

test("a refusal outlives an attempt that never reached the remote", async () => {
  const { origin, desk } = await mkDiverged()
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  const { hook_refusal: kept } = status(desk)
  const runs = hook.runs()
  git(desk, ["remote", "set-url", "origin", `${origin}-gone`])
  await work(desk)
  assert.notEqual(status(desk).reason, "hook_refused")
  git(desk, ["remote", "set-url", "origin", origin])
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.deepEqual(status(desk).hook_refusal, kept)
  assert.equal(hook.runs(), runs)
})

test("putting back a file the hook changes each time is a repair, and a newly named log each time is not", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const allowed = path.join(await mkTempRoot("desk-allowed-"), "allowed")
  const hook = await hookOn(desk, `echo looked >> notes/shared.md\n[ -f '${allowed}' ] || exit 1`)
  await work(desk)
  await work(desk)
  const settled = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), settled)
  writeFileSync(allowed, "")
  git(desk, ["checkout", "-q", "--", "notes/shared.md"])
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))

  const logs = await mkShared()
  await commit(logs.desk, "tasks/mine.md", "mine\n", "mine")
  const logging = await hookOn(logs.desk, "echo looked > log-$$.txt\nexit 1")
  await work(logs.desk)
  await work(logs.desk)
  const runs = logging.runs()
  await work(logs.desk)
  assert.equal(logging.runs(), runs)
})

test("a repair to an untracked file the hook also writes is tried", async () => {
  const { origin, desk } = await mkShared()
  await good(desk)
  writeFileSync(path.join(desk, "report.txt"), "BROKEN\n")
  const hook = await hookOn(desk, "echo looked >> report.txt\n! grep -q BROKEN report.txt")
  await work(desk)
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)
  writeFileSync(path.join(desk, "report.txt"), "fine\n")
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a hook that leaves a file with a new name on each run is asked twice, then left alone until somebody adds one", async () => {
  const { desk } = await mkShared()
  await good(desk)
  const hook = await hookOn(desk, "mktemp ./log.XXXXXXXX > /dev/null\nexit 1")
  await work(desk)
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)
  writeFileSync(path.join(desk, "mine.txt"), "mine\n")
  await work(desk)
  assert.ok(hook.runs() > runs)
})
