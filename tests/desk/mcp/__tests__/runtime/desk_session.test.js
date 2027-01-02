// The session behind the front door, driven directly with fake inputs, runtimes, git, watchers and search engines: every admission outcome, every gate and every desk_doctor repair.

import { GATE_WAIT_MS } from "../../../../../plugins/desk/mcp/src/runtime/gate-wait.js"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, watch as nativeWatch } from "node:fs"
import * as path from "node:path"
import { ActivationFailure } from "../../../../../plugins/desk/mcp/src/activation/failures.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { createDeskSession, createFocusHolder, requirementMet, toolRequirement, watchGitHead } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { replaceAfterMs } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { runGit } from "../../../../../plugins/desk/mcp/src/runtime/state-branch.js"
import { lastStartRootKey } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { pushesHeld } from "../../../../../plugins/desk/mcp/src/runtime/push-hold.js"
import { mkTempRoot } from "../_temp_roots.js"
import { different } from "../_file_identity.js"
import { isolatedEnv } from "../launch/_mcp_handshake.js"
import { makeGitDesk, git as fixtureGit, writeActivation, writeFile } from "./_admission_fixtures.js"

const flush = () => new Promise((resolve) => setImmediate(resolve))
async function waitUntil(predicate) {
  for (let tries = 0; !predicate(); tries += 1) {
    if (tries > 500) throw new Error("condition not reached")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
const payload = (result) => JSON.parse(result.content[0].text)
const unsupported = { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" }

test("session focus distinguishes undeclared from explicitly cleared", () => {
  const focus = createFocusHolder()
  assert.equal(focus.declared(), false)
  focus.set({ track: "work", slug: "bounded" })
  assert.deepEqual(focus.get(), { track: "work", slug: "bounded" })
  assert.equal(focus.declared(), true)
  focus.set(null)
  assert.equal(focus.get(), null)
  assert.equal(focus.declared(), true)
})

function headMemory() {
  const state = { text: "ref: refs/heads/main\n", inode: 3n, mode: null, opens: 0, closes: 0, reads: 0, active: 0, maxActive: 0, dirVersion: 0 }
  // Like Node's: BigInts when asked for { bigint: true }, else Numbers, which lose a file id's low bits past 2^53.
  const stat = (file, options, ino = file ? state.inode : 2n + BigInt(state.dirVersion)) => {
    const exact = options?.bigint === true
    const number = (value) => exact ? BigInt(value) : Number(value)
    return {
      dev: number(1), ino: number(ino), mode: number(file ? 0o100600 : 0o40700),
      size: number(file ? Buffer.byteLength(state.text) : 0), nlink: number(1),
      ...(exact ? { mtimeNs: 1000000n, ctimeNs: 1000000n } : { mtimeMs: 1, ctimeMs: 1 }),
      isDirectory: () => !file && state.mode !== "root_file", isFile: () => file,
      isSymbolicLink: () => file ? state.mode === "symlink" : state.mode === "root_link",
    }
  }
  const io = {
    async lstat(file, options) {
      if (state.mode === "stall_lstat") await new Promise(resolve => { state.release = resolve })
      if (state.mode === "missing") throw Object.assign(new Error("missing"), { code: "ENOENT" })
      // The session joins with the platform separator; Windows spells this
      // path with backslashes, so compare the final component, not "/HEAD".
      return stat(path.basename(file) === "HEAD", options)
    },
    async open(_file, flags) {
      state.opens += 1
      assert.ok(Number.isInteger(flags))
      if (state.mode === "open_error") throw Object.assign(new Error("access"), { code: "EACCES" })
      if (state.mode === "stall_open") await new Promise(resolve => { state.release = resolve })
      return {
        async stat(options) {
          if (state.mode === "stat_error") throw new Error("stat_failed")
          return stat(true, options, state.mode === "replaced" ? state.inode + 1n : state.inode)
        },
        async read(buffer, offset, length, position) {
          state.reads += 1
          state.active += 1; state.maxActive = Math.max(state.maxActive, state.active)
          try {
            if (state.mode === "stalled") await new Promise(resolve => { state.release = resolve })
            state.onRead?.()
            if (state.mode === "read_error") throw new Error("read_failed")
            if (state.mode === "directory_race") state.dirVersion += 1
            const bytes = Buffer.from(state.text), n = state.mode === "short_read" ? 0 : Math.max(0, Math.min(length, bytes.length - position))
            bytes.copy(buffer, offset, position, position + n)
            return { bytesRead: n }
          } finally { state.active -= 1 }
        },
        async close() {
          if (state.mode === "close_error") { state.mode = null; throw new Error("close_failed") }
          state.closes += 1
        },
      }
    },
  }
  return { state, io }
}

function fakeEngine(overrides = {}) {
  return { warm() {}, noteChange() {}, searchStatus: () => ({ state: "ready", message: "Search is ready." }), async close() {}, ...overrides }
}

function fakeRuntime(overrides = {}) {
  const calls = []
  return {
    calls,
    callTool: async ({ name, input, person, statusContext }) => {
      calls.push({ name, input, person, search: statusContext.search, ...(name === "desk_recall" ? { waitedMs: statusContext.waitedMs } : {}) })
      return { content: [{ type: "text", text: JSON.stringify({ status: "ok", tool: name, person }) }] }
    },
    createSearchEngine: ({ deskRoot }) => fakeEngine({ deskRoot }),
    ...overrides,
  }
}

function inputs({ root, policy = unsupported, stateBranch = null, activationStatus = null } = {}) {
  return { root: { root, source: "explicit-root" }, activation: { activationStatus, readinessPolicy: policy, stateBranch } }
}

async function makeSession(t, overrides = {}) {
  const base = await mkTempRoot("desk-session-")
  const root = path.join(base, "desk")
  mkdirSync(root, { recursive: true })
  const lines = []
  const runtime = overrides.runtime ?? fakeRuntime()
  const session = createDeskSession({
    args: { person: null },
    deskStateDir: path.join(base, "state"),
    readinessStateHome: path.join(base, "readiness"),
    stderr: { write: (text) => lines.push(text) },
    resolveInputs: async () => inputs({ root, ...(overrides.inputs ?? {}) }),
    loadRuntime: async () => ({ runtimeServer: runtime, runtimeStatus: { state: "ready" } }),
    setupDiagnostic: (error) => ({ status: "setup_required", mode: "setup", summary: "no desk", remediation: [{ action: "run_first_run_bootstrap", message: "bootstrap" }], paths_tried: error.tried }),
    // Existing scripted Git fixtures resolve /repo/.git. Model the selected
    // HEAD reader too rather than trying to touch that nonexistent real path.
    headIO: headMemory().io,
    filesInWay: () => [],
    ...overrides,
  })
  t.after(() => session.dispose())
  return { session, base, root, lines, runtime, log: () => lines.join("") }
}

  test("head_unchanged_no_git_poll_and_uncertainty_backoff", async (t) => {
    const h = headMemory(), state = { branch: "main", onRemote: true }
    let gitCalls = 0
    const scripted = scriptedGit(state)
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: async options => { gitCalls += 1; return scripted(options) } })
    await session.start()
    const before = gitCalls
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal(gitCalls, before, "unchanged sampling is not Git polling")
    h.state.mode = "missing"
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.notEqual(session.admission.snapshot().state, "ready")
    const attempts = session.admission.snapshot().attempts
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.ok(session.admission.snapshot().attempts <= attempts + 2, "one uncertainty uses admission retry, not a forced storm")
    h.state.mode = null
    await waitUntil(() => session.admission.snapshot().state === "ready")
    assert.equal(h.state.maxActive, 1)
  })

  test("head_sample_identity_and_read_failure_degrade", async (t) => {
    for (const mode of ["missing", "symlink", "root_link", "root_file", "open_error", "stat_error", "replaced",
      "read_error", "short_read", "directory_race", "close_error", "oversize", "postread_replacement"]) {
      const h = headMemory()
      h.state.mode = mode
      if (mode === "oversize") h.state.text = "x".repeat(4097)
      if (mode === "postread_replacement") h.state.onRead = () => { h.state.inode += 1n }
      const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
        git: scriptedGit({ branch: "main", onRemote: true }) })
      await session.start()
      assert.notEqual(session.admission.snapshot().state, "ready", mode)
      await session.dispose()
      // A failed close is not retried: the descriptor is forgotten so later
      // samples are not stuck behind it.
      assert.equal(h.state.opens - (mode === "open_error" ? h.state.opens : 0) - (mode === "close_error" ? 1 : 0), h.state.closes, mode)
    }
  })

  test("head_replacement_with_a_windows_sized_file_id_is_noticed", async (t) => {
    // A Windows file id can exceed 2^53, where a Number cannot tell n from n + 1: read as Numbers, this HEAD and its replacement look like one file.
    const id = 2n ** 60n
    assert.equal(Number(id), Number(id + 1n))
    for (const mode of [null, "replaced", "postread_replacement"]) {
      const h = headMemory()
      h.state.inode = id
      h.state.mode = mode
      if (mode === "postread_replacement") h.state.onRead = () => { h.state.inode += 1n }
      const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
        git: scriptedGit({ branch: "main", onRemote: true }) })
      await session.start()
      const snapshot = session.admission.snapshot()
      if (mode === null) assert.equal(snapshot.state, "ready", "the same file is the same file")
      else assert.match(snapshot.summary ?? "", /HEAD freshness is unverified/u, mode)
      await session.dispose()
    }
  })

  test("head_close_failure_clears_descriptor_and_dispose_releases_search", async (t) => {
    const h = headMemory()
    h.state.mode = "close_error"
    let engineCloses = 0
    const runtime = fakeRuntime({ createSearchEngine: () => fakeEngine({ async close() { engineCloses += 1 } }) })
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch, runtime,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    // The close failure resets the double; the next sample must not report
    // head_sample_pending for the descriptor whose close failed.
    await waitUntil(() => session.admission.snapshot().state === "ready")
    await session.dispose()
    assert.equal(engineCloses, 1, "dispose releases the search engine")
    assert.equal(h.state.opens, h.state.closes + 1, "only the failed close is not counted")
  })

  test("head_sample_timeout_no_overlap", async (t) => {
    const hostLifetime = setTimeout(() => {}, 5000)
    t.after(() => clearTimeout(hostLifetime))
    const h = headMemory()
    h.state.mode = "stalled"
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    assert.notEqual(session.admission.snapshot().state, "ready")
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal(h.state.active, 1)
    assert.equal(h.state.opens, 1, "logical expiry did not allow another underlying operation")
    h.state.mode = null; h.state.release()
    await session.dispose()
    assert.equal(h.state.closes, 1)
  })

  test("head_sampler_dispose_and_stale_generation_no_mutation", async (t) => {
    const h = headMemory(), callbacks = []
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() },
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    const before = session.admission.snapshot().attempts
    await session.dispose()
    callbacks[0]("change", "HEAD")
    h.state.text = "changed"
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal(session.admission.snapshot().attempts, before)
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_same_path_directory_replacement_requires_new_binding", async (t) => {
    const h = headMemory(), watchers = []
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      watch: () => { const watcher = Object.assign(new EventEmitter(), { closed: false, close() { this.closed = true } }); watchers.push(watcher); return watcher },
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    h.state.dirVersion += 1
    await new Promise(resolve => setTimeout(resolve, 1200))
    await waitUntil(() => session.admission.snapshot().state === "ready")
    assert.ok(watchers.length >= 2, "same spelling with a new identity needs a new lifetime")
    assert.equal(watchers[0].closed, true)
  })

  test("head_pending_reader_disposal_closes_late_owned_handle", async (t) => {
    for (const stage of ["stall_lstat", "stall_open", "stalled"]) {
      const h = headMemory()
      h.state.mode = stage
      const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
        git: scriptedGit({ branch: "main", onRemote: true }) })
      const started = session.start()
      await waitUntil(() => Boolean(h.state.release))
      const disposed = session.dispose()
      h.state.mode = null; h.state.release()
      await Promise.all([started, disposed])
      assert.equal(h.state.opens, h.state.closes, stage)
      assert.notEqual(session.admission.snapshot().state, "ready", "a cancelled reader cannot publish readiness")
    }
  })

  test("head_changed_during_git_inspection_gets_one_followup", async (t) => {
    const h = headMemory(), state = { branch: "main", onRemote: true }, callbacks = []
    const scripted = scriptedGit(state)
    let held = false, release, calls = 0
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() },
      git: async options => {
        if (held && options.args.includes("--absolute-git-dir")) {
          calls += 1
          await new Promise(resolve => { release = resolve })
        }
        return scripted(options)
      } })
    await session.start()
    held = true
    h.state.inode += 1n
    callbacks[0]("rename", "HEAD")
    await waitUntil(() => Boolean(release))
    h.state.inode += 1n
    held = false; release()
    await waitUntil(() => session.admission.snapshot().state === "ready" && !session.admission.running)
    assert.equal(calls, 1)
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_first_admission_movement_cannot_accept_new_baseline_for_old_git", async (t) => {
    const h = headMemory(), state = { branch: "main", onRemote: false }, scripted = scriptedGit(state)
    let moved = false
    const { session, log } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: options => {
        const result = scripted(options)
        if (!moved && options.args.join(" ") === "rev-parse --verify --quiet HEAD") {
          moved = true
          state.branch = "feature"
          h.state.text = "ref: refs/heads/feature\n"; h.state.inode += 1n
        }
        return result
      } })
    await session.start()
    assert.notEqual(session.admission.snapshot().state, "ready", "old Git main cannot authorize a newly sampled feature HEAD")
    assert.doesNotMatch(log(), /admission ready/u)
    await waitUntil(() => session.admission.snapshot().state === "degraded:state_branch_mismatch")
    assert.equal(state.branch, "feature", "the follow-up must not perform startup repair")
    assert.equal(state.switches, undefined)
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_first_admission_requires_certain_before_observation", async (t) => {
    const h = headMemory(), scripted = scriptedGit({ branch: "main", onRemote: true })
    h.state.mode = "missing"
    const { session, log } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: options => {
        const result = scripted(options)
        if (options.args.join(" ") === "rev-parse --verify --quiet HEAD") h.state.mode = null
        return result
      } })
    await session.start()
    assert.notEqual(session.admission.snapshot().state, "ready", "a later certain sample cannot fill an unknown before interval")
    assert.doesNotMatch(log(), /admission ready/u)
    await waitUntil(() => session.admission.snapshot().state === "ready")
  })

  test("head_first_admission_stable_interval_preserves_git_authority", async (t) => {
    const h = headMemory()
    h.state.text = "ref: refs/heads/not-the-authority\n"
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    assert.equal(session.admission.snapshot().state, "ready")
    assert.equal(session.context.stateBranch.head.branch, "main", "branch permission is Git-derived, not HEAD text")
    assert.equal(h.state.opens, 2, "first admission owns before and after samples")
    assert.equal(h.state.closes, 2)
  })

  test("head_first_unknown_location_cannot_grant_later_sampled_checkout", async (t) => {
    for (const unavailable of [{ ok: false, stdout: "" }, { ok: true, stdout: "/repo" }]) {
      const scripted = scriptedGit({ branch: "main", onRemote: true })
      let first = true
      const { session, log } = await makeSession(t, { inputs: { stateBranch: "main" }, watch: quietWatch,
        git: options => {
          if (first) { first = false; return unavailable }
          return scripted(options)
        } })
      await session.start()
      assert.notEqual(session.admission.snapshot().state, "ready")
      assert.doesNotMatch(log(), /admission ready/u)
      await waitUntil(() => session.admission.snapshot().state === "ready")
    }
  })

  test("head_first_after_sample_dispose_never_installs_watch", async (t) => {
    const h = headMemory(), open = h.io.open
    let release, watches = 0
    h.io.open = async (...args) => {
      if (h.state.opens === 1) await new Promise(resolve => { release = resolve })
      return open(...args)
    }
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      git: scriptedGit({ branch: "main", onRemote: true }),
      watch: () => { watches += 1; return quietWatch() } })
    const started = session.start()
    await waitUntil(() => Boolean(release))
    const disposed = session.dispose()
    release()
    await Promise.all([started, disposed])
    assert.equal(watches, 0)
    assert.equal(h.state.opens, h.state.closes)
    assert.notEqual(session.admission.snapshot().state, "ready")
  })

test("head_first_real_git_switch_withheld_callback_never_publishes_old_ready", async (t) => {
  const fixture = await makeGitDesk("head-initial-race-")
  fixtureGit(fixture.desk, "branch", "--track", "feature", "origin/feature")
  let moved = false
  const lines = []
  const session = createDeskSession({
    args: { person: null }, deskStateDir: fixture.stateDir, readinessStateHome: fixture.readinessHome,
    resolveInputs: async () => inputs({ root: fixture.desk, stateBranch: "main" }),
    loadRuntime: async () => ({ runtimeServer: fakeRuntime(), runtimeStatus: { state: "ready" } }),
    stderr: { write: text => lines.push(text) },
    watch: (dir, options) => nativeWatch(dir, options, () => {}), // native callback not delivered to session
    git: async options => {
      const result = await runGit(options)
      if (!moved && options.args.join(" ") === "rev-parse --verify --quiet HEAD") {
        moved = true
        fixtureGit(fixture.desk, "switch", "feature")
      }
      return result
    },
  })
  t.after(() => session.dispose())
  await session.start()
  assert.notEqual(session.admission.snapshot().state, "ready")
  assert.doesNotMatch(lines.join(""), /admission ready/u)
  await waitUntil(() => session.admission.snapshot().state === "degraded:state_branch_mismatch")
  assert.equal(fixtureGit(fixture.desk, "symbolic-ref", "--short", "HEAD"), "feature")
  // The record is written without holding up the session, so it can land just after the state it reports.
  await session.lastStartWritten()
  assert.equal(JSON.parse(readFileSync(path.join(fixture.stateDir, "last-start.json"), "utf8")).state, "degraded:state_branch_mismatch")
})

  test("head_git_location_failure_after_uncertainty_never_grants_noncheckout", async (t) => {
    const h = headMemory()
    let located = true
    const scripted = scriptedGit({ branch: "main", onRemote: true })
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: options => located ? scripted(options) : { ok: false, stdout: "" } })
    await session.start()
    located = false; h.state.mode = "missing"
    await session.admission.refresh({ force: true })
    assert.notEqual(session.admission.snapshot().state, "ready")
    assert.equal(session.context.stateBranch.ok, false)
  })

  test("head_refresh_exception_and_late_rejection_stay_owned", async (t) => {
    for (const late of [false, true]) {
      const h = headMemory(), callbacks = []
      const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
        watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() },
        git: scriptedGit({ branch: "main", onRemote: true }) })
      await session.start()
      let reject, requested = false
      session.admission.refresh = () => {
        requested = true
        return new Promise((_resolve, fail) => { reject = fail })
      }
      h.state.inode += 1n
      callbacks[0]("rename", "HEAD")
      await waitUntil(() => requested)
      if (late) await session.dispose()
      reject(new Error("head_refresh_failed"))
      await flush()
      assert.equal(session.admission.snapshot().code, "admission_exception")
      assert.equal(h.state.opens, h.state.closes)
    }
  })

  test("head_sample_unexpected_parent_reader_failure_is_not_admission", async (t) => {
    const h = headMemory()
    h.io.lstat = async () => { throw { get code() { throw new Error("reader_observation_failed") } } }
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    assert.equal(session.admission.snapshot().code, "admission_exception")
  })

  test("head_change_during_authority_never_publishes_stale_ready", async (t) => {
    const h = headMemory(), callbacks = []
    let release
    const { session, log } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() },
      git: scriptedGit({ branch: "main", onRemote: true }),
      runtime: fakeRuntime({ verifyAuthority: async () => {
        await new Promise(resolve => { release = resolve })
        return { mode: "workspace" }
      } }) })
    const started = session.start()
    await waitUntil(() => Boolean(release))
    h.state.mode = "missing"
    callbacks[0]("rename", "HEAD")
    await waitUntil(() => session.context.stateBranch.ok === false)
    release()
    await started
    assert.notEqual(session.admission.snapshot().state, "ready")
    assert.doesNotMatch(log(), /admission ready/u, "the occupied attempt must not transiently publish readiness")
  })

  test("head_native_unchanged_hint_never_revokes_verified_git_interval", async (t) => {
    for (const occupied of [true, false]) {
      const h = headMemory(), callbacks = []
      let release, gitCalls = 0
      const scripted = scriptedGit({ branch: "main", onRemote: true })
      const { session, log } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
        git: options => { gitCalls += 1; return scripted(options) },
        watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() },
        runtime: fakeRuntime({ verifyAuthority: async () => {
          if (occupied) await new Promise(resolve => { release = resolve })
          return { mode: "workspace" }
        } }) })
      const started = session.start()
      if (occupied) await waitUntil(() => Boolean(release)); else await started
      const beforeGit = gitCalls, beforeSamples = h.state.opens
      callbacks[0]("rename", "HEAD")
      await waitUntil(() => h.state.opens > beforeSamples || session.context.stateBranch.ok === false)
      assert.equal(session.context.stateBranch.ok, true, "a delayed hint of an already sampled HEAD is not observed drift")
      if (occupied) release()
      await started
      assert.equal(session.admission.snapshot().state, "ready")
      assert.doesNotMatch(log(), /degraded:admission_exception/u)
      assert.equal(gitCalls, beforeGit, "unchanged safe reconciliation preserves existing Git authority, no new permission")
    }
  })

  test("head_native_repeated_hints_share_held_sample_owner", async (t) => {
    const h = headMemory(), callbacks = []
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      git: scriptedGit({ branch: "main", onRemote: true }),
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() } })
    await session.start()
    const before = h.state.opens
    h.state.inode += 1n; h.state.mode = "stalled"
    callbacks[0]("rename", "HEAD")
    await waitUntil(() => Boolean(h.state.release))
    for (let i = 0; i < 10; i += 1) callbacks[0]("rename", "HEAD")
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(h.state.opens, before + 1)
    assert.equal(h.state.maxActive, 1)
    h.state.mode = null; h.state.release()
    await waitUntil(() => session.admission.snapshot().state === "ready" && !session.admission.running)
    await session.dispose()
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_native_unexpected_reader_rejection_never_grants_readiness", async (t) => {
    const h = headMemory(), callbacks = []
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      git: scriptedGit({ branch: "main", onRemote: true }),
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() } })
    await session.start()
    h.io.lstat = async () => { throw { get code() { throw new Error("unexpected_native_read_failure") } } }
    callbacks[0]("rename", "HEAD")
    await waitUntil(() => session.admission.snapshot().code === "admission_exception")
    assert.notEqual(session.admission.snapshot().state, "ready")
    assert.match(session.admission.snapshot().summary, /unexpected_native_read_failure/u)
  })

  test("head_native_waiter_disposal_cancels_reconciliation_of_owned_pending_sample", async (t) => {
    const h = headMemory(), callbacks = []
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      git: scriptedGit({ branch: "main", onRemote: true }),
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() } })
    await session.start()
    h.state.mode = "stalled"
    const refreshed = session.admission.refresh({ force: true })
    await waitUntil(() => Boolean(h.state.release))
    callbacks[0]("rename", "HEAD")
    await new Promise(resolve => setTimeout(resolve, 150))
    const attempts = session.admission.snapshot().attempts
    const disposed = session.dispose()
    h.state.mode = null; h.state.release()
    await Promise.all([refreshed, disposed])
    await flush()
    assert.equal(session.admission.snapshot().attempts, attempts)
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_native_late_reader_rejection_after_dispose_cannot_mutate_state", async (t) => {
    const h = headMemory(), callbacks = []
    let release
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      git: scriptedGit({ branch: "main", onRemote: true }),
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() } })
    await session.start()
    h.io.lstat = async () => {
      await new Promise(resolve => { release = resolve })
      throw { get code() { throw new Error("disposed_native_reader_failure") } }
    }
    callbacks[0]("rename", "HEAD")
    await waitUntil(() => Boolean(release))
    const attempts = session.admission.snapshot().attempts
    const disposed = session.dispose()
    release()
    await assert.rejects(disposed, /disposed_native_reader_failure/u)
    await flush()
    assert.equal(session.admission.snapshot().attempts, attempts)
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_logically_expired_sample_late_rejection_has_owned_handlers", async (t) => {
    const hostLifetime = setTimeout(() => {}, 5000)
    t.after(() => clearTimeout(hostLifetime))
    const h = headMemory()
    let release
    h.io.lstat = async () => {
      await new Promise(resolve => { release = resolve })
      throw { get code() { throw new Error("late_sample_rejected") } }
    }
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    assert.notEqual(session.admission.snapshot().state, "ready")
    const disposed = session.dispose()
    release()
    await assert.rejects(disposed, /late_sample_rejected/u)
    await flush()
    assert.equal(h.state.opens, 0)
  })

  test("head_timer_waits_for_existing_sample_and_owns_late_rejection", async (t) => {
    const h = headMemory()
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    const before = h.state.opens
    let release
    t.after(() => release?.())
    h.io.lstat = async () => {
      await new Promise(resolve => { release = resolve })
      throw { get code() { throw new Error("late_reader_failure") } }
    }
    const refreshed = session.admission.refresh({ force: true })
    await waitUntil(() => Boolean(release))
    await new Promise(resolve => setTimeout(resolve, 1200))
    assert.equal(h.state.opens, before, "the timer cannot overlap the held metadata observation")
    release()
    await refreshed
    await flush()
    assert.notEqual(session.admission.snapshot().state, "ready")
  })

  test("head_sampler_late_observation_after_dispose_cannot_resurrect", async (t) => {
    const h = headMemory()
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io, watch: quietWatch,
      git: scriptedGit({ branch: "main", onRemote: true }) })
    await session.start()
    h.state.mode = "stalled"
    await waitUntil(() => Boolean(h.state.release))
    const before = session.admission.snapshot().attempts
    const disposed = session.dispose()
    h.state.mode = null; h.state.release()
    await disposed
    await flush()
    assert.equal(session.admission.snapshot().attempts, before)
    assert.equal(h.state.opens, h.state.closes)
  })

  test("head_dispose_during_startup_repair_never_binds_a_watcher", async (t) => {
    const state = { branch: null, onRemote: true }, scripted = scriptedGit(state)
    let release, watches = 0
    const { session } = await makeSession(t, { inputs: { stateBranch: "main" },
      watch: () => { watches += 1; return quietWatch() },
      git: async options => {
        if (options.args[0] === "switch") await new Promise(resolve => { release = resolve })
        return scripted(options)
      } })
    const started = session.start()
    await waitUntil(() => Boolean(release))
    await session.dispose()
    release()
    await started
    assert.equal(watches, 0)
    assert.notEqual(session.admission.snapshot().state, "ready")
  })

  test("head_events_and_sampler_coalesce_one_followup", async (t) => {
    const h = headMemory(), callbacks = []
    let hold = false, release, active = 0, maxActive = 0, resolutions = 0
    const { session, root } = await makeSession(t, { inputs: { stateBranch: "main" }, headIO: h.io,
      watch: (_dir, _options, callback) => { callbacks.push(callback); return quietWatch() },
      git: scriptedGit({ branch: "main", onRemote: true }),
      resolveInputs: async () => {
        resolutions += 1; active += 1; maxActive = Math.max(maxActive, active)
        try { if (hold) await new Promise(resolve => { release = resolve }); return inputs({ root, stateBranch: "main" }) }
        finally { active -= 1 }
      } })
    await session.start()
    hold = true
    h.state.inode += 1n
    for (let i = 0; i < 10; i += 1) callbacks[0]("change", "HEAD")
    await waitUntil(() => Boolean(release))
    const before = resolutions
    h.state.inode += 1n; h.state.text = "ref: refs/heads/main\n#changed"
    for (let i = 0; i < 10; i += 1) callbacks[0]("change", "HEAD")
    await new Promise(resolve => setTimeout(resolve, 1200))
    hold = false; release()
    await waitUntil(() => !session.admission.running)
    assert.equal(maxActive, 1)
    assert.ok(resolutions <= before + 1, "native+sampler signals queue at most one latest follow-up")
  })
