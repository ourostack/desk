import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { pathToFileURL } from "node:url"
import { cases, comparisonCases, world } from "./cases.mjs"

const fullHash = "effbe99a99dceffb28952f035c922a3aeb889d5383a3271af3ce261787614cd1"
const longHash = "a91ae6b6dce109adde519da2c1ce582f2bec0c4f7cff78bd6ceaffc37ca50e1f"
const digest = s => createHash("sha256").update(s).digest("hex")
const { repo, claimAs, account, updated } = world

export async function renderCase([id, ...items], { pollDrain, wakeMessage }) {
  const alone = comparisonCases.has(id) || id === "ready-alone"
  const claims = items.map(({ report, facts }, i) => {
    const number = i + 7
    const body = `${report}\n<!-- ouro-claim: ${claimAs} -->\n<!-- ouro-drain-status -->`
    const claim = { id: 10 * number + 1, user: { login: account }, body, created_at: updated, updated_at: updated }
    return { number, replies: [claim], facts }
  })
  const issues = claims.map(({ number }) => ({ number, title: `Fix ${number}`, body: "", updated_at: updated, comments: 1 }))
  const states = {}
  async function poll(rows, at) {
    const api = {
      login: account, openIssues: async () => rows,
      comments: async (_, n) => claims.find(c => c.number === n)?.replies ?? [],
      issueEvents: async () => [], timeline: async () => [],
      claimChecks: async (_, candidates) => new Map(candidates.map(row => [row.number, false])),
    }
    await pollDrain(world, states, { connect: async () => api, now: Date.parse(at) })
    assert.equal(states[repo].lastError, undefined, id)
    return states[repo].pending
  }
  // A ready handoff is its own trigger. Otherwise a reply on a claim can bring it back without ordinary news.
  if (!alone) {
    assert.deepEqual(await poll([], updated), [], id)
    issues.push({ number: 99, title: "Fix toolbar", body: "", updated_at: world.now, comments: 0 })
  } else if (!items.some(item => item.kind === "ready")) {
    assert.deepEqual(await poll(issues, updated), [], id)
    claims[0].replies.push({ id: 72, user: { login: "reader" }, body: "Any update?", created_at: world.now, updated_at: world.now })
    Object.assign(issues[0], { comments: 2, updated_at: world.now })
  }
  const events = await poll(issues, world.now)
  assert.ok(events.every(event => !event.waitForRead), id)
  assert.deepEqual(events.map(event => event.number).sort((a, b) => a - b), issues.map(issue => issue.number), id)
  const message = wakeMessage(repo, events, claimAs)
  // Everything after the carry text is shared by both messages, so a change there is no change to either.
  const prefix = `New or changed issues in ${repo}:`
  const shared = wakeMessage(repo, events.filter(event => !event.carryOn), claimAs).slice(prefix.length)
  assert.ok(message.endsWith(shared), id)
  const start = message.search(/If (?:a newer claim|the worker has)/u)
  const carry = items.length ? message.slice(start, message.length - shared.length).trim() : ""
  return { world: alone ? { ...world, incoming: null } : world, claims, events, message, carry }
}

// Run this same file from either checkout; only the current checkout's runtime is imported.
if (import.meta.main) {
  const [arm = "--historical", ...extra] = process.argv.slice(2)
  assert.ok(!extra.length && ["--historical", "--long", "--candidate"].includes(arm), "Choose one carry renderer")
  const runtime = await import(pathToFileURL(`${process.cwd()}/plugins/desk/mcp/src/runtime/drains.js`))
  const results = []
  for (const row of cases) {
    const [id] = row
    const input = await renderCase(row, runtime)
    if (comparisonCases.has(id) && arm !== "--candidate") {
      assert.equal(digest(input.carry), arm === "--historical" ? fullHash : longHash, id)
    }
    results.push({ id, input, sha256: digest(JSON.stringify(input)) })
  }
  console.log(JSON.stringify(results, null, 2))
}
