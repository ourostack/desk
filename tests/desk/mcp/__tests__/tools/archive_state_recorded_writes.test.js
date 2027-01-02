// What an archive that Git's index lock interrupted may finish on a retry: only the files that still hold what Desk recorded writing.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, existsSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { archiveFixture, archiveWhileLocked, commitOutside, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { savesStillWaiting } from "../../../../../plugins/desk/mcp/src/runtime/waiting-saves.js"
import { realGit } from "./_real_git.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof"
// Files outside the task that link to it, and the text the archive leaves in each.
const linkers = {
  "plans/plan.md":["[Proof](../t/mode-proof/task.md)\n","[Proof](../t/_archive/mode-proof/task.md)\n"],
  "t/other/log.md":["[Proof](../mode-proof/task.md)\n","[Proof](../_archive/mode-proof/task.md)\n"],
  "_shared/record.json":['{"task":"t/mode-proof/task.md"}\n','{"task":"t/_archive/mode-proof/task.md"}\n'],
}
const putLinkers = async f => {
  for (const [file,[text]] of Object.entries(linkers)) {
    await fs.mkdir(path.dirname(path.join(f.root,file)),{recursive:true})
    await fs.writeFile(path.join(f.root,file),text)
    git(f.root,"add","--",file)
  }
  git(f.root,"commit","-qm","linking files")
  return f
}
// Changes the task's own card and log before the archive.
const editTask = async (f,change) => {
  const card = path.join(f.source,"task.md")
  await fs.writeFile(card,change(await fs.readFile(card,"utf8")))
  appendFileSync(path.join(f.source,"log.md"),"\n")
  git(f.root,"add","--",source)
  git(f.root,"commit","-qm","task edit")
  return f
}
const withRow = async f => {
  await fs.writeFile(path.join(f.root,"t/track.md"),"| Slug | State | Doing doc |\n|---|---|---|\n| `mode-proof` | processing | [card](mode-proof/task.md) |\n")
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  return unfinished(f)
}
const withOwnLinks = f => {
  appendFileSync(path.join(f.source,"log.md"),"\n[Plan](../../plans/plan.md)\n")
  return editTask(f,text => `${text}\n[Plan](../../plans/plan.md)\n`)
}
const unfinished = f => editTask(f,text => text.replace(/^status: done$/mu,"status: processing"))
const cancelled = {input:{track:"t",slug:"mode-proof",outcome:"cancelled"}}

for (const saved of ["nothing","the log staged","the log committed"])
for (const [kind,prepare,extra] of [
  ["links in other files",putLinkers],
  ["the card's and log's own links",withOwnLinks],
  ["the card's status",unfinished,cancelled],
  ["the card's status and its track row",withRow,cancelled],
  ["all of them",async f => unfinished(await withOwnLinks(await putLinkers(f))),cancelled],
]) test(`#3956: the returned steps finish an archive that changed ${kind} after ${saved}`,async () => {
  const f = await archiveWhileLocked(await prepare(await taskWithLog()),extra)
  const card = await fs.readFile(path.join(f.destination,"task.md"),"utf8")
  if (saved !== "nothing") git(f.root,"add","--",`${destination}/log.md`)
  if (saved === "the log committed") git(f.root,"commit","-qm","archived log")
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  assert.equal(f.recover.tool,"task_archive")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.equal(git(f.root,"show",`HEAD:${destination}/task.md`),card.trimEnd())
  if (extra) assert.match(card,/^status: cancelled$/mu)
  if (prepare === putLinkers) {
    assert.deepEqual(recovered.links.rewritten.sort(),Object.keys(linkers).sort())
    for (const [file,[,after]] of Object.entries(linkers)) assert.equal(git(f.root,"show",`HEAD:${file}`),after.trimEnd())
  }
  assert.equal(git(f.root,"status","--porcelain","-uall"),"")
  assert.equal(f.read().status,0,"the same check confirms the whole archive landed")
})

for (const saved of ["on disk","staged","committed"])
test(`#3956: the returned steps leave and name another writer's edit ${saved} in a file the archive relinked`,async () => {
  const f = await archiveWhileLocked(await putLinkers(await taskWithLog()))
  const file = path.join(f.root,"plans/plan.md"), mixed = `${linkers["plans/plan.md"][1]}Another writer\n`
  appendFileSync(file,"Another writer\n")
  if (saved !== "on disk") git(f.root,"add","--","plans/plan.md")
  if (saved === "committed") git(f.root,"commit","-qm","plan edit","--","plans/plan.md")
  const held = git(f.root,"show","HEAD:plans/plan.md"), staged = git(f.root,"show",":plans/plan.md")
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.rewritten.sort(),["_shared/record.json","t/other/log.md"])
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),saved === "committed" ? [] : ["plans/plan.md"])
  assert.equal(git(f.root,"show","HEAD:plans/plan.md"),held)
  assert.equal(git(f.root,"show",":plans/plan.md"),staged)
  assert.equal(await fs.readFile(file,"utf8"),mixed)
  assert.deepEqual(git(f.root,"diff","HEAD","--name-only").split("\n").filter(Boolean),saved === "committed" ? [] : ["plans/plan.md"])
  assert.equal(f.read().status,0,"the check confirms the move although one linked file was left out")
})