test("head_sampler_withheld_callback_authoritative_transition", async (t) => {
  const fixture = await makeGitDesk("head-reconcile-")
  let nativeCallbacks = 0
  const watchers = []
  const session = createDeskSession({
    args: { person: null }, deskStateDir: fixture.stateDir, readinessStateHome: fixture.readinessHome,
    resolveInputs: async () => inputs({ root: fixture.desk, stateBranch: "main" }),
    loadRuntime: async () => ({ runtimeServer: fakeRuntime(), runtimeStatus: { state: "ready" } }),
    watch: (dir, options) => {
      const watcher = nativeWatch(dir, options, () => { nativeCallbacks += 1 }) // deliberately not delivered to session
      watchers.push(watcher)
      return watcher
    },
  })
  t.after(() => session.dispose())
  await session.start()
  assert.equal(session.admission.snapshot().state, "ready")
  let actionStarted
  // The record is written asynchronously after a state change, so it can be absent when first read; only that is "not yet", any other error stays visible.
  const recordedState = () => {
    try { return JSON.parse(readFileSync(path.join(fixture.stateDir, "last-start.json"), "utf8")).state }
    catch (error) {
      if (error.code === "ENOENT") return null
      throw error
    }
  }
  const waitRecorded = async (state) => {
    const started = actionStarted
    while (Date.now() - started < 10000) {
      if (recordedState() === state) {
        assert.ok(Date.now() - started < 10000)
        t.diagnostic(JSON.stringify({ state, action_to_record_ms: Date.now() - started, native_callback_events: nativeCallbacks,
          session_native_delivery: "withheld_at_real_watch_boundary" }))
        return
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail(`no-tool-call reconciliation did not reach ${state}`)
  }
  actionStarted = Date.now()
  fixtureGit(fixture.desk, "checkout", "--detach")
  writeFile(path.join(fixture.desk, "ops", "unpushed.md"), "unpushed\n")
  fixtureGit(fixture.desk, "add", "-A")
  fixtureGit(fixture.desk, "commit", "-m", "unpushed")
  await waitRecorded("degraded:state_branch_detached")
  actionStarted = Date.now()
  fixtureGit(fixture.desk, "switch", "main")
  await waitRecorded("ready")
  fixtureGit(fixture.desk, "branch", "--track", "feature", "origin/feature")
  actionStarted = Date.now()
  fixtureGit(fixture.desk, "switch", "feature")
  await waitRecorded("degraded:state_branch_mismatch")
  assert.equal(fixtureGit(fixture.desk, "symbolic-ref", "--short", "HEAD"), "feature")
  actionStarted = Date.now()
  fixtureGit(fixture.desk, "switch", "main")
  await waitRecorded("ready")
  await session.dispose()
  assert.ok(watchers.every(watcher => watcher._handle === null))
})

test("tool requirements: status, doctor, reads, search and writes", () => {
  assert.equal(toolRequirement("desk_status"), "status")
  assert.equal(toolRequirement("desk_doctor"), "doctor")
  for (const name of ["desk_search", "desk_recall"]) assert.equal(toolRequirement(name), "read")
  for (const name of ["task_create", "track_update", "friction_add", "lesson_add", "desk_save", "note"]) assert.equal(toolRequirement(name), "write")
  const readable = { runtimeServer: {}, root: {} }
  assert.equal(requirementMet("read", {}), false)
  assert.equal(requirementMet("read", readable), true)
  assert.equal(requirementMet("search", readable), false)
  assert.equal(requirementMet("search", { ...readable, search: {} }), true)
  assert.equal(requirementMet("authority", readable), false)
  assert.equal(requirementMet("authority", { ...readable, authorityAdmitted: true }), true)
  assert.equal(requirementMet("write", { ...readable, authorityAdmitted: true }), true, "writes never need the search engine")
  assert.equal(requirementMet("write", { ...readable, authorityAdmitted: true, stateBranch: { ok: false } }), false)
  assert.equal(requirementMet("write", { ...readable, authorityAdmitted: true, launcher: { blocksWrites: true } }), false)
  assert.equal(requirementMet("read", { ...readable, launcher: { mode: "refuse" } }), false)
})

test("unknown tools are refused; reads and writes dispatch to the runtime with the search engine once admitted", async (t) => {
  const { session, runtime } = await makeSession(t)
  const refusal = await session.callTool({ name: "desk_task_create" })
  assert.equal(refusal.isError, true)
  assert.deepEqual(refusal.structuredContent, { code: "unknown_door" })
  assert.match(refusal.content[0].text, /^unknown tool: desk_task_create\. Desk's tools: task_create, .*improvement_update\. Did you mean task_create\?$/u)
  assert.equal((await session.callTool({ name: "nope" })).isError, true)
  assert.equal(payload(await session.callTool({ name: "desk_search", input: { query: "x" } })).tool, "desk_search")
  assert.equal(payload(await session.callTool({ name: "desk_doctor", input: { reindex: true } })).tool, "desk_doctor")
  assert.equal(payload(await session.callTool({ name: "task_create" })).tool, "task_create")
  assert.deepEqual(runtime.calls.map((call) => call.name), ["desk_search", "desk_doctor", "task_create"])
  assert.deepEqual(runtime.calls[1].input, { reindex: true })
  assert.deepEqual(runtime.calls[2].input, {})
  assert.equal(runtime.calls[2].search, session.context.search, "a write tells the search engine what it changed")
  assert.equal(typeof runtime.calls[2].search.noteChange, "function")
  assert.equal(session.admission.snapshot().state, "ready")
})

test("setup, missing roots and activation errors are named degraded states, from Error objects or the worker's plain errors", async (t) => {
  let result
  const { session, root } = await makeSession(t, { resolveInputs: async () => result })
  const cases = [
    [{ rootError: { name: "Error", message: "no desk", code: "DESK_ROOT_NOT_FOUND", tried: [{ source: "home_fallback" }] } }, "degraded:no_desk_root", /bootstrap/u],
    [{ rootError: { name: "Error", message: "bad config", code: "ACTIVATION_CONFIG_INVALID" } }, "degraded:activation_config_invalid", /activation config/u],
    [{ rootError: Object.assign(new Error("--root path does not exist: /x"), { code: "DESK_ROOT_UNAVAILABLE", path: "/x" }) }, "degraded:root_unavailable", /at \/x/u],
    [{ rootError: "a thrown string" }, "degraded:root_unavailable", /at the desk root/u],
    [{ root: { root }, activationError: { name: "ActivationFailure", message: "bad policy", code: "activation_policy_invalid", status: "terminal", phase: "VERIFYING" } }, "degraded:activation_policy_invalid", /desk_runtime policy/u],
  ]
  for (const [value, state, fix] of cases) {
    result = value
    const snapshot = await session.admission.refresh({ force: true })
    assert.equal(snapshot.state, state)
    assert.match(snapshot.fix, fix)
  }
  assert.equal(session.admission.snapshot().diagnostic.observed.failure.phase, "VERIFYING")
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status, "degraded")
  result = cases[0][0]
  const setup = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(setup.status, "setup_required")
  assert.equal(setup.mode, "setup")
  result = cases[3][0]
  assert.equal((await session.admission.refresh({ force: true })).diagnostic.observed.name, "unknown")
})

test("desk_status reports a retry in flight after a missing root as admitting, not as the obsolete setup advice", async (t) => {
  const noRoot = { rootError: { name: "Error", message: "no desk", code: "DESK_ROOT_NOT_FOUND", tried: [{ source: "home_fallback" }] } }
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let result = noRoot
  let stall = false
  const { session, root } = await makeSession(t, { resolveInputs: async () => {
    if (stall) await gate
    return result
  } })
  assert.equal((await session.admission.refresh({ force: true })).state, "degraded:no_desk_root")
  stall = true
  const retry = session.admission.refresh({ force: true, waitMs: 0 })
  await flush()
  assert.equal(session.admission.running, true)
  assert.equal(session.admission.snapshot().code, "no_desk_root")
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(status.state, "admitting")
  assert.equal(status.summary, "Desk is admitting this session's destination; operations wait for verification.")
  assert.doesNotMatch(JSON.stringify(status), /bootstrap/u)
  result = inputs({ root })
  release()
  await retry
  await waitUntil(() => session.admission.snapshot().state === "ready" && !session.admission.running)
})

test("desk_skill lists the skills and reads one through the session dispatch, before admission settles", async (t) => {
  const { session } = await makeSession(t)
  const listed = payload(await session.callTool({ name: "desk_skill", input: {} }))
  assert.equal(listed.status, "listed")
  assert.ok(listed.skills.length > 0)
  const first = listed.skills[0]
  const read = await session.callTool({ name: "desk_skill", input: { name: first.name } })
  assert.equal(read.isError, undefined)
  assert.match(read.content[0].text, new RegExp(`^# Desk skill: ${first.name}\\n`, "u"))
})

test("a changed policy or root drops the old authority and search engine", async (t) => {
  let policy = unsupported
  let rootName = "a"
  const closed = []
  const runtime = fakeRuntime({ createSearchEngine: () => fakeEngine({ close: async () => closed.push("closed") }) })
  const { session, base } = await makeSession(t, { runtime, resolveInputs: async () => inputs({ root: path.join(base, rootName), policy }) })
  assert.equal((await session.admission.refresh()).state, "ready")
  policy = { ...unsupported, semantic: "background" }
  await session.admission.refresh({ force: true })
  await flush()
  assert.deepEqual(closed, ["closed"])
  rootName = "b"
  await session.admission.refresh({ force: true })
  await flush()
  assert.deepEqual(closed, ["closed", "closed"])
  assert.equal(session.context.root.root, path.join(base, "b"))
})

test("ordinary gates reconcile a late destination without repeating unchanged admission", async (t) => {
  let destination
  let connects = 0
  let loads = 0
  const runtime = fakeRuntime({
    createSearchEngine: () => {
      connects += 1
      return fakeEngine()
    },
    callTool: async ({ deskRoot, statusContext }) => ({
      content: [{ type: "text", text: JSON.stringify({ root: deskRoot, focus: statusContext.focus.get() }) }],
    }),
  })
  const { session, base } = await makeSession(t, {
    runtime,
    resolveInputs: async () => inputs({ root: destination ?? path.join(base, "a") }),
    loadRuntime: async () => {
      loads += 1
      return { runtimeServer: runtime, runtimeStatus: {} }
    },
  })
  await session.start()
  assert.equal(payload(await session.callTool({ name: "task_update" })).root, path.join(base, "a"))
  assert.equal(connects, 1, "an unchanged destination keeps its search engine")
  destination = path.join(base, "b")
  assert.equal(payload(await session.callTool({ name: "task_update" })).root, destination)
  assert.equal(connects, 2, "a new destination gets its own authority and search engine")
  assert.equal(loads, 1, "the runtime pack is not reloaded")
})

test("a failed late association invalidates writes and cached ownership", async (t) => {
  let invalid = false
  const runtime = fakeRuntime({
    callTool: async ({ deskRoot }) => ({ content: [{ type: "text", text: JSON.stringify({ root: deskRoot, old_ownership: true }) }] }),
  })
  const { session, base } = await makeSession(t, {
    runtime,
    resolveInputs: async () => invalid
      ? { rootError: { code: "DESK_ROOT_UNAVAILABLE", message: "saved association missing", path: "/missing" } }
      : inputs({ root: path.join(base, "a") }),
  })
  await session.start()
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).old_ownership, true)
  invalid = true
  const result = await session.callTool({ name: "task_update" })
  assert.equal(result.isError, true)
  assert.equal(payload(result).code, "root_unavailable")
  assert.doesNotMatch(payload(result).fix, /override/u)
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(status.code, "root_unavailable")
  assert.equal(status.old_ownership, undefined)
  assert.equal(session.context.root, null)
})

test("late status completion cannot publish ownership from a previous desk", async (t) => {
  let destination
  let complete
  let entered = false
  const runtime = fakeRuntime({
    callTool: async ({ deskRoot }) => {
      if (deskRoot.endsWith("a")) {
        entered = true
        await new Promise((resolve) => { complete = resolve })
      }
      return { content: [{ type: "text", text: JSON.stringify({ root: deskRoot }) }] }
    },
  })
  const { session, base } = await makeSession(t, {
    runtime,
    resolveInputs: async () => inputs({ root: destination ?? path.join(base, "a") }),
  })
  await session.start()
  const oldStatus = session.callTool({ name: "desk_status", input: { detail: true } })
  await waitUntil(() => entered)
  destination = path.join(base, "b")
  await session.admission.refresh({ force: true })
  complete()
  const old = payload(await oldStatus)
  assert.notEqual(old.root, path.join(base, "a"))
  // A ready answer without the runtime detail always says the detail is pending, so a client polls again instead of reading a
  // ready status with no root as a missing desk.
  assert.equal(old.detail_pending, true)
  assert.match(old.status_detail, /^unavailable: the desk destination changed while this call ran/u)
  const fresh = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(fresh.root, destination)
  assert.equal(fresh.status_detail_from, undefined, "A's cached timestamp cannot accompany a fresh B detail")
})

test("a writer keeps its exact destination while revalidation and another operation wait", async (t) => {
  let destination
  let releaseWrite
  let entered = false
  const requests = []
  const runtime = fakeRuntime({
    callTool: async (request) => {
      requests.push(request)
      if (request.name === "task_update" && request.input.first) {
        entered = true
        await new Promise((resolve) => { releaseWrite = resolve })
        assert.equal(request.deskRoot, request.statusContext.search.deskRoot)
      }
      return { content: [{ type: "text", text: JSON.stringify({ root: request.deskRoot }) }] }
    },
  })
  const { session, base } = await makeSession(t, {
    runtime, resolveInputs: async () => inputs({ root: destination ?? path.join(base, "a") }),
  })
  await session.start()
  const first = session.callTool({ name: "task_update", input: { first: true } })
  await waitUntil(() => entered)
  destination = path.join(base, "b")
  const second = session.callTool({ name: "task_update" })
  await flush()
  assert.equal(requests.length, 1, "no B write before the A writer completes")
  assert.equal(session.context.root.root, path.join(base, "a"))
  releaseWrite()
  assert.equal(payload(await first).root, path.join(base, "a"))
  assert.equal(payload(await second).root, destination)
  assert.equal(requests[1].statusContext.search.deskRoot, destination)
})

test("revalidation during an asynchronous write-branch check cannot mix roots", async (t) => {
  let destination
  let block = false
  let entered = false
  let release
  const seen = []
  const runtime = fakeRuntime({ callTool: async (request) => {
    seen.push(request)
    return { content: [{ type: "text", text: JSON.stringify({ root: request.deskRoot }) }] }
  } })
  const { session, base } = await makeSession(t, {
    runtime, resolveInputs: async () => inputs({ root: destination ?? path.join(base, "a") }),
    git: async () => {
      if (block && !entered) {
        entered = true
        await new Promise((resolve) => { release = resolve })
      }
      return { ok: false, stdout: "" }
    },
  })
  await session.start()
  block = true
  const first = session.callTool({ name: "task_update" })
  await waitUntil(() => entered)
  destination = path.join(base, "b")
  const second = session.callTool({ name: "task_update" })
  await flush()
  assert.equal(session.context.root.root, path.join(base, "a"))
  release()
  assert.equal(payload(await first).root, path.join(base, "a"))
  assert.equal(payload(await second).root, destination)
  assert.ok(seen.every((request) => request.deskRoot === request.statusContext.search.deskRoot))
})

test("status stays bounded while destination resolution is blocked, and disposal prevents late acquisition", async (t) => {
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  let blocked = false
  let entered = false
  let release
  let connects = 0
  const runtime = fakeRuntime({ createSearchEngine: () => {
    connects += 1
    return fakeEngine()
  } })
  const { session, base } = await makeSession(t, {
    // The attempt is held on purpose; the late completion is what this test checks.
    disposeAdmissionWaitMs: 0,
    runtime,
    resolveInputs: async () => {
      if (blocked) {
        entered = true
        await new Promise((resolve) => { release = resolve })
      }
      return inputs({ root: path.join(base, blocked ? "b" : "a") })
    },
  })
  await session.start()
  blocked = true
  const started = Date.now()
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.ok(Date.now() - started < 200)
  assert.equal(entered, true)
  assert.equal(status.state, "ready", "the previous admitted context is not yet replaced")
  assert.equal(status.admission.writes, "refused", "pending resolution is not dispatch authority")
  await session.dispose()
  release()
  await session.admission.idle()
  assert.equal(connects, 1, "no search engine can start after resolver disposal")
  assert.equal(session.context.search, null)
})

test("same-path activation and person changes invalidate cached ownership", async (t) => {
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  let activationStatus = { owner: "before" }
  let person = null
  let slow = false
  let release
  const args = { person }
  const runtime = fakeRuntime({
    callTool: async ({ person, statusContext }) => {
      if (slow) await new Promise((resolve) => { release = resolve })
      return { content: [{ type: "text", text: JSON.stringify({ person, activation: statusContext.activation }) }] }
    },
    verifyAuthority: async () => ({ mode: "workspace" }),
  })
  const { session, base } = await makeSession(t, {
    args, runtime, resolveInputs: async () => inputs({ root: path.join(base, "a"), activationStatus }),
  })
  await session.start()
  const before = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(before.activation.owner, "before")
  activationStatus = { owner: "after" }
  slow = true
  const next = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(next.activation?.owner, undefined, "no cached previous activation")
  assert.equal(next.detail_pending, true)
  release()
  await flush()
  slow = false
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).activation.owner, "after")
  args.person = "other"
  const refused = await session.callTool({ name: "task_update" })
  assert.equal(refused.isError, true, "old workspace authority cannot authorize a new person")
  assert.equal(session.context.person, null)
})

test("losing the established context does not select another fallback on repeated gates", async (t) => {
  let lost = false
  const { session, base } = await makeSession(t, {
    resolveInputs: async () => ({
      ...inputs({ root: path.join(base, lost ? "fallback" : "intended") }),
      root: { root: path.join(base, lost ? "fallback" : "intended"), source: lost ? "home_fallback" : "activation-config" },
    }),
  })
  await session.start()
  lost = true
  for (let i = 0; i < 2; i += 1) {
    const refusal = await session.callTool({ name: "task_update" })
    assert.equal(refusal.isError, true)
    assert.equal(payload(refusal).code, "root_unavailable")
    assert.equal(session.context.root, null)
  }
  lost = false
  assert.equal(payload(await session.callTool({ name: "task_update" })).tool, "task_update")
})

// "launch-folder" stands for the resolver's bare launch folder: source "host-project" with `hint: true`.
const rootOf = (root, source) => source === "launch-folder" ? { root, source: "host-project", hint: true } : { root, source }

test("root replacement requires intent at least as strong, not merely another folder", async (t) => {
  for (const [previous, incoming, allowed] of [
    ["host-project", "host-project", false],
    ["env:DESK", "host-project", true],
    ["activation-config", "host-project", true],
    ["host-project", "activation-config", false],
    // A bare launch folder (`hint`) ranks below the saved binding and $DESK, and never replaces another launch folder.
    ["activation-config", "launch-folder", false],
    ["env:DESK", "launch-folder", false],
    ["launch-folder", "launch-folder", false],
    ["launch-folder", "activation-config", true],
    ["home_fallback", "launch-folder", true],
    ["activation-config", "env:DESK", false],
    ["activation-config", "host-session-root", true],
    ["host-session-root", "explicit-root", true],
    ["home_fallback", "host-project", true],
    ["activation-config", "unknown-source", false],
  ]) {
    let changed = false
    const { session, base, runtime } = await makeSession(t, {
      resolveInputs: async () => ({
        ...inputs({ root: path.join(base, changed ? "b" : "a") }),
        root: rootOf(path.join(base, changed ? "b" : "a"), changed ? incoming : previous),
      }),
    })
    await session.start()
    changed = true
    const result = await session.callTool({ name: "task_update" })
    assert.equal(result.isError === true, !allowed, `${previous} -> ${incoming}`)
    assert.equal(runtime.calls.length, allowed ? 1 : 0)
    if (allowed) assert.equal(session.context.root.root, path.join(base, "b"))
    else assert.equal(payload(result).code, "root_unavailable")
  }
})

test("same-path stronger intent is retained without repeating authority admission", async (t) => {
  let source = "home_fallback"
  let changed = false
  let connects = 0
  const { session, base } = await makeSession(t, {
    resolveInputs: async () => ({
      ...inputs({ root: path.join(base, changed ? "b" : "a") }),
      root: { root: path.join(base, changed ? "b" : "a"), source },
    }),
    runtime: fakeRuntime({ createSearchEngine: () => {
      connects += 1
      return fakeEngine()
    } }),
  })
  await session.start()
  source = "activation-config"
  assert.equal((await session.callTool({ name: "desk_search" })).isError, undefined)
  assert.equal(connects, 1)
  assert.equal(session.context.root.source, "activation-config")
  changed = true
  source = "env:DESK"
  assert.equal((await session.callTool({ name: "task_update" })).isError, true)
  assert.equal(connects, 1, "weaker evidence cannot start a new search engine")
})

test("a thrown resolver drops authority and old cached detail, retaining the current diagnostic", async (t) => {
  let thrown = false
  const { session, base } = await makeSession(t, {
    resolveInputs: async () => {
      if (thrown) throw new Error("current resolver failure")
      return inputs({ root: path.join(base, "a") })
    },
  })
  await session.start()
  await session.callTool({ name: "desk_status", input: { detail: true } })
  thrown = true
  const result = await session.callTool({ name: "task_update" })
  assert.equal(result.isError, true)
  assert.equal(payload(result).code, "admission_exception")
  assert.equal(session.context.authorityAdmitted, false)
  assert.equal(session.context.root, null)
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).observed.message, "current resolver failure")
})

test("disposal while authority is being verified starts no search engine", async (t) => {
  let entered = false
  let release
  let started = 0
  const { session } = await makeSession(t, {
    // The attempt is held on purpose; the late completion is what this test checks.
    disposeAdmissionWaitMs: 0,
    runtime: fakeRuntime({
      verifyAuthority: async () => {
        entered = true
        await new Promise((resolve) => { release = resolve })
        return { mode: "workspace" }
      },
      createSearchEngine: () => {
        started += 1
        return fakeEngine()
      },
    }),
  })
  const pending = session.start()
  await waitUntil(() => entered)
  await session.dispose()
  release()
  await pending
  assert.equal(started, 0)
  assert.equal(session.context.search, null)
  assert.equal((await session.callTool({ name: "desk_doctor" })).isError, true)
  assert.equal((await session.callTool({ name: "task_update" })).isError, true)
  session.recordException("late_failure", new Error("disposed exception"))
})

