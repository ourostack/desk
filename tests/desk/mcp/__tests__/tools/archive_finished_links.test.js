// A retried archive of a task that was already finished still updates the links its first run never reached, each once (#4091).
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"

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
  await fs.rm(path.join(f.root,".git"),{recursive:true})
  await stops["left only the moved folder"](f)
  const result = await retry(f)
  assert.equal(result.status,"already_archived")
  assert.deepEqual(named(result),["_shared/record.json","other.md","plan.md","t/track.md"])
  assert.match(result.links.not_rewritten[0].reason,/still names the task's old folder/u)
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
  assert.match(result.links.not_rewritten[0].reason,/couldn't be written/u)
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
  // Someone rewrites that line, so only a person can say what the new one means; then they update every link as the archive would have.
  writeFileSync(path.join(f.root,destination,"up.md"),"The [track](../)\n")
  git(f.root,"commit","-qm","reworded","--",destination)
  assert.match(reasons(await retry(f))[`${destination}/up.md`],/can't tell/u)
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

test("#4091: a retry still answers when Git or Desk's own record can't be used",async () => {
  const f = await archiveWhileLocked(await linkedTask("done"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","another session's save of everything")
  const records = path.join(resolveDeskStateDir(),"pending-captures")
  const ours = readdirSync(records).filter(name => name.endsWith(".json") && readFileSync(path.join(records,name),"utf8").includes(f.root))
  assert.ok(ours.length > 0)
  // Desk writes a record beside the old one first, so a file already in that place makes the write fail.
  const blocks = ours.map(name => path.join(records,`${name}.${process.pid}.tmp`))
  for (const file of blocks) writeFileSync(file,"")
  const unsettled = await retry(f)
  assert.equal(unsettled.status,"already_archived")
  assert.equal(unsettled.links,undefined)
  for (const file of blocks) await fs.unlink(file)
  assert.equal((await retry(f)).links,undefined)
  assert.ok(ours.every(name => JSON.parse(readFileSync(path.join(records,name),"utf8")).settled))
})
