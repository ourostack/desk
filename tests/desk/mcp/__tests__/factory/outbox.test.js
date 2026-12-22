// The local outbox and consent: owner-only state, never inside a Git
// checkout, never through a symlink or a hard link. Every test runs against
// a throwaway HOME/XDG_STATE_HOME (never the real `~/.local/state`) and
// always cleans up.

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import {
  allOutboxNames,
  clearFinalize,
  factoryStateRoot,
  gitBlobSha,
  listFinalizeRequests,
  listMarkers,
  markDelivered,
  pendingFiles,
  quarantine,
  readConsent,
  readJobsIndex,
  readMachineSecret,
  readMarker,
  readStatus,
  readTriageOutbox,
  readTriageOutboxState,
  readVisibilityCache,
  requestFinalize,
  setConsent,
  setJobsForFile,
  updateStatus,
  updateTriageOutbox,
  rebuildJobsIndex,
  writeLocalFacts,
  writeMarker,
  writeStatus,
  writeVisibilityCache,
  withDerivationLock,
  withNamedLock,
  ownDeskVersion,
} from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { fakeRealPath } from "../_fake_real_root.js"
import { osEnv } from "../_os_env.js"
import { isWindows } from "../_platform.js"
import { removeTreeSync } from "../_remove_tree.js"

const nativeMac = { skip: process.platform !== "darwin" }

// Every best-effort cleanup unlink in outbox.js ends `.catch(() => {})`: the
// target might already be gone (another process's own cleanup, or a
// stale-lock race), and that must never surface as an error. Exercising the
// swallow itself (not just the surrounding function) means making that
// specific unlink genuinely fail: this pre-removes `targetFile` for real the
// moment code under test tries to unlink it, so the real `fs.unlink` call
// that follows throws an authentic `ENOENT` rather than a fabricated one —
// safe to call more than once, since every call after the first also finds
// it already gone.
async function withFailingUnlink(t, targetFile, run) {
  return withFailingUnlinkMatching(t, (target) => target === targetFile, run)
}

// Same as `withFailingUnlink`, but for a target whose exact path can't be
// known ahead of time (a randomly-named temp file): `matches(target)` picks
// which calls to force-fail.
async function withFailingUnlinkMatching(t, matches, run) {
  const original = fs.unlink.bind(fs)
  const mocked = t.mock.method(fs, "unlink", async (target, ...rest) => {
    if (matches(target)) await original(target).catch(() => {})
    return original(target, ...rest)
  })
  try {
    return await run()
  } finally {
    mocked.mock.restore()
  }
}

async function scratch(run) {
  // macOS's tmpdir() is itself a symlink (`/var` -> `/private/var`); realpath
  // it up front so every test's expected path already matches what
  // `factoryStateRoot`'s own realpath resolution returns.
  const rawBase = mkdtempSync(path.join(os.tmpdir(), "desk-factory-outbox-"))
  const base = await fs.realpath(rawBase)
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  try {
    return await run(env, base)
  } finally {
    removeTreeSync(base)
  }
}

function validLocalFacts(overrides = {}) {
  return {
    schema: "desk.factory.local/2",
    session: {
      host: "claude-code",
      id: "3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60",
      host_version: "2.1.282",
      entrypoint: "desktop",
      started_at: "2026-09-25T08:00:00.000Z",
      ended_at: "2026-09-25T09:30:00.000Z",
      end_reason: "prompt_input_exit",
      derived_through: "2026-09-25T09:30:00.000Z",
    },
    plugins: [{ name: "desk", version: "3.2.0-alpha.20" }],
    models: [{ id: "claude-opus-5-5", requests: 412, tokens: { input: 1200, output: 88000, cache_read: 9100000, cache_write: 410000, reasoning: null } }],
    agents: [{ n: 0, parent: null, model: "claude-opus-5-5" }],
    intervals: [{ kind: "turn", agent: 0, start: "2026-09-25T08:00:01.000Z", end: "2026-09-25T08:04:10.000Z" }],
    counts: { tool_calls: { shell: 1 }, tool_failures: {}, tool_retries: 0, api_retries: 0, compactions: 0 },
    refs: { prs: [], commits: [], unresolved: { prs: 0, commits: 0 } },
    jobs: [],
    unavailable: [],
    ...overrides,
  }
}

const STORE = "ourostack/factory"
const JOB = "9f2c4b1a7d3e5f60718293a4b5c6d7e8"
const JOB2 = "1a2b3c4d5e6f708192a3b4c5d6e7f809"
const JOB3 = "2b3c4d5e6f708192a3b4c5d6e7f8091a"

function validMarker(overrides = {}) {
  return {
    schema_version: 1,
    host: "claude-code",
    session_id: "3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60",
    log_path: "/tmp/session.log",
    cwd: "/tmp/project",
    desk_root: "/tmp/desk",
    end_reason: "prompt_input_exit",
    ended_at: "2026-09-25T09:30:00.000Z",
    plugins: [{ name: "desk", version: "3.2.0-alpha.20" }],
    updated_at: new Date().toISOString(),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// factoryStateRoot: the protected root.
// ---------------------------------------------------------------------------

test("retained triage history remains readable and updates preserve acknowledged rows", () => scratch(async (env) => {
  const store = "owner/repo"
  const history = { published: Array.from({ length: 37 }, (_, id) => ({ id, acknowledged: true })), pending: [] }
  assert.equal(await readTriageOutbox(env, store, "state.json"), null)
  await updateTriageOutbox(env, store, "state.json", (current) => {
    assert.equal(current, null)
    return history
  })
  assert.deepEqual(await readTriageOutbox(env, store, "state.json"), history)
  const changed = await updateTriageOutbox(env, store, "state.json", (current) => ({ ...current, pending: ["new"] }))
  assert.deepEqual(changed.published, history.published)
  assert.deepEqual(await readTriageOutbox(env, store, "state.json"), changed)
  await assert.rejects(updateTriageOutbox(env, store, "state.json", () => []), /record/u)
  assert.deepEqual(await readTriageOutbox(env, store, "state.json"), changed)
  assert.equal(await readTriageOutbox(env, "owner/other", "state.json"), null)
  await assert.rejects(readTriageOutbox(env, store, "../state.json"), /name/u)
}))

test("legacy triage batches distinguish stored null from damaged non-record data", () => scratch(async (env) => {
  const store = "owner/repo"
  const name = `${"a".repeat(16)}.json`
  const record = { legacy: true, rows: [{ accepted: true }] }
  await updateTriageOutbox(env, store, name, () => record)
  assert.deepEqual(await readTriageOutbox(env, store, name), record)
  const file = path.join(await factoryStateRoot(env), "triage-outbox", "owner__repo", name)
  await fs.writeFile(file, "null\n")
  assert.equal(await readTriageOutbox(env, store, name), null)
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((entry) => entry.includes(".corrupt-json-")), [])
  await fs.writeFile(file, '"not a record"\n')
  assert.equal(await readTriageOutbox(env, store, name), null)
  const [kept] = (await fs.readdir(path.dirname(file))).filter((entry) => entry.startsWith(`${name}.corrupt-json-`))
  assert.equal(await fs.readFile(path.join(path.dirname(file), kept), "utf8"), '"not a record"\n')
}))

test("legacy triage state reports damage while preserving refused records for inspection", () => scratch(async (env) => {
  const store = "owner/repo"
  const valid = (value) => value !== null && value.schema_version === 1
  assert.deepEqual(await readTriageOutboxState(env, store, valid), { state: null, damaged: 0 })
  const record = { schema_version: 1, published: ["acknowledged"] }
  await updateTriageOutbox(env, store, "state.json", () => record)
  assert.deepEqual(await readTriageOutboxState(env, store, valid), { state: record, damaged: 0 })
  const dir = path.join(await factoryStateRoot(env), "triage-outbox", "owner__repo")
  await fs.writeFile(path.join(dir, "state.json"), '{"schema_version":2}\n')
  assert.deepEqual(await readTriageOutboxState(env, store, valid), { state: null, damaged: 1 })
  await fs.writeFile(path.join(dir, "state.json"), "{", { mode: 0o600 })
  assert.deepEqual(await readTriageOutboxState(env, store, valid), { state: null, damaged: 2 })
  const kept = (await fs.readdir(dir)).filter((entry) => entry.startsWith("state.json.corrupt-json-"))
  assert.equal(kept.length, 2)
  const bytes = await Promise.all(kept.map((entry) => fs.readFile(path.join(dir, entry), "utf8")))
  assert.deepEqual(bytes.sort(), ["{", '{"schema_version":2}\n'].sort())
}))

test("factoryStateRoot creates an owner-only directory chain ending in ouroboros-skills/desk/factory", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  assert.equal(root, path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "factory"))
  let cursor = env.XDG_STATE_HOME
  for (const segment of ["ouroboros-skills", "desk", "factory"]) {
    cursor = path.join(cursor, segment)
    if (!isWindows) assert.equal((await fs.stat(cursor)).mode & 0o777, 0o700)
  }
}))

test("factoryStateRoot defaults to process.env when no env is given", () => scratch(async (env) => {
  const originalHome = process.env.HOME
  const originalXdg = process.env.XDG_STATE_HOME
  process.env.HOME = env.HOME
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME
  try {
    assert.equal(await factoryStateRoot(), path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "factory"))
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    if (originalXdg === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = originalXdg
  }
}))

test("factoryStateRoot falls back to os.homedir() when HOME itself is unset or blank, as long as XDG_STATE_HOME is explicit", () => scratch(async (env) => {
  assert.equal(await factoryStateRoot(osEnv({ XDG_STATE_HOME: env.XDG_STATE_HOME })), path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "factory"))
  assert.equal(await factoryStateRoot(osEnv({ HOME: "   ", XDG_STATE_HOME: env.XDG_STATE_HOME })), path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "factory"))
}))

test("factoryStateRoot expands a ~ XDG_STATE_HOME against HOME, and ignores a blank one", () => scratch(async (env) => {
  const expanded = await factoryStateRoot(osEnv({ HOME: env.HOME, XDG_STATE_HOME: "~/custom-state" }))
  assert.equal(expanded, path.join(env.HOME, "custom-state", "ouroboros-skills", "desk", "factory"))
  const blank = await factoryStateRoot(osEnv({ HOME: env.HOME, XDG_STATE_HOME: "   " }))
  assert.equal(blank, path.join(env.HOME, ".local", "state", "ouroboros-skills", "desk", "factory"))
}))

test("factoryStateRoot is idempotent and repairs a mode that drifted", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  await fs.chmod(root, 0o755)
  assert.equal(await factoryStateRoot(env), root)
  if (!isWindows) assert.equal((await fs.stat(root)).mode & 0o777, 0o700)
}))

test("factoryStateRoot refuses a state root inside a Git checkout", () => scratch(async (env) => {
  mkdirSync(env.XDG_STATE_HOME, { recursive: true })
  mkdirSync(path.join(env.HOME, ".git"), { recursive: true })
  await assert.rejects(() => factoryStateRoot(env), /is inside a Git checkout/u)
}))

