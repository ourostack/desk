import assert from "node:assert/strict"
import childProcess, { execFileSync, spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import fs, { readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { mine, shared, other, statusOf, pushCli, git, write, save, crew, publishedCrew } from "./_crew_sync_fixtures.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { catchUpBehind, runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { preserveCrewDrafts } from "../../../../../plugins/desk/mcp/src/runtime/crew-drafts.js"
import { fetchAhead, runSessionSyncCli, syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushNote, readSyncStatus, runPushWorker, runSyncPushCli, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { publishedChangesMatch, publishPullRequest } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import { settleSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { readGitTimestampContextAsync } from "../../../../../plugins/desk/mcp/src/desk/freshness.js"

test("a default recall and search warn about the old Crew result, even with no hits or a whole-file read (#3229)", async () => {
  const { root, env, read } = await crew()
  const history = await readGitTimestampContextAsync(root, [shared], { person: "red" })
  assert.deepEqual([...history.commitTimes.keys()].sort(), ["_meta/desks.md", shared, mine])
  const current = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { query: "Cobalt", desks: "current" } })
  assert.deepEqual(JSON.parse(current.content[0].text).desk_freshness, [{ desk: "team", behind: 2 }])
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }], ["desk_search", { newest: true }], ["desk_search", { path: shared }], ["desk_search", { query: "absent" }]]) {
    const page = await read(name, input)
    if (input.query !== "absent") assert.match(JSON.stringify(page), /Cobalt: waiting/u)
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 2)
    assert.match(page.note, /team.*2 commits behind.*fetch/u)
  }
  const outsider = await read("desk_search", { query: "Cobalt" }, "outsider")
  assert.ok(!outsider.desk_freshness?.some(item => item.desk === "team"))
  assert.equal(outsider.results.length, 0)
  write(root, ".git/refs/remotes/origin/main", `${"f".repeat(40)}\n`)
  const failed = await read("desk_search", { query: "Cobalt" })
  assert.equal(failed.desk_freshness[0].behind, null)
  write(root, ".git/refs/heads/main", `${"f".repeat(40)}\n`)
  assert.equal((await read("desk_recall", { topic: "Cobalt" })).desk_freshness[0].behind, null)
  git(root, "branch", "--unset-upstream")
  const unknown = await read("desk_recall", { topic: "Cobalt", desks: ["team"] })
  assert.equal(unknown.desk_freshness[0].behind, null)
  assert.match(unknown.note, /team.*unknown/u)
})

test("session sync follows a squash and later teammate edits; the next pull fast-forwards (#3229)", async () => {
  const { root, peer, env, read } = await crew()
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not publish the squash again") })
  assert.equal(git(root, "rev-list", "--left-right", "--count", "HEAD...origin/main"), "2\t2")
  write(root, shared, "Unfinished local edit")
  assert.equal((await syncWorkspace({ root, env, scheduleDelivery: () => {} })).state, "unresolved")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Unfinished local edit")
  write(root, shared, "Cobalt: waiting")
  await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(git(root, "status", "--porcelain"), "")
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }]]) {
    const page = await read(name, input)
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 0)
    assert.match(page.results[0].snippet, /Cobalt: ready/u)
  }
  save(peer, shared, "Cobalt: shipped")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const missing = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { path: "_shared/missing.md" } })
  assert.ok(missing.isError)
  assert.match(missing.content[0].text, /1 commit behind/u)
  await sync()
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: shipped")
  const current = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { path: "_shared/missing.md" } })
  assert.ok(current.isError)
  assert.doesNotMatch(current.content[0].text, /behind|unknown/u)
})

test("an overridden or unreadable Git comparison leaves the permitted file readable with unknown lag", async t => {
  const { root, read } = await crew()
  const check = async () => {
    const answer = await read("desk_search", { path: shared, desks: ["team"] })
    assert.equal(answer.content, "Cobalt: waiting")
    assert.equal(answer.desk_freshness[0].behind, null)
  }
  const saved = process.env.GIT_DIR
  process.env.GIT_DIR = join(root, ".git")
  try { await check() } finally {
    if (saved === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = saved
  }
  const lstat = fs.lstatSync
  const failure = t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === join(root, ".git", "shallow")) throw new Error("Unreadable shallow history")
    return lstat(file, options)
  })
  syncBuiltinESMExports()
  try { await check() } finally { failure.mock.restore(); syncBuiltinESMExports() }
})

test("a Crew file read while its last save is pushed, or another is made, still says how far behind it is", async t => {
  const { root, env, read } = await crew()
  await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  const lstat = fs.lstatSync
  // Runs `during` when the reader looks at the Crew's refs for the second time, after the file read.
  const readDuring = async during => {
    let looks = 0
    const looking = t.mock.method(fs, "lstatSync", (file, options) => {
      if (file === join(root, ".git", "shallow") && ++looks === 2) during()
      return lstat(file, options)
    })
    syncBuiltinESMExports()
    try { return (await read("desk_search", { path: shared, desks: ["team"] })).desk_freshness[0].behind } finally { looking.mock.restore(); syncBuiltinESMExports() }
  }
  save(root, mine, "First")
  assert.equal(await readDuring(() => git(root, "push", "-q")), 0)
  assert.equal(await readDuring(() => save(root, mine, "Second")), 0)
  // Commits that landed after the read began are ones the answer may lack.
  assert.equal(await readDuring(() => { save(root, mine, "Third"); git(root, "push", "-q") }), 1)
})

