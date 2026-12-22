import { test } from "node:test"
import { strict as assert } from "node:assert"
import { reconcileWork } from "../../../../../plugins/desk/mcp/src/factory/work-reconcile.js"

const NOW = Date.parse("2026-12-22T12:00:00Z")
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString()
const card = { id: "github.com/example/desk#factory/repair", revision: "a", status: "processing", nudge: true, rest: null }
const lane = { id: "lane-1", card_revision: "a", last_event_at: at(-1), writer: "active", open_work: false, phase: "working" }
function fixture(initial = {}) {
  let actual = { observed_at: at(0), card: { ...card }, lanes: [], ...initial }
  let record = null
  const calls = []
  return {
    calls,
    actual: (value) => { actual = value },
    record: () => record,
    options: {
      card, now: NOW, mode: "act", launch: true, restart: true, stallMs: 15 * 60_000,
      read: async () => record,
      swap: async (before, after) => {
        if (record !== before) return false
        record = after
        return true
      },
      routes: [async (request) => {
        calls.push(request)
        actual = { ...actual, lanes: [{ ...lane, last_event_at: at(0) }], effect: { key: request.key, state: "present", lane: lane.id } }
        return { state: "applied", key: request.key }
      }],
      inspect: async () => actual,
    },
  }
}

test("off and observe never dispatch; missing activity never counts as coverage", async () => {
  const f = fixture({ lanes: [{ ...lane, running: true, last_event_at: null }] })
  assert.equal((await reconcileWork({ ...f.options, mode: "off" })).result, "off")
  assert.equal((await reconcileWork({ ...f.options, mode: "observe" })).result, "would_rebrief")
  assert.equal(f.calls.length, 0)
  assert.equal(f.record(), null)
})

test("a missing lane is ensured once and a second pass sees actual activity", async () => {
  const f = fixture()
  assert.equal((await reconcileWork(f.options)).result, "progress_observed")
  assert.equal((await reconcileWork(f.options)).result, "covered")
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].action, "launch")
})

test("two reconcilers help the same pending operation using one stable effect key", async () => {
  const f = fixture()
  const keys = new Set()
  f.options.routes = [async (request) => {
    keys.add(request.key)
    await Promise.resolve()
    return { state: "applied", key: request.key }
  }]
  const results = await Promise.all([reconcileWork(f.options), reconcileWork(f.options)])
  assert.equal(keys.size, 1)
  assert.ok(results.every((r) => r.result === "awaiting_evidence"))
  assert.equal(f.record().operation.key, [...keys][0])
})

test("a crash after dispatch retries the original key, without treating an ack as activity", async () => {
  const f = fixture()
  const keys = []
  f.options.routes = [async (request) => {
    keys.push(request.key)
    if (keys.length === 1) throw new Error("transport lost after effect")
    return { state: "applied", key: request.key }
  }]
  assert.equal((await reconcileWork(f.options)).result, "effect_unknown")
  f.options.inspect = async ({ key }) => ({ observed_at: at(0), card, lanes: [], effect: { key, state: "absent" } })
  assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
  assert.equal(keys[0], keys[1])
})

test("a 'running' flag cannot hide a Say-go stall; open work prevents restart", async () => {
  const f = fixture({ lanes: [{ ...lane, last_event_at: at(-30), running: true }] })
  f.options.routes = [async (request) => { f.calls.push(request); return { state: "applied", key: request.key } }]
  assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
  assert.equal(f.calls[0].action, "rebrief")
  f.actual({ observed_at: at(16), card, lanes: [{ ...lane, last_event_at: at(-30), writer: "stopped", open_work: true }] })
  assert.equal((await reconcileWork({ ...f.options, now: NOW + 16 * 60_000 })).result, "awaiting_evidence")
  assert.deepEqual(f.calls.map((call) => call.action), ["rebrief", "rebrief"])
  assert.notEqual(f.calls[0].key, f.calls[1].key)
})

test("a stopped writer can be restarted after an ineffective rebrief, behind its own switch", async () => {
  const f = fixture({ lanes: [{ ...lane, last_event_at: at(-30), writer: "stopped" }] })
  f.options.routes = [async (request) => { f.calls.push(request); return { state: "applied", key: request.key } }]
  await reconcileWork(f.options)
  f.actual({ observed_at: at(16), card, lanes: [{ ...lane, last_event_at: at(-30), writer: "stopped" }] })
  const later = { ...f.options, now: NOW + 16 * 60_000 }
  assert.equal((await reconcileWork({ ...later, restart: false })).result, "restart_disabled")
  await reconcileWork(later)
  assert.deepEqual(f.calls.map((c) => c.action), ["rebrief", "restart"])
})

test("retry another route only after inspecting whether the first effect already happened", async () => {
  const f = fixture()
  let alternate = 0
  f.options.routes = [
    async (operation) => { f.actual({ observed_at: at(0), card, lanes: [lane], effect: { key: operation.key, state: "present", lane: lane.id } }); throw new Error("lost reply") },
    async () => { alternate += 1 },
  ]
  assert.equal((await reconcileWork(f.options)).result, "progress_observed")
  assert.equal(alternate, 0)
})

test("a batch of logged-out lanes recovers through the alternate route without waking a human", async () => {
  for (let n = 0; n < 15; n += 1) {
    const f = fixture({ lanes: [{ ...lane, phase: "blocked", last_event_at: at(-30) }] })
    const recovery = f.options.routes[0]
    f.options.routes = [async () => ({ state: "retry", error: "auth status: logged out", command: ["agent", "auth", "status"] }), recovery]
    assert.equal((await reconcileWork(f.options)).result, "progress_observed")
    assert.equal(f.calls[0].action, "recover")
  }
})

