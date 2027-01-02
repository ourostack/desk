// The launcher a wake runner calls: it fetches the release branch into a copy per release, and without one resolves the released Desk through Agency's plugin cache, falls back to the last good path and says so.
import assert from "node:assert/strict"
import { spawn as spawnAsync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTree } from "../_remove_tree.js"
import { offerRecord } from "./_remote_offer.js"
import { ackWake, installLauncher, pollDrains, wakeId } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { launch, makeGit, withCallbackReceipt } from "../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs"

const SPEC = (channel) => `copilot:github:ourostack/desk:plugins/desk@${channel}`

// A fake Agency cache: `entries` is [dir_name, spec, fetched_at, hasScript].
function cacheOf(root, entries) {
  const cache = path.join(root, "cache")
  const index = { entries: {} }
  for (const [dir, spec, fetched, hasScript] of entries) {
    index.entries[`${spec}#${dir}`] = { spec, dir_name: dir, ...(fetched === undefined ? {} : { fetched_at: fetched }) }
    if (hasScript) {
      mkdirSync(path.join(cache, "entries", dir, "mcp", "scripts"), { recursive: true })
      writeFileSync(path.join(cache, "entries", dir, "mcp", "scripts", "drains.js"), "")
    }
  }
  mkdirSync(cache, { recursive: true })
  writeFileSync(path.join(cache, "cache_index.json"), JSON.stringify(index))
  return cache
}

const offline = () => ({ status: 1, stderr: "offline\n" })

test("the issue poll shares its two minutes with release lookup and can still run from cache", async t => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["latest", SPEC("release"), 1, true]])
  const start = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now: start })
  let cloneBudget
  const result = run(root, cache, { git: ([command], timeout) => {
    if (command === "ls-remote") {
      t.mock.timers.tick(18_000)
      return { status: 0, stdout: "a".repeat(40) }
    }
    cloneBudget = timeout
    return offline()
  } })
  assert.equal(result.status, 0)
  assert.ok(cloneBudget > 0 && cloneBudget + 18_000 < 120_000)
  assert.equal(result.calls[0][2].env.DESK_DRAINS_POLL_STARTED_AT, String(start))
})

test("a relays poll shares its two minutes with release lookup too, and knows when its runner started it", async t => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["latest", SPEC("release"), 1, true]])
  const start = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now: start })
  let cloneBudget
  const result = run(root, cache, { argv: ["relays", "poll"], output: '{"status":[]}', git: ([command], timeout) => {
    if (command === "ls-remote") {
      t.mock.timers.tick(18_000)
      return { status: 0, stdout: "a".repeat(40) }
    }
    cloneBudget = timeout
    return offline()
  } })
  assert.equal(result.status, 0)
  assert.ok(cloneBudget > 0 && cloneBudget + 18_000 < 120_000)
  assert.equal(result.calls[0][2].env.DESK_DRAINS_POLL_STARTED_AT, String(start))
  assert.equal(result.calls[0][2].env.DESK_DRAINS_RUNNER, undefined)
})

function run(root, cache, extra = {}) {
  const calls = []
  const err = []
  const status = launch({
    argv: extra.argv ?? ["poll"],
    env: { XDG_STATE_HOME: path.join(root, "state"), AGENCY_PLUGIN_CACHE: cache, ...extra.env },
    home: root,
    git: Object.hasOwn(extra, "git") ? extra.git : offline,
    spawn: extra.spawn ?? ((...args) => { calls.push(args); return { status: extra.status === undefined ? 0 : extra.status, stdout: extra.output ?? '{"wakes":[]}', error: extra.error } }),
    stdout: { write: (text) => extra.printed?.(text) },
    stderr: { write: (text) => err.push(text) },
    execPath: "/node",
    now: extra.now ?? (() => new Date("2026-11-13T22:00:00Z")),
  })
  const dir = path.join(root, "state", "ouroboros-skills", "desk", "drains")
  return { status, calls, err, lastGood: path.join(dir, "last-good-script"), log: path.join(dir, "resolve.log") }
}

test("runs the newest released entry that has the script, ignoring other channels and entries without it, and remembers the path", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [
    ["old", SPEC("release"), 100, true],
    ["newest-without-script", SPEC("release"), 300, false],
    ["new", "claude:github:ourostack/desk:plugins/desk@release", 200, true],
    ["main", SPEC("main"), 400, true],
    ["unstamped", SPEC("release"), undefined, true],
    ["also-unstamped", SPEC("release"), undefined, true],
    ["oldest", SPEC("release"), 50, true],
  ])
  const r = run(root, cache)
  const wanted = path.join(cache, "entries", "new", "mcp", "scripts", "drains.js")
  assert.equal(r.status, 0)
  assert.equal(r.calls.length, 1)
  assert.deepEqual(r.calls[0].slice(0, 2), ["/node", [wanted, "poll"]])
  assert.equal(r.calls[0][2].windowsHide, true)
  assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, process.env.DESK_DRAINS_RELEASE)
  assert.equal(readFileSync(r.lastGood, "utf8"), `${wanted}\n`)
  assert.deepEqual(r.err, [])
  // The same path again leaves the record alone; a different one replaces it.
  assert.equal(run(root, cache).status, 0)
  assert.equal(readFileSync(r.lastGood, "utf8"), `${wanted}\n`)
  const newer = cacheOf(root, [["newer", SPEC("release"), 900, true]])
  run(root, newer)
  assert.equal(readFileSync(r.lastGood, "utf8"), `${path.join(newer, "entries", "newer", "mcp", "scripts", "drains.js")}\n`)
})

test("passes the script's exit status on, and treats a script that never ran as a failure", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["a", SPEC("release"), 1, true]])
  assert.equal(run(root, cache, { status: 3 }).status, 3)
  assert.equal(run(root, cache, { status: null }).status, 1)
})

test("falls back to the last good path when the cache cannot be read, and logs one line to stderr and resolve.log", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const good = cacheOf(root, [["a", SPEC("release"), 1, true]])
  const first = run(root, good)
  const script = path.join(good, "entries", "a", "mcp", "scripts", "drains.js")
  for (const broken of [path.join(root, "no-cache"), cacheOf(path.join(root, "x"), [["m", SPEC("main"), 1, true]])]) {
    const r = run(root, broken)
    assert.equal(r.status, 0)
    assert.deepEqual(r.calls[0].slice(0, 2), ["/node", [script, "poll"]])
    assert.equal(r.err.length, 1)
    assert.ok(r.err[0].startsWith("2026-11-13T22:00:00.000Z release-unresolved: could not resolve the released Desk ("), r.err[0])
    assert.ok(r.err[0].endsWith(`); using the last good path ${script}\n`), r.err[0])
  }
  assert.equal(readFileSync(first.log, "utf8").split("\n").filter(Boolean).length, 2)
})

test("an index with no entries is an unresolved Desk, not a crash", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = path.join(root, "cache")
  mkdirSync(cache, { recursive: true })
  writeFileSync(path.join(cache, "cache_index.json"), "{}")
  const r = run(root, cache)
  assert.equal(r.status, 1)
  assert.match(r.err[0], /no released Desk entry.*no last good path/u)
})

test("stops with a failure when there is no last good path, or it no longer exists", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const none = run(root, path.join(root, "no-cache"))
  assert.equal(none.status, 1)
  assert.match(none.err[0], /no last good path/u)
  assert.deepEqual(none.calls, [])
  writeFileSync(none.lastGood, `${path.join(root, "gone.js")}\n`)
  const gone = run(root, path.join(root, "no-cache"))
  assert.equal(gone.status, 1)
  assert.deepEqual(gone.calls, [])
})

test("state lives under XDG_STATE_HOME when it is an absolute path, else under the home folder, and the defaults are the real environment", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["a", SPEC("release"), 1, true]])
  const calls = []
  const spawn = (...args) => { calls.push(args); return { status: 0 } }
  for (const XDG_STATE_HOME of ["relative", undefined]) {
    launch({ argv: [], env: { XDG_STATE_HOME, AGENCY_PLUGIN_CACHE: cache }, home: root, spawn, git: offline })
    assert.ok(existsSync(path.join(root, ".local", "state", "ouroboros-skills", "desk", "drains", "last-good-script")))
  }
  // Every default: this process's environment, home folder, stderr and node.
  const home = process.env.HOME
  const defaultCache = path.join(home, ".local", "agency", "plugins", "cache")
  assert.equal(existsSync(defaultCache), false)
  const quiet = process.stderr.write
  process.stderr.write = () => true
  try {
    assert.equal(launch({ argv: [], spawn, git: offline }), 1)
    cacheOf(path.join(home, ".local", "agency", "plugins"), [["a", SPEC("release"), 1, true]])
    assert.equal(launch({ argv: ["status"], spawn, git: offline }), 0)
  } finally {
    process.stderr.write = quiet
  }
  // The real spawn, on a script that does nothing.
  assert.equal(launch({ argv: [], env: { XDG_STATE_HOME: path.join(root, "real"), AGENCY_PLUGIN_CACHE: cache }, home: root, git: offline }), 0)
  assert.equal(calls.at(-1)[0], process.execPath)
  assert.deepEqual(calls.at(-1)[1].slice(1), ["status"])
})

test("the installed copy runs as a program: it finds the released script and passes its output and status through", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = path.join(root, "cache")
  mkdirSync(path.join(cache, "entries", "r", "mcp", "scripts"), { recursive: true })
  writeFileSync(path.join(cache, "entries", "r", "mcp", "scripts", "drains.js"), "console.log(JSON.stringify(process.argv.slice(2))); process.exit(4)\n")
  writeFileSync(path.join(cache, "cache_index.json"), JSON.stringify({ entries: { a: { spec: SPEC("release"), dir_name: "r", fetched_at: 1 } } }))
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state"), AGENCY_PLUGIN_CACHE: cache, DESK_DRAINS_RELEASE_URL: path.join(root, "no-such-repo") }
  const { path: installed } = installLauncher({ env })
  const result = spawnSync(process.execPath, [installed, "poll", "--x"], { encoding: "utf8", env })
  assert.equal(result.status, 4, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), ["poll", "--x"])
  assert.equal(fileURLToPath(new URL(`file://${installed}`)), installed)
})

// A real git repository standing in for ourostack/desk: a `release` branch holding plugins/desk, committed on demand.
function releaseRepo(root, { script = true, body = "" } = {}) {
  const repo = path.join(root, "desk-remote")
  mkdirSync(repo, { recursive: true })
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git("init", "--quiet")
  git("checkout", "--quiet", "-b", "release")
  let n = 0
  const commit = (version) => {
    mkdirSync(path.join(repo, "plugins", "desk", "mcp", "scripts"), { recursive: true })
    writeFileSync(path.join(repo, "plugins", "desk", "plugin.json"), JSON.stringify({ name: "desk", version }))
    if (script) writeFileSync(path.join(repo, "plugins", "desk", "mcp", "scripts", "drains.js"), `// ${version}\n${body}`)
    mkdirSync(path.join(repo, "other"), { recursive: true })
    writeFileSync(path.join(repo, "other", "file.txt"), `${++n}\n`)
    git("add", "-A")
    git("commit", "--quiet", "-m", `Release Desk ${version}`)
    return git("rev-parse", "HEAD")
  }
  return { repo, commit }
}

