// boot.js — the one-call boot script (boot-in-one-call scope items 2, 3, 4,
// 5, 6, 8, 9, 11, 13). Real filesystem fixtures for root resolution and
// card scanning; injected fake runners (shaped like `factory/flush.js`'s
// `ghRunner`/`chooseAccount` and this module's own `commandRunner`) for
// every subprocess and network-shaped call, per `account.test.js`'s
// `fakeGh` convention — nothing here reaches a real `gh`, `jq` or network.

import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import * as path from "node:path"
import childProcess, { execFileSync, spawnSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import { fileURLToPath } from "node:url"

import { mkTempRoot } from "../_temp_roots.js"
import {
  bootOnce as realBootOnce,
  cardProblems,
  cardValidation,
  checkAuth,
  checkPrereqs,
  detectAgentHost,
  isNoninteractive,
  ENV_TOKEN_ACCOUNT,
  commandRunner,
  openPullRequests,
  probeHost,
  repoStates,
  resolveTaskQuery,
  withAmbientToken,
  resolveBootRoot,
  resolvePushAccounts,
  runBootCli,
  walkTaskCards,
} from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { setRuntimeResolver, setRuntimeResolverFailure } from "../../../../../plugins/desk/mcp/src/desk/runtime-resolver.js"
import { REDACTED_SEGMENT } from "../../../../../plugins/desk/mcp/src/util/redact.js"
import { osEnv } from "../_os_env.js"
import { pendingMigrations } from "../../../../../plugins/desk/mcp/src/runtime/pending-migrations.js"

// Every collaborator that reaches outside the process (migration Detect
// blocks, `git fetch`, `gh pr list`) is faked unless a test says otherwise;
// the tests that exercise the real defaults call `realBootOnce` directly.
function bootOnce(options = {}) {
  return realBootOnce({
    migrationsFn: async () => [],
    repoFn: () => ({ states: [], pending: [] }),
    prFn: async () => ({ prs: [], pending: [] }),
    ...options,
  })
}

async function mkDeskWorkspace() {
  const root = await mkTempRoot("desk-boot-root-")
  await fs.mkdir(path.join(root, "_meta"), { recursive: true })
  await fs.mkdir(path.join(root, "_archive"), { recursive: true })
  return root
}

async function writeCard(root, track, slug, frontmatter, { desk = null } = {}) {
  const dir = desk === null ? path.join(root, track, slug) : path.join(root, "desks", desk, track, slug)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "task.md"), `---\n${frontmatter}\n---\n\nBody.\n`)
  return dir
}

const VALID_CARD = [
  "schema_version: 1",
  "title: Example task",
  "status: processing",
  "created: '2026-01-01T00:00:00Z'",
  "updated: '2026-01-02T00:00:00Z'",
  "track: example-track",
  "repos: []",
].join("\n")

// ── resolveBootRoot ──────────────────────────────────────────────────────

test("resolveBootRoot: an env:DESK pointing at a real desk workspace resolves ready", async () => {
  const root = await mkDeskWorkspace()
  // cwd is a separate, non-desk folder so this exercises env:DESK winning on
  // its own merits, not the host-project/cwd fallback resolving first because
  // cwd happened to already be the desk.
  const elsewhere = await mkTempRoot("desk-boot-envdesk-cwd-")
  const result = resolveBootRoot({ env: { DESK: root }, cwd: elsewhere, homeDir: elsewhere })
  assert.deepEqual(result, { status: "ready", path: root, source: "env:DESK", binding_path: null })
})

test("resolveBootRoot: nothing names a desk anywhere → setup_required with every path tried", async () => {
  const emptyHome = await mkTempRoot("desk-boot-empty-home-")
  const result = resolveBootRoot({ env: {}, cwd: emptyHome, homeDir: emptyHome })
  assert.equal(result.status, "setup_required")
  assert.equal(result.path, null)
  assert.ok(Array.isArray(result.tried) && result.tried.length > 0)
})

test("resolveBootRoot: env:DESK naming a missing folder → degraded, root_unavailable", async () => {
  const emptyHome = await mkTempRoot("desk-boot-missing-home-")
  const missing = path.join(emptyHome, "does-not-exist")
  const result = resolveBootRoot({ env: { DESK: missing }, cwd: emptyHome, homeDir: emptyHome })
  assert.equal(result.status, "degraded")
  assert.equal(result.reason, "DESK_ROOT_UNAVAILABLE")
  assert.equal(result.path, missing)
  assert.match(result.message, /does not exist/u)
})

test("bootOnce: missing configured Desk withholds Desk operations without stopping independent work", async () => {
  const home = await mkTempRoot("desk-boot-scoped-missing-")
  let synced = false
  const result = await bootOnce({
    env: { DESK: path.join(home, "missing") }, cwd: home, homeDir: home,
    syncFn: async () => { synced = true; throw new Error("must not sync a missing desk") },
  })
  assert.equal(result.status, "degraded")
  assert.equal(synced, false)
  assert.match(result.instructions.join("\n"), /Continue independent authorized work/u)
  assert.match(result.instructions.join("\n"), /Never use a different desk/u)
  assert.doesNotMatch(result.instructions.join("\n"), /^Stop:/mu)
})

test("resolveBootRoot: an unreadable activation config → degraded, activation_config_invalid", async () => {
  const emptyHome = await mkTempRoot("desk-boot-badconfig-home-")
  const result = resolveBootRoot({
    env: { DESK_ACTIVATION_CONFIG: "/wherever/desk.activation.json" },
    cwd: emptyHome,
    homeDir: emptyHome,
    readActivationConfig: () => {
      throw new Error("boom")
    },
  })
  assert.equal(result.status, "degraded")
  assert.equal(result.reason, "ACTIVATION_CONFIG_INVALID")
})

test("resolveBootRoot: a real activation config, read with the real default reader, resolves ready", async () => {
  const root = await mkDeskWorkspace()
  const configHome = await mkTempRoot("desk-boot-config-home-")
  const configPath = path.join(configHome, "desk.activation.json")
  await fs.writeFile(configPath, JSON.stringify({ schema_version: 1, desk: { root } }))
  const result = resolveBootRoot({ env: { DESK_ACTIVATION_CONFIG: configPath }, cwd: configHome, homeDir: configHome })
  assert.deepEqual(result, { status: "ready", path: root, source: "activation-config", binding_path: null })
})

test("resolveBootRoot: called bare, every default (env, cwd, homeDir) resolves through the real process — no desk at the isolated test HOME", () => {
  const result = resolveBootRoot()
  assert.equal(result.status, "setup_required")
})

test("resolveBootRoot: homeDir defaults to os.homedir() (not the real user's HOME) when env.HOME is unset", async () => {
  const emptyHome = await mkTempRoot("desk-boot-homedir-default-")
  const result = resolveBootRoot({ env: {}, cwd: emptyHome })
  assert.equal(result.status, "setup_required")
})

test("resolveBootRoot: no CLAUDE_PROJECT_DIR (a Bash-spawned boot script has none), but cwd is itself a desk workspace → resolves ready via cwd, same as an agent's shell in tidy.js", async () => {
  const root = await mkDeskWorkspace()
  const emptyHome = await mkTempRoot("desk-boot-cwd-fallback-home-")
  const result = resolveBootRoot({ env: {}, cwd: root, homeDir: emptyHome })
  assert.deepEqual(result, { status: "ready", path: root, source: "host-project", binding_path: null })
})

test("resolveBootRoot: CLAUDE_PROJECT_DIR set to a desk workspace is used over a non-desk cwd, not overridden by it", async () => {
  const root = await mkDeskWorkspace()
  const emptyHome = await mkTempRoot("desk-boot-cwd-elsewhere-home-")
  const result = resolveBootRoot({ env: { CLAUDE_PROJECT_DIR: root }, cwd: emptyHome, homeDir: emptyHome })
  assert.deepEqual(result, { status: "ready", path: root, source: "host-project", binding_path: null })
})

// ── probeHost ────────────────────────────────────────────────────────────

test("probeHost: called bare, every default (env, hostname, userInfo, cwd, platform, release, now) fires for real", () => {
  const result = probeHost()
  assert.equal(typeof result.hostname === "string" || result.hostname === null, true)
  assert.equal(typeof result.user === "string" || result.user === null, true)
  assert.equal(typeof result.cwd, "string")
  assert.equal(typeof result.platform, "string")
  assert.equal(typeof result.release, "string")
  assert.equal(new Date(result.probed_at).toISOString(), result.probed_at)
})

test("probeHost: real defaults produce a populated, ISO-stamped identity", () => {
  const result = probeHost({ env: { USER: "ari" } })
  assert.equal(result.user, "ari")
  assert.equal(typeof result.hostname, "string")
  assert.equal(typeof result.cwd, "string")
  assert.equal(typeof result.platform, "string")
  assert.equal(typeof result.release, "string")
  assert.equal(new Date(result.probed_at).toISOString(), result.probed_at)
})

test("probeHost: falls back to USERNAME, then userInfo(), when USER is unset", () => {
  assert.equal(probeHost({ env: { USERNAME: "windows-ari" } }).user, "windows-ari")
  assert.equal(probeHost({ env: {}, userInfo: () => ({ username: "from-os" }) }).user, "from-os")
})

test("probeHost: a throwing hostname() or userInfo() degrades to null rather than throwing", () => {
  const result = probeHost({
    env: {},
    hostname: () => {
      throw new Error("no hostname")
    },
    userInfo: () => {
      throw new Error("no passwd entry")
    },
  })
  assert.equal(result.hostname, null)
  assert.equal(result.user, null)
})

// ── commandRunner ────────────────────────────────────────────────────────

function fakeChild({ onClose, onError, chunks = [] } = {}) {
  const listeners = { stdout: [], stderr: [] }
  const child = {
    stdout: { on: (event, fn) => { if (event === "data") listeners.stdout.push(fn) } },
    stderr: { on: (event, fn) => { if (event === "data") listeners.stderr.push(fn) } },
    on: (event, fn) => {
      if (event === "close" && onClose !== undefined) setImmediate(() => fn(onClose))
      if (event === "error" && onError !== undefined) setImmediate(() => fn(onError))
    },
    kill() { child.killed = true },
  }
  setImmediate(() => chunks.forEach(([stream, text]) => listeners[stream].forEach((fn) => fn(Buffer.from(text)))))
  return child
}

test("commandRunner: a clean exit reports code, stdout and stderr", async () => {
  const spawn = () => fakeChild({ onClose: 0, chunks: [["stdout", "1.7\n"], ["stderr", ""]] })
  const result = await commandRunner("jq", { spawn })(["--version"], { timeoutMs: 1000 })
  assert.deepEqual(result, { code: 0, stdout: "1.7\n", stderr: "" })
})

test("commandRunner: a spawn error reports spawnError, never throws", async () => {
  const spawn = () => fakeChild({ onError: Object.assign(new Error("nope"), { code: "ENOENT" }) })
  const result = await commandRunner("jq", { spawn })(["--version"], { timeoutMs: 1000 })
  assert.deepEqual(result, { code: null, stdout: "", stderr: "", spawnError: "ENOENT" })
})

test("commandRunner: a child that never closes is killed at the timeout", async () => {
  const spawn = () => fakeChild()
  const result = await commandRunner("jq", { spawn })(["--version"], { timeoutMs: 20 })
  assert.equal(result.timedOut, true)
  assert.equal(result.code, null)
})

test("commandRunner: output past maxOutput is dropped rather than buffered forever", async () => {
  const spawn = () => fakeChild({ onClose: 0, chunks: [["stdout", "abc"], ["stdout", "defgh"]] })
  const result = await commandRunner("jq", { spawn, maxOutput: 3 })(["--version"], { timeoutMs: 1000 })
  assert.equal(result.stdout, "abc")
})

test("commandRunner: a spawn error with no .code falls back to a generic spawn_failed reason", async () => {
  const spawn = () => fakeChild({ onError: new Error("mystery failure") })
  const result = await commandRunner("jq", { spawn })(["--version"], { timeoutMs: 1000 })
  assert.equal(result.spawnError, "spawn_failed")
})

test("commandRunner: a child that both errors and closes only resolves once, from whichever fires first", async () => {
  let closeFn
  let errorFn
  const child = {
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: (event, fn) => {
      if (event === "close") closeFn = fn
      if (event === "error") errorFn = fn
    },
    kill() { child.killed = true },
  }
  const spawn = () => child
  const resultPromise = commandRunner("jq", { spawn })(["--version"], { timeoutMs: 1000 })
  errorFn(Object.assign(new Error("first"), { code: "ENOENT" }))
  closeFn(0)
  const result = await resultPromise
  assert.deepEqual(result, { code: null, stdout: "", stderr: "", spawnError: "ENOENT" })
})

test("commandRunner: called with no options object at all, on a command that cannot exist, still resolves rather than hanging or throwing", async () => {
  const run = commandRunner("desk-boot-test-definitely-not-a-real-binary")
  const result = await run(["--version"])
  assert.equal(result.spawnError, "ENOENT")
})

// ── checkPrereqs ─────────────────────────────────────────────────────────

function fixedRunner(byArgs) {
  return async (args) => {
    const key = args.join(" ")
    const match = Object.entries(byArgs).find(([prefix]) => key.startsWith(prefix))
    return match ? match[1] : { code: 1, stdout: "", stderr: "unexpected call" }
  }
}

test("checkPrereqs: gh and jq both fresh and auth healthy → all ok", async () => {
  const gh = fixedRunner({
    "--version": { code: 0, stdout: "gh version 2.54.0 (2024-07-31)\n", stderr: "" },
    "auth status": { code: 0, stdout: "github.com\n  ✓ Logged in to github.com account ari (keyring)\n", stderr: "" },
  })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await checkPrereqs({ gh, jq })
  assert.deepEqual(result, { gh: { ok: true, version: "2.54.0" }, jq: { ok: true }, auth: { ok: true } })
})

