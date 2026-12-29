// An archive that stopped after moving the folder is finished by its retry, even when Desk or a person has written to the task since (#4143).
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveFixture, archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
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
  if (withLog) {
    writeFileSync(path.join(f.source,"log.md"),"# Log: t/mode-proof\n\n## 2026-01-01 00:00\n\nold entry\n")
    writeFileSync(path.join(f.source,"companion.txt"),"companion\n")
  }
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
async function saveAsTold(f,result,file,beside = []) {
  assert.equal(result.status,"archive_pending")
  const step = result.route_around.steps.find(entry => entry.tool === "desk_save")
  assert.deepEqual(step.arguments.paths,[file,...beside])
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

const posix = {skip:process.platform === "win32"}
const pathspecNul = (f,text) => spawnSync("git",["-C",f.root,"update-index","--index-info"],{input:text})
const companion = `${destination}/companion.txt`
async function onBranch(f,{own = false} = {}) {
  const origin = path.join(await mkTempDeskRoot(),"origin.git"), other = path.join(await mkTempDeskRoot(),"other")
  spawnSync("git",["init","-q","--bare","-b","main",origin])
  git(f.root,"remote","add","origin",origin)
  git(f.root,"push","-q","-u","origin","main")
  git(f.root,"remote","set-head","origin","main")
  git(f.root,"checkout","-qb","feature")
  if (own) {
    writeFileSync(at(f,"mine.md"),"mine\n")
    git(f.root,"add","--","mine.md")
    git(f.root,"commit","-qm","mine")
  }
  await stopped(f)
  spawnSync("git",["clone","-q",origin,other])
  git(other,"config","user.name","Other")
  git(other,"config","user.email","other@example.invalid")
  // Another machine writes to the task where it still is there.
  return change => { change(other); git(other,"add","-A"); git(other,"commit","-qm","other machine"); git(other,"push","-q") }
}
const otherEntry = other => appendFileSync(path.join(other,source,"log.md"),"\n## 2026-02-02 00:00\n\nother machine\n")

for (const own of [false,true])
test(`#4143: an entry another machine wrote in the old folder is kept once, in order${own ? ", on a branch with its own commits" : ""}`,async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f,{own})
  elsewhere(otherEntry)
  await update(f,{log:"since"})
  assertFinished(f,await retry(f,CANCEL))
  assert.equal(existsSync(at(f,source)),false)
  for (const ref of ["HEAD","origin/main"]) {
    const text = git(f.root,"show",`${ref}:${log}`)
    assert.deepEqual(text.match(/^(?:old entry|other machine|since)$/gmu),["old entry","other machine","since"])
    assert.equal(git(f.root,"ls-tree","-r",ref,"--",source),"")
  }
})

test("#4143: the old folder is only cleared of what the last commit holds",async () => {
  // Each happens while the retry follows the default branch: a new file, an edit, one that is staged, a folder, a Git that can't answer, and a folder made anew.
  for (const during of ["file","edit","staged","folder","no answer","made anew","made anew after an edit"]) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f)
    elsewhere(otherEntry)
    await update(f,{log:"since"})
    let done = false, back = false
    const spawnGit = (command,args,options) => {
      const asking = args.includes("ls-files") && args.at(-1) === source && args.includes("--full-name"), here = existsSync(at(f,`${source}/log.md`))
      if (here && !back && during === "made anew after an edit") appendFileSync(at(f,`${source}/log.md`),"edit\n")
      back ||= here
      if (during === "no answer" && asking) return {status:128,stdout:"",stderr:"fatal"}
      if (!done && (during.startsWith("made anew") ? asking && back : here)) {
        done = true
        if (during === "file") writeFileSync(at(f,`${source}/new.txt`),"new\n")
        if (["edit","staged"].includes(during)) appendFileSync(at(f,`${source}/log.md`),"edit\n")
        if (during === "staged") git(f.root,"add","--",`${source}/log.md`)
        if (during === "folder" || during.startsWith("made anew")) mkdirSync(at(f,`${source}/new`),{recursive:true})
      }
      return spawnSync(command,args,options)
    }
    let result
    try { result = await retry(f,{...CANCEL,spawnGit}) } catch (error) { assert.match(error.message,/other archive path appeared|destination already exists/u,during) }
    assert.notEqual(result?.status,"archived",during)
    const kept = readdirSync(at(f,source),{recursive:true}).map(String)
    if (during === "file") assert.equal(read(f,`${source}/new.txt`),"new\n")
    if (["edit","staged"].includes(during)) assert.match(read(f,`${source}/log.md`),/edit/u)
    if (during === "folder" || during.startsWith("made anew")) assert.ok(kept.includes("new"),during)
    // What was exactly as committed went, and Git still has it. Anything else stays, in the folder made anew if there is one.
    const left = kept.find(name => path.basename(name) === "log.md")
    if (during === "made anew") assert.equal(left,undefined)
    if (during === "no answer") assert.match(read(f,`${source}/${left}`),/other machine/u)
    if (during === "made anew after an edit") assert.match(read(f,`${source}/${left}`),/other machine[\s\S]*edit/u)
  }
})

