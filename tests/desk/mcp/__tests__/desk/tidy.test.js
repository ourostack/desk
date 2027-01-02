// The one-time tidy (M4-5): tidyStatus is the `02-tidy-desk` migration's
// Detect predicate — organization findings in this session's own desk
// subtree, and no `tidy_version: 1` in its `_meta/organization.json`.
//
// Every test runs against a fixture desk in a temporary folder; nothing here
// ever reads or writes a real desk.

import { test, after } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkFakeRealRoot } from "../_fake_real_root.js"
import {
  HOLD_MAX_MS,
  ORGANIZATION_RECORD,
  TIDY_VERSION,
  heldReason,
  identityCachePath,
  organizationRecord,
  readOrganizationRecord,
  resolvePerson,
  runTidyStatusCli,
  tidySafetyProblem,
  tidyStatus,
  uncommittedPaths,
  writeOrganizationRecord,
  writeRecordProblem,
} from "../../../../../plugins/desk/mcp/src/desk/tidy.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { removeTreeSync } from "../_remove_tree.js"

// A path put into a regular expression: a Windows path holds backslashes.
const reEscape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
const noPosixBits = process.platform === "win32" ? "POSIX permission bits only: Windows has no execute-only directory or mode-000 file, so the read never fails" : false

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../plugins/desk/mcp")
const SCRIPT = path.join(mcpRoot, "scripts", "tidy-status.js")
const NOW = Date.parse("2026-09-25T00:00:00Z")
const RECENT = "2026-09-20T00:00:00Z"

const scratch = new Set()
after(() => {
  for (const dir of scratch) removeTreeSync(dir)
})

function tempDir(prefix = "desk-tidy-test-") {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)))
  scratch.add(dir)
  return dir
}

function write(root, rel, content) {
  const file = path.join(root, rel)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function initGit(root) {
  git(root, "init", "-q")
  git(root, "config", "user.name", "Fixture Owner")
  git(root, "config", "user.email", "fixture@example.com")
}

function cleanTrack(root, prefix = "") {
  write(root, `${prefix}billing-disputes/track.md`, "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  write(
    root,
    `${prefix}billing-disputes/refund-flow-cleanup/task.md`,
    `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\n---\n`,
  )
}

function messyTrack(root, prefix = "") {
  write(root, `${prefix}inbox/track.md`, "---\ntitle: inbox\n---\n")
  write(root, `${prefix}inbox/hi-please-fix-this/task.md`, `---\ntitle: hi\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  write(root, `${prefix}scratch-notes.txt`, "stray\n")
}

function soloDesk({ messy = true, git: withGit = true } = {}) {
  const root = tempDir()
  mkdirSync(path.join(root, "_meta"), { recursive: true })
  mkdirSync(path.join(root, "_archive"), { recursive: true })
  cleanTrack(root)
  if (messy) messyTrack(root)
  if (withGit) initGit(root)
  return root
}

function crewDesk() {
  const root = tempDir()
  write(root, "_meta/desks.md", "# Desks\n\n| alias | identity | path |\n|---|---|---|\n| alice | alice-login | desks/alice |\n| bob | Bob-Login | desks/bob |\n| | orphan | x |\n")
  cleanTrack(root, "desks/alice/")
  messyTrack(root, "desks/bob/")
  initGit(root)
  return root
}

// A single-owner hub: `_meta/desks.md` is a cross-desk routing registry, with
// its own "Solo desks" and "Crew desks" tables and no crew roster. Synthetic;
// only the shape (headings and columns) follows a real hub.
const HUB_REGISTRY = [
  "# Desks — this operator's desk registry",
  "",
  "## Solo desks (you own the whole desk)",
  "",
  "| desk | local path | repo | account | launch |",
  "|---|---|---|---|---|",
  "| work-desk | ~/work-desk | example-org/work-desk | example-login | desk-work |",
  "| home-desk | ~/home-desk | example/home-desk | example-home | desk-home |",
  "",
  "## Crew desks (shared; you write only your own desk)",
  "",
  "| crew | local path | repo | your alias | launch |",
  "|---|---|---|---|---|",
  "| example-crew | ~/crews/example | example-org/crew-workspace | alex | crew-example |",
  "",
  "## Notes",
  "",
  "Routing context only.",
  "",
].join("\n")

// A spoke desk: `_meta/desks.md` only points at its hub, with no table at all.
const SPOKE_POINTER = "# Desks — registry pointer (spoke desk)\n\nThe registry for this operator's desks lives in the hub desk.\n"

function registryDesk(registry, { messy = true } = {}) {
  const root = tempDir()
  write(root, "_meta/desks.md", registry)
  mkdirSync(path.join(root, "_archive"), { recursive: true })
  cleanTrack(root)
  if (messy) messyTrack(root)
  initGit(root)
  return root
}

// The script's own view of a desk: $DESK names it, as the Desk MCP would find it.
function status(root, extra = {}) {
  return tidyStatus({ env: { DESK: root }, homeDir: tempDir(), cwd: tempDir(), now: NOW, ...extra })
}

function io() {
  const out = { stdout: "", stderr: "" }
  return {
    out,
    io: {
      stdout: { write: (text) => { out.stdout += text } },
      stderr: { write: (text) => { out.stderr += text } },
    },
  }
}

// Background identity lookups Detect started, as [command, ...args]; none runs.
const backgrounds = []
const background = (command, args) => {
  backgrounds.push([command, ...args])
  return { unref() {} }
}

async function cli(argv, extra = {}) {
  const captured = io()
  const code = await runTidyStatusCli({ argv, env: {}, io: captured.io, homeDir: tempDir(), cwd: tempDir(), now: NOW, spawnBackground: background, ...extra })
  return { code, ...captured.out }
}


const noGh = () => {
  throw new Error("gh must not be called")
}

for (const association of ["activation", "DESK"]) {
  for (const context of [undefined, "", "   "]) {
    test(`launch association: tidy inspects saved ${association} desk rather than cwd with host context ${JSON.stringify(context)}`, async () => {
      const opened = soloDesk()
      const associated = soloDesk()
      write(associated, "associated-only.txt", "belongs to B\n")
      const home = tempDir()
      const env = { HOME: home }
      if (context !== undefined) env.CLAUDE_PROJECT_DIR = context
      if (association === "activation") {
        const config = path.join(home, "activation.json")
        writeFileSync(config, JSON.stringify({ schema_version: 1, desk: { root: associated } }))
        env.DESK_ACTIVATION_CONFIG = config
      } else {
        env.DESK = associated
      }
      const options = { env, cwd: opened, homeDir: home, spawnGh: noGh }
      const before = readFileSync(path.join(associated, "inbox/hi-please-fix-this/task.md"), "utf8")
      const inspected = tidyStatus({ ...options, now: NOW })
      assert.equal(inspected.root, associated)
      assert.equal(inspected.resolved.root, associated)
      assert.ok(inspected.findings.some((finding) => finding.path === "associated-only.txt"))
      const report = await cli(["--report", "--root", associated], options)
      assert.equal(report.code, 0, report.stdout)
      assert.ok(report.stdout.includes(`This session's own desk: ${associated}`))
      assert.equal(readFileSync(path.join(associated, "inbox/hi-please-fix-this/task.md"), "utf8"), before, "report does not edit cards")
      const refused = await cli(["--report", "--root", opened], options)
      assert.equal(refused.code, 1)
      assert.match(refused.stdout, /the Desk tools use .*but the tidy found/u)
      assert.ok(!refused.stdout.includes("This session's own desk:"), "a root mismatch must still refuse the report")
    })
  }
}

for (const association of ["unavailable activation", "unavailable DESK", "malformed activation"]) {
  test(`launch association: tidy refuses ${association} despite a valid cwd desk`, async () => {
    const opened = soloDesk()
    const home = tempDir()
    const missing = path.join(home, "missing-desk")
    const env = { HOME: home }
    if (association === "unavailable DESK") env.DESK = missing
    else {
      const config = path.join(home, "activation.json")
      writeFileSync(config, association === "malformed activation" ? "{" : JSON.stringify({ schema_version: 1, desk: { root: missing } }))
      env.DESK_ACTIVATION_CONFIG = config
    }
    for (const context of [undefined, "", "   "]) {
      const options = { env: { ...env, ...(context === undefined ? {} : { CLAUDE_PROJECT_DIR: context }) }, cwd: opened, homeDir: home, spawnGh: noGh }
      const inspected = tidyStatus({ ...options, now: NOW })
      assert.equal(inspected.root, null)
      assert.equal(inspected.resolved.root, null)
      const report = await cli(["--report", "--root", opened], options)
      assert.equal(report.code, 1)
      assert.ok(!report.stdout.includes("This session's own desk:"))
    }
  })
}

test("launch association: tidy binds the opened project desk over $DESK and keeps its mismatch guard intact", async () => {
  const opened = soloDesk()
  const associated = soloDesk()
  const options = { env: { CLAUDE_PROJECT_DIR: opened, DESK: associated }, cwd: associated, homeDir: tempDir(), spawnGh: noGh }
  assert.equal(tidyStatus({ ...options, now: NOW }).root, opened)
  assert.equal((await cli(["--report", "--root", opened], options)).code, 0)
  assert.equal((await cli(["--report", "--root", associated], options)).code, 1)
  // With an ordinary project folder, $DESK is the association, and a missing one refuses.
  const invalid = { ...options, env: { CLAUDE_PROJECT_DIR: tempDir(), DESK: path.join(associated, "missing") } }
  assert.equal(tidyStatus({ ...invalid, now: NOW }).root, null)
  assert.equal((await cli(["--report", "--root", opened], invalid)).code, 1)
})

