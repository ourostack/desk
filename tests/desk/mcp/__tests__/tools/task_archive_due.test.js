import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { task_create, task_update, task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { archiveMessage, readersTold } from "../../../../../plugins/desk/mcp/src/tools/task-archive-due.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { openArchiveMoveSession } from "../../../../../plugins/desk/mcp/src/tools/archive-move.js"
import { createFocusHolder } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { mkTempDeskRoot, readFront } from "./_helpers.js"
import { archiveFixture, git } from "./_archive_state_helpers.js"
import { beforeLanding } from "../_index_commit_seam.js"

const target = {track:"t",slug:"owned-work"}
const evidence = {kind: "non_code", screenshot: "https://example.invalid/shot.png", ref:"https://example.invalid/owned-proof"}
const noPush = () => {}

async function fixture(person = null) {
  const root = await mkTempDeskRoot()
  await task_create({deskRoot:root,person,input:{...target,title:"Owned work",status:"processing"},schedulePush:noPush})
  const prefix = person === null ? root : path.join(root,"desks",person)
  return {root,prefix,file:path.join(prefix,"t","owned-work","task.md")}
}

const update = (f,input,extra = {}) => task_update({deskRoot:f.root,input:{...target,...input},schedulePush:noPush,...extra})
const focus = (f,extra = {}) => taskFocus({deskRoot:f.root,input:target,...extra})

function assertDue(result,key = target) {
  assert.deepEqual(result.archive_due,key)
  assert.match(result.archive_next_action,/owning main agent/u)
  assert.match(result.archive_next_action,/task_archive/u)
  assert.match(result.archive_next_action,/before final delivery/u)
  assert.match(result.archive_next_action,/archive_pending/u)
  assert.match(result.archive_next_action,/unsigned/u)
}

function assertNotDue(result) {
  assert.equal(Object.hasOwn(result,"archive_due"),false)
  assert.equal(Object.hasOwn(result,"archive_next_action"),false)
}

const readerCall = (result) => JSON.parse(/call task_update (\{.*?\}+)(?:, then|\.$)/u.exec(result.live_readers_note)[1])

test("a finished task says who reads its folder, and archiving it names them and the call that brings it back", async () => {
  const f = await archiveFixture()
  const key = { track: "t", slug: "mode-proof" }
  const tools = { deskRoot: f.root, schedulePush: noPush }
  const declared = await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["nightly importer", "daily report"] } } })
  assertNotDue(declared)
  assert.match(declared.live_readers_note, /^Keep this folder where it is.*nightly importer, daily report/u)
  const cleared = await task_update({ ...tools, input: readerCall(declared) })
  assertDue(cleared, key)
  assert.equal(cleared.live_readers_note, undefined)
  await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["nightly importer", "daily report"] } } })

  const archived = await task_archive({ ...tools, input: key })
  assert.equal(archived.status, "archived")
  assert.match(archived.live_readers_note, /^Restore this folder.*nightly importer, daily report.*t\/mode-proof will miss it/u)
  assert.equal(git(f.root, "show", "HEAD:t/_archive/mode-proof/companion.txt"), "peer.txt")
  assert.deepEqual(readerCall(archived), { ...key, unarchive: true })
  const reply = await callTool({ ...tools, name: "task_update", input: readerCall(archived) })
  assert.equal(reply.isError, undefined, reply.content[0].text)
  assert.equal(git(f.root, "show", "HEAD:t/mode-proof/companion.txt"), "peer.txt")
  assert.deepEqual((await readFront(path.join(f.source, "task.md"))).data.live_readers, ["nightly importer", "daily report"])
})

test("archiving one file names the readers, and the way back it gives works", async () => {
  const f = await archiveFixture()
  const key = { track: "t", slug: "mode-proof" }
  const tools = { deskRoot: f.root, schedulePush: noPush }
  await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["dashboard"] } } })
  const archived = await task_archive({ ...tools, input: { ...key, file: "companion.txt" } })
  assert.equal(archived.status, "archived")
  assert.match(archived.live_readers_note, /dashboard.*move t\/mode-proof\/_archive\/companion\.txt back to t\/mode-proof\/companion\.txt/u)
  await fs.rename(path.join(f.root, archived.to), path.join(f.root, archived.from))
  const saved = await callTool({ ...tools, name: "desk_save", input: JSON.parse(/desk_save (\{.*\})\./u.exec(archived.live_readers_note)[1]) })
  assert.equal(saved.isError, undefined, saved.content[0].text)
  assert.equal(git(f.root, "show", "HEAD:t/mode-proof/companion.txt"), "peer.txt")
})