test("factoryStateRoot refuses a symlinked ancestor of XDG_STATE_HOME before creating anything (resolved via realpath)", () => scratch(async (env, base) => {
  const realTarget = path.join(base, "elsewhere")
  mkdirSync(realTarget, { recursive: true })
  mkdirSync(path.join(realTarget, ".git"), { recursive: true })
  const linkedStateHome = path.join(base, "linked-state")
  symlinkSync(realTarget, linkedStateHome)
  await assert.rejects(
    () => factoryStateRoot(osEnv({ HOME: env.HOME, XDG_STATE_HOME: path.join(linkedStateHome, "sub") })),
    /Git checkout/u,
  )
  // Nothing was created inside the checkout by the refused call.
  assert.deepEqual(readdirSync(realTarget).sort(), [".git"])
}))

test("factoryStateRoot refuses a symlinked path component among its own three segments", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const deskDir = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk")
  removeTreeSync(root)
  removeTreeSync(deskDir)
  const decoy = path.join(env.HOME, "decoy")
  mkdirSync(decoy, { recursive: true })
  symlinkSync(decoy, deskDir)
  await assert.rejects(() => factoryStateRoot(env), /is a symlink/u)
}))

test("factoryStateRoot refuses a path component that is a plain file, not a directory", () => scratch(async (env) => {
  mkdirSync(env.XDG_STATE_HOME, { recursive: true })
  mkdirSync(path.join(env.XDG_STATE_HOME, "ouroboros-skills"), { recursive: true })
  writeFileSync(path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk"), "not a directory")
  await assert.rejects(() => factoryStateRoot(env), /is not a directory/u)
}))

// A desk root under the OS temp directory is, by construction, ephemeral (a
// scratch or test desk); paired with a state home that resolved somewhere
// else, that is exactly the shape of a test whose own isolation did not
// reach the state home (ourostack/desk: a leak that recorded factory
// evaluate-requests naming `desk-test-*` fixture roots under a developer's
// real ~/.local/state). `factoryStateRoot` refuses that combination before
// creating anything, independent of (and in addition to) the test harness
// that is meant to keep every desk root's own state home in temp too.
test("factoryStateRoot refuses a temp-directory desk root paired with a state home outside the OS temp directory", () => scratch(async (env) => {
  const deskRoot = mkdtempSync(path.join(os.tmpdir(), "desk-outbox-consistency-"))
  const outsideTemp = fakeRealPath("desk-outbox-consistency-state-")
  await assert.rejects(
    () => factoryStateRoot(osEnv({ HOME: outsideTemp }), { deskRoot }),
    /a temp-directory desk root paired with a factory state home outside the OS temp directory is refused/u,
  )
  assert.equal(existsSync(outsideTemp), false, "the refused call created nothing")
  removeTreeSync(deskRoot)
}))

test("factoryStateRoot allows a temp-directory desk root when its state home is also under the OS temp directory", () => scratch(async (env, base) => {
  const deskRoot = path.join(base, "desk")
  mkdirSync(deskRoot, { recursive: true })
  const root = await factoryStateRoot(env, { deskRoot })
  assert.ok(root.startsWith(await fs.realpath(os.tmpdir())))
}))

test("factoryStateRoot is unaffected by a desk root outside the OS temp directory, whatever the state home resolves to", () => scratch(async (env) => {
  const deskRoot = fakeRealPath("desk-outbox-consistency-real-")
  const root = await factoryStateRoot(env, { deskRoot })
  assert.ok(root.startsWith(env.XDG_STATE_HOME))
}))

test("factoryStateRoot clears an inherited macOS ACL grant on its own segments", nativeMac, () => scratch(async (env) => {
  mkdirSync(env.XDG_STATE_HOME, { recursive: true })
  execFileSync("/bin/chmod", ["+a", "everyone allow list,search", env.XDG_STATE_HOME], { timeout: 5000 })
  const root = await factoryStateRoot(env)
  for (const target of [path.join(env.XDG_STATE_HOME, "ouroboros-skills"), root]) {
    assert.doesNotMatch(execFileSync("/bin/ls", ["-ldeq", target], { encoding: "utf8" }), /^\s*\d+:/mu)
  }
  assert.match(execFileSync("/bin/ls", ["-ldeq", env.XDG_STATE_HOME], { encoding: "utf8" }), /everyone allow/u, "the shared state home is not ours to reconfigure")
}))

// ---------------------------------------------------------------------------
// Windows protection: the same shared `protectWindowsPaths` routine
// `store.js` uses, with an injected platform and a stand-in provider (the
// `windows_store.test.js` pattern), so this exercises the real call path,
// batched once per operation, on every CI platform, not only native Windows.
// ---------------------------------------------------------------------------

function fakeWindowsEnv(env, base) {
  const systemRoot = path.join(base, "fake-system-root")
  mkdirSync(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0"), { recursive: true })
  writeFileSync(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "stand-in; the runner is injected")
  return { ...env, SystemRoot: systemRoot }
}

function fakeWindowsRunner(calls) {
  return async ({ payload }) => {
    const request = JSON.parse(payload)
    calls.push(request.paths)
    return {
      code: 0,
      stdout: JSON.stringify({
        status: "ok",
        results: request.paths.map((entry) => ({
          ...entry, owner_sid: "S-1-5-21-1-2-3-1001", owner_reassigned: false, protected: true, rule_count: 1,
        })),
      }),
      stderr: "",
    }
  }
}

test("marker readers apply Windows protection to the directory and each leaf before returning data", () => scratch(async (env, base) => {
  const winEnv = fakeWindowsEnv(env, base)
  const calls = []
  const options = { platform: "win32", runner: fakeWindowsRunner(calls) }
  const marker = validMarker()
  await writeMarker(winEnv, marker, options)
  const root = await factoryStateRoot(winEnv, options)
  const file = path.join(root, "markers", `${marker.host}-${marker.session_id}.json`)
  calls.length = 0
  assert.deepEqual(await readMarker(winEnv, file, options), marker)
  assert.deepEqual(await listMarkers(winEnv, options), [marker])
  const protectedPaths = calls.flat().map((entry) => entry.path)
  assert.equal(protectedPaths.filter((p) => p === path.dirname(file)).length, 2)
  assert.equal(protectedPaths.filter((p) => p === file).length, 2)
}))

test("derivation locks serialize concurrent callers with default options and release their files", () => scratch(async (env) => {
  let active = 0, maximum = 0
  const body = async (root) => {
    assert.equal(path.basename(root), "factory")
    active += 1
    maximum = Math.max(maximum, active)
    await new Promise((resolve) => setTimeout(resolve, 15))
    active -= 1
  }
  const name = "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60.json"
  await Promise.all([withDerivationLock(env, name, body), withDerivationLock(env, name, body, {})])
  assert.equal(maximum, 1)
  assert.deepEqual(await fs.readdir(path.join(await factoryStateRoot(env), "deriving")), [])
}))

test("withNamedLock serializes concurrent callers under one name, leaves no lock file behind, and returns the body's own value", () => scratch(async (env) => {
  let active = 0, maximum = 0
  const body = async () => {
    active += 1
    maximum = Math.max(maximum, active)
    await new Promise((resolve) => setTimeout(resolve, 15))
    active -= 1
    return "done"
  }
  const [a, b] = await Promise.all([withNamedLock(env, "desk-problem-desk-sync", body), withNamedLock(env, "desk-problem-desk-sync", body)])
  assert.equal(maximum, 1)
  assert.deepEqual([a, b], ["done", "done"])
  assert.deepEqual(await fs.readdir(path.join(await factoryStateRoot(env), "locks")), [])
}))

test("withNamedLock refuses a name that isn't a safe path segment", () => scratch(async (env) => {
  await assert.rejects(withNamedLock(env, "not/safe", async () => {}), TypeError)
  await assert.rejects(withNamedLock(env, "", async () => {}), TypeError)
  await assert.rejects(withNamedLock(env, "Upper-Case", async () => {}), TypeError)
}))

test("two differently named locks never block each other", () => scratch(async (env) => {
  let concurrent = 0, maximum = 0
  let bothInside
  const overlapped = new Promise((resolve) => { bothInside = resolve })
  // Each lock first protects its own folder, which can take about a second on Windows, so a fixed short sleep would let one body finish before the other starts. Each body waits (bounded) until both are inside.
  const body = async () => {
    concurrent += 1
    maximum = Math.max(maximum, concurrent)
    if (concurrent === 2) bothInside()
    await Promise.race([overlapped, new Promise((resolve) => setTimeout(resolve, 20000))])
    concurrent -= 1
  }
  await Promise.all([withNamedLock(env, "lock-a", body), withNamedLock(env, "lock-b", body)])
  assert.equal(maximum, 2)
}))

test("an outbox listing error cannot be reported as an empty pending queue", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  await fs.mkdir(path.join(root, "outbox"))
  await fs.writeFile(path.join(root, "outbox", "ourostack__factory"), "")
  await assert.rejects(pendingFiles(env, STORE, { publishedBytesFor: () => "" }), { code: "ENOTDIR" })
}))

test("factoryStateRoot protects its own three segments with one batched Windows call, and never touches the shared state home", () => scratch(async (env, base) => {
  const winEnv = fakeWindowsEnv(env, base)
  const calls = []
  const root = await factoryStateRoot(winEnv, { platform: "win32", runner: fakeWindowsRunner(calls) })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].length, 3)
  assert.deepEqual(calls[0].map((entry) => entry.kind), ["directory", "directory", "directory"])
  assert.equal(calls[0].at(-1).path, root)
  assert.equal(calls[0][0].path, path.join(env.XDG_STATE_HOME, "ouroboros-skills"))
}))

test("factoryStateRoot refuses on win32 before creating anything when the Windows ACL provider is unavailable", () => scratch(async (scratchEnv) => {
  // Deliberately without SystemRoot, which the refusal names (a Windows host always has it).
  const { SystemRoot, ...env } = scratchEnv
  await assert.rejects(
    () => factoryStateRoot(env, { platform: "win32", runner: () => assert.fail("must not run without an available provider") }),
    /desk_factory: Windows ACL protection needs %SystemRoot%/u,
  )
  assert.equal(readdirSync(env.HOME).includes("state"), false)
}))

test("writeLocalFacts protects the outbox subfolder and the written file with one batched Windows call, separate from factoryStateRoot's own", () => scratch(async (env, base) => {
  const winEnv = fakeWindowsEnv(env, base)
  await setConsent(winEnv, { store: STORE, contribute: true }, { platform: "win32", runner: fakeWindowsRunner([]) })
  const calls = []
  const result = await writeLocalFacts(winEnv, STORE, validLocalFacts(), { platform: "win32", runner: fakeWindowsRunner(calls) })
  assert.equal(result.written, true)
  // One call for factoryStateRoot's three root segments, one for the new
  // outbox/<slug> subfolder plus the written file together.
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].map((entry) => entry.kind), ["directory", "directory", "directory"])
  const second = calls[1]
  assert.equal(second.at(-1).kind, "file")
  assert.equal(path.basename(second.at(-1).path), result.name)
  assert.equal(second.at(-1).created, true)
  assert.ok(second.slice(0, -1).every((entry) => entry.kind === "directory"))
}))