test("only an attempted, allowlisted human-only gate reaches the human", async () => {
  const f = fixture()
  f.options.routes = [async (request) => ({
    state: "human_gate", key: request.key, effect: "absent", gate: "mfa",
    attempt: { command: ["agent", "login"], error: "MFA approval required", at: at(0) },
  })]
  assert.equal((await reconcileWork(f.options)).result, "human_gate")
  f.options.routes = [async (request) => ({ state: "human_gate", key: request.key, gate: "logged_out" })]
  assert.equal((await reconcileWork(f.options)).result, "effect_unknown")
})

test("a done report closes only after the card and every Resources row read back as settled", async () => {
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "pr", ref: "https://github.com/example/project/pull/1" } }] })
  f.options.routes = [async (request) => {
    f.calls.push(request)
    return { state: "applied", key: request.key }
  }]
  assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
  assert.equal(f.calls[0].action, "finish")
  const effect = { key: f.record().operation.key, state: "present", card_revision: "done-revision" }
  f.actual({ observed_at: at(0), card: { ...card, revision: "done-revision", status: "done", cleanup_verified: false }, lanes: [], effect })
  assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
  f.actual({ observed_at: at(0), card: { ...card, revision: "done-revision", status: "done", cleanup_verified: true }, lanes: [], effect })
  assert.equal((await reconcileWork(f.options)).result, "finished")
})

test("explicit pauses, drafting and an incomplete or future snapshot never launch", async () => {
  for (const status of ["paused", "drafting", "collaborating", "cancelled"]) {
    const f = fixture({ card: { ...card, revision: status, status } })
    assert.equal((await reconcileWork(f.options)).result, "held")
    assert.equal(f.calls.length, 0)
  }
  for (const snapshot of [null, { observed_at: at(0), card, lanes: null }, { observed_at: at(2), card, lanes: [] }]) {
    const f = fixture(snapshot ?? {})
    if (snapshot === null) f.options.inspect = async () => null
    assert.equal((await reconcileWork(f.options)).result, "observation_unavailable")
    assert.equal(f.calls.length, 0)
  }
})

test("a changed card or pause between planning and dispatch cancels the effect", async () => {
  const f = fixture()
  const inspect = f.options.inspect
  let reads = 0
  f.options.inspect = async () => ++reads === 1 ? inspect() : { observed_at: at(0), card: { ...card, revision: "new", status: "paused" }, lanes: [] }
  assert.equal((await reconcileWork(f.options)).result, "held")
  assert.equal(f.calls.length, 0)
})

test("contention cannot turn a permitted rebrief into a disabled launch", async () => {
  const f = fixture({ lanes: [{ ...lane, last_event_at: at(-30) }] })
  const swap = f.options.swap
  let first = true
  f.options.swap = async (...args) => {
    if (first) {
      first = false
      f.actual({ observed_at: at(0), card, lanes: [] })
      return false
    }
    return swap(...args)
  }
  assert.equal((await reconcileWork({ ...f.options, launch: false })).result, "launch_disabled")
  assert.equal(f.calls.length, 0)
})

test("disappearing after verified activity starts a new logical launch; a pending retry keeps its key", async () => {
  const f = fixture()
  await reconcileWork(f.options)
  const first = f.calls[0].key
  f.actual({ observed_at: at(0), card, lanes: [] })
  await reconcileWork(f.options)
  assert.equal(f.calls.length, 2)
  assert.notEqual(f.calls[1].key, first)
})

test("after a reconciler crash the next pass journals observed progress before a later disappearance", async () => {
  const f = fixture()
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  f.actual({ observed_at: at(0), card, lanes: [lane], effect: { key: f.record().operation.key, state: "present", lane: lane.id } })
  assert.equal((await reconcileWork(f.options)).result, "covered")
  assert.ok(f.record().verified_at)
  f.actual({ observed_at: at(0), card, lanes: [] })
  await reconcileWork(f.options)
  assert.notEqual(f.calls[0].key, f.calls[1].key)
})

test("an applied receipt without progress tries the next route, retaining launch/restart permissions", async () => {
  const f = fixture({ lanes: [{ ...lane, phase: "blocked", last_event_at: at(-30) }] })
  const recover = f.options.routes[0]
  f.options.routes = [async (operation) => ({ state: "applied", key: operation.key }), recover]
  assert.equal((await reconcileWork({ ...f.options, launch: false, restart: false })).result, "progress_observed")
  assert.deepEqual(f.calls[0].allow, { launch: false, restart: false })
})

test("a human gate on one route does not hide an untried technical recovery on another", async () => {
  const f = fixture({ lanes: [{ ...lane, phase: "blocked", last_event_at: at(-30) }] })
  f.options.routes = [
    async (operation) => ({ state: "human_gate", key: operation.key, gate: "mfa", attempt: { command: ["agent", "login"], error: "MFA approval required", at: at(0) } }),
    async () => ({ state: "retry", error: "alternate host is temporarily unreachable" }),
  ]
  assert.equal((await reconcileWork(f.options)).result, "retrying")
})

test("an uncertain create never falls through to another route or changes identity after a card edit", async () => {
  const f = fixture()
  let alternate = 0
  f.options.routes = [async () => { throw new Error("create: reply lost") }, async () => { alternate += 1 }]
  assert.equal((await reconcileWork(f.options)).result, "effect_unknown")
  const key = f.record().operation.key
  f.actual({ observed_at: at(0), card: { ...card, revision: "edited" }, lanes: [] })
  assert.equal((await reconcileWork({ ...f.options, card: { ...card, revision: "edited" } })).result, "effect_unknown")
  assert.equal(f.record().operation.key, key)
  assert.equal(alternate, 0)
})