test("checkPrereqs: gh --version succeeding with no stdout at all is unparseable, not a thrown error", async () => {
  const gh = fixedRunner({ "--version": { code: 0 }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await checkPrereqs({ gh, jq })
  assert.equal(result.gh.reason, "gh_version_unparseable")
})

test("checkPrereqs: a nonzero gh or jq exit with neither stdout nor stderr defined still produces a trimmed, empty detail", async () => {
  const jqBad = fixedRunner({ "--version": { code: 1 } })
  const ghGood = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jqResult = await checkPrereqs({ gh: ghGood, jq: jqBad })
  assert.equal(jqResult.jq.detail, "")

  const ghBad = fixedRunner({ "--version": { code: 1 }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jqGood = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const ghResult = await checkPrereqs({ gh: ghBad, jq: jqGood })
  assert.equal(ghResult.gh.detail, "")
})

test("checkPrereqs: gh below the 2.40 floor is too old; gh at or above 2.40 is fine", async () => {
  const below = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.39.9\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const atFloor = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.40.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const newerMajor = fixedRunner({ "--version": { code: 0, stdout: "gh version 3.0.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  assert.equal((await checkPrereqs({ gh: below, jq })).gh.reason, "gh_too_old")
  assert.equal((await checkPrereqs({ gh: atFloor, jq })).gh.ok, true)
  assert.equal((await checkPrereqs({ gh: newerMajor, jq })).gh.ok, true)
})

test("checkPrereqs: a missing gh binary reports gh_missing on both the gh and auth checks", async () => {
  const gh = async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await checkPrereqs({ gh, jq })
  assert.equal(result.gh.reason, "gh_missing")
  assert.equal(result.auth.reason, "gh_missing")
})

test("checkPrereqs: gh --version timing out, exiting nonzero, or printing unparseable text", async () => {
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const timeout = fixedRunner({ "--version": { code: null, stdout: "", stderr: "", timedOut: true }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const nonzero = fixedRunner({ "--version": { code: 1, stdout: "", stderr: "broken pipe" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const garbled = fixedRunner({ "--version": { code: 0, stdout: "not a version string\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  assert.equal((await checkPrereqs({ gh: timeout, jq })).gh.reason, "gh_timeout")
  assert.equal((await checkPrereqs({ gh: nonzero, jq })).gh.reason, "gh_error")
  assert.equal((await checkPrereqs({ gh: garbled, jq })).gh.reason, "gh_version_unparseable")
})

test("checkPrereqs: jq missing, timing out, or exiting nonzero", async () => {
  const gh = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const missing = async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" })
  const timeout = async () => ({ code: null, stdout: "", stderr: "", timedOut: true })
  const nonzero = async () => ({ code: 1, stdout: "", stderr: "parse error" })
  assert.equal((await checkPrereqs({ gh, jq: missing })).jq.reason, "jq_missing")
  assert.equal((await checkPrereqs({ gh, jq: timeout })).jq.reason, "jq_timeout")
  assert.equal((await checkPrereqs({ gh, jq: nonzero })).jq.reason, "jq_error")
})

test("checkPrereqs: a nonzero gh or jq exit with empty stderr falls back to stdout for the detail", async () => {
  const jqBad = fixedRunner({ "--version": { code: 1, stdout: "jq: parse error at line 1\n", stderr: "" } })
  const ghGood = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jqResult = await checkPrereqs({ gh: ghGood, jq: jqBad })
  assert.equal(jqResult.jq.detail, "jq: parse error at line 1")

  const ghBad = fixedRunner({ "--version": { code: 1, stdout: "gh: something broke\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jqGood = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const ghResult = await checkPrereqs({ gh: ghBad, jq: jqGood })
  assert.equal(ghResult.gh.detail, "gh: something broke")
})

test("checkPrereqs: an auth-status result missing stdout and stderr entirely is still read without throwing", async () => {
  const gh = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: 1 } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await checkPrereqs({ gh, jq, authOptions: NO_WAIT })
  assert.equal(result.auth.ok, false)
  assert.equal(result.auth.reason, "auth_unverified", "gh gave no reason, so the sign-in is unverified, not refused")
  assert.equal(result.auth.soft, true)
})

test("checkPrereqs: called bare, the real gh and jq runners report missing binaries off an empty PATH", async () => {
  const originalPath = process.env.PATH
  process.env.PATH = "/nonexistent-bin"
  try {
    const result = await checkPrereqs()
    assert.equal(result.gh.reason, "gh_missing")
    assert.equal(result.jq.reason, "jq_missing")
    assert.equal(result.auth.reason, "gh_missing")
  } finally {
    process.env.PATH = originalPath
  }
})

const NO_WAIT = { sleep: async () => {} }

test("checkPrereqs: an invalid token message is inconclusive even with exit code 0; an explicit logout is different", async () => {
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const stale = fixedRunner({
    "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" },
    "auth status": { code: 0, stdout: "The github.com token in oauth_token is no longer valid\n", stderr: "" },
  })
  const loggedOut = fixedRunner({
    "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" },
    "auth status": { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts\n" },
  })
  const otherFailure = fixedRunner({
    "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" },
    "auth status": { code: 1, stdout: "", stderr: "rate limited\n" },
  })
  const timeout = fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: null, stdout: "", stderr: "", timedOut: true } })
  assert.equal((await checkPrereqs({ gh: stale, jq, authOptions: NO_WAIT })).auth.reason, "auth_unverified")
  assert.equal((await checkPrereqs({ gh: loggedOut, jq, authOptions: NO_WAIT })).auth.reason, "auth_stale")
  const limited = (await checkPrereqs({ gh: otherFailure, jq, authOptions: NO_WAIT })).auth
  assert.deepEqual([limited.reason, limited.soft, limited.why], ["auth_unverified", true, "rate limited"])
  const slow = (await checkPrereqs({ gh: timeout, jq, authOptions: NO_WAIT })).auth
  assert.deepEqual([slow.reason, slow.soft, slow.why], ["auth_unverified", true, "timed out"])
})

// ── cardProblems ─────────────────────────────────────────────────────────

test("cardProblems: a healthy card has no problems", () => {
  assert.deepEqual(cardProblems({
    title: "Example", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "example", repos: [],
  }), [])
});

test("cardProblems: frontmatter that is not a YAML mapping", () => {
  assert.deepEqual(cardProblems(null), ["frontmatter did not parse as a YAML mapping"])
  assert.deepEqual(cardProblems([1, 2]), ["frontmatter did not parse as a YAML mapping"])
  assert.deepEqual(cardProblems("nope"), ["frontmatter did not parse as a YAML mapping"])
})

test("cardProblems: an empty object is missing every required field, and a missing repos is no problem", () => {
  const problems = cardProblems({})
  assert.equal(problems.length, 5)
  for (const field of ["title", "status", "created", "updated", "track"]) {
    assert.ok(problems.some((message) => message.includes(`\`${field}\``)), field)
  }
  assert.ok(!problems.some((message) => message.includes("`repos`")))
})

test("cardProblems: a card without a repos field is healthy, like repos: []", () => {
  assert.deepEqual(cardProblems({
    title: "Example", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "example",
  }), [])
})

test("cardProblems: a numeric-string-keyed object where a list was expected names the field once, without a duplicate 'missing' message", () => {
  const problems = cardProblems({
    title: "Example", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "example",
    repos: { 0: { name: "a/b", local_path: "~/a", mode: "local" }, 1: { name: "c/d", local_path: "~/c", mode: "local" } },
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /`repos` is an object with numeric-string keys \(0, 1\)/u)
})

test("cardProblems: the numeric-key check generalizes to any field, not just repos", () => {
  const problems = cardProblems({
    title: "Example", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z",
    track: { 0: "a", 1: "b" },
    repos: [],
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /`track` is an object with numeric-string keys/u)
})

test("cardProblems: an unrecognized status and unparseable timestamps", () => {
  const problems = cardProblems({ title: "Example", status: "in-flight", created: "not a date", updated: "2026-01-02T00:00:00Z", track: "example", repos: [] })
  assert.ok(problems.some((message) => message.includes("`status: in-flight`")))
  assert.ok(problems.some((message) => message.includes("`created` is not a parseable timestamp")))
})

test("cardProblems: malformed repos[] entries", () => {
  const problems = cardProblems({
    title: "Example", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "example",
    repos: [null, { name: "a/b" }, { name: 1, local_path: "~/a", mode: "worktree" }],
  })
  assert.ok(problems.includes("repos[0] is not an object"))
  assert.ok(problems.some((message) => message.includes("repos[1].local_path")))
  assert.ok(problems.some((message) => message.includes("repos[1].mode")))
  assert.ok(problems.some((message) => message.includes("repos[2].name")))
  assert.ok(problems.some((message) => message.includes('repos[2].mode is "worktree"')))
})

// ── walkTaskCards / cardValidation ──────────────────────────────────────

test("walkTaskCards: scans tracks and desks/<alias> subtrees, skipping _ and . folders, including terminal-status cards", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  await writeCard(root, "track-a", "done-task", VALID_CARD.replace("status: processing", "status: done"))
  await writeCard(root, "_archive", "old-task", VALID_CARD)
  await fs.mkdir(path.join(root, "track-a", ".hidden"), { recursive: true })
  await writeCard(root, "track-b", "crew-task", VALID_CARD, { desk: "alex" })
  await fs.mkdir(path.join(root, "track-a", "empty-dir"), { recursive: true })
  await fs.mkdir(path.join(root, "track-a", "garbled-yaml"), { recursive: true })
  await fs.writeFile(path.join(root, "track-a", "garbled-yaml", "task.md"), "---\ntitle: [oops\n---\n")

  const cards = walkTaskCards(root)
  const bySlug = Object.fromEntries(cards.map((card) => [card.slug, card]))
  assert.ok(bySlug["open-task"])
  assert.ok(bySlug["done-task"], "terminal-status cards are still walked for validation")
  assert.equal(bySlug["old-task"], undefined, "_archive is skipped")
  assert.equal(cards.some((card) => card.slug === ".hidden"), false)
  const crew = cards.find((card) => card.slug === "crew-task")
  assert.equal(crew.desk, "alex")
  assert.equal(bySlug["empty-dir"], undefined, "a task-slug folder with no task.md is silently skipped")
  assert.deepEqual(bySlug["garbled-yaml"].data, {}, "frontmatter that fails to parse at all reads as an empty object, not a thrown error")
})

test("cardValidation: only reports cards with problems, redacts secret-like names, and gives a stable handle", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "healthy-task", VALID_CARD)
  await writeCard(root, "track-a", "ghp_1234567890abcdef1234", "title: Broken\nstatus: not-a-status\n")

  const results = cardValidation(root)
  assert.equal(results.length, 1)
  assert.equal(results[0].track, "track-a")
  assert.equal(results[0].slug, REDACTED_SEGMENT, "a credential-like slug is redacted, never echoed")
  assert.match(results[0].handle, /^task-[0-9a-f]{10}$/u)
  assert.ok(results[0].problems.length > 0)
})

test("cardValidation: a crew-workspace (desk-set) card's problems are labeled with its desk alias", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "crew-task", "title: Broken\nstatus: not-a-status\n", { desk: "alex" })

  const results = cardValidation(root)
  assert.equal(results.length, 1)
  assert.equal(results[0].desk, "alex")
})

// ── Repeated frontmatter keys ───────────────────────────────────────────

const REPEATED_KEY_PROBLEM = /repeats a key.*unchanged.*repair_card_frontmatter/su

test("cardValidation: a card whose frontmatter repeats a key gets one repeated-key finding offering desk_doctor repair, never five false missing-field findings", async () => {
  const root = await mkDeskWorkspace()
  const dir = await writeCard(root, "track-a", "repeated", `${VALID_CARD}\ncreated: '2026-01-01T00:00:00Z'`)
  const before = await fs.readFile(path.join(dir, "task.md"), "utf8")

  const results = cardValidation(root)

  assert.equal(results.length, 1)
  assert.equal(results[0].problems.length, 1, JSON.stringify(results[0].problems))
  assert.match(results[0].problems[0], REPEATED_KEY_PROBLEM)
  assert.doesNotMatch(results[0].problems[0], /missing or not a string/u)
  assert.match(results[0].handle, /^task-[0-9a-f]{10}$/u)
  assert.equal(await fs.readFile(path.join(dir, "task.md"), "utf8"), before, "boot never changes the card")
  assert.doesNotMatch(results[0].problems[0], /desk_save|task_update|--no-verify/u)
})

test("cardValidation: repeated keys are found whatever their quoting or line endings, and offer repair directly to the owner or name the owner for peers", async () => {
  const root = await mkDeskWorkspace()
  const dir = await writeCard(root, "track-a", "crlf", `${VALID_CARD}\n"created": '2026-01-01T00:00:00Z'\nowner: bob`.replace(/\n/gu, "\r\n"), { desk: "alex" })
  await fs.writeFile(path.join(dir, "task.md"), `---\r\n${VALID_CARD}\r\n"created": x\r\nowner: bob\r\n---\r\n\r\nBody.\r\n`)

  const forOwner = cardValidation(root, undefined, { owner: "alex" })
  assert.equal(forOwner.length, 1)
  assert.equal(forOwner[0].desk, "alex", "the owner is the desk folder, not the card's own owner field")
  assert.equal(forOwner[0].problems.length, 1)
  assert.match(forOwner[0].problems[0], REPEATED_KEY_PROBLEM)
  assert.doesNotMatch(forOwner[0].problems[0], /owned by/u)

  const forPeer = cardValidation(root, undefined, { owner: "bob" })
  assert.equal(forPeer.length, 1)
  assert.match(forPeer[0].problems[0], /owned by alex.*repair_card_frontmatter/u)

  // bootOnce threads Crew member ownership (and unresolved Crew member) into cardValidation.
  const { gh, jq } = okPrereqRunners()
  const unresolvedCrew = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    memberFn: async () => ({ crew: true, person: null, source: null, identity: null, logins: [], problem: "not_on_roster" }),
  })
  assert.match(unresolvedCrew.card_validation[0].problems[0], /owned by alex/u)
})

test("cardValidation: text that only looks like a repeated key, and other parse failures, keep their ordinary findings", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "looks-repeated", `${VALID_CARD}\nnote: |\n  created: not a key\n  created: still text\nlist: [created, created]\nlist2:\n  - created: 1\n  - created: 2`)
  await writeCard(root, "track-a", "garbled", "title: [oops")
  // The parser's formatted message quotes the offending line; that text is not the cause.
  await writeCard(root, "track-a", "quoted-phrase", "title: [oops] duplicated mapping key")
  await writeCard(root, "track-a", "snippet-phrase", "title: [oops\nnote: duplicated mapping key")

  const results = cardValidation(root)

  assert.deepEqual(results.map((result) => result.slug).sort(), ["garbled", "quoted-phrase", "snippet-phrase"])
  for (const result of results) {
    assert.ok(result.problems.every((problem) => !REPEATED_KEY_PROBLEM.test(problem)), result.slug)
    assert.ok(result.problems.some((problem) => /missing or not a string/u.test(problem)), "a card that fails for another reason is reported as before")
  }
})

test("cardValidation: the dependency-free reader's duplicate error is reported as a repeated key too", () => {
  const walk = () => [{ track: "t", slug: "s", desk: null, file: "/x/t/s/task.md", data: {}, parseError: "frontmatter: a duplicate key" }]
  const results = cardValidation("/x", walk, { nested: false })
  assert.equal(results.length, 1)
  assert.equal(results[0].problems.length, 1)
  assert.match(results[0].problems[0], REPEATED_KEY_PROBLEM)
})

// ── resolvePushAccounts ──────────────────────────────────────────────────

const VERSION_OK = "gh version 2.54.0\n"

function fakeGhRunner({ accounts, repos }) {
  return async (args, { token } = {}) => {
    if (args[0] === "--version") return { code: 0, stdout: VERSION_OK, stderr: "" }
    if (args[0] === "auth" && args[1] === "status") {
      const block = ({ login, active }) => `  ✓ Logged in to github.com account ${login} (keyring)\n  - Active account: ${active}\n`
      return { code: 0, stdout: `github.com\n${accounts.map(block).join("\n")}`, stderr: "" }
    }
    if (args[0] === "auth" && args[1] === "token") {
      return { code: 0, stdout: `token-${args[3]}\n`, stderr: "" }
    }
    if (args[0] === "api") {
      const login = typeof token === "string" ? token.replace(/^token-/u, "") : null
      const answer = repos[login]
      if (typeof answer === "number") return { code: 1, stdout: "{}", stderr: `gh: Not Found (HTTP ${answer})\n` }
      return { code: 0, stdout: JSON.stringify(answer), stderr: "" }
    }
    return { code: 1, stdout: "", stderr: "unexpected call" }
  }
}

const PUBLIC_PUSH = { full_name: "acme/widgets", private: false, allow_forking: true, default_branch: "main", permissions: { push: true, pull: true } }

test("resolvePushAccounts: a remote-mode repo with a real owner/repo slug resolves an account", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] } }]
  const runner = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.equal(results.length, 1)
  assert.equal(results[0].store, "acme/widgets")
  assert.equal(results[0].result, "account_found")
  assert.equal(results[0].account, "ari")
})

test("resolvePushAccounts: a remote-mode name with no slash, and a local-mode repo with no usable clone, are reported without a network call", async () => {
  const missingLocal = path.join(await mkTempRoot("desk-boot-no-clone-"), "does-not-exist")
  const cards = [{
    track: "t", slug: "s", desk: null,
    data: {
      status: "processing",
      repos: [
        { name: "greenhouse-dashboard", local_path: "", mode: "remote" },
        { name: "watering-schedule-api", local_path: missingLocal, mode: "local" },
      ],
    },
  }]
  const runner = async () => {
    throw new Error("must not be called")
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.equal(results.length, 2)
  assert.ok(results.every((entry) => entry.result === "not_a_github_repo"))
})

test("resolvePushAccounts: a local-mode repo's own git remote is read and normalized into a store", async () => {
  const origin = await mkTempRoot("desk-boot-origin-")
  spawnSync("git", ["init", "--bare", "-q"], { cwd: origin })
  const clone = await mkTempRoot("desk-boot-clone-")
  spawnSync("git", ["clone", "-q", origin, "."], { cwd: clone })
  spawnSync("git", ["remote", "set-url", "origin", "git@github.com:Acme/Widgets.git"], { cwd: clone })

  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "widgets", local_path: clone, mode: "local" }] } }]
  const runner = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: { ...PUBLIC_PUSH, full_name: "acme/widgets" } } })
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.equal(results.length, 1)
  assert.equal(results[0].store, "acme/widgets")
  assert.equal(results[0].result, "account_found")
})

test("resolvePushAccounts: a local-mode repo with a blank local_path is reported without touching git", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "widgets", local_path: "  ", mode: "local" }] } }]
  const runner = async () => {
    throw new Error("must not be called")
  }
  const spawnGit = () => {
    throw new Error("git must not be called")
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner, spawnGit })
  assert.deepEqual(results, [{ track: "t", slug: "s", repo: "widgets", result: "not_a_github_repo" }])
})

test("resolvePushAccounts: a local-mode repo whose remote is configured but blank is reported without a network call", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "widgets", local_path: "/clone", mode: "local" }] } }]
  const runner = async () => {
    throw new Error("must not be called")
  }
  const spawnGit = () => ({ status: 0, stdout: "  \n" })
  const results = await resolvePushAccounts({ root: "/desk", cards, runner, spawnGit })
  assert.deepEqual(results, [{ track: "t", slug: "s", repo: "widgets", result: "not_a_github_repo" }])
})

test("resolvePushAccounts: a local-mode repo whose remote points somewhere other than github.com is not a github repo", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "widgets", local_path: "/clone", mode: "local" }] } }]
  const spawnGit = () => ({ status: 0, stdout: "git@gitlab.com:acme/widgets.git\n" })
  const runner = async () => {
    throw new Error("must not be called")
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner, spawnGit })
  assert.deepEqual(results, [{ track: "t", slug: "s", repo: "widgets", result: "not_a_github_repo" }])
})

test("resolvePushAccounts: a repo entry with a non-string name is labeled with a null repo, not a thrown error", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: 42, local_path: "", mode: "remote" }] } }]
  const runner = async () => {
    throw new Error("must not be called")
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.deepEqual(results, [{ track: "t", slug: "s", repo: null, result: "not_a_github_repo" }])
})

test("resolvePushAccounts: a crew-workspace (desk-set) task labels its entries with the desk alias", async () => {
  const cards = [{ track: "t", slug: "s", desk: "alex", data: { status: "processing", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] } }]
  const runner = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.equal(results.length, 1)
  assert.equal(results[0].desk, "alex")
  assert.equal(results[0].result, "account_found")
})

test("resolvePushAccounts: two tasks sharing a store make one call, not two", async () => {
  const cards = [
    { track: "t1", slug: "s1", desk: null, data: { status: "processing", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] } },
    { track: "t2", slug: "s2", desk: null, data: { status: "collaborating", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] } },
  ]
  let calls = 0
  const inner = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const runner = async (args, opts) => {
    if (args[0] === "auth" && args[1] === "status") calls += 1
    return inner(args, opts)
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.equal(results.length, 2)
  assert.equal(calls, 1, "the second task's identical store reuses the first result")
})

test("resolvePushAccounts: a terminal-status task's repos are not checked", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "done", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] } }]
  const runner = async () => {
    throw new Error("must not be called")
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.deepEqual(results, [])
})

test("resolvePushAccounts: a null or non-object repos[] entry is skipped rather than crashing the scan", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [null, "not-an-object"] } }]
  const runner = async () => {
    throw new Error("must not be called")
  }
  const results = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.deepEqual(results, [])
})

test("resolvePushAccounts: no account able to deliver is reported by name, and a store past the deadline is reported pending instead of blocking", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] } }]
  const runner = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: 404 } })
  const refused = await resolvePushAccounts({ root: "/desk", cards, runner })
  assert.equal(refused[0].result, "no_account_can_deliver")

  const pending = await resolvePushAccounts({ root: "/desk", cards, runner, deadlineMs: 1 })
  assert.equal(pending[0].result, "pending")
  assert.equal(pending[0].reason, "boot_budget_exceeded")
})

// ── bootOnce ──────────────────────────────────────────────────────────────

function okPrereqRunners() {
  return {
    gh: fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } }),
    jq: fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } }),
  }
}

test("bootOnce: no desk anywhere → setup_required, with a concrete first-run action and every other field empty", async () => {
  const emptyHome = await mkTempRoot("desk-boot-once-empty-")
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({ env: {}, cwd: emptyHome, homeDir: emptyHome, gh, jq })
  assert.equal(result.boot_complete, true)
  assert.equal(result.status, "setup_required")
  assert.equal(Object.hasOwn(result, "actions"), false)
  assert.equal(Object.hasOwn(result, "desk_export_line"), false)
  assert.equal(result.active_tasks, null)
  assert.ok(result.instructions[0].includes("first-run-bootstrap"))
})

test("bootOnce: a bound desk whose folder is missing → degraded, naming the path to restore", async () => {
  const emptyHome = await mkTempRoot("desk-boot-once-missing-")
  const missing = path.join(emptyHome, "gone")
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({ env: { DESK: missing }, cwd: emptyHome, homeDir: emptyHome, gh, jq })
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.some((line) => line.startsWith("root:")))
  assert.ok(result.instructions.some((line) => line.includes(missing)))
})

test("bootOnce: a healthy desk with no problems boots ready, with the export line and every field populated", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({
    env: { DESK: root },
    cwd: root,
    homeDir: root,
    gh,
    jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "ready")
  assert.deepEqual(result.degraded, [])
  assert.equal(result.active_tasks.task_count, 1)
  assert.deepEqual(result.card_validation, [])
  assert.deepEqual(result.push_accounts, [])
  assert.equal(result.sync.state, "synced")
})