test("readMachineSecret protects the secret file with one batched Windows call on creation, and does not repeat it on an ordinary successful read", () => scratch(async (env, base) => {
  const winEnv = fakeWindowsEnv(env, base)
  const createCalls = []
  await readMachineSecret(winEnv, { platform: "win32", runner: fakeWindowsRunner(createCalls) })
  // factoryStateRoot's own batch, then one batch for the secret file itself.
  assert.equal(createCalls.length, 2)
  const createdEntry = createCalls[1][0]
  assert.equal(createdEntry.kind, "file")
  assert.equal(path.basename(createdEntry.path), "machine-secret")
  assert.equal(createdEntry.created, true)

  // A later, ordinary read finds a valid secret on its first (unlocked) try
  // and returns it without re-running the Windows ACL step — it was already
  // applied at creation and inherits from the already-protected parent
  // directory, so re-verifying it on every read would mean one PowerShell
  // invocation per read.
  const readCalls = []
  await readMachineSecret(winEnv, { platform: "win32", runner: fakeWindowsRunner(readCalls) })
  assert.equal(readCalls.length, 1)
}))

test("readMachineSecret re-protects the secret file on Windows when a rotation actually happens", () => scratch(async (env, base) => {
  const winEnv = fakeWindowsEnv(env, base)
  await readMachineSecret(winEnv, { platform: "win32", runner: fakeWindowsRunner([]) })
  const root = await factoryStateRoot(winEnv, { platform: "win32", runner: fakeWindowsRunner([]) })
  await fs.writeFile(path.join(root, "machine-secret"), Buffer.alloc(3), { mode: 0o600 })
  const rotateCalls = []
  await readMachineSecret(winEnv, { platform: "win32", runner: fakeWindowsRunner(rotateCalls) })
  const fileEntries = rotateCalls.flat().filter((entry) => entry.kind === "file")
  assert.ok(fileEntries.some((entry) => path.basename(entry.path) === "machine-secret" && entry.created === true))
}))

test("a failing Windows ACL batch never reaches the callback: writeLocalFacts rejects and nothing is left readable as delivered", () => scratch(async (env, base) => {
  const winEnv = fakeWindowsEnv(env, base)
  await setConsent(winEnv, { store: STORE, contribute: true }, { platform: "win32", runner: fakeWindowsRunner([]) })
  const failure = new Error("native protection refused")
  await assert.rejects(
    () => writeLocalFacts(winEnv, STORE, validLocalFacts(), {
      platform: "win32",
      runner: async () => {
        throw failure
      },
    }),
    (error) => error === failure,
  )
}))

// ---------------------------------------------------------------------------
// gitBlobSha: must match `git hash-object`.
// ---------------------------------------------------------------------------

test("gitBlobSha matches git hash-object for three sample payloads", () => {
  for (const sample of ["", "hello world\n", JSON.stringify({ a: 1, b: [2, 3] })]) {
    const expected = execFileSync("git", ["hash-object", "--stdin"], { input: sample, encoding: "utf8" }).trim()
    assert.equal(gitBlobSha(sample), expected)
    assert.equal(gitBlobSha(Buffer.from(sample, "utf8")), expected)
  }
})

// ---------------------------------------------------------------------------
// Consent.
// ---------------------------------------------------------------------------

test("readConsent defaults to an empty decision set", () => scratch(async (env) => {
  assert.deepEqual(await readConsent(env), { schema_version: 1, stores: {} })
}))

test("setConsent creates an intake_id on the first yes and keeps it on a later no", () => scratch(async (env) => {
  const yes = await setConsent(env, { store: STORE, contribute: true }, { now: () => "2026-01-01T00:00:00.000Z" })
  const record = yes.stores[STORE]
  assert.equal(record.contribute, true)
  assert.match(record.intake_id, /^[0-9a-f]{16}$/u)
  assert.equal(record.account, null)
  assert.equal(record.decided_at, "2026-01-01T00:00:00.000Z")

  const no = await setConsent(env, { store: STORE, contribute: false, account: "ari" }, { now: () => "2026-01-02T00:00:00.000Z" })
  const later = no.stores[STORE]
  assert.equal(later.contribute, false)
  assert.equal(later.intake_id, record.intake_id, "a later no keeps the existing intake_id")
  assert.equal(later.account, "ari")
  assert.equal((await readConsent(env)).stores[STORE].intake_id, record.intake_id)
}))

test("setConsent keeps intake_id null across repeated no decisions, and only mints one on a later yes", () => scratch(async (env) => {
  const first = await setConsent(env, { store: STORE, contribute: false })
  assert.equal(first.stores[STORE].intake_id, null)
  const second = await setConsent(env, { store: STORE, contribute: false })
  assert.equal(second.stores[STORE].intake_id, null)
  const third = await setConsent(env, { store: STORE, contribute: true })
  assert.match(third.stores[STORE].intake_id, /^[0-9a-f]{16}$/u)
}))

test("setConsent rejects a malformed store, a non-boolean contribute, a malformed account, and a missing options object", () => scratch(async (env) => {
  await assert.rejects(() => setConsent(env, { store: "not-a-repo", contribute: true }), TypeError)
  await assert.rejects(() => setConsent(env, { store: STORE, contribute: "yes" }), TypeError)
  await assert.rejects(() => setConsent(env, { store: STORE, contribute: true, account: "" }), TypeError)
  await assert.rejects(() => setConsent(env), TypeError)
}))

test("setConsent refuses to write through a symlinked consent.json", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const decoy = path.join(env.HOME, "decoy-consent.json")
  writeFileSync(decoy, "{}")
  symlinkSync(decoy, path.join(root, "consent.json"))
  await assert.rejects(() => readConsent(env), /is a symlink/u)
}))

test("setConsent writes are atomic: two writes leave no temp files and the final content is the second write", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  await setConsent(env, { store: STORE, contribute: false })
  const root = await factoryStateRoot(env)
  const leftovers = readdirSync(root).filter((name) => name.startsWith(".tmp-"))
  assert.deepEqual(leftovers, [])
  assert.equal((await readConsent(env)).stores[STORE].contribute, false)
  if (!isWindows) assert.equal((await fs.stat(path.join(root, "consent.json"))).mode & 0o777, 0o600)
}))

test("setConsent serializes 16 concurrent decisions for different stores so all 16 survive", () => scratch(async (env) => {
  const stores = Array.from({ length: 16 }, (_, index) => `owner/store-${index}`)
  await Promise.all(stores.map((store) => setConsent(env, { store, contribute: true })))
  const consent = await readConsent(env)
  assert.deepEqual(Object.keys(consent.stores).sort(), stores.slice().sort())
  for (const store of stores) assert.equal(consent.stores[store].contribute, true)
}))

test("a corrupt consent.json is moved aside and read as empty, not thrown", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "consent.json")
  writeFileSync(file, "{ not valid json", { mode: 0o600 })
  const consent = await readConsent(env)
  assert.deepEqual(consent, { schema_version: 1, stores: {} })
  const siblings = readdirSync(root).filter((name) => name.startsWith("consent.json.corrupt-json"))
  assert.equal(siblings.length, 1)
}))

test("a second corrupt consent.json in the same session picks the next free corrupt-json sibling name", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "consent.json")
  writeFileSync(`${file}.corrupt-json-1`, "already taken", { mode: 0o600 })
  writeFileSync(file, "{ not valid json", { mode: 0o600 })
  await readConsent(env)
  const siblings = readdirSync(root).filter((name) => name.startsWith("consent.json.corrupt-json")).sort()
  assert.deepEqual(siblings, ["consent.json.corrupt-json-1", "consent.json.corrupt-json-2"])
}))

test("valid JSON of the wrong shape is moved aside exactly like a parse failure, not thrown", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "consent.json")
  for (const badShape of ["null", "[]", '"a string"', '{"schema_version":1}']) {
    writeFileSync(file, badShape, { mode: 0o600 })
    assert.deepEqual(await readConsent(env), { schema_version: 1, stores: {} })
    const siblings = readdirSync(root).filter((name) => name.startsWith("consent.json.corrupt-json"))
    assert.equal(siblings.length, 1)
    for (const sibling of siblings) await fs.unlink(path.join(root, sibling))
  }
}))

test("setConsent still works after a wrong-shape consent.json is moved aside", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "consent.json"), "[]", { mode: 0o600 })
  const result = await setConsent(env, { store: STORE, contribute: true })
  assert.equal(result.stores[STORE].contribute, true)
}))

test("a hard-linked consent.json is refused on read, not silently used", () => scratch(async (env, base) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "consent.json")
  writeFileSync(file, JSON.stringify({ schema_version: 1, stores: {} }), { mode: 0o600 })
  const decoy = path.join(base, "linked-consent.json")
  await fs.link(file, decoy)
  await assert.rejects(() => readConsent(env), /is hard-linked/u)
}))

test("readVisibilityCache skips an entry that isn't shaped like one (such as null) instead of throwing", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "visibility.json"), JSON.stringify({
    good: { visibility: "public", checked_at: "2026-01-01T00:00:00.000Z" },
    bad: null,
  }), { mode: 0o600 })
  const cache = await readVisibilityCache(env, { now: () => "2026-01-02T00:00:00.000Z" })
  assert.deepEqual(Object.keys(cache), ["good"])
}))

test("a jobs-index.json holding an array is moved aside and read as empty, rather than merged into", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "jobs-index.json"), "[]", { mode: 0o600 })
  assert.deepEqual(await readJobsIndex(env), {})
  const next = await setJobsForFile(env, "claude-code-a.json", [JOB])
  assert.deepEqual(next, { [JOB]: ["claude-code-a.json"] })
}))

test("a status.json holding the wrong shape is moved aside and read as empty", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "status.json"), JSON.stringify({ not: "the right shape" }), { mode: 0o600 })
  assert.deepEqual(await readStatus(env), { last_flush: {} })
}))

// ---------------------------------------------------------------------------
// writeLocalFacts.
// ---------------------------------------------------------------------------

test("writeLocalFacts is a no-op when the store has no consent decision", () => scratch(async (env) => {
  const result = await writeLocalFacts(env, STORE, validLocalFacts())
  assert.deepEqual(result, { written: false, errors: [] })
  const root = await factoryStateRoot(env)
  assert.deepEqual(readdirSync(root).includes("outbox"), false)
}))

test("writeLocalFacts is a no-op when the store's consent is contribute: false", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: false })
  const result = await writeLocalFacts(env, STORE, validLocalFacts())
  assert.deepEqual(result, { written: false, errors: [] })
}))

test("writeLocalFacts never writes invalid facts, and reports the validator's errors", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const broken = validLocalFacts()
  delete broken.session.host
  const result = await writeLocalFacts(env, STORE, broken)
  assert.equal(result.written, false)
  assert.ok(result.errors.length > 0)
  const root = await factoryStateRoot(env)
  assert.deepEqual(readdirSync(root).includes("outbox"), false)
}))

test("writeLocalFacts writes valid facts to the outbox, owner-only, canonical bytes plus one newline", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const facts = validLocalFacts()
  const result = await writeLocalFacts(env, STORE, facts)
  assert.equal(result.written, true)
  assert.equal(result.name, "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60.json")
  const file = path.join(await factoryStateRoot(env), "outbox", "ourostack__factory", result.name)
  const bytes = await fs.readFile(file)
  assert.equal(bytes.toString("utf8"), `${JSON.stringify(facts)}\n`)
  if (!isWindows) assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
}))

