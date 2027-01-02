import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { readSyncStatus, runPushWorker, runSyncPushCli, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { clearPendingIsolation, recordPendingIsolation } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { bare, cliIo, commitFiles, git, instantClock, mkCrewFixture, prPublicationServer } from "./_admission_isolation_helpers.js"

const html = "desks/alice/track-a/card/preview.html"
const second = "desks/alice/track-a/card/draft.txt"
const note = "desks/alice/track-a/card/notes.md"
const remoteNote = "desks/bob/track-b/good-task/shared.md"
const env = process.env

async function world({ crew, prPolicy, squash = false, twoHeld = false }) {
  const fixture = await mkCrewFixture({ crew, prPolicy })
  const { desk, origin } = fixture
  const server = prPolicy ? prPublicationServer(fixture, { squash }) : null
  const gitSpawn = server?.spawnGit ?? spawnSync
  const read = () => readSyncStatus({ root: desk, env })
  const run = (spawnGit = gitSpawn, retryRefused = false) => runPushWorker({
    root: desk, env, spawnGit, clock: instantClock, publicationClock: server?.clock,
    debounceMs: 0, retryDelaysMs: [], retryRefused, fileProblem() {},
  })
  const save = async (files, subject) => {
    const id = await commitFiles(desk, files, subject)
    recordToolCommit(desk, env, id)
    return id
  }
  const other = twoHeld ? await save({ [second]: "FORBIDDEN_CONTENT_MARKER\n" }, "withhold a separate file") : null
  const first = await save({ [html]: "one\n", [note]: "first note\n" }, "save one")
  assert.equal((await run()).result, "blocked")
  const older = read()
  assert.deepEqual(new Set(older.quarantine.withheld_commits), new Set(other ? [first, other] : [first]))
  const onOrigin = (file) => bare(origin, ["show", `main:${file}`])
  return { ...fixture, read, run, save, gitSpawn, first, older, onOrigin }
}

async function interrupted(config, stop) {
  const w = await world(config)
  const { desk, origin } = w
  const secondSave = await w.save({ [html]: "two\n", ...(config.twoHeld ? { [second]: null } : {}) }, "save two")
  const newerHead = await w.save({ [note]: "second note\n" }, "save the surrounding note")
  assert.equal((await w.run()).result, "blocked")
  const { pending_isolations: _receipts, ...newer } = w.read()
  assert.equal(w.onOrigin(note), "second note\n")

  // Re-create the older worker's captured input. The newer worker's actual
  // checkpoint can be written either during the older send or after it records.
  updateSyncStatus(desk, env, w.older)
  git(desk, ["update-ref", "refs/heads/main", w.first, newerHead])
  w.setGuardConfig({ allowHtml: true })
  let sending = false
  let lostRace = false
  const stopped = new Error("stop the old worker")
  await assert.rejects(w.run((cmd, args, opts) => {
    if (cmd === "git") {
      if ((lostRace || (sending && stop === "during recording")) && args.includes("fetch")) throw stopped
      if (sending && stop === "before recording" && args.includes("update-ref") && args.includes("refs/remotes/origin/main")) throw stopped
      if (sending && stop === "after recording" && w.read().delivered?.includes(w.first)) {
        updateSyncStatus(desk, env, newer)
        throw stopped
      }
      if (!sending && args.includes("push") && !args.includes("--dry-run")) {
        // The first candidate still includes the forbidden draft. Interleave at the
        // actual release, not a refusal the older worker can now abandon.
        if (config.twoHeld && git(desk, ["ls-tree", args.at(-1).split(":")[0], "--", second])) return w.gitSpawn(cmd, args, opts)
        sending = true
        if (config.sameCandidateRace) {
          const won = new Error("stop the winning old worker")
          assert.throws(() => deliver({
            root: desk, env, quarantine: w.older.quarantine, delivered: w.older.delivered,
            spawnGit(peerCmd, peerArgs, peerOpts) {
              if (peerArgs.includes("push")) assert.equal(peerArgs.at(-1), args.at(-1))
              if (peerArgs.includes("update-ref") && peerArgs.includes("refs/remotes/origin/main")) throw won
              return w.gitSpawn(peerCmd, peerArgs, peerOpts)
            },
          }), (error) => error === won)
          lostRace = true
        }
        git(desk, ["update-ref", "refs/heads/main", newerHead, w.first])
        if (stop !== "after recording" && !config.noNewerCheckpoint) updateSyncStatus(desk, env, newer)
        if (lostRace) {
          const candidate = args.at(-1).split(":")[0]
          return { status: 1, stdout: "", stderr: `! [remote rejected] ${candidate} -> main (failed to update ref)\n` }
        }
      }
    }
    return w.gitSpawn(cmd, args, opts)
  }), (error) => error === stopped)

  assert.equal(w.onOrigin(html), "one\n")
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), newerHead)
  if (stop === "during recording") assert.deepEqual(w.read().quarantine, newer.quarantine)
  return { ...w, secondSave, oldTip: bare(origin, ["rev-parse", "main"]).trim() }
}

