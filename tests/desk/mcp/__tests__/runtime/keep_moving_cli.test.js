import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeTree } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import * as path from "node:path"
import childProcess, { execFileSync, spawnSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { fileURLToPath } from "node:url"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { endingsDir, progressOf } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"
import { ensureIdentity, loadIdentity, signHeartbeat, verifyHeartbeat } from "../../../../../plugins/desk/mcp/src/runtime/keeper-identity.js"
import { findings, keepersCheck, publish, readKeeperConfig } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const setup = () => {
  const state = scratch("kmcli-")
  const home = path.join(state, "ouroboros-skills", "desk", "drains")
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, XDG_STATE_HOME: state }
  const run = async (argv, now) => {
    const out = []; const err = []
    const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
    const code = await runDrainsCli({ argv, script: "drains", io, env, now })
    return { code, text: out.join("") + err.join("") }
  }
  return { state, home, env, run }
}

test("progress needs a card", async () => {
  assert.notEqual((await setup().run(["progress"])).code, 0)
})

test("stalled poll is independent of a broken keeper config", async () => {
  const { home, run } = setup()
  writeFileSync(path.join(home, "keepers.json"), "{ broken")
  const result = await run(["stalled", "poll"])
  assert.equal(result.code, 0)
  assert.match(result.text, /stalled nudges:/u)
  assert.doesNotMatch(result.text, /wake:/u)
  const invalid = await run(["keepers", "check"])
  assert.notEqual(invalid.code, 0)
  assert.match(invalid.text, /keepers\.json cannot be used/u)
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
  assert.match(ok.text, /unattended_work .*work\/x: .*not proof nobody is working on it/u)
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

test("installed keepers with reconcile off still report unattended work just like an omitted setting", async () => {
  const { home, run } = setup()
  const desk = scratch("kmcli-off-")
  mkdirSync(path.join(desk, "work", "resting"), { recursive: true })
  writeFileSync(path.join(desk, "work", "resting", "task.md"), "---\nstatus: paused\n---\n")
  mkdirSync(path.join(desk, "work", "repair"), { recursive: true })
  writeFileSync(path.join(desk, "work", "repair", "task.md"), "---\nstatus: processing\n---\n**Next step:** build\n")
  for (const reconcile of [undefined, { mode: "off" }, { mode: "off", launch: false, restart: false, routes: [], stallMinutes: 15 }]) {
    writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [], desks: [desk], session: "owner", reconcile }))
    const checked = await run(["keepers", "check"])
    assert.equal(checked.code, 0)
    assert.match(checked.text, /unattended_work .*work\/repair/u)
    assert.doesNotMatch(checked.text, /reconciliation|work\/resting/u)
    const poll = await run(["keepers", "poll"])
    assert.equal(poll.code, 0)
    const { wakes } = JSON.parse(poll.text)
    assert.equal(wakes.length, 1)
    assert.equal(wakes[0].session, "owner")
    assert.match(wakes[0].message, /unattended_work .*work\/repair/u)
  }
})

for (const mode of ["observe", "act"]) test(`keepers reject removed reconcile mode ${mode} before publishing a heartbeat`, async () => {
  const { home, env, run } = setup()
  for (const reconcile of [{ mode, routes: [["unused-host"]] }, { mode }]) {
    writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [], reconcile }))
    for (const action of ["check", "poll"]) {
      const result = await run(["keepers", action])
      assert.equal(result.code, 1)
      assert.match(result.text, /card restarter.*removed/iu)
      assert.ok(result.text.includes(mode))
      assert.match(result.text, /Fix: Remove .*reconcile.*keepers\.json/iu)
      assert.match(result.text, /drains keepers check/u)
      assert.doesNotMatch(result.text, /heartbeat shown|reconcile\.routes/u)
      assert.equal(existsSync(path.join(path.dirname(endingsDir(env)), "heartbeats")), false)
    }
  }
})

