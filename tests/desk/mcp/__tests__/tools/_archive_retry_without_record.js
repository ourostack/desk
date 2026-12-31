// A stopped archive is finished even when Desk's own record of it is lost (#4239).
import assert from "node:assert/strict"
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { git, retry } from "./_archive_state_helpers.js"
import { removeTree } from "../_remove_tree.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { CANCEL, MODES, adds, assertFinished, at, card, committed, companion, destination, edits, elsewhereOn, follow, forgetRecord, log, onMain, openTask, put, read, source, stopped, update, withFiles } from "./_archive_retry_helpers.js"
import { realGit } from "./_real_git.js"

// The tests, given to `test` one by one: a Windows machine needs them in several files (archive_retry_without_record_part1.test.js and on).
export function tests(test) {
const entry = text => other => appendFileSync(path.join(other,source,"log.md"),`\n## 2026-02-02 00:00\n\n${text}\n`)
const count = (text,part) => text.split(part).length - 1
const save = (f,...paths) => desk_save({deskRoot:f.root,input:{paths,message:"as told"},schedulePush() {}})
const stamp = (f,file,created) => writeFileSync(at(f,file),read(f,file).replace(/^created: .*$/mu,`created: ${created}`))

for (const mode of MODES) for (const since of [false,true])
test(`#4239: an entry pushed to the old folder is in the archived log once${since ? ", beside one written here since" : ""} (${mode})`,async () => {
  const f = await openTask({log:true}), elsewhere = await elsewhereOn(f,mode)
  forgetRecord(f)
  elsewhere(entry("other machine"))
  if (since) assert.equal((await update(f,{log:"written since"})).status,"logged")
  assertFinished(f,await follow(f))
  const text = onMain(f,log).stdout
  assert.equal(count(text,"other machine"),1)
  assert.equal(count(text,"old entry"),1)
  assert.equal(count(text,"written since"),since ? 1 : 0)
  assert.equal(existsSync(at(f,source)),false)
  assert.equal(git(f.root,"for-each-ref","refs/worktree/desk-archive-took"),"")
})

test("#4067: a default branch that is a name for another one still gives the archive the other machine's change",async () => {
  const f = await openTask(), elsewhere = await elsewhereOn(f,"feature")
  git(f.root,"pack-refs","--all")
  git(f.root,"update-ref","refs/remotes/origin/trunk","refs/remotes/origin/main")
  git(f.root,"symbolic-ref","refs/remotes/origin/main","refs/remotes/origin/trunk")
  elsewhere(edits("companion.txt",() => "theirs\n"))
  assertFinished(f,await follow(f))
  assert.equal(read(f,companion),"theirs\n")
})

test("#4067: finishing an archive holds no more of a large file in memory for each version it has",async () => {
  setFlagsFromString("--expose-gc")
  const collect = runInNewContext("gc"), size = 2 * 1024 * 1024
  const held = () => { collect(); collect(); return process.memoryUsage().arrayBuffers }
  const peak = async versions => {
    const f = await openTask()
    for (let i = 0; i < versions; i += 1) {
      writeFileSync(at(f,`${source}/video.bin`),Buffer.alloc(size,i + 1))
      git(f.root,"add","-A"); git(f.root,"commit","-qm",`version ${i}`)
    }
    const elsewhere = await elsewhereOn(f,"main")
    forgetRecord(f)
    elsewhere(adds("video.bin",Buffer.alloc(size,99)))
    const before = held()
    let most = 0, reads = 0
    assertFinished(f,await follow(f,[],6,{spawnGit(command,args,options) {
      const answer = realGit(command,args,options)
      if (args.includes("cat-file") && answer.stdout.length === size) { reads += 1; most = Math.max(most,held() - before) }
      return answer
    }}))
    return {most,reads}
  }
  const few = await peak(2), many = await peak(6)
  assert.ok(many.reads > few.reads,"more versions are read")
  assert.ok(many.most < few.most + 2 * size,`${few.most} with 2 versions, ${many.most} with 6`)
})

for (const mode of MODES)
test(`#4239: every other change made there comes in too, whatever the archive had already written (${mode})`,async () => {
  const f = await withFiles({"list.md":"[Peer](../peer.md)\none\n","plan.txt":"p1\np2\np3\n","photo.bin":Buffer.from([0xff,0xfe,0x00]),"drop.txt":"drop\n"})
  // Older versions, so that there is something to choose from.
  for (const text of ["first\n","second\n"]) { writeFileSync(at(f,`${source}/plan.txt`),`p1\n${text}p3\n`); git(f.root,"commit","-qam",text.trim()) }
  // One has no such folder: the task had another name for a while.
  for (const [from,to] of [[source,"t/away"],["t/away",source]]) { git(f.root,"mv",from,to); git(f.root,"commit","-qm",`to ${to}`) }
  const elsewhere = await elsewhereOn(f,mode)
  forgetRecord(f)
  elsewhere(other => {
    edits("list.md",text => `${text}theirs\n`)(other)
    edits("plan.txt",text => `${text}theirs\n`)(other)
    edits("task.md",text => `${text}\ntheirs\n`)(other)
    adds("photo.bin",Buffer.from([0xff,0xfe,0x01]))(other)
    adds("new.txt","theirs\n")(other)
    unlinkSync(path.join(other,source,"drop.txt"))
  })
  put(f,"plan.txt",text => `mine\n${text}`)
  assertFinished(f,await follow(f))
  const held = name => onMain(f,`${destination}/${name}`)
  assert.equal(held("list.md").stdout,"[Peer](../../peer.md)\none\ntheirs\n")
  assert.equal(held("plan.txt").stdout,"mine\np1\nsecond\np3\ntheirs\n")
  assert.equal(count(held("task.md").stdout,"theirs"),1)
  assert.equal(held("new.txt").stdout,"theirs\n")
  assert.deepEqual([...readFileSync(at(f,`${destination}/photo.bin`))],[0xff,0xfe,0x01])
  assert.notEqual(held("drop.txt").status,0)
})

test("#4239: a record lost halfway through a retry leaves nothing out",async () => {
  const f = await withFiles({"list.md":"one\n","plan.md":"p1\n"}), elsewhere = await elsewhereOn(f,"main")
  forgetRecord(f)
  elsewhere(other => { edits("list.md",text => `${text}theirs\na\nb\nc\n`)(other); edits("plan.md",text => `${text}theirs\n`)(other) })
  let stoppedHere = false
  await assert.rejects(retry(f,{...CANCEL,spawnGit(command,args,options) {
    if (!stoppedHere && args.includes("--filters") && args.some(arg => arg.endsWith("plan.md"))) { stoppedHere = true; throw new Error("stopped here") }
    return realGit(command,args,options)
  }}),/stopped here/u)
  assert.equal(read(f,`${destination}/list.md`),"one\ntheirs\na\nb\nc\n")
  assertFinished(f,await follow(f))
  assert.equal(committed(f,`${destination}/list.md`),"one\ntheirs\na\nb\nc\n")
  assert.equal(committed(f,`${destination}/plan.md`),"p1\ntheirs\n")
})

// An archived task whose name a new one has since taken. `created` is the new one's.
async function reused(created) {
  const f = await openTask({log:true})
  stamp(f,`${source}/task.md`,"'2026-01-01T10:00:00Z'")
  git(f.root,"commit","-qam","first task")
  const held = at(f,".git/held")
  cpSync(f.source,held,{recursive:true})
  assertFinished(f,await retry(f,CANCEL))
  renameSync(held,f.source)
  stamp(f,`${source}/task.md`,created)
  writeFileSync(at(f,companion.replace("_archive/","")),"second task\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","second task")
  return f
}
const archiveAs = (f,slug) => task_archive({deskRoot:f.root,input:{track:"t",slug,outcome:"cancelled"},schedulePush() {}})
async function renamed(f) {
  if (!existsSync(f.source)) git(f.root,"restore","--source=HEAD","--",source)
  renameSync(f.source,at(f,"t/second"))
  assert.equal((await save(f,source,"t/second")).status,"committed")
  assert.equal((await archiveAs(f,"second")).status,"archived")
  assert.equal(committed(f,"t/_archive/second/companion.txt"),"second task\n")
  assert.equal(committed(f,companion),"companion\n")
  assert.equal(git(f.root,"status","--porcelain"),"")
}
for (const gone of [false,true])
test(`#4239: another task's archive is never joined or overwritten${gone ? ", when the folder is gone from the disk" : ""}, and the step given works`,async () => {
  const f = await reused("'2026-01-02T10:00:00Z'"), tree = () => git(f.root,"ls-tree","-r","HEAD")
  if (gone) await removeTree(f.source)
  const before = [tree(),read(f,card),git(f.root,"status","--porcelain")]
  await assert.rejects(retry(f,CANCEL),error => {
    assert.equal(error.code,"task_archive_archive_holds_a_different_task")
    assert.match(error.message,gone ? /Copy "t\/mode-proof" back from the last commit under another name/u : /Move "t\/mode-proof" to another name/u)
    return true
  })
  assert.deepEqual([tree(),read(f,card),git(f.root,"status","--porcelain")],before)
  await renamed(f)
})

for (const [what,created] of Object.entries({"only have the day":"2026-01-01","don't say when they were made":"soon"}))
test(`#4239: cards that ${what} can't show one task, so both ways on are given and both work`,async () => {
  const other = await reused(created)
  stamp(other,card,created)
  git(other.root,"commit","-qam","older cards")
  await assert.rejects(retry(other,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  await renamed(other)
  // The same task: an archive that stopped, and the folder came back.
  const f = await openTask({log:true})
  stamp(f,`${source}/task.md`,created)
  git(f.root,"commit","-qam","older card")
  const elsewhere = await elsewhereOn(f,"main")
  forgetRecord(f)
  elsewhere(entry("other machine"))
  writeFileSync(at(f,`${source}/unsaved.txt`),"unsaved\n")
  await assert.rejects(retry(f,CANCEL),/leave both folders as they are and run it again, and they are joined/u)
  // Run again as told, the unsaved file is named before anything is joined.
  await assert.rejects(retry(f,CANCEL),/Move "t\/mode-proof\/unsaved\.txt" to "t\/_archive\/mode-proof\/unsaved\.txt"/u)
  renameSync(at(f,`${source}/unsaved.txt`),at(f,`${destination}/unsaved.txt`))
  assertFinished(f,await follow(f))
  assert.equal(count(committed(f,log),"other machine"),1)
  assert.equal(count(committed(f,log),"old entry"),1)
  assert.equal(committed(f,companion),"companion\n")
  assert.equal(committed(f,`${destination}/unsaved.txt`),"unsaved\n")
})

for (const mode of ["main","feature"]) for (const since of [false,true])
test(`#4239: a pull that brings back one file of the folder costs the task nothing once the step is followed${since ? ", with a Desk entry since" : ""} (${mode})`,async () => {
  const f = await withFiles({"list.md":"one\ntwo\n"})
  stamp(f,`${source}/task.md`,"2026-01-01")
  git(f.root,"commit","-qam","older card")
  const elsewhere = await elsewhereOn(f,mode)
  if (since) await update(f,{log:"since"})
  elsewhere(edits("task.md",text => `${text}\nOne more thing to know.\n`))
  if (mode === "feature") git(f.root,"pull","-q","--no-rebase","--no-edit","origin","main")
  assert.deepEqual(readdirSync(f.source),["task.md"])
  await assert.rejects(retry(f,CANCEL),/leave both folders as they are and run it again, and they are joined/u)
  assert.equal((await follow(f)).status,"archived")
  const there = name => onMain(f,`${destination}/${name}`).stdout
  assert.equal(there("list.md"),"one\ntwo\n")
  assert.equal(there("companion.txt"),"companion\n")
  assert.equal(count(there("log.md"),"old entry"),1)
  assert.equal(count(there("log.md"),"since"),since ? 1 : 0)
  assert.equal(count(there("task.md"),"One more thing to know."),1)
  assert.equal(existsSync(f.source),false)
})

test("#4239: a card nobody can read says nothing about which task it is",async () => {
  const f = await stopped(await openTask({log:true}))
  forgetRecord(f)
  git(f.root,"restore","--source=HEAD","--",source)
  writeFileSync(at(f,card),"---\ncreated: [\n---\n")
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  unlinkSync(at(f,card))
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
})

test("#4239: an unsaved file in the folder that came back is named, and nothing is lost",async () => {
  const f = await stopped(await openTask({log:true}))
  forgetRecord(f)
  git(f.root,"restore","--source=HEAD","--",source)
  writeFileSync(at(f,`${source}/mine.txt`),"mine\n")
  await assert.rejects(retry(f,CANCEL),/Move "t\/mode-proof\/mine\.txt" to "t\/_archive\/mode-proof\/mine\.txt"/u)
  renameSync(at(f,`${source}/mine.txt`),at(f,`${destination}/mine.txt`))
  assertFinished(f,await follow(f))
  assert.equal(committed(f,`${destination}/mine.txt`),"mine\n")
})

// With only the record lost, the commit kept in the checkout still says where the archive began, so nothing has to be guessed.
for (const lost of [false,true]) for (const mode of MODES)
test(`#4239: what each side did since is told apart${lost ? " without the record" : ""} (${mode})`,async () => {
  const f = await withFiles({"list.md":"one\ntwo\n","plan.md":"p1\np2\n"})
  writeFileSync(at(f,`${source}/plan.md`),"p1\np2\nwrong line\n")
  git(f.root,"commit","-qam","the last commit before it")
  const elsewhere = await elsewhereOn(f,mode)
  if (lost) forgetRecord(f,{began:true})
  // Theirs looks more like the archived folder than the commit it was moved from does.
  elsewhere(other => { edits("task.md",text => text.replace(/^status:.*$/mu,"status: cancelled"))(other); edits("list.md",text => `${text}theirs\n`)(other) })
  put(f,"plan.md",text => text.replace("wrong line\n",""))
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,`${destination}/list.md`).stdout,"one\ntwo\ntheirs\n")
  assert.equal(onMain(f,`${destination}/plan.md`).stdout,"p1\np2\n")
  assert.equal(git(f.root,"for-each-ref","refs/worktree/desk-archive-took"),"")
})

for (const lost of [false,true])
test(`#4239: a date somebody corrects on the card, here or there, never joins or loses anything${lost ? " without the record" : ""}`,async () => {
  for (const there of [false,true]) {
    const f = await openTask({log:true}), elsewhere = await elsewhereOn(f,"main"), corrected = "'2025-12-30T09:00:00Z'"
    if (lost) forgetRecord(f,{began:true})
    if (there) {
      elsewhere(edits("task.md",text => text.replace(/^created: .*$/mu,`created: ${corrected}`)))
      // Somebody who starts a second task by copying the card changes no more than that, so this one is asked about.
      await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
      await removeTree(f.source)
    } else stamp(f,card,corrected)
    assertFinished(f,await follow(f))
    assert.match(committed(f,card),/^created: '?2025-12-30T09:00:00Z'?$/mu)
  }
})

for (const finished of [true,false]) for (const twin of [false,true])
test(`#4239: a second task of the name${twin ? " whose card says the same" : ""} is asked about when ${finished ? "one commit also finished the first one's archive" : "only that one was saved"}`,async () => {
  for (const mode of ["main","feature"]) {
    const f = await openTask({log:true})
    await elsewhereOn(f,mode)
    mkdirSync(f.source)
    writeFileSync(at(f,`${source}/task.md`),twin ? committed(f,`${source}/task.md`).replace(/^(created|updated): .*$/gmu,"$1: '2026-01-05T09:00:00Z'")
      : "---\nschema_version: 1\ntitle: A second one\nstatus: done\ncreated: '2026-01-05T09:00:00Z'\nupdated: '2026-01-05T09:00:00Z'\n---\n")
    writeFileSync(at(f,`${source}/companion.txt`),"the second one's\n")
    git(f.root,"add","-A",...(finished ? [] : ["--",source]))
    git(f.root,"commit","-qm","second task",...(finished ? [] : ["--",source]))
    const first = read(f,companion)
    await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
    assert.equal(read(f,companion),first)
    assert.equal(read(f,`${source}/companion.txt`),"the second one's\n")
  }
})

for (const [what,first,second] of [
  ["a copied card with only its date changed","'2026-01-01T10:00:00Z'","'2026-01-05T09:00:00Z'"],
  ["a card with the same day, written another way","2026/01/01","2026/01/01"],
]) test(`#4239: a second task made from ${what} is asked about`,async () => {
  const f = await openTask({log:true})
  stamp(f,`${source}/task.md`,first)
  git(f.root,"commit","-qam","dated")
  const copied = read(f,`${source}/task.md`)
  await stopped(f)
  mkdirSync(f.source)
  writeFileSync(at(f,`${source}/task.md`),copied.replace(/^created: .*$/mu,`created: ${second}`) + (first === second ? "\nThe second one's words.\n" : ""))
  writeFileSync(at(f,`${source}/companion.txt`),"the second one's\n")
  git(f.root,"add","-A","--",source); git(f.root,"commit","-qm","second task","--",source)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  assert.equal(read(f,companion),"companion\n")
})

test("#4239: a second task's card saved beside the first one's log is asked about",async () => {
  const f = await stopped(await openTask({log:true})), first = read(f,companion)
  mkdirSync(f.source)
  writeFileSync(at(f,`${source}/task.md`),committed(f,`${source}/task.md`).replace(/^(created|updated): .*$/gmu,"$1: '2026-01-05T09:00:00Z'"))
  writeFileSync(at(f,`${source}/companion.txt`),"the second one's\n")
  await save(f,`${source}/task.md`,`${source}/companion.txt`)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  assert.equal(read(f,companion),first)
})

test("#4239: a second older task with the same title is asked about when its card says something else",async () => {
  for (const created of ["created: 2026-01-01\n",""]) {
    const f = await openTask({log:true})
    writeFileSync(at(f,`${source}/task.md`),read(f,`${source}/task.md`).replace(/^created: .*\n/mu,created))
    git(f.root,"commit","-qam","older card")
    const first = read(f,`${source}/task.md`)
    await stopped(f)
    mkdirSync(f.source)
    writeFileSync(at(f,`${source}/task.md`),`${first}\nThe second one's words.\n`)
    writeFileSync(at(f,`${source}/companion.txt`),"the second one's\n")
    git(f.root,"add","-A","--",source); git(f.root,"commit","-qm","second task","--",source)
    await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
    assert.equal(read(f,companion),"companion\n")
  }
})

for (const answered of [false,true]) for (const renamed of answered ? [false,true] : [false])
test(`#4239: files a second task left when its card moved on are asked about${answered ? ", also after an answer about the card" : ""}${renamed ? " and with a new title" : ""}`,async () => {
  const f = await openTask({log:true})
  // The first task's archive is finished, or, for the answer, only stopped.
  await stopped(f)
  if (!answered) { git(f.root,"add","-A"); git(f.root,"commit","-qm","finished by hand") }
  mkdirSync(f.source)
  writeFileSync(at(f,`${source}/task.md`),read(f,card).replace(/^title: .*$/mu,"title: Second").replace(/^created: .*$/mu,"created: 2026-01-05"))
  for (const name of ["companion.txt","more.md"]) writeFileSync(at(f,`${source}/${name}`),"the second one's\n")
  git(f.root,"add","-A","--",source); git(f.root,"commit","-qm","second task","--",source)
  if (answered) await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  mkdirSync(at(f,"t/second"))
  git(f.root,"mv",`${source}/task.md`,"t/second/task.md")
  if (renamed) { writeFileSync(at(f,"t/second/task.md"),read(f,"t/second/task.md").replace(/^title: .*$/mu,"title: Another")); git(f.root,"add","--","t/second") }
  git(f.root,"commit","-qm","moved on","--","t/second",`${source}/task.md`)
  await removeTree(f.source)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  assert.equal(read(f,companion),"companion\n")
  assert.equal(existsSync(at(f,`${destination}/more.md`)),false)
})

for (const mode of ["main","feature"])
test(`#4239: a change pulled into the old folder after its card was saved out comes in without a question (${mode})`,async () => {
  const f = await withFiles({"list.md":"one\n"}), elsewhere = await elsewhereOn(f,mode)
  assert.equal((await save(f,card,`${source}/task.md`)).status,"committed")
  if (mode === "main") git(f.root,"push","-q","origin","main")
  elsewhere(edits("list.md",text => `${text}theirs\n`))
  if (mode === "feature") git(f.root,"pull","-q","--no-rebase","--no-edit","origin","main")
  assert.equal((await follow(f)).status,"archived")
  assert.equal(onMain(f,`${destination}/list.md`).stdout,"one\ntheirs\n")
})

test("#4239: an exact date written another way elsewhere is the same date",async () => {
  const f = await openTask()
  stamp(f,`${source}/task.md`,"'2026-01-01T10:00:00Z'")
  git(f.root,"commit","-qam","dated")
  const elsewhere = await elsewhereOn(f,"main")
  elsewhere(edits("task.md",text => text.replace(/^created: .*$/mu,"created: 2026-01-01T10:00:00Z")))
  assertFinished(f,await follow(f))
})

test("#4239: an archived folder without a card is asked about before anything is written there",async () => {
  const f = await openTask({log:true})
  mkdirSync(f.destination,{recursive:true})
  writeFileSync(at(f,companion),"somebody's\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","a folder without a card")
  await removeTree(f.source)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  assert.equal(read(f,companion),"somebody's\n")
  assert.equal(existsSync(at(f,card)),false)
})

test("#4239: files somebody puts at the old place of an archived task, without a card, are asked about first",async () => {
  const f = await withFiles({"list.md":"one\n"})
  mkdirSync(path.dirname(f.destination),{recursive:true})
  renameSync(f.source,f.destination)
  git(f.root,"add","-A"); git(f.root,"commit","-qm","archived by hand")
  mkdirSync(f.source)
  for (const name of ["list.md","more.md"]) writeFileSync(at(f,`${source}/${name}`),"another task's\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","another task's files")
  await removeTree(f.source)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  assert.equal(read(f,`${destination}/list.md`),"one\n")
  assert.equal(existsSync(at(f,`${destination}/more.md`)),false)
})

for (const [what,created] of [["only the day","2026-01-01"],["an exact date","'2026-01-01T10:00:00Z'"]]) for (const withLog of [true,false])
test(`#4239: an older card with ${what}${withLog ? "" : " and no log"} isn't asked about when Desk or a person rewrites its title elsewhere`,async () => {
  for (const [title,gone] of [['"Mode"',false],["Mode, reworded",true]]) {
    const f = await openTask({log:withLog})
    stamp(f,`${source}/task.md`,created)
    writeFileSync(at(f,`${source}/task.md`),`${read(f,`${source}/task.md`).replace(/^title: .*$/mu,"title: Mode").trimEnd()}\n\nWhat it is for.\n`)
    git(f.root,"commit","-qam","older card")
    const elsewhere = await elsewhereOn(f,"main")
    elsewhere(edits("task.md",text => text.replace(/^title: .*$/mu,`title: ${title}`).replace(/^status: .*$/mu,"status: validating")))
    if (gone) await removeTree(f.source)
    // The two edits of the card may still have to be joined by hand, which is said without any doubt about whose card it is.
    assert.doesNotMatch(`${(await retry(f,CANCEL)).next}`,/hold the same task/u)
  }
})

test("#4239: a folder moved by hand with every file as it was, a link included, is archived without a question",{skip:process.platform === "win32" && "this needs symbolic links"},async () => {
  for (const instead of [false,true]) {
    const f = await openTask({log:true})
    stamp(f,`${source}/task.md`,"2026-01-01")
    symlinkSync("companion.txt",at(f,`${source}/link`))
    git(f.root,"add","-A"); git(f.root,"commit","-qm","older card")
    mkdirSync(path.dirname(f.destination),{recursive:true})
    renameSync(f.source,f.destination)
    if (!instead) { assertFinished(f,await follow(f)); continue }
    // A folder where a file was isn't that file.
    unlinkSync(at(f,companion))
    mkdirSync(at(f,companion))
    await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  }
})

for (const gone of [false,true])
test(`#4239: an old record doesn't let a new task of the name into the archive somebody finished by hand${gone ? ", with its folder gone" : ""}`,async () => {
  const f = await openTask({log:true})
  stamp(f,`${source}/task.md`,"'2026-01-01T10:00:00Z'")
  git(f.root,"commit","-qam","first task")
  const held = at(f,".git/held")
  cpSync(f.source,held,{recursive:true})
  await stopped(f)
  git(f.root,"add","-A"); git(f.root,"commit","-qm","finished by hand")
  renameSync(held,f.source)
  stamp(f,`${source}/task.md`,"'2026-01-02T10:00:00Z'")
  writeFileSync(at(f,`${source}/companion.txt`),"second task\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","second task")
  if (gone) await removeTree(f.source)
  const before = read(f,card)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_holds_a_different_task"})
  assert.equal(read(f,card),before)
  assert.equal(read(f,companion),"companion\n")
  await renamed(f)
})

for (const [what,created] of Object.entries({"only have the day":"2026-01-01","have no date":null,"are the same word for word":"2026-01-01"}))
test(`#4239: with the folder gone from the disk, cards that ${what} are asked about once, before anything is written`,async () => {
  const dated = (f,file) => created ? stamp(f,file,created) : writeFileSync(at(f,file),read(f,file).replace(/^created: .*\n/mu,""))
  const other = await reused("2026-01-01")
  for (const file of [card,`${source}/task.md`]) dated(other,file)
  if (what.startsWith("are")) cpSync(at(other,`${source}/task.md`),at(other,card))
  writeFileSync(at(other,`${source}/plan.md`),"second plan\n")
  git(other.root,"add","-A"); git(other.root,"commit","-qm","older cards")
  await removeTree(other.source)
  await assert.rejects(retry(other,CANCEL),error => {
    assert.equal(error.code,"task_archive_archive_may_hold_a_different_task")
    assert.match(error.message,/in the last commit .* If they do, .* run it again, .* If they don't, copy "t\/mode-proof" back from the last commit under another name/u)
    return true
  })
  assert.equal(git(other.root,"status","--porcelain","--","t/_archive"),"")
  await renamed(other)
  // That answer was about those two. A third task of the name is asked about again.
  mkdirSync(other.source)
  writeFileSync(at(other,`${source}/task.md`),read(other,card).replace(/^title: .*$/mu,"title: A third one"))
  git(other.root,"add","-A"); git(other.root,"commit","-qm","third task")
  await removeTree(other.source)
  await assert.rejects(retry(other,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  // The same task: told so, the next call finishes it.
  const f = await openTask({log:true})
  dated(f,`${source}/task.md`)
  git(f.root,"commit","-qam","older card")
  await stopped(f)
  forgetRecord(f)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_archive_may_hold_a_different_task"})
  assertFinished(f,await follow(f))
})
}