test("storeSlug rejects a store that is not owner/repo", () => scratch(async (env) => {
  await assert.rejects(() => writeLocalFacts(env, "not-a-repo", validLocalFacts()), TypeError)
}))

test("a JSON read refuses a directory sitting where the file belongs, rather than silently treating it as absent", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  await fs.mkdir(path.join(root, "consent.json"))
  await assert.rejects(() => readConsent(env), /is not a regular file/u)
}))

test("a directory listing surfaces an unexpected error when a file sits where a directory belongs", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "markers"), "not a directory")
  await assert.rejects(() => listMarkers(env), /not a directory/u)
}))

// ---------------------------------------------------------------------------
// pendingFiles / markDelivered / quarantine.
// ---------------------------------------------------------------------------

function published(tag) {
  return Buffer.from(JSON.stringify({ tag }))
}

test("pendingFiles is empty when the store has never been written to", () => scratch(async (env) => {
  assert.deepEqual(await pendingFiles(env, STORE, { publishedBytesFor: () => published("x") }), [])
}))

test("pendingFiles requires publishedBytesFor to be a function", () => scratch(async (env) => {
  await assert.rejects(() => pendingFiles(env, STORE, {}), TypeError)
}))

test("pendingFiles lists undelivered files, re-sends a file whose published bytes changed, skips an unchanged delivered one, excludes quarantine, and skips a file the transform can't publish", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const a = (await writeLocalFacts(env, STORE, validLocalFacts())).name
  const b = (await writeLocalFacts(env, STORE, validLocalFacts({
    session: { ...validLocalFacts().session, id: "4c1d2e5f-9b2e-5d3f-af4b-2c3d4e5f6071" },
  }))).name
  const c = (await writeLocalFacts(env, STORE, validLocalFacts({
    session: { ...validLocalFacts().session, id: "5d2e3f60-ac3f-6e40-b05c-3d4e5f607182" },
  }))).name

  const bytesFor = { [a]: published("a1"), [b]: published("b1"), [c]: null }
  const publishedBytesFor = (facts) => bytesFor[`${facts.session.host}-${facts.session.id}.json`]

  let pending = await pendingFiles(env, STORE, { publishedBytesFor })
  assert.deepEqual(pending.map((entry) => entry.name).sort(), [a, b].sort())
  assert.ok(Buffer.isBuffer(pending[0].localBytes))

  await markDelivered(env, STORE, { name: a, publishedBlobSha: gitBlobSha(bytesFor[a]) })
  await markDelivered(env, STORE, { name: b, publishedBlobSha: gitBlobSha(bytesFor[b]) })
  pending = await pendingFiles(env, STORE, { publishedBytesFor })
  assert.deepEqual(pending, [])

  bytesFor[a] = published("a2")
  pending = await pendingFiles(env, STORE, { publishedBytesFor })
  assert.deepEqual(pending.map((entry) => entry.name), [a])

  await quarantine(env, STORE, a, "implausible_session_span")
  pending = await pendingFiles(env, STORE, { publishedBytesFor })
  assert.deepEqual(pending, [])
}))

test("pendingFiles quarantines a file that fails to parse as JSON with reason invalid, rather than throwing", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const name = (await writeLocalFacts(env, STORE, validLocalFacts())).name
  const root = await factoryStateRoot(env)
  const outboxFile = path.join(root, "outbox", "ourostack__factory", name)
  await fs.writeFile(outboxFile, "{ not valid", { mode: 0o600 })
  const pending = await pendingFiles(env, STORE, { publishedBytesFor: () => published("x") })
  assert.deepEqual(pending, [])
  const quarantineFile = path.join(root, "quarantine", "ourostack__factory", name)
  assert.deepEqual(JSON.parse(await fs.readFile(quarantineFile, "utf8")).reason, "invalid")
}))

test("pendingFiles never follows a symlink planted in the outbox directory", () => scratch(async (env, base) => {
  await setConsent(env, { store: STORE, contribute: true })
  await writeLocalFacts(env, STORE, validLocalFacts())
  const root = await factoryStateRoot(env)
  const outboxDir = path.join(root, "outbox", "ourostack__factory")
  const secret = path.join(base, "secret.json")
  writeFileSync(secret, JSON.stringify(validLocalFacts({ session: { ...validLocalFacts().session, id: "6e3f4071-bd40-7f51-c16d-4e5f60718293" } })))
  const evilName = "claude-code-6e3f4071-bd40-7f51-c16d-4e5f60718293.json"
  symlinkSync(secret, path.join(outboxDir, evilName))
  const pending = await pendingFiles(env, STORE, { publishedBytesFor: () => published("x") })
  assert.deepEqual(pending.map((entry) => entry.name).sort(), [(await writeLocalFacts(env, STORE, validLocalFacts())).name].filter(Boolean).sort())
  assert.equal(pending.some((entry) => entry.name === evilName), false)
}))

test("pendingFiles never returns a hard link to a file outside the state root", () => scratch(async (env, base) => {
  await setConsent(env, { store: STORE, contribute: true })
  const root = await factoryStateRoot(env)
  const outboxDir = path.join(root, "outbox", "ourostack__factory")
  await fs.mkdir(outboxDir, { recursive: true })
  const outsideName = "claude-code-6e3f4071-bd40-7f51-c16d-4e5f60718293.json"
  const outsideFile = path.join(base, "outside.json")
  writeFileSync(outsideFile, JSON.stringify(validLocalFacts({ session: { ...validLocalFacts().session, id: "6e3f4071-bd40-7f51-c16d-4e5f60718293" } })))
  await fs.link(outsideFile, path.join(outboxDir, outsideName))
  const pending = await pendingFiles(env, STORE, { publishedBytesFor: () => published("x") })
  assert.equal(pending.some((entry) => entry.name === outsideName), false)
}))

test("markDelivered rejects a bad name or a malformed blob sha", () => scratch(async (env) => {
  await assert.rejects(() => markDelivered(env, STORE, { name: "", publishedBlobSha: "a".repeat(40) }), TypeError)
  await assert.rejects(() => markDelivered(env, STORE, { name: "x.json", publishedBlobSha: "not-a-sha" }), TypeError)
}))

test("markDelivered merges into the existing delivered map rather than replacing it, even under 16 concurrent writers", () => scratch(async (env) => {
  const names = Array.from({ length: 16 }, (_, index) => `claude-code-${String(index).padStart(8, "0")}-0000-4000-8000-000000000000.json`)
  await Promise.all(names.map((name) => markDelivered(env, STORE, { name, publishedBlobSha: gitBlobSha(name) })))
  const root = await factoryStateRoot(env)
  const delivered = JSON.parse(await fs.readFile(path.join(root, "delivered", "ourostack__factory.json"), "utf8"))
  assert.equal(Object.keys(delivered).length, 16)
  for (const name of names) assert.equal(delivered[name], gitBlobSha(name))
}))

test("quarantine rejects a name that isn't a real outbox file name (including .. and .) and a malformed reason code", () => scratch(async (env) => {
  await assert.rejects(() => quarantine(env, STORE, "..", "implausible_session_span"), TypeError)
  await assert.rejects(() => quarantine(env, STORE, ".", "implausible_session_span"), TypeError)
  await assert.rejects(() => quarantine(env, STORE, "a/b.json", "implausible_session_span"), TypeError)
  await assert.rejects(() => quarantine(env, STORE, "not-a-real-name.json", "implausible_session_span"), TypeError)
  const validName = "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60.json"
  await assert.rejects(() => quarantine(env, STORE, validName, "Not-Valid!"), TypeError)
}))

test("quarantine writes { reason, at } under the outbox file's own name", () => scratch(async (env) => {
  const validName = "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60.json"
  const record = await quarantine(env, STORE, validName, "session_id_not_v4", { now: () => "2026-01-01T00:00:00.000Z" })
  assert.deepEqual(record, { reason: "session_id_not_v4", desk_version: ownDeskVersion(), at: "2026-01-01T00:00:00.000Z" })
  const file = path.join(await factoryStateRoot(env), "quarantine", "ourostack__factory", validName)
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), record)
}))

// ---------------------------------------------------------------------------
// Markers.
// ---------------------------------------------------------------------------

test("a .git inside an owned subfolder (not just the three root segments) is refused", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  await fs.mkdir(path.join(root, "markers"), { recursive: true })
  await fs.mkdir(path.join(root, "markers", ".git"), { recursive: true })
  await assert.rejects(() => writeMarker(env, validMarker()), /Git checkout/u)
}))

test("writeMarker writes markers/<host>-<session_id>.json and listMarkers reads it back", () => scratch(async (env) => {
  const marker = validMarker()
  await writeMarker(env, marker)
  assert.deepEqual(await listMarkers(env), [marker])
}))

test("writeMarker rejects a non-object, a wrong key set, a bad schema_version, a bad host and a bad session_id", () => scratch(async (env) => {
  await assert.rejects(() => writeMarker(env, null), TypeError)
  await assert.rejects(() => writeMarker(env, { ...validMarker(), extra: "field" }), TypeError)
  const missingKey = validMarker()
  delete missingKey.cwd
  await assert.rejects(() => writeMarker(env, missingKey), TypeError)
  await assert.rejects(() => writeMarker(env, validMarker({ schema_version: 2 })), TypeError)
  await assert.rejects(() => writeMarker(env, validMarker({ host: "cursor" })), TypeError)
  await assert.rejects(() => writeMarker(env, validMarker({ session_id: "not-a-uuid" })), TypeError)
  await assert.rejects(() => writeMarker(env, validMarker({ updated_at: "2026-01-01" })), TypeError)
}))

test("listMarkers is empty when nothing has been written yet", () => scratch(async (env) => {
  assert.deepEqual(await listMarkers(env), [])
}))

test("listMarkers ignores an entry whose name doesn't match the marker shape at all, such as a fresh leftover temp file", () => scratch(async (env) => {
  const marker = validMarker()
  await writeMarker(env, marker)
  const dir = path.join(await factoryStateRoot(env), "markers")
  writeFileSync(path.join(dir, ".tmp-not-a-marker-12345-abcdef00"), "leftover", { mode: 0o600 })
  assert.deepEqual(await listMarkers(env), [marker])
}))

test("listMarkers prunes a marker older than 30 days and keeps a fresh one", () => scratch(async (env) => {
  const stale = validMarker({ session_id: "3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60", updated_at: "2026-01-01T00:00:00.000Z" })
  const fresh = validMarker({ session_id: "4c1d2e5f-9b2e-5d3f-af4b-2c3d4e5f6071", updated_at: "2026-03-01T00:00:00.000Z" })
  await writeMarker(env, stale)
  await writeMarker(env, fresh)
  const now = () => "2026-03-05T00:00:00.000Z"
  const kept = await listMarkers(env, { now })
  assert.deepEqual(kept, [fresh])
  const dir = path.join(await factoryStateRoot(env), "markers")
  assert.deepEqual(readdirSync(dir), [`claude-code-${fresh.session_id}.json`])
}))

