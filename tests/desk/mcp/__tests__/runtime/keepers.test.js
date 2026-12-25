import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { ensureIdentity, loadIdentity, signHeartbeat, verifyHeartbeat } from "../../../../../plugins/desk/mcp/src/runtime/keeper-identity.js"
import { KEEPER_WAKE_PREFIX, ackKeepers, beat, findings, keeperPaths, keepersCheck, peerFindings, pollKeepers, publish, readKeeperConfig } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-11-26T12:00:00Z")
const newId = () => { const dir = path.join(scratch("kid-"), "id"); ensureIdentity(dir); return loadIdentity(dir) }
const at = (min) => new Date(NOW + min * 60_000).toISOString()
const wait = (card, min, on = "Ari", t = -60) => ({ card, at: at(t), ending: { kind: "waiting", on, wake: "w", expires: at(min), blocks: "x" } })

test("R4: only active reconciliation retires the matching idle-work coordinator wake", async () => {
  const root = scratch("keeper-reconcile-")
  const inputs = {
    inputs: "read", at: NOW, sources: [{ root, state: "ok", cards: 1 }],
    cards: [{ desk: "desk", root, card: "work/x", status: "processing", work: "next_step", ready: [], rest: null }],
  }
  let observed
  const options = {
    config: { host: null, peers: [] }, endings: [], inputs, now: NOW,
    heartbeatDir: path.join(root, "heartbeats"),
    reconcileImpl: async (options) => {
      observed = options.observe
      return { mode: "observe", counts: { would_launch: 1 }, entries: [{ card: "scope#work/x", result: "would_launch" }], managed: [{ root, card: "work/x" }] }
    },
  }
  const checked = await keepersCheck(options)
  assert.equal(observed, true)
  assert.equal(checked.findings.filter((finding) => finding.kind === "unattended_work").length, 1)
  assert.equal(checked.reconciliation.counts.would_launch, 1)
  const active = await keepersCheck({ ...options, observe: false, reconcileImpl: async () => ({
    mode: "act", counts: { progress_observed: 1 }, entries: [], managed: [{ root, card: "work/x" }],
  }) })
  assert.equal(active.findings.filter((finding) => finding.kind === "unattended_work").length, 0)
})

test("only a proved human-only gate becomes a keeper finding, retaining the exact attempted command/error", async () => {
  const root = scratch("keeper-gate-")
  const attempt = { command: ["agent", "login"], error: "MFA approval required", at: at(0) }
  const result = await keepersCheck({
    config: { host: null, peers: [] }, heartbeatDir: root, endings: [], now: NOW,
    reconcileImpl: async () => ({
      mode: "act", managed: [], counts: { human_gate: 1 },
      entries: [{ card: "scope#work/x", result: "human_gate", gate: { kind: "mfa", attempt } }],
    }),
  })
  const gate = result.findings.find((finding) => finding.kind === "human_gate")
  assert.deepEqual(gate.attempt, attempt)
  assert.match(gate.why, /agent.*login.*MFA approval required/u)
})

test("an expired wait becomes a finding; a live one, a done card and a blocked one do not", () => {
  const endings = [wait("a", -5), wait("b", 30), { card: "c", at: at(-10), ending: { kind: "done", shipped: "u" } }, { card: "d", at: at(-10), ending: { kind: "blocked", on: "Ari", resume: "ask" } }]
  assert.deepEqual(findings({ endings, now: NOW }).map((f) => [f.kind, f.card]), [["wait_expired", "a"]])
})

test("gaming: renewing a wait on the same thing again and again is a finding while it is still unexpired", () => {
  const endings = [wait("a", -30, "Ari", -150), wait("a", -10, "Ari", -90), wait("a", 60, "Ari", -30)]
  assert.deepEqual(findings({ endings, now: NOW }).map((f) => f.kind), ["wait_renewed"])
  // Waiting on something different each time is not a chain.
  assert.deepEqual(findings({ endings: [wait("a", -30, "Ari", -150), wait("a", -10, "review", -90), wait("a", 60, "deploy", -30)], now: NOW }), [])
})

test("a wait on a system we own that ran past its expiry becomes a job to fix that system; one on a person or outside system stays a wait", () => {
  const endings = [wait("a", -5, "CI on PR 12"), wait("b", -5, "the merge queue"), wait("c", -5, "Ari's reply"), wait("d", -5, "vendor approval")]
  assert.deepEqual(findings({ endings, now: NOW }).map((f) => [f.kind, f.card]), [["fix_system", "a"], ["fix_system", "b"], ["wait_expired", "c"], ["wait_expired", "d"]])
})

test("publishing, runners, pipelines and keepers remain owned-system findings after no ready work", () => {
  const endings = [
    wait("a", -5, "publishing"), wait("b", -5, "runners"), wait("c", -5, "pipelines"), wait("d", -5, "keepers"),
    ...["a", "b", "c", "d"].map((card) => ({ card, at: at(-1), ending: { kind: "no_ready_work", checked: "queue" } })),
  ]
  assert.deepEqual(findings({ endings, now: NOW }).map(({ kind, card, on }) => [kind, card, on]), [
    ["fix_system", "a", "publishing"], ["fix_system", "b", "runners"], ["fix_system", "c", "pipelines"], ["fix_system", "d", "keepers"],
  ])
})

test("gaming: renewing a wait on an owned system, or wording it vaguely, still surfaces a finding", () => {
  const renewed = [wait("a", -30, "release", -150), wait("a", -10, "release", -90), wait("a", 60, "release", -30)]
  assert.deepEqual(findings({ endings: renewed, now: NOW }).map((f) => f.kind), ["fix_system"])
  assert.deepEqual(findings({ endings: [wait("a", -5, "it")], now: NOW }).map((f) => f.kind), ["wait_expired"])
})

test("case and whitespace changes do not reset renewals on the same owned-system wait", () => {
  const endings = [
    wait("a", 30, "CI on PR 12", -90),
    { card: "a", at: at(-75), ending: { kind: "no_ready_work", checked: "queue" } },
    wait("a", 45, "ci on pr 12", -60),
    wait("a", 60, " Ci   on PR 12 ", -30),
  ]
  assert.deepEqual(findings({ endings, now: NOW }).map(({ kind, card }) => [kind, card]), [["fix_system", "a"]])
  const different = [wait("a", 30, "CI for one", -90), wait("a", 45, "CI for two", -60), wait("a", 60, "CI for three", -30)]
  assert.deepEqual(findings({ endings: different, now: NOW }), [])
})

test("gaming: a fix_system job survives later endings that ship nothing and requires explicit fixes plus verified merged PR (#2044)", () => {
  const expired = wait("a", -5, "CI on PR 12")
  const later = (min, ending) => ({ card: "a", at: at(min), ending })
  const pr = "https://github.com/o/r/pull/9"
  const mergedLookup = () => ({ merged: true, mergedAt: at(-1) })
  for (const ending of [
    { kind: "no_ready_work", checked: "queue" },
    { kind: "blocked", on: "Ari", resume: "ask" },
    { kind: "unverified", why: "no wake" },
    { kind: "waiting", on: "Ari", wake: "w", expires: at(60), blocks: "x" },
    { kind: "done" },
    { kind: "done", shipped: pr },
  ]) {
    assert.ok(findings({ endings: [expired, later(-1, ending)], now: NOW, lookup: mergedLookup }).some((f) => f.kind === "fix_system" && f.card === "a" && f.on === "CI on PR 12"), JSON.stringify(ending))
  }
  assert.deepEqual(findings({ endings: [expired, later(-2, { kind: "no_ready_work", checked: "queue" }), later(-1, { kind: "done", shipped: pr, fixes: "CI on PR 12" })], now: NOW, lookup: mergedLookup }), [])
  // Interleaving other endings does not reset the count of renewed waits on the same owned system.
  const renewed = [wait("a", -30, "release", -150), later(-120, { kind: "no_ready_work", checked: "q" }), wait("a", -10, "release", -90), later(-60, { kind: "no_ready_work", checked: "q" }), wait("a", 60, "release", -30), later(-1, { kind: "no_ready_work", checked: "q" })]
  assert.deepEqual(findings({ endings: renewed, now: NOW }).map((f) => f.kind), ["fix_system"])
  // A wait on another owned system does not replace an expired one.
  const switched = [expired, wait("a", 24 * 60, "release", -30), later(-1, { kind: "no_ready_work", checked: "q" })]
  assert.deepEqual(findings({ endings: switched, now: NOW }).map((f) => [f.kind, f.on]), [["fix_system", "CI on PR 12"]])
  // An owned wait not yet expired and not renewed stays quiet after a no ready work ending.
  assert.deepEqual(findings({ endings: [wait("a", 30, "CI on PR 12"), later(-1, { kind: "no_ready_work", checked: "q" })], now: NOW }), [])
})