async function external(w, files) {
  git(w.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(w.elsewhere, files, "save from elsewhere")
  git(w.elsewhere, ["push", "-q", "origin", "HEAD:main"])
}

async function waitingCount(w, id, t, mode, runWorker = () => w.run()) {
  const { io, out } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", w.desk, "--debounce-ms", "0"], env, io, runWorker }), 1)
  assert.deepEqual(w.read().quarantine.withheld_commits, [id])
  assert.equal(w.read().unpushed, 1)
  const count = /\(\d+ local commit\(s\) remain unpushed\)/u.exec(out.stderr)?.[0]
  assert.equal(count, "(1 local commit(s) remain unpushed)")
  t.diagnostic(`${mode} sync CLI: ${count}`)
}

export async function racingAttempts(t) {
  const w = await interrupted({ crew: false, prPolicy: false, sameCandidateRace: true }, "before recording")
  w.setGuardConfig({ allowHtml: false, genericRefusal: true })
  await waitingCount(w, w.secondSave, t, "direct after a ref race")
  // A generic refusal can be unverified in a private copy. Cache a refusal from
  // the named-path guard before testing the shortcut that both forms share.
  w.setGuardConfig({ genericRefusal: false })
  await waitingCount(w, w.secondSave, t, "direct with a named-path refusal", () => w.run(w.gitSpawn, true))
  assert.ok(w.read().hook_refusal?.key, "the named-path refusal is cached")
  updateSyncStatus(w.desk, env, (current) => ({
    quarantine: { ...current.quarantine, withheld_commits: [w.first, w.secondSave] },
  }))
  await waitingCount(w, w.secondSave, t, "direct with a cached refusal", () => w.run((cmd, args, opts) => {
    assert.ok(cmd !== "git" || !args.includes("push"), "the cached refusal avoids another push")
    return w.gitSpawn(cmd, args, opts)
  }))
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), w.oldTip)
  w.setGuardConfig({ allowHtml: true })
  assert.equal((await w.run(w.gitSpawn, true)).result, "ok")
  assert.equal(w.onOrigin(html), "two\n")
  assert.equal(w.onOrigin(note), "second note\n")
  const tip = bare(w.origin, ["rev-parse", "main"]).trim()
  assert.equal(bare(w.origin, ["rev-list", "--count", `${w.oldTip}..${tip}`]).trim(), "1")
  await w.run()
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
}

export async function fullReceiptList(t) {
  const w = await world({ crew: false, prPolicy: false })
  const tip = bare(w.origin, ["rev-parse", "main"]).trim()
  const candidates = Array.from({ length: 8 }, (_, i) => String(i + 1).repeat(40))
  for (const candidate of candidates) {
    assert.ok(recordPendingIsolation({
      root: w.desk, env, entry: { candidate, onto: tip, base_head: w.first },
    }).ok)
  }
  const [untrackedAttempt] = w.read().pending_isolations
  assert.ok(recordPendingIsolation({ root: w.desk, env, entry: untrackedAttempt }).ok)
  assert.deepEqual(w.read().pending_isolations[0], untrackedAttempt)
  assert.ok(recordPendingIsolation({ root: w.desk, env, entry: untrackedAttempt, attempt: "retry" }).ok)
  assert.deepEqual(w.read().pending_isolations[0].attempts, ["retry"])
  w.setGuardConfig({ allowHtml: true })
  const { io, out } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", w.desk, "--debounce-ms", "0"], env, io,
    runWorker: () => w.run((cmd, args, opts) => {
      assert.ok(cmd !== "git" || !args.includes("push"), "the release must not push without a receipt")
      return w.gitSpawn(cmd, args, opts)
    }),
  }), 1)
  const reason = /after reconciling the recorded publications with upstream: Desk already tracks 8\/8 unresolved publication receipt\(s\)/u.exec(out.stderr)?.[0]
  assert.ok(reason, out.stderr)
  t.diagnostic(`direct release sync CLI: ${reason}`)
  assert.deepEqual(w.read().pending_isolations.map(entry => entry.candidate), candidates)
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
}

export async function racingCheckpoint() {
  const w = await interrupted({ crew: false, prPolicy: false }, "during recording")
  assert.equal((await w.run()).result, "ok")
  assert.equal(w.onOrigin(html), "two\n")
  const tip = bare(w.origin, ["rev-parse", "main"]).trim()
  assert.equal(bare(w.origin, ["rev-list", "--count", `${w.oldTip}..${tip}`]).trim(), "1")
  updateSyncStatus(w.desk, env, { pending_isolations: { invalid: true } })
  await w.run()
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
}