test("a reader declared at completion suppresses the archive cue, even on a crew desk", async () => {
  const f = await fixture("owner")
  const input = { ...target, status: "done", evidence, frontmatter: { live_readers: ["site builder"] } }
  const result = await update(f, input, { person: "owner" })
  assertNotDue(result)
  assert.equal(result.signoff, "delivered_unsigned")
  assert.match(result.live_readers_note, /site builder/u)
  const archived = await task_archive({ deskRoot: f.root, person: "owner", input: target })
  assert.equal(archived.status, "archived")
  assert.match(archived.live_readers_note, /site builder/u)
})

test("a reader list Desk can't read is refused from a call, and named when it is already on the card", async () => {
  const f = await fixture()
  const before = await fs.readFile(f.file)
  for (const live_readers of [null, true, "importer", ["importer", "  "], [42], ["two\nlines"]]) {
    await assert.rejects(update(f, { frontmatter: { live_readers } }), { code: "task_update_invalid_live_readers" })
  }
  assert.deepEqual(await fs.readFile(f.file), before)
  await fs.writeFile(f.file, "---\nstatus: cancelled\nlive_readers: null\n---\n")
  const seen = await focus(f)
  assertNotDue(seen)
  assert.match(seen.live_readers_note, /couldn't read the card's list/u)
  assertNotDue(await update(f, { frontmatter: { live_readers: ["importer"] } }))
  assertDue(await update(f, { frontmatter: { live_readers: [] } }))
  await fs.writeFile(f.file, "---\nstatus: cancelled\nlive_readers: null\n---\n")
  const archived = await task_archive({ deskRoot: f.root, input: target })
  assert.equal(archived.status, "archived")
  assert.match(archived.live_readers_note, /couldn't read the card's list/u)
})

test("an update of a card whose readers were removed by hand is saved, and says once how to put them back", async () => {
  const f = await archiveFixture()
  const key = { track: "t", slug: "mode-proof" }
  const tools = { deskRoot: f.root, schedulePush: noPush }
  await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["dashboard"] } } })
  await fs.writeFile(path.join(f.source, "task.md"), f.card)
  const seen = await taskFocus({ ...tools, input: key })
  assertNotDue(seen)
  assert.match(seen.live_readers_note, /dashboard/u)
  const saved = await task_update({ ...tools, input: { ...key, note: "Unrelated correction" } })
  assert.equal(saved.status, "updated")
  assert.match(saved.live_readers_note, /^Restore `live_readers`.*dashboard/u)
  assert.equal((await task_update({ ...tools, input: { ...key, note: "Another" } })).live_readers_note, undefined)
  await task_update({ ...tools, input: readerCall(saved) })
  assert.deepEqual((await readFront(path.join(f.source, "task.md"))).data.live_readers, ["dashboard"])
})

test("readers only on the committed card are still named, and so is a committed card Git can't read", async () => {
  const f = await archiveFixture()
  const key = { track: "t", slug: "mode-proof" }
  const tools = { deskRoot: f.root, schedulePush: noPush }
  const file = path.join(f.source, "task.md")
  await fs.writeFile(file, "---\nstatus: done\nlive_readers: [broken\n---\n")
  git(f.root, "commit", "-qam", "invalid declaration")
  await fs.writeFile(file, String(f.card).replace("status: done", "status: cancelled"))
  assert.match((await taskFocus({ ...tools, input: key })).live_readers_note, /couldn't read the card's list/u)
  const updated = await task_update({ ...tools, input: { ...key, note: "Unrelated" } })
  assert.equal(updated.status, "updated")
  assert.match(updated.live_readers_note, /the last saved card in Git isn't readable/u)
  await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["dashboard"] } } })
  await fs.writeFile(file, f.card)
  const archived = await task_archive({ ...tools, input: { ...key, file: "companion.txt" } })
  assert.match(archived.live_readers_note, /dashboard/u)
})

test("a card another session changes while the move is planned stays where it is", async () => {
  const f = await fixture()
  const openArchiveMove = async pair => {
    await update(f, { frontmatter: { live_readers: ["late reader"] } })
    return openArchiveMoveSession(pair)
  }
  await assert.rejects(task_archive({ deskRoot: f.root, input: { ...target, outcome: "cancelled" }, openArchiveMove }), { code: "task_archive_the_card_changed_during_completion" })
  assert.equal((await readFront(f.file)).data.status, "processing")
  await assert.rejects(fs.stat(path.join(f.root, "t", "_archive")), { code: "ENOENT" })
  const archived = await task_archive({ deskRoot: f.root, input: { ...target, outcome: "cancelled" } })
  assert.match(archived.live_readers_note, /late reader/u)
})