test("an unrelated merged PR retains two outstanding owned-system findings; explicit fixes clears only its named obligation (#2044)", () => {
  const ci = wait("a", -40, "CI", -90)
  const rel = wait("a", -30, "release", -80)
  const pr1 = "https://github.com/o/r/pull/9"
  const pr2 = "https://github.com/o/r/pull/10"
  const lookup = (url) => ({ merged: true, mergedAt: url === pr1 ? at(-20) : at(-8) })
  // Unassociated merged PR retains both CI and release.
  const unassociated = findings({ endings: [ci, rel, { card: "a", at: at(-10), ending: { kind: "done", shipped: pr1 } }], now: NOW, lookup })
  assert.deepEqual(unassociated.map((f) => [f.kind, f.on]), [["fix_system", "CI"], ["fix_system", "release"]])
  // Explicitly naming CI clears only CI and retains release.
  const ciOnly = findings({ endings: [ci, rel, { card: "a", at: at(-10), ending: { kind: "done", shipped: pr1, fixes: "CI" } }], now: NOW, lookup })
  assert.deepEqual(ciOnly.map((f) => [f.kind, f.on]), [["fix_system", "release"]])
  // Naming both (via array or a second done) clears both; duplicate targets in fixes are deduplicated.
  assert.deepEqual(findings({ endings: [ci, rel, { card: "a", at: at(-10), ending: { kind: "done", shipped: pr1, fixes: ["ci", "CI", "release"] } }], now: NOW, lookup }), [])
  assert.deepEqual(findings({ endings: [ci, rel, { card: "a", at: at(-10), ending: { kind: "done", shipped: pr1, fixes: "CI" } }, { card: "a", at: at(-5), ending: { kind: "done", shipped: pr2, fixes: "release" } }], now: NOW, lookup }), [])
  // Naming an obligation that does not exist leaves unrelated obligations untouched.
  const wrongTarget = findings({ endings: [ci, { card: "a", at: at(-10), ending: { kind: "done", shipped: pr1, fixes: "release" } }], now: NOW, lookup })
  assert.deepEqual(wrongTarget.map((f) => [f.kind, f.on]), [["fix_system", "CI"]])
})

test("renewing an expired owned-system wait cannot hide it, distinct waits keep their own deadlines, and post-merge verification waits stay resolvable", () => {
  const first = wait("a", -40, "CI", -60)
  assert.deepEqual(findings({ endings: [first, wait("a", 60, "CI", -20)], now: NOW }).map((f) => [f.kind, f.card, f.on]), [["fix_system", "a", "CI"]])
  assert.deepEqual(findings({ endings: [first, wait("a", 60, "CI", -40)], now: NOW }).map((f) => f.kind), ["fix_system"])
  assert.deepEqual(findings({ endings: [first, wait("a", 60, "CI", -50)], now: NOW }), [])
  // Timely waits that block different things or differ in case never overwrite an earlier wait's expiry.
  const diffBlocks = [
    { card: "a", at: at(-60), ending: { kind: "waiting", on: "CI", wake: "w", expires: at(-40), blocks: "PR 1" } },
    { card: "a", at: at(-50), ending: { kind: "waiting", on: "CI", wake: "w", expires: at(60), blocks: "PR 2" } },
  ]
  assert.deepEqual(findings({ endings: diffBlocks, now: NOW }).map((f) => [f.kind, f.blocks]), [["fix_system", "PR 1"]])
  const diffCase = [wait("a", -40, "CI run AbC", -60), wait("a", 60, "CI run abc", -50)]
  assert.deepEqual(findings({ endings: diffCase, now: NOW }).map((f) => [f.kind, f.on]), [["fix_system", "CI run AbC"]])
  // A timely post-merge verification wait still lets the merged PR clear the earlier expired obligation.
  const pr = "https://github.com/o/r/pull/9"
  const postMergeOk = [
    wait("a", -90, "CI", -120),
    wait("a", 60, "CI", -50),
    { card: "a", at: at(-40), ending: { kind: "done", shipped: pr, fixes: "CI" } },
  ]
  assert.deepEqual(findings({ endings: postMergeOk, now: NOW, lookup: () => ({ merged: true, mergedAt: at(-60) }) }), [])
  // A later wait that itself expired after the merge cannot be cleared by the earlier PR.
  const postMergeBroken = [
    wait("a", -90, "CI", -120),
    wait("a", -10, "CI", -50),
    { card: "a", at: at(-5), ending: { kind: "done", shipped: pr, fixes: "CI" } },
  ]
  const brokenOut = findings({ endings: postMergeBroken, now: NOW, lookup: () => ({ merged: true, mergedAt: at(-60) }) })
  assert.deepEqual(brokenOut.map((f) => f.kind), ["fix_system", "unverified_end"])
  // Resolving an unexpired 3-times-renewed wait checks against the wait's original start time.
  const renewedUnexpired = [wait("a", 30, "CI", -90), wait("a", 45, "CI", -60), wait("a", 60, "CI", -30)]
  assert.deepEqual(findings({ endings: [...renewedUnexpired, { card: "a", at: at(-5), ending: { kind: "done", shipped: pr, fixes: "CI" } }], now: NOW, lookup: () => ({ merged: true, mergedAt: at(-20) }) }), [])
  const tooOld = findings({ endings: [...renewedUnexpired, { card: "a", at: at(-5), ending: { kind: "done", shipped: pr, fixes: "CI" } }], now: NOW, lookup: () => ({ merged: true, mergedAt: at(-120) }) })
  assert.deepEqual(tooOld.map((f) => f.kind), ["fix_system", "unverified_end"])
})

test("an owned-system fix claim clears only for a later verified merged PR and surfaces unverified_end on failure", () => {
  const expired = wait("a", -40, "CI", -60)
  const done = (shipped, fixes = "CI") => ({ card: "a", at: at(-10), ending: { kind: "done", shipped, fixes } })
  const pr = "https://github.com/o/r/pull/9"
  const run = (shipped, lookup) => findings({ endings: [expired, done(shipped)], now: NOW, lookup })

  for (const [shipped, lookup] of [
    [pr, () => ({ merged: false, mergedAt: null })],
    [pr, () => null],
    ["abcdef1", () => { throw new Error("a bare SHA must not be looked up as a PR") }],
    [undefined, () => { throw new Error("missing shipped ref must not be looked up") }],
    [pr, () => ({ merged: true, mergedAt: at(-90) })],
    [pr, () => ({ merged: true, mergedAt: null })],
    [pr, () => ({ merged: true, mergedAt: at(10) })],
  ]) {
    const result = run(shipped, lookup)
    assert.ok(result.some((f) => f.kind === "fix_system" && f.on === "CI"))
    assert.ok(result.some((f) => f.kind === "unverified_end"), "the failed verification must be visible")
  }
  assert.deepEqual(run(pr, () => ({ merged: true, mergedAt: at(-20) })), [])
  // Wait without blocks still normalizes cleanly, and a later no_ready_work after an unverified fix keeps fix_system.
  const noBlocks = { card: "a", at: at(-60), ending: { kind: "waiting", on: "CI", wake: "w", expires: at(-40) } }
  const later = { card: "a", at: at(-5), ending: { kind: "no_ready_work", checked: "queue" } }
  assert.ok(findings({ endings: [noBlocks, done(pr), later], now: NOW, lookup: () => ({ merged: false }) }).some((f) => f.kind === "fix_system"))
})

