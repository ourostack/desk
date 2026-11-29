import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { ensureIdentity, loadIdentity, signHeartbeat, verifyHeartbeat } from "../../../../../plugins/desk/mcp/src/runtime/keeper-identity.js"
import { beat, findings, keepersCheck, peerFindings, publish, readKeeperConfig } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-11-26T12:00:00Z")
const newId = () => { const dir = path.join(scratch("kid-"), "id"); ensureIdentity(dir); return loadIdentity(dir) }
const at = (min) => new Date(NOW + min * 60_000).toISOString()
const wait = (card, min, on = "Ari", t = -60) => ({ card, at: at(t), ending: { kind: "waiting", on, wake: "w", expires: at(min), blocks: "x" } })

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

test("gaming: a fix_system job survives later endings that ship nothing, and only a done with shipped evidence clears it", () => {
  const expired = wait("a", -5, "CI on PR 12")
  const later = (min, ending) => ({ card: "a", at: at(min), ending })
  for (const ending of [{ kind: "no_ready_work", checked: "queue" }, { kind: "blocked", on: "Ari", resume: "ask" }, { kind: "unverified", why: "no wake" }, { kind: "waiting", on: "Ari", wake: "w", expires: at(60), blocks: "x" }, { kind: "done" }]) {
    assert.ok(findings({ endings: [expired, later(-1, ending)], now: NOW }).some((f) => f.kind === "fix_system" && f.card === "a" && f.on === "CI on PR 12"), ending.kind)
  }
  const lookup = () => ({ merged: true, mergedAt: at(-1) })
  assert.deepEqual(findings({ endings: [expired, later(-2, { kind: "no_ready_work", checked: "queue" }), later(-1, { kind: "done", shipped: "https://github.com/o/r/pull/9" })], now: NOW, lookup }), [])
  // Interleaving other endings does not reset the count of renewed waits on the same owned system.
  const renewed = [wait("a", -30, "release", -150), later(-120, { kind: "no_ready_work", checked: "q" }), wait("a", -10, "release", -90), later(-60, { kind: "no_ready_work", checked: "q" }), wait("a", 60, "release", -30), later(-1, { kind: "no_ready_work", checked: "q" })]
  assert.deepEqual(findings({ endings: renewed, now: NOW }).map((f) => f.kind), ["fix_system"])
  // A wait on another owned system does not replace an expired one.
  const switched = [expired, wait("a", 24 * 60, "release", -30), later(-1, { kind: "no_ready_work", checked: "q" })]
  assert.deepEqual(findings({ endings: switched, now: NOW }).map((f) => [f.kind, f.on]), [["fix_system", "CI on PR 12"]])
  // An owned wait not yet expired and not renewed stays quiet after a no ready work ending.
  assert.deepEqual(findings({ endings: [wait("a", 30, "CI on PR 12"), later(-1, { kind: "no_ready_work", checked: "q" })], now: NOW }), [])
})

test("renewing an expired owned-system wait cannot hide it, but a timely renewal does not expire early", () => {
  const first = wait("a", -40, "CI", -60)
  const overdue = [first, wait("a", 60, "CI", -20)]
  assert.deepEqual(findings({ endings: overdue, now: NOW }).map((f) => [f.kind, f.card, f.on]), [["fix_system", "a", "CI"]])
  const atExpiry = [first, wait("a", 60, "CI", -40)]
  assert.deepEqual(findings({ endings: atExpiry, now: NOW }).map((f) => f.kind), ["fix_system"])
  const timely = [first, wait("a", 60, "CI", -50)]
  assert.deepEqual(findings({ endings: timely, now: NOW }), [])
})