test("listMarkers prunes a marker whose updated_at cannot be parsed, rather than keeping it forever", () => scratch(async (env) => {
  const marker = validMarker()
  await writeMarker(env, marker)
  const file = path.join(await factoryStateRoot(env), "markers", `${marker.host}-${marker.session_id}.json`)
  await fs.writeFile(file, JSON.stringify({ ...marker, updated_at: "2026-01-01T00:00:00.000Z" }).replace('"updated_at":"2026-01-01T00:00:00.000Z"', '"updated_at":"garbage"'), { mode: 0o600 })
  assert.deepEqual(await listMarkers(env), [])
}))

test("a corrupt marker is dropped without blocking the rest", () => scratch(async (env) => {
  const good = validMarker()
  await writeMarker(env, good)
  const root = await factoryStateRoot(env)
  const badFile = path.join(root, "markers", "claude-code-4c1d2e5f-9b2e-5d3f-af4b-2c3d4e5f6071.json")
  await fs.writeFile(badFile, "{ not valid json", { mode: 0o600 })
  assert.deepEqual(await listMarkers(env), [good])
}))

test("dropping a corrupt marker tolerates it already being gone", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const badFile = path.join(root, "markers", "claude-code-4c1d2e5f-9b2e-5d3f-af4b-2c3d4e5f6071.json")
  await fs.mkdir(path.dirname(badFile), { recursive: true })
  await fs.writeFile(badFile, "{ not valid json", { mode: 0o600 })
  await withFailingUnlink(t, badFile, async () => {
    assert.deepEqual(await listMarkers(env), [])
  })
}))

test("pruning an expired marker tolerates it already being gone", (t) => scratch(async (env) => {
  const stale = validMarker({ updated_at: "2026-01-01T00:00:00.000Z" })
  await writeMarker(env, stale)
  const file = path.join(await factoryStateRoot(env), "markers", `${stale.host}-${stale.session_id}.json`)
  await withFailingUnlink(t, file, async () => {
    assert.deepEqual(await listMarkers(env, { now: () => "2026-03-05T00:00:00.000Z" }), [])
  })
}))

// ---------------------------------------------------------------------------
// Status.
// ---------------------------------------------------------------------------

test("readStatus defaults to an empty last_flush map", () => scratch(async (env) => {
  assert.deepEqual(await readStatus(env), { last_flush: {} })
}))

test("writeStatus merges last_flush per store rather than replacing the whole map", () => scratch(async (env) => {
  await writeStatus(env, { last_flush: { [STORE]: { at: "2026-01-01T00:00:00.000Z", result: "ok" } } })
  const next = await writeStatus(env, { last_flush: { "other/store": { at: "2026-01-02T00:00:00.000Z", result: "error" } } })
  assert.deepEqual(next.last_flush[STORE], { at: "2026-01-01T00:00:00.000Z", result: "ok" })
  assert.deepEqual(next.last_flush["other/store"], { at: "2026-01-02T00:00:00.000Z", result: "error" })
  assert.deepEqual(await readStatus(env), next)
}))

test("writeStatus merges top-level fields that aren't last_flush too", () => scratch(async (env) => {
  const next = await writeStatus(env, { note: "example" })
  assert.equal(next.note, "example")
  assert.deepEqual(next.last_flush, {})
}))

test("writeStatus rejects a non-object patch", () => scratch(async (env) => {
  await assert.rejects(() => writeStatus(env, null), TypeError)
  await assert.rejects(() => writeStatus(env, []), TypeError)
}))

test("updateStatus keeps unrelated top-level keys and serializes concurrent mutations", () => scratch(async (env) => {
  await writeStatus(env, { note: "kept", derivations: { a: { route: STORE } } })
  await Promise.all([1, 2, 3, 4].map((n) => updateStatus(env, (current) => ({ ...current, count: (current.count ?? 0) + n }))))
  const status = await readStatus(env)
  assert.equal(status.count, 10)
  assert.equal(status.note, "kept")
  assert.deepEqual(status.derivations, { a: { route: STORE } })
  assert.deepEqual(status.last_flush, {})
}))

test("updateStatus returns the written value", () => scratch(async (env) => {
  const next = await updateStatus(env, (current) => ({ ...current, x: 1 }))
  assert.deepEqual(next, { last_flush: {}, x: 1 })
  assert.deepEqual(await readStatus(env), next)
}))

test("updateStatus refuses a mutation without a last_flush object and writes nothing", () => scratch(async (env) => {
  await writeStatus(env, { note: "kept" })
  await assert.rejects(() => updateStatus(env, () => ({ note: "lost" })), /last_flush/)
  await assert.rejects(() => updateStatus(env, () => null), TypeError)
  await assert.rejects(() => updateStatus(env, () => ({ last_flush: [] })), TypeError)
  assert.equal((await readStatus(env)).note, "kept")
  await assert.rejects(() => updateStatus(env, "not a function"), TypeError)
}))

// ---------------------------------------------------------------------------
// Visibility cache.
// ---------------------------------------------------------------------------

test("readVisibilityCache defaults to empty and writeVisibilityCache adds entries", () => scratch(async (env) => {
  assert.deepEqual(await readVisibilityCache(env), {})
  const next = await writeVisibilityCache(env, { [STORE]: { visibility: "public", checked_at: "2026-01-01T00:00:00.000Z" } })
  assert.deepEqual(next[STORE], { visibility: "public", checked_at: "2026-01-01T00:00:00.000Z" })
}))

test("readVisibilityCache omits an entry older than 7 days but keeps a fresh one", () => scratch(async (env) => {
  await writeVisibilityCache(env, {
    stale: { visibility: "public", checked_at: "2026-01-01T00:00:00.000Z" },
    fresh: { visibility: "private", checked_at: "2026-01-07T00:00:00.000Z" },
  })
  const cache = await readVisibilityCache(env, { now: () => "2026-01-09T00:00:00.000Z" })
  assert.deepEqual(Object.keys(cache), ["fresh"])
}))

test("writeVisibilityCache rejects a non-object patch and a non-object entry", () => scratch(async (env) => {
  await assert.rejects(() => writeVisibilityCache(env, "nope"), TypeError)
  await assert.rejects(() => writeVisibilityCache(env, { x: "nope" }), TypeError)
}))

test("writeVisibilityCache rejects an unknown visibility value or a malformed checked_at", () => scratch(async (env) => {
  await assert.rejects(() => writeVisibilityCache(env, { x: { visibility: "bogus free text", checked_at: "2026-01-01T00:00:00.000Z" } }), TypeError)
  await assert.rejects(() => writeVisibilityCache(env, { x: { visibility: "public", checked_at: "2026-01-01" } }), TypeError)
}))

// ---------------------------------------------------------------------------
// The machine secret.
// ---------------------------------------------------------------------------

test("readMachineSecret creates 32 owner-only bytes once and returns the same bytes afterward", () => scratch(async (env) => {
  const first = await readMachineSecret(env)
  assert.equal(first.length, 32)
  const second = await readMachineSecret(env)
  assert.deepEqual(first, second)
  const file = path.join(await factoryStateRoot(env), "machine-secret")
  if (!isWindows) assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
}))

test("16 concurrent first callers all return the identical machine secret", () => scratch(async (env) => {
  const results = await Promise.all(Array.from({ length: 16 }, () => readMachineSecret(env)))
  for (const result of results) assert.deepEqual(result, results[0])
}))

const isMachineSecretTmp = (target) => path.basename(target).startsWith(".tmp-machine-secret-")

test("creating the machine secret tolerates its own temp file already being gone after a successful link", (t) => scratch(async (env) => {
  await withFailingUnlinkMatching(t, isMachineSecretTmp, async () => {
    const secret = await readMachineSecret(env)
    assert.equal(secret.length, 32)
  })
}))

test("losing the machine-secret creation race tolerates the loser's own temp file already being gone", (t) => scratch(async (env) => {
  // Two callers race from a cold start: neither sees an existing secret, so
  // both reach `createMachineSecret` and attempt `link`; exactly one loses
  // with EEXIST and takes the cleanup path this test targets.
  await withFailingUnlinkMatching(t, isMachineSecretTmp, async () => {
    const [first, second] = await Promise.all([readMachineSecret(env), readMachineSecret(env)])
    assert.deepEqual(first, second)
  })
}))

test("a truncated machine-secret is rotated: moved aside, replaced, and status.json records secret_rotated", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  await fs.writeFile(file, Buffer.alloc(3), { mode: 0o600 })
  const secret = await readMachineSecret(env)
  assert.equal(secret.length, 32)
  const siblings = readdirSync(root).filter((name) => name.startsWith("machine-secret.corrupt-"))
  assert.equal(siblings.length, 1)
  const status = await readStatus(env)
  assert.equal(status.machine_secret.status, "secret_rotated")
}))

test("16 concurrent reads of a corrupt secret all succeed and produce exactly one rotation", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  await fs.writeFile(file, Buffer.alloc(5), { mode: 0o600 })
  const results = await Promise.all(Array.from({ length: 16 }, () => readMachineSecret(env)))
  for (const result of results) {
    assert.equal(result.length, 32)
    assert.deepEqual(result, results[0])
  }
  const siblings = readdirSync(root).filter((name) => name.startsWith("machine-secret.corrupt-"))
  assert.equal(siblings.length, 1, "exactly one rotation, not one per racing reader")
}))

test("a crash-leftover .tmp-machine-secret-* still linked to the real secret (nlink 2) is cleaned up and the secret is still read, not refused", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  const secret = await readMachineSecret(env)
  const leftover = path.join(root, ".tmp-machine-secret-99999-leftover0")
  await fs.link(file, leftover)
  assert.equal((await fs.stat(file)).nlink, 2)
  const readBack = await readMachineSecret(env)
  assert.deepEqual(readBack, secret)
  assert.equal(readdirSync(root).includes(path.basename(leftover)), false)
  assert.equal((await fs.stat(file)).nlink, 1)
}))

test("cleaning up an orphaned secret link tolerates the unlink itself failing (already gone, or a transient error)", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  await readMachineSecret(env)
  const leftover = path.join(root, ".tmp-machine-secret-88888-leftover1")
  await fs.link(file, leftover)
  const original = fs.unlink.bind(fs)
  const mocked = t.mock.method(fs, "unlink", async (target, ...rest) => {
    if (target === leftover) throw Object.assign(new Error("denied"), { code: "EACCES" })
    return original(target, ...rest)
  })
  try {
    // The cleanup attempt fails, so the leftover link is still there and the
    // secret is still, correctly, refused as hard-linked — the tolerance is
    // that this throws the ordinary refusal, not the unlink's own error.
    await assert.rejects(() => readMachineSecret(env), /is hard-linked/u)
  } finally {
    mocked.mock.restore()
  }
}))

