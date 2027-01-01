import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { commitFiles, instantClock, mkCrewFixture, prPublicationServer } from "./_admission_isolation_helpers.js"
import { bare, commit, git } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { SAVES, skip, WITHHELD, ALSO_WITHHELD, PAGES, world, report, allPublishedBut, landedOnce, repairGuard, nextReplaysNothing, statusOf } from "./_peer_published.js"

// The worker runs in this process, so the test can act between any two of its Git commands. `meanwhile` runs once, before the first command
// `when` picks, and `replace` can answer a command itself.
async function runInterrupted(root, { spawnGit = spawnSync, when, meanwhile, replace = () => undefined, ...options }) {
  let done = false
  const after = { steps: 0, pushes: 0 }
  const result = await runPushWorker({
    root, env: process.env, clock: instantClock, debounceMs: 0, retryDelaysMs: [], fileProblem() {}, ...options,
    spawnGit: (cmd, args, opts) => {
      if (!done && when(cmd, args)) {
        done = true
        meanwhile()
      }
      if (done && args.includes("cherry-pick")) after.steps += 1
      if (done && args.includes("push")) after.pushes += 1
      return replace(cmd, args) ?? spawnGit(cmd, args, opts)
    },
  })
  assert.ok(done, `the worker reaches that moment: ${JSON.stringify(result)}`)
  return { result, after }
}

const listsWaiting = (args) => args.includes("rev-list") && args.includes("--cherry-pick")

for (const isolated of [false, true]) {
  test(`publication during the final attribute check of the ${isolated ? "isolated" : "reconciled"} tree stops the next push`, { skip }, async () => {
    const w = await world({ withheld: "earlier" })
    let replayed = false
    let refused = false
    const { after } = await runInterrupted(w.desk, {
      when: (cmd, args) => replayed && refused === isolated && args.includes("check-attr"),
      replace: (cmd, args) => {
        if (args.includes("cherry-pick")) replayed = true
        if (args.includes("push")) refused = true
      },
      meanwhile: () => {
        w.run("peer")
        allPublishedBut(w)
      },
    })
    assert.deepEqual(after, { steps: 0, pushes: 0 })
    allPublishedBut(w)
  })
}

// What a worker's checkpoint and its report say. The rest of the record also changes when somebody only looks at it.
const reported = ({ blocked, reason, error, paths, blocking, partial_delivery, quarantine, unpushed, withheld_at, last_delivered_count }) =>
  ({ blocked, reason, error, paths, blocking, partial_delivery, quarantine, unpushed, withheld_at, last_delivered_count })

for (const withheld of ["earlier", "new"]) {
  for (const command of ["fetch", "push"]) {
    test(`a worker whose ${command} failed keeps what another records while it counts what is left (${withheld})`, { skip }, async () => {
      const w = await world({ withheld })
      // The worker clears this when it records its failure, just before it counts.
      updateSyncStatus(w.desk, process.env, { withheld_at: "2026-01-01T00:00:00.000Z" })
      let failed = false
      let peers
      const { result, after } = await runInterrupted(w.desk, {
        replace: (cmd, args) => {
          if (failed || !args.includes(command)) return undefined
          failed = true
          return { status: 128, stdout: "", stderr: "fatal: unable to access the remote: Could not resolve host" }
        },
        when: (cmd, args) => failed && listsWaiting(args) && statusOf(w.desk).withheld_at === undefined,
        meanwhile: () => {
          w.run("peer")
          allPublishedBut(w)
          peers = statusOf(w.desk)
        },
      })
      assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
      assert.deepEqual(after, { steps: 0, pushes: 0 })
      assert.deepEqual(reported(statusOf(w.desk)), reported(peers))
      allPublishedBut(w)
    })
  }
}

for (const [moment, recorded, held = [WITHHELD]] of [
  ["before it records that", false], ["before it records that, with one more file withheld", false, [WITHHELD, ALSO_WITHHELD]], ["while it counts what is left", true],
]) {
  test(`a worker that published around a withheld file keeps a newer checkpoint recorded ${moment}`, { skip }, async (t) => {
    const w = await world({ withheld: "earlier" })
    const isIts = () => statusOf(w.desk).quarantine?.base_head === w.pending
    let peers
    const { result, after } = await runInterrupted(w.desk, {
      when: (cmd, args) => recorded ? listsWaiting(args) && isIts() : isPublished(w),
      meanwhile: () => {
        assert.equal(isIts(), recorded)
        if (held.includes(ALSO_WITHHELD)) {
          writeFileSync(path.join(w.desk, ALSO_WITHHELD), PAGES.get(ALSO_WITHHELD))
          git(w.desk, ["add", "--", ALSO_WITHHELD])
          git(w.desk, ["commit", "-q", "-m", "another file the guard refuses", "--", ALSO_WITHHELD])
        }
        commitLater(w)
        w.run("peer")
        landedOnce(w, "tasks/later.md", "later\n")
        peers = statusOf(w.desk)
      },
    })
    assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
    // Recorded first, the peer's checkpoint is enough. Otherwise this worker asks the guard once more, which names one file at a time.
    assert.deepEqual(after, { steps: 0, pushes: recorded ? 0 : held.length })
    if (recorded) assert.deepEqual(reported(statusOf(w.desk)), reported(peers))
    allPublishedBut(w, held)
    landedOnce(w, "tasks/later.md", "later\n")
    nextReplaysNothing(t, w)
    nextReplaysNothing(t, w)
    allPublishedBut(w, held)
  })
}

