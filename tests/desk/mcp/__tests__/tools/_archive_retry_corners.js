// The rarer ways a stopped archive, what was written here since and what was done elsewhere in its old folder can meet (#4143, #4239).
import { realGit } from "./_real_git.js"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { git, retry } from "./_archive_state_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { prepareArchiveState } from "../../../../../plugins/desk/mcp/src/tools/archive-state.js"
import { CANCEL, MODES, adds, assertFinished, at, card, committed, companion, destination, edits, elsewhereOn, follow, forgetRecord, log, onBranch, onMain, openTask, put, read, saveHere, source, stopped, update, withFiles } from "./_archive_retry_helpers.js"

// The tests, given to `test` one by one: a Windows machine needs them in several files (archive_retry_corners_part1.test.js and on).
export function tests(test) {
const posix = {skip:process.platform === "win32" && "this needs symbolic links or file modes"}
const failed = {status:128,stdout:"",stderr:"fatal: controlled failure"}
const entry = n => `\n## 2026-02-0${n} 00:00\n\nother ${n}\n`
const logs = n => edits("log.md",text => text + entry(n))
const lines = (name,line) => edits(name,text => `${text}${line}\n`)
// Another machine finishes the archive, beside what has already been saved in the archived folder.
const movesIt = other => {
  mkdirSync(path.join(other,destination),{recursive:true})
  for (const name of git(other,"ls-files",source).split("\n").map(file => path.basename(file)))
    if (existsSync(path.join(other,destination,name))) git(other,"rm","-q",`${source}/${name}`)
    else git(other,"mv",`${source}/${name}`,`${destination}/${name}`)
}
// Runs `act` once, after the first Git call that `when` picks has answered.
const during = (when,act) => {
  const spawnGit = (command,args,options) => {
    const answer = realGit(command,args,options)
    if (!spawnGit.done && when(args)) { spawnGit.done = true; act() }
    return answer
  }
  return spawnGit
}
const cutOff = when => during(when,() => { throw new Error("cut off") })
const updates = suffix => args => args.includes("update-ref") && !args.includes("-d") && args.some(arg => arg.endsWith(suffix))
const failing = when => (command,args,options) => when(args) ? failed : realGit(command,args,options)
// Everything is taken in and written, and then Git can't stage it.
const beforeCommit = failing(args => args.includes("--index-info"))
async function cut(f,spawnGit) {
  await retry(f,{...CANCEL,spawnGit}).catch(error => assert.match(error.message,/cut off/u))
  assert.ok(spawnGit.done)
}
async function stopsBeforeCommit(f) {
  assert.equal((await retry(f,{...CANCEL,spawnGit:beforeCommit})).status,"archive_pending")
}
// Moves this checkout to another branch and leaves every file on disk as it is.
function switchTo(f,commit) {
  git(f.root,"branch","-f","feature",commit)
  git(f.root,"symbolic-ref","HEAD","refs/heads/feature")
  git(f.root,"reset","-q")
}

test("#4143: a retry that began on one branch and goes on from another takes each change in once",async () => {
  const f = await openTask({log:true}), start = git(f.root,"rev-parse","HEAD"), elsewhere = await onBranch(f,{main:true})
  elsewhere(logs(1))
  git(f.root,"pull","-q","--ff-only")
  await cut(f,cutOff(updates("/head-next")))
  switchTo(f,start)
  elsewhere(logs(2))
  await cut(f,cutOff(updates("/main-next")))
  await cut(f,cutOff(updates("/main-next")))
  elsewhere(logs(3))
  assertFinished(f,await follow(f))
  assert.deepEqual(onMain(f,log).stdout.match(/^other \d$/gmu),["other 1","other 2","other 3"])
})

test("#4067: a retry asks Git once whether one commit holds another, however many files it takes in",async () => {
  const f = await withFiles({"one.md":"one\n","two.md":"two\n","three.md":"three\n"}), elsewhere = await onBranch(f,{main:true}), asked = new Map()
  for (const name of ["one.md","two.md","three.md"]) elsewhere(lines(name,"theirs"))
  await stopsBeforeCommit(f)
  const spawnGit = (command,args,options) => {
    const fixed = args.slice(2).join(" ")
    if (fixed.startsWith("merge-base --is-ancestor")) asked.set(fixed,(asked.get(fixed) ?? 0) + 1)
    return realGit(command,args,options)
  }
  assertFinished(f,await retry(f,{...CANCEL,spawnGit}))
  assert.ok(asked.size > 0)
  assert.deepEqual([...asked].filter(([,times]) => times > 1),[])
})

test("#4143: what a retry took in on the default branch isn't taken in again from another one",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f,{main:true})
  elsewhere(logs(1))
  git(f.root,"pull","-q","--ff-only")
  await stopsBeforeCommit(f)
  git(f.root,"checkout","-qb","feature")
  for (const n of [2,3]) { elsewhere(logs(n)); if (n === 2) await stopsBeforeCommit(f) }
  assertFinished(f,await follow(f))
  assert.deepEqual(onMain(f,log).stdout.match(/^other \d$/gmu),["other 1","other 2","other 3"])
})

