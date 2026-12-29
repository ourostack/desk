// An archive that stopped after moving the folder is finished by its retry, even when Desk or a person has written to the task since (#4143).
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveFixture, archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { removeTree } from "../_remove_tree.js"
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
async function onBranch(f,{own = false,main = false} = {}) {
  const origin = path.join(await mkTempDeskRoot(),"origin.git"), other = path.join(await mkTempDeskRoot(),"other")
  spawnSync("git",["init","-q","--bare","-b","main",origin])
  git(f.root,"remote","add","origin",origin)
  git(f.root,"push","-q","-u","origin","main")
  git(f.root,"remote","set-head","origin","main")
  if (!main) git(f.root,"checkout","-qb","feature")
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
  return change => { git(other,"pull","-q","--ff-only"); change(other); git(other,"add","-A"); git(other,"commit","-qm","other machine"); git(other,"push","-q") }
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
  // Each happens while the retry follows the default branch: a new file, an edit, one that is staged, a Git that can't answer, a folder made anew, and one with nothing in it.
  for (const during of ["file","edit","staged","no answer","made anew after an edit","an empty folder","a file the system left"]) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f)
    elsewhere(otherEntry)
    await update(f,{log:"since"})
    let done = false, back = false
    const spawnGit = (command,args,options) => {
      const asking = args.includes("ls-files") && args.at(-1) === source && args.includes("--full-name"), here = existsSync(at(f,`${source}/log.md`))
      if (here && !back && during === "made anew after an edit") appendFileSync(at(f,`${source}/log.md`),"edit\n")
      back ||= here
      if (during === "no answer" && asking) return {status:128,stdout:"",stderr:"fatal"}
      if (!done && (during === "made anew after an edit" ? asking && back : here)) {
        done = true
        if (during === "file") writeFileSync(at(f,`${source}/new.txt`),"new\n")
        if (["edit","staged"].includes(during)) appendFileSync(at(f,`${source}/log.md`),"edit\n")
        if (during === "staged") git(f.root,"add","--",`${source}/log.md`)
        if (during === "an empty folder" || during.startsWith("made anew")) mkdirSync(at(f,`${source}/new`),{recursive:true})
        if (during === "a file the system left") writeFileSync(at(f,`${source}/.DS_Store`),"x")
      }
      return spawnSync(command,args,options)
    }
    let result
    try { result = await retry(f,{...CANCEL,spawnGit}) } catch (error) { assert.match(error.message,/other archive path appeared|destination already exists/u,during) }
    if (during === "an empty folder" || during === "a file the system left") { assertFinished(f,result); continue }
    assert.notEqual(result?.status,"archived",during)
    const kept = readdirSync(at(f,source),{recursive:true}).map(String)
    if (during === "file") assert.equal(read(f,`${source}/new.txt`),"new\n")
    if (["edit","staged"].includes(during)) assert.match(read(f,`${source}/log.md`),/edit/u)
    if (during.startsWith("made anew")) assert.ok(kept.includes("new"),during)
    // What was exactly as committed went, and Git still has it. Anything else stays, in the folder made anew if there is one.
    const left = kept.find(name => path.basename(name) === "log.md")
    if (during === "no answer") assert.match(read(f,`${source}/${left}`),/other machine/u)
    if (during === "made anew after an edit") assert.match(read(f,`${source}/${left}`),/other machine[\s\S]*edit/u)
  }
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
  assert.match(waiting.next,/^"t\/_archive\/mode-proof\/log\.md" holds something/u)
  assert.doesNotMatch(read(f,log),/other machine/u)
  git(f.root,"add","--",log)
  git(f.root,"commit","-qm","mine","--",log)
  const result = await retry(f,CANCEL)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.match(git(f.root,"show",`origin/main:${log}`),/old entry[\s\S]*other machine[\s\S]*mine/u)
})

