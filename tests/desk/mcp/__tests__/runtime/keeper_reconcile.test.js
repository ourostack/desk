import { test } from "node:test"
import { strict as assert } from "node:assert"
import path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { reconcileConfig, reconcileKeeperWork, reconcileScope, callReconcileHost } from "../../../../../plugins/desk/mcp/src/runtime/keeper-reconcile.js"
import { WORK_RECONCILE_PROTOCOL as protocol } from "../../../../../plugins/desk/mcp/src/factory/work-reconcile.js"
import { runWorkCommand } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { pollKeepers } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"

const now = Date.parse("2026-12-22T12:00:00Z")
const at = new Date(now).toISOString()
const root = "/example/desk"
const source = { root, state: "ok", cards: 1 }
const item = {
  desk: "desk", root, card: "work/repair", status: "processing", work: "next_step", ready: [], rest: null,
  reconcile: { revision: "a", source: root, relative: "work/repair/task.md", nudge: true },
}
function fixture() {
  let record = null
  let lanes = []
  let effect
  const methods = []
  return {
    methods,
    options: {
      now, clock: () => now,
      config: { reconcile: { mode: "act", launch: true, routes: [["host-a"], ["host-b"]] } },
      inputs: { inputs: "read", sources: [source], cards: [item] },
      scopeOf: () => "github.com/example/desk",
      journalOf: () => ({
        read: async () => record,
        swap: async (before, after) => { if (before !== record) return false; record = after; return true },
      }),
      invoke: async (command, request) => {
        methods.push(`${command[0]}:${request.method}`)
        if (request.method === "inspect") return {
          state: "observed", observation: { observed_at: at, card: request.card, lanes, effect },
        }
        lanes = [{ id: "lane", card_revision: request.card.revision, last_tool_at: at, phase: "working", open_work: false, writer: "active" }]
        effect = { key: request.operation.key, state: "present", lane: "lane" }
        return { state: "applied", key: request.operation.key }
      },
    },
  }
}

test("legacy configs are off; launch/restart need their own explicit switches", async () => {
  assert.deepEqual(reconcileConfig(undefined), { mode: "off", launch: false, restart: false })
  const f = fixture()
  assert.equal(await reconcileKeeperWork({ ...f.options, config: {} }), null)
  assert.equal(f.methods.length, 0)
  f.options.config.reconcile.launch = false
  assert.deepEqual((await reconcileKeeperWork(f.options)).counts, { launch_disabled: 1 })
  assert.ok(f.methods.every((method) => method.endsWith(":inspect")))
  for (const raw of [{ mode: "on" }, { mode: "act" }, { mode: "act", routes: ["shell -c unsafe"] }, { mode: "act", routes: [["host"]], restart: "yes" }]) {
    assert.throws(() => reconcileConfig(raw), /reconcile\./u)
  }
})

test("invalid recovery switches, routes and stall windows cannot admit host work", () => {
  for (const raw of [null, [], { mode: "act", routes: [["host"]], launch: 1 },
    { mode: "act", routes: [[]] }, { mode: "act", routes: [[""]] }]) {
    assert.throws(() => reconcileConfig(raw), /reconcile\./u)
  }
  for (const stallMinutes of ["15", 0, 1.5]) {
    assert.throws(() => reconcileConfig({ mode: "act", routes: [["host"]], stallMinutes }),
      { code: "keeper_reconcile_stall_invalid" })
  }
  assert.equal(reconcileConfig({ mode: "act", routes: [["host"]], stallMinutes: 2 }).stallMs, 120_000)
})

test("keeper polls preserve the controller result without sending a competing unattended-work wake", async () => {
  const f = fixture()
  const dir = await mkTempRoot("keeper-reconcile-poll-")
  const options = {
    paths: { state: path.join(dir, "state.json") }, heartbeatDir: dir, endings: [], now,
    config: { ...f.options.config, host: null, peers: [], session: "owner" }, inputs: f.options.inputs,
    ackCommand: ["drains"], reconcileImpl: (request) => reconcileKeeperWork({ ...f.options, ...request }),
  }
  const first = await pollKeepers(options)
  assert.deepEqual(first.reconciliation.counts, { progress_observed: 1 })
  assert.deepEqual(first.findings, [])
  assert.deepEqual(first.wakes, [])
  const next = await pollKeepers(options)
  assert.deepEqual(next.reconciliation.counts, { covered: 1 })
  assert.deepEqual(next.wakes, [])
  assert.equal(f.methods.filter((method) => method.endsWith(":ensure")).length, 1)
})