test("#4143: an archive finished elsewhere and changed there again comes in whole, with what was written here",async () => {
  const f = await withFiles({"list.md":"one\n"}), elsewhere = await onBranch(f,{own:true})
  const inArchive = (name,line) => other => appendFileSync(path.join(other,destination,name),`${line}\n`)
  put(f,"list.md",text => `mine\n${text}`)
  await saveHere(f,"list.md")
  elsewhere(other => {
    movesIt(other)
    for (const name of ["companion.txt","list.md","new.txt"]) inArchive(name,"theirs 1")(other)
  })
  // Cut off with one of the files finished, so the next retry has only the rest of them to take in.
  await cut(f,cutOff(updates("/main-done")))
  await stopsBeforeCommit(f)
  elsewhere(other => { for (const name of ["companion.txt","list.md"]) inArchive(name,"theirs 2")(other) })
  await cut(f,cutOff(updates("/main-done")))
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,companion).stdout,"companion\ntheirs 1\ntheirs 2\n")
  assert.equal(onMain(f,`${destination}/list.md`).stdout,"mine\none\ntheirs 1\ntheirs 2\n")
  assert.equal(onMain(f,`${destination}/new.txt`).stdout,"theirs 1\n")
})

test("#4143: a list of finished files keeps its place when a joined file is met again",async () => {
  const f = await withFiles({"a.md":"one\n","b.md":"one\n"}), elsewhere = await onBranch(f)
  for (const name of ["a.md","b.md"]) { put(f,name,text => `mine\n${text}`); git(f.root,"add","--",`${destination}/${name}`) }
  // Committed here only, so the default branch doesn't have it.
  git(f.root,"commit","-qm","mine","--",`${destination}/a.md`,`${destination}/b.md`)
  elsewhere(other => { movesIt(other); for (const name of ["a.md","b.md"]) appendFileSync(path.join(other,destination,name),"theirs\n") })
  await cut(f,cutOff(updates("/main-done")))
  assertFinished(f,await follow(f))
  for (const name of ["a.md","b.md"]) assert.equal(onMain(f,`${destination}/${name}`).stdout,"mine\none\ntheirs\n",name)
})

test("#4143: the archive another machine finishes while this one publishes is taken in by the next call",async () => {
  for (const alsoChanged of [false,true]) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f)
    const spawnGit = during(args => args.includes("--index-info"),() => elsewhere(other => {
      movesIt(other)
      if (alsoChanged) appendFileSync(path.join(other,companion),"theirs\n")
    }))
    const result = await retry(f,{...CANCEL,spawnGit})
    assert.ok(spawnGit.done)
    if (result.status === "archive_pending") assertFinished(f,await follow(f))
    else assertFinished(f,result)
    assert.equal(onMain(f,companion).stdout,alsoChanged ? "companion\ntheirs\n" : "companion\n")
  }
})

test("#4143: a draft added to a log an earlier retry had joined is asked about, and nothing is twice",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f), asked = []
  elsewhere(logs(1))
  await stopsBeforeCommit(f)
  appendFileSync(at(f,log),"\n## 2026-03-03 00:00\n\nmy draft\n")
  assertFinished(f,await follow(f,asked))
  assert.match(asked[0],/log\.md/u)
  assert.deepEqual(onMain(f,log).stdout.match(/^(?:other 1|my draft)$/gmu),["other 1","my draft"])
})

test("#4143: a card edited here by hand after the archive wrote it is joined with a change to it from elsewhere",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f)
  // The card is the last file the stopped archive wrote.
  put(f,"task.md",text => text.replace(/^title: .*$/mu,"title: Mine"))
  git(f.root,"add","--",card)
  git(f.root,"commit","-qm","by hand","--",card)
  elsewhere(edits("task.md",text => `${text}\ntheirs\n`))
  assertFinished(f,await follow(f))
  assert.match(onMain(f,card).stdout,/^title: Mine$[\s\S]*^theirs$/mu)
})