test("keepers refuse malformed reconcile settings, including non-boolean switches in off mode", () => {
  const file = path.join(scratch("kmcli-bad-"), "keepers.json")
  for (const reconcile of [null, false, "off", [], {}, { mode: "typo" }, { mode: "off", launch: 1 }, { mode: "off", restart: "false" }]) {
    writeFileSync(file, JSON.stringify({ peers: [], reconcile }))
    assert.throws(() => readKeeperConfig(file), error => /reconcile\.(mode|launch|restart)/u.test(error.keepersConfigInvalid))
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
    const run = (peer) => keepersCheck({ config: { host: null, repo: null, peers: [{ publicKey: identity.publicKey, ...peer }] }, heartbeatDir: dir, endings: [], now, clock: () => now })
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
  const r = await keepersCheck({ config: { host: "laptop", repo: noRemote, peers: [] }, heartbeatDir: dir, endings: [], now })
  assert.match(r.status[0], /locally only/)
})

test("a refused heartbeat push keeps the hook's diagnosis after an empty remote line", { timeout: 30_000 }, () => {
  checkRefusedPush("echo >&2\necho 'author email refused: keeper@localhost https://marker.invalid/omit-url token=omit-value Authorization: Bearer omit-header' >&2", "author email refused")
})

test("a refused heartbeat push reports Git's rejection after the destination when the hook is silent", { timeout: 30_000 }, () => {
  checkRefusedPush("", "pre-receive hook declined")
})

function heartbeatRepo(peerAt) {
  const { home, env, run } = setup()
  const repo = path.join(home, "clone")
  const bare = path.join(home, "origin.git")
  const options = { env: { ...env, GIT_ALLOW_PROTOCOL: "file", LC_ALL: "C" }, encoding: "utf8", timeout: 8_000 }
  execFileSync("git", ["init", "-q", "--bare", bare], options)
  execFileSync("git", ["init", "-q", repo], options)
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare], options)
  ensureIdentity(path.join(home, "keeper-identity"))
  if (peerAt !== undefined) {
    const { publicKey } = ensureIdentity(path.join(home, "peer"))
    assert.equal(publish({ repo, host: "peer", now: peerAt, identity: loadIdentity(path.join(home, "peer")) }), true)
    writeFileSync(path.join(home, "keepers.json"), JSON.stringify({
      host: "mini", repo, session: "owner", peers: [{ host: "peer", publicKey }], desks: [scratch("empty-desk-")],
    }))
  }
  return { home, repo, bare, options, run }
}

// A setting that changes how Git makes a commit, so the keeper leaves its heartbeat's commit to Git.
const leaveCommitsToGit = (repo, options) => execFileSync("git", ["-C", repo, "config", "i18n.commitEncoding", "UTF-8"], options)

function interceptKeeperGit(t, repo, handle) {
  const spawn = childProcess.spawnSync
  const stub = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    const run = () => spawn(command, args, options)
    return command === "git" && args[1] === repo ? handle(args.slice(2), run, options) : run()
  })
  syncBuiltinESMExports()
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports() })
}

function checkRefusedPush(output, reason) {
  const { home, repo, bare, options } = heartbeatRepo()
  const cli = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
  const hook = path.join(bare, "hooks", "pre-receive")
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, `#!/bin/sh\n${output}\nexit 1\n`, { mode: 0o755 })
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "mini", repo, session: "owner" }))
  const state = path.join(home, "keepers-state.json")
  const run = verb => {
    const result = execFileSync(process.execPath, [cli, "keepers", verb], options)
    assert.doesNotMatch(result, /omit-|marker\.invalid|refs\/heartbeats|--stdin/u)
    const saved = path.join(home, `${verb}.json`)
    writeFileSync(saved, result)
    return JSON.parse(readFileSync(saved, "utf8"))
  }
  const expected = new RegExp(`git push.*exit 1.*no timeout.*${reason}.*drains keepers check`, "iu")
  for (const verb of ["check", "poll"]) {
    const result = run(verb)
    const own = result.findings.find(f => f.kind === "own_heartbeat_unpublished")
    assert.match(own.why, expected)
    assert.match(result.status.join("\n"), expected)
    const { message, ...failure } = own.publicationFailure
    assert.deepEqual(failure, { step: "push", timedOut: false, exitCode: 1 })
    assert.ok(message.includes(reason))
    if (verb === "check") assert.equal(existsSync(state), false)
    else {
      assert.match(result.wakes[0].message, expected)
      assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).publicationFailure, own.publicationFailure)
    }
  }
  writeFileSync(hook, "#!/bin/sh\nexit 0\n")
  assert.ok(!run("poll").findings.some(f => f.kind === "own_heartbeat_unpublished"))
  assert.ok(!("publicationFailure" in JSON.parse(readFileSync(state, "utf8"))))
}