test("done reports cannot dispose live writers or open work", async () => {
  for (const extra of [{ writer: "active", open_work: false }, { writer: "stopped", open_work: true }]) {
    const f = fixture({ lanes: [{ ...lane, ...extra, phase: "done", completion: { kind: "pr", ref: "https://github.com/example/project/pull/1" } }] })
    assert.equal((await reconcileWork(f.options)).result, "writer_unverified")
    assert.equal(f.calls.length, 0)
  }
})

test("fresh effect timestamps use the post-dispatch clock, and inspection failures retain their exact error", async () => {
  const f = fixture()
  let time = NOW
  f.options.routes = [async (operation) => {
    time += 5_000
    f.actual({ observed_at: new Date(time).toISOString(), card, lanes: [{ ...lane, last_tool_at: new Date(time).toISOString() }], effect: { key: operation.key, state: "present", lane: lane.id } })
    return { state: "applied", key: operation.key }
  }]
  assert.equal((await reconcileWork({ ...f.options, clock: () => time })).result, "progress_observed")
  f.options.inspect = async () => { throw new Error("host inspect: connection refused") }
  assert.deepEqual(await reconcileWork(f.options), { result: "observation_unavailable", error: "host inspect: connection refused" })
})

test("a done lane without completion evidence is rebriefed, never replaced or blindly accepted", async () => {
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done" }] })
  await reconcileWork(f.options)
  assert.equal(f.calls[0].action, "rebrief")
})

test("malformed shared records and unknown primary status cannot authorize a launch", async () => {
  const f = fixture()
  f.options.read = async () => ({ schema: "desk.factory.work-reconcile/1", card: card.id, revision: 1, operation: { key: "not-an-operation", action: "launch" } })
  assert.equal((await reconcileWork(f.options)).result, "record_invalid")
  f.options.read = async () => null
  f.actual({ observed_at: at(0), card: { ...card, status: "unreadable" }, lanes: [] })
  assert.equal((await reconcileWork(f.options)).result, "observation_unavailable")
  assert.equal(f.calls.length, 0)
})

test("R1: a CAS loser cannot replace an uncertain or crash-pending create after a card edit", async () => {
  for (const result of [undefined, "effect_unknown"]) {
    const f = fixture()
    const swap = f.options.swap
    let first = true
    f.options.swap = async (before, after) => {
      if (!first) return swap(before, after)
      first = false
      await swap(null, { ...after, ...(result ? { result } : {}) })
      f.actual({ observed_at: at(0), card: { ...card, revision: "edited" }, lanes: [] })
      return false
    }
    await reconcileWork(f.options)
    const key = f.record().operation.key
    await reconcileWork({ ...f.options, card: { ...card, revision: "edited" } })
    assert.equal(f.record().operation.key, key)
    assert.equal(f.calls.length, 0)
  }
})

test("R1: unrelated activity and a failed post-dispatch inspection never resolve a create", async () => {
  for (const inspectionFails of [false, true]) {
    const f = fixture()
    const keys = []
    let failed = false
    const inspect = f.options.inspect
    f.options.inspect = async (...args) => {
      if (failed && inspectionFails) throw new Error("inspect: reply lost")
      return inspect(...args)
    }
    f.options.routes = [async (operation) => {
      keys.push(operation.key)
      f.actual({ observed_at: at(0), card, lanes: [{ ...lane, id: "unrelated" }] })
      failed = true
      throw new Error("create: reply lost")
    }]
    const first = await reconcileWork(f.options)
    assert.notEqual(first.result, "progress_observed")
    assert.equal(f.record().verified_at, undefined)
    failed = false
    f.actual({ observed_at: at(0), card, lanes: [] })
    await reconcileWork(f.options)
    assert.equal(new Set(keys).size, 1)
  }
})

test("R2: pending restart admission rechecks writer and outstanding work after the journal swap", async () => {
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", last_event_at: at(-30) }] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  const laterCard = { observed_at: at(16), card, lanes: [{ ...lane, writer: "stopped", last_event_at: at(-30) }] }
  f.actual(laterCard)
  const swap = f.options.swap
  f.options.swap = async (before, after) => {
    const result = await swap(before, after)
    if (result && after.operation.action === "restart") f.actual({ ...laterCard, lanes: [{ ...laterCard.lanes[0], writer: "active", open_work: true }] })
    return result
  }
  await reconcileWork({ ...f.options, now: NOW + 16 * 60_000 })
  assert.ok(f.calls.every((operation) => operation.action !== "restart"))
})

test("R2: cleanup replay cannot dispose live work and old completion cannot finish a blocked successor", async () => {
  const completion = { kind: "pr", ref: "https://github.com/example/project/pull/1" }
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion }] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  f.actual({ observed_at: at(0), card: { ...card, status: "done" }, lanes: [{ ...lane, phase: "done", open_work: true, completion }] })
  await reconcileWork(f.options)
  assert.equal(f.calls.length, 1)
  const successor = fixture({ lanes: [
    { ...lane, writer: "stopped", phase: "done", completion },
    { ...lane, id: "successor", writer: "stopped", phase: "blocked", last_event_at: at(-30) },
  ] })
  await reconcileWork(successor.options)
  assert.notEqual(successor.calls[0]?.action, "finish")
})

test("R3: local authority holds survive omitted or contradictory inspector authority", async () => {
  for (const local of [{ nudge: false }, { rest: "waiting for the owner's decision until 2027-01-01" }]) {
    const f = fixture()
    f.options.card = { ...card, ...local }
    f.options.inspect = async () => ({ observed_at: at(0), card: { ...card, nudge: undefined }, lanes: [] })
    assert.equal((await reconcileWork(f.options)).result, "held")
    assert.equal(f.calls.length, 0)
  }
})

test("R3: a primary reply missing authority or contradicting the same raw revision cannot dispatch", async () => {
  for (const change of [{ nudge: undefined }, { rest: undefined }, { status: "validating" }, { nudge: false }]) {
    const f = fixture({ card: { ...card, ...change } })
    assert.equal((await reconcileWork(f.options)).result, "observation_unavailable")
    assert.equal(f.calls.length, 0)
  }
})