test("a malformed PR reference cannot reuse a different card's cached verification", () => {
  const pr = "https://github.com/o/r/pull/9"
  const endings = [
    wait("a", -10, "CI", -90),
    wait("b", -10, "release", -90),
    wait("c", -10, "runner", -90),
    { card: "a", at: at(-5), ending: { kind: "done", shipped: pr, fixes: "CI" } },
    { card: "b", at: at(-4), ending: { kind: "done", shipped: "https://github.com/o/r/PULL/9", fixes: "release" } },
    { card: "c", at: at(-3), ending: { kind: "done", shipped: pr, fixes: "runner" } },
  ]
  let lookups = 0
  const lookup = (url) => {
    assert.equal(url, pr)
    lookups++
    return { repo: "o/r", merged: true, mergedAt: at(-30) }
  }
  assert.deepEqual(findings({ endings, now: NOW, lookup }).map(({ kind, card }) => [kind, card]), [
    ["fix_system", "b"], ["unverified_end", "b"],
  ])
  assert.equal(lookups, 1)
})

test("gaming: a later ending replaces an earlier one, so a done after an expired wait clears it, and an unverified end is a finding", () => {
  assert.equal(findings({ endings: [wait("a", -5), { card: "a", at: at(-1), ending: { kind: "done", shipped: "u" } }], now: NOW }).length, 0)
  assert.equal(findings({ endings: [{ card: "a", at: at(-1), ending: { kind: "unverified", why: "no wake" } }], now: NOW })[0].kind, "unverified_end")
})

test("gaming: the findings take no session status, so a session that is busy cannot hide one", () => {
  assert.equal(findings({ endings: [wait("a", -5)], now: NOW, busy: true, sessions: [{ running: true }] }).length, 1)
})

test("two hosts check each other: a peer is verified only by a fresh heartbeat signed with its pinned key", () => {
  const mini = newId()
  const peers = [{ host: "mini", publicKey: mini.publicKey }]
  const beatAt = (min, id = mini, host = "mini") => () => signHeartbeat({ identity: id, host, now: NOW + min * 60_000 })
  assert.equal(peerFindings({ now: NOW, read: beatAt(-5) }).length, 0)
  assert.equal(peerFindings({ peers, now: NOW, read: beatAt(-5) }).length, 0)
  assert.equal(peerFindings({ peers, now: NOW, read: beatAt(-30) })[0].kind, "peer_silent")
  assert.equal(peerFindings({ peers, now: NOW, read: beatAt(+500) })[0].kind, "peer_unverifiable")
})

test("each peer's signed time is judged when its read finishes, including the 30-minute boundary", () => {
  const ids = { future: newId(), fresh: newId(), silent: newId() }
  const peers = Object.entries(ids).map(([host, id]) => ({ host, publicKey: id.publicKey }))
  let time = NOW
  const result = peerFindings({
    peers, now: NOW, clock: () => time,
    read: (_, host) => {
      time += 1_000
      return signHeartbeat({ identity: ids[host], host, now: host === "silent" ? time - 1_800_000 : NOW + 2_000 })
    },
  })
  assert.deepEqual(result.map(f => [f.peer, f.kind]), [["future", "peer_unverifiable"], ["silent", "peer_silent"]])
  assert.match(result[0].why, /dated in the future/u)
})

for (const run of [keepersCheck, pollKeepers]) {
  test(`${run.name} samples the clock after each read when given only a start time`, async t => {
    let time = NOW
    t.mock.method(Date, "now", () => time)
    const ids = { future: newId(), fresh: newId() }
    const peers = Object.entries(ids).map(([host, id]) => ({ host, publicKey: id.publicKey }))
    const result = await run({
      config: { host: null, peers }, paths: { state: path.join(scratch("read-time-"), "state.json") },
      endings: [], now: Date.now(),
      read: (_, host) => {
        time += 10
        return signHeartbeat({ identity: ids[host], host, now: time + (host === "future" ? 1 : 0) })
      },
    })
    assert.deepEqual(result.findings.map(f => [f.peer, f.kind]), [["future", "peer_unverifiable"]])
    assert.match(result.findings[0].why, /dated in the future/u)
  })
}

test("gaming: another shared-ref writer signing under the absent peer's name, copied other-host data and replays do not read as that peer's health", () => {
  const mini = newId(); const other = newId()
  const peers = [{ host: "mini", publicKey: mini.publicKey }]
  const kinds = (read, now = NOW) => peerFindings({ peers, now, read }).map((f) => f.kind)
  // a different authorized writer, with its own valid key, publishes fresh under the name "mini"
  assert.deepEqual(kinds(() => signHeartbeat({ identity: other, host: "mini", now: NOW })), ["peer_unverifiable"])
  // the real laptop heartbeat copied under mini's name, or a heartbeat edited to say mini
  assert.deepEqual(kinds(() => signHeartbeat({ identity: mini, host: "laptop", now: NOW })), ["peer_unverifiable"])
  assert.deepEqual(kinds(() => signHeartbeat({ identity: mini, host: "mini", now: NOW }).replace("laptop", "mini")), [])
  const signed = JSON.parse(signHeartbeat({ identity: mini, host: "mini", now: NOW }))
  assert.deepEqual(kinds(() => JSON.stringify({ ...signed, context: "other" })), ["peer_unverifiable"])
  assert.deepEqual(kinds(() => JSON.stringify({ ...signed, at: new Date(NOW + 3000).toISOString() })), ["peer_unverifiable"])
  // a replay keeps its signed time, so it ages into silence however fresh the ref's commit is
  assert.deepEqual(kinds(() => JSON.stringify(signed), NOW + 31 * 60_000), ["peer_silent"])
})

test("gaming: a heartbeat signed for another deployment's context is unverifiable, even from the right host with the right key", async () => {
  const mini = newId()
  const peers = [{ host: "mini", publicKey: mini.publicKey }]
  const kinds = (signedFor, expects) => peerFindings({ peers, now: NOW, context: expects, read: () => signHeartbeat({ identity: mini, host: "mini", now: NOW, context: signedFor }) }).map((f) => f.kind)
  assert.deepEqual(kinds("prod", "prod"), [])
  assert.deepEqual(kinds("staging", "prod"), ["peer_unverifiable"])
  assert.deepEqual(kinds(undefined, "prod"), ["peer_unverifiable"])
  assert.deepEqual(kinds("prod", undefined), ["peer_unverifiable"])
  // the configured context reaches both the heartbeat this keeper publishes and the check of its peer
  const dir = scratch("hb-")
  await keepersCheck({ config: { host: "laptop", peers: [], context: "prod" }, heartbeatDir: dir, endings: [], now: NOW, identity: mini })
  assert.equal(JSON.parse(readFileSync(path.join(dir, "laptop.json"), "utf8")).context, "desk-keeper-heartbeat-v1:prod")
  const shown = readFileSync(path.join(dir, "laptop.json"), "utf8")
  const other = { host: "x", peers: [{ host: "laptop", publicKey: mini.publicKey }] }
  const check = (context) => keepersCheck({ config: { ...other, context }, heartbeatDir: scratch("hb-"), endings: [], now: NOW, clock: () => NOW, read: () => shown, identity: newId() })
  assert.deepEqual((await check("prod")).findings.map((f) => f.kind), [])
  assert.deepEqual((await check("staging")).findings.map((f) => f.kind), ["peer_unverifiable"])
})

test("gaming: a missing pin, a malformed pin, a failed read and garbage are unverifiable, never healthy", () => {
  const mini = newId()
  const good = () => signHeartbeat({ identity: mini, host: "mini", now: NOW })
  const kind = (peer, read) => peerFindings({ peers: [peer], now: NOW, read })[0]?.kind
  assert.equal(kind({ host: "mini" }, good), "peer_unverifiable")
  assert.equal(kind({ host: "mini", publicKey: "nope" }, good), "peer_unverifiable")
  assert.equal(kind({ host: "mini", publicKey: mini.publicKey }, () => null), "peer_unverifiable")
  assert.equal(kind({ host: "mini", publicKey: mini.publicKey }, () => { throw new Error("x") }), "peer_unverifiable")
  assert.equal(kind({ host: "mini", publicKey: mini.publicKey }, () => "garbage"), "peer_unverifiable")
  assert.equal(kind({ host: "mini", publicKey: mini.publicKey }, () => JSON.stringify({ host: "mini", at: at(0) })), "peer_unverifiable")
})