test("launch association: tidy uses an unassociated cwd desk with absent or blank host context", () => {
  const opened = soloDesk()
  const home = tempDir()
  for (const context of [undefined, "", "   "]) {
    const env = { HOME: home, ...(context === undefined ? {} : { CLAUDE_PROJECT_DIR: context }) }
    assert.equal(tidyStatus({ env, cwd: opened, homeDir: home, now: NOW, spawnGh: noGh }).root, opened)
  }
})

// ── The Detect predicate ─────────────────────────────────────────────────

test("tidy is needed on a messy Git desk with no organization record", () => {
  const root = soloDesk()
  const result = status(root)
  assert.equal(result.applicable, true)
  assert.equal(result.needed, true)
  assert.equal(result.reason, "tidy needed")
  assert.equal(result.root, root)
  assert.equal(result.person, null)
  assert.equal(result.subtree, root)
  assert.equal(result.mismatch, false)
  assert.equal(result.tidy_version, null)
  assert.deepEqual(
    [...new Set(result.findings.map((f) => f.code))].sort(),
    ["loose_file", "name_prompt_like", "track_catch_all", "track_missing_scope"],
  )
})

test("tidy is not needed on a clean desk", () => {
  const result = status(soloDesk({ messy: false }))
  assert.equal(result.applicable, true)
  assert.equal(result.needed, false)
  assert.equal(result.reason, "nothing to tidy")
  assert.deepEqual(result.findings, [])
})

test("an MS Desk workspace MCP config, agency.toml at the desk root, never makes the tidy needed", () => {
  const root = soloDesk({ messy: false })
  write(root, "agency.toml", "[mcps.servers.example]\ncommand = \"node\"\n")
  const result = status(root)
  assert.equal(result.needed, false)
  assert.equal(result.reason, "nothing to tidy")
  assert.deepEqual(result.findings, [])
})

test("stale tasks alone never make the tidy needed, but the report still lists them", async () => {
  const root = soloDesk({ messy: false })
  write(root, "billing-disputes/old-refund-audit/task.md", "---\ntitle: old-refund-audit\nstatus: processing\nupdated: '2026-07-01T00:00:00Z'\n---\n")
  const result = status(root)
  assert.deepEqual(result.findings.map((f) => f.code), ["stale_task"])
  assert.equal(result.needed, false)
  assert.equal(result.reason, "nothing to tidy")
  const report = await cli(["--report"], { env: { DESK: root } })
  assert.equal(report.code, 0)
  assert.match(report.stdout, /^ {2}stale_task: billing-disputes\/old-refund-audit\/task\.md — .*\(reported only; the tidy leaves it alone\)$/m)
})

test("a stale quarantine entry alone never makes the tidy needed: the tidy deletes nothing and leaves ignored files where they are", () => {
  const root = soloDesk({ messy: false })
  const stale = path.join(root, "_cache", "stray-2026-07-01")
  mkdirSync(stale, { recursive: true })
  utimesSync(stale, new Date(NOW - 40 * 24 * 60 * 60 * 1000), new Date(NOW - 40 * 24 * 60 * 60 * 1000))
  const result = status(root)
  assert.deepEqual(result.findings.map((f) => f.code), ["stale_quarantine"])
  assert.equal(result.needed, false)
  assert.equal(result.reason, "nothing to tidy")
})

test("once the organization record says tidy_version 1 or later, the desk is not even walked", () => {
  for (const version of [TIDY_VERSION, TIDY_VERSION + 1]) {
    const root = soloDesk()
    write(root, ORGANIZATION_RECORD, JSON.stringify({ schema_version: 1, tidy_version: version, tidied_at: RECENT }))
    const result = status(root)
    assert.equal(result.needed, false)
    assert.equal(result.applicable, true)
    assert.equal(result.reason, "already tidied")
    assert.equal(result.tidy_version, version)
    assert.deepEqual(result.findings, [], "the record is read before the walk")
  }
})

test("a record without a usable tidy_version does not count as tidied", () => {
  for (const body of ["{", "null", "7", JSON.stringify({ tidy_version: "1" }), JSON.stringify({ tidy_version: 0 })]) {
    const root = soloDesk()
    write(root, ORGANIZATION_RECORD, body)
    assert.equal(status(root).needed, true, body)
  }
})

test("a desk that is not a Git repository is never tidied", () => {
  const result = status(soloDesk({ git: false }))
  assert.equal(result.applicable, false)
  assert.equal(result.needed, false)
  assert.match(result.reason, /not a Git repository/)
  assert.deepEqual(result.findings, [])
})

test("a Git probe that throws counts as not a Git repository", () => {
  const result = status(soloDesk(), {
    spawnGit: () => {
      throw new Error("git ENOENT")
    },
  })
  assert.match(result.reason, /not a Git repository/)
})

test("no bound desk means nothing to tidy", () => {
  const result = tidyStatus({ env: {}, homeDir: tempDir(), cwd: tempDir() })
  assert.deepEqual(
    { applicable: result.applicable, needed: result.needed, root: result.root, reason: result.reason },
    { applicable: false, needed: false, root: null, reason: "no desk is bound" },
  )
})

// ── The same desk the Desk tools use ────────────────────────────────────────

test("with the tools' own root and person, the tidy works on that desk and notes whether it resolves the same one", () => {
  const root = soloDesk()
  const agree = tidyStatus({ root, env: { DESK: root }, homeDir: tempDir(), cwd: tempDir(), now: NOW })
  assert.equal(agree.mismatch, false)
  assert.equal(agree.needed, true)

  const elsewhere = soloDesk({ messy: false })
  const disagree = tidyStatus({ root, env: { DESK: elsewhere }, homeDir: tempDir(), cwd: tempDir(), now: NOW })
  assert.equal(disagree.mismatch, "root")
  assert.equal(disagree.root, root, "the tools' desk is the one described")
  assert.deepEqual(disagree.resolved, { root: elsewhere, person: null })
  assert.equal(disagree.needed, true)

  const unresolved = tidyStatus({ root, env: {}, homeDir: tempDir(), cwd: tempDir(), now: NOW })
  assert.equal(unresolved.mismatch, "root", "a desk the script cannot find at all is a mismatch too")

  const missing = tidyStatus({ root: path.join(root, "gone"), env: { DESK: root }, homeDir: tempDir(), cwd: tempDir(), now: NOW })
  assert.equal(missing.mismatch, "root", "a tools' root that no longer exists never matches")
  assert.equal(missing.needed, false)
})

test("--report stops with one line when the tools' desk or person differs from what the script resolves", async () => {
  const root = crewDesk()
  const elsewhere = soloDesk()
  const otherRoot = await cli(["--report", "--root", root, "--person", "bob"], { env: { DESK: elsewhere, DESK_PERSON: "bob" } })
  assert.equal(otherRoot.code, 1)
  assert.equal(otherRoot.stdout, `I left my desk untidied: the Desk tools use ${root} as bob, but the tidy found ${elsewhere} as bob.\n`)

  const person = await cli(["--report", "--root", root, "--person", "bob"], { env: { DESK: root, DESK_PERSON: "alice" } })
  assert.equal(person.code, 1)
  assert.match(person.stdout, /^I left my desk untidied: the Desk tools use .* as bob, but the tidy found .* as alice\.\n$/)

  const lost = await cli(["--report", "--root", root, "--person", "bob"], { env: { DESK_PERSON: "bob" } })
  assert.equal(lost.stdout, `I left my desk untidied: the Desk tools use ${root} as bob, but the tidy found no desk.\n`)

  const noIdentity = await cli(["--report", "--root", root, "--person", "alice"], { env: { DESK: root }, spawnGh: () => ({ status: 1, stdout: "" }) })
  assert.deepEqual(noIdentity, {
    code: 1,
    stdout: "I left my desk untidied: the Desk tools name alice as this session's person, but I couldn't resolve this session's identity to a person in the crew registry.\n",
    stderr: "",
  })
  assert.equal(tidyStatus({ root, person: "alice", env: { DESK: root, DESK_IDENTITY: "nobody" }, homeDir: tempDir(), cwd: tempDir() }).mismatch, "person")

  const none = await cli(["--write-record", "--root", root], { env: {}, spawnGh: noGh })
  assert.equal(none.code, 1)
  assert.match(none.stdout, /^I couldn't tell which desk in this crew workspace is mine/)

  const agree = await cli(["--report", "--root", root, "--person", "bob"], { env: { DESK: root, DESK_PERSON: "bob" } })
  assert.equal(agree.code, 0)
  assert.match(agree.stdout, new RegExp(`^Desk tools: ${reEscape(root)} as bob\\nThis script: ${reEscape(root)} as bob\\nThis session's own desk: ${reEscape(path.join(root, "desks", "bob"))}\\n`))
})

// ── Crew desks: only this session's own subtree ─────────────────────────────

test("on a crew desk the person comes from the identity column, with DESK_PERSON as an override", () => {
  const root = crewDesk()
  const viaIdentity = status(root, { env: { DESK: root, DESK_IDENTITY: "bob-login" }, spawnGh: noGh })
  assert.equal(viaIdentity.person, "bob")
  assert.equal(viaIdentity.subtree, path.join(root, "desks", "bob"))
  assert.equal(viaIdentity.needed, true)
  assert.ok(viaIdentity.findings.every((f) => f.path.startsWith("desks/bob/")))

  const gh = []
  const viaGh = status(root, {
    spawnGh: (command, args) => {
      gh.push([command, ...args].join(" "))
      return { status: 0, stdout: "alice-login\n" }
    },
  })
  assert.deepEqual(gh, ["gh api user --jq .login"])
  assert.equal(viaGh.person, "alice")
  assert.equal(viaGh.needed, false, "alice's own desk is clean; bob's mess is bob's")

  const override = status(root, { env: { DESK: root, DESK_PERSON: "bob", DESK_IDENTITY: "alice-login" }, spawnGh: noGh })
  assert.equal(override.person, "bob")
})

test("on a crew desk where no person resolves, Detect and the report each say so in one line", async () => {
  const root = crewDesk()
  for (const spawnGh of [
    () => ({ status: 1, stdout: "" }),
    () => ({ status: 0, stdout: "  \n" }),
    () => ({ status: 0, stdout: "someone-else\n" }),
    () => {
      throw new Error("gh ENOENT")
    },
  ]) {
    const result = status(root, { spawnGh })
    assert.equal(result.needed, true)
    assert.equal(result.unresolved_person, true)
    assert.equal(result.applicable, false)
    assert.equal(result.subtree, null)
  }
  // Detect never waits on gh: a cold cache starts the lookup in the background, and Detect says so once the cache has the answer.
  const homeDir = tempDir()
  backgrounds.length = 0
  assert.deepEqual(await cli(["--detect"], { env: { DESK: root }, homeDir, spawnGh: noGh }), { code: 1, stdout: "", stderr: "" })
  assert.deepEqual(backgrounds, [[process.execPath, SCRIPT, "--refresh-identity", "--root", root]])
  assert.equal((await cli(["--refresh-identity", "--root", root], { homeDir, spawnGh: () => ({ status: 1, stdout: "" }) })).code, 0)
  assert.equal((await cli(["--detect"], { env: { DESK: root }, homeDir, spawnGh: noGh })).stdout, "held: no person in this crew workspace's roster matches this session\n")
  const line = await cli(["--report"], { env: { DESK: root }, spawnGh: () => ({ status: 1, stdout: "" }) })
  assert.deepEqual(line, { code: 1, stdout: "I couldn't tell which desk in this crew workspace is mine, so I left every desk as it is.\n", stderr: "" })
})

// `gh` as a busy computer runs it: it answers after `seconds`, or is stopped at the limit it was given.
const slowGh = (seconds, limits = []) => (command, args, { timeout }) => {
  limits.push(timeout)
  return timeout < seconds * 1000 ? { status: null, stdout: "", error: Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }) } : { status: 0, stdout: "bob-login\n" }
}

