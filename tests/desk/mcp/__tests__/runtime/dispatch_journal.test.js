import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { pollRelays, readRelayConfig, readRelayStates, whyRelay } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"

// One host's polls take a lease and never overlap (relay_lease.test.js). These cases run one poll inside another on purpose, to keep
// what protects a shared record if two writers ever meet on one state file, so their lease never refuses.
const overlapping = (file, { until }) => ({ until: new Date(until).toISOString(), holds: () => true, release: () => {} })

const first = { generation: 1, artifact: "amber", runId: 100, headSha: "a".repeat(40) }
const latest = { generation: 3, artifact: "blue", runId: 103, headSha: "c".repeat(40) }
const late = { generation: 2, artifact: "green", runId: 102, headSha: "b".repeat(40) }
const run = ({ runId, headSha }) => ({
  id: runId, head_sha: headSha, head_branch: "main", status: "completed", conclusion: "success",
  run_number: runId, html_url: `https://example.invalid/runs/${runId}`,
})

async function fixture({ workflow = false, settleSeconds = 0, git = false } = {}) {
  const dir = await mkTempRoot("dispatch-")
  const relay = {
    name: "publish", type: "dispatch", settleSeconds,
    watch: { repo: "example/producer", workflow: "publish.yml", branch: "main" },
    fire: { repo: "example/receiver", ...(workflow
      ? { workflow: "receive.yml", inputs: { revision: "{{run.head_sha}}", notice: "{{run.id}}" } }
      : { event: "ready" }) },
  }
  const config = path.join(dir, "routes.json")
  writeFileSync(config, JSON.stringify({ relays: [relay] }))
  const remote = path.join(dir, "shared.git")
  if (git) execFileSync("git", ["init", "--quiet", "--bare", remote])
  let record = null
  const memory = {
    read: async () => record,
    swap: async (before, after) => {
      if (record !== before) return false
      record = after
      return true
    },
  }
  const world = {
    sent: [], rows: [first], published: first, confirmed: first,
    changeTarget: () => writeFileSync(config, JSON.stringify({ relays: [{ ...relay, fire: { ...relay.fire, event: "other" } }] })),
    observe: async () => ({ published: world.published, confirmed: world.confirmed }),
    respond: () => ({ ok: true, status: 204 }),
  }
  world.hosts = ["a", "b", "c"].map((name) => {
    let initialize = name === "a"
    const repo = path.join(dir, name)
    if (git) execFileSync("git", ["clone", "--quiet", remote, repo], { stdio: "ignore" })
    const paths = { config, state: path.join(dir, `${name}.json`) }
    const client = {
      get: async (route) => ({ body: route.includes("/runs?") ? { workflow_runs: world.rows.map(run) } : { default_branch: "main" } }),
      send: async (method, url, body) => {
        assert.equal(method, "POST")
        world.sent.push(workflow ? Number(body.inputs.notice) : body.client_payload.run_id)
        return world.respond()
      },
      quota: () => null, calls: () => ({ total: 0 }),
      dispatchJournalOf: ({ card }) => {
        const journal = { ...(git ? createWorkJournal({ repo, card }) : memory), observe: world.observe, initialize }
        initialize = false
        return journal
      },
    }
    return {
      client,
      poll: (seconds, api = client) => pollRelays({ paths, drainFiles: {}, now: Date.UTC(2000, 0, 1) + seconds * 1000, connect: async () => api, lease: overlapping }),
      state: () => readRelayStates(paths.state)[relay.name],
      why: () => whyRelay(readRelayConfig(config), readRelayStates(paths.state), relay.name),
    }
  })
  return world
}

for (const [shape, options] of [["event", { git: true }], ["workflow inputs", { workflow: true }], ["settled event", { settleSeconds: 60 }]]) {
  test(`dispatch journal: ${shape} observers send once, track a receipt and reject a late publish`, async () => {
    const w = await fixture(options)
    const [a, b, c] = w.hosts
    await Promise.all([a.poll(0), b.poll(0)])
    w.published = latest
    w.rows = [latest, first]
    if (options.settleSeconds) {
      await Promise.all([a.poll(60), b.poll(60)])
      assert.deepEqual(w.sent, [])
    }
    const polls = await Promise.all([a.poll(120), b.poll(120)])
    assert.deepEqual(polls.flatMap(p => p.errors), [])
    assert.deepEqual(w.sent, [103])
    const cold = await c.poll(180)
    assert.match(cold.status[0], /published 3:blue.*confirmed 1:amber.*accepted/u)
    w.confirmed = latest
    w.rows = [{ ...latest, runId: 104 }, latest, late, first]
    await b.poll(240)
    assert.equal(b.why().delivery.status, "current")
    w.published = late
    await a.poll(300)
    assert.equal(a.why().delivery.status, "late")
    assert.equal(a.why().delivery.confirmed.generation, 3)
    assert.deepEqual(w.sent, [103])
  })
}