test("a run shows this host's signed heartbeat, which its peer can then read", async () => {
  const dir = scratch("keepers-")
  const identity = newId()
  const config = { host: "laptop", peers: [{ host: "mini", ssh: "m" }] }
  const r = await keepersCheck({ config, heartbeatDir: dir, endings: [], now: NOW, read: () => null, identity })
  const shown = readFileSync(path.join(dir, "laptop.json"), "utf8")
  assert.equal(JSON.parse(shown).at, at(0))
  assert.deepEqual(r.findings.map((f) => f.kind), ["peer_unverifiable"])
  assert.equal(peerFindings({ peers: [{ host: "laptop", publicKey: identity.publicKey }], now: NOW, read: () => shown }).length, 0)
  assert.equal(beat({ dir, host: "x", now: NOW }).endsWith("x.json"), true)
})

test("gaming: a keeper whose own heartbeat is unsigned or unpublished says so as a finding", async () => {
  const run = (config, identity) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], now: NOW, identity })
  const notRepo = scratch("norepo-")
  assert.deepEqual((await run({ host: "mini", repo: notRepo, peers: [] }, null)).findings.map((f) => f.kind), ["own_heartbeat_unpublished"])
  assert.deepEqual((await run({ host: "mini", repo: notRepo, peers: [] }, newId())).findings.map((f) => f.kind), ["own_heartbeat_unpublished"])
  assert.deepEqual((await run({ host: "mini", repo: null, peers: [] }, newId())).findings, [])
})

test("gaming: one key or name may not stand for two identities", async () => {
  const k = newId(); const own = newId()
  const bad = (config, identity = null) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], now: NOW, identity })
  await assert.rejects(bad({ host: "a", peers: [{ host: "b", publicKey: k.publicKey }, { host: "c", publicKey: k.publicKey }] }), (e) => /another peer/.test(e.keepersConfigInvalid))
  await assert.rejects(bad({ host: "a", peers: [{ host: "b", publicKey: own.publicKey }] }, own), (e) => /own key/.test(e.keepersConfigInvalid))
  await assert.rejects(bad({ host: "a", peers: [{ host: "b" }, { host: "b" }] }), (e) => /more than once/.test(e.keepersConfigInvalid))
  await assert.rejects(bad({ host: "a", peers: [{ host: "a" }] }), (e) => /more than once/.test(e.keepersConfigInvalid))
  const f = path.join(scratch("cfg-"), "keepers.json")
  writeFileSync(f, JSON.stringify({ host: "a", peers: [{ host: "b" }, { host: "b" }] }))
  assert.throws(() => readKeeperConfig(f), (e) => typeof e.keepersConfigInvalid === "string")
})

test("gaming: an equivalent encoding of a key cannot slip past the one-key-one-identity checks", async () => {
  const own = newId(); const k = newId()
  const bad = (config, identity = null) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], now: NOW, identity })
  await assert.rejects(bad({ host: "a", peers: [{ host: "b", publicKey: `${own.publicKey}\n` }] }, own), (e) => /own key/.test(e.keepersConfigInvalid))
  await assert.rejects(bad({ host: "a", peers: [{ host: "b", publicKey: k.publicKey }, { host: "c", publicKey: ` ${k.publicKey}\n` }] }), (e) => /another peer/.test(e.keepersConfigInvalid))
})

test("gaming: an identity folder that is a symlink or otherwise unsafe is refused before anything is created or changed", { skip: process.platform === "win32" }, () => {
  const root = scratch("kid-")
  const target = path.join(root, "target")
  mkdirSync(target, { mode: 0o755 })
  chmodSync(target, 0o755)
  const link = path.join(root, "id")
  symlinkSync(target, link)
  assert.throws(() => ensureIdentity(link), (e) => typeof e.keeperIdentityInvalid === "string")
  assert.deepEqual(readdirSync(target), [], "nothing was written through the link")
  assert.equal(statSync(target).mode & 0o777, 0o755, "the link's target keeps its mode")
  const file = path.join(root, "plain")
  writeFileSync(file, "x")
  assert.throws(() => ensureIdentity(file), (e) => typeof e.keeperIdentityInvalid === "string")
  const open = path.join(root, "open")
  mkdirSync(open, { mode: 0o755 })
  chmodSync(open, 0o755)
  assert.throws(() => ensureIdentity(open), (e) => /accessible to others/.test(e.keeperIdentityInvalid))
  assert.deepEqual(readdirSync(open), [])
  assert.equal(statSync(open).mode & 0o777, 0o755)
})

test("keeper identity is created once, kept on repeat, never printed as a private key, and bad existing material fails explicitly", { skip: process.platform === "win32" }, () => {
  const dir = path.join(scratch("kid-"), "id")
  const first = ensureIdentity(dir)
  assert.equal(first.created, true)
  assert.deepEqual(Object.keys(first).sort(), ["created", "fingerprint", "publicKey"])
  const again = ensureIdentity(dir)
  assert.equal(again.created, false)
  assert.equal(again.publicKey, first.publicKey)
  assert.equal(loadIdentity(dir).publicKey, first.publicKey)
  chmodSync(path.join(dir, "private.pem"), 0o644)
  assert.throws(() => ensureIdentity(dir), (e) => /readable by others/.test(e.keeperIdentityInvalid))
  chmodSync(path.join(dir, "private.pem"), 0o600)
  writeFileSync(path.join(dir, "private.pem"), "garbage")
  assert.throws(() => ensureIdentity(dir), (e) => /not a usable ed25519/.test(e.keeperIdentityInvalid))
  const linked = path.join(scratch("kid-"), "id")
  ensureIdentity(linked)
  const real = path.join(linked, "real.pem")
  writeFileSync(real, readFileSync(path.join(linked, "private.pem")), { mode: 0o600 })
  rmSync(path.join(linked, "private.pem"))
  symlinkSync(real, path.join(linked, "private.pem"))
  assert.throws(() => loadIdentity(linked), (e) => /not a regular file/.test(e.keeperIdentityInvalid))
  const open = path.join(scratch("kid-"), "id")
  ensureIdentity(open)
  chmodSync(open, 0o755)
  assert.throws(() => loadIdentity(open), (e) => /accessible to others/.test(e.keeperIdentityInvalid))
})

test("a missing or malformed config names no host and no peers", () => {
  assert.deepEqual(readKeeperConfig(path.join(tmpdir(), "no-such-keepers.json")), { host: null, repo: null, peers: [] })
})

test("gaming: a corrupted keepers.json stops the check; it does not read as no peers and switch the peer check off", () => {
  const dir = scratch("keepers-bad-")
  const file = path.join(dir, "keepers.json")
  writeFileSync(file, "{nope")
  assert.throws(() => readKeeperConfig(file), (error) => typeof error.keepersConfigInvalid === "string")
  assert.deepEqual(readKeeperConfig(path.join(dir, "missing.json")), { host: null, repo: null, peers: [] })
})