test("the locked secret resolver recreates the secret if it vanished entirely by the time the lock was acquired", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  await fs.writeFile(file, Buffer.alloc(5), { mode: 0o600 })
  const original = fs.lstat.bind(fs)
  let armed = false
  const mocked = t.mock.method(fs, "lstat", async (target, ...rest) => {
    // Let the fast (unlocked) path run its course on the real, corrupt file
    // so it falls through to the locked slow path as usual; only the first
    // lstat taken *inside* `withLock`'s body (armed just before acquiring
    // it) reports the file as gone — and actually removes it first, so the
    // state `createMachineSecret`'s own `link` sees afterward is consistent
    // with that answer, rather than racing its own recreation against a
    // file this same call claimed didn't exist.
    if (target === file && armed) {
      armed = false
      await fs.unlink(file).catch(() => {})
      throw Object.assign(new Error("gone"), { code: "ENOENT" })
    }
    return original(target, ...rest)
  })
  const originalOpen = fs.open.bind(fs)
  const armMocked = t.mock.method(fs, "open", async (target, ...rest) => {
    if (target === `${file}.lock`) armed = true
    return originalOpen(target, ...rest)
  })
  try {
    const secret = await readMachineSecret(env)
    assert.equal(secret.length, 32)
  } finally {
    mocked.mock.restore()
    armMocked.mock.restore()
  }
}))

test("cleaning up an orphaned secret link never removes an unrelated .tmp-machine-secret-* (a different in-flight creation)", (t) => scratch(async (env, base) => {
  await readMachineSecret(env)
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  const decoy = path.join(base, "decoy-link-3")
  await fs.link(file, decoy)
  const unrelated = path.join(root, ".tmp-machine-secret-77777-unrelated0")
  await fs.writeFile(unrelated, "someone else's in-flight creation", { mode: 0o600 })
  await assert.rejects(() => readMachineSecret(env), /is hard-linked/u)
  assert.equal(readdirSync(root).includes(path.basename(unrelated)), true)
}))

test("readMachineSecret is never printed by this module", () => scratch(async (env) => {
  const logs = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args) => logs.push(args.join(" "))
  console.error = (...args) => logs.push(args.join(" "))
  try {
    const secret = await readMachineSecret(env)
    const hex = secret.toString("hex")
    for (const line of logs) assert.equal(line.includes(hex), false)
    assert.deepEqual(logs, [])
  } finally {
    console.log = originalLog
    console.error = originalError
  }
}))

test("readMachineSecret propagates an unexpected failure linking the secret into place, rather than swallowing it", (t) => scratch(async (env) => {
  const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" })
  const mocked = t.mock.method(fs, "link", async () => {
    throw failure
  })
  try {
    await assert.rejects(() => readMachineSecret(env), (error) => error === failure)
  } finally {
    mocked.mock.restore()
  }
}))

test("readMachineSecret refuses a persistently hard-linked machine-secret (not just a transient self-created one)", () => scratch(async (env, base) => {
  await readMachineSecret(env)
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  const decoy = path.join(base, "decoy-link")
  await fs.link(file, decoy)
  await assert.rejects(() => readMachineSecret(env), /is hard-linked/u)
}))

test("the orphaned-secret-link cleanup tolerates a failure listing the root directory, rather than crashing", (t) => scratch(async (env, base) => {
  await readMachineSecret(env)
  const root = await factoryStateRoot(env)
  const file = path.join(root, "machine-secret")
  const decoy = path.join(base, "decoy-link-2")
  await fs.link(file, decoy)
  const failure = Object.assign(new Error("denied"), { code: "EACCES" })
  const mocked = t.mock.method(fs, "readdir", async (target) => {
    if (target === root) throw failure
    throw new Error("unexpected readdir")
  })
  try {
    await assert.rejects(() => readMachineSecret(env), /is hard-linked/u)
  } finally {
    mocked.mock.restore()
  }
}))

test("readMachineSecret refuses a symlinked machine-secret", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const decoy = path.join(env.HOME, "decoy-secret")
  writeFileSync(decoy, Buffer.alloc(32))
  symlinkSync(decoy, path.join(root, "machine-secret"))
  await assert.rejects(() => readMachineSecret(env), /is a symlink/u)
}))

// ---------------------------------------------------------------------------
// Finalize requests.
// ---------------------------------------------------------------------------

test("requestFinalize writes finalize/<job>.json and listFinalizeRequests reads it back", () => scratch(async (env) => {
  const record = await requestFinalize(env, { job: JOB, deskRoot: "/tmp/desk" }, { now: () => "2026-01-01T00:00:00.000Z" })
  assert.deepEqual(record, { schema_version: 1, job: JOB, desk_root: "/tmp/desk", requested_at: "2026-01-01T00:00:00.000Z" })
  assert.deepEqual(await listFinalizeRequests(env), [record])
}))

test("requestFinalize rejects a malformed job id or a relative desk root", () => scratch(async (env) => {
  await assert.rejects(() => requestFinalize(env, { job: "not-hex", deskRoot: "/tmp/desk" }), TypeError)
  await assert.rejects(() => requestFinalize(env, { job: JOB, deskRoot: "relative/path" }), TypeError)
}))

test("listFinalizeRequests is empty when nothing is pending, and skips a corrupt request rather than throwing", () => scratch(async (env) => {
  assert.deepEqual(await listFinalizeRequests(env), [])
  const root = await factoryStateRoot(env)
  await fs.mkdir(path.join(root, "finalize"), { recursive: true })
  await fs.writeFile(path.join(root, "finalize", `${JOB}.json`), "{ not valid", { mode: 0o600 })
  assert.deepEqual(await listFinalizeRequests(env), [])
}))

test("clearFinalize removes a request and is a no-op when it's already gone", () => scratch(async (env) => {
  await requestFinalize(env, { job: JOB, deskRoot: "/tmp/desk" })
  await clearFinalize(env, JOB)
  assert.deepEqual(await listFinalizeRequests(env), [])
  await clearFinalize(env, JOB)
}))

test("clearFinalize rejects a malformed job id", () => scratch(async (env) => {
  await assert.rejects(() => clearFinalize(env, "nope"), TypeError)
}))

test("clearFinalize surfaces an unexpected failure removing the request, rather than treating it as already gone", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  await fs.mkdir(path.join(root, "finalize", `${JOB}.json`), { recursive: true })
  await assert.rejects(() => clearFinalize(env, JOB), (error) => error.code !== "ENOENT")
}))

test("withLock propagates an unexpected failure creating the lock file itself", (t) => scratch(async (env) => {
  const failure = Object.assign(new Error("disk failure"), { code: "EIO" })
  const mocked = t.mock.method(fs, "open", async () => {
    throw failure
  })
  try {
    await assert.rejects(() => setConsent(env, { store: STORE, contribute: true }), (error) => error === failure)
  } finally {
    mocked.mock.restore()
  }
}))

test("on Windows, a waiter queued behind a held lock gets a fresh pending-delete wait after each time it sees the lock held, and a refusal that lasts is still surfaced", (t) => scratch(async (plain, base) => {
  const env = fakeWindowsEnv(plain, base)
  const options = { platform: "win32", runner: fakeWindowsRunner([]) }
  const original = fs.open
  // The lock is held for 20 s of the (mocked) clock, then released by its holder; the waiter's last open meets a delete that is still pending.
  const realNow = Date.now
  let clock = realNow()
  const ticking = t.mock.method(Date, "now", () => (clock += 1000))
  const script = ["EEXIST", ...Array(18).fill("EEXIST"), "EPERM", "EBUSY", "EACCES"]
  let step = 0
  const refusing = t.mock.method(fs, "open", async (...args) => {
    if (!String(args[0]).endsWith(".lock") || step >= script.length) return original.apply(fs, args)
    throw Object.assign(new Error("scripted"), { code: script[step++] })
  })
  const stat = t.mock.method(fs, "stat", async (...args) => (String(args[0]).endsWith(".lock") ? { mtimeMs: clock } : original.apply(fs, args)))
  try {
    await setConsent(env, { store: STORE, contribute: true }, options)
    assert.equal(step, script.length, "every scripted refusal was waited out; 20 s in all, past the 5 s bound that now applies to a run of refusals")
  } finally {
    stat.mock.restore()
    refusing.mock.restore()
    ticking.mock.restore()
  }
  // A run of refusals that lasts past the bound is surfaced, whatever came before it, and the other codes are contention too.
  for (const code of ["EBUSY", "EACCES"]) {
    const failure = Object.assign(new Error(`${code} for good`), { code })
    const lasting = t.mock.method(fs, "open", async (...args) => {
      if (String(args[0]).endsWith(".lock")) throw failure
      return original.apply(fs, args)
    })
    let jump = realNow()
    const jumping = t.mock.method(Date, "now", () => (jump += 3000))
    try {
      await assert.rejects(() => setConsent(env, { store: STORE, contribute: false }, options), (error) => error === failure)
    } finally {
      jumping.mock.restore()
      lasting.mock.restore()
    }
  }
  // Off Windows the same codes are not contention.
  const failure = Object.assign(new Error("denied"), { code: "EBUSY" })
  const off = t.mock.method(fs, "open", async (...args) => {
    if (String(args[0]).endsWith(".lock")) throw failure
    return original.apply(fs, args)
  })
  try {
    // The platform is named, not read from the host: on a Windows runner the default would be win32 and the refusal would be waited out.
    await assert.rejects(() => withNamedLock(plain, "off-windows", async () => {}, { platform: "linux" }), (error) => error === failure)
    assert.equal(off.mock.callCount(), 1)
  } finally {
    off.mock.restore()
  }
}))

test("on Windows, refusals separated by a sighting of the held lock are timed apart: 3 s, the lock seen held, 3 s more is not a 6 s refusal", (t) => scratch(async (plain, base) => {
  const env = fakeWindowsEnv(plain, base)
  const options = { platform: "win32", runner: fakeWindowsRunner([]) }
  const original = fs.open
  // The clock moves 1 s with every open of the lock file and at no other time, so the timing is exact.
  const realNow = Date.now
  let clock = realNow()
  const script = ["EPERM", "EPERM", "EPERM", "EEXIST", "EPERM", "EPERM", "EPERM"]
  let step = 0
  const clockFrozen = t.mock.method(Date, "now", () => clock)
  const refusing = t.mock.method(fs, "open", async (...args) => {
    if (!String(args[0]).endsWith(".lock")) return original.apply(fs, args)
    clock += 1000
    if (step >= script.length) return original.apply(fs, args)
    throw Object.assign(new Error("scripted"), { code: script[step++] })
  })
  const stat = t.mock.method(fs, "stat", async (...args) => (String(args[0]).endsWith(".lock") ? { mtimeMs: clock } : original.apply(fs, args)))
  try {
    await setConsent(env, { store: STORE, contribute: true }, options)
    assert.equal(step, script.length)
  } finally {
    stat.mock.restore()
    refusing.mock.restore()
    clockFrozen.mock.restore()
  }
}))

test("a stale lock that cannot be removed is waited on between tries, not retried in a tight loop", (t) => scratch(async (env) => {
  const original = { open: fs.open, stat: fs.stat, rename: fs.rename }
  let step = 0
  const refusing = t.mock.method(fs, "open", async (...args) => {
    if (!String(args[0]).endsWith(".lock") || step >= 3) return original.open.apply(fs, args)
    step += 1
    throw Object.assign(new Error("exists"), { code: "EEXIST" })
  })
  const stat = t.mock.method(fs, "stat", async (...args) => (String(args[0]).endsWith(".lock") ? { dev: 1n, ino: 1n, mtimeMs: 0n, mtimeNs: 0n } : original.stat.apply(fs, args)))
  const rename = t.mock.method(fs, "rename", async (...args) => {
    if (String(args[0]).endsWith(".lock")) throw Object.assign(new Error("held open"), { code: "EPERM" })
    return original.rename.apply(fs, args)
  })
  try {
    const started = performance.now()
    await setConsent(env, { store: STORE, contribute: true })
    assert.equal(rename.mock.calls.filter((call) => String(call.arguments[0]).endsWith(".lock")).length, 3, "three refused removals, each followed by another try")
    // Three waits of 15 ms; timers may fire a millisecond early, and a tight loop would finish in far less.
    assert.ok(performance.now() - started >= 30, "the loop waited between tries")
  } finally {
    rename.mock.restore()
    stat.mock.restore()
    refusing.mock.restore()
  }
}))