const isPublished = (w) => spawnSync("git", [`--git-dir=${w.origin}`, "cat-file", "-e", `main:tasks/m${SAVES - 1}.md`]).status === 0
// Waits without letting this process's own worker go on.
const waitFor = (what, happened) => {
  for (let waited = 0; !happened(); waited += 1) {
    assert.ok(waited < 3000, what)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
}
const refuseOnly = (w, file) => {
  const hook = path.join(w.desk, ".git", "hooks", "pre-push")
  writeFileSync(`${hook}.new`, readFileSync(hook, "utf8").replace(`in ${WITHHELD} ${ALSO_WITHHELD};`, `in ${file};`), { mode: 0o755 })
  renameSync(`${hook}.new`, hook)
}
const allowSecondPage = (w) => refuseOnly(w, WITHHELD)
// The push that leaves the withheld file out.
const pushesAround = (w) => (cmd, args) => {
  const candidate = args.includes("push") && args.map((arg) => /^([0-9a-f]{40}):/u.exec(arg)?.[1]).find(Boolean)
  return Boolean(candidate) && !git(w.desk, ["ls-tree", "-r", "--name-only", candidate]).split("\n").includes(WITHHELD)
}

for (const squashed of [false, true]) test(`Crew retries an isolated candidate whose push timed out before publication${squashed ? " after a squash and another upstream commit" : ""}`, { skip }, async () => {
  const w = await world({ withheld: "new", crew: true, squashed })
  const isolated = pushesAround(w)
  const { result } = await runInterrupted(w.desk, {
    when: isolated, meanwhile() {},
    replace: (cmd, args) => isolated(cmd, args) ? { status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" } } : undefined,
  })
  assert.equal(result.reason, "deadline")
  assert.equal(statusOf(w.desk).pending_isolations.length, 1)
  assert.equal(isPublished(w), false)
  if (squashed) {
    await commit(w.elsewhere, "notes/other.md", "independent\n", "other save")
    git(w.elsewhere, ["push", "-q", "origin", "HEAD:main"])
  }
  w.run("retry")
  allPublishedBut(w)
  assert.equal(statusOf(w.desk).unpushed, 1)
  assert.deepEqual(statusOf(w.desk).pending_isolations, [])
})
const commitLater = (w) => {
  writeFileSync(path.join(w.desk, "tasks/later.md"), "later\n")
  git(w.desk, ["add", "--", "tasks/later.md"])
  git(w.desk, ["commit", "-q", "-m", "later save", "--", "tasks/later.md"])
  recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
}
const editSecondPage = (w) => {
  writeFileSync(path.join(w.desk, ALSO_WITHHELD), "<p>edited</p>\n")
  git(w.desk, ["commit", "-q", "-m", "an edit to the published page", "--", ALSO_WITHHELD])
  recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
}
const editIsSent = (w) => {
  assert.equal(bare(w.origin, ["show", `main:${ALSO_WITHHELD}`]), "<p>edited</p>\n")
  assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", ALSO_WITHHELD]).trim().split("\n").length, 2)
  allPublishedBut(w)
}
// The guard allows the second file between the two pushes, so only the later push knows that one file is left.
const onlyTheFirstPageIsLeft = async (t, w, { result, after }) => {
  assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
  assert.equal(after.steps, 0)
  allPublishedBut(w)
  assert.equal(statusOf(w.desk).unpushed, 1)
  landedOnce(w, ALSO_WITHHELD, PAGES.get(ALSO_WITHHELD))
  nextReplaysNothing(t, w)
  // The second file is published, so an edit to it is sent like any other save.
  editSecondPage(w)
  w.run("edit")
  editIsSent(w)
}

for (const later of [false, true, "restored"]) {
  test(`the record names only what is left when another worker published first and recorded it first${later === "restored" ? ", after a rewrite and restore" : later ? ", with a newer save" : ""}`, { skip }, async (t) => {
    const w = await world({ withheld: "new", two: true, heldAt: "nothing", holdPeerOnce: "published" })
    let started = false
    const startPeer = () => {
      started = true
      if (later) commitLater(w)
      if (later === "restored") {
        editSecondPage(w)
        writeFileSync(path.join(w.desk, ALSO_WITHHELD), PAGES.get(ALSO_WITHHELD))
        git(w.desk, ["commit", "-q", "-m", "return to the original page", "--", ALSO_WITHHELD])
      }
      const peer = w.start(t, "peer")
      waitFor("the peer publishes", () => w.isHeld("peer"))
      allowSecondPage(w)
      return peer
    }
    const outcome = await runInterrupted(w.desk, {
      replace: (cmd, args) => { if (!started && args.includes("fetch")) startPeer() },
      when: pushesAround(w),
      meanwhile: () => {
        w.release("peer")
        waitFor("the peer records its checkpoint", () => typeof statusOf(w.desk)?.unpushed === "number")
        assert.deepEqual(statusOf(w.desk).paths, [WITHHELD, ALSO_WITHHELD])
      },
    })
    await onlyTheFirstPageIsLeft(t, w, outcome)
    assert.equal(statusOf(w.desk).quarantine.withheld_commits.length, 1)
    if (later) landedOnce(w, "tasks/later.md", "later\n")
  })
}

// What a worker leaves when it is killed or somebody saves, straight after it published last: before its record, or with it.
const KILLED = new Error("killed")
const MOMENTS = [["is killed as soon as it has recorded that", true, true], ["goes on", false, true]]
for (const [newer, moments] of [
  ["", [["is killed before it records that", true, false], ["is killed and retried before the edit", true, false, true], ...MOMENTS]],
  ["beside a newer save", [["is killed before it records that", true, false], ...MOMENTS]],
  // The other worker's checkpoint is from after the edit, so the edit itself is still to be sent.
  ["and the edit was already saved", [["is killed before it records that", true, false], ...MOMENTS]],
]) for (const [moment, killed, recorded, retryFirst] of moments) {
  test(`an edit to a published file is sent when the worker that published it last ${moment} ${newer}`.trim(), { skip }, async (t) => {
    const w = await world({ withheld: "new", two: true, heldAt: "nothing", holdPeerOnce: "published" })
    let started = false
    let peerRecorded = false
    let theirs
    let reached = false
    const already = newer.startsWith("and")
    const isSent = () => spawnSync("git", [`--git-dir=${w.origin}`, "cat-file", "-e", `main:${ALSO_WITHHELD}`]).status === 0
    const run = runInterrupted(w.desk, {
      replace: (cmd, args) => {
        if (!started && args.includes("fetch")) {
          started = true
          if (newer) commitLater(w)
          if (already) editSecondPage(w)
          w.start(t, "peer")
          waitFor("the peer publishes", () => w.isHeld("peer"))
          allowSecondPage(w)
        }
        if (peerRecorded && !reached && isSent() && (!recorded || !isDeepStrictEqual(statusOf(w.desk).quarantine, theirs))) {
          reached = true
          if (recorded) {
            const { paths, quarantine, unpushed, error, error_detail } = statusOf(w.desk)
            const left = already ? [WITHHELD, ALSO_WITHHELD] : [WITHHELD]
            assert.deepEqual([paths, quarantine.paths.map((entry) => entry.path)], [left, left])
            assert.equal(quarantine.withheld_commits.length, left.length)
            assert.equal(unpushed, null)
            if (!already) assert.ok(!`${error} ${error_detail}`.includes(ALSO_WITHHELD))
          }
          if (!already && !retryFirst) editSecondPage(w)
          if (killed) throw KILLED
        }
      },
      when: pushesAround(w),
      meanwhile: () => {
        w.release("peer")
        waitFor("the peer records its checkpoint", () => typeof statusOf(w.desk)?.unpushed === "number")
        theirs = statusOf(w.desk).quarantine
        assert.deepEqual(statusOf(w.desk).paths, [WITHHELD, ALSO_WITHHELD])
        peerRecorded = true
      },
    })
    if (killed) {
      await assert.rejects(run, KILLED)
      if (retryFirst) {
        // One of the two files reached the remote, but the last checkpoint still names both.
        const retry = w.run("retry")
        allPublishedBut(w)
        assert.equal(statusOf(w.desk).unpushed, 1, retry.stderr)
        assert.equal(statusOf(w.desk).quarantine.withheld_commits.length, 1)
        editSecondPage(w)
      }
      w.run("edit")
    } else {
      const { result } = await run
      assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
    }
    assert.ok(reached)
    editIsSent(w)
    if (already) assert.deepEqual(statusOf(w.desk).pending_isolations, [])
    if (newer) landedOnce(w, "tasks/later.md", "later\n")
    nextReplaysNothing(t, w)
    editIsSent(w)
  })
}

for (const [name, kind] of [["a desk", {}], ["a crew desk with squash-merged saves", { crew: true, squashed: true }]]) test(`the record on ${name} names only what is left when an older worker published last and was killed`, { skip }, async (t) => {
  const w = await world({ ...kind, withheld: "new", two: true, heldAt: "fetch" })
  const first = await w.startFirst(t)
  commitLater(w)
  let recorded
  const outcome = await runInterrupted(w.desk, {
    when: () => isPublished(w),
    // What this worker's own newer checkpoint names once it has replaced the other's.
    replace: () => {
      const { quarantine, paths } = statusOf(w.desk) ?? {}
      if (quarantine && quarantine.base_head !== w.pending) recorded ??= [paths, quarantine.paths.map((entry) => entry.path)]
    },
    meanwhile: () => {
      allowSecondPage(w)
      w.release("first")
      // On a crew desk it may end without a record, because this worker has already said what it is sending.
      const ended = () => /^Z|^$/u.test(spawnSync("ps", ["-o", "stat=", "-p", `${first.child.pid}`], { encoding: "utf8" }).stdout.trim())
      waitFor("the first worker records its checkpoint", () => statusOf(w.desk)?.quarantine?.base_head === w.pending || (kind.crew && ended()))
      if (!ended()) process.kill(-first.child.pid, "SIGKILL")
      if (!kind.crew) assert.deepEqual(statusOf(w.desk).paths, [WITHHELD])
    },
  })
  if (!kind.crew) assert.deepEqual(recorded, [[WITHHELD], [WITHHELD]])
  await onlyTheFirstPageIsLeft(t, w, outcome)
  landedOnce(w, "tasks/later.md", "later\n")
})

for (const cleared of [false, true]) test(`a file withheld from a newer save stays recorded${cleared ? " when a worker on an older save clears the checkpoint" : ""}`, { skip }, async (t) => {
  const w = await world({ withheld: "earlier" })
  refuseOnly(w, ALSO_WITHHELD)
  await commit(w.desk, ALSO_WITHHELD, PAGES.get(ALSO_WITHHELD), "another file the guard refuses")
  commitLater(w)
  const { result, after } = await runInterrupted(w.desk, {
    when: () => isPublished(w),
    // The other worker started before the newer saves and saw everything it had published.
    meanwhile: () => cleared && updateSyncStatus(w.desk, process.env, { blocked: false, reason: null, paths: [], blocking: [], partial_delivery: false, quarantine: null, withheld_at: undefined, unpushed: 0 }),
  })
  assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
  assert.equal(after.steps, 0)
  allPublishedBut(w, [ALSO_WITHHELD])
  landedOnce(w, WITHHELD, PAGES.get(WITHHELD))
  landedOnce(w, "tasks/later.md", "later\n")
  const { unpushed } = statusOf(w.desk)
  assert.equal(unpushed, 1)
  nextReplaysNothing(t, w)
  assert.equal(statusOf(w.desk).unpushed, unpushed)
})

for (const withheld of ["earlier", "new"]) test(`nothing is reported as withheld when another worker published the file before this one recorded it (${withheld})`, { skip }, async () => {
  const w = await world({ withheld })
  let cleared
  const { result, after } = await runInterrupted(w.desk, {
    when: () => isPublished(w),
    meanwhile: () => {
      repairGuard(w)
      if (withheld === "new") {
        writeFileSync(path.join(w.desk, WITHHELD), "newer\n")
        git(w.desk, ["commit", "-q", "-m", "newer page", "--", WITHHELD])
      }
      w.run("peer")
      if (withheld === "new") landedOnce(w, WITHHELD, "newer\n")
      else allPublishedBut(w, [])
      cleared = true
    },
    replace: (cmd, args) => {
      if (!cleared || !listsWaiting(args)) return
      // The older worker's first write must be safe even if it dies before it can fetch again.
      const { blocked, quarantine, paths } = statusOf(w.desk)
      assert.deepEqual({ blocked, quarantine, paths }, { blocked: false, quarantine: null, paths: [] })
      cleared = false
    },
  })
  assert.equal(cleared, false)
  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.deepEqual(after, { steps: 0, pushes: 0 })
  if (withheld === "new") {
    landedOnce(w, WITHHELD, "newer\n")
    assert.equal(statusOf(w.desk).blocked, false)
  } else allPublishedBut(w, [])
})

const PAGE = "desks/alice/tandem-design/headers-model/workbench.html"
const CONFIG = "desks/alice/tandem-design/headers-model/config.json"
for (const [state, run] of [["is waiting for its checks", { status: "in_progress", conclusion: null }], ["failed its checks", { status: "completed", conclusion: "failure" }]]) {
  for (const [moment, counting] of [["while it asks", false], ["while it counts what is left", true]]) {
    test(`a worker whose pull request ${state} records that beside a checkpoint made ${moment}`, async () => {
      const shared = await mkCrewFixture({ prPolicy: true })
      const server = prPublicationServer(shared)
      let checks = { status: "completed", conclusion: "success" }
      const asksForChecks = (cmd, args) => cmd === "gh" && args.some((arg) => arg.includes("/check-runs?"))
      const options = {
        publicationClock: server.clock,
        spawnGit: (cmd, args, opts) => asksForChecks(cmd, args)
          ? { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 401, name: "workspace-policy", ...checks }] }]) }
          : server.spawnGit(cmd, args, opts),
      }
      await commitFiles(shared.desk, { [PAGE]: "<html>private</html>\n", [CONFIG]: "{\"v\":1}\n" }, "a page the guard refuses, and its settings")
      await runInterrupted(shared.desk, { ...options, when: () => true, meanwhile() {} })
      const earlier = statusOf(shared.desk)
      assert.deepEqual(earlier.paths, [PAGE])
      const head = await commitFiles(shared.desk, { [CONFIG]: "{\"v\":2}\n" }, "newer settings")

      checks = run
      const peers = { quarantine: { ...earlier.quarantine, base_head: head }, partial_delivery: true, paths: [PAGE], blocking: earlier.blocking, last_delivered_count: 5, last_delivered_paths_count: 6 }
      let recorded
      await runInterrupted(shared.desk, {
        ...options,
        // A worker asks again for as long as the checks run, so they pass once it has recorded that it waits for them.
        clock: { sleep: async () => {
          const status = statusOf(shared.desk)
          if (status.publication?.pending_checks !== true) return
          recorded ??= status
          checks = { status: "completed", conclusion: "success" }
        } },
        when: (cmd, args) => counting ? listsWaiting(args) && statusOf(shared.desk).publication?.url?.endsWith("/pull/2") : asksForChecks(cmd, args),
        meanwhile: () => { updateSyncStatus(shared.desk, process.env, { ...peers, blocked: true, reason: "admission_blocked", withheld_at: new Date().toISOString() }) },
      })
      const { quarantine, partial_delivery, paths, blocking, last_delivered_count, last_delivered_paths_count, reason, publication } = recorded ?? statusOf(shared.desk)
      assert.deepEqual({ quarantine, partial_delivery, paths, blocking, last_delivered_count, last_delivered_paths_count }, peers)
      assert.equal(reason, "publication_blocked")
      assert.match(publication.url, /\/pull\/2$/u)

      checks = { status: "completed", conclusion: "success" }
      const { after } = await runInterrupted(shared.desk, { ...options, when: () => true, meanwhile() {} })
      assert.equal(after.steps, 0)
      assert.equal(bare(shared.origin, ["show", `main:${CONFIG}`]), "{\"v\":2}\n")
      assert.deepEqual(statusOf(shared.desk).paths, [PAGE])
    })
  }
}

// The guard refuses the first batch of saves, then all of them together, then all but the first file.
for (const [which, refusal] of [["first", 1], ["second", 2], ["third", 3]]) {
  test(`a worker inside the guard's ${which} refusal pushes nothing more once another has published`, { skip }, async (t) => {
    const w = await world({ withheld: "new", two: true, heldAt: "nothing", holdInGuard: `first ${refusal}` })
    const first = await w.startFirst(t)
    w.run("peer")
    allPublishedBut(w, [WITHHELD, ALSO_WITHHELD])
    const tip = bare(w.origin, ["rev-parse", "main"])
    w.mark()
    await first.release()
    report(t, w)
    const { before, after } = w.counts("first")
    assert.equal(before.pushes, refusal)
    assert.deepEqual(after, { steps: 0, pushes: 0 }, first.said())
    // Without the check after the first refusal, it would fetch and set up the next delivery before it noticed.
    if (refusal === 1) assert.deepEqual(w.ranSince("first").filter((line) => / fetch | worktree add /u.test(line)), [])
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    allPublishedBut(w, [WITHHELD, ALSO_WITHHELD])
    nextReplaysNothing(t, w)
  })
}