test("two hosts check each other through a shared git remote, with no ssh", async () => {
  const root = scratch("keepers-git-")
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "pipe" })
  git(root, "init", "-q", "--bare", "origin.git")
  // GitHub refuses a ref that points at a bare blob; the same rule here keeps the publish honest.
  const hook = path.join(root, "origin.git", "hooks", "pre-receive")
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do [ "$(git cat-file -t "$new")" = commit ] || { echo "not a commit" >&2; exit 1; }; done\n', { mode: 0o755 })
  for (const n of ["a", "b"]) git(root, "clone", "-q", "origin.git", n)
  const ids = { laptop: newId(), mini: newId() }
  const cfg = (host, peer, n) => ({ host, repo: path.join(root, n), peers: [{ host: peer, publicKey: ids[peer].publicKey }] })
  const run = (config, now) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], now, clock: () => now, identity: ids[config.host] })
  assert.equal((await run(cfg("laptop", "mini", "a"), NOW)).findings.length, 1, "the peer has shown nothing yet")
  assert.equal((await run(cfg("mini", "laptop", "b"), NOW)).findings.length, 0, "the mini reads the laptop's published heartbeat")
  assert.equal((await run(cfg("laptop", "mini", "a"), NOW + 5 * 60_000)).findings.length, 0, "and the laptop reads the mini's")
  const quiet = await run(cfg("laptop", "mini", "a"), NOW + 60 * 60_000)
  assert.equal(quiet.findings[0].kind, "peer_silent", "a keeper that stops publishing goes quiet within half an hour")
  // #2047: an authorized writer with its own key publishing to the absent peer's ref cannot impersonate that peer.
  const attacker = newId()
  assert.equal(publish({ repo: path.join(root, "a"), host: "mini", now: NOW + 65 * 60_000, identity: attacker }), true)
  const forged = await run(cfg("laptop", "mini", "a"), NOW + 65 * 60_000)
  assert.equal(forged.findings[0].kind, "peer_unverifiable", "a shared-ref writer cannot forge another peer's heartbeat")
  // Transport failure (remote missing) surfaces peer_unverifiable rather than reusing a cached ref as healthy.
  await removeTree(path.join(root, "origin.git"))
  const unreachable = await run(cfg("laptop", "mini", "a"), NOW + 66 * 60_000)
  assert.ok(unreachable.findings.some((f) => f.kind === "peer_unverifiable"))
})

test("a heartbeat that cannot be published says so and is still shown locally", async () => {
  const notRepo = scratch("keepers-no-repo-")
  assert.equal(publish({ repo: notRepo, host: "mini", now: NOW }), false, "a folder that is no git repository publishes nothing")
  const result = await keepersCheck({ config: { host: "mini", repo: notRepo, peers: [] }, heartbeatDir: scratch("hb-"), endings: [], now: NOW })
  assert.equal(result.status[0], "mini: heartbeat shown locally only; publishing to the shared repo failed")
  const signed = await keepersCheck({ config: { host: "mini", repo: notRepo, peers: [] }, heartbeatDir: scratch("hb-"), endings: [], now: NOW, identity: newId() })
  assert.equal(signed.status[0], "mini: heartbeat shown locally only; publishing to the shared repo failed")
  assert.equal(signed.findings[0].kind, "own_heartbeat_unpublished")
})

test("a disconnected keeper reports uncertainty about a stale shared copy, but keeps independent SSH and work evidence", async () => {
  const dir = scratch("keeper-disconnected-")
  const ids = { shared: newId(), direct: newId(), fresh: newId(), missing: newId() }
  const peers = Object.entries(ids).map(([host, id]) => ({ host, publicKey: id.publicKey, ...(host === "direct" ? { ssh: "direct" } : {}) }))
  const result = await keepersCheck({
    config: { host: "observer", repo: path.join(dir, "offline"), peers }, heartbeatDir: dir, now: NOW, clock: () => NOW, identity: newId(),
    endings: [wait("work/a", -10)],
    read: (_, host) => host === "missing" ? null : signHeartbeat({ identity: ids[host], host, now: host === "fresh" ? NOW : NOW - 3_600_000 }),
    reconcileImpl: async () => ({
      mode: "act", managed: [], counts: { human_gate: 1 },
      entries: [{ card: "work/b", result: "human_gate", gate: { kind: "mfa", attempt: { command: ["fixture"], error: "confirmation required" } } }],
    }),
  })
  assert.deepEqual(result.findings.map(f => [f.kind, f.peer]), [
    ["wait_expired", undefined], ["human_gate", undefined], ["own_heartbeat_unpublished", "observer"],
    ["peer_unverifiable", "shared"], ["peer_silent", "direct"], ["peer_unverifiable", "missing"],
  ])
  assert.match(result.findings[3].why, /shared.*last signed heartbeat.*independent/iu)
})

test("a heartbeat or key that is not ed25519, not timed or not signed is refused with its reason", { skip: process.platform === "win32" }, () => {
  const id = newId()
  const good = JSON.parse(signHeartbeat({ identity: id, host: "mini", now: NOW }))
  const check = (body, publicKey = id.publicKey) => verifyHeartbeat({ raw: JSON.stringify(body), host: "mini", publicKey })
  assert.match(check({ ...good, at: 12 }).reason, /no valid time/)
  assert.match(check({ ...good, at: "not a time" }).reason, /no valid time/)
  assert.match(check({ ...good, sig: undefined }).reason, /not signed by the key pinned/)
  const rsaPublic = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "der" }).toString("base64")
  assert.match(check(good, rsaPublic).reason, /not a valid ed25519 key/)
  const rsaDir = path.join(scratch("kid-"), "id")
  ensureIdentity(rsaDir)
  writeFileSync(path.join(rsaDir, "private.pem"), generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })
  assert.throws(() => loadIdentity(rsaDir), (e) => /not a usable ed25519/.test(e.keeperIdentityInvalid))
  const empty = path.join(scratch("kid-"), "id")
  mkdirSync(empty, { mode: 0o700 })
  assert.equal(loadIdentity(empty), null)
  assert.equal(ensureIdentity(empty).created, true)
  const blocker = path.join(scratch("kid-"), "file")
  writeFileSync(blocker, "x")
  assert.throws(() => loadIdentity(path.join(blocker, "id")), (e) => /cannot be inspected \(ENOTDIR\)/.test(e.keeperIdentityInvalid))
})

test("a config with a bad host, repo or context names none of them, and a check with no peers still runs", async () => {
  const dir = scratch("kcfg-")
  const file = path.join(dir, "keepers.json")
  writeFileSync(file, JSON.stringify({ host: 5, repo: 7, context: 9, peers: [{ host: "mini", publicKey: newId().publicKey }] }))
  const cfg = readKeeperConfig(file)
  assert.deepEqual([cfg.host, cfg.repo, "context" in cfg], [null, null, false])
  writeFileSync(file, JSON.stringify({ host: "laptop", repo: "/r", context: "prod", peers: [] }))
  assert.deepEqual(readKeeperConfig(file), { host: "laptop", repo: "/r", peers: [], context: "prod" })
  const result = await keepersCheck({ config: { host: null }, heartbeatDir: dir, endings: [], now: NOW })
  assert.ok(Array.isArray(result.findings ?? []))
})

const ready = (desk, card, extra = {}) => ({ desk, root: `/r/${desk}`, card, status: "active", rest: null, work: "next_step", ready: [], ...extra })
const inputsOf = (cards, sources = [{ root: "/r", state: "ok", cards: cards.length }]) => ({ inputs: "read", at: NOW, sources, cards })
const kinds = (list) => list.map((f) => `${f.kind}:${f.desk ?? ""}:${f.card ?? ""}`)
const noReady = (card, t = 0) => ({ card, at: at(t), ending: { kind: "no_ready_work", checked: "the roadmap ready list" } })

test("unfinished ready work is flagged though a session looks busy, and no ending, however recent, suppresses it", () => {
  const inputs = inputsOf([ready("d", "t/a")])
  assert.deepEqual(kinds(findings({ endings: [], inputs, now: NOW })), ["unattended_work:d:t/a"])
  for (const ending of [{ kind: "done", shipped: "u" }, { kind: "waiting", on: "Ari", wake: "w", expires: at(60), blocks: "x" }, { kind: "unverified", why: "w" }]) {
    const out = findings({ endings: [{ card: "d/t/a", at: at(-1), ending }], inputs, now: NOW })
    assert.ok(out.some((f) => f.kind === "unattended_work" && f.card === "t/a"), ending.kind)
  }
  assert.match(findings({ inputs, now: NOW })[0].why, /not proof nobody is working on it, so look for its owner/u)
  assert.deepEqual(findings({ endings: [], now: NOW }), [])
})

test("a card at rest, or with no work, is quiet", () => {
  const inputs = inputsOf([ready("d", "t/rest", { rest: "the card is done" }), ready("d", "t/none", { work: "none" })])
  assert.deepEqual(findings({ inputs, now: NOW }), [])
})