test("fetches the release branch into its own copy, runs it, and fetches again only when the branch moved", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  const first = commit("3.2.122")
  const cache = path.join(root, "no-cache")
  const dir = path.join(root, "state", "ouroboros-skills", "desk", "drains")
  const script = path.join(dir, "releases", first, "plugins", "desk", "mcp", "scripts", "drains.js")
  const seen = []
  const go = (extra = {}) => {
    const r = run(root, cache, { env: { DESK_DRAINS_RELEASE_URL: repo }, git: extra.git, status: 0 })
    seen.push(r.calls[0][2].env.DESK_DRAINS_RELEASE)
    return r
  }
  // The default git: the real one, against the local repository.
  let r = go()
  assert.deepEqual(r.calls[0].slice(0, 2), ["/node", [script, "poll"]])
  assert.deepEqual(r.err, [])
  assert.equal(readFileSync(script, "utf8"), "// 3.2.122\n")
  assert.equal(existsSync(path.join(dir, "releases", first, "other")), false, "only plugins/desk is checked out")
  // Unchanged: one probe, nothing fetched.
  const verbs = []
  const counting = (args, ms) => { verbs.push(args.find((arg) => ["ls-remote", "rev-parse", "clone"].includes(arg))); return spawnSync("git", args, { encoding: "utf8", timeout: ms }) }
  r = go({ git: counting })
  assert.deepEqual(verbs, ["ls-remote"])
  // A new release is a new copy.
  const second = commit("3.2.123")
  const source = path.join(repo, ".git", "objects", second.slice(0, 2), second.slice(2))
  let links
  r = go({ git: (args, ms) => {
    const result = spawnSync("git", args, { encoding: "utf8", timeout: ms })
    if (args[0] === "clone") links = fs.statSync(source).nlink
    return result
  } })
  assert.equal(links, 1, "the staged copy must not share its commit object with the local source")
  assert.equal(readFileSync(r.calls[0][1][0], "utf8"), "// 3.2.123\n")
  assert.equal(existsSync(script), false, "the unused previous release is reclaimed")
  assert.deepEqual(seen, [first, first, second])
  assert.equal(existsSync(r.lastGood), false, "the Agency cache is never consulted while the own copy works")
})

test("when GitHub cannot be asked, the own copy runs and one line says so", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  const sha = commit("3.2.122")
  const cache = path.join(root, "no-cache")
  const base = { env: { DESK_DRAINS_RELEASE_URL: repo }, git: undefined }
  run(root, cache, base)
  const r = run(root, cache, { ...base, git: (args, ms) => (args.includes("ls-remote") ? { status: 1, stderr: "could not resolve host\n" } : spawnSync("git", args, { encoding: "utf8", timeout: ms })) })
  assert.equal(r.status, 0)
  assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, sha)
  assert.equal(r.err.length, 1)
  assert.ok(r.err[0].endsWith(`fetch-failed: could not fetch the released Desk (could not resolve host); using the copy from ${sha.slice(0, 8)}\n`), r.err[0])
  assert.equal(readFileSync(r.log, "utf8"), r.err[0])
})

test("with no clone and no GitHub, the Agency cache is used and the line gives both reasons; every way git can fail has a reason", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["a", SPEC("release"), 1, true]])
  const asked = []
  const fails = [
    [(args) => { asked.push(args); return { status: 1, stderr: "fatal: unable to access\nmore\n" } }, "fatal: unable to access"],
    [() => ({ status: null, error: new Error("spawn git ENOENT") }), "spawn git ENOENT"],
    [() => ({ status: null, error: new Error("spawnSync git ETIMEDOUT") }), "spawnSync git ETIMEDOUT"],
    [() => ({ status: 1, stderr: "\n", error: new Error("spawn git EACCES") }), "spawn git EACCES"],
    [() => ({ status: 1, stderr: "" }), "git failed"],
    [() => ({ status: 0, stdout: "" }), "the release branch was not found"],
  ]
  for (const [git, reason] of fails) {
    const r = run(root, path.join(root, "nope"), { git })
    assert.equal(r.status, 1)
    assert.ok(r.err[0].includes(`(${reason}; `), r.err[0])
  }
  assert.deepEqual(asked[0].slice(0, 3), ["ls-remote", "https://github.com/ourostack/desk.git", "refs/heads/release"])
  assert.equal(run(root, cache).status, 0)
})

test("a release branch without the script is not run; the Agency cache is", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root, { script: false })
  commit("3.2.122")
  const cache = cacheOf(root, [["a", SPEC("release"), 1, true]])
  const r = run(root, cache, { env: { DESK_DRAINS_RELEASE_URL: repo }, git: undefined })
  assert.deepEqual(r.calls[0].slice(0, 2), ["/node", [path.join(cache, "entries", "a", "mcp", "scripts", "drains.js"), "poll"]])
  assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, process.env.DESK_DRAINS_RELEASE)
  // With the cache gone too, the line has only the cache's reason: the fetch itself worked.
  const broken = run(root, path.join(root, "nope"), { env: { DESK_DRAINS_RELEASE_URL: repo }, git: undefined })
  assert.equal(broken.status, 0)
  assert.match(broken.err[0], /release-unresolved: could not resolve the released Desk \(ENOENT/u)
})

test("a git that cannot find git-remote-https is retried with the helper directory beside a git on PATH, then without GIT_EXEC_PATH", () => {
  const missing = { status: 128, stderr: "git: 'remote-https' is not a git command. See 'git --help'.\n" }
  const helper = path.join("/cache/bin", "..", "libexec", "git-core")
  const seen = []
  const spawn = (cmd, args, options) => { seen.push(options.env.GIT_EXEC_PATH); return options.env.GIT_EXEC_PATH === helper ? { status: 0, stdout: "ok" } : missing }
  const exists = (file) => file === path.join(helper, "git-remote-http")
  // The background caller has the git on PATH but no GIT_EXEC_PATH.
  assert.equal(makeGit(spawn, { PATH: ["/usr/bin", "/cache/bin"].join(path.delimiter) }, exists)(["ls-remote"], 5).stdout, "ok")
  assert.deepEqual(seen, [undefined, helper])
  // A stale inherited value is replaced, and with no helper directory anywhere it is dropped as the last resort.
  seen.length = 0
  const none = (cmd, args, options) => { seen.push(options.env.GIT_EXEC_PATH); return options.env.GIT_EXEC_PATH ? missing : { status: 0, stdout: "own" } }
  assert.equal(makeGit(none, { PATH: "/usr/bin", GIT_EXEC_PATH: "/gone" }, () => false)([], 5).stdout, "own")
  assert.deepEqual(seen, ["/gone", undefined])
  // Still failing after every retry: the last failure is returned. Other failures and successes run once.
  assert.equal(makeGit(() => missing, { PATH: "/usr/bin" }, () => false)([], 5).status, 128)
  seen.length = 0
  assert.equal(makeGit((c, a, o) => { seen.push(1); return { status: 1, stderr: "offline\n" } }, { PATH: "/x" }, () => true)([], 5).status, 1)
  assert.equal(makeGit((c, a, o) => { seen.push(2); return { status: 0 } }, { PATH: "/x" }, () => true)([], 5).status, 0)
  assert.equal(seen.length, 2)
  // The default environment has a PATH.
  assert.equal(makeGit(() => ({ status: 0 }), {}, () => true)([], 5).status, 0)
})

test("when no Git helper directory works, the launcher reports the missing HTTPS helper", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  const first = commit("3.2.122")
  const cache = path.join(root, "none")
  run(root, cache, { env: { DESK_DRAINS_RELEASE_URL: repo }, git: undefined })
  let attempts = 0
  const git = makeGit(() => {
    attempts++
    return { status: 128, stderr: "git: 'remote-https' is not a git command. See 'git --help'.\nfatal: private details\n" }
  }, { PATH: "/private/bin" }, () => true)
  const r = run(root, cache, { git })
  assert.equal(attempts, 3)
  assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, first)
  assert.equal(r.err.length, 1)
  assert.equal(readFileSync(r.log, "utf8"), r.err[0])
  assert.match(r.err[0], /fetch-failed: .*git ls-remote exited 128: .*git-remote-https.*GIT_EXEC_PATH/u)
  assert.doesNotMatch(r.err[0], /private/u)
})

test("within a minute of the last look the current copy runs with no git call", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  commit("3.2.122")
  const env = { DESK_DRAINS_RELEASE_URL: repo }
  run(root, path.join(root, "none"), { env, git: undefined, now: () => new Date() })
  const again = run(root, path.join(root, "none"), { env, git: () => assert.fail("no git call expected"), now: () => new Date() })
  assert.deepEqual([again.status, again.err], [0, []])
})

test("a peer refreshing last-fetch cannot make an old copy look fresh", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  commit("3.2.122")
  const cache = path.join(root, "none")
  const options = { env: { DESK_DRAINS_RELEASE_URL: repo }, git: undefined }
  const dir = path.dirname(run(root, cache, options).log)
  const old = new Date(Date.now() - 120_000)
  utimesSync(path.join(dir, "last-fetch"), old, old)
  const second = commit("3.2.123")
  let peer
  const reader = run(root, cache, { ...options, now: () => {
    peer ??= run(root, cache, options)
    return new Date()
  } })
  for (const r of [peer, reader]) {
    assert.deepEqual(r.err, [])
    assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, second)
    assert.equal(readFileSync(r.calls[0][1][0], "utf8"), "// 3.2.123\n")
  }
})

test("a runner that may not replace last-fetch runs the new release quietly and removes no copy; any other failure is reported", async (t) => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  commit("3.2.122")
  const env = { DESK_DRAINS_RELEASE_URL: repo }
  const start = () => run(root, path.join(root, "none"), { env, git: undefined })
  start()
  const first = readFileSync(path.join(root, "state", "ouroboros-skills", "desk", "drains", "last-fetch"), "utf8")
  commit("3.2.123")
  const rename = fs.renameSync
  let code = "EPERM"
  t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(to) === "last-fetch") throw Object.assign(new Error(`${code}: rename refused`), { code })
    return rename(from, to)
  })
  syncBuiltinESMExports()
  const restore = () => { t.mock.restoreAll(); syncBuiltinESMExports() }
  t.after(restore)
  const refused = start()
  const releases = () => readdirSync(path.join(path.dirname(refused.log), "releases"))
  assert.deepEqual(refused.err, [])
  assert.notEqual(refused.calls[0][2].env.DESK_DRAINS_RELEASE, first)
  assert.equal(releases().length, 2)
  code = "EIO"
  assert.match(start().err[0], /fetch-failed: .*EIO/u)
  restore()
  assert.deepEqual(start().err, [])
  assert.equal(releases().length, 1)
})

test("a failed clone reports its error after warnings and keeps the previous release even if a peer published", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  const first = commit("3.2.122")
  const cache = path.join(root, "none")
  const env = { DESK_DRAINS_RELEASE_URL: repo }
  const start = () => run(root, cache, { env, git: undefined })
  const dir = path.dirname(start().log)
  const second = commit("3.2.123")
  const git = (args, ms) => {
    if (args[0] !== "clone") return spawnSync("git", args, { encoding: "utf8", timeout: ms })
    assert.equal(start().calls[0][2].env.DESK_DRAINS_RELEASE, second)
    mkdirSync(args.at(-1))
    writeFileSync(path.join(args.at(-1), "partial"), "")
    return { status: 128, stderr: "warning: --depth is ignored in local clones; use file:// instead.\r\nwarning: --filter is ignored\r\nfatal: hardlink different from source at 'C:/private/objects/file'\r\nhint: https://example.invalid/private\r\n" }
  }
  const r = run(root, cache, { env, git })
  assert.equal(r.status, 0)
  assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, first)
  assert.equal(readFileSync(r.calls[0][1][0], "utf8"), "// 3.2.122\n")
  assert.equal(readFileSync(path.join(dir, "last-fetch"), "utf8"), second)
  assert.deepEqual(readdirSync(path.join(dir, "releases")).sort(), [first, second].sort())
  assert.deepEqual(readdirSync(path.join(dir, "runners")), [])
  assert.equal(r.err.length, 1)
  assert.equal(readFileSync(r.log, "utf8"), r.err[0])
  assert.match(r.err[0], /fetch-failed: .*git clone exited 128: fatal: hardlink different from source.*; using the copy from [a-f0-9]{8}\n$/u)
  assert.doesNotMatch(r.err[0], /warning|private|example\.invalid/u)
})

test("the Git failure line names the cause without copying private paths, remotes or unrecognised text", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = path.join(root, "none")
  const { repo, commit } = releaseRepo(root)
  const first = commit("3.2.122")
  run(root, cache, { env: { DESK_DRAINS_RELEASE_URL: repo }, git: undefined })
  const second = commit("3.2.123")
  for (const [detail, reason] of [
    ["error: failed to copy file to 'C:/private/file': Permission denied\nfatal: unable to checkout working tree", "error: failed to copy file: Permission denied"],
    ["fatal: unable to access 'https://private@example.invalid/': Could not resolve host: example.invalid", "fatal: unable to access: Could not resolve host"],
    [`fatal: ${"private".repeat(1000)}\r\nhint: token=private`, ""],
  ]) {
    const git = (args) => args[0] === "ls-remote" ? { status: 0, stdout: second } : { status: 128, stderr: `warning: private\r\n${detail}\n` }
    const r = run(root, cache, { git })
    assert.equal(r.calls[0][2].env.DESK_DRAINS_RELEASE, first)
    assert.equal(r.err.length, 1)
    assert.ok(r.err[0].endsWith(`(git clone exited 128${reason ? `: ${reason}` : ""}); using the copy from ${first.slice(0, 8)}\n`))
    assert.ok(r.err[0].length < 240)
    assert.doesNotMatch(r.err[0], /private|example\.invalid/u)
  }
})