test("disposal during branch inspection cannot start a search engine", async (t) => {
  let entered = false
  let release
  let connects = 0
  const { session } = await makeSession(t, {
    // The attempt is held on purpose; the late completion is what this test checks.
    disposeAdmissionWaitMs: 0,
    inputs: { stateBranch: "main" },
    git: async () => {
      entered = true
      await new Promise((resolve) => { release = resolve })
      return { ok: false, stdout: "" }
    },
    runtime: fakeRuntime({ createSearchEngine: () => {
      connects += 1
      return fakeEngine()
    } }),
  })
  const pending = session.start()
  await waitUntil(() => entered)
  await session.dispose()
  release()
  await pending
  assert.equal(connects, 0)
})

test("unreadable configured destinations never recommend bootstrap, clone, rebind or override", async (t) => {
  let error
  const { session } = await makeSession(t, { resolveInputs: async () => ({ rootError: error }) })
  for (const source of ["activation-config", "env:DESK"]) {
    error = { code: "DESK_ROOT_UNAVAILABLE", message: "configured root cannot be read",
      source, path: "/known", problem: "cannot be read", activation_config: "/binding" }
    const result = payload(await session.callTool({ name: "task_update" }))
    assert.equal(result.code, "root_unavailable")
    assert.doesNotMatch(result.fix, /bootstrap|clone|rebind|override/u)
    assert.match(result.fix, /Restore access/u)
  }
  for (const [code, message] of [
    ["desk_worktree_unavailable", "Reopen the registered desk with its roster available: Desk cannot verify this linked checkout."],
    ["root_unavailable", "Reopen the original desk and call desk_status. Desk cannot verify this session's original destination."],
  ]) {
    error = { code, source: "env:DESK", path: "/known", message }
    for (const detail of [true, false]) {
      const result = payload(await session.callTool({ name: "desk_status", arguments: { detail } }))
      assert.equal(result.fix, message)
    }
  }
})

test("hosted refusals run before revalidation, and a named provider is still enforced", async (t) => {
  const hosted = await makeSession(t, { env: { DESK_HOSTED: "1" } })
  assert.equal(payload(await hosted.session.callTool({ name: "desk_recall" })).code, "hosted_unavailable")
  let calls = 0
  const provider = await makeSession(t, {
    inputs: { policy: { ...unsupported, authority_provider: "fixture" } },
    authorityProviders: { fixture: async () => {
      calls += 1
      return { mode: "workspace" }
    } },
  })
  await provider.session.start()
  assert.equal((await provider.session.callTool({ name: "task_update" })).isError, undefined)
  assert.equal(calls, 1)
})

test("hosted Desk's search engine embeds nothing and keeps its index out of the desk it watches", async (t) => {
  const engines = []
  const { session, root } = await makeSession(t, {
    env: { DESK_HOSTED: "1" },
    inputs: { policy: { ...unsupported, semantic: "background" } },
    runtime: fakeRuntime({ createSearchEngine: (options) => { engines.push(options); return fakeEngine(options) } }),
  })
  assert.equal((await session.start()).state, "ready")
  assert.equal(engines[0].semantic, "unsupported")
  assert.equal(engines[0].linkedWorktree, false)
  assert.match(path.relative(root, engines[0].stateDir), /^\.\.[/\\]state[/\\]search[/\\]/u)
})

test("the search engine starts warming on a later turn, and not for a context that changed first", async (t) => {
  const warmed = []
  const { session } = await makeSession(t, {
    inputs: { policy: { ...unsupported, semantic: "required" } },
    runtime: fakeRuntime({ createSearchEngine: ({ deskRoot, semantic }) => fakeEngine({ deskRoot, semantic, warm() { warmed.push(semantic) } }) }),
  })
  assert.equal((await session.start()).state, "ready")
  assert.equal(session.context.search.semantic, "required", "the policy's semantic mode reaches the engine")
  assert.deepEqual(warmed, [], "not in the same turn as the transition to ready")
  session.recordException("uncaught_exception", new Error("boom"))
  assert.equal(session.context.search, null, "an exception drops the engine")
  await flush()
  assert.deepEqual(warmed, [], "an engine dropped before its turn never warms")
  assert.equal((await session.admission.refresh({ force: true })).state, "ready")
  assert.notEqual(session.context.search, null, "re-admission starts a new engine")
  await flush()
  assert.deepEqual(warmed, ["required"])
})

test("focus refuses a settled root-resolution failure without invoking the runtime", async (t) => {
  const { session, runtime } = await makeSession(t, {
    resolveInputs: async () => ({ rootError: { code: "DESK_ROOT_UNAVAILABLE", path: "/missing" } }),
  })
  const result = await session.callTool({ name: "task_focus" })
  assert.equal(result.isError, true)
  assert.equal(payload(result).code, "root_unavailable")
  assert.deepEqual(runtime.calls, [])
})

test("a resolver rejection after disposal cannot publish a new last-start record", async (t) => {
  let reject
  const { session, base } = await makeSession(t, {
    // The attempt is held on purpose; the late completion is what this test checks.
    disposeAdmissionWaitMs: 0,
    resolveInputs: () => new Promise((resolve, fail) => { reject = fail }),
  })
  const pending = session.start()
  await flush()
  await session.lastStartWritten()
  const file = path.join(base, "state", "last-start.json")
  const before = readFileSync(file, "utf8")
  await session.dispose()
  reject(new Error("late resolver rejection"))
  await pending
  assert.equal(readFileSync(file, "utf8"), before)
})

test("a bare runtime failure records null remediation without inventing an override", async (t) => {
  const { session, base } = await makeSession(t, {
    loadRuntime: async () => ({ outcome: { state: "degraded", code: "fixture_failure" } }),
  })
  assert.equal((await session.start()).fix, null)
  await session.lastStartWritten()
  const record = JSON.parse(readFileSync(path.join(base, "state", "last-start.json"), "utf8"))
  assert.equal(record.state, "degraded:fixture_failure")
  assert.equal(record.fix, null)
})

test("replacing a root cancels its queued HEAD revalidation", async (t) => {
  let destination
  let callback
  let resolutions = 0
  const { session, base } = await makeSession(t, {
    inputs: { stateBranch: "main" },
    git: scriptedGit({ branch: "main", onRemote: true }),
    watch: (dir, options, onChange) => { callback = onChange; return quietWatch() },
    resolveInputs: async () => {
      resolutions += 1
      return inputs({ root: destination ?? path.join(base, "a"), stateBranch: "main" })
    },
  })
  await session.start()
  callback("change", "HEAD")
  destination = path.join(base, "b")
  await session.admission.refresh({ force: true })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(resolutions, 2)
})

test("status cannot stamp ownership ready while replacement authority is still being acquired", async (t) => {
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  let destination
  let entered = false
  let release
  let block = false
  const { session, base } = await makeSession(t, {
    resolveInputs: async () => inputs({ root: destination ?? path.join(base, "a") }),
    runtime: fakeRuntime({ verifyAuthority: async () => {
      if (block) {
        entered = true
        await new Promise((resolve) => { release = resolve })
      }
      return { mode: "workspace" }
    } }),
  })
  await session.start()
  destination = path.join(base, "b")
  block = true
  const update = session.callTool({ name: "task_update" })
  await waitUntil(() => entered)
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(status.state, "admitting")
  assert.equal(status.admission.writes, "refused")
  release()
  assert.equal((await update).isError, undefined)
})

test("a same-context cached status marks pending destination verification without claiming write availability", async (t) => {
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  let blocked = false
  let slowStatus = false
  let release
  let complete
  const { session, base } = await makeSession(t, {
    resolveInputs: async () => {
      if (blocked) await new Promise((resolve) => { release = resolve })
      return inputs({ root: path.join(base, "a") })
    },
    runtime: fakeRuntime({ callTool: async ({ deskRoot }) => {
      if (slowStatus) await new Promise((resolve) => { complete = resolve })
      return { content: [{ type: "text", text: JSON.stringify({ root: { path: deskRoot } }) }] }
    } }),
  })
  await session.start()
  await session.callTool({ name: "desk_status", input: { detail: true } })
  blocked = true
  const computedFrom = new Date().toISOString()
  const current = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.match(current.status_detail, /currently admitted context.*Destination verification is pending/u)
  assert.ok(Date.parse(current.status_detail_from) >= Date.parse(computedFrom),
    "pending same-context detail must retain its actual runtime computation timestamp")
  assert.ok(Date.parse(current.status_detail_from) <= Date.now())
  assert.equal(current.admission.writes, "refused")
  slowStatus = true
  const cached = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.match(cached.status_detail, /cached:.*Destination verification is pending/u)
  assert.equal(cached.status_detail_from, current.status_detail_from,
    "a later caller must retain the original computation timestamp, not stamp cached detail fresh")
  assert.equal(cached.admission.writes, "refused")
  release()
  complete()
  await session.admission.idle()
})

test("pending destination resolution without completed status proof never invents a cache timestamp", async (t) => {
  const keepAlive = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(keepAlive))
  let blocked = false
  let release
  let complete
  const { session, base } = await makeSession(t, {
    resolveInputs: async () => {
      if (blocked) await new Promise((resolve) => { release = resolve })
      return inputs({ root: path.join(base, "a") })
    },
    runtime: fakeRuntime({ callTool: async ({ deskRoot }) => {
      await new Promise((resolve) => { complete = resolve })
      return { content: [{ type: "text", text: JSON.stringify({ root: { path: deskRoot } }) }] }
    } }),
  })
  await session.start()
  blocked = true
  const pending = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(pending.detail_pending, true)
  assert.equal(pending.status_detail_from, undefined)
  assert.match(pending.status_detail, /^unavailable: no completed same-context/u)
  assert.equal(pending.root, undefined, "no root is named while the destination is being verified")
  assert.equal(pending.admission.writes, "refused")
  release()
  complete()
  await session.admission.idle()
})

test("runtime failures stop admission and the runtime is loaded only once", async (t) => {
  let loads = 0
  const { session } = await makeSession(t, {
    loadRuntime: async () => {
      loads += 1
      return loads === 1
        ? { outcome: { state: "degraded", code: "artifact_integrity_invalid", fix: "refresh", diagnostic: { reason: "missing_pack" } } }
        : { runtimeServer: fakeRuntime(), runtimeStatus: {} }
    },
  })
  assert.equal((await session.admission.refresh()).state, "degraded:artifact_integrity_invalid")
  assert.equal(payload(await session.callTool({ name: "desk_search" })).tool, "desk_search", "the gate retried admission, which now loads the runtime")
  await session.admission.refresh({ force: true })
  assert.equal(loads, 2)
})

test("authority failures refuse writes; a search engine that cannot start keeps authority, so writes still reach the files", async (t) => {
  const personPolicy = await makeSession(t, { inputs: { policy: { ...unsupported, write_authority: "person" } } })
  const refused = await personPolicy.session.admission.refresh()
  assert.equal(refused.code, "authority_invalid")
  assert.equal(requirementMet("write", personPolicy.session.context), false)
  assert.equal(requirementMet("read", personPolicy.session.context), true)
  assert.match(refused.fix, /reconnect the Desk MCP server/u, "a --person fix says it needs a reconnect")
  let thrown = Object.assign(new Error("better_sqlite3.node could not be loaded"), { code: "ERR_DLOPEN_FAILED", diagnostic: { expected: 1 } })
  const runtime = fakeRuntime({ createSearchEngine: () => { if (thrown) throw thrown; return fakeEngine() } })
  const { session } = await makeSession(t, { runtime })
  const snapshot = await session.admission.refresh({ force: true })
  assert.equal(snapshot.code, "search_unavailable")
  assert.match(snapshot.summary, /better_sqlite3\.node could not be loaded/u)
  assert.match(snapshot.fix, /read the files directly/u)
  assert.deepEqual(snapshot.diagnostic.observed.diagnostic, { expected: 1 })
  assert.equal(requirementMet("write", session.context), true)
  assert.equal(requirementMet("search", session.context), false)
  const write = await session.callTool({ name: "task_create" })
  assert.equal(payload(write).tool, "task_create")
  assert.equal(runtime.calls.at(-1).search, null, "without a search engine the write changes only its files")
  assert.equal(payload(await session.callTool({ name: "desk_doctor", input: { reindex: true } })).code, "search_unavailable")
  thrown = null
  assert.equal((await session.admission.refresh({ force: true })).state, "ready", "the next attempt starts it")
  assert.notEqual(session.context.search, null)
})

test("an authority check that fails, or that returns contradicting authority, admits nothing", async (t) => {
  const failing = await makeSession(t, { runtime: fakeRuntime({ verifyAuthority: async () => { throw new Error("provider unreachable") } }) })
  const failed = await failing.session.admission.refresh()
  assert.equal(failed.code, "admission_exception")
  assert.match(failed.summary, /provider unreachable/u)
  assert.equal(failing.session.context.authorityAdmitted, false)
  assert.equal(failing.session.context.search, null)
  const contradicting = await makeSession(t, {
    args: { person: "ari" },
    runtime: fakeRuntime({ verifyAuthority: async () => ({ mode: "workspace" }) }),
  })
  assert.equal((await contradicting.session.admission.refresh()).code, "authority_invalid")
  assert.equal(contradicting.session.context.authorityAdmitted, false)
  assert.equal(contradicting.session.context.search, null)
})

test("refusals while admitting explain that Desk is still admitting", async (t) => {
  const timers = { setTimeout: (callback) => { setImmediate(callback); return 1 }, clearTimeout: () => {} }
  const { session } = await makeSession(t, { timers, disposeAdmissionWaitMs: 0, loadRuntime: () => new Promise(() => {}) })
  const refused = payload(await session.callTool({ name: "desk_search" }))
  assert.equal(refused.code, "admitting")
  assert.match(refused.summary, /still starting.*loading Desk/u)
  assert.match(refused.fix, /not dispatched or saved/u)
})

test("under the idle proxy a refusal and desk_status ask for this server to be kept, and for a new one only once the start has passed its own limit (#4199)", async (t) => {
  const loading = Promise.withResolvers()
  let asked = 0
  const kept = []
  const { session } = await makeSession(t, {
    loadRuntime: () => loading.promise,
    timers: { setTimeout: setImmediate, clearTimeout: clearImmediate },
    disposeAdmissionWaitMs: 0,
    replaceStalled: { afterMs: 120_000, ask: () => { asked += 1 }, keep: (until) => { kept.push(until > 0) } },
  })
  t.after(() => loading.resolve({ runtimeServer: fakeRuntime(), runtimeStatus: {} }))
  void session.start()
  await waitUntil(() => session.context.phase?.name === "loading_runtime")
  const startedAgo = (ms) => { session.context.phase.since = new Date(Date.now() - ms).toISOString() }
  startedAgo(90_000)
  for (const name of ["task_update", "desk_status"]) assert.match(payload(await session.callTool({ name, input: harbor })).fix, /retry it then/u)
  assert.deepEqual({ asked, kept }, { asked: 0, kept: [true, true] })
  startedAgo(121_000)
  for (const [count, name] of [[1, "task_update"], [2, "desk_status"]]) {
    assert.match(payload(await session.callTool({ name, input: harbor })).summary, /Desk is restarting itself now/u)
    assert.deepEqual({ asked, kept }, { asked: count, kept: [true, true] })
  }
})

// A session whose start waits for `finish()`, and what it told the idle proxy to do: `kept` says whether to keep this server, `holds` until when and for which calls, `asked` what each request for a new server handed over.
async function heldSession(t, loadRuntime, { runtime = fakeRuntime(), replaceStalled } = {}) {
  const kept = []
  const holds = []
  const asked = []
  const loading = Promise.withResolvers()
  const finish = () => loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
  const { session } = await makeSession(t, {
    runtime,
    loadRuntime: loadRuntime ?? (() => loading.promise),
    timers: { setTimeout: setImmediate, clearTimeout: clearImmediate },
    disposeAdmissionWaitMs: 0,
    replaceStalled: {
      afterMs: 120_000,
      ask: (owed) => { asked.push(owed) },
      keep: (until, owed) => { kept.push(until > 0); holds.push({ until, calls: owed.calls.length, start: owed.start }) },
      ...replaceStalled,
    },
  })
  t.after(finish)
  void session.start()
  await waitUntil(() => session.context.phase?.name === "loading_runtime")
  return { session, kept, holds, asked, finish, ready: () => waitUntil(() => session.admission.snapshot().state === "ready" && session.context.phase === null) }
}

test("under the idle proxy a server is kept until the refused tool is called again, whatever else is called meanwhile (#4199)", async (t) => {
  const { session, kept, finish, ready } = await heldSession(t)
  await session.callTool({ name: "task_update", input: harbor })
  assert.equal(kept.at(-1), true)
  finish()
  await ready()
  for (const name of ["desk_skill", "desk_status", "desk_search"]) await session.callTool({ name, input: { query: "harbor" } })
  assert.equal(kept.includes(false), false, "the refused write has not been sent again yet")
  for (let i = 0; i < 2; i += 1) await session.callTool({ name: "task_update", input: harbor })
  assert.deepEqual(kept.filter((waiting) => !waiting), [false], "the hold ends once")
  assert.equal(kept.at(-1), false)
})

test("under the idle proxy desk_status keeps a server only until its start ends (#4199)", async (t) => {
  const { session, kept, finish, ready } = await heldSession(t)
  await session.callTool({ name: "desk_status", input: {} })
  assert.deepEqual(kept, [true])
  finish()
  await ready()
  assert.deepEqual(kept, [true, false])
})

test("under the idle proxy a full desk_status that is still being worked out keeps the server only until that work ends, whether or not anyone asks again (#4475)", async (t) => {
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const runtime = fakeRuntime()
  const kept = []
  const { session } = await makeSession(t, { runtime, replaceStalled: { afterMs: 120_000, ask() {}, keep: (until) => { kept.push(until > 0) } } })
  await session.admission.refresh()
  const work = Promise.withResolvers()
  runtime.callTool = () => work.promise
  const status = async (input) => payload(await session.callTool({ name: "desk_status", input }))
  assert.equal((await status({})).detail_pending, true)
  assert.deepEqual(kept, [], "a quick look at the state keeps nothing")
  assert.equal((await status({ detail: true })).detail_pending, true)
  assert.deepEqual(kept, [true])
  work.resolve({ content: [{ type: "text", text: JSON.stringify({ status: "ok", local_db: { state: "worked out" } }) }] })
  await flush()
  assert.deepEqual(kept, [true, false], "nobody has asked again, and the server can go idle")
  assert.equal((await status({ detail: true })).local_db.state, "worked out")
  assert.deepEqual(kept, [true, false])
})

for (const changed of [true, false]) {
  test(`under the idle proxy a recheck that finds the settings ${changed ? "changed ends the hold with the status work it cancels" : "unchanged leaves that work and its hold alone"} (#4475)`, async (t) => {
    const keepAlive = setInterval(() => {}, 1000)
    t.after(() => clearInterval(keepAlive))
    const runtime = fakeRuntime()
    const kept = []
    let policy
    const { session, root } = await makeSession(t, {
      runtime, resolveInputs: async () => inputs({ root, policy }),
      replaceStalled: { afterMs: 120_000, ask() {}, keep: (until) => { kept.push(until > 0) } },
    })
    await session.admission.refresh()
    runtime.callTool = () => new Promise(() => {})
    assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).detail_pending, true)
    assert.deepEqual(kept, [true])
    if (changed) policy = { ...unsupported, changed: true }
    await session.admission.refresh({ force: true })
    assert.equal(kept.at(-1), !changed)
  })
}

test("under the idle proxy a full desk_status asked for during a start keeps the server only until that start ends (#4475)", async (t) => {
  const { session, kept, finish, ready } = await heldSession(t)
  await session.callTool({ name: "desk_status", input: { detail: true } })
  finish()
  await ready()
  assert.deepEqual([kept[0], kept.at(-1)], [true, false])
})

test("under the idle proxy a full desk_status asked for during a start that fails keeps nothing once it has failed (#4475)", async (t) => {
  const failing = Promise.withResolvers()
  const { session, kept } = await heldSession(t, () => failing.promise)
  await session.callTool({ name: "desk_status", input: { detail: true } })
  assert.deepEqual(kept, [true])
  failing.reject(new Error("the runtime is broken"))
  await waitUntil(() => session.context.startupDone && session.context.phase === null)
  assert.equal(kept.at(-1), false)
})

test("under the idle proxy a full desk_status given while the branch is checked again keeps nothing (#4475)", async (t) => {
  const kept = []
  const git = scriptedGit({ branch: "main", onRemote: true })
  let checking = null
  const { session } = await makeSession(t, {
    inputs: { stateBranch: "main" }, watch: quietWatch,
    git: async (options) => { await checking?.promise; return git(options) },
    replaceStalled: { afterMs: 120_000, ask() {}, keep: (until) => { kept.push(until > 0) } },
  })
  await session.start()
  await waitUntil(() => session.admission.snapshot().state === "ready" && session.context.phase === null)
  checking = Promise.withResolvers()
  void session.admission.refresh({ force: true })
  await waitUntil(() => session.context.phase?.name === "inspecting_state_branch")
  const reply = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.deepEqual([reply.state, reply.detail_pending, reply.tool], ["admitting", undefined, "desk_status"])
  checking.resolve()
  await waitUntil(() => session.context.phase === null)
  assert.notEqual(kept.at(-1), true)
})

test("under the idle proxy a call refused while a failed start is tried again keeps the server, or gets a new one when that try is stuck (#4199, #4474)", async (t) => {
  const again = Promise.withResolvers()
  let attempts = 0
  const { session, kept, asked } = await heldSession(t, () => {
    attempts += 1
    return attempts === 1 ? { outcome: { state: "degraded", code: "fixture_failure" } } : again.promise
  })
  t.after(() => again.resolve({ runtimeServer: fakeRuntime(), runtimeStatus: {} }))
  await waitUntil(() => attempts === 2 && session.context.phase?.name === "loading_runtime")
  const call = async (name = "task_update") => payload(await session.callTool({ name, input: harbor }))
  const early = await call()
  assert.equal(early.code, "admitting")
  assert.match(early.fix, /keeps this server running for that call/u)
  assert.deepEqual({ kept, asked }, { kept: [true], asked: [] })
  session.context.phase.since = new Date(Date.now() - 121_000).toISOString()
  const late = await call()
  assert.equal(late.code, "admitting")
  assert.match(late.fix, /replacing this server now/u)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].calls.length, 1)
  assert.ok(asked[0].start > Date.now(), "the new server is kept until its start ends")
  assert.match((await call("desk_status")).fix, /replacing this server now/u)
  assert.equal(asked.length, 2)
  assert.deepEqual(kept, [true], "nothing takes the request back while the step is stuck")
  again.resolve({ runtimeServer: fakeRuntime(), runtimeStatus: {} })
  await waitUntil(() => kept.length > 1)
  assert.equal(kept.at(-1), true, "the step ended after all, so this server is kept for the call instead")
})

test("under the idle proxy a call refused because the start failed keeps the server for the retry Desk makes by itself (#4474)", async (t) => {
  const again = Promise.withResolvers()
  const started = Promise.withResolvers()
  let slow = false
  const { session, kept } = await heldSession(t, async () => {
    await started.promise
    return slow ? again.promise : { outcome: { state: "degraded", code: "fixture_failure", fix: "Wait for Desk." } }
  })
  started.resolve()
  t.after(() => again.resolve({ runtimeServer: fakeRuntime(), runtimeStatus: {} }))
  await waitUntil(() => session.admission.snapshot().code === "fixture_failure")
  const call = async (name) => payload(await session.callTool({ name, input: harbor }))
  let refused
  for (let tries = 0; tries < 50 && refused?.code !== "fixture_failure"; tries += 1) refused = await call("task_update")
  assert.equal(refused.code, "fixture_failure")
  assert.equal(refused.restarting, false)
  assert.match(refused.fix, /^Wait for Desk\..*keeps this server running for that call/u)
  assert.equal(kept.at(-1), true)
  slow = true
  await waitUntil(() => session.admission.running && session.context.phase?.name === "loading_runtime")
  const status = await call("desk_status")
  assert.match(status.fix, /keeps this server running/u, "desk_status says so too while the retry runs")
  assert.equal(kept.includes(false), false)
})

test("under the idle proxy a refused desk_doctor repair is no longer owed once it is sent again (#4474)", async (t) => {
  let broken = true
  const runtime = fakeRuntime({ createSearchEngine: () => { if (broken) throw new Error("no search yet"); return fakeEngine() } })
  const { session, holds, finish } = await heldSession(t, undefined, { runtime })
  finish()
  await waitUntil(() => session.admission.snapshot().code === "search_unavailable" && session.context.phase === null)
  const reindexUntil = async (code) => {
    let reply
    for (let tries = 0; tries < 50 && (tries === 0 || reply.code !== code); tries += 1) reply = payload(await session.callTool({ name: "desk_doctor", input: { reindex: true, format: "full" } }))
    assert.equal(reply.code, code)
  }
  await reindexUntil("search_unavailable")
  assert.equal(holds.at(-1).calls, 1)
  broken = false
  void session.admission.refresh({ force: true })
  await waitUntil(() => session.admission.snapshot().state === "ready" && session.context.phase === null)
  await reindexUntil(undefined)
  assert.equal(holds.at(-1).calls, 0)
})