test("a background identity lookup that takes 20 seconds finds the right member, and one that hangs is stopped and tidies nobody", async () => {
  const root = crewDesk()
  const env = { DESK: root }
  const found = tempDir()
  await cli(["--refresh-identity", "--root", root], { homeDir: found, spawnGh: slowGh(20) })
  assert.equal(status(root, { homeDir: found, spawnGh: noGh }).person, "bob")
  assert.deepEqual(await cli(["--detect"], { env, homeDir: found, spawnGh: noGh }), { code: 0, stdout: "", stderr: "" })

  const hung = tempDir()
  const limits = []
  await cli(["--refresh-identity", "--root", root], { homeDir: hung, spawnGh: slowGh(Infinity, limits) })
  assert.deepEqual(limits, [5 * 60_000])
  assert.equal((await cli(["--detect"], { env, homeDir: hung, spawnGh: noGh })).code, 1)

  // A person waits for the report, so its own lookup keeps the short limit.
  const waited = []
  await cli(["--report"], { env, spawnGh: slowGh(20, waited) })
  assert.ok(waited.length > 0 && waited.every((limit) => limit === 10_000), JSON.stringify(waited))
})

test("a lookup that fails late keeps the answer another lookup found meanwhile", async () => {
  const [root, other] = [crewDesk(), crewDesk()]
  const homeDir = tempDir()
  const file = identityCachePath({ env: {}, homeDir })
  const entry = { identity: "bob-login", checked_at: NOW }
  const answers = { [realpathSync(root)]: entry, [realpathSync(other)]: entry }
  await cli(["--refresh-identity", "--root", root], { homeDir, spawnGh: () => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(answers))
    return { status: 1, stdout: "" }
  } })
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), answers)
})

test("a lookup that fails late keeps an answer found after it started", async () => {
  const root = crewDesk()
  const homeDir = tempDir()
  const file = identityCachePath({ env: {}, homeDir })
  const started = Date.now()
  let answers
  await cli(["--refresh-identity", "--root", root], { homeDir, now: undefined, spawnGh: () => {
    while (Date.now() < started + 1000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    answers = { [realpathSync(root)]: { identity: "bob-login", checked_at: Date.now() } }
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(answers))
    return { status: 1, stdout: "" }
  } })
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), answers)
})

// ── Hubs and spokes: a `_meta/desks.md` that is not a crew roster ───────────

test("a single-owner hub whose desks.md is a routing registry is tidied at its root, with no person", async () => {
  for (const registry of [HUB_REGISTRY, SPOKE_POINTER]) {
    const root = registryDesk(registry)
    const result = status(root, { spawnGh: noGh })
    assert.equal(result.unresolved_person, false)
    assert.equal(result.person, null)
    assert.equal(result.resolved.person, null)
    assert.equal(result.subtree, root)
    assert.equal(result.applicable, true)
    assert.equal(result.needed, true)
    assert.equal(result.reason, "tidy needed")
    assert.deepEqual(
      [...new Set(result.findings.map((f) => f.code))].sort(),
      ["loose_file", "name_prompt_like", "track_catch_all", "track_missing_scope"],
      "the hub's own messy track is found; none of its registry's names count as a person",
    )

    // The Desk tools bind a hub with no person (OFF mode): they agree with the script.
    const bound = tidyStatus({ root, env: { DESK: root }, homeDir: tempDir(), cwd: tempDir(), now: NOW, spawnGh: noGh })
    assert.equal(bound.mismatch, false)
    assert.equal(bound.subtree, root)

    assert.equal((await cli(["--detect", "--root", root], { env: { DESK: root }, spawnGh: noGh })).code, 0)
    const report = await cli(["--report", "--root", root], { env: { DESK: root }, spawnGh: noGh })
    assert.equal(report.code, 0)
    assert.match(report.stdout, new RegExp(`^Desk tools: ${reEscape(root)}\\nThis script: ${reEscape(root)}\\nThis session's own desk: ${reEscape(root)}\\n`))
    assert.doesNotMatch(report.stdout, /crew workspace/)

    const clean = registryDesk(registry, { messy: false })
    assert.equal(status(clean, { spawnGh: noGh }).needed, false, "a clean hub needs no tidy")
  }
})

// A live spoke desk's `_meta/desks.md`, verbatim (M4-7): a prose pointer to its hub with a quoted path and no table.
// On alpha.86 the tidy treated any desks.md as a crew roster, stopped with "I couldn't tell which desk in this crew
// workspace is mine" and fired again at every session start.
const LIVE_SPOKE_POINTER = [
  "# Desks — registry pointer (spoke desk)",
  "",
  "The canonical multi-desk registry — the operator's full desk list, paths/repos, and",
  "which `worker` launches each — lives once in the **hub** (`work-default`) desk:",
  "",
  "> **Canonical registry → `~/ms-desk/_meta/desks.md`**",
  "",
  "This is a *spoke* desk. If `~/ms-desk` is cloned on this machine and a question belongs",
  "to the work desk (e.g. \"what's my work status?\"), read the canonical file there. If the",
  "hub isn't present, this desk runs single-desk — correct, since there's no sibling here",
  "to route to.",
  "",
  "No table is mirrored here on purpose: one source of truth can't drift, and it keeps",
  "work/crew repo identifiers off the personal account. Add or relabel desks from the hub",
  "(the `register-desk` flow) — never hand-edit a second copy.",
  "",
].join("\n")

test("a live spoke's prose pointer in desks.md is a single desk: the tidy runs at its root and stops re-firing once recorded", async () => {
  const root = registryDesk(LIVE_SPOKE_POINTER)
  const result = status(root, { spawnGh: noGh })
  assert.equal(result.unresolved_person, false)
  assert.equal(result.subtree, root)
  assert.equal(result.needed, true)
  const report = await cli(["--report", "--root", root], { env: { DESK: root }, spawnGh: noGh })
  assert.equal(report.code, 0)
  assert.doesNotMatch(report.stdout, /crew workspace/)
  git(root, "add", "-A") // stand in for the tidy's own staged work — this test is about desk resolution, not step 7.
  assert.equal((await cli(["--write-record", "--root", root], { env: { DESK: root }, spawnGh: noGh })).code, 0)
  assert.equal((await cli(["--detect", "--root", root], { env: { DESK: root }, spawnGh: noGh })).code, 1, "once tidied, Detect stops firing")
})

test("an empty desks.md, or one with only a heading or an empty table, is a single desk too", () => {
  for (const registry of ["", "# Desks\n", "| alias | identity |\n|---|---|\n"]) {
    const root = registryDesk(registry)
    const result = status(root, { spawnGh: noGh })
    assert.equal(result.unresolved_person, false, JSON.stringify(registry))
    assert.equal(result.subtree, root, JSON.stringify(registry))
    assert.equal(result.needed, true, JSON.stringify(registry))
  }
})

test("a desks.md the tidy cannot read, or an alias-only roster beside desks/, stops the tidy instead of tidying the crew root", () => {
  const unreadable = registryDesk(HUB_REGISTRY)
  rmSync(path.join(unreadable, "_meta", "desks.md"))
  mkdirSync(path.join(unreadable, "_meta", "desks.md"))
  const aliasOnly = registryDesk("| alias | path |\n|---|---|\n| alice | desks/alice |\n")
  cleanTrack(aliasOnly, "desks/alice/")
  for (const root of [unreadable, aliasOnly]) {
    const result = status(root, { spawnGh: noGh })
    assert.equal(result.unresolved_person, true)
    assert.equal(result.needed, true)
    assert.equal(result.applicable, false)
  }
})

