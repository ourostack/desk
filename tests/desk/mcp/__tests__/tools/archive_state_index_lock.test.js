import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { archiveWhileLocked, git, interrupted, retry, taskWithLog, lockedArchive } from "./_archive_state_helpers.js"
import { prepareArchivedCardPublication } from "../../../../../plugins/desk/mcp/src/tools/archive-state.js"
import { realGit } from "./_real_git.js"

const source = "t/mode-proof", destination = "t/_archive/mode-proof"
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

// Another writer holds the index lock when Desk goes to take it. Desk asks for the lock before it first yields, so the
// writer finishes only once Desk has been refused.
async function briefLock(f,finish,update = spawnSync) {
  const lock = path.join(f.root,".git","index.lock")
  let held = false, released = false, failure
  const result = await retry(f,{spawnGit(command,args,options) {
    if (!held && args[2] === "rev-parse" && args.at(-1) === "index") {
      held = true
      writeFileSync(lock,"other writer",{flag:"wx"})
      setImmediate(() => {
        try {
          unlinkSync(lock)
          finish()
          released = true
        } catch (error) { failure = error }
      })
    }
    return (args[2] === "update-index" && args.includes("--index-info") ? update : spawnSync)(command,args,options)
  }})
  assert.ifError(failure)
  assert.equal(released,true,"the other writer finished")
  return result
}

test("#4031: another version staged at publication stays staged",async () => {
  const f = await taskWithLog()
  const head = git(f.root,"rev-parse","HEAD")
  const file = `${destination}/log.md`
  let staged = false
  const result = await retry(f,{spawnGit(command,args,options) {
    if (!staged && ((args[2] === "rev-parse" && args.at(-1) === "index") ||
        (args[2] === "update-index" && args.includes("--index-info")))) {
      staged = true
      appendFileSync(path.join(f.root,file),"another version\n")
      git(f.root,"add","--",file)
    }
    return realGit(command,args,options)
  }})
  assert.equal(staged,true)
  assert.equal(result.status,"archive_pending")
  assert.match(result.commit.reason,/index changed/u)
  assert.match(git(f.root,"show",`:${file}`),/another version/u)
  assert.match(await fs.readFile(path.join(f.root,file),"utf8"),/another version/u)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
})

test("#4031: the first publication holds the index lock through its update",async () => {
  const f = await taskWithLog()
  let competing
  const result = await retry(f,{spawnGit(command,args,options) {
    if (args[2] === "update-index" && args.includes("--index-info")) {
      competing = spawnSync("git",["-C",f.root,"update-index","--add","--cacheinfo",
        `100644,${f.sha},${destination}/log.md`],{encoding:"utf8"})
    }
    return realGit(command,args,options)
  }})
  assert.notEqual(competing.status,0)
  assert.match(competing.stderr,/index\.lock/u)
  assert.equal(result.status,"archived",result.commit?.reason)
})

test("#4031: an edit made in the same second as another session's git add still shows after an archive",async () => {
  const f = await taskWithLog()
  const file = path.join(f.root,"other.txt"), when = 1_700_000_000
  git(f.root,"config","core.trustctime","false")
  await fs.writeFile(file,"staged\n")
  await fs.utimes(file,when,when)
  git(f.root,"add","--","other.txt")
  await fs.writeFile(file,"edited\n")
  await fs.utimes(file,when,when)
  await fs.utimes(path.join(f.root,".git","index"),when,when)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.commit?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"AM other.txt")
})