test("under the idle proxy each refused call keeps the server until it is sent again itself or 30 minutes pass (#4474)", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const { session, holds, finish, ready } = await heldSession(t)
  const call = (input) => session.callTool({ name: "task_update", input })
  const mine = { ...harbor, log: "mine" }
  const theirs = { ...harbor, log: "theirs" }
  await call(mine)
  const minesLimit = now + 30 * 60_000
  now += 60_000
  await call(theirs)
  await call(theirs)
  assert.deepEqual(holds.at(-1), { until: now + 30 * 60_000, calls: 2, start: 0 }, "the second try of a call takes the place of its first")
  finish()
  await ready()
  await call({ log: "theirs", slug: harbor.slug, track: harbor.track })
  assert.deepEqual(holds.at(-1), { until: minesLimit, calls: 1, start: 0 }, "another call of the same tool is still owed, for as long as it was")
  await call({ ...harbor, log: "neither" })
  assert.equal(holds.at(-1).calls, 1)
  now = minesLimit
  await session.callTool({ name: "desk_search", input: { query: "harbor" } })
  assert.equal(holds.at(-1).until, 0, "a call that never comes back is let go")
})

test("under the idle proxy a server that replaces a stuck one takes over what it owed (#4474)", async (t) => {
  const until = Date.now() + 20 * 60_000
  const first = await heldSession(t)
  await first.session.callTool({ name: "task_update", input: harbor })
  first.session.context.phase.since = new Date(Date.now() - 121_000).toISOString()
  await first.session.callTool({ name: "task_update", input: { ...harbor, log: "second" } })
  const owed = JSON.parse(JSON.stringify(first.asked[0]))
  assert.equal(owed.calls.length, 2)
  owed.calls[0][1] = until
  const next = await heldSession(t, undefined, { replaceStalled: { owed } })
  assert.deepEqual(next.holds, [{ until: Math.max(owed.start, owed.calls[1][1]), calls: 2, start: owed.start }], "before any call reaches it")
  next.finish()
  await next.ready()
  assert.equal(next.holds.at(-1).start, 0)
  await next.session.callTool({ name: "task_update", input: { ...harbor, log: "second" } })
  assert.deepEqual(next.holds.at(-1), { until, calls: 1, start: 0 })
  await next.session.callTool({ name: "task_update", input: harbor })
  assert.equal(next.holds.at(-1).until, 0)
})

test("a five-minute startup step finishes however far apart the retries are, and the refused write runs once (#4474)", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const runtime = fakeRuntime()
  const { session, kept, asked, finish, ready } = await heldSession(t, undefined, { runtime, replaceStalled: { afterMs: replaceAfterMs(0) } })
  session.context.phase.since = new Date(now).toISOString()
  const call = () => session.callTool({ name: "task_update", input: harbor })
  for (const wait of [1_000, 59_000, 120_000, 119_000]) {
    now += wait
    const refused = payload(await call())
    assert.equal(refused.restarting, false)
    assert.match(refused.fix, /keeps this server running/u)
  }
  finish()
  await ready()
  assert.deepEqual(asked, [])
  assert.equal(kept.at(-1), true)
  assert.equal((await call()).isError, undefined)
  assert.deepEqual(runtime.calls.map(({ name }) => name), ["task_update"])
  assert.equal(kept.at(-1), false)
})

test("under the idle proxy a call the host gave up on before the start began keeps the server too (#4199)", async (t) => {
  const kept = []
  const { session } = await makeSession(t, { replaceStalled: { afterMs: 120_000, ask() {}, keep: (until) => { kept.push(until > 0) } } })
  const abort = new AbortController()
  abort.abort()
  assert.equal(payload(await session.callTool({ name: "task_update", input: harbor, signal: abort.signal })).code, "cancelled")
  await session.start()
  assert.deepEqual(kept, [true])
  await session.callTool({ name: "task_update", input: harbor })
  assert.deepEqual(kept, [true, false])
})

test("under the idle proxy a call the host gave up on during the start keeps the server too (#4199)", async (t) => {
  const { session, kept, finish, ready } = await heldSession(t)
  const abort = new AbortController()
  abort.abort()
  assert.equal(payload(await session.callTool({ name: "task_update", input: harbor, signal: abort.signal })).code, "cancelled")
  assert.deepEqual(kept, [true])
  finish()
  await ready()
  assert.deepEqual(kept, [true])
})

test("a forty-minute startup refusal names the step, and reconnecting writes the entry exactly once", async (t) => {
  const { task_update } = await import("../../../../../plugins/desk/mcp/src/tools/task.js")
  const fixture = await makeGitDesk()
  fixtureGit(fixture.desk, "config", "user.name", "Desk Test")
  fixtureGit(fixture.desk, "config", "user.email", "desk-test@example.invalid")
  const calls = []
  const runtime = fakeRuntime({ callTool: async (call) => {
    calls.push(call.input.note)
    const result = await task_update({ ...call, schedulePush() {} })
    return { content: [{ type: "text", text: JSON.stringify(result) }] }
  } })
  const resolveInputs = async () => inputs({ root: fixture.desk })
  const loading = Promise.withResolvers()
  const { session } = await makeSession(t, {
    runtime, resolveInputs,
    loadRuntime: () => loading.promise,
    timers: { setTimeout: setImmediate, clearTimeout: clearImmediate },
    disposeAdmissionWaitMs: 0,
  })
  t.after(() => loading.resolve({ runtimeServer: runtime, runtimeStatus: {} }))
  const started = session.start()
  await waitUntil(() => session.context.phase?.name === "loading_runtime")
  session.context.phase.since = new Date(Date.now() - 40 * 60 * 1000).toISOString()
  const input = { ...harbor, note: "Delayed session progress" }
  const refused = await session.callTool({ name: "task_update", input })
  assert.equal(refused.isError, true)
  const refusal = payload(refused)
  assert.equal(refusal.code, "admitting")
  assert.equal(refusal.phase, "loading_runtime")
  assert.match(refusal.summary, /loading Desk, 240\d s so far/u)
  assert.match(refusal.fix, /Reconnect this session's Desk MCP server.*send the refused call again/u)
  assert.match(refusal.fix, /not dispatched or saved/u)
  assert.deepEqual(calls, [])
  const doctor = payload(await session.callTool({ name: "desk_doctor" }))
  assert.equal(doctor.code, "admitting")
  assert.match(doctor.summary, /240\d s so far.*desk_doctor needs a verified desk destination and was not run/u)
  for (const detail of [false, true]) {
    const status = payload(await session.callTool({ name: "desk_status", input: { detail } }))
    assert.equal(status.state, "admitting")
    assert.match(status.summary, /loading Desk, 240\d s so far/u)
    assert.match(status.fix, /A refused call saved nothing/u)
    assert.doesNotMatch(status.summary + status.fix, /again in about|retry it then/u)
  }

  const control = await makeSession(t, { runtime, resolveInputs })
  await control.session.start()
  assert.equal(payload(await control.session.callTool({
    name: "task_update", input: { ...harbor, note: "Other session progress" },
  })).status, "updated")
  await session.dispose()
  const reconnected = await makeSession(t, { runtime, resolveInputs })
  await reconnected.session.start()
  assert.equal(payload(await reconnected.session.callTool({ name: "task_update", input })).status, "updated")
  loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
  await started
  assert.deepEqual(calls, ["Other session progress", "Delayed session progress"])
  const card = readFileSync(path.join(fixture.desk, "ops", "harbor-lights", "task.md"), "utf8")
  assert.equal(card.split("Delayed session progress").length - 1, 1)
  assert.equal(card.split("Other session progress").length - 1, 1)
  assert.equal(fixtureGit(fixture.desk, "show", "HEAD:ops/harbor-lights/task.md"), card.trim())
})

test("without a focus handoff, the first write refuses a binding that changes while loading the runtime", async (t) => {
  const { task_update } = await import("../../../../../plugins/desk/mcp/src/tools/task.js")
  const fixture = await makeGitDesk()
  const other = path.join(fixture.root, "other")
  fixtureGit(fixture.root, "clone", fixture.origin, other)
  for (const root of [fixture.desk, other]) {
    fixtureGit(root, "config", "user.name", "Desk Test")
    fixtureGit(root, "config", "user.email", "desk-test@example.invalid")
  }
  const args = { activationConfig: writeActivation(fixture) }
  const env = isolatedEnv(fixture, { DESK: undefined })
  const runtime = fakeRuntime({ callTool: async (call) => {
    const result = await task_update({ ...call, schedulePush() {} })
    return { content: [{ type: "text", text: JSON.stringify(result) }] }
  } })
  const { session } = await makeSession(t, {
    args, env,
    resolveInputs: () => resolveAdmissionInputs({ args, env, homeDir: fixture.home, cwd: fixture.root }),
    loadRuntime: async () => {
      writeActivation({ ...fixture, desk: other })
      return { runtimeServer: runtime, runtimeStatus: {} }
    },
  })
  const snapshot = () => [fixture.desk, other].map((root) => ({
    head: fixtureGit(root, "rev-parse", "HEAD"),
    card: readFileSync(path.join(root, "ops/harbor-lights/task.md"), "utf8"),
  }))
  const before = snapshot()
  // The proxy replays initialize but no tools/list or focus restore, so this call starts admission.
  const result = await session.callTool({ name: "task_update", input: { ...harbor, note: "Ferry departed" } })
  assert.deepEqual(snapshot(), before)
  assert.equal(result.isError, true)
  assert.equal(payload(result).code, "destination_changed", JSON.stringify(result))
  assert.match(payload(result).fix, /no operation was dispatched/iu)
  const next = await session.callTool({ name: "task_update", input: { ...harbor, note: "Second ferry arrived" } })
  assert.equal(payload(next).status, "updated", JSON.stringify(next))
  const after = snapshot()
  assert.deepEqual(after[0], before[0])
  assert.equal(fixtureGit(other, "rev-parse", "HEAD^"), before[1].head)
  assert.match(after[1].card, /Second ferry arrived/u)
  assert.equal(fixtureGit(other, "show", "HEAD:ops/harbor-lights/task.md"), after[1].card.trim())
})

test("a write during startup checks the destination again without waiting for a second full admission", async (t) => {
  const loading = Promise.withResolvers()
  const slow = Promise.withResolvers()
  const scripted = scriptedGit({ branch: "main" })
  let samples = 0
  let writeChecks = 0
  const { session, root, runtime } = await makeSession(t, {
    resolveInputs: async () => {
      samples += 1
      return inputs({ root, stateBranch: "main" })
    },
    loadRuntime: () => loading.promise,
    git: async (options) => {
      if (options.args[0] === "symbolic-ref" && session.context.startupDone) {
        if (session.context.phase) {
          t.mock.timers.tick(3000)
          await slow.promise
        } else writeChecks += 1
      }
      return scripted(options)
    },
    watch: quietWatch,
  })
  const started = session.start()
  await waitUntil(() => session.context.phase?.name === "loading_runtime")
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() })
  const update = session.callTool({ name: "task_update", input: { log: "Ferry departed" } })
  await flush()
  t.mock.timers.tick(8000)
  loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
  await started
  const result = await update
  slow.resolve()
  assert.notEqual(result.isError, true, JSON.stringify(result))
  assert.equal(samples, 2, "the write still needs a destination sample after its arrival")
  assert.equal(writeChecks, 1, "check the branch immediately before writing")
  assert.deepEqual(runtime.calls.map(({ input }) => input.log), ["Ferry departed"])
})

for (const reason of ["destination_changed", "authority_invalid", "cancelled", "admitting"]) {
  test(`a write refused during startup never reaches the runtime: ${reason}`, async (t) => {
    const loading = Promise.withResolvers()
    const controller = new AbortController()
    let destination
    const runtime = fakeRuntime()
    const { session, root } = await makeSession(t, {
      runtime,
      resolveInputs: async () => inputs({ root: destination ?? root }),
      loadRuntime: () => loading.promise,
      ...(reason === "admitting" ? { timers: { setTimeout: setImmediate, clearTimeout: clearImmediate } } : {}),
    })
    let denied = reason === "authority_invalid"
    runtime.verifyAuthority = async () => {
      if (!denied) return { mode: "workspace" }
      denied = false
      return { mode: "person", person: "other" }
    }
    const started = session.start()
    await waitUntil(() => session.context.phase?.name === "loading_runtime")
    const update = session.callTool({ name: "task_update", signal: controller.signal })
    await flush()
    if (reason === "destination_changed") destination = path.join(root, "other")
    if (reason === "cancelled") controller.abort()
    if (reason === "admitting" || reason === "cancelled") await update
    loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
    await started
    const result = await update
    await session.admission.idle()
    assert.equal(result.isError, true, reason)
    assert.equal(payload(result).code, reason, JSON.stringify(result))
    assert.deepEqual(runtime.calls, [], reason)
  })
}

test("cancellation before a call or while its branch check runs prevents dispatch", async (t) => {
  const controller = new AbortController()
  const { session, runtime } = await makeSession(t, {
    git: () => {
      controller.abort()
      return { ok: false, stdout: "" }
    },
  })
  await session.start()
  const update = () => session.callTool({ name: "task_update", signal: controller.signal })
  assert.equal(payload(await update()).code, "cancelled")
  assert.equal(payload(await update()).code, "cancelled")
  assert.deepEqual(runtime.calls, [])
})

test("HEAD revocation during the last Git check prevents an already admitted write", async (t) => {
  const h = headMemory()
  const state = { branch: "main" }
  const scripted = scriptedGit(state)
  let changed
  const { session, runtime } = await makeSession(t, {
    inputs: { stateBranch: "main" }, headIO: h.io,
    watch: (_dir, _options, callback) => { changed = callback; return quietWatch() },
    git: async (options) => {
      const reply = scripted(options)
      if (session.context.startupDone && state.branch === "main" && options.args.join(" ") === "rev-parse --verify --quiet HEAD") {
        state.branch = "feature"
        h.state.text = "ref: refs/heads/feature\n"
        h.state.inode += 1n
        changed("rename", "HEAD")
        await waitUntil(() => !session.context.stateBranch.ok)
      }
      return reply
    },
  })
  await session.start()
  const result = await session.callTool({ name: "task_update", input: { ...harbor, log: "Ferry departed" } })
  assert.deepEqual(runtime.calls, [])
  assert.equal(result.isError, true)
  assert.equal(payload(result).code, "state_branch_unverified")
  assert.match(payload(result).fix, /no operation was dispatched/iu)
  await session.admission.idle()
  assert.equal(session.admission.snapshot().code, "state_branch_mismatch")
})

test("a cancellation after dispatch cannot replace or replay an uncertain write", async (t) => {
  const controller = new AbortController()
  const loading = Promise.withResolvers()
  let calls = 0
  const runtime = fakeRuntime({ callTool: async () => {
    calls += 1
    controller.abort()
    return { content: [{ type: "text", text: JSON.stringify({ status: "commit_unknown" }) }] }
  } })
  const { session } = await makeSession(t, { loadRuntime: () => loading.promise })
  const started = session.start()
  const update = session.callTool({ name: "task_update", signal: controller.signal })
  await flush()
  loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
  await started
  assert.equal(payload(await update).status, "commit_unknown")
  assert.equal(calls, 1)
})

test("a background attempt that starts after a call's gate is joined, not reported as admitting", async (t) => {
  let holdInputs = null
  const runtime = fakeRuntime()
  const { session, root } = await makeSession(t, {
    runtime,
    resolveInputs: async () => {
      if (holdInputs) await holdInputs.promise
      return inputs({ root })
    },
  })
  await session.admission.refresh()
  assert.equal(session.admission.snapshot().state, "ready")
  // A .git/HEAD change or a backoff retry lands after the write's own gate settled and before its turn to dispatch:
  // two microtask hops put it after callTool resumes from the gate and before the queued dispatch runs.
  const refresh = session.admission.refresh
  let gates = 0
  let background = null
  session.admission.refresh = async (options) => {
    const snapshot = await refresh(options)
    gates += 1
    if (gates === 1) {
      queueMicrotask(() => queueMicrotask(() => {
        holdInputs = Promise.withResolvers()
        background = refresh({ force: true, waitMs: 0 })
      }))
    }
    return snapshot
  }
  const write = session.callTool({ name: "task_create" })
  await waitUntil(() => background !== null)
  assert.equal(session.admission.running, true)
  await flush()
  const held = holdInputs
  holdInputs = null
  held.resolve()
  await background
  const written = await write
  assert.notEqual(written.isError, true, JSON.stringify(written))
  assert.equal(gates, 2, "the write joined the background attempt and gated again")
  assert.deepEqual(runtime.calls.map((call) => call.name), ["task_create"])
})

test("a call joins at most three late background attempts before it refuses as admitting", async (t) => {
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const refresh = session.admission.refresh
  let gates = 0
  const backgrounds = []
  // Every gate is followed by another background attempt, as from a .git/HEAD that keeps changing.
  session.admission.refresh = async (options) => {
    const snapshot = await refresh(options)
    gates += 1
    queueMicrotask(() => queueMicrotask(() => { backgrounds.push(refresh({ force: true, waitMs: 0 })) }))
    return snapshot
  }
  const refused = await session.callTool({ name: "task_create" })
  await Promise.all(backgrounds)
  assert.equal(refused.isError, true)
  assert.equal(payload(refused).code, "admitting")
  assert.equal(gates, 4, "the first gate and three rejoins")
  assert.deepEqual(runtime.calls, [])
})

test("gated calls that arrive together are all dispatched, none refused as admitting", async (t) => {
  // A host sends one turn's tool calls in a batch. Each call's gate used to start a revalidation that the other calls
  // read as a background attempt, so they rejoined in turn until one ran out of rejoins (Agency dry run, 2026-10-12).
  for (const count of [2, 3, 5]) {
    const runtime = fakeRuntime()
    const { session, root } = await makeSession(t, {
      runtime,
      resolveInputs: async () => {
        await new Promise((resolve) => setImmediate(resolve))
        return inputs({ root })
      },
    })
    await session.admission.refresh()
    assert.equal(session.admission.snapshot().state, "ready")
    const results = await Promise.all(Array.from({ length: count }, () => session.callTool({ name: "task_create" })))
    assert.deepEqual(results.map((result) => result.isError === true ? payload(result).code : "dispatched"), Array(count).fill("dispatched"), `${count} calls together`)
    assert.equal(runtime.calls.length, count)
  }
})

// A session whose calls named in `held` don't answer until released; `ran` lists each call as it starts.
async function sessionWithHeldCalls(t, overrides = {}) {
  const ran = []
  const held = new Map()
  const runtime = fakeRuntime({ callTool: async ({ name, input, deskRoot }) => {
    ran.push(input.id)
    if (input.hold) await new Promise((resolve) => held.set(input.id, resolve))
    return { content: [{ type: "text", text: JSON.stringify({ tool: name, root: deskRoot }) }] }
  } })
  // The session's own timers don't keep the process alive, so a call that wrongly waits would end the run instead of being refused.
  const alive = setInterval(() => {}, 1000)
  t.after(() => {
    clearInterval(alive)
    for (const release of held.values()) release()
  })
  const made = await makeSession(t, { runtime, ...overrides })
  await made.session.start()
  const call = (name, id, hold = false) => made.session.callTool({ name, input: { id, hold } })
  return { ...made, ran, call, release: (id) => held.get(id)(), holding: (id) => waitUntil(() => held.has(id)) }
}

test("reads sent beside a long search answer while it still runs, and none is refused for waiting", { timeout: 30_000 }, async (t) => {
  // A search that includes the archive waits for the whole index: on a large hosted desk it held 17 of 24 calls past their wait.
  const { session, call, release, holding } = await sessionWithHeldCalls(t)
  const long = call("desk_search", "long", true)
  await holding("long")
  const kinds = ["desk_search", "desk_context", "desk_status"]
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) => call(kinds[i % 3], i)))
  assert.deepEqual(results.map((result) => result.isError === true), Array(24).fill(false))
  release("long")
  assert.equal((await long).isError, undefined)
  assert.equal(session.admission.snapshot().state, "ready")
})

test("a save sent during a burst of reads runs alone, in order, and later reads follow it", async (t) => {
  const { call, ran, release, holding } = await sessionWithHeldCalls(t)
  const reads = [call("desk_search", "read 1", true), call("desk_context", "read 2", true)]
  await Promise.all([holding("read 1"), holding("read 2")])
  const saves = [call("task_update", "save 1", true)]
  await flush()
  saves.push(call("task_update", "save 2", true))
  await flush()
  const later = call("desk_search", "read 3")
  await flush()
  assert.deepEqual(ran.toSorted(), ["read 1", "read 2"], "a save waits for the reads before it")
  release("read 1")
  await reads[0]
  await flush()
  assert.equal(ran.length, 2, "for all of them")
  release("read 2")
  await holding("save 1")
  await flush()
  assert.deepEqual(ran.slice(2), ["save 1"], "nothing runs beside a save")
  release("save 1")
  await holding("save 2")
  await flush()
  assert.deepEqual(ran.slice(2), ["save 1", "save 2"])
  release("save 2")
  await Promise.all([...reads, ...saves, later])
  assert.deepEqual(ran.slice(2), ["save 1", "save 2", "read 3"])
})

test("saves sent together run in the order they were sent, among reads too", async (t) => {
  const { session, call, ran } = await sessionWithHeldCalls(t)
  const sent = Array.from({ length: 24 }, (_, i) => i)
  const together = () => Promise.all(sent.map((i) => call(i % 3 ? "desk_search" : "task_update", i)))
  const saves = sent.filter((i) => i % 3 === 0)
  assert.deepEqual((await together()).filter((result) => result.isError), [])
  assert.deepEqual(ran.splice(0).filter((i) => i % 3 === 0), saves)
  const calls = together()
  void session.admission.refresh({ force: true, waitMs: 0 })
  assert.deepEqual((await calls).filter((result) => result.isError), [])
  assert.deepEqual(ran.filter((i) => i % 3 === 0), saves, "and when the branch is checked again meanwhile")
})

test("saves sent while a new version waits for a long search run on it, with their authority checked again", async (t) => {
  const pluginRoot = await mkTempRoot("desk-session-swap-queue-")
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "9.0.1" }))
  const replacement = fakeRuntime()
  const runtimeRefresher = {
    ready: false, poke() {}, describe: () => ({}), swapped() {},
    take() {
      this.ready = false
      return { loaded: { runtimeServer: replacement, runtimeStatus: { plugin_root: pluginRoot } } }
    },
  }
  const { call, ran, release, holding } = await sessionWithHeldCalls(t, { runtimeRefresher })
  const long = call("desk_search", "long", true)
  await holding("long")
  runtimeRefresher.ready = true
  const saves = [call("task_update", "save 1"), call("task_update", "save 2")]
  await flush()
  release("long")
  assert.equal((await long).isError, undefined)
  assert.deepEqual((await Promise.all(saves)).filter((result) => result.isError), [])
  assert.deepEqual(ran, ["long"])
  assert.equal(replacement.calls.length, 2)
})

test("a branch change during a long search is checked at once, and another desk waits for the search", async (t) => {
  let destination
  const made = await sessionWithHeldCalls(t, { resolveInputs: async () => inputs({ root: destination ?? "/desk-a" }) })
  const { session, call, release, holding } = made
  const long = call("desk_search", "long", true)
  await holding("long")
  const before = session.admission.snapshot().attempts
  // What a .git/HEAD change asks for.
  await session.admission.refresh({ force: true, waitMs: 1000 })
  assert.equal(session.admission.snapshot().attempts, before + 1)
  assert.equal(payload(await call("desk_search", "beside")).root, "/desk-a")
  destination = "/desk-b"
  const moved = call("desk_search", "moved")
  await flush()
  assert.equal(session.context.root.root, "/desk-a", "the search keeps its desk")
  release("long")
  assert.equal(payload(await long).root, "/desk-a")
  assert.equal(payload(await moved).root, "/desk-b")
})

test("a call whose wait budget is spent refuses as admitting instead of rejoining", async (t) => {
  const runtime = fakeRuntime()
  const kept = []
  const { session } = await makeSession(t, { runtime, focusWaitMs: 0, replaceStalled: { afterMs: 120_000, ask() {}, keep: (until) => { kept.push(until > 0) } } })
  await session.admission.refresh()
  const refresh = session.admission.refresh
  let gates = 0
  session.admission.refresh = async (options) => {
    gates += 1
    return refresh(options)
  }
  // With no wait budget, the call's own revalidation is still running at dispatch.
  const refused = await session.callTool({ name: "task_focus", input: { track: "ops", slug: "one" } })
  assert.equal(refused.isError, true)
  assert.equal(payload(refused).code, "admitting")
  assert.equal(gates, 1, "no rejoin once the budget is spent")
  assert.match(payload(refused).summary, /open but busy/u, "a desk that has opened doesn't say it is opening")
  assert.match(payload(refused).fix, /same task_focus call again.*keeps this server running for that call/u)
  assert.deepEqual(kept, [true], "the idle proxy keeps this server for the retry")
  assert.deepEqual(runtime.calls, [])
  await session.admission.idle()
})

test("a cancellation or an expired startup budget beats a late background attempt at dispatch", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  for (const cancel of [true, false]) {
    const loading = Promise.withResolvers()
    const controller = new AbortController()
    const { session, runtime } = await makeSession(t, { loadRuntime: () => loading.promise })
    const refresh = session.admission.refresh
    session.admission.refresh = async (options) => {
      const snapshot = await refresh(options)
      if (!options.fresh) return snapshot
      // The call has finished its own check but hasn't reached the front of the queue.
      queueMicrotask(() => queueMicrotask(() => {
        if (cancel) controller.abort()
        else now += 2000
        void refresh({ force: true, waitMs: 0 })
      }))
      return snapshot
    }
    const started = session.start()
    const update = session.callTool({ name: "task_update", signal: controller.signal })
    await flush()
    now += GATE_WAIT_MS - 1500
    loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
    await started
    assert.equal(payload(await update).code, cancel ? "cancelled" : "admitting")
    await session.admission.idle()
    assert.deepEqual(runtime.calls, [])
  }
})

