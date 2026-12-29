// What gets through beside a save the hook refuses (#4217).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commitFiles, mkCrewFixture } from "./_admission_isolation_helpers.js"
import { bare, git, logBacklog, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { hookOn, counting, work, status, upstreamMoves, GUARDED, namingHook } from "./_hook_refused.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

test("an earlier refusal does not stop a busy remote from being reached", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  const entries = logBacklog(desk, 20)
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  hook.write("exit 0")
  let moves = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) {
      const [sha] = args.at(-1).split(":")
      if (Number(git(desk, ["rev-list", "--count", "--no-merges", `${sha}`, "--not", "origin/main"])) > 4) {
        moves += 1
        git(elsewhere, ["pull", "-q", "--rebase", "origin", "main"])
        writeFileSync(path.join(elsewhere, "notes", "busy.md"), `${moves}\n`)
        git(elsewhere, ["add", "notes/busy.md"])
        git(elsewhere, ["commit", "-q", "-m", `busy ${moves}`])
        git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
      }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal((await work(desk, { spawnGit })).result, "ok")
  assert.ok(moves > 0)
  for (const subject of entries) assert.ok(subjectsOnOrigin(origin).includes(subject), subject)
})

test("one save the hook refuses does not hold back the earlier ones, even after a refusal", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  hook.write("read -r _ sha _\ngit show \"$sha:tasks/log.md\" | grep -q 'entry 18' && exit 1\nexit 0")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.ok(subjectsOnOrigin(origin).includes("entry 16"))
  assert.equal(subjectsOnOrigin(origin).includes("entry 18"), false)
})

test("when all the saves were tried together and the remote moved, Desk goes back to smaller batches", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  const hook = await hookOn(desk, "exit 1")
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    pushes += 1
    // The first batch is refused from both checkouts. The next push carries every save and loses to another machine's.
    if (pushes === 3) {
      hook.write("exit 0")
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "busy"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
    }
    const result = spawnSync(cmd, args, opts)
    if (pushes === 4) assert.ok(Number(git(desk, ["rev-list", "--count", args.at(-1).split(":")[0], "--not", "HEAD~20"])) < 20, "a smaller batch")
    return result
  }
  assert.equal((await work(desk, { spawnGit })).result, "ok")
  assert.ok(pushes > 3)
  assert.ok(subjectsOnOrigin(origin).includes("entry 20"))
})

test("a later save that repairs what the hook refuses in the first batch gets every save through", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  await hookOn(desk, "read -r _ sha _\ngit show \"$sha:tasks/log.md\" | grep -q 'entry 20' || exit 1")
  assert.equal(deliver({ root: desk }).state, "delivered")
  assert.ok(subjectsOnOrigin(origin).includes("entry 20"))
})

test("the remote's refusal is tried again, even after this machine's hook refused something in the same run", async () => {
  const fixture = await mkCrewFixture({ prPolicy: false })
  const { origin, desk } = fixture
  await commitFiles(desk, GUARDED, "good and refused")
  await hookOn(desk, namingHook("exit 0"))
  const closed = path.join(origin, "hooks", "pre-receive")
  mkdirSync(path.dirname(closed), { recursive: true })
  writeFileSync(closed, "#!/bin/sh\necho 'closed for maintenance' >&2\nexit 1\n", { mode: 0o755 })
  await work(desk)
  assert.equal(status(desk).blocked, true)
  rmSync(closed)
  await work(desk)
  assert.match(bare(origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- more/u)
  assert.equal(bare(origin, ["ls-tree", "-r", "--name-only", "main"]).includes("page.html"), false)
})

test("when another worker publishes everything midway, the rest is neither replayed nor pushed", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 12)
  const { seen, spawnGit: counted } = counting()
  let published = false
  const spawnGit = (cmd, args, opts) => {
    const result = counted(cmd, args, opts)
    if (!published && args.includes("cherry-pick")) {
      published = true
      git(elsewhere, ["fetch", "-q", desk, "main"])
      git(elsewhere, ["merge", "-q", "--no-edit", "FETCH_HEAD"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
      git(desk, ["fetch", "-q", "origin"])
    }
    return result
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(published, true)
  assert.equal(result.state, "nothing", JSON.stringify(result))
  assert.equal(seen.pushes, 0)
  assert.ok(seen.picks < 12, `${seen.picks} steps`)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]).trim().split("\n").length, 12)
})
