import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { archiveFixture,commitOutside,git,interrupted,retry,assertPendingUnchanged } from "./_archive_state_helpers.js"
import { argvsOf,assertRoute } from "./_route_around.js"
import { runFinishCommitCli } from "../../../../../plugins/desk/mcp/src/util/finish-commit.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { savesStillWaiting } from "../../../../../plugins/desk/mcp/src/runtime/waiting-saves.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof"
async function unstagedMove(commitLog) {
  const f = await archiveFixture()
  await fs.writeFile(path.join(f.source,"log.md"),"one entry\n")
  git(f.root,"add","--",`${source}/log.md`)
  git(f.root,"commit","-qm","original log")
  await fs.rename(f.source,f.destination)
  if (commitLog) {
    git(f.root,"add","--",`${destination}/log.md`)
    git(f.root,"commit","-qm","save only the archived log")
  }
  f.head = git(f.root,"rev-parse","HEAD")
  return f
}

for (const commitLog of [true,false])
test(`task_archive finishes an unstaged move with ${commitLog ? "only log.md" : "nothing"} committed at the destination`,async () => {
  const f = await unstagedMove(commitLog)
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  assert.equal(git(f.root,"ls-tree","-r","--name-only","HEAD","--",destination),commitLog ? `${destination}/log.md` : "")
  assert.equal(git(f.root,"diff","--cached","--name-only"),"")
  const status = git(f.root,"status","--porcelain","-uall").split("\n")
  assert.ok(status.includes(` D ${source}/task.md`))
  assert.ok(status.includes(`?? ${destination}/task.md`))

  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(result.path,`${destination}/task.md`)
  assert.equal(git(f.root,"rev-parse","HEAD^"),f.head)
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
  assert.equal(git(f.root,"status","--porcelain","-uall"),"")
  const head = git(f.root,"rev-parse","HEAD")
  assert.equal((await retry(f)).status,"already_archived")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
})

test("unstaged recovery leaves other work staged and unstaged",async () => {
  const f = await unstagedMove(true)
  await fs.writeFile(path.join(f.root,"other.txt"),"staged\n")
  git(f.root,"add","--","other.txt")
  await fs.appendFile(path.join(f.root,"other.txt"),"unstaged\n")
  assert.equal((await retry(f)).status,"archived")
  assert.equal(git(f.root,"status","--porcelain","-uall"),"AM other.txt")
  assert.equal(git(f.root,"show",":other.txt"),"staged")
  assert.equal(await fs.readFile(path.join(f.root,"other.txt"),"utf8"),"staged\nunstaged\n")
})

async function taskWithLog() {
  const f = await archiveFixture()
  git(f.root,"mv",`${source}/companion.txt`,`${source}/log.md`)
  git(f.root,"commit","-qm","task and log")
  return f
}

async function lockedArchive({fault,large = false,unrelated = false,batch = false} = {}) {
  const f = await taskWithLog()
  if (large) {
    for (let i = 0; i < 200; i++) await fs.writeFile(path.join(f.source,`evidence-${i}.txt`),"kept\n")
    git(f.root,"add","--",source)
    git(f.root,"commit","-qm","task evidence")
  }
  const before = git(f.root,"rev-parse","HEAD")
  if (fault === "changed card") await fs.appendFile(path.join(f.source,"task.md"),"\nLocal edit\n")
  const lock = path.join(f.root,".git","index.lock")
  await fs.writeFile(lock,"other writer",{flag:"wx"})
  // This lock never clears here, so skip the wait; the test of a lock that outlasts the wait sits it out.
  process.env.DESK_GIT_YIELD = "1"
  const pending = await retry(f).finally(() => { delete process.env.DESK_GIT_YIELD })
  assert.equal(pending.status,"archive_pending")
  assert.match(pending.commit.reason,/index\.lock/u)
  assert.equal(await fs.readFile(lock,"utf8"),"other writer")
  await fs.unlink(lock)
  assertRoute(pending.route_around)
  const [check,recover] = pending.route_around.steps
  const log = `${destination}/log.md`
  if (unrelated) {
    await fs.mkdir(path.join(f.root,"t/other"))
    await fs.writeFile(path.join(f.root,"t/other/task.md"),"another card\n")
    git(f.root,"add","--","t/other/task.md")
    git(f.root,"commit","-qm","another card")
  }
  if (batch) {
    await fs.writeFile(path.join(f.root,"t/other/log.md"),"other entry\n")
    for (const rel of [log,"t/other/log.md"]) assert.ok(recordLogEntry(f.root,rel,[await fs.readFile(path.join(f.root,rel),"utf8")]))
    assert.equal(commitWaitingLogs(f.root),"committed")
    assert.equal(git(f.root,"log","-1","--format=%s"),"task_update: log 2 cards")
  } else {
    if (fault === "different log") await fs.appendFile(path.join(f.root,log),"another entry\n")
    git(f.root,"add","--",log)
    if (fault === "different mode") git(f.root,"update-index","--chmod=+x",log)
    git(f.root,"commit","-qm","task_update: log _archive/mode-proof")
  }
  if (unrelated) {
    await fs.appendFile(path.join(f.root,"t/other/task.md"),"later edit\n")
    git(f.root,"commit","-qm","later edit","--","t/other/task.md")
  }
  const head = git(f.root,"rev-parse","HEAD")
  await fs.writeFile(path.join(f.root,"other.txt"),"staged\n")
  git(f.root,"add","--","other.txt")
  await fs.appendFile(path.join(f.root,"other.txt"),"unstaged\n")
  const read = (...extra) => spawnSync(check.argv[0],[...check.argv.slice(1),...extra],{encoding:"utf8"})
  return {...f,before,head,read,recover,log,check,proof:pending.route_around.committed_locally_when}
}