test("the worker recognizes the published batch instead of replaying intermediate card drafts (#3229)", async () => {
  const { root, peer, env } = await crew()
  const before = git(peer, "rev-parse", "HEAD")
  const result = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(result.result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.equal(git(root, "rev-parse", "origin/main"), before)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Reviewed")
})

test("after a squash, search sees the published result and an unrelated draft stays untracked (#3254)", async () => {
  const { root, peer, env, read } = await crew()
  const draft = process.platform === "win32" ? "scratch/[draft].bin" : "scratch/[draft]\n.bin"
  const bytes = Buffer.from([0, 255, 13, 10, 42])
  write(root, draft, bytes)
  write(root, ".git/info/exclude", "/scratch/cache\n")
  write(root, "scratch/cache", bytes)
  save(peer, "scratch/incoming", "Published")
  git(peer, "push", "-q")
  const cli = await pushCli(root, env)
  assert.equal(cli.code, 0, cli.output)
  assert.match(cli.output, /up to date/iu)
  assert.doesNotMatch(cli.output, /scratch|draft/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  assert.equal(git(root, "ls-files", "--others", "-z"), `${draft}\0scratch/cache\0`)
  assert.deepEqual(readFileSync(join(root, draft)), bytes)
  assert.deepEqual(readFileSync(join(root, "scratch/cache")), bytes)
  assert.equal(readFileSync(join(root, "scratch/incoming"), "utf8"), "Published")
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }]]) {
    const page = await read(name, input)
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 0)
    assert.match(page.results[0].snippet, /Cobalt: ready/u)
  }
})

test("an untracked draft in the way after a squash keeps both the worker and CLI from saying up to date (#3229)", async () => {
  const { root, env, peer, read } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "draft.md", "Published")
  git(peer, "push", "-q")
  write(root, "draft.md", "Unfinished")
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const cli = await pushCli(root, env)
  assert.doesNotMatch(cli.output, /up to date|someone changed the same files|draft\.md/iu)
  assert.match(cli.output, /behind.*local changes|behind.*uncommitted/isu)
  assert.equal(cli.code, 1)
  assert.equal(worker.result, "behind")
  assert.equal(worker.reason, "local_changes")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "?? draft.md")
  assert.equal(readFileSync(join(root, "draft.md"), "utf8"), "Unfinished")
  const page = await read("desk_search", { query: "Cobalt" })
  assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 3)
  assert.match(page.results[0].snippet, /Cobalt: waiting/u)
  updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: null })
  const held = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(held.result, "blocked")
  assert.equal(held.reason, "auth_failed")
  assert.equal(held.unpushed, null)
})

for (const [draft, incoming] of [
  ["draft", "draft"],
  ["draft", "draft/file"],
  ["draft/file", "draft"],
]) test(`following a squash preserves an ignored ${draft} in the way of ${incoming} (#3254)`, async () => {
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  write(root, ".git/info/exclude", "/draft\n")
  write(root, draft, "Same bytes")
  save(peer, incoming, "Same bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.deepEqual(catchUpBehind({ root, env }), { state: "behind", reason: "local_changes", paths: [] })
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readFileSync(join(root, draft), "utf8"), "Same bytes")
})

test("a named pipe in the way of a squash stays a pipe and blocks earlier additions (#3254)", async t => {
  if (process.platform === "win32") return t.skip("mkfifo requires POSIX")
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "first", "First")
  save(peer, "pipe", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  execFileSync("mkfifo", [join(root, "pipe")])
  assert.deepEqual(catchUpBehind({ root, env }), { state: "behind", reason: "local_changes", paths: [] })
  assert.ok(fs.lstatSync(join(root, "pipe")).isFIFO())
  assert.equal(fs.existsSync(join(root, "first")), false)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

for (const scenario of ["late", "late parent", "nested Crew", "case alias", "Unicode alias"]) test(`an ignored draft survives checkout: ${scenario} (#3254)`, async () => {
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const draft = scenario === "Unicode alias" ? "ß" : "draft"
  const late = scenario.startsWith("late")
  const incoming = { "Unicode alias": "ẞ", "case alias": "DRAFT", "late parent": "draft/file" }[scenario] ?? draft
  const desk = scenario === "nested Crew" ? join(root, "_shared") : root
  if (desk !== root) write(desk, "_meta/crew.json", "{}")
  write(root, ".git/info/exclude", `/${draft}\n/${incoming}\n`)
  if (!late) write(root, draft, "Unfinished")
  const distinct = !late && incoming !== draft && !fs.existsSync(join(root, incoming))
  if (scenario === "case alias") git(root, "config", "core.ignoreCase", "false")
  save(peer, incoming, "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const spawnGit = (cmd, args, opts) => {
    const read = spawnSync(cmd, args, opts)
    if (late && args.includes("read-tree") && args.includes("-u")) writeFileSync(join(root, draft), "Unfinished", { flag: "wx" })
    return read
  }
  const result = catchUpBehind({ root: desk, env, spawnGit })
  assert.equal(readFileSync(join(root, draft), "utf8"), "Unfinished", JSON.stringify(result))
  if (distinct) {
    assert.equal(result.state, "caught_up")
    assert.equal(readFileSync(join(root, incoming), "utf8"), "Published")
  } else {
    assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: [] })
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=no"), "")
})

test("a squash cannot guess the shared index or assume it is complete (#3254)", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  for (const read of [{ status: 0, stdout: "truncated" }, { status: 0, stdout: "/bad\uFFFD\0path\n" }, { status: null, error: { code: "ENOBUFS" } }]) {
    const spawnGit = (cmd, args, opts) => args.includes("--absolute-git-dir") ? read : spawnSync(cmd, args, opts)
    assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "publication_unverified")
  }
  git(root, "config", "core.sparseCheckout", "true")
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a lost addition record or another writer's index lock stops the update before any writes (#3254)", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "first", "New file")
  save(peer, "second", "Different bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  for (const failure of ["incomplete", "invalid", "overflow", "outside checkout", "malformed entry", "short object id"]) {
    const spawnGit = (cmd, args, opts) => {
      const read = spawnSync(cmd, args, opts)
      if (!args.includes("--raw") || !args.includes("diff-index")) return read
      if (failure === "overflow") return { ...read, error: { code: "ENOBUFS" } }
      if (failure === "outside checkout") return { ...read, stdout: read.stdout.replace("first\0", "../outside\0") }
      if (failure === "malformed entry") return { ...read, stdout: read.stdout.replace(/^:[^\0]+/u, "unknown") }
      if (failure === "short object id") return { ...read, stdout: read.stdout.replace(/ [0-9a-f]+ A\0first\0/u, " abcd A\0first\0") }
      return { ...read, stdout: failure === "incomplete" ? read.stdout.split("first\0")[0] + "first\0" : read.stdout.slice(0, -1) }
    }
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
    assert.equal(fs.existsSync(join(root, "first")), false)
    assert.equal(fs.existsSync(join(env.HOME, "outside")), false)
    assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
  }
  write(root, ".git/index.lock", "Another writer")
  assert.equal(catchUpBehind({ root, env }).state, "behind")
  assert.equal(readFileSync(join(root, ".git/index.lock"), "utf8"), "Another writer")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a failed private index build leaves the original checkout ready to retry (#3254)", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const index = git(root, "write-tree")
  save(peer, "incoming", "New file")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  for (const failure of ["drop", "retained tree", "install"]) {
    const spawnGit = (cmd, args, opts) => {
      if (failure === "retained tree" && args.includes("write-tree")) return { status: 0, stdout: "truncated\n" }
      if (args.includes("--index-info") && failure === (opts.input.startsWith("0 ") ? "drop" : "install"))
        return { status: 128, stderr: "cannot write private index" }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind", failure)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "write-tree"), index)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  }
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "New file")
})

for (const late of [false, true]) test(`a branch lock ${late ? "at the branch update" : "before checkout"} allows a clean retry (#3254)`, async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "incoming", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const lock = ".git/refs/heads/main.lock"
  if (!late) write(root, lock, "Busy")
  const spawnGit = (cmd, args, opts) => {
    if (late && args.includes("update-ref")) write(root, lock, "Busy")
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, lock), "utf8"), "Busy")
  fs.renameSync(join(root, lock), join(env.HOME, "released"))
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "Published")
})