const edits = (name,change) => other => { const file = path.join(other,source,name); writeFileSync(file,change(readFileSync(file,"utf8"))) }
const adds = (name,text) => other => writeFileSync(path.join(other,source,name),text)
// Another machine's change, and what the archived file then holds (null: it is gone).
const ELSEWHERE = {
  "a note on the card":[edits("task.md",text => `${text}\nother machine\n`),"task.md",/^status: cancelled$[\s\S]*other machine/mu],
  "an edit to another file":[edits("companion.txt",text => `${text}other machine\n`),"companion.txt",/^companion\nother machine\n$/u],
  "a new file":[adds("extra file.txt","other machine\n"),"extra file.txt",/^other machine\n$/u],
  "a new file with a link":[adds("extra.md","[Peer](../peer.md)\n"),"extra.md",/^\[Peer\]\(\.\.\/\.\.\/peer\.md\)\n$/u],
  "bytes that aren't text":[adds("companion.txt",Buffer.from([0xff,0xfe,0x0a])),"companion.txt",/^\ufffd\ufffd\n$/u],
  "words taken out of the log":[edits("log.md",text => text.replace("old entry","")),"log.md",/^(?![\s\S]*old entry)/u],
  "a blank line":[edits("companion.txt",() => "companion\n\n"),"companion.txt",/^companion\n\n$/u],
  "a changed executable bit":[other => chmodSync(path.join(other,source,"companion.txt"),0o755),"companion.txt",/^companion\n$/u],
  "a deleted file":[other => unlinkSync(path.join(other,source,"companion.txt")),"companion.txt",null],
}
const MODES = ["main","feature","own"]
// `main` is pulled here, as Desk's own sync does; another branch only sees it when the archive asks.
async function elsewhereOn(f,mode) {
  if (mode !== "main") return onBranch(f,{own:mode === "own"})
  const change = await onBranch(f,{main:true})
  return edit => { change(edit); git(f.root,"pull","-q","--ff-only") }
}
const onMain = (f,file) => spawnSync("git",["-C",f.root,"show",`${git(f.root,"branch","--show-current").trim() === "main" ? "HEAD" : "origin/main"}:${file}`],{encoding:"utf8"})
for (const [what,[change,name,wanted]] of Object.entries(ELSEWHERE)) for (const mode of MODES)
test(`#4143: ${what} made elsewhere in the old folder is taken into the archive (${mode})`,what.includes("bit") ? posix : {},async () => {
  const f = await openTask({log:true}), elsewhere = await elsewhereOn(f,mode)
  elsewhere(change)
  assertFinished(f,await retry(f,CANCEL))
  const { status, stdout } = onMain(f,`${destination}/${name}`)
  if (wanted === null) assert.notEqual(status,0)
  else assert.match(stdout,wanted)
  assert.equal(existsSync(at(f,`${destination}/${name}`)),wanted !== null)
  if (what.includes("bit")) assert.match(git(f.root,"ls-tree",mode === "main" ? "HEAD" : "origin/main","--",`${destination}/${name}`),/^100755/u)
  assert.equal(git(f.root,"for-each-ref","refs/worktree/desk-archive-took"),"")
})

for (const mode of MODES) test(`#4143: each entry from elsewhere is in the log once, however many retries take them in (${mode})`,async () => {
  for (const withLog of [true,false]) {
    const f = await openTask({log:withLog}), elsewhere = await elsewhereOn(f,mode)
    const entry = n => other => appendFileSync(path.join(other,source,"log.md"),`${n === 1 && !withLog ? "# Log: t/mode-proof\n" : ""}\n## 2026-02-0${n} 00:00\n\nother ${n}\n`)
    elsewhere(entry(1))
    appendFileSync(at(f,companion),"mine\n")
    const waiting = await retry(f,CANCEL)
    await update(f,{log:"since"})
    elsewhere(entry(2))
    assertFinished(f,await saveAsTold(f,waiting,companion))
    assert.deepEqual(onMain(f,log).stdout.match(/^(?:other \d|since)$/gmu).toSorted(),["other 1","other 2","since"])
  }
})