test("a start that ends together with the wait for it serves the call", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  for (const name of ["task_update", "desk_recall"]) {
    const loading = Promise.withResolvers()
    const { session, runtime } = await makeSession(t, { loadRuntime: () => loading.promise })
    const called = session.callTool({ name, input: {} })
    await waitUntil(() => session.context.phase?.name === "loading_runtime")
    // The server was too busy to look at the clock until the start had finished.
    now += GATE_WAIT_MS + 5000
    loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
    await called
    assert.deepEqual(runtime.calls.map((call) => call.name), [name])
    if (name === "desk_recall") assert.equal(runtime.calls.at(-1).waitedMs, GATE_WAIT_MS + 5000, "the recall is told how much of its time is gone")
  }
})

test("time the proxy held a call comes off its wait for a start and off a recall's own time", async (t) => {
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const loading = Promise.withResolvers()
  const { session, runtime } = await makeSession(t, { loadRuntime: () => loading.promise })
  const refused = session.callTool({ name: "desk_recall", heldMs: GATE_WAIT_MS })
  await waitUntil(() => session.context.phase?.name === "loading_runtime")
  assert.equal(payload(await refused).code, "admitting", "a second of waiting is left, where the whole wait would end after the host's limit")
  loading.resolve({ runtimeServer: runtime, runtimeStatus: {} })
  await session.admission.refresh()
  await session.callTool({ name: "desk_recall", heldMs: 12_000 })
  const { waitedMs } = runtime.calls.at(-1)
  assert.ok(waitedMs >= 12_000 && waitedMs < GATE_WAIT_MS, `${waitedMs}`)
})

test("a tool that throws answers a structured degraded result", async (t) => {
  const runtime = fakeRuntime()
  const { session, log } = await makeSession(t, { runtime })
  await session.admission.refresh()
  runtime.callTool = async () => { throw new TypeError("tool broke") }
  const result = await session.callTool({ name: "desk_search" })
  assert.equal(result.isError, true)
  assert.deepEqual([payload(result).status, payload(result).code, payload(result).observed.name], ["degraded", "tool_exception", "TypeError"])
  assert.match(payload(result).summary, /failed unexpectedly/u)
  runtime.callTool = async () => { throw "not an error" }
  assert.equal(payload(await session.callTool({ name: "desk_search" })).observed.name, "unknown")
  assert.match(log(), /desk_search failed: tool broke/u)
})

test("recordException degrades to runtime_exception, keeps serving and re-admits on the backoff", async (t) => {
  const { session } = await makeSession(t)
  await session.admission.refresh()
  const snapshot = session.recordException("uncaught_exception", new Error("boom after ready"))
  assert.equal(snapshot.state, "degraded:runtime_exception")
  assert.match(snapshot.fix, /no restart is needed/u)
  session.recordException("unhandled_rejection", "rejected value")
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.deepEqual(status.admission.exceptions.map((entry) => entry.message), ["boom after ready", "rejected value"])
  assert.equal(status.state, "ready", "desk_status retried admission")
  for (let index = 0; index < 6; index += 1) session.recordException("uncaught_exception", new Error(`e${index}`))
  assert.equal(session.context.exceptions.length, 5)
})

function scriptedGit(state) {
  return ({ args }) => {
    const key = args.join(" ")
    if (key.startsWith("rev-parse --show-toplevel")) return { ok: true, stdout: "/repo\n/repo/.git" }
    if (key.startsWith("symbolic-ref")) return state.branch ? { ok: true, stdout: state.branch } : { ok: false, stdout: "" }
    if (key.startsWith("rev-parse --verify --quiet HEAD")) return { ok: true, stdout: "abcdef1234567890" }
    if (key.startsWith("show-ref")) return { ok: true, stdout: "" }
    if (key.startsWith("status")) return { ok: true, stdout: "" }
    if (key.startsWith("rev-parse --verify --quiet @{upstream}")) return state.upstream ? { ok: true, stdout: "abcdef1234567890" } : { ok: false, stdout: "" }
    if (key.startsWith("branch -r --contains")) return { ok: true, stdout: state.onRemote ? "origin/x" : "" }
    if (key.startsWith("switch")) {
      if (state.switchFails) return { ok: false, stdout: "", stderr: "untracked file would be overwritten" }
      state.branch = "main"
      state.switches = (state.switches ?? 0) + 1
      return { ok: true, stdout: "" }
    }
    return { ok: false, stdout: "" }
  }
}

const quietWatch = () => Object.assign(new EventEmitter(), { close() {} })

test("state branch at startup: automatic repair, a failed switch, a local-only commit, and a doctor-only branch", async (t) => {
  const state = { branch: null, onRemote: true }
  const repaired = await makeSession(t, { git: scriptedGit(state), inputs: { stateBranch: "main" }, watch: quietWatch })
  const ready = await repaired.session.admission.refresh()
  assert.equal(ready.state, "ready")
  assert.equal(ready.repair, "repaired: detached HEAD → main (was abcdef123456)")

  const failState = { branch: null, onRemote: true, switchFails: true }
  const failing = await makeSession(t, { git: scriptedGit(failState), inputs: { stateBranch: "main" }, watch: quietWatch })
  const failed = await failing.session.admission.refresh()
  assert.equal(failed.state, "degraded:state_branch_detached")
  assert.match(failed.fix, /did not run cleanly/u)

  const localState = { branch: null, onRemote: false }
  const local = await makeSession(t, { git: scriptedGit(localState), inputs: { stateBranch: "main" }, watch: quietWatch })
  const localOnly = await local.session.admission.refresh()
  assert.deepEqual(localOnly.blockers, ["local_only_commits"])
  assert.match(localOnly.fix, /then call desk_doctor with \{"repair":"switch_state_branch"\}/u, "only the first attempt switches on its own, so the fix names the doctor repair")
  const refused = payload(await local.session.callTool({ name: "task_create" }))
  assert.equal(refused.code, "state_branch_detached")
  assert.deepEqual(refused.blockers, ["local_only_commits"])
  localState.onRemote = true
  assert.equal((await local.session.admission.refresh({ force: true })).state, "degraded:state_branch_detached", "after the first attempt, a pushed commit is not switched back on its own")
  assert.equal(localState.switches, undefined)
  const rescued = payload(await local.session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(rescued.state, "ready")

  const reviewState = { branch: "review", onRemote: true }
  const review = await makeSession(t, { git: scriptedGit(reviewState), inputs: { stateBranch: "main" }, watch: quietWatch })
  const doctorOnly = await review.session.admission.refresh()
  assert.equal(doctorOnly.state, "degraded:state_branch_mismatch")
  assert.match(doctorOnly.fix, /switch_state_branch/u)
  const doctored = payload(await review.session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(doctored.status, "ok")
  assert.match(doctored.repair, /^repaired: branch review → main/u)
  assert.equal(doctored.state, "ready")
  const again = payload(await review.session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(again.summary, "Already on the state branch main.")
})

test("a switch repair whose admission fails names the error without a machine path, a credential or a stack", async (t) => {
  const state = { branch: "review", onRemote: true }
  const scripted = scriptedGit(state)
  const planted = new Error("fatal: cannot lock C:\\Users\\ari\\private-repo\\.git\\index.lock for https://x:ghp_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5@github.com")
  planted.code = "ELOCKED"
  const git = (options) => {
    if (state.switches && options.args[0] === "rev-parse") throw planted
    return scripted(options)
  }
  const { session } = await makeSession(t, { git, inputs: { stateBranch: "main" }, watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
  const doctored = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(doctored.state, "degraded:admission_exception")
  const answer = JSON.stringify(doctored)
  for (const leak of ["Users", "private-repo", "ghp_aB3dE5", "    at ", ".js:"]) assert.ok(!answer.includes(leak), `the doctor answer leaks ${leak}: ${answer}`)
  assert.deepEqual(Object.keys(doctored.diagnostic.observed).sort(), ["failure_code", "message", "name"])
  assert.equal(doctored.diagnostic.observed.failure_code, "ELOCKED")
  assert.match(doctored.summary, /cannot lock <redacted path>/u)
})

test("a switch repair whose admission is not ready without an error gives the summary and no diagnostic", async (t) => {
  const state = { branch: "review", onRemote: true }
  const scripted = scriptedGit(state)
  // The switch reports success, but HEAD stays on the review branch, so admission is still not ready, with no exception behind it.
  const git = (options) => {
    const answer = scripted(options)
    if (options.args[0] === "switch") state.branch = "review"
    return answer
  }
  const { session } = await makeSession(t, { git, inputs: { stateBranch: "main" }, watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
  const doctored = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.notEqual(doctored.state, "ready")
  assert.equal(typeof doctored.summary, "string")
  assert.equal(doctored.diagnostic, undefined)
})

test("a switch repair whose admission then fails says why, not only the degraded state", async (t) => {
  const state = { branch: "review", onRemote: true }
  const scripted = scriptedGit(state)
  // Once the branch has been switched, the next admission attempt hits an unexpected error.
  const git = (options) => {
    if (state.switches && options.args[0] === "rev-parse") throw new Error("fatal: Unable to create '.git/index.lock': File exists.")
    return scripted(options)
  }
  const { session } = await makeSession(t, { git, inputs: { stateBranch: "main" }, watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
  const doctored = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(doctored.state, "degraded:admission_exception")
  assert.match(doctored.summary, /index\.lock/u)
  assert.equal(doctored.diagnostic.observed.message, "fatal: Unable to create '.git/index.lock': File exists.")
})

test("a switch repair remains unverified across background retries that cannot locate the checkout", async (t) => {
  const state = { branch: "review", onRemote: true }
  const scripted = scriptedGit(state)
  let locationUnavailable = true
  const { session, log, runtime } = await makeSession(t, {
    inputs: { stateBranch: "main" }, watch: quietWatch,
    timers: { setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 150)), clearTimeout },
    git: options => state.switches && locationUnavailable && options.args[1] === "--show-toplevel"
      ? { ok: false, stdout: "" } : scripted(options),
  })
  assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
  const doctor = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(doctor.state, "degraded:admission_exception")
  assert.match(doctor.repair, /^repaired: branch review → main/u)
  const attempts = session.admission.snapshot().attempts
  await waitUntil(() => session.admission.snapshot().attempts > attempts)
  assert.equal(session.admission.snapshot().state, "degraded:admission_exception")
  assert.doesNotMatch(log(), /state: ready/u)
  assert.equal(payload(await session.callTool({ name: "desk_search", input: { query: "lighthouse" } })).status, "ok")
  const write = await session.callTool({ name: "task_create" })
  assert.equal(write.isError, true)
  assert.equal(payload(write).code, "admission_exception")
  assert.equal(runtime.calls.some(call => call.name === "task_create"), false)
  locationUnavailable = false
  await waitUntil(() => session.admission.snapshot().state === "ready")
  assert.equal(state.switches, 1)
})

for (const queued of ["none", "state branch", "no state branch"]) {
  test(`a switch repair cannot return ready for a different state branch policy (queued: ${queued})`, async (t) => {
    const state = { branch: "review", onRemote: true }
    const scripted = scriptedGit(state)
    const switching = Promise.withResolvers(), proceed = Promise.withResolvers(), resolvedQueued = Promise.withResolvers()
    const authority = Promise.withResolvers()
    let configured = true, switchingNow = false
    let policy = unsupported
    const runtime = fakeRuntime({ verifyAuthority: async ({ policy }) => {
      if (policy.semantic === "background") await authority.promise
      return { mode: "workspace" }
    } })
    const { session, root } = await makeSession(t, {
      resolveInputs: async () => {
        const result = inputs({ root, policy, stateBranch: configured ? "main" : null })
        if (switchingNow) resolvedQueued.resolve()
        return result
      },
      git: async options => {
        if (options.args[0] === "switch") {
          switchingNow = true
          switching.resolve()
          await proceed.promise
        }
        return scripted(options)
      },
      runtime, watch: quietWatch,
      timers: { setTimeout: (callback, ms) => setTimeout(callback, state.switches && ms === 10_000 ? 100 : ms), clearTimeout },
    })
    assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
    const result = session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } })
    try {
      await switching.promise
      if (queued !== "none") {
        configured = queued === "state branch"
        await session.admission.refresh({ force: true, waitMs: 0 })
        await resolvedQueued.promise
      }
      configured = queued === "no state branch"
      if (configured) policy = { ...unsupported, semantic: "background" }
      proceed.resolve()
      const doctor = payload(await result)
      assert.match(doctor.repair, /^repaired: branch review → main/u)
      assert.equal(doctor.state, "degraded:admission_exception")
      assert.match(doctor.summary, /HEAD freshness is unverified/u)
      assert.equal(session.admission.snapshot().state, "ready", "admission without the state branch can be ready")
      assert.equal(state.switches, 1)
    } finally {
      proceed.resolve()
      authority.resolve()
    }
  })
}

test("a switch repair cannot return the old ready state when verification times out", async (t) => {
  const state = { branch: "main", onRemote: true }
  const scripted = scriptedGit(state)
  const checking = Promise.withResolvers()
  const { session } = await makeSession(t, {
    inputs: { stateBranch: "main" }, watch: quietWatch,
    git: async options => {
      if (state.switches && options.args[1] === "--show-toplevel") await checking.promise
      return scripted(options)
    },
    timers: { setTimeout: (callback, ms) => setTimeout(callback, state.switches && ms === 10_000 ? 20 : ms), clearTimeout },
  })
  try {
    assert.equal((await session.admission.refresh()).state, "ready")
    state.branch = "review"
    const doctor = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
    assert.match(doctor.repair, /^repaired: branch review → main/u)
    assert.equal(doctor.state, "degraded:admission_exception")
    assert.match(doctor.summary, /HEAD freshness is unverified/u)
  } finally {
    checking.resolve()
  }
  await waitUntil(() => session.admission.snapshot().state === "ready")
  assert.equal(state.switches, 1)
})

test("a switch repair can verify HEAD after the watcher takes the next sample", async (t) => {
  const h = headMemory(), state = { branch: "review", onRemote: true }
  const scripted = scriptedGit(state)
  const firstRead = Promise.withResolvers(), watcherRead = Promise.withResolvers()
  let notify, postSwitchReads = 0, inspections = 0, maxOpen = 0
  const { session } = await makeSession(t, {
    inputs: { stateBranch: "main" },
    watch: (_dir, _options, callback) => { notify = callback; return quietWatch() },
    headIO: { ...h.io, async open(...args) {
      const handle = await h.io.open(...args)
      maxOpen = Math.max(maxOpen, h.state.opens - h.state.closes)
      return { ...handle, async read(...readArgs) {
        if (state.switches && ++postSwitchReads === 1) {
          notify("change", "HEAD")
          await firstRead.promise
        } else if (postSwitchReads === 2) {
          await watcherRead.promise
        }
        return handle.read(...readArgs)
      } }
    } },
    git: options => {
      if (state.switches && options.args[1] === "--show-toplevel") inspections += 1
      return scripted(options)
    },
  })
  assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
  const result = session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } })
  try {
    await waitUntil(() => inspections === 1)
    firstRead.resolve()
    await waitUntil(() => postSwitchReads === 2)
    watcherRead.resolve()
    const doctor = payload(await result)
    assert.equal(doctor.state, "ready")
    assert.equal(state.switches, 1)
    assert.equal(maxOpen, 1)
  } finally {
    firstRead.resolve()
    watcherRead.resolve()
    await result
  }
})

for (const discovered of [false, true]) {
  test(`a switch repair retains its Git location when the inspection cannot locate it (rediscovered: ${discovered})`, async (t) => {
    const h = headMemory(), state = { branch: "review", onRemote: true }
    const scripted = scriptedGit(state)
    let locatable = false, checksAfterSwitch = 0, sampledBeforeRetry
    const sampledDirectories = []
    const { session } = await makeSession(t, {
      inputs: { stateBranch: "main" }, watch: quietWatch,
      headIO: {
        ...h.io,
        async lstat(file, options) {
          const stat = await h.io.lstat(file, options)
          return path.basename(file) === "new-git" ? { ...stat, ino: different(stat.ino) } : stat
        },
        open(file, flags) {
          sampledDirectories.push(path.resolve(path.dirname(file)))
          return h.io.open(file, flags)
        },
      },
      git: options => {
        if (options.args[1] !== "--show-toplevel") return scripted(options)
        if (!locatable) return { ok: false, stdout: "" }
        if (!state.switches) return { ok: true, stdout: "/repo\n/repo/repair-git" }
        const check = ++checksAfterSwitch
        if ((!discovered && check === 1) || check === 2) return { ok: false, stdout: "" }
        if (check === 3) sampledBeforeRetry = sampledDirectories.slice()
        return { ok: true, stdout: `/repo\n/repo/${discovered ? "new-git" : "repair-git"}` }
      },
    })
    assert.equal((await session.admission.refresh()).state, "ready", "the original root was not a checkout")
    assert.equal(h.state.opens, 0)
    locatable = true
    const doctor = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
    assert.equal(doctor.state, "ready")
    const expected = path.resolve("/repo", discovered ? "new-git" : "repair-git")
    assert.deepEqual(sampledBeforeRetry, discovered ? [expected, expected] : [expected])
    assert.equal(state.switches, 1)
  })
}

test("a switch repair verifies the Git directory found by the post-switch inspection", async (t) => {
  const h = headMemory(), state = { branch: "review", onRemote: true }
  const scripted = scriptedGit(state)
  let newDirectorySamples = 0
  const { session } = await makeSession(t, {
    inputs: { stateBranch: "main" }, watch: quietWatch,
    headIO: { ...h.io, async lstat(file, options) {
      const stat = await h.io.lstat(file, options)
      if (path.basename(file) !== "new-git") return stat
      newDirectorySamples += 1
      return { ...stat, ino: different(stat.ino) }
    } },
    git: options => state.switches && options.args[1] === "--show-toplevel"
      ? { ok: true, stdout: "/repo\n/repo/new-git" } : scripted(options),
  })
  assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
  const doctor = payload(await session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(doctor.state, "ready")
  assert.ok(newDirectorySamples >= 6, "both retry samples use the newly located Git directory")
  assert.equal(state.switches, 1)
})

for (const dispose of [false, true]) {
  test(`a switch repair does not open a second HEAD read while the first is stalled (dispose: ${dispose})`, async (t) => {
    const h = headMemory(), state = { branch: "review", onRemote: true }
    const scripted = scriptedGit(state)
    const entered = Promise.withResolvers()
    let stats = 0, inspections = 0
    const { session } = await makeSession(t, {
      inputs: { stateBranch: "main" }, watch: quietWatch,
      headIO: {
        ...h.io,
        lstat(...args) { stats += 1; return h.io.lstat(...args) },
        async open(...args) {
          const handle = await h.io.open(...args)
          return { ...handle, read(...readArgs) {
            const read = handle.read(...readArgs)
            if (h.state.mode === "stalled") entered.resolve()
            return read
          } }
        },
      },
      git: options => {
        const answer = scripted(options)
        if (options.args[0] === "switch") h.state.mode = "stalled"
        if (state.switches && options.args[1] === "--show-toplevel") inspections += 1
        return answer
      },
    })
    assert.equal((await session.admission.refresh()).state, "degraded:state_branch_mismatch")
    const opens = h.state.opens
    const turn = () => new Promise(resolve => setImmediate(resolve))
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let elapsed = 0
    const clock = t.mock.method(performance, "now", () => elapsed)
    const tick = (ms) => { elapsed += ms; t.mock.timers.tick(ms) }
    const result = session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } })
    try {
      await entered.promise
      tick(500)
      await turn()
      assert.equal(inspections, 1)
      if (dispose) {
        const statsBeforeDisposal = stats
        const closing = session.dispose()
        h.state.mode = null
        h.state.release()
        await closing
        assert.equal(inspections, 1, "disposal ends verification before another Git query")
        assert.equal(stats, statsBeforeDisposal + 3, "only the retained read finishes its three remaining stats")
        assert.equal(h.state.closes, h.state.opens)
      } else {
        tick(400)
        await turn()
        assert.equal(inspections, 1, "the retry waits for the owned sample before inspecting")
        tick(100)
        await turn()
        assert.equal(inspections, 2)
        tick(500)
      }
      const doctor = payload(await result)
      assert.match(doctor.repair, /^repaired: branch review → main/u)
      assert.equal(doctor.state, dispose ? "degraded:state_branch_mismatch" : "degraded:admission_exception")
      assert.equal(h.state.opens, opens + 1)
    } finally {
      h.state.mode = null
      h.state.release?.()
      clock.mock.restore()
      t.mock.timers.reset()
      await result
    }
    await turn()
    assert.equal(h.state.closes, h.state.opens, "the retained read closes after release")
  })
}

test("mid-session, HEAD leaving the state branch is never switched back automatically: writes go read-only with the doctor fix", async (t) => {
  const state = { branch: "main", onRemote: true, upstream: true }
  const { session } = await makeSession(t, { git: scriptedGit(state), inputs: { stateBranch: "main" }, watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "ready")
  // A person switches to a clean branch equal to its upstream: at startup this would be switched back.
  state.branch = "feature"
  const refused = await session.callTool({ name: "task_create" })
  assert.equal(refused.isError, true)
  assert.equal(payload(refused).code, "state_branch_mismatch")
  assert.match(payload(refused).fix, /never switches it back on its own mid-session/u)
  const degraded = await session.admission.refresh({ force: true })
  assert.equal(degraded.state, "degraded:state_branch_mismatch")
  assert.equal(state.branch, "feature", "Desk did not switch")
  assert.equal(state.switches, undefined)
  state.onRemote = false
  state.upstream = false
  assert.match((await session.admission.refresh({ force: true })).fix, /then call desk_doctor/u)
  state.branch = "main"
  assert.equal((await session.admission.refresh({ force: true })).state, "ready")
})

test("desk_doctor refuses switch_state_branch without a state branch, when unsafe, when git refuses or HEAD moves", async (t) => {
  const noBranch = await makeSession(t)
  await noBranch.session.admission.refresh()
  const refused = await noBranch.session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } })
  assert.equal(refused.isError, true)
  assert.equal(payload(refused).reason, "no_state_branch")

  const state = { branch: "feature", onRemote: false }
  const unsafe = await makeSession(t, { git: scriptedGit(state), inputs: { stateBranch: "main" }, watch: quietWatch })
  await unsafe.session.admission.refresh()
  const blocked = payload(await unsafe.session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(blocked.status, "refused")
  assert.deepEqual(blocked.blockers, ["local_only_commits"])
  state.onRemote = true
  state.switchFails = true
  const gitRefused = payload(await unsafe.session.callTool({ name: "desk_doctor", input: { repair: "switch_state_branch" } }))
  assert.equal(gitRefused.status, "refused")
  assert.match(gitRefused.fix, /untracked file would be overwritten/u)
})

test("the .git/HEAD watch re-runs admission once for a burst of changes, never switches, and a watch that cannot start is logged", async (t) => {
  const state = { branch: "main", onRemote: true }
  const h = headMemory()
  const watchers = []
  const watch = (dir, options, listener) => {
    const watcher = Object.assign(new EventEmitter(), { dir, options, listener, closed: false, close() { this.closed = true } })
    watchers.push(watcher)
    return watcher
  }
  const { session, log } = await makeSession(t, { git: scriptedGit(state), headIO: h.io, inputs: { stateBranch: "main" }, watch })
  await session.admission.refresh()
  assert.equal(watchers.length, 1)
  assert.equal(watchers[0].dir, "/repo/.git")
  assert.equal(watchers[0].options.persistent, false)
  const attempts = session.admission.snapshot().attempts
  state.branch = null
  h.state.text = "abcdef1234567890\n"; h.state.inode += 1n
  watchers[0].listener("change", "index")
  watchers[0].listener("rename", null)
  watchers[0].listener("rename", "HEAD")
  watchers[0].listener("rename", "HEAD")
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(session.admission.snapshot().attempts, attempts + 2, "one stale-ready invalidation and one debounced authoritative attempt")
  assert.equal(session.admission.snapshot().state, "degraded:state_branch_detached")
  assert.equal(state.switches, undefined, "a watched HEAD change never switches")

  const failing = await makeSession(t, { git: scriptedGit({ branch: "main" }), inputs: { stateBranch: "main" }, watch: () => { throw new Error("EMFILE") } })
  await failing.session.admission.refresh()
  assert.match(failing.log(), /could not watch \/repo\/\.git for HEAD changes: EMFILE/u)
  watchers[0].listener("change", "HEAD")
  session.dispose()
  assert.equal(watchers[0].closed, true)
})

test("the default HEAD watch reports a HEAD that Git replaced by rename, and stops when closed", async (t) => {
  const gitDir = path.join(await mkTempRoot("head-watch-"), ".git")
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")
  const events = []
  const watcher = watchGitHead(gitDir, { persistent: false }, (event, filename) => events.push([event, filename]))
  t.after(() => watcher.close())
  // Git writes HEAD.lock and renames it over HEAD.
  const replace = (content) => {
    writeFileSync(path.join(gitDir, "HEAD.lock"), content)
    renameSync(path.join(gitDir, "HEAD.lock"), path.join(gitDir, "HEAD"))
  }
  replace("0123456789abcdef0123456789abcdef01234567\n")
  await waitUntil(() => events.length > 0)
  assert.deepEqual(events[0], ["change", "HEAD"])
  watcher.close()
  const seen = events.length
  replace("ref: refs/heads/other\n")
  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.equal(events.length, seen, "a closed watch reports nothing")
})