for (const missing of ["hard links", "attribute source", "reverse smudge", "filter lost at update-ref"]) test(`a deletion-only squash keeps rollback possible: ${missing} (#3254)`, async t => {
  const { root, peer, env } = await crew({ seed: ["obsolete"], updateShared: false })
  const head = git(root, "rev-parse", "HEAD")
  git(peer, "update-index", "--force-remove", "--", "obsolete")
  git(peer, "commit", "-qm", "Retire obsolete")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(git(root, "diff", "--name-status", "HEAD", "origin/main"), "D\tobsolete")
  const late = missing === "filter lost at update-ref"
  if (missing === "reverse smudge" || late) {
    write(root, ".git/info/attributes", "obsolete filter=stop\n")
    git(root, "config", "filter.stop.required", "true")
    git(root, "config", "filter.stop.clean", "cat")
    git(root, "config", "filter.stop.smudge", late ? "cat" : "false")
  }
  const lock = join(root, ".git/refs/heads/main.lock")
  let moved = false
  const spawnGit = (cmd, args, opts) => {
    if (missing === "attribute source" && args.some(arg => arg.startsWith("--attr-source="))) return { status: 129, stderr: "unsupported" }
    if (args.includes("read-tree") && args.includes("-u")) moved = true
    if (args.includes("update-ref")) {
      if (late) git(root, "config", "filter.stop.smudge", "false")
      writeFileSync(lock, "Busy", { flag: "wx" })
    }
    return spawnSync(cmd, args, opts)
  }
  const refused = missing === "hard links" && t.mock.method(fs, "linkSync", () => { throw new Error("unsupported") })
  syncBuiltinESMExports()
  let result
  try { result = catchUpBehind({ root, env, spawnGit }) } finally {
    if (refused) refused.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(result.state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readFileSync(join(root, "obsolete"), "utf8"), "Original obsolete")
  assert.equal(moved, late)
  if (late) fs.renameSync(lock, join(env.HOME, "released"))
  if (missing === "reverse smudge" || late) git(root, "config", "filter.stop.smudge", "cat")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(fs.existsSync(join(root, "obsolete")), false)
})

for (const tracked of [true, false]) test(`a ${tracked ? "tracked" : "local"} link stays separate from its targets during a squash (#3254)`, async t => {
  if (process.platform === "win32") return t.skip("creating file symlinks requires Windows privileges")
  const { root, peer, env } = await crew({ seedLink: tracked, updateShared: false })
  write(env.HOME, "before", "Original target")
  write(env.HOME, "after", "New target")
  if (tracked) fs.renameSync(join(peer, "pointer"), join(env.HOME, "old-peer-link"))
  else fs.symlinkSync("../before", join(root, "pointer"))
  fs.symlinkSync("../after", join(peer, "pointer"))
  git(peer, "add", "--", "pointer")
  git(peer, "commit", "-qm", "Point to after")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const lock = join(root, ".git/refs/heads/main.lock")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) writeFileSync(lock, "Busy", { flag: "wx" })
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(fs.readlinkSync(join(root, "pointer")), "../before")
  assert.equal(fs.existsSync(lock), tracked)
  if (tracked) fs.renameSync(lock, join(env.HOME, "released"))
  else fs.renameSync(join(root, "pointer"), join(env.HOME, "saved-link"))
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(fs.readlinkSync(join(root, "pointer")), "../after")
  assert.equal(readFileSync(join(env.HOME, "before"), "utf8"), "Original target")
  assert.equal(readFileSync(join(env.HOME, "after"), "utf8"), "New target")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("rollback after a refused branch update leaves a replaced addition alone, even with identical bytes", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "incoming", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) {
      fs.renameSync(join(root, "incoming"), join(env.HOME, "first-copy"))
      write(root, "incoming", "Published")
      return { status: 1, stderr: "branch busy" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "Published")
})

test("rollback cannot discard a staged card and a later edit on the same card (#3254)", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) {
      write(root, mine, "Staged by another writer")
      git(root, "add", "--", mine)
      write(root, mine, "Still editing")
      return { status: 1, stderr: "branch busy" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "moved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${mine}`), "Staged by another writer")
  assert.equal(readFileSync(join(root, mine), "utf8"), "Still editing")
  assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
})

for (const to of [`${shared}/today`, "_shared", "_SHARED", "_shared/RESULTS.md"]) test(`a clean tracked move from ${shared} to ${to} follows a squash (#3254)`, async () => {
  const { root, peer, env } = await crew()
  const blob = git(peer, "rev-parse", `HEAD:${shared}`)
  git(peer, "update-index", "--force-remove", "--", shared)
  git(peer, "update-index", "--add", "--cacheinfo", "100644", blob, to)
  git(peer, "commit", "-qm", "Move the result")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, to), "utf8"), "Cobalt: ready")
  assert.equal(git(root, "write-tree"), git(peer, "rev-parse", "HEAD^{tree}"))
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const step of ["update-ref", "displacement", "private refusal", "checkout-index", "required smudge"]) test(`mixed tracked moves recover from a lock or refusal at ${step} (#3254)`, async () => {
  const moves = [["flat", "flat/child"], ["folder/child", "folder"], ["label", "LABEL"]]
  const { root, peer, env } = await crew({ seed: ["obsolete", ...moves.map(([from]) => from)] })
  const head = git(root, "rev-parse", "HEAD")
  git(peer, "update-index", "--force-remove", "--", "obsolete")
  for (const [from, to] of moves) {
    const blob = git(peer, "rev-parse", `HEAD:${from}`)
    git(peer, "update-index", "--force-remove", "--", from)
    git(peer, "update-index", "--add", "--cacheinfo", "100644", blob, to)
  }
  git(peer, "commit", "-qm", "Reshape files")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  if (step === "required smudge") {
    write(root, ".git/info/attributes", "folder filter=stop\n")
    git(root, "config", "filter.stop.required", "true")
    git(root, "config", "filter.stop.clean", "cat")
    git(root, "config", "filter.stop.smudge", "false")
  }
  const lock = step === "update-ref" ? ".git/refs/heads/main.lock" : ".git/index.lock.lock"
  let injected = false
  const spawnGit = (cmd, args, opts) => {
    const atStep = step === "update-ref" ? args.includes(step)
      : ["checkout-index", "required smudge"].includes(step) ? args.includes("checkout-index")
      : args.includes("read-tree") && args.includes("-u")
    if (!injected && atStep) {
      injected = true
      if (step === "required smudge") return spawnSync(cmd, args, opts)
      if (step === "private refusal" || step === "checkout-index") return { status: 1, stderr: "index busy" }
      writeFileSync(join(root, lock), "Busy", { flag: "wx" })
    }
    return spawnSync(cmd, args, opts)
  }
  const first = catchUpBehind({ root, env, spawnGit })
  assert.ok(injected)
  if (step === "required smudge") git(root, "config", "filter.stop.smudge", "cat")
  if (!["private refusal", "checkout-index", "required smudge"].includes(step)) {
    assert.equal(readFileSync(join(root, lock), "utf8"), "Busy")
    fs.renameSync(join(root, lock), join(env.HOME, "released"))
  }
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(first.state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  assert.equal(readFileSync(join(root, "obsolete"), "utf8"), "Original obsolete")
  for (const [from] of moves) assert.equal(readFileSync(join(root, from), "utf8"), `Original ${from}`)
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  for (const [from, to] of moves) assert.equal(readFileSync(join(root, to), "utf8"), `Original ${from}`)
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const conversion of ["required filter", "existing file filter", "clean filter", "CRLF"]) test(`a new file uses the target's changed attributes: ${conversion} (#3254)`, async () => {
  const { root, peer, env } = await crew({ seed: [".gitattributes", "old.bin"] })
  const head = git(root, "rev-parse", "HEAD")
  const filter = conversion !== "CRLF"
  write(peer, ".gitattributes", filter ? "*.bin filter=stop\n" : "*.bin text eol=crlf\n")
  write(peer, "fresh.bin", filter ? "Fresh\n" : "Fresh\r\n")
  write(peer, "old.bin", filter ? "Updated\n" : "Updated\r\n")
  git(peer, "add", "--", ".gitattributes", "fresh.bin", "old.bin")
  git(peer, "commit", "-qm", "Update attributes and add file")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  if (filter) {
    git(root, "config", "filter.stop.required", "true")
    git(root, "config", "filter.stop.clean", conversion === "clean filter" ? "false" : "cat")
    git(root, "config", "filter.stop.smudge", conversion === "clean filter" ? "cat" : conversion === "required filter" ? "false" : "test %f != old.bin && cat")
    assert.equal(catchUpBehind({ root, env }).state, "behind")
    git(root, "config", "filter.stop.clean", "cat")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(readFileSync(join(root, ".gitattributes"), "utf8"), "# Original\n")
    assert.equal(readFileSync(join(root, "old.bin"), "utf8"), "Original old.bin")
    git(root, "config", "filter.stop.smudge", "cat")
  }
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "fresh.bin"), "utf8"), filter ? "Fresh\n" : "Fresh\r\n")
  assert.equal(readFileSync(join(root, "old.bin"), "utf8"), filter ? "Updated\n" : "Updated\r\n")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a link blocking a later addition stops the first write and permits retry (#3254)", async () => {
  const { root, peer, env } = await crew()
  save(peer, "aa", "First")
  save(peer, "zz/late", "Last")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  fs.symlinkSync(peer, join(root, "zz"), process.platform === "win32" ? "junction" : "dir")
  assert.equal(catchUpBehind({ root, env }).reason, "local_changes")
  assert.equal(fs.existsSync(join(root, "aa")), false)
  assert.equal(fs.existsSync(join(peer, "late")), false)
  fs.renameSync(join(root, "zz"), join(env.HOME, "saved-link"))
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "zz/late"), "utf8"), "Last")
})