test("the crew roster, not the file, makes a crew desk: a roster after a hub-style table still counts", () => {
  const root = registryDesk(`${HUB_REGISTRY}\n## Crew roster\n\n| path | identity | alias |\n|---|---|---|\n| desks/bob | bob-login | bob |\n`)
  const unresolved = status(root, { spawnGh: () => ({ status: 1, stdout: "" }) })
  assert.equal(unresolved.unresolved_person, true)
  const bob = status(root, { env: { DESK: root, DESK_IDENTITY: "BOB-LOGIN" }, spawnGh: noGh })
  assert.equal(bob.person, "bob")
  assert.equal(bob.subtree, path.join(root, "desks", "bob"))
})

test("the gh identity is cached in Desk's state folder per desk: 24 hours when found, 1 hour when the lookup fails", () => {
  const root = crewDesk()
  const home = tempDir()
  const calls = []
  let answer = { status: 0, stdout: "Bob-Login\n" }
  const spawnGh = () => {
    calls.push(1)
    return answer
  }
  const at = (ms) => status(root, { env: { DESK: root }, homeDir: home, spawnGh, now: ms }).person
  const HOUR = 60 * 60 * 1000
  const t0 = NOW

  assert.equal(at(t0), "bob")
  const file = identityCachePath({ env: {}, homeDir: home })
  assert.equal(file, path.join(home, ".local", "state", "ouroboros-skills", "desk", "identity-cache.json"))
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [root]: { identity: "Bob-Login", checked_at: t0 } })
  assert.equal(at(t0 + 23 * HOUR), "bob")
  assert.equal(calls.length, 1, "a found identity is reused for 24 hours")
  answer = { status: 1, stdout: "" }
  assert.equal(at(t0 + 24 * HOUR), null, "after 24 hours gh is asked again")
  assert.equal(calls.length, 2)
  assert.equal(at(t0 + 24 * HOUR + 59 * 60 * 1000), null)
  assert.equal(calls.length, 2, "a failed lookup is reused for 1 hour")
  answer = { status: 0, stdout: "alice-login\n" }
  assert.equal(at(t0 + 25 * HOUR), "alice", "after 1 hour a failed lookup is retried")
  assert.equal(calls.length, 3)
  assert.equal(at(t0 + 24 * HOUR), "alice", "an entry from the future is not trusted")
  assert.equal(calls.length, 4)

  // Keyed by desk root: another desk looks its own identity up.
  const other = crewDesk()
  status(other, { env: { DESK: other }, homeDir: home, spawnGh, now: t0 })
  assert.equal(calls.length, 5)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort(), [root, other].sort())
})

test("the identity cache honours XDG_STATE_HOME and survives a bad or unwritable cache", () => {
  const home = tempDir()
  assert.equal(identityCachePath({ env: { XDG_STATE_HOME: "~/state" }, homeDir: home }), path.join(home, "state", "ouroboros-skills", "desk", "identity-cache.json"))
  assert.match(identityCachePath({ env: {} }), /\.local[\\/]state[\\/]ouroboros-skills[\\/]desk[\\/]identity-cache\.json$/)

  const root = crewDesk()
  const state = tempDir()
  const file = identityCachePath({ env: { XDG_STATE_HOME: state }, homeDir: home })
  const spawnGh = () => ({ status: 0, stdout: "bob-login\n" })
  const person = () => status(root, { env: { DESK: root, XDG_STATE_HOME: state }, homeDir: home, spawnGh }).person
  for (const body of ["{", "[]", "null", JSON.stringify({ [root]: "bob" }), JSON.stringify({ [root]: { identity: 7, checked_at: NOW } }), JSON.stringify({ [root]: { identity: "x", checked_at: "soon" } })]) {
    write(path.dirname(file), path.basename(file), body)
    assert.equal(person(), "bob", body)
  }

  // A state folder that is a file cannot hold the cache; the lookup still works.
  const blocked = tempDir()
  write(blocked, "ouroboros-skills", "not a folder")
  assert.equal(status(root, { env: { DESK: root, XDG_STATE_HOME: blocked }, homeDir: home, spawnGh }).person, "bob")
})

test("under a node:test run, a real (non-temp) identity cache folder is refused -- the gh lookup still answers, but nothing is persisted", () => {
  // A folder that genuinely exists and is genuinely writable, but sits outside the OS temp directory: stands in for
  // the developer's real home, so a cache write landing here would be exactly the incident the guard exists to stop.
  const fakeReal = realpathSync(mkFakeRealRoot("desk-tidy-fake-real-"))
  try {
    const root = crewDesk()
    const spawnGh = () => ({ status: 0, stdout: "Bob-Login\n" })
    const person = resolvePerson(root, { env: {}, homeDir: fakeReal, spawnGh, now: NOW })
    assert.equal(person, "bob", "the lookup itself still answers")
    assert.equal(existsSync(path.join(fakeReal, ".local")), false, "the guard refuses before creating anything under the fake real home")
  } finally {
    removeTreeSync(fakeReal)
  }
})

test("an invalid person is treated as no person, never silently", () => {
  const root = crewDesk()
  const result = status(root, { env: { DESK: root, DESK_PERSON: "../bob" } })
  assert.equal(result.needed, true)
  assert.equal(result.unresolved_person, true)
  assert.match(result.reason, /not a valid desk name/)
})

test("the organization record lives in this session's own subtree", () => {
  const root = crewDesk()
  write(root, "_meta/organization.json", JSON.stringify(organizationRecord()))
  assert.equal(status(root, { env: { DESK: root, DESK_PERSON: "bob" } }).needed, true, "a record at the crew root is not bob's")
  write(root, `desks/bob/${ORGANIZATION_RECORD}`, JSON.stringify(organizationRecord()))
  assert.equal(status(root, { env: { DESK: root, DESK_PERSON: "bob" } }).needed, false)
})

test("a person whose desk does not exist yet is never tidied", () => {
  const root = crewDesk()
  const result = status(root, { env: { DESK: root, DESK_PERSON: "carol" } })
  assert.equal(result.needed, false)
  assert.match(result.reason, /does not exist yet/)
})

test("a person resolves from the registry, a hub or solo desk has none, and a given roster is used as is", () => {
  assert.equal(resolvePerson(null, { env: {} }), null)
  assert.equal(resolvePerson(soloDesk(), { env: {} }), null, "a solo desk has no person and asks no one")
  assert.equal(resolvePerson(registryDesk(HUB_REGISTRY), { env: {}, spawnGh: noGh }), null, "a hub has no person and asks no one")
  const roster = [{ alias: "", identity: "someone" }, { alias: "cam", identity: "cam-login" }]
  assert.equal(resolvePerson(soloDesk(), { env: { DESK_IDENTITY: "cam-login" }, roster, spawnGh: noGh }), "cam", "an already parsed roster is used as given")
  assert.equal(resolvePerson(crewDesk(), { env: { DESK_IDENTITY: "bob-login" }, roster: null, spawnGh: noGh }), null, "a roster the caller found missing is not read again")
})

// ── Safety: in-progress Git operations and other sessions' work ─────────────────

