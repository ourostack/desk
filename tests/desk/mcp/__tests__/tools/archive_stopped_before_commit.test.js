// An archive that stops after it moved the folder, on its first run or on a retry, and what the next run may finish.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { STORE, json, scratch } from "../factory/_session_helpers.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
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
const lockedTwice = (check,{start = archiveWhileLocked,prepare} = {}) => scratch(async ({base,env:scratchEnv}) => {
  const plugin = path.join(base,"desk-plugin"), env = {...scratchEnv,DESK_PLUGIN_ROOT:plugin}
  delete env.CLAUDE_PLUGIN_ROOT
  await json(path.join(plugin,"plugin.json"),{name:"desk",version:"3.2.0"})
  await setConsent(env,{store:STORE,contribute:true,account:"example-user"})
  const f = await unfinishedTask(text => text.replace(/^status: /mu,"factory_report_unavailable: an_older_reason\nstatus: "))
  const card = path.join(f.destination,"task.md")
  await prepare?.(f)
  const first = await start(f,{...cancelled,env})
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

// Git takes the index and then cannot move the branch, so the whole move stays staged.
async function archiveWhileBranchHeld(f,extra) {
  const original = git(f.root,"rev-parse",`HEAD:${source}`), lock = path.join(f.root,".git/refs/heads/main.lock")
  await fs.writeFile(lock,"",{flag:"wx"})
  try { assert.equal((await retry(f,extra)).status,"archive_pending") } finally { await fs.unlink(lock) }
  assert.equal(git(f.root,"ls-files","--",source),"","the whole move is staged")
  return {...f,original}
}

test("#4056: a retry replaces the card version an earlier run staged, and the returned check says it can",() => lockedTwice(async f => {
  assert.notEqual(git(f.root,"show",`:${destination}/task.md`),readFileSync(path.join(f.destination,"task.md"),"utf8").trimEnd())
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  assert.equal(f.recover.tool,"task_archive")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(f.read().status,0)
},{start:archiveWhileBranchHeld}))

test("#4056: a retry never replaces a card version another writer staged",() => lockedTwice(async (f,card) => {
  const blob = git(f.root,"hash-object","-w","--",path.join(f.root,"plan.md"))
  git(f.root,"update-index","--cacheinfo",`100644,${blob},${destination}/task.md`)
  const text = readFileSync(card,"utf8"), head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  assert.equal(f.read().status,4)
  assert.equal((await retry(f)).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(readFileSync(card,"utf8"),text)
},{start:archiveWhileBranchHeld}))

test("#4056: the returned check still works when the matching log was committed between two locks",() => lockedTwice(async f => {
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(f.read().status,0)
},{start:async (f,extra) => {
  const first = await archiveWhileLocked(f,extra)
  git(f.root,"add","--",`${destination}/log.md`)
  git(f.root,"commit","-qm","task_update: log _archive/mode-proof")
  return first
}}))

test("#4056: a retry commits the archive's own link update when the task's row still says something else",async () => {
  const f = await unfinishedTask(text => text.replace(/^status: processing$/mu,"status: done"))
  const first = await archiveWhileLocked(f)
  assert.match(readFileSync(path.join(f.root,trackCard),"utf8"),/_archive\/mode-proof/u)
  const recovered = await retry(first)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.match(git(f.root,"show",`HEAD:${trackCard}`),/_archive\/mode-proof\/task\.md/u)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4056: a retry finishes once another writer has undone an edit made while the archive wrote the card",async () => {
  const f = await unfinishedTask(), card = path.join(f.destination,"task.md")
  let own = null
  const search = {noteChange(file) {
    if (own !== null || file !== `${destination}/task.md`) return
    own = readFileSync(card,"utf8")
    appendFileSync(card,"Another writer\n")
  }}
  await assert.rejects(retry(f,{...cancelled,search}),{code:"task_archive_card_bytes_changed_during_its"})
  assert.equal((await retry(f)).status,"archive_pending","the edit is still there")
  writeFileSync(card,own)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4056: the same call finishes an archive that stopped before it wrote the card's status",async () => {
  const f = await unfinishedTask()
  await fs.writeFile(path.join(f.source,"notes.md"),"[Peer](../peer/task.md)\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","notes")
  await fs.rename(f.source,f.destination)
  const waiting = await retry(f)
  assert.equal(waiting.status,"archive_pending")
  assert.match(waiting.publication.reason,/still says processing.*outcome: "cancelled"/u)
  const recovered = await retry(f,cancelled)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: cancelled$/mu)
  assert.equal(git(f.root,"show",`HEAD:${destination}/notes.md`),"[Peer](../../peer/task.md)")
  assert.equal(git(f.root,"show","HEAD:plan.md"),"[Proof](t/_archive/mode-proof/task.md)")
  assert.equal(git(f.root,"show",`HEAD:${trackCard}`),rows("cancelled","processing","_archive/mode-proof").trimEnd())
  assert.deepEqual(recovered.links.not_rewritten,[])
  assert.equal(git(f.root,"status","--porcelain"),"")
})

// Another writer saves just as Desk asks Git for the version it is about to write, the last slow step before the write.
const savedDuringHash = (root,file) => {
  let edited = false
  return (command,args,options) => {
    const answer = spawnSync(command,args,options)
    if (!edited && args.includes("hash-object") && args.includes(file)) {
      edited = true
      appendFileSync(path.join(root,file),"Another writer\n")
    }
    return answer
  }
}
for (const [file,outcome] of [[`${destination}/task.md`,"stops"],[`${destination}/notes.md`,"stops"],["plan.md","finishes"]])
test(`#4056: an edit saved to ${file} while Desk records its own change is kept, and the archive ${outcome}`,async () => {
  const f = await unfinishedTask(text => `${text}\n[Peer](../peer/task.md)\n`), head = () => git(f.root,"rev-parse","HEAD")
  await fs.writeFile(path.join(f.source,"notes.md"),"[Peer](../peer/task.md)\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","notes")
  const before = head()
  const result = await retry(f,{...cancelled,spawnGit:savedDuringHash(f.root,file)}).catch(error => error)
  const text = readFileSync(path.join(f.root,file),"utf8")
  assert.match(text,/Another writer\n$/u)
  assert.doesNotMatch(text,/_archive|\.\.\/\.\.\/peer/u,"Desk did not write over the edit")
  if (outcome === "stops") {
    assert.ok(result instanceof Error,JSON.stringify(result))
    assert.equal(head(),before)
    return
  }
  assert.equal(result.status,"archived",result.publication?.reason)
  assertMoved(f)
  assert.deepEqual(result.links.not_rewritten.map(miss => miss.file),[file])
  assert.equal(git(f.root,"status","--porcelain"),`M ${file}`.padStart(file.length + 3))
})

test("#4056: an archive that stops just after it wrote the card has already written its next step and links",async () => {
  const f = await unfinishedTask(text => `${text}\n**Next step:** Ship it.\n\n[Peer](../peer/task.md)\n`)
  const search = {noteChange(file) { if (file === `${destination}/task.md`) throw new Error("stopped") }}
  const input = {track:"t",slug:"mode-proof",evidence:{kind:"artifact",ref:"plan.md"}}
  await assert.rejects(retry(f,{input,search}),/stopped/u)
  const recovered = await retry(f,{input})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  const card = git(f.root,"show",`HEAD:${destination}/task.md`)
  assert.match(card,/^status: done$/mu)
  assert.doesNotMatch(card,/Ship it/u)
  assert.match(card,/\]\(\.\.\/\.\.\/peer\/task\.md\)/u)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

// Desk's background commit lands the move an earlier run staged, after a retry has rewritten the card.
const landedLate = check => lockedTwice(async (f,card) => {
  git(f.root,"commit","-qm","task_archive: t/mode-proof")
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.notEqual(git(f.root,"show",`HEAD:${destination}/task.md`),readFileSync(card,"utf8").trimEnd())
  await check(f,card)
},{start:archiveWhileBranchHeld})

test("#4056: a retry commits the card it rewrote when the move has landed without it",() => landedLate(async f => {
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"already_archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(git(f.root,"diff-tree","--no-commit-id","--name-only","-r","HEAD"),`${destination}/task.md`)
  assert.equal(f.read().status,0)
}))

test("#4056: when that card's commit meets a lock, the returned steps finish it",() => landedLate(async f => {
  const second = await archiveWhileLocked(f)
  const check = second.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  assert.equal(second.recover.tool,"task_archive")
  const recovered = await retry(f,{input:second.recover.arguments})
  assert.equal(recovered.status,"already_archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(second.read().status,0)
}))

for (const saved of ["on disk","staged","committed"])
test(`#4056: when the move has landed, a retry never commits another writer's card edit ${saved}`,() => landedLate(async (f,card) => {
  const own = readFileSync(card,"utf8")
  appendFileSync(card,"Another writer\n")
  if (saved !== "on disk") git(f.root,"add","--",`${destination}/task.md`)
  if (saved === "committed") git(f.root,"commit","-qm","peer card")
  if (saved !== "on disk") writeFileSync(card,own)
  const head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s"), text = readFileSync(card,"utf8")
  assert.equal((await retry(f)).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(readFileSync(card,"utf8"),text)
}))

test("#4056: when the move was committed before the card was finished, the reply says so and gives the call that finishes it",async () => {
  const f = await unfinishedTask(), card = path.join(f.destination,"task.md")
  await assert.rejects(retry(f,{...cancelled,spawnGit:savedDuringHash(f.root,`${destination}/task.md`)}))
  assert.equal((await retry(f,cancelled)).status,"archive_pending")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","whole desk")
  // plan.md was already relinked when the archive stopped; this file was not.
  await fs.writeFile(path.join(f.root,"later.md"),"[Proof](t/mode-proof/task.md)\n")
  const text = readFileSync(card,"utf8"), head = git(f.root,"rev-parse","HEAD")
  const result = await retry(f,cancelled)
  assert.equal(result.status,"already_archived")
  assert.equal(result.card_status,"processing")
  assert.deepEqual(result.links.not_rewritten.map(miss => miss.file).sort(),["later.md",trackCard])
  assert.equal(readFileSync(card,"utf8"),text)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  const input = JSON.parse(/^Call task_update with (\{.*?\}) to finish/u.exec(result.next)[1])
  await task_update({deskRoot:f.root,input,schedulePush:() => {}})
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: cancelled$/mu)
  assert.match(readFileSync(card,"utf8"),/Another writer/u)
  assert.equal((await retry(f)).next,undefined)
})

test("#4056: a desk that isn't in Git archives a task whole",async () => {
  const f = await unfinishedTask()
  await fs.rm(path.join(f.root,".git"),{recursive:true})
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived")
  assert.match(readFileSync(path.join(f.destination,"task.md"),"utf8"),/^status: cancelled$/mu)
  assert.equal(readFileSync(path.join(f.root,"plan.md"),"utf8"),"[Proof](t/_archive/mode-proof/task.md)\n")
  assert.equal(readFileSync(path.join(f.root,trackCard),"utf8"),rows("cancelled","processing","_archive/mode-proof"))
})
