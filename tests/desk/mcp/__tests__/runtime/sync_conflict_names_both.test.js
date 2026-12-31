import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { bare, commit, git, instantClock, intercept, mkShared, write } from "./_sync_delivery.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { deskPushNote, readSyncStatus, runPushWorker, runSyncPushCli, stillHeldBackAsync } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { recentOldCopies } from "../../../../../plugins/desk/mcp/src/runtime/checkout-words.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"

const env = process.env
const script = "tools/run.sh"
const version = n => `#!/bin/sh\necho v${n}\n`
const sync = root => runPushWorker({ root, env, clock: instantClock, fileProblem: () => assert.fail("not a Desk defect") })
// The same sync through the command an agent runs, for what it prints.
async function syncCommand(root) {
  const said = []
  const sink = { write: text => said.push(text) }
  await runSyncPushCli({ argv: ["--root", root], env, io: { stdout: sink, stderr: sink }, runWorker: () => sync(root) })
  return said.join("")
}
const notes = async root => compactStatus({ status: "ok", state: "ready", ...await desk_status({ deskRoot: root, env }) }).notes.join("\n")

// Both machines hold v0 then v1. The remote then moves on to v2, v3 and v4.
async function movedOn() {
  const shared = await mkShared()
  const { desk, elsewhere } = shared
  await commit(elsewhere, script, version(0), "v0")
  await commit(elsewhere, script, version(1), "v1")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["pull", "-q", "--ff-only"])
  for (const n of [2, 3, 4]) await commit(elsewhere, script, version(n), `v${n}`)
  git(elsewhere, ["push", "-q", "origin", "main"])
  return shared
}