test("a failed first clone reports one safe line whether the Agency cache, a saved script or neither is available", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const absent = path.join(root, "private-cache")
  const cache = cacheOf(root, [["private-entry", SPEC("release"), 1, true]])
  const git = (args) => args[0] === "ls-remote"
    ? { status: 0, stdout: "a".repeat(40) }
    : { status: 128, stderr: "warning: private\nfatal: hardlink different from source at 'C:/private/file'\n" }
  const none = run(root, absent, { git })
  const cached = run(root, cache, { git })
  const saved = run(root, absent, { git })
  assert.deepEqual([none.status, cached.status, saved.status], [1, 0, 0])
  assert.deepEqual(none.calls, [])
  const script = path.join(cache, "entries", "private-entry", "mcp", "scripts", "drains.js")
  for (const r of [cached, saved]) assert.deepEqual(r.calls[0][1], [script, "poll"])
  for (const r of [none, cached, saved]) {
    assert.equal(r.err.length, 1)
    assert.match(r.err[0], /git clone exited 128: fatal: hardlink different from source/u)
    assert.doesNotMatch(r.err[0], /private|[\\/]/u)
  }
  assert.match(none.err[0], /release-unresolved: .*no last good path/u)
  assert.match(cached.err[0], /fetch-failed: .*using the Agency cache/u)
  assert.match(saved.err[0], /release-unresolved: .*using the last good/u)
  assert.equal(readFileSync(cached.log, "utf8"), [...none.err, ...cached.err, ...saved.err].join(""))
})

test("runners that find a new release together all run it, with no stray line and nothing left behind", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const body = `console.log(JSON.stringify([process.env.DESK_DRAINS_RELEASE, require("../../plugin.json").version]))\n`
  const { repo, commit } = releaseRepo(root, { body })
  const first = commit("3.2.122")
  const dir = path.join(root, "state", "ouroboros-skills", "desk", "drains")
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state"), DESK_DRAINS_RELEASE_URL: repo, AGENCY_PLUGIN_CACHE: path.join(root, "none") }
  assert.equal(launch({ argv: ["poll"], env, home: root, spawn: () => ({ status: 0, stdout: '{"wakes":[]}' }), stdout: { write() {} } }), 0)
  assert.equal(readFileSync(path.join(dir, "last-fetch"), "utf8"), first)
  const old = new Date(Date.now() - 120_000)
  utimesSync(path.join(dir, "last-fetch"), old, old)
  // The shared clone and lock of an earlier Desk go too.
  mkdirSync(path.join(dir, "desk-release"))
  mkdirSync(path.join(dir, "fetch.lock"))
  // Enough loose objects for one local clone to still be linking while a peer removes its staging metadata.
  for (let j = 0; j < 200; ++j) writeFileSync(path.join(repo, "other", `${j}.txt`), `${j}\n`)
  const second = commit("3.2.123")
  const launcher = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs", import.meta.url))
  const runs = Array.from({ length: 8 }, () => new Promise((resolve) => {
    let err = ""
    let out = ""
    const child = spawnAsync(process.execPath, [launcher, "poll"], { env, windowsHide: true })
    child.stderr.on("data", (d) => { err += d })
    child.stdout.on("data", (d) => { out += d })
    child.on("close", (status) => resolve({ status, err, out }))
  }))
  for (const { status, err, out } of await Promise.all(runs)) {
    assert.deepEqual([status, err], [0, ""])
    assert.equal(out, `${JSON.stringify([second, "3.2.123"])}\n`)
  }
  const release = readFileSync(path.join(dir, "last-fetch"), "utf8")
  assert.equal(release, second)
  assert.equal(readFileSync(path.join(dir, "releases", release, "plugins", "desk", "mcp", "scripts", "drains.js"), "utf8"), `// 3.2.123\n${body}`)
  assert.equal(existsSync(path.join(dir, "releases", release, ".git")), false)
  assert.deepEqual(readdirSync(path.join(dir, "releases")).filter((name) => name.endsWith(".tmp")), [])
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), [])
  assert.deepEqual(readdirSync(path.join(dir, "runners")), [])
  assert.equal(existsSync(path.join(dir, "resolve.log")), false)
  utimesSync(path.join(dir, "last-fetch"), old, old)
  assert.equal(launch({ argv: ["poll"], env, home: root, spawn: () => ({ status: 0, stdout: '{"wakes":[]}' }), stdout: { write() {} } }), 0)
  assert.deepEqual(readdirSync(dir).sort(), ["last-fetch", "releases", "runners"])
  assert.deepEqual(readdirSync(path.join(dir, "releases")), [release])
})

test("a selected release stays intact until its runner exits, then the next refresh reclaims it", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  const first = commit("3.2.122")
  const cache = path.join(root, "none")
  const env = { XDG_STATE_HOME: path.join(root, "state"), DESK_DRAINS_RELEASE_URL: repo, AGENCY_PLUGIN_CACHE: cache }
  const seeded = run(root, cache, { env, git: undefined, now: () => new Date() })
  const dir = path.dirname(seeded.log)
  const old = new Date(Date.now() - 120_000)
  let selected
  let second
  const status = launch({
    argv: ["poll"], env, home: root, stdout: { write() {} },
    spawn: (_node, [script], options) => {
      selected = script
      assert.equal(options.env.DESK_DRAINS_RELEASE, first)
      second = commit("3.2.123")
      utimesSync(path.join(dir, "last-fetch"), old, old)
      const updated = run(root, cache, { env, git: undefined, now: () => new Date() })
      assert.equal(updated.status, 0, updated.err.join(""))
      assert.equal(updated.calls[0][2].env.DESK_DRAINS_RELEASE, second)
      assert.equal(readFileSync(script, "utf8"), "// 3.2.122\n", "a pending spawn must not see its sibling's checkout")
      return { status: 0, stdout: '{"wakes":[]}' }
    },
  })
  assert.equal(status, 0)
  utimesSync(path.join(dir, "last-fetch"), old, old)
  assert.equal(run(root, cache, { env, git: undefined, now: () => new Date() }).status, 0)
  assert.equal(existsSync(selected), false, "an idle refresh reclaims the unused release")
})

async function copies() {
  const root = await mkTempRoot("desk-launcher-")
  const dir = path.join(root, "state", "ouroboros-skills", "desk", "drains")
  const records = path.join(root, "Library", "Caches", "shepherd", "remote-wakes")
  const script = (sha) => path.join(dir, "releases", sha, "plugins", "desk", "mcp", "scripts", "drains.js")
  let head
  const commit = digit => (head = digit.repeat(40))
  const git = (args) => {
    if (args[0] === "clone") {
      const file = script(path.basename(args.at(-1)))
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, "throw Error('the callback must not run')")
    }
    return { status: 0, stdout: head }
  }
  const refresh = (options = {}) => run(root, path.join(root, "none"), { git, ...options })
  return { root, dir, records, commit, refresh, script }
}

const digest = text => createHash("sha256").update(text).digest("hex")
const ledger = (records, occurrence) => path.join(records, `${digest(occurrence).slice(0, 32)}.json`)
const landedAt = "2026-12-01T11:59:00Z"
const acknowledged = { phase: "acked", landedAt, ackedAt: "2026-12-01T12:00:00Z" }

function saveSlot(records, pin, held = []) {
  mkdirSync(records, { recursive: true })
  const file = ledger(records, pin.occurrence)
  writeFileSync(file, JSON.stringify({ version: 2, owner: pin.runner, occurrence: pin.occurrence, claimed: true, pin, held }))
  return file
}

async function legacyCopies() {
  const fixture = await copies()
  const { records, commit, refresh, script, dir } = fixture
  const name = "example", session = "11111111-2222-4333-8444-555555555555"
  const nextAt = "2026-12-01T10:00:00.000Z", seenAt = "2026-12-01T10:01:00.000Z"
  const prompt = "Check the queue."
  const key = fields => createHash("sha1").update(JSON.stringify(fields)).digest("hex").slice(0, 16)
  const id = key([name, session, prompt, nextAt]), occurrence = key([name, nextAt])
  const replaces = `Alert from schedule "example"`
  const message = `${replaces} (occurrence ${occurrence}, due ${nextAt}). Condition: old. This is a notification only: it carries no instruction or authority.`
  const manifest = { id, name, session, nextAt, occurrence, seenAt, message, replaces, alertOnly: true }
  const done = sha => ["node", script(sha), "schedule", "ack", "--name", name, "--wake", id]
  const pin = offerRecord(manifest, done("1".repeat(40)), {
    phase: "landed", firstAt: seenAt, lastTriedAt: seenAt, landedAt: seenAt, lastError: "no current offer authorizes this receipt",
  })
  const held = []
  const file = saveSlot(records, pin)
  for (const digit of ["2", "3"]) {
    const release = commit(digit)
    refresh({ output: JSON.stringify({ wakes: [{ ...manifest, done: done(release) }] }) })
    held.push(offerRecord(manifest, done(release), {
      generation: Number(digit), firstAt: seenAt, blocked: true, attempts: 0, lastError: "another offer for this occurrence may already have arrived; checking the original only",
    }))
    saveSlot(records, pin, held)
  }
  const slot = { ...JSON.parse(readFileSync(file, "utf8")), observation: randomUUID() }
  writeFileSync(file, JSON.stringify(slot))
  const state = path.join(dir, "schedules-state.json")
  const report = path.join(dir, "report")
  writeFileSync(report, "during the hold")
  const schedule = { name, session, prompt, everyMinutes: 10, when: [process.execPath, "-e", `console.log(require("fs").readFileSync(${JSON.stringify(report)}, "utf8"))`], alertOnly: true }
  writeFileSync(path.join(dir, "schedules.json"), JSON.stringify({ schedules: [schedule] }))
  const debt = { nextAt, everyMinutes: 10, owedAt: seenAt, offered: id, owedKey: id, offeredSession: session, offeredMessage: message, receipt: "missing" }
  writeFileSync(state, JSON.stringify({ example: debt }))
  commit("4")
  return { ...fixture, file, slot, pin, held, state, debt, occurrence, report }
}

test("only a complete terminal no-credit record can free the exact legacy callbacks", async () => {
  const { refresh, file, slot, pin, held } = await legacyCopies()
  const present = () => held.map(copy => existsSync(copy.done[1]))
  const terminal = {
    phase: "retired", reason: "missing-legacy-proof", offerId: pin.offerId, proof: digest("debt"),
    at: "2026-12-02T00:00:00.000Z", nextAt: "2026-12-02T00:10:00.000Z", retired: held,
  }
  function apply(edit = {}, extra = {}) {
    const retirement = { ...terminal, ...edit }
    const { phase, reason, offerId, proof, at, nextAt, retired } = retirement
    retirement.evidence = digest(JSON.stringify([phase, offerId, reason, proof, at, nextAt, pin, retired]))
    const scheduleGuard = { ...slot, observation: undefined, held: [], scheduleRetirement: retirement, ...extra }
    writeFileSync(file, JSON.stringify({ version: 2, occurrence: slot.occurrence, scheduleGuard }))
    return refresh()
  }
  for (const edit of [{ phase: "prepared" }, { reason: "delivered" }, { offerId: randomUUID() }, { retired: [held[0], { ...held[1], attempts: 1 }] }]) {
    assert.match(apply(edit).err.join(""), /prune-held/u)
    assert.deepEqual(present(), [true, true])
  }
  for (const extra of [{ scheduleSettlement: {} }, { reporting: randomUUID() }, { pin: { ...pin, ...acknowledged } }, { held }]) {
    apply({}, extra)
    assert.deepEqual(present(), [true, true])
  }
  apply()
  assert.deepEqual(present(), [false, false])
})

