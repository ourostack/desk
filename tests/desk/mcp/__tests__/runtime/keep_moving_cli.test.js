import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { claimCard, leasePaths, leaseStatus } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { endingsDir, progressOf } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"
import { ensureIdentity, loadIdentity, signHeartbeat } from "../../../../../plugins/desk/mcp/src/runtime/keeper-identity.js"
import { findings, keepersCheck, publish, readKeeperConfig } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const setup = () => {
  const state = scratch("kmcli-")
  const home = path.join(state, "ouroboros-skills", "desk", "drains")
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, XDG_STATE_HOME: state }
  const run = async (argv) => {
    const out = []; const err = []
    const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
    const code = await runDrainsCli({ argv, script: "drains", io, env })
    return { code, text: out.join("") + err.join("") }
  }
  return { state, home, env, run }
}

test("leases take and status work through the CLI; a claim needs a card and an owner", async () => {
  const { run } = setup()
  const taken = await run(["leases", "take", "--card", "t/c", "--owner", "s1"])
  assert.equal(taken.code, 0)
  assert.match(taken.text, /claimed by s1/)
  assert.match((await run(["leases", "status"])).text, /t\/c: unknown/)
  for (const argv of [["leases", "take", "--owner", "s"], ["leases", "take", "--card", "c"], ["progress"]]) assert.notEqual((await run(argv)).code, 0)
  const bad = await run(["leases", "take", "--card", "t/c", "--owner", " "])
  assert.notEqual(bad.code, 0)
  assert.match(bad.text, /needs both a card and the session/)
})

test("a corrupted claims.json stops the lease commands instead of reading as no claims", async () => {
  const { home, run } = setup()
  writeFileSync(path.join(home, "claims.json"), "{not json")
  for (const argv of [["leases", "status"], ["leases", "take", "--card", "a", "--owner", "b"]]) {
    const r = await run(argv)
    assert.notEqual(r.code, 0)
    assert.match(r.text, /claims\.json cannot be read/)
  }
})

test("a failure that is not a corrupted claims.json is not hidden behind that message", { skip: process.platform === "win32" }, async () => {
  const { home, run } = setup()
  chmodSync(home, 0o555)
  try {
    const r = await run(["leases", "take", "--card", "a", "--owner", "b"]).catch((e) => ({ code: 1, text: String(e) }))
    assert.notEqual(r.code, 0)
    assert.doesNotMatch(r.text, /claims\.json cannot be read/)
  } finally { chmodSync(home, 0o755) }
})

test("keepers check runs from keepers.json and refuses a config it cannot read", async () => {
  const { home, run } = setup()
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [{ host: "mini" }] }))
  const ok = await run(["keepers", "check"])
  assert.equal(ok.code, 0)
  assert.match(ok.text, /laptop: heartbeat shown/)
  assert.match(ok.text, /peer_unverifiable/)
  assert.match(ok.text, /own_heartbeat_unpublished/)
  const dir = await run(["keepers", "check", "--config", home])
  assert.notEqual(dir.code, 0)
  assert.match(dir.text, /cannot be used/)
})

test("keepers check reads config.desks: it flags unfinished work, says an unreadable desk is unavailable, and refuses a bad desks value", async () => {
  const { home, run } = setup()
  const desk = scratch("kmdesk-")
  mkdirSync(path.join(desk, "work", "x"), { recursive: true })
  writeFileSync(path.join(desk, "work", "x", "task.md"), "---\nstatus: active\n---\n\n**Next step:** build it\n")
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: null, peers: [], desks: [desk, path.join(desk, "missing")] }))
  const ok = await run(["keepers", "check"])
  assert.equal(ok.code, 0)
  assert.match(ok.text, /unattended_work .*work\/x: .*no verified active claim/u)
  assert.match(ok.text, /input_unavailable/u)
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ peers: [] }))
  assert.match((await run(["keepers", "check"])).text, /inputs_unconfigured/u)
  for (const desks of ["x", ["relative/path"], [1]]) {
    writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ peers: [], desks }))
    const bad = await run(["keepers", "check"])
    assert.notEqual(bad.code, 0)
    assert.match(bad.text, /desks/u)
    assert.match(bad.text, /Repair keepers\.json/u)
  }
})

