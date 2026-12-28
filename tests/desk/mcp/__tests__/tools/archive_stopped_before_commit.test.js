// An archive that stops after it moved the folder, on its first run or on a retry, and what the next run may finish.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { STORE, json, scratch } from "../factory/_session_helpers.js"
import { setConsent } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof", trackCard = "t/track.md"
const cancelled = {input:{track:"t",slug:"mode-proof",outcome:"cancelled"}}
const rows = (state,peer,folder = "mode-proof") =>
  `| Slug | State | Doing doc |\n|---|---|---|\n| \`mode-proof\` | ${state} | [card](${folder}/task.md) |\n| \`peer\` | ${peer} | [card](peer/task.md) |\n`

async function unfinishedTask(change = text => text) {
  const f = await taskWithLog(), card = path.join(f.source,"task.md")
  await fs.writeFile(card,change((await fs.readFile(card,"utf8")).replace(/^status: done$/mu,"status: processing")))
  await fs.writeFile(path.join(f.root,trackCard),rows("processing","processing"))
  await fs.writeFile(path.join(f.root,"plan.md"),"[Proof](t/mode-proof/task.md)\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","unfinished task")
  return f
}
// Another session updates its own row just after the archive wrote the task's card.
async function stoppedByPeerRow(f) {
  const track = path.join(f.root,trackCard)
  let edited = false
  const search = {noteChange(file) {
    if (edited || file !== `${destination}/task.md`) return
    edited = true
    writeFileSync(track,rows("processing","validating"))
  }}
  await assert.rejects(retry(f,{...cancelled,search}),{code:"task_archive_the_track_changed_after_preflight"})
  assert.match(readFileSync(path.join(f.destination,"task.md"),"utf8"),/^status: cancelled$/mu)
  assert.equal(git(f.root,"ls-tree","--name-only","HEAD","--",source),source,"the move is not committed yet")
  return f
}
const assertMoved = f => {
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.equal(git(f.root,"show",`HEAD:${destination}/task.md`),readFileSync(path.join(f.destination,"task.md"),"utf8").trimEnd())
}

for (const saved of ["on disk","staged"])
test(`#4056: a retry finishes an archive another writer's track row stopped, and leaves that row ${saved}`,async () => {
  const f = await stoppedByPeerRow(await unfinishedTask())
  if (saved === "staged") git(f.root,"add","--",trackCard)
  const status = git(f.root,"status","--porcelain","--",trackCard)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"show","HEAD:plan.md"),"[Proof](t/_archive/mode-proof/task.md)")
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),[trackCard])
  assert.equal(git(f.root,"show",`HEAD:${trackCard}`),rows("processing","processing").trimEnd())
  assert.equal(readFileSync(path.join(f.root,trackCard),"utf8"),rows("processing","validating"))
  assert.equal(git(f.root,"status","--porcelain"),status)
})

test("#4056: once the other writer has committed their row, the retry updates the task's own row and nothing else",async () => {
  const f = await stoppedByPeerRow(await unfinishedTask())
  git(f.root,"commit","-qm","peer row","--",trackCard)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"show",`HEAD:${trackCard}`),rows("cancelled","validating","_archive/mode-proof").trimEnd())
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4056: a retry never adopts another writer's edit to the card of an archive that stopped before its commit",async () => {
  const f = await stoppedByPeerRow(await unfinishedTask())
  const card = path.join(f.destination,"task.md")
  appendFileSync(card,"Another writer\n")
  const text = readFileSync(card,"utf8"), head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  assert.equal((await retry(f)).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(readFileSync(card,"utf8"),text)
})

// The first run writes why the card has no report link. The retry gets another answer, so it rewrites the card, and then meets a second lock.
const reason = /^factory_report_unavailable: /mu
const lockedTwice = check => scratch(async ({base,env:scratchEnv}) => {
  const plugin = path.join(base,"desk-plugin"), env = {...scratchEnv,DESK_PLUGIN_ROOT:plugin}
  delete env.CLAUDE_PLUGIN_ROOT
  await json(path.join(plugin,"plugin.json"),{name:"desk",version:"3.2.0"})
  await setConsent(env,{store:STORE,contribute:true,account:"example-user"})
  const f = await unfinishedTask(text => text.replace(/^status: /mu,"factory_report_unavailable: an_older_reason\nstatus: "))
  const card = path.join(f.destination,"task.md")
  const first = await archiveWhileLocked(f,{...cancelled,env})
  const before = readFileSync(card,"utf8")
  assert.match(before,reason)
  const second = await archiveWhileLocked(first)
  assert.notEqual(readFileSync(card,"utf8"),before,"the retry rewrote the card before it met the lock")
  assert.doesNotMatch(readFileSync(card,"utf8"),reason)
  await check(second,card)
})

test("#4056: the returned steps finish an archive whose retry rewrote the card and met another lock",() => lockedTwice(async f => {
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  assert.equal(f.recover.tool,"task_archive")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"show",`HEAD:${trackCard}`),rows("cancelled","processing","_archive/mode-proof").trimEnd())
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(f.read().status,0,"the same check confirms the whole archive landed")
}))

test("#4056: after a second lock, a retry keeps another writer's edit beside its own track row, and finishes once they commit it",() => lockedTwice(async f => {
  const track = path.join(f.root,trackCard)
  writeFileSync(track,readFileSync(track,"utf8").replace("| `peer` | processing |","| `peer` | validating |"))
  const text = readFileSync(track,"utf8"), head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  assert.equal((await retry(f)).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(readFileSync(track,"utf8"),text)
  git(f.root,"commit","-qm","peer row","--",trackCard)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"show",`HEAD:${trackCard}`),rows("cancelled","validating","_archive/mode-proof").trimEnd())
  assert.equal(git(f.root,"status","--porcelain"),"")
}))

test("#4056: after a second lock, a retry never adopts another writer's card edit",() => lockedTwice(async (f,card) => {
  appendFileSync(card,"Another writer\n")
  const text = readFileSync(card,"utf8"), head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  assert.equal((await retry(f)).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(readFileSync(card,"utf8"),text)
}))