for (const mode of MODES) test(`#4143: the same lines changed here and elsewhere are asked about once (${mode})`,async () => {
  const f = await openTask({log:true})
  for (const name of ["meeting notes.md","both.txt"]) writeFileSync(at(f,`${source}/${name}`),"one\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","notes")
  const elsewhere = await elsewhereOn(f,mode), names = ["meeting notes.md","both.txt"]
  elsewhere(other => { for (const name of names) edits(name,() => "theirs\n")(other); edits("companion.txt",text => `${text}joined\n`)(other) })
  for (const name of names) {
    writeFileSync(at(f,`${destination}/${name}`),"mine\n")
    assert.equal((await desk_save({deskRoot:f.root,input:{paths:[`${destination}/${name}`],message:"mine"},schedulePush() {}})).status,"committed")
  }
  const asked = await retry(f,CANCEL)
  assert.equal(asked.status,"archive_pending")
  assert.equal(asked.route_around.steps.filter(step => step.argv).length,2)
  for (const name of names) for (const said of [asked.next,asked.next_action,asked.publication.reason]) assert.ok(said.includes(`"${source}/${name}"`) && said.includes(`"${destination}/${name}"`),said)
  // The command shows the change when it is copied word for word.
  if (process.platform !== "win32") for (const [,command] of [...asked.next.matchAll(/`(git[^`]+)`/gu)].slice(0,2)) assert.match(spawnSync("sh",["-c",command],{encoding:"utf8"}).stdout,/^\+theirs$/mu)
  assertFinished(f,await retry(f,{input:asked.route_around.steps.at(-1).arguments}))
  for (const name of names) assert.equal(onMain(f,`${destination}/${name}`).stdout,"mine\n")
  assert.equal(onMain(f,companion).stdout,"companion\njoined\n")
})

// Follows what the replies say, word for word, until the archive is no longer waiting. `asked` collects the replies.
async function follow(f,asked = [],calls = 6) {
  let input = CANCEL.input, result
  for (let i = 0; i < calls; i += 1) {
    result = await retry(f,{input})
    if (result.status !== "archive_pending") return result
    asked.push(result.next)
    for (const step of result.route_around.steps) {
      if (step.tool === "desk_save") assert.equal((await desk_save({deskRoot:f.root,input:step.arguments,schedulePush() {}})).status,"committed")
      if (step.tool === "task_archive") input = step.arguments
    }
  }
  return result
}
const put = (f,name,change) => writeFileSync(at(f,`${destination}/${name}`),change(read(f,`${destination}/${name}`)))
const withFiles = async files => {
  const f = await openTask({log:true})
  for (const [name,text] of Object.entries(files)) writeFileSync(at(f,`${source}/${name}`),text)
  git(f.root,"add","-A"); git(f.root,"commit","-qm","files")
  return f
}
const saveHere = async (f,name) => assert.equal((await desk_save({deskRoot:f.root,input:{paths:[`${destination}/${name}`],message:"mine"},schedulePush() {}})).status,"committed")
const about = replies => replies.filter(text => text.startsWith("Somebody ")).length

for (const mode of MODES) test(`#4143: a file changed here and deleted elsewhere is asked about once, and what is here then stands (${mode})`,async () => {
  for (const alsoHere of [false,true]) {
    const f = await openTask({log:true}), elsewhere = await elsewhereOn(f,mode), asked = []
    elsewhere(other => unlinkSync(path.join(other,source,"companion.txt")))
    appendFileSync(at(f,companion),"mine\n")
    await saveHere(f,"companion.txt")
    const reply = await retry(f,CANCEL)
    assert.match(reply.next,/^Somebody deleted "t\/mode-proof\/companion\.txt" after the folder moved/u)
    if (alsoHere) unlinkSync(at(f,companion))
    const result = await follow(f,asked)
    if (alsoHere) { assert.match(JSON.stringify([result,...asked]),/archived/u); continue }
    assertFinished(f,result)
    assert.equal(about(asked),0)
    assert.equal(onMain(f,companion).stdout,"companion\nmine\n")
  }
})

for (const mode of MODES) test(`#4143: what was changed elsewhere survives saving, logging and noting here, however many files wait (${mode})`,async () => {
  const f = await withFiles({"list.md":"one\ntwo\nthree\nfour\n","plan.md":"p1\np2\np3\np4\n"}), elsewhere = await elsewhereOn(f,mode), asked = []
  elsewhere(other => { edits("list.md",text => text.replace("one","THEIRS"))(other); edits("plan.md",text => text.replace("p4","p4 theirs"))(other) })
  if (mode !== "main") { await update(f,{log:"since"}); await update(f,{note:"a note"}) }
  put(f,"list.md",text => text.replace("one","MINE"))
  put(f,"plan.md",text => text.replace("p1","p1 mine"))
  assertFinished(f,await follow(f,asked))
  assert.equal(about(asked),1,asked.join("\n"))
  assert.match(asked.find(text => text.startsWith("Somebody ")),/list\.md/u)
  assert.equal(onMain(f,`${destination}/list.md`).stdout,"MINE\ntwo\nthree\nfour\n")
  assert.equal(onMain(f,`${destination}/plan.md`).stdout,"p1 mine\np2\np3\np4 theirs\n")
})

for (const mode of MODES) test(`#4143: lines and notes from two pushes arrive once and in order while a file waits (${mode})`,async () => {
  const f = await withFiles({"list.md":"one\n"}), elsewhere = await elsewhereOn(f,mode)
  const push = n => elsewhere(other => { edits("list.md",text => `${text}theirs ${n}\n`)(other); if (n === 1) edits("companion.txt",text => `${text}c1\n`)(other) })
  push(1)
  put(f,"list.md",text => `${text}mine\n`)
  await saveHere(f,"list.md")
  put(f,"companion.txt",text => `draft\n${text}`)
  assert.equal((await retry(f,CANCEL)).status,"archive_pending")
  if (mode !== "main") push(2)
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,`${destination}/list.md`).stdout,mode === "main" ? "one\ntheirs 1\nmine\n" : "one\ntheirs 1\ntheirs 2\nmine\n")
  assert.equal(onMain(f,companion).stdout,"draft\ncompanion\nc1\n")
})