test("dispatch journal: an ambiguous send waits across restarts until a receiver confirms it", async () => {
  const w = await fixture()
  const [a, b, c] = w.hosts
  await a.poll(0)
  w.published = latest
  w.rows = [latest]
  w.respond = () => { throw new Error("connection lost") }
  assert.equal((await a.poll(60)).errors[0]?.code, "relays_dispatch_unconfirmed")
  await b.poll(900)
  assert.equal(b.why().delivery.status, "unknown")
  w.published = { ...first, generation: 4 }
  w.rows = [first, latest]
  await a.poll(1200)
  assert.deepEqual(w.sent, [103])
  w.respond = () => ({ ok: true, status: 204 })
  w.confirmed = latest
  await c.poll(1500)
  assert.deepEqual(w.sent, [103, 100], "the publisher selected the earlier artifact again")
})

test("dispatch journal: a definitive refusal allows one delayed retry, including a new run for the same publication", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  w.published = latest
  w.rows = [latest]
  w.respond = () => ({ ok: false, status: 422 })
  assert.equal((await a.poll(60)).errors.length, 1)
  w.published = { ...latest, runId: 104 }
  w.rows = [w.published, latest]
  w.respond = () => ({ ok: true, status: 204 })
  await b.poll(120)
  assert.deepEqual(w.sent, [103])
  await Promise.all([a.poll(420), b.poll(420)])
  assert.deepEqual(w.sent, [103, 104])
})

test("dispatch journal: an unrecorded refusal cannot release a local attempt after the journal rolls back", async () => {
  for (const outcome of ["conflict", "lost reply", "unknown"]) {
    const w = await fixture()
    const [a] = w.hosts
    await a.poll(0)
    const journal = a.client.dispatchJournalOf({})
    const baseline = await journal.read()
    w.published = late
    w.rows = [late]
    w.respond = () => ({ ok: false, status: 422 })
    a.client.dispatchJournalOf = () => ({ ...journal, swap: async (before, after) => {
      if (after.pending?.status !== "refused") return journal.swap(before, after)
      if (outcome === "lost reply") throw new Error("journal did not answer")
      return outcome === "unknown" ? { confirmed: false } : false
    } })
    await a.poll(60)
    const attempted = await journal.read()
    assert.equal(attempted.pending.status, "unknown")
    assert.equal(await journal.swap(attempted, baseline), true)
    w.respond = () => ({ ok: true, status: 204 })
    await a.poll(600)
    await a.poll(660)
    assert.equal(a.why().delivery.status, "unknown")
    assert.deepEqual(w.sent, [102])
  }
})

test("dispatch journal: missing authority, conflicting evidence or an unmatched success cannot trigger a send", async () => {
  const w = await fixture()
  const [a] = w.hosts
  await a.poll(0)
  w.rows = [latest]
  w.published = latest
  w.confirmed = null
  await a.poll(60)
  assert.equal(a.why().delivery.status, "unknown")
  assert.equal(a.why().delivery.published.generation, 3)
  assert.equal(a.why().delivery.confirmed.generation, 1)
  w.confirmed = { ...latest, artifact: "other" }
  await a.poll(120)
  w.confirmed = first
  w.published = { ...latest, headSha: first.headSha }
  await a.poll(180)
  delete a.client.dispatchJournalOf
  await a.poll(240)
  assert.deepEqual(w.sent, [])
})

test("dispatch journal: a missing journal during lag cannot reissue an unrecorded send", async () => {
  const w = await fixture()
  const [a] = w.hosts
  w.rows = [latest]
  w.published = latest
  await a.poll(0)
  assert.equal(a.why().delivery.status, "unknown")
  assert.equal(a.why().delivery.published.generation, 3)
  assert.deepEqual(w.sent, [])
})

test("dispatch journal: the publisher changes its selection while a host claims it", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  w.rows = [latest, late]
  let reads = 0
  w.observe = async () => ({ published: ++reads === 1 ? late : latest, confirmed: first })
  await a.poll(60)
  assert.deepEqual(w.sent, [])
  await b.poll(120)
  assert.deepEqual(w.sent, [103])
})

test("dispatch journal: an uncertain response stays blocked even after the usual retry delay", async () => {
  const w = await fixture({ workflow: true })
  const [a, b] = w.hosts
  await a.poll(0)
  w.rows = [latest]
  w.published = latest
  w.respond = () => ({ ok: false, status: 503 })
  await a.poll(60)
  await b.poll(600)
  assert.equal(b.why().delivery.status, "unknown")
  assert.deepEqual(w.sent, [103])
})

