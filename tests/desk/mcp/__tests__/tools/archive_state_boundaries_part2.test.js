// archive_state_boundaries, continued: the same suite as archive_state_boundaries.test.js, split so no single file sets a Windows shard's time.

import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { task_archive, task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import {
  prepareArchiveState, prepareArchivedCardPublication, archivePublicationState, qualifyArchiveFailure,
} from "../../../../../plugins/desk/mcp/src/tools/archive-state.js"
import { archiveFixture,commitOutside,git,interrupted } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { beforeLanding } from "../_index_commit_seam.js"

const prepare = (f,extra = {}) => prepareArchiveState({
  effectiveRoot:f.root,srcDir:f.source,archiveDir:f.destination,srcFile:path.join(f.source,"task.md"),
  spawnGit:spawnSync,...extra,
})
const sourceRelative = "t/mode-proof"
const archiveRelative = "t/_archive/mode-proof"
const failedGit = (matches,answer) => (command,args,options) =>
  matches(args) ? answer : spawnSync(command,args,options)
const failed = { status:128,stdout:"",stderr:"CONTROLLED_GIT_FAILURE" }

async function plainFixture() {
  const root = await mkTempDeskRoot(), source = path.join(root,"source"), destination = path.join(root,"archive","source")
  await fs.mkdir(source)
  await fs.mkdir(path.dirname(destination))
  await fs.writeFile(path.join(source,"task.md"),"owned card\n")
  return {root,source,destination}
}

async function move(f,state) {
  await state.atUse()
  await fs.rename(f.source,f.destination)
  await state.afterMove()
}

async function trackFixture(f) {
  const file = path.join(f.root,"t","track.md"), before = "owned track\n", after = "archived track\n"
  await fs.writeFile(file,before)
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-q","-m","owned track baseline")
  return {file,before,after}
}

// Node keeps 1 MB of a command's output unless it is told otherwise, and an operating system limits a command line to about the same.
// Both limits are a thousand times smaller here, so 60 files stand for the tens of thousands a task folder can hold.
const smallLimits = (command,args,options) => {
  if (args.join(" ").length > 1024) return { status:null,stdout:null,stderr:null,error:Object.assign(new Error("argument list too long"),{ code:"E2BIG" }) }
  const answer = spawnSync(command,args,options)
  return String(answer.stdout ?? "").length > (options.maxBuffer ?? 1024 * 1024) / 1024
    ? { ...answer,status:null,error:Object.assign(new Error("output too long"),{ code:"ENOBUFS" }) } : answer
}

test("a task folder too big for one command line or 1 MB of Git output is archived",async () => {
  const f = await archiveFixture()
  for (let n = 0; n < 60; n += 1) await fs.writeFile(path.join(f.source,`evidence-${n}.txt`),`${n}\n`)
  git(f.root,"add","--",sourceRelative)
  git(f.root,"commit","-q","-m","evidence")
  const files = git(f.root,"ls-tree","-r","--name-only","HEAD","--",sourceRelative).split("\n").length
  const result = await task_archive({ deskRoot:f.root,input:{track:"t",slug:"mode-proof"},spawnGit:smallLimits,schedulePush:() => {} })
  assert.equal(result.status,"archived",JSON.stringify(result))
  assert.equal(git(f.root,"ls-tree","-r","--name-only","HEAD","--",sourceRelative),"")
  assert.equal(git(f.root,"ls-tree","-r","--name-only","HEAD","--",archiveRelative).split("\n").length,files)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("a large archive whose commit fails is finished by the route it returns, from Desk's record of the change",async () => {
  const f = await archiveFixture()
  for (let n = 0; n < 200; n += 1) await fs.writeFile(path.join(f.source,`evidence-${n}.txt`),`${n}\n`)
  git(f.root,"add","--",sourceRelative)
  git(f.root,"commit","-q","-m","evidence")
  const before = git(f.root,"rev-parse","HEAD")
  const spawnGit = failedGit((args) => args.includes("commit-tree"),failed)
  const result = await task_archive({ deskRoot:f.root,input:{track:"t",slug:"mode-proof"},spawnGit,schedulePush:() => {} })
  assert.equal(result.status,"archive_pending",JSON.stringify(result))
  assert.equal(git(f.root,"rev-parse","HEAD"),before)
  const route = result.route_around
  assert.ok(JSON.stringify(route).length < 16_000,"the route names the change instead of listing its files")
  const run = ([command,...args]) => spawnSync(command,args,{ encoding:"utf8" })
  const [check,finish] = route.steps.map((step) => step.argv)
  assert.equal(run(check).status,3)
  const finished = run(finish)
  assert.equal(finished.status,0,finished.stdout + finished.stderr)
  const [clean,subject] = route.committed_locally_when.argv.map(run)
  assert.equal(clean.status,0)
  assert.equal(subject.stdout.trim(),"task_archive: t/mode-proof")
  assert.equal(git(f.root,"ls-tree","-r","--name-only","HEAD","--",sourceRelative),"")
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("a file changed between its check and its hashing is refused when an interrupted archive resumes",async () => {
  const f = await archiveFixture(), later = path.join(f.source,"later.txt")
  await fs.writeFile(later,"committed\n")
  git(f.root,"add","--",sourceRelative)
  git(f.root,"commit","-q","-m","second companion")
  await fs.rename(f.source,f.destination)
  const spawnGit = (command,args,options) => {
    if (args.includes("check-attr")) writeFileSync(path.join(f.destination,"later.txt"),"outside\n")
    return spawnSync(command,args,options)
  }
  await assert.rejects(prepare(f,{spawnGit,relocated:true}),/source changed while its bytes were being admitted/u)
  assert.equal(await fs.readFile(path.join(f.destination,"later.txt"),"utf8"),"outside\n")
})

test("a commit to the track card the archive rewrites is refused",async () => {
  const f = await archiveFixture(), trackPlan = await trackFixture(f), state = await prepare(f,{trackPlan})
  commitOutside(f,"t/track.md")
  await assert.rejects(state.atUse(),/HEAD changed/u)
  assert.ok(await fs.stat(f.source))
})

test("a track write after preflight is retained",async () => {
  const f = await archiveFixture(), trackPlan = await trackFixture(f), state = await prepare(f,{trackPlan})
  await fs.appendFile(trackPlan.file,"OUTSIDE_TRACK\n")
  await assert.rejects(state.atUse(),/track changed after preflight/u)
  await assert.rejects(state.trackWriting(),/track changed after preflight/u)
  assert.match(await fs.readFile(trackPlan.file,"utf8"),/OUTSIDE_TRACK/u)
})

test("publication requires the exact admitted track update",async () => {
  const f = await archiveFixture(), trackPlan = await trackFixture(f), state = await prepare(f,{trackPlan})
  await move(f,state)
  await assert.rejects(state.publish("archive"),/track changed before publication/u)
  await fs.writeFile(trackPlan.file,trackPlan.after)
  assert.equal(await state.publish("archive"),undefined)
  assert.equal(await fs.readFile(trackPlan.file,"utf8"),trackPlan.after)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("archived report patches without Git retain the same target and exact bytes",async () => {
  const f = await plainFixture(), file = path.join(f.source,"task.md")
  const state = await prepareArchivedCardPublication({effectiveRoot:f.root,file,before:"owned card\n",spawnGit:spawnSync})
  await state.assertBefore()
  assert.equal(await state.retainedTarget(),await fs.realpath(file))
  await fs.writeFile(file,"patched\n")
  assert.equal(await state.publish("patched\n","report"),undefined)
  assert.equal((await state.publish("different\n","report")).status,"failed")
})

test("archived report admission refuses outside and nonregular targets",async () => {
  const f = await plainFixture(), outside = await mkTempDeskRoot(), file = path.join(outside,"task.md")
  await fs.writeFile(file,"outside\n")
  await assert.rejects(prepareArchivedCardPublication({effectiveRoot:f.root,file,before:"outside\n",spawnGit:spawnSync}),/outside the effective desk/u)
  await assert.rejects(prepareArchivedCardPublication({effectiveRoot:f.root,file:f.source,before:"",spawnGit:spawnSync}),/not a regular file/u)
})

test("report target changes and disappearance are not silently treated as retained",async () => {
  const f = await plainFixture(), file = path.join(f.source,"task.md")
  const state = await prepareArchivedCardPublication({effectiveRoot:f.root,file,before:"owned card\n",spawnGit:spawnSync})
  await fs.writeFile(file,"outside edit\n")
  await assert.rejects(state.assertBefore(),/changed before its report patch/u)
  await fs.rename(file,path.join(f.root,"retained-card"))
  assert.equal(await state.retainedTarget(),null)
  await fs.writeFile(file,"replacement\n")
  assert.equal(await state.retainedTarget(),null)
})

test("publication status distinguishes a clean move from retained dirt and Git read failure",async () => {
  const f = await archiveFixture(), args = {effectiveRoot:f.root,srcDir:f.source,archiveDir:f.destination,spawnGit:spawnSync}
  assert.equal((await archivePublicationState(args)).status,"pending")
  const state = await prepare(f)
  await move(f,state)
  assert.equal(await state.publish("archive"),undefined)
  assert.equal((await archivePublicationState(args)).status,"published")
  await fs.writeFile(path.join(f.destination,"outside.txt"),"outside\n")
  assert.equal((await archivePublicationState(args)).status,"pending")
  assert.equal((await archivePublicationState({...args,spawnGit:failedGit(a => a[2] === "ls-files",failed)})).status,"unknown")
  assert.equal((await archivePublicationState({...args,spawnGit:failedGit(a => a[2] === "rev-parse",failed)})).status,"unknown")
})

for (const [moved,published,phase] of [
  [false,false,"not_moved"],[true,false,"relocated_publication_unconfirmed"],[true,true,"archived_publication_complete"],
]) test(`archive failure retains the qualified ${phase} location`,async () => {
  const f = await plainFixture(), stat = await fs.lstat(f.source,{bigint:true})
  const sourceIdentity = `${stat.dev}:${stat.ino}:${stat.mode & 0o170000n}`
  if (moved) await fs.rename(f.source,f.destination)
  const error = await qualifyArchiveFailure(new Error("controlled failure"),{effectiveRoot:f.root,srcDir:f.source,
    archiveDir:f.destination,sourceIdentity,moved,published})
  assert.equal(error.archive_phase,phase)
  assert.equal(error.actual_path,path.join(await fs.realpath(moved ? f.destination : f.source),"task.md"))
  assert.equal(error.path,error.actual_path)
  assert.match(error.message,/no rollback or unknown publication/u)
})

test("unknown archive location is explicit rather than an invented recovery target",async () => {
  const f = await plainFixture()
  const error = await qualifyArchiveFailure(new Error("controlled failure"),{effectiveRoot:f.root,srcDir:f.source,
    archiveDir:f.destination,sourceIdentity:"unmatched",moved:false,published:false})
  assert.equal(error.archive_phase,"relocation_outcome_uncertain")
  assert.equal(error.actual_path,null)
  assert.equal(error.last_known_path,path.join(f.destination,"task.md"))
})

test("physical Git paths publish without adopting a logical alias",async () => {
  const f = await archiveFixture(), root = await fs.realpath(f.root)
  const physical = {...f,root,source:path.join(root,sourceRelative),destination:path.join(root,archiveRelative)}
  const state = await prepare(physical)
  await move(physical,state)
  assert.equal(await state.publish("physical archive"),undefined)
  assert.equal(git(root,"status","--porcelain"),"")
})

test("source Git paths cannot escape their effective desk",async () => {
  const f = await archiveFixture(), outside = await plainFixture()
  await assert.rejects(prepare(f,{srcDir:outside.source}),/Git path leaves the effective desk/u)
  assert.equal(await fs.readFile(path.join(outside.source,"task.md"),"utf8"),"owned card\n")
})

for (const [answer,message] of [
  [{status:null,stdout:"",stderr:"",error:{code:"ETIMEDOUT"}},/ETIMEDOUT/u],
  [{status:127,stdout:"",stderr:""},/127/u],
]) test(`Git read failure retains ${message.source} diagnostics`,async () => {
  const f = await archiveFixture()
  await assert.rejects(prepare(f,{spawnGit:failedGit(a => a[2] === "rev-parse" && a[3] === "--show-toplevel",answer)}),message)
})

test("a malformed clean blob response cannot qualify an interrupted move's companion",async () => {
  const f = await interrupted()
  await fs.writeFile(path.join(f.root,".gitattributes"),"*.txt ident\n")
  await assert.rejects(prepare(f,{relocated:true,spawnGit:failedGit(a => a[2] === "hash-object",
    {status:0,stdout:"not-a-blob\n",stderr:""})}),/qualified clean blob/u)
})

test("a retry refuses incomplete or misdirected Git attributes before it can skip a clean filter",async () => {
  const f = await interrupted()
  for (const stdout of ["t/mode-proof/companion.txt\0filter\0", "t/mode-proof/companion.txt\0filter\0proof", "other.txt\0filter\0proof\0"]) {
    await assert.rejects(prepare(f,{relocated:true,spawnGit:failedGit(a => a[2] === "check-attr",
      {status:0,stdout,stderr:""})}),/invalid file attributes/u)
  }
})

test("an oversized attribute response is retried in smaller batches without losing the last file's filter",async () => {
  const f = await interrupted()
  await fs.writeFile(path.join(f.root,".gitattributes"),"t/mode-proof/task.md text eol=crlf\n")
  git(f.root,"config","core.safecrlf","true")
  const spawnGit = (cmd,args,options) => {
    if (args[2] === "check-attr" && options.input.split("\0").length > 2)
      return {status:null,stdout:"partial",error:{code:"ENOBUFS"}}
    return spawnSync(cmd,args,options)
  }
  await assert.rejects(prepare(f,{relocated:true,spawnGit}),/hash-object/u)
})

test("recovery checks SHA-256 blobs and source EOL rules against the captured bytes",async () => {
  const f = await plainFixture()
  git(f.root,"init","-q","-b","main","--object-format=sha256")
  git(f.root,"config","user.name","Archive fixture")
  git(f.root,"config","user.email","archive@example.invalid")
  await fs.writeFile(path.join(f.root,".gitattributes"),"source/*.txt text\n")
  await fs.writeFile(path.join(f.source,"a.txt"),"one\r\ntwo\r\n")
  git(f.root,"add","--","source")
  git(f.root,"commit","-qm","tracked source")
  await fs.rename(f.source,f.destination)
  const state = await prepare(f,{relocated:true})
  await state.atUse()
  await fs.writeFile(path.join(f.destination,"a.txt"),"one\r\nnew\r\n")
  await assert.rejects(state.atUse(),/changed after preflight/u)
})

test("a retry keeps Git's safecrlf refusal even for an unchanged LF-only file",async () => {
  const f = await interrupted()
  git(f.root,"config","core.autocrlf","true")
  git(f.root,"config","core.safecrlf","true")
  await assert.rejects(prepare(f,{relocated:true}),/hash-object/u)
})

for (const answer of [failed,{status:1,stdout:"",stderr:""}])
  test(`at-use HEAD qualification refuses status ${answer.status}`,async () => {
    const f = await archiveFixture()
    let active = false
    const spawnGit = (command,args,options) => active && args[2] === "rev-parse" && args[3] === "--verify"
      ? answer : spawnSync(command,args,options)
    const state = await prepare(f,{spawnGit})
    active = true
    await assert.rejects(state.atUse(),/current HEAD could not be qualified|HEAD changed/u)
  })

for (const when of ["before the move","after the move"])
  test(`another session's commit elsewhere in the desk ${when} does not stop an archive`,async () => {
    const f = await archiveFixture(), state = await prepare(f)
    if (when === "before the move") commitOutside(f)
    await move(f,state)
    if (when === "after the move") commitOutside(f)
    const theirs = git(f.root,"rev-parse","HEAD")
    assert.equal(await state.publish("archive"),undefined)
    assert.equal(git(f.root,"rev-parse","HEAD~1"),theirs)
    assert.equal(git(f.root,"show","HEAD:other/notes.md"),"outside")
    assert.equal(git(f.root,"ls-tree","-r","--name-only","HEAD","--",sourceRelative),"")
    assert.notEqual(git(f.root,"ls-tree","-r","--name-only","HEAD","--",archiveRelative),"")
  })

test("publication refuses a commit that changed the task folder after the actual move",async () => {
  const f = await archiveFixture(), state = await prepare(f)
  await move(f,state)
  commitOutside(f,`${sourceRelative}/companion.txt`)
  const head = git(f.root,"rev-parse","HEAD")
  await assert.rejects(state.publish("archive"),/HEAD changed/u)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),f.index)
})

for (const [fault,answer] of [["stage failure",failed],["stage error",{status:null,stdout:"",stderr:"",error:{code:"EIO"}}],
  ["stage status",{status:1,stdout:"",stderr:""}],["missing stage",failed],["wrong stage",{status:0,stdout:"",stderr:""}],["commit failure",failed]])
  test(`publication reports ${fault} without claiming a commit`,async () => {
    const f = await archiveFixture()
    let active = false, staged = false, intercepted = false
    const spawnGit = (command,args,options) => {
      if (!active) return spawnSync(command,args,options)
      if (args[2] === "update-index" && args.includes("--index-info") && !options.env?.GIT_INDEX_FILE) {
        staged = true
        if (fault.startsWith("stage")) { intercepted = true; return answer }
      }
      if (staged && args[2] === "ls-files" && args.includes("-s") && fault.endsWith("stage") && !fault.startsWith("stage")) {
        intercepted = true
        return answer
      }
      // The archive's commit is refused before it lands: its pre-commit step (#632 commits without `git commit`).
      if (beforeLanding(args) && fault === "commit failure") { intercepted = true; return failed }
      return spawnSync(command,args,options)
    }
    const state = await prepare(f,{spawnGit})
    await move(f,state)
    active = true
    const result = await state.publish("archive")
    assert.equal(intercepted,true,`the ${fault} boundary must actually be exercised`)
    assert.equal(result?.status,"failed")
    assert.ok(result.reason)
    assert.equal(git(f.root,"rev-parse","HEAD"),f.head)
    assert.ok(await fs.stat(f.destination))
  })

test("missing archive ancestors are qualified when they are later created inside the desk",async () => {
  const f = await plainFixture()
  f.destination = path.join(f.root,"new-parent","nested","task")
  const state = await prepare(f)
  await fs.mkdir(path.dirname(f.destination),{recursive:true})
  await move(f,state)
  assert.equal(await state.publish("archive"),undefined)
})

test("a newly created ancestor resolving outside the desk fails the late ancestry fence",async () => {
  const f = await plainFixture(), outside = await mkTempDeskRoot()
  f.destination = path.join(f.root,"late-parent","task")
  const state = await prepare(f)
  await fs.symlink(outside,path.dirname(f.destination),process.platform === "win32" ? "junction" : "dir")
  await assert.rejects(state.atUse(),/ancestry is outside/u)
  assert.deepEqual(await fs.readdir(outside),[])
})

for (const output of [null,"","100644 SHA 2","120000 SHA 0"])
  test(`track publication requires an unconflicted regular index entry (${output})`,async () => {
    const f = await archiveFixture(), trackPlan = await trackFixture(f)
    const answer = output === null ? failed :
      {status:0,stdout:output ? `${output.replace("SHA",f.sha)}\tt/track.md\0` : "",stderr:""}
    const spawnGit = failedGit(a => a[2] === "ls-files" && a.includes("-s") && a.at(-1) === "t/track.md",answer)
    await assert.rejects(prepare(f,{trackPlan,spawnGit}),/track's regular Git file state/u)
  })

for (const output of [null,"","100644 SHA 2","120000 SHA 0"])
  test(`report publication requires an unconflicted regular index entry (${output})`,async () => {
    const f = await archiveFixture(), file = path.join(f.source,"task.md")
    const answer = output === null ? failed :
      {status:0,stdout:output ? `${output.replace("SHA",f.sha)}\t${sourceRelative}/task.md\0` : "",stderr:""}
    await assert.rejects(prepareArchivedCardPublication({effectiveRoot:f.root,file,before:f.card,
      spawnGit:failedGit(a => a[2] === "ls-files" && a.includes("-s"),answer)}),/archived card Git state/u)
  })

test("a clean tracked report card is patched and actually committed",async () => {
  const f = await archiveFixture(), file = path.join(f.source,"task.md")
  const state = await prepareArchivedCardPublication({effectiveRoot:f.root,file,before:f.card,spawnGit:spawnSync})
  await state.assertBefore()
  const bytes = Buffer.concat([f.card,Buffer.from("\nowned report\n")])
  await fs.writeFile(file,bytes)
  assert.equal(await state.publish(bytes,"owned report"),undefined)
  assert.notEqual(git(f.root,"rev-parse","HEAD"),f.head)
  assert.equal(git(f.root,"status","--porcelain"),"")
})