test("the default HEAD watch reports a HEAD that appears or disappears before its first poll", async (t) => {
  for (const [name, before, change] of [
    ["appears", false, (head) => writeFileSync(head, "ref: refs/heads/main\n")],
    ["disappears", true, (head) => rmSync(head)],
  ]) {
    const gitDir = path.join(await mkTempRoot("head-watch-"), ".git")
    mkdirSync(gitDir, { recursive: true })
    const head = path.join(gitDir, "HEAD")
    if (before) writeFileSync(head, "ref: refs/heads/main\n")
    const events = []
    const watcher = watchGitHead(gitDir, { persistent: false }, (event, filename) => events.push([event, filename]))
    t.after(() => watcher.close())
    change(head)
    await waitUntil(() => events.length > 0)
    assert.deepEqual(events[0], ["change", "HEAD"], name)
  }
})

test("a root outside Git drops the HEAD watch", async (t) => {
  let git = scriptedGit({ branch: "main" })
  const watchers = []
  const { session } = await makeSession(t, {
    git: (options) => git(options),
    inputs: { stateBranch: "main" },
    watch: (dir) => { const watcher = { dir, close() { watcher.closed = true }, on() {} }; watchers.push(watcher); return watcher },
  })
  await session.admission.refresh()
  git = () => ({ ok: false, stdout: "" })
  await session.admission.refresh({ force: true })
  assert.equal(watchers[0].closed, true)
})

test("a launcher in refuse mode admits nothing and refuses every data tool", async (t) => {
  let resolved = 0
  const { session } = await makeSession(t, {
    launcher: { code: "lifecycle_conflict", reason: "two providers claim worker", mode: "refuse", blocksWrites: true },
    resolveInputs: async () => { resolved += 1; return {} },
  })
  const snapshot = await session.admission.refresh()
  assert.equal(snapshot.state, "degraded:lifecycle_conflict")
  assert.match(snapshot.fix, /reconnect the Desk MCP server/u)
  assert.equal(resolved, 0)
  const read = payload(await session.callTool({ name: "desk_search" }))
  assert.equal(read.code, "lifecycle_conflict")
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(status.mode, "refused")
  assert.deepEqual(status.admission.launcher, { code: "lifecycle_conflict", reason: "two providers claim worker", mode: "refuse" })
  const doctor = payload(await session.callTool({ name: "desk_doctor" }))
  assert.equal(doctor.state, "degraded:lifecycle_conflict")
})

test("a launcher in read-only mode serves reads and refuses writes with its code", async (t) => {
  const { session } = await makeSession(t, { launcher: { code: "identity_unavailable", reason: "gh is not signed in", mode: "read_only", blocksWrites: true } })
  const snapshot = await session.admission.refresh()
  assert.equal(snapshot.state, "degraded:identity_unavailable")
  assert.equal(payload(await session.callTool({ name: "desk_search" })).tool, "desk_search")
  const write = payload(await session.callTool({ name: "task_create" }))
  assert.equal(write.code, "identity_unavailable")
  assert.match(write.fix, /gh is not signed in/u)
  const handedOff = await makeSession(t, { launcher: { code: "crew_state_unavailable", reason: "detached", mode: "read_only", blocksWrites: false } })
  assert.equal((await handedOff.session.admission.refresh()).state, "ready")
})

test("desk_doctor: formats, repairs and the full report in every mode", async (t) => {
  const { session, runtime } = await makeSession(t)
  const badFormat = await session.callTool({ name: "desk_doctor", input: { format: "xml" } })
  assert.equal(badFormat.isError, true)
  const badRepair = await session.callTool({ name: "desk_doctor", input: { repair: "rm_rf" } })
  assert.equal(badRepair.isError, true)
  assert.match(badRepair.content[0].text, /use one of: switch_state_branch, repair_card_frontmatter$/u)
  assert.equal(payload(await session.callTool({ name: "desk_doctor", input: { format: "preview" } })).runtime_state, "diagnostic")
  const beforeAdmission = payload(await session.callTool({ name: "desk_doctor" }))
  assert.equal(beforeAdmission.state, "admitting")
  assert.equal(beforeAdmission.status, "admitting")
  assert.deepEqual(beforeAdmission.repairs_available, ["switch_state_branch", "repair_card_frontmatter"])
  const refusedBeforeWrite = payload(await session.callTool({ name: "desk_doctor", input: { repair: "repair_card_frontmatter" } }))
  assert.notEqual(refusedBeforeWrite.status, "ok")
  await session.admission.refresh()
  assert.equal(payload(await session.callTool({ name: "desk_doctor", input: { format: "preview" } })).runtime_state, "ready")
  const full = payload(await session.callTool({ name: "desk_doctor" }))
  assert.equal(full.state, "ready")
  assert.equal(full.tool, "desk_doctor", "a ready doctor is the runtime's report")
  const repaired = payload(await session.callTool({ name: "desk_doctor", input: { repair: "repair_card_frontmatter" } }))
  assert.equal(repaired.tool, "desk_doctor")
  assert.deepEqual(runtime.calls.at(-1).input, { repair: "repair_card_frontmatter" })
  assert.match((await session.callTool({ name: "desk_doctor", input: { repair: "prune_readiness_state" } })).content[0].text, /unsupported repair/u, "the retired prune repair is gone: a session removes those folders itself")
})

test("a started session removes older versions' readiness folders once, in the background, and logs what it removed", async (t) => {
  const calls = []
  let result = { removed: 2 }
  const { session, base, log } = await makeSession(t, {
    leftoversDelayMs: 0,
    removeLeftovers: async (options) => { calls.push(options); if (result instanceof Error) throw result; return result },
  })
  await session.start()
  await waitUntil(() => calls.length === 1)
  await waitUntil(() => /removed 2 folder/u.test(log()))
  assert.deepEqual(calls, [{ stateHome: path.join(base, "readiness") }])
  session.start()
  await flush()
  assert.equal(calls.length, 1, "once per session")
  result = new Error("EPERM")
  const failing = await makeSession(t, { leftoversDelayMs: 0, removeLeftovers: async () => { throw result } })
  await failing.session.start()
  await waitUntil(() => /could not remove old readiness folders .*EPERM/u.test(failing.log()))
  const thrownText = await makeSession(t, { leftoversDelayMs: 0, removeLeftovers: async () => { throw "busy" } })
  await thrownText.session.start()
  await waitUntil(() => /could not remove old readiness folders .*: busy/u.test(thrownText.log()))
  let emptyCalls = 0
  const empty = await makeSession(t, { leftoversDelayMs: 0, removeLeftovers: async () => { emptyCalls += 1; return { removed: 0, kept: 0 } } })
  await empty.session.start()
  await waitUntil(() => emptyCalls === 1)
  await flush()
  assert.doesNotMatch(empty.log(), /readiness/u, "nothing removed, nothing logged")
  const none = await makeSession(t, { readinessStateHome: undefined, removeLeftovers: async () => assert.fail("no state home, nothing to remove") })
  await none.session.start()
  const disposed = await makeSession(t, { removeLeftovers: async () => assert.fail("a closed session removes nothing") })
  await disposed.session.start()
  await disposed.session.dispose()
})

test("a started session then removes the unpacked releases nothing uses, and logs what it removed", async (t) => {
  const mirror = "/cache/source-mirror/abc"
  const started = async (removeRuntimes, runtimeStatus) => {
    const runtime = fakeRuntime()
    const made = await makeSession(t, { runtime, leftoversDelayMs: 20, removeLeftovers: async () => ({ removed: 0 }), removeRuntimes, loadRuntime: async () => ({ runtimeServer: runtime, runtimeStatus: { state: "ready", ...runtimeStatus } }) })
    await made.session.start()
    return made
  }
  const calls = []
  const removing = await started(async (options) => { calls.push(options); return { removed: 3 } }, { source_mirror_path: mirror })
  await waitUntil(() => /removed 3 unpacked Desk release/u.test(removing.log()))
  assert.deepEqual(calls, [{ mirrorPath: mirror }])
  const failing = await started(async () => { throw new Error("EPERM") }, { source_mirror_path: mirror })
  await waitUntil(() => /could not remove old unpacked Desk releases: EPERM/u.test(failing.log()))
  const unloaded = await started(async () => assert.fail("no copy of its own, nothing to compare with"), {})
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.doesNotMatch(unloaded.log(), /unpacked/u)
})

test("desk_doctor reports an unexpected validator failure as a tool exception, not an input error", async (t) => {
  const { session } = await makeSession(t)
  const input = {}
  Object.defineProperty(input, "format", { get() { throw new Error("getter broke") } })
  const result = payload(await session.callTool({ name: "desk_doctor", input }))
  assert.equal(result.code, "tool_exception")
  assert.equal(result.observed.message, "getter broke")
})

test("desk_status answers at once: a slow or failing runtime status never holds it up", async (t) => {
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  runtime.callTool = async () => { throw new Error("status exploded") }
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status_error, "status exploded")
  runtime.callTool = async () => { throw "string" }
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status_error, "string")
  runtime.callTool = async () => ({ content: [{ type: "text", text: "not json" }] })
  assert.match(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status_error, /JSON/u)
  // The runtime reports its own failure as an error result. Served as a detail, it read as a ready answer with no root.
  runtime.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ status: "error", tool: "desk_status", message: "status inspection child termination failed" }) }], isError: true })
  const failed = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(failed.status_error, "status inspection child termination failed")
  assert.equal(failed.tool, undefined, "the runtime's error result is not served as the detail")
  runtime.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ code: "refused" }) }], isError: true })
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status_error, '{"code":"refused"}')
  // desk_status's own timer is unreferenced (a real server is kept alive by its stdin), so the test holds the event loop open while a computation it controls is pending.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  let release
  let computations = 0
  runtime.callTool = () => {
    computations += 1
    return new Promise((resolve) => { release = () => resolve({ content: [{ type: "text", text: JSON.stringify({ status: "ok", local_db: { state: "late" } }) }] }) })
  }
  const started = Date.now()
  const slow = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.ok(Date.now() - started < 400, `desk_status took ${Date.now() - started} ms`)
  assert.match(slow.status_detail, /^unavailable: .*did not answer within this call's budget/u)
  assert.equal(slow.detail_pending, true)
  assert.equal(slow.state, "ready")
  // The session already knows which desk it admitted, so an answer without the runtime detail still names it.
  assert.deepEqual(slow.root, { path: session.context.root.root, source: "explicit-root" })
  // While that computation runs, another call waits only its own budget for it and does not start a second one.
  const joinedStarted = Date.now()
  assert.match(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status_detail, /^unavailable: a runtime status computation .* that started at \d{4}-.* is still running/u)
  assert.ok(Date.now() - joinedStarted < 200, `desk_status took ${Date.now() - joinedStarted} ms`)
  assert.equal(computations, 1)
  // A late detail is kept: the next call serves it, marked cached with when it was computed.
  const beforeLate = new Date().toISOString()
  release()
  await new Promise((resolve) => setImmediate(resolve))
  runtime.callTool = () => new Promise((resolve) => setTimeout(() => resolve({ content: [{ type: "text", text: "{}" }] }), 1000))
  const late = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(late.local_db.state, "late")
  assert.match(late.status_detail, /^cached: .*this detail is from \d{4}-/u)
  assert.ok(late.status_detail_from < beforeLate, "the detail is dated from when its computation started")
  assert.equal(late.detail_pending, undefined, "a cached detail still has the root and the rest")
  assert.equal(late.state, "ready", "the admission fields are current, not cached")
})

test("desk_status names who is serving even when the runtime status misses its budget", async (t) => {
  const pluginRoot = path.join(await mkTempRoot("desk-identity-"), "plugin")
  mkdirSync(pluginRoot, { recursive: true })
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "9.8.7" }))
  const mirror = path.join(pluginRoot, "source-mirror", "abc123")
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime, loadRuntime: async () => ({ runtimeServer: runtime, runtimeStatus: { state: "ready", plugin_root: pluginRoot, source_mirror_path: mirror, newest_release: { state: "current" } } }) })
  await session.admission.refresh()
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  runtime.callTool = () => new Promise(() => {})
  const identity = { plugin: { name: "desk", version: "9.8.7" }, plugin_root: pluginRoot, source_mirror_path: mirror, source_mirror_hash: "abc123", loaded: true, newest_release: { state: "current" } }
  const detail = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(detail.detail_pending, true)
  assert.deepEqual(detail.runtime, identity)
  assert.deepEqual(detail.pending, ["activation", "write_scope", "sync", "active_tasks", "factory"])
  const compact = payload(await session.callTool({ name: "desk_status", input: {} }))
  assert.equal(compact.detail_pending, true)
  assert.deepEqual(compact.runtime, identity)
  assert.equal(compact.plugin_version, "9.8.7")
  assert.deepEqual(compact.pending, ["activation", "write_scope", "sync", "waiting_for_hold"])
  runtime.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ status: "ok", runtime: { node: "kept" } }) }] })
  assert.deepEqual(payload(await session.callTool({ name: "desk_doctor", input: {} })).runtime, { node: "kept", ...identity })
})

test("a slow status still shows current log holds and never replays a resolved one", async (t) => {
  let held = true
  const runtime = fakeRuntime({
    callTool: () => new Promise(() => {}),
    logConflictFields: async () => held ? { desk_log_conflicts: [{ path: "t/work/log.md" }] } : {},
  })
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const status = async () => payload(await session.callTool({ name: "desk_status" }))
  const first = await status()
  assert.equal(first.detail_pending, true)
  assert.equal(first.desk_log_conflicts?.[0].path, "t/work/log.md")
  held = false
  assert.equal((await status()).desk_log_conflicts, undefined)
})

test("a failed log inspection leaves the status usable, and shutdown discards a late inspection", async (t) => {
  const entered = Promise.withResolvers()
  const runtime = fakeRuntime({
    logConflictFields: async () => { throw new Error("private log text") },
  })
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const status = () => session.callTool({ name: "desk_status", signal: new AbortController().signal }).then(payload)
  const failed = await status()
  assert.equal(failed.desk_log_conflicts[0].status, "unknown")
  assert.match(failed.desk_log_conflicts[0].reason, /reader stopped with an error.*desk_ready/u)
  assert.doesNotMatch(JSON.stringify(failed), /private log text/u)
  runtime.logConflictFields = ({ signal }) => new Promise(resolve => {
    entered.resolve(signal)
    signal.addEventListener("abort", () => resolve({ desk_log_conflicts: [{ path: "old/log.md" }] }), { once: true })
  })
  const late = status()
  const signal = await entered.promise
  await session.dispose()
  assert.equal(signal.aborted, true)
  assert.equal((await late).desk_log_conflicts, undefined)
})

test("status times out a log reader but disposal waits for that reader to exit", async (t) => {
  let reader, close
  const closed = new Promise(resolve => { close = resolve })
  const runtime = fakeRuntime({
    logConflictFields: ({ signal }) => { reader = signal; return closed.then(() => ({})) },
    waitForStatusInspection: signal => signal === reader ? closed : Promise.resolve(),
  })
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const reply = payload(await session.callTool({ name: "desk_status" }))
  assert.equal(reply.desk_log_conflicts[0].status, "unknown")
  assert.equal(reader.aborted, true)
  let done = false
  const shutdown = session.dispose().then(() => { done = true })
  await flush()
  await session.lastStartWritten()
  await flush()
  const early = done
  close()
  await shutdown
  assert.equal(early, false)
})

test("a stalled log check never holds the next write or changes a completed write into a retry", async (t) => {
  let started, finish, firstCheck
  const entered = new Promise(resolve => { started = resolve })
  const stuck = new Promise(resolve => { finish = resolve })
  const writes = []
  const runtime = fakeRuntime({
    logConflictFields: ({ signal }) => { firstCheck ??= signal; started(); return stuck },
    callTool: async ({ input, statusContext }) => {
      writes.push([input.note, firstCheck?.aborted ?? false])
      const fields = await (statusContext.checkLogs ?? runtime.logConflictFields)({})
      return { content: [{ type: "text", text: JSON.stringify({ status: "updated", ...fields }) }] }
    },
  })
  const { session } = await makeSession(t, { runtime, git: async () => ({ ok: false, stdout: "" }) })
  await session.admission.refresh()
  const write = note => session.callTool({ name: "task_update", input: { note } }).then(payload)
  const first = write("first")
  await entered
  const second = write("second")
  let beforeExit, timer
  try {
    await t.waitFor(() => assert.equal(writes.length, 2), { timeout: 1200 })
    beforeExit = await Promise.race([Promise.all([first, second]), new Promise(resolve => { timer = setTimeout(resolve, 1200) })])
  } finally {
    clearTimeout(timer)
    finish({})
  }
  assert.deepEqual(writes, [["first", false], ["second", false]], "the second write starts before the first log check times out")
  assert.deepEqual(beforeExit?.map(item => [item.status, item.desk_log_conflicts[0].status]), [["updated", "unknown"], ["updated", "unknown"]])
})

test("desk_ready waits for a log check that other replies send the agent there for", async (t) => {
  const waiting = [{ status: "waiting", reason: "Somebody staged the log" }]
  const runtime = fakeRuntime({
    logConflictFields: ({ signal }) => new Promise(resolve => {
      const timer = setTimeout(() => resolve({ desk_log_conflicts: waiting }), 1500)
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve({}) }, { once: true })
    }),
    callTool: async ({ statusContext }) => ({ content: [{ type: "text", text: JSON.stringify(await statusContext.checkLogs({})) }] }),
  })
  const { session } = await makeSession(t, { runtime, git: async () => ({ ok: false, stdout: "" }) })
  await session.admission.refresh()
  const conflicts = async name => payload(await session.callTool({ name, input: {} })).desk_log_conflicts
  assert.match((await conflicts("task_update"))[0].reason, /ran out of time.*Call desk_ready/u)
  assert.deepEqual(await conflicts("desk_ready"), waiting)
})

test("desk_status serves a fresh detail once no older computation is running, and a cached one after it", async (t) => {
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const conflicts = [{ path: "t/job/log.md", reason: "Keep both versions before restoring the file" }]
  runtime.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ status: "ok", local_db: { state: "fresh" }, desk_log_conflicts: conflicts }) }] })
  const fresh = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(fresh.local_db.state, "fresh")
  assert.deepEqual(fresh.desk_log_conflicts, conflicts)
  assert.equal(fresh.status_detail, undefined)
  assert.equal(fresh.status_detail_from, undefined)
  assert.equal(fresh.detail_pending, undefined)
  runtime.callTool = () => new Promise((resolve) => setTimeout(() => resolve({ content: [{ type: "text", text: "{}" }] }), 1000))
  const cachedStarted = Date.now()
  const cached = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.ok(Date.now() - cachedStarted < 200, `desk_status took ${Date.now() - cachedStarted} ms`)
  assert.equal(cached.local_db.state, "fresh")
  assert.equal(cached.desk_log_conflicts, undefined, "cached status must not repeat old recovery commands")
  assert.match(cached.status_detail, /^cached: .*this detail is from \d{4}-/u)
})

test("a hosted desk_status waits for a detail that started after the call, so one right after a save has the save", async (t) => {
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime, env: { DESK_HOSTED: "1" } })
  await session.admission.refresh()
  let saved = "before"
  let computations = 0
  runtime.callTool = async () => {
    computations += 1
    const text = JSON.stringify({ status: "ok", local_db: { state: saved } })
    await new Promise((resolve) => setTimeout(resolve, 250))
    return { content: [{ type: "text", text }] }
  }
  const status = async () => payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal((await status()).local_db.state, "before")
  const running = status()
  await waitUntil(() => computations === 2)
  saved = "after"
  // Several at once share one new computation, whatever was running when they arrived.
  for (const reply of await Promise.all([status(), status(), status()])) {
    assert.equal(reply.local_db.state, "after")
    assert.equal(reply.status_detail, undefined)
  }
  assert.equal((await running).local_db.state, "before")
  assert.equal(computations, 3)
})

test("desk_status: a call that arrives while a computation runs waits its own budget for that computation's answer", async (t) => {
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  let computations = 0
  runtime.callTool = () => {
    computations += 1
    return new Promise((resolve) => setTimeout(() => resolve({ content: [{ type: "text", text: JSON.stringify({ status: "ok", local_db: { state: "shared" }, desk_log_conflicts: [{ path: "t/job/log.md" }] }) }] }), 30))
  }
  const replies = (await Promise.all([session.callTool({ name: "desk_status", input: { detail: true } }), session.callTool({ name: "desk_status", input: { detail: true } })])).map(payload)
  assert.equal(computations, 1)
  assert.deepEqual(replies.map((reply) => reply.local_db.state), ["shared", "shared"])
  const joined = replies.filter((reply) => reply.status_detail !== undefined)
  assert.equal(joined.length, 1, "the call that started the computation gets a fresh detail, the one that joined it a detail marked with its start")
  assert.equal(joined[0].desk_log_conflicts, undefined)
  assert.match(joined[0].status_detail, /^cached: this detail comes from a runtime status computation .* already running when this call arrived; it started at \d{4}-/u)
  assert.equal(typeof joined[0].status_detail_from, "string")
})

test("desk_status stamps a detail it computed with the admission state it was computed under, never a later ready", async (t) => {
  let releaseAuthority
  const authorityGate = new Promise((resolve) => { releaseAuthority = resolve })
  const runtime = fakeRuntime({ verifyAuthority: async () => { await authorityGate; return { mode: "workspace" } } })
  const { session } = await makeSession(t, { runtime })
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  // The runtime reads the session while it is still admitting, then readiness arrives before the answer does: the detail is older than the admission state at the end of the call.
  runtime.callTool = async () => {
    const detail = JSON.stringify({ status: "ok", readiness: { detail: { controller_state: "LEXICAL_CONVERGING" } } })
    releaseAuthority()
    await waitUntil(() => session.admission.snapshot().state === "ready")
    return { content: [{ type: "text", text: detail }] }
  }
  const first = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(first.status_detail, undefined, "the detail was computed by this call, so it is not marked cached")
  assert.equal(first.readiness.detail.controller_state, "LEXICAL_CONVERGING")
  assert.notEqual(first.state, "ready", "a LEXICAL_CONVERGING detail is never reported next to a ready state")
  runtime.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ status: "ok", readiness: { detail: { controller_state: "READY" } } }) }] })
  const next = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(next.state, "ready")
  assert.equal(next.readiness.detail.controller_state, "READY")
})

test("desk_status abandons a stuck computation after its age limit, and the abandoned one never replaces newer detail", async (t) => {
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime, statusRunLimitMs: 300 })
  await session.admission.refresh()
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const reply = (state) => ({ content: [{ type: "text", text: JSON.stringify({ status: "ok", local_db: { state } }) }] })
  let computations = 0
  runtime.callTool = async () => { computations += 1; return reply("old") }
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).local_db.state, "old")
  let releaseStuck
  runtime.callTool = () => { computations += 1; return new Promise((resolve) => { releaseStuck = () => resolve(reply("stale")) }) }
  assert.match(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).status_detail, /^cached: .*did not answer within this call's budget; this detail is from \d{4}-.* \(\d+ s old\)/u)
  runtime.callTool = async () => { computations += 1; return reply("recovered") }
  // Within the age limit the stuck computation is still joined, and the reply says so.
  const joined = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(joined.local_db.state, "old")
  assert.match(joined.status_detail, /^cached: a runtime status computation .* is still running; this detail is from /u)
  assert.equal(computations, 2)
  // Past the limit, the next call starts a new computation and the runtime's recovery shows.
  await new Promise((resolve) => setTimeout(resolve, 350))
  const recovered = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(computations, 3)
  assert.equal(recovered.local_db.state, "recovered")
  assert.equal(recovered.status_detail, undefined)
  // The abandoned computation finishing late does not overwrite the newer detail.
  releaseStuck()
  await new Promise((resolve) => setImmediate(resolve))
  runtime.callTool = () => new Promise((resolve) => setTimeout(() => resolve(reply("slow")), 1000))
  const cached = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(cached.local_db.state, "recovered")
  assert.match(cached.status_detail, /^cached: /u)
})

