import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { commit, git, instantClock, mkShared, write } from "./_sync_delivery.js"
import { deskPushReceipt, heldBackWarning, readSyncStatus, runPushWorker, stillHeldBackAsync, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"

const env = process.env

async function mkBehind() {
  const { desk, elsewhere } = await mkShared()
  for (const name of ["changed.md", "edited.md"]) await write(elsewhere, name, "one\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "one"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["pull", "-q", "--ff-only"])
  for (const name of ["changed.md", "edited.md"]) await write(elsewhere, name, "two\n")
  await commit(elsewhere, "changed.md", "two\n", "two")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-q", "--amend", "--no-edit"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q"])
  return { desk }
}

test("#4384: status names a desk that can't catch up, how far behind it is, since when, and only the files still in the way", async () => {
  const { desk } = await mkBehind()
  for (const name of ["changed.md", "edited.md"]) await write(desk, name, "my draft\n")
  await runPushWorker({ root: desk, env, clock: instantClock, fileProblem: () => assert.fail("no filing") })
  const since = new Date(Date.now() - 3_601_000).toISOString()
  updateSyncStatus(desk, env, current => ({ checkout: { ...current.checkout, since } }))
  const look = async () => (await desk_status({ deskRoot: desk, env })).sync
  const both = await look()
  const named = `Desk ${path.basename(desk)} is 1 commit behind the last fetched origin/main.`
  assert.ok(both.checkout_warning.startsWith(named), both.checkout_warning)
  assert.ok(both.checkout_warning.includes(`since ${since}: changed.md, edited.md.`), both.checkout_warning)
  git(desk, ["checkout", "-q", "--", "changed.md"])
  const one = await look()
  assert.ok(one.checkout_warning.includes(`since ${since}: edited.md.`), one.checkout_warning)
  assert.deepEqual(one.checkout.paths, ["edited.md"])
  assert.equal(one.behind, 1)

  updateSyncStatus(desk, env, { blocked: true, reason: "conflict", paths: ["notes/shared.md"], unpushed: 1, blocked_count_source: git(desk, ["rev-parse", "HEAD"]).trim() })
  const blocked = await look()
  assert.deepEqual([blocked.blocked, blocked.checkout.paths, blocked.behind], [true, ["edited.md"], 1])
})

test("#4384: from the first refusal, session start, boot and a save name the desk, its lag, since when and the files", async () => {
  const { desk } = await mkBehind()
  await write(desk, "changed.md", "my draft\n")
  const start = await syncWorkspace({ root: desk, env, scheduleDelivery: () => null })
  const { since } = readSyncStatus({ root: desk, env }).checkout
  const published = deskPushReceipt({ root: desk, env, published: true }).desk_note
  await commit(desk, "mine.md", "saved\n", "a save")
  updateSyncStatus(desk, env, { blocked: true, reason: "unreachable", unpushed: 1 })
  const queued = deskPushReceipt({ root: desk, env, hasPendingLocal: true }).desk_note
  for (const said of [start.checkout_warning, heldBackWarning({ root: desk, env }), published, queued]) {
    assert.ok(said.includes(`Desk ${path.basename(desk)} is 1 commit behind the last fetched origin/main. Local changes have blocked updates since ${since}: changed.md.`), said)
    assert.doesNotMatch(said, /out of date/u)
  }
})

test("#4384: status and saves stop naming a file once it's settled, beside a push conflict too", async () => {
  const { desk } = await mkBehind()
  for (const name of ["changed.md", "edited.md"]) await write(desk, name, "my draft\n")
  await runPushWorker({ root: desk, env, clock: instantClock, fileProblem: () => assert.fail("no filing") })
  updateSyncStatus(desk, env, current => ({ checkout: { ...current.checkout, since: new Date(Date.now() - 3_601_000).toISOString() } }))
  const look = async left => {
    for (const conflict of [false, true]) {
      updateSyncStatus(desk, env, conflict
        ? { blocked: true, reason: "conflict", paths: ["notes/shared.md"], unpushed: 1, blocked_count_source: git(desk, ["rev-parse", "HEAD"]).trim() }
        : { blocked: false, reason: null, paths: null })
      const said = [JSON.stringify((await desk_status({ deskRoot: desk, env })).sync), deskPushReceipt({ root: desk, env, hasPendingLocal: true }).desk_note ?? ""]
      for (const words of said) for (const name of ["changed.md", "edited.md"]) assert.equal(words.includes(name), left.includes(name), words)
    }
  }
  await look(["changed.md", "edited.md"])
  await write(desk, "changed.md", "two\n")
  await look(["edited.md"])
  await write(desk, "edited.md", "one\n")
  await look([])
})

