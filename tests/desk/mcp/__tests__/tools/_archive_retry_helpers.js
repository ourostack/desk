// What the tests of a stopped archive's retry share (#4143, #4239).
import assert from "node:assert/strict"
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { archiveFixture, git, retry, taskWithLog } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"

export const source = "t/mode-proof", destination = "t/_archive/mode-proof", card = `${destination}/task.md`, log = `${destination}/log.md`
export const CANCEL = {input:{track:"t",slug:"mode-proof",outcome:"cancelled"}}
export const at = (f,file) => path.join(f.root,file)
export const read = (f,file) => readFileSync(at(f,file),"utf8")
export const committed = (f,file) => spawnSync("git",["-C",f.root,"show",`HEAD:${file}`],{encoding:"utf8"}).stdout
export const stopAt = file => ({search:{noteChange(changed) { if (changed === file) throw new Error("stopped") }}})
export const update = (f,fields) => task_update({deskRoot:f.root,input:{track:"t",slug:"mode-proof",...fields},schedulePush() {}})

export async function openTask({log:withLog = false} = {}) {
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
export async function stopped(f,file = card,extra = CANCEL) {
  await assert.rejects(retry(f,{...extra,...stopAt(file)}),/stopped/u)
  return f
}
export function assertFinished(f,result,status = "cancelled") {
  assert.equal(result.status,"archived",result.publication?.reason ?? result.next)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.equal(git(f.root,"ls-tree","-r","HEAD","--",source),"")
  assert.match(committed(f,card),new RegExp(`^status: ${status}$`,"mu"))
}
// Makes the desk_save call the reply gives, word for word.
export async function saveAsTold(f,result,file,beside = []) {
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
export const companion = `${destination}/companion.txt`
export async function onBranch(f,{own = false,main = false,stop = stopped} = {}) {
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
  await stop(f)
  spawnSync("git",["clone","-q",origin,other])
  git(other,"config","user.name","Other")
  git(other,"config","user.email","other@example.invalid")
  // Another machine writes to the task where it still is there.
  return change => { git(other,"pull","-q","--ff-only"); change(other); git(other,"add","-A"); git(other,"commit","-qm","other machine"); git(other,"push","-q") }
}
export const edits = (name,change) => other => { const file = path.join(other,source,name); writeFileSync(file,change(readFileSync(file,"utf8"))) }
export const adds = (name,text) => other => writeFileSync(path.join(other,source,name),text)
export const MODES = ["main","feature","own"]
// `main` is pulled here, as Desk's own sync does; another branch only sees it when the archive asks.
export async function elsewhereOn(f,mode) {
  if (mode !== "main") return onBranch(f,{own:mode === "own"})
  const change = await onBranch(f,{main:true})
  return edit => { change(edit); git(f.root,"pull","-q","--ff-only") }
}
export const onMain = (f,file) => spawnSync("git",["-C",f.root,"show",`${git(f.root,"branch","--show-current").trim() === "main" ? "HEAD" : "origin/main"}:${file}`],{encoding:"utf8"})
// Follows what the replies say, word for word, until the archive is no longer waiting. `asked` collects the replies.
export async function follow(f,asked = [],calls = 6,extra = {}) {
  let input = CANCEL.input, result
  for (let i = 0; i < calls; i += 1) {
    result = await retry(f,{...extra,input})
    if (result.status !== "archive_pending") return result
    asked.push(result.next)
    for (const step of result.route_around.steps) {
      if (step.tool === "desk_save") assert.equal((await desk_save({deskRoot:f.root,input:step.arguments,schedulePush() {}})).status,"committed")
      if (step.tool === "task_archive") input = step.arguments
    }
  }
  return result
}
export const put = (f,name,change) => writeFileSync(at(f,`${destination}/${name}`),change(read(f,`${destination}/${name}`)))
export const withFiles = async files => {
  const f = await openTask({log:true})
  for (const [name,text] of Object.entries(files)) writeFileSync(at(f,`${source}/${name}`),text)
  git(f.root,"add","-A"); git(f.root,"commit","-qm","files")
  return f
}
export const saveHere = async (f,name) => assert.equal((await desk_save({deskRoot:f.root,input:{paths:[`${destination}/${name}`],message:"mine"},schedulePush() {}})).status,"committed")
// Deletes what Desk keeps about this fixture's stopped archives, as a cleared state folder would, and with `began` false also the commit it kept in the
// checkout as the archive began, which one begun by hand or by an earlier Desk doesn't have.
export function forgetRecord(f,{began = false} = {}) {
  const dir = path.join(resolveDeskStateDir(),"pending-captures"), top = JSON.stringify(git(f.root,"rev-parse","--show-toplevel").trim())
  for (const name of readdirSync(dir)) if (readFileSync(path.join(dir,name),"utf8").includes(top)) unlinkSync(path.join(dir,name))
  if (!began) for (const ref of git(f.root,"for-each-ref","--format=%(refname)","refs/worktree/desk-archive-took").split("\n").filter(Boolean)) git(f.root,"update-ref","-d",ref)
}