for (const mode of MODES) test(`#4143: a log both sides began has one heading and each entry once (${mode})`,async () => {
  for (const heading of ["# Log: t/mode-proof\n","# Log: t/mode-proof\n\nIts own words.\n",""]) {
    const f = await openTask(), elsewhere = await elsewhereOn(f,mode)
    elsewhere(adds("log.md",`${heading}\n## 2026-02-01 00:00\n\nother 1\n`))
    await update(f,{log:"since"})
    assertFinished(f,await follow(f))
    const text = onMain(f,log).stdout
    assert.deepEqual(text.match(/^(?:other 1|since|# Log: .*|Its own words\.)$/gmu).toSorted(),["# Log: t/mode-proof",...heading.includes("own") ? ["Its own words."] : [],"other 1","since"],text)
  }
})

test("#4143: what an undone archive had taken in is still in the next one",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f,{own:true})
  elsewhere(otherEntry)
  appendFileSync(at(f,companion),"draft\n")
  assert.equal((await retry(f,CANCEL)).status,"archive_pending")
  assert.notEqual(git(f.root,"for-each-ref","refs/worktree/desk-archive-took"),"")
  await removeTree(at(f,destination))
  git(f.root,"checkout","--",source)
  assertFinished(f,await follow(f))
  assert.match(onMain(f,log).stdout,/other machine/u)
})

for (const mode of MODES) test(`#4143: a symbolic link made, pointed elsewhere or deleted there is taken in as one (${mode})`,posix,async () => {
  const f = await openTask({log:true})
  for (const name of ["kept","turned","gone","mine","text"]) symlinkSync("companion.txt",at(f,`${source}/${name}`))
  git(f.root,"add","-A"); git(f.root,"commit","-qm","links")
  const elsewhere = await elsewhereOn(f,mode), asked = []
  elsewhere(other => {
    const link = (name,to) => { if (name !== "made") unlinkSync(path.join(other,source,name)); if (to) symlinkSync(to,path.join(other,source,name)) }
    link("made","log.md"); link("turned","log.md"); link("gone"); link("mine","log.md")
    unlinkSync(path.join(other,source,"text")); writeFileSync(path.join(other,source,"text"),"now text\n")
  })
  unlinkSync(at(f,`${destination}/mine`)); symlinkSync("task.md",at(f,`${destination}/mine`))
  assertFinished(f,await follow(f,asked))
  assert.equal(about(asked),1,asked.join("\n"))
  const held = name => onMain(f,`${destination}/${name}`).stdout
  assert.deepEqual(["kept","turned","made","mine","text","gone"].map(held),["companion.txt","log.md","log.md","task.md","now text\n",""])
})

for (const mode of ["feature","own"]) test(`#4143: a file Git ignores here and has there is asked about once and never overwritten (${mode})`,async () => {
  const f = await openTask({log:true})
  writeFileSync(at(f,".gitignore"),"*.tmp\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","ignore")
  const elsewhere = await elsewhereOn(f,mode), asked = []
  writeFileSync(at(f,`${destination}/x.tmp`),"here\n")
  elsewhere(other => { writeFileSync(path.join(other,source,"x.tmp"),"there\n"); git(other,"add","-f",`${source}/x.tmp`) })
  assert.match((await follow(f,asked)).status,/^archived$/u,asked.join("\n"))
  assert.equal(about(asked),1)
  assert.equal(read(f,`${destination}/x.tmp`),"here\n")
})

test("#4143: a file written or edited here while the retry takes in the same one is never overwritten or deleted",async () => {
  const CASES = {
    "made here":[adds("extra.txt","theirs\n"),"extra.txt",args => args.includes("--filters") && args.at(-2) === `--path=${destination}/extra.txt`],
    "edited here":[edits("companion.txt",text => `${text}theirs\n`),"companion.txt",args => args.includes("--filters") && args.at(-2) === `--path=${companion}`],
    "edited here, deleted there":[other => unlinkSync(path.join(other,source,"companion.txt")),"companion.txt",(args,sha) => args.includes("cat-file") && args.at(-1) === sha],
  }
  for (const [what,[change,name,when]] of Object.entries(CASES)) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f), sha = git(f.root,"rev-parse",`HEAD:${source}/companion.txt`).trim()
    elsewhere(change)
    let done = false
    const result = await retry(f,{...CANCEL,spawnGit(command,args,options) {
      const answer = spawnSync(command,args,options)
      if (!done && when(args,sha)) { done = true; appendFileSync(at(f,`${destination}/${name}`),"my text\n") }
      return answer
    }})
    assert.ok(done,what)
    assert.equal(result.status,"archive_pending",what)
    assert.match(read(f,`${destination}/${name}`),/my text/u,what)
    assertFinished(f,await follow(f))
    assert.match(onMain(f,`${destination}/${name}`).stdout,/my text/u,what)
  }
})