test("#4143: another machine's other change in the old folder still stops the archive",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f,{own:true})
  await update(f,{log:"since"})
  elsewhere(other => { otherEntry(other); appendFileSync(path.join(other,source,"task.md"),"\nother machine\n") })
  const result = await retry(f,CANCEL)
  assert.equal(result.status,"archive_pending")
  assert.match(git(f.root,"show",`origin/main:${source}/task.md`),/other machine/u)
})

test("#4143: an entry another machine wrote is taken into the archived log, wherever the retry meets it",async () => {
  for (const own of [false,true]) for (const here of ["nothing","a note","a saved file"]) for (const endings of own ? ["\n"] : ["\n","\r\n"]) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f,{own}), about = `${here}, own commits: ${own}`
    elsewhere(otherEntry)
    if (endings === "\r\n") {
      git(f.root,"config","core.autocrlf","true")
      writeFileSync(at(f,log),read(f,log).replaceAll("\n",endings))
    }
    if (here === "a note") await update(f,{note:"n"})
    if (here === "a saved file") {
      appendFileSync(at(f,companion),"mine\n")
      assert.equal((await desk_save({deskRoot:f.root,input:{paths:[companion],message:"mine"},schedulePush() {}})).status,"committed")
    }
    const result = await retry(f,CANCEL)
    assert.equal(result.status,"archived",`${about}: ${result.publication?.reason}`)
    const text = git(f.root,"show",`origin/main:${log}`)
    assert.equal(text.split("other machine").length,2,about)
    assert.ok(text.indexOf("old entry") < text.indexOf("other machine"),about)
  }
})

test("#4143: an entry from elsewhere stands before what was written here, and a draft here is left alone",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f)
  appendFileSync(at(f,log),"\n## 2026-03-03 00:00\n\nmine\n")
  elsewhere(otherEntry)
  const waiting = await retry(f,CANCEL)
  assert.match(waiting.next,/"t\/mode-proof\/log\.md"/u)
  assert.doesNotMatch(read(f,log),/other machine/u)
  git(f.root,"add","--",log)
  git(f.root,"commit","-qm","mine","--",log)
  const result = await retry(f,CANCEL)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.match(git(f.root,"show",`origin/main:${log}`),/old entry[\s\S]*other machine[\s\S]*mine/u)
})

