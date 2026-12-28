// A retried archive of a task that was already finished still updates the links its first run never reached, each once (#4091).
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"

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