test("#4143: a file deleted here and changed elsewhere is named with where it can be put back from",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f)
  unlinkSync(at(f,companion))
  elsewhere(lines("companion.txt","theirs"))
  const waiting = await retry(f,CANCEL)
  assert.equal(waiting.status,"archive_pending")
  assert.ok(waiting.next.includes(`Copy "${companion}" back from "${source}/companion.txt"`),waiting.next)
  assert.equal(existsSync(at(f,companion)),false)
  writeFileSync(at(f,companion),git(f.root,"show",`HEAD:${source}/companion.txt`) + "\n")
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,companion).stdout,"companion\ntheirs\n")
})

test("#4143: a file that isn't text, changed here and elsewhere, is asked about and never joined",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f), asked = [], mine = Buffer.from([0xff,0x0d,0x0a,0x01])
  writeFileSync(at(f,companion),mine)
  await saveHere(f,"companion.txt")
  elsewhere(adds("companion.txt",Buffer.from([0xff,0x02])))
  assertFinished(f,await follow(f,asked))
  assert.equal(asked.filter(text => text.startsWith("Somebody ")).length,1,asked.join("\n"))
  assert.deepEqual(readFileSync(at(f,companion)),mine)
})

test("#4143: bytes from elsewhere arrive as they are, whatever line endings they hold",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f), theirs = Buffer.from([0xff,0x0d,0x0a,0x0a])
  elsewhere(adds("extra.bin",theirs))
  assertFinished(f,await follow(f))
  assert.deepEqual(readFileSync(at(f,`${destination}/extra.bin`)),theirs)
})

test("#4143: where Git ends lines with a carriage return, a joined file keeps them on disk and not in Git",async () => {
  const f = await withFiles({"list.md":"one\ntwo\n"})
  git(f.root,"config","core.autocrlf","true")
  const elsewhere = await onBranch(f)
  writeFileSync(at(f,`${destination}/list.md`),"mine\r\none\r\ntwo\r\n")
  await saveHere(f,"list.md")
  elsewhere(lines("list.md","theirs"))
  assertFinished(f,await follow(f))
  assert.equal(read(f,`${destination}/list.md`),"mine\r\none\r\ntwo\r\ntheirs\r\n")
  assert.equal(onMain(f,`${destination}/list.md`).stdout,"mine\none\ntwo\ntheirs\n")
})

test("#4143: links the archive hadn't updated yet are updated once when both sides changed the file",async () => {
  const f = await withFiles({"notes.md":"top\n\n[Peer](../peer.md)\n\nend\n"})
  const elsewhere = await onBranch(f,{stop:() => cut(f,cutOff(updates("/base")))})
  put(f,"notes.md",text => `mine\n${text}`)
  assert.match(read(f,`${destination}/notes.md`),/\]\(\.\.\/peer\.md\)/u,"the archive stopped before it came to this file")
  await saveHere(f,"notes.md")
  elsewhere(lines("notes.md","theirs"))
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,`${destination}/notes.md`).stdout,"mine\ntop\n\n[Peer](../../peer.md)\n\nend\ntheirs\n")
})

test("#4143: a link made elsewhere never replaces what somebody puts in its place meanwhile",posix,async () => {
  const toLink = args => args.includes("cat-file") && args.includes("blob"), before = args => args.includes("--filters") && args.includes(`--path=${companion}`)
  for (const [what,when] of Object.entries({"before Desk looks again":before,"while Desk reads the link":toLink})) {
    const f = await openTask({log:true}), elsewhere = await onBranch(f), link = at(f,`${destination}/made`)
    elsewhere(other => { if (when === before) lines("companion.txt","theirs")(other); symlinkSync("log.md",path.join(other,source,"made")) })
    let seen = null
    const spawnGit = during(args => {
      if (when === before) return before(args)
      seen ??= spawnSync("git",["-C",f.root,"rev-parse","-q","--verify",`refs/remotes/origin/main:${source}/made`],{encoding:"utf8"}).stdout.trim() || null
      return toLink(args) && args.at(-1) === seen
    },() => writeFileSync(link,"my text\n"))
    const result = await retry(f,{...CANCEL,spawnGit})
    assert.ok(spawnGit.done,what)
    assert.equal(result.status,"archive_pending",what)
    assert.equal(readFileSync(link,"utf8"),"my text\n",what)
    assertFinished(f,await follow(f))
    assert.equal(onMain(f,`${destination}/made`).stdout,"my text\n",what)
  }
})