test("keeper check only observes; poll acts and the next poll observes actual tool activity", async () => {
  const f = fixture()
  assert.deepEqual((await reconcileKeeperWork({ ...f.options, observe: true })).counts, { would_launch: 1 })
  assert.deepEqual((await reconcileKeeperWork({ ...f.options, observe: true })).managed, [])
  assert.ok(!f.methods.some((method) => method.endsWith(":ensure")))
  assert.deepEqual((await reconcileKeeperWork(f.options)).counts, { progress_observed: 1 })
  const again = await reconcileKeeperWork(f.options)
  assert.deepEqual(again.counts, { covered: 1 })
  assert.deepEqual(again.managed, [{ root, card: "work/repair" }])
})

test("nested cards use source-relative identities; duplicate clones and missing input never read as no work", async () => {
  const f = fixture()
  f.options.inputs.cards = [{ ...item, reconcile: { ...item.reconcile, relative: "desks/peer/work/repair/task.md" } }]
  assert.equal((await reconcileKeeperWork(f.options)).entries[0].card, "github.com/example/desk#desks/peer/work/repair")
  f.options.inputs.sources.push({ ...source, root: "/other/clone" })
  f.options.inputs.cards.push({ ...item, root: "/other/clone", reconcile: { ...item.reconcile, source: "/other/clone" } })
  f.methods.length = 0
  const duplicate = await reconcileKeeperWork(f.options)
  assert.deepEqual(duplicate.counts, { source_ambiguous: 2 })
  assert.deepEqual(duplicate.managed, [{ root, card: item.card }, { root: "/other/clone", card: item.card }])
  assert.deepEqual(f.methods, [])
  assert.deepEqual((await reconcileKeeperWork({ ...f.options, inputs: null })).counts, { inputs_unconfigured: 1 })
})

test("host failures remain visible on every poll instead of a deduplicated coordinator wake", async () => {
  const f = fixture()
  f.options.invoke = async () => ({ state: "retry", error: "host-a inspect: connection refused" })
  for (let n = 0; n < 2; n += 1) {
    const result = await reconcileKeeperWork(f.options)
    assert.equal(result.entries[0].result, "observation_unavailable")
    assert.equal(result.entries[0].error, '["host-a"]: host-a inspect: connection refused; ["host-b"]: host-a inspect: connection refused')
    assert.equal(result.managed.length, 0)
  }
})

test("missing inspection diagnostics remain explicit; preview does not suppress legacy recovery", async () => {
  const f = fixture()
  f.options.invoke = async () => ({ state: "retry" })
  const missing = await reconcileKeeperWork(f.options)
  assert.match(missing.entries[0].error, /The host command returned no observation/u)
  assert.deepEqual(missing.managed, [])
  f.options.scopeOf = async () => { throw new Error("fixture: origin is unreadable") }
  const preview = await reconcileKeeperWork({ ...f.options, observe: true })
  assert.deepEqual(preview.counts, { source_unavailable: 1 })
  assert.equal(preview.entries[0].error, "fixture: origin is unreadable")
  assert.deepEqual(preview.managed, [])
})

test("unconfigured and unenrolled inputs perform no Git, journal or host work", async () => {
  const f = fixture()
  const unexpected = () => assert.fail("there is no enrolled card to dispatch")
  Object.assign(f.options, { scopeOf: unexpected, journalOf: unexpected, invoke: unexpected })
  for (const inputs of [undefined, { inputs: "unconfigured" }, {
    inputs: "read", sources: [source], cards: [{ ...item, reconcile: undefined }],
  }]) {
    const result = await reconcileKeeperWork({ ...f.options, inputs, observe: true })
    assert.deepEqual(result.managed, [])
    assert.equal(result.entries.length, inputs?.inputs === "unconfigured" ? 1 : 0)
  }
  const unknown = await reconcileKeeperWork({ ...f.options, observe: true, inputs: {
    inputs: "read", cards: [{ ...item, work: "unknown", reconcile: undefined }],
  } })
  assert.deepEqual(unknown.counts, { card_unverified: 1 })
  assert.deepEqual(unknown.managed, [])
})