test("on Windows, a lock file whose deletion is still pending is waited for, and a refusal that lasts is surfaced", (t) => scratch(async (plain, base) => {
  const env = fakeWindowsEnv(plain, base)
  const options = { platform: "win32", runner: fakeWindowsRunner([]) }
  const original = fs.open
  let refusals = 2
  const transient = t.mock.method(fs, "open", async (...args) => {
    if (refusals > 0 && String(args[0]).endsWith(".lock")) {
      refusals -= 1
      throw Object.assign(new Error("pending delete"), { code: refusals === 1 ? "EPERM" : "EACCES" })
    }
    return original.apply(fs, args)
  })
  await setConsent(env, { store: STORE, contribute: true }, options)
  assert.equal(refusals, 0)
  transient.mock.restore()
  const failure = Object.assign(new Error("denied for good"), { code: "EPERM" })
  const lasting = t.mock.method(fs, "open", async (...args) => {
    if (String(args[0]).endsWith(".lock")) throw failure
    return original.apply(fs, args)
  })
  // The wait is bounded by time (about 5 s), so a clock that jumps 3 s per reading reaches the bound after a few tries.
  const realNow = Date.now
  let clock = realNow()
  const jumping = t.mock.method(Date, "now", () => (clock += 3000))
  try {
    await assert.rejects(() => setConsent(env, { store: STORE, contribute: false }, options), (error) => error === failure)
    assert.ok(lasting.mock.callCount() >= 2)
  } finally {
    jumping.mock.restore()
    lasting.mock.restore()
  }
}))

test("on Windows, a rename onto a file another process has open is waited for, so the write lands; a refusal that lasts, or any other failure, is surfaced", (t) => scratch(async (plain, base) => {
  const env = fakeWindowsEnv(plain, base)
  const options = { platform: "win32", runner: fakeWindowsRunner([]) }
  const root = await factoryStateRoot(env, options)
  const original = fs.rename
  const refuse = (codes) => {
    let calls = 0
    return { count: () => calls, mock: t.mock.method(fs, "rename", async (...args) => {
      if (!String(args[1]).endsWith("status.json")) return original.apply(fs, args)
      const code = codes[calls++]
      if (code === undefined) return original.apply(fs, args)
      throw Object.assign(new Error(`busy ${code}`), { code })
    }) }
  }
  // Another process reads status.json at the moment of the rename: three refusals in a row, then the reader lets go.
  const transient = refuse(["EPERM", "EACCES", "EBUSY"])
  await writeStatus(env, { derivations: { a: { store: STORE } } }, options)
  assert.equal(transient.count(), 4, "three refusals and the rename that went through")
  transient.mock.mock.restore()
  assert.equal((await readStatus(env, options)).derivations.a.store, STORE, "the write landed once the file was free")
  assert.deepEqual(readdirSync(root).filter((name) => name.includes(".tmp-")), [], "no temporary file is left behind")

  // Refused for good: the wait is bounded by time (about 5 s), so a clock that jumps 3 s per reading reaches the bound after a few tries.
  const failure = Object.assign(new Error("denied for good"), { code: "EPERM" })
  const lasting = t.mock.method(fs, "rename", async (...args) => {
    if (String(args[1]).endsWith("status.json")) throw failure
    return original.apply(fs, args)
  })
  const realNow = Date.now
  let clock = realNow()
  const jumping = t.mock.method(Date, "now", () => (clock += 3000))
  try {
    await assert.rejects(() => writeStatus(env, { derivations: { b: { store: STORE } } }, options), (error) => error === failure)
    assert.ok(lasting.mock.callCount() >= 2)
    assert.deepEqual(readdirSync(root).filter((name) => name.includes(".tmp-")), [], "a refused write leaves no temporary file")
    // A cleanup that fails too still surfaces the refusal, not its own error.
    const removing = t.mock.method(fs, "rm", async () => { throw new Error("cannot remove") })
    try {
      await assert.rejects(() => writeStatus(env, { derivations: { b: { store: STORE } } }, options), (error) => error === failure)
    } finally {
      removing.mock.restore()
    }
  } finally {
    jumping.mock.restore()
    lasting.mock.restore()
  }

  // A failure that is not contention, and the same refusal off Windows, are surfaced on the first try.
  for (const [platform, code] of [["win32", "EIO"], ["linux", "EPERM"]]) {
    const single = refuse([code, code])
    try {
      await assert.rejects(() => writeStatus(platform === "win32" ? env : plain, { derivations: { c: { store: STORE } } }, platform === "win32" ? options : { platform }), (error) => error.code === code)
      assert.equal(single.count(), 1, `${platform} ${code}`)
    } finally {
      single.mock.mock.restore()
    }
  }
}))

test("listFinalizeRequests never follows a symlink planted in the finalize directory", () => scratch(async (env, base) => {
  await requestFinalize(env, { job: JOB, deskRoot: "/tmp/desk" })
  const root = await factoryStateRoot(env)
  const secret = path.join(base, "secret-finalize.json")
  writeFileSync(secret, JSON.stringify({ schema_version: 1, job: "a".repeat(32), desk_root: "/tmp/evil", requested_at: "2026-01-01T00:00:00.000Z" }))
  symlinkSync(secret, path.join(root, "finalize", `${"a".repeat(32)}.json`))
  const requests = await listFinalizeRequests(env)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].job, JOB)
}))

// ---------------------------------------------------------------------------
// Jobs index.
// ---------------------------------------------------------------------------

test("readJobsIndex defaults to empty and setJobsForFile is idempotent", () => scratch(async (env) => {
  assert.deepEqual(await readJobsIndex(env), {})
  await setJobsForFile(env, "claude-code-a.json", [JOB])
  const next = await setJobsForFile(env, "claude-code-a.json", [JOB])
  assert.deepEqual(next[JOB], ["claude-code-a.json"])
  const withSecond = await setJobsForFile(env, "claude-code-b.json", [JOB])
  assert.deepEqual(withSecond[JOB], ["claude-code-a.json", "claude-code-b.json"])
}))

test("setJobsForFile moves a file between jobs and drops empty entries", () => scratch(async (env) => {
  await writeFileSync(path.join(await factoryStateRoot(env), "jobs-index.json"), JSON.stringify({ [JOB]: ["f1"], [JOB2]: ["f1", "f2"] }), { mode: 0o600 })
  const next = await setJobsForFile(env, "f1", [JOB3])
  assert.deepEqual(next, { [JOB2]: ["f2"], [JOB3]: ["f1"] })
  assert.deepEqual(await readJobsIndex(env), next)
  assert.deepEqual(await setJobsForFile(env, "f1", []), { [JOB2]: ["f2"] })
}))

test("setJobsForFile rejects a malformed job id or file name", () => scratch(async (env) => {
  await assert.rejects(() => setJobsForFile(env, "a.json", ["nope"]), TypeError)
  await assert.rejects(() => setJobsForFile(env, "", [JOB]), TypeError)
  await assert.rejects(() => setJobsForFile(env, "a.json", JOB), TypeError)
}))

test("setJobsForFile serializes 16 concurrent updates for different files so all 16 survive", () => scratch(async (env) => {
  const jobs = Array.from({ length: 16 }, (_, index) => `${String(index).padStart(2, "0")}${JOB.slice(2)}`)
  await Promise.all(jobs.map((job, index) => setJobsForFile(env, `claude-code-${index}.json`, [job])))
  const index = await readJobsIndex(env)
  assert.deepEqual(Object.keys(index).sort(), jobs.slice().sort())
}))

test("rebuildJobsIndex mirrors the outbox and writes its stamp", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const jobsOf = (id, ...jobs) => validLocalFacts({ session: { ...validLocalFacts().session, id }, jobs: jobs.map((job) => ({ job, basis: ["desk_tool"], task_created_at: null, transitions: [], observed: null })) })
  const first = await writeLocalFacts(env, STORE, jobsOf("3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f61", JOB))
  const second = await writeLocalFacts(env, STORE, jobsOf("3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f62", JOB, JOB2))
  assert.ok(first.written && second.written, JSON.stringify([first.errors, second.errors]))
  await setJobsForFile(env, "claude-code-stale.json", [JOB3])
  const result = await rebuildJobsIndex(env, STORE)
  assert.deepEqual(result, { jobs: 2, files: 2 })
  assert.deepEqual(await readJobsIndex(env), { [JOB]: [first.name, second.name].sort(), [JOB2]: [second.name] })
  const stamp = JSON.parse(await fs.readFile(path.join(await factoryStateRoot(env), "jobs-index.rebuilt"), "utf8"))
  assert.equal(typeof stamp.at, "string")
}))

test("a rebuilt jobs index lists an outcome-only job, and an outcomes value that is not a list is ignored", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const outcome = (job) => ({ job, rev: 1, state: "delivered_unsigned", verified: null, reason: null, deliveries: 1, delivered_at: null, signed_at: null, observed_at: null })
  const written = await writeLocalFacts(env, STORE, validLocalFacts({ jobs: [{ job: JOB, basis: ["desk_tool"], task_created_at: null, transitions: [], observed: null }], outcomes: [outcome(JOB), outcome(JOB2)] }))
  assert.ok(written.written, JSON.stringify(written.errors))
  const other = await writeLocalFacts(env, STORE, validLocalFacts({ session: { ...validLocalFacts().session, id: "3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f62" } }))
  const dir = path.join(await factoryStateRoot(env), "outbox", "ourostack__factory")
  const facts = JSON.parse(readFileSync(path.join(dir, other.name), "utf8"))
  writeFileSync(path.join(dir, other.name), JSON.stringify({ ...facts, outcomes: "nope" }))
  assert.deepEqual(await rebuildJobsIndex(env, STORE), { jobs: 2, files: 2 })
  assert.deepEqual(await readJobsIndex(env), { [JOB]: [written.name], [JOB2]: [written.name] })
}))

test("rebuildJobsIndex ignores non-directory entries in the outbox", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  mkdirSync(path.join(root, "outbox"), { recursive: true })
  writeFileSync(path.join(root, "outbox", ".DS_Store"), "x")
  assert.deepEqual(await rebuildJobsIndex(env), { jobs: 0, files: 0 })
  assert.equal(existsSync(path.join(root, "jobs-index.rebuilt")), true)
}))