for (const [name,unrelated,batch] of [
  ["#3739: a matching log alone",false,false],
  ["#3790: unrelated commits around the matching log",true,false],
  ["#3790: unrelated commits around a two-card log batch",true,true],
]) test(`${name}: the returned check routes the unstaged move back to task_archive`,async () => {
  const f = await lockedArchive({unrelated,batch})
  const original = git(f.root,"rev-parse",`${f.before}:${source}`)
  assert.equal(git(f.root,"rev-list","--count",`${f.before}..${f.head}`),unrelated ? "3" : "1")
  assert.equal(git(f.root,"diff-tree","-r","--no-renames","--name-status",f.before,f.head,"--",source,destination),`A\t${f.log}`)
  assert.equal(git(f.root,"ls-files","--others","--",destination),`${destination}/task.md`)
  const index = git(f.root,"ls-files","-s")
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  assert.equal(JSON.parse(check.stdout).state,"ready")
  assert.equal(f.recover.tool,"task_archive")
  assert.deepEqual(f.recover.arguments,{track:"t",slug:"mode-proof"})
  assert.equal(f.read("--commit").status,4,"the hand finish cannot commit an unstaged move")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"rev-parse","HEAD^"),f.head)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
  assert.deepEqual(git(f.root,"diff-tree","-r","--no-renames","--name-status",f.head,"HEAD").split("\n"),
    [`A\t${destination}/task.md`,`D\t${source}/log.md`,`D\t${source}/task.md`])
  assert.equal(git(f.root,"status","--porcelain","-uall"),"AM other.txt")
  assert.equal(git(f.root,"show",":other.txt"),"staged")
  assert.equal(await fs.readFile(path.join(f.root,"other.txt"),"utf8"),"staged\nunstaged\n")
  assert.equal(f.read().status,0,"only the full move counts as committed")
})

async function briefLock(f,afterRefusal) {
  const lock = path.join(f.root,".git","index.lock")
  let refused
  const result = await retry(f,{spawnGit(command,args,options) {
    if (refused || args[2] !== "update-index" || !args.includes("--index-info")) return spawnSync(command,args,options)
    writeFileSync(lock,"other writer",{flag:"wx"})
    refused = spawnSync(command,args,options)
    unlinkSync(lock)
    afterRefusal(refused)
    return refused
  }})
  assert.match(refused.stderr,/index\.lock/u)
  return result
}