test("an owned-system finding clears only for a later verified merged PR", () => {
  const expired = wait("a", -40, "CI", -60)
  const done = (shipped) => ({ card: "a", at: at(-10), ending: { kind: "done", shipped } })
  const pr = "https://github.com/o/r/pull/9"
  const run = (shipped, lookup) => findings({ endings: [expired, done(shipped)], now: NOW, lookup })

  for (const [shipped, lookup] of [
    [pr, () => ({ merged: false, mergedAt: null })],
    [pr, () => null],
    ["abcdef1", () => { throw new Error("a bare SHA must not be looked up as a PR") }],
    [pr, () => ({ merged: true, mergedAt: at(-90) })],
    [pr, () => ({ merged: true, mergedAt: null })],
    [pr, () => ({ merged: true, mergedAt: at(10) })],
  ]) {
    const result = run(shipped, lookup)
    assert.ok(result.some((f) => f.kind === "fix_system" && f.on === "CI"))
    assert.ok(result.some((f) => f.kind === "unverified_end"), "the failed verification must be visible")
  }
  assert.deepEqual(run(pr, () => ({ merged: true, mergedAt: at(-20) })), [])
  const later = { card: "a", at: at(-5), ending: { kind: "no_ready_work", checked: "queue" } }
  assert.ok(findings({ endings: [expired, done(pr), later], now: NOW, lookup: () => ({ merged: false }) }).some((f) => f.kind === "fix_system"))
})

test("a merged PR cannot clear an owned-system wait that began after its merge", () => {
  const endings = [
    wait("a", -90, "CI", -120),
    wait("a", -20, "release", -30),
    { card: "a", at: at(-1), ending: { kind: "done", shipped: "https://github.com/o/r/pull/9" } },
  ]
  const lookup = () => ({ merged: true, mergedAt: at(-60) })
  assert.deepEqual(findings({ endings, now: NOW, lookup }).filter((f) => f.kind === "fix_system").map((f) => f.on), ["release"])
})

test("a malformed PR reference cannot reuse a different card's cached verification", () => {
  const pr = "https://github.com/o/r/pull/9"
  const endings = [
    wait("a", -10, "CI", -90),
    wait("b", -10, "release", -90),
    wait("c", -10, "runner", -90),
    { card: "a", at: at(-5), ending: { kind: "done", shipped: pr } },
    { card: "b", at: at(-4), ending: { kind: "done", shipped: "https://github.com/o/r/PULL/9" } },
    { card: "c", at: at(-3), ending: { kind: "done", shipped: pr } },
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
  assert.equal(findings({ endings: [wait("a", -5)], leases: [], now: NOW, busy: true, sessions: [{ running: true }] }).length, 1)
})

test("lapsed and ownerless claims are findings", () => {
  const leases = [{ card: "a", state: "lapsed", why: "x" }, { card: "b", state: "ownerless", why: "y" }, { card: "c", state: "held", why: "z" }]
  assert.deepEqual(findings({ leases, now: NOW }).map((f) => f.kind), ["lease_lapsed", "no_owner"])
})

test("a verified peer does not hide an expired owned-system wait after no ready work", async () => {
  const laptop = newId()
  const mini = newId()
  const endings = [
    wait("a", -5, "CI", -60),
    { card: "a", at: at(-1), ending: { kind: "no_ready_work", checked: "queue" } },
  ]
  const result = await keepersCheck({
    config: { host: "laptop", context: "test", peers: [{ host: "mini", publicKey: mini.publicKey }] },
    heartbeatDir: scratch("hb-"), endings, leases: [], now: NOW, identity: laptop,
    read: () => signHeartbeat({ identity: mini, host: "mini", now: NOW, context: "test" }),
  })
  assert.deepEqual(result.findings.map(({ kind, card }) => [kind, card]), [["fix_system", "a"]])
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
  await keepersCheck({ config: { host: "laptop", peers: [], context: "prod" }, heartbeatDir: dir, endings: [], leases: [], now: NOW, identity: mini })
  assert.equal(JSON.parse(readFileSync(path.join(dir, "laptop.json"), "utf8")).context, "desk-keeper-heartbeat-v1:prod")
  const shown = readFileSync(path.join(dir, "laptop.json"), "utf8")
  const other = { host: "x", peers: [{ host: "laptop", publicKey: mini.publicKey }] }
  const check = (context) => keepersCheck({ config: { ...other, context }, heartbeatDir: scratch("hb-"), endings: [], leases: [], now: NOW, read: () => shown, identity: newId() })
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
  const r = await keepersCheck({ config, heartbeatDir: dir, endings: [], leases: [], now: NOW, read: () => null, identity })
  const shown = readFileSync(path.join(dir, "laptop.json"), "utf8")
  assert.equal(JSON.parse(shown).at, at(0))
  assert.deepEqual(r.findings.map((f) => f.kind), ["peer_unverifiable"])
  assert.equal(peerFindings({ peers: [{ host: "laptop", publicKey: identity.publicKey }], now: NOW, read: () => shown }).length, 0)
  assert.equal(beat({ dir, host: "x", now: NOW }).endsWith("x.json"), true)
})

test("gaming: a keeper whose own heartbeat is unsigned or unpublished says so as a finding", async () => {
  const run = (config, identity) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], leases: [], now: NOW, identity })
  const notRepo = scratch("norepo-")
  assert.deepEqual((await run({ host: "mini", repo: notRepo, peers: [] }, null)).findings.map((f) => f.kind), ["own_heartbeat_unpublished"])
  assert.deepEqual((await run({ host: "mini", repo: notRepo, peers: [] }, newId())).findings.map((f) => f.kind), ["own_heartbeat_unpublished"])
  assert.deepEqual((await run({ host: "mini", repo: null, peers: [] }, newId())).findings, [])
})