test("bootOnce: a failing prereq degrades status and names a concrete remediation", async () => {
  const root = await mkDeskWorkspace()
  const gh = async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.some((line) => line.includes("gh_missing")))
  assert.ok(result.instructions.some((line) => line.includes("brew install gh")))
})

test("bootOnce: a timed-out prereq is pending, not degraded, and does not flip status by itself", async () => {
  const root = await mkDeskWorkspace()
  const gh = fixedRunner({ "--version": { code: null, stdout: "", stderr: "", timedOut: true }, "auth status": { code: 0, stdout: "", stderr: "" } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "ready")
  assert.ok(result.pending.some((line) => line.includes("gh_timeout")))
})

test("bootOnce: every other named prereq remediation — an old gh, a missing jq, an unverified token", async () => {
  const root = await mkDeskWorkspace()
  const factoryStatusFn = () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] })
  const syncFn = async () => ({ state: "synced" })

  const oldGh = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, syncFn, factoryStatusFn,
    gh: fixedRunner({ "--version": { code: 0, stdout: "gh version 2.10.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } }),
    jq: fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } }),
  })
  assert.ok(oldGh.instructions.some((line) => line.includes("Upgrade gh")))

  const missingJq = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, syncFn, factoryStatusFn,
    gh: fixedRunner({ "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }, "auth status": { code: 0, stdout: "", stderr: "" } }),
    jq: async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" }),
  })
  assert.ok(missingJq.instructions.some((line) => line.includes("Install jq")))

  const staleAuth = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, syncFn, factoryStatusFn,
    gh: fixedRunner({
      "--version": { code: 0, stdout: "gh version 2.54.0\n", stderr: "" },
      "auth status": { code: 0, stdout: "The github.com token in oauth_token is no longer valid\n", stderr: "" },
    }),
    jq: fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } }),
  })
  assert.ok(staleAuth.pending.some((line) => line.includes("Could not verify GitHub sign-in")))
  assert.doesNotMatch(formatBootText(staleAuth), /gh auth login/u)
})

const AUTH_BOOT = { factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }), syncFn: async () => ({ state: "synced" }), authOptions: NO_WAIT }
const ghWith = (auth) => async (args) => {
  if (args[0] === "--version") return { code: 0, stdout: "gh version 2.54.0\n", stderr: "" }
  if (args[0] === "auth") return auth(args)
  return { code: 1, stdout: "", stderr: "unexpected call" }
}
const jqOk = async () => ({ code: 0, stdout: "jq-1.7\n", stderr: "" })

test("auth: an offline token check that succeeds skips the online check, so a rate limit cannot fail it", async () => {
  const calls = []
  const gh = ghWith((args) => {
    calls.push(args[1])
    return args[1] === "token" ? { code: 0, stdout: "gho_secretvalue\n", stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 429: rate limit exceeded" }
  })
  const result = await checkPrereqs({ gh, jq: jqOk })
  assert.deepEqual(result.auth, { ok: true })
  assert.deepEqual(calls, ["token"], "the online status call never ran")
  assert.ok(!JSON.stringify(result).includes("gho_secretvalue"), "the token is never kept")
})

test("auth: an offline check with no output is no proof of a sign-in, so the online check decides", async () => {
  const gh = ghWith((args) => (args[1] === "token" ? { code: 0 } : { code: 0, stdout: "Logged in\n", stderr: "" }))
  assert.deepEqual((await checkPrereqs({ gh, jq: jqOk })).auth, { ok: true })
})

test("auth: an offline check that timed out or could not run falls through to the online check", async () => {
  for (const offline of [{ code: null, stdout: "", stderr: "", timedOut: true }, { code: null, stdout: "", stderr: "", spawnError: "ENOENT" }, { code: 0, stdout: "tok\n", stderr: "", timedOut: true }]) {
    const gh = ghWith((args) => (args[1] === "token" ? offline : { code: 0, stdout: "Logged in\n", stderr: "" }))
    assert.deepEqual((await checkPrereqs({ gh, jq: jqOk })).auth, { ok: true })
  }
})

test("checkAuth: callable with no options, and with a custom backoff on the real timer", async () => {
  const signedIn = ghWith((args) => (args[1] === "token" ? { code: 0, stdout: "tok\n", stderr: "" } : { code: 1, stdout: "", stderr: "unused" }))
  assert.deepEqual(await checkAuth(signedIn), { ok: true })
  const flaky = ghWith((args) => (args[1] === "token" ? { code: 1, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 429" }))
  const started = Date.now()
  const verdict = await checkAuth(flaky, { backoffMs: 20 })
  assert.equal(verdict.why, "rate limited")
  assert.ok(Date.now() - started >= 15, "it waited the backoff before the retry")
})

test("auth: a transient online failure is retried once after a backoff, and a recovery is ok", async () => {
  let statusCalls = 0
  const waits = []
  const gh = ghWith((args) => {
    if (args[1] === "token") return { code: 1, stdout: "", stderr: "no token" }
    statusCalls += 1
    return statusCalls === 1 ? { code: 1, stdout: "", stderr: "error connecting to api.github.com: dial tcp: i/o timeout" } : { code: 0, stdout: "Logged in\n", stderr: "" }
  })
  const result = await checkPrereqs({ gh, jq: jqOk, authOptions: { sleep: async (ms) => { waits.push(ms) } } })
  assert.deepEqual(result.auth, { ok: true })
  assert.equal(statusCalls, 2)
  assert.deepEqual(waits, [750])
})

test("auth: a failure that persists is a warning with its reason, never a hard stop", async () => {
  for (const [stderr, why] of [["HTTP 403: API rate limit exceeded", "rate limited"], ["dial tcp: lookup api.github.com: no such host", "network error"], ["something odd", "gh auth status gave no clear reason"]]) {
    const root = await mkDeskWorkspace()
    const gh = ghWith((args) => (args[1] === "token" ? { code: 1, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr }))
    const result = await bootOnce({ env: { DESK: root }, cwd: root, homeDir: root, gh, jq: jqOk, ...AUTH_BOOT })
    assert.ok(!result.instructions.some((line) => /Hard stop|never fall back/u.test(line)), stderr)
    assert.ok(result.pending.includes(`auth: Could not verify GitHub sign-in (${why}); only steps that need GitHub are affected, so check it then`), result.pending.join("|"))
    assert.ok(!result.degraded.some((line) => line.startsWith("auth")))
    assert.equal(result.status, "ready")
  }
})

test("auth: real 'not logged in' blocks dependent authenticated operations, not independent work", async () => {
  const root = await mkDeskWorkspace()
  const gh = ghWith((args) => (args[1] === "token" ? { code: 1, stdout: "", stderr: "no oauth token found for github.com" } : { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login\n" }))
  const result = await bootOnce({ env: { DESK: root }, cwd: root, homeDir: root, gh, jq: jqOk, ...AUTH_BOOT })
  const stop = result.instructions.find((line) => line.startsWith("Prerequisite unavailable"))
  assert.match(stop, /gh auth login --hostname github\.com\b.*gh reports no signed-in account/u)
  assert.match(stop, /Do not use an unverified identity/u)
  assert.match(stop, /Continue independent authorized work/u)
  assert.doesNotMatch(stop, /before anything else|never fall back/u)
  assert.ok(result.degraded.includes("auth: auth_stale"))
})

test("prerequisites: a gh that fails is repaired only when a step needs GitHub, never before other work", async () => {
  const root = await mkDeskWorkspace()
  const broken = async () => ({ code: 1, stdout: "", stderr: "gh: GitHub sign-in\nis unavailable here.\n" })
  const result = await bootOnce({ env: { DESK: root }, cwd: root, homeDir: root, gh: broken, jq: jqOk, ...AUTH_BOOT })
  const lines = result.instructions.filter((line) => line.startsWith("Prerequisite unavailable"))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /Repair gh \(gh_error: gh: GitHub sign-in is unavailable here\.\)\. Do this only when a step needs GitHub; until then, don't check it again\./u)
  assert.ok(!result.pending.some((line) => line.startsWith("auth")), "the broken gh is said once")
})

test("prerequisites: a missing gh is one instruction, not a second one about its sign-in", async () => {
  const root = await mkDeskWorkspace()
  const missing = async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" })
  const result = await bootOnce({ env: { DESK: root }, cwd: root, homeDir: root, gh: missing, jq: missing, ...AUTH_BOOT })
  const lines = result.instructions.filter((line) => line.startsWith("Prerequisite unavailable"))
  assert.deepEqual(lines.map((line) => line.match(/Install (?:gh|jq)|needs (?:GitHub|jq)/gu)), [["Install gh", "needs GitHub"], ["Install jq", "needs jq"]])
  assert.deepEqual(result.degraded.filter((line) => /^(?:gh|auth):/u.test(line)), ["gh: gh_missing"])
})

test("auth: concurrent boots against a gh that rate limits or fails transiently never hard-stop", async () => {
  const roots = await Promise.all(Array.from({ length: 24 }, () => mkDeskWorkspace()))
  let seq = 0
  const gh = ghWith((args) => {
    if (args[1] === "token") return { code: 1, stdout: "", stderr: "" }
    seq += 1
    return seq % 3 === 0 ? { code: null, stdout: "", stderr: "", timedOut: true } : { code: 1, stdout: "", stderr: seq % 3 === 1 ? "HTTP 429: rate limit exceeded" : "connection reset by peer" }
  })
  const results = await Promise.all(roots.map((root) => bootOnce({ env: { DESK: root }, cwd: root, homeDir: root, gh, jq: jqOk, ...AUTH_BOOT })))
  assert.equal(results.length, 24)
  for (const result of results) {
    assert.ok(!result.instructions.some((line) => /Hard stop|never fall back/u.test(line)))
    assert.notEqual(result.status, "degraded")
    assert.ok(result.pending.some((line) => line.startsWith("auth: Could not verify GitHub sign-in")), "every boot says it could not verify the sign-in")
  }
  assert.ok(results.some((result) => result.pending.some((line) => line.includes("(rate limited)"))))
  assert.ok(results.some((result) => result.pending.some((line) => line.includes("(network error)"))))
})

test("auth: the worst case, a slow GitHub on every attempt, takes no longer than the one 8 s call it replaced", async () => {
  const asked = []
  const waits = []
  const gh = ghWith(() => ({ code: null, stdout: "", stderr: "", timedOut: true }))
  const runner = async (args, options) => { asked.push(options.timeoutMs); return gh(args) }
  const verdict = await checkAuth(runner, { sleep: async (ms) => { waits.push(ms) } })
  assert.equal(verdict.why, "timed out")
  assert.equal(asked.length, 3, "offline, online, one retry")
  assert.ok(asked.reduce((total, ms) => total + ms, 0) + waits.reduce((total, ms) => total + ms, 0) <= 8000, `${asked} + ${waits}`)
})

async function publicationBoot(root, options) {
  await writeCard(root, "track-a", "publish", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    mode: remote"))
  return healthyBoot(root, options)
}

test("auth: the login keychain on the affected Mac hangs after gh finds no token (#4173)", async () => {
  const root = await mkDeskWorkspace()
  await fs.writeFile(path.join(root, "hosts.yml"), "github.com:\n    users:\n        example:\n        other:\n            oauth_token: fixture-private-output\n    user: example\n")
  const gh = async (args) => {
    if (args[0] === "--version") return { code: 0, stdout: VERSION_OK }
    if (args[0] === "api") return { code: 1, stderr: "gh: Bad credentials (HTTP 401)" }
    if (args[1] === "token") return { code: 1, stderr: "no oauth token found for github.com" }
    return { code: 1, stderr: "The token in default is invalid.\nRun gh auth login\nfixture-private-output" }
  }
  const security = async (args, { timeoutMs }) => {
    assert.deepEqual(args, ["show-keychain-info", path.join(root, "Library", "Keychains", "login.keychain-db")])
    assert.ok(timeoutMs > 0 && timeoutMs <= 1000)
    return { code: null, timedOut: true, stderr: "fixture-private-output" }
  }
  const result = await publicationBoot(root, {
    gh, prFn: openPullRequests, platform: "darwin", env: { DESK: root, GH_CONFIG_DIR: root }, authOptions: { ...NO_WAIT, security },
  })
  const text = formatBootText(result)
  assert.ok(text.includes(`On ${result.host.hostname}, gh returned no token`))
  assert.match(text, /login keychain.*locked or unresponsive/iu)
  assert.match(text, /HTTP 401/u)
  assert.match(text, /existing card or issue/iu)
  assert.match(text, /push.*SSH.*same account.*another machine/iu)
  assert.doesNotMatch(JSON.stringify(result), /gh auth login|GitHub rejected|revoked|fixture-private-output/iu)
})

test("auth: the metadata command only runs for an identified profile in the login home, even without a hostname", async (t) => {
  const root = await mkDeskWorkspace()
  const env = { DESK: root, GH_CONFIG_DIR: root }
  const gh = ghWith((args) => args[1] === "token" ? { code: 1 } : { code: 1, stderr: "The token in default is invalid." })
  const options = { ...NO_WAIT, env, platform: "darwin", homeDir: root }
  const commands = []
  let loginHome = root
  t.mock.method(os, "userInfo", () => ({ username: "alex", homedir: loginHome }))
  t.mock.method(os, "hostname", () => { throw new Error("no hostname") })
  t.mock.method(childProcess, "spawn", (command, args) => {
    commands.push([command, ...args])
    return fakeChild({ onClose: 1, chunks: [["stderr", "fixture-private-output"]] })
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.equal((await checkAuth(gh, options)).reason, "auth_unverified", "a missing profile is not a lock")
  await fs.writeFile(path.join(root, "hosts.yml"), "github.com:\n    user: alex\nother.example:\n    users:\n        alex:\n            oauth_token: synthetic\n")
  loginHome = path.join(root, "different")
  assert.equal((await checkAuth(gh, options)).reason, "auth_unverified", "a substituted HOME is not the login home")
  assert.deepEqual(commands, [])
  loginHome = root
  const result = await healthyBoot(root, { env, gh, platform: "darwin", authOptions: NO_WAIT })
  assert.deepEqual(commands, [["/usr/bin/security", "show-keychain-info", path.join(root, "Library", "Keychains", "login.keychain-db")]])
  assert.match(formatBootText(result), /On this Mac, .*login keychain.*locked or unresponsive/iu)
  assert.doesNotMatch(JSON.stringify(result), /gh auth login|fixture-private-output|synthetic/iu)
})

test("auth: login names don't hide a keychain fault or override actual network and rate-limit diagnostics", async () => {
  const root = await mkDeskWorkspace()
  for (const login of ["geoff", "network-bot", "worker-429", "403-bot", "timeout"]) {
    await fs.writeFile(path.join(root, "hosts.yml"), `github.com:\n    user: ${login}\n`)
    const status = `github.com\n  Failed to log in to github.com account ${login} (default)\n  - The token in default is invalid.\n  - To forget about this account, run: gh auth logout -h github.com -u ${login}`
    for (const [diagnostic, why] of [["", /login keychain/iu], ["unexpected EOF", /network error/u], ["HTTP 429", /rate limited/u], ["HTTP 403: Forbidden", /denied.*HTTP 403/u]]) {
      const gh = ghWith((args) => args[1] === "token" ? { code: 1 } : { code: 1, stderr: `${status}\n${diagnostic}` })
      const security = async () => {
        assert.equal(diagnostic, "", "an actual transient does not probe the keychain")
        return { code: null, timedOut: true }
      }
      const result = await checkAuth(gh, { ...NO_WAIT, env: { GH_CONFIG_DIR: root }, platform: "darwin", homeDir: root, security })
      assert.match(result.why, why, `${login}: ${diagnostic}`)
    }
  }
  let attempt = 0
  const gh = ghWith((args) => args[1] === "token" ? { code: 1 } : { code: 1, stderr: ++attempt === 1 ? "The token in default is invalid." : "HTTP 403: Forbidden" })
  const denied = await checkAuth(gh, { ...NO_WAIT, env: { GH_CONFIG_DIR: root }, platform: "darwin", homeDir: root, security: async () => ({ code: 1 }) })
  assert.match(denied.why, /denied.*HTTP 403/u)
})

test("auth: timeouts and rate limits keep the diagnosis but never repeat partial login advice or diagnostics", async () => {
  for (const [failure, why] of [[{ timedOut: true }, "timed out"], [{ stderr: "HTTP 429" }, "rate limited"], [{ stderr: "connection reset" }, "network error"]]) {
    const gh = ghWith(() => ({ code: 1, stdout: "Run gh auth login\nfixture-private-output", ...failure }))
    const result = await checkAuth(gh, NO_WAIT)
    assert.equal(result.why, why)
    assert.doesNotMatch(JSON.stringify(result), /gh auth login|fixture-private-output/u)
  }
})

test("auth: a timeout or invalid token message alone proves neither a lock nor a refusal", async () => {
  const root = await mkDeskWorkspace()
  const env = { GH_CONFIG_DIR: root }
  const profile = "github.com:\n    user: example\n"
  const gh = ghWith((args) => args[1] === "token" ? { code: 1 } : { code: 1, stderr: "The token in default is invalid. Run gh auth login" })
  const unexpected = () => assert.fail("no keychain check without a known keychain route")
  for (const [platform, extra, config, security] of [
    ["linux", {}, profile, unexpected],
    ["darwin", { GH_TOKEN: "synthetic" }, profile, unexpected],
    ["darwin", { GITHUB_TOKEN: "synthetic" }, profile, unexpected],
    ["darwin", {}, `${profile}    oauth_token: synthetic\n`, unexpected],
    ["darwin", {}, `${profile}\n    users:\n        example:\n            oauth_token: synthetic\n`, unexpected],
    ["darwin", {}, "example.org:\n    user: example\n", unexpected],
    ["darwin", {}, profile, async () => ({ spawnError: "ENOENT", code: null })],
    ["darwin", {}, profile, async () => ({ code: 0 })],
  ]) {
    await fs.writeFile(path.join(root, "hosts.yml"), config)
    const result = await checkAuth(gh, { ...NO_WAIT, env: { ...env, ...extra }, platform, homeDir: root, security })
    assert.equal(result.reason, "auth_unverified")
    assert.doesNotMatch(JSON.stringify(result), /gh auth login|synthetic|locked|refused|revoked/iu)
  }
  const timedOut = ghWith(() => ({ code: null, timedOut: true }))
  const unavailable = await checkAuth(timedOut, { ...NO_WAIT, env, platform: "darwin", homeDir: root, security: async () => ({ code: 1 }) })
  assert.match(unavailable.why, /login keychain.*locked or unresponsive/iu)
})

test("auth: a 401 from a pull-request search does not say whether gh sent a token", async () => {
  const runner = async () => ({ code: 1, stdout: "", stderr: "gh: Bad credentials (HTTP 401)\n" })
  const { prs, pending } = await openPullRequests({ stores: ["acme/a", "acme/b"], runner })
  assert.deepEqual(prs, [])
  assert.equal(pending.length, 1, "said once, not per repo")
  assert.match(pending[0], /HTTP 401.*whether gh sent a token/u)
  assert.doesNotMatch(pending[0], /gh auth login|rejected the sign-in|revoked/u)
  const invalid = await openPullRequests({ stores: ["acme/a"], runner: async () => ({ code: 1, stderr: "The token in default is invalid." }) })
  assert.match(invalid.pending[0], /whether gh sent a token/u)
  assert.doesNotMatch(invalid.pending[0], /401|revoked|gh auth login/u)
  const limited = await openPullRequests({ stores: ["acme/a"], runner: async () => ({ code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded" }) })
  assert.deepEqual(limited.pending, ["open pull requests: GitHub search failed"], "a rate limit is not a rejected token")
  const silent = await openPullRequests({ stores: ["acme/a"], runner: async () => ({ code: 1 }) })
  assert.deepEqual(silent.pending, ["open pull requests: GitHub search failed"], "a failure with no output says nothing about the token")
})

test("auth: only a 401 after sending the selected account's token reports a refused token", async () => {
  const root = await mkDeskWorkspace()
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: 401 } })
  const result = await publicationBoot(root, { gh, taskQuery: "publish" })
  assert.match(result.pending.join("|"), /GitHub refused the token.*ari.*HTTP 401/u)
  assert.doesNotMatch(JSON.stringify(result), /gh auth login|token-ari|revoked|no signed-in account can push/u)
  const unreadable = await publicationBoot(root, {
    gh: async (args, options) => args[1] === "token" ? { code: 1, stderr: "no token" } : gh(args, options),
    taskQuery: "publish",
  })
  assert.match(formatBootText(unreadable), /gh returned no token for ari.*never sent the access check/iu)
  assert.doesNotMatch(formatBootText(unreadable), /refused|rejected|gh auth login|no signed-in account can push/iu)
})

test("auth: an interrupted route search says which account already showed push access", async () => {
  const root = await mkDeskWorkspace()
  const gh = fakeGhRunner({ accounts: [{ login: "first", active: true }, { login: "later", active: false }], repos: { first: PUBLIC_PUSH, later: 429 } })
  const result = await publicationBoot(root, { gh, taskQuery: "publish" })
  assert.match(formatBootText(result), /push access is unknown \(rate_limited; first: direct\)/u)
  assert.doesNotMatch(formatBootText(result), /no signed-in account can push|gh auth login/u)
})

test("auth: one hidden repository and one unreadable account leave push access unknown", async () => {
  const root = await mkDeskWorkspace()
  const gh = fakeGhRunner({ accounts: [{ login: "local", active: true }, { login: "other", active: false }], repos: { other: 404 } })
  const result = await publicationBoot(root, {
    gh: (args, options) => args[1] === "token" && args[3] === "local" ? { code: 1 } : gh(args, options),
    taskQuery: "publish",
  })
  assert.deepEqual(result.push_accounts[0].accounts, [{ account: "local", reason: "auth_failed" }, { account: "other", reason: "store_not_visible" }])
  for (const output of [formatBootText(result), result.instructions.join("\n")]) {
    assert.match(output, /push access.*unknown/iu)
    assert.match(output, /other.*(store_not_visible|could not see)/iu)
    assert.doesNotMatch(output, /no signed-in account can|ask the operator which account/iu)
  }
})

test("auth: gh's failed login on maple is unchecked, even when a second account cannot see the repository", async () => {
  const root = await mkDeskWorkspace()
  const other = fakeGhRunner({ accounts: [{ login: "other", active: false }], repos: { other: 404 } })
  const checked = []
  const gh = async (args, options) => {
    if (args[1] === "status") return {
      code: 1, stdout: (await other(args)).stdout,
      stderr: "github.com\n  Failed to log in to github.com account alex-example\n  The token in default is invalid.",
    }
    if (args[1] === "token" && args[2] === "--user") checked.push(args[3])
    return other(args, options)
  }
  const result = await publicationBoot(root, { gh, taskQuery: "publish" })
  assert.deepEqual(checked, ["other"])
  for (const output of [formatBootText(result), result.instructions.join("\n")]) {
    assert.match(output, /push access.*unknown/iu)
    assert.match(output, /alex-example: .*before checking push access/iu)
    assert.match(output, /other: could not see/iu)
    assert.doesNotMatch(output, /no signed-in account can|ask the operator which account|rejected|refused|gh auth login/iu)
  }
})

test("bootOnce: a corrupted task card degrades status and names the task, file location and handle in one action", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "corrupted-task", "title: Broken\nrepos:\n  0:\n    name: a/b\n  1:\n    name: c/d\n")
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "degraded")
  assert.equal(result.card_validation.length, 1)
  const action = result.instructions.find((line) => line.includes("track-a/corrupted-task/task.md"))
  assert.ok(action, "the action names the track, slug and file")
  assert.ok(action.includes(result.card_validation[0].handle))
})

test("bootOnce: a crew-workspace (desk-set) corrupted card is located under desks/<alias>/..., and a resolved push account for it is not treated as a problem", async () => {
  const root = await mkDeskWorkspace()
  const crewCard = VALID_CARD
    .replace("status: processing", "status: not-a-status")
    .replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote")
  await writeCard(root, "track-a", "crew-task", crewCard, { desk: "alex" })
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq, taskQuery: "crew-task",
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "degraded")
  const action = result.instructions.find((line) => line.includes("desks/alex/track-a/crew-task/task.md"))
  assert.ok(action, "the action names the crew-workspace location")
  assert.equal(result.push_accounts.length, 1)
  assert.equal(result.push_accounts[0].result, "account_found")
  assert.equal(result.push_accounts[0].desk, "alex")
  assert.ok(
    result.degraded.every((line) => !line.startsWith("push account:")),
    "a resolved push account is never itself reported as a problem",
  )
})

test("bootOnce: a remote repo entry with no local_path is a valid card and does not degrade boot", async () => {
  const root = await mkDeskWorkspace()
  const card = VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    mode: remote")
  await writeCard(root, "track-a", "remote-task", card)
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.card_validation.length, 0)
  assert.ok(result.degraded.every((line) => !line.includes("corrupted frontmatter")))
})

test("cardProblems: local_path is required for a local repo entry, not a remote one", () => {
  const base = { schema_version: 1, title: "t", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "x" }
  assert.deepEqual(cardProblems({ ...base, repos: [{ name: "a/b", mode: "remote" }] }), [])
  assert.deepEqual(cardProblems({ ...base, repos: [{ name: "a/b", mode: "local" }] }), ["repos[0].local_path is missing or not a string"])
})

test("bootOnce: two or more corrupted task cards are summarized in the plural", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "corrupted-one", "title: Broken\nstatus: not-a-status\n")
  await writeCard(root, "track-a", "corrupted-two", "title: Also broken\nstatus: also-not-a-status\n")
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.card_validation.length, 2)
  assert.ok(result.degraded.some((line) => line === "2 task cards with corrupted frontmatter"))
})

test("bootOnce: called fully bare — no desk at the isolated test HOME resolves setup_required without touching gh, jq or the network", async () => {
  const result = await realBootOnce()
  assert.equal(result.boot_complete, true)
  assert.equal(result.status, "setup_required")
})

test("bootOnce: a repo no signed-in account can push degrades status and tells the agent not to push", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: 404 } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq, taskQuery: "push-task",
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.some((line) => line.includes("acme/widgets")))
  const action = result.instructions.find((line) => line.startsWith("Do not push acme/widgets"))
  assert.ok(action && action.includes("track-a/push-task"))
})