for (const ignored of [false, true]) test(`a tracked folder with an ${ignored ? "ignored" : "untracked"} draft cannot be replaced through a case alias (#3254)`, async () => {
  const { root, peer, env } = await crew()
  const to = fs.existsSync(join(root, "_SHARED")) ? "_SHARED" : "_shared"
  const blob = git(peer, "rev-parse", `HEAD:${shared}`)
  git(peer, "update-index", "--force-remove", "--", shared)
  git(peer, "update-index", "--add", "--cacheinfo", "100644", blob, to)
  git(peer, "commit", "-qm", "Replace folder")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  if (ignored) write(root, ".git/info/exclude", "/_shared/draft\n")
  write(root, "_shared/draft", "Unfinished")
  assert.equal(catchUpBehind({ root, env }).state, "behind")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  assert.equal(readFileSync(join(root, "_shared/draft"), "utf8"), "Unfinished")
})

test("both unstaged and staged edits outside the incoming change block a squash (#3254)", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  write(root, mine, "In progress")
  assert.equal(catchUpBehind({ root, env }).reason, "local_changes")
  assert.equal(readFileSync(join(root, mine), "utf8"), "In progress")
  git(root, "add", "--", mine)
  assert.equal(catchUpBehind({ root, env }).reason, "local_changes")
  assert.equal(git(root, "show", `:${mine}`), "In progress")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a competing commit and an ignored draft survive a refused branch update (#3254)", async () => {
  const { root, env, peer } = await crew()
  git(peer, "update-index", "--force-remove", "--", shared)
  git(peer, "commit", "-qm", "Retire result")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", `/${shared}\n`)
  let winner
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) {
      winner = save(root, "other", "Another writer")
      write(root, shared, "New draft")
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "moved")
  assert.equal(git(root, "rev-parse", "HEAD"), winner)
  assert.equal(readFileSync(join(root, shared), "utf8"), "New draft")
})

