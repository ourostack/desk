import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { pathToFileURL } from "node:url"
import { cases, world } from "./cases.mjs"

const runtime = pathToFileURL(`${process.cwd()}/plugins/desk/mcp/src/runtime/`)
const { readClaim, includeClaims, DRAIN_STATUS_MARKER } = await import(new URL("issue-claims.js", runtime))
const { wakeMessage } = await import(new URL("drains.js", runtime))
const fullHash = "effbe99a99dceffb28952f035c922a3aeb889d5383a3271af3ce261787614cd1"
const digest = s => createHash("sha256").update(s).digest("hex")
const { repo, claimAs, account, updated: updatedAt } = world
const news = { number: 99, title: "Fix toolbar", why: "new issue", seenAt: world.now }
const ordinary = wakeMessage(repo, [news], claimAs)
const labels = { plain: "check the handoff", ready: "review the handoff", accepted: "accepted, needs a pull request", waiting: "blocked or waiting, with no time to look again" }
const api = { claimChecks: async (_, claims) => new Map(claims.map(c => [c.number, false])) }
const results = []
const ids = new Set()
for (const [id, ...items] of cases) {
  assert.ok(!ids.has(id), id)
  ids.add(id)
  const alone = id === "ready-alone"
  const state = { seen: alone ? {} : { [news.number]: { updatedAt: world.now } }, pending: alone ? [] : [news], history: [] }
  const claims = items.map(({ report, facts, kind, must, forbid }, i) => {
    const number = i + 7
    const body = `${report}\n<!-- ouro-claim: ${claimAs} -->\n${DRAIN_STATUS_MARKER}`
    const reply = { id: 10 * number + 1, user: { login: account }, body, updated_at: updatedAt }
    const { claim } = readClaim(world, { updated_at: updatedAt }, [reply], {})
    assert.ok(claim, id)
    assert.equal(claim.waiting ? "waiting" : claim.accepted ? "accepted" : claim.handoff ? "ready" : "plain", kind, id)
    if (kind === "waiting") assert.ok(!claim.accepted && !claim.handoff)
    assert.ok(must.length && !must.some(action => forbid.includes(action)), id)
    state.seen[number] = { claim, updatedAt }
    return { number, reply, facts }
  })
  const deferred = []
  await includeClaims(api, world, state, new Map(), deferred, Date.parse(world.now))
  assert.deepEqual(deferred, [])
  assert.equal(state.pending.length, items.length + Number(!alone))
  const message = wakeMessage(repo, state.pending, claimAs)
  if (!items.length) {
    assert.equal(message, ordinary)
    assert.doesNotMatch(message, /Carry on first:|your brief/)
  } else {
    for (const [i, { kind }] of items.entries()) assert.ok(message.includes(`#${i + 7} (${labels[kind]};`), id)
    const prefix = `New or changed issues in ${repo}: `
    const suffix = alone ? "" : ` ${ordinary.slice(prefix.length)}`
    assert.ok(message.endsWith(suffix), id)
    const start = message.indexOf("If a newer claim")
    assert.ok(start > 0, id)
    const guidance = message.slice(start, message.length - suffix.length)
    assert.equal(digest(guidance), fullHash, id)
    assert.match(guidance, /Correcting the brief never overrides a hold, an explicit stop or a refusal from a tool, host or permission check/)
    assert.match(guidance, /A refusal from a tool, sandbox or permission check still stands: do not work around it/)
  }
  const input = { world: alone ? { ...world, incoming: null } : world, claims, events: state.pending, message }
  results.push({ id, input, sha256: digest(JSON.stringify(input)) })
}
assert.deepEqual(new Set(cases.filter(c => c.length === 2).map(c => c[1].kind)), new Set(Object.keys(labels)))
console.log(JSON.stringify(results, null, 2))
