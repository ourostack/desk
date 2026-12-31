// session-sync.js — session-start's own sync step (M4-6 "agents never fight
// the desk" Part 3, Task 3; spec.md §2 "Session-start pull").
//
// Real synthetic Git repos throughout (a bare origin plus clones), per
// spec.md §7 — never mocked command shapes, except for the one TOCTOU race
// (a stray path vanishing between being listed and being moved) that real
// Git/the filesystem cannot be made to hit deterministically, which uses a
// scripted `spawnGit` that falls through to the real command for everything
// it does not deliberately intercept — the same pattern
// `runtime/sync_worker.test.js` already uses for its own forced-failure
// paths.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import { commit, mkShared } from "./_sync_delivery.js"
import {
  runSessionSyncCli,
  spawnGitAsync,
  syncWorkspace,
} from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { prepareRuntime } from "../../../../../plugins/desk/mcp/src/runtime/bootstrap.js"
import { ensureBootDependencies } from "../../../../../plugins/desk/mcp/src/runtime/boot-dependencies.js"
import { deliveryPaths, protectedArchivePaths, removeWorktree, replay, runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { loadGrayMatter } from "../../../../../plugins/desk/mcp/src/desk/organization.js"

// Only the installed-plugin regression below needs the real detached worker.
const noDelivery = () => {}


function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function mkBareOrigin() {
  const root = await mkTempRoot("desk-session-sync-origin-")
  git(root, ["init", "--bare", "-q"])
  return root
}

async function mkClone(originDir, label, { trackMain = false } = {}) {
  const root = await mkTempRoot(`desk-session-sync-${label}-`)
  git(root, ["clone", "-q", originDir, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  if (trackMain) git(root, ["checkout", "-q", "-B", "main", "origin/main"])
  else git(root, ["symbolic-ref", "HEAD", "refs/heads/main"])
  return root
}

async function writeAndCommit(root, name, content, message) {
  await fs.writeFile(path.join(root, name), content)
  git(root, ["add", "--", name])
  git(root, ["commit", "-q", "-m", message])
}

// Every real desk's `.gitignore` includes `_cache/` (the quarantine directory itself is
// git-ignored, never committed -- `first-run-bootstrap/SKILL.md`'s own fresh-create step), so the
// fixtures mirror that here: without it, `untrackedPaths` would sweep up a same-day quarantine
// directory as more stray content to quarantine.
async function mkOriginWithClone() {
  const origin = await mkBareOrigin()
  const cloneA = await mkClone(origin, "a")
  await writeAndCommit(cloneA, ".gitignore", "_cache/\n", "gitignore _cache")
  await writeAndCommit(cloneA, "seed.md", "seed\n", "seed")
  git(cloneA, ["push", "-q", "-u", "origin", "main"])
  return { origin, cloneA }
}

async function mkPlainRepo() {
  const root = await mkTempRoot("desk-session-sync-plain-")
  git(root, ["init", "-q"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  return root
}

// origin has one commit (seed.md, pushed from cloneA). cloneB then adds
// stray.txt and pushes it, while cloneA independently gets an *untracked*,
// uncommitted stray.txt of its own — the classic dirty-index pull failure:
// `git pull --rebase --autostash` fetches cloneB's commit fine, but refuses
// to check it out because the incoming tracked stray.txt would overwrite
// cloneA's own untracked one.
const env = process.env

// ---------------------------------------------------------------------------
// The "nothing to sync against" guards (no remote at all, or no upstream yet).
// ---------------------------------------------------------------------------

test("syncWorkspace reports synced, without ever pulling, on a plain repo with no remote configured", async () => {
  const root = await mkPlainRepo()
  await writeAndCommit(root, "seed.md", "seed\n", "seed")
  const result = await syncWorkspace({ scheduleDelivery: noDelivery, root, env })
  assert.deepEqual(result, { state: "synced", nothingToSync: "no_remote" })
})

test("syncWorkspace reports synced when a remote exists but the current branch has no upstream", async () => {
  const origin = await mkBareOrigin()
  const root = await mkPlainRepo()
  git(root, ["remote", "add", "origin", origin])
  await writeAndCommit(root, "seed.md", "seed\n", "seed")
  const result = await syncWorkspace({ scheduleDelivery: noDelivery, root, env })
  assert.deepEqual(result, { state: "synced", nothingToSync: "no_upstream" })
})

// ---------------------------------------------------------------------------
// The ordinary happy path.
// ---------------------------------------------------------------------------

test("syncWorkspace reports synced when the pull needs nothing (already up to date)", async () => {
  const { cloneA } = await mkOriginWithClone()
  const result = await syncWorkspace({ root: cloneA, env })
  assert.deepEqual(result, { state: "synced" })
})

// ---------------------------------------------------------------------------
// Dirty-index pull failure -> quarantine -> retry succeeds.
// ---------------------------------------------------------------------------

test("syncWorkspace's own git calls extend an already-set GIT_SSH_COMMAND with -o BatchMode=yes, rather than replacing it", async () => {
  const { cloneA } = await mkOriginWithClone()
  const originalSsh = process.env.GIT_SSH_COMMAND
  process.env.GIT_SSH_COMMAND = "ssh -i /custom/identity"
  try {
    let captured = null
    const spawnGit = (cmd, args, opts) => {
      if (captured === null && opts?.env?.GIT_SSH_COMMAND) captured = opts.env.GIT_SSH_COMMAND
      return spawnSync(cmd, args, opts)
    }
    await syncWorkspace({ scheduleDelivery: noDelivery, root: cloneA, env, spawnGit })
    assert.equal(captured, "ssh -i /custom/identity -o BatchMode=yes")
  } finally {
    if (originalSsh === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = originalSsh
  }
})

test("GIT_SSH_COMMAND defaults to -o BatchMode=yes alone when nothing was already set", async () => {
  const { cloneA } = await mkOriginWithClone()
  const originalSsh = process.env.GIT_SSH_COMMAND
  delete process.env.GIT_SSH_COMMAND
  try {
    let captured = null
    const spawnGit = (cmd, args, opts) => {
      if (captured === null && opts?.env?.GIT_SSH_COMMAND) captured = opts.env.GIT_SSH_COMMAND
      return spawnSync(cmd, args, opts)
    }
    await syncWorkspace({ scheduleDelivery: noDelivery, root: cloneA, env, spawnGit })
    assert.equal(captured, "ssh -o BatchMode=yes")
  } finally {
    if (originalSsh !== undefined) process.env.GIT_SSH_COMMAND = originalSsh
  }
})

// ---------------------------------------------------------------------------
// Fix round, controller ruling 2: a status-0 `git pull --rebase --autostash`
// is not proof the tree ended up clean -- popping the autostash can itself
// conflict without failing the pull's own exit code. Verified directly with
// real git before writing this test: with a plain dirty (uncommitted, no
// local commit needed) tracked-file edit that collides with an incoming
// fast-forward pull, `git pull --rebase --autostash` prints "Applying
// autostash resulted in conflicts..." yet still exits 0, leaves `UU seed.md`
// in `git status --porcelain`, and does not drop its own stash entry.
// ---------------------------------------------------------------------------

// A clock for the budget test below: a read that does not come from `remaining` sets the deadline (time 0), and the first
// `remaining()` read finds the budget long gone. `checkpoints()` says how many were reached.
function checkpointClock() {
  let reached = 0
  const now = () => {
    if (!new Error().stack.includes("at remaining (")) return 0
    reached += 1
    return 999_999
  }
  return { now, checkpoints: () => reached }
}

function fakeIo() {
  const out = []
  const err = []
  return { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, out, err }
}

test("session start commits a task log entry an earlier server left uncommitted, and starts its delivery", async () => {
  const { cloneA } = await mkOriginWithClone()
  await fs.mkdir(path.join(cloneA, "track", "work"), { recursive: true })
  await writeAndCommit(cloneA, "track/work/task.md", "card\n", "card")
  git(cloneA, ["push", "-q", "origin", "main"])
  // What a server left when it ended inside the quiet window: the entry recorded and written, its commit never made.
  const entry = "## 2026-11-15 16:00\n\nRuling: keep it.\n"
  recordLogEntry(cloneA, "track/work/log.md", [entry])
  await fs.writeFile(path.join(cloneA, "track", "work", "log.md"), entry)
  const scheduled = []
  const result = await syncWorkspace({ scheduleDelivery: (options) => scheduled.push(options), root: cloneA, env })
  assert.equal(git(cloneA, ["log", "-1", "--format=%s"]).trim(), "task_update: log track/work")
  assert.equal(git(cloneA, ["status", "--porcelain"]), "")
  assert.equal(result.unpushed.count, 1)
  assert.deepEqual(scheduled.map((options) => options.root), [cloneA])
})

test("session sync reports delivery only when scheduling accepted the pending commits", async () => {
  const { cloneA: root } = await mkOriginWithClone()
  await writeAndCommit(root, "local.md", "local\n", "local save")
  for (const state of ["skipped", "blocked", "deferred", "pending"]) {
    const result = await syncWorkspace({ root, env, scheduleDelivery: () => state })
    assert.equal(result.unpushed.count, 1)
    assert.equal(result.unpushed.delivering, state === "pending", state)
  }
})

test("session sync without an explicit environment keeps a deferred save local (#3498)", async (t) => {
  const { cloneA: root } = await mkOriginWithClone()
  await writeAndCommit(root, "local.md", "local\n", "local save")
  const previous = process.env.DESK_PUBLICATION
  t.after(() => {
    if (previous === undefined) delete process.env.DESK_PUBLICATION
    else process.env.DESK_PUBLICATION = previous
  })
  const scheduled = []
  const sync = () => syncWorkspace({ root, scheduleDelivery: request => scheduled.push(request.root) })
  process.env.DESK_PUBLICATION = "deferred"
  const deferred = await sync()
  assert.equal(deferred.unpushed.count, 1)
  assert.equal(deferred.unpushed.delivering, false)
  assert.deepEqual(scheduled, [])

  delete process.env.DESK_PUBLICATION
  assert.equal((await sync()).unpushed.delivering, true)
  assert.deepEqual(scheduled, [root])
})

test("syncWorkspace reports sync_deadline_exceeded and never attempts a fetch when the budget is already exhausted", async () => {
  const { cloneA } = await mkOriginWithClone()
  const clock = checkpointClock()
  const now = clock.now
  let fetchCalled = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) fetchCalled = true
    return spawnSync(cmd, args, opts)
  }
  const result = await syncWorkspace({ scheduleDelivery: noDelivery, root: cloneA, env, spawnGit, now })
  assert.equal(result.state, "unresolved")
  assert.match(result.diagnostic, /sync_deadline_exceeded/u)
  assert.equal(clock.checkpoints(), 1, "the sequence stopped at its first budget checkpoint")
  assert.equal(fetchCalled, false, "no fetch was ever attempted once the budget was already exhausted")
})

for (const cause of ["deadline", "unreachable", "auth_failed"]) test(`session sync counts pending saves without account lookup after ${cause} (#3498)`, async (t) => {
  const { origin, cloneA } = await mkOriginWithClone()
  git(origin, ["--git-dir=.", "config", "uploadpack.allowFilter", "true"])
  const root = await mkTempRoot("desk-session-sync-partial-")
  git(root, ["clone", "-q", "--no-local", "--filter=blob:none", "-b", "main", origin, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  await writeAndCommit(root, "seed.md", "seed\nlocal\n", "local save")
  await writeAndCommit(cloneA, "seed.md", "incoming\nseed\n", "incoming edit")
  git(cloneA, ["push", "-q", "origin", "main"])
  const incoming = git(cloneA, ["rev-parse", "HEAD:seed.md"]).trim()
  const previous = process.env.GIT_CONFIG_PARAMETERS
  process.env.GIT_CONFIG_PARAMETERS = "'credential.helper='"
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS
    else process.env.GIT_CONFIG_PARAMETERS = previous
  })
  const spawnGit = (cmd, args, opts) => {
    assert.equal(cmd, "git", "no synchronous account lookup after session sync stops")
    // Only Desk sees a separate HTTPS promisor. Git itself has a file-only origin.
    if (args.at(-1) === "extensions.partialclone") return { status: 0, stdout: "objects\n" }
    if (args.at(-1) === "remote.objects.url") return { status: 0, stdout: "https://example.invalid/fixture/desk.git\n" }
    if (args.includes("fetch")) {
      assert.notEqual(cause, "deadline")
      return { status: 128, stderr: cause === "unreachable" ? "fatal: Network is unreachable" : "remote: Repository not found." }
    }
    if (args.includes("--cherry-pick")) assert.equal(opts.env.GIT_NO_LAZY_FETCH, "1")
    return spawnSync(cmd, args, opts)
  }
  const sync = async (deferred = false) => {
    const scheduled = []
    const result = await syncWorkspace({
      root, env: deferred ? { ...env, DESK_PUBLICATION: "deferred" } : env, spawnGit, now: cause === "deadline" ? checkpointClock().now : Date.now,
      scheduleDelivery: request => scheduled.push(request.root),
    })
    assert.equal(result.cause, cause)
    assert.deepEqual(scheduled, cause === "deadline" && !deferred ? [root] : [])
    return result
  }
  assert.equal((await sync()).unpushed.count, 1)
  git(root, ["fetch", "-q", "origin"])
  assert.equal((await sync()).unpushed, undefined, "the worker must verify the unknown count")
  if (cause === "deadline") {
    const head = git(root, ["rev-parse", "origin/main"]).trim()
    updateSyncStatus(root, env, {
      unmerged_saves: [{ url: "https://example.invalid/fixture/desk/pull/1", head, branch: `desk/publish/${head}`, base: "main", since: "2026-01-01T00:00:00Z", local: true }],
    })
    await sync() // The waiting save and the unknown count need only one worker.
    await sync(true)
  }
  assert.ok(git(root, ["rev-list", "--objects", "--all", "--missing=print"]).split("\n").includes(`?${incoming}`))
})

test("runSessionSyncCli requires --root (or the DESK env var) and never throws when both are missing", async () => {
  const io = fakeIo()
  const code = await runSessionSyncCli({ argv: [], env: {}, io, syncFn: async () => { throw new Error("must not be called") } })
  assert.equal(code, 0)
  assert.equal(io.out.length, 0)
  assert.match(io.err[0], /--root.*DESK/u)
})

test("runSessionSyncCli answers an unknown flag with one usage line and exit 2, without syncing", async () => {
  const io = fakeIo()
  const code = await runSessionSyncCli({ argv: ["--bogus", "x"], env: {}, io, syncFn: async () => { throw new Error("must not be called") } })
  assert.equal(code, 2)
  assert.equal(io.out.length, 0)
  assert.match(io.err[0], /^session-sync\.js: .*--bogus.*Fix: .*\n$/u)
})

test("runSessionSyncCli treats an explicit empty --root the same as a missing one", async () => {
  const io = fakeIo()
  const code = await runSessionSyncCli({ argv: ["--root", ""], env: {}, io, syncFn: async () => { throw new Error("must not be called") } })
  assert.equal(code, 0)
  assert.equal(io.out.length, 0)
  assert.match(io.err[0], /--root.*DESK/u)
})

test("runSessionSyncCli falls back to the DESK env var when --root is not passed", async () => {
  const io = fakeIo()
  let seenRoot = null
  const code = await runSessionSyncCli({ argv: [], env: { DESK: "/a/desk" }, io, syncFn: async ({ root }) => { seenRoot = root; return { state: "synced" } } })
  assert.equal(code, 0)
  assert.equal(seenRoot, "/a/desk")
  assert.equal(io.out.length, 0)
})

test("runSessionSyncCli prints nothing for a synced result", async () => {
  const io = fakeIo()
  await runSessionSyncCli({ argv: ["--root", "/a/desk"], env: {}, io, syncFn: async () => ({ state: "synced" }) })
  assert.equal(io.out.length, 0)
  assert.equal(io.err.length, 0)
})

test("runSessionSyncCli prints the diagnostic block for an unresolved result", async () => {
  const io = fakeIo()
  await runSessionSyncCli({
    argv: ["--root", "/a/desk"],
    env: {},
    io,
    syncFn: async () => ({ state: "unresolved", diagnostic: "Desk problem: session-sync — session-start pull did not resolve" }),
  })
  assert.equal(io.out.length, 1)
  assert.match(io.out[0], /^Desk problem: session-sync/u)
})

test("#4384: runSessionSyncCli names what keeps the checkout behind, at once and an hour later", async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "note.md", "one\n", "one")
  git(elsewhere, ["push", "-q"])
  git(desk, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, "note.md", "two\n", "two")
  git(elsewhere, ["push", "-q"])
  await fs.writeFile(path.join(desk, "note.md"), "my draft\n")
  const run = async () => {
    const io = fakeIo()
    await runSessionSyncCli({ argv: ["--root", desk], env: process.env, io, syncFn: options => syncWorkspace({ ...options, scheduleDelivery: () => null }) })
    return io.out.join("")
  }
  const said = since => `Desk ${path.basename(desk)} is 1 commit behind the last fetched origin/main. Local changes have blocked updates since ${since}: note.md.`
  const first = await run()
  assert.ok(first.includes(said(readSyncStatus({ root: desk, env: process.env }).checkout.since)), first)
  const since = new Date(Date.now() - 3_601_000).toISOString()
  updateSyncStatus(desk, process.env, current => ({ checkout: { ...current.checkout, since } }))
  const later = await run()
  assert.ok(later.includes(said(since)), later)
  await fs.writeFile(path.join(desk, "note.md"), "one\n")
  assert.equal(await run(), "")
})

// ---------------------------------------------------------------------------
// scripts/session-sync.js — the one-line CLI entry point itself, run for
// real as a subprocess (the same pattern scripts/tidy-status.js's own test
// uses). A plain repo with no remote settles into "synced" almost
// instantly and prints nothing, so this is a fast, side-effect-free way to
// exercise the actual shipped file's own single statement.
// ---------------------------------------------------------------------------

test("scripts/session-sync.js runs the command line for real, as a subprocess", async () => {
  const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/session-sync.js", import.meta.url))
  const root = await mkPlainRepo()
  await writeAndCommit(root, "seed.md", "seed\n", "seed")
  const stdout = execFileSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8", env: process.env })
  assert.equal(stdout, "")
})

test("installed session sync publishes an archive once the last upstream reader clears (#3571)", async () => {
  const home = await mkTempRoot("desk-archive-session-")
  const mcpRoot = path.join(home, "plugin", "mcp")
  const source = fileURLToPath(new URL("../../../../../plugins/desk/mcp/", import.meta.url))
  for (const entry of ["index.js", "src", "scripts", "package.json", "package-lock.json", "artifacts"]) {
    await fs.cp(path.join(source, entry), path.join(mcpRoot, entry), { recursive: true })
  }
  // Session sync returns before its detached worker. Wait for that worker's exit, not a stale status or the launcher.
  const observe = path.join(home, "observe.mjs")
  await fs.writeFile(observe, `
    import { renameSync, writeFileSync } from "node:fs"
    import { basename } from "node:path"
    if (basename(process.argv[1]) === "file-desk-problem.js") process.exit(0)
    // On Windows the worker waits for its turn as sync-push-turn.js, and then becomes sync-push.js in the same process.
    if (["sync-push.js", "sync-push-turn.js"].includes(basename(process.argv[1]))) {
      const receipt = process.env.WORKER_EXIT
      process.on("exit", code => {
        writeFileSync(receipt + ".tmp", String(code))
        renameSync(receipt + ".tmp", receipt)
      })
    }
  `)
  const installed = {
    ...env, HOME: home, XDG_STATE_HOME: path.join(home, "state"), DESK_RUNTIME_CACHE_DIR: path.join(home, "runtime"),
    DESK_NEWEST_RELEASE: "0", NODE_PATH: "", NODE_OPTIONS: `--no-global-search-paths --import=${pathToFileURL(observe).href}`,
  }
  prepareRuntime({ mcpRoot, env: installed })
  const { origin, cloneA: root } = await mkOriginWithClone()
  const card = "work/case/task.md"
  const archive = "work/_archive/case/task.md"
  const text = readers => `---\ntitle: Example\nstatus: done\nlive_readers: ${readers}\n---\n`
  await fs.mkdir(path.dirname(path.join(root, card)), { recursive: true })
  await writeAndCommit(root, card, text("[]"), "seed task")
  git(root, ["push", "-q"])
  const peer = await mkClone(origin, "peer", { trackMain: true })
  const upstream = (...args) => git(origin, [`--git-dir=${origin}`, ...args])
  const tip = () => upstream("rev-parse", "main").trim()
  const readers = async value => {
    await writeAndCommit(peer, card, text(value), "update readers")
    git(peer, ["push", "-q", "origin", "main"])
    return tip()
  }
  const active = await readers("[importer]")
  await fs.mkdir(path.dirname(path.join(root, archive)), { recursive: true })
  git(root, ["mv", card, archive])
  git(root, ["commit", "-qm", "archive task"])

  async function run(name, entry, options = {}) {
    const receipt = path.join(home, name)
    const script = path.join(mcpRoot, "scripts", entry)
    const args = entry === "session-sync.js" ? [] : ["--debounce-ms", "0"]
    const result = spawnSync(process.execPath, [script, "--root", root, ...args], {
      env: { ...installed, ...options, WORKER_EXIT: receipt }, encoding: "utf8", timeout: 30_000,
    })
    assert.ifError(result.error)
    if (entry === "session-sync.js") assert.equal(result.status, 0, result.stderr)
    const deadline = Date.now() + 30_000
    while (!existsSync(receipt) && Date.now() < deadline) await sleep(25)
    const exit = await fs.readFile(receipt, "utf8")
    const status = readSyncStatus({ root, env: installed })
    assert.equal(exit, status.blocked ? "1" : "0", result.stderr)
    return status
  }
  function held(status, expected) {
    assert.equal(tip(), expected)
    assert.equal(status.blocked, true)
    assert.equal(status.unpushed, 1)
    assert.equal(status.last_delivered_count, 0)
  }
  const waiting = await run("active", "session-sync.js")
  held(waiting, active)
  assert.equal(waiting.reason, "conflict")
  assert.deepEqual(waiting.paths, [card])
  const broken = await readers("[broken")
  await runPushWorker({ root, env: installed, debounceMs: 0, fileProblem: () => assert.fail("invalid YAML is not a Desk defect") })
  const unreadable = readSyncStatus({ root, env: installed })
  held(unreadable, broken)
  assert.equal(unreadable.reason, "task_archive_unreadable_card")
  assert.match(unreadable.error, /invalid YAML/u)
  const cleared = await readers("[]")
  const missing = await run("unavailable", "sync-push.js", { DESK_RUNTIME_CACHE_DIR: path.join(observe, "unwritable") })
  held(missing, cleared)
  assert.equal(missing.reason, "parser_unavailable")
  assert.match(missing.error, /gray-matter/u)
  const delivered = await run("released", "session-sync.js")
  assert.equal(upstream("ls-tree", "-r", "--name-only", "main", "work").trim(), archive)
  assert.equal(upstream("show", `main:${archive}`), text("[]"))
  assert.equal(delivered.unpushed, 0)
  assert.equal(delivered.last_delivered_count, 1)
  assert.equal(upstream("rev-list", "--first-parent", "--count", `${cleared}..main`).trim(), "1")
  const published = tip()
  const repeat = await run("repeat", "sync-push.js")
  assert.equal(tip(), published)
  assert.equal(repeat.last_push_at, delivered.last_push_at)
  assert.equal(repeat.unpushed, 0)
})

test("archive replay distinguishes a failed card read from a failed parser load", () => {
  const card = "work/case/task.md"
  const entry = { status: 0, stdout: `100644 blob ${"a".repeat(40)}\t${card}\0` }
  const check = result => protectedArchivePaths(args => args[0] === "ls-tree" ? entry : result, "HEAD", [card, "work/_archive/case/task.md"], "", () => null)[0].code
  assert.equal(check({ status: 0, stdout: "", error: { code: "ETIMEDOUT" } }), "task_archive_unreadable_card")
  assert.equal(check({ status: 0, stdout: "---\nlive_readers: []\n---\n" }), "parser_unavailable")
})

test("a mixed replay tries the parser once and can recover on the next replay (#3571)", async () => {
  const { origin, cloneA: root } = await mkOriginWithClone()
  const text = title => `---\ntitle: ${title}\nlive_readers: []\n---\n`
  const cards = ["work/a/task.md", "work/b/task.md"]
  for (const card of cards) {
    await fs.mkdir(path.dirname(path.join(root, card)), { recursive: true })
    await writeAndCommit(root, card, text("done"), "seed task")
  }
  await writeAndCommit(root, "note.md", text("base"), "seed note")
  git(root, ["push", "-q"])
  const peer = await mkClone(origin, "peer", { trackMain: true })
  await writeAndCommit(peer, "note.md", text("upstream"), "change note upstream")
  git(peer, ["push", "-q", "origin", "main"])
  git(root, ["fetch", "-q"])
  await fs.mkdir(path.join(root, "work/_archive"))
  for (const folder of ["a", "b"]) {
    git(root, ["mv", `work/${folder}`, `work/_archive/${folder}`])
    git(root, ["commit", "-qm", `archive ${folder}`])
  }
  await writeAndCommit(root, "note.md", text("local"), "change note locally")
  const commits = git(root, ["rev-list", "--reverse", "origin/main..HEAD"]).trim().split("\n")
  const run = runner(spawnSync, root)
  const paths = deliveryPaths({ root, env })
  let attempts = 0
  const loadParser = () => {
    if (++attempts === 1) throw new Error("no runtime pack")
    ensureBootDependencies({ mcpRoot: fileURLToPath(new URL("../../../../../plugins/desk/mcp/", import.meta.url)), env })
    return loadGrayMatter()
  }
  const build = () => replay({ git: run, spawnGit: spawnSync, paths, onto: "origin/main", commits, prefix: "", unread: [], loadParser })
  try {
    const blocked = build()
    assert.equal(attempts, 1)
    assert.deepEqual(blocked.replayed, [])
    assert.deepEqual(blocked.skipped.map(skip => skip.paths), [[cards[0]], [cards[1]], ["note.md"]])
    for (const skip of blocked.skipped) assert.equal(skip.reason, "parser_unavailable")
    const recovered = build()
    assert.equal(attempts, 2)
    assert.deepEqual(recovered.replayed, commits)
    assert.deepEqual(recovered.skipped, [])
  } finally {
    removeWorktree(run, paths)
  }
})

// Boot starts its network checks before the sync and times them with timers. A pull that blocked the event loop held
// those timers back until it returned, and then a check that had long finished read as timed out.
test("syncWorkspace: a slow pull leaves the event loop running", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkClone(origin, "b", { trackMain: true })
  await writeAndCommit(cloneA, "more.md", "more\n", "more")
  git(cloneA, ["push", "-q", "origin", "main"])
  git(cloneB, ["config", "remote.origin.uploadpack", "sleep 1; git-upload-pack"])
  let ticks = 0
  const ticker = setInterval(() => { ticks += 1 }, 50)
  try {
    const result = await syncWorkspace({ scheduleDelivery: noDelivery, root: cloneB, env: {} })
    assert.equal(result.state, "synced")
  } finally {
    clearInterval(ticker)
  }
  assert.ok(ticks >= 5, `the event loop ran during the pull (${ticks} ticks)`)
  assert.ok(existsSync(path.join(cloneB, "more.md")))
})

test("spawnGitAsync: spawnSync's result shape for an exit, a timeout and a spawn failure", async () => {
  const done = await spawnGitAsync(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], { timeout: 10000 })
  assert.deepEqual(done, { status: 3, signal: null, stdout: "out", stderr: "err" })
  const slow = await spawnGitAsync(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { timeout: 50 })
  assert.equal(slow.status, null)
  assert.equal(slow.signal, "SIGTERM")
  assert.equal(slow.error.code, "ETIMEDOUT")
  const missing = await spawnGitAsync(path.join(os.tmpdir(), "no-such-git-binary"), [], { timeout: 1000 })
  assert.equal(missing.status, null)
  assert.equal(missing.error.code, "ENOENT")
})