test("a no-ready-work ending with work available now says so, without claiming when; a genuinely empty card says nothing", () => {
  const out = findings({ endings: [noReady("d/t/a")], inputs: inputsOf([ready("d", "t/a")]), now: NOW })
  assert.deepEqual(kinds(out), ["ready_work_open:d:t/a"])
  assert.equal(out[0].timing_unverified, true)
  assert.match(out[0].why, /available now; whether it was available at the ending is unverified/u)
  assert.deepEqual(findings({ endings: [noReady("d/t/a")], inputs: inputsOf([ready("d", "t/a", { work: "none" })]), now: NOW }), [])
})

test("input problems are findings, never an empty verdict", () => {
  assert.deepEqual(kinds(findings({ inputs: { inputs: "unconfigured", at: NOW, sources: [], cards: [] }, now: NOW })), ["inputs_unconfigured::"])
  const out = findings({ inputs: inputsOf([], [{ root: "/a", state: "unavailable", reason: "ENOENT", cards: 0 }, { root: "/b", state: "partial", reason: "one card unreadable", cards: 1 }]), endings: [noReady("d/t/a")], now: NOW })
  assert.deepEqual(out.map((f) => f.kind), ["input_unavailable", "input_partial", "unknown_card"])
  assert.match(out[2].why, /no desk root that was read has/u)
  assert.doesNotMatch(JSON.stringify(out), /ready_work_open/u)
  const unknown = findings({ inputs: inputsOf([ready("d", "t/a", { work: "unknown", partial: "the card was cut at 64 KiB" })]), now: NOW })
  assert.deepEqual(kinds(unknown), ["card_unverified:d:t/a"])
  assert.match(unknown[0].why, /could not be judged: the card was cut at 64 KiB/u)
})

test("two desks with the same track and slug: an unqualified ending credits neither and the scope is ambiguous", () => {
  const inputs = inputsOf([ready("one", "work/x"), ready("two", "work/x")])
  const ending = findings({ endings: [noReady("work/x")], inputs, now: NOW })
  assert.deepEqual(kinds(ending).sort(), ["ambiguous_scope::work/x", "unattended_work:one:work/x", "unattended_work:two:work/x"])
  assert.match(ending.find((f) => f.kind === "ambiguous_scope").why, /one, two/u)
  assert.match(ending.find((f) => f.kind === "unattended_work").why, /could belong to any of one, two/u)
  assert.equal(new Set(ending.map((f) => f.id)).size, ending.length)
})

test("a desk-qualified record joins only its own desk; a unique legacy id joins; an unknown card is reported", () => {
  const inputs = inputsOf([ready("one", "work/x"), ready("two", "work/x"), ready("one", "work/solo")])
  const own = findings({ endings: [noReady("one/work/x")], inputs, now: NOW })
  assert.deepEqual(kinds(own), ["ready_work_open:one:work/x", "unattended_work:two:work/x", "unattended_work:one:work/solo"])
  const unique = findings({ endings: [noReady("work/solo")], inputs, now: NOW })
  assert.ok(unique.some((f) => f.kind === "ready_work_open" && f.card === "work/solo"))
  assert.ok(findings({ endings: [noReady("ghost/a/b"), noReady("nonsense")], inputs: inputsOf([]), now: NOW }).filter((f) => f.kind === "unknown_card").length === 2)
})

test("keepersCheck passes inputs through and shows the desk beside each finding", async () => {
  const r = await keepersCheck({ config: { host: null, repo: null, peers: [] }, heartbeatDir: tmpdir(), endings: [], inputs: inputsOf([ready("d", "t/a")]), now: NOW })
  assert.deepEqual(kinds(r.findings), ["unattended_work:d:t/a"])
  assert.ok(r.status.some((line) => line.startsWith("unattended_work d/t/a:")))
})

test("2045-R1: desks that share a name are not one desk; a desk-qualified ending credits none of them and ids stay distinct", () => {
  const inputs = inputsOf([ready("d", "work/x", { root: "/a/d" }), ready("d", "work/x", { root: "/b/d" })])
  const out = findings({ endings: [noReady("d/work/x")], inputs, now: NOW })
  assert.equal(out.filter((f) => f.kind === "unattended_work").length, 2)
  assert.equal(new Set(out.map((f) => f.id)).size, out.length)
  assert.ok(out.some((f) => f.kind === "ambiguous_scope"))
})

test("2045-R2: a legacy id is not unique while another configured source was not fully read, so it credits nothing", () => {
  const inputs = inputsOf([ready("one", "work/x")], [{ root: "/r/one", state: "ok", cards: 1 }, { root: "/r/two", state: "partial", reason: "x", cards: 0 }])
  const ending = findings({ endings: [noReady("work/x")], inputs, now: NOW })
  assert.ok(!ending.some((f) => f.kind === "ready_work_open"))
  assert.ok(ending.some((f) => f.kind === "unattended_work" && /not proven unique/u.test(f.why)))
})

test("2045-R8: a desk-qualified record is not credited while an unread source could hold another desk of that name", () => {
  for (const unread of [{ root: "/b/d", state: "unavailable", reason: "x", cards: 0 }, { root: "/b/crew", state: "partial", reason: "alias unread", cards: 0 }]) {
    const inputs = inputsOf([ready("d", "work/x", { root: "/a/d" })], [{ root: "/a/d", state: "ok", cards: 1 }, unread])
    const ending = findings({ endings: [noReady("d/work/x")], inputs, now: NOW })
    assert.ok(!ending.some((f) => f.kind === "ready_work_open"))
  }
})

test("2045-R3: an in-progress step is unfinished work", () => {
  const inputs = inputsOf([ready("d", "t/a", { work: "in_progress_steps", in_progress: ["b"] })])
  const none = findings({ inputs, now: NOW })
  assert.deepEqual(kinds(none), ["unattended_work:d:t/a"])
  assert.match(none[0].why, /in progress step b/u)
})

test("2045-R6: the newest ending of a card decides after legacy and qualified ids are joined", () => {
  const inputs = inputsOf([ready("d", "t/a")])
  const out = findings({ endings: [noReady("t/a", -20), wait("d/t/a", 60, "Ari", -5)], inputs, now: NOW })
  assert.ok(!out.some((f) => f.kind === "ready_work_open"))
  const reverse = findings({ endings: [wait("t/a", 60, "Ari", -20), noReady("d/t/a", -5)], inputs, now: NOW })
  assert.ok(reverse.some((f) => f.kind === "ready_work_open"))
})

test("2045: findings state each source problem, skip malformed ledger rows, and name every in-progress step", () => {
  const inputs = inputsOf([
    ready("d", "t/a", { work: "in_progress_steps", in_progress: ["b", "c"] }),
    ready("d", "t/u", { work: "unknown" }),
    ready("d", "t/one", { work: "in_progress_steps", in_progress: ["z"] }),
    ready("d", "t/r", { work: "ready_steps", ready: ["p", "q"] }),
  ], [{ root: "/r/d", state: "partial", cards: 3 }, { root: "/r/e", state: "unavailable", reason: "ENOENT", cards: 0 }])
  const out = findings({ endings: [{ at: at(0) }, { card: "d/t/a", at: at(0) }, { card: 7, ending: {} }], inputs, now: NOW })
  assert.ok(out.some((f) => f.kind === "input_partial" && /partly read, so/u.test(f.why)))
  assert.ok(out.some((f) => f.kind === "input_unavailable" && /\(ENOENT\)/u.test(f.why)))
  assert.match(out.find((f) => f.card === "t/a").why, /in progress steps b, c/u)
  assert.match(out.find((f) => f.card === "t/one").why, /in progress step z,/u)
  assert.match(out.find((f) => f.card === "t/r").why, /ready steps p, q/u)
  assert.match(out.find((f) => f.kind === "card_unverified").why, /could not be judged: unreadable/u)
})