test("given both evidence and a cancelled outcome, the task is archived as cancelled and the answer says so", async () => {
  const f = await fixture()
  const archived = await task_archive({ deskRoot: f.root, input: { ...target, evidence, outcome: "cancelled" }, schedulePush: noPush })
  assert.equal(archived.status, "archived")
  assert.match(archived.outcome_note, /archived as cancelled/u)
  const { data } = await readFront(path.join(f.root, archived.path))
  assert.equal(data.status, "cancelled")
  assert.equal(data.evidence, undefined)
})

test("evidence and an outcome given for a task that is already finished are said to be unused", async () => {
  const f = await fixture()
  await update(f, { frontmatter: { status: "cancelled" } })
  const archived = await task_archive({ deskRoot: f.root, input: { ...target, evidence, outcome: "cancelled" }, schedulePush: noPush })
  assert.equal(archived.status, "archived")
  assert.match(archived.outcome_note, /neither was used/u)
})

test("the readers an archive's commit names are read back, and a damaged line names none", () => {
  assert.deepEqual(readersTold(archiveMessage("task_archive: t/x", ["importer"])), ["importer"])
  assert.deepEqual(readersTold(archiveMessage("task_archive: t/x", ["importer"]).slice(0, -1)), [])
  assert.deepEqual(readersTold("task_archive: t/x"), [])
})

for (const status of ["done","cancelled"]) test(`a live ${status} update advises archival without performing it`,async () => {
  const f = await fixture()
  const result = await update(f,{frontmatter:{status},...(status === "done" ? {evidence} : {})})
  assert.equal(result.status,"updated")
  assertDue(result)
  assert.equal((await readFront(f.file)).data.status,status)
  await assert.rejects(fs.lstat(path.join(f.prefix,"t","_archive","owned-work")),{code:"ENOENT"})
  assertDue(await update(f,{status}))
})

test("explicit terminal focus and resumed reinspection are read-only archive advice",async () => {
  const f = await archiveFixture(), key = {track:"t",slug:"mode-proof"}
  const file = path.join(f.source,"task.md"), bytes = await fs.readFile(file)
  const statusContext = {focus:createFocusHolder()}
  const first = await taskFocus({deskRoot:f.root,input:key,statusContext})
  assertDue(first,key)
  assert.deepEqual(statusContext.focus.get(),key)
  const resumed = await taskFocus({deskRoot:f.root,input:key,statusContext:{focus:createFocusHolder()}})
  assertDue(resumed,key)
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),f.index)
  assert.deepEqual(await fs.readFile(file),bytes)
})

for (const status of ["processing","mystery","",null]) test(`focus has no archive advice for ${JSON.stringify(status)} status`,async () => {
  const f = await fixture()
  await fs.writeFile(f.file,`---\nstatus: ${JSON.stringify(status)}\n---\n\nOwned body.\n`)
  const before = await fs.readFile(f.file)
  assertNotDue(await focus(f))
  assert.deepEqual(await fs.readFile(f.file),before)
})

test("ordinary nonterminal updates keep their recorded next step and have no archive advice",async () => {
  const f = await fixture()
  const result = await update(f,{note:"Still working",next_step:"Verify owned work"})
  assertNotDue(result)
  assert.equal(result.next_step,"Verify owned work")
  assert.equal((await focus(f)).next_step,"Verify owned work")
})

test("another held focus is not changed or represented as archive ownership",async () => {
  const f = await fixture(), held = {track:"peer-track",slug:"peer-work"}, holder = createFocusHolder()
  holder.set(held)
  const result = await update(f,{status:"cancelled"},{statusContext:{focus:holder}})
  assertDue(result)
  assert.match(result.focus_note,/focused on peer-track\/peer-work/u)
  assert.deepEqual(holder.get(),held)
  assert.equal(result.accepted,undefined)
})

test("crew archive advice uses only the task key in the server's bound person",async () => {
  const f = await fixture("owner")
  assertDue(await update(f,{status:"cancelled"},{person:"owner"}))
  const result = await callTool({deskRoot:f.root,person:"owner",name:"task_focus",input:target})
  assert.equal(result.isError,undefined)
  assertDue(JSON.parse(result.content[0].text))
  await assert.rejects(focus(f,{person:"other"}),/card not found/u)
  assert.equal(await fs.readFile(f.file,"utf8").then(text => text.includes("status: cancelled")),true)
})