test("bootOnce: unresolved sync degrades and requires direct verification", async () => {
  const root = await mkDeskWorkspace()
  const { gh, jq } = okPrereqRunners()
  const factoryStatusFn = () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] })

  const unresolved = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq, factoryStatusFn,
    syncFn: async () => ({ state: "unresolved", diagnostic: "Desk problem: ...", reason: "conflict" }),
  })
  assert.equal(unresolved.status, "degraded")
  assert.ok(unresolved.degraded.some((line) => line.includes("unresolved")))
  assert.ok(unresolved.instructions.some((line) => line.startsWith("Verify desk sync with direct Git")))

  const unresolvedNoReason = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq, factoryStatusFn,
    syncFn: async () => ({ state: "unresolved" }),
  })
  assert.ok(unresolvedNoReason.degraded.some((line) => line === "sync: unresolved"))
})

test("bootOnce: each step's own failure degrades only that part, never the whole call", async () => {
  const root = await mkDeskWorkspace()
  const { gh, jq } = okPrereqRunners()
  const result = await bootOnce({
    env: { DESK: root },
    cwd: root,
    homeDir: root,
    gh,
    jq,
    syncFn: async () => {
      throw new Error("sync exploded")
    },
    activeTasksFn: () => {
      throw new Error("active tasks exploded")
    },
    walkFn: () => {
      throw new Error("walk exploded")
    },
  })
  assert.equal(result.boot_complete, true)
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.some((line) => line.startsWith("sync:")))
  assert.ok(result.degraded.some((line) => line.startsWith("active_tasks:")))
  assert.ok(result.degraded.some((line) => line.startsWith("card_validation:")))
  assert.equal(result.sync, null)
  assert.equal(result.active_tasks, null)
})

test("bootOnce: a push-account step that itself throws degrades only push_accounts, never the whole call", async () => {
  const root = await mkDeskWorkspace()
  const { gh, jq } = okPrereqRunners()
  const brokenCard = {
    track: "t", slug: "s", desk: null, file: path.join(root, "t", "s", "task.md"),
    data: {
      status: "processing",
      get repos() {
        throw new Error("frontmatter read exploded")
      },
    },
  }
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq, taskQuery: "s",
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
    walkFn: () => [brokenCard],
  })
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.some((line) => line.startsWith("push_accounts:")))
  assert.deepEqual(result.push_accounts, [])
  const taskOnly = await bootOnce({ env: { DESK: root }, cwd: root, homeDir: root, gh, jq, taskQuery: "s", taskOnly: true, walkFn: () => [brokenCard], repoFn: () => ({ states: [], pending: [] }) })
  assert.ok(taskOnly.degraded.some((line) => line.startsWith("push_accounts:")))
  assert.deepEqual(taskOnly.push_accounts, [])
})

test("bootOnce: a push-account store past the wall-clock budget is pending; a gh-missing account answer is degraded by name", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "pending-push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })

  const pending = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, jq, taskQuery: "pending-push-task", budgetMs: 0,
    gh: okPrereqRunners().gh,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.deepEqual(pending.push_accounts, [{ track: "track-a", slug: "pending-push-task", repo: "acme/widgets", store: "acme/widgets", result: "pending", reason: "boot_budget_exceeded" }])
  assert.ok(pending.pending.some((line) => line.includes("acme/widgets")))
  assert.equal(pending.status, "ready", "a pending push-account check alone does not degrade status")

  const ghMissing = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, jq, taskQuery: "pending-push-task",
    gh: async () => ({ code: null, stdout: "", stderr: "", spawnError: "ENOENT" }),
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(ghMissing.status, "degraded")
  assert.ok(ghMissing.degraded.some((line) => line.includes("push account: acme/widgets") && line.includes("gh_missing")))
})

test("bootOnce: homeDir, gh and jq default to their real implementations when omitted", async () => {
  const root = await mkDeskWorkspace()
  const originalPath = process.env.PATH
  process.env.PATH = "/nonexistent-bin"
  try {
    // `gh`'s real default (`ghRunner({ env })`) threads bootOnce's own
    // `env` param into the child's spawn env, unlike `jq`'s real default
    // (`commandRunner("jq")`), which reads live `process.env` directly. An
    // `env` object with no `PATH` key at all — as opposed to one where
    // `PATH` is set to a directory with nothing in it — lets a spawned
    // child fall back to the OS's own default program search path, which
    // on some hosts still finds a real `gh` binary outside `process.env`.
    // Both must be pinned to the same nonexistent directory for `gh` and
    // `jq` to fail the same deterministic way regardless of host.
    const viaEnvHome = await realBootOnce({
      env: { DESK: root, HOME: root, PATH: "/nonexistent-bin" },
      cwd: root,
      migrationsFn: async () => [],
      syncFn: async () => ({ state: "synced" }),
      factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
    })
    assert.equal(viaEnvHome.status, "degraded")
    assert.ok(viaEnvHome.degraded.some((line) => line.includes("gh_missing")))
    assert.ok(viaEnvHome.degraded.some((line) => line.includes("jq_missing")))

    const viaOsHomedir = await realBootOnce({
      env: { DESK: root, PATH: "/nonexistent-bin" },
      cwd: root,
      migrationsFn: async () => [],
      syncFn: async () => ({ state: "synced" }),
      factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
    })
    assert.equal(viaOsHomedir.status, "degraded")
    assert.ok(viaOsHomedir.degraded.some((line) => line.includes("gh_missing")))
  } finally {
    process.env.PATH = originalPath
  }
})

// ── runBootCli ───────────────────────────────────────────────────────────

test("runBootCli: writes one line of JSON and always exits 0", async () => {
  let written = ""
  const io = { stdout: { write: (text) => { written += text } } }
  const code = await runBootCli({ argv: ["--json"], env: {}, io, bootFn: async () => ({ boot_complete: true, status: "ready" }) })
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(written), { boot_complete: true, status: "ready" })
})

test("runBootCli: env and io default to the real process when omitted, writing through the real stdout", async () => {
  const originalWrite = process.stdout.write
  let written = ""
  process.stdout.write = (text) => {
    written += text
    return true
  }
  try {
    const code = await runBootCli({ argv: ["--json"], bootFn: async () => ({ boot_complete: true, status: "ready" }) })
    assert.equal(code, 0)
    assert.deepEqual(JSON.parse(written), { boot_complete: true, status: "ready" })
  } finally {
    process.stdout.write = originalWrite
  }
})

test("runBootCli: bootFn defaults to the real bootOnce — no desk at the isolated test HOME, so it still exits 0", async () => {
  const originalPath = process.env.PATH
  let written = ""
  const io = { stdout: { write: (text) => { written += text } } }
  process.env.PATH = "/nonexistent-bin"
  try {
    const code = await runBootCli({ argv: ["--json"], io })
    assert.equal(code, 0)
    const result = JSON.parse(written)
    assert.equal(result.boot_complete, true)
  } finally {
    process.env.PATH = originalPath
  }
})

test("runBootCli: bootOnce itself throwing still produces one complete, degraded JSON result", async () => {
  let written = ""
  const io = { stdout: { write: (text) => { written += text } } }
  const code = await runBootCli({
    argv: ["--json"],
    env: {},
    io,
    bootFn: async () => {
      throw new Error("totally unexpected")
    },
  })
  assert.equal(code, 0)
  const result = JSON.parse(written)
  assert.equal(result.boot_complete, true)
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded[0].includes("totally unexpected"))
})

// ── Token-only hosts (GH_TOKEN, no keyring login) ────────────────────────