export async function recoverWithoutNewCheckpoint() {
  const w = await interrupted({
    crew: false, prPolicy: false, noNewerCheckpoint: true,
  }, "before recording")
  const receipt = w.read().pending_isolations.find(entry => entry.candidate === w.oldTip)
  assert.ok(receipt?.released_paths.includes(html))
  // The candidate also contains a note published by a different batch.
  // That blob is not evidence that this receipt published the older local note.
  assert.ok(recordPendingIsolation({
    root: w.desk, env, entry: { ...receipt, released_paths: [...receipt.released_paths, note] },
  }).ok)
  const resumed = await w.run()
  assert.equal(resumed.result, "ok", JSON.stringify(resumed))
  assert.equal(w.onOrigin(html), "two\n")
  assert.equal(w.onOrigin(note), "second note\n")
  const tip = bare(w.origin, ["rev-parse", "main"]).trim()
  assert.equal(bare(w.origin, ["rev-list", "--count", `${w.oldTip}..${tip}`, "--", html]).trim(), "1")
  await w.run()
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
}

export async function publishWithoutSaveAttribution() {
  const w = await world({ crew: false, prPolicy: false, twoHeld: true })
  await external(w, { [second]: "independent draft\n" })
  updateSyncStatus(w.desk, env, current => ({
    quarantine: { ...current.quarantine, withheld_commits: [] },
  }))
  w.setGuardConfig({ allowHtml: true })
  assert.equal((await w.run()).result, "blocked")
  assert.equal(w.onOrigin(html), "one\n")
  assert.equal(w.onOrigin(second), "independent draft\n")
  assert.deepEqual(w.read().quarantine.withheld_commits, [], "a path-only checkpoint cannot invent save attribution")
}

export async function replacedRefusal() {
  const w = await world({ crew: false, prPolicy: false })
  await w.save({ [html]: "two\n" }, "also withheld")
  assert.equal((await w.run()).unpushed, 2)
  await w.save({ [html]: null }, "remove the refused page")
  const id = await w.save({ [second]: "FORBIDDEN_CONTENT_MARKER\n" }, "a different refusal")
  const stopped = new Error("stop before the recount")
  await assert.rejects(w.run((cmd, args, opts) => {
    if (w.read().quarantine.base_head === id) throw stopped
    return w.gitSpawn(cmd, args, opts)
  }), stopped)
  assert.deepEqual(w.read().paths, [second])
  assert.equal(w.read().unpushed, null)
  assert.deepEqual(w.read().quarantine.paths.map(entry => entry.path), [second])
  assert.deepEqual(w.read().quarantine.withheld_commits, [id])
  assert.equal(w.read().quarantine.base_head, id)
  assert.equal((await w.run()).unpushed, 1)
}

export async function independentDeletion() {
  const w = await mkCrewFixture({ crew: false, prPolicy: false, pinned: true })
  const pinned = "_meta/pinned-allowlist.txt"
  const run = () => runPushWorker({ root: w.desk, env, clock: instantClock, debounceMs: 0, retryDelaysMs: [], fileProblem() {} })
  await commitFiles(w.desk, { [pinned]: null, [note]: "beside a deletion\n" }, "delete the pinned file")
  assert.equal((await run()).reason, "admission_blocked")
  await external(w, { [pinned]: null })
  const tip = bare(w.origin, ["rev-parse", "main"])
  await commitFiles(w.desk, { [pinned]: "pinned-v1\n" }, "undo the local deletion")
  assert.equal((await run()).result, "ok")
  assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
  assert.equal(bare(w.origin, ["ls-tree", "main", "--", pinned]), "")
}

export function testResuming(mode, config) {
  for (const stop of ["before recording", "after recording"]) {
    test(`${mode}: send the newer withheld edit once when the old worker stops ${stop}`, async (t) => {
      const w = await interrupted(config, stop)
      const { origin, oldTip } = w
      await external(w, { [remoteNote]: "independent note\n" })
      const count = mode === "direct" && stop === "before recording"
      if (count) {
        const id = await w.save({ [second]: "FORBIDDEN_CONTENT_MARKER\n" }, "withhold the next file")
        await waitingCount(w, id, t, mode)
      } else {
        const resumed = await w.run()
        if (config.twoHeld) {
          // Crew can still ask to review the local restoration of a never-published draft.
          assert.ok(resumed.result === "ok" || resumed.reason === "publication_unverified", JSON.stringify(resumed))
        } else {
          assert.equal(resumed.result, "ok", JSON.stringify(resumed))
        }
      }
      assert.equal(w.onOrigin(html), "two\n")
      assert.equal(w.onOrigin(note), "second note\n")
      assert.equal(w.onOrigin(remoteNote), "independent note\n")
      assert.equal(bare(origin, ["ls-tree", "main", "--", second]), "")
      const newTip = bare(origin, ["rev-parse", "main"]).trim()
      assert.equal(bare(origin, ["rev-list", "--count", `${oldTip}..${newTip}`, "--", html]).trim(), "1")
      await w.run()
      assert.equal(bare(origin, ["rev-parse", "main"]).trim(), newTip)
      if (!count) assert.equal(w.read().quarantine, null)
    })
  }
}