test("#3956: a retry says nothing of another writer's edit that names the task without linking to it",async () => {
  const f = await taskWithLog(), file = path.join(f.root,"plan.md")
  await fs.writeFile(file,"Plan\n")
  git(f.root,"add","--","plan.md")
  git(f.root,"commit","-qm","plan")
  const pending = await archiveWhileLocked(f)
  appendFileSync(file,"See mode-proof/ soon\n")
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(recovered.links,undefined)
  assert.equal(git(f.root,"status","--porcelain")," M plan.md")
})

for (const committed of [false,true])
test(`#3956: a retry leaves a relinked file whose ${committed ? "committed" : "staged"} bytes are another writer's`,async () => {
  const f = await archiveWhileLocked(await putLinkers(await taskWithLog()))
  const sha = spawnSync("git",["-C",f.root,"hash-object","-w","--stdin"],{input:"Another writer\n",encoding:"utf8"}).stdout.trim()
  git(f.root,"update-index","--cacheinfo",`100644,${sha},plans/plan.md`)
  if (committed) git(f.root,"commit","-qm","plan edit")
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["plans/plan.md"])
  assert.equal(git(f.root,"show",":plans/plan.md"),"Another writer")
  assert.equal(git(f.root,"show","HEAD:plans/plan.md"),committed ? "Another writer" : linkers["plans/plan.md"][0].trimEnd())
  assert.equal(await fs.readFile(path.join(f.root,"plans/plan.md"),"utf8"),linkers["plans/plan.md"][1])
})

for (const committed of [false,true])
test(`#3956: a retry never restores a relinked file another writer deleted${committed ? " and committed" : ""}`,async () => {
  const f = await archiveWhileLocked(await putLinkers(await taskWithLog()))
  await fs.unlink(path.join(f.root,"plans/plan.md"))
  if (committed) git(f.root,"commit","-qm","drop plan","--","plans/plan.md")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),committed ? [] : ["plans/plan.md"])
  assert.equal(git(f.root,"status","--porcelain"),committed ? "" : " D plans/plan.md")
})

test("#3956: a retry finds a relinked file whose link was percent-encoded",async () => {
  const f = await taskWithLog(), file = path.join(f.root,"plan.md")
  await fs.writeFile(file,"[mode-proof](t/%6Dode-proof/task.md)\n")
  git(f.root,"add","--","plan.md")
  git(f.root,"commit","-qm","plan")
  const pending = await archiveWhileLocked(f)
  assert.notEqual(git(f.root,"diff","--name-only","--","plan.md"),"","the archive moved the encoded link")
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.rewritten,["plan.md"])
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#3956: a retry leaves and names a link another writer fixed before the archive",async () => {
  const f = await putLinkers(await taskWithLog()), [,after] = linkers["plans/plan.md"]
  await fs.writeFile(path.join(f.root,"plans/plan.md"),after)
  const pending = await archiveWhileLocked(f)
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["plans/plan.md"])
  assert.equal(git(f.root,"diff","HEAD","--name-only"),"plans/plan.md")
})

test("#3956: a retry trusts the newest record after an earlier archive was undone",async () => {
  const f = await putLinkers(await unfinished(await taskWithLog()))
  await archiveWhileLocked(f,cancelled)
  git(f.root,"checkout","-q","--",".")
  git(f.root,"clean","-fdq")
  const pending = await archiveWhileLocked(f,cancelled)
  assert.equal(pending.read().status,3)
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#3956: Desk's background worker leaves an unfinished move to task_archive",async () => {
  const f = await archiveWhileLocked(await putLinkers(await taskWithLog()))
  // The record is written before anything is staged, so staging exactly those bytes must not make it the worker's to commit.
  git(f.root,"add","-A")
  assert.deepEqual(savesStillWaiting({root:f.root,env:process.env}),[])
})