test("keepers check and poll judge a peer at the end of its Git read without retiming this host's heartbeat", async t => {
  const start = Date.parse("2026-12-24T13:00:00Z")
  const { home, repo, run } = heartbeatRepo(start + 1_000)
  let time
  interceptKeeperGit(t, repo, ([step], execute) => {
    const result = execute()
    if (step === "cat-file") time += 1_000
    return result
  })
  for (const verb of ["check", "poll"]) {
    time = start
    const { code, text } = await run(["keepers", verb], () => time)
    assert.equal(code, 0)
    const result = JSON.parse(text)
    assert.deepEqual(result.findings, [])
    if (verb === "poll") {
      assert.equal(result.at, "2026-12-24T13:00:00.000Z")
      assert.deepEqual(result.wakes, [])
    }
    assert.equal(JSON.parse(readFileSync(path.join(home, "..", "heartbeats", "mini.json"), "utf8")).at, "2026-12-24T13:00:00.000Z")
  }
})

test("a heartbeat starts Git once, for its push, and a keeper that reads it with Git verifies it", t => {
  const { home, repo, bare, options } = heartbeatRepo()
  const identity = loadIdentity(path.join(home, "keeper-identity"))
  const started = []
  interceptKeeperGit(t, repo, (args, execute) => { started.push(args[0]); return execute() })
  const now = Date.parse("2026-12-24T13:00:00Z")
  assert.equal(publish({ repo, host: "mini", identity, now, context: "here" }), true)
  assert.deepEqual(started, ["push"])
  const git = (...args) => execFileSync("git", ["-C", bare, ...args], options)
  assert.equal(git("ls-tree", "--name-only", "refs/heartbeats/mini"), "heartbeat.json\n")
  assert.equal(git("log", "--format=%P|%s", "refs/heartbeats/mini"), "|heartbeat mini\n")
  const { publicKey } = ensureIdentity(path.join(home, "keeper-identity"))
  const raw = git("cat-file", "-p", "refs/heartbeats/mini:heartbeat.json")
  assert.deepEqual(verifyHeartbeat({ raw, host: "mini", publicKey, context: "here" }), { ok: true, at: now })
})

test("only the schedule that runs a keeper can give its push and read-back longer, and the other Git calls keep their limit", async t => {
  const { home, repo, options, run } = heartbeatRepo()
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "mini", repo, session: "owner" }))
  leaveCommitsToGit(repo, options)
  const before = process.env.DESK_KEEPER_PUSH_TIMEOUT_MS
  t.after(() => { if (before === undefined) delete process.env.DESK_KEEPER_PUSH_TIMEOUT_MS; else process.env.DESK_KEEPER_PUSH_TIMEOUT_MS = before })
  let limits
  interceptKeeperGit(t, repo, (args, execute, options) => {
    const step = args.find(arg => ["push", "ls-remote", "commit-tree"].includes(arg))
    if (step && !args.includes("--get-url")) limits[step] = options.timeout
    return step === "push" ? { status: null, error: { code: "ETIMEDOUT" } } : execute()
  })
  for (const [asked, given] of [["", 30], ["90000", 90], ["5000", 30], ["soon", 30], ["9000000", 300]]) {
    process.env.DESK_KEEPER_PUSH_TIMEOUT_MS = asked
    limits = {}
    const { text } = await run(["keepers", "check"])
    assert.deepEqual(limits, { "commit-tree": 30_000, push: given * 1000, "ls-remote": given * 1000 })
    assert.match(JSON.parse(text).findings.find(f => f.kind === "own_heartbeat_unpublished").why, new RegExp(`git push timed out after ${given} seconds`, "u"))
  }
})