test("2046: pollKeepers emits one bounded acknowledged wake covering missed wakes, unfinished work and silent peers, retries failures, and quiets unchanged findings", async () => {
  const root = scratch("kpoll-")
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "pipe" })
  git(root, "init", "-q", "--bare", "origin.git")
  for (const n of ["a", "b"]) git(root, "clone", "-q", "origin.git", n)
  const ids = { mini: newId(), devbox: newId() }
  const stateDir = path.join(root, "state")
  const paths = keeperPaths({ env: { XDG_STATE_HOME: stateDir } })
  const config = { host: "mini", repo: path.join(root, "a"), session: "owner-session-1234", peers: [{ host: "devbox", publicKey: ids.devbox.publicKey }] }
  const hbDir = path.join(root, "hb")
  const poll = (now, endings, inputs, ackFlags) => pollKeepers({
    paths, config, heartbeatDir: hbDir, endings, inputs, now, clock: () => now, ackCommand: ["node", "run.mjs"], ackFlags, identity: ids.mini,
  })
  // Both peers start healthy and quiet.
  assert.equal(publish({ repo: path.join(root, "b"), host: "devbox", now: NOW, identity: ids.devbox }), true)
  const healthy = await poll(NOW, [], inputsOf([]))
  assert.deepEqual(healthy.findings, [])
  assert.deepEqual(healthy.wakes, [])

  // Now a missed wake (expired CI wait + no_ready_work), unfinished ready work (#2045), and a silent peer (devbox > 30m old) occur.
  const later = NOW + 45 * 60_000
  const endings = [wait("t/a", -10, "CI", -30), { card: "t/a", at: at(-5), ending: { kind: "no_ready_work", checked: "queue" } }]
  const inputs = inputsOf([ready("d", "t/b")])
  const first = await poll(later, endings, inputs, ["--state", paths.state])
  assert.equal(first.wakes.length, 1, "multiple findings fold into one bounded wake")
  const wake = first.wakes[0]
  assert.equal(wake.session, "owner-session-1234")
  assert.equal(wake.replaces, KEEPER_WAKE_PREFIX)
  assert.match(wake.message, /fix_system t\/a:/)
  assert.match(wake.message, /unattended_work d\/t\/b:/)
  assert.match(wake.message, /peer_silent:/)
  assert.deepEqual(wake.done, ["node", "run.mjs", "keepers", "ack", "--wake", wake.id, "--state", paths.state])

  // Unacknowledged delivery retries with the same wake id.
  const unacked = await poll(later + 60_000, endings, inputs)
  assert.equal(unacked.wakes.length, 1)
  assert.equal(unacked.wakes[0].id, wake.id)

  // Failed delivery records the error and keeps the same wake offered for retry.
  const failedAck = ackKeepers({ paths, wake: wake.id, error: "app offline", now: later + 65_000 })
  assert.equal(failedAck.changed, true)
  assert.match(failedAck.reason, /stays offered/)
  const retry = await poll(later + 120_000, endings, inputs)
  assert.equal(retry.wakes[0].id, wake.id)
  assert.equal(retry.errors.length, 1)
  assert.match(retry.errors[0].error, /app offline/)

  // A stale wake id is ignored.
  assert.equal(ackKeepers({ paths, wake: "wrong-id", now: later + 125_000 }).changed, false)

  // Acknowledged delivery quiets unchanged findings.
  const okAck = ackKeepers({ paths, wake: wake.id, now: later + 130_000 })
  assert.equal(okAck.changed, true)
  const quiet = await poll(later + 180_000, endings, inputs)
  assert.deepEqual(quiet.wakes, [])
  assert.ok(quiet.status.some((line) => line.startsWith("already delivered to owner-se")))

  // A new finding triggers a fresh wake with a new id.
  const more = await poll(later + 240_000, [...endings, wait("t/c", -5, "Ari", -20)], inputs)
  assert.equal(more.wakes.length, 1)
  assert.notEqual(more.wakes[0].id, wake.id)

  // Clearing findings resets delivered state so a later recurrence wakes again.
  assert.equal(publish({ repo: path.join(root, "b"), host: "devbox", now: later + 300_000, identity: ids.devbox }), true)
  const cleared = await poll(later + 300_000, [], inputsOf([]))
  assert.deepEqual(cleared.wakes, [])
  const recur = await poll(later + 360_000, [wait("t/a", -10, "CI", -30)], inputsOf([]))
  assert.equal(recur.wakes.length, 1)
})

test("2046: pollKeepers bounds huge finding lists, reports missing owner session, handles corrupted state, and validates session in keepers.json", async () => {
  const root = scratch("kbound-")
  const paths = keeperPaths({ env: { XDG_STATE_HOME: root } })
  mkdirSync(path.dirname(paths.state), { recursive: true })
  writeFileSync(paths.state, "[]")
  const many = Array.from({ length: 23 }, (_, i) => wait(`t/c${i}`, -5, "Ari", -20))
  const noSession = await pollKeepers({ paths, config: { host: null, repo: null, peers: [] }, heartbeatDir: path.join(root, "hb"), endings: many, now: NOW, ackCommand: ["node", "run.mjs"] })
  assert.deepEqual(noSession.wakes, [])
  assert.ok(noSession.status.some((line) => line.includes("no owner session is set")))

  const bounded = await pollKeepers({ paths, config: { host: null, repo: null, session: "sess-1", peers: [] }, heartbeatDir: path.join(root, "hb"), endings: many, now: NOW, ackCommand: ["node", "run.mjs"] })
  assert.equal(bounded.wakes.length, 1)
  assert.equal(bounded.wakes[0].name, "keeper findings")
  assert.match(bounded.wakes[0].message, /\.\.\. and 3 more; run drains keepers check/)

  const single = await pollKeepers({ paths, config: { host: "mini", repo: null, session: "sess-1", peers: [] }, heartbeatDir: path.join(root, "hb"), endings: [wait("t/only", -5, "Ari", -20)], now: NOW, ackCommand: ["node", "run.mjs"], identity: newId() })
  assert.match(single.wakes[0].message, /1 finding on mini need attention/)

  const cfgFile = path.join(root, "keepers.json")
  writeFileSync(cfgFile, JSON.stringify({ host: "mini", session: "  sess-9  ", peers: [] }))
  assert.equal(readKeeperConfig(cfgFile).session, "sess-9")
  for (const session of ["", "   ", 42]) {
    writeFileSync(cfgFile, JSON.stringify({ host: "mini", session, peers: [] }))
    assert.throws(() => readKeeperConfig(cfgFile), (e) => /session must be a non-empty/.test(e.keepersConfigInvalid))
  }
})

