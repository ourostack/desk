import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { task_create, task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof"

export function git(root,...args) {
  const result = spawnSync("git",["-C",root,...args],{ encoding:"utf8" })
  assert.equal(result.status,0,result.stderr)
  return result.stdout.trimEnd()
}
// Another session's commit to `file`, made from its own index, so the fixture's index and working tree stay as they are.
export function commitOutside({ root },file = "other/notes.md", { mode = "100644", sha } = {}) {
  const env = { ...process.env,GIT_INDEX_FILE:path.join(root,".git","outside-index") }
  const run = (args,input) => {
    const result = spawnSync("git",["-C",root,...args],{ encoding:"utf8",env,input })
    assert.equal(result.status,0,result.stderr)
    return result.stdout.trim()
  }
  const held = spawnSync("git",["-C",root,"show",`HEAD:${file}`],{ encoding:"utf8" })
  const blob = sha ?? run(["hash-object","-w","--stdin"],`${held.status === 0 ? held.stdout : ""}outside\n`)
  run(["read-tree","HEAD"])
  run(["update-index","--add","--cacheinfo",`${mode},${blob},${file}`])
  run(["update-ref","HEAD",run(["commit-tree",run(["write-tree"]),"-p","HEAD","-m","outside"])])
}
export async function archiveFixture({ filemode = true, symlinks = true, mode = "100644", relocated = false } = {}) {
  const root = await mkTempDeskRoot()
  git(root,"init","-q","-b","main")
  git(root,"config","user.name","Owned archive mode fixture")
  git(root,"config","user.email","archive-mode@example.invalid")
  git(root,"config","core.filemode",String(filemode))
  git(root,"config","core.symlinks",String(symlinks))
  await task_create({ deskRoot:root,input:{track:"t",slug:"mode-proof",title:"Mode proof",status:"done"},
    schedulePush:() => {} })
  // A plain finished card: what these tests ask about is the folder, so the note that no evidence was given is left out.
  const cardFile = path.join(root,"t","mode-proof","task.md")
  await fs.writeFile(cardFile,(await fs.readFile(cardFile,"utf8")).replace(/^evidence_gaps:\n(?: +- .*\n)+/mu,""))
  const source = path.join(root,"t","mode-proof"), destination = path.join(root,"t","_archive","mode-proof")
  const relative = "t/mode-proof/companion.txt"
  await fs.writeFile(path.join(source,"companion.txt"),"peer.txt")
  await fs.chmod(path.join(source,"companion.txt"),mode === "100755" ? 0o755 : 0o644)
  git(root,"add","--",relative,"t/mode-proof/task.md")
  const sha = git(root,"hash-object",relative)
  git(root,"update-index","--add","--cacheinfo",`${mode},${sha},${relative}`)
  git(root,"commit","-q","-m","owned companion baseline")
  await fs.mkdir(path.dirname(destination))
  if (relocated) await fs.rename(source,destination)
  const current = relocated ? destination : source
  return { root,source,destination,file:path.join(current,"companion.txt"),sha,
    head:git(root,"rev-parse","HEAD"),index:git(root,"ls-files","-s"),
    card:await fs.readFile(path.join(current,"task.md")) }
}
export const interrupted = options => archiveFixture({ ...options,relocated:true })
export async function retry(f,extra = {}) {
  return task_archive({ deskRoot:f.root,input:{track:"t",slug:"mode-proof"},schedulePush:() => {},...extra })
}
export async function assertPendingUnchanged(f) {
  const result = await retry(f)
  assert.equal(result.status,"archive_pending")
  assert.equal(result.path,"t/_archive/mode-proof/task.md")
  assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"ls-files","-s"),f.index)
  assert.deepEqual(await fs.readFile(path.join(f.destination,"task.md")),f.card)
}
// A finished task whose folder holds a log.md.
export async function taskWithLog() {
  const f = await archiveFixture()
  git(f.root,"mv",`${source}/companion.txt`,`${source}/log.md`)
  git(f.root,"commit","-qm","task and log")
  return f
}
// A real index.lock that outlasts task_archive's wait, and the steps the reply returns.
export async function archiveWhileLocked(f,extra) {
  const original = git(f.root,"ls-tree","HEAD","--",source) && git(f.root,"rev-parse",`HEAD:${source}`)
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
// An archive stopped by another writer's index lock, after which that writer committed the matching log.
export async function lockedArchive({fault,large = false,unrelated = false,batch = false} = {}) {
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