const ELSEWHERE = {
  "an edit to the card":[other => appendFileSync(path.join(other,source,"task.md"),"\nother machine\n"),"task.md"],
  "an edit to another file":[other => appendFileSync(path.join(other,source,"companion.txt"),"other machine\n"),"companion.txt"],
  "a new file":[other => writeFileSync(path.join(other,source,"extra.txt"),"other machine\n"),"extra.txt"],
  "bytes that aren't text":[other => writeFileSync(path.join(other,source,"companion.txt"),Buffer.from([0xff,0xfe,0x0a])),"companion.txt"],
  "words taken out of the log":[other => { const file = path.join(other,source,"log.md"); writeFileSync(file,readFileSync(file,"utf8").replace("old entry","")) },"log.md"],
  "log lines in another order":[other => { const file = path.join(other,source,"log.md"); writeFileSync(file,readFileSync(file,"utf8").trimEnd().split("\n").reverse().join("\n")) },"log.md"],
  "a changed executable bit":[other => { chmodSync(path.join(other,source,"companion.txt"),0o755) },"companion.txt"],
  "a deleted file":[other => unlinkSync(path.join(other,source,"companion.txt")),"companion.txt"],
}
for (const [what,[change,name]] of Object.entries(ELSEWHERE)) for (const own of [false,true])
test(`#4143: ${what} made elsewhere in the old folder is named and never dropped, own commits: ${own}`,what.includes("bit") ? posix : {},async () => {
  const start = async () => {
    const f = await openTask({log:true}), elsewhere = await onBranch(f,{own})
    elsewhere(change)
    const waiting = await retry(f,CANCEL)
    assert.equal(waiting.status,"archive_pending")
    const old = `${source}/${name}`, archived = `${destination}/${name}`
    for (const said of [waiting.next,waiting.next_action,waiting.publication.reason,waiting.route_around.summary]) assert.ok(said.includes(JSON.stringify(old)) && said.includes(JSON.stringify(archived)),said)
    assert.ok(!waiting.route_around.steps.some(step => step.tool === "desk_save"))
    const [look] = waiting.route_around.steps, shown = spawnSync(look.argv[0],look.argv.slice(1),{encoding:"utf8"})
    assert.equal(shown.status,0)
    assert.notEqual(shown.stdout,"")
    return { f, archived, last:waiting.route_around.steps.at(-1).arguments }
  }
  const save = async (f,input) => { const saved = await desk_save({deskRoot:f.root,input,schedulePush() {}}); assert.equal(saved.status,"committed",JSON.stringify(saved)) }
  const main = (f,file) => spawnSync("git",["-C",f.root,"show",`origin/main:${file}`],{encoding:"utf8"}).stdout
  // The person decides that what is here should stay.
  const keep = await start()
  let result = await retry(keep.f,{input:keep.last})
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(spawnSync("git",["-C",keep.f.root,"ls-tree","-r","--name-only","origin/main","--",source],{encoding:"utf8"}).stdout,"")
  // Or takes the change in.
  if (["bytes that aren't text","log lines in another order"].includes(what)) return
  const take = await start(), file = at(take.f,take.archived)
  if (what === "a deleted file") {
    await fs.unlink(file)
    if (git(take.f.root,"ls-files","--",take.archived) !== "") git(take.f.root,"rm","-q","--cached","--",take.archived)
  } else {
    if (what === "words taken out of the log") writeFileSync(file,readFileSync(file,"utf8").replace("old entry",""))
    else if (what.includes("bit")) chmodSync(file,0o755)
    else appendFileSync(file,"other machine\n")
    const unsaved = await retry(take.f,{input:take.last})
    if (unsaved.status === "archive_pending") await save(take.f,unsaved.route_around.steps.find(step => step.tool === "desk_save").arguments)
  }
  result = await retry(take.f,{input:take.last})
  assert.ok(["archived","already_archived"].includes(result.status),result.publication?.reason)
  if (what === "a deleted file") assert.equal(main(take.f,take.archived),"")
  else if (what === "words taken out of the log") assert.doesNotMatch(main(take.f,take.archived),/old entry/u)
  else if (!what.includes("bit")) assert.match(main(take.f,take.archived),/other machine/u)
})

