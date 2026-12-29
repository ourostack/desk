import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { mine, other, heldFile, statusOf, pushCli, git, write, save, publishedCrew } from "./_crew_sync_fixtures.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

// The remote takes the push, but this machine never hears back.
const loseReply = (root, env, reply) => runPushWorker({ root, env, retryDelaysMs: [], debounceMs: 0, fileProblem: () => assert.fail("do not file"),
  spawnGit(cmd, args, opts) {
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("push")) return result
    assert.equal(result.status, 0)
    return { status: null, signal: "SIGTERM", stdout: "", stderr: "", ...reply }
  } })

for (const stop of ["after acceptance", "with a lost response", "before sending"]) test(`a direct Crew replay can restart ${stop} without restoring an older card (#3287 R3c)`, async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  const before = save(peer, mine, "Reviewed\nPeer edit\n")
  git(peer, "push", "-q")
  write(root, heldFile, "Someone staged this")
  git(root, "add", heldFile)
  write(root, heldFile, "Someone edited this")
  const first = local(mine, "Reviewed\nMy edit\n")
  let prepared
  let sent
  const stopWorker = () => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    prepared = readSyncStatus({ root, env }).crew_delivery
    sent = args.at(-1).split(":")[0]
    if (stop !== "before sending") assert.equal(spawnSync(cmd, args, opts).status, 0)
    if (stop === "with a lost response") return { status: null, signal: "SIGTERM", stdout: "", stderr: "connection lost" }
    throw new Error("worker interrupted")
  } })
  if (stop === "with a lost response") assert.equal(stopWorker().state, "failed")
  else assert.throws(stopWorker, /worker interrupted/u)
  assert.equal(git(root, "rev-parse", "HEAD"), first)
  if (stop !== "before sending") {
    assert.equal(remote("rev-parse", "main"), sent)
    const combined = remote("show", `main:${mine}`)
    assert.match(combined, /Peer edit/u)
    assert.match(combined, /My edit/u)
    git(peer, "pull", "--ff-only", "-q")
    save(peer, mine, "Newer than both edits")
    git(peer, "push", "-q")
  } else {
    assert.equal(remote("rev-parse", "main"), before)
    save(peer, "elsewhere.md", "Changed before restart")
    git(peer, "push", "-q")
    git(root, "fetch", "-q")
    const unreadable = (cmd, args, opts) => args.includes("merge-base") && args.includes(sent)
      ? { status: 128, stdout: "", stderr: "history unreadable" } : spawnSync(cmd, args, opts)
    assert.equal(catchUpBehind({ root, env, spawnGit: unreadable }).reason, "publication_unverified")
  }
  const next = local(other, "Later save")
  const picks = []
  const resumed = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "behind", JSON.stringify(resumed))
  if (stop !== "before sending") {
    assert.equal(remote("show", `main:${mine}`), "Newer than both edits")
    assert.deepEqual(picks, [next])
  } else {
    assert.match(remote("show", `main:${mine}`), /My edit/u)
    assert.match(remote("show", `main:${mine}`), /Peer edit/u)
    assert.equal(remote("show", "main:elsewhere.md"), "Changed before restart")
  }
  assert.equal(prepared?.candidate?.head, sent)
  assert.deepEqual(prepared.candidate.commits, [first])
  assert.equal(remote("show", `main:${other}`), "Later save")
  assert.equal(git(root, "rev-parse", "HEAD"), next)
  assert.equal(git(root, "show", `:${heldFile}`), "Someone staged this")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Someone edited this")
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
  write(root, heldFile, `Original ${heldFile}`)
  git(root, "add", heldFile)
  assert.equal((await work()).result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a worker verifies a direct push with a lost reply and desk_status never reuses its count for the next reservation (#3287 R3c R7d)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew()
  write(root, heldFile, "Draft")
  save(peer, mine, "Peer")
  git(peer, "push", "-q")
  local(mine, "Local")
  let accepted
  const interrupted = deliver({ root, env, spawnGit(cmd, args, opts) {
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("push")) return result
    assert.equal(result.status, 0)
    accepted = remote("rev-parse", "main")
    return { ...result, error: { code: "ETIMEDOUT" } }
  } })
  assert.equal(interrupted.state, "failed")
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.merge, undefined)
  git(peer, "pull", "--ff-only", "-q")
  const later = save(peer, mine, "Newest teammate edit")
  git(peer, "push", "-q")
  const resumed = await work((cmd, args, opts) => {
    assert.ok(!args.includes("push") && !args.includes("cherry-pick"))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "behind")
  assert.equal(remote("rev-parse", "main"), later)
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.merge, accepted)
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
  assert.equal((await statusOf(root, env)).unpushed, 0)
  const { crew_delivery, checkout } = readSyncStatus({ root, env })
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, candidate: { ...crew_delivery.candidate, head: later } } })
  assert.equal((await statusOf(root, env)).unpushed, null)
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, candidate: { ...crew_delivery.candidate, merge: later } } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal((await statusOf(root, env)).unpushed, null)
  updateSyncStatus(root, env, { crew_delivery })

  const next = local(other, "New save")
  assert.equal((await statusOf(root, env)).unpushed ?? null, null)
  assert.throws(() => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("push")) throw new Error("Stopped after reservation")
    return spawnSync(cmd, args, opts)
  } }), /Stopped after reservation/u)
  assert.equal(readSyncStatus({ root, env }).crew_delivery.head, next)
  assert.equal(remote("ls-tree", "main", other), "")
  const reserved = await statusOf(root, env)
  assert.equal(reserved.unpushed, null, JSON.stringify(reserved))
  assert.equal((await work()).result, "behind")
  assert.equal(remote("show", `main:${other}`), "New save")
  assert.equal(remote("show", `main:${mine}`), "Newest teammate edit")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Draft")
  assert.equal((await statusOf(root, env)).unpushed, 0)
  // A stale checkout or the interval before a partial push records its block
  // cannot vouch for this candidate's count either.
  for (const previous of [checkout, { state: "behind", reason: "skipped_commits" }]) {
    updateSyncStatus(root, env, { checkout: previous })
    assert.equal((await statusOf(root, env)).unpushed, null)
  }
})