test("#4143: where the disk can't hold links, a link made of a file elsewhere, or a file of a link, is published as it was pushed",posix,async () => {
  const f = await openTask({log:true})
  symlinkSync("companion.txt",at(f,`${source}/turned`))
  git(f.root,"add","-A"); git(f.root,"commit","-qm","a link")
  git(f.root,"config","core.symlinks","false")
  unlinkSync(at(f,`${source}/turned`))
  git(f.root,"checkout","--",source)
  assert.ok(lstatSync(at(f,`${source}/turned`)).isFile())
  const elsewhere = await onBranch(f)
  elsewhere(other => {
    for (const name of ["turned","companion.txt"]) unlinkSync(path.join(other,source,name))
    writeFileSync(path.join(other,source,"turned"),"now text\n")
    symlinkSync("log.md",path.join(other,source,"companion.txt"))
  })
  assert.match((await follow(f)).status,/^archived$/u)
  assert.deepEqual(git(f.root,"ls-tree","origin/main","--",`${destination}/turned`,companion).split("\n").map(line => line.slice(0,6)),["120000","100644"])
  assert.equal(onMain(f,`${destination}/turned`).stdout,"now text\n")
  assert.equal(onMain(f,companion).stdout,"log.md")
})

test("#4143: a file that can't be written says so, and the next retry writes it",posix,async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f), folder = at(f,`${destination}/links`)
  elsewhere(other => { mkdirSync(path.join(other,source,"links")); symlinkSync("../log.md",path.join(other,source,"links/made")) })
  const spawnGit = during(args => args.includes("cat-file") && args.includes("blob") && existsSync(folder),() => rmdirSync(folder))
  await assert.rejects(retry(f,{...CANCEL,spawnGit}),{code:"ENOENT"})
  assertFinished(f,await follow(f))
  assert.ok(lstatSync(at(f,`${destination}/links/made`)).isSymbolicLink())
})

test("#4143: a version Git can't read is never taken for an empty file",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f)
  elsewhere(lines("companion.txt","theirs"))
  await assert.rejects(retry(f,{...CANCEL,spawnGit:failing(args => args.includes("--filters"))}),{code:"task_archive_git_could_not_read_a_file"})
  assert.equal(read(f,companion),"companion\n")
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,companion).stdout,"companion\ntheirs\n")
})

test("#4143: a task made on this branch alone, or on one with no history in common, is archived as before",async () => {
  for (const orphan of [false,true]) {
    const f = await openTask({log:true})
    if (orphan) git(f.root,"commit","-q","--amend","-m","a history of its own")
    else {
      // The default branch has everything but this task.
      git(f.root,"rm","-rq","--cached",source)
      git(f.root,"commit","-qm","without it")
    }
    const main = git(f.root,"rev-parse","HEAD")
    if (orphan) {
      const tree = git(f.root,"rev-parse","HEAD^{tree}")
      git(f.root,"update-ref","refs/heads/feature",git(f.root,"commit-tree",tree,"-m","another root"))
      git(f.root,"symbolic-ref","HEAD","refs/heads/feature")
    } else {
      git(f.root,"checkout","-qb","feature")
      git(f.root,"add","-A")
      git(f.root,"commit","-qm","the task")
    }
    git(f.root,"branch","-f","main",main)
    const origin = `${f.root}-origin.git`
    git(f.root,"init","-q","--bare","-b","main",origin)
    git(f.root,"remote","add","origin",origin)
    git(f.root,"push","-q","origin","main")
    git(f.root,"remote","set-head","origin","main")
    await stopped(f)
    await update(f,{log:"since"})
    assertFinished(f,await follow(f))
    assert.match(onMain(f,log).stdout,/old entry[\s\S]*since/u)
  }
})

test("#4143: an archive undone after it finished, and moved again by hand, is finished again",async () => {
  const f = await openTask({log:true}), before = git(f.root,"rev-parse","HEAD")
  await stopped(f)
  assertFinished(f,await follow(f))
  const written = read(f,card)
  git(f.root,"reset","-q","--hard",before)
  mkdirSync(path.dirname(f.destination),{recursive:true})
  renameSync(f.source,f.destination)
  writeFileSync(at(f,card),written)
  assertFinished(f,await follow(f))
  assert.equal(read(f,card),written)
})

test("#4143: a changed executable bit keeps the old folder that came back",posix,async () => {
  const f = await stopped(await openTask({log:true}))
  git(f.root,"checkout","--",source)
  chmodSync(at(f,`${source}/companion.txt`),0o755)
  await assert.rejects(retry(f,CANCEL),{code:"task_archive_the_old_folder_came_back"})
  assert.notEqual(lstatSync(at(f,`${source}/companion.txt`)).mode & 0o100,0)
})