test("#4143: a retry cut off while it takes a change in is finished by the next one, with nothing twice",async () => {
  for (const cut of ["-next","--filters"]) {
    const f = await withFiles({"list.md":"one\n"}), elsewhere = await onBranch(f,{own:true})
    const push = n => elsewhere(other => { edits("list.md",text => `${text}theirs ${n}\n`)(other); edits("companion.txt",text => `${text}c${n}\n`)(other) })
    push(1)
    put(f,"list.md",text => `${text}mine\n`)
    await saveHere(f,"list.md")
    let done = false
    await retry(f,{...CANCEL,spawnGit(command,args,options) {
      const answer = spawnSync(command,args,options)
      if (!done && args.some(arg => arg.endsWith(cut)) && (cut !== "-next" || args.includes("update-ref"))) { done = true; throw new Error("cut off") }
      return answer
    }}).catch(error => assert.match(error.message,/cut off/u))
    assert.ok(done,cut)
    push(2)
    assertFinished(f,await follow(f))
    assert.equal(onMain(f,`${destination}/list.md`).stdout,"one\ntheirs 1\ntheirs 2\nmine\n",cut)
    assert.equal(onMain(f,companion).stdout,"companion\nc1\nc2\n",cut)
    assert.equal(git(f.root,"for-each-ref","refs/worktree/desk-archive-took"),"")
  }
})