test("#4384: when Git can't say which files still hold updates back, all of them stay named", async () => {
  const { desk } = await mkBehind()
  const checkout = { state: "behind", reason: "local_changes", paths: ["changed.md"], since: new Date().toISOString() }
  updateSyncStatus(desk, env, { checkout })
  git(desk, ["config", "status.showUntrackedFiles", "not-a-choice"])
  assert.equal(spawnSync("git", ["-C", desk, "status", "--porcelain"]).status, 128)
  assert.match(heldBackWarning({ root: desk, env }), /: changed\.md\./u)
})

for (const [what, breaks] of [
  ["what is coming", desk => git(desk, ["branch", "--unset-upstream"])],
  ["what the file would be stored as", desk => fs.chmod(path.join(desk, "changed.md"), 0)],
]) test(`#4384: when Git can't say ${what}, a changed file stays named and a clean one doesn't`, async () => {
  const { desk } = await mkBehind()
  await write(desk, "changed.md", "my draft\n")
  await breaks(desk)
  const checkout = { state: "behind", reason: "local_changes", paths: ["changed.md", "edited.md"] }
  assert.deepEqual(await stillHeldBackAsync({ root: desk, checkout }), { ...checkout, paths: ["changed.md"] })
})

test("#4384: an untracked file upstream doesn't have stays named, and so does a name Git can't be asked about", async () => {
  const { desk } = await mkBehind()
  await write(desk, "own.md", "only here\n")
  const checkout = { state: "behind", reason: "local_changes", paths: ["own.md"] }
  assert.deepEqual(await stillHeldBackAsync({ root: desk, checkout }), checkout)
  updateSyncStatus(desk, env, { checkout: { ...checkout, paths: ["odd\0name.md"], since: new Date().toISOString() } })
  assert.match(heldBackWarning({ root: desk, env }), /odd.name\.md/su)
})

test("#4384: a failed push keeps when an index that can't be verified first blocked the desk", async () => {
  const { desk } = await mkBehind()
  const since = "2026-12-29T23:11:32.000Z"
  updateSyncStatus(desk, env, { checkout: { state: "behind", reason: "index_unverified", detail: "index.lock is still beside the checkout's index", since } })
  await commit(desk, "separate.md", "local\n", "unsent")
  const offline = (cmd, args, opts) => args.includes("fetch") ? { status: 128, stderr: "fatal: Could not read from remote repository.\n" } : spawnSync(cmd, args, opts)
  const worker = await runPushWorker({ root: desk, env, clock: instantClock, spawnGit: offline, retryDelaysMs: [], fileProblem: () => assert.fail("no filing") })
  assert.equal(worker.reason, "unreachable")
  const kept = readSyncStatus({ root: desk, env }).checkout
  assert.deepEqual([kept.reason, kept.since], ["index_unverified", since])
  for (const next of [{ reason: "git_timed_out", detail: "it was slow" }, { reason: "local_changes", paths: ["changed.md"] }]) {
    updateSyncStatus(desk, env, { checkout: { state: "behind", ...next } })
    assert.equal(readSyncStatus({ root: desk, env }).checkout.since, since)
  }
})