test("2064: verified waiting conditions key slots by condition.id, match fixes by id/url, and require independent recovery before clearing", () => {
  const condA = { kind: "github_run", id: "github_run:ourostack/desk#10001", repo: "ourostack/desk", run_id: "10001", url: "https://github.com/ourostack/desk/actions/runs/10001", verified: true, source: "gh run view" }
  const condB = { kind: "github_run", id: "github_run:ourostack/desk#10002", repo: "ourostack/desk", run_id: "10002", url: "https://github.com/ourostack/desk/actions/runs/10002", verified: true, source: "gh run view" }
  const condC = { kind: "github_pr", id: "github_pr:ourostack/desk#1900", repo: "ourostack/desk", number: 1900, url: "https://github.com/ourostack/desk/pull/1900", verified: true, source: "gh pr view" }
  const prFix = "https://github.com/ourostack/desk/pull/2500"
  const mergedLookup = () => ({ merged: true, mergedAt: at(-2) })

  // Identical on + blocks labels on distinct verified conditions never conflate or overwrite each other.
  const distinctWaits = [
    { card: "t/a", at: at(-30), ending: { kind: "waiting", on: "CI", condition: condA, wake: "w1", expires: at(-10), blocks: "merge" } },
    { card: "t/a", at: at(-20), ending: { kind: "waiting", on: "CI", condition: condB, wake: "w2", expires: at(-5), blocks: "merge" } },
  ]
  const both = findings({ endings: distinctWaits, now: NOW, lookup: mergedLookup, conditionLookup: () => ({ recovered: false, why: "still red" }) })
  assert.deepEqual(both.map((f) => f.condition?.id), [condA.id, condB.id])

  // A merged PR naming condA.id does NOT clear condA while independent recovery reports not recovered (and default message works when why is absent); repeated done checks reuse the cached condition lookup.
  const doneA = { card: "t/a", at: at(-1), ending: { kind: "done", shipped: prFix, fixes: condA.id } }
  const doneAAgain = { card: "t/a", at: at(0), ending: { kind: "done", shipped: prFix, fixes: condA.id } }
  let condCalls = 0
  const stillRed = findings({ endings: [...distinctWaits, doneA, doneAAgain], now: NOW, lookup: mergedLookup, conditionLookup: () => { condCalls += 1; return { recovered: false } } })
  assert.equal(condCalls, 1)
  assert.deepEqual(stillRed.map((f) => f.kind), ["fix_system", "fix_system", "unverified_end"])
  assert.match(stillRed[2].why, /has not independently recovered/u)

  // Once condA independently recovers, fixes: condA.id clears only condA and retains condB; fixes: condB.url clears condB.
  const clearedA = findings({ endings: [...distinctWaits, doneA], now: NOW, lookup: mergedLookup, conditionLookup: (c) => ({ recovered: c.id === condA.id, why: "B still failing" }) })
  assert.deepEqual(clearedA.map((f) => [f.kind, f.condition?.id]), [["fix_system", condB.id]])
  const doneBByUrl = { card: "t/a", at: at(0), ending: { kind: "done", shipped: prFix, fixes: condB.url.toUpperCase() } }
  const clearedBoth = findings({ endings: [...distinctWaits, doneA, doneBByUrl], now: NOW, lookup: mergedLookup, conditionLookup: () => ({ recovered: true }) })
  assert.deepEqual(clearedBoth, [])

  // Reworded waits on the same verified condition.id chain toward RENEWED_WAITS even when `on` text changes.
  const reworded = [
    { card: "t/b", at: at(-30), ending: { kind: "waiting", on: "CI", condition: condC, wake: "w1", expires: at(60), blocks: "merge" } },
    { card: "t/b", at: at(-20), ending: { kind: "waiting", on: "desk checks", condition: condC, wake: "w2", expires: at(60), blocks: "merge" } },
    { card: "t/b", at: at(-10), ending: { kind: "waiting", on: "CI pipeline", condition: condC, wake: "w3", expires: at(60), blocks: "merge" } },
  ]
  const renewed = findings({ endings: reworded, now: NOW })
  assert.equal(renewed.length, 1)
  assert.equal(renewed[0].kind, "fix_system")
  assert.equal(renewed[0].condition.id, condC.id)
  assert.match(renewed[0].why, /fixes: github_pr:ourostack\/desk#1900/u)

  // Non-owned waits carry their condition metadata (verified or unverified) onto wait_expired and wait_renewed findings.
  const unverifiedCond = { kind: "unverified", verified: false, reason: "no_condition_identity" }
  const expiredExternal = findings({
    endings: [{ card: "t/c", at: at(-20), ending: { kind: "waiting", on: "upstream vendor", condition: unverifiedCond, wake: "w", expires: at(-5), blocks: "launch" } }],
    now: NOW,
  })
  assert.deepEqual(expiredExternal[0].condition, unverifiedCond)
})

test("2064: default ghConditionRecovery checks GitHub PR, Actions run/job, issue, and unsupported conditions", { skip: process.platform === "win32" }, () => {
  const dir = scratch("fakegh-cond-")
  const handler = path.join(dir, "gh-stub.cjs")
  writeFileSync(handler, `
    const mode = process.env.FAKE_GH_MODE;
    if (mode === "fail") process.exit(1);
    if (mode === "badjson") { process.stdout.write("{nope"); process.exit(0); }
    process.stdout.write(mode || "{}");
  `)
  writeFileSync(path.join(dir, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${handler}" "$@"\n`, { mode: 0o755 })
  const beforePath = process.env.PATH
  const beforeMode = process.env.FAKE_GH_MODE
  process.env.PATH = `${dir}${path.delimiter}${beforePath}`
  const mergedLookup = () => ({ merged: true, mergedAt: at(-2) })
  const prFix = "https://github.com/ourostack/desk/pull/2500"
  const probe = (condition, ghMode) => {
    process.env.FAKE_GH_MODE = ghMode
    return findings({
      endings: [
        { card: "t/a", at: at(-30), ending: { kind: "waiting", on: "CI", condition, wake: "w1", expires: at(-10), blocks: "merge" } },
        { card: "t/a", at: at(-1), ending: { kind: "done", shipped: prFix, fixes: condition.id } },
      ],
      now: NOW,
      lookup: mergedLookup,
    })
  }
  try {
    const prCond = { kind: "github_pr", id: "github_pr:o/r#1", repo: "o/r", number: 1, url: "https://github.com/o/r/pull/1", verified: true }
    assert.deepEqual(probe(prCond, JSON.stringify({ state: "MERGED" })), [])
    assert.deepEqual(probe(prCond, JSON.stringify({ state: "OPEN", statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "SKIPPED" }, { conclusion: "NEUTRAL" }, { state: "SUCCESS" }] })), [])
    assert.match(probe(prCond, JSON.stringify({ state: "OPEN", statusCheckRollup: [{ conclusion: "FAILURE" }] }))[1].why, /neither merged nor green/u)
    assert.match(probe(prCond, JSON.stringify({ state: "OPEN", statusCheckRollup: null }))[1].why, /neither merged nor green/u)
    assert.match(probe(prCond, "fail")[1].why, /could not confirm the waited pull request/u)
    assert.match(probe(prCond, "badjson")[1].why, /could not confirm the waited pull request/u)

    const runCond = { kind: "github_run", id: "github_run:o/r#55", repo: "o/r", run_id: "55", url: "https://github.com/o/r/actions/runs/55", verified: true }
    assert.deepEqual(probe(runCond, JSON.stringify({ status: "completed", conclusion: "success" })), [])
    assert.match(probe(runCond, JSON.stringify({ status: "completed", conclusion: "failure" }))[1].why, /run has not succeeded/u)
    assert.match(probe(runCond, "fail")[1].why, /could not confirm the waited Actions run/u)

    const jobCond = { kind: "github_run", id: "github_run:o/r#55/99", repo: "o/r", run_id: "55", job_id: "99", url: "https://github.com/o/r/actions/runs/55/job/99", verified: true }
    assert.deepEqual(probe(jobCond, JSON.stringify({ status: "completed", conclusion: "failure", jobs: [{ databaseId: 99, status: "completed", conclusion: "success" }] })), [])
    assert.deepEqual(probe(jobCond, JSON.stringify({ status: "completed", conclusion: "failure", jobs: [{ databaseId: 1, url: "https://github.com/o/r/actions/runs/55/job/99", status: "completed", conclusion: "success" }] })), [])
    assert.match(probe(jobCond, JSON.stringify({ status: "completed", conclusion: "failure", jobs: null }))[1].why, /job has not succeeded/u)
    assert.match(probe(jobCond, JSON.stringify({ status: "completed", conclusion: "failure", jobs: [{ databaseId: 99, status: "in_progress", conclusion: null }] }))[1].why, /job has not succeeded/u)

    const issueCond = { kind: "github_issue", id: "github_issue:o/r#7", repo: "o/r", number: 7, url: "https://github.com/o/r/issues/7", verified: true }
    assert.deepEqual(probe(issueCond, JSON.stringify({ state: "CLOSED", stateReason: "COMPLETED" })), [])
    assert.match(probe(issueCond, JSON.stringify({ state: "CLOSED", stateReason: "NOT_PLANNED" }))[1].why, /not closed as completed/u)
    assert.match(probe(issueCond, JSON.stringify({ state: "OPEN" }))[1].why, /not closed as completed/u)
    assert.match(probe(issueCond, "fail")[1].why, /could not confirm the waited issue/u)

    const weirdCond = { kind: "other", id: "other:1", url: "https://example.com/1", verified: true }
    assert.match(probe(weirdCond, "{}")[1].why, /unsupported condition kind other/u)
  } finally {
    process.env.PATH = beforePath
    if (beforeMode === undefined) delete process.env.FAKE_GH_MODE
    else process.env.FAKE_GH_MODE = beforeMode
  }
})