for (const [name, why, reply] of [
  ["times out", "deadline", { error: { code: "ETIMEDOUT" } }],
  ["loses its connection", "unreachable", { status: 128, signal: null, stderr: "Connection reset by peer" }],
])
  test(`the first sync that finds everything published clears the block from a push that ${name} (#4087)`, async () => {
    const { root, env, local, remote } = await publishedCrew()
    local(mine, "First")
    local(other, "Second")
    const lost = await loseReply(root, env, reply)
    assert.deepEqual([lost.result, lost.reason], ["blocked", why])
    assert.equal(readSyncStatus({ root, env }).blocked, true)
    const published = remote("rev-parse", "main")
    const noPush = (cmd, args, opts) => {
      assert.ok(!args.includes("push"))
      return spawnSync(cmd, args, opts)
    }
    const next = await pushCli(root, env, { spawnGit: noPush })
    assert.equal(next.code, 0, next.output)
    assert.match(next.output, /earlier block cleared/u)
    const { blocked, reason, unpushed, error } = readSyncStatus({ root, env })
    assert.deepEqual({ blocked, reason, unpushed, error }, { blocked: false, reason: null, unpushed: 0, error: null })
    const shown = await statusOf(root, env)
    assert.deepEqual([shown.blocked, shown.ahead, shown.behind], [false, 0, 0])
    assert.equal(git(root, "rev-parse", "HEAD"), published)
    const again = await pushCli(root, env, { spawnGit: noPush })
    assert.equal(again.code, 0, again.output)
    assert.match(again.output, /nothing to push/u)
    assert.equal(git(root, "rev-parse", "HEAD"), published)
    assert.equal(remote("rev-parse", "main"), published)
  })

for (const [name, patch, reason, during] of [
  ["another worker recorded during the sync", { error: "another worker's push", at: "2026-01-01T00:00:00.000Z", unpushed: 2 }, "deadline", true],
  ["with a quarantine", { quarantine: { paths: ["held"] } }, "publication_unverified"],
  ["with only part delivered", { partial_delivery: true }, "publication_unverified"],
]) test(`finding a lost push published keeps a block ${name} (#4087)`, async () => {
  const { root, env, work, local, remote } = await publishedCrew()
  local(other, "Saved")
  await loseReply(root, env, { error: { code: "ETIMEDOUT" } })
  const saved = git(root, "rev-parse", "HEAD")
  if (!during) updateSyncStatus(root, env, patch)
  const result = await work((cmd, args, opts) => {
    const done = spawnSync(cmd, args, opts)
    if (during && args.includes("desk: follow published Crew cards")) updateSyncStatus(root, env, patch)
    return done
  })
  assert.equal(result.result, "blocked", JSON.stringify(result))
  assert.equal(result.reason, reason)
  const { blocked, ...status } = readSyncStatus({ root, env })
  assert.equal(blocked, true)
  for (const [key, value] of Object.entries(patch)) assert.deepEqual(status[key], value)
  assert.equal(git(root, "rev-parse", "HEAD"), during ? remote("rev-parse", "main") : saved)
})