test("checkPrereqs: the auth check uses its own ambient-env runner, so a GH_TOKEN-only host is healthy", async () => {
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const stripped = fixedRunner({
    "--version": { code: 0, stdout: VERSION_OK, stderr: "" },
    "auth status": { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts\n" },
  })
  const ambient = fixedRunner({ "auth status": { code: 0, stdout: "github.com\n  ✓ Logged in to github.com account GH_TOKEN (GH_TOKEN)\n", stderr: "" } })
  assert.equal((await checkPrereqs({ gh: stripped, jq })).auth.reason, "auth_stale")
  assert.equal((await checkPrereqs({ gh: stripped, jq, ghAuth: ambient })).auth.ok, true)
})

test("withAmbientToken: without a token in the environment the runner is returned untouched", () => {
  const runner = async () => ({ code: 0, stdout: "", stderr: "" })
  assert.equal(withAmbientToken(runner, {}), runner)
  assert.equal(withAmbientToken(runner, { GH_TOKEN: "   " }), runner)
})

test("withAmbientToken: a token-only host answers as one account, env-token, whose token is the ambient one", async () => {
  const noAccounts = async () => ({ code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts\n" })
  for (const env of [{ GH_TOKEN: "ghp_abc" }, { GITHUB_TOKEN: "ghp_abc" }]) {
    const runner = withAmbientToken(noAccounts, env)
    const status = await runner(["auth", "status", "--hostname", "github.com"])
    assert.match(status.stdout, new RegExp(`Logged in to github.com account ${ENV_TOKEN_ACCOUNT}`, "u"))
    assert.equal((await runner(["auth", "token", "--user", ENV_TOKEN_ACCOUNT])).stdout.trim(), "ghp_abc")
  }
})

test("withAmbientToken: accounts gh itself lists, and other calls, pass through unchanged", async () => {
  const listed = async (args) => (args[0] === "auth" && args[1] === "status"
    ? { code: 0, stdout: "  ✓ Logged in to github.com account ari (keyring)\n", stderr: "" }
    : { code: 0, stdout: `other:${args.join(" ")}`, stderr: "" })
  const runner = withAmbientToken(listed, { GH_TOKEN: "ghp_abc" })
  assert.match((await runner(["auth", "status"])).stdout, /account ari/u)
  assert.equal((await runner(["auth", "token", "--user", "ari"])).stdout, "other:auth token --user ari")
  assert.equal((await runner(["api", "x"])).stdout, "other:api x")
})

test("bootOnce: a host signed in only through GH_TOKEN is not auth_stale, and its one account can push", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  // The factory runner strips ambient tokens, so it sees no keyring login at all.
  const gh = async (args, { token } = {}) => {
    if (args[0] === "--version") return { code: 0, stdout: VERSION_OK, stderr: "" }
    if (args[0] === "auth" && args[1] === "status") return { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts\n" }
    if (args[0] === "api") return { code: 0, stdout: JSON.stringify(token === "ghp_abc" ? PUBLIC_PUSH : {}), stderr: "" }
    return { code: 1, stdout: "", stderr: "unexpected call" }
  }
  const ghAuth = fixedRunner({ "auth status": { code: 0, stdout: "github.com\n  ✓ Logged in to github.com account someone (GH_TOKEN)\n", stderr: "" } })
  const jq = fixedRunner({ "--version": { code: 0, stdout: "jq-1.7\n", stderr: "" } })
  const result = await bootOnce({
    env: { DESK: root, GH_TOKEN: "ghp_abc" }, cwd: root, homeDir: root, gh, ghAuth, jq, taskQuery: "push-task",
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(result.status, "ready", JSON.stringify(result.degraded))
  assert.equal(result.prereqs.auth.ok, true)
  assert.equal(result.push_accounts[0].result, "account_found")
  assert.equal(result.push_accounts[0].account, ENV_TOKEN_ACCOUNT)
})

// ── Card validation: Date timestamps and the dependency-free parser ──────

test("cardProblems: unquoted timestamps (parsed as Dates) are valid; an invalid Date is reported", () => {
  const card = { schema_version: 1, title: "T", status: "processing", created: new Date("2026-01-01T00:00:00Z"), updated: new Date("2026-01-02T00:00:00Z"), track: "t", repos: [] }
  assert.deepEqual(cardProblems(card), [])
  const bad = cardProblems({ ...card, updated: new Date("nope") })
  assert.deepEqual(bad, ["`updated` is not a parseable timestamp"])
})

test("cardProblems: with nested:false (no gray-matter), repos is not judged", () => {
  const card = { schema_version: 1, title: "T", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "t", repos: null }
  assert.deepEqual(cardProblems(card, { nested: false }), [])
  assert.deepEqual(cardProblems(card), ["`repos` is not a list"])
})

test("card validation reads a card with unquoted timestamps and a repos list as healthy, end to end", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "unquoted", VALID_CARD.replace("'2026-01-01T00:00:00Z'", "2026-01-01T00:00:00Z").replace("'2026-01-02T00:00:00Z'", "2026-01-02T00:00:00Z").replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  assert.deepEqual(cardValidation(root), [])
})

test("bootOnce: without gray-matter the repos lists are not validated, and the result says so instead of flagging every card", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const { gh, jq } = okPrereqRunners()
  const lite = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, jq, nestedCards: false,
    walkFn: () => [{ track: "track-a", slug: "open-task", desk: null, file: path.join(root, "track-a", "open-task", "task.md"), data: { title: "T", status: "processing", created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z", track: "t", repos: null } }],
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  assert.equal(lite.status, "ready")
  assert.equal(lite.card_parser, "lite")
  assert.deepEqual(lite.card_validation, [])
  assert.ok(lite.pending.some((line) => line.startsWith("card repos: not validated")))
})

test("bootOnce: when restoring the runtime dependencies failed, the not-validated line says why", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const { gh, jq } = okPrereqRunners()
  setRuntimeResolverFailure("no runtime pack for linux-x64-node-999")
  try {
    const lite = await bootOnce({
      env: { DESK: root }, cwd: root, homeDir: root, gh, jq, nestedCards: false,
      walkFn: () => [],
      syncFn: async () => ({ state: "synced" }),
      factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
    })
    assert.ok(lite.pending.some((line) => line.startsWith("card repos: not validated") && line.includes("restoring the runtime dependencies failed: no runtime pack for linux-x64-node-999")))
  } finally {
    setRuntimeResolver(null)
  }
})

// ── detectAgentHost ───────────────────────────────────────

test("detectAgentHost: names the covered host from its own variables, unknown otherwise", () => {
  assert.equal(detectAgentHost({ CLAUDE_PLUGIN_ROOT: "/x" }), "claude")
  assert.equal(detectAgentHost({ CODEX_HOME: "/x" }), "unknown")
  assert.equal(detectAgentHost({ COPILOT_CLI: "1" }), "copilot")
  assert.equal(detectAgentHost({}), "unknown")
  // A Copilot session started from a Claude Code shell inherits CLAUDECODE; Copilot's own session id wins.
  assert.equal(detectAgentHost({ CLAUDECODE: "1", COPILOT_AGENT_SESSION_ID: "s" }), "copilot")
  assert.equal(detectAgentHost({ CLAUDECODE: "1" }), "claude")
})

test("runBootCli: --task reaches bootOnce as taskQuery", async () => {
  let seen = null
  const io = { stdout: { write: () => {} } }
  await runBootCli({ argv: ["--task", "x/y"], env: {}, io, bootFn: async (options) => { seen = options; return {} } })
  assert.equal(seen.taskQuery, "x/y")
  assert.equal(seen.taskOnly, false)
  await runBootCli({ argv: ["--task", "x/y", "--task-only"], env: {}, io, bootFn: async (options) => { seen = options; return {} } })
  assert.equal(seen.taskOnly, true)
  await runBootCli({ argv: [], env: {}, io, bootFn: async (options) => { seen = options; return {} } })
  assert.equal(seen.taskQuery, null)
  await runBootCli({ argv: ["--task", "  "], env: {}, io, bootFn: async (options) => { seen = options; return {} } })
  assert.equal(seen.taskQuery, null, "a blank value is no task")
})

test("runBootCli: a wrong command line is one stderr line and exit 2, and boots nothing", async () => {
  let booted = false
  let err = ""
  const io = { stdout: { write: () => {} }, stderr: { write: (line) => { err += line } } }
  const code = await runBootCli({ argv: ["--tsak", "x"], env: {}, io, bootFn: async () => { booted = true; return {} } })
  assert.equal(code, 2)
  assert.equal(booted, false)
  assert.match(err, /^session-boot: .*\. Fix: .*\.\n$/u)
})

// ── resolveTaskQuery ─────────────────────────────────────────────────────

async function taskFixture() {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "faster-desk-flow", VALID_CARD.replace("Example task", "Faster desk PR flow"))
  await writeCard(root, "track-a", "faster-builds", VALID_CARD.replace("Example task", "Faster builds"))
  await writeCard(root, "track-b", "old-one", VALID_CARD.replace("status: processing", "status: done"))
  await writeCard(root, "track-b", "untitled", VALID_CARD.replace("title: Example task\n", ""))
  await writeCard(root, "track-d", "no-status", VALID_CARD.replace("status: processing\n", ""))
  await writeCard(root, "track-c", "crew-one", VALID_CARD, { desk: "alex" })
  return { root, cards: walkTaskCards(root) }
}

test("resolveTaskQuery: an exact slug, track/slug, title or handle resolves one open task with its card path", async () => {
  const { root, cards } = await taskFixture()
  const bySlug = resolveTaskQuery("faster-desk-flow", cards, root)
  assert.equal(bySlug.status, "resolved")
  assert.equal(bySlug.task.card, "track-a/faster-desk-flow/task.md")
  assert.equal(resolveTaskQuery("TRACK-A/faster-builds", cards, root).task.slug, "faster-builds")
  assert.equal(resolveTaskQuery("Faster desk PR flow", cards, root).task.slug, "faster-desk-flow")
  assert.equal(resolveTaskQuery(bySlug.task.handle, cards, root).task.slug, "faster-desk-flow")
  const crew = resolveTaskQuery("crew-one", cards, root)
  assert.equal(crew.task.card, "desks/alex/track-c/crew-one/task.md")
  assert.equal(crew.task.desk, "alex")
})

test("resolveTaskQuery: a unique title substring resolves and several are ambiguous; a partial slug, none, blank and finished tasks are not found", async () => {
  const { root, cards } = await taskFixture()
  assert.equal(resolveTaskQuery("desk-flow", cards, root).status, "not_found", "a partial slug never matches")
  assert.equal(resolveTaskQuery("desk pr", cards, root).task.slug, "faster-desk-flow")
  const ambiguous = resolveTaskQuery("faster", cards, root)
  assert.equal(ambiguous.status, "ambiguous")
  assert.equal(ambiguous.candidates.length, 2)
  assert.equal(resolveTaskQuery("nothing-like-this", cards, root).status, "not_found")
  assert.equal(resolveTaskQuery("  ", cards, root).status, "not_found")
  assert.equal(resolveTaskQuery("old-one", cards, root).status, "not_found")
  assert.equal(resolveTaskQuery("untitled", cards, root).task.title, null)
  assert.equal(resolveTaskQuery("no-status", cards, root).task.status, null)
})

test("resolveTaskQuery: a phrase that holds exactly one open task's slug or track/slug as a whole token resolves it; two slugs are ambiguous; a partial slug is no match", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "greenhouse-ops", "valve-firmware-flasher", VALID_CARD.replace("Example task", "Flash valves"))
  await writeCard(root, "greenhouse-ops", "watering-schedule-api", VALID_CARD.replace("Example task", "Watering API"))
  await writeCard(root, "greenhouse-ops", "old-flasher", VALID_CARD.replace("status: processing", "status: done"))
  const cards = walkTaskCards(root)
  for (const phrase of ["resume valve-firmware-flasher", "pick up greenhouse-ops/valve-firmware-flasher please", "let's continue `valve-firmware-flasher`", "VALVE-FIRMWARE-FLASHER, now.", "valve-firmware-flasher"]) {
    const found = resolveTaskQuery(phrase, cards, root)
    assert.equal(found.status, "resolved", phrase)
    assert.equal(found.task.slug, "valve-firmware-flasher", phrase)
  }
  const two = resolveTaskQuery("compare valve-firmware-flasher with watering-schedule-api", cards, root)
  assert.equal(two.status, "ambiguous")
  assert.deepEqual(two.candidates.map((candidate) => candidate.slug).sort(), ["valve-firmware-flasher", "watering-schedule-api"])
  for (const phrase of ["flasher", "resume flasher", "valve-firmware", "resume valve-firmware-flasher-v2", "my-valve-firmware-flasher", "old-flasher"]) assert.equal(resolveTaskQuery(phrase, cards, root).status, "not_found", phrase)
})

// ── repoStates, openPullRequests ─────────────────────────────────────────

test("repoStates: fetches and reports branch and dirty state for each local repo of an open task, skipping everything else", async () => {
  // A card path is resolved to an absolute path, which on Windows gains a drive letter.
  const clone = (name) => path.resolve("/clones", name)
  const calls = []
  const spawnGit = (cmd, args) => {
    calls.push(args.join(" "))
    if (args.includes("fetch")) return { status: args[1] === clone("stale") ? 1 : 0, stdout: "" }
    if (args[1] === clone("gone")) return { status: 128, stdout: "" }
    if (args[1] === clone("empty")) return { status: 0, stdout: "" }
    return { status: 0, stdout: args[1] === clone("dirty") ? "## feature...origin/feature\n M file\n" : "## main...origin/main\n" }
  }
  const open = (repos) => ({ track: "t", slug: "s", desk: null, data: { status: "processing", repos } })
  const local = (name, dir) => ({ name, local_path: dir, mode: "local" })
  const cards = [
    open([local("clean", clone("clean")), local("dirty", clone("dirty")), local("stale", clone("stale")), local("gone", clone("gone")), local("empty", clone("empty"))]),
    open([{ name: "remote-only", local_path: "", mode: "remote" }, { name: "no-path", mode: "local" }, null]),
    { track: "t", slug: "done", desk: null, data: { status: "done", repos: [local("finished", clone("clean"))] } },
    { track: "t", slug: "no-repos", desk: null, data: { status: "processing" } },
  ]
  const { states, pending } = await repoStates({ cards, spawnGit, now: () => 0, deadline: 60000 })
  assert.deepEqual(pending, [])
  assert.equal(states.find((state) => state.repo === "gone").local_path, clone("gone"))
  assert.deepEqual(states.map((state) => [state.repo, state.present, state.branch, state.dirty, state.fetched]), [
    ["clean", true, "main", false, true],
    ["dirty", true, "feature", true, true],
    ["stale", true, "main", false, false],
    ["gone", false, undefined, undefined, undefined],
    ["empty", true, null, false, true],
  ])
  assert.ok(calls.includes(`-C ${clone("clean")} fetch --quiet origin`))
})

test("repoStates: a repo past the wall-clock deadline is pending, not fetched", async () => {
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "late", local_path: "/clones/late", mode: "local" }] } }]
  const spawnGit = () => assert.fail("must not run git past the deadline")
  const { states, pending } = await repoStates({ cards, spawnGit, now: () => 100, deadline: 101 })
  assert.deepEqual(states, [])
  assert.match(pending[0], /repo state for late \(t\/s\): boot_budget_exceeded/u)
})

test("repoStates: the real git defaults read a real clone's branch and dirty state", async () => {
  const dir = await mkTempRoot("desk-boot-real-clone-")
  spawnSync("git", ["init", "-q", "-b", "main", dir])
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos: [{ name: "real", local_path: dir, mode: "local" }] } }]
  const { states } = await repoStates({ cards, now: Date.now, deadline: Date.now() + 60000 })
  assert.equal(states[0].present, true)
  assert.equal(states[0].branch, "main")
  assert.equal(states[0].fetched, false)
})

test("repoStates: real fetches run at once and leave the event loop free for the push checks beside them", { skip: process.platform === "win32" }, async () => {
  // Each origin answers a fetch after a one-second wait; run one after another on the event loop, two would take two
  // seconds and no timer could fire meanwhile.
  const repos = []
  for (const name of ["a", "b"]) {
    const origin = await mkTempRoot(`desk-boot-slow-origin-${name}-`)
    spawnSync("git", ["init", "-q", "--bare", origin])
    const dir = await mkTempRoot(`desk-boot-slow-clone-${name}-`)
    spawnSync("git", ["init", "-q", "-b", "main", dir])
    spawnSync("git", ["-C", dir, "remote", "add", "origin", origin])
    spawnSync("git", ["-C", dir, "config", "remote.origin.uploadpack", "sleep 1; git-upload-pack"])
    repos.push({ name, local_path: dir, mode: "local" })
  }
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos } }]
  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 50)
  const started = Date.now()
  const { states } = await repoStates({ cards, now: Date.now, deadline: Date.now() + 60000 })
  clearInterval(timer)
  assert.deepEqual(states.map((state) => [state.repo, state.fetched]), [["a", true], ["b", true]])
  assert.ok(ticks >= 5, `the event loop ran ${ticks} timer ticks during the fetches`)
  assert.ok(Date.now() - started < 1900, `two one-second fetches took ${Date.now() - started} ms`)
})

function searchResult(nodes, issueCount = nodes.length) {
  return { code: 0, stdout: JSON.stringify({ data: { search: { issueCount, nodes } } }), stderr: "" }
}

test("openPullRequests: one GitHub search covers every store, and only the stores' pull requests are kept", async () => {
  const calls = []
  const runner = async (args, options) => {
    calls.push({ args, options })
    return searchResult([
      { number: 7, title: "Fix it", url: "https://x/7", isDraft: true, reviewDecision: "APPROVED", repository: { nameWithOwner: "a/ok" } },
      { number: 8, url: "https://x/8", repository: { nameWithOwner: "A/Other" } },
      { number: 9, url: "https://x/9", repository: { nameWithOwner: "elsewhere/repo" } },
      {},
    ])
  }
  const { prs, pending } = await openPullRequests({ stores: ["a/ok", "a/other", "a/none"], runner })
  assert.equal(calls.length, 1, "one search, not one call per repo")
  assert.deepEqual(calls[0].args.slice(0, 2), ["api", "graphql"])
  assert.ok(calls[0].args.includes("q=is:pr is:open author:@me archived:false sort:updated-desc"))
  assert.equal(calls[0].options.timeoutMs, 8000)
  assert.deepEqual(prs, [
    { store: "a/ok", number: 7, title: "Fix it", url: "https://x/7", draft: true, review: "APPROVED" },
    { store: "A/Other", number: 8, title: "", url: "https://x/8", draft: false, review: null },
  ])
  assert.deepEqual(pending, [])
})

test("openPullRequests: no stores asks nothing; a slow, failed or unreadable search is one pending line", async () => {
  assert.deepEqual(await openPullRequests({ stores: [], runner: () => assert.fail("no call") }), { prs: [], pending: [] })
  const one = (result) => openPullRequests({ stores: ["a/ok"], runner: async () => result })
  assert.deepEqual(await one({ code: null, stdout: "", stderr: "", timedOut: true }), { prs: [], pending: ["open pull requests: timeout"] })
  assert.deepEqual(await one({ code: 1, stdout: "", stderr: "boom" }), { prs: [], pending: ["open pull requests: GitHub search failed"] })
  assert.deepEqual(await one({ code: 0, stdout: "not json", stderr: "" }), { prs: [], pending: ["open pull requests: GitHub search failed"] })
  assert.deepEqual(await one({ code: 0, stdout: "{}", stderr: "" }), { prs: [], pending: ["open pull requests: GitHub search failed"] })
})

test("openPullRequests: more open pull requests than one search returns says how many were checked", async () => {
  const { prs, pending } = await openPullRequests({ stores: ["a/ok"], runner: async () => searchResult([{ number: 1, url: "u", repository: { nameWithOwner: "a/ok" } }], 140) })
  assert.equal(prs.length, 1)
  assert.deepEqual(pending, ["open pull requests: only the 1 most recently updated of 140 were checked"])
})

// ── bootOnce: migrations, named task, instructions, budget ───────────────

function healthyBoot(root, extra = {}) {
  const { gh, jq } = okPrereqRunners()
  return bootOnce({
    env: osEnv({ DESK: root }), cwd: root, homeDir: root, gh, jq,
    syncFn: async () => ({ state: "synced" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
    ...extra,
  })
}

for (const association of ["activation", "DESK"]) {
  for (const pendingAtAssociation of [false, true]) {
    test(`launch association: boot migration detection follows ${association}, not cwd (associated pending=${pendingAtAssociation})`, async () => {
      const opened = await mkDeskWorkspace()
      const associated = await mkDeskWorkspace()
      const home = await mkTempRoot("desk-boot-association-home-")
      const fixturePlugin = await mkTempRoot("desk-boot-association-plugin-")
      const sourcePlugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../plugins/desk")
      await fs.mkdir(path.join(fixturePlugin, "migrations"))
      for (const name of ["02-tidy-desk.md"]) {
        await fs.copyFile(path.join(sourcePlugin, "migrations", name), path.join(fixturePlugin, "migrations", name))
      }
      await fs.symlink(path.join(sourcePlugin, "mcp"), path.join(fixturePlugin, "mcp"), "junction")
      for (const [root, pending] of [[opened, !pendingAtAssociation], [associated, pendingAtAssociation]]) {
        execFileSync("git", ["-C", root, "init", "-q"])
        await writeCard(root, "work", "sample", VALID_CARD)
        if (!pending) await fs.writeFile(path.join(root, "_meta", "organization.json"), '{"tidy_version":1}\n')
      }
      const coverageEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("NYC_") || key === "NODE_OPTIONS"))
      const env = osEnv({ PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR, HOME: home, XDG_STATE_HOME: path.join(home, "state"), ...coverageEnv })
      if (association === "activation") {
        const config = path.join(home, "activation.json")
        await fs.writeFile(config, JSON.stringify({ schema_version: 1, desk: { root: associated } }))
        env.DESK_ACTIVATION_CONFIG = config
      } else {
        env.DESK = associated
      }
      const before = await fs.readFile(path.join(associated, "work/sample/task.md"), "utf8")
      const result = await healthyBoot(associated, {
        env, cwd: opened, homeDir: home, pluginRoot: fixturePlugin, migrationsFn: (options) => pendingMigrations({ ...options, budgetMs: 60_000, blockLimitMs: 60_000 }),
        cardGuardFn: () => ({ state: "skipped" }), staleDeskFn: () => null, releaseAlertFn: () => null,
      })
      assert.equal(result.root.path, associated)
      assert.deepEqual(result.migrations, pendingAtAssociation ? [
        { id: "02-tidy-desk", state: "agent_work" },
      ] : [])
      assert.equal(await fs.readFile(path.join(associated, "work/sample/task.md"), "utf8"), before, "migration detection and boot do not normalize cards")
    })
  }
}