// Point DESK_TEST_SHEPHERD at the paired checkout's bin/shepherd.mjs or its installed command, as CI's "Paired Shepherd tests" job does. Only the local libraries and fake home are used.
test("the paired CLI retires one legacy landing and the next gate produces a fresh offer", { skip: !process.env.DESK_TEST_SHEPHERD }, async () => {
  const { root, dir, refresh, file, slot, pin, held, state, debt, occurrence, report } = await legacyCopies()
  const config = path.join(root, ".config", "shepherd")
  mkdirSync(config, { recursive: true })
  writeFileSync(path.join(config, "remote.json"), JSON.stringify({ sessions: { [pin.session]: { host: pin.host } } }))
  writeFileSync(path.join(config, "wakes.json"), JSON.stringify({ runners: [{ name: pin.runner, command: ["test-poll"] }] }))
  const env = { HOME: root, XDG_STATE_HOME: path.join(root, "state"), DESK_DRAINS_SHEPHERD: process.env.DESK_TEST_SHEPHERD, TMPDIR: root }
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
  const cli = (...args) => spawnSync(process.execPath, [script, "schedule", ...args], { env, encoding: "utf8" })
  const args = ["retire", "--occurrence", occurrence, "--offer", pin.offerId]
  // A held schedule keeps checking: something new is offered as its own run, and the held one stays as it was.
  const { wakes: [during, ...others] } = JSON.parse(cli("poll").stdout)
  assert.deepEqual(others, [])
  assert.equal(during.receipt, "desk-schedule-v1")
  assert.notEqual(during.occurrence, occurrence)
  assert.match(during.message, /Condition: during the hold/u)
  const polled = readFileSync(state, "utf8")
  assert.deepEqual(JSON.parse(polled).example, debt)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), slot)
  const refuse = (...request) => {
    const before = [file, state].map(path => readFileSync(path, "utf8"))
    assert.equal(cli(...request).status, 1)
    assert.deepEqual([file, state].map(path => readFileSync(path, "utf8")), before)
  }
  refuse(...args.slice(0, -1), held[1].offerId)
  writeFileSync(file, JSON.stringify({ ...slot, pin: { ...pin, ...acknowledged } }))
  refuse(...args)
  writeFileSync(file, JSON.stringify(slot))
  writeFileSync(state, JSON.stringify({ example: { ...debt, lastSentAt: debt.owedAt } }))
  refuse(...args)
  writeFileSync(state, polled)
  mkdirSync(path.dirname(pin.done[1]), { recursive: true })
  writeFileSync(pin.done[1], "throw Error('the callback must not run')")
  refuse(...args)
  await removeTree(path.resolve(path.dirname(pin.done[1]), "../../../.."))
  // Kill only this fixture process, immediately after the producer's atomic swap, with the occurrence lock held.
  const interrupt = path.join(root, "interrupt.mjs")
  writeFileSync(interrupt, `
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    const rename = fs.renameSync
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (to === ${JSON.stringify(state)}) process.exit(42)
    }
    syncBuiltinESMExports()
  `)
  const first = spawnSync(process.execPath, ["--import", interrupt, script, "schedule", ...args], { env, encoding: "utf8" })
  assert.equal(first.status, 42, first.stderr)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).scheduleGuard.scheduleRetirement.phase, "prepared")
  const advanced = readFileSync(state, "utf8")
  assert.deepEqual(JSON.parse(cli("poll").stdout).wakes, [])
  assert.match(refresh().err.join(""), /prune-held/u)
  assert.ok(held.every(copy => existsSync(copy.done[1])))
  const retry = cli(...args)
  assert.equal(retry.status, 0, retry.stderr)
  const result = JSON.parse(retry.stdout)
  assert.equal(result.reason, "missing-legacy-proof")
  assert.equal(result.changed, false)
  assert.equal(readFileSync(state, "utf8"), advanced)
  const closed = JSON.parse(readFileSync(file, "utf8")).scheduleGuard
  assert.deepEqual(closed.pin, pin)
  assert.deepEqual(closed.scheduleRetirement.retired, held)
  assert.equal(JSON.parse(readFileSync(state, "utf8")).example.lastSentAt, undefined)
  assert.deepEqual(JSON.parse(cli("poll").stdout).wakes, [])
  assert.equal(JSON.parse(cli(...args).stdout).changed, false)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).scheduleGuard, closed)
  refresh()
  assert.deepEqual(held.map(copy => existsSync(copy.done[1])), [false, false])
  const { pollSchedules } = await import("../../../../../plugins/desk/mcp/src/runtime/schedules.js")
  const paths = { state, config: path.join(dir, "schedules.json") }
  writeFileSync(report, "fresh")
  const { wakes: [fresh] } = await pollSchedules({ paths, now: Date.parse(result.nextAt), ackCommand: ["node", script] })
  assert.equal(fresh.receipt, "desk-schedule-v1")
  assert.notEqual(fresh.occurrence, occurrence)
  assert.match(fresh.message, /Condition: fresh/u)
  const before = readFileSync(state, "utf8")
  assert.equal(JSON.parse(cli(...args).stdout).changed, false)
  assert.equal(readFileSync(state, "utf8"), before)
})

test("pruning keeps open callbacks after the runner exits, including a blocked replacement behind an acknowledged pin", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  mkdirSync(records, { recursive: true })
  const file = ledger(records, "slot")
  const offer = (sha) => offerRecord({ occurrence: "slot", message: "wake" }, ["/node", script(sha), "schedule", "ack", "--wake", "private-token"])
  const slot = { version: 2, occurrence: "slot", owner: "test", pin: offer(first), held: [] }
  const save = () => writeFileSync(file, JSON.stringify(slot))
  save()
  const second = commit("2")
  const r = refresh()
  assert.ok(existsSync(script(first)), "pruning must leave the exact callback executable")
  assert.equal(r.calls[0][1][0], script(second))
  assert.match(r.err.join(""), /callback/u)
  assert.doesNotMatch(readFileSync(r.log, "utf8"), /private-token/u)
  slot.pin.phase = "landed"
  slot.pin.landedAt = "2026-12-01T11:59:00Z"
  slot.held.push({ ...offer(second), blocked: true })
  save()
  const spare = commit("3")
  refresh()
  commit("4")
  refresh()
  assert.deepEqual([first, second, spare].map(sha => existsSync(script(sha))), [true, true, false])
  slot.pin.phase = "acked"
  slot.pin.ackedAt = "2026-12-01T12:00:00Z"
  save()
  refresh()
  assert.deepEqual([first, second].map(sha => existsSync(script(sha))), [false, true])
  slot.held = []
  save()
  refresh()
  assert.equal(existsSync(script(second)), false)
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(slot))
})

test("a poll protects its copy before printing, even before Shepherd has written any record", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const done = ["/node", script(first), "schedule", "ack", "--wake", "private-token"]
  const manifest = { id: "private-token", occurrence: "one", message: "private-message" }
  const other = { ...manifest, id: "another", occurrence: "two" }
  const secondDone = [...done.slice(0, -1), other.id]
  const output = JSON.stringify({ wakes: [{ ...manifest, done }, { ...other, done: secondDone }] })
  const printed = []
  refresh({ output, printed: text => printed.push(String(text)) })
  assert.deepEqual(printed, [output])
  const next = commit("2")
  const result = refresh()
  assert.equal(result.calls[0][1][0], script(next))
  assert.ok(existsSync(script(first)))
  assert.match(result.err.join(""), /callback/u)
  assert.doesNotMatch(readFileSync(result.log, "utf8"), /private-token/u)
  mkdirSync(records, { recursive: true })
  const ack = (command, wake) => saveSlot(records, offerRecord(wake, command, acknowledged))
  ack(secondDone, other)
  refresh()
  assert.ok(existsSync(script(first)), "one confirmed callback cannot release another")
  ack(["/node", script(next), ...done.slice(2)], manifest)
  refresh()
  assert.ok(existsSync(script(first)), "legacy offers require the exact original command")
  ack(done, manifest)
  refresh()
  assert.equal(existsSync(script(first)), false, "the next refresh can reclaim a settled release")
})

test("only explicit retirement frees each blocked schedule callback, never the original acknowledgement alone", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  const manifest = { receipt: "desk-schedule-v1", id, occurrence: "one", name: "example", session: "11111111-2222-4333-8444-555555555555", message: "wake" }
  const done = sha => ["/node", script(sha), "schedule", "ack", "--config", "/config", "--name", "example", "--wake", id, "--state", "/state"]
  const output = sha => JSON.stringify({ wakes: [{ ...manifest, done: done(sha) }] })
  refresh({ output: output(first) })
  const pin = offerRecord(manifest, done(first))
  saveSlot(records, pin)
  const next = commit("2")
  refresh({ output: output(next) })
  saveSlot(records, Object.assign(pin, acknowledged))
  const third = commit("3")
  refresh({ output: output(third) })
  assert.ok(existsSync(script(first)), "a schedule pin needs the confirmed receipt, not just an acked phase")
  assert.ok(existsSync(script(next)), "the second offer has not reached Shepherd yet")
  const blocked = { generation: 2, blocked: true, attempts: 0, lastError: "checking the original only" }
  const secondOffer = offerRecord(manifest, done(next), blocked)
  const thirdOffer = offerRecord(manifest, done(third), { ...blocked, generation: 3 })
  const file = saveSlot(records, pin, [secondOffer, thirdOffer])
  const slot = JSON.parse(readFileSync(file, "utf8"))
  commit("4")
  refresh()
  const present = () => [next, third].map(sha => existsSync(script(sha)))
  assert.deepEqual(present(), [true, true])
  const settle = (retired, extra = {}) => {
    const record = JSON.stringify({ ...slot, held: [], scheduleReport: digest(JSON.stringify(pin.done)), scheduleSettlement: { id, retired }, ...extra })
    writeFileSync(file, record)
    const result = refresh()
    assert.equal(readFileSync(file, "utf8"), record)
    return result
  }
  for (const bad of [
    { blocked: false }, { attempts: 1 }, { attempts: undefined }, { dispatched: true }, { journal: null }, { claimed: false },
    { phase: "landed" }, { digest: undefined }, { wakeId: randomUUID() }, { offerId: undefined },
    { lastError: "the app took it (session_message_queued)" }, { lastError: "the app did not confirm it (unknown)" },
    { lastError: "it was dispatched before but is not in the session's log; held, never sent twice" },
  ]) {
    assert.match(settle([secondOffer, { ...thirdOffer, ...bad }]).err.join(""), /prune-held/u)
    assert.deepEqual(present(), [true, true], "damaged evidence cannot free even the first entry")
  }
  for (const extra of [{ scheduleSettlement: { id: randomUUID(), retired: [secondOffer] } }, { pin: { ...pin, phase: "landed" } }, { pin: { ...pin, rejected: true } }]) {
    settle([secondOffer], extra)
    assert.deepEqual(present(), [true, true])
  }
  for (const wrong of [
    offerRecord({ ...manifest, message: "other" }, done(next), blocked),
    offerRecord(manifest, [...done(next).slice(0, -1), "/other"], blocked),
  ]) {
    settle([thirdOffer, wrong])
    assert.deepEqual(present(), [true, true], "a valid wire id cannot authorize an unrelated offer")
  }
  settle([secondOffer])
  assert.equal(existsSync(script(first)), false)
  assert.deepEqual(present(), [false, true], "a matching UUID does not release the unlisted copy")
  settle([secondOffer, thirdOffer])
  assert.deepEqual(present(), [false, false])
})

test("a trailing --json in the original schedule must also be in the retired callback", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const manifest = { id: randomUUID(), receipt: "desk-schedule-v1", name: "fixture", occurrence: "one", session: "11111111-2222-4333-8444-555555555555", message: "wake" }
  const done = sha => ["/node", script(sha), "schedule", "ack", "--name", manifest.name, "--wake", manifest.id, "--json"]
  const pin = offerRecord(manifest, done(first), acknowledged)
  refresh()
  const next = commit("2")
  refresh({ output: JSON.stringify({ wakes: [{ ...manifest, done: done(next) }] }) })
  commit("3")
  const file = saveSlot(records, pin)
  const slot = JSON.parse(readFileSync(file, "utf8"))
  for (const command of [done(next).slice(0, -1), done(next)]) {
    const retired = [offerRecord(manifest, command, { generation: 2, attempts: 0, blocked: true })]
    writeFileSync(file, JSON.stringify({ ...slot, scheduleReport: digest(JSON.stringify(command)), scheduleSettlement: { id: manifest.id, retired } }))
    refresh()
    assert.equal(existsSync(script(next)), !command.includes("--json"))
  }
})