test("#4384: Windows clears matching ignored script bytes despite executable mode, but keeps a real draft named", async () => {
  const { desk, elsewhere } = await mkShared()
  for (const name of ["run.sh", "draft.sh"]) await write(elsewhere, name, "#!/bin/sh\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["update-index", "--chmod=+x", "run.sh"])
  git(elsewhere, ["commit", "-qm", "scripts"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  git(desk, ["config", "core.fileMode", "true"])
  await write(desk, ".git/info/exclude", "/run.sh\n/draft.sh\n")
  await write(desk, "run.sh", "#!/bin/sh\n")
  await fs.chmod(path.join(desk, "run.sh"), 0o644)
  await write(desk, "draft.sh", "#!/bin/sh\n# my draft\n")
  assert.match(git(desk, ["ls-tree", "origin/main", "--", "run.sh"]), /^100755 /u)
  assert.equal((await fs.stat(path.join(desk, "run.sh"))).mode & 0o100, 0)
  assert.equal(git(desk, ["status", "--porcelain", "--ignored", "--", "run.sh", "draft.sh"]), "!! draft.sh\n!! run.sh\n")
  const checkout = { state: "behind", reason: "local_changes", paths: ["run.sh", "draft.sh"] }
  const platform = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  try {
    assert.deepEqual(await stillHeldBackAsync({ root: desk, checkout }), { ...checkout, paths: ["draft.sh"] })
    assert.equal(await fs.readFile(path.join(desk, "draft.sh"), "utf8"), "#!/bin/sh\n# my draft\n")
    await write(desk, "draft.sh", "#!/bin/sh\n")
    assert.equal(await stillHeldBackAsync({ root: desk, checkout }), null)
  } finally {
    Object.defineProperty(process, "platform", platform)
  }
  assert.equal(await fs.readFile(path.join(desk, "run.sh"), "utf8"), "#!/bin/sh\n")
  assert.equal(git(desk, ["ls-files", "--", "run.sh", "draft.sh"]), "")
})

test("#4384: an ignored script that differs from the incoming one only in its permission stays named, beside a push conflict too", { skip: process.platform === "win32" }, async () => {
  const { desk, elsewhere } = await mkShared()
  for (const name of ["run.sh", "out/run.sh"]) await write(elsewhere, name, "#!/bin/sh\n")
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "scripts"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q"])
  await write(desk, ".git/info/exclude", "/run.sh\n/out/\n")
  for (const name of ["run.sh", "out/run.sh"]) {
    await write(desk, name, "#!/bin/sh\n")
    await fs.chmod(path.join(desk, name), 0o755)
  }
  await runPushWorker({ root: desk, env, clock: instantClock, fileProblem: () => assert.fail("no filing") })
  assert.deepEqual(readSyncStatus({ root: desk, env }).checkout.paths.toSorted(), ["out/run.sh", "run.sh"])
  updateSyncStatus(desk, env, current => ({ checkout: { ...current.checkout, since: new Date(Date.now() - 3_601_000).toISOString() } }))
  for (const conflict of [false, true]) {
    if (conflict) updateSyncStatus(desk, env, { blocked: true, reason: "conflict", paths: ["notes/shared.md"], unpushed: 1, blocked_count_source: git(desk, ["rev-parse", "HEAD"]).trim() })
    const { sync } = await desk_status({ deskRoot: desk, env })
    assert.deepEqual(sync.checkout.paths.toSorted(), ["out/run.sh", "run.sh"])
    assert.match(deskPushReceipt({ root: desk, env, hasPendingLocal: true }).desk_note, /(?:: |, )run\.sh/u)
  }
  git(desk, ["config", "--unset", "core.fileMode"])
  assert.equal(spawnSync("git", ["-C", desk, "config", "--type=bool", "core.fileMode"]).status, 1)
  const checkout = readSyncStatus({ root: desk, env }).checkout
  assert.deepEqual((await stillHeldBackAsync({ root: desk, checkout })).paths.toSorted(), ["out/run.sh", "run.sh"])
  assert.deepEqual((await desk_status({ deskRoot: desk, env })).sync.checkout.paths.toSorted(), ["out/run.sh", "run.sh"])
  await fs.chmod(path.join(desk, "run.sh"), 0o644)
  assert.deepEqual((await desk_status({ deskRoot: desk, env })).sync.checkout.paths, ["out/run.sh"])
})