// Issue #2063: a ledger path that is not a folder is an error for each consumer, never "no endings".
test("a turn-end ledger that cannot be read stops drains progress and keepers check with exit 1 and names the path", { skip: process.platform === "win32" }, async () => {
  const { home, state, run } = setup()
  const ledger = endingsDir({ XDG_STATE_HOME: state })
  writeFileSync(ledger, "not a folder")
  const progress = await run(["progress", "--card", "t/c"])
  assert.equal(progress.code, 1)
  assert.match(progress.text, /turn-end-ledger-unreadable|turn-end ledger/)
  assert.ok(progress.text.includes(ledger) && /ENOTDIR/.test(progress.text))
  assert.doesNotMatch(progress.text, /0 shipped/)
  assert.equal((await run(["keepers", "identity"])).code, 0)
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [] }))
  const check = await run(["keepers", "check"])
  assert.equal(check.code, 1)
  assert.ok(check.text.includes(ledger) && /ENOTDIR/.test(check.text))
  assert.doesNotMatch(check.text, /heartbeat shown/)
  assert.equal(existsSync(path.join(path.dirname(ledger), "heartbeats")), false)
})

// Issue #2067: an untrusted ledger path stops progress and keepers check, and forged/mismatched records never clear findings.
test("an untrusted turn-end ledger stops drains progress and keepers check with exit 1, and forged mismatched records do not clear findings", { skip: process.platform === "win32" }, async () => {
  const { home, state, run } = setup()
  const ledger = endingsDir({ XDG_STATE_HOME: state })
  mkdirSync(ledger, { recursive: true, mode: 0o700 })
  chmodSync(ledger, 0o777)
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [] }))
  const badProgress = await run(["progress", "--card", "t/c"])
  assert.equal(badProgress.code, 1)
  assert.match(badProgress.text, /turn-end-ledger-untrusted|is untrusted/)
  const badCheck = await run(["keepers", "check"])
  assert.equal(badCheck.code, 1)
  assert.match(badCheck.text, /turn-end-ledger-untrusted|is untrusted/)
  assert.equal(existsSync(path.join(path.dirname(ledger), "heartbeats")), false)

  chmodSync(ledger, 0o700)
  writeFileSync(path.join(ledger, "real-session.jsonl"), `${JSON.stringify({ session: "real-session", host: "copilot", at: "2026-11-26T10:00:00.000Z", card: "t/c", ending: { kind: "unverified", why: "no closure" } })}\n`, { mode: 0o600 })
  // Stray / mismatched forged ending with newer timestamp must be ignored so unverified_end stays surfaced.
  writeFileSync(path.join(ledger, "forged.jsonl"), `${JSON.stringify({ session: "real-session", host: "copilot", at: "2026-11-26T11:00:00.000Z", card: "t/c", ending: { kind: "no_ready_work", checked: "fake" } })}\n`, { mode: 0o600 })
  const checked = await run(["keepers", "check"])
  assert.equal(checked.code, 0)
  assert.match(checked.text, /unverified_end/)
})

test("keepers identity prints only the public half, keeps the key on repeat, and keepers check then signs and pins", { skip: process.platform === "win32" }, async () => {
  const { home, run } = setup()
  const first = await run(["keepers", "identity"])
  assert.equal(first.code, 0)
  assert.match(first.text, /created this host's keeper identity/)
  const pub = /publicKey: ([A-Za-z0-9+/=]+)/.exec(first.text)[1]
  assert.doesNotMatch(first.text, /PRIVATE/)
  const again = await run(["keepers", "identity"])
  assert.match(again.text, /already exists and was kept/)
  assert.ok(again.text.includes(pub))
  const dir = path.join(home, "keeper-identity")
  assert.equal(loadIdentity(dir).publicKey, pub)
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [{ host: "mini", publicKey: pub }, { host: "mini", publicKey: pub }] }))
  const dup = await run(["keepers", "check"])
  assert.notEqual(dup.code, 0)
  assert.match(dup.text, /more than once/)
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [{ host: "mini", publicKey: pub }] }))
  assert.match((await run(["keepers", "check"])).text, /own key/)
  chmodSync(path.join(dir, "private.pem"), 0o644)
  const bad = await run(["keepers", "identity"])
  assert.notEqual(bad.code, 0)
  assert.match(bad.text, /readable by others/)
  assert.notEqual((await run(["keepers", "check"])).code, 0)
})

