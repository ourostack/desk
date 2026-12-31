// An archive that stops after it moved the folder, on its first run or on a retry, and what the next run may finish.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveFixture, archiveWhileLocked, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"
import * as worktree from "../runtime/_desk_worktree_helpers.js"
import { writeCaptureRecord } from "../../../../../plugins/desk/mcp/src/util/capture-record.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { STORE, json, scratch } from "../factory/_session_helpers.js"
import { removeTree } from "../_remove_tree.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { setConsent } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"

// The tests, given to `test` one by one: a Windows machine needs them in several files (archive_stopped_before_commit_part1.test.js and on).
export function tests(test) {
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
  assert.match(waiting.next,/^Call task_archive with \{"track":"t","slug":"mode-proof","evidence":/u)
  assert.equal(waiting.next_action,waiting.next)
  assertRoute(waiting.route_around)
  assert.equal(waiting.route_around.held,undefined)
  assert.equal(waiting.route_around.steps.at(-1).step,waiting.next)
  const elsewhere = await retry(f,{statusContext:{desk:"other"}})
  assert.match(elsewhere.next,/^Call task_archive with \{"desk":"other",/u)
  assert.equal(elsewhere.route_around.steps.at(-1).arguments.desk,"other")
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

// Someone commits the moved folder while its card still says processing.
async function movedUnfinished(change) {
  const f = await unfinishedTask(change)
  await assert.rejects(retry(f,{...cancelled,spawnGit:savedDuringHash(f.root,`${destination}/task.md`)}))
  assert.equal((await retry(f,cancelled)).status,"archive_pending")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","whole desk")
  return f
}
const finishingCall = next => JSON.parse(/task_update with (\{.*?\}) to finish/u.exec(next)[1])
// The desk is on a branch, and what it committed there isn't on origin's main yet.
async function onBranch(f,published) {
  const origin = path.join(await mkTempDeskRoot(),"origin.git")
  git(f.root,"init","-q","--bare","-b","main",origin)
  git(f.root,"remote","add","origin",origin)
  git(f.root,"push","-q","origin",`${published}:refs/heads/main`)
  git(f.root,"remote","set-head","origin","main")
  git(f.root,"checkout","-q","-b","feature")
}
const saved = f => ({head:git(f.root,"rev-parse","HEAD"),index:git(f.root,"ls-files","-s"),status:git(f.root,"status","--porcelain")})

test("#4056: the call that finishes a card in another desk names that desk",async () => {
  const f = await movedUnfinished(), bound = await archiveFixture()
  const env = {...process.env,DESK_REGISTRY:path.join(await mkTempDeskRoot(),"desks.md")}
  await fs.writeFile(env.DESK_REGISTRY,`| desk | local path | repo |\n|---|---|---|\n| other | ${f.root} | sample/other |\n`)
  const call = async (name,input) => JSON.parse((await callTool({deskRoot:bound.root,name,input,env})).content[0].text)
  const own = readFileSync(path.join(bound.source,"task.md"),"utf8")
  const input = finishingCall((await call("task_archive",{desk:"other",...cancelled.input})).next)
  assert.equal(input.desk,"other")
  // macOS reaches its temporary folder through a link.
  assert.equal(await fs.realpath((await call("task_update",input)).desk_root),await fs.realpath(f.root))
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: cancelled$/mu)
  assert.equal(readFileSync(path.join(bound.source,"task.md"),"utf8"),own)
})

test("#4056: a locked archive in another desk returns a task_archive step that names it",async () => {
  const f = await unfinishedTask()
  const context = {statusContext:{desk:"other"}}
  const {recover} = await archiveWhileLocked(f,{...cancelled,...context})
  assert.deepEqual(recover.arguments,{desk:"other",track:"t",slug:"mode-proof"})
})

test("#4056: an unfinished card whose move is only on this branch is finished after the branch is merged",async () => {
  const f = await movedUnfinished()
  await onBranch(f,"HEAD~1")
  const before = saved(f)
  const waiting = await retry(f,cancelled)
  assert.match(waiting.next,/^Merge this checkout's branch into main and fetch first/u)
  assert.deepEqual(saved(f),before)
  git(f.root,"push","-q","origin","feature:main")
  const {next} = await retry(f,cancelled)
  assert.match(next,/^Call task_update/u)
  const result = await task_update({deskRoot:f.root,input:finishingCall(next),schedulePush:() => {}})
  assert.equal(result.commit,undefined,result.commit?.reason)
  assert.match(git(f.root,"show",`origin/main:${destination}/task.md`),/^status: cancelled$/mu)
})

test("#4056: a rewritten card whose move is only on this branch is saved after the branch is merged",() => landedLate(async f => {
  await onBranch(f,"HEAD~1")
  const before = saved(f)
  const waiting = await retry(f)
  assert.equal(waiting.status,"archive_pending")
  assert.match(waiting.next,/^Merge this checkout's branch into main and fetch first.* Then call task_archive with \{"track":"t","slug":"mode-proof"\}\.$/u)
  assertRoute(waiting.route_around)
  assert.deepEqual(waiting.route_around.steps.at(-1).arguments,{track:"t",slug:"mode-proof"})
  assert.match((await retry(f,{statusContext:{desk:"other"}})).next,/Then call task_archive with \{"desk":"other",/u)
  assert.deepEqual(saved(f),before)
  git(f.root,"push","-q","origin","feature:main")
  const recovered = await retry(f)
  assert.equal(recovered.status,"already_archived",recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"show",`origin/main:${destination}/task.md`),git(f.root,"show",`HEAD:${destination}/task.md`))
  assert.equal(git(f.root,"status","--porcelain"),"")
}))

test("#4143: a rewritten card is never published over one somebody changed on the default branch after the move got there",() => landedLate(async f => {
  await onBranch(f,"HEAD")
  const other = path.join(await mkTempDeskRoot(),"other")
  git(f.root,"clone","-q",path.resolve(f.root,git(f.root,"remote","get-url","origin").trim()),other)
  git(other,"config","user.name","Other"); git(other,"config","user.email","other@example.invalid")
  appendFileSync(path.join(other,destination,"task.md"),"Theirs\n")
  git(other,"commit","-qam","theirs"); git(other,"push","-q")
  const waiting = await retry(f)
  assert.equal(waiting.status,"archive_pending")
  assertRoute(waiting.route_around)
  assert.match(git(other,"ls-remote","origin","main"),new RegExp(`^${git(other,"rev-parse","HEAD").trim()}`,"u"))
}))

// A linked worktree with its own pull request, where the moved folder is committed but isn't on the default branch.
const lane = { from:"track/existing",to:"track/_archive/existing" }
async function movedInWorktree(t) {
  const f = worktree.fixture(t), before = worktree.git(f.lane,"rev-parse","HEAD")
  worktree.git(f.lane,"sparse-checkout","add",`/${lane.to}/`)
  await fs.mkdir(path.join(f.lane,"track/_archive"),{recursive:true})
  worktree.git(f.lane,"mv",lane.from,lane.to)
  worktree.git(f.lane,"commit","-qm","task_archive: track/existing")
  return {...f,before,card:path.join(f.lane,lane.to,"task.md"),pushed:() => worktree.git(f.origin,"show",`${worktree.branch}:${lane.to}/task.md`)}
}

test("#4056: in a linked worktree, the call that finishes a card doesn't wait for a merge",async t => {
  const f = await movedInWorktree(t)
  const {next,status} = await f.call("task_archive",{...worktree.task,outcome:"cancelled"})
  assert.equal(status,"already_archived")
  assert.match(next,/^Call task_update/u)
  await f.call("task_update",finishingCall(next))
  assert.match(f.pushed(),/^status: cancelled$/mu)
})

test("#4056: in a linked worktree, a retry saves the card it rewrote without waiting for a merge",async t => {
  const f = await movedInWorktree(t)
  await fs.writeFile(f.card,(await fs.readFile(f.card,"utf8")).replace(/^status: .*$/mu,"status: cancelled"))
  const wrote = [`100644 ${worktree.git(f.lane,"hash-object",f.card)}\t${lane.to}/task.md`]
  writeCaptureRecord({stateDir:resolveDeskStateDir(),root:worktree.git(f.lane,"rev-parse","--show-toplevel"),paths:[lane.from,lane.to],
    message:"task_archive: track/existing",capture:{before:f.before,branch:worktree.branch,expected:wrote,wrote}})
  const result = await f.call("task_archive",worktree.task)
  assert.equal(result.status,"already_archived",result.publication?.reason)
  assert.match(f.pushed(),/^status: cancelled$/mu)
  assert.equal(worktree.git(f.lane,"status","--porcelain"),"")
})

test("#4056: the blanks in a reply's example call are refused, and nothing changes",async () => {
  const f = await taskWithLog()
  const card = path.join(f.source,"task.md")
  await fs.writeFile(card,(await fs.readFile(card,"utf8")).replace(/^status: done$/mu,"status: processing"))
  git(f.root,"commit","-qam","processing")
  await fs.rename(f.source,f.destination)
  const waiting = await retry(f), before = saved(f)
  const blank = waiting.route_around.steps.at(-1).arguments
  await assert.rejects(retry(f,{input:blank}),/Pass the real kind in `evidence`.*nothing was changed/u)
  await assert.rejects(retry(f,{input:{...blank,evidence:{kind:"other",ref:blank.evidence.ref}}}),/Pass the real ref/u)
  assert.deepEqual(saved(f),before)
  assert.match(git(f.root,"show","HEAD:t/mode-proof/task.md"),/^status: processing$/mu)
})

// A file Git ignores has no committed text to compare with, so only Desk's own record can show that its links are up to date.
const ignoredFile = "scratch.md"
async function taskWithIgnoredFile(text) {
  const f = await taskWithLog(), card = path.join(f.source,"task.md")
  await fs.writeFile(path.join(f.root,".gitignore"),`${ignoredFile}\n`)
  await fs.writeFile(path.join(f.root,"plan.md"),"[Proof](t/mode-proof/task.md)\n")
  await fs.writeFile(card,(await fs.readFile(card,"utf8")).replace(/^status: done$/mu,"status: processing"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","processing")
  if (text) await fs.writeFile(path.join(f.source,ignoredFile),text)
  return f
}
const oldLink = "[Peer](../peer/task.md)\n", newLink = "[Peer](../../peer/task.md)\n"
for (const [how,before,stopAt,edit] of [
  ["the archive updated and someone then edited",oldLink,"plan.md",`${newLink}Another writer\n`],
  ["the archive never reached",oldLink,source,oldLink],
  ["someone corrected after the archive stopped",oldLink,source,newLink],
  ["someone added after the archive stopped",null,source,newLink],
]) test(`#4056: a retry leaves alone, and names, an ignored file ${how}`,async () => {
  const f = await taskWithIgnoredFile(before), file = path.join(f.destination,ignoredFile)
  await assert.rejects(retry(f,{...cancelled,search:{noteChange(changed) { if (changed === stopAt) throw new Error("stopped") }}}),/stopped/u)
  await fs.writeFile(file,edit)
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(await fs.readFile(file,"utf8"),edit)
  assert.deepEqual(result.links.not_rewritten.filter(miss => miss.file.endsWith(ignoredFile)),
    [{file:`${destination}/${ignoredFile}`,reason:"Git ignores this file, so Desk can't tell whether its links are already up to date; check them by hand"}])
})

test("#4056: a retry finishes an archive whose commit was refused after it updated an ignored file",async () => {
  const f = await taskWithIgnoredFile(oldLink), lock = path.join(f.root,".git","refs","heads","main.lock")
  await fs.writeFile(lock,"",{flag:"wx"})
  assert.equal((await retry(f,cancelled)).status,"archive_pending")
  await fs.unlink(lock)
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertMoved(f)
  assert.equal(await fs.readFile(path.join(f.destination,ignoredFile),"utf8"),newLink)
  assert.equal(git(f.root,"ls-files","--",destination).includes(ignoredFile),false)
  const stored = git(f.root,"cat-file","--batch-check=%(objectname)","--batch-all-objects").split("\n")
  assert.equal(stored.includes(git(f.root,"hash-object",path.join(f.destination,ignoredFile))),false,"Git keeps no copy of it")
  assert.equal(git(f.root,"status","--porcelain"),"")
})

for (const status of ["done","processing"])
test(`#4056: a ${status} card that isn't UTF-8 keeps every byte`,async () => {
  const f = await taskWithLog(), card = path.join(f.source,"task.md")
  const bytes = Buffer.concat([Buffer.from(`---\nschema_version: 1\ntitle: Proof\nstatus: ${status}\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n[Plan](../../plan.md) caf`),Buffer.from([0xe9,0x0a])])
  await fs.writeFile(card,bytes)
  git(f.root,"commit","-qam","latin-1 card")
  if (status === "processing") {
    await assert.rejects(retry(f,{input:{track:"t",slug:"mode-proof",outcome:"cancelled"}}),/Save task\.md as UTF-8/u)
    assert.ok((await fs.readFile(card)).equals(bytes))
    return
  }
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.ok((await fs.readFile(path.join(f.destination,"task.md"))).equals(bytes))
  assert.equal(git(f.root,"rev-parse","HEAD:t/_archive/mode-proof/task.md"),git(f.root,"hash-object","--no-filters",path.join(f.destination,"task.md")))
})

for (const moved of [false,true])
test(`#4056: a done card that isn't UTF-8 and says why it has no report is archived whole ${moved ? "by a retry" : "on the first call"}`,() => reasoned(async ({f,extra,B}) => {
  const card = path.join(f.source,"task.md")
  const bytes = Buffer.concat([await fs.readFile(card),Buffer.from([0x63,0x61,0x66,0xe9,0x0a])])
  await fs.writeFile(card,bytes)
  git(f.root,"commit","-qam","latin-1 card")
  B()
  if (moved) await archiveWhileLocked(f,extra)
  const first = await retry(f,extra)
  assert.equal(first.status,"archived",first.publication?.reason)
  assert.equal(first.factory_report_unavailable,undefined,"the card doesn't hold the new reason")
  assertMoved(f)
  const head = git(f.root,"rev-parse","HEAD")
  for (let run = 0; run < 2; run++) {
    const again = await retry(f,extra)
    assert.equal(again.status,"already_archived",again.publication?.reason)
    assert.equal(again.factory_report_unavailable,undefined)
  }
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.ok((await fs.readFile(path.join(f.destination,"task.md"))).equals(bytes))
}))

// The card's text once, in the encoding its author used, and once saved as UTF-8.
const latinCard = Buffer.from("---\nschema_version: 1\ntitle: Proof\nstatus: processing\ncreated: '2026-01-01T09:00:00Z'\nupdated: '2026-01-01T09:00:00Z'\n---\n\ncaf\u00e9\n","latin1")
const utf8Card = Buffer.from(latinCard.toString("latin1"),"utf8")
async function movedLatinCard() {
  const f = await taskWithLog()
  await fs.writeFile(path.join(f.source,"task.md"),latinCard)
  git(f.root,"commit","-qam","latin-1 card")
  await fs.rename(f.source,f.destination)
  return f
}
for (const staged of [false,true])
test(`#4056: the steps for a moved card that isn't UTF-8 finish the archive when the move is ${staged ? "" : "not "}staged`,async () => {
  const f = await movedLatinCard()
  if (staged) git(f.root,"add","-A")
  await assert.rejects(retry(f,cancelled),error => {
    assert.match(error.message,/Move t\/_archive\/mode-proof back to t\/mode-proof, unstage both folders if Git has the move staged, save task\.md there as UTF-8, then run task_archive again/u)
    return true
  })
  git(f.root,"reset","-q","--",source,destination)
  await fs.rename(f.destination,f.source)
  await fs.writeFile(path.join(f.source,"task.md"),utf8Card)
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  assertMoved(f)
  assert.match(readFileSync(path.join(f.destination,"task.md"),"utf8"),/^status: cancelled$[\s\S]*caf\u00e9/mu)
})

test("#4056: when the committed card isn't UTF-8, the reply says to save it as UTF-8 before task_update",async () => {
  const f = await movedLatinCard(), card = path.join(f.destination,"task.md")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","moved by hand")
  const result = await retry(f,cancelled)
  assert.match(result.next,/^Save t\/_archive\/mode-proof\/task\.md as UTF-8, then call task_update with /u)
  assert.ok(readFileSync(card).equals(latinCard))
  await fs.writeFile(card,utf8Card)
  await task_update({deskRoot:f.root,input:finishingCall(result.next),schedulePush:() => {}})
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: cancelled$[\s\S]*caf\u00e9/mu)
})

test("#4056: evidence written as a Markdown autolink is real evidence",async () => {
  const f = await unfinishedTask()
  const result = await retry(f,{input:{track:"t",slug:"mode-proof",evidence:{kind:"other",ref:"<https://example.com/report>"}}})
  assert.equal(result.status,"archived",result.publication?.reason)
})

test("#4056: an unfinished card that waits for its factory report is left as it is",async () => {
  const f = await movedUnfinished(text => text.replace(/^status:/mu,"factory_report_unavailable: not published yet\nstatus:"))
  const before = saved(f), text = readFileSync(path.join(f.destination,"task.md"),"utf8")
  const result = await retry(f,cancelled)
  assert.match(result.next,/this call did not change it/u)
  assert.deepEqual(saved(f),before)
  assert.equal(readFileSync(path.join(f.destination,"task.md"),"utf8"),text)
})

test("#4056: when the move was committed before the card was finished, the reply says so and gives the call that finishes it",async () => {
  const f = await movedUnfinished(), card = path.join(f.destination,"task.md")
  // plan.md was already relinked when the archive stopped; this file was not.
  await fs.writeFile(path.join(f.root,"later.md"),"[Proof](t/mode-proof/task.md)\n")
  const text = readFileSync(card,"utf8"), head = git(f.root,"rev-parse","HEAD")
  const result = await retry(f,cancelled)
  assert.equal(result.status,"already_archived")
  assert.equal(result.card_status,"processing")
  assert.deepEqual(result.links.not_rewritten.map(miss => miss.file).sort(),["later.md",trackCard])
  assert.equal(readFileSync(card,"utf8"),text)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  const input = finishingCall(result.next)
  assert.equal(input.desk,undefined)
  await task_update({deskRoot:f.root,input,schedulePush:() => {}})
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: cancelled$/mu)
  assert.match(readFileSync(card,"utf8"),/Another writer/u)
  // The card is finished now, so what's left is the links in later.md and the track card.
  const again = await retry(f)
  assert.doesNotMatch(again.next,/task_update/u)
  assert.match(again.next,/links\.not_rewritten/u)
})

test("#4056: a desk that isn't in Git archives a task whole",async () => {
  const f = await unfinishedTask()
  await removeTree(path.join(f.root,".git"))
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived")
  assert.match(readFileSync(path.join(f.destination,"task.md"),"utf8"),/^status: cancelled$/mu)
  assert.equal(readFileSync(path.join(f.root,"plan.md"),"utf8"),"[Proof](t/_archive/mode-proof/task.md)\n")
  assert.equal(readFileSync(path.join(f.root,trackCard),"utf8"),rows("cancelled","processing","_archive/mode-proof"))
})

test("#4056: a retry that finishes with evidence reads the card where it now is",async () => {
  const f = await unfinishedTask()
  await fs.rename(f.source,f.destination)
  const recovered = await retry(f,{input:{track:"t",slug:"mode-proof",evidence:{kind:"artifact",ref:"plan.md"}}})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: done$/mu)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4056: a retry names a linked file another writer is changing once, and keeps the change",async () => {
  const f = await unfinishedTask(), plan = path.join(f.root,"plan.md")
  await fs.rename(f.source,f.destination)
  appendFileSync(plan,"[More proof](t/mode-proof/log.md)\n")
  const text = readFileSync(plan,"utf8"), recovered = await retry(f,cancelled)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assertMoved(f)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["plan.md"])
  assert.equal(recovered.links.not_rewritten_count,1)
  assert.equal(readFileSync(plan,"utf8"),text)
  assert.equal(git(f.root,"status","--porcelain")," M plan.md")
})

test("#4056: in a desk that isn't in Git, an edit saved while the archive runs is kept",async () => {
  const f = await unfinishedTask(), plan = path.join(f.root,"plan.md")
  await removeTree(path.join(f.root,".git"))
  let edited = false
  const search = {noteChange() { if (!edited) { edited = true; appendFileSync(plan,"Another writer\n") } }}
  const result = await retry(f,{...cancelled,search})
  assert.equal(result.status,"archived")
  assert.equal(readFileSync(plan,"utf8"),"[Proof](t/mode-proof/task.md)\nAnother writer\n")
  assert.deepEqual(result.links.not_rewritten.map(miss => miss.file),["plan.md"])
})

test("#4056: a card that is a link keeps its link, and the archive finishes",async () => {
  const f = await unfinishedTask()
  git(f.root,"mv",`${source}/task.md`,`${source}/card.md`)
  await fs.symlink("card.md",path.join(f.source,"task.md"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","linked card")
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(await fs.readlink(path.join(f.destination,"task.md")),"card.md")
  assert.match(git(f.root,"show",`HEAD:${destination}/card.md`),/^status: cancelled$/mu)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

// Git refuses one of its reads, as when its index can't be opened.
const refusing = matches => (command,args,options) =>
  matches(args) ? {status:128,stdout:"",stderr:"fatal: index file open failed"} : spawnSync(command,args,options)

test("#4056: when Git can't read what an earlier run staged, a retry changes nothing",() => lockedTwice(async f => {
  const before = saved(f)
  for (const nth of [1,2,3]) {
    let reads = 0
    const waiting = await retry(f,{spawnGit:refusing(args => args.includes("ls-files") && args.includes("-s") && args.at(-1) === destination && ++reads === nth)})
    assert.equal(waiting.status,"archive_pending",`read ${nth}`)
    assert.deepEqual(saved(f),before)
  }
},{start:archiveWhileBranchHeld}))

const notItsOwn = {
  // The first `status` asks whether the move has landed. The second compares the card with the last commit.
  "when Git can't compare it":async () => {
    let reads = 0
    return {spawnGit:refusing(args => args.includes("status") && args.at(-1) === destination && ++reads === 2)}
  },
  "from a checkout on no branch":async f => { git(f.root,"checkout","-q","--detach") },
  "beside another writer's new file":async f => { await fs.writeFile(path.join(f.destination,"new.md"),"Another writer\n") },
  "when another writer removed it from the branch":async f => {
    git(f.root,"rm","-q","--cached","--",`${destination}/task.md`)
    git(f.root,"commit","-qm","no card")
  },
}
for (const [when,change] of Object.entries(notItsOwn))
test(`#4056: when the move has landed, a retry doesn't commit the card ${when}`,() => landedLate(async (f,card) => {
  const extra = await change(f), before = saved(f), text = readFileSync(card,"utf8")
  assert.equal((await retry(f,extra)).status,"archive_pending")
  assert.deepEqual(saved(f),before)
  assert.equal(readFileSync(card,"utf8"),text)
}))

test("#4056: when somebody commits the move with the card as it was, the returned steps save the card Desk wrote",async () => {
  const f = await unfinishedTask(), blob = git(f.root,"rev-parse",`HEAD:${source}/task.md`)
  const first = await archiveWhileLocked(f,cancelled)
  git(f.root,"add","-A")
  git(f.root,"update-index","--cacheinfo",`100644,${blob},${destination}/task.md`)
  git(f.root,"commit","-qm","whole move")
  const check = first.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  const recovered = await retry(f,{input:first.recover.arguments})
  assert.equal(recovered.status,"already_archived",recovered.publication?.reason)
  assertMoved(f)
  assert.match(git(f.root,"show",`HEAD:${destination}/task.md`),/^status: cancelled$/mu)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(first.read().status,0)
})

// An archive whose card names why it has no report, in a desk where that reason follows the desk's remote: none at first, a GitHub one after
// `B()`. `A()` goes back to the first, which is what the committed card says.
const reasoned = run => scratch(async ({base,env:scratchEnv}) => {
  const plugin = path.join(base,"desk-plugin"), env = {...scratchEnv,DESK_PLUGIN_ROOT:plugin}
  delete env.CLAUDE_PLUGIN_ROOT
  await json(path.join(plugin,"plugin.json"),{name:"desk",version:"3.2.0"})
  await setConsent(env,{store:STORE,contribute:true,account:"example-user"})
  const f = await taskWithLog(), card = path.join(f.source,"task.md")
  await fs.writeFile(card,(await fs.readFile(card,"utf8")).replace(/^status: /mu,"factory_report_unavailable: desk_not_private\nstatus: "))
  git(f.root,"commit","-qam","card")
  await run({f,extra:{env},
    A:() => git(f.root,"remote","remove","origin"),
    B:() => git(f.root,"remote","add","origin","https://github.com/example-user/sample-desk.git"),
    says:() => /^factory_report_unavailable: (.*)$/mu.exec(readFileSync(path.join(f.destination,"task.md"),"utf8"))[1]})
})
const assertFinished = async (f,extra) => {
  const recovered = await retry(f,extra)
  assert.match(recovered.status,/^(?:already_)?archived$/u,recovered.publication?.reason)
  assertMoved(f)
  assert.equal(git(f.root,"status","--porcelain"),"")
}
for (const landed of [true,false])
test(`#4056: a card written, changed back and written again is finished when the staged move ${landed ? "has" : "hasn't"} landed`,() => reasoned(async ({f,extra,A,B,says}) => {
  B()
  await archiveWhileLocked(f,extra)
  A()
  await archiveWhileBranchHeld(f,extra)
  assert.equal(says(),"desk_not_private")
  B()
  const last = await archiveWhileLocked(f,extra)
  assert.equal(says(),"visibility_not_known")
  if (landed) git(f.root,"commit","-qm","task_archive: t/mode-proof")
  assert.equal(last.read().status,3)
  await assertFinished(f,extra)
}))
test("#4056: a card written and then changed back is finished when the first version has landed",() => reasoned(async ({f,extra,A,B,says}) => {
  B()
  await archiveWhileBranchHeld(f,extra)
  A()
  await archiveWhileLocked(f,extra)
  assert.equal(says(),"desk_not_private")
  git(f.root,"commit","-qm","task_archive: t/mode-proof")
  await assertFinished(f,extra)
}))
for (const other of [false,true])
test(`#4056: after a card is changed back, the returned check ${other ? "refuses a card another writer staged" : "says task_archive can finish it"}`,() => reasoned(async ({f,extra,A,B}) => {
  B()
  await archiveWhileBranchHeld(f,extra)
  A()
  const stopped = await archiveWhileLocked(f,extra), card = path.join(f.destination,"task.md")
  if (other) {
    const text = readFileSync(card,"utf8")
    appendFileSync(card,"Another writer\n")
    git(f.root,"add","--",`${destination}/task.md`)
    writeFileSync(card,text)
    assert.match(stopped.read().stdout,/"state":"held"/u)
    return
  }
  assert.equal(stopped.read().status,3)
  await assertFinished(f,extra)
  assert.equal(stopped.read().status,0)
}))

const noStatus = text => text.replace(/^status: .*\n/mu,"")
test("#4056: when the move was committed and the card's status is empty, the reply says it has none",async () => {
  const f = await movedUnfinished(text => text.replace(/^status: .*$/mu,'status: ""'))
  assert.match((await retry(f,cancelled)).next,/the card still says no status; this call/u)
})
test("#4056: when the move was committed and the card has no status, the reply says so",async () => {
  const f = await movedUnfinished(noStatus), result = await retry(f,cancelled)
  assert.equal(result.status,"already_archived")
  assert.equal(result.card_status,null)
  assert.match(result.next,/the card still says no status; this call/u)
})
test("#4056: when the move isn't committed and the card has no status, the reply says so",async () => {
  const f = await unfinishedTask(noStatus)
  await fs.rename(f.source,f.destination)
  const waiting = await retry(f)
  assert.equal(waiting.status,"archive_pending")
  assert.match(waiting.publication.reason,/its card still says no status, so/u)
  assert.doesNotMatch(JSON.stringify(waiting),/undefined/u)
})

const stoppedLinkedCard = async change => {
  const f = await unfinishedTask()
  const target = await change(f)
  await fs.symlink(target,path.join(f.source,"task.md"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","linked card")
  await assert.rejects(retry(f,{...cancelled,search:{noteChange(file) { if (file === `${destination}/task.md`) throw new Error("stopped") }}}),/stopped/u)
  return f
}
const cardBeside = f => { git(f.root,"mv",`${source}/task.md`,`${source}/card.md`); return "card.md" }
test("#4056: an archive that stopped just after it wrote a linked card is finished by a retry",async () => {
  const f = await stoppedLinkedCard(cardBeside), recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(await fs.readlink(path.join(f.destination,"task.md")),"card.md")
  assert.match(git(f.root,"show",`HEAD:${destination}/card.md`),/^status: cancelled$/mu)
  assert.equal(git(f.root,"status","--porcelain"),"")
})
test("#4056: a retry never adopts another writer's edit to the file a linked card names",async () => {
  const f = await stoppedLinkedCard(cardBeside), before = saved(f)
  appendFileSync(path.join(f.destination,"card.md"),"Another writer\n")
  assert.equal((await retry(f)).status,"archive_pending")
  assert.deepEqual(saved(f),before)
  assert.match(readFileSync(path.join(f.destination,"card.md"),"utf8"),/Another writer/u)
})
test("#4056: the text of a card linked to a file outside its folder stays out of the archive's commit",async () => {
  const f = await unfinishedTask(), shared = path.join(f.root,"t/shared.md")
  git(f.root,"mv",`${source}/task.md`,"t/shared.md")
  await fs.symlink(shared,path.join(f.source,"task.md"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","linked card")
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(await fs.readlink(path.join(f.destination,"task.md")),shared)
  assert.match(git(f.root,"show","HEAD:t/shared.md"),/^status: processing$/mu)
  assert.match(readFileSync(shared,"utf8"),/^status: cancelled$/mu)
})

test("#4143: a card somebody committed on its own after the archive wrote it, and Desk then changed back, is finished",() => reasoned(async ({f,extra,A,B,says}) => {
  B()
  await archiveWhileLocked(f,extra)
  git(f.root,"add","--",`${destination}/task.md`)
  git(f.root,"commit","-qm","the card alone","--",`${destination}/task.md`)
  A()
  await archiveWhileLocked(f,extra)
  assert.equal(says(),"desk_not_private")
  await assertFinished(f,extra)
}))

// The card is `t/shared.md`, beside the task's folder, with one link into the task and one that has nothing to do with it.
async function cardOutsideItsFolder(change = text => text, file = f => path.join(f.root,"t/shared.md")) {
  const f = await unfinishedTask(text => change(`${text}\n[Log](mode-proof/log.md)\n[Plan](../plan.md)\n`)), shared = file(f)
  await fs.rename(path.join(f.source,"task.md"),shared)
  await fs.symlink(shared,path.join(f.source,"task.md"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","linked card")
  return {f,shared}
}
const linksOf = file => readFileSync(file,"utf8").match(/^\[(?:Log|Plan)\].*$/gmu)
const fromItsPlace = ["[Log](_archive/mode-proof/log.md)","[Plan](../plan.md)"]

for (const status of ["processing","done"])
test(`#4193: the first call archives a ${status} task whose card links to a file outside its folder, and works that file's links out from where it is`,async () => {
  const {f,shared} = await cardOutsideItsFolder(text => text.replace(/^status: processing$/mu,`status: ${status}`))
  const result = await retry(f,status === "done" ? {input:{track:"t",slug:"mode-proof"}} : cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.deepEqual(linksOf(shared),fromItsPlace)
  assert.deepEqual(result.links.rewritten.filter(file => file === "t/shared.md"),["t/shared.md"])
  assert.equal(result.links.not_rewritten_count,0)
  assert.equal(await fs.readlink(path.join(f.destination,"task.md")),shared)
  assert.equal(git(f.root,"show","--format=","--name-only","HEAD","--","t/shared.md"),"")
})

test("#4193: a retry of an archive that stopped after it wrote that file leaves its links as they are",async () => {
  const {f,shared} = await cardOutsideItsFolder()
  const track = path.join(f.root,trackCard)
  let edited = false
  const search = {noteChange(file) {
    if (edited || file !== `${destination}/task.md`) return
    edited = true
    writeFileSync(track,rows("processing","validating"))
  }}
  await assert.rejects(retry(f,{...cancelled,search}),{code:"task_archive_the_track_changed_after_preflight"})
  const text = readFileSync(shared,"utf8")
  assert.deepEqual(linksOf(shared),fromItsPlace)
  git(f.root,"commit","-qm","peer row","--",trackCard)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(readFileSync(shared,"utf8"),text)
  assert.equal(git(f.root,"show","--format=","--name-only","HEAD","--","t/shared.md"),"")
})

// Another writer saves the card just before the archive writes it, so that write isn't made, and then takes the edit back.
for (const known of [true,false])
test(`#4056: a card version ${known ? "written before" : "never written"} that a refused retry only recorded doesn't stop the next one`,() => reasoned(async ({f,extra,A,B,says}) => {
  const card = path.join(f.destination,"task.md")
  B()
  await archiveWhileBranchHeld(f,extra)
  A()
  await archiveWhileLocked(f,extra)
  const own = readFileSync(card,"utf8")
  if (known) B()
  else await setConsent(extra.env,{store:STORE,contribute:false,account:"example-user"})
  let edited = false
  const spawnGit = (command,args,options) => {
    const result = spawnSync(command,args,options)
    if (!edited && args.includes("hash-object") && args.includes(`${destination}/task.md`) && String(options.input) !== own) {
      edited = true
      appendFileSync(card,"Another writer\n")
    }
    return result
  }
  await assert.rejects(retry(f,{...extra,spawnGit}),/outside edits were retained/u)
  assert.equal(edited,true)
  writeFileSync(card,own)
  git(f.root,"commit","-qm","task_archive: t/mode-proof")
  if (known) A()
  else await setConsent(extra.env,{store:STORE,contribute:true,account:"example-user"})
  await assertFinished(f,extra)
  assert.equal(says(),"desk_not_private")
  assert.equal(git(f.root,"show",`HEAD:${destination}/task.md`),own.trimEnd())
}))

// A write that fails changes nothing on disk, so it isn't the version Desk wrote last.
const readOnly = {skip:process.platform === "win32" || process.getuid?.() === 0}
test("#4056: a card version a retry couldn't write doesn't stop the next one",readOnly,() => reasoned(async ({f,extra,A,B,says}) => {
  B()
  await archiveWhileBranchHeld(f,extra)
  A()
  await archiveWhileLocked(f,extra)
  B()
  await fs.chmod(f.destination,0o555)
  await assert.rejects(retry(f,extra),{code:"EACCES"}).finally(() => fs.chmod(f.destination,0o755))
  assert.equal(says(),"desk_not_private")
  git(f.root,"commit","-qm","task_archive: t/mode-proof")
  A()
  await assertFinished(f,extra)
  assert.equal(says(),"desk_not_private")
}))
test("#4056: a file of the task whose links couldn't be written is named, and committed as it is",readOnly,async () => {
  const f = await taskWithLog(), text = "[Plan](../../plan.md)\n", notes = `${destination}/notes.md`
  await fs.writeFile(path.join(f.source,"notes.md"),text)
  await fs.writeFile(path.join(f.root,"plan.md"),"# Plan\n")
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","notes")
  await fs.chmod(path.join(f.source,"notes.md"),0o444)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.deepEqual(result.links.not_rewritten.map(miss => miss.file),[notes])
  assert.equal(git(f.root,"show",`HEAD:${notes}`),text.trimEnd())
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4056: the links in a linked card are updated once, on the first call",async () => {
  const f = await unfinishedTask(text => `${text}\n${oldLink}`)
  await fs.mkdir(path.join(f.root,"t/peer"),{recursive:true})
  await fs.writeFile(path.join(f.root,"t/peer/task.md"),"peer\n")
  await fs.symlink(cardBeside(f),path.join(f.source,"task.md"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","linked card")
  const result = await retry(f,cancelled)
  assert.equal(result.status,"archived",result.publication?.reason)
  const text = git(f.root,"show",`HEAD:${destination}/card.md`)
  assert.ok(text.includes(newLink.trimEnd()),text)
  assert.match(text,/^status: cancelled$/mu)
  assert.equal(await fs.readlink(path.join(f.destination,"task.md")),"card.md")
  assert.equal(git(f.root,"status","--porcelain"),"")
})

const landedLinkedCard = run => reasoned(async context => {
  const { f,extra,A,B } = context
  await fs.symlink(cardBeside(f),path.join(f.source,"task.md"))
  git(f.root,"add","-A")
  git(f.root,"commit","-qm","linked card")
  B()
  await archiveWhileBranchHeld(f,extra)
  A()
  const stopped = await archiveWhileLocked(f,extra)
  git(f.root,"commit","-qm","task_archive: t/mode-proof")
  await run({...context,stopped,card:path.join(f.destination,"card.md")})
})
test("#4056: a linked card rewritten after the move was staged is finished when the move lands",() => landedLinkedCard(async ({f,extra,stopped}) => {
  assert.equal(stopped.read().status,3)
  const recovered = await retry(f,extra)
  assert.equal(recovered.status,"already_archived",recovered.publication?.reason)
  assert.equal(git(f.root,"show","--format=","--name-only","HEAD"),`${destination}/card.md`)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(stopped.read().status,0)
}))
test("#4056: when that move has landed, a linked card another writer edited is left alone",() => landedLinkedCard(async ({f,extra,card}) => {
  appendFileSync(card,"Another writer\n")
  const before = saved(f), text = readFileSync(card,"utf8")
  assert.equal((await retry(f,extra)).status,"archive_pending")
  assert.deepEqual(saved(f),before)
  assert.equal(readFileSync(card,"utf8"),text)
}))
test("#4056: when that move has landed and the card is gone, the returned check doesn't send anyone to task_archive",() => landedLinkedCard(async ({card,stopped}) => {
  await fs.unlink(card)
  assert.match(stopped.read().stdout,/"state":"held"/u)
}))
}