test("#3790: task_archive finishes after a brief index lock without taking staged work",async () => {
  const f = await taskWithLog()
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  const result = await briefLock(f,() => {
    writeFileSync(path.join(f.root,"draft.md"),"staged draft\n")
    git(f.root,"add","--","draft.md")
  })
  assert.equal(result.status,"archived",result.commit?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.equal(git(f.root,"status","--porcelain"),"A  draft.md")
  assert.equal(git(f.root,"show",":draft.md"),"staged draft")
})

for (const saved of ["staged","committed"])
test(`#3790: task_archive finishes when another writer ${saved} the matching log during the lock`,async () => {
  const f = await taskWithLog()
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  const result = await briefLock(f,() => {
    git(f.root,"add","--",`${destination}/log.md`)
    if (saved === "committed") git(f.root,"commit","-qm","archived log")
  })
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#3790: an archive that still fails after the matching log landed returns a check that recovers it",async () => {
  const f = await taskWithLog()
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  let refusals = 0
  const pending = await retry(f,{spawnGit(command,args,options) {
    if (args[2] !== "update-index" || !args.includes("--index-info")) return spawnSync(command,args,options)
    if (++refusals === 1) {
      git(f.root,"add","--",`${destination}/log.md`)
      git(f.root,"commit","-qm","archived log")
      return {status:128,stdout:"",stderr:"fatal: Unable to create '/desk/.git/index.lock': File exists."}
    }
    return {status:128,stdout:"",stderr:"fatal: disk full"}
  }})
  assert.equal(refusals,2)
  assert.equal(pending.status,"archive_pending")
  const [check,recover] = pending.route_around.steps
  const [cmd,...args] = check.argv
  const answer = spawnSync(cmd,args,{encoding:"utf8"})
  assert.equal(answer.status,3,answer.stdout || answer.stderr)
  assert.equal((await retry(f,{input:recover.arguments})).status,"archived")
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
})

test("#3790: an edit made during the lock stays on disk, outside the archive commit",async () => {
  const f = await taskWithLog()
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  const result = await briefLock(f,() => appendFileSync(path.join(f.destination,"task.md"),"\nLater edit\n"))
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
  assert.equal(git(f.root,"status","--porcelain"),` M ${destination}/task.md`)
  assert.match(await fs.readFile(path.join(f.destination,"task.md"),"utf8"),/Later edit/u)
})

for (const saved of ["on disk","staged","committed"])
test(`#3790: another writer's track edit ${saved} during the lock is never overwritten`,async () => {
  const f = await taskWithLog()
  const track = path.join(f.root,"t/track.md")
  await fs.writeFile(track,"---\nschema_version: 1\ntitle: T\n---\n\n- [Proof](mode-proof/task.md)\n")
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  const result = await briefLock(f,() => {
    appendFileSync(track,"Another writer\n")
    if (saved !== "on disk") git(f.root,"add","--","t/track.md")
    if (saved === "committed") git(f.root,"commit","-qm","track edit","--","t/track.md")
  })
  assert.match(await fs.readFile(track,"utf8"),/Another writer/u)
  if (saved === "on disk") {
    assert.equal(result.status,"archived",result.publication?.reason)
    assert.equal(git(f.root,"status","--porcelain")," M t/track.md")
    assert.doesNotMatch(git(f.root,"show","HEAD:t/track.md"),/Another writer/u)
  } else {
    assert.equal(result.status,"archive_pending")
    assert.match(git(f.root,"show",":t/track.md"),/Another writer/u)
    assert.ok(git(f.root,"ls-tree","HEAD","--",source))
  }
})

for (const fault of ["different log","branch switch","merge started","lost reply"])
test(`#3790: a brief lock does not authorize a second write after ${fault}`,async () => {
  const f = await taskWithLog()
  const head = git(f.root,"rev-parse","HEAD")
  let index
  const result = await briefLock(f,refused => {
    if (fault === "different log") {
      appendFileSync(path.join(f.destination,"log.md"),"another entry\n")
      git(f.root,"add","--",`${destination}/log.md`)
    }
    if (fault === "branch switch") git(f.root,"switch","-qc","another-branch")
    if (fault === "merge started") writeFileSync(path.join(f.root,".git","MERGE_HEAD"),`${head}\n`)
    if (fault === "lost reply") refused.error = new Error("interrupted")
    index = git(f.root,"ls-files","-s")
  })
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

for (const saved of [false,true])
test(`#3790: an archive recovers after an index lock outlasts the wait${saved ? " and its writer staged the matching log" : ""}`,async () => {
  const f = await taskWithLog()
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  const lock = path.join(f.root,".git","index.lock")
  let refused
  const result = await retry(f,{spawnGit(command,args,options) {
    if (!refused && args[2] === "update-index" && args.includes("--index-info")) {
      writeFileSync(lock,"other writer",{flag:"wx"})
      refused = spawnSync(command,args,options)
      return refused
    }
    return spawnSync(command,args,options)
  }})
  assert.equal(result.status,"archive_pending")
  assert.equal(await fs.readFile(lock,"utf8"),"other writer")
  await fs.unlink(lock)
  if (saved) git(f.root,"add","--",`${destination}/log.md`)
  const [check,recover] = result.route_around.steps
  const [cmd,...args] = check.argv
  const answer = spawnSync(cmd,args,{encoding:"utf8"})
  assert.equal(answer.status,3,answer.stdout || answer.stderr)
  const recovered = await retry(f,{input:recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),original)
})

const trackHead = "---\nschema_version: 1\ntitle: T\n---\n\n"
const trackLinks = {
  "the Tasks table":"| Slug | State | Doing doc |\n|---|---|---|\n| `mode-proof` | done | [notes](mode-proof/task.md) |\n",
  "a plain list":"- [Proof](mode-proof/task.md)\n",
  "a list beside a literal U+FFFD":"\uFFFD\n\n- [Proof](mode-proof/task.md)\n",
}
// A real index.lock that outlasts task_archive's wait, and the steps the reply returns.
async function archiveWhileLocked(f,extra) {
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  const lock = path.join(f.root,".git","index.lock")
  await fs.writeFile(lock,"other writer",{flag:"wx"})
  process.env.DESK_GIT_YIELD = "1"
  const pending = await retry(f,extra).finally(() => { delete process.env.DESK_GIT_YIELD })
  assert.equal(pending.status,"archive_pending")
  assert.match(pending.commit.reason,/index\.lock/u)
  assert.equal(await fs.readFile(lock,"utf8"),"other writer")
  await fs.unlink(lock)
  assertRoute(pending.route_around)
  const [check,recover] = pending.route_around.steps
  const read = () => spawnSync(check.argv[0],check.argv.slice(1),{encoding:"utf8"})
  return {...f,original,read,recover}
}
async function lockedTrackArchive(links = trackLinks["a plain list"],edit = "") {
  const f = await taskWithLog()
  const track = path.join(f.root,"t/track.md")
  await fs.writeFile(track,trackHead + links)
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  if (edit) appendFileSync(track,edit)
  return {...await archiveWhileLocked(f),track,after:trackHead + links.replace("(mode-proof/","(_archive/mode-proof/")}
}

for (const [place,links] of Object.entries(trackLinks))
for (const saved of ["nothing","a staged log","a committed log"])
test(`#3865: the returned steps finish an archive that rewrote a link in ${place} after ${saved}`,async () => {
  const f = await lockedTrackArchive(links)
  if (saved !== "nothing") git(f.root,"add","--",`${destination}/log.md`)
  if (saved === "a committed log") git(f.root,"commit","-qm","archived log")
  const check = f.read()
  assert.equal(check.status,3,check.stdout || check.stderr)
  assert.equal(f.recover.tool,"task_archive")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),f.original)
  assert.equal(git(f.root,"ls-tree","HEAD","--",source),"")
  assert.equal(git(f.root,"show","HEAD:t/track.md"),f.after.trimEnd())
  assert.equal(git(f.root,"status","--porcelain","-uall"),"")
  assert.equal(f.read().status,0,"the same check confirms the whole archive landed")
})

for (const saved of ["on disk","staged","committed"])
test(`#3865: the returned steps keep another writer's track edit ${saved} after the lock`,async () => {
  const f = await lockedTrackArchive()
  appendFileSync(f.track,"Another writer\n")
  if (saved !== "on disk") git(f.root,"add","--","t/track.md")
  if (saved === "committed") git(f.root,"commit","-qm","track edit","--","t/track.md")
  const head = git(f.root,"rev-parse","HEAD"), index = git(f.root,"ls-files","-s")
  // The check reads only Git, so task_archive itself has to refuse an edit that is only on disk.
  assert.equal(f.read().status,saved === "on disk" ? 3 : 4)
  if (saved !== "committed") assert.equal((await retry(f,{input:f.recover.arguments})).status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal(await fs.readFile(f.track,"utf8"),`${f.after}Another writer\n`)
})

test("#3865: a retry finishes the track's plain links when the archive stopped before writing them",async () => {
  const f = await taskWithLog(), track = path.join(f.root,"t/track.md")
  await fs.writeFile(track,trackHead + trackLinks["a plain list"])
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  await fs.rename(f.source,f.destination)
  assert.equal((await retry(f)).status,"archived")
  assert.match(git(f.root,"show","HEAD:t/track.md"),/\(_archive\/mode-proof\/task\.md\)/u)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

for (const [where,links,edit] of [["saved",trackLinks["a plain list"],"Another writer\n"],["unsaved","No link yet\n",trackLinks["a plain list"]]])
for (const staged of [false,true])
test(`#3865: a retry leaves and reports the ${where} plain links of a track another writer is editing${staged ? " when the move is already staged" : ""}`,async () => {
  const f = await lockedTrackArchive(links,edit)
  if (staged) git(f.root,"add","-A","--",source,destination)
  else assert.equal(f.read().status,3)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["t/track.md"])
  const kept = trackHead + links
  assert.equal(git(f.root,"show","HEAD:t/track.md"),kept.trimEnd())
  assert.equal(await fs.readFile(f.track,"utf8"),`${kept}${edit}`)
  assert.equal(git(f.root,"diff","--cached","--name-only"),"")
})

test("#3865: a retry leaves and reports a track another writer deleted after the lock",async () => {
  const f = await lockedTrackArchive()
  await fs.unlink(f.track)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["t/track.md"])
  assert.equal(git(f.root,"show","HEAD:t/track.md"),(trackHead + trackLinks["a plain list"]).trimEnd())
  assert.equal(git(f.root,"diff","--name-status"),"D\tt/track.md")
  assert.equal(git(f.root,"diff","--cached","--name-only"),"")
})

test("#3865: a retry of a staged move reports the plain links a clean track still holds",async () => {
  const f = await taskWithLog(), track = path.join(f.root,"t/track.md")
  await fs.writeFile(track,trackHead + trackLinks["a plain list"])
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  await fs.mkdir(path.dirname(f.destination),{recursive:true})
  git(f.root,"mv",source,destination)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.rewritten,[])
  assert.deepEqual(recovered.links.not_rewritten.map(miss => miss.file),["t/track.md"])
  assert.equal(git(f.root,"status","--porcelain"),"")
})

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
    return spawnSync(command,args,options)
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

test("#3790: a track edit staged just before the archive stages its move is kept",async () => {
  const f = await taskWithLog()
  await fs.writeFile(path.join(f.root,"t/track.md"),"---\nschema_version: 1\ntitle: T\n---\n\n- [Proof](mode-proof/task.md)\n")
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  await fs.writeFile(path.join(f.root,"draft"),"another writer\n")
  const draft = git(f.root,"hash-object","-w","draft")
  let staged
  const result = await retry(f,{spawnGit(command,args,options) {
    if (!staged && args[2] === "ls-files" && args.includes("t/track.md") && args.includes(destination)) {
      staged = true
      git(f.root,"update-index","--cacheinfo",`100644,${draft},t/track.md`)
    }
    return spawnSync(command,args,options)
  }})
  assert.ok(staged)
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse",":t/track.md"),draft)
})

test("#3739: a destination-only log capture cannot prove an archive while the source survives",async () => {
  const f = await lockedArchive()
  const [node,script] = f.check.argv
  const log = `100644 ${git(f.root,"rev-parse",`HEAD:${f.log}`)}\t${f.log}`
  const answer = spawnSync(node,[script,"--root",f.root,"--branch","main","--before",f.before,"--message","task_archive: t/mode-proof",
    "--path",destination,"--entry",log,"--check-archive"],{encoding:"utf8"})
  assert.equal(answer.status,4,answer.stdout || answer.stderr)
  assert.equal(JSON.parse(answer.stdout).state,"held")
  assert.equal(git(f.root,"ls-tree","--name-only",`HEAD:${destination}`),"log.md")
  assert.equal(git(f.root,"ls-tree","--name-only",`HEAD:${source}`),"log.md\ntask.md")
})

test("#3739: a large archive keeps its recorded capture through repeated successful read-backs",async () => {
  const f = await lockedArchive({large:true})
  assert.ok(f.check.argv.includes("--capture-id"))
  assert.equal(f.read().status,3)
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  const head = git(f.root,"rev-parse","HEAD")
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),git(f.root,"rev-parse",`${f.before}:${source}`))
  for (const [cmd,...args] of [f.check.argv,f.proof.argv,f.check.argv]) {
    const answer = spawnSync(cmd,args,{encoding:"utf8"})
    assert.equal(answer.status,0,answer.stdout || answer.stderr)
    assert.equal(JSON.parse(answer.stdout).state,"committed")
  }
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
})