// A session on a clock the test moves. Each status computation takes `work()` of its milliseconds, or never ends when that is Infinity, and stops when Desk stops it.
async function slowStatusSession(t, work) {
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const runtime = fakeRuntime()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const realNow = Date.now.bind(Date)
  let ahead = 0
  t.mock.method(Date, "now", () => realNow() + ahead)
  const runs = []
  runtime.callTool = ({ signal }) => new Promise((resolve, reject) => {
    const number = runs.length + 1
    runs.push({ due: Date.now() + work(), finish: () => resolve({ content: [{ type: "text", text: JSON.stringify({ status: "ok", local_db: { state: `run ${number}` } }) }] }) })
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  const advance = async (ms) => {
    for (const end = ahead + ms; ahead < end;) {
      ahead = Math.min(end, ahead + 1000)
      for (const run of runs) if (Date.now() >= run.due) run.finish()
      await flush()
    }
  }
  // The clock moves in one step, as it does when the computer wakes.
  const jump = async (ms) => {
    ahead += ms - 1000
    await advance(1000)
  }
  const ask = async () => {
    const started = realNow()
    const reply = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
    assert.ok(realNow() - started < 2000, `desk_status took ${realNow() - started} ms`)
    return reply
  }
  return { runs, advance, jump, ask }
}

for (const [work, every] of [[20, 12], [20, 1], [20, 19], [20, 300], [170, 12], [170, 61]]) {
  test(`desk_status gets its detail when that takes ${work} seconds and calls come ${every} seconds apart (#4475)`, async (t) => {
    const { runs, advance, ask } = await slowStatusSession(t, () => work * 1000)
    let reply = await ask()
    assert.equal(reply.detail_pending, true)
    let waited = 0
    for (; reply.detail_pending && waited < work * 10; waited += every) {
      await advance(every * 1000)
      reply = await ask()
    }
    assert.match(reply.local_db?.state ?? `nothing after ${waited} seconds and ${runs.length} runs`, /^run /u)
  })
}

test("desk_status still replaces stuck work after slow work, and goes back to its first limit once work is quick again (#4475)", async (t) => {
  let work = 20_000
  const { runs, advance, ask } = await slowStatusSession(t, () => work)
  for (let i = 0; i < 4; i += 1) { await ask(); await advance(12_000) }
  assert.match((await ask()).local_db.state, /^run /u)
  await advance(30_000)
  work = Infinity
  await ask()
  const stuck = runs.length
  await advance(41_000)
  work = 0
  await ask()
  assert.equal(runs.length, stuck + 1, "stuck work is replaced")
  await advance(1000)
  assert.equal((await ask()).local_db.state, `run ${stuck + 1}`)
  await advance(1000)
  work = Infinity
  await ask()
  const again = runs.length
  await advance(11_000)
  await ask()
  assert.equal(runs.length, again + 1)
})

test("desk_status replaces stuck work within 10 minutes, even after the computer slept during the work before it (#4475)", async (t) => {
  let work = 8 * 3_600_000
  const { runs, jump, ask } = await slowStatusSession(t, () => work)
  await ask()
  await jump(work)
  work = Infinity
  await ask()
  const stuck = runs.length
  await jump(10 * 60_000)
  await ask()
  assert.equal(runs.length, stuck + 1)
})

test("desk_status gives its detail within 10 minutes once work that was stuck for a long time can finish again (#4475)", async (t) => {
  let work = Infinity
  const { jump, ask } = await slowStatusSession(t, () => work)
  for (let minutes = 0; minutes < 90; minutes += 5) { await ask(); await jump(5 * 60_000) }
  work = 0
  let reply = await ask()
  for (let minutes = 0; reply.detail_pending && minutes < 11; minutes += 1) { await jump(60_000); reply = await ask() }
  assert.match(reply.local_db?.state ?? "nothing", /^run /u)
})

test("a replacement status waits for its aborted owned reader to close, and shutdown waits too", async (t) => {
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const runtime = fakeRuntime()
  let calls = 0
  let activeSignal
  let releaseReader
  const closed = new Promise((resolve) => { releaseReader = resolve })
  runtime.callTool = ({ signal }) => {
    calls += 1
    activeSignal = signal
    return calls === 1 ? new Promise(() => {}) :
      Promise.resolve({ content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }] })
  }
  runtime.waitForStatusInspection = () => closed
  const { session } = await makeSession(t, { runtime, statusRunLimitMs: 0 })
  await session.admission.refresh()
  await session.callTool({ name: "desk_status", input: { detail: true } })
  await session.callTool({ name: "desk_status", input: { detail: true } })
  assert.equal(activeSignal.aborted, true, "the old reader must be cancelled")
  assert.equal(calls, 1, "no second status may dispatch until the exact-owned reader closes")
  let disposed = false
  const shutdown = session.dispose().then(() => { disposed = true })
  await flush()
  assert.equal(disposed, false, "shutdown must await the retiring reader even after status replacement")
  releaseReader()
  await shutdown
  assert.equal(calls, 1, "a replacement invalidated by shutdown must never start later")
})

test("nonexit of a retired reader refuses replacement and fails shutdown while closing the search engine", async (t) => {
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const runtime = fakeRuntime()
  let calls = 0
  let engineClosed = false
  runtime.callTool = () => { calls += 1; return new Promise(() => {}) }
  runtime.createSearchEngine = () => fakeEngine({ async close() { engineClosed = true } })
  const error = Object.assign(new Error("reader did not exit"), { code: "status_reader_not_exited", pid: 123 })
  runtime.waitForStatusInspection = () => Promise.reject(error)
  const { session } = await makeSession(t, { runtime, statusRunLimitMs: 0 })
  await session.admission.refresh()
  await session.callTool({ name: "desk_status", input: { detail: true } })
  const result = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.match(result.status_error, /reader did not exit/u)
  assert.equal(calls, 1)
  await assert.rejects(session.dispose(), { code: "status_reader_not_exited", pid: 123 })
  assert.equal(engineClosed, true, "a reader failure must not skip closing the search engine")
  session.dispose = () => Promise.resolve()
})

test("natural status close failure retains ownership after the run settles, and verified exit permits recovery", async (t) => {
  const runtime = fakeRuntime()
  const error = Object.assign(new Error("naturally closed reader did not exit"), { code: "status_reader_not_exited", pid: 123 })
  let exited = false
  let calls = 0
  let firstSignal
  runtime.callTool = async ({ signal }) => {
    calls += 1
    if (calls === 1) { firstSignal = signal; throw error }
    return { content: [{ type: "text", text: JSON.stringify({ status: "ok", recovered: true }) }] }
  }
  runtime.waitForStatusInspection = (signal) => signal === firstSignal && !exited
    ? Promise.reject(error) : Promise.resolve()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const failed = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.match(failed.status_error, /naturally closed reader did not exit/u)
  const blocked = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.match(blocked.status_error, /naturally closed reader did not exit/u)
  assert.equal(calls, 1, "a settled natural-close failure must still block a second reader")
  await assert.rejects(session.dispose(), { code: "status_reader_not_exited", pid: 123 })
  exited = true
  await session.dispose()
})

test("actual late reader exit releases a previously failed natural close without permanently poisoning status", async (t) => {
  const runtime = fakeRuntime()
  let firstSignal
  let exited = false
  let calls = 0
  const error = Object.assign(new Error("reader did not exit"), { code: "status_reader_not_exited" })
  runtime.callTool = async ({ signal }) => {
    calls += 1
    if (calls === 1) { firstSignal = signal; throw error }
    return { content: [{ type: "text", text: JSON.stringify({ status: "ok", recovered: true }) }] }
  }
  runtime.waitForStatusInspection = (signal) => signal === firstSignal && !exited ? Promise.reject(error) : Promise.resolve()
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  await session.callTool({ name: "desk_status", input: { detail: true } })
  await session.callTool({ name: "desk_status", input: { detail: true } })
  assert.equal(calls, 1)
  exited = true
  const recovered = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(recovered.recovered, true)
  assert.equal(calls, 2)
  assert.equal(recovered.status_error, undefined)
})

for (const change of ["root", "policy", "person"]) {
  test(`settled reader ownership survives ${change} invalidation until verified exit`, async (t) => {
    const runtime = fakeRuntime()
    const error = Object.assign(new Error("owned reader still alive"), { code: "status_reader_not_exited" })
    let exited = false
    let calls = 0
    let firstSignal
    let resolution
    const args = { person: null }
    runtime.callTool = async ({ signal }) => {
      calls += 1
      if (calls === 1) { firstSignal = signal; throw error }
      return { content: [{ type: "text", text: JSON.stringify({ status: "ok" }) }] }
    }
    runtime.waitForStatusInspection = (signal) => signal === firstSignal && !exited ? Promise.reject(error) : Promise.resolve()
    const { session, root, base } = await makeSession(t, {
      runtime, args, resolveInputs: async () => resolution,
    })
    resolution = inputs({ root })
    await session.admission.refresh()
    await session.callTool({ name: "desk_status", input: { detail: true } })
    if (change === "root") {
      const nextRoot = path.join(base, "next")
      mkdirSync(nextRoot)
      resolution = inputs({ root: nextRoot })
    } else if (change === "policy") {
      resolution = inputs({ root, policy: { ...unsupported, semantic: "background" } })
    } else {
      mkdirSync(path.join(root, "desks", "ari"), { recursive: true })
      args.person = "ari"
      resolution = inputs({ root, policy: { ...unsupported, write_authority: "person" } })
    }
    await session.admission.refresh({ force: true })
    const blocked = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
    assert.match(blocked.status_error, /owned reader still alive/u)
    assert.equal(calls, 1)
    await assert.rejects(session.dispose(), { code: "status_reader_not_exited" })
    exited = true
    await session.dispose()
  })
}

test("desk_status answers while an admission attempt is still running", async (t) => {
  let release
  const { session } = await makeSession(t, { loadRuntime: () => new Promise((resolve) => { release = () => resolve({ runtimeServer: fakeRuntime(), runtimeStatus: {} }) }) })
  // The status wait's timer is unref'd (a real session's stdin keeps the process alive), so hold the event loop open the way stdin would.
  const stdin = setInterval(() => {}, 1000)
  t.after(() => clearInterval(stdin))
  const started = Date.now()
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.ok(Date.now() - started < 200, `desk_status took ${Date.now() - started} ms`)
  assert.equal(status.state, "admitting")
  release()
})

test("a runtime status keeps its own status value when ready", async (t) => {
  const runtime = fakeRuntime()
  runtime.callTool = async () => ({ content: [{ type: "text", text: JSON.stringify({ root: {} }) }] })
  const { session } = await makeSession(t, { runtime })
  await session.admission.refresh()
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(status.status, "ok")
  assert.equal(status.admission.writes, "available")
  assert.equal(status.admission.search, "started")
  assert.equal(status.admission.state_branch.kind, "not_configured")
  assert.equal(status.semantic, undefined)
})

test("state-directory repairs and last-start records, and an unwritable state directory is logged, never fatal", async (t) => {
  const repairing = { git: scriptedGit({ branch: null, onRemote: true }), inputs: { stateBranch: "main" }, watch: quietWatch }
  const { session, base, log } = await makeSession(t, repairing)
  const snapshot = await session.admission.refresh()
  assert.equal(snapshot.repair, "repaired: detached HEAD → main (was abcdef123456)")
  assert.match(readFileSync(path.join(base, "state", "repairs.log"), "utf8"), /detached HEAD → main/u)
  assert.match(log(), /state: ready \(repaired: detached HEAD/u)
  await session.lastStartWritten()
  assert.equal(JSON.parse(readFileSync(path.join(base, "state", "last-start.json"), "utf8")).repair, snapshot.repair)

  const blockedBase = await mkTempRoot("desk-session-unwritable-")
  const blocked = path.join(blockedBase, "file")
  writeFileSync(blocked, "not a directory")
  const unwritable = await makeSession(t, { ...repairing, git: scriptedGit({ branch: null, onRemote: true }), deskStateDir: path.join(blocked, "state") })
  assert.equal((await unwritable.session.admission.refresh()).state, "ready")
  await unwritable.session.lastStartWritten()
  assert.match(unwritable.log(), /could not append to the repair log/u)
  assert.match(unwritable.log(), /could not record last-start\.json/u)
})

test("the root's own start record begins with admitting, and desk_status points at it once the root is known", async (t) => {
  let release
  const loading = new Promise((resolve) => { release = resolve })
  const runtime = fakeRuntime()
  const { session, base, lines } = await makeSession(t, { loadRuntime: async () => { await loading; return { runtimeServer: runtime, runtimeStatus: { state: "ready" } } } })
  const noRoot = await makeSession(t, { resolveInputs: async () => ({ rootError: { name: "Error", message: "gone", code: "DESK_ROOT_UNAVAILABLE" } }) })
  await noRoot.session.admission.refresh()
  assert.equal(payload(await noRoot.session.callTool({ name: "desk_status", input: { detail: true } })).admission.last_start, path.join(noRoot.base, "state", "last-start.json"), "no root: the shared record")
  const root = path.join(base, "desk")
  const perRoot = path.join(base, "state", "last-start", `${lastStartRootKey(root)}.json`)
  const attempt = session.admission.refresh()
  try { await waitUntil(() => existsSync(perRoot)) } catch (error) {
    const failedWrites = () => lines.filter((line) => line.startsWith("[desk-mcp] could not record last-start.json")).length
    t.diagnostic(JSON.stringify({ atTimeout: {
      admissionRunning: session.admission.running, loadingRuntime: session.context.phase?.name === "loading_runtime",
      rootMatches: session.context.root?.root === root, failedWrites: failedWrites(),
    } }))
    // Disposal already waits for these writes. The writer settles even when it logged an error.
    void session.lastStartWritten().then(() => {
      t.diagnostic(JSON.stringify({ afterWrites: { perRootExists: existsSync(perRoot), failedWrites: failedWrites() } }))
    })
    throw error
  }
  assert.equal(JSON.parse(readFileSync(perRoot, "utf8")).state, "admitting", "the first state of the root's own record")
  assert.equal(JSON.parse(readFileSync(perRoot, "utf8")).root, root)
  release()
  assert.equal((await attempt).state, "ready")
  await session.lastStartWritten()
  assert.equal(JSON.parse(readFileSync(perRoot, "utf8")).state, "ready")
  assert.equal(payload(await session.callTool({ name: "desk_status", input: { detail: true } })).admission.last_start, perRoot)
})

test("closing the session waits for a running admission attempt, so a closed session no longer touches the desk", async (t) => {
  let release
  let resolving = false
  const { session, root } = await makeSession(t, {
    resolveInputs: async () => {
      resolving = true
      await new Promise((resolve) => { release = resolve })
      return inputs({ root })
    },
  })
  void session.admission.refresh({ force: true, waitMs: 0 })
  await waitUntil(() => resolving)
  let closed = false
  const closing = session.dispose().then(() => { closed = true })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(closed, false, "close must not finish while the attempt is still running")
  release()
  await closing
  assert.equal(session.admission.running, false)
})

test("closing the session resolves as soon as the running admission attempt finishes", async (t) => {
  let release
  let resolving = false
  const { session, root } = await makeSession(t, {
    resolveInputs: async () => {
      resolving = true
      await new Promise((resolve) => { release = resolve })
      return inputs({ root })
    },
  })
  void session.admission.refresh({ force: true, waitMs: 0 })
  await waitUntil(() => resolving)
  const closing = session.dispose()
  setTimeout(() => release(), 20)
  const started = Date.now()
  await closing
  assert.ok(Date.now() - started < 1000, "close follows the attempt, not the 2 s bound")
  assert.equal(session.admission.running, false)
})

test("closing the session closes its search engine at once, not after the admission attempt wait", async (t) => {
  let hold = false
  let closedAt = null
  const runtime = fakeRuntime({
    createSearchEngine: () => fakeEngine({ async close() { closedAt ??= Date.now() } }),
  })
  const { session, root } = await makeSession(t, {
    runtime,
    disposeAdmissionWaitMs: 1000,
    resolveInputs: () => (hold ? new Promise(() => {}) : Promise.resolve(inputs({ root }))),
  })
  await session.admission.refresh()
  assert.equal(session.admission.snapshot().state, "ready")
  assert.notEqual(session.context.search, null)
  // An attempt that never finishes is running when the session closes.
  hold = true
  void session.admission.refresh({ force: true, waitMs: 0 })
  assert.equal(session.admission.running, true)
  const started = Date.now()
  await session.dispose()
  const disposedMs = Date.now() - started
  assert.notEqual(closedAt, null, "the search engine was closed")
  assert.ok(closedAt - started < 300, `the search engine closed after ${closedAt - started} ms, not alongside the attempt wait`)
  assert.ok(disposedMs >= 900, "close still waited for the attempt up to its bound")
})

test("closing the session stops waiting for an admission attempt that never finishes", async (t) => {
  let resolving = false
  const { session } = await makeSession(t, {
    resolveInputs: () => { resolving = true; return new Promise(() => {}) },
    disposeAdmissionWaitMs: 50,
  })
  void session.admission.refresh({ force: true, waitMs: 0 })
  await waitUntil(() => resolving)
  const started = Date.now()
  await session.dispose()
  assert.ok(Date.now() - started >= 40, "close waited for the attempt up to its bound")
  assert.equal(session.admission.running, true, "the stuck attempt is left behind")
})

test("a search engine whose close fails is still forgotten, and dispose closes the search engine", async (t) => {
  const failing = await makeSession(t, { runtime: fakeRuntime({ createSearchEngine: () => fakeEngine({ close: async () => { throw new Error("already gone") } }) }) })
  await failing.session.admission.refresh()
  failing.session.dispose()
  await flush()
  assert.equal(failing.session.context.search, null)
  const closed = []
  const { session } = await makeSession(t, { runtime: fakeRuntime({ createSearchEngine: () => fakeEngine({ close: async () => closed.push(1) }) }) })
  await session.admission.refresh()
  session.dispose()
  await flush()
  assert.deepEqual(closed, [1])
})

test("the default stderr and git probes are real", async (t) => {
  const base = await mkTempRoot("desk-session-defaults-")
  const session = createDeskSession({
    args: {},
    deskStateDir: path.join(base, "state"),
    readinessStateHome: path.join(base, "readiness"),
    resolveInputs: async () => ({ root: { root: base }, activationError: new Error("stop here") }),
    loadRuntime: async () => assert.fail("not reached"),
  })
  t.after(() => session.dispose())
  const originalWrite = process.stderr.write
  const writes = []
  process.stderr.write = (text) => { writes.push(String(text)); return true }
  try {
    assert.equal((await session.admission.refresh()).state, "degraded:activation_config_invalid")
  } finally {
    process.stderr.write = originalWrite
  }
  assert.match(writes.join(""), /\[desk-mcp\] state: degraded:activation_config_invalid/u)
})

test("task_focus answers without write authority or a write gate, and one focus is held for the whole session", async (t) => {
  const seen = []
  const runtime = fakeRuntime({
    callTool: async ({ name, statusContext }) => {
      seen.push({ name, focus: statusContext.focus })
      return { content: [{ type: "text", text: JSON.stringify({ status: "ok", tool: name }) }] }
    },
  })
  const { session } = await makeSession(t, { runtime, inputs: { policy: { ...unsupported, write_authority: "person" } } })
  await session.admission.refresh()
  assert.equal(requirementMet("write", session.context), false, "this session has no write authority")
  assert.equal(payload(await session.callTool({ name: "task_focus", input: { clear: true } })).status, "ok")
  await session.callTool({ name: "desk_search", input: {} })
  await session.callTool({ name: "task_focus", input: { clear: true } })
  const focusCalls = seen.filter((call) => call.name === "task_focus")
  assert.equal(focusCalls.length, 2)
  assert.equal(focusCalls[0].focus, focusCalls[1].focus, "the same holder reaches every call")
  assert.equal(seen.find((call) => call.name === "desk_search").focus, focusCalls[0].focus)
  assert.equal(focusCalls[0].admission, undefined)
  assert.equal(focusCalls[0].focus.get(), null)
})

test("task_focus waits a bounded time for admission still running, then declares without write authority", async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const runtime = fakeRuntime()
  // Admission loads the runtime late: the call waits for it, inside the bound.
  const slow = await makeSession(t, { runtime, loadRuntime: async () => { await gate; return { runtimeServer: runtime, runtimeStatus: {} } }, inputs: { policy: { ...unsupported, write_authority: "person" } } })
  const pending = slow.session.callTool({ name: "task_focus", input: { clear: true } })
  await flush()
  release()
  const answered = payload(await pending)
  assert.equal(answered.status, "ok")
  assert.equal(requirementMet("write", slow.session.context), false, "the declaration gained no write authority")
})

test("task_focus refuses with the existing message when admission does not finish in the bound", async (t) => {
  const late = new Promise((resolve) => setTimeout(() => resolve({ outcome: { state: "degraded", code: "artifact_integrity_invalid", fix: "refresh", diagnostic: { reason: "missing_pack" } } }), 400))
  const { session } = await makeSession(t, { focusWaitMs: 30, loadRuntime: () => late })
  const started = Date.now()
  const refused = payload(await session.callTool({ name: "task_focus", input: { clear: true } }))
  assert.equal(refused.status, "degraded")
  assert.equal(refused.tool, "task_focus")
  assert.match(refused.summary, /the desk root and the Desk runtime/u)
  assert.ok(Date.now() - started < 2000)
})

// With no state branch configured, a write is still refused before any tool runs when HEAD is detached or off the branch the remote names as its default. Any named branch is fine when the remote names none.
function branchGit(state) {
  return ({ args }) => {
    const key = args.join(" ")
    if (key.startsWith("rev-parse --show-toplevel")) return { ok: true, stdout: "/repo\n/repo/.git" }
    if (key.includes("refs/remotes/origin/HEAD")) return state.remoteDefault ? { ok: true, stdout: `origin/${state.remoteDefault}` } : { ok: false, stdout: "" }
    if (key.startsWith("rev-parse --verify --quiet refs/remotes/origin/")) return state.remoteRef === false ? { ok: false, stdout: "" } : { ok: true, stdout: "abcdef1234567890" }
    if (key.startsWith("symbolic-ref")) return state.branch ? { ok: true, stdout: state.branch } : { ok: false, stdout: "" }
    return { ok: false, stdout: "" }
  }
}

test("with no state branch configured, a write is refused before any tool runs on a detached HEAD or off the remote's default branch", async (t) => {
  const state = { branch: "main", remoteDefault: "main" }
  const { session, runtime } = await makeSession(t, { git: branchGit(state), watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "ready")
  assert.equal(payload(await session.callTool({ name: "task_create" })).tool, "task_create")
  assert.equal(runtime.calls.length, 1)

  state.branch = "feature"
  assert.equal(payload(await session.callTool({ name: "task_create" })).tool, "task_create", "a feature branch publishes to the remote's default branch, so its writes reach the tool")
  state.remoteRef = false
  const off = await session.callTool({ name: "task_create" })
  assert.equal(off.isError, true)
  assert.equal(payload(off).code, "write_publication_unreachable")
  assert.match(payload(off).fix, /on branch feature.*publish to main.*Look further.*nothing was written/u)

  state.remoteRef = true
  state.branch = null
  const detached = await session.callTool({ name: "task_create" })
  assert.equal(payload(detached).code, "write_branch_detached")
  assert.equal(runtime.calls.length, 2, "only the publishable branch write reached a tool; the refused ones did not")

  state.branch = "master"
  state.remoteDefault = null
  assert.equal(payload(await session.callTool({ name: "task_create" })).tool, "task_create", "no remote default: any named branch is allowed")
  assert.equal(payload(await session.callTool({ name: "desk_search", input: { query: "x" } })).tool, "desk_search")
})

test("a checkout outside Git is not refused by the branch rule", async (t) => {
  const { session } = await makeSession(t, { git: () => ({ ok: false, stdout: "" }), watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "ready")
  assert.equal(payload(await session.callTool({ name: "task_create" })).tool, "task_create")
})

test("with a state branch configured and HEAD on it, a write reaches the tool", async (t) => {
  const state = { branch: "main", onRemote: true, upstream: true }
  const { session, runtime } = await makeSession(t, { git: scriptedGit(state), inputs: { stateBranch: "main" }, watch: quietWatch })
  assert.equal((await session.admission.refresh()).state, "ready")
  assert.equal(payload(await session.callTool({ name: "task_create" })).tool, "task_create")
  assert.equal(runtime.calls.length, 1)
})

test("desk_status names the step a running admission attempt is in, and clears it when the attempt ends", async (t) => {
  // The status budget timers are unref'd by design; keep this test's loop alive while the runtime load is held.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  let release
  let reportPhase
  const { session } = await makeSession(t, {
    loadRuntime: (activation, { onPhase }) => new Promise((resolve) => {
      reportPhase = onPhase
      release = () => resolve({ runtimeServer: fakeRuntime(), runtimeStatus: {} })
    }),
  })
  const phases = async () => {
    const admission = payload(await session.callTool({ name: "desk_status", input: { detail: true } })).admission
    return [admission.phase, admission.phase_since]
  }
  let [phase, since] = await phases()
  assert.equal(phase, "loading_runtime")
  assert.match(since, /^\d{4}-\d\d-\d\dT/u)
  reportPhase("building:runtime-cache")
  assert.equal((await phases())[0], "building:runtime-cache", "a step reported by the runtime load replaces the coarse one")
  release()
  await session.admission.refresh({ waitMs: 5000 })
  ;[phase, since] = await phases()
  assert.equal(phase, null)
  assert.equal(since, null)
})

test("a session disposed while the member's GitHub question is pending admits no person", async (t) => {
  let release
  let asked
  const gate = new Promise((resolve) => { release = resolve })
  const question = new Promise((resolve) => { asked = resolve })
  const runtime = fakeRuntime({
    settleMember: async () => { asked(); await gate; return { crew: true, person: "ari", source: "crew-roster", identity: "ari_example", problem: null } },
  })
  const root = path.join(await mkTempRoot("desk-session-member-"), "desk")
  mkdirSync(root, { recursive: true })
  const member = { crew: true, person: null, source: null, identity: null, logins: ["ari_example", "bob_example"], candidates: [{ alias: "ari", identity: "ari_example" }, { alias: "bob", identity: "bob_example" }], pending: "choose", problem: null }
  const { session } = await makeSession(t, { runtime, resolveInputs: async () => ({ ...inputs({ root }), member }) })
  const admitting = session.admission.refresh({ force: true })
  await question
  await session.dispose()
  release()
  await admitting
  assert.equal(session.context.person, null)
  assert.equal(session.context.authorityAdmitted, false)
})

test("a focus queued behind a roster check uses the replacement runtime's admitted person after a swap", async (t) => {
  const root = await mkTempRoot("desk-session-member-swap-")
  writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ name: "desk", version: "9.0.1" }))
  const member = { crew: true, person: "pat", source: "crew-roster", identity: "pat_example", problem: null }
  const replacement = fakeRuntime()
  const runtimeRefresher = {
    ready: false, poke() {}, describe() { return {} }, swapped() {},
    take() {
      this.ready = false
      return { loaded: { runtimeServer: replacement, runtimeStatus: { plugin_root: root } } }
    },
  }
  let release
  let block = false
  const { session } = await makeSession(t, { runtimeRefresher, resolveInputs: async () => {
    if (block) await new Promise(resolve => { release = resolve })
    return { ...inputs({ root }), member }
  } })
  await session.start()
  block = true
  const checking = session.admission.refresh()
  await waitUntil(() => release)
  const focus = session.callTool({ name: "task_focus", input: { track: "ops", slug: "member-card" } })
  await flush()
  runtimeRefresher.ready = true
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  block = false
  release()
  await checking
  assert.equal(status.state, "admitting")
  assert.equal(payload(await focus).person, "pat")
  assert.equal(replacement.calls[0].person, "pat")
})

