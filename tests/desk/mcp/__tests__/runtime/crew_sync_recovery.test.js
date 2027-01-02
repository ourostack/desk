import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs, { readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { test } from "node:test"
import { mine, shared, other, pushCli, git, write, save, crew, mixedSquash } from "./_crew_sync_fixtures.js"
import { interruptCard } from "../tools/_interrupt_card.js"
import { beginCardSave } from "../../../../../plugins/desk/mcp/src/util/card-save.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { runSessionSyncCli, syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushNote, readSyncStatus, runPushWorker, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

function pendingCard(root, name, text) {
  const file = join(root, name)
  fs.mkdirSync(join(file, ".."), { recursive: true })
  beginCardSave({ deskRoot: root, file, text, message: "task_update: work/plan", spawnGit: spawnSync })
  const dir = join(root, ".git/desk-card-saves/pending-captures")
  const path = join(dir, fs.readdirSync(dir)[0])
  const original = readFileSync(path)
  const pid = spawnSync(process.execPath, ["-e", ""]).pid
  return { pid, release() {
    assert.deepEqual(readFileSync(path), original)
    const record = JSON.parse(original)
    record.card.pid = pid
    writeFileSync(path, JSON.stringify(record))
  } }
}

for (const create of [false, true]) test(`Crew checks the live writer before moving a clean index and keeps its intended text (create: ${create})`, async () => {
  const { root, env, recover, target, head } = await mixedSquash()
  const file = create ? other : mine
  const pending = pendingCard(root, file, "Not staged")
  if (create) write(root, file, "Not staged")
  const index = git(root, "ls-files", "-s")
  const bytes = readFileSync(join(root, file))
  const refused = await pushCli(root, env, { recover })
  assert.equal(refused.code, 1, refused.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "ls-files", "-s"), index)
  assert.deepEqual(readFileSync(join(root, file)), bytes)
  pending.release()
  write(root, ".git/index.lock", `Desk process ${pending.pid} is archiving in this checkout. Its prepared index is index.desk-${pending.pid}.\n`)
  const answer = await pushCli(root, env, { recover })
  assert.equal(answer.code, 0, answer.output)
  const ref = answer.output.match(/refs\/desk\/interrupted-cards\/[\da-f-]+/u)?.[0]
  assert.ok(ref, answer.output)
  assert.equal(git(root, "show", ref), "Not staged")
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  if (create) assert.equal(readFileSync(join(root, file), "utf8"), "Not staged")
})

test("Crew keeps a written but unstaged card through a refused move and restores the original index separately", async t => {
  const { root, env, head, target, recover, publication } = await mixedSquash()
  const pending = pendingCard(root, mine, "Not staged")
  write(root, mine, "Not staged")
  pending.release()
  const index = git(root, "rev-parse", "--path-format=absolute", "--git-path", "index")
  const before = git(root, "ls-files", "-s")
  const verify = () => {
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "ls-files", "-s"), before)
    assert.equal(readFileSync(join(root, mine), "utf8"), "Not staged")
  }
  for (const phase of ["locked", "index", "prepared", "installed"]) {
    let prepared = false, failed = false
    const spawnGit = (cmd, args, opts) => {
      const locked = fs.existsSync(join(root, ".git/index.lock"))
      if (locked && args.includes("write-tree")) prepared = true
      if (!failed && locked && (
        phase === "index" && args.includes("update-index") && args.includes("--index-info") ||
        phase === "locked" && args.includes("symbolic-ref") ||
        phase === "prepared" && prepared && args.includes("symbolic-ref") ||
        phase === "installed" && args.includes("symbolic-ref") && readFileSync(join(root, mine), "utf8") === "Newer decision"
      )) {
        failed = true
        if (phase === "installed") updateSyncStatus(root, env, { partial_delivery: true })
        else return { status: 1, stdout: "", stderr: "lost verification" }
      }
      return spawnSync(cmd, args, opts)
    }
    const result = await pushCli(root, env, { recover, spawnGit })
    assert.equal(result.code, 1, `${phase}: ${result.output}`)
    assert.ok(failed, phase)
    verify()
    if (phase === "installed") updateSyncStatus(root, env, { publication, partial_delivery: false })
  }
  const rename = fs.renameSync
  let attempted = false
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === index) {
      attempted = true
      throw new Error("cannot install the index")
    }
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    const answer = await pushCli(root, env, { recover })
    assert.ok(attempted, answer.output)
    assert.equal(answer.code, 1, answer.output)
    verify()
  } finally { fault.mock.restore(); syncBuiltinESMExports() }
  const result = await pushCli(root, env, { recover })
  assert.equal(result.code, 0, result.output)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