test("a failed source without a scanner reason is identified, not reported as no work", async () => {
  const f = fixture()
  f.options.inputs.sources = [{ root, state: "unavailable" }]
  const result = await reconcileKeeperWork(f.options)
  assert.match(result.entries[0].error, /source scan returned unavailable without a reason/u)
  assert.deepEqual(result.managed, [{ root, card: item.card }])
  assert.deepEqual(f.methods, [])
})

test("evidence withdrawn during the origin lookup cannot dispatch the earlier candidate", async () => {
  for (const withdrawal of ["metadata", "work"]) {
    const f = fixture()
    const candidate = { ...item, reconcile: { ...item.reconcile } }
    f.options.inputs.cards = [candidate]
    f.options.scopeOf = async () => {
      if (withdrawal === "metadata") delete candidate.reconcile
      else candidate.work = "unknown"
      return "github.com/example/desk"
    }
    assert.deepEqual((await reconcileKeeperWork(f.options)).entries, [])
    assert.deepEqual(f.methods, [])
  }
})

test("an unreadable card does not park a fully readable card in the same source", async () => {
  const f = fixture()
  f.options.inputs.sources = [{ ...source, state: "partial", reason: "another card could not be read" }]
  f.options.inputs.cards.push({ ...item, card: "work/unreadable", work: "unknown", reconcile: undefined })
  const result = await reconcileKeeperWork(f.options)
  assert.deepEqual(result.counts, { card_unverified: 1, source_unavailable: 1, progress_observed: 1 })
  assert.deepEqual(result.managed, [{ root, card: "work/unreadable" }, { root, card: item.card }])
  assert.equal(f.methods.filter((method) => method.endsWith(":ensure")).length, 1)
})

test("the command boundary uses argv and stdin, requires the card/protocol contract, and preserves attempted errors", async () => {
  const request = { protocol, method: "ensure", card: { id: "github.com/example/desk#work/repair" } }
  const command = ["host", "literal; not a shell"]
  const result = await callReconcileHost(command, request, { spawn: (binary, argv, options) => {
    assert.equal(binary, "host")
    assert.deepEqual(argv, ["literal; not a shell"])
    assert.equal(options.shell, undefined)
    assert.deepEqual(JSON.parse(options.input), request)
    return { status: 0, stdout: JSON.stringify({ protocol, card: request.card.id, idempotent: true, state: "human_gate", attempt: { command: ["agent", "login"], error: "MFA approval required", at } }) }
  } })
  assert.equal(result.attempt.error, "MFA approval required")
  const invalid = await callReconcileHost(command, request, { spawn: () => ({ status: 0, stdout: JSON.stringify({ protocol, card: "wrong", idempotent: true }) }) })
  assert.equal(invalid.state, "retry")
  const failed = await callReconcileHost(command, request, { spawn: () => ({ status: 1, stderr: "agent inspect: EAUTH" }) })
  assert.equal(failed.error, "agent inspect: EAUTH")
})

test("invalid JSON, incomplete host contracts and exit-only failures cannot masquerade as observations", async () => {
  const request = { protocol, method: "inspect", card: { id: "github.com/example/desk#work/repair" } }
  const call = (stdout) => callReconcileHost(["host"], request, { spawn: () => ({ status: 0, stdout }) })
  assert.equal((await call("{")).code, "keeper_host_json_invalid")
  for (const reply of [null, { protocol: "old" }, { protocol, idempotent: false }]) {
    assert.equal((await call(JSON.stringify(reply))).code, "keeper_host_protocol_invalid")
  }
  const failed = await callReconcileHost(["host"], request, { spawn: () => ({ status: 7 }) })
  assert.equal(failed.state, "retry")
  assert.equal(failed.error, "exit 7")
  const observed = await call(JSON.stringify({
    protocol, card: request.card.id, idempotent: true, state: "observed", observation: { lanes: [] },
    error: "fixture: partial host evidence",
  }))
  assert.deepEqual(observed.observation, { lanes: [] })
  assert.equal(observed.error, "fixture: partial host evidence")
})