test("a member lookup that throws ends admission in a named degraded state, not a crash", async (t) => {
  const runtime = fakeRuntime({ settleMember: async () => { throw new TypeError("unexpected member failure") } })
  const root = path.join(await mkTempRoot("desk-session-member-throws-"), "desk")
  mkdirSync(root, { recursive: true })
  let member = { crew: true, person: null, source: null, identity: null, logins: [], pending: "whoami", problem: null }
  const { session } = await makeSession(t, { runtime, resolveInputs: async () => ({ ...inputs({ root }), member }) })
  await session.admission.refresh({ force: true })
  assert.equal(session.admission.snapshot().state, "degraded:admission_exception")
  assert.equal(session.context.authorityAdmitted, false)
  const status = payload(await session.callTool({ name: "desk_status", input: { detail: true } }))
  assert.equal(status.code, "admission_exception")
  assert.equal(status.root.path, root)
  assert.equal(status.admission.writes, "refused")
  assert.equal(status.write_scope, undefined)
  const task = { track: "ops", slug: "member-card" }
  for (const input of [task, { ...task, turn_end: { kind: "no_ready_work", checked: "queue" } }]) {
    const refused = await session.callTool({ name: "task_focus", input })
    assert.equal(refused.isError, true)
    assert.equal(payload(refused).code, "admission_exception")
    assert.match(payload(refused).summary, /Crew member/u)
    assert.equal(payload(refused).observed.message, "unexpected member failure")
    assert.match(payload(refused).fix, /desk_status/u)
  }
  assert.equal(runtime.calls.length, 0, "no workspace card lookup while membership is unresolved")
  delete runtime.settleMember
  member = { crew: true, person: "pat", source: "crew-roster", identity: "pat_example", problem: null }
  const recovered = await session.callTool({ name: "task_focus", input: task })
  assert.equal(payload(recovered).person, "pat", "a runtime without a resolver can use the launcher’s loaded one")
})

test("desk_doctor records the factory answer through the session's own call and returns only that record", async (t) => {
  const asked = []
  const answers = { yes: { status: "recorded", store: "ourostack/factory", contribute: true, account: "example-user" } }
  const { session } = await makeSession(t, { answerFactoryConsent: async (request) => { asked.push(request); return answers.yes } })
  const recorded = await session.callTool({ name: "desk_doctor", input: { factory_consent: "yes" } })
  assert.deepEqual(payload(recorded), answers.yes)
  assert.equal(recorded.isError, undefined)
  assert.equal(asked[0].answer, "yes")
  await session.start()
  assert.equal(session.admission.snapshot().state, "ready")
  assert.deepEqual(payload(await session.callTool({ name: "desk_doctor", input: { factory_consent: "yes" } })), answers.yes, "an admitted session answers through the operation queue")
  assert.equal(asked.at(-1).deskRoot, session.context.root.root)
})

test("desk_doctor's factory answer reaches Desk's own recorder by default, and an unbound session has no store to answer", async (t) => {
  const { session } = await makeSession(t)
  const refused = await session.callTool({ name: "desk_doctor", input: { factory_consent: "no" } })
  assert.equal(refused.isError, true)
  assert.equal(payload(refused).code, "factory_no_store")
})

// Focus continuity across an idle restart (src/runtime/focus-handoff.js): what the session keeps, and how it restores.
async function declaredSnapshot(t, task, options = {}) {
  const first = await makeSession(t, { runtime: fakeRuntime({ checkFocusCard: async () => ({ found: true }) }), ...options })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: task === null ? { clear: true } : task })
  return { first, snapshot: first.session.focusSnapshot() }
}
const harbor = { track: "ops", slug: "harbor-lights" }
async function secondSession(t, first, { checkFocusCard, inputs: more, root, args } = {}) {
  const second = await makeSession(t, {
    ...(args ? { args } : {}),
    inputs: { root: undefined, ...more },
    runtime: fakeRuntime(checkFocusCard === undefined ? {} : { checkFocusCard }),
    resolveInputs: async () => inputs({ root: root ?? first.root, ...(more ?? {}) }),
  })
  await second.session.admission.refresh()
  return second
}

test("a declared focus is snapshotted with its scope and restored into a session with the same scope, without any tool call", async (t) => {
  const { first, snapshot } = await declaredSnapshot(t, harbor, { runtime: fakeRuntime({
    callTool: async ({ name, input, statusContext }) => { if (name === "task_focus") statusContext.focus.set({ track: input.track, slug: input.slug }); return { content: [{ type: "text", text: "{}" }] } },
    checkFocusCard: async () => ({ found: true }),
  }) })
  assert.equal(snapshot.declared, true)
  assert.deepEqual(snapshot.task, harbor)
  const asked = []
  const second = await secondSession(t, first, { checkFocusCard: async (request) => { asked.push(request); return { found: true } } })
  assert.deepEqual(await second.session.restoreFocus({ snapshot }, { budgetMs: 2000 }), { outcome: "restored" })
  assert.deepEqual(second.runtime.calls, [], "no tool was called to restore")
  assert.equal(asked.length, 1)
  assert.deepEqual(await second.session.restoreFocus({ snapshot }), { outcome: "already_declared" })
})

test("a focus is not restored into another scope, and a note says so", async (t) => {
  const { first, snapshot } = await declaredSnapshot(t, harbor, { runtime: fakeRuntime({
    callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } },
  }) })
  const second = await secondSession(t, first, { checkFocusCard: async () => ({ found: true }), root: (await makeSession(t)).root })
  assert.deepEqual(await second.session.restoreFocus({ snapshot }), { outcome: "scope_changed" })
  assert.equal(second.session.focusSnapshot().unknownPrior, true)
})

test("a different person is never restored silently, while an activation change alone keeps the focus", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  const found = async () => ({ found: true })
  const personChanged = await secondSession(t, first, { checkFocusCard: found, args: { person: "someone-else" } })
  assert.notEqual((await personChanged.session.restoreFocus({ snapshot })).outcome, "restored")
  assert.equal(personChanged.session.focusSnapshot().unknownPrior, true)
  const runtimeOnly = await secondSession(t, first, { checkFocusCard: found, inputs: { activationStatus: { build: "a-newer-build" } } })
  assert.equal((await runtimeOnly.session.restoreFocus({ snapshot })).outcome, "restored")
})

test("a focus declared by task_create is snapshotted like a task_focus one, and a failed declaration keeps the prior focus", async (t) => {
  const other = { track: "ops", slug: "other-task" }
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ name, input, statusContext }) => {
    if (name === "task_create" && input.focus === true) statusContext.focus.set({ track: input.track, slug: input.slug })
    if (name === "task_focus" && input.fail === true) throw new Error("declaration failed")
    return { content: [{ type: "text", text: "{}" }] }
  } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_create", input: { ...harbor, title: "Harbor", focus: true } })
  assert.deepEqual(first.session.focusSnapshot().task, harbor)
  await first.session.callTool({ name: "task_focus", input: { ...other, fail: true } }).catch(() => {})
  assert.deepEqual(first.session.focusSnapshot().task, harbor, "the failed declaration changed nothing")
  const second = await secondSession(t, first, { checkFocusCard: async () => ({ found: true }) })
  assert.equal((await second.session.restoreFocus({ snapshot: first.session.focusSnapshot() })).outcome, "restored")
})

test("a restore into a session whose authority is not settled is unknown, never a declaration", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  const unsettled = await makeSession(t, { runtime: fakeRuntime({ checkFocusCard: async () => ({ found: true }) }), resolveInputs: () => new Promise(() => {}) })
  assert.equal((await unsettled.session.restoreFocus({ snapshot }, { budgetMs: 50 })).outcome, "unknown")
  assert.equal(unsettled.session.focusSnapshot().declared, false)
})

test("a missing card, an unreadable lookup, an old runtime and a hung lookup leave a visible note, not a declaration", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  for (const [checkFocusCard, outcome] of [[async () => ({ found: false }), "card_missing"], [async () => { throw new Error("boom") }, "unknown"], [undefined, "unknown"]]) {
    const second = await secondSession(t, first, { checkFocusCard })
    assert.equal((await second.session.restoreFocus({ snapshot })).outcome, outcome)
    assert.equal(second.session.focusSnapshot().unknownPrior, true)
  }
  let late
  const second = await secondSession(t, first, { checkFocusCard: () => new Promise((resolve) => { late = resolve }) })
  const started = Date.now()
  assert.equal((await second.session.restoreFocus({ snapshot }, { budgetMs: 50 })).outcome, "unknown")
  assert.ok(Date.now() - started < 1500)
  late({ found: true })
  await flush()
  assert.equal(second.session.focusSnapshot().declared, false, "a lookup answering after the deadline commits nothing")
})

test("a restore the proxy gives more than 2 s still restores the focus when the lookup takes longer than that (#4071)", async (t) => {
  const { first, snapshot } = await declaredSnapshot(t, harbor, { runtime: fakeRuntime({
    callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } },
  }) })
  const second = await secondSession(t, first, { checkFocusCard: () => new Promise((resolve) => setTimeout(resolve, 2200, { found: true })) })
  assert.equal((await second.session.restoreFocus({ snapshot }, { budgetMs: 10000 })).outcome, "restored")
})

test("an abort during the lookup, or a declaration made meanwhile, wins over the lookup's answer", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  let answer
  const second = await secondSession(t, first, { checkFocusCard: () => new Promise((resolve) => { answer = resolve }) })
  const controller = new AbortController()
  const pending = second.session.restoreFocus({ snapshot }, { signal: controller.signal })
  await waitUntil(() => answer !== undefined)
  controller.abort()
  assert.equal((await pending).outcome, "unknown")
  answer({ found: true })
  await flush()
  assert.equal(second.session.focusSnapshot().declared, false)
  const third = await secondSession(t, first, { checkFocusCard: () => new Promise((resolve) => { answer = resolve }) })
  answer = undefined
  const racing = third.session.restoreFocus({ snapshot })
  await waitUntil(() => answer !== undefined)
  await third.session.callTool({ name: "task_focus", input: { clear: true } })
  answer({ found: true })
  assert.ok(["already_declared", "unknown"].includes((await racing).outcome))
})

test("restore requests with an undeclared snapshot, a note-only request or a malformed one change nothing they should not", async (t) => {
  const { session } = await makeSession(t)
  await session.admission.refresh()
  assert.equal((await session.restoreFocus({ snapshot: undefined })).outcome, "undeclared")
  assert.equal(session.focusSnapshot().declared, false)
  assert.equal(session.focusSnapshot().unknownPrior, undefined)
  assert.equal((await session.restoreFocus({ snapshot: { declared: true, task: 7, scope: "x" } })).outcome, "unknown")
  assert.equal(session.focusSnapshot().unknownPrior, true)
  const noted = await makeSession(t)
  await noted.session.admission.refresh()
  assert.equal((await noted.session.restoreFocus({ unknown: "server_crashed" })).outcome, "unknown")
  assert.equal(noted.session.focusSnapshot().unknownPrior, true)
  assert.deepEqual(noted.runtime.calls, [])
})

test("restore edge cases: an explicit clear is carried, a bad budget never waits, and a lookup that throws after an abort changes nothing more", async (t) => {
  const declaring = (value) => fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(value); return { content: [{ type: "text", text: "{}" }] } } })
  const cleared = await makeSession(t, { runtime: declaring(null) })
  await cleared.session.admission.refresh()
  await cleared.session.callTool({ name: "task_focus", input: { clear: true } })
  const clearedSnapshot = cleared.session.focusSnapshot()
  assert.equal(clearedSnapshot.task, null)
  const intoClear = await secondSession(t, cleared)
  assert.equal((await intoClear.session.restoreFocus({ snapshot: clearedSnapshot })).outcome, "restored")
  assert.equal(intoClear.session.focusSnapshot().task, null)

  const first = await makeSession(t, { runtime: declaring(harbor) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  const noBudget = await secondSession(t, first, { checkFocusCard: async () => ({ found: true }) })
  assert.equal((await noBudget.session.restoreFocus({ snapshot }, { budgetMs: null })).outcome, "unknown")

  const controller = new AbortController()
  const throwing = await secondSession(t, first, { checkFocusCard: () => { controller.abort(); throw new Error("x") } })
  assert.equal((await throwing.session.restoreFocus({ snapshot }, { signal: controller.signal })).outcome, "unknown")
  assert.equal(throwing.session.focusSnapshot().unknownPrior, undefined, "an aborted restore leaves no note")

})

test("a declared focus whose authority is no longer settled snapshots as unknown, and a restore that cannot be admitted at all leaves a note", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  first.session.context.authorityAdmitted = false
  assert.deepEqual(first.session.focusSnapshot(), { declared: false, unknownPrior: true })

  const snapshot = { declared: true, task: harbor, scope: "s" }
  const refused = await makeSession(t, { runtime: fakeRuntime({ checkFocusCard: async () => ({ found: true }) }), resolveInputs: async () => { throw new Error("no desk") } })
  await refused.session.admission.refresh()
  assert.equal((await refused.session.restoreFocus({ snapshot }, { budgetMs: 500 })).outcome, "unknown")
  assert.equal(refused.session.focusSnapshot().unknownPrior, true)
  assert.equal((await refused.session.restoreFocus({ unknown: "x" })).outcome, "unknown")
})

test("a restore aborted while it waits its turn behind another restore never starts", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  let answer
  let lookups = 0
  const second = await secondSession(t, first, { checkFocusCard: () => { lookups += 1; return new Promise((resolve) => { answer = resolve }) } })
  const slow = second.session.restoreFocus({ snapshot })
  await waitUntil(() => answer !== undefined)
  const controller = new AbortController()
  const queued = second.session.restoreFocus({ snapshot }, { signal: controller.signal })
  controller.abort()
  answer({ found: true })
  assert.equal((await slow).outcome, "restored")
  assert.equal((await queued).outcome, "unknown")
  assert.equal(lookups, 1)
})

test("disposing the session aborts a restore that is still looking up its card", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  let answer
  const second = await secondSession(t, first, { checkFocusCard: () => new Promise((resolve) => { answer = resolve }) })
  const pending = second.session.restoreFocus({ snapshot })
  await waitUntil(() => answer !== undefined)
  await second.session.dispose()
  assert.equal((await pending).outcome, "unknown")
  answer({ found: true })
  await flush()
  assert.equal(second.session.focusSnapshot().declared, false)
})

test("a focus keeps the owner who declared it: a person admitted later at the same desk makes it unknown, never theirs", async (t) => {
  const found = async () => ({ found: true })
  const declare = async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } }
  const base = await mkTempRoot("desk-session-owner-")
  const root = path.join(base, "desk")
  mkdirSync(root, { recursive: true })
  const args = { person: "ari" }
  const current = { build: "one" }
  const runtime = fakeRuntime({ callTool: declare, checkFocusCard: found, verifyAuthority: async () => ({ mode: "person", person: args.person }) })
  const first = await makeSession(t, { args, runtime, resolveInputs: async () => inputs({ root, policy: { ...unsupported, write_authority: "person" }, activationStatus: { build: current.build } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  assert.equal(first.session.focusSnapshot().declared, true)
  // A change of runtime or build alone is not a change of owner.
  current.build = "two"
  await first.session.admission.refresh()
  await waitUntil(() => first.session.focusSnapshot().declared === true)
  args.person = "bob"
  await first.session.admission.refresh()
  await waitUntil(() => first.session.focusSnapshot().unknownPrior === true)
  assert.deepEqual(first.session.focusSnapshot(), { declared: false, unknownPrior: true }, "ari's declaration is not relabelled with bob's scope")
  // What the same session declares under the new owner is the new owner's.
  await first.session.callTool({ name: "task_focus", input: harbor })
  assert.equal(first.session.focusSnapshot().declared, true)
})

test("a restore that was aborted or whose session was disposed before it started commits and notes nothing, on every path", async (t) => {
  const first = await makeSession(t, { runtime: fakeRuntime({ callTool: async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } } }) })
  await first.session.admission.refresh()
  await first.session.callTool({ name: "task_focus", input: harbor })
  const snapshot = first.session.focusSnapshot()
  const asked = []
  const second = await secondSession(t, first, { checkFocusCard: async (request) => { asked.push(request); return { found: true } } })
  const aborted = new AbortController()
  aborted.abort()
  for (const request of [{ snapshot }, { snapshot: { declared: true, task: 7, scope: "x" } }, { unknown: "server_crashed" }, { snapshot: undefined }]) {
    assert.deepEqual(await second.session.restoreFocus(request, { signal: aborted.signal }), { outcome: "unknown" })
    assert.deepEqual(second.session.focusSnapshot(), { declared: false }, "no declaration and no note")
  }
  assert.deepEqual(asked, [], "the card was never looked up")
  const third = await secondSession(t, first, { checkFocusCard: async () => ({ found: true }) })
  third.session.dispose()
  for (const request of [{ snapshot }, { unknown: "server_crashed" }]) {
    assert.deepEqual(await third.session.restoreFocus(request), { outcome: "unknown" })
  }
  assert.equal(third.session.focusSnapshot().unknownPrior, undefined)
})

test("a task_focus declared before authority settles keeps its focus once the same binding admits, and stays unknown if the admitted person differs (#1811)", async (t) => {
  const declare = async ({ statusContext }) => { statusContext.focus.set(harbor); return { content: [{ type: "text", text: "{}" }] } }
  const base = await mkTempRoot("desk-session-preauth-")
  const root = path.join(base, "desk")
  mkdirSync(root, { recursive: true })
  let allowAuth = false
  let resolvedPerson = null
  const runtime = fakeRuntime({
    callTool: declare,
    checkFocusCard: async () => ({ found: true }),
    verifyAuthority: async () => {
      if (!allowAuth) throw Object.assign(new Error("authority pending"), { code: "authority_invalid" })
      return resolvedPerson === null ? { mode: "workspace", person: null } : { mode: "person", person: resolvedPerson }
    },
  })
  // Case 1: task_focus runs while authority is degraded (person: null), then workspace authority (person: null) admits.
  const first = await makeSession(t, {
    runtime,
    resolveInputs: async () => inputs({ root, policy: { ...unsupported, write_authority: resolvedPerson === null ? "workspace" : "person" } }),
  })
  await first.session.admission.refresh()
  const focused = await first.session.callTool({ name: "task_focus", input: harbor })
  assert.equal(focused.isError, undefined)
  assert.deepEqual(first.session.focusSnapshot(), { declared: false, unknownPrior: true }, "not snapshotted before authority settles")
  allowAuth = true
  await first.session.admission.refresh()
  const settledSnap = first.session.focusSnapshot()
  assert.equal(settledSnap.declared, true, "same root, policy and person settles declaredScope")
  assert.deepEqual(settledSnap.task, harbor)

  // Case 2: task_focus runs while authority is degraded (person: null), then a different person admits.
  allowAuth = false
  resolvedPerson = "ari"
  const second = await makeSession(t, {
    args: { person: "ari" },
    runtime,
    resolveInputs: async () => inputs({ root, policy: { ...unsupported, write_authority: "person" } }),
  })
  await second.session.admission.refresh()
  await second.session.callTool({ name: "task_focus", input: harbor })
  allowAuth = true
  await second.session.admission.refresh()
  assert.deepEqual(second.session.focusSnapshot(), { declared: false, unknownPrior: true }, "never relabels a pre-authority focus when admitted person differs")
})

test("desk_doctor holds a session's pushes while Desk is still starting, desk_status says so, and ending the hold pushes what waited", async (t) => {
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("desk-hold-"), COPILOT_AGENT_SESSION_ID: "held" }
  const pushed = []
  const { session, root } = await makeSession(t, { env, schedulePush: (options) => { pushed.push(options.root); return "pending" } })
  const call = async (name, input) => JSON.parse((await session.callTool({ name, input })).content[0].text)
  assert.equal((await call("desk_doctor", { hold_pushes: true })).pushes, "held")
  await session.start()
  assert.match((await call("desk_status", {})).pushes, /This session holds Desk's pushes/u)
  assert.deepEqual(pushed, [])
  assert.match((await call("desk_doctor", { hold_pushes: false })).note, /started pushing/u)
  assert.deepEqual(pushed, [root])
  assert.equal((await call("desk_status", {})).pushes, undefined)
})

test("a hold that ends on a feature branch says how to find the saves Desk won't push", async (t) => {
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("desk-hold-branch-"), COPILOT_AGENT_SESSION_ID: "held" }
  const { session } = await makeSession(t, { env, schedulePush: () => "skipped" })
  await session.start()
  const call = async (hold) => JSON.parse((await session.callTool({ name: "desk_doctor", input: { hold_pushes: hold } })).content[0].text)
  await call(true)
  // The branch may have no upstream, so the command names none.
  assert.match((await call(false)).note, /Desk won't push commits made there.*`git log HEAD --not --remotes`/u)
})

test("a hold in a session started without pushing is kept too, for the hooks and the filer that can't see the launcher's choice", async (t) => {
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("desk-hold-launched-"), COPILOT_AGENT_SESSION_ID: "launched", DESK_PUBLICATION: "deferred" }
  const { session } = await makeSession(t, { env })
  const hold = async (from) => JSON.parse((await from.callTool({ name: "desk_doctor", input: { hold_pushes: true } })).content[0].text).note
  assert.match(await hold(session), /Desk files no problem reports either/u)
  const { DESK_PUBLICATION: _, ...hookEnv } = env
  assert.equal(pushesHeld(hookEnv), true)
  // With no session to keep it under, the reply says what the launcher's choice doesn't cover.
  const unkeyed = await makeSession(t, { env: { ...env, COPILOT_AGENT_SESSION_ID: "", CLAUDE_PROJECT_DIR: "" } })
  assert.match(await hold(unkeyed.session), /can still file a problem report/u)
})

test("in a linked worktree a hold says writes are refused meanwhile, and ending it says Desk won't push what was committed there", async (t) => {
  const base = await mkTempRoot("desk-hold-worktree-")
  const primary = path.join(base, "primary"), linked = path.join(base, "linked")
  mkdirSync(primary)
  fixtureGit(primary, "init")
  fixtureGit(primary, "commit", "--allow-empty", "-m", "first")
  fixtureGit(primary, "worktree", "add", linked)
  const env = { ...process.env, XDG_STATE_HOME: path.join(base, "holds"), COPILOT_AGENT_SESSION_ID: "", CLAUDE_PROJECT_DIR: linked }
  const { session } = await makeSession(t, { env, resolveInputs: async () => {
    const found = inputs({ root: linked })
    return { ...found, root: { ...found.root, worktree: { primary } } }
  } })
  await session.start()
  const call = async (name, input) => JSON.parse((await session.callTool({ name, input })).content[0].text)
  assert.match((await call("desk_doctor", { hold_pushes: true })).note, /^Claude sessions in this folder hold Desk's pushes: Desk refuses writes in this linked worktree/u)
  assert.match((await call("desk_status", {})).pushes, /Desk refuses writes in this linked worktree meanwhile/u)
  assert.match((await call("desk_doctor", { hold_pushes: false })).note, /Desk won't push commits made there/u)
})

test("ending a hold claims no push when nothing was held, or when Desk has no folder to push yet", async (t) => {
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("desk-hold-early-"), COPILOT_AGENT_SESSION_ID: "early" }
  const { session } = await makeSession(t, { env, schedulePush: () => assert.fail("started a push") })
  const call = async (hold) => JSON.parse((await session.callTool({ name: "desk_doctor", input: { hold_pushes: hold } })).content[0].text)
  assert.match((await call(false)).note, /Nothing was held/u)
  await call(true)
  assert.match((await call(false)).note, /Desk started no push/u)
})

test("desk_doctor refuses a hold it can't keep and an end to the launcher's deferral", async (t) => {
  const XDG_STATE_HOME = await mkTempRoot("desk-hold-refused-")
  for (const [extra, hold, code] of [
    [{ COPILOT_AGENT_SESSION_ID: "", CLAUDE_PROJECT_DIR: "" }, true, "no_session_to_hold"],
    [{ COPILOT_AGENT_SESSION_ID: "launched", DESK_PUBLICATION: "deferred" }, false, "launcher_deferred"],
    [{ COPILOT_AGENT_SESSION_ID: "hosted", DESK_HOSTED: "1" }, true, "hosted_pushes"],
  ]) {
    const { session } = await makeSession(t, { env: { ...process.env, XDG_STATE_HOME, ...extra } })
    const reply = await session.callTool({ name: "desk_doctor", input: { hold_pushes: hold } })
    assert.equal(reply.isError, true)
    assert.equal(JSON.parse(reply.content[0].text).code, code)
  }
})