test("#4143: a file taken out with git rm is named as deleted, and the reply says the same everywhere",async () => {
  for (const staged of [false,true]) {
    const f = await stopped(await openTask())
    if (staged) git(f.root,"add","-A","--",source,destination)
    else { git(f.root,"add","--",companion); git(f.root,"commit","-qm","one","--",companion) }
    git(f.root,"rm","-q","-f","--",companion)
    const result = await retry(f,CANCEL)
    assert.ok(!result.route_around.steps.some(step => step.tool === "desk_save"))
    for (const said of [result.next,result.next_action,result.publication.reason,result.route_around.steps.at(-1).step]) assert.match(said,/Copy "t\/_archive\/mode-proof\/companion\.txt" back from/u)
  }
  const f = await openTask()
  git(f.root,"rm","-q","--cached","-r",source)
  git(f.root,"commit","-qm","untracked task")
  await fs.unlink(at(f,`${source}/companion.txt`))
  await stopped(f)
  writeFileSync(at(f,`${destination}/r.txt`),"r\n")
  git(f.root,"add","--",`${destination}/r.txt`)
  git(f.root,"commit","-qm","r","--",`${destination}/r.txt`)
  await fs.unlink(at(f,`${destination}/r.txt`))
  assert.match((await retry(f,CANCEL)).next,/Copy "[^"]*r\.txt" back/u)
})

const HELD = {
  "a draft on top of an entry Desk committed":async f => { await update(f,{log:"since"}); assert.equal(commitWaitingLogs(f.root),"committed"); appendFileSync(at(f,log),"\ndraft\n"); return log },
  "a file edited again after its commit":f => { appendFileSync(at(f,companion),"1\n"); git(f.root,"add","--",companion); git(f.root,"commit","-qm","one","--",companion); appendFileSync(at(f,companion),"2\n"); return companion },
  "an edit that is only staged":f => { appendFileSync(at(f,companion),"1\n"); git(f.root,"add","--",companion); return companion },
  "a changed executable bit":f => { chmodSync(at(f,companion),0o755); return companion },
  "a new symbolic link":f => { symlinkSync("companion.txt",at(f,`${destination}/link`)); return `${destination}/link` },
}
for (const [what,change] of Object.entries(HELD))
test(`#4143: ${what} is named with the call that saves it, and then the archive finishes`,/bit|symbolic/u.test(what) ? posix : {},async () => {
  const f = await stopped(await openTask({log:what.includes("Desk")})), file = await change(f)
  assertFinished(f,await saveAsTold(f,await retry(f,CANCEL),file))
  assert.notEqual(committed(f,file),"")
})