test("a failed index installation leaves an edit made after Crew installed the card", async t => {
  const { root, env, head, recover } = await mixedSquash()
  const pending = pendingCard(root, mine, "Interrupted")
  write(root, mine, "Interrupted")
  pending.release()
  const index = git(root, "rev-parse", "--path-format=absolute", "--git-path", "index")
  const staged = git(root, "ls-files", "-s")
  const rename = fs.renameSync
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== index) return rename(from, to)
    write(root, mine, "A later edit")
    throw new Error("index replacement refused")
  })
  syncBuiltinESMExports()
  try {
    const result = await pushCli(root, env, { recover })
    assert.equal(result.code, 1, result.output)
    const ref = result.output.match(/refs\/desk\/crew-recovery\/drafts-[0-9a-f]+/u)?.[0]
    assert.ok(ref, result.output)
    assert.equal(git(root, "show", `${ref}:${mine}`), "Interrupted")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "ls-files", "-s"), staged)
    assert.equal(readFileSync(join(root, mine), "utf8"), "A later edit")
  } finally { fault.mock.restore(); syncBuiltinESMExports() }
})

test("Crew rollback keeps an editor's replacement of an incoming link", { skip: process.platform === "win32" }, async t => {
  const { root, env, peer, head } = await mixedSquash()
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  fs.symlinkSync("notes", join(peer, "pointer"))
  git(peer, "add", "pointer")
  git(peer, "commit", "-qm", "Add link")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const recover = `${head}:${git(root, "rev-parse", "origin/main")}`
  await interruptCard(t, root, env, { track: "work", slug: "plan", note: "Interrupted" }, "red")
  const link = fs.symlinkSync
  const rename = fs.renameSync
  const top = fs.realpathSync(root)
  let edited = false
  t.mock.method(fs, "symlinkSync", (source, to) => {
    link(source, to)
    if (to !== join(top, "pointer")) return
    fs.unlinkSync(to)
    writeFileSync(to, "An editor's replacement")
    edited = true
  })
  t.mock.method(fs, "renameSync", (from, to) => {
    if (edited && to === join(top, ".git/index")) throw new Error("index replacement refused")
    return rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const result = await pushCli(root, env, { recover })
  assert.equal(result.code, 1, result.output)
  assert.ok(edited, result.output)
  assert.equal(readFileSync(join(root, "pointer"), "utf8"), "An editor's replacement")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("Crew recovery keeps the interrupted card in the named backup and moves only past that exact edit", { skip: process.platform === "win32" }, async t => {
  const { root, env, recover, head, target } = await mixedSquash()
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  await interruptCard(t, root, env, { track: "work", slug: "plan", note: "Interrupted note" }, "red")
  const written = readFileSync(join(root, mine))
  write(root, mine, "Later edit")
  const held = await pushCli(root, env, { recover })
  assert.equal(held.code, 1, held.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Later edit")
  write(root, mine, written)
  const result = await pushCli(root, env, { recover })
  assert.equal(result.code, 0, result.output)
  const ref = result.output.match(/refs\/desk\/crew-recovery\/drafts-[0-9a-f]+/u)?.[0]
  assert.ok(ref, result.output)
  assert.match(git(root, "show", `${ref}:${mine}`), /Interrupted note/u)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const overlap of [false, true]) test(`a late squash follows the published cards${overlap ? " and a later edit" : ""} without another push (#3229, #3274)`, async () => {
  const { root, env, merge, peer } = await crew()
  if (overlap) {
    save(peer, mine, "Updated elsewhere")
    git(peer, "push", "-q")
  }
  const head = git(root, "rev-parse", "HEAD")
  const receipt = { head, branch: `desk/publish/${head}`, base: "main", url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, {
    publication: { ...receipt, source_head: head, pending_checks: true },
    unmerged_saves: [{ ...receipt, local: true, since: "2026-12-01T00:00:00Z" }],
  })
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      assert.equal(args[1], "view")
      return { status: 0, stdout: JSON.stringify({ state: "MERGED", baseRefName: "main", headRefOid: head, mergeCommit: { oid: merge } }) }
    }
    assert.ok(!args.includes("push") && !args.includes("cherry-pick"))
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const cli = await pushCli(root, env)
  assert.equal(result.result, "ok")
  assert.equal(cli.code, 0, cli.output)
  assert.match(cli.output, /up to date/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(readFileSync(join(root, mine), "utf8"), overlap ? "Updated elsewhere" : "Reviewed")
})

test("a byte-identical published change stands in for a lost tool record (#3274)", async () => {
  const { root, env, peer, merge } = await crew({ drafts: ["Reviewed"], record: false })
  const head = git(root, "rev-parse", "HEAD")
  const target = save(peer, mine, "Next revision")
  git(peer, "push", "-q")
  updateSyncStatus(root, env, { publication: { head, source_head: head, merge, base: "main" } })
  const result = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(result.state, "synced", result.diagnostic)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Next revision")
})

for (const pending_checks of [false, true]) test(`legacy receipt cannot hide an unrecorded intermediate save (pending: ${pending_checks}) (#3274 review)`, async () => {
  const { root, env } = await crew({ drafts: ["Unpublished", "Final"], record: false })
  const head = git(root, "rev-parse", "HEAD")
  recordToolCommit(root, env, head)
  const publication = { source_head: head, head, base: "main", pending_checks }
  updateSyncStatus(root, env, { publication })
  const result = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(result.state, "unresolved")
  assert.match(result.diagnostic, /tool record.*identical/u)
  assert.doesNotMatch(result.diagnostic, /--recover-crew/u)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.deepEqual(readSyncStatus({ root, env }).publication, publication)
})

test("a truncated list of upstream changes cannot make a repeated change unique (#3274 review)", async () => {
  const { root, peer, env } = await crew({ drafts: ["Published"], record: false, updateShared: false })
  const head = git(root, "rev-parse", "HEAD")
  git(peer, "rm", "-q", "--", mine)
  git(peer, "commit", "-qm", "Remove")
  const merge = save(peer, mine, "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { publication: { source_head: head, head, base: "main", merge } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  // Stop once after the newest complete commit, then after all ids but
  // before the oldest commit's change.
  for (const fields of [3, 7]) {
    const spawnGit = (cmd, args, opts) => {
      const read = spawnSync(cmd, args, opts)
      if (args.includes("--raw") && args.includes("log") && args.at(-1).endsWith(`..${merge}`)) {
        read.stdout = read.stdout.split("\0").slice(0, fields).join("\0") + "\0"
      }
      return read
    }
    const held = catchUpBehind({ root, env, spawnGit })
    assert.equal(held.reason, "publication_unverified")
    assert.match(held.detail, /list|range/u)
    assert.equal(held.recovery, undefined)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a legacy graft cannot turn a local save into an ancestor of the fetched branch (#3274 review)", async () => {
  const { root, env } = await crew()
  const head = save(root, mine, "Only here")
  const target = git(root, "rev-parse", "origin/main")
  git(root, "config", "advice.graftFileDeprecated", "false")
  write(root, ".git/info/grafts", `${target} ${head}\n`)
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not publish") })
  assert.equal(sync.state, "unresolved")
  assert.match(sync.diagnostic, /graft/iu)
  fs.renameSync(join(root, ".git/info/grafts"), join(env.HOME, "saved-grafts"))
  updateSyncStatus(root, env, { ffReady: { head, target, original: true } })
  assert.equal((await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("stale ancestry") })).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Only here")
})

test("an unreadable graft path cannot authorize a checkout (#3274 review)", async t => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => args.includes("info/grafts") ? { status: 0, stdout: "unfinished" } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "publication_unverified")
  const lstat = fs.lstatSync
  const failure = t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === join(root, ".git/info/grafts")) throw new Error("Unreadable history")
    return lstat(file, options)
  })
  syncBuiltinESMExports()
  try { assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified") }
  finally { failure.mock.restore(); syncBuiltinESMExports() }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("session sync reports incomplete Git tip reads even when Git exits successfully (#3274 review)", async () => {
  const { root, env } = await crew({ drafts: ["Published"] })
  const head = git(root, "rev-parse", "HEAD")
  for (const [ref, reason, status] of [["refs/remotes/origin/main^{commit}", /fetched.*tip/iu, 0], ["HEAD", /local.*tip/iu, 0], ["HEAD", /local.*tip/iu, 128]]) {
    const spawnGit = (cmd, args, opts) => args.includes("rev-parse") && args.at(-1) === ref && !args.includes("--symbolic-full-name")
      ? { status, stdout: status ? `${head}\n` : "truncated", stderr: "" } : spawnSync(cmd, args, opts)
    let output = ""
    const stream = { write(text) { output += text } }
    const syncFn = options => syncWorkspace({ ...options, spawnGit, scheduleDelivery: () => assert.fail("do not publish") })
    const code = await runSessionSyncCli({ argv: ["--root", root], env, io: { stdout: stream, stderr: stream }, syncFn })
    assert.equal(code, 0, "a session hook must not block startup")
    assert.match(output, reason)
    assert.match(output, /no usable commit ID/u)
    assert.match(output, /Fix:.*git/iu)
    assert.equal(readSyncStatus({ root, env }).last_pull.state, "unresolved")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a lost record needs exact bytes even if a later squash matches the tip (#3274)", async () => {
  const { root, env, peer } = await crew({ drafts: ["One space"], record: false })
  const first = git(root, "rev-parse", "HEAD")
  const head = save(root, mine, "Published")
  recordToolCommit(root, env, head)
  git(peer, "switch", "-q", "-c", "other", "HEAD~2")
  save(peer, mine, "One  space")
  const merge = save(peer, mine, "Published")
  git(root, "fetch", "-q", peer, "other")
  git(root, "update-ref", "refs/remotes/origin/main", merge)
  assert.ok(git(root, "cherry", "origin/main").includes(`- ${first}`))
  updateSyncStatus(root, env, { publication: { head, source_head: head, merge, base: "main" } })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.deepEqual(held.recovery.commits, [first])
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("an unpublished edit and restoration cannot disappear behind a matching squash (#3274)", async () => {
  const { root, env } = await crew()
  recordToolCommit(root, env, save(root, mine, "Unpublished"))
  const head = save(root, mine, "Reviewed")
  recordToolCommit(root, env, head)
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a receipt for a rebased candidate covers the original tip only for explicit recovery of later edits (#3274)", async () => {
  const { root, env, peer, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const target = save(peer, mine, "Changed after publication")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { publication: { source_head: head, head: merge, merge, base: "main" } })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.deepEqual(held.recovery.files, [mine])
  assert.equal((await pushCli(root, env, { recover: held.recovery.token })).code, 0)
  assert.equal(git(root, "rev-parse", `refs/desk/crew-recovery/${head}`), head)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

for (const mode of ["automatic", "explicit"]) test(`${mode} catch-up resolves its merged publication block for the next worker (#3274 review)`, async () => {
  const { root, env, recover, merge, publication: mixed } = mode === "automatic" ? await crew() : await mixedSquash()
  const head = git(root, "rev-parse", "HEAD")
  const publication = mixed ?? { head, source_head: head, base: "main", merge }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", unpushed: 1, error: "Pending PR", publication })
  if (mode === "explicit") assert.equal((await pushCli(root, env, { recover })).code, 0)
  else assert.equal((await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not publish") })).state, "synced")
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const status = readSyncStatus({ root, env })
  assert.equal(status.blocked, false)
  assert.equal(status.unpushed, 0)
  assert.equal(status.error, null)
  assert.equal((await pushCli(root, env)).code, 0)
})

test("recovery explains whether Git is merging or a tracked file has local edits (#3274 review)", async () => {
  const { root, env, recover, head, target } = await mixedSquash()
  for (const [arg, detail] of [["MERGE_HEAD", /could not say.*in progress/iu], ["status", /git status.*tracked files.*Fix:.*git status --porcelain/iu]]) {
    const spawnGit = (cmd, args, opts) => args.includes(arg) ? { status: 1 } : spawnSync(cmd, args, opts)
    const failed = await pushCli(root, env, { recover, spawnGit })
    assert.equal(failed.code, 1)
    assert.match(failed.output, detail)
  }
  write(root, shared, "Keep my draft")
  const edits = await pushCli(root, env, { recover })
  assert.equal(edits.code, 1)
  assert.match(edits.output, /tracked.*edit|edit.*tracked/iu)
  assert.match(edits.output, /Fix:.*save|Fix:.*preserve/iu)
  write(root, ".git/MERGE_HEAD", `${target}\n`)
  const active = await pushCli(root, env, { recover })
  assert.equal(active.code, 1)
  assert.match(active.output, /merge is in progress.*Fix:.*finish/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Keep my draft")
})

test("the worker can catch up without clearing an unrelated blocked push (#3274 review)", async () => {
  const { root, env, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  updateSyncStatus(root, env, {
    blocked: true, reason: "auth_failed", unpushed: 1, error: "Other push",
    publication: { source_head: head, head, merge, base: "main" },
  })
  const result = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  assert.equal(result.reason, "auth_failed")
  assert.equal(readSyncStatus({ root, env }).unpushed, 1)
  assert.equal(readSyncStatus({ root, env }).error, "Other push")
})

test("sync explains the ambiguous merge and the local recovery keeps the old tip and names the uncertain work (#3274)", async () => {
  const { root, env, read, head, target, recover, ref } = await mixedSquash()
  const result = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(result.state, "unresolved")
  for (const diagnostic of [result.diagnostic, (await pushCli(root, env)).output]) {
    assert.match(diagnostic, /differ.*merge|merge.*differ/iu)
    assert.ok(diagnostic.includes(`--recover-crew ${recover}`), diagnostic)
    assert.doesNotMatch(diagnostic, /old decision|_shared\/results|desks\/red/u)
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const search = () => read("desk_search", { query: "Cobalt", desks: ["team"] })
  assert.ok((await search()).desk_freshness[0].behind > 0)
  const { code, output } = await pushCli(root, env, { recover })
  assert.equal(code, 0, output)
  assert.ok(output.includes(ref) && output.includes(shared) && output.includes(head), output)
  assert.doesNotMatch(output, /old decision|desks\/red/u)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  const page = await search()
  assert.equal(page.desk_freshness[0].behind, 0)
  assert.match(page.results[0].snippet, /decision from another machine/u)
})

test("a failed backup or interrupted update leaves the old Crew checkout usable for a retry (#3274)", async () => {
  const { root, env, head, target, recover, ref } = await mixedSquash()
  const original = git(root, "write-tree")
  const check = () => {
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "write-tree"), original)
    assert.equal(git(root, "status", "--porcelain"), "")
  }
  const refuse = match => (cmd, args, opts) => {
    assert.equal(cmd, "git")
    assert.ok(!["push", "fetch", "cherry-pick"].some(arg => args.includes(arg)))
    return args.includes("update-ref") && args.includes(match) ? { status: 1 } : spawnSync(cmd, args, opts)
  }
  const blocked = await pushCli(root, env, { recover, spawnGit: refuse(ref) })
  assert.equal(blocked.code, 1)
  assert.match(blocked.output, /backup at refs\/desk.*old Crew tip.*Fix:.*git for-each-ref/u)
  assert.equal(git(root, "for-each-ref", ref), "")
  check()
  write(root, ".git/HEAD.lock", "Busy")
  const interrupted = await pushCli(root, env, { recover })
  assert.equal(interrupted.code, 1)
  assert.ok(interrupted.output.includes(ref))
  fs.renameSync(join(root, ".git/HEAD.lock"), join(env.HOME, "released"))
  check()
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal((await pushCli(root, env, { recover })).code, 0)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(git(root, "rev-parse", ref), head)
})

for (const change of ["publication record", "tracked file"]) test(`recovery stops when a ${change} changes after index installation (#3274)`, async () => {
  const { root, env, head, target, recover, ref } = await mixedSquash()
  const incoming = git(root, "rev-parse", `${target}:${shared}`)
  let intervened = false
  const spawnGit = (cmd, args, opts) => {
    // Intervene at the branch check only once the live index holds the incoming card.
    if (!intervened && args.includes("symbolic-ref") && args.at(-1) === "HEAD" && git(root, "rev-parse", `:${shared}`) === incoming) {
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      intervened = true
      if (change === "publication record") updateSyncStatus(root, env, { partial_delivery: true })
      else write(root, shared, "Another writer's draft")
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await pushCli(root, env, { recover, spawnGit })
  assert.equal(result.code, 1, result.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", ref), head)
  if (change === "publication record") {
    assert.equal(readSyncStatus({ root, env }).partial_delivery, true)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: old decision")
  } else {
    assert.equal(readFileSync(join(root, shared), "utf8"), "Another writer's draft")
  }
})

test("recovery refuses stale tips, incomplete publication, the wrong branch, unreadable evidence and active Git operations (#3274)", async () => {
  const { root, env, head, target, recover, ref, publication, onto } = await mixedSquash()
  const stop = async (match, options = {}) => {
    const { code, output } = await pushCli(root, env, { recover, ...options })
    assert.equal(code, 1, output)
    assert.match(output, match)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "for-each-ref", ref), "")
  }
  await stop(/changed/u, { recover: `${head}:${onto}` })
  await stop(/only one/u, { extra: ["--recover-publication", head] })
  for (const patch of [{ base: "other" }, { merge: onto }, { merge: head }, { source_head: target }, { pending_checks: true }, { head: git(root, "rev-parse", "HEAD^") }]) {
    updateSyncStatus(root, env, { publication: { ...publication, ...patch } })
    await stop(/branch|merge|receipt|[Pp]ending checks/u)
  }
  for (const [field, held] of [["pending_isolations", [{}]], ["unmerged_saves", [{}]], ["quarantine", {}], ["partial_delivery", true]]) {
    updateSyncStatus(root, env, { publication, [field]: held })
    await stop(/partial|pending/u)
    updateSyncStatus(root, env, { [field]: null })
  }
  for (const stdout of ["short", `${head}\0:bad\0file\0`, `${head}\0`, `${head}\0${head}\0`]) {
    const spawnGit = (cmd, args, opts) => args.includes("--raw") && args.includes("log") ? { status: 0, stdout } : spawnSync(cmd, args, opts)
    await stop(/list.*changes/u, { spawnGit })
  }
  const unreadable = (cmd, args, opts) => args.includes("diff-tree") ? { status: 1 } : spawnSync(cmd, args, opts)
  await stop(/compare/u, { spawnGit: unreadable })
  updateSyncStatus(root, env, { publication: null })
  await stop(/differ|qualify/u)
  updateSyncStatus(root, env, { publication: { ...publication, pending_checks: true, merge: null } })
  await stop(/pending publication/u)
  updateSyncStatus(root, env, { publication })
  write(root, ".git/MERGE_HEAD", `${target}\n`)
  await stop(/Git operation/u)
  writeFileSync(syncStatusPath({ root, env }), "{")
  await stop(/could not read.*record/u)
})

test("a newer block after recovery survives, and this flag cannot fast-forward a different pair (#3274)", async () => {
  const { root, env, peer, target, recover } = await mixedSquash()
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("symbolic-ref") && git(root, "rev-parse", "HEAD") === target) updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: 3 })
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 0)
  assert.equal(readSyncStatus({ root, env }).reason, "auth_failed")
  assert.equal(deskPushNote({ root, env, hasPendingLocal: true, note: "queued" }).desk_push_blocked, "auth_failed")
  const next = save(peer, mine, "New work")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal((await pushCli(root, env, { recover: `${target}:${next}` })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

test("an explicit catch-up preserves tracked edits and a competing publication record (#3274)", async () => {
  const { root, env, head, target, recover, ref } = await mixedSquash()
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes(ref)) updateSyncStatus(root, env, { partial_delivery: true })
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 1)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(readSyncStatus({ root, env }).partial_delivery, true)
  updateSyncStatus(root, env, { partial_delivery: false })
  write(root, shared, "Staged")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  git(root, "add", "--", shared)
  write(root, shared, "Working draft")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
  assert.equal(git(root, "show", `:${shared}`), "Staged")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Working draft")
})

test("a tracked edit made while saving the old tip stops recovery before branch movement (#3274)", async () => {
  const { root, env, head, recover, ref } = await mixedSquash()
  const roster = "_meta/desks.md"
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes(ref)) write(root, roster, "Work in progress")
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, roster), "utf8"), "Work in progress")
})

test("an ignored collision blocks the recovery and an unrelated draft survives retry (#3274)", async () => {
  const { root, peer, env, head, recover, ref } = await mixedSquash()
  const target = save(peer, "incoming", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  write(root, ".git/info/exclude", "/incoming\n")
  write(root, "incoming", "Draft")
  const retry = () => pushCli(root, env, { recover: `${head}:${target}` })
  const blocked = await retry()
  assert.equal(blocked.code, 1)
  assert.match(blocked.output, /local changes/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  fs.renameSync(join(root, "incoming"), join(root, "unrelated"))
  assert.equal((await retry()).code, 0)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(readFileSync(join(root, "unrelated"), "utf8"), "Draft")
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "Published")
})

test("a repeated upstream patch or a missing draft in a squash is not a unique publication witness (#3274)", async () => {
  for (const repeated of [false, true]) {
    const { root, env, peer, merge } = await crew({ drafts: repeated ? ["Reviewed"] : ["Unpublished", "Reviewed"], record: false })
    const head = git(root, "rev-parse", "HEAD")
    let tip = merge
    if (repeated) {
      git(peer, "rm", "-q", "--", mine)
      git(peer, "commit", "-qm", "Remove")
      tip = save(peer, mine, "Reviewed")
      git(peer, "push", "-q")
      git(root, "fetch", "-q")
    }
    updateSyncStatus(root, env, { publication: { head, source_head: head, merge: tip, base: "main" } })
    const cli = await pushCli(root, env)
    assert.equal(cli.code, 1)
    assert.match(cli.output, /tool record.*identical.*--recover-crew/u)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a long-lived Crew can keep its 2,194 saves and review just the files that differ at the merge (#3274)", async () => {
  const { root, env, peer } = await crew({ drafts: ["Reviewed"] })
  const file = i => `_shared/card-${i % 34}.md`
  const addHistory = (repo, count) => {
    const rows = []
    for (let i = 1; i <= count; i++) {
      rows.push("commit refs/heads/history", `committer Test <test@example.invalid> ${1700000000 + i} +0000`, "data 4", "Save")
      if (i === 1) rows.push(`from ${git(repo, "rev-parse", "HEAD")}`)
      rows.push(`M 100644 inline ${file(i)}`, `data ${String(i).length}`, `${i}`, "")
    }
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: rows.join("\n") + "\n", timeout: 30000 })
    git(repo, "merge", "-q", "--ff-only", "history")
  }
  addHistory(root, 2193)
  addHistory(peer, 67)
  const head = git(root, "rev-parse", "HEAD")
  const delivered = git(root, "rev-list", "-2126", "HEAD").split("\n")
  for (let i = 0; i < 34; i++) write(peer, file(i), i < 10 ? "Teammate" : readFileSync(join(root, file(i))))
  git(peer, "commit", "-qam", "Publish remaining saves together")
  const merge = git(peer, "rev-parse", "HEAD")
  const target = save(peer, file(0), "Newest")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { delivered, publication: { head, source_head: head, base: "main", merge } })
  let calls = 0
  const spawnGit = (cmd, args, opts) => {
    assert.ok(++calls < 80, "history must be read in batches")
    return spawnSync(cmd, args, opts)
  }
  const held = catchUpBehind({ root, env, delivered, spawnGit })
  assert.equal(held.reason, "publication_unverified")
  assert.deepEqual(held.recovery.files.sort(), Array.from({ length: 10 }, (_, i) => file(i)).sort())
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const cli = await pushCli(root, env, { recover: held.recovery.token })
  assert.equal(cli.code, 0)
  assert.equal(git(root, "rev-parse", `refs/desk/crew-recovery/${head}`), head)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(readFileSync(join(root, file(0)), "utf8"), "Newest")
})