test("gaming: one key or name may not stand for two identities", async () => {
  const k = newId(); const own = newId()
  const bad = (config, identity = null) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], leases: [], now: NOW, identity })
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
  const bad = (config, identity = null) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], leases: [], now: NOW, identity })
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
  const run = (config, now) => keepersCheck({ config, heartbeatDir: scratch("hb-"), endings: [], leases: [], now, identity: ids[config.host] })
  assert.equal((await run(cfg("laptop", "mini", "a"), NOW)).findings.length, 1, "the peer has shown nothing yet")
  assert.equal((await run(cfg("mini", "laptop", "b"), NOW)).findings.length, 0, "the mini reads the laptop's published heartbeat")
  assert.equal((await run(cfg("laptop", "mini", "a"), NOW + 5 * 60_000)).findings.length, 0, "and the laptop reads the mini's")
  const quiet = await run(cfg("laptop", "mini", "a"), NOW + 60 * 60_000)
  assert.equal(quiet.findings[0].kind, "peer_silent", "a keeper that stops publishing goes quiet within half an hour")
})

test("a heartbeat that cannot be published says so and is still shown locally", async () => {
  const notRepo = scratch("keepers-no-repo-")
  assert.equal(publish({ repo: notRepo, host: "mini", now: NOW }), false, "a folder that is no git repository publishes nothing")
  const result = await keepersCheck({ config: { host: "mini", repo: notRepo, peers: [] }, heartbeatDir: scratch("hb-"), endings: [], leases: [], now: NOW })
  assert.equal(result.status[0], "mini: heartbeat shown locally only; publishing to the shared repo failed")
  const signed = await keepersCheck({ config: { host: "mini", repo: notRepo, peers: [] }, heartbeatDir: scratch("hb-"), endings: [], leases: [], now: NOW, identity: newId() })
  assert.equal(signed.status[0], "mini: heartbeat shown locally only; publishing to the shared repo failed")
  assert.equal(signed.findings[0].kind, "own_heartbeat_unpublished")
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
  const result = await keepersCheck({ config: { host: null }, heartbeatDir: dir, endings: [], leases: [], now: NOW })
  assert.ok(Array.isArray(result.findings ?? []))
})
