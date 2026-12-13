import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { claimCard, leasePaths, leaseRef, leaseStatus } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"

const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const setup = () => {
  const state = scratch("kmcli-")
  const home = path.join(state, "ouroboros-skills", "desk", "drains")
  const copilotHome = path.join(state, "copilot")
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, XDG_STATE_HOME: state, COPILOT_HOME: copilotHome }
  const run = async (argv, now) => {
    const out = []; const err = []
    const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
    const code = await runDrainsCli({ argv, script: "drains", io, env, ...(now ? { now: () => now } : {}) })
    return { code, text: out.join("") + err.join("") }
  }
  return { state, home, copilotHome, env, run }
}

test("leases take and status work through the CLI; a claim needs a card and an owner", async () => {
  const { copilotHome, run } = setup()
  const taken = await run(["leases", "take", "--card", "t/c", "--owner", "s1"])
  assert.equal(taken.code, 0)
  assert.match(taken.text, /claimed by s1/)
  // Missing local session history reports unknown instead of ownerless, and refuses takeover while fresh.
  assert.match((await run(["leases", "status"])).text, /t\/c: unknown/)
  const refused = await run(["leases", "take", "--card", "t/c", "--owner", "s2"])
  assert.equal(refused.code, 0)
  assert.match(refused.text, /takeover refused/)
  // Recording session.shutdown makes the claim ownerless so s2 can take over.
  mkdirSync(path.join(copilotHome, "session-state", "s1"), { recursive: true })
  writeFileSync(path.join(copilotHome, "session-state", "s1", "events.jsonl"), `${JSON.stringify({ type: "session.shutdown", timestamp: new Date().toISOString() })}\n`)
  assert.match((await run(["leases", "status"])).text, /t\/c: ownerless/)
  assert.match((await run(["leases", "take", "--card", "t/c", "--owner", "s2"])).text, /claimed by s2/)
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

test("leases CLI surfaces coded errors for corrupt keepers.json, peers without shared repo, unreachable authority and corrupt remote claims", async () => {
  const { home, run } = setup()
  writeFileSync(path.join(home, "keepers.json"), "{bad json")
  const badCfg = await run(["leases", "status"])
  assert.equal(badCfg.code, 1)
  assert.match(badCfg.text, /keepers\.json cannot be used/)

  writeFileSync(path.join(home, "keepers.json"), JSON.stringify({ host: "laptop", peers: [{ host: "mini" }] }))
  const needsRepo = await run(["leases", "take", "--card", "t/c", "--owner", "s1"])
  assert.equal(needsRepo.code, 1)
  assert.match(needsRepo.text, /without a shared repo/)

  const notRepo = scratch("not-repo-")
  const customConfig = path.join(home, "custom-keepers.json")
  writeFileSync(customConfig, JSON.stringify({ host: "laptop", repo: notRepo, peers: [] }))
  const unreachable = await run(["leases", "take", "--card", "t/c", "--owner", "s1", "--config", customConfig])
  assert.equal(unreachable.code, 1)
  assert.match(unreachable.text, /shared lease authority could not be reached/)

  // Shared Git remote with a corrupt claim ref reports leases-authority-invalid.
  const root = scratch("cli-git-")
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true })
  git(root, "init", "-q", "--bare", "origin.git")
  git(root, "clone", "-q", "origin.git", "clone")
  const clone = path.join(root, "clone")
  const blob = spawnSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: "{bad", encoding: "utf8", windowsHide: true }).stdout.trim()
  const tree = spawnSync("git", ["-C", clone, "mktree"], { input: `100644 blob ${blob}\tclaim.json\n`, encoding: "utf8", windowsHide: true }).stdout.trim()
  const commit = git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "bad").toString("utf8").trim()
  git(clone, "push", "-q", "origin", `+${commit}:${leaseRef("t/c")}`)
  writeFileSync(customConfig, JSON.stringify({ host: "laptop", repo: clone, peers: [] }))
  const corrupt = await run(["leases", "status", "--config", customConfig])
  assert.equal(corrupt.code, 1)
  assert.match(corrupt.text, /unreadable claim data/)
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

const withGh = async (script, fn) => {
  const dir = scratch("fakegh-")
  writeFileSync(path.join(dir, "gh"), `#!/bin/sh\n${script}\n`)
  chmodSync(path.join(dir, "gh"), 0o755)
  const before = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${before}`
  try { return await fn() } finally { process.env.PATH = before }
}

test("a lease reads GitHub push events, treats lookup failure as unknown and allows takeover only on verified expiry or shutdown", { skip: process.platform === "win32" }, async () => {
  const { copilotHome, env } = setup()
  const paths = leasePaths({ env })
  const NOW = Date.parse("2026-11-26T12:00:00Z")
  mkdirSync(path.join(copilotHome, "session-state", "s1"), { recursive: true })
  writeFileSync(path.join(copilotHome, "session-state", "s1", "events.jsonl"), `${JSON.stringify({ type: "user.message", timestamp: "2026-11-26T08:00:00.000Z" })}\n`)
  await claimCard({ paths, card: "t/c", owner: "s1", repo: "o/r", branch: "b", now: Date.parse("2026-11-26T08:00:00Z"), env, push: () => null })

  const state = async (script) => withGh(script, async () => (await leaseStatus({ paths, now: NOW, env: { ...env, PATH: process.env.PATH } })).leases[0])
  const pushJson = JSON.stringify([{ type: "PushEvent", payload: { ref: "refs/heads/b" }, created_at: "2026-11-26T11:59:00Z" }])
  assert.equal((await state(`printf '%s' '${pushJson}'`)).state, "held")
  assert.equal((await state("printf '[]'")).state, "lapsed")
  assert.equal((await state("exit 1")).state, "unknown")

  // A failed gh lookup refuses takeover of an old claim; an empty event list confirms expiry and allows takeover.
  const refused = await withGh("exit 1", () => claimCard({ paths, card: "t/c", owner: "s2", now: NOW, env: { ...env, PATH: process.env.PATH } }))
  assert.equal(refused.taken, false)
  assert.equal(refused.state, "unknown")

  // An unusable repo or branch skips the lookup and relies on claimedAt.
  await claimCard({ paths, card: "t/d", owner: "s1", repo: "bad repo", branch: "", now: NOW - 60_000, env, push: () => null })
  const all = await withGh("exit 1", async () => (await leaseStatus({ paths, now: NOW, env: { ...env, PATH: process.env.PATH } })).leases)
  assert.deepEqual(all.map((l) => [l.card, l.state]), [["t/c", "unknown"], ["t/d", "held"]])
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
  writeFileSync(paths.claims, JSON.stringify({ claims: [{ card: "t/c", owner: "s1", repo: "o/r", branch: "b", claimedAt: "2026-11-26T08:00:00Z" }] }))
  const noGhEnv = { ...env, PATH: scratch("nogh-") }
  assert.equal((await leaseStatus({ paths, now: NOW, env: noGhEnv })).leases[0].state, "unknown")
})