test("#4031: the next archive clears the lock of one that was stopped",async () => {
  const f = await taskWithLog()
  const tools = new URL("../../../../../plugins/desk/mcp/src/tools/task.js",import.meta.url).href
  const stopped = spawnSync(process.execPath,["--input-type=module","-e",`
    import { spawnSync } from "node:child_process"
    import { task_archive } from ${JSON.stringify(tools)}
    await task_archive({deskRoot:${JSON.stringify(f.root)},input:{track:"t",slug:"mode-proof"},schedulePush() {},spawnGit(command,args,options) {
      if (args.includes("--index-info")) process.kill(process.pid,"SIGKILL")
      return spawnSync(command,args,options)
    }})`],{encoding:"utf8"})
  const lock = path.join(f.root,".git","index.lock")
  assert.match(await fs.readFile(lock,"utf8"),/^Desk process \d+ is archiving in this checkout\./u,stopped.stderr)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"")
  assert.deepEqual((await fs.readdir(path.join(f.root,".git"))).filter(name => name.startsWith("index.")),[])
})

test("#4031: an archive whose Git was killed can run again in the same process",async () => {
  const f = await taskWithLog()
  const pending = await retry(f,{spawnGit(command,args,options) {
    if (!args.includes("--index-info")) return realGit(command,args,options)
    writeFileSync(`${options.env.GIT_INDEX_FILE}.lock`,"")
    return {status:null,signal:"SIGKILL",stdout:"",stderr:""}
  }})
  assert.equal(pending.status,"archive_pending")
  const result = await retry(f)
  assert.equal(result.status,"archived",result.publication?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"")
})

test("#4031: an archive finishes installing the index of a sync that stopped after moving the branch",async () => {
  const f = await taskWithLog()
  const index = path.join(f.root,".git","index"), stopped = spawnSync(process.execPath,["-e",""]).pid
  await fs.writeFile(path.join(f.root,"other.txt"),"staged\n")
  await fs.copyFile(index,`${index}.before`)
  git(f.root,"add","--","other.txt")
  await fs.rename(index,`${index}.desk-${stopped}`)
  await fs.rename(`${index}.before`,index)
  await fs.writeFile(`${index}.lock`,`Desk process ${stopped} is repairing this checkout to ${git(f.root,"rev-parse","HEAD")}. Its prepared index is index.desk-${stopped}.\nBranch: main\n`)
  const result = await retry(f)
  assert.equal(result.status,"archived",result.commit?.reason)
  assert.equal(git(f.root,"status","--porcelain"),"A  other.txt")
})

test("#4031: an archive that cannot take the index lock says why and can run again",async () => {
  const f = await taskWithLog()
  const head = git(f.root,"rev-parse","HEAD"), claim = path.join(f.root,".git",`index.desk-${process.pid}-claim`)
  await fs.mkdir(claim)
  const pending = await retry(f)
  assert.equal(pending.status,"archive_pending")
  assert.match(pending.commit.reason,/index\.desk-\d+-claim/u)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  await fs.rmdir(claim)
  assert.equal((await retry(f)).status,"archived")
})

test("#4031: a report on an archived card keeps a version staged at the last moment",async () => {
  const f = await taskWithLog()
  assert.equal((await retry(f)).status,"archived")
  const head = git(f.root,"rev-parse","HEAD"), key = `${destination}/task.md`, file = path.join(f.root,key)
  const before = await fs.readFile(file,"utf8"), after = `${before}\nReport\n`
  let staged = false
  const state = await prepareArchivedCardPublication({effectiveRoot:f.root,file,before,spawnGit(command,args,options) {
    if (!staged && ((args[2] === "rev-parse" && args.at(-1) === "index") || args.includes("--index-info"))) {
      staged = true
      git(f.root,"update-index","--cacheinfo",`100644,${f.sha},${key}`)
    }
    return realGit(command,args,options)
  }})
  await fs.writeFile(file,after)
  const result = await state.publish(after,"report")
  assert.equal(staged,true)
  assert.equal(result.status,"failed")
  assert.match(result.reason,/index changed/u)
  assert.equal(git(f.root,"rev-parse",`:${key}`),f.sha)
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
})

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
  const pending = await briefLock(f,() => {
    git(f.root,"add","--",`${destination}/log.md`)
    git(f.root,"commit","-qm","archived log")
  },() => ({status:128,stdout:"",stderr:"fatal: disk full"}))
  assert.equal(git(f.root,"log","-1","--format=%s"),"archived log")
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
  let index, writes = 0
  const change = () => {
    if (fault === "different log") {
      appendFileSync(path.join(f.destination,"log.md"),"another entry\n")
      git(f.root,"add","--",`${destination}/log.md`)
    }
    if (fault === "branch switch") git(f.root,"switch","-qc","another-branch")
    if (fault === "merge started") writeFileSync(path.join(f.root,".git","MERGE_HEAD"),`${head}\n`)
    index = git(f.root,"ls-files","-s")
  }
  const result = fault === "lost reply" ? await retry(f,{spawnGit(command,args,options) {
    if (args[2] === "update-index" && args.includes("--index-info")) {
      writes++
      change()
      return {status:128,stderr:"fatal: Unable to create '/desk/.git/index.lock': File exists.",error:new Error("interrupted")}
    }
    return realGit(command,args,options)
  }}) : await briefLock(f,change)
  assert.equal(writes,fault === "lost reply" ? 1 : 0)
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse","HEAD"),head)
  assert.equal(git(f.root,"ls-files","-s"),index)
})

