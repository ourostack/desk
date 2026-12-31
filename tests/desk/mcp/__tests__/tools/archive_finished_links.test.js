// A retried archive of a task that was already finished still updates the links its first run never reached, each once (#4091).
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { removeTree } from "../_remove_tree.js"
import { recordCapture } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import { recoverLinkedFiles } from "../../../../../plugins/desk/mcp/src/tools/archive-links.js"
import { stoppedArchive } from "../../../../../plugins/desk/mcp/src/tools/archive-state.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { realGit } from "./_real_git.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof", card = `${destination}/task.md`
const trackText = (folder,peer = "processing") =>
  `| Slug | State | Doing doc |\n|---|---|---|\n| \`mode-proof\` | done | [card](${folder}/task.md) |\n| \`peer\` | ${peer} | [card](peer/task.md) |\n\nSee [the proof](${folder}/notes.md).\n`
const read = (f,file) => readFileSync(path.join(f.root,file),"utf8")
const committed = (f,file) => `${git(f.root,"show",`HEAD:${file}`)}\n`

async function linkedTask(status) {
  const f = await taskWithLog(), file = path.join(f.source,"task.md")
  const text = await fs.readFile(file,"utf8")
  await fs.writeFile(file,`${text.replace(/^status: done$/mu,`status: ${status}`).trimEnd()}\n\n[Plan](../../plan.md)\n`)
  await fs.writeFile(path.join(f.source,"notes.md"),"[Plan](../../plan.md) and [card](task.md)\n")
  await fs.writeFile(path.join(f.root,"t/track.md"),trackText("mode-proof").replace("| done |",`| ${status} |`))
  await fs.writeFile(path.join(f.root,"plan.md"),"[Proof](t/mode-proof/task.md)\n")
  await fs.writeFile(path.join(f.root,"other.md"),"[Notes](t/mode-proof/notes.md)\n")
  await fs.mkdir(path.join(f.root,"_shared"),{recursive:true})
  await fs.writeFile(path.join(f.root,"_shared/record.json"),`${JSON.stringify({source:"t/mode-proof/task.md"})}\n`)
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","finished task with links")
  return f
}
// The two ways a folder is found moved with nothing else done: an archive that stopped there, and one that left no record of it, as an older Desk's.
const stops = {
  "stopped after the move":f => assert.rejects(retry(f,{search:{noteChange() { throw new Error("stopped") }}}),/stopped/u),
  "left only the moved folder":f => fs.rename(f.source,f.destination),
}
const LINKS = {
  "plan.md":"[Proof](t/_archive/mode-proof/task.md)\n",
  "other.md":"[Notes](t/_archive/mode-proof/notes.md)\n",
  [`${destination}/notes.md`]:"[Plan](../../../plan.md) and [card](task.md)\n",
}
function assertLinks(f,except = []) {
  for (const [file,text] of Object.entries(LINKS)) if (!except.includes(file)) assert.equal(committed(f,file),text,file)
  assert.match(committed(f,card),/^\[Plan\]\(\.\.\/\.\.\/\.\.\/plan\.md\)$/mu)
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
}

for (const [how,stop] of Object.entries(stops)) for (const status of ["done","cancelled"])
test(`#4091: a retry updates every link to and from a ${status} task whose archive ${how}`,async () => {
  const f = await linkedTask(status)
  await stop(f)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertLinks(f)
  assert.equal(committed(f,"t/track.md"),trackText("_archive/mode-proof").replace("| done |",`| ${status} |`))
  assert.deepEqual(JSON.parse(committed(f,"_shared/record.json")),{source:card})
  assert.deepEqual([...result.links.rewritten].sort(),["_shared/record.json","other.md","plan.md",card,`${destination}/notes.md`,"t/track.md"].sort())
  assert.deepEqual(result.links.not_rewritten,[])
  assert.match(committed(f,card),new RegExp(`^status: ${status}$`,"mu"))
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4091: a retry leaves files another writer is editing as they are, and names them",async () => {
  const f = await linkedTask("done")
  await stops["stopped after the move"](f)
  appendFileSync(path.join(f.root,"plan.md"),"Another writer\n")
  writeFileSync(path.join(f.root,"t/track.md"),trackText("mode-proof","validating"))
  const plan = read(f,"plan.md"), track = read(f,"t/track.md")
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertLinks(f,["plan.md"])
  assert.deepEqual([...new Set(result.links.not_rewritten.map(miss => miss.file))].sort(),["plan.md","t/track.md"])
  assert.equal(read(f,"plan.md"),plan)
  assert.equal(read(f,"t/track.md"),track)
  assert.equal(committed(f,"plan.md"),"[Proof](t/mode-proof/task.md)\n")
  assert.equal(committed(f,"t/track.md"),trackText("mode-proof"))
})