test("a lost push reply checks the push destination once and keeps the peer's silence actionable", async t => {
  const now = Date.parse("2026-12-24T13:00:00Z")
  const { home, repo, options, run } = heartbeatRepo(now - 1_800_000)
  const destination = path.join(home, "push-only.git")
  execFileSync("git", ["init", "-q", "--bare", destination], options)
  execFileSync("git", ["-C", repo, "remote", "set-url", "--push", "origin", destination], options)
  const replies = [{ status: null, error: { code: "ETIMEDOUT" } }, { status: 1 }, { status: 0, error: { code: "EIO" } }]
  let pushes = 0
  let reads = 0
  interceptKeeperGit(t, repo, (args, execute) => {
    const result = execute()
    if (args[0] === "push") {
      assert.equal(result.status, 0)
      return replies[pushes++] ?? result
    }
    if (args[0] === "ls-remote" && !args.includes("--get-url")) reads++
    return result
  })
  for (const verb of ["poll", "check"]) {
    const { code, text } = await run(["keepers", verb], () => now)
    assert.equal(code, 0)
    const result = JSON.parse(text)
    assert.deepEqual(result.findings.map(f => f.kind), ["peer_silent"])
    if (verb === "poll") {
      assert.equal(result.wakes.length, 1)
      assert.match(result.wakes[0].message, /peer_silent/u)
    }
  }
  const identity = loadIdentity(path.join(home, "keeper-identity"))
  assert.equal(publish({ repo, host: "mini", identity, now: now + 1 }), true)
  assert.deepEqual({ pushes, reads }, { pushes: 3, reads: 3 })
  assert.equal(publish({ repo, host: "mini", identity, now: now + 2 }), true)
  assert.deepEqual({ pushes, reads }, { pushes: 4, reads: 3 })
})

test("a push address that resolves to another remote or to multiple destinations cannot confirm delivery", t => {
  const { home, repo, bare, options } = heartbeatRepo()
  const args = { repo, host: "mini", identity: loadIdentity(path.join(home, "keeper-identity")), now: Date.now() }
  execFileSync("git", ["-C", repo, "remote", "add", "other", bare], options)
  execFileSync("git", ["-C", repo, "remote", "set-url", "--push", "origin", "other"], options)
  let reads = 0
  interceptKeeperGit(t, repo, (args, execute) => {
    if (args[0] === "push") return { status: 1 }
    if (args[0] === "ls-remote" && !args.includes("--get-url")) reads++
    return execute()
  })
  assert.equal(publish(args), false)
  execFileSync("git", ["-C", repo, "remote", "set-url", "--add", "--push", "origin", bare], options)
  assert.equal(publish(args), false)
  assert.equal(reads, 0, "never query the wrong repository or just one of several")
})

test("readback requires a single full SHA-1 or SHA-256 commit ID even when Git echoes a malformed ID", t => {
  const { home, repo, options } = heartbeatRepo()
  const identity = loadIdentity(path.join(home, "keeper-identity"))
  const ref = "refs/heartbeats/mini"
  leaveCommitsToGit(repo, options)
  const sha1 = "a".repeat(40)
  const sha256 = "b".repeat(64)
  let id
  interceptKeeperGit(t, repo, (args, execute) => {
    if (args.includes("commit-tree")) return { status: 0, stdout: `${id}\n` }
    if (args[0] === "push") return { status: 1, stderr: "lost reply" }
    if (args[0] === "ls-remote" && !args.includes("--get-url")) return { status: 0, stdout: `${id}\t${ref}\n` }
    return execute()
  })
  const ids = [sha1, sha256, `${sha1}\t${ref}\n${sha1}`, `${sha1}a`, "z".repeat(40)]
  assert.deepEqual(ids.map(value => {
    id = value
    return publish({ repo, host: "mini", identity, now: 1_000 })
  }), [true, true, false, false, false])
})

test("an unconfirmed push keeps its sanitized timeout through missing, mismatched and unreadable refs", async t => {
  const { home, repo, run } = heartbeatRepo()
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "mini", repo, session: "owner" }))
  const ref = "refs/heartbeats/mini"
  let commit
  let reads = 0
  let reply
  interceptKeeperGit(t, repo, (args, execute) => {
    if (args[0] === "push") {
      commit = args.at(-1).slice(1).split(":")[0]
      return { status: null, error: { code: "ETIMEDOUT" }, stderr: "fatal: lost reply token=omit-secret" }
    }
    if (args[0] !== "ls-remote" || args.includes("--get-url")) return execute()
    reads++
    return reply ? reply(`${commit}\t${ref}\n`) : execute()
  })
  const replies = [
    null,
    () => ({ status: 0, stdout: `${"a".repeat(40)}\t${ref}\n` }),
    line => ({ status: 0, stdout: line.replace("mini", "mini-other") }),
    line => ({ status: 0, stdout: line + line }),
    line => ({ status: 128, stdout: line, stderr: "omit-lookup" }),
    line => ({ status: 0, stdout: line, error: { code: "ETIMEDOUT" } }),
    () => { throw new Error("omit-address") },
  ]
  for (reply of replies) {
    const { code, text } = await run(["keepers", "poll"])
    assert.equal(code, 0)
    assert.doesNotMatch(text, /omit-/u)
    const result = JSON.parse(text)
    const failure = result.findings.find(f => f.kind === "own_heartbeat_unpublished").publicationFailure
    assert.deepEqual(failure, { step: "push", timedOut: true, exitCode: null, message: "fatal: lost reply <redacted secret>" })
    assert.deepEqual(JSON.parse(readFileSync(path.join(home, "keepers-state.json"), "utf8")).publicationFailure, failure)
    assert.match(result.wakes[0].message, /git push timed out .*lost reply/u)
  }
  assert.equal(reads, replies.length)
})