test("dispatch journal: a failed workflow ref lookup before sending does not strand an unsent claim", async () => {
  const w = await fixture({ workflow: true })
  const [a, b] = w.hosts
  await a.poll(0)
  w.published = latest
  w.rows = [latest]
  const get = a.client.get
  a.client.get = route => {
    if (route === "/repos/example/receiver") throw new Error("default branch unavailable")
    return get(route)
  }
  assert.equal((await a.poll(60)).errors.length, 1)
  assert.deepEqual(w.sent, [])
  await b.poll(120)
  assert.deepEqual(w.sent, [103])
})

for (const race of ["claim readback", "cancel", "refusal"]) {
  test(`dispatch journal: a concurrent publish during ${race} does not strand the next generation`, async () => {
    const w = await fixture()
    const [a, b, c] = w.hosts
    await a.poll(0)
    w.rows = [latest, late]
    w.published = late
    let raced = false
    const open = a.client.dispatchJournalOf
    a.client.dispatchJournalOf = (options) => {
      const journal = open(options)
      return { ...journal, swap: async (before, after) => {
        if (raced || (race === "claim readback" ? !after.pending : !before.pending)) return journal.swap(before, after)
        raced = true
        if (race === "claim readback") assert.equal(await journal.swap(before, after), true)
        w.published = latest
        await b.poll(120)
        return false
      } }
    }
    if (race === "refusal") w.respond = () => ({ ok: false, status: 422 })
    if (race === "cancel") {
      let calls = 0
      w.observe = async () => (++calls === 2 ? null : { published: w.published, confirmed: first })
    }
    await a.poll(60)
    assert.equal(raced, true)
    w.respond = () => ({ ok: true, status: 204 })
    await c.poll(180)
    assert.deepEqual(w.sent, race === "refusal" ? [102, 103] : [103])
  })
}

for (const update of ["publisher", "receiver"]) {
  test(`dispatch journal: preflight persists a newer ${update} observation before releasing the claim`, async () => {
    const w = await fixture()
    const [a, b] = w.hosts
    await a.poll(0)
    w.rows = [latest, late]
    let reads = 0
    w.observe = async () => ++reads === 2
      ? { published: update === "publisher" ? latest : late, confirmed: update === "receiver" ? late : first }
      : { published: late, confirmed: first }
    await a.poll(60)
    await b.poll(120)
    assert.deepEqual(w.sent, [])
    assert.equal(b.why().delivery.status, "late")
    assert.equal(b.why().delivery[update === "publisher" ? "published" : "confirmed"].generation, update === "publisher" ? 3 : 2)
  })
}

test("dispatch journal: the metered client calls a prototype adapter with its original receiver", async () => {
  const w = await fixture()
  const [a] = w.hosts
  class Adapter {
    dispatchJournalOf() {
      assert.equal(this, a.client)
      return null
    }
  }
  delete a.client.dispatchJournalOf
  Object.setPrototypeOf(a.client, Adapter.prototype)
  await a.poll(0)
  w.rows = [latest]
  assert.deepEqual((await a.poll(60)).errors, [])
  assert.deepEqual(w.sent, [])
  assert.equal(a.why().delivery.status, "unknown")
})

test("dispatch journal: explicit opt-out preserves local dispatch only on a host that never used shared delivery", async () => {
  const w = await fixture()
  const [shared, local] = w.hosts
  await shared.poll(0)
  shared.client.dispatchJournalOf = local.client.dispatchJournalOf = () => false
  await local.poll(0)
  w.rows = [latest, first]
  await shared.poll(60)
  await local.poll(60)
  assert.deepEqual(w.sent, [103])
  assert.equal(local.why().lastFiredHead, latest.headSha)
  assert.equal(local.why().delivery, undefined)
  assert.equal(shared.why().delivery.status, "unknown")
  assert.equal(shared.why().lastFiredHead, null)
})

test("dispatch journal: a record for another route cannot authorize or be replaced by a send", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  const open = b.client.dispatchJournalOf
  const journal = open({})
  const before = await journal.read()
  b.client.dispatchJournalOf = () => ({ ...journal, read: async () => ({ ...before, card: "other" }) })
  w.published = latest
  w.rows = [latest]
  assert.deepEqual((await b.poll(60)).errors, [])
  assert.equal(b.why().delivery.status, "unknown")
  assert.equal(b.why().delivery.published, null)
  assert.equal(await journal.read(), before)
  assert.deepEqual(w.sent, [])
})