test("#3956: an edit already in the card when the archive began stops the recovery",async () => {
  const f = await putLinkers(await unfinished(await taskWithLog()))
  appendFileSync(path.join(f.source,"task.md"),"Another writer\n")
  const pending = await archiveWhileLocked(f,cancelled)
  const head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  assert.equal(pending.read().status,4)
  assert.equal((await retry(f,{input:pending.recover.arguments})).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

test("#3956: an archive leaves a log entry added while it was updating links",async () => {
  const f = await withOwnLinks(await taskWithLog()), head = git(f.root,"rev-parse","HEAD")
  const log = path.join(f.destination,"log.md")
  let added = false
  const search = {noteChange() {
    if (added) return
    added = true
    appendFileSync(log,"Another writer\n")
  }}
  const result = await retry(f,{search}).catch(error => error)
  assert.ok(added)
  assert.notEqual(result.status,"archived")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.match(await fs.readFile(log,"utf8"),/\(\.\.\/\.\.\/plans\/plan\.md\)\n\nAnother writer\n$/u)
})

for (const [kind,prepare,extra] of [["its links",withOwnLinks],["its status",unfinished,cancelled]])
test(`#3956: a retry never adopts another writer's edit to a card whose archive changed ${kind}`,async () => {
  const f = await archiveWhileLocked(await prepare(await taskWithLog()),extra)
  const card = path.join(f.destination,"task.md")
  appendFileSync(card,"Another writer\n")
  const text = await fs.readFile(card,"utf8"), head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  assert.equal((await retry(f,{input:f.recover.arguments})).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(await fs.readFile(card,"utf8"),text)
})

test("#3956: a retry leaves and names a track row another writer updated before the archive",async () => {
  const f = await withRow(await taskWithLog()), track = path.join(f.root,"t/track.md")
  const held = git(f.root,"show","HEAD:t/track.md")
  const updated = held.replace("| processing |","| cancelled |").replace("(mode-proof/","(_archive/mode-proof/") + "\n"
  await fs.writeFile(track,updated)
  const pending = await archiveWhileLocked(f,cancelled)
  assert.equal(pending.read().status,3)
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["t/track.md"])
  assert.equal(git(f.root,"show","HEAD:t/track.md"),held)
  assert.equal(await fs.readFile(track,"utf8"),updated)
  assert.equal(git(f.root,"status","--porcelain")," M t/track.md")
})

test("#3956: the returned steps finish an archive whose log another writer committed just before the lock",async () => {
  const f = await unfinished(await taskWithLog()), log = `${destination}/log.md`
  const sha = git(f.root,"rev-parse",`HEAD:${source}/log.md`)
  let saved = false
  const pending = await archiveWhileLocked(f,{...cancelled,spawnGit(command,args,options) {
    if (!saved && args[2] === "ls-files" && args.includes(destination) && existsSync(path.join(f.root,log))) {
      saved = true
      commitOutside(f,log,{sha})
    }
    return realGit(command,args,options)
  }})
  assert.ok(saved)
  git(f.root,"reset","-q","--",log)
  const check = pending.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(pending.read().status,0)
})

test("#3956: the returned steps finish an archive of a task with no log",async () => {
  const f = await archiveWhileLocked(await archiveFixture())
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),f.original)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(f.read().status,0)
})

test("#3956: a retry names a relinked file another writer put back",async () => {
  const f = await archiveWhileLocked(await putLinkers(await taskWithLog()))
  git(f.root,"checkout","-q","--","plans/plan.md")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["plans/plan.md"])
  assert.equal(git(f.root,"show","HEAD:plans/plan.md"),linkers["plans/plan.md"][0].trimEnd())
  assert.equal(git(f.root,"status","--porcelain"),"")
})

for (const [change,edit,named] of [
  ["edited",file => appendFileSync(file,"Another writer\n"),true],
  ["deleted",file => fs.unlink(file),true],
  ["edited and committed",(file,f) => {
    appendFileSync(file,"Another writer\n")
    git(f.root,"commit","-qm","track edit","--","t/track.md")
  },false],
]) test(`#3956: a retry handles a track card with no link whose state the archive changed and another writer ${change}`,async () => {
  const f = await unfinished(await taskWithLog()), track = path.join(f.root,"t/track.md")
  await fs.writeFile(track,"| Slug | State |\n|---|---|\n| `mode-proof` | processing |\n")
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  const pending = await archiveWhileLocked(f,cancelled)
  assert.match(await fs.readFile(track,"utf8"),/`mode-proof` \| cancelled/u)
  await edit(track,f)
  const held = git(f.root,"show","HEAD:t/track.md"), status = git(f.root,"status","--porcelain","--","t/track.md")
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links?.not_rewritten.map(miss => miss.file) ?? [],named ? ["t/track.md"] : [])
  assert.equal(git(f.root,"show","HEAD:t/track.md"),held)
  assert.equal(git(f.root,"status","--porcelain"),status)
  assert.equal(pending.read().status,0,"the check confirms the move although the track card was left out")
})

for (const [name,before,after] of [
  ["plan.md","Plan\n","Plan\n[Proof](t/mode-proof/task.md)\n"],
  ["_shared/record.json","{}\n",linkers["_shared/record.json"][0]],
]) test(`#3956: a retry names ${name} when another writer's uncommitted edit there links to the task's old place`,async () => {
  const f = await taskWithLog(), file = path.join(f.root,name)
  await fs.mkdir(path.dirname(file),{recursive:true})
  await fs.writeFile(file,before)
  git(f.root,"add","--",name)
  git(f.root,"commit","-qm","linking file")
  await fs.writeFile(file,after)
  const pending = await archiveWhileLocked(f)
  const recovered = await retry(f,{input:pending.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),[name])
  assert.equal(git(f.root,"status","--porcelain"),` M ${name}`)
})