test("#4143: an archive another machine finished meanwhile is finished here too",async () => {
  for (const own of [false,true]) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f,{own})
    elsewhere(other => {
      mkdirSync(path.join(other,"t/_archive"),{recursive:true})
      git(other,"mv",source,destination)
      const file = path.join(other,card)
      writeFileSync(file,readFileSync(file,"utf8").replace("status: processing","status: cancelled").replace(/^updated:.*$/mu,"updated: 2026-12-28T00:00:00Z"))
    })
    const result = await retry(f,CANCEL)
    assert.match(result.status,/archived$/u,result.publication?.reason)
    assert.equal(git(f.root,"status","--porcelain"),"")
  }
})

test("#4143: without Desk's record of the stopped archive, what was done elsewhere still comes in",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f), dir = path.join(resolveDeskStateDir(),"pending-captures")
  for (const name of readdirSync(dir)) if (readFileSync(path.join(dir,name),"utf8").includes(JSON.stringify(git(f.root,"rev-parse","--show-toplevel").trim()))) unlinkSync(path.join(dir,name))
  elsewhere(edits("companion.txt",text => `${text}other machine\n`))
  const result = await retry(f,CANCEL)
  assertFinished(f,result.route_around?.steps.some(step => step.tool === "desk_save") ? await saveAsTold(f,result,card) : result)
  assert.equal(onMain(f,companion).stdout,"companion\nother machine\n")
})

test("#4143: a change pushed while the archive runs is taken in by the next call",async () => {
  for (const own of [false,true]) for (const change of [adds("extra.txt","other machine\n"),edits("companion.txt",text => `${text}other machine\n`),other => unlinkSync(path.join(other,source,"companion.txt"))]) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f,{own})
    let pushed = false
    const again = await retry(f,{...CANCEL,spawnGit(command,args,options) {
      if (!pushed && args.includes("--index-info")) { pushed = true; elsewhere(change) }
      return spawnSync(command,args,options)
    }})
    assert.equal(again.status,"archive_pending")
    assert.match(again.next,/^Call task_archive again/u)
    assertFinished(f,await retry(f,{input:again.route_around.steps.at(-1).arguments}))
    assert.equal(git(f.root,"diff","HEAD","origin/main","--",destination),"")
  }
})