test("#4143: nothing is published when Git can't read what the default branch had before",async () => {
  const f = await openTask({log:true}), elsewhere = await onBranch(f)
  let pushed = false
  const result = await retry(f,{...CANCEL,spawnGit(command,args,options) {
    if (!pushed && args.includes("--index-info")) { pushed = true; elsewhere(lines("companion.txt","theirs")) }
    return pushed && args.includes("ls-tree") && args.some(arg => arg === git(f.root,"rev-parse","HEAD")) ? failed : realGit(command,args,options)
  }})
  assert.equal(result.status,"archive_pending")
  assert.match(JSON.stringify(result),/no readable base tree/u)
  assert.equal(onMain(f,companion).status,128)
  assertFinished(f,await follow(f))
  assert.equal(onMain(f,companion).stdout,"companion\ntheirs\n")
})

const linked = "\n[Peer](../peer.md)\n", relinked = "\n[Peer](../../peer.md)\n"
async function linkedLog(mode) {
  const f = await openTask({log:true})
  appendFileSync(at(f,`${source}/log.md`),linked)
  git(f.root,"commit","-qam","a link in the log")
  return {f,elsewhere:await elsewhereOn(f,mode)}
}
const hasOnce = (f,text,...once) => {
  assert.ok(text.includes(relinked) && !text.includes(linked),text)
  for (const part of ["old entry",...once]) assert.equal(text.split(part).length,2,text)
}
for (const mode of ["main","feature","own"]) for (const cleaned of [false,true])
test(`#4143: a log with a link, written to after the archive stopped, is archived with everything in it once on ${mode}${cleaned ? ", also after Git cleaned up" : ""}`,async () => {
  const {f} = await linkedLog(mode)
  await update(f,{log:"since"})
  // What only Desk's record names is nothing Git keeps.
  if (cleaned) git(f.root,"gc","-q","--prune=now")
  assert.equal((await follow(f)).status,"archived")
  hasOnce(f,onMain(f,log).stdout,"since")
  assert.equal(git(f.root,"status","--porcelain"),"")
})

for (const mode of ["main","feature"]) for (const [what,before,after,once] of [
  ["an entry is added elsewhere first",({elsewhere}) => elsewhere(logs(1)),() => {},["old entry","other 1"]],
  ["an entry is added elsewhere last",() => {},({elsewhere}) => elsewhere(logs(1)),["old entry","other 1"]],
  ["a word was corrected here",({f}) => put(f,"log.md",text => text.replace("old entry","old entrY")),() => {},["old entrY"]],
  ["an entry's time was corrected here",({f}) => put(f,"log.md",text => text.replace("2026-01-01 00:00","2026-01-01 00:30")),() => {},["old entry"]],
  ["an entry was taken out here",({f}) => put(f,"log.md",text => text.replace("\n## 2026-01-01 00:00\n\nold entry\n","")),() => {},[]],
]) test(`#4143: a log with a link has each entry once when ${what} (${mode})`,async () => {
  const made = await linkedLog(mode), {f} = made
  before(made)
  await update(f,{log:"since"})
  after(made)
  assertFinished(f,await follow(f))
  const text = onMain(f,log).stdout
  assert.ok(text.includes(relinked) && !text.includes(linked),text)
  assert.deepEqual(text.match(/^(?:old entr.|other \d|since|\[Peer\].*)$/gmu).sort(),[...once,"since","[Peer](../../peer.md)"].sort(),text)
})

for (const mode of ["main","feature"])
test(`#4143: a later entry that repeats a link as it was doesn't keep the older one from being updated (${mode})`,async () => {
  const {f} = await linkedLog(mode)
  await update(f,{log:`quoting${linked}`})
  assert.equal((await follow(f)).status,"archived")
  const text = onMain(f,log).stdout
  for (const part of ["old entry",relinked,"quoting"]) assert.equal(text.split(part).length,2,text)
  assert.ok(text.indexOf(relinked) < text.indexOf("quoting"),text)
})

for (const [what,change,once] of [
  ["an entry",text => text + entry(1),["old entry","other 1"]],
  ["a corrected word",text => text.replace("old entry","old entrY"),["old entrY"]],
]) for (const link of [false,true])
test(`#4143: ${what} committed on the branch by hand is still there after a Desk entry${link ? ", in a log with a link" : ""}`,async () => {
  const f = await openTask({log:true})
  if (link) { appendFileSync(at(f,`${source}/log.md`),linked); git(f.root,"commit","-qam","a link in the log") }
  await onBranch(f,{stop:async () => {
    writeFileSync(at(f,`${source}/log.md`),change(read(f,`${source}/log.md`)))
    git(f.root,"commit","-qam","by hand")
    await stopped(f)
  }})
  await update(f,{log:"since"})
  assert.equal((await follow(f)).status,"archived")
  const text = onMain(f,log).stdout
  assert.deepEqual(text.match(/^(?:old entr.|other \d|since)$/gmu),[...once,"since"],text)
  assert.equal(read(f,log),text)
})