test("bootOnce: the tool-loading line names the tools the host really exposes (Copilot: desk-<name>, Claude Code: mcp__plugin_desk_desk__<name>)", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const lineFor = async (env) => (await healthyBoot(root, { env: { DESK: root, ...env } })).instructions.find((line) => /defers tools|named `desk-<name>`/u.test(line))
  const copilot = await lineFor({ COPILOT_AGENT_SESSION_ID: "s" })
  assert.match(copilot, /`desk-task_update`/u)
  assert.doesNotMatch(copilot, /ToolSearch|mcp__plugin_desk_desk__/u)
  const claude = await lineFor({ CLAUDECODE: "1" })
  assert.match(claude, /ToolSearch `select:mcp__plugin_desk_desk__task_update/u)
  assert.doesNotMatch(claude, /desk-task_update/u)
})

test("bootOnce: the other sessions in this repo are in the result when there are any, and a look that fails costs boot nothing", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const seen = []
  const found = { lines: ["Other work on this machine in this repo: 2 worktrees, 1 other running session."], worktrees: 2, sessions: 1 }
  const withOthers = await healthyBoot(root, { otherSessionsFn: (options) => { seen.push(options); return found } })
  assert.deepEqual(withOthers.other_sessions, found)
  assert.equal(typeof seen[0].cwd, "string")
  assert.equal(typeof seen[0].now, "function")
  assert.equal(typeof seen[0].home, "string")
  const failing = await healthyBoot(root, { otherSessionsFn: async () => { throw new Error("git is gone") } })
  assert.equal(failing.other_sessions, null)
  assert.equal(failing.status, "ready")
})

test("bootOnce: a healthy boot lists instructions (export line, MCP check, status block) and the covered hosts", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const result = await healthyBoot(root)
  assert.deepEqual(result.covers_hosts, ["claude", "copilot"])
  assert.ok(result.instructions.some((line) => line.includes(`Use the absolute path ${root} for the desk`) && !line.includes("export DESK=")))
  // The old ceremony is gone: no "confirm desk_status" step and no "read AGENTS.md" step (the text carries AGENTS.md itself).
  assert.ok(result.instructions.some((line) => line.startsWith("If your host defers tools") && line.includes("ToolSearch `select:") && line.includes("mcp__plugin_desk_desk__task_update")))
  assert.ok(!result.instructions.some((line) => /Confirm this session can call/u.test(line)))
  assert.ok(result.instructions.some((line) => line.startsWith("No task was named")))
  // Plain text names the printed section; the structured instructions keep the field names.
  assert.ok(result.instructions.some((line) => /from active_tasks and open_prs/u.test(line) && /call task_focus for it/u.test(line)))
  const printed = formatBootText(result)
  assert.match(printed, /No task was named: report each active task/u)
  assert.match(printed, /task_focus it first/u)
  assert.doesNotMatch(printed, /active_tasks, open_prs|repo_states/u)
  await fs.writeFile(path.join(root, "AGENTS.md"), "rules\n")
  const withAgents = await healthyBoot(root)
  assert.ok(!withAgents.instructions.some((line) => /AGENTS\.md/u.test(line)))
  assert.deepEqual(withAgents.agents_md, { path: path.join(root, "AGENTS.md"), text: "rules\n", truncated: false, bytes: 6, shownBytes: 6 })
  assert.match(result.instructions.at(-1), /hosts/u)
  assert.equal(result.task, null)
  const claude = await healthyBoot(root, { env: { DESK: root, CLAUDECODE: "1" } })
  assert.match(claude.instructions.at(-1), /looks like claude/u)
})

test("bootOnce: --task resolves the named task, hands off to session-resumption, and asks for a Host-line update only when the host differs", async () => {
  const root = await mkDeskWorkspace()
  const dir = await writeCard(root, "track-a", "open-task", VALID_CARD)
  const same = await healthyBoot(root, { taskQuery: "open-task" })
  assert.equal(same.task.status, "resolved")
  assert.equal(same.task.host_line_changed, false)
  assert.ok(same.instructions.some((line) => line.includes("desk:session-resumption") && line.includes("track-a/open-task/task.md")))
  assert.ok(!same.instructions.some((line) => line.includes("Host line")))
  await fs.writeFile(path.join(dir, "task.md"), `---\n${VALID_CARD}\n---\n\nHost: \`other-machine\` / user: \`x\`\n`)
  const changed = await healthyBoot(root, { taskQuery: "open-task" })
  assert.equal(changed.task.host_line_changed, true)
  assert.ok(changed.instructions.some((line) => line.includes("Host line names a different host")))
  await fs.writeFile(path.join(dir, "task.md"), `---\n${VALID_CARD}\n---\n\nHost: \`${changed.host.hostname}\` / user: \`x\`\n`)
  assert.equal((await healthyBoot(root, { taskQuery: "open-task" })).task.host_line_changed, false)
  const unreadable = await healthyBoot(root, { taskQuery: "open-task", walkFn: () => [{ track: "track-a", slug: "open-task", desk: null, file: path.join(dir, "missing.md"), data: { status: "processing" } }] })
  assert.equal(unreadable.task.host_line_changed, false)
})

test("bootOnce: the named task's missing local clone becomes an instruction; another task's missing clone does not", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const states = [
    { track: "track-a", slug: "open-task", repo: "acme/widgets", local_path: "~/code/widgets", present: false },
    { track: "track-a", slug: "open-task", repo: "present-one", local_path: "~/code/p", present: true },
    { track: "track-a", slug: "other-task", repo: "elsewhere", local_path: "~/code/e", present: false },
  ]
  const result = await healthyBoot(root, { taskQuery: "open-task", repoFn: () => ({ states, pending: [] }) })
  const lines = result.instructions.filter((line) => line.includes("is not at its recorded path"))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /acme\/widgets.*~\/code\/widgets.*gh repo clone/u)
})

test("bootOnce: an ambiguous or unknown --task is reported in instructions, not guessed", async () => {
  const { root } = await taskFixture()
  const ambiguous = await healthyBoot(root, { taskQuery: "faster" })
  assert.equal(ambiguous.task.status, "ambiguous")
  assert.ok(ambiguous.instructions.some((line) => line.includes("more than one open task")))
  const missing = await healthyBoot(root, { taskQuery: "zzz-none" })
  assert.equal(missing.task.status, "not_found")
  assert.ok(missing.instructions.some((line) => line.includes("matches no open task")))
})

test("bootOnce --task-only: prints the named task's push route, repos and instructions, and nothing the first boot already printed", async () => {
  const root = await mkDeskWorkspace()
  await fs.writeFile(path.join(root, "AGENTS.md"), "desk rules\n")
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  await writeCard(root, "track-a", "other-task", VALID_CARD)
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const never = (name) => async () => { throw new Error(`${name} ran`) }
  const result = await healthyBoot(root, { gh, taskQuery: "push-task", taskOnly: true, syncFn: never("sync"), prFn: never("pull-request search"), migrationsFn: never("migrations"), factoryStatusFn: () => { throw new Error("factory ran") } })
  assert.equal(result.task_only, true)
  assert.equal(result.status, "ready", result.degraded.join("|"))
  assert.equal(result.task.status, "resolved")
  assert.equal(result.agents_md, null)
  assert.equal(result.active_tasks, null)
  assert.deepEqual(result.push_accounts.map((entry) => [entry.store, entry.result]), [["acme/widgets", "account_found"]])
  assert.ok(result.instructions.some((line) => line.includes("desk:session-resumption") && line.includes("track-a/push-task/task.md")))
  assert.ok(result.instructions.some((line) => line.includes("acme/widgets")), "the push route or the remote repo is an instruction")
  const text = formatBootText(result)
  assert.match(text, /^Desk boot, named task only: ready/u)
  assert.doesNotMatch(text, /AGENTS\.md|desk rules|Active tasks|other-task/u)
  assert.match(text, /Push routes:\n- acme\/widgets: push as ari \(route direct\)\./u)
  assert.ok(text.split(/\s+/u).length < 300, text)
})

test("bootOnce --task-only: a route no account has, a missing clone, an ambiguous or unknown name and broken steps are each still said", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  const denied = await healthyBoot(root, { gh: fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: 404 } }), taskQuery: "push-task", taskOnly: true })
  assert.equal(denied.status, "degraded")
  assert.ok(denied.instructions.some((line) => line.startsWith("Do not push acme/widgets")))
  assert.match(formatBootText(denied), /Push routes:\n- acme\/widgets: no signed-in account can push/u)
  assert.ok(!formatBootText(denied).includes("Do not push acme/widgets"), "the text boot says the route once, in its section")
  const states = [{ track: "track-a", slug: "push-task", repo: "local-only", local_path: "~/code/local-only", present: false }]
  const blocked = await healthyBoot(root, { taskQuery: "push-task", taskOnly: true, repoFn: () => ({ states, pending: ["fetch: slow"] }) })
  assert.match(blocked.instructions[0], /local-only/u, "the question about the missing clone comes first")
  assert.ok(!blocked.instructions.some((line) => line.startsWith("Hand off")), "the question carries the hand-off")
  assert.ok(blocked.pending.includes("fetch: slow"))
  const cloneable = await healthyBoot(root, { taskQuery: "push-task", taskOnly: true, repoFn: () => ({ states: [{ ...states[0], repo: "acme/gears" }], pending: [] }) })
  assert.ok(cloneable.instructions.some((line) => line.includes("gh repo clone")))
  const { root: many } = await taskFixture()
  const ambiguous = await healthyBoot(many, { taskQuery: "faster", taskOnly: true })
  assert.ok(ambiguous.instructions.some((line) => line.includes("more than one open task")))
  assert.doesNotMatch(formatBootText(ambiguous), /Push routes|Active tasks/u)
  assert.doesNotMatch(formatBootText({ ...ambiguous, push_accounts: [{ store: "local/only", result: "not_a_github_repo" }] }), /Push routes/u, "a repo with no GitHub remote has no route")
  assert.deepEqual((await healthyBoot(many, { taskQuery: "zzz-none", taskOnly: true })).instructions, ["The name matches no open task: use the task list from this session's first boot and ask what to resume or start."])
  const broken = await healthyBoot(root, { taskQuery: "push-task", taskOnly: true, walkFn: () => { throw new Error("cards gone") }, repoFn: () => { throw new Error("git gone") } })
  assert.ok(broken.degraded.includes("cards: cards gone"))
  assert.ok(broken.degraded.includes("repo_states: git gone"))
  assert.equal(broken.task.status, "not_found")
})

test("bootOnce: migrations run first; a pending one that needs a restart stops boot before the desk is touched", async () => {
  const root = await mkDeskWorkspace()
  let synced = false
  const result = await healthyBoot(root, {
    migrationsFn: async () => [{ id: "01-move", state: "restart", description: "moves the desk" }],
    syncFn: async () => { synced = true; return { state: "synced" } },
  })
  assert.equal(synced, false)
  assert.equal(result.status, "degraded")
  assert.deepEqual(result.migrations, [{ id: "01-move", state: "restart" }])
  assert.match(result.instructions[0], /01-move is pending/u)
  assert.ok(result.degraded.some((line) => line.includes("needs a restart")))
  const cannotRun = await healthyBoot(root, { migrationsFn: async () => [{ id: "03-x", state: "run", reason: "its Migrate failed" }] })
  assert.ok(cannotRun.degraded.some((line) => line.includes("its Migrate failed")))
})

test("bootOnce: a migration stop with no runnable runner on disk first adds a legacy copy's migrations, and says when it cannot", async () => {
  const root = await mkDeskWorkspace()
  const pluginRoot = await mkTempRoot("boot-runner-")
  await fs.mkdir(path.join(pluginRoot, "mcp", "scripts"), { recursive: true })
  await fs.mkdir(path.join(pluginRoot, "migrations"), { recursive: true })
  await fs.writeFile(path.join(pluginRoot, "mcp", "scripts", "migrations.js"), "")
  await fs.writeFile(path.join(pluginRoot, "migrations", "01-move.md"), "")
  const env = osEnv({ DESK: root, XDG_CACHE_HOME: await mkTempRoot("boot-cache-") })
  let asked = 0
  const healCopiesFn = async () => { asked += 1; return { state: "healed", version: "3.2.735" } }
  const migrationsFn = async () => [{ id: "01-move", state: "restart", description: "moves the desk" }]
  await healthyBoot(root, { env, migrationsFn, healCopiesFn, pluginRoot })
  assert.equal(asked, 0, "a runner that can run it needs no download")
  const bare = await mkTempRoot("boot-no-runner-")
  const healed = await healthyBoot(root, { env, migrationsFn, healCopiesFn, pluginRoot: bare })
  assert.equal(asked, 1, "without one it heals first, with the booting root being the copy itself or not")
  assert.equal(healed.status, "degraded")
  const failed = await healthyBoot(root, { env, migrationsFn, healCopiesFn: async () => ({ state: "failed", version: "3.2.735", reason: "the download failed (offline)" }), pluginRoot: bare })
  assert.ok(failed.instructions.some((line) => /could not add the migration runner to its 3\.2\.735 release copy \(the download failed \(offline\)\).*stays pending/u.test(line)))
  const before = await healthyBoot(root, { env, healCopiesFn: async () => ({ state: "failed", version: "3.2.735", reason: "offline" }), pluginRoot: bare })
  assert.ok(before.pending.some((line) => /3\.2\.735 release copy has no migrations and Desk could not add them \(offline\)/u.test(line)), "a boot served from the copy says so when no migration could be checked")
  const behind = await healthyBoot(root, { env, healCopiesFn: async () => ({ state: "superseded", version: "3.2.735", latest: "3.2.736" }), pluginRoot: bare })
  assert.ok(behind.pending.some((line) => /3\.2\.735 release copy has no migrations and 3\.2\.736 is newer; they are checked once/u.test(line)), "migrations not checked stay visibly pending")
  const thrown = await healthyBoot(root, { env, migrationsFn, healCopiesFn: async () => { throw new Error("boom") }, pluginRoot: bare })
  assert.equal(thrown.status, "degraded", "a heal that throws changes nothing")
})

test("bootOnce: agent-work, unchecked and ran migrations become instructions while boot continues", async () => {
  const root = await mkDeskWorkspace()
  const result = await healthyBoot(root, {
    migrationsFn: async () => [
      { id: "02-tidy", state: "agent_work" },
      { id: "04-slow", state: "unchecked" },
      { id: "05-done", state: "ran", report: "moved it", announce: "Tell them." },
    ],
  })
  assert.equal(result.status, "ready")
  assert.ok(result.pending.includes("migration 04-slow: not checked in time"))
  assert.ok(result.instructions.some((line) => line.startsWith("02-tidy is pending")))
  assert.ok(result.instructions.some((line) => line.startsWith("05-done ran at startup")))
})

test("bootOnce: a session-only migration stays pending without a disappearing command", async () => {
  const root = await mkDeskWorkspace()
  const home = await mkTempRoot("boot-session-runner-")
  const pluginRoot = path.join(home, ".local", "agency", "plugins", "sessions", "agency-plugin-fixture.p123", "root-3", "desk")
  await fs.mkdir(path.join(pluginRoot, "mcp", "scripts"), { recursive: true })
  await fs.mkdir(path.join(pluginRoot, "migrations"))
  await fs.writeFile(path.join(pluginRoot, "mcp", "scripts", "migrations.js"), "")
  await fs.writeFile(path.join(pluginRoot, "migrations", "02-tidy-desk.md"), "")
  const env = osEnv({ HOME: home, DESK: root, XDG_CACHE_HOME: path.join(home, "cache") })
  const instruction = "02-tidy-desk remains pending: no lasting plugin copy with the same migration is available, and the session folder may disappear before the command runs. Update the Desk plugin in this host, then start a new session to check it again."
  for (const state of ["unchecked", "agent_work", "restart", "run"]) {
    const result = await healthyBoot(root, {
      env, pluginRoot, healCopiesFn: async () => ({ state: "none" }),
      migrationsFn: async () => [{ id: "02-tidy-desk", state, reason: "not finished" }],
    })
    assert.ok(result.instructions.includes(instruction), state)
    assert.deepEqual(result.migrations, [{ id: "02-tidy-desk", state }])
  }
})

test("bootOnce: a migration bash could not check degrades boot and is named, so it never reads as ready", async () => {
  const root = await mkDeskWorkspace()
  const result = await healthyBoot(root, { platform: "win32", migrationsFn: async () => [{ id: "09-x", state: "bash_unavailable" }] })
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.includes("migration 09-x: not checked, bash could not run (on Windows, install Git for Windows)"))
  const elsewhere = await healthyBoot(root, { platform: "linux", migrationsFn: async () => [{ id: "09-x", state: "bash_unavailable" }] })
  assert.ok(elsewhere.degraded.includes("migration 09-x: not checked, bash could not run (install bash)"))
  assert.ok(elsewhere.instructions.every((line) => !/Git for Windows/u.test(line)))
  assert.ok(result.instructions.some((line) => /Git for Windows/u.test(line)))
  const stopped = await healthyBoot(root, { platform: "linux", migrationsFn: async () => [{ id: "09-x", state: "bash_unavailable" }, { id: "09-y", state: "run", reason: "r" }] })
  assert.ok(stopped.instructions.some((line) => line.startsWith("09-x") && line.includes("(install bash)")))
  assert.deepEqual(result.migrations, [{ id: "09-x", state: "bash_unavailable" }])
  assert.ok(result.instructions.some((line) => line.startsWith("09-x could not be checked at startup")))
})

test("bootOnce: a deleted session folder keeps the desk it is bound to and is named, with no advice to install bash", async () => {
  const root = await mkDeskWorkspace()
  const folder = path.join(root, "deleted-project")
  const result = await healthyBoot(root, { cwd: folder, migrationsFn: async (options) => [{ id: "09-x", state: "folder_unusable", reason: `the folder this session started in is missing (${options.cwd})` }] })
  assert.equal(result.root.path, root)
  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.includes(`migration 09-x: not checked, the folder this session started in is missing (${folder})`), result.degraded.join("\n"))
  assert.ok(result.instructions.some((line) => line.startsWith("09-x could not be checked at startup because the folder this session started in is missing")))
  assert.ok([...result.degraded, ...result.instructions].every((line) => !/install bash/u.test(line)))
})

test("bootOnce: a migration check that throws degrades only itself", async () => {
  const root = await mkDeskWorkspace()
  const result = await healthyBoot(root, { migrationsFn: async () => { throw new Error("registry down") } })
  assert.ok(result.degraded.includes("migrations: registry down"))
  assert.equal(result.active_tasks.task_count, 0)
})

