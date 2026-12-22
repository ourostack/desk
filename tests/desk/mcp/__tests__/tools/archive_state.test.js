import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { archiveFixture,git,interrupted,retry,assertPendingUnchanged } from "./_archive_state_helpers.js"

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