test("#3908: a conflict and an uncommitted file in the way are both named, and the wait keeps its start once the conflict is settled", async () => {
  const { origin, desk, elsewhere } = await movedOn()
  await commit(elsewhere, "notes/shared.md", "from elsewhere\n", "notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, script, version("local"), "local edit")
  await write(desk, "notes/shared.md", "another session is mid-edit\n")
  git(desk, ["add", "--", "notes/shared.md"])

  const printed = await syncCommand(desk)
  const first = readSyncStatus({ root: desk, env })
  assert.equal(first.reason, "conflict")
  assert.deepEqual(first.paths, [script])
  assert.equal(first.checkout.reason, "local_changes")
  assert.deepEqual(first.checkout.paths, ["notes/shared.md"])
  const said = /uncommitted changes to notes\/shared\.md are also in the way/u
  assert.match(printed, said)
  assert.match(printed, /workspace publication blocked: a conflict Desk could not resolve on its own \(1 local commit\(s\) remain unpushed\) Blocking: tools\/run\.sh;/u)
  const compare = /git diff HEAD '@\{upstream\}' -- (['"]):\(top,literal\)tools\/run\.sh\1/u
  assert.match(printed, compare)
  assert.match(await notes(desk), said)
  assert.match(deskPushNote({ root: desk, env, note: "Saved." }).desk_note, said)

  git(desk, ["reset", "-q", "--soft", "HEAD~1"])
  git(desk, ["checkout", "-q", "HEAD", "--", script])
  assert.match(await syncCommand(desk), /checkout is still behind: .* uncommitted changes to notes\/shared\.md/u)
  assert.match(compactStatus({ status: "ok", state: "ready", ...await desk_status({ deskRoot: desk, env }) }).sync, /behind origin; uncommitted changes to notes\/shared\.md kept this checkout from updating/u)
  await write(desk, "notes/shared.md", "settled since\n")
  git(desk, ["reset", "-q", "--hard", "HEAD"])
  assert.equal(compactStatus({ status: "ok", state: "ready", ...await desk_status({ deskRoot: desk, env }) }).sync, "4 commit(s) behind origin", "a file settled since the last sync is not blamed")
  assert.deepEqual(await stillHeldBackAsync({ root: path.join(desk, "missing"), checkout: first.checkout }), first.checkout, "a failed read settles nothing (#4384)")
  assert.equal(await stillHeldBackAsync({ root: desk, checkout: null }), null)
  await write(desk, "notes/shared.md", "another session is mid-edit\n")
  git(desk, ["add", "--", "notes/shared.md"])
  const second = readSyncStatus({ root: desk, env })
  assert.deepEqual(second.checkout.paths, ["notes/shared.md"])
  assert.equal(second.checkout.since, first.checkout.since)
  assert.equal(await fs.readFile(path.join(desk, "notes/shared.md"), "utf8"), "another session is mid-edit\n")
  assert.equal(git(desk, ["diff", "--cached", "--name-only"]).trim(), "notes/shared.md")
  assert.equal(bare(origin, ["show", `main:${script}`]), version(4))
})

test("#4284: status names an ignored file that keeps the checkout from updating", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "cache/clash.md", "incoming\n", "incoming")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  await write(desk, ".git/info/exclude", "/cache/\n")
  await write(desk, "cache/clash.md", "personal\n")
  assert.match(await syncCommand(desk), /uncommitted changes to cache\/clash\.md/u)
  assert.match(compactStatus({ status: "ok", state: "ready", ...await desk_status({ deskRoot: desk, env }) }).sync, /cache\/clash\.md kept this checkout from updating/u)
  assert.equal(await fs.readFile(path.join(desk, "cache/clash.md"), "utf8"), "personal\n")
})

test("#3908: a new session whose own pull is stopped by an uncommitted file has it named in compact status", async () => {
  const { desk, elsewhere } = await movedOn()
  git(desk, ["pull", "-q", "--ff-only"])
  const card = "ops/harbor/task.md"
  await commit(elsewhere, card, "from the peer\n", "card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await write(desk, card, "staged\n")
  git(desk, ["add", "--", card])
  await write(desk, card, "still typing\n")
  await commit(desk, script, version("local"), "local edit")
  await commit(elsewhere, script, version("peer"), "peer edit")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await syncCommand(desk)
  assert.equal(readSyncStatus({ root: desk, env }).reason, "conflict")

  await commit(elsewhere, script, version("local"), "peer takes the local edit")
  git(elsewhere, ["push", "-q", "origin", "main"])
  for (const look of ["settled", "again"]) {
    await syncCommand(desk)
    // Each new session pulls as it starts, which records the failure the sync above had cleared.
    assert.equal((await syncWorkspace({ root: desk, env, scheduleDelivery: () => "skipped" })).cause, "local_changes")
    const status = compactStatus({ status: "ok", state: "ready", ...await desk_status({ deskRoot: desk, env }) })
    assert.equal(status.state, "degraded", look)
    assert.equal(status.sync, `last pull failed (local_changes): not known to be in sync; uncommitted changes to ${card} kept this checkout from updating`, look)
    assert.match(status.fix, /^Review local edits/u, "a retry alone can't get past the file")
    const crew = compactStatus({ status: "ok", state: "ready", sync: { last_pull: readSyncStatus({ root: desk, env }).last_pull } })
    assert.match(crew.fix, /^Review local edits/u, "a Crew checkout doesn't record which file it was")
  }
  assert.equal(git(desk, ["show", `:${card}`]), "staged\n")
  assert.equal(await fs.readFile(path.join(desk, card), "utf8"), "still typing\n")
})

test("#3908: a save holding an old copy of a file is settled with the remote's version, and the save's own copy is named", async () => {
  const { origin, desk } = await movedOn()
  await commit(desk, script, version(3), "old copy")
  const saved = git(desk, ["rev-parse", "HEAD"]).trim()

  const settled = new RegExp(`Desk keeps the remote's newer one: tools/run\\.sh \\(the save's own copy: git show ${saved.slice(0, 12)}:tools/run\\.sh`, "u")
  assert.match(await syncCommand(desk), settled)
  assert.doesNotMatch(await syncCommand(desk), settled, "the next sync has nothing new to say")
  assert.equal(bare(origin, ["show", `main:${script}`]), version(4))
  assert.equal(await fs.readFile(path.join(desk, script), "utf8"), version(4))
  assert.match(await notes(desk), settled)
  assert.equal(git(desk, ["show", `${saved}:${script}`]), version(3))
})

test("#3908: a deliberate revert, a revert after an old copy, a new edit and unreadable history all stay conflicts", async () => {
  for (const [name, saves, deliveredCount] of [["revert", [0], 0], ["old copy, then revert", [3, 1], 1], ["old copy, then back to an older one", [3, 2], 1], ["new edit", ["new"], 0]]) {
    const { origin, desk } = await movedOn()
    for (const n of saves) await commit(desk, script, version(n), `local v${n}`)
    const outcome = deliver({ root: desk })
    assert.deepEqual(outcome.skipped.map(skip => skip.paths), [[script]], name)
    assert.equal(outcome.delivered.length, deliveredCount, name)
    assert.equal(bare(origin, ["show", `main:${script}`]), version(4), name)
  }
  const { desk } = await movedOn()
  await commit(desk, script, version(3), "old copy")
  const unreadable = intercept(args => args.includes("log") && args.includes("--raw"), () => ({ status: 128, stdout: "", stderr: "fatal: unreadable\n" }))
  assert.deepEqual(deliver({ root: desk, spawnGit: unreadable }).skipped.map(skip => skip.paths), [[script]])
})

test("#3908: going back to a version this desk published itself stays a conflict while its checkout is held back", async () => {
  for (const between of ["published", "only here"]) {
    const { origin, desk, elsewhere } = await movedOn()
    // An uncommitted file the remote also changed keeps the checkout behind, so published saves reach main as merges.
    await commit(elsewhere, "notes/shared.md", "from elsewhere\n", "notes")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await write(desk, "notes/shared.md", "another session is mid-edit\n")
    const other = "tools/mine.sh"
    const remote = async text => {
      git(elsewhere, ["pull", "-q", "--ff-only"])
      await commit(elsewhere, other, text, "elsewhere")
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    await commit(desk, other, version("n"), "n")
    await sync(desk)
    if (between === "only here") await remote(version("x"))
    await commit(desk, other, version("n2"), "n2")
    await sync(desk)
    if (between === "published") await remote(version("x"))
    await commit(desk, other, version("n"), "back to n")
    await sync(desk)
    const status = readSyncStatus({ root: desk, env })
    assert.equal(status.reason, "conflict", between)
    assert.deepEqual(status.paths, [other], between)
    assert.equal(status.old_copies, undefined, between)
    assert.equal(bare(origin, ["show", `main:${other}`]), version("x"), between)
  }
})

test("#3908: a settled old copy is named even when another save in the same sync conflicts", async () => {
  const { desk } = await movedOn()
  await commit(desk, script, version(3), "old copy")
  await commit(desk, script, version("new"), "new edit")
  const printed = await syncCommand(desk)
  assert.equal(readSyncStatus({ root: desk, env }).reason, "conflict")
  assert.match(printed, /Desk keeps the remote's newer one: tools\/run\.sh/u)
})

test("#3908: only a file the remote changed too is named as in the way, and an unreadable list names none", async () => {
  const { desk, elsewhere } = await movedOn()
  await write(desk, script, version("local"))
  await commit(desk, "notes/mine.txt", "mine\n", "notes only here")
  git(desk, ["add", "--", script])
  git(desk, ["commit", "-q", "--amend", "--no-edit"])
  await write(desk, "notes/mine.txt", "mine, being edited\n")
  const held = { state: "behind", reason: "skipped_commits" }
  assert.deepEqual(deliver({ root: desk }).checkout, held)

  await commit(elsewhere, "notes/shared.md", "from elsewhere\n", "notes")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await write(desk, "notes/shared.md", "another session is mid-edit\n")
  assert.deepEqual(deliver({ root: desk }).checkout, { state: "behind", reason: "local_changes", paths: ["notes/shared.md"] })
  // Delivery makes other reads with these options, so fail only the two that say what is in the way.
  const incoming = args => args.includes("diff") && args.some(arg => arg.includes("..."))
  const uncommitted = args => args.includes("ls-files") && args.includes("--modified")
  for (const unread of [incoming, uncommitted]) {
    const failing = intercept(unread, () => ({ status: 128, stdout: "", stderr: "fatal: unreadable\n" }))
    assert.deepEqual(deliver({ root: desk, spawnGit: failing }).checkout, held, unread.name)
  }
})

test("#3908: beside a conflict, a file in the way of an incoming folder is named, and so is one in a folder an incoming file replaces", async () => {
  for (const [mine, theirs] of [["guides", "guides/a.md"], ["guides/draft.md", "guides"]]) {
    const { desk, elsewhere } = await movedOn()
    await commit(elsewhere, theirs, "from elsewhere\n", "guides")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await commit(desk, script, version("local"), "local edit")
    await write(desk, mine, "another session is mid-edit\n")
    git(desk, ["add", "--", mine])
    assert.deepEqual(deliver({ root: desk }).checkout, { state: "behind", reason: "local_changes", paths: [mine] }, mine)
  }
})

test("#3908: a settled old copy is mentioned for a day", () => {
  const now = Date.parse("2026-12-28T12:00:00Z")
  const at = hours => new Date(now - hours * 3_600_000).toISOString()
  const recorded = [{ path: "gone.sh", commit: "a", at: at(25) }, { path: "kept.sh", commit: "b", at: at(23) }]
  assert.deepEqual(recentOldCopies(recorded, [{ path: "kept.sh", commit: "b" }, { path: "new.sh", commit: "c" }], now).map(item => item.path), ["kept.sh", "new.sh"])
})