test("R5: completion and real-attempt extras are never persisted or returned", async () => {
  const secret = `ghp_${"0".repeat(36)}`
  const finished = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "pr", ref: "https://github.com/example/project/pull/1", private_note: secret } }] })
  finished.options.routes = [async (operation) => ({ state: "applied", key: operation.key })]
  await reconcileWork(finished.options)
  assert.ok(!JSON.stringify(finished.record()).includes(secret))
  const gated = fixture()
  gated.options.routes = [async (operation) => ({
    state: "human_gate", key: operation.key, effect: "absent", gate: "mfa",
    attempt: { command: ["agent", "login"], error: "MFA approval required", at: at(0), private_note: secret },
  })]
  const result = await reconcileWork(gated.options)
  assert.ok(!JSON.stringify(gated.record()).includes(secret))
  assert.ok(!JSON.stringify(result).includes(secret))
})

test("R5: attempt credentials spanning argv and error text are redacted before Git and wake output", async () => {
  const f = fixture()
  const secret = `ghp_${"0".repeat(36)}`
  f.options.routes = [async (operation) => ({
    state: "human_gate", key: operation.key, effect: "absent", gate: "mfa",
    attempt: { command: ["agent", "login", "--passwd", "tiny-secret"], error: `MFA approval required (${secret})`, at: at(0) },
  })]
  const result = await reconcileWork(f.options)
  assert.equal(result.result, "human_gate")
  for (const value of [f.record(), result]) {
    assert.ok(!JSON.stringify(value).includes(secret))
    assert.ok(!JSON.stringify(value).includes("tiny-secret"))
  }
})

test("R2a: a fresh done-card scan cannot replay or verify a finish without proof of its own transition", async () => {
  for (const proof of ["missing", "wrong-key", "wrong-revision", "valid"]) {
    const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "pr", ref: "https://github.com/example/project/pull/1" } }] })
    f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
    await reconcileWork(f.options)
    const done = { ...card, status: "done", revision: "done-r2" }
    const effect = proof === "missing" ? undefined : {
      key: proof === "wrong-key" ? "another-key" : f.record().operation.key,
      state: "present", card_revision: proof === "wrong-revision" ? "another-revision" : done.revision,
    }
    for (const cleanup_verified of [false, true]) {
      f.actual({ observed_at: at(0), card: { ...done, cleanup_verified }, lanes: [], effect })
      const result = await reconcileWork({ ...f.options, card: done })
      if (proof === "valid") {
        assert.equal(result.result, cleanup_verified ? "finished" : "awaiting_evidence")
        assert.equal(f.calls.length, 2)
        assert.equal(f.calls[1].key, f.calls[0].key)
        assert.equal(Boolean(f.record().verified_at), cleanup_verified)
      } else {
        assert.equal(result.result, "completion_unverified", proof)
        assert.equal(f.calls.length, 1, proof)
        assert.equal(f.record().verified_at, undefined, proof)
      }
    }
  }
})

test("R2a: a verified finish does not block recovery when the card reopens", async () => {
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "pr", ref: "https://github.com/example/project/pull/1" } }] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  const done = { ...card, status: "done", revision: "done-r2", cleanup_verified: true }
  f.actual({ observed_at: at(0), card: done, lanes: [], effect: { key: f.record().operation.key, state: "present", card_revision: done.revision } })
  assert.equal((await reconcileWork({ ...f.options, card: done })).result, "finished")
  const reopened = { ...card, revision: "reopened-r3" }
  f.actual({ observed_at: at(0), card: reopened, lanes: [{ ...lane, card_revision: reopened.revision, phase: "blocked", last_event_at: at(-30) }] })
  await reconcileWork({ ...f.options, card: reopened })
  assert.equal(f.calls.at(-1).action, "recover")
})

test("R2a: a proven-absent old finish permits recovery of a revised open card", async () => {
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "commit", ref: "a".repeat(40) } }] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  const reopened = { ...card, revision: "reopened-r2" }
  f.options.inspect = async ({ key }) => ({
    observed_at: at(0), card: reopened, effect: { key, state: "absent" },
    lanes: [{ ...lane, card_revision: reopened.revision, phase: "blocked", last_event_at: at(-30) }],
  })
  await reconcileWork({ ...f.options, card: reopened })
  assert.deepEqual(f.calls.map((operation) => operation.action), ["finish", "recover"])
})

test("R2b: absent lane revisions or missing progress/completion evidence never authorize restart", async () => {
  const missingRevision = fixture({ lanes: [{ ...lane, card_revision: undefined, last_event_at: undefined, writer: "stopped" }] })
  assert.equal((await reconcileWork(missingRevision.options)).result, "observation_unavailable")
  assert.equal(missingRevision.calls.length, 0)
  for (const incomplete of [{ last_event_at: undefined }, { phase: "done", completion: undefined }]) {
    const stopped = { ...lane, writer: "stopped", last_event_at: at(-30), ...incomplete }
    const f = fixture({ lanes: [stopped] })
    f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
    await reconcileWork(f.options)
    f.actual({ observed_at: at(16), card, lanes: [stopped] })
    await reconcileWork({ ...f.options, now: NOW + 16 * 60_000 })
    assert.deepEqual(f.calls.map((operation) => operation.action), ["rebrief", "rebrief"])
  }
})