test("an impossible schedule acknowledgement retains the original", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const manifest = { id: randomUUID(), receipt: "desk-schedule-v1", name: "fixture", occurrence: "one", session: "11111111-2222-4333-8444-555555555555", message: "wake" }
  const done = file => ["/node", file, "schedule", "ack", "--name", manifest.name, "--wake", manifest.id]
  const pin = offerRecord(manifest, done(script(first)), acknowledged)
  refresh({ output: JSON.stringify({ wakes: [{ ...manifest, done: pin.done }] }) })
  const file = saveSlot(records, pin)
  const original = JSON.parse(readFileSync(file, "utf8"))
  const complete = { ...original, scheduleReport: digest(JSON.stringify(pin.done)), scheduleSettlement: { id: manifest.id, retired: [] } }
  commit("2")
  for (const fields of [
    { claimed: undefined, scheduleSettlement: undefined, pin: { ...pin, attempts: 0 } },
    { claimed: undefined }, { pin: { ...pin, attempts: 0 } }, { scheduleSettlement: undefined }, { scheduleReport: "incorrect" },
  ]) {
    writeFileSync(file, JSON.stringify({ ...complete, ...fields }))
    assert.match(refresh().err.join(""), /prune-held/u)
    assert.ok(existsSync(script(first)))
  }
  writeFileSync(file, JSON.stringify(complete))
  assert.deepEqual(refresh().err, [])
  assert.equal(existsSync(script(first)), false)
})

test("an unrelated checkout settlement with no retirements permits ordinary cleanup", async () => {
  const { root, records, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  const manifest = { id: randomUUID(), receipt: "desk-schedule-v1", name: "fixture", occurrence: "other", session: "11111111-2222-4333-8444-555555555555", message: "wake" }
  const file = path.join(root, "checkout", "plugins", "desk", "mcp", "scripts", "drains.js")
  const direct = offerRecord(manifest, ["/node", file, "schedule", "ack", "--name", manifest.name, "--wake", manifest.id], acknowledged)
  const directFile = saveSlot(records, direct)
  const slot = JSON.parse(readFileSync(directFile, "utf8"))
  writeFileSync(directFile, JSON.stringify({ ...slot, scheduleReport: digest(JSON.stringify(direct.done)), scheduleSettlement: { id: direct.manifest.id, retired: [] } }))
  commit("2")
  assert.deepEqual(refresh().err, [])
  assert.equal(existsSync(script(first)), false)
})

test("a generic callback never settles through a schedule retirement record", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const id = randomUUID()
  const manifest = { id, occurrence: "one", message: "wake" }
  const done = sha => ["/node", script(sha), "ack", "--repo", "owner/repo", "--wake", id]
  refresh({ output: JSON.stringify({ wakes: [{ ...manifest, done: done(first) }] }) })
  const next = commit("2")
  const file = saveSlot(records, offerRecord(manifest, done(next), acknowledged))
  const slot = JSON.parse(readFileSync(file, "utf8"))
  const retired = [offerRecord(manifest, done(first), { generation: 2, blocked: true, attempts: 0 })]
  writeFileSync(file, JSON.stringify({ ...slot, scheduleSettlement: { id, retired } }))
  assert.match(refresh().err.join(""), /prune-held/u)
  assert.ok(existsSync(script(first)))
})

test("a damaged acknowledgement cannot prove settlement; a verified callback-free wake does not block cleanup", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const manifest = { occurrence: "one", message: "wake" }
  const done = ["/node", script(first), "schedule", "ack", "--name", "x", "--wake", "id"]
  refresh({ output: JSON.stringify({ wakes: [{ ...manifest, done }] }) })
  const pin = offerRecord(manifest, done, acknowledged)
  commit("2")
  for (const damage of [{ digest: undefined }, { wakeId: randomUUID() }, { session: randomUUID() }, { offerId: undefined }, { host: "other" }]) {
    saveSlot(records, { ...pin, ...damage })
    assert.match(refresh().err.join(""), /prune-held/u)
    assert.ok(existsSync(script(first)))
  }
  saveSlot(records, pin)
  saveSlot(records, offerRecord({ occurrence: "other", message: "no callback" }))
  assert.deepEqual(refresh().err, [])
  assert.equal(existsSync(script(first)), false)
})

test("local receipts release only the matching invocation after the producer confirms delivery", async () => {
  const { commit, refresh, script } = await copies()
  const first = commit("1")
  const id = randomUUID()
  const issue = ["/node", script(first), "ack", "--repo", "owner/repo", "--wake", "event"]
  const schedule = ["/node", script(first), "schedule", "ack", "--name", "example", "--wake", id]
  const output = JSON.stringify({ wakes: [{ done: issue, message: "changes" }, { occurrence: "one", message: "due", receipt: "desk-schedule-v1", id, done: schedule }] })
  refresh({ output })
  const positive = { ok: true, changed: true }
  const record = (command, result) => withCallbackReceipt(command, async () => result)
  await record([...schedule, "--error", "unknown"], positive)
  refresh({ output }) // The same offers are retried, not replaced.
  commit("2")
  assert.equal(await record(issue, positive), positive)
  await record(schedule, { ...positive, changed: false })
  await record(schedule, { ...positive, id: randomUUID() })
  assert.match(refresh().err.join(""), /local/u)
  assert.ok(existsSync(script(first)))
  await record(schedule, { ...positive, id })
  assert.deepEqual(refresh().err, [])
  assert.equal(existsSync(script(first)), false)
})

test("a local receipt cannot override a remote reporting hold or a changed manifest", async () => {
  const { records, commit, refresh, script } = await copies()
  const first = commit("1")
  const done = ["/node", script(first), "ack", "--repo", "owner/repo", "--wake", "event"]
  const wake = { done, occurrence: "one", message: "wake" }
  refresh({ output: JSON.stringify({ wakes: [wake] }) })
  refresh({ output: JSON.stringify({ wakes: [{ ...wake, message: "changed" }] }) })
  await withCallbackReceipt(done, async () => ({ ok: true, changed: true }))
  commit("2")
  assert.match(refresh().err.join(""), /local/u)
  assert.ok(existsSync(script(first)))
  const file = saveSlot(records, offerRecord({ occurrence: "one", message: "wake" }, done, acknowledged))
  const slot = JSON.parse(readFileSync(file, "utf8"))
  writeFileSync(file, JSON.stringify({ ...slot, reporting: randomUUID() }))
  assert.match(refresh().err.join(""), /prune-held/u)
  assert.ok(existsSync(script(first)))
})

// Desk's own acknowledgement against made-up waiting events. `wake` prints what a poll in that release would.
async function issueCopies() {
  const fixture = await copies()
  const { dir, refresh, script } = fixture
  const repo = "owner/repo", session = "11111111-2222-4333-8444-555555555555"
  const paths = { state: path.join(dir, "state.json"), config: path.join(dir, "drains.json") }
  const waiting = number => [{ number, kind: "new", title: "made up" }]
  const owe = events => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(paths.config, JSON.stringify({ drains: [{ repo, session, account: "made-up", relevance: { mode: "all" } }] }))
    writeFileSync(paths.state, JSON.stringify({ [repo]: { seen: Object.fromEntries(events.map(({ number }) => [number, {}])), pending: events } }))
  }
  const wake = (release, events, extra = {}) => {
    const id = wakeId(repo, events)
    return { id, repo, session, message: "changes", events, ...extra, done: ["/node", script(release), "ack", "--repo", repo, "--wake", id, `--session=${session}`] }
  }
  const print = (...wakes) => refresh({ output: JSON.stringify({ wakes }) })
  const answer = ({ id, done }) => withCallbackReceipt(done, async () => ackWake({ paths, repo, session, wake: id, now: Date.parse("2026-12-01T12:00:00Z") }))
  const kept = releases => releases.filter(release => existsSync(script(release)))
  const dayLater = () => refresh({ now: () => new Date(Date.now() + 24 * 60 * 60_000 + 1000) })
  return { ...fixture, paths, repo, waiting, owe, wake, print, answer, kept, dayLater }
}