for (const step of ["claim reply", "ownership check"]) {
  test(`dispatch journal: losing the ${step} before sending leaves the publication available to another host`, async () => {
    const w = await fixture()
    const [a, b] = w.hosts
    await a.poll(0)
    w.published = latest
    w.rows = [latest]
    const journal = a.client.dispatchJournalOf({})
    let lost = false
    const interrupt = () => {
      lost = true
      throw new Error("journal offline")
    }
    a.client.dispatchJournalOf = () => ({
      ...journal,
      swap: async (before, after) => {
        const written = await journal.swap(before, after)
        if (!lost && step === "claim reply" && written && after.pending) interrupt()
        return written
      },
      read: async () => {
        const record = await journal.read()
        if (!lost && step === "ownership check" && record.pending) interrupt()
        return record
      },
    })
    assert.match((await a.poll(60)).errors[0].error, /journal offline/u)
    assert.deepEqual(w.sent, [])
    assert.deepEqual((await b.poll(120)).errors, [])
    assert.deepEqual(w.sent, [103])
    assert.equal(b.why().delivery.status, "accepted")
  })
}

test("dispatch journal: losing the journal after sending preserves the uncertain request in status and blocks replay", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  w.published = latest
  w.rows = [latest]
  const journal = a.client.dispatchJournalOf({})
  a.client.dispatchJournalOf = () => ({ ...journal, read: () => w.sent.length ? null : journal.read() })
  const result = await a.poll(60)
  assert.match(result.status[0], /published 3:blue.*confirmed 1:amber.*unknown for 3:blue/u)
  assert.equal(a.why().delivery.pending.generation, 3)
  await b.poll(600)
  assert.equal(b.why().delivery.status, "unknown")
  assert.deepEqual(w.sent, [103])
})

for (const [side, published, confirmed] of [["publisher", latest, null], ["receiver", first, latest]]) {
  test(`dispatch journal: a newer ${side} observation blocks stale sends even when the other side is unavailable or behind`, async () => {
    const w = await fixture()
    const [a, b, c] = w.hosts
    await a.poll(0)
    w.rows = [latest, late]
    w.published = published
    w.confirmed = confirmed
    await a.poll(60)
    assert.equal(a.why().delivery.status, "unknown")
    w.published = late
    w.confirmed = first
    await b.poll(120)
    assert.deepEqual(w.sent, [])
    assert.equal(b.why().delivery.status, "late")
    assert.equal(b.why().delivery[side === "publisher" ? "published" : "confirmed"].generation, 3)
    w.published = w.confirmed = latest
    await c.poll(180)
    assert.equal(c.why().delivery.status, "current")
    assert.deepEqual(w.sent, [])
  })
}

test("dispatch journal: a receipt racing an acceptance clears the matching request even if its first write loses", async () => {
  const w = await fixture()
  const [a, b, c] = w.hosts
  await a.poll(0)
  w.published = w.confirmed = late
  w.rows = [late]
  const journal = a.client.dispatchJournalOf({})
  let raced = false
  a.client.dispatchJournalOf = () => ({ ...journal, swap: async (before, after) => {
    if (!raced) {
      raced = true
      w.confirmed = first
      await b.poll(60)
    }
    return journal.swap(before, after)
  } })
  await a.poll(60)
  assert.equal(b.why().delivery.status, "accepted")
  assert.equal(a.why().delivery.status, "current")
  assert.equal(a.why().delivery.pending, null)
  w.published = latest
  w.rows = [latest]
  w.confirmed = late
  await c.poll(120)
  assert.deepEqual(w.sent, [102, 103])
})

test("dispatch journal: a delayed send result cannot replace a newer request after the receiver confirmed the first", async () => {
  const w = await fixture()
  const [a, b, c] = w.hosts
  await a.poll(0)
  w.published = late
  w.rows = [latest, late]
  w.respond = async () => {
    w.published = latest
    w.confirmed = late
    w.respond = () => ({ ok: true, status: 204 })
    await b.poll(120)
    return { ok: false, status: 422 }
  }
  assert.equal((await a.poll(60)).errors.length, 1)
  await c.poll(600)
  assert.deepEqual(w.sent, [102, 103])
  assert.equal(c.why().delivery.status, "accepted")
  assert.equal(c.why().delivery.pending.generation, 3)
  assert.equal(c.why().delivery.confirmed.generation, 2)
})

test("dispatch journal: a late publisher read still records a newer completion and releases only its request", async () => {
  const w = await fixture()
  const [a, b, c] = w.hosts
  await a.poll(0)
  w.rows = [latest, late]
  w.published = late
  await a.poll(60)
  w.published = latest
  await b.poll(120)
  w.published = w.confirmed = late
  await c.poll(180)
  assert.equal(c.why().delivery.status, "late")
  assert.equal(c.why().delivery.published.generation, 3)
  assert.equal(c.why().delivery.confirmed.generation, 2)
  assert.equal(c.why().delivery.pending, null)
  assert.deepEqual(w.sent, [102])
  w.published = latest
  await b.poll(240)
  assert.deepEqual(w.sent, [102, 103])
})