test("R2b: an absent restart for an earlier revision cannot skip the new revision's rebrief", async () => {
  const stopped = { ...lane, writer: "stopped", last_event_at: at(-30) }
  const f = fixture({ lanes: [stopped] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  f.actual({ observed_at: at(16), card, lanes: [stopped] })
  await reconcileWork({ ...f.options, now: NOW + 16 * 60_000 })
  assert.equal(f.calls.at(-1).action, "restart")
  const edited = { ...card, revision: "edited-r2" }
  await reconcileWork({
    ...f.options, card: edited, now: NOW + 17 * 60_000,
    inspect: async ({ key }) => ({
      observed_at: at(17), card: edited, lanes: [{ ...stopped, card_revision: edited.revision }], effect: { key, state: "absent" },
    }),
  })
  assert.deepEqual(f.calls.map((operation) => operation.action), ["rebrief", "restart", "rebrief"])
})

test("pending restart admission requires the actual target's current revision", async () => {
  const stopped = { ...lane, writer: "stopped", last_event_at: at(-30) }
  const f = fixture({ lanes: [stopped] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  f.actual({ observed_at: at(16), card, lanes: [stopped] })
  const swap = f.options.swap
  f.options.swap = async (before, after) => {
    const saved = await swap(before, after)
    if (saved && after.operation.action === "restart") f.actual({ observed_at: at(16), card, lanes: [{ ...stopped, card_revision: "prior" }] })
    return saved
  }
  for (const effect of [undefined, "absent"]) {
    const result = await reconcileWork({
      ...f.options, now: NOW + 16 * 60_000,
      ...(effect ? { inspect: async ({ key }) => ({ observed_at: at(16), card, lanes: [{ ...stopped, card_revision: "prior" }], effect: { key, state: effect } }) } : {}),
    })
    assert.notEqual(result.result, "progress_observed")
    assert.deepEqual(f.calls.map((operation) => operation.action), effect ? ["rebrief", "rebrief"] : ["rebrief"])
  }
})

test("acceptance version identifiers stay distinct and credential-like evidence is never substituted", async () => {
  const keys = []
  for (const version of ["1".repeat(40), "2".repeat(40), "a".repeat(64)]) {
    const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "acceptance", check: "integration", version, passed: true } }] })
    f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
    await reconcileWork(f.options)
    assert.equal(f.calls[0].completion.version, version)
    keys.push(f.calls[0].key)
  }
  assert.equal(new Set(keys).size, keys.length)
  const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion: { kind: "acceptance", check: "integration", version: `ghp_${"0".repeat(36)}`, passed: true } }] })
  await reconcileWork(f.options)
  assert.equal(f.calls[0].action, "rebrief")
  assert.ok(!JSON.stringify(f.record()).includes("ghp_"))
})

test("a second lane's coverage cannot verify a pending finish at either settlement site", async () => {
  for (const postAck of [false, true]) {
    const completed = { ...lane, writer: "stopped", phase: "done", completion: { kind: "commit", ref: "a".repeat(40) } }
    const f = fixture({ lanes: [completed] })
    const extra = { ...lane, id: "another-lane", writer: "stopped", last_event_at: at(0) }
    f.options.routes = [async (operation) => {
      f.calls.push(operation)
      if (postAck) f.actual({ observed_at: at(0), card, lanes: [completed, extra] })
      return { state: "applied", key: operation.key }
    }]
    await reconcileWork(f.options)
    if (!postAck) {
      f.actual({ observed_at: at(0), card, lanes: [completed, extra] })
      await reconcileWork(f.options)
    }
    assert.equal(f.record().verified_at, undefined)
    const key = f.record().operation.key
    const done = { ...card, revision: "done-r2", status: "done", cleanup_verified: false }
    f.actual({ observed_at: at(0), card: done, lanes: [], effect: { key, state: "present", card_revision: done.revision } })
    await reconcileWork({ ...f.options, card: done })
    assert.equal(f.calls.at(-1).key, key)
    assert.equal(f.calls.length, 2)
    f.actual({ observed_at: at(0), card: { ...done, cleanup_verified: true }, lanes: [] })
    assert.equal((await reconcileWork({ ...f.options, card: done })).result, "completion_unverified")
    assert.equal(f.record().verified_at, undefined)
  }
})

test("disabled pending creation needs two absence proofs before any coverage or different action can retire it", async () => {
  for (const other of [null, lane, { ...lane, last_event_at: at(-30) },
    { ...lane, writer: "stopped", phase: "done", completion: { kind: "commit", ref: "a".repeat(40) } }]) {
    for (const persistent of [false, true]) {
      const f = fixture()
      f.options.routes = [async (operation) => { f.calls.push(operation); throw new Error("fixture: lost launch reply") }]
      await reconcileWork(f.options)
      const pending = f.record()
      let observations = 0
      const saved = []
      const swap = f.options.swap
      f.options.swap = async (before, after) => {
        const changed = await swap(before, after)
        if (changed) saved.push({ record: after, observations })
        return changed
      }
      f.options.inspect = async ({ key }) => ({
        observed_at: at(0), card, lanes: other ? [{ ...other, id: "unrelated" }] : [],
        ...(++observations === 1 || persistent ? { effect: { key, state: "absent" } } : {}),
      })
      await reconcileWork({ ...f.options, launch: false })
      if (!persistent) {
        assert.equal(f.record(), pending, other?.phase ?? "missing")
        assert.equal(f.calls.length, 1)
      } else {
        assert.equal(saved[0].observations, 2)
        assert.equal(saved[0].record.operation.key, pending.operation.key)
        assert.equal(saved[0].record.result, "effect_absent", "retirement must commit before settlement or replacement")
        assert.ok(saved[0].record.verified_at)
      }
    }
  }
})