test("#4143: once the whole move is staged, the call that saves one file still works",async () => {
  for (const change of ["draft","not staged","new file"]) {
    const f = await stopped(await openTask()), added = `${destination}/added.txt`, file = change === "new file" ? added : companion
    git(f.root,"add","-A","--",source,destination)
    if (change === "not staged") git(f.root,"rm","-q","--cached","--",companion)
    else writeFileSync(at(f,file),"mine\n")
    const waiting = await retry(f,CANCEL)
    if (change === "not staged") assert.match(waiting.next,/isn't staged as the rest of the folder is/u)
    assertFinished(f,await saveAsTold(f,waiting,file,change === "new file" ? [] : [`${source}/companion.txt`]))
    if (change !== "not staged") assert.equal(committed(f,file),"mine\n")
  }
})

test("#4143: a file deleted from the moved folder is named with where it can be put back from",async () => {
  for (const saved of [false,true]) {
    const f = await stopped(await openTask()), file = saved ? `${destination}/report.txt` : companion
    if (saved) {
      writeFileSync(at(f,file),"report\n")
      git(f.root,"add","--",file)
      git(f.root,"commit","-qm","report","--",file)
    }
    const from = saved ? file : `${source}/companion.txt`, text = committed(f,from)
    await fs.unlink(at(f,file))
    const {reason} = (await retry(f,CANCEL)).publication
    assert.ok(reason.includes(`Copy ${JSON.stringify(file)} back from ${JSON.stringify(from)} in the last commit`),reason)
    writeFileSync(at(f,file),text)
    assertFinished(f,await retry(f,CANCEL))
  }
})

test("#4143: an executable bit committed since is taken in",posix,async () => {
  const f = await stopped(await openTask())
  chmodSync(at(f,companion),0o755)
  git(f.root,"add","--",companion)
  git(f.root,"commit","-qm","mode","--",companion)
  assertFinished(f,await retry(f,CANCEL))
  assert.match(git(f.root,"ls-tree","HEAD","--",companion),/^100755/u)
})

test("#4143: beside a card Git never had, each unsaved file is named until all are saved",async () => {
  const f = await openTask()
  git(f.root,"rm","-q","--cached","-r",source)
  writeFileSync(at(f,".gitignore"),"*.tmp\n")
  git(f.root,"add","--",".gitignore")
  git(f.root,"commit","-qm","untracked task")
  await fs.unlink(at(f,`${source}/companion.txt`))
  await stopped(f)
  mkdirSync(at(f,`${destination}/evidence`))
  writeFileSync(at(f,`${destination}/evidence/report.txt`),"report\n")
  writeFileSync(at(f,`${destination}/kept.tmp`),"ignored\n")
  let result = await saveAsTold(f,await retry(f,CANCEL),card)
  result = await saveAsTold(f,result,`${destination}/evidence/report.txt`)
  assert.match(result.status,/^(?:already_)?archived$/u)
  assert.match(committed(f,card),/^status: cancelled$/mu)
})

test("#4143: a desk in a subfolder of its repository is given a call that saves the file",async () => {
  const top = await mkTempDeskRoot(), f = {root:path.join(top,"sub")}
  mkdirSync(f.root)
  git(top,"init","-q","-b","main")
  git(top,"config","user.name","Fixture")
  git(top,"config","user.email","fixture@example.invalid")
  await task_create({deskRoot:f.root,input:{track:"t",slug:"mode-proof",title:"Mode proof",status:"processing"},schedulePush() {}})
  writeFileSync(at(f,`${source}/companion.txt`),"peer\n")
  git(top,"add","-A")
  git(top,"commit","-qm","task")
  await stopped(f)
  appendFileSync(at(f,companion),"mine\n")
  const result = await saveAsTold(f,await retry(f,CANCEL),companion)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(git(top,"show",`HEAD:sub/${companion}`),"peer\nmine")
})

test("#4143: a checkout that leaves out a file of the task still finishes",async () => {
  const f = await openTask()
  writeFileSync(at(f,`${source}/movie.mov`),"big\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","movie")
  git(f.root,"sparse-checkout","set","--no-cone","/*","!*.mov")
  await stopped(f)
  const result = await retry(f,CANCEL)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(committed(f,`${destination}/movie.mov`),"big\n")
})

test("#4143: what Git's index holds in the old folder is named, and nothing says the folder hasn't moved",async () => {
  const f = await stopped(await openTask()), sha = git(f.root,"rev-parse",`HEAD:${source}/task.md`)
  const said = async () => { const {publication} = await retry(f,CANCEL); assert.doesNotMatch(publication.reason,/nothing was moved/u); return publication.reason }
  git(f.root,"rm","-q","--cached","--",`${source}/companion.txt`)
  assert.match(await said(),/^task_archive: Unstage the change to "t\/mode-proof\/companion\.txt"/u)
  git(f.root,"reset","-q")
  pathspecNul(f,`100644 ${sha}\t${source}/companion.txt\n`)
  assert.match(await said(),/^task_archive: Copy what should stay of the staged change to "t\/mode-proof\/companion\.txt"[\s\S]*git show ":t\/mode-proof\/companion\.txt"/u)
  git(f.root,"reset","-q")
  const none = "0".repeat(sha.length), old = `${source}/task.md`
  pathspecNul(f,`0 ${none}\t${old}\n100644 ${sha} 1\t${old}\n100644 ${sha} 2\t${old}\n`)
  assert.match(await said(),/^task_archive: Resolve "t\/mode-proof\/task\.md" in Git's index/u)
  git(f.root,"reset","-q")
  assertFinished(f,await retry(f,CANCEL))
})

test("#4143: another version of a file in Git's index than on disk is named and both are kept",async () => {
  const f = await stopped(await openTask())
  appendFileSync(at(f,companion),"staged\n")
  git(f.root,"add","--",companion)
  appendFileSync(at(f,companion),"later\n")
  const index = git(f.root,"ls-files","-s"), result = await retry(f,CANCEL)
  assert.match(result.publication.reason,/resolve the difference in "t\/_archive\/mode-proof\/companion\.txt"/u)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.match(read(f,companion),/staged\nlater\n$/u)
})