test("dispatch journal: a refused receipt write with no change of version stops without replaying the request", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  w.published = latest
  w.rows = [latest]
  const journal = a.client.dispatchJournalOf({})
  let refusals = 0
  a.client.dispatchJournalOf = () => ({ ...journal, swap: async (before, after) => {
    if (!before.pending) return journal.swap(before, after)
    if (++refusals > 1) throw new Error("repeated unchanged write")
    return false
  } })
  const result = await a.poll(60)
  assert.deepEqual(result.errors, [])
  assert.equal(a.why().delivery.status, "unknown")
  await b.poll(600)
  assert.deepEqual(w.sent, [103])
  assert.equal(b.why().delivery.status, "unknown")
})

test("dispatch journal: continuous contention stops receipt retries without sending again", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  w.published = latest
  w.rows = [latest]
  const journal = a.client.dispatchJournalOf({})
  let conflicts = 0
  a.client.dispatchJournalOf = () => ({ ...journal, swap: async (before, after) => {
    if (!before.pending) return journal.swap(before, after)
    if (++conflicts > 3) throw new Error("unbounded retry")
    await journal.swap(before, { ...before, since: before.since + 1 })
    return false
  } })
  assert.deepEqual((await a.poll(60)).errors, [])
  assert.equal(conflicts, 3)
  assert.match((await b.poll(600)).status[0], /unconfirmed/u)
  assert.deepEqual(w.sent, [103])
})

test("dispatch journal: failed initialization cannot turn lag into a new dispatch baseline", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  const journal = a.client.dispatchJournalOf({})
  a.client.dispatchJournalOf = () => ({ ...journal, swap: async () => { throw new Error("write denied") } })
  assert.match((await a.poll(0)).errors[0].error, /write denied/u)
  assert.equal(a.why().delivery.status, "unknown")
  w.published = latest
  w.rows = [latest]
  await b.poll(60)
  assert.deepEqual(w.sent, [])
  assert.equal(b.why().delivery.status, "unknown")
  assert.equal(await journal.read(), null)
})

test("dispatch journal: a replacement run selected during preflight must supply the payload", async () => {
  const w = await fixture({ workflow: true })
  const [a, b] = w.hosts
  await a.poll(0)
  const replacement = { ...latest, runId: 104 }
  w.rows = [latest, replacement]
  let reads = 0
  w.observe = async () => ({ published: ++reads === 1 ? latest : replacement, confirmed: first })
  await a.poll(60)
  assert.deepEqual(w.sent, [])
  await b.poll(120)
  assert.deepEqual(w.sent, [104])
  assert.equal(b.why().delivery.status, "accepted")
})

test("dispatch journal: only an explicit first admission can create a missing shared record", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await b.poll(0)
  const journal = b.client.dispatchJournalOf({})
  assert.equal(await journal.read(), null)
  assert.equal(b.why().delivery.status, "unknown")
  await a.poll(60)
  assert.equal(a.why().delivery.status, "current")
  assert.equal((await journal.read()).confirmed.generation, 1)
})

test("dispatch journal: a lost journal and stale agreement cannot erase an uncertain send on restart or on a cold peer", async () => {
  const w = await fixture()
  const [a, b, c] = w.hosts
  await a.poll(0)
  const journal = a.client.dispatchJournalOf({})
  const baseline = await journal.read()
  w.published = late
  w.rows = [late]
  w.respond = () => { throw new Error("lost response") }
  assert.match((await a.poll(60)).errors[0].error, /lost response/u)
  const uncertain = await journal.read()
  assert.equal(await journal.swap(uncertain, null), true)

  w.respond = () => ({ ok: true, status: 204 })
  w.published = first
  await a.poll(120)
  await b.poll(120)
  w.published = late
  await a.poll(180)
  await b.poll(180)
  assert.deepEqual(w.sent, [102])
  assert.equal(await journal.read(), null)
  assert.equal(a.why().delivery.pending.generation, 2)
  assert.equal(a.why().delivery.status, "unknown")

  assert.equal(await journal.swap(null, baseline), true)
  await a.poll(240)
  assert.deepEqual(w.sent, [102], "an old backup lacks the uncertain request")
  const olderAttempt = { ...uncertain, pending: { ...uncertain.pending, claim: "older", status: "refused", retryAt: 0 } }
  assert.equal(await journal.swap(baseline, olderAttempt), true)
  await a.poll(270)
  assert.deepEqual(w.sent, [102], "a refusal for a different attempt cannot release the lost claim")
  assert.equal(await journal.swap(olderAttempt, uncertain), true)
  w.confirmed = late
  await a.poll(300)
  assert.equal(a.why().delivery.status, "current")
  w.rows = [latest]
  w.published = latest
  await c.poll(360)
  assert.deepEqual(w.sent, [102, 103])
})