export function testRemoteChange(change, contents, config) {
  for (const stop of ["before recording", "after recording"]) {
    test(`an independent upstream ${change} stays a conflict when the old worker stops ${stop}`, async () => {
      const w = await interrupted(config, stop)
      await external(w, { [html]: contents })
      const tip = bare(w.origin, ["rev-parse", "main"]).trim()
      const resumed = await w.run()
      assert.equal(resumed.reason, "conflict")
      if (contents === null) assert.equal(bare(w.origin, ["ls-tree", "main", "--", html]), "")
      else assert.equal(w.onOrigin(html), contents)
      assert.equal(git(w.desk, ["show", `HEAD:${html}`]), "two\n")
      assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
    })
  }
}

export function testWaitingCount(mode, config) {
  test(`${mode}: count only saves with files still withheld`, async (t) => {
    const w = await world(config)
    w.setGuardConfig({ allowHtml: true })
    const id = await w.save({ [second]: "FORBIDDEN_CONTENT_MARKER\n" }, "withhold the next file")
    await waitingCount(w, id, t, mode)
    assert.equal(w.onOrigin(html), "one\n")
    if (config.prPolicy) {
      const { quarantine } = w.read()
      const inspect = () => catchUpBehind({ root: w.desk, env, spawnGit: w.gitSpawn, inspectOnly: true })
      updateSyncStatus(w.desk, env, { pending_isolations: undefined })
      assert.equal(inspect().waiting, 1, "an older checkpoint need not have an empty receipt list")

      const uncertain = {
        candidate: "f".repeat(40), onto: quarantine.remote_tip, base_head: quarantine.base_head,
        delivered: [], released_paths: [html],
      }
      updateSyncStatus(w.desk, env, { pending_isolations: [uncertain] })
      assert.equal(inspect().reason, "publication_unverified", "an unconfirmed send cannot settle a partial count")
      updateSyncStatus(w.desk, env, { pending_isolations: ["unreadable receipt"] })
      assert.equal(inspect().reason, "publication_unverified", "a damaged receipt cannot settle a partial count")
      updateSyncStatus(w.desk, env, { pending_isolations: [], quarantine: { ...quarantine, withheld_commits: [] } })
      assert.equal(inspect().reason, "publication_unverified", "an empty attribution cannot settle nonempty quarantined files")
    }
  })
}

export async function waitingAfterSquash(t) {
  const w = await interrupted({ crew: true, prPolicy: true, squash: true }, "before recording")
  const head = git(w.desk, ["rev-parse", "HEAD"]).trim()
  const receipt = w.read().pending_isolations.find(entry => entry.merge === w.oldTip)
  assert.ok(receipt?.attempts?.length)
  const { merge, attempts, ...entry } = receipt
  assert.ok(recordPendingIsolation({ root: w.desk, env, entry }).ok)
  clearPendingIsolation({ root: w.desk, env, candidate: entry.candidate, attempt: "unrelated attempt" })
  assert.deepEqual(w.read().pending_isolations.find(item => item.candidate === entry.candidate), { ...entry, merge, attempts })
  await external(w, { [remoteNote]: "independent note\n" })
  const before = bare(w.origin, ["rev-parse", "main"]).trim()
  w.setGuardConfig({ allowHtml: false, genericRefusal: true })
  await waitingCount(w, w.secondSave, t, "Crew PR after interrupted release")
  assert.equal(git(w.desk, ["rev-parse", "HEAD"]).trim(), head)
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), before)

  w.setGuardConfig({ allowHtml: true })
  assert.equal((await w.run(w.gitSpawn, true)).result, "ok")
  const tip = bare(w.origin, ["rev-parse", "main"]).trim()
  assert.equal(w.onOrigin(html), "two\n")
  assert.equal(w.onOrigin(remoteNote), "independent note\n")
  assert.equal(bare(w.origin, ["rev-list", "--count", `${before}..${tip}`]).trim(), "1")
  await w.run()
  assert.equal(bare(w.origin, ["rev-parse", "main"]).trim(), tip)
}