test("re-enabling a retired restart admits a fresh unsettled operation and keeps that key on retries", async () => {
  const stopped = { ...lane, writer: "stopped", last_event_at: at(-30) }
  const f = fixture({ lanes: [stopped] })
  f.options.routes = [async (operation) => {
    f.calls.push(operation)
    if (operation.action === "restart") throw new Error("fixture: lost restart reply")
    return { state: "applied", key: operation.key }
  }]
  await reconcileWork(f.options)
  f.actual({ observed_at: at(16), card, lanes: [stopped] })
  await reconcileWork({ ...f.options, now: NOW + 16 * 60_000 })
  const retired = f.record().operation.key
  await reconcileWork({
    ...f.options, restart: false, now: NOW + 17 * 60_000,
    inspect: async ({ key }) => ({ observed_at: at(17), card, lanes: [stopped], effect: { key, state: "absent" } }),
  })
  assert.equal(f.record().result, "effect_absent")
  const admissions = []
  f.options.routes = [async (operation) => {
    admissions.push({ key: operation.key, verified: f.record().verified_at })
    f.calls.push(operation)
    return { state: "retry", error: f.record().verified_at ? "fixture: refused settled key" : "fixture: retry admitted restart" }
  }]
  for (const minute of [18, 19]) await reconcileWork({
    ...f.options, now: NOW + minute * 60_000,
    inspect: async ({ key }) => ({ observed_at: at(minute), card, lanes: [stopped], effect: { key, state: "absent" } }),
  })
  assert.deepEqual(f.calls.map((operation) => operation.action), ["rebrief", "restart", "restart", "restart"])
  assert.ok(admissions.every((entry) => entry.verified === undefined), "a settled record cannot authorize an ensure")
  assert.notEqual(admissions[0].key, retired)
  assert.equal(f.calls[2].key, f.calls[3].key)
  await reconcileWork({
    ...f.options, restart: false, now: NOW + 20 * 60_000,
    inspect: async ({ key }) => ({ observed_at: at(20), card, lanes: [stopped], effect: { key, state: "absent" } }),
  })
  await reconcileWork({
    ...f.options, now: NOW + 21 * 60_000,
    inspect: async ({ key }) => ({ observed_at: at(21), card, lanes: [stopped], effect: { key, state: "absent" } }),
  })
  assert.equal(new Set([retired, admissions[0].key, admissions[2].key]).size, 3, "a later retirement cannot cycle back to any settled key")
  assert.equal(admissions[2].verified, undefined)
})

test("invalid admission inputs fail before reading evidence or dispatching", async () => {
  for (const change of [
    { mode: "invalid" }, { now: NaN }, { stallMs: Infinity }, { stallMs: 0 },
    { card: null }, { card: { ...card, id: "" } }, { card: { ...card, revision: "" } },
    { card: { ...card, nudge: undefined } },
  ]) {
    const f = fixture()
    f.options.read = async () => assert.fail("invalid inputs cannot read the journal")
    f.options.inspect = async () => assert.fail("invalid inputs cannot inspect the host")
    await assert.rejects(reconcileWork({ ...f.options, ...change }), {
      name: "TypeError", code: "work_reconcile_input_invalid",
    })
    assert.equal(f.calls.length, 0)
  }
  assert.deepEqual(await reconcileWork({ card, now: NOW }), { result: "off" })
})

test("an enabled action without a transport does not publish an operation", async () => {
  const f = fixture()
  const { routes, ...options } = f.options
  assert.equal((await reconcileWork(options)).result, "routes_unavailable")
  assert.equal(f.record(), null)
  assert.equal(f.calls.length, 0)
})

test("malformed completion references never authorize finishing a lane", async () => {
  for (const completion of [
    { kind: "pr" }, { kind: "commit", ref: "not-a-revision" }, { kind: "pr", ref: "not a URL" },
    { kind: "pr", ref: "http://github.com/example/project/pull/1" },
    { kind: "pr", ref: "https://user:password@github.com/example/project/pull/1" },
    { kind: "pr", ref: "https://github.com/example/project/pull/1?token=private" },
    { kind: "pr", ref: "https://github.com/example/project/pull/1#unverified" },
  ]) {
    const f = fixture({ lanes: [{ ...lane, writer: "stopped", phase: "done", completion }] })
    f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
    assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
    assert.equal(f.calls[0].action, "rebrief", JSON.stringify(completion))
    assert.equal(f.record().operation.completion, undefined)
    assert.equal(f.record().verified_at, undefined)
  }
})

test("multiple completed lanes choose the same cleanup target regardless of inspector order", async () => {
  const completed = ["z-last", "a-first"].map((id) => ({
    ...lane, id, writer: "stopped", phase: "done",
    completion: { kind: "acceptance", check: "integration", version: "release-candidate", passed: true },
  }))
  const operations = []
  for (const lanes of [completed, [...completed].reverse()]) {
    const f = fixture({ lanes })
    f.options.routes = [async (operation) => { operations.push(operation); return { state: "applied", key: operation.key } }]
    assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
  }
  assert.equal(operations[0].action, "finish")
  assert.equal(operations[0].lane, "a-first")
  assert.equal(operations[0].completion.version, "release-candidate")
  assert.equal(operations[0].key, operations[1].key)
})

test("stalled recovery targets real activity first and breaks activity ties by lane identity", async () => {
  for (const [lanes, target] of [
    [[{ ...lane, id: "z", last_event_at: at(-30) }, { ...lane, id: "a", last_event_at: at(-30) }], "a"],
    [[{ ...lane, id: "a", last_event_at: at(-40) }, { ...lane, id: "z", last_event_at: at(-30) }], "z"],
  ]) {
    const f = fixture({ lanes })
    f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
    assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
    assert.equal(f.calls[0].action, "rebrief")
    assert.equal(f.calls[0].lane, target)
  }
})