test("an uncertain direct send stays pinned until a fresh fetch checks it (#3287 R3c)", async () => {
  const { root, env, work, local, remote } = await publishedCrew()
  const head = local(other, "Waiting")
  const before = remote("rev-parse", "main")
  const blocked = await runPushWorker({ root, env, retryDelaysMs: [], debounceMs: 0, fileProblem: () => assert.fail("do not file"),
    spawnGit: (cmd, args, opts) => args.includes("push")
      ? { status: null, stdout: "", stderr: "lost reply", signal: "SIGTERM" } : spawnSync(cmd, args, opts) })
  assert.equal(blocked.result, "blocked")
  assert.equal(blocked.unpushed, null)
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal(blocked.recover, undefined)
  const candidate = readSyncStatus({ root, env }).crew_delivery.candidate
  assert.deepEqual(candidate.commits, [head])
  assert.equal(candidate.merge, undefined)
  assert.equal(git(root, "for-each-ref", "--format=%(objectname)", "refs/desk/crew-replays"), candidate.head)
  assert.equal(remote("rev-parse", "main"), before)
  const premature = await pushCli(root, env, { recover: `${head}:${before}` })
  assert.equal(premature.code, 1, premature.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  local("later.md", "Queued after interruption")
  const attempts = []
  const resumed = await work((cmd, args, opts) => {
    if (args.includes("push")) attempts.push(readSyncStatus({ root, env }).crew_delivery.candidate)
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "ok")
  assert.deepEqual(attempts[0], candidate, "the original send may still be in flight")
  assert.equal(attempts.length, 2)
  assert.equal(remote("show", `main:${other}`), "Waiting")
  assert.equal(remote("show", "main:later.md"), "Queued after interruption")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("#3908: an old copy settled in a send whose reply was lost is still named once a later sync confirms it", async () => {
  const { root, env, peer, work, remote } = await publishedCrew()
  for (const text of ["Second", "Third", "Fourth"]) save(peer, mine, text)
  git(peer, "push", "-q")
  // One save with an old copy and a new edit. A Crew save holding only an old copy stays a conflict.
  write(root, mine, "Third")
  write(root, other, "Waiting")
  git(root, "add", mine, other)
  git(root, "commit", "-qm", "Save both cards")
  const saved = git(root, "rev-parse", "HEAD")
  recordToolCommit(root, env, saved)
  const lost = await runPushWorker({ root, env, retryDelaysMs: [], debounceMs: 0, fileProblem: () => assert.fail("do not file"), spawnGit(cmd, args, opts) {
    const sent = spawnSync(cmd, args, opts)
    return args.includes("push") ? { status: null, stdout: "", stderr: "lost reply", signal: "SIGTERM" } : sent
  } })
  assert.equal(lost.result, "blocked")
  await work()
  assert.equal(readSyncStatus({ root, env }).checkout.state, "caught_up")
  assert.deepEqual(readSyncStatus({ root, env }).old_copies.map(({ path, commit }) => ({ path, commit })), [{ path: mine, commit: saved }])
  assert.equal(remote("show", `main:${mine}`), "Fourth")
  assert.equal(remote("show", `main:${other}`), "Waiting")
})

test("a stale direct retry keeps the other worker's pin, and a missing pin stops the next retry (#3287)", async () => {
  const { root, env, local, remote } = await publishedCrew()
  const head = local(other, "Waiting")
  assert.throws(() => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("push")) throw new Error("Interrupted")
    return spawnSync(cmd, args, opts)
  } }), /Interrupted/u)
  const { crew_delivery } = readSyncStatus({ root, env })
  const { candidate } = crew_delivery
  const winner = { ...crew_delivery, attempt: "another worker" }
  const retry = () => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("merge-base") && args.includes(candidate.head)) updateSyncStatus(root, env, { crew_delivery: winner })
    assert.ok(!args.includes("push"))
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(retry().reason, "publication_unverified")
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, winner)
  const pin = git(root, "for-each-ref", "--format=%(refname)", "refs/desk/crew-replays")
  assert.match(pin, /^refs\/desk\/crew-replays\/[a-f0-9]+$/u)
  git(root, "update-ref", "-d", pin, candidate.head)
  assert.equal(retry().reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("ls-tree", "main", other), "")
})