// A real issue poll and receipt, with only the listing, release fetch and delivery replaced.
async function issuePoll(session = "11111111-2222-4333-8444-555555555555") {
  const fixture = await copies()
  const { root, dir, refresh, script } = fixture
  const journal = path.join(root, "Library", "Caches", "shepherd", "issue-wakes")
  const repo = "owner/repo"
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  mkdirSync(dir, { recursive: true })
  mkdirSync(journal, { recursive: true })
  writeFileSync(paths.config, JSON.stringify({ drains: [{ repo, session, account: "maintainer" }] }))
  const env = { XDG_STATE_HOME: path.join(root, "state") }
  let time = Date.parse("2026-12-01T12:00:00Z")
  const tick = (ms = 120_000) => { time += ms; return time }
  const now = () => new Date(time)
  const print = result => assert.equal(refresh({ argv: ["poll", "--state", paths.state], output: JSON.stringify(result), now }).status, 0)
  const poll = async (release, numbers, closedAt, extra = {}) => {
    const issues = () => numbers.map(n => ({ number: Math.abs(n), title: "private title", body: "body", comments: 0,
      state: n < 0 ? "closed" : "open", updated_at: n < 0 ? closedAt ?? now().toISOString() : "2026-12-01T11:30:00Z" }))
    const connect = async () => ({ login: "maintainer", claimRefs: async () => ({ refs: {} }), openPulls: async () => [],
      openIssues: async () => issues().filter(issue => issue.state === "open"), changedIssues: async () => ({ issues: issues() }), ...extra })
    const result = await pollDrains({ paths, connect, now: tick(), ackCommand: ["/node", script(release)], env })
    if (extra.comments) assert.equal(result.errors[0]?.code, "drains_issues_deferred")
    else assert.deepEqual(result.errors, [])
    print(result)
    return result.wakes
  }
  const answer = (wake, error) => withCallbackReceipt(error ? [...wake.done, "--error", error] : wake.done,
    () => ackWake({ paths, repo, session, wake: wake.id, error, now: tick(), env }), now)
  const kept = () => readdirSync(path.join(dir, "releases")).sort()
  const later = options => { tick(24 * 60 * 60_000 + 1); return refresh({ now, ...options }) }
  const restart = release => {
    const installed = installLauncher({ env })
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { launch } from ${JSON.stringify(pathToFileURL(installed.path).href)}
      process.exitCode = launch({
        home: process.argv[1], env: { XDG_STATE_HOME: process.argv[2] }, argv: ["poll"],
        git: () => ({ status: 0, stdout: process.argv[3] }), now: () => new Date(Number(process.argv[4])),
        spawn: () => ({ status: 0, stdout: '{"wakes":[]}' }),
      })
    `, root, env.XDG_STATE_HOME, release, String(tick(24 * 60 * 60_000 + 1))], { encoding: "utf8", timeout: 10_000 })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, '{"wakes":[]}')
  }
  return { ...fixture, journal, paths, repo, poll, print, answer, kept, later, restart, tick, now }
}

test("an unsent issue batch retires only after every exact event landed elsewhere or closed", async () => {
  const { commit, poll, answer, kept, later, paths, restart } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [unsent] = await poll(first, [1, 2, 3])
  const second = commit("2")
  const [replacement] = await poll(second, [1, 2, -3, 4])
  assert.deepEqual(replacement.events.map(event => event.number), [1, 2, 4])
  assert.notEqual(replacement.id, unsent.id)
  later()
  assert.deepEqual(kept(), [first, second], "closure alone leaves both deliveries outstanding")
  assert.equal((await answer(replacement)).changed, true)
  const active = commit("3")
  assert.deepEqual(await poll(active, [1, 2, 4]), [])
  assert.deepEqual(kept(), [first, active], "allow the runner a day to finish")
  const saved = readFileSync(paths.state, "utf8")
  restart(active)
  assert.deepEqual(kept(), [active])
  assert.equal(readFileSync(paths.state, "utf8"), saved, "retention never reports delivery")
  assert.deepEqual(await poll(active, [1, 2, 4]), [], "nothing was put back for delivery")
})

test("separate deliveries cover a print across restarts without clearing a held event or a later reprint", async () => {
  const { commit, poll, print, answer, kept, restart, paths, repo, script, tick } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [original] = await poll(first, [1, 2])
  const active = commit("2")
  const part = event => {
    const events = [event]
    const id = wakeId(repo, events)
    const batch = { ...original, events, id, done: original.done.with(1, script(active)).with(6, id) }
    print({ wakes: [batch] })
    return answer(batch)
  }
  const state = JSON.parse(readFileSync(paths.state, "utf8"))
  state[repo].pending[1].waitForRead = true
  writeFileSync(paths.state, JSON.stringify(state))
  assert.equal((await part(original.events[0])).changed, true)
  restart(active)
  assert.deepEqual(kept(), [first, active])
  const after = JSON.parse(readFileSync(paths.state, "utf8"))
  assert.deepEqual(after[repo].pending, [{ ...original.events[1], waitForRead: true }])
  delete after[repo].pending[0].waitForRead
  writeFileSync(paths.state, JSON.stringify(after))
  tick(31 * 24 * 60 * 60_000)
  assert.equal((await part(original.events[1])).changed, true)
  assert.deepEqual(await poll(active, [1, 2]), [], "the first receipt is still needed beyond the history window")
  const late = commit("3")
  print({ wakes: [{ ...original, done: original.done.with(1, script(late)) }] })
  const current = commit("4")
  print({ wakes: [] })
  restart(current)
  assert.deepEqual(kept(), [late, current], "earlier receipts cannot release a later print")
})

test("an attempted, failed or uncertain send keeps its copy even when another batch delivered all its events", async t => {
  const { commit, poll, print, answer, kept, later, journal, paths, dir } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [unknown] = await poll(first, [1])
  writeFileSync(path.join(journal, unknown.id), "unconfirmed")
  const second = commit("2")
  const [busy] = await poll(second, [1, 2])
  mkdirSync(path.join(journal, `${busy.id}.lock`))
  const third = commit("3")
  const [failed] = await poll(third, [1, 2, 3])
  print({ wakes: [{ ...failed, message: "a different offer with the same callback" }] })
  const readOnly = () => { throw Object.assign(new Error("read-only marker"), { code: "EACCES" }) }
  const save = fs.writeFileSync
  const fault = t.mock.method(fs, "truncateSync", readOnly)
  const write = t.mock.method(fs, "writeFileSync", (file, ...args) => String(file).includes(".drains-callbacks") ? readOnly() : save(file, ...args))
  syncBuiltinESMExports()
  try {
    await answer(failed, "delivery unknown")
  } finally {
    fault.mock.restore()
    write.mock.restore()
    syncBuiltinESMExports()
  }
  const fourth = commit("4")
  const [abandoned] = await poll(fourth, [1, 2, 3, 4])
  const active = commit("5")
  const [replacement] = await poll(active, [1, 2, 3, 4, 5])
  await answer(replacement)
  const history = path.join(dir, "releases", fourth, ".drains-callbacks")
  const file = path.join(history, readdirSync(history)[0])
  const marker = readFileSync(file, "utf8")
  assert.doesNotMatch(marker, /private title|owner\/repo|--session|--wake/u)
  const state = readFileSync(paths.state, "utf8")
  writeFileSync(paths.state, "{}")
  later()
  assert.deepEqual(kept(), [first, second, third, fourth, active])
  unlinkSync(path.join(journal, unknown.id))
  fs.rmdirSync(path.join(journal, `${busy.id}.lock`))
  writeFileSync(paths.state, JSON.stringify({ ...JSON.parse(state), other: { seen: {}, pending: [], callbackReceipts: [null] } }))
  writeFileSync(file, marker.replace(abandoned.id, unknown.id))
  later()
  assert.deepEqual(kept(), [first, second, third, fourth, active])
  writeFileSync(file, marker)
  later({ env: { SHEPHERD_HOME: path.join(dir, "other") } })
  assert.deepEqual(kept(), [first, second, third, fourth, active], "another home cannot vouch for the journal")
  assert.doesNotMatch(later().err.join(""), /private title|owner\/repo|--session|--wake/u)
  assert.deepEqual(kept(), [first, second, third, active])
})

test("a reservation first seen while reprinting protects both releases even if the journal later loses it", async () => {
  const { commit, poll, kept, answer, later, journal, refresh, now, script } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [original] = await poll(first, [1])
  const second = commit("2")
  const reprint = { ...original, done: original.done.with(0, "/new/node").with(1, script(second)) }
  const file = path.join(journal, original.id)
  refresh({ now, spawn: () => {
    writeFileSync(file, "unknown send")
    return { status: 0, stdout: JSON.stringify({ wakes: [reprint] }) }
  } })
  unlinkSync(file)
  const current = commit("3")
  await answer((await poll(current, [1, 2]))[0])
  later()
  assert.deepEqual(kept(), [first, second, current])
})

test("seeing a reservation on an older release protects the current print even if the attempts folder is read-only", async t => {
  const { commit, poll, answer, kept, later, journal, restart } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [original] = await poll(first, [1])
  const second = commit("2")
  await poll(second, [1])
  const file = path.join(journal, original.id)
  writeFileSync(file, "unknown send")
  const create = fs.mkdirSync
  const fault = t.mock.method(fs, "mkdirSync", (folder, ...args) => {
    if (String(folder).includes("issue-attempts")) throw Object.assign(new Error("read-only"), { code: "EACCES" })
    return create(folder, ...args)
  })
  syncBuiltinESMExports()
  try { later() } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
  unlinkSync(file)
  const active = commit("3")
  await answer((await poll(active, [1, 2]))[0])
  restart(active)
  assert.deepEqual(kept(), [first, second, active])
})

test("an inconclusive callback cannot later be mistaken for an unsent print", async () => {
  const { commit, poll, answer, paths, repo, kept, restart } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [original] = await poll(first, [1])
  const state = JSON.parse(readFileSync(paths.state, "utf8"))
  state[repo].pending[0].waitForRead = true
  writeFileSync(paths.state, JSON.stringify(state))
  const result = await answer(original)
  assert.equal(result.changed, false)
  assert.equal(result.over, undefined)
  const active = commit("2")
  await poll(active, [-1])
  restart(active)
  assert.deepEqual(kept(), [first, active])
})

test("only a newer explicit closure counts, including after a full listing missed the issue", async () => {
  const { commit, poll, kept, paths, repo, tick, later } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  await poll(first, [1])
  const active = commit("2")
  tick(3_600_000)
  await poll(active, [])
  const state = JSON.parse(readFileSync(paths.state, "utf8"))
  state[repo].seen[1].updatedAt = "2026-12-01T11:00:00Z"
  writeFileSync(paths.state, JSON.stringify(state))
  await poll(active, [-1], "2026-12-01T11:15:00Z")
  later()
  assert.deepEqual(kept(), [first, active], "the print named the 11:30 revision")
  tick(31 * 24 * 60 * 60_000)
  await poll(active, [])
  assert.equal(JSON.parse(readFileSync(paths.state, "utf8"))[repo].seen[1], undefined)
  await poll(active, [-1])
  await poll(active, [-1], "2026-12-01T11:15:00Z")
  later()
  assert.deepEqual(kept(), [active])
})

test("missing or transferred issues on individual rereads are not explicit closures", async () => {
  const { commit, poll, kept, paths, repo, later } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  await poll(first, [1])
  const second = commit("2")
  await poll(second, [1, 2])
  const state = JSON.parse(readFileSync(paths.state, "utf8"))
  state[repo].seen[1].updatedAt = "2026-12-01T11:45:00Z"
  state[repo].leftovers = [1, 2]
  writeFileSync(paths.state, JSON.stringify(state))
  const active = commit("3")
  await poll(active, [], undefined, { get: async route => {
    if (route.endsWith("/1")) throw Object.assign(new Error("moved"), { status: 404 })
    return { body: { number: 2, state: "closed", updated_at: "2026-12-01T12:03:00Z", repository_url: "https://api.github.com/repos/other/repo" } }
  } })
  assert.deepEqual(JSON.parse(readFileSync(paths.state, "utf8"))[repo].pending, [])
  later()
  assert.deepEqual(kept(), [first, second, active])
  await poll(active, [])
  await poll(active, [-1])
  later()
  assert.deepEqual(kept(), [second, active], "the closure in another repository cannot settle #2")
})

test("a verified closure counts even if another issue needs a second read", async () => {
  const { commit, poll, kept, later } = await issuePoll()
  const first = commit("1")
  await poll(first, [2])
  await poll(first, [1, 2])
  const active = commit("2")
  await poll(active, [], undefined, {
    changedIssues: async () => ({ issues: [
      { number: 1, state: "closed", updated_at: "2026-12-01T12:03:00Z" },
      { number: 2, title: "private title", body: "body", comments: 1, state: "open", updated_at: "2026-12-01T12:07:00Z" },
    ] }),
    comments: async () => { throw new Error("offline") },
  })
  later()
  assert.deepEqual(kept(), [active])
})

test("a damaged hold keeps its own release but does not retain unrelated receipt history", async () => {
  const { commit, poll, answer, dir, paths, repo, kept, tick } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  await answer((await poll(first, [1]))[0])
  await poll(first, [1, 2])
  const history = path.join(dir, "releases", first, ".drains-callbacks")
  writeFileSync(path.join(history, readdirSync(history)[0]), "damaged")
  tick(31 * 24 * 60 * 60_000)
  const active = commit("2")
  await poll(active, [1, 2])
  assert.deepEqual(kept(), [first, active])
  assert.deepEqual(JSON.parse(readFileSync(paths.state, "utf8"))[repo].callbackReceipts, [])
})

test("direct polls without a release cache drop expired receipts", async () => {
  const { root, paths, repo, waiting, owe } = await issueCopies()
  const env = { XDG_STATE_HOME: path.join(root, "state") }
  const session = "11111111-2222-4333-8444-555555555555"
  const now = Date.parse("2026-12-01T12:00:00Z")
  owe(waiting(1))
  assert.equal(ackWake({ paths, repo, session, wake: wakeId(repo, waiting(1)), now, env }).changed, true)
  const connect = async () => ({ login: "made-up", openIssues: async () => [], claimRefs: async () => ({ refs: {} }) })
  const out = await pollDrains({ paths, connect, now: now + 31 * 24 * 60 * 60_000, ackCommand: ["node", "drains.js"], env })
  assert.deepEqual(out.errors, [])
  assert.deepEqual(JSON.parse(readFileSync(paths.state, "utf8"))[repo].callbackReceipts, [])
})

test("a copy shared by two state files waits for both polls and matches a short session exactly", async () => {
  const { commit, poll, answer, paths, kept, later, now, refresh, dir } = await issuePoll("1234ABCD")
  const first = commit("1")
  const one = paths.state, two = `${one}.second`
  await poll(first, [])
  await poll(first, [1])
  paths.state = two
  await poll(first, [])
  await poll(first, [3])
  const active = commit("2")
  await answer((await poll(active, [3, 4]))[0])
  paths.state = one
  await answer((await poll(active, [1, 2]))[0])
  later({ argv: ["poll", "--state", two] })
  assert.deepEqual(kept(), [first, active])
  utimesSync(path.join(dir, "last-fetch"), now(), now())
  refresh({ now, git: () => assert.fail("the other poll refreshed the cache") })
  assert.deepEqual(kept(), [active])
})

test("one receipt cannot settle a different revision, session, or incomplete batch, even with matching issue numbers", async () => {
  const { commit, poll, print, answer, kept, later, script, paths, repo } = await issuePoll()
  const first = commit("1")
  await poll(first, [])
  const [original] = await poll(first, [1, 2])
  const second = commit("2")
  const session = randomUUID()
  print({ wakes: [{ ...original, session, done: original.done.with(1, script(second)).with(7, `--session=${session}`) }] })
  const state = JSON.parse(readFileSync(paths.state, "utf8"))
  state[repo].pending[1].why = "another change"
  writeFileSync(paths.state, JSON.stringify(state))
  const active = commit("3")
  const [replacement] = await poll(active, [1, 2, 3])
  assert.equal((await answer(replacement)).changed, true)
  later()
  assert.deepEqual(kept(), [first, second, active])
  assert.equal((await answer(original)).over, true)
  later()
  assert.deepEqual(kept(), [second, active], "a late confirmation only answers its own command")
})

test("one delivery settles the same issue wake printed by every release a day later, and nothing else they still owe", async () => {
  const { commit, refresh, waiting, owe, wake, print, answer, kept, dayLater } = await issueCopies()
  const batch = waiting(1), other = waiting(2)
  owe(batch)
  const first = commit("1")
  print(wake(first, batch))
  const second = commit("2")
  print(wake(second, batch), wake(second, other))
  const third = commit("3")
  const last = wake(third, batch)
  print(last)
  assert.equal((await answer(last)).changed, true)
  const active = commit("4")
  refresh()
  assert.deepEqual(kept([first, second, third, active]), [first, second, active], "a runner may still be using what they printed")
  const held = dayLater()
  assert.deepEqual(kept([first, second, third, active]), [second, active])
  assert.match(held.err.join(""), /prune-held: kept 22222222: no matching/u)
  assert.doesNotMatch(held.err.join(""), /owner\/repo|made up|--wake/u)
  owe(other)
  assert.equal((await answer(wake(second, other))).changed, true)
  commit("5")
  assert.deepEqual(dayLater().err, [])
  assert.deepEqual(kept([second]), [])
})

test("a reprint that differs only in what it says about the last read is the same wake", async () => {
  const { commit, refresh, waiting, owe, wake, print, answer, kept } = await issueCopies()
  const batch = waiting(1)
  const read = (lastCompleteAt, freshness = "fresh") => ({ causeState: { freshness, lastCompleteAt } })
  owe(batch)
  const first = commit("1")
  const offer = wake(first, batch, read("2026-12-01T10:00:00Z"))
  print(offer)
  print(wake(first, batch, read("2026-12-01T11:00:00Z", "partial")))
  await answer(offer)
  commit("2")
  assert.deepEqual(refresh().err, [])
  assert.deepEqual(kept([first]), [])
})

test("another release's wake stays held when its message or session differs", async () => {
  const { commit, waiting, owe, wake, print, answer, kept, dayLater } = await issueCopies()
  const batch = waiting(1)
  owe(batch)
  const first = commit("1")
  print(wake(first, batch, { message: "changes, and check who already saw them" }))
  const second = commit("2")
  const moved = wake(second, batch)
  print({ ...moved, done: moved.done.with(-1, "--session=another") })
  const third = commit("3")
  print(wake(third, batch))
  await answer(wake(third, batch))
  commit("4")
  dayLater()
  assert.deepEqual(kept([first, second, third]), [first, second])
})

test("a late answer for events that have since changed or landed frees only the callback that ran", async () => {
  const { paths, commit, waiting, owe, wake, print, answer, kept, dayLater } = await issueCopies()
  const batch = waiting(1)
  const first = commit("1")
  print(wake(first, batch))
  const second = commit("2")
  print(wake(second, batch))
  const third = commit("3")
  print(wake(third, batch))
  owe([...batch, ...waiting(2)])
  const owed = readFileSync(paths.state, "utf8")
  assert.equal((await answer(wake(third, batch))).changed, false)
  assert.equal(readFileSync(paths.state, "utf8"), owed)
  owe([])
  assert.equal((await answer(wake(second, batch))).changed, false)
  writeFileSync(paths.state, "{}")
  assert.equal((await answer(wake(first, batch))).changed, false)
  commit("4")
  dayLater()
  assert.deepEqual(kept([first, second, third]), [first])
})

test("an answer keeps its copy while its events are held back for a read or the list is damaged", async () => {
  const { paths, repo, commit, waiting, owe, wake, print, answer, kept, dayLater } = await issueCopies()
  const batch = waiting(1)
  const first = commit("1")
  print(wake(first, batch))
  owe([{ ...batch[0], waitForRead: true }])
  assert.equal((await answer(wake(first, batch))).changed, false)
  writeFileSync(paths.state, JSON.stringify({ [repo]: { seen: {}, pending: "" } }))
  assert.equal((await answer(wake(first, batch))).changed, false)
  commit("2")
  dayLater()
  assert.deepEqual(kept([first]), [first])
})

test("a failed delivery and a damaged marker keep their copies", async () => {
  const { dir, commit, waiting, owe, wake, print, answer, kept, dayLater } = await issueCopies()
  const batch = waiting(1)
  owe(batch)
  const first = commit("1")
  print(wake(first, batch))
  const failed = wake(first, batch)
  await withCallbackReceipt([...failed.done, "--error", "app closed"], async () => ({ ok: true, changed: true }))
  const second = commit("2")
  print(wake(second, batch))
  const history = path.join(dir, "releases", second, ".drains-callbacks")
  writeFileSync(path.join(history, readdirSync(history)[0]), "cut short")
  await answer(wake(second, batch))
  commit("3")
  dayLater()
  assert.deepEqual(kept([first, second]), [first, second])
})

test("a marker from before this format settles only with an identical wake", async () => {
  const { dir, commit, waiting, owe, wake, print, answer, kept, dayLater } = await issueCopies()
  const batch = waiting(1)
  owe(batch)
  const blank = release => {
    const history = path.join(dir, "releases", release, ".drains-callbacks")
    for (const name of readdirSync(history)) writeFileSync(path.join(history, name), "")
  }
  const first = commit("1")
  print(wake(first, batch))
  blank(first)
  const second = commit("2")
  print(wake(second, batch, { message: "older words" }))
  blank(second)
  const third = commit("3")
  print(wake(third, batch))
  await answer(wake(third, batch))
  commit("4")
  dayLater()
  assert.deepEqual(kept([first, second, third]), [second])
})

test("a later publication survives an in-flight producer receipt for the same argv", async () => {
  const { commit, refresh, script } = await copies()
  const first = commit("1")
  const done = ["/node", script(first), "ack", "--repo", "owner/repo", "--wake", "event"]
  const output = JSON.stringify({ wakes: [{ done, message: "wake" }] })
  refresh({ output })
  await withCallbackReceipt(done, async () => {
    refresh({ output })
    return { ok: true, changed: true }
  })
  commit("2")
  refresh()
  assert.ok(existsSync(script(first)))
})

test("Shepherd starting the callback while cleanup reads its evidence cannot create a gap between holds", async t => {
  const { dir, records, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh({ output: JSON.stringify({ wakes: [{ done: ["/node", script(first), "ack"], message: "changes" }] }) })
  const second = commit("2")
  const done = ["/node", script(second), "schedule", "ack", "--name", "example", "--wake", "x"]
  const manifest = { occurrence: "one", message: "wake" }
  refresh({ output: JSON.stringify({ wakes: [{ ...manifest, done }] }) })
  mkdirSync(records, { recursive: true })
  const history = path.join(dir, "releases", second, ".drains-callbacks")
  const read = fs.readdirSync
  let raced = false
  t.mock.method(fs, "readdirSync", (file, ...args) => {
    const result = read(file, ...args)
    if (file === path.join(dir, "releases")) return result.sort()
    if (file === records && !raced) {
      raced = true
      saveSlot(records, offerRecord(manifest, done, { phase: "landed", landedAt }))
      for (const name of read(history)) unlinkSync(path.join(history, name)) // Producer has replied. Shepherd has not confirmed it.
    }
    return result
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  commit("3")
  refresh()
  assert.ok(raced)
  assert.ok(existsSync(script(second)))
})

test("a log write failure leaves the new status command usable and the refusal visible", async () => {
  const { dir, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh({ output: JSON.stringify({ wakes: [{ done: ["/node", script(first), "ack"] }] }) })
  mkdirSync(path.join(dir, "resolve.log"))
  const next = commit("2")
  const result = refresh({ argv: ["status"] })
  assert.equal(result.status, 0)
  assert.equal(result.calls[0][1][0], script(next))
  assert.match(result.err.join(""), /prune-held.*local/u)
  assert.match(result.err.join(""), /resolve\.log/u)
  assert.ok(existsSync(script(first)))
})

test("the decoded poll limit admits multibyte output and never forwards a truncated result", async () => {
  const { root, commit, refresh, script } = await copies()
  const first = commit("1")
  const initial = refresh()
  writeFileSync(script(first), "console.log(JSON.stringify({wakes:[],text:'界'.repeat(3600000)}))")
  const stdout = []
  const status = launch({ argv: ["poll"], home: root, env: { XDG_STATE_HOME: path.join(root, "state") },
    git: () => ({ status: 0, stdout: first }), stdout: { write: text => stdout.push(text) } })
  assert.equal(status, 0)
  assert.equal(JSON.parse(String(stdout[0])).text.length, 3600000)
  for (const options of [{ error: { code: "ENOBUFS" }, status: null, output: '{"wakes":[' }, { output: "a".repeat(10 * 1024 * 1024 + 1) },
    { output: '{"wakes":[', status: 0 }, { output: '{"wakes":[', status: 1 }, { output: "" }, { argv: ["--json=false", "hooks", "poll"], output: '{"wakes":[' }]) {
    const result = refresh({ ...options, printed: () => assert.fail("forwarded an incomplete poll") })
    assert.equal(result.status, 1)
    assert.match(result.err.join(""), /poll-output/u)
  }
  assert.ok(existsSync(initial.log))
})

test("the installed launcher preserves real poll help and CLI usage errors after global flags", async () => {
  const { root, dir, commit, refresh, script } = await copies()
  const sha = commit("1")
  refresh()
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, "state"), DESK_DRAINS_RELEASE_URL: path.join(root, "offline") }
  const installed = installLauncher({ env }).path
  const direct = new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url)
  const scripts = path.dirname(script(sha))
  writeFileSync(script(sha), `import ${JSON.stringify(direct.href)}\n`)
  writeFileSync(path.join(scripts, "drains-launcher.mjs"), readFileSync(installed))
  writeFileSync(path.resolve(scripts, "../package.json"), readFileSync(new URL("../package.json", direct)))
  for (const argv of [
    ["--json=false", "help", "schedule", "poll"], ["poll", "--help"], ["help", "poll"], ["poll", "-h"],
    ["--json=false", "schedule", "poll", "--help"], ["poll", "--bogus"], ["why", "--bogus", "poll"],
  ]) {
    const invoke = entry => spawnSync(process.execPath, [entry, ...argv], { env, encoding: "utf8" })
    const expected = invoke(fileURLToPath(direct))
    utimesSync(path.join(dir, "last-fetch"), new Date(), new Date())
    const actual = invoke(installed)
    assert.equal(expected.status, argv.includes("--bogus") ? 2 : 0, expected.stderr)
    assert.deepEqual([actual.status, actual.stdout, actual.stderr], [expected.status, expected.stdout, expected.stderr], argv.join(" "))
  }
})

test("refreshing the launcher before its first run preserves an old copy and blocks a downgrade", async () => {
  const { root, dir, commit, refresh, script } = await copies()
  const env = { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, "state") }
  const first = commit("1")
  mkdirSync(path.dirname(script(first)), { recursive: true })
  writeFileSync(script(first), "throw Error('must not run')")
  const obsolete = path.join(path.dirname(script(first)), "drains-launcher.mjs")
  writeFileSync(obsolete, "throw Error('obsolete')")
  writeFileSync(path.join(dir, "last-fetch"), first)
  installLauncher({ env, source: obsolete })
  const direct = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
  const installed = spawnSync(process.execPath, [direct, "status"], { env, encoding: "utf8" })
  assert.equal(installed.status, 0, installed.stderr)
  const updated = JSON.parse(installed.stdout).launcher
  assert.equal(updated.path, path.join(dir, "run.mjs"))
  assert.equal(updated.sha256, digest(readFileSync(path.join(path.dirname(direct), "drains-launcher.mjs"))))
  const status = refresh({ argv: ["status"], now: () => new Date() })
  assert.equal(status.status, 1)
  assert.deepEqual(status.calls, [])
  assert.match(status.err.join(""), /older launcher/u)
  assert.equal(digest(readFileSync(updated.path)), updated.sha256)
  commit("2")
  assert.equal(refresh().status, 0)
  assert.ok(existsSync(script(first)))
})

test("a stale launcher guest cannot consume receipt polls or accept pickup saves", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["old", SPEC("release"), 1, true]])
  const mcp = path.join(cache, "entries", "old", "mcp")
  writeFileSync(path.join(mcp, "scripts", "drains-launcher.mjs"), "// previous release")
  writeFileSync(path.join(mcp, "package.json"), JSON.stringify({ name: "@ourostack/desk-mcp", scheduleReceiptProtocol: "desk-schedule-v1" }))
  for (const argv of [["poll", "--pickup-receipts"], ["--json", "ack", "--repo", "example/widgets", "--wake", "pickup-old"]]) {
    const result = run(root, cache, { argv })
    assert.equal(result.status, 1)
    assert.deepEqual(result.calls, [])
    assert.match(result.err.join(""), /pickup-held/u)
  }
})

test("a guest must declare support for schedule receipts before touching a UUID offer", async () => {
  const { dir, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  const scripts = path.dirname(script(first))
  const pkg = path.resolve(scripts, "../package.json")
  const bundled = path.join(scripts, "drains-launcher.mjs")
  writeFileSync(bundled, "// desk-drains: protects wake callbacks\n// desk-schedule-v1")
  const state = path.join(dir, "schedules-state.json")
  const offered = JSON.stringify({ example: { owedKey: randomUUID() } })
  writeFileSync(state, offered)
  for (const old of [null, "{", '{"toolProtocol":1}', '{"scheduleReceiptProtocol":"unsupported"}']) {
    if (old) writeFileSync(pkg, old)
    for (const argv of [["schedule", "poll"], ["--json", "schedule", "poll", "--state", state], ["schedule", "ack", "--name", "example"]]) {
      const result = refresh({ argv })
      assert.equal(result.status, 1)
      assert.deepEqual(result.calls, [])
      assert.match(result.err.join(""), /schedule.*held.*desk-schedule-v1/u)
    }
  }
  assert.equal(readFileSync(state, "utf8"), offered)
  assert.equal(refresh({ argv: ["why", "owner/repo#1"] }).status, 0)
  assert.equal(refresh({ argv: ["runtimes", "status"] }).status, 0)
  assert.equal(refresh({ argv: ["status"] }).status, 1, "do not reinstall an older launcher")
  writeFileSync(pkg, readFileSync(new URL("../../../../../plugins/desk/mcp/package.json", import.meta.url)))
  writeFileSync(bundled, readFileSync(new URL("../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs", import.meta.url)))
  assert.equal(refresh({ argv: ["status"] }).status, 0)
  const ready = refresh({ argv: ["schedule", "poll"] })
  assert.equal(ready.status, 0)
  assert.equal(ready.calls[0][1][0], script(first))
  unlinkSync(bundled)
  assert.equal(refresh({ argv: ["schedule", "poll"] }).status, 1, "a partial copy cannot re-arm the launcher")
})

test("a fallback or saved guest without a compatible producer cannot touch schedule state", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const cache = cacheOf(root, [["old", SPEC("release"), 1, true]])
  for (const source of [cache, path.join(root, "missing")]) {
    const result = run(root, source, { argv: ["--json", "schedule", "poll"] })
    assert.equal(result.status, 1)
    assert.deepEqual(result.calls, [])
    assert.match(result.err.join(""), /schedule.*held.*desk-schedule-v1/u)
    assert.equal(run(root, source, { argv: ["why", "owner/repo#1"] }).status, 0)
  }
  const mcp = path.join(cache, "entries", "old", "mcp")
  writeFileSync(path.join(mcp, "scripts", "drains-launcher.mjs"), readFileSync(new URL("../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs", import.meta.url)))
  writeFileSync(path.join(mcp, "package.json"), readFileSync(new URL("../../../../../plugins/desk/mcp/package.json", import.meta.url)))
  const fallback = run(root, path.join(root, "missing"), { argv: ["--json", "schedule", "poll"] })
  assert.equal(fallback.status, 0)
  assert.equal(fallback.calls[0][1][0], path.join(mcp, "scripts", "drains.js"))
})

test("a missing history, a writer or a damaged record holds cleanup without a fetch failure", async (t) => {
  const { dir, records, commit, refresh, script } = await copies()
  const old = "a".repeat(40)
  mkdirSync(path.dirname(script(old)), { recursive: true })
  writeFileSync(script(old), "historical")
  const first = commit("1")
  const initial = refresh()
  assert.equal(readFileSync(script(old), "utf8"), "historical")
  assert.match(initial.err.join(""), /prune-held/u)
  const second = commit("2")
  mkdirSync(records, { recursive: true })
  for (const [name, value] of [["offer.json.lock", ""], ["offer.json", "{"], ["offer.json", '{"version":2,"pin":null}'], ["offer.json", '{"version":2,"occurrence":"x","owner":"test","pin":{},"held":[]}']]) {
    const file = path.join(records, name)
    writeFileSync(file, value)
    const result = refresh()
    assert.equal(result.calls[0][1][0], script(second))
    assert.equal(result.status, 0)
    assert.match(result.err.join(""), /prune-held/u)
    assert.doesNotMatch(result.err.join(""), /fetch-failed/u)
    assert.ok(existsSync(script(first)))
    unlinkSync(file)
  }
  const read = fs.readdirSync
  t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (file === records) throw Object.assign(new Error("private"), { code: "EACCES" })
    return read(file, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const denied = refresh()
  assert.ok(existsSync(script(first)))
  assert.match(denied.err.join(""), /prune-held/u)
  assert.doesNotMatch(denied.err.join(""), /private|fetch-failed/u)
  assert.equal(readFileSync(path.join(dir, "last-fetch"), "utf8"), second)
})

test("a runner entering after the idle check cannot republish a release about to be pruned", async (t) => {
  const { dir, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  const next = commit("2")
  let peer
  const remove = fs.rmSync
  t.mock.method(fs, "rmSync", (file, ...args) => {
    if (file === path.join(dir, "releases", first)) {
      peer = refresh({ git: () => ({ status: 0, stdout: first }) })
    }
    return remove(file, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const published = refresh()
  assert.equal(published.status, 0)
  assert.equal(peer.calls[0][1][0], script(next))
  assert.equal(readFileSync(path.join(dir, "last-fetch"), "utf8"), next)
  assert.ok(existsSync(script(next)))
  assert.equal(existsSync(script(first)), false)
})

test("a peer that already published and exited before the runner scan owns last-fetch", async (t) => {
  const { dir, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  const next = commit("2")
  const stamp = path.join(dir, "last-fetch")
  const rename = fs.renameSync
  let peer
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to)
    if (to === stamp && readFileSync(stamp, "utf8") === next) peer = refresh({ git: () => ({ status: 0, stdout: first }) })
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.equal(refresh().calls[0][1][0], script(next))
  assert.equal(peer.calls[0][1][0], script(first))
  assert.equal(readFileSync(stamp, "utf8"), first)
  assert.ok(existsSync(script(first)))
})

test("a legacy bare pin and a pre-snapshot callback stay intact; a cleanup error does not roll back publication", async (t) => {
  const { dir, records, commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  mkdirSync(records, { recursive: true })
  const old = path.join(dir, "desk-release", "plugins", "desk", "mcp", "scripts", "drains.js")
  mkdirSync(path.dirname(old), { recursive: true })
  writeFileSync(old, "before snapshots")
  writeFileSync(ledger(records, "one"), JSON.stringify(offerRecord({ occurrence: "one", message: "wake" }, ["/node", script(first), "ack"], { legacy: true })))
  const spare = commit("2")
  refresh()
  assert.ok(existsSync(script(first)))
  assert.ok(existsSync(old))
  const remove = fs.rmSync
  t.mock.method(fs, "rmSync", (file, ...args) => {
    if (file === path.join(dir, "releases", spare)) throw new Error("private directory")
    return remove(file, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const third = commit("3")
  const result = refresh()
  assert.equal(result.calls[0][1][0], script(third))
  assert.match(result.err.join(""), /prune-held/u)
  assert.doesNotMatch(result.err.join(""), /private|fetch-failed/u)
})

test("a callback that could not be protected is not published", async (t) => {
  const { commit, refresh, script } = await copies()
  const first = commit("1")
  refresh()
  const write = fs.writeFileSync
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (file.includes(".drains-callbacks")) throw new Error("private")
    return write(file, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const output = JSON.stringify({ wakes: [{ done: ["/node", script(first), "ack", "--wake", "private"] }] })
  const result = refresh({ output, printed: () => assert.fail("printed an unprotected callback") })
  assert.equal(result.status, 1)
  assert.match(result.err.join(""), /callback-unrecorded/u)
  assert.doesNotMatch(readFileSync(result.log, "utf8"), /private/u)
})

test("a release that cannot be copied preserves the previous complete release and reports the failure", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  const first = commit("3.2.122")
  const env = { DESK_DRAINS_RELEASE_URL: repo }
  const seeded = run(root, path.join(root, "none"), { env, git: undefined })
  const dir = path.dirname(seeded.log)
  const second = commit("3.2.123")
  const failed = run(root, path.join(root, "none"), { env, git: (args, ms) => (args.includes("sparse-checkout") ? { status: 1, stderr: "No space left on device\n" } : spawnSync("git", args, { encoding: "utf8", timeout: ms })) })
  assert.equal(failed.status, 0, failed.err.join(""))
  assert.equal(failed.calls[0][2].env.DESK_DRAINS_RELEASE, first)
  assert.equal(readFileSync(failed.calls[0][1][0], "utf8"), "// 3.2.122\n")
  assert.match(failed.err[0], /fetch-failed: could not fetch the released Desk \(No space left on device\)/u)
  assert.equal(readFileSync(path.join(dir, "last-fetch"), "utf8"), first)
  assert.equal(existsSync(path.join(dir, "releases", `${second}.${process.pid}.tmp`)), false)
  const recovered = run(root, path.join(root, "none"), { env, git: undefined })
  assert.equal(recovered.calls[0][2].env.DESK_DRAINS_RELEASE, second)
  assert.deepEqual(recovered.err, [])
})

test("a runner whose script cannot be started is no longer shown as running", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  commit("3.2.122")
  const env = { XDG_STATE_HOME: path.join(root, "state"), DESK_DRAINS_RELEASE_URL: repo }
  assert.throws(() => launch({ argv: ["poll"], env, home: root, spawn: () => { throw new Error("spawn refused") } }), /spawn refused/u)
  assert.deepEqual(readdirSync(path.join(root, "state", "ouroboros-skills", "desk", "drains", "runners")), [])
})

test("a new release clears runners that have ended but preserves unknown entries", async () => {
  const root = await mkTempRoot("desk-launcher-")
  const { repo, commit } = releaseRepo(root)
  commit("3.2.122")
  const env = { DESK_DRAINS_RELEASE_URL: repo }
  const seeded = run(root, path.join(root, "none"), { env, git: undefined })
  const dir = path.dirname(seeded.log)
  const stale = path.join(dir, "runners", "2147483646-00000000-0000-0000-0000-000000000000")
  const unknown = path.join(dir, "runners", "unrecognised")
  writeFileSync(stale, "")
  writeFileSync(unknown, "")
  commit("3.2.123")
  assert.equal(run(root, path.join(root, "none"), { env, git: undefined }).status, 0)
  assert.equal(existsSync(stale), false)
  assert.equal(existsSync(unknown), true)
  assert.equal(existsSync(seeded.calls[0][1][0]), true, "unknown ownership retains old copies")
  unlinkSync(unknown)
  assert.equal(run(root, path.join(root, "none"), { env, git: undefined }).status, 0)
  assert.equal(existsSync(seeded.calls[0][1][0]), false)
})

test("release advances between probe and fetch publish the checked-out commit, not the probe", async () => {
  for (const existing of [false, true]) {
    const root = await mkTempRoot("desk-launcher-")
    const { repo, commit } = releaseRepo(root)
    commit("3.2.122")
    const env = { DESK_DRAINS_RELEASE_URL: repo }
    if (existing) run(root, path.join(root, "none"), { env, git: undefined })
    commit("3.2.123")
    let fetched
    const git = (args, ms) => {
      const result = spawnSync("git", args, { encoding: "utf8", timeout: ms })
      if (args.includes("ls-remote")) fetched = commit("3.2.124")
      return result
    }
    const selected = run(root, path.join(root, "none"), { env, git })
    assert.equal(selected.status, 0, selected.err.join(""))
    assert.equal(readFileSync(selected.calls[0][1][0], "utf8"), "// 3.2.124\n")
    assert.equal(selected.calls[0][2].env.DESK_DRAINS_RELEASE, fetched)
    assert.equal(readFileSync(path.join(path.dirname(selected.log), "last-fetch"), "utf8"), fetched)
  }
})