test("a done card still needs stopped writers and verified cleanup before it is settled", async () => {
  const done = { ...card, status: "done" }
  for (const [lanes, cleanup_verified, result] of [
    [[{ ...lane, writer: "active" }], true, "writer_unverified"],
    [[{ ...lane, writer: "stopped", open_work: true }], true, "writer_unverified"],
    [[], false, "cleanup_unverified"],
    [[], true, "finished"],
  ]) {
    const f = fixture({ card: { ...done, cleanup_verified }, lanes })
    assert.equal((await reconcileWork({ ...f.options, card: done })).result, result)
    assert.equal(f.record(), null)
    assert.equal(f.calls.length, 0)
  }
})

test("a pending finish cannot replay after a writer resumes on its current revision", async () => {
  const completed = { ...lane, writer: "stopped", phase: "done", completion: { kind: "commit", ref: "a".repeat(40) } }
  const f = fixture({ lanes: [completed] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  const pending = f.record()
  for (const change of [{ writer: "active" }, { open_work: true }]) {
    f.actual({ observed_at: at(0), card, lanes: [{ ...completed, ...change }] })
    assert.equal((await reconcileWork(f.options)).result, "writer_unverified")
    assert.equal(f.record(), pending)
    assert.equal(f.record().verified_at, undefined)
    assert.equal(f.calls.length, 1)
  }
})

test("a new primary revision fences stale admission even when it still wants a lane", async () => {
  const f = fixture({ card: { ...card, revision: "edited" } })
  assert.deepEqual(await reconcileWork(f.options), { result: "card_changed", recovery_fenced: true })
  assert.equal(f.calls.length, 0)
  assert.equal(f.record(), null)
})

test("a disappeared rebrief target permits a new launch while retaining the old journal generation", async () => {
  const f = fixture({ lanes: [{ ...lane, last_event_at: at(-30) }] })
  f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
  await reconcileWork(f.options)
  const rebrief = f.record()
  f.actual({ observed_at: at(0), card, lanes: [] })
  assert.equal((await reconcileWork(f.options)).result, "awaiting_evidence")
  assert.deepEqual(f.calls.map((operation) => operation.action), ["rebrief", "launch"])
  assert.notEqual(f.record().operation.key, rebrief.operation.key)
  assert.ok(f.record().revision > rebrief.revision)
})

test("repeated journal contention is bounded and cannot dispatch from the stale plan", async () => {
  const f = fixture()
  let swaps = 0
  f.options.swap = async () => { swaps += 1; return false }
  assert.deepEqual(await reconcileWork(f.options), { result: "record_contended", recovery_fenced: true })
  assert.equal(swaps, 16)
  assert.equal(f.calls.length, 0)
  assert.equal(f.record(), null)
})

test("a concurrently settled key is never dispatched, whether its activity remains or disappears", async () => {
  for (const covered of [false, true]) {
    const f = fixture()
    const swap = f.options.swap
    f.options.swap = async (before, after) => {
      assert.equal(await swap(before, after), true)
      assert.equal(await swap(after, { ...after, revision: after.revision + 1, result: "covered", verified_at: at(0) }), true)
      f.actual({ observed_at: at(0), card, lanes: covered ? [lane] : [] })
      return true
    }
    assert.deepEqual(await reconcileWork(f.options), covered ? { result: "covered" } : { result: "operation_superseded", recovery_fenced: true })
    assert.equal(f.calls.length, 0)
    assert.equal(f.record().verified_at, at(0))
  }
})

test("a missing or malformed journal after publication fences the planned dispatch", async () => {
  for (const superseding of [null, { schema: "invalid" }]) {
    const f = fixture()
    const read = f.options.read
    f.options.read = async () => f.record() === null ? read() : superseding
    assert.deepEqual(await reconcileWork(f.options), { result: "operation_superseded", recovery_fenced: true })
    assert.equal(f.calls.length, 0)
    assert.equal(f.record().verified_at, undefined)
  }
})

test("changed primary recovery evidence after publication fences the original target", async () => {
  const f = fixture({ lanes: [{ ...lane, last_event_at: at(-30) }] })
  const swap = f.options.swap
  f.options.swap = async (before, after) => {
    const saved = await swap(before, after)
    f.actual({ observed_at: at(0), card, lanes: [{ ...lane, id: "successor", last_event_at: at(-30) }] })
    return saved
  }
  assert.deepEqual(await reconcileWork(f.options), { result: "observation_changed", recovery_fenced: true })
  assert.equal(f.calls.length, 0)
  assert.equal(f.record().operation.lane, lane.id)
})

test("journal failures at each post-dispatch save remain bounded and fence recovery", async () => {
  for (const failure of ["receipt", "unknown", "progress", "retry"]) {
    const f = fixture(failure === "retry" ? { lanes: [{ ...lane, last_event_at: at(-30) }] } : {})
    const swap = f.options.swap
    let rejected = 0
    f.options.swap = async (before, after) => {
      if (before === null || (failure === "progress" && !after.verified_at)) return swap(before, after)
      rejected += 1
      return false
    }
    f.options.routes = [async (operation) => {
      f.calls.push(operation)
      if (failure === "unknown") throw new Error("launch transport lost")
      if (failure === "retry") return { state: "retry", error: "rebrief transport unavailable" }
      if (failure === "progress") f.actual({
        observed_at: at(0), card, lanes: [lane],
        effect: { key: operation.key, state: "present", lane: lane.id },
      })
      return { state: "applied", key: operation.key }
    }]
    assert.deepEqual(await reconcileWork(f.options), { result: "record_contended", recovery_fenced: true }, failure)
    assert.equal(rejected, 16, failure)
    assert.equal(f.calls.length, 1, failure)
    assert.equal(f.record().verified_at, undefined, failure)
  }
})

test("a retrying final route is settled from primary progress before recording a transport failure", async () => {
  const f = fixture({ lanes: [{ ...lane, last_event_at: at(-30) }] })
  f.options.routes = [async (operation) => {
    f.calls.push(operation)
    f.actual({ observed_at: at(0), card, lanes: [lane] })
    return { state: "retry", error: "reply lost after rebrief" }
  }]
  assert.equal((await reconcileWork(f.options)).result, "progress_observed")
  assert.equal(f.calls.length, 1)
  assert.equal(f.record().result, "covered")
  assert.equal(f.record().verified_at, at(0))
  assert.deepEqual(f.record().attempts, [])
})

test("disabled creation keeps its key if the second absence inspection fails or observes a hold", async () => {
  for (const second of ["unavailable", "held"]) {
    const f = fixture()
    f.options.routes = [async (operation) => { f.calls.push(operation); throw new Error("launch reply lost") }]
    await reconcileWork(f.options)
    const pending = f.record()
    let observations = 0
    f.options.inspect = async ({ key }) => {
      observations += 1
      if (observations === 2 && second === "unavailable") throw new Error("absence confirmation unavailable")
      return {
        observed_at: at(0), card: observations === 2 ? { ...card, revision: "held-r2", status: "paused" } : card,
        lanes: [], effect: { key, state: "absent" },
      }
    }
    const result = await reconcileWork({ ...f.options, launch: false })
    assert.equal(result.result, second === "held" ? "held" : "observation_unavailable")
    if (second === "unavailable") assert.equal(result.error, "absence confirmation unavailable")
    assert.equal(observations, 2)
    assert.equal(f.record(), pending)
    assert.equal(f.record().verified_at, undefined)
    assert.equal(f.calls.length, 1)
  }
})

test("absence retirement and activity settlement retry CAS instead of overwriting another version", async () => {
  for (const retire of [false, true]) {
    const f = fixture()
    f.options.routes = [async (operation) => { f.calls.push(operation); return { state: "applied", key: operation.key } }]
    await reconcileWork(f.options)
    const key = f.record().operation.key
    f.options.inspect = async () => ({
      observed_at: at(0), card, lanes: retire ? [] : [lane],
      effect: { key, state: retire ? "absent" : "present", lane: lane.id },
    })
    const swap = f.options.swap
    let contended = false
    let observations = 0
    const inspect = f.options.inspect
    f.options.inspect = async (...args) => { observations += 1; return inspect(...args) }
    f.options.swap = async (before, after) => {
      if (!contended) {
        contended = true
        assert.equal(await swap(before, { ...before, revision: before.revision + 1 }), true)
        return false
      }
      return swap(before, after)
    }
    assert.equal((await reconcileWork({ ...f.options, launch: !retire })).result, retire ? "launch_disabled" : "covered")
    assert.equal(contended, true)
    assert.equal(observations, retire ? 4 : 2)
    assert.equal(f.record().operation.key, key)
    assert.equal(f.record().result, retire ? "effect_absent" : "covered")
    assert.equal(f.record().verified_at, at(0))
    assert.equal(f.calls.length, 1)
  }
})

test("a primary hold survives malformed lane evidence and explains what must be inspected", async () => {
  for (const primary of [
    { ...card, revision: "held-r2", nudge: false },
    { ...card, revision: "held-r2", rest: "waiting for the owner's decision" },
  ]) {
    for (const lanes of [null, [{ ...lane, writer: "unreadable" }]]) {
      const f = fixture({ card: primary, lanes })
      const result = await reconcileWork(f.options)
      assert.equal(result.result, "held")
      assert.equal(result.code, "work_reconcile_held_activity_invalid")
      assert.match(result.error, /lane evidence is invalid/u)
      assert.equal(f.calls.length, 0)
      assert.equal(f.record(), null)
    }
  }
})

test("a keyed presence claim without its named lane cannot settle an uncertain create", async () => {
  for (const proof of [
    { state: "present", lane: "missing-lane" },
    { state: "unknown", lane: "unrelated" },
  ]) {
    const f = fixture()
    f.options.routes = [async (operation) => { f.calls.push(operation); throw new Error("create reply lost") }]
    await reconcileWork(f.options)
    const pending = f.record()
    f.actual({
      observed_at: at(0), card, lanes: [{ ...lane, id: "unrelated" }],
      effect: { key: pending.operation.key, ...proof },
    })
    assert.equal((await reconcileWork(f.options)).result, "effect_unknown")
    assert.equal(f.record(), pending)
    assert.equal(f.record().verified_at, undefined)
    assert.equal(f.calls.length, 1)
  }
})

test("settlement by another reconciler during a route prevents the receipt save from reviving its key", async () => {
  const f = fixture()
  f.options.routes = [async (operation) => {
    f.calls.push(operation)
    const pending = f.record()
    assert.equal(await f.options.swap(pending, {
      ...pending, revision: pending.revision + 1, result: "covered", verified_at: at(0),
    }), true)
    return { state: "applied", key: operation.key }
  }]
  assert.deepEqual(await reconcileWork(f.options), { result: "record_contended", recovery_fenced: true })
  assert.equal(f.calls.length, 1)
  assert.equal(f.record().result, "covered")
  assert.equal(f.record().verified_at, at(0))
  assert.equal(f.record().operation.applied_at, undefined)
})

test("finish settles immediately only when its own cleanup transition is read back", async () => {
  const f = fixture({ lanes: [{
    ...lane, writer: "stopped", phase: "done", completion: { kind: "commit", ref: "a".repeat(40) },
  }] })
  f.options.routes = [async (operation) => {
    f.calls.push(operation)
    f.actual({
      observed_at: at(0), card: { ...card, revision: "finished-r2", status: "done", cleanup_verified: true },
      lanes: [], effect: { key: operation.key, state: "present", card_revision: "finished-r2" },
    })
    return { state: "applied", key: operation.key }
  }]
  assert.equal((await reconcileWork(f.options)).result, "finished")
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].action, "finish")
  assert.equal(f.record().result, "finished")
  assert.equal(f.record().verified_at, at(0))
})