test("dispatch journal: a restored completion must match the uncertain publication before the next send", async () => {
  const w = await fixture()
  const [a] = w.hosts
  await a.poll(0)
  const journal = a.client.dispatchJournalOf({})
  w.published = late
  w.rows = [late]
  await a.poll(60)
  const accepted = await journal.read()
  assert.equal(await journal.swap(accepted, null), true)
  await a.poll(120)
  const other = { generation: 2, artifact: "other" }
  const wrong = { ...accepted, published: other, confirmed: other, pending: null }
  assert.equal(await journal.swap(null, wrong), true)
  w.published = latest
  w.rows = [latest]
  w.confirmed = other
  await a.poll(180)
  assert.equal(a.why().delivery.pending.artifact, "green")
  assert.deepEqual(w.sent, [102])
  const restored = { ...accepted, confirmed: accepted.published, pending: null }
  assert.equal(await journal.swap(wrong, restored), true)
  w.confirmed = late
  await a.poll(240)
  assert.deepEqual(w.sent, [102, 103])
})

test("dispatch journal: an unpublished local high-water mark prevents sending an older selection after write access returns", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  const open = a.client.dispatchJournalOf
  const journal = open({})
  a.client.dispatchJournalOf = () => ({ ...journal, swap: async () => false })
  w.rows = [latest, late]
  w.published = latest
  await a.poll(60)
  assert.equal(a.why().delivery.published.generation, 3)
  assert.equal((await journal.read()).published.generation, 1)
  a.client.dispatchJournalOf = open
  w.published = late
  await a.poll(120)
  await b.poll(180)
  assert.equal((await journal.read()).published.generation, 3)
  assert.deepEqual(w.sent, [])
  w.published = latest
  await b.poll(240)
  assert.deepEqual(w.sent, [103])
})

for (const denial of ["throw", "unchanged"]) {
  test(`dispatch journal: a denied completion write (${denial}) survives stale evidence and repairs the shared receipt`, async () => {
    const w = await fixture()
    const [a, b] = w.hosts
    await a.poll(0)
    const open = a.client.dispatchJournalOf
    const journal = open({})
    a.client.dispatchJournalOf = () => ({ ...journal, swap: async () => {
      if (denial === "throw") throw new Error("write denied")
      return false
    } })
    w.rows = [late]
    w.published = w.confirmed = late
    const denied = await a.poll(60)
    assert.equal(denied.errors.length, denial === "throw" ? 1 : 0)
    assert.equal((await journal.read()).confirmed.generation, 1)
    const local = a.why().delivery
    a.client.dispatchJournalOf = open
    w.confirmed = first
    await a.poll(120)
    await b.poll(180)
    assert.deepEqual(w.sent, [])
    assert.equal(local.confirmed.generation, 2)
    assert.equal(local.status, "unknown")
    assert.equal((await journal.read()).confirmed.generation, 2)
    assert.equal(b.why().delivery.status, "late")
  })
}

test("dispatch journal: a concurrent poll that records exhausted quota stops the prepared send and releases its claim", async () => {
  const w = await fixture({ workflow: true })
  const [a] = w.hosts
  await a.poll(0)
  w.rows = [late]
  w.published = late
  const open = a.client.dispatchJournalOf
  const journal = open({})
  let overlapped = false
  a.client.dispatchJournalOf = () => ({ ...journal, read: async () => {
    const current = await journal.read()
    if (!overlapped && current.pending) {
      overlapped = true
      const now = Date.UTC(2000, 0, 1)
      a.client.quota = () => ({ remaining: 0, limit: 5000, at: new Date(now + 120000).toISOString(), reset: now / 1000 + 3600 })
      await a.poll(120)
    }
    return current
  } })
  assert.deepEqual((await a.poll(60)).errors, [])
  assert.equal(overlapped, true)
  assert.match((await a.poll(180)).status[0], /held: 0\/5000/u)
  assert.deepEqual(w.sent, [])
  assert.equal((await journal.read()).pending, null)
  a.client.quota = () => null
  await a.poll(3660)
  assert.deepEqual(w.sent, [102])
})