test("a successful explicit archive clears advice without altering evidence or unsigned delivery",async () => {
  const f = await fixture()
  const delivered = await update(f,{status:"done",evidence})
  assertDue(delivered)
  assert.equal(delivered.signoff,"delivered_unsigned")
  assert.deepEqual(delivered.signoff_packet,["Asked: Owned work",`Delivered: ${evidence.ref}`,"Accept or send back?"])
  const before = (await readFront(f.file)).data
  assert.equal(before.signoff.state,"delivered_unsigned")
  assert.equal(before.flow.deliveries,1)
  const archived = await task_archive({deskRoot:f.root,input:target,schedulePush:noPush})
  assert.equal(archived.status,"archived")
  assert.deepEqual(archived.signoff_packet,delivered.signoff_packet)
  const result = await focus(f)
  assert.equal(result.archived,true)
  assertNotDue(result)
  const after = (await readFront(path.join(f.prefix,"t","_archive","owned-work","task.md"))).data
  for (const field of ["evidence","delivery","job_id","flow","signoff","accepted","factory_report","factory_report_unavailable"])
    assert.deepEqual(after[field],before[field],`${field} is not recreated by archive advice`)
  assertNotDue(await task_archive({deskRoot:f.root,input:target,schedulePush:noPush}))
})

test("an archive refusal leaves live terminal advice available rather than claiming the move",async () => {
  const f = await archiveFixture(), key = {track:"t",slug:"mode-proof"}
  await fs.writeFile(path.join(f.source,"outside.txt"),"OUTSIDE_BYTES\n")
  await assert.rejects(task_archive({deskRoot:f.root,input:key,schedulePush:noPush}),/untracked companion/u)
  assertDue(await taskFocus({deskRoot:f.root,input:key}),key)
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),f.index)
  assert.equal(await fs.readFile(path.join(f.source,"outside.txt"),"utf8"),"OUTSIDE_BYTES\n")
})

test("an interrupted publication retains its own pending action, not a fresh live-task cue",async () => {
  const f = await archiveFixture(), key = {track:"t",slug:"mode-proof"}
  // The archive's temporary-index commit is refused before it lands: its pre-commit step (#632 commits without `git commit`).
  const spawnGit = (command,args,options) => args[2] === "commit" || beforeLanding(args)
    ? {status:1,stdout:"",stderr:"CONTROLLED_ARCHIVE_COMMIT_FAILURE"} : spawnSync(command,args,options)
  const result = await task_archive({deskRoot:f.root,input:key,spawnGit,schedulePush:() => assert.fail("failed publication is not pushed")})
  assert.equal(result.status,"archive_pending")
  assert.match(result.next_action,/do not repeat the directory move/u)
  assertNotDue(result)
  const inspected = await taskFocus({deskRoot:f.root,input:key})
  assert.equal(inspected.archived,true)
  assertNotDue(inspected)
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
})

test("terminal archive advice does not add a second Git commit or push",async () => {
  const f = await archiveFixture()
  const before = Number(git(f.root,"rev-list","--count","HEAD")), pushes = []
  const result = await task_update({deskRoot:f.root,input:{track:"t",slug:"mode-proof",status:"done",note:"Owned terminal note"},
    schedulePush:request => pushes.push(request)})
  assertDue(result,{track:"t",slug:"mode-proof"})
  assert.equal(Number(git(f.root,"rev-list","--count","HEAD")),before+1)
  assert.deepEqual(pushes,[{root:f.root}])
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.ok(await fs.stat(f.source))
  await assert.rejects(fs.lstat(f.destination),{code:"ENOENT"})
})

test("readers dropped by hand are named without the ones still there, and never with a credential", async () => {
  const f = await archiveFixture()
  const key = { track: "t", slug: "mode-proof" }
  const tools = { deskRoot: f.root, schedulePush: noPush }
  const secret = `ghp_${"a1B2".repeat(9)}`
  const onDisk = () => fs.writeFile(path.join(f.source, "task.md"), String(f.card).replace("status: done", "status: done\nlive_readers: [dashboard]"))
  await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["dashboard", "importer"] } } })
  await onDisk()
  const plain = await task_update({ ...tools, input: { ...key, note: "One" } })
  assert.match(plain.live_readers_note, /doesn't: importer\./u)
  assert.deepEqual(readerCall(plain).frontmatter.live_readers, ["dashboard", "importer"])
  await task_update({ ...tools, input: { ...key, frontmatter: { live_readers: ["dashboard", secret] } } })
  await onDisk()
  const hidden = await task_update({ ...tools, input: { ...key, note: "Two" } })
  assert.match(hidden.live_readers_note, /names Desk doesn't show here/u)
  assert.ok(!hidden.live_readers_note.includes(secret))
})