test("HTTPS and SSH clone spellings agree on a card's shared identity", async () => {
  for (const remote of ["https://github.com/Example/Desk.git", "git@github.com:example/desk.git", "ssh://git@github.com/example/desk"]) {
    assert.equal(await reconcileScope(root, { spawn: () => ({ status: 0, stdout: remote }) }), "github.com/example/desk")
  }
  await assert.rejects(reconcileScope(root, { spawn: () => ({ status: 0, stdout: "/local/only" }) }), /shared HTTPS or SSH/u)
})

test("origin failures retain their command and cause; non-GitHub repository case stays distinct", async () => {
  const dir = await mkTempRoot("keeper-origin-missing-")
  const initialized = await runWorkCommand("git", ["init", "--quiet", dir], { encoding: "utf8", timeout: 10_000 })
  assert.equal(initialized.status, 0, initialized.stderr || initialized.error?.message)
  await assert.rejects(reconcileScope(dir), { code: "keeper_reconcile_origin_unreadable" })
  for (const [run, reason] of [[{ status: 1, error: new Error("fixture: EACCES") }, /fixture: EACCES/u],
    [{ status: 8 }, /exit 8/u]]) {
    await assert.rejects(reconcileScope(root, { spawn: () => run }), (error) => {
      assert.equal(error.code, "keeper_reconcile_origin_unreadable")
      assert.deepEqual(error.command, ["git", "-C", root, "remote", "get-url", "origin"])
      assert.match(error.message, reason)
      return true
    })
  }
  assert.equal(await reconcileScope(root, { spawn: () => ({ status: 0, stdout: "https://EXAMPLE.invalid/Team/Desk.git" }) }),
    "example.invalid/Team/Desk")
})

test("R5: authenticated/ambiguous HTTPS remotes cannot create another identity for one shared card", async () => {
  for (const remote of ["https://reader@example.invalid/org/repo.git", "https://example.invalid:org/repo.git", "https://example.invalid/org/repo.git?token=secret", "https://example.invalid/org/repo.git#fragment"]) {
    await assert.rejects(reconcileScope(root, { spawn: () => ({ status: 0, stdout: remote }) }), /origin/u)
  }
})

test("the production host command transports stdin without blocking the calling event loop", async () => {
  const request = { protocol, method: "inspect", card: { id: "github.com/example/desk#work/repair" } }
  let responsive = false
  const tick = new Promise((resolve) => setImmediate(() => { responsive = true; resolve() }))
  const result = await callReconcileHost([process.execPath, "--input-type=module", "-e", `
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const request = JSON.parse(input);
    setTimeout(() => console.log(JSON.stringify({protocol: request.protocol, card: request.card.id, idempotent: true, state: "observed", observation: {fixture: true}})), 50);
  `], request)
  assert.equal(responsive, true)
  await tick
  assert.deepEqual(result.observation, { fixture: true })
  const failed = await callReconcileHost(["desk-synthetic-command-that-does-not-exist"], request)
  assert.equal(failed.state, "retry")
  assert.match(failed.error, /ENOENT/u)
})

test("R3: local scanner rests avoid all journal, origin and host calls", async () => {
  const f = fixture()
  f.options.inputs.cards = [{ ...item, status: "blocked", work: "none", rest: "waiting for the owner's decision until 2027-01-01" }]
  const unexpected = () => { assert.fail("a held card must not contact Git or the host") }
  f.options.scopeOf = unexpected
  f.options.journalOf = unexpected
  f.options.invoke = unexpected
  assert.deepEqual((await reconcileKeeperWork(f.options)).counts, { held: 1 })
})

test("R4: preview, disabled and failed observations do not retire fallback recovery; validating work still moves", async () => {
  for (const change of [{ mode: "observe" }, { launch: false }]) {
    const f = fixture()
    Object.assign(f.options.config.reconcile, change)
    assert.deepEqual((await reconcileKeeperWork(f.options)).managed, [])
  }
  const validating = fixture()
  validating.options.inputs.cards = [{ ...item, status: "validating" }]
  assert.deepEqual((await reconcileKeeperWork(validating.options)).counts, { progress_observed: 1 })
})