for (const mode of ["main","feature"])
test(`#4143: a file deleted both here and in the old folder stays deleted (${mode})`,async () => {
  const f = await openTask({log:true}), elsewhere = await elsewhereOn(f,mode)
  unlinkSync(at(f,companion))
  elsewhere(other => unlinkSync(path.join(other,source,"companion.txt")))
  assert.equal((await follow(f)).status,"archived")
  assert.notEqual(onMain(f,companion).status,0)
  assert.equal(existsSync(at(f,companion)),false)
  assert.match(onMain(f,log).stdout,/old entry/u)
})

for (const mode of MODES) for (const sent of [false,true])
test(`#4143: a Desk entry's note of which chat wrote it is archived with it${sent ? ", also once Desk's worker has sent both" : ""} (${mode})`,async t => {
  const prior = process.env.COPILOT_AGENT_SESSION_ID
  process.env.COPILOT_AGENT_SESSION_ID = "11111111-1111-4111-8111-111111111111"
  t.after(() => { if (prior === undefined) delete process.env.COPILOT_AGENT_SESSION_ID; else process.env.COPILOT_AGENT_SESSION_ID = prior })
  const f = await openTask({log:true})
  await elsewhereOn(f,mode)
  await update(f,{log:"since"})
  const note = readdirSync(at(f,destination)).filter(name => name.startsWith(".desk-place-log-"))
  assert.equal(note.length,1)
  if (sent) assert.equal(commitWaitingLogs(f.root),"committed")
  assertFinished(f,await follow(f))
  assert.deepEqual(onMain(f,log).stdout.match(/^(?:old entry|since)$/gmu),["old entry","since"])
  assert.equal(onMain(f,`${destination}/${note[0]}`).status,0)
})

// A branch whose log has somebody's entry and a Desk one, both published. The next archive asks about any of their lines that are gone from it.
async function publishedLog() {
  const f = await openTask({log:true}), here = `${source}/log.md`
  const elsewhere = await onBranch(f,{own:true,stop:async () => {}})
  const publish = async text => { await update(f,{log:text}); assert.equal(commitWaitingLogs(f.root),"committed") }
  elsewhere(logs(1))
  await publish("since")
  return {f,here,elsewhere,publish}
}
const SINCE = /\n## [^\n]*\n\n<!-- desk-log-id:[^\n]*\n\nsince\n/u
const LACKS = {code:"task_archive_log_lacks_published_lines"}
// The file the question names, which has the published log.
const stepIn = error => JSON.parse(/copy the lines back from ("[^ ]+"),/u.exec(error.message)[1])
const entriesIn = f => onMain(f,log).stdout.match(/^(?:old entry|other \d|sinc.|newest|right entry)$/gmu).sort()
for (const [what,change,once] of [
  ["corrected",text => text.replace("since","sincE"),["old entry","other 1","sincE"]],
  ["taken out",text => text.replace(SINCE,""),["old entry","other 1"]],
  ["replaced",text => text.replace(SINCE,"\n## 2026-02-04 00:00\n\nright entry\n"),["old entry","other 1","right entry"]],
]) test(`#4143: a Desk entry that went out and was then ${what} by hand is asked about once and stays so`,async () => {
  const {f,here} = await publishedLog()
  writeFileSync(at(f,here),change(read(f,here)))
  git(f.root,"commit","-qam","by hand")
  await assert.rejects(retry(f,CANCEL),LACKS)
  assert.equal((await follow(f)).status,"archived")
  assert.deepEqual(entriesIn(f),once)
})

for (const older of [false,true])
test(`#4143: a log put back to ${older ? "a copy that has only some of the published entries" : "this branch's version"} is asked about, and the step puts every entry back`,async () => {
  const {f,here,elsewhere,publish} = await publishedLog(), copy = older ? read(f,here) : committed(f,here)
  if (older) { elsewhere(logs(2)); await publish("newest") }
  writeFileSync(at(f,here),copy)
  if (older) git(f.root,"commit","-qam","by hand")
  let step
  await assert.rejects(retry(f,CANCEL),error => { step = stepIn(error); return error.code === LACKS.code })
  writeFileSync(at(f,here),readFileSync(step))
  assert.equal((await follow(f)).status,"archived")
  assert.deepEqual(entriesIn(f),older ? ["newest","old entry","other 1","other 2","since"] : ["old entry","other 1","since"])
})

