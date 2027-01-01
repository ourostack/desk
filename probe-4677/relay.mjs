// Local stand-in for PR metadata and checks. The merge is a real squash in a second clone.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'

const dir = process.env.FIXTURE
const file = `${dir}/pulls.json`
const git = (...args) => execFileSync('git', ['-C', `${dir}/peer`, ...args], { encoding: 'utf8' }).trim()
const rows = existsSync(file) ? JSON.parse(readFileSync(file)) : []
const save = () => writeFileSync(file, JSON.stringify(rows))
const args = process.argv.slice(2)
const [group, verb, ref] = args
const branch = args[args.indexOf('--head') + 1]
const repo = 'https://github.com/example/widget'
const base = () => git('ls-remote', 'origin', 'refs/heads/main').split('\t')[0]
const json = x => console.log(JSON.stringify(x))
const current = row => ({ ...row, baseRefOid: base() })
if (group === 'pr' && verb === 'list') json(rows.filter(row => row.branch === branch).map(current))
else if (group === 'pr' && verb === 'create') {
  const number = rows.length + 1
  const headRefOid = git('ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0]
  assert.match(headRefOid, /^[a-f0-9]{40}$/)
  const url = `${repo}/pull/${number}`
  rows.push({ branch, number, headRefOid, url, state: 'OPEN', isDraft: false, baseRefName: 'main', mergeable: 'MERGEABLE' })
  save()
  console.log(url)
} else if (group === 'pr' && verb === 'view') json(current(rows.find(row => [String(row.number), row.url].includes(ref))))
else if (args.includes('PUT')) {
  const head = args.find(arg => arg.startsWith('sha=')).slice(4)
  const row = rows.find(r => r.headRefOid === head)
  assert.ok(row)
  git('pull', '-q', '--ff-only')
  git('fetch', '-q', 'origin', row.branch)
  assert.equal(git('rev-parse', 'FETCH_HEAD'), head)
  git('merge', '--squash', 'FETCH_HEAD')
  git('commit', '-qm', `Squash ${row.number}`)
  const sha = git('rev-parse', 'HEAD')
  assert.notEqual(sha, head)
  git('push', '-q', 'origin', 'main')
  row.state = 'MERGED'
  row.mergeCommit = { oid: sha }
  save()
  // A label-triggered relay beat the client's merge request. Re-read the merged PR.
  console.error('Already squash-merged by relay')
  process.exitCode = 1
} else if (args.some(a => a.includes('/check-runs?'))) json([{ check_runs: [{ id: 1, name: 'workspace-policy', status: 'completed', conclusion: 'success' }] }])
else if (args.some(a => a.includes('/status?'))) json([{ statuses: [] }])
else if (args.some(a => a.includes('/rules/branches/'))) json([[]])
else if (args.some(a => a.endsWith('/branches/main'))) json({ protected: false })
else if (args.some(a => a.endsWith('/labels'))) json([{ name: 'merge-when-green' }])
else if (group === 'label' || args.includes('DELETE')) json({})
else throw new Error(`Unhandled local operation: ${group} ${verb}`)