test("tidying is safe on a quiet Git desk and waits during a merge, rebase, cherry-pick or revert", () => {
  const root = soloDesk()
  assert.equal(tidySafetyProblem(root), null)
  const gitDir = path.join(root, ".git")
  for (const [marker, what] of [
    ["MERGE_HEAD", "a merge"],
    ["rebase-merge", "a rebase"],
    ["rebase-apply", "a rebase"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"],
  ]) {
    write(gitDir, marker, "")
    assert.equal(tidySafetyProblem(root), `the desk repository is in the middle of ${what}`)
    rmSync(path.join(gitDir, marker), { force: true })
  }
  assert.match(tidySafetyProblem(tempDir()), /not a Git repository/)
})

test("--report skips the tidy for this session with one line during a merge", async () => {
  const root = soloDesk()
  write(path.join(root, ".git"), "MERGE_HEAD", "")
  assert.deepEqual(await cli(["--report"], { env: { DESK: root } }), {
    code: 1,
    stdout: "I left my desk untidied for now because the desk repository is in the middle of a merge; I'll tidy it in a later session.\n",
    stderr: "",
  })
})

test("--report lists uncommitted paths, redacted, so the agent leaves those tasks alone", async () => {
  const root = soloDesk()
  write(root, "billing-disputes/refund-flow-cleanup/doing.md", "in progress\n")
  write(root, ".gitignore", "ignored.log\n")
  write(root, "ignored.log", "never listed\n")
  git(root, "add", ".gitignore", "billing-disputes/track.md")
  git(root, "commit", "-q", "-m", "fixture")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: changed; not payroll\n---\n")
  git(root, "mv", "billing-disputes/track.md", "billing-disputes/track-renamed.md")
  write(root, "pw-hunter2-notes.txt", "loose\n")

  const dirty = uncommittedPaths(root, root)
  assert.ok(dirty.includes("billing-disputes/track-renamed.md"), dirty.join(","))
  assert.ok(dirty.includes("billing-disputes/refund-flow-cleanup"))
  assert.ok(dirty.includes("<redacted segment>"))
  assert.ok(!dirty.some((entry) => entry.includes("ignored.log")))
  assert.ok(!dirty.some((entry) => entry.includes("track.md")), "a rename's source path is not listed twice")
  assert.ok(!JSON.stringify(dirty).includes("hunter"))

  const report = await cli(["--report"], { env: { DESK: root } })
  assert.equal(report.code, 0)
  assert.match(report.stdout, new RegExp(`\\nUncommitted changes in it: ${dirty.length}\\n`))
  assert.match(report.stdout, /^ {2}billing-disputes\/refund-flow-cleanup$/m)
  assert.ok(!report.stdout.includes("hunter"))

  assert.deepEqual(uncommittedPaths(tempDir(), tempDir()), [], "outside Git there is nothing to list")
})

// ── The record ──────────────────────────────────────────────────────────

test("the organization record has the documented shape", () => {
  const now = new Date("2026-09-25T12:00:00Z")
  assert.deepEqual(organizationRecord(now), { schema_version: 1, tidy_version: 1, tidied_at: "2026-09-25T12:00:00.000Z" })
  assert.match(organizationRecord().tidied_at, /^\d{4}-\d{2}-\d{2}T/)

  const subtree = tempDir()
  assert.equal(readOrganizationRecord(subtree), null)
  const file = writeOrganizationRecord(subtree, now)
  assert.equal(file, path.join(subtree, "_meta", "organization.json"))
  assert.equal(readFileSync(file, "utf8"), `${JSON.stringify(organizationRecord(now), null, 2)}\n`)
  assert.deepEqual(readOrganizationRecord(subtree), organizationRecord(now))
})

// ── The command line ────────────────────────────────────────────────────

test("--detect exits 0 only when the tidy is needed, and prints nothing", async () => {
  const messy = soloDesk()
  assert.deepEqual(await cli(["--detect", "--root", messy], { env: { DESK: messy } }), { code: 0, stdout: "", stderr: "" })
  const tidy = soloDesk({ messy: false })
  assert.equal((await cli(["--detect", "--root", tidy], { env: { DESK: tidy } })).code, 1)
  assert.equal((await cli(["--detect"], { env: { DESK: messy } })).code, 0)
  assert.equal((await cli(["--detect", "--root", path.join(messy, "missing")])).code, 1)
})

test("tidyStatus finds the desk from the process's own folder and home when none is given", () => {
  const root = soloDesk()
  assert.equal(tidyStatus({ env: { DESK: root } }).subtree, root)
})

test("with no mode the status is printed as JSON", async () => {
  const root = soloDesk()
  const result = await cli([], { env: { DESK: root } })
  assert.equal(result.code, 0)
  const parsed = JSON.parse(result.stdout)
  assert.equal(parsed.needed, true)
  assert.equal(parsed.subtree, root)
})

test("--report lists this session's own findings, and gives one line for a desk that can't be tidied", async () => {
  const root = soloDesk()
  const result = await cli(["--report", "--root", root], { env: { DESK: root } })
  assert.equal(result.code, 0)
  assert.match(result.stdout, new RegExp(`^Desk tools: ${reEscape(root)}\\nThis script: ${reEscape(root)}\\nThis session's own desk: ${reEscape(root)}\\nOrganization findings in it: \\d+\\n`))
  assert.match(result.stdout, /^ {2}track_catch_all: inbox \(handle track-[0-9a-f]{10}\) — .*rename with track_update \(handle, rename_to\)/m)
  assert.match(result.stdout, /^ {2}name_prompt_like: inbox\/hi-please-fix-this \(handle task-[0-9a-f]{10}\) — .*rename with task_update \(handle, to_slug\)/m)
  assert.match(result.stdout, /^ {2}loose_file: scratch-notes.txt — /m, "a loose entry has no handle")

  const plain = soloDesk({ git: false })
  const refused = await cli(["--report"], { env: { DESK: plain } })
  assert.deepEqual(refused, { code: 1, stdout: "I left my desk untidied: the desk is not a Git repository, so a tidy could not be undone.\n", stderr: "" })
  assert.match((await cli(["--report"])).stdout, /^I left my desk untidied: no desk is bound\.\n$/)
})

test("--write-record writes the record in this session's own subtree and turns Detect off", async () => {
  const root = crewDesk()
  const env = { DESK: root, DESK_PERSON: "bob" }
  git(root, "add", "-A") // stand in for the tidy's own staged work — this test is about the record, not step 7.
  const written = await cli(["--write-record", "--root", root, "--person", "bob"], { env })
  assert.equal(written.code, 0)
  assert.equal(written.stdout, `${path.join("desks", "bob", "_meta", "organization.json")}\n`)
  const record = JSON.parse(readFileSync(path.join(root, "desks", "bob", ORGANIZATION_RECORD), "utf8"))
  assert.deepEqual(record, { schema_version: 1, tidy_version: 1, tidied_at: new Date(NOW).toISOString() })
  assert.equal((await cli(["--detect", "--root", root, "--person", "bob"], { env })).code, 1)

  const now = Date.now()
  const solo = soloDesk()
  git(solo, "add", "-A")
  assert.equal(await runTidyStatusCli({ argv: ["--write-record"], env: { DESK: solo }, io: io().io, homeDir: tempDir(), cwd: tempDir() }), 0)
  assert.ok(Date.parse(readOrganizationRecord(solo).tidied_at) >= now - 1000)
})

// ── The --write-record gate: step 7's own checks, enforced in code ────────
//
// Fix round, 2026-09-28: a session that skipped step 7 (or read it and
// skipped running it) used to get the record written anyway, with the same
// exit code and shape as a real, checked tidy. `--write-record` now runs the
// same checks step 7 tells the agent to run — nothing left unstaged or
// untracked under anything this run touched, something actually staged, and
// no track this run's own staged renames moved a folder into whose task
// cards still name a different track (or none at all) — and refuses
// otherwise.
//
// Review fix round, 2026-09-28b: the clean-tree check is scoped to the top-
// level entries this run staged something under, not this session's whole
// desk, so an untouched track's own mess never blocks a correct tidy. The
// bypass check is keyed off Git's own rename detection, not "any staged path
// under a track", so a track with pre-existing bad `track:` data is never a
// candidate unless this run staged a rename of its folder, and every card
// under a candidate is checked recursively, `_archive/` included.

test("--write-record refuses when nothing at all is staged", async () => {
  const root = tempDir()
  cleanTrack(root)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /nothing is staged/)
  assert.equal(readOrganizationRecord(root), null)
})

test("--write-record refuses when a track this run touched still has an unstaged change", async () => {
  const root = tempDir()
  cleanTrack(root)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  // Left over in the same track this run staged something under.
  write(
    root,
    "billing-disputes/refund-flow-cleanup/task.md",
    `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\nextra: unstaged\n---\n`,
  )
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /step 7/)
  assert.equal(readOrganizationRecord(root), null)
})

test("--write-record refuses when a track this run touched still has an untracked file", async () => {
  const root = tempDir()
  cleanTrack(root)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  write(root, "billing-disputes/_planning/notes.md", "stray notes\n")
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /step 7/)
  assert.equal(readOrganizationRecord(root), null)
})

// Review fix round, 2026-09-28b (finding 1): the clean-tree check used to
// scan this session's entire desk subtree, so an untouched track's own
// dirty or untracked file — exactly what step 7 says to leave alone —
// refused an otherwise correct, fully staged tidy elsewhere.
test("--write-record succeeds when an unrelated, untouched track has an unstaged and an untracked file", async () => {
  const root = tempDir()
  cleanTrack(root)
  write(root, "unrelated-track/track.md", "---\ntitle: unrelated-track\nscope: work this run never touches; not anything else\n---\n")
  write(
    root,
    "unrelated-track/some-task/task.md",
    `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: unrelated-track\n---\n`,
  )
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  // Someone else's mess, in a track this run never stages anything under.
  write(
    root,
    "unrelated-track/some-task/task.md",
    `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: unrelated-track\nextra: someone else's edit\n---\n`,
  )
  write(root, "unrelated-track/_planning/stray-notes.md", "someone else's stray notes\n")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  const written = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(written.code, 0)
  assert.ok(readOrganizationRecord(root) !== null)
})

test("--write-record succeeds once everything the tidy changed under the touched track is staged and nothing is left over", async () => {
  const root = tempDir()
  cleanTrack(root)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  const written = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(written.code, 0)
  assert.ok(readOrganizationRecord(root) !== null)
})

test("--write-record refuses a track folder moved by a raw git mv instead of track_update", async () => {
  const root = tempDir()
  cleanTrack(root)
  write(
    root,
    "billing-disputes/refund-flow-cleanup/task.md",
    `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\ntrack: billing-disputes\n---\n`,
  )
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  // track_update would rewrite `track:` on every card it moves; a raw `git
  // mv` of the folder carries the old value forward unchanged.
  git(root, "mv", "billing-disputes", "billing-issues")
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /track_update/)
  assert.equal(readOrganizationRecord(root), null)
})

// Review fix round, 2026-09-28b (finding 2): the bypass check used to walk
// only a track's direct, non-underscore children, so a raw `git mv` of a
// track whose only work is already archived went undetected.
test("--write-record refuses a raw git mv whose only card sits under _archive", async () => {
  const root = tempDir()
  write(root, "old-track/track.md", "---\ntitle: old-track\nscope: an outcome with only archived work left; not anything else\n---\n")
  write(
    root,
    "old-track/_archive/done-long-ago/task.md",
    `---\ntitle: done-long-ago\nstatus: done\ncreated: '${RECENT}'\nupdated: '${RECENT}'\ntrack: old-track\n---\n`,
  )
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "old-track", "new-track")
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /track_update/)
  assert.equal(readOrganizationRecord(root), null)
})