test("a heartbeat timeout reports the actual step without inventing an exit code or rearming the session", async t => {
  const { home, run } = setup()
  const repo = path.join(home, "repo")
  execFileSync("git", ["init", "-q", "--bare", repo], { timeout: 8_000 })
  ensureIdentity(path.join(home, "keeper-identity"))
  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "mini", repo, session: "owner" }))
  let step = "mktree"
  interceptKeeperGit(t, repo, (args, execute, options) => {
    if (!args.includes(step)) return execute()
    if (step === "hash-object") return { status: null, signal: "SIGTERM", stderr: null }
    if (step === "mktree") return {
      status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT", message: "omit-command" },
      stdout: "omit-output", stderr: `trace: built-in: git mktree omit-args\n${options.input}fatal: cannot write tree token=omit-short ${"slow ".repeat(200)}omit-tail`,
    }
    return { status: 128, stderr: "fatal: invalid author", stdout: "" }
  })
  const poll = async () => {
    const result = await run(["keepers", "poll"])
    assert.equal(result.code, 0)
    assert.doesNotMatch(result.text, /omit-|exit null|--stdin|heartbeat\.json/u)
    return JSON.parse(result.text)
  }
  const first = await poll()
  assert.match(first.status.join("\n"), /git mktree timed out.*cannot write tree/u)
  const failure = first.findings.find(f => f.kind === "own_heartbeat_unpublished").publicationFailure
  assert.equal(failure.step, "mktree")
  assert.equal(failure.timedOut, true)
  assert.equal(failure.exitCode, null)
  assert.match(failure.message, /cannot write tree/u)
  assert.ok(failure.message.length <= 240)
  const saved = () => JSON.parse(readFileSync(path.join(home, "keepers-state.json"), "utf8")).publicationFailure
  assert.deepEqual(saved(), failure)
  const id = first.wakes[0].id
  await run(["keepers", "ack", "--wake", id, "--error", "offline"])
  step = "commit-tree"
  const retry = await poll()
  assert.equal(retry.wakes[0].id, id)
  assert.match(retry.wakes[0].message, /git commit-tree.*exit 128.*invalid author/u)
  assert.deepEqual(saved(), { step: "commit-tree", timedOut: false, exitCode: 128, message: "fatal: invalid author" })
  await run(["keepers", "ack", "--wake", id])
  step = "hash-object"
  const quiet = await poll()
  assert.deepEqual(quiet.wakes, [])
  assert.match(quiet.status.join("\n"), /git hash-object.*no exit code.*no timeout/u)
  assert.deepEqual(saved(), { step: "hash-object", timedOut: false, exitCode: null, message: "Git wrote no error message" })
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

test("a peer ssh alias is needed to read over ssh, and a ssh read of a bad name is refused", async () => {
  const now = Date.parse("2026-11-26T12:00:00Z")
  const r = await keepersCheck({ config: { host: null, repo: null, peers: [{ host: "x y", ssh: "alias" }, { host: "m" }] }, heartbeatDir: tmpdir(), endings: [], now, read: undefined })
  assert.equal(r.findings.length, 2)
})

test("a finding with a card names it in the status line", async () => {
  const r = await keepersCheck({ config: { host: null, repo: null, peers: [] }, heartbeatDir: tmpdir(), endings: [{ card: "t/c", at: new Date().toISOString(), ending: { kind: "unverified", why: "w" } }], now: Date.now() })
  assert.match(r.status.join("\n"), /unverified_end t\/c: /)
})