test("#4143: a published entry put back without the line that says which chat wrote it is asked about again",async () => {
  const {f,here} = await publishedLog(), whole = read(f,here), [,identity] = /\n(<!-- desk-log-id:[^\n]*)\n\nsince\n/u.exec(whole)
  writeFileSync(at(f,here),whole.replace(SINCE,""))
  await assert.rejects(retry(f,CANCEL),error => error.code === LACKS.code && error.message.includes(identity))
  writeFileSync(at(f,here),whole.replace(`${identity}\n\n`,""))
  await assert.rejects(retry(f,CANCEL),error => error.code === LACKS.code && error.message.includes(identity))
})

test("#4143: a published log that is gone from this copy altogether is asked about, and the step puts it back",async () => {
  // No commit here ever had the log, so Git doesn't miss it.
  const f = await openTask(), elsewhere = await onBranch(f,{own:true,stop:async () => {}})
  await update(f,{log:"since"})
  assert.equal(commitWaitingLogs(f.root),"committed")
  elsewhere(logs(1))
  await update(f,{log:"newest"})
  assert.equal(commitWaitingLogs(f.root),"committed")
  unlinkSync(at(f,`${source}/log.md`))
  let step
  await assert.rejects(retry(f,CANCEL),error => { step = stepIn(error); return error.code === LACKS.code })
  writeFileSync(at(f,`${source}/log.md`),readFileSync(step))
  assert.equal((await follow(f)).status,"archived")
  assert.deepEqual(entriesIn(f),["newest","other 1","since"])
})

test("#4143: each of two tasks is given its own published log, also when both are asked about before either is put right",async () => {
  const f = await openTask({log:true}), second = "t/second-task", other = {...CANCEL.input,slug:"second-task"}
  mkdirSync(at(f,second))
  writeFileSync(at(f,`${second}/task.md`),read(f,`${source}/task.md`))
  writeFileSync(at(f,`${second}/log.md`),"# Log: t/second-task\n\n## 2026-01-05 00:00\n\nsecond old\n")
  git(f.root,"add","-A"); git(f.root,"commit","-qm","a second task")
  await onBranch(f,{own:true,stop:async () => {}})
  const tasks = [[CANCEL.input,source,"first entry"],[other,second,"second entry"]].map(([input,folder,text]) => ({input,folder,text,older:read(f,`${folder}/log.md`)}))
  for (const {input,text} of tasks) await update(f,{slug:input.slug,log:text})
  assert.equal(commitWaitingLogs(f.root),"committed")
  for (const {folder,older} of tasks) writeFileSync(at(f,`${folder}/log.md`),older)
  for (const task of tasks) await assert.rejects(retry(f,{input:task.input}),error => { task.step = stepIn(error); return error.code === LACKS.code })
  for (const {folder,step,text} of tasks) {
    writeFileSync(at(f,`${folder}/log.md`),readFileSync(step))
    assert.deepEqual(read(f,`${folder}/log.md`).match(/^(?:first|second) entry$/gmu),[text])
  }
})

test("#4143: a question about a published log that never reached anybody is asked again",async () => {
  const {f,here} = await publishedLog()
  writeFileSync(at(f,here),committed(f,here).replace(SINCE,""))
  let step
  await assert.rejects(retry(f,CANCEL),error => { step = stepIn(error); return error.code === LACKS.code })
  // The same question, on a checkout where its file can't be written.
  git(f.root,"update-ref","-d",git(f.root,"for-each-ref","--format=%(refname)").split("\n").find(name => name.endsWith("/log")))
  unlinkSync(step); mkdirSync(step)
  await assert.rejects(retry(f,CANCEL),error => error.code !== LACKS.code)
  rmdirSync(step)
  await assert.rejects(retry(f,CANCEL),LACKS)
})

test("#4143: a published entry corrected in the archived folder is asked about once, and the archive finishes with it",async () => {
  const f = await openTask({log:true})
  await onBranch(f,{own:true})
  await update(f,{log:"since"})
  assert.equal(commitWaitingLogs(f.root),"committed")
  put(f,"log.md",text => text.replace("since","sincE"))
  git(f.root,"add","--",log); git(f.root,"commit","-qm","by hand","--",log)
  await assert.rejects(retry(f,CANCEL),LACKS)
  assert.equal((await follow(f)).status,"archived")
  assert.deepEqual(entriesIn(f),["old entry","sincE"])
})