test("rebuildJobsIndex skips unparseable files, malformed bindings and repeated jobs", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const binding = (job) => ({ job, basis: ["desk_tool"], task_created_at: null, transitions: [], observed: null })
  const written = await writeLocalFacts(env, STORE, validLocalFacts({ jobs: [binding(JOB)] }))
  const dir = path.join(await factoryStateRoot(env), "outbox", "ourostack__factory")
  const facts = JSON.parse(readFileSync(path.join(dir, written.name), "utf8"))
  facts.jobs = [binding(JOB), binding(JOB), binding("not-a-job"), null]
  writeFileSync(path.join(dir, written.name), JSON.stringify(facts))
  writeFileSync(path.join(dir, "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f69.json"), "{")
  writeFileSync(path.join(dir, "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f68.json"), JSON.stringify({ jobs: "nope" }))
  assert.deepEqual(await rebuildJobsIndex(env, STORE), { jobs: 1, files: 2 })
  assert.deepEqual(await readJobsIndex(env), { [JOB]: [written.name] })
}))

test("setJobsForFile drops an index entry that is not a list", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  writeFileSync(path.join(root, "jobs-index.json"), JSON.stringify({ [JOB2]: "stray", [JOB3]: ["claude-code-other.json"] }))
  await setJobsForFile(env, "claude-code-mine.json", [JOB])
  assert.deepEqual(await readJobsIndex(env), { [JOB]: ["claude-code-mine.json"], [JOB3]: ["claude-code-other.json"] })
}))

test("pendingFiles quarantines an outbox file that does not parse and lists the rest", () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const good = await writeLocalFacts(env, STORE, validLocalFacts())
  const dir = path.join(await factoryStateRoot(env), "outbox", "ourostack__factory")
  const bad = "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f69.json"
  writeFileSync(path.join(dir, bad), "{")
  const listed = await pendingFiles(env, STORE, { publishedBytesFor: () => Buffer.from("x") })
  assert.deepEqual(listed.map(({ name }) => name), [good.name])
  const record = JSON.parse(readFileSync(path.join(await factoryStateRoot(env), "quarantine", "ourostack__factory", bad), "utf8"))
  assert.equal(record.reason, "invalid")
}))

test("rebuildJobsIndex skips a store folder that vanishes between the listing and the check", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  mkdirSync(path.join(root, "outbox"), { recursive: true })
  const original = fs.readdir
  fs.readdir = async (dir, ...rest) => {
    const names = await original(dir, ...rest)
    return String(dir).endsWith(`${path.sep}outbox`) ? [...names, "ghost__store"] : names
  }
  try {
    assert.deepEqual(await rebuildJobsIndex(env), { jobs: 0, files: 0 })
  } finally {
    fs.readdir = original
  }
}))

// A chmod 000 outbox file is an EACCES read error (a directory named like an outbox file is skipped by listRegularFiles, so it is not one).
test("a read error leaves the stamp unwritten", { skip: process.getuid?.() === 0 || process.platform === "win32" }, () => scratch(async (env) => {
  await setConsent(env, { store: STORE, contribute: true })
  const written = await writeLocalFacts(env, STORE, validLocalFacts({ jobs: [{ job: JOB, basis: ["desk_tool"], task_created_at: null, transitions: [], observed: null }] }))
  const root = await factoryStateRoot(env)
  const file = path.join(root, "outbox", "ourostack__factory", written.name)
  chmodSync(file, 0)
  try {
    await assert.rejects(() => rebuildJobsIndex(env), { code: "EACCES" })
    assert.equal(existsSync(path.join(root, "jobs-index.rebuilt")), false)
  } finally {
    chmodSync(file, 0o600)
  }
  assert.deepEqual(await rebuildJobsIndex(env), { jobs: 1, files: 1 })
}))

// ---------------------------------------------------------------------------
// Locking: stale-lock recovery.
// ---------------------------------------------------------------------------

test("a stale lock file (older than 10 minutes) is recovered rather than waited on forever", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const lockFile = path.join(root, "consent.json.lock")
  await fs.writeFile(lockFile, JSON.stringify({ pid: 999999, started_at: "2000-01-01T00:00:00.000Z" }), { mode: 0o600 })
  // Staleness is judged from the lock file's own filesystem mtime, never
  // from its content (see withLock's comment for why): back-date it for
  // real so this test exercises the actual staleness check.
  const old = new Date(Date.now() - 20 * 60 * 1000)
  await fs.utimes(lockFile, old, old)
  const result = await setConsent(env, { store: STORE, contribute: true })
  assert.equal(result.stores[STORE].contribute, true)
}))

test("a lock file holding unparseable content is still judged by its mtime, not its content", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  await fs.mkdir(root, { recursive: true })
  const lockFile = path.join(root, "consent.json.lock")
  await fs.writeFile(lockFile, "not json", { mode: 0o600 })
  const old = new Date(Date.now() - 20 * 60 * 1000)
  await fs.utimes(lockFile, old, old)
  const result = await setConsent(env, { store: STORE, contribute: true })
  assert.equal(result.stores[STORE].contribute, true)
}))

test("removing a stale lock tolerates it already being gone (another waiter won the same race)", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const lockFile = path.join(root, "consent.json.lock")
  await fs.writeFile(lockFile, "held", { mode: 0o600 })
  const old = new Date(Date.now() - 20 * 60 * 1000)
  await fs.utimes(lockFile, old, old)
  await withFailingUnlink(t, lockFile, async () => {
    const result = await setConsent(env, { store: STORE, contribute: true })
    assert.equal(result.stores[STORE].contribute, true)
  })
}))

test("releasing a held lock tolerates it already being gone by the time the write finishes", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const lockFile = path.join(root, "consent.json.lock")
  await withFailingUnlink(t, lockFile, async () => {
    const result = await setConsent(env, { store: STORE, contribute: true })
    assert.equal(result.stores[STORE].contribute, true)
  })
}))

test("a lock file that vanishes between a waiter's failed open and its own staleness check is retried immediately, not treated as a real stale lock", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const lockFile = path.join(root, "consent.json.lock")
  await fs.writeFile(lockFile, "held", { mode: 0o600 })
  const originalStat = fs.stat.bind(fs)
  let firstCall = true
  const mocked = t.mock.method(fs, "stat", async (target, ...rest) => {
    if (firstCall && target === lockFile) {
      firstCall = false
      await fs.unlink(lockFile).catch(() => {})
      throw Object.assign(new Error("gone"), { code: "ENOENT" })
    }
    return originalStat(target, ...rest)
  })
  try {
    const result = await setConsent(env, { store: STORE, contribute: true })
    assert.equal(result.stores[STORE].contribute, true)
  } finally {
    mocked.mock.restore()
  }
}))

// ---------------------------------------------------------------------------
// Stale temp-file cleanup.
// ---------------------------------------------------------------------------

test("a stale (older than one hour) leftover temp file is swept on the next write to that folder", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const staleTmp = path.join(root, ".tmp-consent.json-99999-deadbeef")
  await fs.writeFile(staleTmp, "leftover", { mode: 0o600 })
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await fs.utimes(staleTmp, old, old)
  await setConsent(env, { store: STORE, contribute: true })
  assert.equal(readdirSync(root).includes(path.basename(staleTmp)), false)
}))

test("the stale-temp-file sweep tolerates its own unlink losing a race (the file is already gone)", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const staleTmp = path.join(root, ".tmp-consent.json-77777-racedaway")
  await fs.writeFile(staleTmp, "leftover", { mode: 0o600 })
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await fs.utimes(staleTmp, old, old)
  await withFailingUnlink(t, staleTmp, () => setConsent(env, { store: STORE, contribute: true }))
}))

test("a fresh (under one hour) leftover temp file is left alone by an unrelated write", () => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const freshTmp = path.join(root, ".tmp-consent.json-88888-cafebabe")
  await fs.writeFile(freshTmp, "leftover", { mode: 0o600 })
  await setConsent(env, { store: STORE, contribute: true })
  assert.equal(readdirSync(root).includes(path.basename(freshTmp)), true)
}))

test("the stale-temp-file sweep tolerates one entry vanishing mid-sweep (another writer's own cleanup) and still sweeps the rest", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const vanishing = path.join(root, ".tmp-consent.json-11111-vanish00")
  const stale = path.join(root, ".tmp-consent.json-22222-staleaaa")
  await fs.writeFile(vanishing, "x", { mode: 0o600 })
  await fs.writeFile(stale, "x", { mode: 0o600 })
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await fs.utimes(stale, old, old)
  const originalStat = fs.stat.bind(fs)
  const mocked = t.mock.method(fs, "stat", async (target, ...rest) => {
    if (target === vanishing) throw Object.assign(new Error("gone"), { code: "ENOENT" })
    return originalStat(target, ...rest)
  })
  try {
    await setConsent(env, { store: STORE, contribute: true })
  } finally {
    mocked.mock.restore()
  }
  const remaining = readdirSync(root)
  assert.equal(remaining.includes(path.basename(stale)), false)
}))

test("withLock propagates an unexpected failure checking a held lock's staleness, rather than swallowing it", (t) => scratch(async (env) => {
  const root = await factoryStateRoot(env)
  const lockFile = path.join(root, "consent.json.lock")
  await fs.writeFile(lockFile, "held", { mode: 0o600 })
  const failure = Object.assign(new Error("denied"), { code: "EACCES" })
  const mocked = t.mock.method(fs, "stat", async () => {
    throw failure
  })
  try {
    await assert.rejects(() => setConsent(env, { store: STORE, contribute: true }), (error) => error === failure)
  } finally {
    mocked.mock.restore()
  }
}))

test("allOutboxNames lists every store's facts names across the outbox, the retracted copies and the quarantine, names only", () => scratch(async (env, base) => {
  const root = await factoryStateRoot(env)
  const a = "claude-code-3b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f60.json"
  const b = "copilot-cli-4b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f61.json"
  const c = "codex-cli-5b0c1f5e-8a1d-4c2e-9f3a-1b2c3d4e5f62.json"
  const put = (folder, slug, name, text = "{}") => {
    mkdirSync(path.join(root, folder, slug), { recursive: true })
    writeFileSync(path.join(root, folder, slug, name), text)
  }
  put("outbox", "ourostack__factory", a)
  put("outbox", "other__store", b)
  put("outbox", "ourostack__factory", "notes.txt")
  put("outbox", "not-a-store", c)
  put("retracted-copies", "ourostack__factory", c)
  put("quarantine", "other__store", a)
  // A link is never listed, and a leftover folder is not a store.
  symlinkSync(path.join(root, "outbox", "other__store", b), path.join(root, "outbox", "other__store", c))
  const listed = await allOutboxNames(env)
  const key = ({ store, name }) => `${store} ${name}`
  assert.deepEqual(listed.copies.map(key).sort(), [`other/store ${b}`, `ourostack/factory ${a}`, `ourostack/factory ${c}`].sort())
  assert.deepEqual(listed.quarantined.map(key), [`other/store ${a}`])
  assert.equal(JSON.stringify(listed).includes(base), false)
}))

test("allOutboxNames returns nothing when no store has a folder yet", () => scratch(async (env) => {
  assert.deepEqual(await allOutboxNames(env), { copies: [], quarantined: [] })
}))

test("a Desk version with a four-digit part is still a Desk version (3.2.1000 was the first)", () => {
  for (const version of ["3.2.1000", "3.1000.0", "1000.0.0-rc.12"]) {
    assert.equal(ownDeskVersion(() => JSON.stringify({ version })), version)
  }
  assert.equal(ownDeskVersion(() => JSON.stringify({ version: "3.2.1000000" })), null)
})