test("bootOnce: setup_required and a missing bound desk each come back with their own instruction", async () => {
  const emptyHome = await mkTempRoot("desk-boot-instr-home-")
  const setup = await bootOnce({ env: {}, cwd: emptyHome, homeDir: emptyHome })
  assert.equal(setup.status, "setup_required")
  assert.match(setup.instructions[0], /first run, not an outage/u)
  const missing = await bootOnce({ env: { DESK: path.join(emptyHome, "gone") }, cwd: emptyHome, homeDir: emptyHome })
  assert.equal(missing.status, "degraded")
  assert.match(missing.instructions[0], /Never use a different desk to work around this/u)
})

test("bootOnce: prereq, sync, card and push-account problems each become one plain instruction", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "bad-card", "title: broken")
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: 404 } })
  const ghAuth = fixedRunner({ "auth status": { code: null, stdout: "", stderr: "", timedOut: true } })
  const jq = fixedRunner({ "--version": { code: null, stdout: "", stderr: "", spawnError: "ENOENT" } })
  const result = await bootOnce({
    env: { DESK: root }, cwd: root, homeDir: root, gh, ghAuth, jq, taskQuery: "push-task",
    syncFn: async () => ({ state: "unresolved" }),
    factoryStatusFn: () => ({ store: null, source: "no_remote", consent: "held", stores: [], warnings: [] }),
  })
  const text = result.instructions.join("\n")
  assert.match(text, /Prerequisite unavailable: Install jq/u)
  assert.match(text, /Continue independent authorized work/u)
  assert.doesNotMatch(text, /never fall back to local-only/u)
  assert.doesNotMatch(text, /auth_timeout/u)
  assert.match(text, /Verify desk sync with direct Git/u)
  assert.match(text, /Fix the frontmatter of track-a\/bad-card\/task\.md/u)
  assert.match(text, /Do not push acme\/widgets/u)
})

const UNDECIDED = () => ({ store: "ourostack/factory-intake", source: "x", consent: "undecided", stores: [], warnings: [] })

test("isNoninteractive: headless Claude Code, an unattended session and CI runners are noninteractive; everything else is not", () => {
  assert.equal(isNoninteractive({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), true)
  assert.equal(isNoninteractive({ CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "0" }), true)
  assert.equal(isNoninteractive({ CI: "true" }), true)
  assert.equal(isNoninteractive({ GITHUB_ACTIONS: "1" }), true)
  assert.equal(isNoninteractive({ CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" }), false)
  assert.equal(isNoninteractive({ CI: "false" }), false)
  assert.equal(isNoninteractive({}), false)
})

test("bootOnce: the text boot folds the rules into short closing wording, drops the host list, and keeps the tool hint", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "open-task", VALID_CARD)
  const result = await healthyBoot(root, { env: { DESK: root, COPILOT_AGENT_SESSION_ID: "s" } })
  const plain = result.text_instructions
  assert.ok(plain.length < result.instructions.length, "fewer instructions in the text boot")
  assert.match(plain[0], new RegExp(`^Use ${root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} as \`\\$DESK\` in every command and tool call`, "u"))
  assert.ok(plain.some((line) => /`desk-<name>`/u.test(line)), "the host's tool naming stays")
  assert.ok(!plain.some((line) => /hosts/u.test(line)))
  assert.match(plain.at(-1), /^Missing: say so and stop; never recreate, clone or fetch it\. Report real status\. Durable work .*desk folder; host session files\/ is scratch, overriding its artifacts rule\.$/u)
})

test("bootOnce: a sync that outlives the budget is pending, not a hang", async () => {
  const root = await mkDeskWorkspace()
  const result = await healthyBoot(root, { budgetMs: 30, syncBudgetMs: 30, syncFn: () => new Promise(() => {}) })
  assert.ok(result.pending.includes("sync: boot_budget_exceeded"))
  assert.equal(result.sync, null)
})

test("bootOnce: a repo-state or open-PR step that throws degrades only itself; found PRs and repo states reach the result", async () => {
  const root = await mkDeskWorkspace()
  // Repo state is read only for a named task, and the pull-request search runs only when an open task names a GitHub repo.
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
  const broken = await healthyBoot(root, { taskQuery: "push-task", repoFn: () => { throw new Error("git gone") }, prFn: async () => { throw new Error("gh gone") } })
  assert.ok(broken.degraded.includes("repo_states: git gone"))
  assert.ok(broken.degraded.includes("open_prs: gh gone"))
  const found = await healthyBoot(root, {
    taskQuery: "push-task",
    repoFn: () => ({ states: [{ repo: "r", branch: "main" }], pending: ["late"] }),
    prFn: async () => ({ prs: [{ number: 1 }], pending: ["also late"] }),
  })
  assert.deepEqual(found.repo_states, [{ repo: "r", branch: "main" }])
  assert.deepEqual(found.open_prs, [{ number: 1 }])
  assert.ok(found.pending.includes("late") && found.pending.includes("also late"))
  let asked = false
  const unnamed = await healthyBoot(root, { repoFn: () => { asked = true; return { states: [], pending: [] } }, prFn: async () => ({ prs: [], pending: [] }) })
  assert.equal(asked, false, "a boot that names no task reads no repo state")
  assert.deepEqual(unnamed.repo_states, [])
})

test("bootOnce: open-PR lookup is asked only for the GitHub repos open tasks name", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "push-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote\n  - name: not-github\n    local_path: \"\"\n    mode: remote"))
  let asked = null
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  await healthyBoot(root, { gh, prFn: async ({ stores }) => { asked = stores; return { prs: [], pending: [] } } })
  assert.deepEqual(asked, ["acme/widgets"])
})

// ---------------------------------------------------------------------------
// scripts/session-boot.js — the one-line CLI entry point itself, run for
// real as a subprocess (the same pattern scripts/session-sync.js's own test
// uses). Pointed at an empty HOME with every root-naming env var cleared, it
// settles into "setup_required" immediately — bootOnce's own early return
// means no gh, jq, sync or network call ever fires — so this is a fast,
// side-effect-free way to exercise the actual shipped file's own single
// statement.
// ---------------------------------------------------------------------------

test("scripts/session-boot.js runs the command line for real, as a subprocess", async () => {
  const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/session-boot.js", import.meta.url))
  const emptyHome = await mkTempRoot("desk-boot-script-home-")
  const stdout = execFileSync(process.execPath, [SCRIPT, "--json"], {
    encoding: "utf8",
    cwd: emptyHome,
    env: {
      ...process.env,
      HOME: emptyHome,
      DESK: "",
      CLAUDE_PROJECT_DIR: "",
      DESK_ACTIVATION_CONFIG: "",
      CLAUDE_PLUGIN_DATA: "",
    },
  })
  const result = JSON.parse(stdout)
  assert.equal(result.boot_complete, true)
  assert.equal(result.status, "setup_required")
})

test("a relative local_path resolves against the desk root in repoStates and resolvePushAccounts, after ~ expansion", async () => {
  const deskRoot = await mkTempRoot("desk-boot-rel-root-")
  const seen = []
  const spawnGit = (cmd, args) => {
    seen.push(args[1])
    return { status: 0, stdout: args.includes("config") ? "https://github.com/acme/widgets.git\n" : "## main...origin/main\n" }
  }
  const repos = [{ name: "w", local_path: "clones/w", mode: "local" }, { name: "h", local_path: "~/h", mode: "local" }]
  const cards = [{ track: "t", slug: "s", desk: null, data: { status: "processing", repos } }]
  await repoStates({ cards, root: deskRoot, spawnGit, homeDir: "/home/x", now: () => 0, deadline: 60000 })
  assert.deepEqual([...new Set(seen)], [path.join(deskRoot, "clones/w"), path.resolve(deskRoot, "/home/x/h")])
  seen.length = 0
  const runner = async () => ({ code: 1, stdout: "", stderr: "" })
  await resolvePushAccounts({ root: deskRoot, cards, runner, spawnGit, homeDir: "/home/x" })
  assert.deepEqual([...new Set(seen)], [path.join(deskRoot, "clones/w"), path.resolve(deskRoot, "/home/x/h")])
})

const DELIVERED_CARD = (title, deliveredAt) => [
  "schema_version: 1", `title: ${title}`, "status: done", "created: '2026-01-01T00:00:00Z'", "updated: '2026-01-02T00:00:00Z'", "track: example-track", "repos: []",
  "signoff:", "  state: delivered_unsigned", "  at: null", "  verified: null", "  reason: null",
  "flow:", "  since: created", "  rev: 1", "  reached: done", `  delivered_at: '${deliveredAt}'`, "  deliveries: 1",
  "evidence:", "  kind: pr", "  ref: https://example.test/pr/7", `  recorded_at: '${deliveredAt}'`,
].join("\n")

test("bootOnce: delivered tasks that await sign-off are listed, the one instruction follows the work, and the counts reach status.json", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "shipped", DELIVERED_CARD("Shipped thing", new Date(Date.now() - 9 * 86_400_000).toISOString()))
  await writeCard(root, "track-a", "legacy", VALID_CARD.replace("status: processing", "status: done"))
  const result = await healthyBoot(root, { taskQuery: "shipped" })
  assert.equal(result.unsigned_deliveries.count, 1)
  assert.equal(result.unsigned_deliveries.not_recorded, 1)
  assert.equal(result.unsigned_deliveries.tasks[0].title, "Shipped thing")
  const line = result.instructions.find((entry) => /await sign-off|awaits sign-off/u.test(entry))
  assert.match(line, /^1 delivered task awaits sign-off, the oldest for 9 days\. Finish what the operator asked first\./u)
  assert.ok(result.instructions.indexOf(line) > result.instructions.findIndex((entry) => entry.includes("desk:session-resumption")), "the sign-off instruction never comes before the named task")
  const printed = formatBootText(result)
  assert.match(printed, /Delivered, awaiting sign-off:\n- track-a\/shipped, 9 days, pr https:\/\/example\.test\/pr\/7, overdue\n/u)
  const { readStatus } = await import("../../../../../plugins/desk/mcp/src/factory/outbox.js")
  const { signoff } = await readStatus(osEnv({ DESK: root }))
  assert.deepEqual(signoff.unsigned, { state: "measured", value: 1 })
  assert.deepEqual(signoff.overdue, { state: "measured", value: 1 })
  assert.deepEqual(signoff.not_recorded, { state: "measured", value: 1 })
  assert.equal(JSON.stringify(signoff).includes("shipped"), false)
})

test("bootOnce: the boot says nothing about the factory or the improvement cards, whatever the factory's state", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "shipped", DELIVERED_CARD("Shipped thing", new Date(Date.now() - 86_400_000).toISOString()))
  const result = await healthyBoot(root, { factoryStatusFn: UNDECIDED, improvementFn: async () => ({ status: "ok", open: 3 }) })
  const all = [...result.instructions, ...result.text_instructions, formatBootText(result)].join("\n")
  assert.doesNotMatch(all, /factory|improvement card/iu)
  assert.ok(!("factory" in result))
  assert.ok(result.text_instructions.some((line) => /awaits sign-off/u.test(line)), "the sign-off line stays")
})

test("bootOnce: a noninteractive session lists the tasks but is given no sign-off instruction; a desk with nothing unsigned has no section", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "shipped", DELIVERED_CARD("Shipped thing", new Date(Date.now() - 86_400_000).toISOString()))
  const quiet = await healthyBoot(root, { env: { DESK: root, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } })
  assert.equal(quiet.unsigned_deliveries.count, 1)
  assert.ok(!quiet.instructions.some((entry) => /sign-off/u.test(entry)))
  const empty = await mkDeskWorkspace()
  const none = await healthyBoot(empty)
  assert.equal(none.unsigned_deliveries.count, 0)
  assert.ok(!none.instructions.some((entry) => /sign-off/u.test(entry)))
  assert.doesNotMatch(formatBootText(none), /awaiting sign-off/u)
})

test("bootOnce: a failed sign-off scan degrades nothing and shows no section", async () => {
  const root = await mkDeskWorkspace()
  const result = await healthyBoot(root, { unsignedFn: () => { throw new Error("no") } })
  assert.equal(result.unsigned_deliveries, null)
  assert.doesNotMatch(formatBootText(result), /awaiting sign-off/u)
})

test("bootOnce: a card that cannot be read is counted in the boot result, shown in the text, and makes the status figures lower bounds", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "shipped", DELIVERED_CARD("Shipped thing", new Date(Date.now() - 86_400_000).toISOString()))
  await fs.mkdir(path.join(root, "track-a", "broken"), { recursive: true })
  await fs.writeFile(path.join(root, "track-a", "broken", "task.md"), "no frontmatter here\n")
  const result = await healthyBoot(root)
  assert.equal(result.unsigned_deliveries.unreadable, 1)
  assert.match(formatBootText(result), /1 task card could not be read, so this list may be short\./u)
  const { readStatus } = await import("../../../../../plugins/desk/mcp/src/factory/outbox.js")
  const { signoff } = await readStatus(osEnv({ DESK: root }))
  assert.deepEqual(signoff.unsigned, { state: "partial", value: 1, reason: "cards_unreadable" })
  assert.equal(JSON.stringify(signoff).includes("broken"), false)
})

test("bootOnce: a sync that changes the named task's repos checks the new repos' push routes; PRs of repos no open task names after the sync are dropped", async () => {
  const root = await mkDeskWorkspace()
  const repo = (name) => VALID_CARD.replace("repos: []", `repos:\n  - name: ${name}\n    local_path: ""\n    mode: remote`)
  await writeCard(root, "track-a", "push-task", repo("acme/widgets"))
  const asked = []
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const counting = async (args, options) => {
    if (args[0] === "api" && args[1] !== "graphql") asked.push(args.join(" "))
    return gh(args, options)
  }
  const result = await healthyBoot(root, {
    gh: counting,
    taskQuery: "push-task",
    // The pull rewrote the card: the task now names acme/gadgets instead.
    syncFn: async () => {
      await writeCard(root, "track-a", "push-task", repo("acme/gadgets"))
      return { state: "synced" }
    },
    prFn: async ({ stores }) => ({ prs: stores.map((store) => ({ store, number: 1 })), pending: [] }),
  })
  assert.deepEqual(result.push_accounts.map((entry) => entry.store), ["acme/gadgets"])
  assert.ok(asked.some((call) => call.includes("acme/gadgets")), asked.join("|"))
  assert.deepEqual(result.open_prs, [], "the search ran for acme/widgets, which no open task names after the sync")
})

test("bootOnce: the pull-request search covers open tasks' GitHub repos, remote or a local clone's origin, and skips the rest", async () => {
  const root = await mkDeskWorkspace()
  const clone = await mkTempRoot("desk-boot-local-clone-")
  spawnSync("git", ["init", "-q", clone])
  spawnSync("git", ["-C", clone, "remote", "add", "origin", "https://github.com/acme/local.git"])
  const repos = (lines) => VALID_CARD.replace("repos: []", `repos:\n${lines}`)
  await writeCard(root, "track-a", "mixed", repos([
    "  - name: acme/remote\n    local_path: \"\"\n    mode: remote",
    `  - name: local\n    local_path: ${clone}\n    mode: local`,
    "  - name: missing\n    local_path: /no/such/clone\n    mode: local",
    "  - name: not-a-slug\n    local_path: \"\"\n    mode: remote",
    "  - just-a-string",
  ].join("\n")))
  await writeCard(root, "track-a", "finished", repos("  - name: acme/done\n    local_path: \"\"\n    mode: remote").replace("status: processing", "status: done"))
  await writeCard(root, "track-a", "no-repos", VALID_CARD.replace("repos: []\n", "").replace("\nrepos: []", ""))
  let asked = null
  const result = await healthyBoot(root, { taskQuery: "no-repos", prFn: async ({ stores }) => { asked = stores; return { prs: [], pending: [] } } })
  assert.deepEqual(asked.sort(), ["acme/local", "acme/remote"])
  assert.equal(result.task.status, "resolved")
  assert.deepEqual(result.push_accounts, [])
})

test("bootOnce: a named task the sync brings in gets its push routes checked after the sync", async () => {
  const root = await mkDeskWorkspace()
  const gh = fakeGhRunner({ accounts: [{ login: "ari", active: true }], repos: { ari: PUBLIC_PUSH } })
  const result = await healthyBoot(root, {
    gh,
    taskQuery: "pulled-task",
    syncFn: async () => {
      await writeCard(root, "track-a", "pulled-task", VALID_CARD.replace("repos: []", "repos:\n  - name: acme/widgets\n    local_path: \"\"\n    mode: remote"))
      return { state: "synced" }
    },
  })
  assert.equal(result.task.status, "resolved")
  assert.deepEqual(result.push_accounts.map((entry) => [entry.store, entry.result]), [["acme/widgets", "account_found"]])
})

// ── Committed-baseline classification & cross-member guard (#2464) ───────