test("#4091: links the first run already updated are not moved twice",async () => {
  const f = await linkedTask("done")
  // Another session saves its own track row just after the archive wrote the card, and the archive stops there.
  let edited = false
  const search = {noteChange(file) {
    if (edited || file !== card) return
    edited = true
    writeFileSync(path.join(f.root,"t/track.md"),trackText("mode-proof","validating"))
  }}
  await assert.rejects(retry(f,{search}),{code:"task_archive_the_track_changed_after_preflight"})
  git(f.root,"commit","-qm","peer row","--","t/track.md")
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertLinks(f)
  assert.equal(committed(f,"t/track.md"),trackText("_archive/mode-proof","validating"))
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4091: a finished archive that only a Git lock stopped keeps its links as they were written",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  const before = Object.fromEntries([...Object.keys(LINKS),card,"t/track.md"].map(file => [file,read(f,file)]))
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertLinks(f)
  for (const [file,text] of Object.entries(before)) assert.equal(committed(f,file).trimEnd(),text.trimEnd(),file)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

const named = result => [...new Set((result.links?.not_rewritten ?? []).map(miss => miss.file))].sort()

test("#4091: once someone commits the moved folder, a retry names every file whose links are still old",async () => {
  const f = await linkedTask("done")
  await stops["stopped after the move"](f)
  git(f.root,"add","-A","--",source,destination)
  git(f.root,"commit","-qm","another session's save")
  const files = Object.keys(LINKS), before = files.map(file => read(f,file))
  const result = await retry(f)
  assert.equal(result.status,"already_archived")
  assert.equal(result.links.not_rewritten_count,6)
  assert.equal(result.links.not_rewritten.length,5,"the reply names up to five")
  await fs.unlink(path.join(f.root,"other.md"))
  assert.deepEqual(named(await retry(f)),["_shared/record.json",card,`${destination}/notes.md`,"plan.md","t/track.md"].sort())
  git(f.root,"checkout","-q","--","other.md")
  assert.deepEqual(files.map(file => read(f,file)),before,"nothing is changed")
})

test("#4091: a retry names links the stopped archive updated but nobody has committed, and is quiet once they are",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  git(f.root,"add","-A","--",source,destination)
  git(f.root,"commit","-qm","another session's save")
  const result = await retry(f)
  assert.equal(result.status,"already_archived")
  assert.deepEqual(named(result),["_shared/record.json","other.md","plan.md","t/track.md"])
  assert.match(result.links.not_rewritten[0].reason,/aren't committed yet/u)
  git(f.root,"commit","-qam","links")
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: once someone commits the moved folder, a retry names a track card where the archive also changed the task's state",async () => {
  const f = await archiveWhileLocked(await linkedTask("processing"),{input:{track:"t",slug:"mode-proof",outcome:"cancelled"}})
  git(f.root,"add","-A","--",source,destination,"plan.md","other.md","_shared")
  git(f.root,"commit","-qm","another session's save")
  assert.deepEqual(named(await retry(f)),["t/track.md"])
})

test("#4091: a finished archive is quiet about text it would never change and about someone else's draft",async () => {
  const f = await linkedTask("done")
  await fs.writeFile(path.join(f.source,"run.md"),"Run `t/mode-proof/run.sh --all` to repeat.\n")
  await fs.writeFile(path.join(f.source,"latin.md"),Buffer.from("[Plan](../../plan.md) caf\u00e9\n","latin1"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","notes")
  assert.equal((await retry(f)).status,"archived")
  assert.equal((await retry(f)).links,undefined)
  appendFileSync(path.join(f.root,"plan.md"),"A draft about [the proof](t/_archive/mode-proof/task.md)\n")
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: a retry never asks for a file to be committed when someone else's draft is in it",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  git(f.root,"add","-A","--",source,destination)
  git(f.root,"commit","-qm","another session's save")
  appendFileSync(path.join(f.root,"plan.md"),"A draft\n")
  assert.deepEqual(named(await retry(f)),["_shared/record.json","other.md","t/track.md"])
})

test("#4091: in a desk without Git, a retry names the links the stopped archive left",async () => {
  const f = await linkedTask("done")
  await removeTree(path.join(f.root,".git"))
  await stops["left only the moved folder"](f)
  const result = await retry(f)
  assert.equal(result.status,"already_archived")
  assert.deepEqual(named(result),["_shared/record.json","other.md","plan.md",card,`${destination}/notes.md`].sort())
  assert.equal(result.links.not_rewritten_count,6,"the track card is the sixth: once it's right, the archive counts as finished")
  assert.match(result.next,/see the other 1/u)
  assert.match(reasons(result)["plan.md"],/still names the task's old folder/u)
  assert.match(result.next,/Check the links inside the archived folder too/u)
})

test("#4091: a retry still names a link the stopped archive couldn't update, in the card and beside it",async () => {
  const f = await linkedTask("done")
  for (const name of ["task.md","notes.md"]) appendFileSync(path.join(f.source,name),"\n[Outside](../../../outside.md)\n")
  git(f.root,"commit","-qam","outside links")
  const stopped = await archiveWhileLocked(f)
  const result = await retry(stopped)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.deepEqual(named(result),[`${destination}/notes.md`,card].sort())
  assert.ok(result.links.not_rewritten.every(miss => miss.destination === "../../../outside.md"))
})

test("#4091: a linked file that can't be written keeps its text on disk and in the commit",{skip:process.platform === "win32" || process.getuid?.() === 0},async () => {
  const f = await linkedTask("done")
  await stops["stopped after the move"](f)
  await fs.chmod(path.join(f.root,"plan.md"),0o444)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.deepEqual(named(result),["plan.md"])
  assert.match(result.links.not_rewritten[0].reason,/^its links were not rewritten: EACCES: permission denied, open '.*plan\.md'$/u)
  assert.equal(read(f,"plan.md"),"[Proof](t/mode-proof/task.md)\n")
  assert.equal(committed(f,"plan.md"),"[Proof](t/mode-proof/task.md)\n")
  assertLinks(f,["plan.md"])
})

const commitMove = f => { git(f.root,"add","-A","--",source,destination); git(f.root,"commit","-qm","another session's save") }
const reasons = result => Object.fromEntries((result.links?.not_rewritten ?? []).map(miss => [miss.file,miss.reason]))

test("#4091: running a finished archive again says nothing, whatever it had to leave or people wrote since",async () => {
  const f = await linkedTask("done")
  await fs.writeFile(path.join(f.root,"my_file.md"),"x\n")
  appendFileSync(path.join(f.source,"notes.md"),"[Outside](../../../outside.md) and [escaped](../../my\\_file.md)\n")
  await fs.writeFile(path.join(f.root,"latin.md"),Buffer.from("mode-proof caf\u00e9\n","latin1"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","links the archive can't move")
  appendFileSync(path.join(f.root,"plan.md"),"A draft\n")
  const first = await retry(f)
  assert.equal(first.status,"archived")
  assert.deepEqual(named(first),["latin.md","plan.md",`${destination}/notes.md`].sort())
  assert.equal((await retry(f)).links,undefined)
  appendFileSync(path.join(f.root,"other.md"),"It used to be in `t/mode-proof/notes.md`.\n")
  git(f.root,"commit","-qam","later note")
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: a retry that finishes a stopped archive leaves nothing for the next one to report",async () => {
  const f = await linkedTask("done")
  await stops["stopped after the move"](f)
  appendFileSync(path.join(f.root,"plan.md"),"A draft\n")
  assert.deepEqual(named(await retry(f)),["plan.md"])
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: a retry never asks for someone's edit to be committed, even one that only changes white space",async () => {
  for (const change of [text => `${text}\n`,text => text.replace("\n","\r\n"),text => text.replace("\n","  \n")]) {
    const f = await archiveWhileLocked(await linkedTask("done"))
    commitMove(f)
    writeFileSync(path.join(f.root,"plan.md"),change(read(f,"plan.md")))
    assert.ok(!named(await retry(f)).includes("plan.md"))
  }
})

test("#4091: once the moved folder is committed, a link that leads somewhere from both folders is still named",async () => {
  const f = await linkedTask("done")
  await fs.writeFile(path.join(f.source,"up.md"),"[Track](../) and [desk](../../)\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","folder links")
  await stops["stopped after the move"](f)
  commitMove(f)
  for (const file of ["plan.md","other.md","t/track.md","_shared/record.json"]) await fs.unlink(path.join(f.root,file))
  assert.match(reasons(await retry(f))[`${destination}/up.md`],/still written for the task's old folder/u)
  // Rewording the line doesn't put its link right.
  writeFileSync(path.join(f.root,destination,"up.md"),"The [track](../)\n")
  git(f.root,"commit","-qm","reworded","--",destination)
  assert.match(reasons(await retry(f))[`${destination}/up.md`],/still written for the task's old folder/u)
  writeFileSync(path.join(f.root,destination,"up.md"),"[Track](../../) and [desk](../../../)\n")
  git(f.root,"commit","-qm","updated","--",destination)
  assert.equal(reasons(await retry(f))[`${destination}/up.md`],undefined)
})

test("#4091: a file someone changed is named even when the plan also names one of its links",async () => {
  const f = await linkedTask("done")
  appendFileSync(path.join(f.root,"plan.md"),"[Escaped](t/mode-proof/my\\_file.md)\n")
  await fs.writeFile(path.join(f.source,"my_file.md"),"x\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","escaped link")
  await archiveWhileLocked(f)
  appendFileSync(path.join(f.root,"plan.md"),"Another writer\n")
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  const said = result.links.not_rewritten.filter(miss => miss.file === "plan.md")
  assert.ok(said.some(miss => /someone else has changed it/u.test(miss.reason)),JSON.stringify(said))
  assert.ok(said.some(miss => miss.destination),JSON.stringify(said))
})

test("#4091: a file put back to its last commit isn't blamed on someone else",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  git(f.root,"checkout","-q","HEAD","--","plan.md")
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.match(reasons(result)["plan.md"],/as it was last committed/u)
})

// The names of Desk's records about this desk. JSON doubles a Windows path's backslashes, so both are compared with plain slashes.
const slashed = text => text.replace(/\\+/gu,"/")
const recordsFolder = () => path.join(resolveDeskStateDir(),"pending-captures")
const records = f => existsSync(recordsFolder())
  ? readdirSync(recordsFolder()).filter(name => slashed(readFileSync(path.join(recordsFolder(),name),"utf8")).includes(slashed(f.root))) : []

test("#4091: a retry still answers when Git or Desk's own record can't be used",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","another session's save of everything")
  const ours = records(f).filter(name => name.endsWith(".json"))
  assert.ok(ours.length > 0)
  let refused = 0
  const spawnGit = (command,args,options) => args.includes("ls-tree") && args.at(-1) === "plan.md"
    ? (refused++,{status:128,stdout:"",stderr:"fatal: not a tree object"}) : realGit(command,args,options)
  const unread = await retry(f,{spawnGit})
  assert.equal(unread.status,"already_archived")
  assert.equal(unread.links,undefined)
  assert.equal(refused,1)
  // Desk writes a record beside the old one first, so a file already in that place makes the write fail.
  const blocks = ours.map(name => path.join(recordsFolder(),`${name}.${process.pid}.tmp`))
  for (const file of blocks) writeFileSync(file,"")
  const unsettled = await retry(f)
  assert.equal(unsettled.status,"already_archived")
  assert.equal(unsettled.links,undefined)
  for (const file of blocks) await fs.unlink(file)
  assert.equal((await retry(f)).links,undefined)
  assert.ok(ours.every(name => JSON.parse(readFileSync(path.join(recordsFolder(),name),"utf8")).settled))
})

// Stops the archive once it has written `file`, or at the move itself.
const stopAt = (f,file = destination) => assert.rejects(retry(f,{search:{noteChange(changed) { if (changed === file) throw new Error("stopped") }}}),/stopped/u)
async function withFiles(files,{ignore} = {}) {
  const f = await linkedTask("done")
  if (ignore) await fs.writeFile(path.join(f.root,".gitignore"),ignore)
  for (const [file,text] of Object.entries(files)) await fs.writeFile(path.join(f.root,file),text)
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","more files")
  return f
}
const commitAll = f => { git(f.root,"add","-A"); git(f.root,"commit","-qm","another session's save of everything") }
const latin = text => Buffer.from(text,"latin1")

test("#4091: once everything is committed, files whose links are right are never named",async () => {
  const f = await withFiles({[`${source}/up.md`]:"- [up](../)\n- [up](../../)\n",[`${source}/a.local.md`]:"[up](../)\n",[`${source}/b.local.md`]:"[up](../)\n"},{ignore:"*.local.md\n"})
  git(f.root,"config","core.autocrlf","true")
  await fs.unlink(path.join(f.source,"notes.md"))
  git(f.root,"checkout","--",`${source}/notes.md`)
  assert.match(readFileSync(path.join(f.source,"notes.md"),"utf8"),/\r\n/u)
  await stopAt(f,"t/track.md")
  assert.equal(read(f,`${destination}/up.md`),"- [up](../../)\n- [up](../../../)\n")
  commitAll(f)
  appendFileSync(path.join(f.root,destination,"up.md"),"An unrelated line, and [a new link](../)\n")
  appendFileSync(path.join(f.root,destination,"b.local.md"),"Edited since\n")
  writeFileSync(path.join(f.root,destination,"after.md"),"[Track](../../) and [archive](../)\n")
  writeFileSync(path.join(f.root,destination,"c.local.md"),"No links\n")
  appendFileSync(path.join(f.root,"plan.md"),"It used to be in `t/mode-proof/notes.md`.\n")
  commitAll(f)
  for (let run = 0; run < 2; run++) {
    const result = await retry(f)
    assert.equal(result.status,"already_archived")
    assert.equal(result.links,undefined,JSON.stringify(result.links))
    assert.equal(result.next,undefined)
  }
})

test("#4091: the same files are named while their links are still old",async () => {
  const f = await withFiles({[`${source}/up.md`]:"- [up](../)\n- [up](../../)\n",[`${source}/a.local.md`]:"[up](../)\n"},{ignore:"*.local.md\n"})
  await stopAt(f)
  commitMove(f)
  appendFileSync(path.join(f.root,destination,"up.md"),"An unrelated line\n")
  for (const file of ["plan.md","other.md","_shared/record.json"]) await fs.unlink(path.join(f.root,file))
  commitAll(f)
  const first = reasons(await retry(f))
  assert.match(first[`${destination}/up.md`],/still written for the task's old folder/u)
  assert.match(first[`${destination}/a.local.md`],/Git ignores this file/u)
  const second = reasons(await retry(f))
  assert.match(second[`${destination}/up.md`],/still written for the task's old folder/u)
  assert.equal(second[`${destination}/a.local.md`],undefined,"a file Desk can't judge is named once")
})

test("#4091: an ignored file whose update was recorded but never made is named as old",async () => {
  const f = await withFiles({[`${source}/a.local.md`]:"[up](../)\n"},{ignore:"*.local.md\n"})
  await stopAt(f,"t/track.md")
  // As if the process had ended between the two.
  writeFileSync(path.join(f.root,destination,"a.local.md"),"[up](../)\n")
  commitAll(f)
  assert.match(reasons(await retry(f))[`${destination}/a.local.md`],/still written for the task's old folder/u)
})

test("#4091: once someone commits the moved folder, links Desk couldn't check or update are named once",async () => {
  const f = await withFiles({
    "latin.md":latin("[Proof](t/mode-proof/task.md) caf\u00e9\n"),[`${source}/latin.md`]:latin("[Plan](../../plan.md) caf\u00e9\n"),
    "escaped.md":"[Escaped](t/mode-proof/my\\_file.md)\n",[`${source}/my_file.md`]:"x\n",[`${source}/out.md`]:"[Outside](../../../outside.md) and [gone](../../../gone.md)\n",
  })
  await stopAt(f)
  commitMove(f)
  for (const [file,text] of Object.entries({...LINKS,"t/track.md":trackText("_archive/mode-proof"),[`${destination}/out.md`]:"[Outside](../../../outside.md)\n"})) writeFileSync(path.join(f.root,file),text)
  writeFileSync(path.join(f.root,"_shared/record.json"),`${JSON.stringify({source:card})}\n`)
  writeFileSync(path.join(f.root,card),read(f,card).replace("../../plan.md","../../../plan.md"))
  appendFileSync(path.join(f.root,"other.md"),"[A new link to the old place](t/mode-proof/task.md)\n")
  commitAll(f)
  const result = await retry(f)
  assert.deepEqual(named(result),["escaped.md","latin.md","other.md",`${destination}/latin.md`,`${destination}/out.md`].sort())
  assert.equal(reasons(result)["other.md"],"it links to the task's old folder")
  assert.match(result.next,/only this once/u)
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: more files than one reply names are all named in the end",async () => {
  const f = await withFiles(Object.fromEntries(Array.from({length:7},(_,i) => [`latin${i}.md`,latin("[Proof](t/mode-proof/task.md) caf\u00e9\n")])))
  await stopAt(f,"t/track.md")
  commitAll(f)
  const first = await retry(f), second = await retry(f)
  assert.equal(first.links.not_rewritten_count,7)
  assert.match(first.next,/run task_archive again to see the other 2/u)
  assert.equal(new Set([...named(first),...named(second)]).size,7)
  assert.doesNotMatch(second.next,/again/u)
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: each file someone changed counts once, however many there are",async () => {
  const files = Array.from({length:7},(_,i) => `latin${i}.md`)
  const f = await withFiles(Object.fromEntries(files.map(file => [file,latin("[Proof](t/mode-proof/task.md) caf\u00e9\n")])))
  await stopAt(f)
  for (const file of files) appendFileSync(path.join(f.root,file),"See t/mode-proof/task.md\n")
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(result.links.not_rewritten_count,7)
})

for (const staged of [false,true]) test(`#4091: a retry updates a track card nobody edited and leaves an edited one, with the move ${staged ? "staged" : "unstaged"}`,async () => {
  for (const edited of [false,true]) {
    const f = await linkedTask("done")
    await stopAt(f)
    if (staged) git(f.root,"add","-A")
    if (edited) writeFileSync(path.join(f.root,"t/track.md"),trackText("mode-proof","validating"))
    const result = await retry(f)
    assert.equal(result.status,"archived",result.publication?.reason)
    assert.equal(read(f,"t/track.md"),edited ? trackText("mode-proof","validating") : trackText("_archive/mode-proof"))
    assert.equal(named(result).includes("t/track.md"),edited)
    if (!edited) assert.equal(git(f.root,"status","--porcelain"),"")
  }
})

test("#4091: without Git, a finished archive is quiet about later text",async () => {
  const f = await withFiles({[`${source}/peer.md`]:"[Peer](../peer/task.md#top), [web](https://example.invalid/), [here](#top) and [up](../)\n"})
  await fs.mkdir(path.join(f.root,"t/peer"),{recursive:true})
  await fs.writeFile(path.join(f.root,"t/peer/task.md"),"x\n")
  await removeTree(path.join(f.root,".git"))
  await fs.writeFile(path.join(f.source,"latin.md"),latin("[Peer](../peer/task.md) caf\u00e9\n"))
  assert.equal((await retry(f)).status,"archived")
  appendFileSync(path.join(f.root,"plan.md"),"It used to be in `t/mode-proof/notes.md`.\n")
  assert.equal((await retry(f)).links,undefined)
  writeFileSync(path.join(f.root,destination,"peer.md"),"[Peer](../peer/task.md)\n")
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: without Git, a linked file that can't be written is named and the archive finishes",{skip:process.platform === "win32" || process.getuid?.() === 0},async () => {
  const f = await linkedTask("done")
  await removeTree(path.join(f.root,".git"))
  await fs.chmod(path.join(f.root,"plan.md"),0o444)
  const result = await retry(f)
  assert.equal(result.status,"archived")
  assert.match(reasons(result)["plan.md"],/^its links were not rewritten: EACCES: permission denied, open '.*plan\.md'$/u)
  await quiet(f)
  // One that stopped before its last write, the track card, never said so.
  const g = await linkedTask("done")
  await removeTree(path.join(g.root,".git"))
  await fs.chmod(path.join(g.root,"plan.md"),0o444)
  await stopAt(g,card)
  assert.deepEqual(named(await retry(g)),["plan.md","t/track.md"])
})

test("#4091: a linked file deleted since the archive stopped isn't named",async () => {
  const f = await linkedTask("done")
  await stopAt(f,"t/track.md")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","everything")
  git(f.root,"rm","-qf","plan.md")
  assert.equal((await retry(f)).links,undefined)
})

test("#4091: an archive that stopped on a detached HEAD still says which links are old",async () => {
  const f = await linkedTask("done")
  git(f.root,"checkout","-q","--detach")
  await stopAt(f)
  commitMove(f)
  assert.equal((await retry(f)).links.not_rewritten_count,6)
})

test("#4091: a retry updates a file whose update was recorded just before the archive stopped",async () => {
  const f = await linkedTask("done")
  await stopAt(f,"plan.md")
  // As if the process had ended between the two: the record is there, and the file is as it was before it.
  const file = path.join(recordsFolder(),records(f).find(name => name.endsWith(".json")))
  const record = JSON.parse(readFileSync(file,"utf8"))
  assert.match(record.wrote.at(-1),/\tplan\.md$/u)
  git(f.root,"checkout","--","plan.md")
  writeFileSync(file,JSON.stringify({...record,created:new Date(Date.now() + 1000).toISOString()}))
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertLinks(f)
  assert.equal(named(result).length,0)
})

const quiet = async f => {
  for (let run = 0; run < 2; run++) {
    const result = await retry(f)
    assert.equal(result.status,"already_archived")
    assert.equal(result.links,undefined,JSON.stringify(result.links))
    assert.equal(result.next,undefined)
  }
}
const inside = `${destination}/notes.md`
// A second finished task beside the archived one, which its notes link to, and the archive of it.
const PEER = {[`${source}/notes.md`]:"[Peer](../peer/task.md)\n","t/peer/task.md":"---\nschema_version: 1\ntitle: Peer\nstatus: cancelled\n---\n"}
const archivePeer = async f => assert.equal((await retry(f,{input:{track:"t",slug:"peer"}})).status,"archived")
async function withPeer() {
  const f = await linkedTask("done")
  await fs.mkdir(path.join(f.root,"t/peer"),{recursive:true})
  for (const [file,text] of Object.entries(PEER)) await fs.writeFile(path.join(f.root,file),text)
  commitAll(f)
  return f
}

test("#4091: a link Desk or a person changed after the archive put it right isn't called old",async () => {
  const f = await withPeer()
  await stopAt(f,"t/track.md")
  assert.equal(read(f,inside),"[Peer](../../peer/task.md)\n")
  commitAll(f)
  await archivePeer(f)
  assert.equal(read(f,inside),"[Peer](../peer/task.md)\n")
  await quiet(f)
  const g = await withFiles({[`${source}/notes.md`]:"[Track](../)\n"})
  await stopAt(g,"t/track.md")
  commitAll(g)
  writeFileSync(path.join(g.root,inside),"[The archive](../)\n")
  commitAll(g)
  await quiet(g)
})

test("#4091: a link the archive never reached isn't called old once another move has made it right",async () => {
  const f = await withPeer()
  await stopAt(f)
  commitMove(f)
  await archivePeer(f)
  assert.equal(read(f,inside),"[Peer](../peer/task.md)\n")
  assert.equal(reasons(await retry(f))[inside],undefined)
})

test("#4091: an old link is named until it is put right, whatever else its file gains",async () => {
  const f = await withFiles({"log.md":"[Proof](t/mode-proof/task.md)\n","b.md":"See `t/mode-proof/notes.md`.\n"})
  await stopAt(f)
  commitMove(f)
  for (const [file,text] of Object.entries({[inside]:"Later: [plan](../../../plan.md)\n","log.md":"[Now](t/_archive/mode-proof/task.md)\n","b.md":"Now `t/_archive/mode-proof/notes.md`.\n",
    "_shared/record.json":`${JSON.stringify({source:card})}\n`,"t/track.md":"[Now](_archive/mode-proof/task.md)\n",[card]:"[Now](../../../plan.md)\n"})) appendFileSync(path.join(f.root,file),text)
  for (const file of ["plan.md","other.md"]) writeFileSync(path.join(f.root,file),LINKS[file])
  commitAll(f)
  const old = ["_shared/record.json","b.md","log.md",inside,card,"t/track.md"].sort(), seen = new Set()
  for (let run = 0; run < 2; run++) {
    const result = await retry(f)
    assert.equal(result.links.not_rewritten_count,old.length,JSON.stringify(result.links))
    for (const file of named(result)) seen.add(file)
  }
  assert.ok([...seen].every(file => old.includes(file)))
  for (const file of ["log.md","b.md","_shared/record.json","t/track.md"]) writeFileSync(path.join(f.root,file),read(f,file).replaceAll("t/mode-proof/","t/_archive/mode-proof/").replaceAll("](mode-proof/","](_archive/mode-proof/"))
  for (const file of [inside,card]) writeFileSync(path.join(f.root,file),read(f,file).replace("](../../plan.md)","](../../../plan.md)"))
  commitAll(f)
  appendFileSync(path.join(f.root,"b.md"),"It used to be `t/mode-proof/notes.md`.\n")
  commitAll(f)
  await quiet(f)
})

test("#4091: an archive that ended right after the move leaves its links named, even once someone commits the folder",async () => {
  const f = await linkedTask("done")
  const moveArchive = async (from,to,check) => { await check(); await fs.rename(from,to); throw new Error("ended") }
  await assert.rejects(retry(f,{moveArchive}),/ended/u)
  commitMove(f)
  assert.equal((await retry(f)).links.not_rewritten_count,6)
})

test("#4091: an archive that moved nothing leaves no record of itself",async () => {
  const f = await linkedTask("done")
  await assert.rejects(retry(f,{moveArchive:async (from,to,check) => { await check(); throw new Error("refused") }}),/refused/u)
  assert.equal(records(f).length,0)
  assert.equal((await retry(f)).status,"archived")
  await quiet(f)
})

const unreadable = {skip:process.platform === "win32" || process.getuid?.() === 0}
test("#4091: without Git, a file that can't be read is passed over and the others are still checked",unreadable,async () => {
  const f = await linkedTask("done")
  await removeTree(path.join(f.root,".git"))
  await stops["left only the moved folder"](f)
  await fs.chmod(path.join(f.root,inside),0o000)
  assert.deepEqual(named(await retry(f)),["_shared/record.json","other.md","plan.md",card,"t/track.md"].sort())
})
test("#4091: an ignored file of the moved folder that can't be read is named once as unchecked",unreadable,async () => {
  const f = await withFiles({[`${source}/a.local.md`]:"[up](../)\n"},{ignore:"*.local.md\n"}), ignored = `${destination}/a.local.md`
  await stopAt(f,"t/track.md")
  commitAll(f)
  await fs.chmod(path.join(f.root,ignored),0o000)
  const result = await retry(f)
  assert.deepEqual(named(result),[ignored])
  assert.match(reasons(result)[ignored],/couldn't be read/u)
  await quiet(f)
})

test("#4091: without Git, links the archive already said it couldn't update aren't reported again",async () => {
  const f = await withFiles({"my_file.md":"x\n",[`${source}/notes.md`]:"[Escaped](../../my\\_file.md) and [outside](../../../outside.md)\n"})
  await removeTree(path.join(f.root,".git"))
  assert.deepEqual(named(await retry(f)),[inside])
  await quiet(f)
})

test("#4101: a retry's look for drafts doesn't take the index lock, and names only files of this desk whose text changed",async () => {
  const f = await linkedTask("done"), index = path.join(f.root,".git","index")
  await stops["left only the moved folder"](f)
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","another session's save")
  recordCapture({root:git(f.root,"rev-parse","--show-toplevel").trim(),paths:[source,destination],message:"task_archive: mode-proof",capture:{before:"",branch:"none",expected:[],wrote:[]}})
  const drafts = async folder => {
    const { drafts: look } = await stoppedArchive({effectiveRoot:path.join(f.root,folder),srcDir:f.source,archiveDir:f.destination,spawnGit:spawnSync})
    const before = readFileSync(index), names = look()
    assert.deepEqual(readFileSync(index),before)
    return names.map(file => path.relative(f.root,file).split(path.sep).join("/"))
  }
  const later = new Date(Date.now() + 86_400_000)
  await fs.utimes(path.join(f.root,"other.md"),later,later)
  assert.deepEqual(await drafts("."),[],"a new time alone is no draft")
  appendFileSync(path.join(f.root,"plan.md"),"A draft\n")
  appendFileSync(path.join(f.root,"t/track.md"),"A draft\n")
  git(f.root,"add","t/track.md")
  assert.deepEqual([await drafts("."),await drafts("t")],[["plan.md","t/track.md"],["t/track.md"]])
})

test("#4091: an old link under someone's draft is named once they drop the draft",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  git(f.root,"add","-A","--",source,destination,"other.md","_shared","t/track.md")
  git(f.root,"commit","-qm","another session's save")
  appendFileSync(path.join(f.root,"plan.md"),"A draft\n")
  writeFileSync(path.join(f.root,"new.md"),"New\n")
  git(f.root,"add","new.md")
  await quiet(f)
  git(f.root,"checkout","-q","HEAD","--","plan.md")
  assert.deepEqual(named(await retry(f)),["plan.md"])
})

test("#4091: every step a retry gives can be followed, and is given once",async () => {
  const f = await linkedTask("processing")
  await removeTree(path.join(f.root,".git"))
  await stops["left only the moved folder"](f)
  const {next} = await retry(f)
  assert.doesNotMatch(next,/commit/u)
  assert.equal(next.split("Check the links inside the archived folder too").length,2)
  const g = await withFiles({[`${source}/a.local.md`]:"[up](../)\n"},{ignore:"*.local.md\n"})
  await stopAt(g)
  commitMove(g)
  writeFileSync(path.join(g.root,destination,"since.local.md"),"[Plan](../../../plan.md)\n")
  writeFileSync(path.join(g.root,destination,"lost.local.md"),"[Plan](../../plan.md)\n")
  await fs.unlink(path.join(g.root,"other.md"))
  const result = await retry(g), said = reasons(result)
  assert.match(said[`${destination}/lost.local.md`],/still written for the task's old folder/u)
  assert.equal(said[`${destination}/since.local.md`],undefined)
  assert.match(result.next,/then commit what Git tracks/u)
})

// A note about the old folder, or a right link spelled like the old one, saved together with the update.
const ADDED = {"b.md":"It moved from `t/mode-proof/notes.md`.\n",[inside]:"[The archive](../)\n"}
const LINKED = {"b.md":"See `t/mode-proof/notes.md`.\n",[`${source}/notes.md`]:"[Track](../)\n","_shared/history.json":'{"now":"t/mode-proof/notes.md"}\n'}
const add = f => { for (const [file,text] of Object.entries(ADDED)) appendFileSync(path.join(f.root,file),text) }
const RIGHT = {"b.md":"See `t/_archive/mode-proof/notes.md`.\n",[inside]:"[Track](../../)\n","_shared/history.json":'{"now":"t/_archive/mode-proof/notes.md"}\n'}
for (const who of ["the archive","a person"])
test(`#4091: a file ${who} put right isn't called old for what was added before it was committed`,async () => {
  const f = await withFiles(LINKED)
  await stopAt(f,who === "the archive" ? "t/track.md" : destination)
  if (who === "a person") {
    commitMove(f)
    for (const [file,text] of Object.entries({...LINKS,...RIGHT,"t/track.md":trackText("_archive/mode-proof"),"_shared/record.json":`${JSON.stringify({source:card})}\n`,[card]:read(f,card).replace("](../../plan.md)","](../../../plan.md)")})) writeFileSync(path.join(f.root,file),text)
  }
  for (const [file,text] of Object.entries(RIGHT)) assert.equal(read(f,file),text)
  add(f)
  commitAll(f)
  await quiet(f)
})
test("#4091: a file whose old link stays is named, whichever side of it a right one is added",async () => {
  for (const place of [(old,right) => old + right,(old,right) => right + old]) {
    const f = await withFiles(LINKED)
    await stopAt(f)
    commitMove(f)
    for (const [file,right] of Object.entries(RIGHT)) writeFileSync(path.join(f.root,file),place(read(f,file),`Later, ${right}`))
    for (const file of ["other.md","_shared/record.json","t/track.md"]) await fs.unlink(path.join(f.root,file))
    writeFileSync(path.join(f.root,"plan.md"),LINKS["plan.md"])
    commitAll(f)
    for (let run = 0; run < 2; run++) assert.deepEqual(named(await retry(f)),[...Object.keys(RIGHT),card].sort())
  }
})
test("#4091: an old link in a long file is still found among many that look alike",async () => {
  const line = "- `t/mode-proof/notes.md` holds the notes, which is a line long enough to fill what is compared around each link\n"
  const f = await withFiles({"list.md":line.repeat(9)})
  await stopAt(f)
  commitMove(f)
  const right = line.replace("t/mode-proof/","t/_archive/mode-proof/")
  for (const file of ["plan.md","other.md","_shared/record.json","t/track.md"]) await fs.unlink(path.join(f.root,file))
  // The last line, and then one in the middle, is the one still old.
  for (const at of [8,4]) {
    writeFileSync(path.join(f.root,"list.md"),Array.from({length:9},(_,n) => n === at ? line : right).join(""))
    commitAll(f)
    assert.ok(named(await retry(f)).includes("list.md"),`line ${at + 1}`)
  }
  writeFileSync(path.join(f.root,"list.md"),right.repeat(9))
  commitAll(f)
  assert.ok(!named(await retry(f)).includes("list.md"))
})
test("#4091: an old link to a file this checkout leaves out is named until it is put right",async () => {
  const f = await withFiles({[`${source}/notes.md`]:"[Shot](../shot.png)\n","t/shot.png":"png\n"})
  git(f.root,"sparse-checkout","set","--no-cone","/*","!*.png")
  assert.equal(existsSync(path.join(f.root,"t/shot.png")),false)
  await stopAt(f)
  commitMove(f)
  for (let run = 0; run < 2; run++) assert.match(reasons(await retry(f))[inside] ?? "",/still written for the task's old folder/u)
  writeFileSync(path.join(f.root,inside),"[Shot](../../shot.png)\n")
  commitAll(f)
  assert.equal(reasons(await retry(f))[inside],undefined)
})

test("#4091: without Git, a stopped archive's old links are named until each is right, whatever the track card says",async () => {
  for (const only of ["row","card"]) {
    const f = await linkedTask("done")
    await removeTree(path.join(f.root,".git"))
    await stops["stopped after the move"](f)
    // Somebody corrects the track card first: all of it, or only the task's row.
    writeFileSync(path.join(f.root,"t/track.md"),only === "card" ? trackText("_archive/mode-proof") : read(f,"t/track.md").replace("[card](mode-proof/","[card](_archive/mode-proof/"))
    const left = ["_shared/record.json","other.md","plan.md",card,inside,...(only === "row" ? ["t/track.md"] : [])]
    const first = await retry(f)
    assert.equal(first.links.not_rewritten_count,left.length)
    writeFileSync(path.join(f.root,"t/track.md"),trackText("_archive/mode-proof"))
    writeFileSync(path.join(f.root,"_shared/record.json"),`${JSON.stringify({source:card})}\n`)
    for (const [file,text] of Object.entries(LINKS)) {
      assert.ok(named(await retry(f)).includes(file),file)
      writeFileSync(path.join(f.root,file),text)
    }
    assert.deepEqual(named(await retry(f)),[card])
    writeFileSync(path.join(f.root,card),read(f,card).replace("](../../plan.md)","](../../../plan.md)"))
    await quiet(f)
    // Once all were right the archive is over, so later text isn't read as something it left.
    appendFileSync(path.join(f.root,"plan.md"),"It used to be in `t/mode-proof/notes.md`.\n")
    await quiet(f)
  }
})

test("#4091: without Git, a file that can't be written is named once by an archive that finished and until it's right by one that stopped",unreadable,async () => {
  for (const track of ["no link","no card"]) for (const stopped of [false,true]) {
    const f = await linkedTask("done")
    await removeTree(path.join(f.root,".git"))
    if (track === "no card") await fs.unlink(path.join(f.root,"t/track.md"))
    else writeFileSync(path.join(f.root,"t/track.md"),"# Track\n")
    await fs.chmod(path.join(f.root,"plan.md"),0o444)
    if (stopped) await stops["stopped after the move"](f)
    else assert.deepEqual(named(await retry(f)),["plan.md"])
    for (let run = 0; run < 2; run++) assert.equal(named(await retry(f)).includes("plan.md"),stopped,`${track}, stopped: ${stopped}`)
  }
})

test("#4091: a file that repeats a link thousands of times is checked in seconds",async () => {
  const count = 3000, repeated = { "list.md":n => `${"- `t/mode-proof/notes.md`\n".repeat(n)}`, "_shared/list.json":n => `${JSON.stringify(Array(n).fill("t/mode-proof/notes.md"),null,1)}\n` }
  const f = await withFiles(Object.fromEntries(Object.entries(repeated).map(([file,text]) => [file,text(count)])))
  await stopAt(f)
  commitMove(f)
  const files = Object.keys(repeated), right = file => repeated[file](count).replaceAll("t/mode-proof/","t/_archive/mode-proof/")
  for (const file of ["plan.md","other.md","_shared/record.json","t/track.md"]) await fs.unlink(path.join(f.root,file))
  const check = async expected => {
    commitAll(f)
    const began = performance.now(), found = named(await retry(f))
    for (const file of files) assert.equal(found.includes(file),expected,file)
    // It took minutes when every repeat was compared with every other.
    assert.ok(performance.now() - began < 60_000,`${Math.round(performance.now() - began)} ms`)
  }
  await check(true)
  for (const file of files) writeFileSync(path.join(f.root,file),right(file).replace("t/_archive/mode-proof/","t/mode-proof/"))
  await check(true)
  // One in the middle, where everything around it is the same as around its neighbours.
  for (const file of files) {
    const links = right(file).split("t/_archive/mode-proof/")
    writeFileSync(path.join(f.root,file),`${links.slice(0,count/2).join("t/_archive/mode-proof/")}t/mode-proof/${links.slice(count/2).join("t/_archive/mode-proof/")}`)
  }
  await check(true)
  // Many repeats that were edited since: their surroundings are narrowed until they're alike.
  for (const file of files) writeFileSync(path.join(f.root,file),repeated[file](count).split("\n").map(line => `${line} `).join("\n"))
  await check(true)
  // The same with every other one put right.
  for (const file of files) writeFileSync(path.join(f.root,file),repeated[file](count).split("\n").map((line,n) => `${n % 2 ? line : line.replace("t/mode-proof/","t/_archive/mode-proof/")} `).join("\n"))
  await check(true)
  for (const file of files) writeFileSync(path.join(f.root,file),right(file))
  await check(false)
})

test("#4091: without Git, an archive that finishes is the last word, whatever earlier attempts left",unreadable,async () => {
  for (const earlier of ["moved back","killed before the move"]) {
    const f = await linkedTask("done")
    await removeTree(path.join(f.root,".git"))
    await fs.chmod(path.join(f.root,"plan.md"),0o444)
    if (earlier === "moved back") {
      await stops["stopped after the move"](f)
      await fs.rename(f.destination,f.source)
    } else recordCapture({root:await fs.realpath(f.root),paths:[source,destination],message:"task_archive: mode-proof",capture:{before:"",branch:"none",expected:[],wrote:[]}})
    assert.deepEqual(named(await retry(f)),["plan.md"],earlier)
    await quiet(f)
    await fs.writeFile(path.join(f.root,"later.md"),"[Proof](t/mode-proof/task.md)\n")
    await quiet(f)
  }
})

test("#4091: without Git, a stopped archive names what Desk can't read or rewrite before it counts as finished",unreadable,async () => {
  const start = async files => {
    const f = await withFiles(files)
    await removeTree(path.join(f.root,".git"))
    await stops["stopped after the move"](f)
    for (const [file,text] of Object.entries({...LINKS,"t/track.md":trackText("_archive/mode-proof"),"_shared/record.json":`${JSON.stringify({source:card})}\n`,[card]:read(f,card).replace("](../../plan.md)","](../../../plan.md)")})) writeFileSync(path.join(f.root,file),text)
    return f
  }
  const f = await start({"my_file.md":"x\n","escaped.md":"[E](t/mode-proof/my\\_x.md)\n",[`${source}/my_x.md`]:"x\n",[`${source}/more.md`]:"[E](../../my\\_file.md) and [here](more.md)\n",[`${source}/bytes.md`]:"x\n"})
  writeFileSync(path.join(f.root,"latin.md"),latin("[Proof](t/mode-proof/task.md) caf\u00e9\n"))
  writeFileSync(path.join(f.root,destination,"bytes.md"),latin("[Plan](../../plan.md) caf\u00e9\n"))
  const result = await retry(f)
  assert.deepEqual(named(result),["escaped.md","latin.md",`${destination}/bytes.md`,`${destination}/more.md`].sort())
  assert.match(result.next,/only this once/u)
  await quiet(f)
  // One that can't be read for now is named as that once, and as old once it can be read.
  for (const file of ["plan.md",inside]) {
    const g = await start({"extra.md":"x\n"}), right = read(g,file)
    writeFileSync(path.join(g.root,file),right.replace(file === inside ? "../../../plan.md" : "t/_archive/",file === inside ? "../../plan.md" : "t/"))
    await fs.chmod(path.join(g.root,file),0o000)
    assert.deepEqual(named(await retry(g)),[file])
    await quiet(g)
    await fs.chmod(path.join(g.root,file),0o644)
    for (let run = 0; run < 2; run++) assert.match(reasons(await retry(g))[file] ?? "",/old folder/u)
    writeFileSync(path.join(g.root,file),right)
    await quiet(g)
  }
})

test("#4091: a long log whose links are all right isn't called old for a later note about the old folder",async () => {
  const line = n => `- ${["Ada","Bo","Cy"][n % 3]} read \`t/mode-proof/notes.md\` for the plan\n`, count = 101
  const f = await withFiles({"list.md":Array.from({length:count},(_,n) => line(n)).join("")})
  await stopAt(f)
  commitMove(f)
  for (const file of ["plan.md","other.md","_shared/record.json","t/track.md"]) await fs.unlink(path.join(f.root,file))
  const right = n => line(n).replace("t/mode-proof/","t/_archive/mode-proof/"), edited = n => n % 2 ? right(n).replace("` for","`, for") : right(n)
  const save = old => { writeFileSync(path.join(f.root,"list.md"),`${Array.from({length:count},(_,n) => n === old ? line(n) : edited(n)).join("")}- The card was at \`t/mode-proof/notes.md\` again\n`); commitAll(f) }
  save(50)
  for (let run = 0; run < 2; run++) assert.ok(named(await retry(f)).includes("list.md"))
  save(-1)
  for (let run = 0; run < 2; run++) assert.ok(!named(await retry(f)).includes("list.md"))
})

test("#4091: without Git, a link that leads to its file from the new folder is never called wrong",async () => {
  const text = "[Goals](../../plan.md#goals), [mine](../../my%20plan.md?raw) and [plain](../../plan.md)\n"
  const f = await withFiles({"my plan.md":"x\n","my_f.md":"x\n",[`${source}/n.md`]:text,[`${source}/e.md`]:"[E](../../my\\_f.md), [F](../../my&#95;f.md#top), [G](<../../my plan.md#top>) and [desk](../../)\n"})
  await removeTree(path.join(f.root,".git"))
  await stopAt(f,"t/track.md")
  assert.equal(read(f,`${destination}/n.md`),text.replaceAll("../../","../../../"))
  // Desk can't rewrite the escaped ones, so they are named once until somebody does.
  writeFileSync(path.join(f.root,`${destination}/e.md`),read(f,`${destination}/e.md`).replaceAll("../../../","../../").replaceAll("../../","../../../"))
  const found = named(await retry(f))
  for (const name of ["n.md","e.md"]) assert.ok(!found.includes(`${destination}/${name}`),name)
})

test("#4091: a retry says which record, track card or folder it couldn't check, and names the rest",unreadable,async () => {
  for (const withGit of [true,false]) for (const [file,mode] of [["_shared/record.json",0o644],["t/track.md",0o644],["private",0o755]]) {
    const f = await withFiles({"extra.md":"x\n"}), about = `${file}, with Git: ${withGit}`
    await fs.mkdir(path.join(f.root,"private"))
    if (!withGit) await removeTree(path.join(f.root,".git"))
    await stops["stopped after the move"](f)
    // Few enough are left that one reply names them all.
    writeFileSync(path.join(f.root,"other.md"),LINKS["other.md"])
    for (const inner of [card,inside]) writeFileSync(path.join(f.root,inner),read(f,inner).replace("](../../plan.md)","](../../../plan.md)"))
    if (withGit) commitAll(f)
    await fs.chmod(path.join(f.root,file),0o000)
    const result = await retry(f)
    assert.match(reasons(result)[file] ?? "",file === "private" ? /couldn't be listed \(EACCES\)/u : /EACCES/u,about)
    assert.ok(named(result).includes("plan.md"),about)
    await retry(f)
    await fs.chmod(path.join(f.root,file),mode)
    const again = named(await retry(f))
    for (const old of ["plan.md","_shared/record.json","t/track.md"]) assert.ok(again.includes(old),`${about}: ${old}`)
  }
})

test("#4091: a file whose repeated links were all edited is checked in seconds, however often it was saved",async () => {
  const count = 1900, line = `- [Notes](t/mode-proof/notes.md) ${"the plan and what it said ".repeat(5)}`
  const f = await withFiles({"list.md":`${line}\n`.repeat(count)})
  await stopAt(f)
  commitMove(f)
  for (const file of ["plan.md","other.md","_shared/record.json","t/track.md"]) await fs.unlink(path.join(f.root,file))
  const save = text => { writeFileSync(path.join(f.root,"list.md"),`${text}\n`.repeat(count)); commitAll(f) }
  for (const version of [1,2,3]) save(`${line}, version ${version}`)
  const began = performance.now()
  assert.ok(named(await retry(f)).includes("list.md"))
  // It took a minute when each pair was compared character by character. A slow machine gets room.
  assert.ok(performance.now() - began < 20_000,`${Math.round(performance.now() - began)} ms`)
  save(line.replace("t/mode-proof/","t/_archive/mode-proof/"))
  assert.ok(!named(await retry(f)).includes("list.md"))
})

test("#4091: without Git, a finished archive doesn't bring up a folder it can't list or an old path in backticks",unreadable,async () => {
  const f = await withFiles({"said.md":"It was in `t/mode-proof/notes.md`\n"})
  await removeTree(path.join(f.root,".git"))
  await stops["stopped after the move"](f)
  for (const [file,text] of Object.entries({...LINKS,"t/track.md":trackText("_archive/mode-proof"),"_shared/record.json":`${JSON.stringify({source:card})}\n`,[card]:read(f,card).replace("](../../plan.md)","](../../../plan.md)")})) writeFileSync(path.join(f.root,file),text)
  assert.ok(!named(await retry(f)).includes("said.md"))
  await fs.mkdir(path.join(f.root,"private"))
  await fs.chmod(path.join(f.root,"private"),0o000)
  await quiet(f)
  await fs.chmod(path.join(f.root,"private"),0o755)
})

test("#4091: an updated file that nobody can read for now doesn't stop a retry",unreadable,async () => {
  const f = await linkedTask("done")
  await stopAt(f,"t/track.md")
  commitMove(f)
  await fs.chmod(path.join(f.root,"plan.md"),0o000)
  const during = await retry(f)
  await fs.chmod(path.join(f.root,"plan.md"),0o644)
  assert.equal(during.status,"already_archived")
  assert.match(reasons(await retry(f))["plan.md"] ?? "",/commit this file/u)
})

test("#4091: a file or folder a retry can't read is named, and the links in the others are updated",unreadable,async () => {
  for (const [file,mode,said] of [["plan.md",0o644,/couldn't be read|EACCES/u],["_shared/record.json",0o644,/couldn't be read|EACCES/u],["private",0o755,/couldn't be listed/u],["_shared/private",0o755,/couldn't be listed/u]]) {
    const f = await linkedTask("done")
    if (file.endsWith("private")) await fs.mkdir(path.join(f.root,file))
    await stopAt(f)
    await fs.chmod(path.join(f.root,file),0o000)
    const result = await retry(f)
    await fs.chmod(path.join(f.root,file),mode)
    assert.equal(result.status,"archived",file)
    assert.match(reasons(result)[file] ?? "",said,file)
    assert.equal(named(result).filter(name => name === file).length,1,file)
    assert.equal(committed(f,"other.md"),"[Notes](t/_archive/mode-proof/notes.md)\n",file)
  }
})

test("#4091: a JSON record that isn't UTF-8 is named and left as it is",async () => {
  for (const withGit of [true,false]) {
    const bytes = Buffer.from('{"source":"t/mode-proof/task.md","note":"caf\u00e9"}\n',"latin1"), other = Buffer.from('{"note":"caf\u00e9"}\n',"latin1")
    const f = await withFiles({"_shared/latin.json":bytes,"_shared/other.json":other})
    if (!withGit) await removeTree(path.join(f.root,".git"))
    await stops["stopped after the move"](f)
    // Few enough are left that one reply names them all.
    if (!withGit) for (const file of ["plan.md","other.md","_shared/record.json"]) await fs.unlink(path.join(f.root,file))
    const result = await retry(f)
    assert.match(reasons(result)["_shared/latin.json"] ?? "",/not UTF-8/u)
    assert.ok(!named(result).includes("_shared/other.json"))
    assert.deepEqual(readFileSync(path.join(f.root,"_shared/latin.json")),bytes)
  }
})

test("#4091: a link with a null character in it doesn't stop the answer",async () => {
  const f = await withFiles({[`${source}/n.md`]:"[N](../a%00b.md)\n"})
  await stops["stopped after the move"](f)
  commitAll(f)
  const result = await retry(f)
  assert.equal(result.status,"already_archived")
  assert.ok(named(result).includes("plan.md"))
})

test("#4091: without Git, a link that now leads to another file is named",async () => {
  for (const link of ["../../my_f.md","../../my\\_f.md"]) {
    const f = await withFiles({"my_f.md":"right\n","t/my_f.md":"other\n",[`${source}/n.md`]:`[N](${link})\n`})
    await removeTree(path.join(f.root,".git"))
    await stops["stopped after the move"](f)
    for (const file of ["plan.md","other.md","_shared/record.json"]) await fs.unlink(path.join(f.root,file))
    assert.ok(named(await retry(f)).includes(`${destination}/n.md`),link)
  }
})

test("#4091: without Git or a record, a track card nobody can read is named, because only it tells of a stopped archive",unreadable,async () => {
  const f = await linkedTask("done"), track = path.join(f.root,"t/track.md")
  await removeTree(path.join(f.root,".git"))
  await fs.rename(f.source,path.join(f.root,destination))
  await fs.chmod(track,0o000)
  assert.deepEqual(named(await retry(f)),["t/track.md"])
  await fs.chmod(track,0o644)
  assert.ok(named(await retry(f)).includes("plan.md"))
})

test("#4091: a large JSON record is checked in seconds",async () => {
  const record = (folder,note) => JSON.stringify(Array.from({length:15_000},(_,index) => ({id:`item-${index}`,source:index < 1000 ? `${folder}/${index}.md` : "none",note})),null,1)
  const f = await withFiles({"_shared/large.json":record("t/mode-proof","checked and kept by the weekly run")})
  await stopAt(f)
  commitMove(f)
  writeFileSync(path.join(f.root,"_shared/large.json"),record("t/_archive/mode-proof","kept again").replace("t/_archive/mode-proof/0.md","t/mode-proof/0.md"))
  commitAll(f)
  const began = performance.now()
  assert.ok(named(await retry(f)).includes("_shared/large.json"))
  assert.ok(performance.now() - began < 20_000,`${Math.round(performance.now() - began)} ms`)
})

test("#4091: a desk that can't be listed is said to be unchecked by a stopped archive, and not brought up by a finished one",unreadable,async () => {
  for (const finished of [false,true]) {
    const f = await linkedTask("done")
    await removeTree(path.join(f.root,".git"))
    await stops["stopped after the move"](f)
    if (finished) {
      for (const [file,text] of Object.entries({...LINKS,"t/track.md":trackText("_archive/mode-proof"),"_shared/record.json":`${JSON.stringify({source:card})}\n`})) writeFileSync(path.join(f.root,file),text)
      for (const inner of [card,inside]) writeFileSync(path.join(f.root,inner),read(f,inner).replace("](../../plan.md)","](../../../plan.md)"))
      await quiet(f)
    }
    await fs.chmod(f.root,0o300)
    const {links} = await retry(f)
    await fs.chmod(f.root,0o755)
    if (finished) assert.equal(links,undefined)
    else assert.match(JSON.stringify(links),/links were not checked/u)
  }
})

test("#4091: a failure that isn't about reading one file still stops the retry",async () => {
  const root = path.resolve("desk"), at = file => path.join(root,file)
  const git = {physicalRoot:root,head:"HEAD",scope:[],spawnGit:() => ({status:0,stdout:"",stderr:""})}
  const recover = code => recoverLinkedFiles(git,{effectiveRoot:root,srcDir:at(source),archiveDir:at(destination),staged:false,wrote:["plan.md"]},async () => { throw Object.assign(new Error("no answer"),{code}) })
  await assert.rejects(recover("git_failed"),/no answer/u)
  assert.match((await recover("EPERM")).not_rewritten[0].reason,/don't let Desk read it \(EPERM\)/u)
})
