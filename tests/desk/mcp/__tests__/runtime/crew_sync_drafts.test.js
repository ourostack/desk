import assert from "node:assert/strict"
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process"
import { EventEmitter, once } from "node:events"
import fs, { readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { mine, shared, pushCli, git, write, save, crew, mixedSquash, publishedCrew } from "./_crew_sync_fixtures.js"
import { catchUpBehind, runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { preserveCrewDrafts } from "../../../../../plugins/desk/mcp/src/runtime/crew-drafts.js"
import { readSyncStatus, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
function draftRef(result) {
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /writer.*reserve.*first saved this exact edit at \d{4}-\d\d-\d\dT/iu)
  const ref = result.output.match(/refs\/desk\/crew-recovery\/drafts-[0-9a-f]+/u)?.[0]
  assert.ok(ref, result.output)
  return ref
}

test("explicit Crew recovery copies both draft layers but cannot displace an unknown writer (#3826)", async () => {
  const notes = "_shared/notes.md"
  const { root, env, head, recover } = await mixedSquash([notes])
  write(root, "scratch", "Never tracked")
  write(root, shared, "Staged only")
  write(root, mine, "Staged card")
  git(root, "add", "--", shared, mine)
  write(root, mine, "Later card")
  write(root, notes, "Working only")
  assert.notEqual(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-recovery"), "")
  const result = await pushCli(root, env, { recover })
  const drafts = draftRef(result)
  for (const file of [mine, shared, notes]) assert.ok(result.output.includes(file), result.output)
  assert.ok(result.output.includes(`git diff ${drafts}~2 ${drafts}~1`))
  assert.ok(result.output.includes(`git diff ${drafts}~1 ${drafts}`))
  assert.equal(git(root, "rev-parse", `${drafts}~2`), head)
  assert.equal(git(root, "show", `${drafts}~1:${mine}`), "Staged card")
  assert.equal(git(root, "show", `${drafts}:${mine}`), "Later card")
  assert.equal(git(root, "show", `${drafts}~1:${shared}`), "Staged only")
  assert.equal(git(root, "show", `${drafts}:${notes}`), "Working only")
  assert.equal(git(root, "diff", "--name-only", `${drafts}~2`, `${drafts}~1`), `${shared}\n${mine}`)
  assert.equal(git(root, "diff", "--name-only", `${drafts}~1`, drafts), `${notes}\n${mine}`)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${mine}`), "Staged card")
  assert.equal(readFileSync(join(root, mine), "utf8"), "Later card")
  assert.equal(readFileSync(join(root, "scratch"), "utf8"), "Never tracked")
})

for (const staged of [true, false]) test(`a ${staged ? "staged" : "working"} draft survives on its own (#3826)`, async () => {
  const { root, env, recover, head } = await mixedSquash()
  write(root, mine, staged ? "Left staged" : "Left unstaged")
  if (staged) git(root, "add", "--", mine)
  const ref = draftRef(await pushCli(root, env, { recover }))
  assert.equal(git(root, "diff", "--name-only", `${ref}~2`, `${ref}~1`), staged ? mine : "")
  assert.equal(git(root, "diff", "--name-only", `${ref}~1`, ref), staged ? "" : mine)
  assert.equal(git(root, "show", `${ref}:${mine}`), staged ? "Left staged" : "Left unstaged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("an author who closed the file but is still working stops Crew recovery, without a guessed edit age (#3826)", async t => {
  const { root, env, recover, head } = await mixedSquash()
  const file = join(root, mine)
  const script = `const fs = require("node:fs"), file = process.argv[1]
    const save = text => { fs.writeFileSync(file, text); fs.utimesSync(file, 1e9, 1e9); process.send("saved") }
    process.on("message", save)
    save("Still working")`
  const author = spawn(process.execPath, ["-e", script, file], { cwd: env.HOME, stdio: ["ignore", "inherit", "inherit", "ipc"] })
  t.after(async () => {
    const closed = once(author, "close")
    author.kill()
    await closed
  })
  await once(author, "message")
  const started = Math.floor(Date.now() / 1000) * 1000
  // Recovery's Git calls inherit the process environment.
  const inherited = process.env.GIT_COMMITTER_DATE
  process.env.GIT_COMMITTER_DATE = "2001-01-01T00:00:00Z"
  const held = await pushCli(root, env, { recover }).finally(() => {
    if (inherited === undefined) delete process.env.GIT_COMMITTER_DATE
    else process.env.GIT_COMMITTER_DATE = inherited
  })
  const ref = draftRef(held)
  assert.ok(held.output.includes(`${JSON.stringify(mine)} (unstaged; unverified file time 2001-09-09T01:46:40.000Z;`), held.output)
  assert.doesNotMatch(held.output, /(?:modified|unchanged) since/u)
  const seen = Date.parse(held.output.match(/exact edit at (\S+Z)/u)[1])
  assert.ok(seen >= started && seen <= Date.now(), held.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  author.send("Saved after the check")
  await once(author, "message")
  assert.equal(readFileSync(file, "utf8"), "Saved after the check")
  assert.equal(git(root, "show", `${ref}:${mine}`), "Still working")
  assert.notEqual(draftRef(await pushCli(root, env, { recover })), ref)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a retry reports when Desk first saved the same Crew edits, whatever the index and file times say (#3826)", async () => {
  const { root, env, recover } = await mixedSquash()
  write(root, mine, "Staged")
  git(root, "add", "--", mine)
  write(root, mine, "Working")
  const ref = draftRef(await pushCli(root, env, { recover }))
  // Stand in for a copy Desk made earlier: the same trees and parent with an older date.
  const earlier = execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", `${ref}^{tree}`, "-p", `${ref}~1`, "-m", "Earlier"],
    { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "2020-02-03T04:05:06Z" } }).trim()
  git(root, "update-ref", ref, earlier)
  const now = new Date(Math.floor(Date.now() / 1000) * 1000)
  fs.utimesSync(join(root, mine), now, now)
  fs.utimesSync(join(root, ".git/index"), now, now)
  const retry = await pushCli(root, env, { recover })
  assert.equal(draftRef(retry), ref)
  assert.ok(retry.output.includes(`${JSON.stringify(mine)} (staged and unstaged; unverified file time ${now.toISOString()}; Desk first saved this exact edit at 2020-02-03T04:05:06.000Z)`), retry.output)
  // Someone else's edit starts a new backup, but this edit is no newer for it.
  write(root, shared, "Another author")
  const both = await pushCli(root, env, { recover })
  assert.notEqual(draftRef(both), ref)
  const saved = [...both.output.matchAll(/"([^"]+)" \([^)]*first saved this exact edit at (\S+Z)\)/gu)].map(([, file, at]) => [file, at.startsWith("2020-")])
  assert.deepEqual(Object.fromEntries(saved), { [mine]: true, [shared]: false })
  write(root, mine, "Working again")
  const changed = await pushCli(root, env, { recover })
  draftRef(changed)
  assert.doesNotMatch(changed.output, /at 2020-/u)
})

test("Desk gives no first-saved time it cannot establish, and still names the verified backup (#3826)", async () => {
  const { root } = await mixedSquash()
  git(root, "config", "core.autocrlf", "false")
  save(root, mine, "Same bytes\r\n")
  const head = git(root, "rev-parse", "HEAD")
  write(root, ".git/info/attributes", `${mine} text eol=crlf\n`)
  write(root, mine, "Same bytes\r\n")
  write(root, shared, "Working")
  const preserve = () => preserveCrewDrafts({ top: root, head, git: runner(spawnSync, root), current: () => true,
    status: git(root, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=no") })
  const times = ({ detail }) => Object.fromEntries([...detail.matchAll(/"([^"]+)" \([^)]*; Desk ([^)]+)\)/gu)].map(([, file, text]) => [file, text.replace(/ at .*/u, "")]))
  const unknown = "cannot tell when it first saved this edit"
  const first = preserve()
  assert.deepEqual(times(first), { [shared]: "first saved this exact edit", [mine]: unknown })
  write(root, `.git/refs/desk/crew-recovery/drafts-${"0".repeat(64)}`, `${"1".repeat(40)}\n`)
  const damaged = preserve()
  assert.equal(damaged.drafts?.ref, first.drafts.ref, damaged.detail)
  assert.deepEqual(times(damaged), { [shared]: unknown, [mine]: unknown })
})

test("a staged-only status cannot hide working bytes normalized by a clean filter (#3826)", async () => {
  const { root, env, recover, head } = await mixedSquash()
  write(root, ".git/info/attributes", `${mine} text eol=lf\n`)
  write(root, mine, "One\r\nTwo\r\n")
  git(root, "add", "--", mine)
  assert.equal(git(root, "status", "--porcelain"), `M  ${mine}`)
  const ref = draftRef(await pushCli(root, env, { recover }))
  const bytes = rev => execFileSync("git", ["-C", root, "cat-file", "blob", `${rev}:${mine}`])
  assert.deepEqual(bytes(`${ref}~1`), Buffer.from("One\nTwo\n"))
  assert.deepEqual(bytes(ref), Buffer.from("One\r\nTwo\r\n"))
  assert.deepEqual(bytes(ref), readFileSync(join(root, mine)))
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("retries reuse only a verified copy of the same Crew draft layers (#3826)", async () => {
  const { root, env, head, recover } = await mixedSquash()
  write(root, mine, "Staged")
  git(root, "add", "--", mine)
  write(root, mine, "Working")
  const retry = async () => draftRef(await pushCli(root, env, { recover }))
  const first = await retry()
  const original = git(root, "rev-parse", first)
  assert.equal(await retry(), first)
  write(root, mine, "Later")
  const next = await retry()
  assert.notEqual(next, first)
  assert.equal(git(root, "rev-parse", first), original)
  assert.equal(git(root, "show", `${first}:${mine}`), "Working")
  assert.equal(git(root, "show", `${next}:${mine}`), "Later")
  git(root, "update-ref", next, head)
  const conflict = await pushCli(root, env, { recover })
  assert.equal(conflict.code, 1)
  assert.match(conflict.output, /could not verify the tracked edits/u)
  assert.equal(git(root, "rev-parse", next), head)
  assert.equal(git(root, "rev-parse", first), original)
})

test("a staged deletion never adopts the untracked replacement as a Crew draft (#3826)", async () => {
  const { root, env, recover, head } = await mixedSquash()
  git(root, "rm", "-q", "--", mine)
  write(root, mine, "Private replacement")
  const result = await pushCli(root, env, { recover })
  const ref = draftRef(result)
  assert.match(result.output, /untracked replacement.*not included.*checkout/iu)
  for (const revision of [ref, `${ref}~1`]) assert.equal(git(root, "ls-tree", revision, "--", mine), "")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Private replacement")
})

test("files marked with git add -N are copied as working drafts, even over a staged deletion (#4025)", async () => {
  const notes = "_shared/notes.md"
  const { root, env, recover, head } = await mixedSquash([notes])
  git(root, "rm", "-q", "--", mine, notes)
  write(root, mine, "Written again")
  write(root, notes, "Marked, then gone")
  write(root, "new.md", "Never committed")
  git(root, "add", "-N", "--", mine, notes, "new.md")
  fs.unlinkSync(join(root, notes))
  const before = git(root, "status", "--porcelain", "--no-renames", "-uno")
  assert.equal(before, `DD ${notes}\nDA ${mine}\n A new.md`)
  const result = await pushCli(root, env, { recover })
  const ref = draftRef(result)
  for (const file of [mine, notes, "new.md"]) assert.ok(result.output.includes(file), result.output)
  assert.doesNotMatch(result.output, /not included in the backup/u)
  assert.equal(git(root, "ls-tree", `${ref}~1`, "--", mine, notes, "new.md"), "")
  assert.equal(git(root, "ls-tree", ref, "--", notes), "")
  assert.equal(git(root, "show", `${ref}:${mine}`), "Written again")
  assert.equal(git(root, "show", `${ref}:new.md`), "Never committed")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain", "--no-renames", "-uno"), before)
})

test("Crew draft readback preserves links, executable mode and missing working paths in a SHA-256 repository (#3826)", async t => {
  if (process.platform === "win32") return t.skip("symlinks and executable permissions require POSIX")
  const root = await mkTempRoot("crew-draft-modes-")
  git(root, "init", "-q", "--object-format=sha256")
  write(root, "folder/missing", "Nested")
  write(root, "missing", "Original")
  write(root, "script", "Before")
  git(root, "add", ".")
  git(root, "commit", "-qm", "Seed")
  const head = git(root, "rev-parse", "HEAD")
  write(root, "missing", "Staged")
  fs.symlinkSync("script", join(root, "pointer"))
  git(root, "add", "--", "missing", "pointer")
  fs.renameSync(join(root, "folder"), join(root, "elsewhere"))
  fs.renameSync(join(root, "missing"), join(root, "elsewhere/kept"))
  fs.chmodSync(join(root, "script"), 0o755)
  write(root, "script", "Working")
  const status = git(root, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=no")
  const { drafts } = preserveCrewDrafts({ top: root, head, git: runner(spawnSync, root), status, current: () => true })
  assert.equal(git(root, "show", `${drafts.ref}~1:missing`), "Staged")
  assert.equal(git(root, "ls-tree", drafts.ref, "--", "missing", "folder", "elsewhere"), "")
  assert.match(git(root, "ls-tree", drafts.ref, "--", "script"), /^100755 /u)
  assert.match(git(root, "ls-tree", drafts.ref, "--", "pointer"), /^120000 /u)
  assert.equal(git(root, "show", `${drafts.ref}:pointer`), "script")
  assert.equal(git(root, "show", `${drafts.ref}:script`), "Working")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("invalid Crew reports and paths through non-directories never qualify for backup (#3826)", async () => {
  const { root, head } = await mixedSquash()
  const run = runner(spawnSync, root)
  for (const [status, named] of [[` M ${mine}`, "the Git index or status report"], [" M ../outside\0", '"../outside" (Git status " M"'],
    [`UU ${mine}\0`, `${JSON.stringify(mine)} (Git status "UU"`], [` M ${mine}/child\0`, "child"], [" M desks/red\0", "desks/red"]]) {
    const held = preserveCrewDrafts({ top: root, head, git: run, status, current: () => true })
    assert.match(held.detail, /could not verify the tracked edits/u)
    assert.ok(held.detail.includes(named), held.detail)
    assert.equal(held.drafts, undefined)
  }
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-recovery"), "")
})

test("a Crew snapshot cannot be reported as saved on stale inputs or incomplete Git evidence (#3826)", async () => {
  const { root, head } = await mixedSquash()
  write(root, mine, "Staged")
  git(root, "add", "--", mine)
  fs.renameSync(join(root, mine), join(root, "outside"))
  const status = git(root, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=no")
  const run = runner(spawnSync, root)
  for (const [command, stdout] of [["write-tree", "truncated"], ["current", ""], ["diff-tree", ""],
    ["ls-tree", "unexpected file"], ["cat-file", Buffer.from("Wrong staged bytes")]]) {
    let reached = false
    const gitRead = (args, ...rest) => {
      if (!args.includes(command)) return run(args, ...rest)
      reached = true
      return { status: 0, stdout }
    }
    const held = preserveCrewDrafts({ top: root, head, git: gitRead, status, current() {
      if (command !== "current") return true
      reached = true
      return false
    } })
    assert.ok(reached, command)
    assert.equal(held.drafts, undefined)
    assert.match(held.detail, /could not verify the tracked edits/u)
    assert.equal(git(root, "show", `:${mine}`), "Staged")
    assert.equal(readFileSync(join(root, "outside"), "utf8"), "Staged")
  }
})

test("clean recovery refuses to displace working bytes that Git status hides completely (#3826)", async () => {
  const { root, env, local } = await publishedCrew()
  updateSyncStatus(root, env, { publication: null })
  write(root, ".git/info/attributes", `${mine} text eol=lf\n`)
  const head = local(mine, "Local\n")
  const recover = catchUpBehind({ root, env, inspectOnly: true }).recovery.token
  write(root, mine, "Local\r\n")
  git(root, "add", "--", mine)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Local\r\n")
})

for (const step of ["save", "read", "race"]) {
  test(`Crew recovery keeps both versions when interrupted at ${step} (#3826)`, async () => {
    const { root, env, head, recover } = await mixedSquash()
    write(root, mine, "Staged")
    git(root, "add", "--", mine)
    write(root, mine, "Working")
    let reached = false
    const spawnGit = (cmd, args, opts) => {
      assert.equal(cmd, "git")
      assert.ok(!args.some(arg => ["stash", "reset", "push", "fetch"].includes(arg)))
      if (step === "save" && args.includes("update-ref") && args.some(arg => arg.startsWith("refs/desk/crew-recovery/drafts-"))) {
        reached = true
        return { status: 1 }
      }
      const result = spawnSync(cmd, args, opts)
      if (args.includes("cat-file") && args.includes("blob") && !args.at(-1).includes("~1")) {
        if (step === "read") {
          reached = true
          return { ...result, stdout: Buffer.from("Wrong bytes") }
        }
        if (step === "race") {
          reached = true
          write(root, mine, "Another writer")
        }
      }
      return result
    }
    const result = await pushCli(root, env, { recover, spawnGit })
    assert.equal(result.code, 1, result.output)
    assert.match(result.output, /could not verify the tracked edits/u)
    assert.ok(reached, `${step}: ${result.output}`)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "show", `:${mine}`), "Staged")
    assert.equal(readFileSync(join(root, mine), "utf8"), step === "race" ? "Another writer" : "Working")
    assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
    draftRef(await pushCli(root, env, { recover }))
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  })
}

test("a different branch at the same commit cannot receive a prepared recovery (#3826)", async () => {
  const { root, env, head, recover, ref } = await mixedSquash()
  git(root, "branch", "other", head)
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes(ref)) git(root, "symbolic-ref", "HEAD", "refs/heads/other")
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 1)
  assert.equal(git(root, "symbolic-ref", "HEAD"), "refs/heads/other")
  for (const branch of ["main", "other"]) assert.equal(git(root, "rev-parse", branch), head)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("Crew recovery refuses hidden edits and publication changes before creating the old-tip ref (#3826)", async () => {
  const { root, env, recover, head } = await mixedSquash()
  git(root, "update-index", "--assume-unchanged", "--", mine)
  const hidden = await pushCli(root, env, { recover })
  assert.equal(hidden.code, 1)
  assert.match(hidden.output, /index flags.*hide edits/u)
  git(root, "update-index", "--no-assume-unchanged", "--", mine)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("ls-files") && args.includes("-v")) updateSyncStatus(root, env, { partial_delivery: true })
    return spawnSync(cmd, args, opts)
  }
  const moved = await pushCli(root, env, { recover, spawnGit })
  assert.equal(moved.code, 1)
  assert.match(moved.output, /publication record changed/u)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-recovery"), "")
})

test("a broken Git transaction or a failed branch check never starts a Crew checkout (#3826)", async t => {
  const { root, env, head, recover } = await mixedSquash()
  const failed = await pushCli(root, env, { recover, spawnGit(cmd, args, opts) {
    if (args.includes("--no-recurse")) throw new Error("Branch query interrupted")
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(failed.code, 1)
  for (const source of ["child", "stdin", "stdout"]) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const stub = t.mock.method(childProcess, "spawn", () => {
      queueMicrotask(() => {
        const stream = source === "child" ? child : child[source]
        stream.emit("error", new Error("Lost Git transaction"))
        child.stdout.end("start: ok\nprepare: ok\n")
        child.emit("close", 1)
      })
      return child
    })
    syncBuiltinESMExports()
    try {
      const result = await pushCli(root, env, { recover })
      assert.equal(result.code, 1, source)
      assert.equal(stub.mock.callCount(), 1)
    } finally {
      stub.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
  }
})

for (const late of [false, true]) test(`Crew recovery protects a working edit ${late ? "after the ref commit" : "during private preparation"} (#3826)`, async () => {
  const { root, env, head, target, recover } = await mixedSquash()
  let intervened = false
  const spawnGit = (cmd, args, opts) => {
    const response = spawnSync(cmd, args, opts)
    if (!intervened && (late ? args.includes("symbolic-ref") && git(root, "rev-parse", "HEAD") === target
      : args.includes("checkout-index") && args.some(arg => /^--prefix=.*[\\/]files\/$/u.test(arg)))) {
      intervened = true
      write(root, shared, "Late draft")
    }
    return response
  }
  const result = await pushCli(root, env, { recover, spawnGit })
  assert.ok(intervened)
  assert.equal(result.code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), late ? target : head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Late draft")
  assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
})

test("a competing publication block at the final status write survives Crew recovery (#3826)", async t => {
  const { root, env, target, recover } = await mixedSquash()
  const file = syncStatusPath({ root, env })
  let changed = false
  const read = fs.readFileSync
  const stub = t.mock.method(fs, "readFileSync", (name, ...args) => {
    const bytes = read(name, ...args)
    if (!changed && name === file && git(root, "rev-parse", "HEAD") === target) {
      changed = true
      updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: 2 })
    }
    return bytes
  })
  syncBuiltinESMExports()
  try {
    const result = await pushCli(root, env, { recover })
    assert.equal(result.code, 0, result.output)
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
  assert.ok(changed)
  assert.equal(readSyncStatus({ root, env }).reason, "auth_failed")
  assert.equal(readSyncStatus({ root, env }).unpushed, 2)
})

test("HEAD and the index stay reserved between installing the incoming card and committing the Crew move (#3826)", async () => {
  const { root, env, head, target, recover } = await mixedSquash()
  const incoming = git(root, "rev-parse", `${target}:${shared}`)
  git(root, "branch", "other", head)
  const refusals = []
  const spawnGit = (cmd, args, opts) => {
    if (!refusals.length && args.includes("symbolic-ref") && git(root, "rev-parse", `:${shared}`) === incoming) {
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      for (const command of [["symbolic-ref", "HEAD", "refs/heads/other"], ["add", "--", shared]]) {
        const answer = spawnSync("git", ["-C", root, ...command], { encoding: "utf8" })
        assert.notEqual(answer.status, 0)
        refusals.push(answer.stderr)
      }
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await pushCli(root, env, { recover, spawnGit })
  assert.equal(result.code, 0, result.output)
  assert.match(refusals[0], /HEAD\.lock/u)
  assert.match(refusals[1], /index\.lock/u)
  assert.equal(git(root, "symbolic-ref", "HEAD"), "refs/heads/main")
  assert.equal(git(root, "rev-parse", "main"), target)
  assert.equal(git(root, "rev-parse", "other"), head)
  assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
})

test("an absent Crew record becoming malformed after index installation stops recovery (#3826)", async () => {
  const { root, env } = await crew()
  const head = save(root, shared, "Only here")
  const file = syncStatusPath({ root, env })
  assert.equal(fs.existsSync(file), false)
  const recover = catchUpBehind({ root, env, inspectOnly: true }).recovery.token
  assert.match(recover, /:unverified$/u)
  const incoming = git(root, "rev-parse", `origin/main:${shared}`)
  let intervened = false
  const spawnGit = (cmd, args, opts) => {
    if (!intervened && args.includes("symbolic-ref") && git(root, "rev-parse", `:${shared}`) === incoming) {
      intervened = true
      fs.mkdirSync(join(file, ".."), { recursive: true })
      writeFileSync(file, "{", { flag: "wx" })
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await pushCli(root, env, { recover, spawnGit })
  assert.ok(intervened)
  assert.equal(result.code, 1, result.output)
  assert.equal(readFileSync(file, "utf8"), "{")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Only here")
})