for (const [action, draft, edit] of [
  ["writes beside the update", "scratch", false],
  ["takes an incoming path", "z", true],
  ["edits an installed file", null, true],
]) test(`a concurrent writer ${action} during checkout (#3254)`, async t => {
  const { root, peer, env } = await crew({ updateShared: draft !== null })
  const head = git(root, "rev-parse", "HEAD")
  const index = git(root, "write-tree")
  for (const file of ["a", "b", "z"]) write(peer, file, `Incoming ${file}`)
  git(peer, "add", "--", "a", "b", "z")
  git(peer, "commit", "-qm", "Publish three files")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/z\n/scratch\n")
  // Pause the actual install of b until the other process has written its draft.
  const link = fs.linkSync
  const barrier = t.mock.method(fs, "linkSync", (src, dest) => {
    if (dest === join(root, "b")) execFileSync(process.execPath, ["-e", `
      const fs = require("node:fs")
      if (!fs.existsSync(".git/index.lock") || fs.readFileSync("a", "utf8") !== "Incoming a") process.exit(1)
      const draft = ${JSON.stringify(draft)}
      if (draft) fs.writeFileSync(draft, "Late draft", { flag: "wx" })
      if (${edit}) fs.writeFileSync("a", "Edited after checkout started")
    `], { cwd: root })
    return link(src, dest)
  })
  syncBuiltinESMExports()
  let result
  try { result = catchUpBehind({ root, env }) } finally { barrier.mock.restore(); syncBuiltinESMExports() }
  if (draft) assert.equal(readFileSync(join(root, draft), "utf8"), "Late draft", JSON.stringify(result))
  if (draft !== "z") assert.equal(readFileSync(join(root, "z"), "utf8"), "Incoming z")
  if (edit) {
    assert.equal(result.state, "behind")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "write-tree"), index)
    assert.equal(readFileSync(join(root, "a"), "utf8"), "Edited after checkout started")
    assert.equal(git(root, "ls-files", "--others", "-z"), "a\0b\0z\0")
    assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  } else {
    assert.equal(result.state, "caught_up")
    assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  }
  assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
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

async function mixedSquash(seed = []) {
  const fixture = await crew({ drafts: ["Reviewed"], record: false, seed })
  const { root, env, peer } = fixture
  const head = save(root, shared, "Cobalt: old decision")
  recordToolCommit(root, env, head)
  const merge = save(peer, shared, "Cobalt: decision from another machine")
  const target = save(peer, mine, "Newer decision")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const publication = { head, source_head: head, merge, base: "main" }
  updateSyncStatus(root, env, { publication })
  return { ...fixture, head, target, publication, recover: `${head}:${target}`, ref: `refs/desk/crew-recovery/${head}` }
}

