import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { task_create, task_update, task_archive } from './plugins/desk/mcp/src/tools/task.js'

const id = { track: 'demo', slug: 'sample' }
const input = { ...id, evidence: { kind: 'pr', ref: 'https://github.com/example/widget/pull/1' } }
const old = 'demo/sample', dest = 'demo/_archive/sample'
const card = `${dest}/task.md`, log = `${dest}/log.md`
const read = file => readFileSync(file, 'utf8')
const redact = s => s.replaceAll(process.cwd(), '<install>').replace(/card-[A-Za-z0-9]+/g, 'card-<id>')

async function walk(mode, cycle) {
  const root = mkdtempSync(`${process.env.TMPDIR}/card-`)
  const desk = { deskRoot: root, schedulePush() {} }
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10000 })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trimEnd()
  }
  git('init', '-q')
  await task_create({ ...desk, input: { ...id, title: 'Check the work', status: 'processing' } })
  writeFileSync(`${root}/${old}/log.md`, '# Log: demo/sample\n\n## 2026-01-01 00:00\n\nfirst line\n')
  git('add', old)
  git('commit', '-qm', 'log baseline')
  const base = git('rev-parse', 'HEAD')
  assert.match(git('show', `HEAD:${old}/task.md`), /^status: processing$/m)
  writeFileSync(`${root}/elsewhere`, 'staged\n')
  git('add', 'elsewhere')
  appendFileSync(`${root}/elsewhere`, 'unstaged\n')
  const update = await task_update({ ...desk, input: { ...id, log: 'latest entry' } })
  assert.equal(update.status, 'logged')
  assert.equal(update.commit, 'queued')
  assert.equal(git('rev-parse', 'HEAD'), base)
  const captured = read(`${root}/${old}/log.md`)
  let before, winner, attempts = 0, peer, peerIndex, peerHead, stopped = false
  const foreign = mode.includes('source') ? `${old}/task.md` : card
  const outside = mode.includes('-edit')
  const late = mode.startsWith('late-')
  function writePeer() {
    if (foreign !== card) {
      mkdirSync(`${root}/${old}`, { recursive: true })
      writeFileSync(`${root}/${foreign}`, git('show', `HEAD:${foreign}`))
    }
    appendFileSync(`${root}/${foreign}`, '\nPeer change\n')
    if (mode.includes('committed')) {
      git('add', '--', foreign)
      git('commit', '-qm', 'peer edit', '--', foreign)
    }
    peer = read(`${root}/${foreign}`)
    peerIndex = git('ls-files', '-s')
    peerHead = git('rev-parse', 'HEAD')
  }
  function spawnGit(cmd, args, opts) {
    if (winner && (mode === 'stopped' || late) && args[2] === 'hook' && args.at(-1) === 'pre-commit') {
      stopped = true
      return { status: 1, stdout: '', stderr: 'fixture: stopped retry' }
    }
    if (existsSync(`${root}/${card}`) && args[2] === 'update-ref' && args.includes('-m')) {
      attempts++
      if (!winner) {
        // The operation may flush the queued entry at its original path before the move.
        // Commit just the matching archived bytes at the instant the archive tries to land.
        before = git('rev-parse', 'HEAD')
        git('commit', '-qm', 'save archived log only', '--', log)
        winner = git('rev-parse', 'HEAD')
        if (outside && !late) writePeer()
      }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await task_archive({ ...desk, input, spawnGit })
  assert.ok(winner, JSON.stringify(result))
  assert.equal(git('diff', '--name-only', before, winner), log)
  assert.equal(git('show', `${winner}:${log}`), captured.trimEnd())
  assert.match(git('show', `${winner}:${old}/task.md`), /^status: processing$/m)
  assert.equal(git('ls-tree', winner, card), '')
  assert.match(captured, /latest entry/)
  if (late) writePeer()
  if (outside) {
    assert.equal(result.status, 'archive_pending')
    assert.equal(git('rev-parse', 'HEAD'), peerHead)
    assert.equal(git('ls-files', '-s'), peerIndex)
    assert.equal(read(`${root}/${foreign}`), peer)
  }
  console.log(`archive ${mode} cycle=${cycle} update=${update.status}/${update.commit} winner=log-only attempts=${attempts} stopped=${stopped} reply=${result.status}`)
  let final = result.status
  if (result.status === 'archive_pending') {
    const steps = result.route_around.steps
    if (cycle === 1) console.log(redact(result.commit?.reason ?? result.next), steps.map(s => s.tool ?? (Array.isArray(s.argv?.[0]) ? 'multiple' : s.argv?.[1]?.split('/').at(-1))))
    const checks = Array.isArray(steps[0].argv?.[0]) ? steps[0].argv : [steps[0].argv]
    let ready = true
    for (const check of checks) {
      const diff = check[0] === 'git' && check.includes('diff')
      assert.ok(diff || (check[1].endsWith('/finish-commit.js') && !check.includes('--commit')))
      const r = spawnSync(diff ? 'git' : process.execPath, check.slice(1), { encoding: 'utf8', timeout: 15000 })
      assert.equal(r.signal, null)
      ready &&= r.status === (checks.length > 1 ? 0 : 3)
      const label = diff ? 'git diff' : check.includes('--check-archive') ? 'finish-commit --check-archive' : 'finish-commit read'
      console.log(`${label} exit=${r.status} ${redact((r.stdout + r.stderr).trim().split('\n')[0]).slice(0, 200)}`.trimEnd())
      if (!ready) break
    }
    const advised = steps.find(s => s.tool === 'task_archive')
    if (advised && ready) {
      try {
        const retry = await task_archive({ ...desk, input: advised.arguments })
        final = retry.status
        console.log(`task_archive retry: ${final} ${redact(retry.publication?.reason ?? '')}`.trimEnd())
      } catch (error) {
        if (!outside || !error.code?.startsWith('task_archive')) throw error
        console.log('task_archive refused:', error.code)
      }
    } else if (ready && steps[1]?.argv?.includes('--commit')) {
      const finish = steps[1].argv
      assert.ok(finish[1].endsWith('/finish-commit.js'))
      const r = spawnSync(process.execPath, finish.slice(1), { encoding: 'utf8', timeout: 15000 })
      assert.equal(r.signal, null)
      console.log(`finish-commit --commit exit=${r.status}`, redact((r.stdout + r.stderr).trim().split('\n')[0]).slice(0, 200))
      if (r.status === 0) final = 'hand-committed'
    }
  }
  const head = git('rev-parse', 'HEAD')
  const sourceGone = !git('ls-tree', 'HEAD', old)
  assert.equal(git('show', ':elsewhere'), 'staged')
  assert.equal(read(`${root}/elsewhere`), 'staged\nunstaged\n')
  assert.equal(git('ls-tree', 'HEAD', 'elsewhere'), '')
  if (outside) {
    assert.equal(read(`${root}/${foreign}`), peer)
    console.log(`peer edit on disk unchanged; after recovery HEADsame=${head === peerHead} indexSame=${git('ls-files', '-s') === peerIndex}`)
    if (mode.includes('committed')) assert.equal(git('show', `HEAD:${foreign}`), peer.trimEnd())
  }
  if (sourceGone && !outside) {
    assert.equal(final, 'archived')
    assert.equal(git('rev-list', '--count', `${winner}..HEAD`), '1')
    assert.match(git('show', `HEAD:${card}`), /^status: done$/m)
    assert.equal(git('show', `HEAD:${log}`), captured.trimEnd())
    assert.equal(existsSync(`${root}/${old}`), false)
    assert.equal((await task_archive({ ...desk, input })).status, 'already_archived')
    assert.equal(git('rev-parse', 'HEAD'), head)
  }
  console.log(`final=${final} sourceGone=${sourceGone} commitsAfterLog=${git('rev-list','--count',`${winner}..HEAD`)} unrelated=staged+unstaged-preserved`)
}
for (const mode of ['normal', 'stopped', 'committed-source-edit', 'committed-destination-edit', 'local-source-edit', 'local-destination-edit',
  'late-committed-source-edit', 'late-committed-destination-edit', 'late-local-source-edit', 'late-local-destination-edit']) {
  for (let cycle = 1; cycle <= 3; cycle++) await walk(mode, cycle)
}