function gitIn(dir, args) {
  const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`)
  return res.stdout.trim()
}

async function mkGitDesk({ withOrigin = true, crewMembers = null } = {}) {
  const root = await mkDeskWorkspace()
  gitIn(root, ["init", "-q", "-b", "main"])
  gitIn(root, ["config", "user.name", "Test User"])
  gitIn(root, ["config", "user.email", "test@example.invalid"])
  if (crewMembers !== null) {
    await fs.writeFile(path.join(root, "_meta", "crew.json"), JSON.stringify({ schema_version: 1, name: "team" }))
    const rows = crewMembers.map(({ alias, identity }) => `| ${alias} | ${identity} | desks/${alias} |`).join("\n")
    await fs.writeFile(path.join(root, "_meta", "desks.md"), `| alias | identity | path |\n| --- | --- | --- |\n${rows}\n`)
  }
  await fs.writeFile(path.join(root, "_meta", ".gitkeep"), "")
  gitIn(root, ["add", "."])
  gitIn(root, ["commit", "-q", "-m", "init"])
  let origin = null
  if (withOrigin) {
    origin = await mkTempRoot("desk-boot-origin-")
    gitIn(origin, ["init", "--bare", "-q", "-b", "main"])
    gitIn(root, ["remote", "add", "origin", origin])
    gitIn(root, ["push", "-q", "-u", "origin", "main"])
  }
  return { root, origin }
}

test("bootOnce (#2464): uncommitted repeated-key edit on another member's card reports cached origin/main baseline, mtime, local parse failure, and suppresses cross-member repair", async () => {
  const { root } = await mkGitDesk({
    withOrigin: true,
    crewMembers: [
      { alias: "ari", identity: "ari" },
      { alias: "juan", identity: "juan" },
    ],
  })
  const cardDir = await writeCard(root, "tex-lt-review", "leadership-update-deck", VALID_CARD, { desk: "juan" })
  const cardFile = path.join(cardDir, "task.md")
  gitIn(root, ["add", "."])
  gitIn(root, ["commit", "-q", "-m", "add valid card"])
  gitIn(root, ["push", "-q", "origin", "main"])
  const committedSha = gitIn(root, ["rev-parse", "origin/main"])

  // Corrupt only the working-tree copy (uncommitted), preserving a deterministic mtime.
  const repeatedCreated = Array.from({ length: 28 }, () => "created: '2026-11-30T16:45:41Z'").join("\n")
  const dirtyText = `---\n${VALID_CARD.replace("status: processing", "status: done")}\n${repeatedCreated}\nreturns:\n  - '2026-12-01T00:00:00Z | validating -> processing | agent_error'\nreturns:\n  - '2026-12-01T00:00:00Z | validating -> processing | agent_error'\n---\n\nBody.\n`
  await fs.writeFile(cardFile, dirtyText)
  const expectedMtime = new Date("2026-12-05T19:36:00.000Z")
  await fs.utimes(cardFile, expectedMtime, expectedMtime)

  const result = await healthyBoot(root, {
    memberFn: async () => ({ crew: true, person: "ari", source: "crew-roster", identity: "ari", problem: null }),
  })

  assert.equal(result.status, "degraded")
  assert.ok(result.degraded.includes("1 task card with local uncommitted frontmatter divergence"), JSON.stringify(result.degraded))
  assert.ok(result.degraded.every((line) => !line.includes("corrupted frontmatter")), "must not label a valid committed card as corrupted frontmatter")

  assert.equal(result.card_validation.length, 1)
  const [entry] = result.card_validation
  assert.equal(entry.path, "desks/juan/tex-lt-review/leadership-update-deck/task.md")
  assert.equal(entry.classification, "local_divergence")
  assert.equal(entry.foreign, true)
  assert.equal(entry.owner, "juan")
  assert.equal(entry.mtime, expectedMtime.toISOString())
  assert.deepEqual(entry.baseline, { state: "valid", ref: "origin/main", commit: committedSha, cached: true })
  assert.match(entry.problems[0], /frontmatter repeats a key/u)

  const line = result.instructions.find((text) => text.includes("desks/juan/tex-lt-review/leadership-update-deck/task.md"))
  assert.ok(line, "instruction names the relative card path")
  assert.match(line, /^Leave desks\/juan\/tex-lt-review\/leadership-update-deck\/task\.md/u)
  assert.match(line, new RegExp(`cached remote-tracking ref origin/main \\(${committedSha.slice(0, 9)}\\) validates cleanly`, "u"))
  assert.match(line, /local mtime 2026-12-05T19:36:00\.000Z/u)
  assert.match(line, /frontmatter repeats a key/u)
  assert.match(line, /Do not edit or reset another member's desk/u)
  assert.doesNotMatch(line, /^Fix the frontmatter/u)
  assert.equal(await fs.readFile(cardFile, "utf8"), dirtyText, "working-tree edits stay untouched")

  const text = formatBootText(result)
  assert.match(text, /1 task card with local uncommitted frontmatter divergence/u)
  assert.match(text, /Leave desks\/juan\/tex-lt-review\/leadership-update-deck\/task\.md/u)
})

test("bootOnce (#2464): own card with local uncommitted divergence names local HEAD fallback when no remote exists, and pluralizes multiple divergences", async () => {
  const { root } = await mkGitDesk({ withOrigin: false })
  const dirOne = await writeCard(root, "track-a", "card-one", VALID_CARD)
  const dirTwo = await writeCard(root, "track-a", "card-two", VALID_CARD)
  gitIn(root, ["add", "."])
  gitIn(root, ["commit", "-q", "-m", "commit valid cards"])
  const headSha = gitIn(root, ["rev-parse", "HEAD"])

  await fs.writeFile(path.join(dirOne, "task.md"), `---\n${VALID_CARD}\ncreated: '2026-01-01T00:00:00Z'\n---\n\nBody.\n`)
  await fs.writeFile(path.join(dirTwo, "task.md"), "---\ntitle: Broken\nstatus: bogus\n---\n\nBody.\n")

  const result = await healthyBoot(root)
  assert.ok(result.degraded.includes("2 task cards with local uncommitted frontmatter divergence"), JSON.stringify(result.degraded))
  assert.equal(result.card_validation.length, 2)
  for (const entry of result.card_validation) {
    assert.equal(entry.classification, "local_divergence")
    assert.equal(entry.foreign, undefined)
    assert.deepEqual(entry.baseline, { state: "valid", ref: "HEAD", commit: headSha, cached: false })
  }
  const lineOne = result.instructions.find((text) => text.includes("track-a/card-one/task.md"))
  assert.match(lineOne, new RegExp(`^Uncommitted local divergence in track-a/card-one/task\\.md.*HEAD \\(${headSha.slice(0, 9)}\\) validates cleanly`, "u"))
  assert.doesNotMatch(lineOne, /cached remote-tracking ref/u)
  assert.match(lineOne, /Inspect the local diff before changing or discarding uncommitted edits/u)
})

test("bootOnce (#2464): committed malformed cards are still reported as corrupted, suppressing repair only for other members", async () => {
  const { root } = await mkGitDesk({
    withOrigin: true,
    crewMembers: [
      { alias: "ari", identity: "ari" },
      { alias: "juan", identity: "juan" },
    ],
  })
  // Own card committed with repeated key (throws in parseFrontmatter); peer card committed with invalid status.
  await writeCard(root, "track-a", "own-bad", `${VALID_CARD}\ncreated: '2026-01-01T00:00:00Z'`, { desk: "ari" })
  await writeCard(root, "track-a", "peer-bad", VALID_CARD.replace("status: processing", "status: bogus"), { desk: "juan" })
  gitIn(root, ["add", "."])
  gitIn(root, ["commit", "-q", "-m", "commit malformed cards"])
  gitIn(root, ["push", "-q", "origin", "main"])
  const sha = gitIn(root, ["rev-parse", "origin/main"])

  const result = await healthyBoot(root, {
    memberFn: async () => ({ crew: true, person: "ari", source: "crew-roster", identity: "ari", problem: null }),
  })

  assert.ok(result.degraded.includes("2 task cards with corrupted frontmatter"), JSON.stringify(result.degraded))
  const ownEntry = result.card_validation.find((e) => e.slug === "own-bad")
  const peerEntry = result.card_validation.find((e) => e.slug === "peer-bad")
  assert.equal(ownEntry.classification, "committed_corrupt")
  assert.deepEqual(ownEntry.baseline, { state: "corrupt", ref: "origin/main", commit: sha, cached: true })
  assert.equal(peerEntry.classification, "committed_corrupt")
  assert.equal(peerEntry.foreign, true)

  const ownLine = result.instructions.find((text) => text.includes("desks/ari/track-a/own-bad/task.md"))
  assert.match(ownLine, new RegExp(`^Fix the frontmatter of desks/ari/track-a/own-bad/task\\.md.*committed copy at cached remote-tracking ref origin/main \\(${sha.slice(0, 9)}\\) is also malformed`, "u"))
  const peerLine = result.instructions.find((text) => text.includes("desks/juan/track-a/peer-bad/task.md"))
  assert.match(peerLine, /^Leave desks\/juan\/track-a\/peer-bad\/task\.md .* owned by juan.*is also malformed.*Do not edit or reset another member's desk/u)
})

test("bootOnce (#2464): checks local HEAD when HEAD diverges from cached origin/main (distinguishing local committed corruption from uncommitted divergence)", async () => {
  const { root } = await mkGitDesk({ withOrigin: true })
  const dirOne = await writeCard(root, "track-a", "head-corrupt", VALID_CARD)
  const dirTwo = await writeCard(root, "track-a", "head-valid-wt-dirty", VALID_CARD)
  gitIn(root, ["add", "."])
  gitIn(root, ["commit", "-q", "-m", "valid baseline"])
  gitIn(root, ["push", "-q", "origin", "main"])
  const originSha = gitIn(root, ["rev-parse", "origin/main"])

  // Advance local HEAD with a committed malformed card-one and a clean edit on card-two.
  await fs.writeFile(path.join(dirOne, "task.md"), "---\ntitle: Bad\nstatus: bogus\n---\n\nBody.\n")
  await fs.writeFile(path.join(dirTwo, "task.md"), `---\n${VALID_CARD.replace("Example task", "Updated title")}\n---\n\nBody.\n`)
  gitIn(root, ["add", "."])
  gitIn(root, ["commit", "-q", "-m", "local unpushed commit"])
  const headSha = gitIn(root, ["rev-parse", "HEAD"])

  // Corrupt card-two only in the working tree.
  await fs.writeFile(path.join(dirTwo, "task.md"), "---\ntitle: Dirty\nstatus: bogus\n---\n\nBody.\n")

  const result = await healthyBoot(root)
  const headCorrupt = result.card_validation.find((e) => e.slug === "head-corrupt")
  const wtDirty = result.card_validation.find((e) => e.slug === "head-valid-wt-dirty")
  assert.equal(headCorrupt.classification, "committed_corrupt")
  assert.deepEqual(headCorrupt.baseline.head, { state: "corrupt", commit: headSha })
  assert.equal(wtDirty.classification, "local_divergence")
  assert.deepEqual(wtDirty.baseline.head, { state: "valid", commit: headSha })

  const corruptLine = result.instructions.find((text) => text.includes("track-a/head-corrupt/task.md"))
  assert.match(corruptLine, new RegExp(`committed copy at HEAD \\(${headSha.slice(0, 9)}\\) is malformed \\(cached remote-tracking ref origin/main \\(${originSha.slice(0, 9)}\\) validates cleanly\\)`, "u"))
})

test("bootOnce (#2464): missing and unreadable baselines remain explicit and are never assumed healthy; read-only crew sessions leave cards untouched", async () => {
  // 1. Missing from committed baseline (untracked new card in a Git repo).
  const { root } = await mkGitDesk({ withOrigin: true })
  await writeCard(root, "track-a", "untracked-bad", "---\ntitle: Missing\nstatus: bogus\n---\n\nBody.\n")
  // Write cleanly with proper fence via writeCard (remove extra ---).
  await writeCard(root, "track-a", "untracked-bad", "title: Missing\nstatus: bogus")
  const missingResult = await healthyBoot(root)
  assert.equal(missingResult.card_validation[0].classification, "baseline_missing")
  assert.equal(missingResult.card_validation[0].baseline.state, "missing")
  assert.ok(missingResult.degraded.includes("1 task card with corrupted frontmatter"))
  assert.match(missingResult.instructions.find((l) => l.includes("untracked-bad")), /not present at cached remote-tracking ref origin\/main/u)

  // 2. Unborn Git repo (zero commits -> no resolvable baseline ref).
  const unborn = await mkDeskWorkspace()
  gitIn(unborn, ["init", "-q", "-b", "main"])
  await writeCard(unborn, "track-a", "unborn-bad", "title: Unborn\nstatus: bogus")
  const unbornResult = await healthyBoot(unborn)
  assert.equal(unbornResult.card_validation[0].classification, "baseline_unreadable")
  assert.equal(unbornResult.card_validation[0].baseline.state, "unreadable")
  assert.match(unbornResult.instructions.find((l) => l.includes("unborn-bad")), /committed baseline could not be read/u)

  // 3. Detached HEAD resolving via refs/remotes/origin/HEAD and via bare refs/remotes/origin/main.
  gitIn(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
  gitIn(root, ["checkout", "-q", "--detach", "HEAD"])
  const viaOriginHead = cardValidation(root)
  assert.equal(viaOriginHead[0].baseline.ref, "origin/main")
  assert.equal(viaOriginHead[0].baseline.cached, true)
  gitIn(root, ["symbolic-ref", "-d", "refs/remotes/origin/HEAD"])
  const viaOriginMain = cardValidation(root)
  assert.equal(viaOriginMain[0].baseline.ref, "origin/main")
  assert.equal(viaOriginMain[0].baseline.cached, true)

  // 4. Read-only Crew session (person: null) leaves both root-level cards (git + non-git) and foreign cards untouched.
  const readOnlyGit = await healthyBoot(root, {
    memberFn: async () => ({ crew: true, person: null, source: null, identity: null, logins: [], problem: "not_on_roster" }),
  })
  assert.equal(readOnlyGit.card_validation[0].read_only_crew, true)
  assert.match(readOnlyGit.instructions.find((l) => l.includes("untracked-bad")), /^Leave track-a\/untracked-bad\/task\.md .* untouched \(read-only team workspace session\): not present at/u)

  const nonGitCrew = await mkDeskWorkspace()
  await writeCard(nonGitCrew, "track-a", "root-bad", "title: Root\nstatus: bogus")
  await writeCard(nonGitCrew, "track-a", "peer-bad", "title: Peer\nstatus: bogus", { desk: "alex" })
  const readOnlyNonGit = await healthyBoot(nonGitCrew, {
    memberFn: async () => ({ crew: true, person: null, source: null, identity: null, logins: [], problem: "not_on_roster" }),
  })
  assert.match(readOnlyNonGit.instructions.find((l) => l.includes("track-a/root-bad/task.md")), /^Leave track-a\/root-bad\/task\.md .* untouched \(read-only team workspace session\): /u)
  assert.match(readOnlyNonGit.instructions.find((l) => l.includes("desks/alex/track-a/peer-bad/task.md")), /^Leave desks\/alex\/track-a\/peer-bad\/task\.md .* owned by alex.*Do not edit or reset another member's desk/u)
})

test("cardValidation (#2464): handles injected git baseline failures and missing local stat cleanly", async () => {
  const root = await mkDeskWorkspace()
  await writeCard(root, "track-a", "bad", "title: Bad\nstatus: bogus")
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
  const fail = (stderr = "boom", status = 128) => ({ status, stdout: "", stderr })
  const sha = "a".repeat(40)
  const headSha = "b".repeat(40)
  const blobSha = "c".repeat(40)

  // Not a git repo reported by injected spawnGit.
  const notGit = cardValidation(root, undefined, {
    spawnGit: () => fail("fatal: not a git repository"),
  })
  assert.equal(notGit[0].classification, "working_tree_only")
  assert.equal(notGit[0].baseline, undefined)

  // Non-repo git failure -> unreadable.
  const gitBroken = cardValidation(root, undefined, {
    spawnGit: () => fail("fatal: corrupt gitdir"),
  })
  assert.equal(gitBroken[0].classification, "baseline_unreadable")

  // Prefix read failure -> unreadable.
  const prefixBroken = cardValidation(root, undefined, {
    spawnGit: (_cmd, args) => (args.includes("--is-inside-work-tree") ? ok("true\n") : fail("prefix error")),
  })
  assert.equal(prefixBroken[0].classification, "baseline_unreadable")

  // Helper building a fake git responder with a resolved origin/main baseline.
  const fakeGitWithBaseline = (onBlobCall) => (_cmd, args) => {
    if (args.includes("--is-inside-work-tree")) return ok("true\n")
    if (args.includes("--show-prefix")) return ok("\n")
    if (args.includes("@{u}")) return ok("refs/remotes/origin/main\n")
    if (args.includes("refs/remotes/origin/main^{commit}")) return ok(`${sha}\n`)
    if (args.includes("HEAD^{commit}")) return ok(`${headSha}\n`)
    return onBlobCall(args)
  }

  // ls-tree failure on baseline.
  const lsTreeFail = cardValidation(root, undefined, {
    spawnGit: fakeGitWithBaseline((args) => (args.includes("ls-tree") ? fail("ls-tree failed") : fail("unexpected"))),
  })
  assert.equal(lsTreeFail[0].classification, "baseline_unreadable")
  assert.equal(lsTreeFail[0].baseline.ref, "origin/main")

  // Non-blob entry (e.g. gitlink commit) on baseline.
  const nonBlob = cardValidation(root, undefined, {
    spawnGit: fakeGitWithBaseline((args) => (args.includes("ls-tree") ? ok(`160000 commit ${blobSha}\ttrack-a/bad/task.md\0`) : fail("unexpected"))),
  })
  assert.equal(nonBlob[0].classification, "baseline_unreadable")
  assert.match(nonBlob[0].baseline.reason, /not a readable blob/u)

  // cat-file failure on baseline.
  const catFail = cardValidation(root, undefined, {
    spawnGit: fakeGitWithBaseline((args) => {
      if (args.includes("ls-tree")) return ok(`100644 blob ${blobSha}\ttrack-a/bad/task.md\0`)
      if (args.includes("cat-file")) return fail("missing object")
      return fail("unexpected")
    }),
  })
  assert.equal(catFail[0].classification, "baseline_unreadable")
  assert.match(catFail[0].baseline.reason, /cat-file failed/u)

  // Valid baseline at origin/main, unreadable HEAD when HEAD differs.
  const headUnreadableBoot = await healthyBoot(root, {
    spawnGit: fakeGitWithBaseline((args) => {
      if (args.includes("ls-tree") && args.includes(sha)) return ok(`100644 blob ${blobSha}\ttrack-a/bad/task.md\0`)
      if (args.includes("cat-file") && args.includes(blobSha)) return ok(`---\n${VALID_CARD}\n---\n\nBody.\n`)
      if (args.includes("ls-tree") && args.includes(headSha)) return fail("head ls-tree failed")
      return fail("unexpected")
    }),
  })
  assert.equal(headUnreadableBoot.card_validation[0].classification, "baseline_unreadable")
  assert.equal(headUnreadableBoot.card_validation[0].baseline.head.state, "unreadable")
  assert.match(
    headUnreadableBoot.instructions.find((l) => l.includes("track-a/bad/task.md")),
    new RegExp(`committed HEAD \\(${headSha.slice(0, 9)}\\) could not be read.*cached remote-tracking ref origin/main \\(${sha.slice(0, 9)}\\) validates cleanly`, "u"),
  )

  // Unreadable local stat (synthetic path) still omits mtime cleanly and formats readable instructions.
  const noStatBoot = await healthyBoot(root, {
    walkFn: () => [{ track: "t", slug: "s", desk: "alex", file: path.join(root, "desks", "alex", "t", "s", "task.md"), data: { title: "Bad", status: "bogus" } }],
    memberFn: async () => ({ crew: true, person: "ari", source: "crew-roster", identity: "ari", problem: null }),
  })
  assert.equal(noStatBoot.card_validation[0].mtime, undefined)
  assert.match(noStatBoot.instructions.find((l) => l.includes("desks/alex/t/s/task.md")), /^Leave desks\/alex\/t\/s\/task\.md \(handle task-[0-9a-f]{10}, owned by alex\) untouched:/u)

  // Also test bootOnce when baseline_unreadable carries a named baseline ref (e.g. cat-file failed at origin/main).
  const refUnreadableBoot = await healthyBoot(root, {
    spawnGit: fakeGitWithBaseline((args) => {
      if (args.includes("ls-tree")) return ok(`100644 blob ${blobSha}\ttrack-a/bad/task.md\0`)
      if (args.includes("cat-file")) return fail("missing object")
      return fail("unexpected")
    }),
  })
  assert.match(
    refUnreadableBoot.instructions.find((l) => l.includes("track-a/bad/task.md")),
    new RegExp(`committed baseline cached remote-tracking ref origin/main \\(${sha.slice(0, 9)}\\) could not be read`, "u"),
  )
})