for (const saved of [false,true])
test(`#3790: an archive recovers after an index lock outlasts the wait${saved ? " and its writer staged the matching log" : ""}`,async () => {
  const f = await taskWithLog()
  const original = git(f.root,"rev-parse",`HEAD:${source}`)
  const lock = path.join(f.root,".git","index.lock")
  let held = false
  const result = await retry(f,{spawnGit(command,args,options) {
    if (!held && args[2] === "rev-parse" && args.at(-1) === "index") {
      held = true
      writeFileSync(lock,"other writer",{flag:"wx"})
    }
    return realGit(command,args,options)
  }})
  assert.equal(held,true)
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
// The same lock on a desk whose track.md links the task.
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

test("#4091: a retry of a staged move updates the plain links a clean track still holds",async () => {
  const f = await taskWithLog(), track = path.join(f.root,"t/track.md")
  await fs.writeFile(track,trackHead + trackLinks["a plain list"])
  git(f.root,"add","--","t/track.md")
  git(f.root,"commit","-qm","track")
  await fs.mkdir(path.dirname(f.destination),{recursive:true})
  git(f.root,"mv",source,destination)
  const recovered = await retry(f)
  assert.equal(recovered.status,"archived",recovered.publication?.reason)
  assert.deepEqual(recovered.links.rewritten,["t/track.md"])
  assert.deepEqual(recovered.links.not_rewritten,[])
  assert.match(git(f.root,"show","HEAD:t/track.md"),/\]\(_archive\/mode-proof\/task\.md\)/u)
  assert.doesNotMatch(git(f.root,"show","HEAD:t/track.md"),/\(mode-proof\//u)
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
    return realGit(command,args,options)
  }})
  assert.ok(staged)
  assert.equal(result.status,"archive_pending")
  assert.equal(git(f.root,"rev-parse",":t/track.md"),draft)
})

test("#4101: task_archive says what an index lock that names nobody is, on the first call and the next, and leaves it there", async () => {
  const f = await taskWithLog()
  const lock = path.join(f.root,".git","index.lock")
  writeFileSync(lock,"")
  // The first call moves the task's folder. The next finds it moved.
  for (let call = 0; call < 2; call++) {
    const { commit } = await retry(f)
    assert.match(commit.reason,/^fatal: Unable to create/u)
    assert.match(commit.reason,/an empty file last changed \d+ seconds? ago/u)
    assert.match(commit.reason,/move that file out of the \.git folder/u)
  }
  assert.equal(await fs.readFile(lock,"utf8"),"")
  unlinkSync(lock)
  assert.equal((await retry(f)).status,"archived")
  assert.equal(git(f.root,"status","--porcelain"),"")
})