for (const lost of [false,true])
test(`#4143: a log only this branch had goes out whole, and what was taken out of it here stays out${lost ? ", also without the commit the archive began at" : ""}`,async () => {
  const f = await openTask({log:true}), bare = path.join(await mkTempDeskRoot(),"origin.git")
  // The default branch is from before the task.
  spawnSync("git",["init","-q","--bare","-b","main",bare])
  git(f.root,"remote","add","origin",bare)
  git(f.root,"push","-q","origin",`${git(f.root,"rev-list","--max-parents=0","HEAD").trim().split("\n")[0]}:refs/heads/main`)
  git(f.root,"fetch","-q","origin")
  git(f.root,"remote","set-head","origin","main")
  git(f.root,"checkout","-qb","feature")
  appendFileSync(at(f,`${source}/log.md`),entry(1)); git(f.root,"commit","-qam","a second entry")
  await stopped(f)
  if (lost) forgetRecord(f)
  put(f,"log.md",text => text.replace("\n## 2026-01-01 00:00\n\nold entry\n",""))
  await update(f,{log:"since"})
  const text = read(f,log)
  for (const [part,times] of [["old entry",0],["other 1",1],["since",1]]) assert.equal(text.split(part).length - 1,times,text)
})

test("#4143: without the commit an archive began at, an entry the default branch has gained isn't taken for a removed one",async () => {
  const {f,elsewhere} = await linkedLog("feature")
  forgetRecord(f)
  elsewhere(logs(1))
  git(f.root,"pull","-q","--no-rebase","--no-edit","origin","main")
  await update(f,{log:"since"})
  assert.equal((await follow(f)).status,"archived")
  const text = onMain(f,log).stdout
  hasOnce(f,text,"other 1","since")
})

test("#4143: Desk's entry waits when Git can't store the log with its new links",async () => {
  const {f} = await linkedLog("feature")
  await update(f,{log:"since"})
  let stopped = 0
  const result = await retry(f,{...CANCEL,spawnGit:failing(args => args.includes("hash-object") && args.at(-2) === "--path" && args.at(-3) === "--stdin" && (stopped += 1))})
  assert.ok(stopped > 0)
  assert.equal(result.status,"archive_pending")
  assert.equal((await follow(f)).status,"archived")
  hasOnce(f,onMain(f,log).stdout,"since")
})

test("#4143: a log with an entry only it has is saved first, also when Desk's own entries are in it",async () => {
  const f = await openTask({log:true}), elsewhere = await elsewhereOn(f,"main")
  elsewhere(logs(1))
  appendFileSync(at(f,log),entry(2))
  const asked = []
  assertFinished(f,await follow(f,asked))
  assert.match(asked[0],/log\.md/u)
  for (const n of [1,2]) assert.equal(committed(f,log).split(`other ${n}`).length,2)
})

test("#4143: an index Git can't show is never taken for an empty one",async () => {
  const f = await stopped(await openTask({log:true}))
  const pending = await retry(f,{...CANCEL,spawnGit:failing(args => args.includes("ls-files") && args.includes("-s") && args.at(-1) === destination)})
  assert.equal(pending.status,"archive_pending")
  assertFinished(f,await follow(f))
})

test("#4143: a folder whose move is already committed has nothing left for a retry",async () => {
  const f = await openTask({log:true})
  mkdirSync(path.dirname(f.destination),{recursive:true})
  git(f.root,"mv",source,destination)
  git(f.root,"commit","-qm","moved by hand")
  await assert.rejects(prepareArchiveState({effectiveRoot:f.root,deskRoot:f.root,srcDir:f.source,archiveDir:f.destination,srcFile:path.join(f.source,"task.md"),spawnGit:spawnSync,relocated:true}),
    {code:"task_archive_the_interrupted_move_has_no"})
})

for (const saves of [false,true])
test(`#4143: a card somebody edits${saves ? " and saves" : ""} at any moment of a retry is kept, and the archive still finishes`,async t => {
  const readFile = fs.readFile
  for (let edited = 1, reads = edited; reads >= edited; edited += 1) {
    const f = await stopped(await openTask({log:true})), file = await fs.realpath(at(f,card))
    reads = 0
    const mock = t.mock.method(fs,"readFile",async (target,...args) => {
      const bytes = await readFile(target,...args)
      if (path.basename(String(target)) === "task.md" && existsSync(target) && await fs.realpath(target) === file && (reads += 1) === edited) {
        appendFileSync(file,"\nmy edit\n")
        if (saves) { git(f.root,"add","--",card); git(f.root,"commit","-qm","my edit","--",card) }
      }
      return bytes
    })
    await retry(f,CANCEL).catch(error => assert.match(error.message,/^task_archive: (?:Run it|Call task_archive) again/u,`read ${edited}`))
    mock.mock.restore()
    if (reads < edited) break
    assert.match(read(f,card),/^my edit$/mu,`read ${edited}`)
    assert.match((await follow(f)).status,/^(?:already_)?archived$/u,`read ${edited}`)
    assert.match(git(f.root,"show",`HEAD:${card}`),/^my edit$/mu,`read ${edited}`)
  }
})
}