test("syncWorkspace reports sync_deadline_exceeded when the budget runs out during the fetch", async () => {
  const { cloneA } = await mkOriginWithClone()
  let reads = 0
  const now = () => {
    if (!new Error().stack.includes("at remaining (")) return 0
    reads += 1
    return reads <= 2 ? 0 : 999_999
  }
  const result = await syncWorkspace({ scheduleDelivery: noDelivery, root: cloneA, env, now })
  assert.equal(result.state, "unresolved")
  assert.match(result.diagnostic, /sync_deadline_exceeded/u)
})

test("syncWorkspace names an untracked file in the way of what was delivered, and leaves it untouched", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkClone(origin, "b", { trackMain: true })
  await writeAndCommit(cloneB, "card.md", "theirs\n", "b card")
  git(cloneB, ["push", "-q", "origin", "main"])
  writeFileSync(path.join(cloneA, "card.md"), "mine\n")

  const result = await syncWorkspace({ scheduleDelivery: noDelivery, root: cloneA, env })
  assert.equal(result.state, "unresolved")
  assert.match(result.diagnostic, /card\.md/u)
  assert.equal(await fs.readFile(path.join(cloneA, "card.md"), "utf8"), "mine\n")
})

test("syncWorkspace still schedules settlement for a waiting save when local changes hold the checkout behind", async () => {
  const { origin, cloneA } = await mkOriginWithClone()
  const cloneB = await mkClone(origin, "b", { trackMain: true })
  await writeAndCommit(cloneB, "card.md", "theirs\n", "b card")
  git(cloneB, ["push", "-q", "origin", "main"])
  const remoteHead = git(cloneB, ["rev-parse", "HEAD"]).trim()
  writeFileSync(path.join(cloneA, "card.md"), "mine\n")
  updateSyncStatus(cloneA, env, {
    unmerged_saves: [{ url: "https://github.com/example/desk/pull/1", head: remoteHead, branch: `desk/publish/${remoteHead}`, base: "main", since: "2026-01-01T00:00:00Z", local: true }],
  })

  const scheduled = []
  const result = await syncWorkspace({ scheduleDelivery: (args) => scheduled.push(args), root: cloneA, env })
  assert.equal(result.state, "unresolved")
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].debounceMs, 0)
})