function draftRef(result) {
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /writer.*reserve.*since \d{4}-\d\d-\d\dT/iu)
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
  git(root, "update-index", "--force-remove", "--", mine)
  write(root, mine, "Private replacement")
  const ref = draftRef(await pushCli(root, env, { recover }))
  for (const revision of [ref, `${ref}~1`]) assert.equal(git(root, "ls-tree", revision, "--", mine), "")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Private replacement")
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
  for (const status of [` M ${mine}`, " M ../outside\0", ` M ${mine}/child\0`, " M desks/red\0"]) {
    const held = preserveCrewDrafts({ top: root, head, git: run, status, current: () => true })
    assert.match(held.detail, /could not verify the tracked edits/u)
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

test("the merge relay's squash must match the exact PR at its merge and the fetched tip (#3229)", async () => {
  const { root, peer, onto, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  let reported = onto
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/example/team.git" }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(cmd, "gh")
    const receipt = { number: 1, url: "https://github.example/example/team/pull/1", headRefOid: head, baseRefName: "main", state: "MERGED", mergeCommit: { oid: reported } }
    if (args.includes("list")) return { status: 0, stdout: JSON.stringify([receipt]) }
    if (args.includes("view")) return { status: 0, stdout: JSON.stringify(receipt) }
    assert.ok(args.includes("DELETE"))
    return { status: 0 }
  }
  const verify = () => publishPullRequest({ root, git: runner(spawnGit, root), spawnGit, head, onto,
    upstream: { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" }, policy: { required_checks: ["test"] } })
  assert.throws(verify, /upstream/u)
  reported = merge
  assert.equal(verify().head, git(peer, "rev-parse", "HEAD"))
  save(peer, mine, "Changed by someone else")
  git(peer, "push", "-q")
  assert.throws(verify, /upstream/u)
  assert.equal(catchUpBehind({ root, delivered: git(root, "rev-list", "origin/main..HEAD").split("\n") }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("staged edits, unstaged edits, untracked files and a held publication survive catch-up (#3229)", async () => {
  const { root, env, onto, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const delivered = git(root, "rev-list", "origin/main..HEAD").split("\n")
  updateSyncStatus(root, env, { delivered, partial_delivery: true })
  await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  const held = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(held.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  updateSyncStatus(root, env, { partial_delivery: false, publication: { source_head: head, merge: onto } })
  assert.equal(catchUpBehind({ root, env, delivered }).state, "diverged")
  updateSyncStatus(root, env, { publication: { source_head: head, merge } })
  write(root, shared, "Another writer staged this")
  git(root, "add", "--", shared)
  write(root, shared, "Another writer is editing this")
  write(root, "draft", "Not committed")
  assert.equal(catchUpBehind({ root, env, delivered }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${shared}`), "Another writer staged this")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Another writer is editing this")
  assert.equal(readFileSync(join(root, "draft"), "utf8"), "Not committed")
})

test("a local-only commit and a linked checkout never follow the squash (#3229)", async () => {
  const { root, env } = await crew()
  const linked = join(env.HOME, "linked")
  git(root, "worktree", "add", "-q", "-b", "topic", linked, "HEAD")
  git(linked, "branch", "--set-upstream-to=origin/main")
  const tip = git(linked, "rev-parse", "HEAD")
  assert.equal((await syncWorkspace({ root: linked, env })).nothingToSync, "worktree")
  const local = save(root, "untouched", "Local only")
  assert.equal(catchUpBehind({ root, delivered: git(root, "rev-list", "origin/main..HEAD").split("\n") }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(git(linked, "rev-parse", "HEAD"), tip)
})

test("an equivalent patch with different bytes is not delivery proof (#3229)", async () => {
  const { root, peer, env } = await crew()
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  const local = save(root, mine, "Keep  both spaces\n")
  recordToolCommit(root, env, local)
  save(peer, mine, "Keep both spaces\n")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(git(root, "cherry", "origin/main"), `- ${local}`)
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Keep  both spaces\n")
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("cannot replay an unknown save") })
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(sync.state, "unresolved")
  assert.equal(worker.result, "blocked")
  assert.equal(worker.unpushed, null)
  assert.equal(readSyncStatus({ root, env }).blocked, true)
  assert.equal(readSyncStatus({ root, env }).unpushed, null)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_push_blocked, "publication_unverified")
})

test("an unreadable range, extra parent or truncated path list never authorizes replacing a checkout", async () => {
  const { root, env, onto } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const failures = [
    [args => args.join(" ") === "rev-parse HEAD", "invalid\n"],
    [args => args.includes("refs/remotes/origin/HEAD"), "refs/remotes/origin/other\n"],
    [args => args[0] === "merge-base" && !args.includes("--is-ancestor"), ""],
    [args => args.includes("--parents"), head],
    [args => args.includes("--parents"), `${head} ${onto} ${onto}\n`],
    [args => args.includes("--parents"), `${head} ${head}\n`],
    [args => args.includes("--name-only"), "truncated"],
    [args => args.includes("--name-only"), "invalid\uFFFD\0"],
    [args => args.join(" ") === "rev-parse --verify refs/remotes/origin/main", `${onto}\n`],
  ]
  for (const [match, stdout] of failures) {
    const spawnGit = (cmd, args, opts) => {
      assert.ok(!args.includes("checkout-index") && !args.includes("read-tree") && !args.includes("update-ref"))
      return match(args.slice(2)) ? { status: 0, stdout } : spawnSync(cmd, args, opts)
    }
    assert.notEqual(catchUpBehind({ root, env, spawnGit }).state, "caught_up")
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("only a matching legacy tree or reachable merge permits recovery, even with an empty pending queue", async () => {
  const { root, env, peer, onto } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  const receipt = { head, source_head: head, base: "main" }
  for (const merge of [head, "unreadable"]) {
    updateSyncStatus(root, env, { publication: { ...receipt, merge } })
    assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication: receipt })
  const missingTree = (cmd, args, opts) => args.includes("--format=%T") ? { status: 0, stdout: `${onto}\n` } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit: missingTree }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const withoutDefault = (cmd, args, opts) => args.includes("refs/remotes/origin/HEAD") ? { status: 1, stdout: "" } : spawnSync(cmd, args, opts)
  await runPushWorker({ root, env, spawnGit: withoutDefault, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(readSyncStatus({ root, env }).blocked, false)
})

test("ordinary disjoint Crew saves can still publish after another member advances main", async () => {
  const { root, env, peer } = await crew()
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  const local = save(root, mine, "Ready to publish")
  recordToolCommit(root, env, local)
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  save(peer, shared, "Other member's update")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "ok")
  assert.equal(git(root, "show", `origin/main:${mine}`), "Ready to publish")
  assert.equal(git(root, "show", `origin/main:${shared}`), "Other member's update")
})

test("a branch switch after the index update leaves both branches alone and a stale checkout is not CLI success", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  git(root, "branch", "other", "origin/main")
  const spawnGit = (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (args.includes("read-tree")) {
      assert.equal(git(root, "symbolic-ref", "HEAD"), "refs/heads/main")
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      git(root, "symbolic-ref", "HEAD", "refs/heads/other")
    }
    return answer
  }
  const checkout = catchUpBehind({ root, env, spawnGit })
  assert.equal(checkout.reason, "moved")
  assert.equal(git(root, "rev-parse", "main"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  updateSyncStatus(root, env, { checkout })
  let text = ""
  const io = { stdout: { write: line => { text += line } }, stderr: { write: line => { text += line } } }
  const code = await runSyncPushCli({ argv: ["--root", root], env, io, runWorker: async () => ({ result: "ok" }) })
  assert.equal(code, 1)
  assert.match(text, /checkout changed during sync/u)
  // An older worker can still have left a behind record while another worker finishes.
  updateSyncStatus(root, env, { checkout: { state: "behind", reason: "upstream_changed" } })
  text = ""
  assert.equal(await runSyncPushCli({ argv: ["--root", root], env, io, runWorker: async () => ({ result: "ok" }) }), 1)
  assert.match(text, /published.*changed.*upstream/u)
})

test("an empty, unreadable or fully restored range cannot prove publication (#3274)", async () => {
  const { root, onto, merge } = await crew({ drafts: ["Published"] })
  const head = git(root, "rev-parse", "HEAD")
  const read = runner(spawnSync, root)
  assert.equal(publishedChangesMatch(read, onto, head, merge), true)
  assert.equal(publishedChangesMatch(read, head, head, merge), false)
  const unreadable = (cmd, args, opts) => args.includes("log") ? { status: 1 } : spawnSync(cmd, args, opts)
  assert.equal(publishedChangesMatch(runner(unreadable, root), onto, head, merge), false)
  save(root, mine, "Only here")
  const restored = save(root, mine, "Published")
  assert.equal(publishedChangesMatch(read, head, restored, merge), false)
})

test("an unpublished restoration is visible even when absent from the local net diff (#3229)", async () => {
  const { root, env, onto, merge } = await crew({ changeShared: true })
  const head = save(root, shared, "Cobalt: waiting")
  recordToolCommit(root, env, head)
  assert.equal(git(root, "diff", "--name-only", onto, head), mine)
  const match = publishedChangesMatch(runner(spawnSync, root), onto, head, merge)
  const result = catchUpBehind({ root, env })
  assert.equal(match, false)
  assert.equal(result.state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
})

test("Git pathspec settings cannot hide a changed published card (#3229)", async () => {
  const { root, peer, onto, env } = await crew()
  save(peer, mine, "Different bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const head = git(root, "rev-parse", "HEAD")
  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
    const spawnGit = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env: { ...opts.env, [key]: "1" } })
    assert.equal(publishedChangesMatch(runner(spawnGit, root), onto, head, "origin/main"), false, key)
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "diverged")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a newer fetch during checkout cannot strand the old target in the index (#3229)", async () => {
  const { root, peer, env } = await crew()
  const pinned = git(root, "rev-parse", "origin/main")
  save(peer, shared, "Latest result")
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (!raced && args.includes("update-ref")) {
      raced = true
      git(peer, "push", "-q")
      git(root, "fetch", "-q")
    }
    return spawnSync(cmd, args, opts)
  }
  const sync = await syncWorkspace({ root, env, spawnGit, scheduleDelivery: () => assert.fail("nothing to publish") })
  assert.ok(raced)
  assert.equal(sync.state, "unresolved")
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(git(root, "rev-parse", "HEAD"), pinned)
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Latest result")
})

test("a merged single-save PR with an obsolete pending flag and no remaining save catches up (#3229)", async () => {
  const { root, env, peer } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  assert.equal(git(root, "cherry", "origin/main"), `- ${head}`)
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not republish the save") })
  const publication = { head, source_head: head, base: "main", pending_checks: true }
  updateSyncStatus(root, env, { publication: { ...publication, base: "other" }, unmerged_saves: [] })
  assert.equal((await sync()).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  updateSyncStatus(root, env, { publication })
  const result = await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(result.state, "synced")
  assert.ok(!readSyncStatus({ root, env }).publication?.pending_checks)
})

for (const reason of ["publication_blocked", "auth_failed"]) test(`legacy recovery without a pending flag updates desk_status only for its own block: ${reason} (#3229)`, async () => {
  const { root, env } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  updateSyncStatus(root, env, {
    blocked: true, reason, error: "Earlier block", unpushed: 1, unmerged_saves: [],
    publication: { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" },
  })
  assert.equal((await statusOf(root, env)).blocked, true)
  await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("no new save") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const status = await statusOf(root, env)
  if (reason === "publication_blocked") {
    assert.equal(status.blocked, false)
    assert.equal(status.behind, 0)
    assert.ok(!status.publication)
  } else {
    assert.equal(status.blocked, true)
    assert.equal(status.reason, reason)
    assert.equal(status.unpushed, 1)
  }
})

test("a newer publication block survives a legacy receipt recovery (#3229)", async () => {
  const { root, env } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" }
  const newer = { ...publication, url: "https://github.example/example/team/pull/2" }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) updateSyncStatus(root, env, { publication: newer, error: "Newer block" })
    return spawnSync(cmd, args, opts)
  }
  await syncWorkspace({ root, env, spawnGit, scheduleDelivery: () => assert.fail("no new save") })
  const status = await statusOf(root, env)
  assert.equal(status.blocked, true)
  assert.equal(status.publication.url, newer.url)
  assert.equal(status.error, "Newer block")
})

for (const [drafts, fetched] of [[["Reviewed"], true], [["Draft", "Reviewed"], true], [["Reviewed"], false]]) test(`a newer publication block survives ${drafts.length}-save worker recovery and subsequent sync (fetched: ${fetched}) (#3229)`, async () => {
  const { root, env, onto } = await crew({ drafts })
  if (!fetched) git(root, "update-ref", "refs/remotes/origin/main", onto)
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" }
  const newer = { ...publication, url: "https://github.example/example/team/pull/2" }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication })
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (!raced && args.includes("update-ref")) {
      raced = true
      updateSyncStatus(root, env, { publication: newer, error: "Newer block", unpushed: 3 })
    }
    return spawnSync(cmd, args, opts)
  }
  const run = () => runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const first = await run()
  assert.ok(raced)
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const after = await statusOf(root, env)
  await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("no new save") })
  const next = await run()
  for (const status of [after, await statusOf(root, env)]) {
    assert.equal(status.blocked, true)
    assert.equal(status.publication.url, newer.url)
    assert.equal(status.error, "Newer block")
    assert.equal(status.unpushed, 3)
  }
  assert.equal(first.result, "blocked")
  assert.equal(next.result, "blocked")
})

for (const replacement of ["graft", "content", "mid-view"]) test(`settlement leaves the open PR and its receipt alone with a ${replacement} replacement (#3229)`, async () => {
  const { root, env, onto } = await crew()
  const head = save(root, "desks/red/work/other/task.md", "Only in the open PR")
  const target = git(root, "rev-parse", "origin/main")
  const replaceContent = () => git(root, "replace", target, git(root, "commit-tree", `${head}^{tree}`, "-p", onto, "-m", "Different view"))
  if (replacement === "graft") git(root, "replace", "--graft", target, head)
  if (replacement === "content") replaceContent()
  const receipt = { head, branch: `desk/publish/${head}`, base: "main", url: "https://github.example/example/team/pull/1", local: true, since: "2026-12-01T00:00:00Z" }
  updateSyncStatus(root, env, { unmerged_saves: [receipt] })
  const effects = []
  let viewed = false
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      if (args[1] === "view") {
        if (!viewed && replacement === "mid-view") replaceContent()
        viewed = true
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: onto }) }
      }
      effects.push(args.slice(0, 2))
      return { status: 0, stdout: "[]" }
    }
    if (args.includes("push")) effects.push("push")
    return spawnSync(cmd, args, opts)
  }
  const worker = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const settlement = settleSaves({ root, env, spawnGit })
  assert.deepEqual(effects, [])
  assert.equal(viewed, replacement === "mid-view")
  assert.equal(worker.result, "blocked")
  const [remaining] = readSyncStatus({ root, env }).unmerged_saves
  assert.equal(remaining?.head, head)
  assert.equal(remaining.url, receipt.url)
  assert.deepEqual(settlement.waiting, [receipt.url])
  assert.equal(git(root, "--no-replace-objects", "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
})

test("a replacement graft cannot qualify an unpublished Crew HEAD for fast-forward (#3229)", async () => {
  const { root, env } = await crew()
  const local = save(root, "desks/red/work/other/task.md", "Not published")
  const target = git(root, "rev-parse", "origin/main")
  git(root, "replace", "--graft", target, local)
  git(root, "merge-base", "--is-ancestor", local, target)
  assert.equal(spawnSync("git", ["-C", root, "--no-replace-objects", "merge-base", "--is-ancestor", local, target]).status, 1)
  assert.equal(await fetchAhead({ root, env }), "fetched")
  const prepared = readSyncStatus({ root, env }).ffReady
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("hold the graft") })
  const first = await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(prepared, null)
  assert.equal(first.state, "unresolved")
  // A process from an older installation may have left a false positive in the shared state.
  updateSyncStatus(root, env, { ffReady: { head: local, target } })
  assert.equal((await sync()).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(readFileSync(join(root, "desks/red/work/other/task.md"), "utf8"), "Not published")
  assert.equal(git(root, "--no-replace-objects", "status", "--porcelain"), "")
  const status = await statusOf(root, env)
  assert.equal(status.ahead, 3)
  assert.equal(status.behind, 2)
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
  assert.equal(git(root, "--no-replace-objects", "status", "--porcelain"), "")
})

test("a third save cannot replay a squash over a teammate's later edit (#3229)", async () => {
  const { root, env, peer, merge, remote } = await publishedCrew()
  const prior = git(root, "rev-parse", "HEAD")
  const head = save(root, "desks/red/work/other/task.md", "Third save")
  recordToolCommit(root, env, head)
  const receipt = { head: prior, branch: `desk/publish/${prior}`, base: "main", url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, {
    publication: { ...receipt, source_head: prior, pending_checks: true },
    unmerged_saves: [{ ...receipt, local: true, since: "2026-12-01T00:00:00Z" }],
  })
  const theirs = save(peer, mine, "Newer than both drafts")
  git(peer, "push", "-q")
  const picks = []
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      assert.equal(args[1], "view")
      return { status: 0, stdout: JSON.stringify({ state: "MERGED", baseRefName: "main", headRefOid: prior, mergeCommit: { oid: merge } }) }
    }
    if (args.includes("cherry-pick")) {
      assert.equal(args.at(-1), head, "never replay either draft")
      picks.push(head)
    }
    return spawnSync(cmd, args, opts)
  }
  const worker = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "ok")
  assert.deepEqual(picks, [head])
  assert.equal(remote("rev-parse", "main^"), theirs)
  assert.equal(remote("show", `main:${mine}`), "Newer than both drafts")
  assert.equal(remote("show", `main:${other}`), "Third save")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(git(root, "show", "HEAD:desks/red/work/other/task.md"), "Third save")
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const [race, step] of [["commit", "update-ref"], ["add", "index lock"], ["add", "update-ref"]]) test(`a concurrent git ${race} before ${step} survives following a squash (#3229)`, async () => {
  const { root, env } = await crew()
  let raced = false
  let expected = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => {
    const status = step === "index lock" && args.includes("status") ? spawnSync(cmd, args, opts) : null
    if (!raced && (status || args.includes(step))) {
      raced = true
      if (race === "commit") expected = save(root, "late", "Late commit")
      else {
        write(root, shared, "Late edit")
        git(root, "add", shared)
      }
    }
    return status ?? spawnSync(cmd, args, opts)
  }
  const result = catchUpBehind({ root, env, spawnGit })
  assert.ok(raced)
  assert.equal(result.state, "behind")
  if (race === "commit" || step === "index lock") assert.equal(git(root, "rev-parse", "HEAD"), expected)
  if (race === "commit") {
    assert.equal(git(root, "show", "HEAD:late"), "Late commit")
    assert.equal(git(root, "status", "--porcelain"), "")
  } else assert.equal(git(root, "show", `:${shared}`), "Late edit")
})
