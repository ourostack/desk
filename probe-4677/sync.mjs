import assert from 'node:assert/strict'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync } from 'node:child_process'
import { runPushWorker, readSyncStatus, syncStatusPath, updateSyncStatus } from './plugins/desk/mcp/src/runtime/sync-worker.js'
import { recordToolCommit } from './plugins/desk/mcp/src/util/tool-commits.js'

const [job, mode, order, variant, cycle] = process.argv.slice(2)
const pr = mode === 'crew-pr'
const env = process.env
const here = process.cwd()
const group = env.FIXTURE || fs.mkdtempSync(`${env.TMPDIR}/sync-`)
const root = `${group}/desk`, origin = `${group}/origin.git`, peer = `${group}/peer`
const folder = mode === 'direct' ? 'sample/item' : 'desks/alice/sample/item'
const a = `${folder}/one.html`, b = `${folder}/two.html`, note = `${folder}/unblocked.md`
const read = file => fs.readFileSync(file, 'utf8').trim()
function put(file, text, mode = 0o600) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, text, { mode })
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000, ...opts })
function git(dir, ...args) {
  const r = run('git', ['-C', dir, ...args])
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}
function save(dir, msg, files) {
  for (const [name, value] of Object.entries(files)) {
    if (value === null) git(dir, 'rm', '-q', '--', name)
    else put(join(dir, name), value + '\n')
  }
  const added = Object.keys(files).filter(file => files[file] !== null)
  if (added.length) git(dir, 'add', '--', ...added)
  git(dir, 'commit', '-qm', msg)
  const sha = git(dir, 'rev-parse', 'HEAD')
  if (dir === root) recordToolCommit(root, env, sha)
  return sha
}
const tip = () => git(origin, 'rev-parse', 'main')
const remote = file => git(origin, 'ls-tree', 'main', '--', file) ? git(origin, 'show', `main:${file}`) : 'absent'
const status = () => readSyncStatus({ root, env })
const blocked = () => status()?.quarantine?.withheld_commits?.length ?? 0
const guard = (...files) => put(`${group}/deny`, files.join('\n') + '\n')
const label = `${mode} ${order} ${variant} #${cycle}`
function setup() {
  git(group, 'init', '-q', '--bare', 'origin.git')
  git(group, 'init', '-q', 'desk')
  const seed = { 'intro.md': 'start' }
  if (mode !== 'direct') seed['_meta/crew.json'] = '{}'
  if (pr) seed['.desk/publication.json'] = JSON.stringify({ schema_version: 1, mode: 'pull-request', required_checks: ['workspace-policy'] })
  save(root, 'initial', seed)
  git(root, 'remote', 'add', 'origin', origin)
  git(root, 'push', '-qu', 'origin', 'main')
  git(root, 'remote', 'set-head', 'origin', 'main')
  git(group, 'clone', '-q', origin, 'peer')
  env.FIXTURE = group
  if (pr) {
    put(`${group}/bin/gh`, `#!/bin/sh\nexec "${process.execPath}" "${here}/relay.mjs" "$@"\n`, 0o700)
    const real = run('/bin/sh', ['-c', 'command -v git']).stdout.trim()
    put(`${group}/bin/git`, `#!/bin/sh
case " $* " in *" get-url "*) echo https://github.com/example/widget.git; exit 0;; esac
exec "${real}" "$@"
`, 0o700)
    env.PATH = `${group}/bin:${env.PATH}`
  }
  put(`${root}/.git/hooks/pre-push`, `#!/bin/sh
while read src oid dst base; do
  while read file; do
    if [ -n "$file" ] && git cat-file -e "$oid:$file" 2>/dev/null; then
      echo 'cit.context-guard.tree/1' >&2
      echo "publication-guard: admission: $dst: context admission refused" >&2
      echo "::error::$file: disallowed HTML artifact in context repository" >&2
      exit 1
    fi
  done < "$FIXTURE/deny"
done
`, 0o700)
}
const node = (task, ...args) => run(process.execPath, [import.meta.filename, task, ...args], { timeout: 65000 })
function work(task) {
  const r = node(task, mode, order, variant, cycle)
  if (r.stderr) process.stderr.write(r.stderr)
  if (r.stdout) process.stdout.write(r.stdout)
  if (task === 'older') assert.equal(r.signal, 'SIGKILL')
  else assert.equal(r.status, 0)
}
async function worker() {
  const statusFile = syncStatusPath({ root, env })
  let advancing = false, pushed = false
  const first = job === 'older' ? git(root, 'rev-parse', 'HEAD') : null
  function cut(when) {
    fs.writeSync(1, `older stopped=${when} remote=${remote(a)} waiting=${blocked()}\n`)
    process.kill(process.pid, 'SIGKILL')
  }
  if (job === 'older' && order !== 'before') {
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (pushed && to === statusFile) {
        const current = JSON.parse(read(to))
        // A partial release can record the new remote tip without marking the save delivered.
        if (current.delivered?.includes(first) || (variant === 'partial' && current.quarantine?.remote_tip === tip())) cut('after-record')
      }
    }
    syncBuiltinESMExports()
  }
  const spawnGit = (cmd, args, opts) => {
    const push = cmd === 'git' && args.includes('push')
    if (job === 'older' && args.includes('fetch') && !advancing) {
      advancing = true
      guard(a, b)
      const newer = save(root, 'newer', { [a]: 'v2', ...(variant === 'partial' ? { [b]: null } : {}) })
      save(root, 'surrounding save', { [note]: 'newer side' })
      work('newer')
      const newerRecord = status()
      assert.ok(newerRecord.quarantine?.withheld_commits?.includes(newer))
      if (order === 'last') {
        delete newerRecord.pending_isolations
        put(`${group}/checkpoint`, JSON.stringify(newerRecord))
      }
      assert.equal(remote(a), 'absent')
      assert.equal(remote(note), 'newer side')
      guard(b)
    }
    const answer = spawnSync(cmd, args, opts)
    if (job === 'older' && (pr ? cmd === 'gh' && args.includes('PUT') : push && answer.status === 0)) {
      pushed = true
      if (order === 'before') cut('before-record')
    }
    return answer
  }
  const result = await runPushWorker({
    root, env, debounceMs: 0, retryDelaysMs: [], spawnGit,
    clock: { sleep: async () => {} }, fileProblem() {}
  })
  console.log(`${job} result=${result.result} reason=${result.reason ?? '-'} unpushed=${result.unpushed ?? '-'} checkpoint=${blocked()} remote=${remote(a)}`)
  if (result.reason === 'publication_unverified') console.log('review:', status().error?.split('\n')[0].replaceAll(group, '<fixture>').replaceAll(here, '<install>').slice(0, 180))
  if (job === 'older') throw new Error('did not reach interruption')
}
function cliRun(...args) {
  const cli = run(process.execPath, ['plugins/desk/mcp/scripts/sync-push.js', '--root', root, ...args])
  const text = (cli.stdout + cli.stderr).replaceAll(group, '<fixture>').replaceAll(here, '<install>').trim()
  console.log(`sync-push.js exit=${cli.status}: ${text}`)
  assert.equal(cli.signal, null)
  return { code: cli.status, text }
}
function count(reblocked = false) {
  const { code, text } = cliRun('--debounce-ms', '0')
  assert.equal(code, 1)
  assert.equal(remote(a), 'v1')
  assert.equal(remote(b), 'absent')
  if (!reblocked) {
    assert.match(text, /two\.html/)
    assert.equal(read(join(root, b)), 'withheld')
  }
  console.log(`count ${label} checkpoint=${blocked()} sent=${remote(a)} second=${remote(b)} remaining=${text.match(/(\d+) local commit/)?.[1] ?? 'not-printed'}`)
}
function compare() {
  console.log(`case ${label}`)
  setup()
  guard(a, b)
  if (variant === 'partial' && order !== 'count') save(root, 'second held file', { [b]: 'withheld' })
  const first = save(root, 'first', { [a]: 'v1', [note]: 'sent around' })
  work('initial')
  assert.equal(remote(a), 'absent')
  assert.equal(remote(note), 'sent around')
  assert.ok(status().quarantine.withheld_commits.includes(first))
  if (order === 'count') {
    guard(b)
    save(root, 'second', { [b]: 'withheld', [`${folder}/side.md`]: 'sent too' })
    count()
    assert.equal(remote(`${folder}/side.md`), 'sent too')
    return
  }
  work('older')
  assert.equal(remote(a), 'v1')
  if (order === 'last') {
    // Replay the peer's actual status write last, without replacing publication receipts.
    updateSyncStatus(root, env, JSON.parse(read(`${group}/checkpoint`)))
    console.log(`peer checkpoint replayed last: waiting=${blocked()}`)
  }
  assert.equal(read(join(root, a)), 'v2')
  assert.equal(remote(note), 'newer side')
  const sent = tip()
  const unrelated = ['other', 'reblocked'].includes(variant)
  if (['edit', 'delete'].includes(variant) || unrelated) {
    git(peer, 'pull', '-q', '--ff-only')
    save(peer, 'peer', unrelated ? { 'other.md': 'keep' } : { [a]: variant === 'edit' ? 'peer' : null })
    git(peer, 'push', '-q')
  }
  const upstream = tip()
  if (variant === 'reblocked') {
    guard(a)
    count(true)
    assert.equal(tip(), upstream)
    guard()
    work('cached')
    console.log('manual retry: node plugins/desk/mcp/scripts/sync-push.js --root <fixture>/desk')
    cliRun()
  } else work('resume')
  const after = tip()
  work('again')
  const history = git(origin, 'rev-list', '--first-parent', '--reverse', `${sent}..main`, '--', a).split('\n').filter(Boolean)
  const v2 = history.filter(sha => git(origin, 'ls-tree', sha, '--', a) && git(origin, 'show', `${sha}:${a}`) === 'v2')
  console.log(`observed ${label} remote=${remote(a)} v2=${v2.length} retryQuiet=${after === tip()} reason=${status().reason ?? '-'} local=${read(join(root,a))} commits=${git(origin, 'rev-list', '--count', `${upstream}..main`)} squashes=${pr ? JSON.parse(read(`${group}/pulls.json`)).filter(p => p.state === 'MERGED').length : 0}`)
  assert.equal(read(join(root,a)), 'v2')
  assert.equal(remote(note), 'newer side')
  if (unrelated) assert.equal(remote('other.md'), 'keep')
  if (variant === 'partial') assert.equal(remote(b), 'absent')
}
if (job === 'single') compare()
else if (job === 'matrix' || job === 'reblocked') {
  for (const when of job === 'matrix' ? ['count', 'before', 'after', 'last'] : ['before', 'after']) {
    const variants = when === 'count' ? ['partial'] : ['resume', 'other', 'edit', 'delete']
    if (mode === 'crew' && when !== 'count') variants.push('partial')
    for (const what of job === 'matrix' ? variants : ['reblocked']) {
      for (let i = 1; i <= 3; i++) {
        const result = node('single', mode, when, what, String(i))
        process.stdout.write(result.stdout)
        assert.equal(result.status, 0, result.stderr)
      }
    }
  }
} else await worker()