test("inspection-only status preserves holds and creation fences without swaps or effects", async () => {
  for (const phase of ["blocked", "done"]) {
    const f = fixture()
    f.options.journalOf = () => ({
      read: async () => null,
      swap: async () => assert.fail("status cannot write the journal"),
    })
    f.options.invoke = async (_, request) => {
      assert.equal(request.method, "inspect", "status cannot ensure an effect")
      return { state: "observed", observation: { observed_at: at, card: request.card, lanes: [{
        id: "lane", card_revision: request.card.revision, phase, writer: "stopped", open_work: false,
        last_event_at: new Date(now - 30 * 60_000).toISOString(),
        ...(phase === "done" ? { completion: { kind: "commit", ref: "a".repeat(40) } } : {}),
      }] } }
    }
    const result = await reconcileKeeperWork({ ...f.options, inspectionOnly: true })
    assert.deepEqual(result.counts, { [phase === "done" ? "would_finish" : "would_recover"]: 1 })
  }
})

test("read-only status retains a lost creating operation's error across card revisions", async (t) => {
  for (const edited of [false, true]) await t.test(edited ? "edited card" : "same revision", async () => {
    const f = fixture()
    let creates = 0
    f.options.invoke = async (_, request) => {
      if (request.method === "inspect") return {
        state: "observed", observation: { observed_at: at, card: request.card, lanes: [] },
      }
      creates += 1
      throw new Error("fixture: lost launch reply")
    }
    assert.match((await reconcileKeeperWork(f.options)).entries[0].error, /fixture: lost launch reply/u)
    const pending = await f.options.journalOf().read()
    f.options.config.reconcile.launch = false
    if (edited) f.options.inputs.cards = [{ ...item, reconcile: { ...item.reconcile, revision: "edited" } }]
    const result = await reconcileKeeperWork({ ...f.options, inspectionOnly: true })
    assert.match(result.entries[0].error, /fixture: lost launch reply/u)
    assert.equal(result.entries[0].code, "keeper_reconcile_previous_failure")
    assert.equal(result.entries[0].creation_pending, true)
    assert.deepEqual(result.managed, [{ root, card: item.card }])
    assert.equal(await f.options.journalOf().read(), pending)
    assert.equal(creates, 1)
  })
})

test("an unresolved creation stays fenced even when its stored attempts have no top-level error", async () => {
  for (const attempts of [[], [{ route: 0 }], [{ route: 0, attempt: { command: ["host", "create"], error: "fixture: nested failure", at } }]]) {
    const f = fixture()
    let creates = 0
    f.options.invoke = async (_, request) => {
      if (request.method === "inspect") return { state: "observed", observation: { observed_at: at, card: request.card, lanes: [] } }
      creates += 1
      throw new Error("fixture: lost create reply")
    }
    await reconcileKeeperWork(f.options)
    const journal = f.options.journalOf()
    const pending = await journal.read()
    assert.equal(await journal.swap(pending, { ...pending, attempts }), true)
    f.options.config.reconcile.launch = false
    const result = await reconcileKeeperWork({ ...f.options, inspectionOnly: true })
    assert.equal(result.entries[0].creation_pending, true)
    assert.deepEqual(result.managed, [{ root, card: item.card }])
    assert.equal(creates, 1)
    if (attempts[0]?.attempt) assert.match(result.entries[0].error, /fixture: nested failure/u)
    else assert.equal(result.entries[0].error, undefined)
    assert.equal((await journal.read()).operation.key, pending.operation.key)
  }
})