test("dispatch journal: preflight saves a newer completion before the next journal read, even when cancellation fails", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  w.rows = [latest, late]
  const open = a.client.dispatchJournalOf
  const journal = open({})
  let reads = 0, observations = 0, preflight
  a.client.dispatchJournalOf = () => ({
    ...journal,
    observe: async () => ++observations === 1 ? { published: late, confirmed: first } : { published: latest, confirmed: latest },
    read: async () => {
      if (++reads === 2) preflight = a.why().delivery
      if (reads === 3) throw new Error("cancellation read denied")
      return journal.read()
    },
  })
  assert.match((await a.poll(60)).errors[0].error, /cancellation read denied/u)
  a.client.dispatchJournalOf = open
  w.published = latest
  w.confirmed = late
  await a.poll(120)
  await b.poll(180)
  assert.deepEqual(w.sent, [])
  assert.equal(preflight.published.generation, 3)
  assert.equal(preflight.confirmed.generation, 3)
  assert.equal((await journal.read()).confirmed.generation, 3)
})

test("dispatch journal: a newer completion survives an overlapping stale poll without replacing its quota or time", async () => {
  const w = await fixture()
  const [a, b] = w.hosts
  await a.poll(0)
  const open = a.client.dispatchJournalOf
  const journal = open({})
  const now = Date.UTC(2000, 0, 1)
  const at = new Date(now + 120000).toISOString()
  a.client.dispatchJournalOf = () => ({
    ...journal,
    observe: async () => {
      a.client.dispatchJournalOf = open
      a.client.quota = () => ({ remaining: 0, limit: 5000, at, reset: now / 1000 + 3600 })
      await a.poll(120)
      a.client.quota = () => null
      return { published: late, confirmed: late }
    },
    swap: async () => { throw new Error("receipt denied") },
  })
  assert.match((await a.poll(60)).errors[0].error, /receipt denied/u)
  const saved = a.state()
  assert.equal(saved.lastPollAt, at)
  assert.equal(saved.quota.remaining, 0)
  assert.match((await a.poll(180)).status[0], /held: 0\/5000/u)
  w.rows = [late]
  w.published = late
  await a.poll(3660)
  await b.poll(3720)
  assert.deepEqual(w.sent, [])
  assert.equal(saved.delivery.confirmed.generation, 2)
  assert.equal((await journal.read()).confirmed.generation, 2)
})

for (const outcome of ["uncertain", "accepted"]) {
  test(`dispatch journal: an ${outcome} POST stays held when an older backup replaces the claim directly`, async () => {
    const w = await fixture()
    const [a] = w.hosts
    await a.poll(0)
    const journal = a.client.dispatchJournalOf({})
    const baseline = await journal.read()
    w.rows = [late]
    w.published = late
    w.respond = () => {
      if (outcome === "uncertain") throw new Error("response lost")
      return { ok: true, status: 204 }
    }
    const result = await a.poll(60)
    assert.equal(result.errors.length, outcome === "uncertain" ? 1 : 0)
    const attempted = await journal.read()
    assert.equal(await journal.swap(attempted, baseline), true)
    await a.poll(120)
    await a.poll(600)
    assert.deepEqual(w.sent, [102])
    assert.equal(a.why().delivery.pending.generation, 2)
    assert.equal(a.why().delivery.status, "unknown")
    assert.equal(await journal.swap(baseline, attempted), true)
    w.confirmed = late
    await a.poll(660)
    assert.equal(a.why().delivery.status, "current")
  })
}

for (const route of ["shared", "local"]) {
  test(`dispatch journal: a concurrent first ${route} poll keeps its route when another poll sees a receipt`, async () => {
    const w = await fixture()
    const [a, b] = w.hosts
    await a.poll(0)
    const journal = b.client.dispatchJournalOf({})
    b.client.dispatchJournalOf = () => ({
      ...journal,
      observe: async () => {
        b.client.dispatchJournalOf = () => route === "local" ? false : null
        await b.poll(120)
        return { published: late, confirmed: late }
      },
      swap: async () => { throw new Error("receipt denied") },
    })
    assert.match((await b.poll(60)).errors[0].error, /receipt denied/u)
    assert.equal(b.state().lastPollAt, new Date(Date.UTC(2000, 0, 1) + 120000).toISOString())
    if (route === "shared") {
      assert.equal(b.why().delivery.published.generation, 2)
      assert.equal(b.why().delivery.confirmed.generation, 2)
    } else {
      assert.equal(b.why().delivery, undefined)
      assert.equal(b.state().seeded, true)
    }
    assert.deepEqual(w.sent, [])
  })
}

