// An untracked tool's answer about the saves, whatever else speaks (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commit, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, work, status, upstreamMoves, good, toolIn, BEHIND, bad, REFUSE_BAD } from "./_hook_refused.js"

test("an untracked tool decides about the saves whatever else the hook asks for, and in whatever order", async () => {
  const TOOL = "if [ -x .tools/check ]; then .tools/check || exit 1; fi"
  for (const body of [`${TOOL}\n${BEHIND}\nexit 0`, `${BEHIND}\n${TOOL}\nexit 0`]) {
    for (const accepts of [true, false]) {
      const { origin, desk, elsewhere } = await mkShared()
      await upstreamMoves(elsewhere, "notes/remote.md")
      await commit(desk, "tasks/mine.md", "mine\n", "mine")
      toolIn(desk, accepts ? "exit 0" : "exit 1")
      await hookOn(desk, body)
      await work(desk)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), accepts, body)
      if (!accepts) assert.equal(status(desk).reason, "hook_refused", body)
    }
  }
})

test("a remote that refuses what an untracked tool accepts is named, and tried again", async () => {
  for (const accepts of [true, false]) {
    const { origin, desk, elsewhere } = await mkShared()
    await upstreamMoves(elsewhere, "notes/remote.md")
    await commit(desk, "tasks/mine.md", "mine\n", "mine")
    toolIn(desk, accepts ? "exit 0" : "exit 1")
    const hook = await hookOn(desk, "exec .tools/check")
    const closed = path.join(origin, "hooks", "pre-receive")
    writeFileSync(closed, `#!/bin/sh
while read -r old new ref; do
  if [ -n "$(git rev-list --merges "$old..$new")" ]; then echo 'This branch must not contain merge commits.' >&2; exit 1; fi
done
echo 'closed for maintenance' >&2
exit 1
`, { mode: 0o755 })
    await work(desk)
    assert.equal(status(desk).reason, accepts ? "push_rejected" : "hook_refused")
    if (accepts) assert.equal(status(desk).hook_refusal, undefined)
    const runs = hook.runs()
    rmSync(closed)
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), accepts)
    if (!accepts) assert.equal(hook.runs(), runs)
  }
})

test("what a hook prints does not decide whether it is asked about the saves as they would land", async () => {
  for (const words of ["Connection timed out", "CONFLICT: diverged", "[rejected] x"]) {
    for (const [behind, save, lands] of [[true, good, true], [false, good, true], [false, bad, false]]) {
      const { origin, desk, elsewhere } = await mkShared()
      if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
      else writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
      await hookOn(desk, `echo '${words}' >&2\n${behind ? BEHIND : "! grep -q half-written notes/shared.md || exit 1"}\n${REFUSE_BAD}`)
      await save(desk)
      await work(desk)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), lands, words)
      if (!lands) assert.equal(status(desk).reason, "hook_refused", words)
    }
  }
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