test("#4143: an old folder that came back with somebody's file names it, and finishes once it is moved",async () => {
  const f = await stopped(await openTask())
  mkdirSync(at(f,source))
  writeFileSync(at(f,`${source}/kept.txt`),"kept\n")
  await assert.rejects(retry(f,CANCEL),/Move "t\/mode-proof\/kept\.txt" to "t\/_archive\/mode-proof\/kept\.txt"/u)
  renameSync(at(f,`${source}/kept.txt`),at(f,`${destination}/kept.txt`))
  assertFinished(f,await saveAsTold(f,await retry(f,CANCEL),`${destination}/kept.txt`))
  // One the archive has already is never to be replaced.
  const both = await stopped(await openTask())
  mkdirSync(at(both,source))
  writeFileSync(at(both,`${source}/companion.txt`),"draft\n")
  await assert.rejects(retry(both,CANCEL),/Copy what should stay of "t\/mode-proof\/companion\.txt" into "t\/_archive\/mode-proof\/companion\.txt", which is already there, and delete "t\/mode-proof\/companion\.txt"/u)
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

for (const mode of MODES) test(`#4143: a file already taken in when a retry stopped can be edited before the next one (${mode})`,async () => {
  for (const killed of [false,true]) {
    const f = await withFiles({"list.md":"one\ntwo\n","plan.md":"p1\np2\n"}), elsewhere = await elsewhereOn(f,mode)
    elsewhere(other => { edits("list.md",text => `${text}theirs\n`)(other); edits("plan.md",text => `${text}theirs\n`)(other) })
    let stopped = false
    const spawnGit = (command,args,options) => {
      const answer = spawnSync(command,args,options)
      if (!stopped && args.includes("--filters") && args.some(arg => arg.endsWith("plan.md"))) {
        stopped = true
        if (killed) throw new Error("stopped here")
        put(f,"plan.md",text => `mine\n${text}`)
      }
      return answer
    }
    await retry(f,{...CANCEL,spawnGit}).catch(error => assert.match(error.message,/stopped here/u))
    assert.equal(stopped,true)
    put(f,"list.md",text => text.replace("two\n","two\nmine\n"))
    assertFinished(f,await follow(f))
    assert.equal(onMain(f,`${destination}/list.md`).stdout,"one\ntwo\nmine\ntheirs\n")
    assert.equal(onMain(f,`${destination}/plan.md`).stdout,`${killed ? "" : "mine\n"}p1\np2\ntheirs\n`)
  }
})

for (const mode of MODES) test(`#4143: a file there and a folder here of one name are both kept (${mode})`,async () => {
  for (const [theirs,mine] of [["notes/a.md","notes"],["notes","notes/a.md"],["notes/a.md","notes/a.md/b.md"]]) {
    const f = await openTask(), elsewhere = await elsewhereOn(f,mode)
    const write = (root,name,text) => { mkdirSync(path.dirname(path.join(root,name)),{recursive:true}); writeFileSync(path.join(root,name),text) }
    elsewhere(other => write(other,`${source}/${theirs}`,"theirs\n"))
    write(f.root,`${destination}/${mine}`,"mine\n")
    const stands = theirs === "notes/a.md" && mine !== "notes" ? "notes/a.md" : "notes"
    const reply = await retry(f,CANCEL)
    assert.equal(reply.status,"archive_pending")
    assert.ok(reply.next.startsWith(`Move ${JSON.stringify(`${destination}/${stands}`)} to another name.`),reply.next)
    renameSync(at(f,`${destination}/${stands}`),at(f,`${destination}/mine`))
    assertFinished(f,await follow(f))
    assert.equal(onMain(f,`${destination}/${theirs}`).stdout,"theirs\n")
    assert.equal(onMain(f,`${destination}/mine${mine.slice(stands.length)}`).stdout,"mine\n")
  }
})

test("#4143: an empty folder doesn't stand in the way of a file from there, and the clash reply says how to drop a file",async () => {
  const f = await withFiles({"list.md":"one\n"}), elsewhere = await elsewhereOn(f,"feature")
  elsewhere(other => { edits("list.md",() => "THEIRS\n")(other); writeFileSync(path.join(other,source,"notes"),"theirs\n") })
  mkdirSync(at(f,`${destination}/notes`))
  put(f,"list.md",() => "MINE\n")
  await saveHere(f,"list.md")
  const reply = await retry(f,CANCEL)
  assert.match(reply.next,/To drop a file, archive it first and then delete it/u)
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,`${destination}/notes`).stdout,"theirs\n")
})