test("dispatch journal: an old backup installed during the POST cannot erase its local attempt", async () => {
  const w = await fixture()
  const [a] = w.hosts
  await a.poll(0)
  const journal = a.client.dispatchJournalOf({})
  const baseline = await journal.read()
  w.rows = [late]
  w.published = late
  let inFlight
  w.respond = async () => {
    inFlight = a.why().delivery
    assert.equal(await journal.swap(await journal.read(), baseline), true)
    return { ok: true, status: 204 }
  }
  assert.deepEqual((await a.poll(60)).errors, [])
  assert.equal(inFlight.pending.generation, 2)
  assert.equal(inFlight.status, "unknown")
  await a.poll(120)
  await a.poll(600)
  assert.deepEqual(w.sent, [102])
  assert.equal(a.why().delivery.pending.generation, 2)
})

// Both polls start from the same file. Pause the older one inside its first shared write, after its local checkpoint.
for (const order of ["checkpoint first", "poll first"]) {
  for (const scenario of [
    { name: "cold read failure, denied receipt", failedRead: true, denied: true },
    { name: "cold read failure, shared receipt", failedRead: true },
    { name: "warm stale read, denied receipt", warm: true, denied: true },
    { name: "warm stale read, ready request and equal quota timestamps", warm: true, ready: true, sameSample: true },
    { name: "changed route, failed read", changed: true, failedRead: true, denied: true },
    { name: "changed warm route, failed read", warm: true, changed: true, failedRead: true },
  ]) {
    test(`dispatch journal: ${order} — ${scenario.name} keeps the latest poll and only its route's evidence`, { timeout: 10000 }, async () => {
      const w = await fixture()
      const [a, b] = w.hosts
      await a.poll(0)
      if (scenario.warm) await b.poll(0)
      const journal = b.client.dispatchJournalOf({})
      const baseline = await journal.read()
      const clock = Date.UTC(2000, 0, 1)
      const quota = (second, remaining) => ({
        remaining, limit: 5000, at: new Date(clock + second * 1000).toISOString(), reset: clock / 1000 + 3600,
      })
      const observing = Promise.withResolvers(), observed = Promise.withResolvers()
      const reading = Promise.withResolvers(), read = Promise.withResolvers()
      const writing = Promise.withResolvers(), write = Promise.withResolvers()
      w.rows = [late]
      const older = b.poll(60, {
        ...b.client,
        quota: () => quota(scenario.sameSample ? 120 : 60, 4000),
        dispatchJournalOf: () => ({
          ...journal,
          observe: async () => {
            observing.resolve()
            await observed.promise
            return { published: late, confirmed: scenario.ready ? first : late }
          },
          swap: async (before, after) => {
            writing.resolve()
            await write.promise
            if (scenario.denied) throw new Error("receipt denied")
            return journal.swap(before, after)
          },
        }),
      })
      await observing.promise
      if (scenario.changed) w.changeTarget()
      const newer = b.poll(120, {
        ...b.client,
        quota: () => quota(120, 0),
        get: async route => {
          reading.resolve()
          await read.promise
          if (scenario.failedRead) throw new Error("runs unavailable")
          return b.client.get(route)
        },
      })
      await reading.promise
      if (order === "checkpoint first") {
        observed.resolve()
        await writing.promise
      }
      read.resolve()
      const recent = await newer
      observed.resolve()
      await writing.promise
      write.resolve()
      const earlier = await older
      assert.equal(recent.errors.length, scenario.failedRead ? 1 : 0)
      assert.equal(earlier.errors.length, scenario.denied ? 1 : 0)
      assert.deepEqual(w.sent, [])
      const saved = b.state()
      assert.equal(saved.lastPollAt, quota(120, 0).at)
      assert.equal(saved.lastPoll.at, saved.lastPollAt)
      assert.deepEqual(saved.quota, quota(120, 0))
      if (scenario.failedRead) assert.match(saved.lastError, /runs unavailable/u)
      assert.match((await b.poll(180)).status[0], /held: 0\/5000/u)
      assert.deepEqual(w.sent, [])
      if (scenario.changed) {
        assert.equal(saved.delivery, undefined)
        assert.notEqual(saved.deliveryCard, baseline.card)
        let actualCard
        await b.poll(3660, { ...b.client, dispatchJournalOf: ({ card }) => { actualCard = card; return null } })
        assert.equal(saved.deliveryCard, actualCard)
        return
      }
      assert.equal(saved.deliveryCard, baseline.card)
      assert.equal(saved.delivery.published.generation, 2)
      assert.equal(saved.delivery.confirmed.generation, scenario.ready ? 1 : 2)
      w.published = late
      await b.poll(3660)
      await b.poll(3720)
      assert.deepEqual(w.sent, scenario.ready ? [102] : [])
      if (!scenario.ready) assert.equal((await journal.read()).confirmed.generation, 2)
    })
  }
}