for (const fault of ["different log","different mode","changed card","partial staging"])
test(`#3739: the recovery read preserves an unresolved archive after ${fault}`,async () => {
  const f = await lockedArchive({fault})
  if (fault === "partial staging") git(f.root,"add","--",`${destination}/task.md`)
  const index = git(f.root,"ls-files","-s")
  const card = await fs.readFile(path.join(f.destination,"task.md"))
  const check = f.read()
  assert.equal(check.status,4,check.stdout || check.stderr)
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.deepEqual(await fs.readFile(path.join(f.destination,"task.md")),card)
})

test("#3739: task_archive rechecks the moved card after a ready read",async () => {
  const f = await lockedArchive()
  assert.equal(f.read().status,3)
  const card = path.join(f.destination,"task.md")
  await fs.appendFile(card,"\nAnother writer\n")
  const index = git(f.root,"ls-files","-s")
  const result = await retry(f,{input:f.recover.arguments})
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.match(await fs.readFile(card,"utf8"),/Another writer/u)
})

test("#3790: incomplete history and index reads never authorize an archive retry",async () => {
  const f = await lockedArchive({unrelated:true})
  const index = git(f.root,"ls-files","-s")
  for (const verb of ["merge-base","ls-tree","ls-files"]) {
    let output = ""
    const status = await runFinishCommitCli(f.check.argv.slice(2),{
      out:{write:chunk => { output += chunk }},
      spawnGit(command,args,options) {
        const answer = spawnSync(command,args,options)
        if (!args.includes(verb) || (verb === "ls-tree" && !args.includes(f.before))) return answer
        return {...answer,error:new Error("interrupted read")}
      },
    })
    assert.equal(status,5,`${verb}: ${output}`)
    assert.equal(JSON.parse(output).state,"unknown")
  }
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

test("#3790: a merge that leaves the task alone still allows the retry; rewritten history and a switched branch do not",async () => {
  const f = await lockedArchive({unrelated:true})
  const tree = git(f.root,"rev-parse","HEAD^{tree}")
  const other = git(f.root,"commit-tree",tree,"-m","independent root")
  git(f.root,"update-ref","HEAD",other,f.head)
  assert.equal(f.read().status,4)
  const merged = git(f.root,"commit-tree",tree,"-p",f.head,"-p",other,"-m","merge both histories")
  git(f.root,"update-ref","HEAD",merged,other)
  assert.equal(f.read().status,3)
  git(f.root,"switch","-qc","another-branch")
  assert.equal(f.read().status,4)
  git(f.root,"switch","-q","main")
  const recovered = await retry(f,{input:f.recover.arguments})
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.equal(git(f.root,"rev-parse",`HEAD:${destination}`),git(f.root,"rev-parse",`${f.before}:${source}`))
})

test("#3739: a lost staging reply still offers the normal finish when the whole move was staged",async () => {
  const f = await taskWithLog()
  const pending = await retry(f,{spawnGit(command,args,options) {
    const answer = spawnSync(command,args,options)
    return args[2] === "update-index" && args.includes("--index-info") ? {...answer,status:1,stderr:"lost reply"} : answer
  }})
  const [check,finish] = pending.route_around.steps.map(step => step.argv)
  assert.equal(spawnSync(check[0],check.slice(1)).status,3)
  assert.equal(spawnSync(finish[0],finish.slice(1)).status,0)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

const trackBefore = "| Slug | State | Doing doc |\n|---|---|---|\n| `mode-proof` | done | [notes](mode-proof/notes.md) |\n"
const trackAfter = "| Slug | State | Doing doc |\n|---|---|---|\n| `mode-proof` | done | [notes](_archive/mode-proof/notes.md) |\n"
async function withTrack() {
  const f = await unstagedMove(true)
  await fs.writeFile(path.join(f.root,"t/track.md"),trackBefore)
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","link to the task")
  f.head = git(f.root,"rev-parse","HEAD")
  return f
}

test("an unstaged retry includes the exact track link rewrite already on disk",async () => {
  const f = await withTrack()
  await fs.writeFile(path.join(f.root,"t/track.md"),trackAfter)
  assert.equal((await retry(f)).status,"archived")
  assert.equal(git(f.root,"show","HEAD:t/track.md"),trackAfter.trimEnd())
  assert.equal(git(f.root,"status","--porcelain"),"")
  const head = git(f.root,"rev-parse","HEAD")
  assert.equal((await retry(f)).status,"already_archived")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
})

for (const [name,autocrlf,extra] of [
  ["Git normalizes the line endings",true,""],
  ["the track also has outside edits",true,"outside change\r\n"],
  ["Git keeps the line endings",false,""],
]) test(`an unstaged retry checks a CRLF track rewrite when ${name}`,async () => {
  const f = await withTrack(), file = path.join(f.root,"t/track.md")
  git(f.root,"config","core.autocrlf",String(autocrlf))
  const written = trackAfter.replaceAll("\n","\r\n") + extra
  await fs.writeFile(file,written)
  if (autocrlf && !extra) {
    assert.equal((await retry(f)).status,"archived")
    assert.equal(git(f.root,"show","HEAD:t/track.md"),trackAfter.trimEnd())
    assert.equal(git(f.root,"status","--porcelain"),"")
    assert.equal((await retry(f)).status,"already_archived")
  } else await assertPendingUnchanged({...f,index:git(f.root,"ls-files","-s")})
  assert.equal(await fs.readFile(file,"utf8"),written)
})

for (const staged of [false,true]) test(`unstaged recovery keeps outside ${staged ? "staged" : "unstaged"} edits to a rewritten track link`,async () => {
  const f = await withTrack(), file = path.join(f.root,"t/track.md")
  const other = `${trackAfter}Another writer's notes\n`
  await fs.writeFile(file,other)
  if (staged) {
    git(f.root,"add","--","t/track.md")
    await fs.writeFile(file,trackAfter)
  }
  await assertPendingUnchanged({...f,index:git(f.root,"ls-files","-s")})
  assert.equal(await fs.readFile(file,"utf8"),staged ? trackAfter : other)
})

test("a competing log stage between the final archive and source reads is never overwritten",async () => {
  const f = await unstagedMove(true)
  await fs.writeFile(path.join(f.root,"outside.txt"),"unrelated staged work\n")
  git(f.root,"add","--","outside.txt")
  let publishing = false, index
  const result = await retry(f,{
    search:{ noteChange(file) { if (file === destination) publishing = true } },
    spawnGit(command,args,options) {
      if (publishing && !index && args[2] === "ls-files" && args.includes("-s") && args.at(-1) === source) {
        git(f.root,"update-index","--cacheinfo",`100644,${f.sha},${destination}/log.md`)
        index = git(f.root,"ls-files","-s")
      }
      return spawnSync(command,args,options)
    },
  })
  assert.ok(index)
  const { callTool } = await import("../../../../../plugins/desk/mcp/src/server.js")
  const rendered = await callTool({deskRoot:f.root,name:"task_archive",input:{track:"t",slug:"mode-proof"}})
  assert.equal(git(f.root,"diff","HEAD","--",`${destination}/log.md`),"")
  for (const answer of [result,JSON.parse(rendered.content[0].text)]) {
    assert.equal(answer.status,"archive_pending")
    assert.match(answer.next,/Git output/u)
    assert.doesNotMatch(answer.next,/JSON/u)
    const route = answer.route_around
    assertRoute(route)
    assert.equal(route.held,true)
    assert.match(route.steps[1].step,/stop.*change nothing/iu)
    assert.ok(route.steps.every(step => !step.tool))
    const reads = route.steps.flatMap(argvsOf)
    const output = reads.map(([cmd,...args]) => {
      assert.equal(cmd,"git")
      assert.ok(["diff","log"].includes(args[2]))
      const read = spawnSync(cmd,args,{encoding:"utf8"})
      assert.equal(read.status,0,read.stderr)
      return read.stdout
    }).join("\n")
    assert.match(output,/^\+peer\.txt$/mu)
    assert.doesNotMatch(output,/outside\.txt/u)
  }
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

test("a retry leaves a competing writer's index lock intact",async () => {
  const f = await unstagedMove(true), lock = path.join(f.root,".git","index.lock")
  await fs.writeFile(lock,"other writer")
  await assertPendingUnchanged({...f,index:git(f.root,"ls-files","-s")})
  assert.equal(await fs.readFile(lock,"utf8"),"other writer")
})

test("a retry refuses an unresolved index location without attempting a write",async () => {
  const f = await unstagedMove(true), before = git(f.root,"ls-files","-s")
  const result = await retry(f,{spawnGit(command,args,options) {
    if (args[2] === "rev-parse" && args.at(-1) === "index") return {status:0,stdout:"\n"}
    return spawnSync(command,args,options)
  }})
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),before)
})

test("the retry holds Git's lock at the write and releases it on stage failure",async () => {
  const f = await unstagedMove(true), index = git(f.root,"ls-files","-s")
  let competing
  const result = await retry(f,{spawnGit(command,args,options) {
    if (args[2] === "update-index" && args.includes("--index-info")) {
      competing = spawnSync("git",["-C",f.root,"update-index","--cacheinfo",`100644,${f.sha},${destination}/log.md`],{encoding:"utf8"})
      return {status:1,stderr:"interrupted stage"}
    }
    return spawnSync(command,args,options)
  }})
  assert.match(competing.stderr,/index\.lock/u)
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
  assert.equal((await retry(f)).status,"archived")
})

test("a retry with an alternate index cannot replace the main index",async t => {
  const f = await unstagedMove(true), index = path.join(f.root,".git","index")
  const alternate = path.join(f.root,".git","other-index")
  await fs.copyFile(index,alternate)
  const before = await fs.readFile(index)
  const saved = process.env.GIT_INDEX_FILE
  t.after(() => { if (saved === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = saved })
  process.env.GIT_INDEX_FILE = alternate
  const result = await retry(f)
  assert.deepEqual(await fs.readFile(index),before)
  assert.equal(result.status,"archived")
  assert.equal(git(f.root,"status","--porcelain"),"")
})

for (const [name,change] of [
  ["a staged deletion of the archived log",f => git(f.root,"update-index","--force-remove",`${destination}/log.md`)],
  ["a partially staged matching move",f => git(f.root,"add","--",`${destination}/task.md`)],
  ["a conflicting log mode in HEAD and the index",f => {
    const log = `${destination}/log.md`
    git(f.root,"update-index","--cacheinfo",`100755,${git(f.root,"rev-parse",`HEAD:${log}`)},${log}`)
    git(f.root,"commit","-qm","change archived log mode")
  }],
  ["an unmerged archived log with matching content",f => {
    const log = `${destination}/log.md`, sha = git(f.root,"rev-parse",`HEAD:${log}`)
    git(f.root,"update-index","--force-remove",log)
    const result = spawnSync("git",["-C",f.root,"update-index","--index-info"],{input:`100644 ${sha} 2\t${log}\n`})
    assert.equal(result.status,0)
  }],
]) test(`unstaged archive recovery preserves ${name}`,async () => {
  const f = await unstagedMove(true)
  change(f)
  await assertPendingUnchanged({...f,head:git(f.root,"rev-parse","HEAD"),index:git(f.root,"ls-files","-s")})
})

for (const [change,reason] of [
  [f => git(f.root,"update-index","--cacheinfo",`100644,${f.sha},${destination}/log.md`),/destination index changed after preflight/u],
  [f => mkdirSync(f.source),/other archive path appeared/u],
]) test(`unstaged recovery stops if ${reason.source}`,async () => {
  const f = await unstagedMove(true)
  let index
  await assert.rejects(retry(f,{search:{
    noteChange(changed) {
      if (changed !== destination || index) return
      change(f)
      index = git(f.root,"ls-files","-s")
    },
  }}),reason)
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

test("an unstaged retry never adopts a track edit staged between its Git checks",async () => {
  const f = await withTrack(), track = "t/track.md"
  let index
  const result = await retry(f,{spawnGit(command,args,options) {
    if (!index && args[2] === "ls-files" && args.includes("-s") && args.at(-1) === track) {
      git(f.root,"update-index","--cacheinfo",`100644,${f.sha},${track}`)
      index = git(f.root,"ls-files","-s")
    }
    return spawnSync(command,args,options)
  }})
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

test("a retry checks the last binary file and publishes the exact tree without starting Git per file",async () => {
  const f = await archiveFixture()
  git(f.root,"config","core.autocrlf","true")
  await fs.writeFile(path.join(f.root,".gitattributes"),"t/mode-proof/* text=auto eol=lf\nt/mode-proof/file-1* binary !eol\n")
  const names = ["-notes with spaces", ...(process.platform === "win32" ? [] : ['"line\nbreak"'])]
  for (let i = names.length; i < 59; i++) names.push(`file-${i}`)
  const bytes = Buffer.from([0,255,254,13,10,1])
  for (const name of [...names,"資料"]) await fs.writeFile(path.join(f.source,name),bytes)
  git(f.root,"add","--",".gitattributes","t/mode-proof")
  git(f.root,"commit","-qm","binary companions")
  const expected = git(f.root,"rev-parse","HEAD:t/mode-proof")
  await fs.rename(f.source,f.destination)
  const last = path.join(f.destination,"資料")
  await fs.writeFile(last,Buffer.from([0,255,255,13,10,1]))
  const head = git(f.root,"rev-parse","HEAD")
  await assertPendingUnchanged({...f,head,index:git(f.root,"ls-files","-s")})
  await fs.writeFile(last,bytes)

  const calls = []
  const spawnGit = (cmd,args,options) => { calls.push(args[2]); return spawnSync(cmd,args,options) }
  spawnGit.real = spawnSync
  const result = await retry(f,{spawnGit})
  assert.equal(result.status,"archived")
  assert.equal(git(f.root,"rev-parse","HEAD^"),head)
  assert.equal(git(f.root,"rev-parse","HEAD:t/_archive/mode-proof"),expected)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.ok(calls.length < 40,`62 files started ${calls.length} Git processes`)
  assert.ok(calls.filter(cmd => cmd === "hash-object").length <= 2)
})

test("a directory cannot stand in for a missing tracked file during recovery",async () => {
  const f = await interrupted()
  await fs.rename(f.file,path.join(f.root,"original"))
  await fs.mkdir(f.file)
  await assertPendingUnchanged(f)
  assert.ok((await fs.stat(f.file)).isDirectory())
})

test("a retry preserves a symlink placeholder's raw bytes even at a filtered card path",async () => {
  const f = await archiveFixture({symlinks:false})
  const file = "t/mode-proof/task.md"
  const sha = git(f.root,"rev-parse",`HEAD:${file}`)
  git(f.root,"update-index","--cacheinfo",`120000,${sha},${file}`)
  git(f.root,"commit","-qm","link stored as a plain file")
  await fs.writeFile(path.join(f.root,".gitattributes"),"*.md filter=proof\n")
  git(f.root,"config","filter.proof.clean","tr a-z A-Z")
  await fs.rename(f.source,f.destination)
  assert.equal((await retry(f)).status,"archived")
  assert.equal(git(f.root,"ls-tree","HEAD","t/_archive/mode-proof/task.md"),`120000 blob ${sha}\tt/_archive/mode-proof/task.md`)
})

test("a retry applies clean filters at the absent source path, even when raw bytes match HEAD",async () => {
  const f = await interrupted()
  await fs.writeFile(path.join(f.root,".gitattributes"),"t/mode-proof/companion.txt filter=proof\n")
  git(f.root,"config","filter.proof.clean","tr a-z A-Z")
  git(f.root,"config","filter.proof.required","true")
  await assertPendingUnchanged(f)
  git(f.root,"config","filter.proof.clean","tr A-Z a-z")
  await fs.writeFile(f.file,"PEER.TXT")
  assert.equal((await retry(f)).status,"archived")
  assert.equal(git(f.root,"rev-parse","HEAD:t/_archive/mode-proof/companion.txt"),f.sha)
})

test("interrupted archive refuses a companion executable-mode change honored by Git",async () => {
  const f = await interrupted({ mode:"100755" })
  await fs.chmod(f.file,0o644)
  await assertPendingUnchanged(f)
})

test("interrupted archive refuses a companion type substitution with identical blob bytes",async t => {
  const f = await interrupted()
  if (process.platform === "win32") {
    // The filesystem-call cell tests mode admission without a symlink privilege.
    const lstat = fs.lstat
    t.mock.method(fs,"lstat",async (file,...args) => {
      const stat = await lstat(file,...args)
      if (file !== f.file) return stat
      return Object.assign(Object.create(stat),{ mode:(stat.mode & 0o777n) | 0o120000n,
        isDirectory:() => false,isFile:() => false,isSymbolicLink:() => true })
    })
    t.mock.method(fs,"readlink",async file => { assert.equal(file,f.file); return "peer.txt" })
  } else {
    await fs.rename(f.file,path.join(f.root,"retained-original-companion"))
    await fs.symlink("peer.txt",f.file)
  }
  await assertPendingUnchanged(f)
})

for (const [name,policy] of [
  ["an executable bit ignored by Git",{ filemode:false,mode:"100755" }],
  ["Git's plain-file symlink representation",{ symlinks:false,mode:"120000" }],
  ["Git's mode when only non-owner execute bits are set",{ filemode:true,mode:"100644",permissions:0o645 }],
]) test(`interrupted archive preserves ${name} in the published index`,async t => {
  const f = await interrupted(policy)
  await fs.chmod(f.file,policy.permissions ?? 0o644)
  if (process.platform === "win32" && policy.permissions !== undefined) {
    const lstat = fs.lstat
    t.mock.method(fs,"lstat",async (file,...args) => {
      const stat = await lstat(file,...args)
      return file === f.file
        ? Object.assign(Object.create(stat),{mode:(stat.mode & ~0o777n) | BigInt(policy.permissions)}) : stat
    })
  }
  const result = await retry(f)
  assert.equal(result.status,"archived")
  assert.equal(result.commit,undefined)
  assert.match(git(f.root,"ls-tree","HEAD","t/_archive/mode-proof/companion.txt"),
    new RegExp(`^${policy.mode} blob ${f.sha}\\t`))
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("recovery does not adopt a card-body edit that arrives after its initial admission",async () => {
  const f = await interrupted()
  const card = path.join(f.destination,"task.md")
  let injected = false
  let result, failure
  try { result = await retry(f,{ search:{
    noteChange(changed) {
      if (changed === "t/_archive/mode-proof") {
        appendFileSync(card,"\nFOREIGN_AFTER_ADMISSION\n")
        injected = true
      }
    },
  } }) } catch (error) { failure = error }
  assert.equal(injected,true)
  assert.ok(failure?.actual_path || result?.status === "archive_pending","late card changes must remain an explicit retained uncertainty")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),f.index)
  assert.match(await fs.readFile(card,"utf8"),/FOREIGN_AFTER_ADMISSION/u)
})