// Review fix round, 2026-09-28b (finding 3): a card with no `track:` field
// at all used to count as no evidence of a mismatch, but `track_update`
// writes that field unconditionally on every card it finds, so its absence
// after a purported rename is exactly as telling as a wrong value.
test("--write-record refuses a raw git mv whose card has no track: field, since track_update would have written one", async () => {
  const root = tempDir()
  write(root, "old-track/track.md", "---\ntitle: old-track\nscope: an outcome track_update never touched; not anything else\n---\n")
  write(root, "old-track/some-task/task.md", `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "old-track", "new-track")
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /track_update/)
  assert.equal(readOrganizationRecord(root), null)
})

test("--write-record does not flag a genuinely renamed track whose task cards already name it correctly", async () => {
  const root = tempDir()
  cleanTrack(root)
  write(
    root,
    "billing-disputes/refund-flow-cleanup/task.md",
    `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\ntrack: billing-disputes\n---\n`,
  )
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  // What a genuine track_update leaves behind: the folder moved, and every
  // card's track: field rewritten to the new name.
  git(root, "mv", "billing-disputes", "billing-issues")
  write(
    root,
    "billing-issues/refund-flow-cleanup/task.md",
    `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\ntrack: billing-issues\n---\n`,
  )
  git(root, "add", "billing-issues/refund-flow-cleanup/task.md")
  const written = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(written.code, 0)
  assert.ok(readOrganizationRecord(root) !== null)
})

// Review fix round, 2026-09-28b (finding 2, false positive): a track this
// run never staged a rename of is never a candidate, so pre-existing bad
// `track:` data sitting elsewhere never blocks a scope-line-only change.
test("--write-record does not scan a track for a bypass unless this run staged a rename of its folder", async () => {
  const root = tempDir()
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  write(
    root,
    "billing-disputes/refund-flow-cleanup/task.md",
    `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\ntrack: some-other-track\n---\n`,
  )
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  const written = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(written.code, 0)
  assert.ok(readOrganizationRecord(root) !== null)
})

// Review fix round, 2026-09-28b (finding 4): the procedure's own step 5 and
// step 6 file an emptied or stale track into _archive/ with a raw git mv,
// since no track-archive tool exists yet — the one raw move the detector
// must never flag.
test("--write-record allows the procedure's own raw git mv of a track into _archive", async () => {
  const root = tempDir()
  write(root, "stale-track/track.md", "---\ntitle: stale-track\nscope: an outcome with nothing left to do; not anything else\n---\n")
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  mkdirSync(path.join(root, "_archive"), { recursive: true })
  git(root, "mv", "stale-track", "_archive")
  const written = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(written.code, 0)
  assert.ok(readOrganizationRecord(root) !== null)
})

test("--write-record cannot list a candidate track's directory and finds no card to compare, so it does not flag it", { skip: noPosixBits }, async () => {
  const root = tempDir()
  write(root, "old-track/track.md", "---\ntitle: old-track\nscope: an outcome whose directory listing will be blocked; not anything else\n---\n")
  write(
    root,
    "old-track/some-task/task.md",
    `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: old-track\n---\n`,
  )
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "old-track", "new-track")
  const trackDir = path.join(root, "new-track")
  // Execute-only: track.md can still be found by its known name, but the
  // directory's own entries can't be listed — the same failure mode a racing
  // delete or a restrictive filesystem could produce, and the bypass check
  // must not crash on it.
  chmodSync(trackDir, 0o111)
  try {
    const written = await cli(["--write-record"], { env: { DESK: root } })
    assert.equal(written.code, 0)
  } finally {
    chmodSync(trackDir, 0o755)
  }
})

test("--write-record refuses when a candidate track's task card can't be read, since it can't be confirmed to match", { skip: noPosixBits }, async () => {
  const root = tempDir()
  // Ignored, not merely untracked: an untracked task.md would itself trip
  // the step 7 clean-tree check before the bypass check ever runs. Ignoring
  // it keeps Git out of the picture entirely, so only the bypass check's own
  // direct filesystem read sees the unreadable file.
  write(root, ".gitignore", "**/some-task/task.md\n")
  write(root, "old-track/track.md", "---\ntitle: old-track\nscope: an outcome with a card write-record can't read; not anything else\n---\n")
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "old-track", "new-track")
  write(
    root,
    "new-track/some-task/task.md",
    `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: new-track\n---\n`,
  )
  const taskMd = path.join(root, "new-track", "some-task", "task.md")
  chmodSync(taskMd, 0o000)
  try {
    const refused = await cli(["--write-record"], { env: { DESK: root } })
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /track_update/)
    assert.equal(readOrganizationRecord(root), null)
  } finally {
    chmodSync(taskMd, 0o644)
  }
})

// Review fix round, 2026-09-28b (finding 1, Git-failure branch): when Git
// itself can't report what's staged, that's no different from nothing being
// staged — there is nothing left to record.
test("writeRecordProblem says so when git can't list the staged paths, even after a committed fix", () => {
  const root = tempDir()
  cleanTrack(root)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  const spawnGit = (command, args, opts) => {
    if (args.includes("--name-only")) throw new Error("simulated git failure")
    return spawnSync(command, args, opts)
  }
  assert.match(writeRecordProblem(root, root, { spawnGit, fixed: [{ path: "billing-disputes/track.md", since: "HEAD" }] }), /couldn't list what is staged/)
})

// Review fix round, 2026-09-28b (finding 2+3, Git-failure branch): when
// Git's own rename detection can't run, that's no evidence of a bypass —
// the run is not blocked over a check that could not be made.
test("writeRecordProblem treats a failed git rename-detection as no bypass found", () => {
  const root = tempDir()
  write(root, "old-track/track.md", "---\ntitle: old-track\nscope: an outcome git's own rename detection can't be reached for; not anything else\n---\n")
  write(root, "old-track/some-task/task.md", `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: old-track\n---\n`)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "old-track", "new-track")
  write(root, "new-track/some-task/task.md", `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: new-track\n---\n`)
  git(root, "add", "-A")
  const spawnGit = (command, args, opts) => {
    if (args.includes("--name-status")) throw new Error("simulated git failure")
    return spawnSync(command, args, opts)
  }
  assert.equal(writeRecordProblem(root, root, { spawnGit }), null)
})

// Review fix round, 2026-09-28b (finding 2+3): a renamed top-level entry
// that isn't a track at all — a loose file filed by hand, say — is never a
// track-rename candidate, since it never has a track.md to hold a card.
test("--write-record does not treat a renamed loose top-level file as a track-rename candidate", async () => {
  const root = tempDir()
  cleanTrack(root)
  write(root, "notes.txt", "stray top-level notes\n")
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "notes.txt", "notes-renamed.txt")
  const written = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(written.code, 0)
  assert.ok(readOrganizationRecord(root) !== null)
})

test("writeRecordProblem defaults to the real git binary when no spawnGit is given", () => {
  const root = tempDir()
  cleanTrack(root)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: a freshly tidied scope; not anything else\n---\n")
  git(root, "add", "billing-disputes/track.md")
  assert.equal(writeRecordProblem(root, root), null)
})

// Review fix round, 2026-09-28b (finding 2+3): the refusal names every
// mismatched track and switches to plural phrasing once more than one turns up.
test("--write-record's bypass refusal uses plural phrasing for more than one mismatched track", async () => {
  const root = tempDir()
  write(root, "old-track-a/track.md", "---\ntitle: old-track-a\nscope: first outcome moved by a raw git mv; not anything else\n---\n")
  write(root, "old-track-a/some-task/task.md", `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: old-track-a\n---\n`)
  write(root, "old-track-b/track.md", "---\ntitle: old-track-b\nscope: second outcome moved by a raw git mv; not anything else\n---\n")
  write(root, "old-track-b/some-task/task.md", `---\ntitle: some-task\nstatus: processing\nupdated: '${RECENT}'\ntrack: old-track-b\n---\n`)
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  git(root, "mv", "old-track-a", "new-track-a")
  git(root, "mv", "old-track-b", "new-track-b")
  const refused = await cli(["--write-record"], { env: { DESK: root } })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /new-track-a, new-track-b have a task card/)
  assert.equal(readOrganizationRecord(root), null)
})

// ── A tidy the card tools already committed (#4462) ───────────────────────
//
// track_update and task_update commit what they write, so by step 7 nothing is staged. What tells a finished tidy from a skipped one is then
// what --report listed: a finding that is gone since.

const RECORD_PATH = "_meta/organization.json"
const schedulePush = () => {}

function commitAll(root) {
  initGit(root)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
}

function scopelessDesk() {
  const root = tempDir()
  write(root, "_meta/.keep", "")
  write(root, "_archive/.keep", "")
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\n---\n")
  write(root, "billing-disputes/refund-flow-cleanup/task.md", `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  commitAll(root)
  return root
}

const setScope = (root, slug = "billing-disputes") => track_update({ deskRoot: root, input: { slug, frontmatter: { scope: "billing disputes; not payroll" } }, schedulePush })

test("a tidy whose only fix track_update committed is recorded, saved, and never asked for again", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  assert.equal((await cli(["--detect"], { env })).code, 0)
  assert.match((await cli(["--report"], { env })).stdout, /track_missing_scope: billing-disputes\/track\.md/u)
  await setScope(root)
  assert.equal(git(root, "status", "--short"), "", "track_update left nothing staged")

  assert.deepEqual(await cli(["--write-record"], { env }), { code: 0, stdout: `${ORGANIZATION_RECORD}\n`, stderr: "" })
  const saved = await desk_save({ deskRoot: root, input: { paths: ["billing-disputes/track.md", RECORD_PATH], message: "Add a scope line", tidy: true }, schedulePush })
  assert.equal(saved.status, "committed")
  assert.equal(git(root, "show", "--name-only", "--format=", "HEAD").trim(), RECORD_PATH)

  // A track without a scope that turns up later is ordinary work, not a second tidy.
  write(root, "later-track/track.md", "---\ntitle: later-track\n---\n")
  assert.equal((await cli(["--detect"], { env })).code, 1)
})

test("a tidy whose task move task_update committed is recorded too", async () => {
  const root = scopelessDesk()
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  write(root, "billing-disputes/hi-please-fix-this/task.md", `---\ntitle: hi\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "a badly named task")
  const env = { DESK: root }
  assert.match((await cli(["--report"], { env })).stdout, /name_prompt_like/u)
  await moveTask({ deskRoot: root, input: { track: "billing-disputes", slug: "hi-please-fix-this", to_slug: "invoice-totals" }, schedulePush })
  assert.equal(git(root, "status", "--short"), "", "task_update left nothing staged")
  assert.equal((await cli(["--write-record"], { env })).code, 0)
})

test("a tidy cut off after one committed fix is recorded by the session that finishes it, and recording twice is harmless", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  // Two cards for one pull request that the agent judges to be different jobs: a finding the tidy leaves.
  for (const slug of ["refund-emails", "refund-ledger"]) {
    write(root, `billing-disputes/${slug}/task.md`, `---\ntitle: ${slug}\nstatus: processing\nupdated: '${RECENT}'\nprs: ['https://github.com/example/billing/pull/7']\n---\n`)
  }
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "two cards, one pull request")
  assert.match((await cli(["--report"], { env })).stdout, /duplicate_job/u)
  await setScope(root)

  const second = await cli(["--report"], { env })
  assert.doesNotMatch(second.stdout, /track_missing_scope/u)
  assert.match(second.stdout, /duplicate_job/u)
  assert.equal((await cli(["--write-record"], { env })).code, 0, "the first session's fix still counts")
  const record = readFileSync(path.join(root, ORGANIZATION_RECORD), "utf8")

  assert.deepEqual(await cli(["--write-record"], { env, now: NOW + 1000 }), { code: 0, stdout: `${ORGANIZATION_RECORD}\n`, stderr: "" })
  assert.equal(readFileSync(path.join(root, ORGANIZATION_RECORD), "utf8"), record)
})

test("--write-record still refuses a reported tidy nobody did, and one whose fix is not committed", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  await cli(["--report"], { env })
  assert.match((await cli(["--write-record"], { env })).stdout, /nothing is staged/u)

  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  const refused = await cli(["--write-record"], { env })
  assert.equal(refused.code, 1)
  assert.match(refused.stdout, /no commit since --report fixed anything/u)
  assert.equal(readOrganizationRecord(root), null)
})

test("--write-record refuses a loose file moved by hand and never added", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  write(root, "billing-disputes/notes.md", "notes\n")
  assert.match((await cli(["--report"], { env })).stdout, /loose_file: billing-disputes\/notes\.md/u)
  renameSync(path.join(root, "billing-disputes/notes.md"), path.join(root, "billing-disputes/refund-flow-cleanup/notes.md"))
  assert.match((await cli(["--write-record"], { env })).stdout, /no commit since --report fixed anything/u)
})

test("another session's draft beside its own committed fix never blocks this tidy, staged or committed", async () => {
  for (const staged of [true, false]) {
    const root = scopelessDesk()
    const env = { DESK: root }
    write(root, "shipping-delays/track.md", "---\ntitle: shipping-delays\n---\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "a second track")
    await cli(["--report"], { env })
    await setScope(root, "shipping-delays")
    write(root, "shipping-delays/late-parcels/draft.md", "a draft\n")
    assert.match((await cli(["--write-record"], { env })).stdout, /unstaged change to a tracked file/u)
    if (staged) {
      write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
      git(root, "add", "billing-disputes/track.md")
    } else {
      await setScope(root)
    }
    assert.equal((await cli(["--write-record"], { env })).code, 0)
  }
})

test("--write-record refuses while a hand-made fix waits beside a committed one", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  write(root, "shipping-delays/track.md", "---\ntitle: shipping-delays\n---\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "a second track")
  await cli(["--report"], { env })
  await setScope(root)
  write(root, "shipping-delays/track.md", "---\ntitle: shipping-delays\nscope: late parcels; not refunds\n---\n")
  assert.match((await cli(["--write-record"], { env })).stdout, /unstaged change to a tracked file/u)
  git(root, "add", "shipping-delays/track.md")
  assert.equal((await cli(["--write-record"], { env })).code, 0)
})

test("a track folder moved by a raw git mv is still caught after a hand commit", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  write(root, "billing-disputes/refund-flow-cleanup/task.md", `---\ntitle: refund-flow-cleanup\ntrack: billing-disputes\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "name the track")
  await cli(["--report"], { env })
  git(root, "mv", "billing-disputes", "invoice-disputes")
  git(root, "commit", "-q", "-m", "rename the track by hand")
  assert.match((await cli(["--write-record"], { env })).stdout, /invoice-disputes has a task card whose track: field/u)
  write(root, "_meta/unrelated.md", "staged\n")
  git(root, "add", "_meta/unrelated.md")
  assert.match((await cli(["--write-record"], { env })).stdout, /invoice-disputes has a task card whose track: field/u, "a staged file doesn't switch the check off")
})

test("a renamed task whose old name is shown redacted counts, and an untouched one doesn't", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  write(root, "billing-disputes/set pw hunter3/task.md", `---\ntitle: access\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "a name that looks like a password")
  assert.match((await cli(["--report"], { env })).stdout, /billing-disputes\/<redacted segment>/u)
  assert.equal((await cli(["--write-record"], { env })).code, 1)
  git(root, "mv", "billing-disputes/set pw hunter3", "billing-disputes/restore-access")
  git(root, "commit", "-q", "-m", "rename the task")
  assert.equal((await cli(["--write-record"], { env })).code, 0)
})

test("one of two names shown the same way counts as fixed while the other still waits", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  for (const name of ["set pw hunter3", "set pw hunter4"]) {
    write(root, `billing-disputes/${name}/task.md`, `---\ntitle: access\nstatus: processing\nupdated: '${RECENT}'\n---\n`)
  }
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "two names that look like passwords")
  await cli(["--report"], { env })
  assert.equal((await cli(["--write-record"], { env })).code, 1)
  git(root, "mv", "billing-disputes/set pw hunter3", "billing-disputes/restore-access")
  git(root, "commit", "-q", "-m", "rename one of them")
  assert.equal((await cli(["--write-record"], { env })).code, 0)
})

test("a track whose own name is shown redacted counts once a commit fixes it", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  write(root, "billing-disputes/track.md", "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  write(root, "set pw hunter3/track.md", "---\ntitle: access\n---\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "a track named like a password")
  assert.match((await cli(["--report"], { env })).stdout, /track_missing_scope: <redacted segment>\/track\.md/u)
  assert.equal((await cli(["--write-record"], { env })).code, 1)
  write(root, "set pw hunter3/track.md", "---\ntitle: access\nscope: sign-in help; not billing\n---\n")
  git(root, "add", "-A")
  git(root, "mv", "set pw hunter3", "restore-access")
  git(root, "commit", "-q", "-m", "rename the track and give it a scope")
  assert.equal((await cli(["--write-record"], { env })).code, 0)
})

test("on a crew desk one person's report never counts for another's tidy", async () => {
  const root = crewDesk()
  write(root, "desks/alice/billing-disputes/track.md", "---\ntitle: billing-disputes\n---\n")
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "initial")
  const as = (person, ...argv) => cli([...argv, "--root", root, "--person", person], { env: { DESK: root, DESK_PERSON: person } })
  await as("alice", "--report")
  await as("bob", "--report")
  await track_update({ deskRoot: root, person: "alice", input: { slug: "billing-disputes", frontmatter: { scope: "billing disputes; not payroll" } }, schedulePush })
  assert.equal((await as("bob", "--write-record")).code, 1)
  write(root, "desks/alice/billing-disputes/draft.md", "a draft\n")
  assert.match((await as("alice", "--write-record")).stdout, /unstaged change to a tracked file/u)
  rmSync(path.join(root, "desks/alice/billing-disputes/draft.md"))
  assert.equal((await as("alice", "--write-record")).code, 0)
})

test("a list of reported findings that can't be read counts as no report", async () => {
  const root = scopelessDesk()
  const env = { DESK: root }
  for (const text of ["not json", "[]", '{".": 7}', '{".": [null, {"code": 1}]}']) {
    writeFileSync(path.join(root, ".git", "desk-tidy-reported.json"), text)
    assert.match((await cli(["--write-record"], { env })).stdout, /nothing is staged/u)
  }
})

// ── One tidy at a time, and no repeated instruction when it cannot finish ──

test("a second session gets the same report, which shows what the first one already staged", async () => {
  const root = soloDesk()
  const env = { DESK: root }
  const first = await cli(["--report"], { env })
  assert.equal(first.code, 0)
  write(root, "someone-elses-draft.md", "draft\n")
  git(root, "add", "someone-elses-draft.md")
  const second = await cli(["--report"], { env })
  assert.equal(second.code, 0, "nothing holds a second session off")
  assert.match(second.stdout, /someone-elses-draft\.md/u)
  assert.equal((await cli(["--detect"], { env })).code, 0)
})

test("while something is in the way Detect says what, from what it sees now, and fires once that is gone", async () => {
  const merging = soloDesk()
  write(path.join(merging, ".git"), "MERGE_HEAD", "")
  assert.deepEqual(await cli(["--detect"], { env: { DESK: merging } }), { code: 1, stdout: "held: the desk repository is in the middle of a merge\n", stderr: "" })
  rmSync(path.join(merging, ".git", "MERGE_HEAD"))
  assert.deepEqual(await cli(["--detect"], { env: { DESK: merging } }), { code: 0, stdout: "", stderr: "" })

  const crew = crewDesk()
  const nobody = { DESK: crew, DESK_IDENTITY: "nobody" }
  assert.deepEqual(await cli(["--detect"], { env: nobody }), { code: 1, stdout: "held: no person in this crew workspace's roster matches this session\n", stderr: "" })
  assert.equal((await cli(["--detect"], { env: { DESK: crew, DESK_IDENTITY: "Bob-Login" } })).code, 0)
  const as = (identity) => cli(["--detect", "--root", crew, "--person", "bob"], { env: { DESK: crew, DESK_IDENTITY: identity } })
  assert.equal((await as("alice-login")).stdout, "held: the Desk tools and the tidy resolve different desks\n")
  assert.equal((await as("nobody")).stdout, "held: the Desk tools' person does not match this session's identity\n")

  // A report that stops records nothing.
  assert.equal((await cli(["--report"], { env: nobody })).code, 1)
  assert.equal(existsSync(path.join(crew, ".git", "desk-tidy-hold.json")), false)
})

test("a person puts the tidy off, and it returns once the desk's commit or uncommitted changes differ", async () => {
  const root = soloDesk()
  const env = { DESK: root }
  assert.deepEqual(await cli(["--defer", "tidy paths hold\nanother session's changes"], { env }), {
    code: 0,
    stdout: "The tidy is on hold: tidy paths hold another session's changes. Session start names it until this desk's latest commit or its uncommitted changes differ, and then the tidy runs again.\n",
    stderr: "",
  })
  assert.deepEqual(await cli(["--detect"], { env }), { code: 1, stdout: "held: tidy paths hold another session's changes\n", stderr: "" })
  write(root, "another-loose-file.txt", "new\n")
  assert.equal((await cli(["--detect"], { env })).code, 0)

  assert.equal((await cli(["--defer", "later"], { env })).code, 0)
  assert.equal((await cli(["--detect"], { env, now: NOW + HOLD_MAX_MS })).code, 0, "it lapses after HOLD_MAX_MS")
  assert.equal((await cli(["--detect"], { env, now: NOW - 1 })).code, 0, "one from the future does not count")

  // A new report lifts any hold, and a malformed hold is ignored.
  assert.equal((await cli(["--defer", "again"], { env })).code, 0)
  assert.equal((await cli(["--detect"], { env })).code, 1)
  const again = await cli(["--report"], { env })
  assert.equal(again.code, 0)
  assert.throws(() => readFileSync(path.join(root, ".git", "desk-tidy-hold.json")), { code: "ENOENT" })
  for (const hold of [{ reason: "x", held_at: NOW }, { reason: " ", held_at: NOW }, { reason: "x" }, []]) {
    writeFileSync(path.join(root, ".git", "desk-tidy-hold.json"), JSON.stringify(hold))
    assert.equal(heldReason(status(root), { now: NOW + 1 }), null)
  }
  assert.equal(heldReason({ root: tempDir() }), null, "outside Git nothing is held")
})

test("Detect survives a background lookup that cannot start", async () => {
  const crew = crewDesk()
  const failing = () => {
    throw new Error("spawn EAGAIN")
  }
  assert.deepEqual(await cli(["--detect"], { env: { DESK: crew }, spawnBackground: failing }), { code: 1, stdout: "", stderr: "" })
})

// An agent's Bash shell has no CLAUDE_PROJECT_DIR, and the session-start hook has.
test("an agent's shell resolves the same desk from its working folder as the session-start hook does", async () => {
  const crew = crewDesk()
  const home = tempDir()
  const shell = { env: { DESK_IDENTITY: "nobody" }, cwd: crew, homeDir: home }
  const hook = { env: { CLAUDE_PROJECT_DIR: crew, DESK_IDENTITY: "nobody" }, cwd: home, homeDir: home }

  // Both environments resolve the same desk and person, with no mismatch.
  const fromShell = tidyStatus({ root: crew, ...shell, now: NOW })
  const fromHook = tidyStatus({ root: crew, ...hook, now: NOW })
  assert.equal(fromShell.resolved.root, realpathSync(crew))
  assert.deepEqual(fromShell.resolved, fromHook.resolved)
  assert.equal(fromShell.mismatch, false)
  assert.equal(fromHook.mismatch, false)

  // A working folder counts only when it is a desk, and only when the host names
  // no project.
  assert.equal(tidyStatus({ ...shell, cwd: home, now: NOW }).resolved.root, null)
  assert.equal(tidyStatus({ env: { CLAUDE_PROJECT_DIR: home, DESK_IDENTITY: "nobody" }, cwd: crew, homeDir: home, now: NOW }).resolved.root, null)

  // A personal desk tidies from the shell: the report prints the desk.
  const solo = soloDesk()
  const report = await cli(["--report", "--root", solo], { env: {}, cwd: solo, homeDir: home })
  assert.equal(report.code, 0, report.stdout)
  assert.match(report.stdout, /^This session's own desk: /mu)
})

test("--defer needs a reason and --refresh-identity needs a root", async () => {
  assert.deepEqual(await cli(["--defer"]), { code: 2, stdout: "", stderr: "tidy-status: --defer needs a value. Fix: tidy-status --defer <reason>.\n" })
  assert.deepEqual(await cli(["--defer", " "]), { code: 2, stdout: "", stderr: "tidy-status: --defer needs a one-line reason. Fix: tidy-status --defer <reason>.\n" })
  assert.deepEqual(await cli(["--refresh-identity"]), { code: 2, stdout: "", stderr: "tidy-status: --refresh-identity needs --root. Fix: tidy-status --refresh-identity --root <root>.\n" })
})

test("an unknown argument is refused with exit code 2 and one line naming the flags", async () => {
  const result = await cli(["--tidy-everything"])
  assert.equal(result.code, 2)
  assert.match(result.stderr, /^tidy-status: .*--tidy-everything.*Fix: .*\n$/u)
})

test("scripts/tidy-status.js runs the command line", () => {
  const root = soloDesk()
  const home = tempDir()
  // Keep the parent's environment (the coverage runner instruments child
  // processes through it), minus every variable that could bind a real desk.
  const env = { ...process.env, HOME: home, DESK: root }
  for (const key of ["DESK_ACTIVATION_CONFIG", "CLAUDE_PLUGIN_DATA", "CLAUDE_PROJECT_DIR", "DESK_PERSON", "DESK_IDENTITY"]) delete env[key]
  const report = execFileSync(process.execPath, [SCRIPT, "--report"], { encoding: "utf8", env, cwd: home })
  assert.match(report, /Organization findings in it: \d+/)
  const detect = spawnSync(process.execPath, [SCRIPT, "--detect", "--root", soloDesk({ messy: false })], { env, cwd: home })
  assert.equal(detect.status, 1)
})

// ── The desk's pre-commit hook comes with the tidy (round 12) ─────────────

test("a tidy report installs the desk's pre-commit hook; a tidy that stops early does not", async () => {
  const root = soloDesk()
  const calls = []
  const report = await cli(["--report", "--root", root], { env: { DESK: root }, spawnGh: noGh, installGuard: (guardRoot, options) => calls.push([guardRoot, typeof options.spawnGit]) })
  assert.equal(report.code, 0)
  assert.deepEqual(calls, [[root, "function"]])
  const plain = soloDesk({ git: false })
  const none = []
  assert.equal((await cli(["--report", "--root", plain], { env: { DESK: plain }, spawnGh: noGh, installGuard: (guardRoot) => none.push(guardRoot) })).code, 1)
  assert.deepEqual(none, [])
})

test("a tidy report really writes the hook into the desk's hooks folder", async () => {
  const root = soloDesk()
  const report = await cli(["--report", "--root", root], { env: { DESK: root }, spawnGh: noGh })
  assert.equal(report.code, 0)
  assert.match(readFileSync(path.join(root, ".git", "hooks", "pre-commit"), "utf8"), /desk-card-commit-guard/u)
})

test("several signed-in roster accounts: the cached gh login picks among them, and an account outside them is no person", () => {
  const root = crewDesk()
  const gh = tempDir()
  write(gh, "hosts.yml", "github.com:\n    users:\n        alice-login:\n        Bob-Login:\n    user: alice-login\n")
  const env = { GH_CONFIG_DIR: gh, XDG_STATE_HOME: tempDir() }
  assert.equal(resolvePerson(root, { env, homeDir: tempDir(), spawnGh: () => ({ status: 0, stdout: "bob-login\n" }), now: NOW }), "bob")
  assert.equal(resolvePerson(root, { env: { ...env, XDG_STATE_HOME: tempDir() }, homeDir: tempDir(), spawnGh: () => ({ status: 0, stdout: "orphan\n" }), now: NOW }), null)
})

for (const folder of ["", "desk", " desk"]) for (const track of ["track", " spaced"]) test(`writeRecordProblem sees unsaved work and a raw track move in ${JSON.stringify(track)} with the desk ${folder === "" ? "at its repository's top" : `in ${JSON.stringify(folder)}`}`, () => {
  const top = tempDir()
  const root = path.join(top, folder)
  const card = (name) => `---\ntitle: A\ntrack: ${JSON.stringify(name)}\n---\n\nA task.\n`
  write(root, `${track}/track.md`, "---\ntitle: T\n---\n")
  write(root, `${track}/task-a/task.md`, card(track))
  write(root, "other/track.md", "---\ntitle: Other\n---\n")
  initGit(top)
  git(top, "add", ".")
  git(top, "commit", "-qm", "seed")
  write(root, `${track}/task-a/new.md`, "New\n")
  git(top, "add", ".")
  write(root, "other/track.md", "---\ntitle: Somebody else's edit\n---\n")
  assert.equal(writeRecordProblem(root, root), null, "another track's unsaved work is ignored")
  write(root, `${track}/task-a/task.md`, `${card(track)}Unsaved.\n`)
  assert.match(writeRecordProblem(root, root), /still has an unstaged change/u)
  write(root, `${track}/task-a/task.md`, card(track))
  assert.equal(writeRecordProblem(root, root), null)
  git(root, "mv", track, "moved")
  assert.match(writeRecordProblem(root, root), /moved has a task card whose track: field doesn't name it/u)
})
