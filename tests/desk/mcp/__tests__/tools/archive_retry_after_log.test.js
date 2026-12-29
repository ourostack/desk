// An archive that stopped after moving the folder is finished by its retry, even when Desk or a person has written to the task since (#4143).
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveFixture, archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { otherTextState, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof", card = `${destination}/task.md`, log = `${destination}/log.md`
const CANCEL = {input:{track:"t",slug:"mode-proof",outcome:"cancelled"}}
const at = (f,file) => path.join(f.root,file)
const read = (f,file) => readFileSync(at(f,file),"utf8")
const committed = (f,file) => spawnSync("git",["-C",f.root,"show",`HEAD:${file}`],{encoding:"utf8"}).stdout
const stopAt = file => ({search:{noteChange(changed) { if (changed === file) throw new Error("stopped") }}})
const update = (f,fields) => task_update({deskRoot:f.root,input:{track:"t",slug:"mode-proof",...fields},schedulePush() {}})

async function openTask({log:withLog = false} = {}) {
  const f = withLog ? await taskWithLog() : await archiveFixture()
  const file = path.join(f.source,"task.md")
  writeFileSync(file,read(f,`${source}/task.md`).replace(/^status: done$/mu,"status: processing"))
  if (withLog) writeFileSync(path.join(f.source,"log.md"),"# Log: t/mode-proof\n\n## 2026-01-01 00:00\n\nold entry\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","open task")
  return f
}
async function stopped(f,file = card,extra = CANCEL) {
  await assert.rejects(retry(f,{...extra,...stopAt(file)}),/stopped/u)
  return f
}
function assertFinished(f,result,status = "cancelled") {
  assert.equal(result.status,"archived",result.publication?.reason ?? result.next)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(git(f.root,"ls-tree","-r","HEAD","--",source),"")
  assert.match(committed(f,card),new RegExp(`^status: ${status}$`,"mu"))
}
// Makes the desk_save call the reply gives, word for word.
async function saveAsTold(f,result,file) {
  assert.equal(result.status,"archive_pending")
  const step = result.route_around.steps.find(entry => entry.tool === "desk_save")
  assert.deepEqual(step.arguments.paths,[file])
  assert.ok(result.next.includes(JSON.stringify(step.arguments)),"the sentence gives the same call")
  const saved = await desk_save({deskRoot:f.root,input:step.arguments,schedulePush() {}})
  assert.equal(saved.status,"committed",JSON.stringify(saved))
  const last = result.route_around.steps.at(-1)
  assert.equal(last.tool,"task_archive")
  return retry(f,{input:last.arguments})
}

const COMMITTERS = {
  "nobody has committed":() => {},
  "Desk's worker committed":f => assert.equal(commitWaitingLogs(f.root),"committed"),
  "someone committed":f => { git(f.root,"add","--",log); git(f.root,"commit","-qm","log","--",log) },
}
for (const withLog of [false,true]) for (const [how,commit] of Object.entries(COMMITTERS))
test(`#4143: a retry finishes when ${how} a log entry written since, ${withLog ? "in an existing" : "in a new"} log`,async () => {
  const f = await stopped(await openTask({log:withLog}))
  assert.equal((await update(f,{log:"while stopped"})).status,"logged")
  commit(f)
  assertFinished(f,await retry(f,CANCEL))
  const text = committed(f,log)
  assert.match(text,/while stopped/u)
  assert.equal(text.split("old entry").length - 1,withLog ? 1 : 0)
  assert.equal(text.split("# Log: ").length - 1,1)
})

test("#4143: a retry finishes after task_update left a note on the card",async () => {
  const f = await stopped(await openTask())
  await update(f,{note:"while stopped"})
  assertFinished(f,await retry(f,CANCEL))
  assert.match(committed(f,card) + committed(f,log),/while stopped/u)
})

test("#4143: a retry that stops again after a log entry is still finished by the next one",async () => {
  const f = await stopped(await openTask({log:true}))
  await update(f,{log:"first"})
  await stopped(f,destination)
  await update(f,{log:"second"})
  assertFinished(f,await retry(f,CANCEL))
  assert.match(committed(f,log),/first[\s\S]*second|second[\s\S]*first/u)
})

test("#4143: a change nobody saved is named with the call that saves it, and then the archive finishes",async () => {
  const f = await stopped(await openTask())
  appendFileSync(at(f,`${destination}/companion.txt`),"mine\n")
  const head = git(f.root,"rev-parse","HEAD")
  const waiting = await retry(f,CANCEL)
  assert.match(waiting.publication.reason,/desk_save/u)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assertFinished(f,await saveAsTold(f,waiting,`${destination}/companion.txt`))
  assert.match(committed(f,`${destination}/companion.txt`),/mine/u)
})

test("#4143: so is a file added to the moved folder, and one Git already has there is taken in",async () => {
  const f = await stopped(await openTask())
  writeFileSync(at(f,`${destination}/report.txt`),"report\n")
  const waiting = await retry(f,CANCEL)
  writeFileSync(at(f,`${destination}/second.txt`),"second\n")
  git(f.root,"add","--",`${destination}/second.txt`)
  git(f.root,"commit","-qm","second","--",`${destination}/second.txt`)
  assertFinished(f,await saveAsTold(f,waiting,`${destination}/report.txt`))
  assert.equal(committed(f,`${destination}/report.txt`),"report\n")
  assert.equal(committed(f,`${destination}/second.txt`),"second\n")
})

test("#4143: a card Git never had is named with the call that saves it",async () => {
  const f = await openTask()
  git(f.root,"rm","-q","--cached",`${source}/task.md`)
  git(f.root,"commit","-qm","untracked card")
  await stopped(f)
  let result = await retry(f,CANCEL)
  if (result.status === "archive_pending") result = await saveAsTold(f,result,card)
  assertFinished(f,result)
})

test("#4143: a card edited before the archive stopped is finished once the edit is saved",async () => {
  const f = await openTask()
  appendFileSync(at(f,`${source}/task.md`),"\nmine, unsaved\n")
  await stopped(f)
  let result = await retry(f,CANCEL)
  if (result.status === "archive_pending") result = await saveAsTold(f,result,card)
  assertFinished(f,result)
  assert.match(committed(f,card),/mine, unsaved/u)
})

test("#4143: a file committed since is only relinked when Desk knows who wrote its links",async () => {
  for (const recorded of [true,false]) {
    const f = await openTask()
    writeFileSync(at(f,`${source}/notes.md`),"[Peer](../peer.md)\n")
    writeFileSync(at(f,"t/peer.md"),"peer\n")
    appendFileSync(at(f,`${source}/task.md`),"\n[Peer](../peer.md)\n")
    git(f.root,"add","-A")
    git(f.root,"commit","-qm","notes")
    if (recorded) await stopped(f,source)
    else await fs.rename(f.source,f.destination)
    for (const file of ["notes.md","task.md"]) appendFileSync(at(f,`${destination}/${file}`),"\nmore\n")
    git(f.root,"add","--",`${destination}/notes.md`,card)
    git(f.root,"commit","-qm","more","--",`${destination}/notes.md`,card)
    const result = await retry(f,CANCEL)
    assert.equal(result.status,"archived",result.publication?.reason)
    const named = (result.links?.not_rewritten ?? []).filter(miss => /someone committed this file after the folder moved/u.test(miss.reason)).map(miss => miss.file).sort()
    assert.deepEqual(named,recorded ? [] : [`${destination}/notes.md`,card].sort())
    for (const file of [`${destination}/notes.md`,card]) assert.ok(committed(f,file).includes(recorded ? "](../../peer.md)" : "](../peer.md)"),committed(f,file))
  }
})

test("#4143: on another branch with a remote, the retry takes in the entry Desk published",async () => {
  const f = await openTask({log:true})
  const origin = path.join(await mkTempDeskRoot(),"origin.git")
  spawnSync("git",["init","-q","--bare","-b","main",origin])
  git(f.root,"remote","add","origin",origin)
  git(f.root,"push","-q","-u","origin","main")
  git(f.root,"remote","set-head","origin","main")
  git(f.root,"checkout","-qb","feature")
  await stopped(f)
  await update(f,{log:"while stopped"})
  const result = await retry(f,CANCEL)
  assert.equal(result.status,"archived",JSON.stringify(result))
  assert.match(read(f,log),/old entry[\s\S]*while stopped/u)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4143: when the waiting entry can't be committed, the reply says the folder has already moved",async () => {
  const f = await stopped(await openTask())
  await update(f,{log:"while stopped"})
  const hook = at(f,".git/hooks/pre-commit")
  await fs.mkdir(path.dirname(hook),{recursive:true})
  await fs.writeFile(hook,"#!/bin/sh\necho refused by a hook >&2\nexit 1\n",{mode:0o755})
  await assert.rejects(retry(f,CANCEL),error => /the folder stays where the archive moved it/u.test(error.message) && !/nothing was moved/u.test(error.message))
  await fs.unlink(hook)
  assertFinished(f,await retry(f,CANCEL))
})

test("#4143: after a stopped archive, Desk still knows its own entry from before the move, and somebody's draft",async () => {
  const f = await openTask({log:true})
  await update(f,{log:"written before the archive"})
  mkdirSync(at(f,"t/_archive"),{recursive:true})
  renameSync(at(f,source),at(f,destination))
  assert.match(read(f,log),/written before the archive/u)
  assert.equal(otherTextState(f.root,log,spawnSync),false)
  appendFileSync(at(f,log),"a draft\n")
  assert.equal(otherTextState(f.root,log,spawnSync),true)
})

test("#4143: a moved log whose recorded text is already saved waits for its archive, while another task's log is committed",async () => {
  const f = await archiveWhileLocked(await taskWithLog()), other = "t/other/log.md"
  await fs.mkdir(path.join(f.root,"t/other"))
  await fs.writeFile(path.join(f.root,"t/other/task.md"),"another card\n")
  git(f.root,"add","--","t/other/task.md")
  git(f.root,"commit","-qm","another card")
  await fs.writeFile(path.join(f.root,other),"other entry\n")
  for (const rel of [log,other]) assert.ok(recordLogEntry(f.root,rel,[await fs.readFile(path.join(f.root,rel),"utf8")]))
  assert.equal(commitWaitingLogs(f.root),"committed")
  assert.equal(git(f.root,"diff-tree","--no-commit-id","--name-only","-r","HEAD"),other)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4143: a retry finishes what an earlier Desk stopped, whose record names nothing found since",async () => {
  const f = await stopped(await openTask()), records = path.join(resolveDeskStateDir(),"pending-captures")
  const ours = readdirSync(records).map(name => path.join(records,name)).filter(file => readFileSync(file,"utf8").includes(JSON.stringify(f.root).slice(1,-1)))
  assert.ok(ours.length > 0)
  for (const file of ours) writeFileSync(file,`${JSON.stringify({...JSON.parse(readFileSync(file,"utf8")),found:undefined})}\n`)
  assertFinished(f,await retry(f,CANCEL))
})

test("#4143: in another desk, the call that saves a change names that desk",async () => {
  const f = await stopped(await openTask())
  appendFileSync(at(f,`${destination}/companion.txt`),"mine\n")
  const waiting = await retry(f,{...CANCEL,statusContext:{desk:"other"}})
  const step = waiting.route_around.steps.find(entry => entry.tool === "desk_save")
  assert.equal(step.arguments.desk,"other")
  assert.equal(waiting.route_around.steps.at(-1).arguments.desk,"other")
})

test("#4143: a retry that stops after it updates the links in a file committed since is still finished by the next one",async () => {
  const f = await openTask(), notes = `${destination}/notes.md`
  writeFileSync(at(f,`${source}/notes.md`),"[Peer](../peer.md)\n")
  writeFileSync(at(f,"t/peer.md"),"peer\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","notes")
  await stopped(f,source)
  appendFileSync(at(f,notes),"\nmore\n")
  git(f.root,"add","--",notes)
  git(f.root,"commit","-qm","more","--",notes)
  // The card is written after the links in the files beside it.
  await stopped(f)
  assert.equal(read(f,notes),"[Peer](../../peer.md)\n\nmore\n")
  assertFinished(f,await retry(f,CANCEL))
  assert.equal(committed(f,notes),"[Peer](../../peer.md)\n\nmore\n")
})
