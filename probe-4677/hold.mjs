import { mkdtempSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ackWake, connectGithub, pollDrains, readDrainStates } from './plugins/desk/mcp/src/runtime/drains.js'

const start = Date.parse('2026-12-21T11:00:00Z')
const at = minute => new Date(start + minute * 60000).toISOString()
const issue = (number, body) => ({
  number, body, title: `Synthetic ${number}`, state: 'open', comments: 0,
  labels: [], assignees: [], updated_at: at(number === 6 ? -2 : 1), created_at: at(-5)
})
const oid = n => String(n).repeat(40)
const post = (n, text, key) => ({
  oid: oid(n), message: `${text}\n\n<!-- ouro-${key}: peer -->`,
  author: { name: 'Peer', user: { login: 'maintainer' } }, committedDate: at(n)
})
async function walk(mode, cycle) {
  const dir = mkdtempSync(`${process.env.TMPDIR}/poll-`)
  const paths = { state: `${dir}/state.json`, config: `${dir}/config.json` }
  const drain = { repo: 'example/widgets', session: randomUUID(), account: 'maintainer' }
  writeFileSync(paths.config, JSON.stringify({ drains: [drain], endedHolds: ['h7:publish'] }))
  const issues = [issue(6, 'seed')]
  const commits = []
  const events = []
  const calls = []
  const claims = await connectGithub('maintainer', {
    login: 'maintainer', spawn: () => ({ status: 0, stdout: 'synthetic' }),
    fetchImpl: async url => {
      if (url.includes('/git/matching-refs/')) {
        calls.push('refs')
        return Response.json(commits.length ? [{ ref: 'refs/ouro-claims/7', object: { sha: commits.at(-1).oid } }] : [])
      }
      assert.ok(url.endsWith('/graphql'))
      calls.push('history')
      return Response.json({ data: { repository: {
        i6: null, i8: null,
        i7: commits.length ? { history: { pageInfo: { hasNextPage: false }, nodes: commits.toReversed() } } : null
      } } })
    }
  })
  const none = async () => []
  const api = {
    login: 'maintainer', openIssues: async () => issues, comments: none, issueEvents: none,
    timeline: none, claimRefs: claims.claimRefs, keptClaims: claims.keptClaims,
    claimChecks: async (_, list) => new Map(list.map(i => [i.number, false])),
    get: async route => ({ body: issues.find(i => route.endsWith(`/${i.number}`)) })
  }
  for (const minute of [0, 1, 2, 3, 4, 5, 10, 11]) {
    calls.length = 0
    if (minute === 1) {
      api.changedIssues = async (_, since) => {
        calls.push('issues')
        return { issues: issues.filter(i => i.updated_at >= since) }
      }
      issues.push(issue(7, 'Look again by: 2026-12-21T11:10Z\nHold: h7:publish\nLook again by: 2026-12-22T11:10Z\nHold: h8:build'), issue(8, 'unrelated'))
      if (mode !== 'none') commits.push(post(1, 'Claimed by peer: building this now.', 'claim'))
    }
    if (minute === 3 && mode !== 'none') commits.push(post(3, 'Released by peer.', 'claim-release'))
    api.keptClaims = minute < 3 && mode === 'deferred'
      ? async () => { calls.push('unread'); return new Map() }
      : claims.keptClaims
    const now = start + minute * 60000
    const out = await pollDrains({ paths, connect: async () => api, now, ackCommand: ['node', 'drains.js'] })
    for (const error of out.errors) assert.equal(error.code, 'drains_claims_unread')
    for (const wake of out.wakes) {
      for (const event of wake.events) {
        events.push({ minute, issue: event.number, why: event.why, ended: event.endedHolds ?? [] })
        if (event.endedHolds?.length) assert.match(wake.message, /hold ended: h7:publish/i)
      }
      ackWake({ paths, repo: drain.repo, wake: wake.id, now })
    }
    const state = readDrainStates(paths.state)[drain.repo]
    if (minute === 1 || (cycle === 1 && minute > 0)) {
      console.log(`cycle ${cycle} ${mode} +${minute}m ${calls.join('>')} pending=${state.pending.length}`,
        JSON.stringify(state.seen[7]?.lookAgain?.holds), JSON.stringify(events.filter(e => e.minute === minute)))
    }
    if (minute) assert.equal(state.seen[7].lookAgain.holds[1].offered, undefined)
  }
  const ended = events.filter(e => e.ended.includes('h7:publish'))
  const unrelated = events.filter(e => e.issue === 8)
  console.log(`hold ${mode} cycle=${cycle} ended_at_minutes=${JSON.stringify(ended.map(e => e.minute))} unrelated=${unrelated.length} reminder=${events.filter(e => e.why === 'look-again time passed').length}`)
  assert.deepEqual(unrelated.map(e => e.minute), [1])
  if (mode === 'none') assert.deepEqual(ended.map(e => e.minute), [1])
  if (mode === 'deferred') assert.ok(!events.some(e => e.minute < 3 && e.issue === 7))
}
for (const mode of ['deferred', 'readable', 'none']) for (let i = 1; i <= 3; i++) await walk(mode, i)