test("a newer partial publication prevents a stale direct reservation and push (#3287 R3c)", async () => {
  const { root, env, work, local, remote } = await publishedCrew()
  const before = remote("rev-parse", "main")
  local(other, "Waiting")
  const winner = { blocked: true, reason: "admission_blocked", unpushed: 3, partial_delivery: true, quarantine: { paths: ["held"] } }
  const result = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) updateSyncStatus(root, env, winner)
    return spawnSync(cmd, args, opts)
  })
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(result.reason, winner.reason)
  assert.equal(result.unpushed, 3)
  assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  assert.deepEqual(readSyncStatus({ root, env }).quarantine, winner.quarantine)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a changed branch can already contain part of an unsent direct batch (#3287 R3c)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew()
  const first = local(other, "Manual")
  const pending = local("later.md", "Waiting")
  assert.throws(() => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("push")) throw new Error("before push")
    return spawnSync(cmd, args, opts)
  } }), /before push/u)
  const { crew_delivery } = readSyncStatus({ root, env })
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, head: first } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  updateSyncStatus(root, env, { crew_delivery })
  write(peer, other, "Manual")
  git(peer, "add", other)
  git(peer, "commit", "-qm", "Publish the first change by hand")
  save(peer, other, "Updated by teammate")
  git(peer, "push", "-q")
  const picks = []
  const resumed = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "ok")
  assert.deepEqual(picks, [pending])
  assert.equal(remote("show", `main:${other}`), "Updated by teammate")
  assert.equal(remote("show", "main:later.md"), "Waiting")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a lost direct push race rechecks the latest branch before retrying (#3287 R3c)", async () => {
  const { root, peer, local, work, remote } = await publishedCrew()
  local(other, "New")
  let pushes = 0
  const result = await work((cmd, args, opts) => {
    if (args.includes("push") && ++pushes === 1) {
      save(peer, mine, "Teammate won")
      git(peer, "push", "-q")
    }
    return spawnSync(cmd, args, opts)
  })
  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.equal(pushes, 2)
  assert.equal(remote("show", `main:${mine}`), "Teammate won")
  assert.equal(remote("show", `main:${other}`), "New")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a refused retry cannot disprove a direct send whose reply was lost (#3287 R3c)", async () => {
  const { peer, work, local, remote } = await publishedCrew()
  save(peer, mine, "Peer")
  git(peer, "push", "-q")
  local(mine, "Local")
  let sent = false
  const result = await work((cmd, args, opts) => {
    const pushed = spawnSync(cmd, args, opts)
    if (!args.includes("push") || sent) return pushed
    assert.equal(pushed.status, 0)
    sent = true
    git(peer, "pull", "--ff-only", "-q")
    save(peer, mine, "Newest")
    git(peer, "push", "-q")
    return { status: 128, stdout: "", stderr: "unexpected disconnect" }
  })
  assert.equal(result.result, "ok")
  assert.equal(remote("show", `main:${mine}`), "Newest")
})

test("a stale refusal cannot release the proof another direct attempt still needs (#3287 R3c)", async () => {
  const { root, env, work, local, remote, peer } = await publishedCrew()
  save(peer, mine, "Teammate")
  git(peer, "push", "-q")
  local(mine, "New edit")
  let accepted
  const second = () => deliver({ root, env, spawnGit(cmd, args, opts) {
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("push")) return result
    assert.equal(result.status, 0)
    accepted = remote("rev-parse", "main")
    throw new Error("second reply lost")
  } })
  deliver({ root, env, spawnGit(cmd, args, opts) {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    assert.throws(second, /second reply lost/u)
    return { status: 128, stdout: "", stderr: "Authentication failed" }
  } })
  assert.ok(accepted)
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate?.head, accepted)
  git(peer, "pull", "--ff-only", "-q")
  save(peer, mine, "Newest")
  git(peer, "push", "-q")
  assert.equal((await work()).result, "ok")
  assert.equal(remote("show", `main:${mine}`), "Newest")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})