test("unreadable journal or another unavailable source cannot release an unresolved creation fence", async () => {
  for (const failure of ["journal", "source"]) {
    const f = fixture()
    let offline = false
    f.options.invoke = async (_, request) => {
      if (request.method === "inspect") return offline ? { state: "retry", error: "fixture: offline" } : {
        state: "observed", observation: { observed_at: at, card: request.card, lanes: [] },
      }
      offline = true
      throw new Error("fixture: lost create reply")
    }
    await reconcileKeeperWork(f.options)
    f.options.config.reconcile.launch = false
    if (failure === "journal") f.options.journalOf = () => ({ read: async () => { throw new Error("fixture: journal unavailable") } })
    else f.options.inputs.sources.push({ root: "/unavailable", state: "unavailable", reason: "fixture: source unavailable" })
    const result = await reconcileKeeperWork(f.options)
    assert.deepEqual(result.managed, [{ root, card: item.card }], failure)
    assert.ok(result.entries.some((entry) => entry.error?.includes("unavailable")), failure)
  }
})

test("confirmed absence settles a disabled creation instead of fencing fallback forever", async () => {
  const f = fixture()
  let lost = false
  let creates = 0
  let inspections = 0
  f.options.invoke = async (_, request) => {
    if (request.method === "inspect") {
      inspections += 1
      return {
        state: "observed", observation: { observed_at: at, card: request.card, lanes: [],
          ...(lost ? { effect: { key: request.key, state: "absent" } } : {}) },
      }
    }
    creates += 1
    lost = true
    throw new Error("fixture: lost create reply")
  }
  await reconcileKeeperWork(f.options)
  f.options.config.reconcile.launch = false
  assert.deepEqual((await reconcileKeeperWork({ ...f.options, inspectionOnly: true })).managed, [{ root, card: item.card }],
    "read-only status cannot retire the pending operation")
  for (let n = 0; n < 2; n += 1) {
    const before = inspections
    const result = await reconcileKeeperWork(f.options)
    assert.deepEqual(result.managed, [])
    assert.equal(result.entries[0].creation_pending, undefined)
    assert.equal(inspections - before, n === 0 ? 2 : 1, "settlement needs two fresh proofs; the following poll reads the settled record")
  }
  assert.equal(creates, 1)
})

test("disabled creation remains fenced when confirmation loses proof, observes a hold or cannot save", async () => {
  for (const change of ["missing", "wrong-key", "offline", "pause", "contention"]) {
    const f = fixture()
    let confirming = false
    let inspections = 0
    f.options.invoke = async (_, request) => {
      if (request.method === "ensure") throw new Error("fixture: lost create reply")
      const changed = confirming && ++inspections >= 2
      if (changed && change === "offline") return { state: "retry", error: "fixture: offline" }
      return { state: "observed", observation: {
        observed_at: at, card: { ...request.card, ...(changed && change === "pause" ? { paused: true } : {}) }, lanes: [],
        ...(changed && change === "missing" ? {} : { effect: {
          key: changed && change === "wrong-key" ? "another-key" : request.key, state: "absent",
        } }),
      } }
    }
    await reconcileKeeperWork(f.options)
    const before = await f.options.journalOf().read()
    if (change === "contention") {
      const journal = f.options.journalOf()
      f.options.journalOf = () => ({ ...journal, swap: async () => false })
    }
    confirming = true
    f.options.config.reconcile.launch = false
    const result = await reconcileKeeperWork(f.options)
    assert.deepEqual(result.managed, [{ root, card: item.card }], change)
    assert.equal(result.entries[0].creation_pending, true, change)
    assert.equal(await f.options.journalOf().read(), before, change)
    if (change === "pause") assert.equal(result.entries[0].result, "held")
    if (change === "contention") assert.equal(result.entries[0].result, "record_contended")
  }
})

test("a validated primary pause survives malformed lane evidence and retains diagnostics", async () => {
  for (const inspectionOnly of [false, true]) {
    const f = fixture()
    f.options.invoke = async (_, request) => {
      assert.equal(request.method, "inspect")
      return { state: "observed", observation: { observed_at: at, card: { ...request.card, paused: true },
        lanes: [{ id: "lane", phase: "working", writer: "stopped", open_work: false }] } }
    }
    const result = await reconcileKeeperWork({ ...f.options, inspectionOnly })
    assert.deepEqual(result.counts, { held: 1 })
    assert.deepEqual(result.managed, [{ root, card: item.card }])
    assert.match(result.entries[0].error, /lane evidence/u)
  }
})