const withGh = async (script, fn) => {
  const dir = scratch("fakegh-")
  writeFileSync(path.join(dir, "gh"), `#!/bin/sh\n${script}\n`)
  chmodSync(path.join(dir, "gh"), 0o755)
  const before = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${before}`
  try { return await fn() } finally { process.env.PATH = before }
}

test("keepers check leaves an owned-system fix visible until an explicitly associated PR is confirmed merged on GitHub (#2044)", { skip: process.platform === "win32" }, async () => {
  const { state, run } = setup()
  const now = Date.now()
  const time = (minutes) => new Date(now + minutes * 60_000).toISOString()
  const dir = path.join(state, "ouroboros-skills", "desk", "turn-ends")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const writeLedger = (rows) => writeFileSync(path.join(dir, "lane.jsonl"), rows.map((e) => JSON.stringify({ session: "lane", host: "copilot", ...e })).join("\n"), { mode: 0o600 })
  const ciWait = { card: "t/c", at: time(-120), ending: { kind: "waiting", on: "CI", wake: "wake", expires: time(-60), blocks: "merge" } }
  const relWait = { card: "t/c", at: time(-110), ending: { kind: "waiting", on: "release", wake: "wake", expires: time(-50), blocks: "ship" } }
  // Unassociated merged PR retains both CI and release.
  writeLedger([ciWait, relWait, { card: "t/c", at: time(-20), ending: { kind: "done", shipped: "https://github.com/o/r/pull/9" } }])
  const unassociated = await withGh(`printf 'MERGED\\t${time(-30)}\\n'`, () => run(["keepers", "check"]))
  assert.equal(unassociated.code, 0)
  assert.match(unassociated.text, /fix_system t\/c: its wait on CI/)
  assert.match(unassociated.text, /fix_system t\/c: its wait on release/)

  // Associated PR that is open or unavailable retains CI and surfaces unverified_end.
  writeLedger([ciWait, relWait, { card: "t/c", at: time(-20), ending: { kind: "done", shipped: "https://github.com/o/r/pull/9", fixes: "CI" } }])
  const open = await withGh("printf 'OPEN\\t\\n'", () => run(["keepers", "check"]))
  assert.equal(open.code, 0)
  assert.match(open.text, /fix_system t\/c: its wait on CI/)
  assert.match(open.text, /not merged/)
  const unavailable = await withGh("exit 1", () => run(["keepers", "check"]))
  assert.equal(unavailable.code, 0)
  assert.match(unavailable.text, /fix_system t\/c: its wait on CI/)
  assert.match(unavailable.text, /GitHub could not confirm it/)

  // Associated merged PR clears only CI and retains release.
  const merged = await withGh(`printf 'MERGED\\t${time(-30)}\\n'`, () => run(["keepers", "check"]))
  assert.equal(merged.code, 0)
  assert.doesNotMatch(merged.text, /its wait on CI/)
  assert.match(merged.text, /fix_system t\/c: its wait on release/)
})

test("keepers poll and ack deliver bounded wakes through the CLI with retry on error (#2046)", async () => {
  const { home, state, run } = setup()
  const desk = scratch("kpdesk-")
  mkdirSync(path.join(desk, "work", "x"), { recursive: true })
  writeFileSync(path.join(desk, "work", "x", "task.md"), "---\nstatus: active\n---\n\n**Next step:** finish it\n")
  const customState = path.join(home, "custom-keepers-state.json")
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: null, peers: [], session: "lead-session-1", desks: [desk] }))

  const first = await run(["keepers", "poll", "--state", customState])
  assert.equal(first.code, 0)
  const parsed1 = JSON.parse(first.text)
  assert.equal(parsed1.wakes.length, 1)
  assert.equal(parsed1.wakes[0].session, "lead-session-1")
  assert.match(parsed1.wakes[0].message, /unattended_work .*work\/x/)

  const errAck = await run(["keepers", "ack", "--wake", parsed1.wakes[0].id, "--error", "busy", "--state", customState])
  assert.equal(errAck.code, 0)
  assert.match(errAck.text, /stays offered/)

  const retry = await run(["keepers", "poll", "--state", customState])
  assert.equal(retry.code, 0)
  assert.equal(JSON.parse(retry.text).wakes[0].id, parsed1.wakes[0].id)

  const okAck = await run(["keepers", "ack", "--wake", parsed1.wakes[0].id, "--state", customState])
  assert.equal(okAck.code, 0)
  assert.equal(JSON.parse(okAck.text).changed, true)

  const quiet = await run(["keepers", "poll", "--state", customState])
  assert.equal(quiet.code, 0)
  assert.deepEqual(JSON.parse(quiet.text).wakes, [])
  assert.ok(state)
})

test("a lease reads GitHub push events, and a failed lookup counts as unknown rather than no push", { skip: process.platform === "win32" }, async () => {
  const { home, env } = setup()
  const cop = scratch("cop-km-")
  env.COPILOT_HOME = cop
  mkdirSync(path.join(cop, "session-state", "s1"), { recursive: true })
  writeFileSync(path.join(cop, "session-state", "s1", "events.jsonl"), `${JSON.stringify({ type: "user.message", timestamp: "2026-11-26T08:00:00.000Z" })}\n`)
  const paths = leasePaths({ env })
  const NOW = Date.parse("2026-11-26T12:00:00Z")
  const t = (iso) => Date.parse(iso)
  await claimCard({ paths, card: "t/c", owner: "s1", repo: "o/r", branch: "b", now: t("2026-11-26T08:00:00Z"), env, push: () => null })
  const state = async (script) => withGh(script, async () => (await leaseStatus({ paths, now: NOW, env: { ...env, PATH: process.env.PATH } })).leases[0])
  const recentPush = JSON.stringify([{ type: "PushEvent", payload: { ref: "refs/heads/b" }, created_at: "2026-11-26T11:59:00Z" }])
  assert.equal((await state(`printf '%s' '${recentPush}'`)).state, "held")
  assert.equal((await state("exit 1")).state, "unknown")
  assert.ok(home)
  // an unusable repo or branch skips the lookup
  await claimCard({ paths, card: "t/d", owner: "s1", repo: "bad repo", branch: "", now: NOW - 60_000, env, push: () => null })
  const all = await withGh("exit 1", async () => (await leaseStatus({ paths, now: NOW, env: { ...env, PATH: process.env.PATH } })).leases)
  assert.equal(all.length, 2)
})

test("a peer with an ssh alias is read over ssh, and an unusable alias or failed read is unverifiable", { skip: process.platform === "win32" }, async () => {
  const dir = scratch("fakessh-")
  const now = Date.parse("2026-11-26T12:00:00Z")
  const dirId = path.join(dir, "id")
  ensureIdentity(dirId)
  const identity = loadIdentity(dirId)
  writeFileSync(path.join(dir, "ssh"), `#!/bin/sh\ncat <<'EOF'\n${signHeartbeat({ identity, host: "mini", now: now - 60_000 })}EOF\n`)
  chmodSync(path.join(dir, "ssh"), 0o755)
  const before = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${before}`
  try {
    const run = (peer) => keepersCheck({ config: { host: null, repo: null, peers: [{ publicKey: identity.publicKey, ...peer }] }, heartbeatDir: dir, endings: [], leases: [], now })
    assert.equal((await run({ host: "mini", ssh: "aris-mac-mini" })).findings.length, 0)
    assert.equal((await run({ host: "mini", ssh: "bad alias" })).findings.length, 1)
    writeFileSync(path.join(dir, "ssh"), "#!/bin/sh\nexit 255\n")
    assert.equal((await run({ host: "mini", ssh: "aris-mac-mini" })).findings[0].kind, "peer_unverifiable")
  } finally { process.env.PATH = before }
})

test("the heartbeat publishes to a shared remote and says so when it cannot", async () => {
  const root = scratch("pub-")
  const bare = path.join(root, "origin.git")
  const clone = path.join(root, "clone")
  spawnSync("git", ["init", "-q", "--bare", bare], { windowsHide: true })
  spawnSync("git", ["init", "-q", clone], { windowsHide: true })
  spawnSync("git", ["-C", clone, "remote", "add", "origin", bare], { windowsHide: true })
  const now = Date.parse("2026-11-26T12:00:00Z")
  const idDir = path.join(root, "id")
  ensureIdentity(idDir)
  const identity = loadIdentity(idDir)
  assert.equal(publish({ repo: clone, host: "laptop", now, identity }), true)
  assert.equal(publish({ repo: clone, host: "laptop", now }), false)
  assert.equal(publish({ repo: path.join(root, "missing"), host: "laptop", now, identity }), false)
  assert.equal(publish({ repo: clone, host: "bad host", now, identity }), false)
  const dir = scratch("hb-")
  const noRemote = path.join(root, "bare-clone")
  spawnSync("git", ["init", "-q", noRemote], { windowsHide: true })
  const r = await keepersCheck({ config: { host: "laptop", repo: noRemote, peers: [] }, heartbeatDir: dir, endings: [], leases: [], now })
  assert.match(r.status[0], /locally only/)
})

test("odd configs, endings and acceptance records are each judged, never trusted", async () => {
  const f = path.join(scratch("cfg-"), "keepers.json")
  writeFileSync(f, JSON.stringify({ host: "bad host", repo: 5, peers: "none" }))
  assert.deepEqual(readKeeperConfig(f), { host: null, repo: null, peers: [] })
  writeFileSync(f, JSON.stringify({ host: "a", repo: "/r", peers: [{ host: "b" }, 3] }))
  assert.deepEqual(readKeeperConfig(f), { host: "a", repo: "/r", peers: [{ host: "b" }] })
  const NOW = Date.parse("2026-11-26T12:00:00Z")
  const e = (ending, card = "c") => ({ at: "2026-11-26T11:00:00Z", card, ending })
  assert.equal(findings({ endings: [{ card: 5, ending: {} }, { card: "n" }, e({ kind: "unverified" }), e({ kind: "unverified", why: "x" }, "d")], now: NOW }).length, 2)
  assert.equal(endingsDir({ HOME: "/h", XDG_STATE_HOME: "rel" }), path.join("/h", ".local", "state", "ouroboros-skills", "desk", "turn-ends"))
  assert.ok(endingsDir({}).endsWith(path.join("desk", "turn-ends")))
  const lookup = () => null
  const r = progressOf({ card: "c", lookup, endings: [{ card: "c" }, e({ kind: "waiting" }), e({ kind: "done" })], acceptance: [{ card: "z" }, { card: "c", passed: true, check: "x", version: "v1" }, { card: "c", passed: true, check: "x", version: "v2", at: "t" }, { card: "c", passed: true, check: "", version: "v" }, { card: "c", passed: true, check: "x", version: "" }, { card: "c", passed: false }, { card: "c", passed: true, check: 5, version: "v" }, { card: "c", passed: true, check: "x", version: 5 }] })
  assert.equal(r.count, 2)
  assert.equal(r.unverified.length, 6)
})

test("a lease judges an owner by its own history, and a missing gh binary does not falsely lapse an old claim", { skip: process.platform === "win32" }, async () => {
  const { env } = setup()
  const home = scratch("cop-")
  env.COPILOT_HOME = home
  const paths = leasePaths({ env })
  mkdirSync(path.dirname(paths.claims), { recursive: true })
  mkdirSync(path.join(home, "session-state", "s1"), { recursive: true })
  writeFileSync(path.join(home, "session-state", "s1", "events.jsonl"), `${JSON.stringify({ type: "user.message", timestamp: "2026-11-26T11:59:00.000Z" })}\n`)
  const NOW = Date.parse("2026-11-26T12:00:00Z")
  assert.equal((await claimCard({ paths, card: "t/c", owner: "s1", now: NOW - 60_000, env, push: () => null })).taken, true)
  const again = await claimCard({ paths, card: "t/c", owner: "s2", now: NOW, env, push: () => null })
  assert.equal(again.taken, false)
  assert.match(again.status[0], /held by s1/)
  assert.equal((await leaseStatus({ paths, now: NOW, env, push: () => null })).leases[0].state, "held")
  writeFileSync(paths.claims, JSON.stringify({ claims: 5 }))
  assert.deepEqual((await leaseStatus({ paths, now: NOW, env })).leases, [])
  writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/c", owner: "s1", repo: "o/r", branch: "b", claimedAt: "2026-11-26T11:59:00Z" }] }))
  const noGhEnv = { ...env, PATH: scratch("nogh-") }
  assert.equal((await leaseStatus({ paths, now: NOW, env: noGhEnv })).leases[0].state, "held")
  writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/c", owner: "s1", repo: "o/r", branch: "b", claimedAt: "2026-11-26T08:00:00Z" }] }))
  assert.equal((await leaseStatus({ paths, now: NOW, env: noGhEnv })).leases[0].state, "unknown")
})

test("a peer ssh alias is needed to read over ssh, and a ssh read of a bad name is refused", async () => {
  const now = Date.parse("2026-11-26T12:00:00Z")
  const r = await keepersCheck({ config: { host: null, repo: null, peers: [{ host: "x y", ssh: "alias" }, { host: "m" }] }, heartbeatDir: tmpdir(), endings: [], leases: [], now, read: undefined })
  assert.equal(r.findings.length, 2)
})

test("a finding with a card names it in the status line", async () => {
  const r = await keepersCheck({ config: { host: null, repo: null, peers: [] }, heartbeatDir: tmpdir(), endings: [], leases: [{ card: "t/c", state: "lapsed", why: "w" }], now: Date.now() })
  assert.match(r.status.join("\n"), /lease_lapsed t\/c: lapsed: w/)
})
