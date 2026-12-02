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

test("gaming: renewing a wait on an owned system, or wording it vaguely, still surfaces a finding", () => {
  const renewed = [wait("a", -30, "release", -150), wait("a", -10, "release", -90), wait("a", 60, "release", -30)]
  assert.deepEqual(findings({ endings: renewed, now: NOW }).map((f) => f.kind), ["fix_system"])
  assert.deepEqual(findings({ endings: [wait("a", -5, "it")], now: NOW }).map((f) => f.kind), ["wait_expired"])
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

const ready = (desk, card, extra = {}) => ({ desk, root: `/r/${desk}`, card, status: "active", rest: null, work: "next_step", ready: [], ...extra })
const inputsOf = (cards, sources = [{ root: "/r", state: "ok", cards: cards.length }]) => ({ inputs: "read", at: NOW, sources, cards })
const kinds = (list) => list.map((f) => `${f.kind}:${f.desk ?? ""}:${f.card ?? ""}`)
const noReady = (card, t = 0) => ({ card, at: at(t), ending: { kind: "no_ready_work", checked: "the roadmap ready list" } })

test("unfinished ready work is flagged though a session looks busy, and no ending, however recent, suppresses it", () => {
  const inputs = inputsOf([ready("d", "t/a")])
  assert.deepEqual(kinds(findings({ endings: [], leases: [], inputs, now: NOW })), ["unattended_work:d:t/a"])
  for (const ending of [{ kind: "done", shipped: "u" }, { kind: "waiting", on: "Ari", wake: "w", expires: at(60), blocks: "x" }, { kind: "unverified", why: "w" }]) {
    const out = findings({ endings: [{ card: "d/t/a", at: at(-1), ending }], leases: [], inputs, now: NOW })
    assert.ok(out.some((f) => f.kind === "unattended_work" && f.card === "t/a"), ending.kind)
  }
  assert.match(findings({ inputs, now: NOW })[0].why, /no verified active claim/u)
  assert.deepEqual(findings({ endings: [], leases: [], now: NOW }), [])
})

test("only a held lease that names the card exactly quiets it; lapsed, ownerless and unknown-state leases do not, and say ownership is unverified", () => {
  const inputs = inputsOf([ready("d", "t/a", { work: "ready_steps", ready: ["s"] })])
  assert.deepEqual(kinds(findings({ leases: [{ card: "d/t/a", state: "held", why: "w" }], inputs, now: NOW })), [])
  for (const state of ["lapsed", "ownerless", "unknown"]) {
    const out = findings({ leases: [{ card: "d/t/a", state, why: "w" }], inputs, now: NOW })
    assert.ok(out.some((f) => f.kind === "unattended_work"), state)
  }
  const unknown = findings({ leases: [{ card: "d/t/a", state: "unknown", why: "w" }], inputs, now: NOW }).find((f) => f.kind === "unattended_work")
  assert.match(unknown.why, /ownership unverified/u)
  assert.match(unknown.why, /not proof .*absent|not proof nobody/u)
  assert.match(unknown.why, /not permission to take/u)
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

test("two desks with the same track and slug: a legacy lease or ending credits neither and the scope is ambiguous", () => {
  const inputs = inputsOf([ready("one", "work/x"), ready("two", "work/x")])
  const lease = findings({ leases: [{ card: "work/x", state: "held", why: "w" }], inputs, now: NOW })
  assert.deepEqual(kinds(lease).sort(), ["ambiguous_scope::work/x", "unattended_work:one:work/x", "unattended_work:two:work/x"])
  assert.match(lease.find((f) => f.kind === "ambiguous_scope").why, /one, two/u)
  const ending = findings({ endings: [noReady("work/x")], inputs, now: NOW })
  assert.deepEqual(kinds(ending).sort(), ["ambiguous_scope::work/x", "unattended_work:one:work/x", "unattended_work:two:work/x"])
  assert.match(ending.find((f) => f.kind === "unattended_work").why, /ownership unverified/u)
  assert.equal(new Set(lease.map((f) => f.id)).size, lease.length)
})

test("a desk-qualified record joins only its own desk; a unique legacy id joins; an unknown card is reported", () => {
  const inputs = inputsOf([ready("one", "work/x"), ready("two", "work/x"), ready("one", "work/solo")])
  const held = (card) => ({ card, state: "held", why: "w" })
  assert.deepEqual(kinds(findings({ leases: [held("one/work/x")], inputs, now: NOW })), ["unattended_work:two:work/x", "unattended_work:one:work/solo"])
  assert.deepEqual(kinds(findings({ leases: [held("work/solo")], inputs, now: NOW })), ["unattended_work:one:work/x", "unattended_work:two:work/x"])
  const unique = findings({ endings: [noReady("work/solo")], inputs, now: NOW })
  assert.ok(unique.some((f) => f.kind === "ready_work_open" && f.card === "work/solo"))
  assert.ok(findings({ leases: [held("ghost/a/b"), held("nonsense")], inputs: inputsOf([]), now: NOW }).filter((f) => f.kind === "unknown_card").length === 2)
})

test("keepersCheck passes inputs through and shows the desk beside each finding", async () => {
  const r = await keepersCheck({ config: { host: null, repo: null, peers: [] }, heartbeatDir: tmpdir(), endings: [], leases: [], inputs: inputsOf([ready("d", "t/a")]), now: NOW })
  assert.deepEqual(kinds(r.findings), ["unattended_work:d:t/a"])
  assert.ok(r.status.some((line) => line.startsWith("unattended_work d/t/a:")))
})

test("2045-R1: desks that share a name are not one desk; a desk-qualified lease credits none of them and ids stay distinct", () => {
  const inputs = inputsOf([ready("d", "work/x", { root: "/a/d" }), ready("d", "work/x", { root: "/b/d" })])
  const out = findings({ leases: [{ card: "d/work/x", state: "held", why: "w" }], inputs, now: NOW })
  assert.equal(out.filter((f) => f.kind === "unattended_work").length, 2)
  assert.equal(new Set(out.map((f) => f.id)).size, out.length)
  assert.ok(out.some((f) => f.kind === "ambiguous_scope"))
})

test("2045-R2: a legacy id is not unique while another configured source was not fully read, so it credits nothing", () => {
  const inputs = inputsOf([ready("one", "work/x")], [{ root: "/r/one", state: "ok", cards: 1 }, { root: "/r/two", state: "partial", reason: "x", cards: 0 }])
  const lease = findings({ leases: [{ card: "work/x", state: "held", why: "w" }], inputs, now: NOW })
  assert.ok(lease.some((f) => f.kind === "unattended_work" && /ownership unverified/u.test(f.why)))
  const ending = findings({ endings: [noReady("work/x")], inputs, now: NOW })
  assert.ok(!ending.some((f) => f.kind === "ready_work_open"))
  assert.ok(ending.some((f) => f.kind === "unattended_work"))
})

test("2045-R8: a desk-qualified record is not credited while an unread source could hold another desk of that name", () => {
  for (const unread of [{ root: "/b/d", state: "unavailable", reason: "x", cards: 0 }, { root: "/b/crew", state: "partial", reason: "alias unread", cards: 0 }]) {
    const inputs = inputsOf([ready("d", "work/x", { root: "/a/d" })], [{ root: "/a/d", state: "ok", cards: 1 }, unread])
    const lease = findings({ leases: [{ card: "d/work/x", state: "held", why: "w" }], inputs, now: NOW })
    assert.ok(lease.some((f) => f.kind === "unattended_work" && /ownership unverified/u.test(f.why)))
    const ending = findings({ endings: [noReady("d/work/x")], inputs, now: NOW })
    assert.ok(!ending.some((f) => f.kind === "ready_work_open"))
  }
})

test("2045-R3: an in-progress step with no verified claim is unfinished work; a held claim quiets it", () => {
  const inputs = inputsOf([ready("d", "t/a", { work: "in_progress_steps", in_progress: ["b"] })])
  const none = findings({ inputs, now: NOW })
  assert.deepEqual(kinds(none), ["unattended_work:d:t/a"])
  assert.match(none[0].why, /in progress step b/u)
  assert.ok(findings({ leases: [{ card: "d/t/a", state: "lapsed", why: "w" }], inputs, now: NOW }).some((f) => f.kind === "unattended_work"))
  assert.ok(!findings({ leases: [{ card: "d/t/a", state: "held", why: "w" }], inputs, now: NOW }).some((f) => f.kind === "unattended_work"))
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
  ], [{ root: "/r/d", state: "partial", cards: 3 }, { root: "/r/e", state: "unavailable", reason: "ENOENT", cards: 0 }])
  const out = findings({ endings: [{ at: at(0) }, { card: "d/t/a", at: at(0) }, { card: 7, ending: {} }], inputs, now: NOW })
  assert.ok(out.some((f) => f.kind === "input_partial" && /partly read, so/u.test(f.why)))
  assert.ok(out.some((f) => f.kind === "input_unavailable" && /\(ENOENT\)/u.test(f.why)))
  assert.match(out.find((f) => f.card === "t/a").why, /in progress steps b, c/u)
  assert.match(out.find((f) => f.card === "t/one").why, /in progress step z,/u)
  assert.match(out.find((f) => f.kind === "card_unverified").why, /could not be judged: unreadable/u)
})
