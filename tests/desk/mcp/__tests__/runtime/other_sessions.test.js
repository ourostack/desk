// Boot tells the agent which other sessions work in this repo on this machine, and the few rules that follow.
import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { describe, localWorktrees, otherSessions, parseProcesses, parseWorktrees, sessionProcesses } from "../../../../../plugins/desk/mcp/src/runtime/other-sessions.js"
import { bootContext, bootKey, startBoot } from "../../../../../plugins/desk/mcp/src/runtime/startup-boot.js"
import { mkTempRoot } from "../_temp_roots.js"

// Paths are written POSIX-style and resolved for the platform; output is compared with the drive and backslashes removed.
const P = (value) => path.resolve(value)
const norm = (text) => text.replaceAll("\\", "/").replace(/\b[A-Za-z]:/gu, "")
const view = (result) => result.lines.map(norm)
const porcelain = (...trees) => trees.map(([dir, branch]) => `worktree ${P(dir)}\nHEAD 0123456789abcdef\n${branch === "detached" ? "detached" : `branch refs/heads/${branch}`}\n`).join("\n")

test("boot without a card flags only another live worktree naming the same issue or outcome", () => {
  const warning = (own, other, sessions = 1) => {
    const trees = [{ dir: "/here", branch: own, activity: null, sessions: 0 }, { dir: "/other", branch: other, activity: null, sessions, upMs: 500 }]
    return describe({ trees, current: "/here", now: 5000, home: "/home" }).filter(line => /coordinate before editing/iu.test(line))
  }
  assert.equal(warning("drain/issue-43", "fix/issue-43-water").length, 1)
  assert.equal(warning("fix/replace-filter", "feat/replace-filter").length, 1)
  for (const [mine, theirs] of [["fix/issue-43", "fix/issue-430"], ["main", "topic/main"], ["review/issue-43", "fix/issue-43"],
    ["fix/replace-filter", "review/replace-filter"], ["verify/issue-43", "fix/issue-43"], ["fix/replace-filter", "feature/supply-filter"]]) {
    assert.deepEqual(warning(mine, theirs), [])
  }
  assert.deepEqual(warning("fix/issue-43", "another/issue-43", 0), [])
})

test("intake ignores unregistered, detached and incomplete peers without losing valid worktrees", async () => {
  const base = realpathSync(await mkTempRoot("intake-trees-"))
  assert.equal(await localWorktrees(base), null)
  const folder = path.join(base, ".git", "worktrees")
  for (const entry of ["removed", "detached", "broken", "oversized"]) mkdirSync(path.join(folder, entry), { recursive: true })
  writeFileSync(path.join(base, ".git", "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(path.join(folder, "removed", "HEAD"), "ref: refs/heads/issue-13\n")
  writeFileSync(path.join(folder, "removed", "gitdir"), path.join(base, "gone", ".git"))
  writeFileSync(path.join(folder, "detached", "HEAD"), "a".repeat(40))
  writeFileSync(path.join(folder, "oversized", "HEAD"), "a".repeat(4097))
  assert.deepEqual((await localWorktrees(base)).trees.map(t => t.branch), ["main"])
  writeFileSync(path.join(base, ".git", "HEAD"), "b".repeat(40))
  assert.equal(await localWorktrees(base), null)
})

test("git's worktree list reads as directories and branches, leaving out one git would prune", () => {
  const text = `${porcelain(["/r/main", "main"], ["/r/wt/a", "feature-a"], ["/r/wt/b", "detached"])}\nworktree /r/bare\nbare\n\nworktree /r/odd\nHEAD 0123\n\nworktree /r/gone\nHEAD 0123\nbranch refs/heads/gone\nprunable gitdir file points to non-existent location\n`
  const trees = parseWorktrees(text)
  assert.deepEqual(trees.map(({ dir, branch }) => [dir, branch]), [[path.resolve("/r/main"), "main"], [path.resolve("/r/wt/a"), "feature-a"], [path.resolve("/r/wt/b"), "detached HEAD"], [path.resolve("/r/bare"), "no branch"], [path.resolve("/r/odd"), "no branch"]])
  assert.deepEqual(trees.map(({ bare }) => bare), [false, false, false, true, false])
})

test("only one process per session counts, and never this session's own", () => {
  const rows = parseProcesses([
    "  100     1 1-02:03:04 /bin/agency copilot --server --stdio",
    "  101   100    05:10 /cache/copilot-runtime --server --stdio",
    "  102   101       00:09 /cache/copilot extension_bootstrap.mjs",
    "  200     1       07:30 /bin/node /usr/local/bin/copilot --resume",
    "  201   200       07:29 /cache/copilot-runtime --server",
    "  300     1    10:00:00 /bin/agency copilot --server --stdio",
    "  301   300       00:01 /cache/copilot-runtime --server",
    "  400     1       00:02 /usr/bin/vim copilot-notes.md",
  ].join("\n"))
  assert.deepEqual(rows.find((row) => row.pid === 100).up, ((24 + 2) * 60 + 3) * 60 * 1000 + 4000)
  assert.deepEqual(sessionProcesses(rows).map((row) => row.pid), [100, 200, 300])
  assert.deepEqual(sessionProcesses(rows, { hostPid: 102 }).map((row) => row.pid), [200, 300], "the live hook still identifies its ancestor")
  assert.deepEqual(sessionProcesses(rows, { hostPid: 301 }).map((row) => row.pid), [100, 200], "the session that runs boot is left out through its parent chain")
})

test("a runtime behind a shell belongs to its Copilot wrapper, but a separate Claude session still counts", () => {
  const rows = parseProcesses([
    "100 1 08:28 /bin/agency copilot",
    "101 100 08:25 /bin/sh",
    "102 101 08:23 /cache/copilot-runtime",
    "200 102 01:00 /bin/node /lib/node_modules/@anthropic-ai/claude-code/cli.js",
    "201 200 00:59 /bin/copilot",
    "300 1 03:00 /usr/bin/vim /bin/claude",
  ].join("\n"))
  assert.deepEqual(sessionProcesses(rows).map((row) => row.pid), [100, 200, 201])
  assert.deepEqual(sessionProcesses(rows, { hostPid: 102 }).map((row) => row.pid), [200, 201])
  assert.deepEqual(sessionProcesses(rows, { hostPid: 200 }).map((row) => row.pid), [100, 201])
})

test("an npm install of Copilot runs as a node launcher and its native child, and they count as one session", () => {
  const alone = [
    "node 2 1 01:00 node /usr/local/bin/copilot -p hello",
    "copilot 24 2 00:59 /usr/local/lib/node_modules/@github/copilot/node_modules/@github/copilot-linux-x64/copilot -p hello",
  ]
  const second = ["node 50 1 00:40 node /usr/local/bin/copilot", "copilot 51 50 00:39 /opt/copilot-linux-x64/copilot"]
  const nested = ["bash 60 24 00:21 /bin/bash", "node 61 60 00:20 node /usr/local/bin/copilot -p task", "copilot 62 61 00:19 /opt/copilot-linux-x64/copilot -p task"]
  const direct = ["copilot 70 24 00:10 /opt/copilot-linux-x64/copilot -p task"]
  for (const hostPid of [2, 24]) {
    const others = (...rows) => sessionProcesses(parseProcesses([...alone, ...rows.flat()].join("\n")), { hostPid }).map((row) => row.pid)
    assert.deepEqual(others(), [], `alone, seen from ${hostPid}`)
    assert.deepEqual(others(second), [50], `a second session, seen from ${hostPid}`)
    assert.deepEqual(others(nested), [61], `a session this one started from its shell, seen from ${hostPid}`)
    assert.deepEqual(others(direct), [70], `a session the native process started itself, seen from ${hostPid}`)
  }
  assert.deepEqual(sessionProcesses(parseProcesses([...alone, ...second].join("\n"))).map((row) => row.pid), [2, 50], "each pair counts once when this session is unknown")
  const shellUnderNode = ["node 80 1 00:40 node /usr/local/bin/copilot", "bash 81 80 00:30 /bin/bash", "copilot 82 81 00:29 /opt/copilot-linux-x64/copilot -p task"]
  assert.deepEqual(sessionProcesses(parseProcesses(shellUnderNode.join("\n"))).map((row) => row.pid), [80, 82], "only the launcher's direct child is its other half")
})

test("spaces in a launcher or executable path do not hide a session or turn an argument into one", () => {
  const rows = parseProcesses([
    "agency 100 1 08:28 /Applications/GitHub Copilot.app/Contents/MacOS/agency copilot",
    "copilot-runtime 101 100 08:25 /Library/Application Support/agents/copilot-runtime",
    "node 200 1 01:00 /opt/Node Tools/node /Users/Example User/node_modules/@anthropic-ai/claude-code/cli.js",
    "300 1 03:00 /Users/Example User/bin/claude --resume",
    "node 400 1 03:00 /bin/node /Users/Example User/bin/copilot",
    "500 1 03:00 /usr/bin/vim /Users/Example User/bin/claude",
    "501 1 03:00 /bin/sh -c /opt/Node Tools/node /bin/copilot",
    "502 1 03:00 /bin/node /scripts/test.js /Users/Example User/bin/copilot",
    "vim 503 1 03:00 /usr/bin/vim project/claude",
    "node 504 1 03:00 /usr/bin/node /app/test.js my/copilot",
  ].join("\n"))
  assert.deepEqual(sessionProcesses(rows).map((row) => row.pid), [100, 200, 300, 400])
  assert.deepEqual(sessionProcesses(rows, { hostPid: 101 }).map((row) => row.pid), [200, 300, 400])
})

function machine({ trees, processes = "", cwds = {}, throwPs = false }) {
  return async (file, args) => {
    if (file === "git" && args[0] === "worktree") return porcelain(...trees)
    if (file === "git") return `${P(trees.find(([dir]) => dir === "/r/wt/me")?.[0] ?? trees[0][0])}\n`
    if (throwPs) throw new Error("spawn ps ENOENT")
    if (file === "ps") return processes
    if (file === "lsof") return Object.entries(cwds).map(([pid, cwd]) => `p${pid}\nfcwd\nn${P(cwd)}`).join("\n")
    throw new Error(`unexpected ${file}`)
  }
}

test("boot lists the other worktrees and sessions here, this one first, and the rules", async () => {
  const trees = [["/r/main", "main"], ["/r/wt/me", "mine"], ["/r/wt/other", "theirs"]]
  const result = await otherSessions({
    cwd: "/r/wt/me", env: { DESK_SESSION_HOST_PID: "501", DESK_SESSION_HOST_START: "2026-11-13T11:00:00Z" }, platform: "linux", home: "/h", now: () => Date.parse("2026-11-13T12:00:00Z"),
    inspect: machine({
      trees,
      processes: "  500     1 02:00:00 /bin/agency copilot --server\n  501   500    01:00:00 Fri Nov 13 11:00:00 2026 /cache/copilot-runtime --server\n  600     1 03:30 /bin/agency copilot --server\n  700     1 04:00 /bin/agency copilot --server\n",
      cwds: { 600: "/r/wt/other/src", 700: "/r/main" },
    }),
  })
  assert.equal(result.worktrees, 3)
  assert.equal(result.sessions, 2)
  const [head, mine, ...rest] = view(result)
  assert.equal(head, "Other work on this machine in this repo: 3 worktrees, 2 other running sessions.")
  assert.equal(mine, "- /r/wt/me (mine): you are here")
  assert.ok(rest.includes("- /r/wt/other (theirs): 1 session running (up 4 min)"), rest.join("\n"))
  assert.ok(rest.includes("- /r/main (the shared main checkout, main): 1 session running (up 4 min)"), rest.join("\n"))
  assert.match(view(result).at(-1), /^Rules while others work here: in a shared checkout \(the main one, or any folder another session uses\) never stash, reset, clean, switch branches or delete files you did not create, even when asked to tidy it; never touch, move or remove another session's worktree\. Do that work in your own worktree instead \(`git worktree add <dir> -b <branch> origin\/main`\), and remove only what you created\.$/u)
})

const copilot = "100 1 08:28 Wed Dec 23 23:00:00 2026 /bin/agency copilot --server\n101 100 08:25 Wed Dec 23 23:00:03 2026 /bin/copilot-runtime --stdio"
const identified = { DESK_SESSION_HOST_PID: "101", DESK_SESSION_HOST_START: "2026-12-23T23:00:03Z" }
const peer = "200 1 03:28 Wed Dec 23 23:05:00 2026 /bin/agency copilot --private nonpublic\n201 200 03:25 Wed Dec 23 23:05:03 2026 /bin/copilot-runtime"
const here = "/r/wt/me"
const report = (env, processes, cwds) => otherSessions({
  cwd: here, env, platform: "darwin", home: "/h", now: () => Date.parse("2026-12-23T23:08:28Z"),
  inspect: machine({ trees: [["/r/main", "main"], [here, "work"]], processes, cwds }),
})

test("a prompt mentioning extension_bootstrap.mjs keeps the peer visible while Copilot extension launches stay out", async () => {
  const helpers = "300 1 01:00 /bin/copilot extension_bootstrap.mjs\n301 1 00:30 /bin/copilot-runtime /opt/Agent Tools/extension_bootstrap.mjs --stdio"
  for (const command of ["/bin/claude -p inspect extension_bootstrap.mjs", "/bin/copilot --prompt /repo/extension_bootstrap.mjs", "/bin/copilot --prompt=/repo/extension_bootstrap.mjs", "/bin/agency copilot --resume extension_bootstrap"]) {
    const rows = `${copilot}\n200 1 03:28 Wed Dec 23 23:05:00 2026 ${command}\n${helpers}`
    const shared = await report(identified, rows, { 200: here, 300: here, 301: here })
    assert.equal(shared.sessions, 1)
    assert.match(shared.lines[1], /1 session besides yours.*PID 200.*2026-12-23T23:05:00Z/u)
    assert.doesNotMatch(shared.lines.join("\n"), /extension_bootstrap|PID 30[01]/u)
  }
})

for (const [name, host, pid] of [["Copilot", copilot, 101], ["Claude Code", "110 1 08:25 Wed Dec 23 23:00:03 2026 /bin/claude --resume", 110]]) {
  test(`${name}: the detached boot still knows its session after the hook shell exits`, async () => {
    const folder = await mkTempRoot("session-hook-")
    const sessionId = name === "Copilot" ? "session" : undefined
    const env = sessionId ? {} : { CLAUDE_PROJECT_DIR: folder }
    const before = `${host}\n102 ${pid} 00:01 Wed Dec 23 23:08:27 2026 /bin/sh`
    let child
    startBoot({
      key: bootKey({ folder, sessionId }), folder, sessionId, env, fresh: true, stateDir: folder,
      hostOptions: { platform: "darwin", parentPid: 102, inspect: (_, args) => before.split("\n").find((line) => line.startsWith(`${args.at(-1)} `)) },
      spawn: (_, __, options) => { child = options.env; return {} },
    })
    assert.equal(child.DESK_SESSION_HOST_PID, String(pid), "the nearest host survives shell 102")
    assert.equal(child.DESK_SESSION_HOST_START, "2026-12-23T23:00:03Z")
    const cwds = { 100: here, 101: here, 110: here, 200: here, 201: here }
    const alone = await report(child, host, cwds)
    assert.equal(alone.sessions, 0)
    assert.doesNotMatch(alone.lines[1], /besides yours/u)
    const shared = await report(child, `${host}\n${peer}`, cwds)
    assert.equal(shared.sessions, 1)
    assert.match(shared.lines[1], /1 session besides yours.*PID 200.*2026-12-23T23:05:00Z/u)
    assert.doesNotMatch(shared.lines.join("\n"), /nonpublic|--private|PID (?:100|101|110|201)/u)
    assert.match(shared.lines.at(-1), /never stash, reset, clean/u)
  })
}

test("a missing, unrelated or reused host PID leaves this folder uncertain without losing sessions elsewhere", async () => {
  const rows = `${copilot}\n${peer}\n300 1 03:00 /bin/claude\n400 1 00:03 /bin/sh`
  for (const env of [{}, { DESK_SESSION_HOST_PID: "102" }, { DESK_SESSION_HOST_PID: "400" }, { DESK_SESSION_HOST_PID: "101" }, { DESK_SESSION_HOST_PID: "101", DESK_SESSION_HOST_START: "2026-12-23T22:00:00Z" }]) {
    const result = await report(env, rows, { 100: here, 200: here, 300: "/r/main" })
    assert.equal(result.sessions, null)
    assert.doesNotMatch(result.lines.join("\n"), /besides yours|\d+ other running/u)
    assert.match(result.lines[1], /may include yours.*PID 100.*PID 200/u)
    assert.match(result.lines[2], /1 session running/u)
  }
  const gone = await report({ DESK_SESSION_HOST_PID: "102" }, copilot, { 100: here, 101: here })
  assert.doesNotMatch(gone.lines.join("\n"), /besides yours|1 other running/u)
  assert.match(gone.lines[1], /may be your session/u)
})

test("a partial folder lookup still identifies a peer without claiming an exact count or start time", async () => {
  const result = await report(identified, `${copilot}\n200 1 03:28 /bin/copilot\n300 1 05:00 /bin/claude`, { 200: here })
  assert.equal(result.sessions, null)
  assert.match(result.lines[1], /at least 1 session besides yours.*PID 200.*about 2026-12-23T23:05:00Z/u)
})

test("a nonzero lsof exit retains a peer in the only checkout and keeps the total uncertain", async () => {
  const inspect = machine({ trees: [[here, "main"]], processes: `${copilot}\n${peer}\n300 1 05:00 /bin/claude`, cwds: { 200: here } })
  const result = await otherSessions({
    cwd: here, env: identified, platform: "linux", home: "/h", now: Date.now,
    inspect: async (file, args) => {
      const stdout = await inspect(file, args)
      if (file === "lsof") throw Object.assign(new Error("private diagnostic"), { code: 1, stdout })
      return stdout
    },
  })
  assert.equal(result.sessions, null)
  assert.match(result.lines[1], /at least 1 session besides yours.*PID 200.*2026-12-23T23:05:00Z/u)
  assert.match(result.lines.at(-1), /never stash, reset, clean/u)
  assert.doesNotMatch(result.lines.join("\n"), /private|nonpublic/u)
})

test("a missing lsof command cannot establish that this folder is empty", async () => {
  const inspect = machine({ trees: [["/r/main", "main"], [here, "work"]], processes: `${copilot}\n${peer}` })
  const result = await otherSessions({
    cwd: here, env: identified, platform: "linux", home: "/h", now: Date.now,
    inspect: async (file, args) => {
      if (file === "lsof") throw Object.assign(new Error("private diagnostic"), { code: "ENOENT" })
      return inspect(file, args)
    },
  })
  assert.equal(result.sessions, null)
  assert.doesNotMatch(result.lines.join("\n"), /private|0 other running/u)
})

test("a shared folder keeps the session evidence within Claude's boot preview", async () => {
  const others = Array.from({ length: 8 }, (_, i) => `${300 + i} 1 03:00 /bin/copilot`)
  const cwds = Object.fromEntries(others.map((_, i) => [300 + i, here]))
  const result = await report({ DESK_SESSION_HOST_PID: "100", DESK_SESSION_HOST_START: "2026-12-23T23:00:00Z" }, [copilot, ...others].join("\n"), { 101: here, ...cwds })
  assert.equal(result.sessions, 8)
  assert.match(result.lines[1], /8 sessions besides yours.*PID 300.*more/u)
  assert.doesNotMatch(result.lines[1], /PID 101|PID 307/u)
  const text = formatBootText({ status: "ready", degraded: [], pending: [], other_sessions: result })
  const context = bootContext({ boot: { text, seconds: 1 }, maxChars: 1500 })
  assert.match(context.text, /never stash, reset, clean/u)
  assert.ok(context.text.length <= 1500)
})

test("a lone identified session says nothing, and a machine without ps still names the other worktrees", async () => {
  const alone = await otherSessions({ cwd: "/r/main", env: identified, now: Date.now, home: "/h", platform: "linux", inspect: machine({ trees: [["/r/main", "main"]], processes: copilot, cwds: { 100: "/r/main" } }) })
  assert.equal(alone, null, "the only session in the only worktree: nobody else")
  const noPs = await otherSessions({ cwd: "/r/wt/me", env: {}, now: Date.now, home: "/h", platform: "linux", inspect: machine({ trees: [["/r/main", "main"], ["/r/wt/me", "mine"]], throwPs: true }) })
  assert.equal(noPs.worktrees, 2)
  assert.equal(noPs.sessions, null)
  assert.doesNotMatch(noPs.lines[0], /0 other running/u)
  const windows = await otherSessions({ cwd: "/r/wt/me", env: {}, now: Date.now, home: "/h", platform: "win32", inspect: machine({ trees: [["/r/main", "main"], ["/r/wt/me", "mine"]], throwPs: true }) })
  assert.equal(windows.worktrees, 2)
  assert.equal(windows.sessions, null)
})

test("a git that cannot answer in time, or a folder that is no repo, leaves boot unhindered", async () => {
  const slow = await otherSessions({ cwd: "/r", env: {}, now: Date.now, home: "/h", platform: "linux", budgetMs: 50, inspect: () => new Promise(() => {}) })
  assert.equal(slow, null)
  const notRepo = await otherSessions({ cwd: "/nowhere", env: {}, now: Date.now, home: "/h", platform: "linux", inspect: async () => { throw new Error("not a git repository") } })
  assert.equal(notRepo, null)
})

test("a long list shows this worktree first and counts the rest", () => {
  const now = Date.parse("2026-11-13T12:00:00Z")
  const trees = Array.from({ length: 10 }, (_, index) => ({ dir: `/r/wt/${index}`, branch: `b${index}`, activity: now - index * 60000, sessions: 0, upMs: null }))
  trees.push({ dir: "/r/wt/old", branch: "old", activity: now - 9 * 24 * 3600 * 1000, sessions: 0, upMs: null })
  const lines = describe({ trees, current: "/r/wt/9", home: P("/h"), now })
  assert.match(lines[1], /^- \/r\/wt\/9 \(b9\): you are here$/u)
  assert.equal(lines.filter((line) => line.startsWith("- /r")).length, 6)
  assert.match(lines.find((line) => line.startsWith("- and ")), /^- and 5 more worktrees, quiet for a day or more or past this list; `git worktree list` shows them$/u)
})

test("with a real repo and a linked worktree, boot names both", async () => {
  const base = realpathSync(await mkTempRoot("other-sessions-"))
  const git = (cwd, ...args) => {
    const done = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } })
    assert.equal(done.status, 0, done.stderr)
  }
  const main = path.join(base, "main")
  mkdirSync(main)
  git(main, "init", "-q", "-b", "main")
  writeFileSync(path.join(main, "a.txt"), "a\n")
  git(main, "add", ".")
  git(main, "commit", "-qm", "first")
  const linked = path.join(base, "linked")
  git(main, "worktree", "add", "-q", linked, "-b", "feature")
  const local = await localWorktrees(linked)
  assert.equal(local.branch, "feature")
  assert.deepEqual(local.trees.map(tree => tree.branch), ["main", "feature"])
  const result = await otherSessions({ cwd: linked, env: {}, now: Date.now, platform: "win32", home: base })
  assert.equal(result.worktrees, 2)
  assert.match(view(result)[1], /^- ~\/linked \(feature\): you are here$/u)
  assert.match(view(result)[2], /^- ~\/main \(the shared main checkout, main\): last git activity \d+ min ago$/u)
})

test("the boot text carries the lines, right after the status", () => {
  const text = formatBootText({ status: "ready", degraded: [], pending: [], root: { path: "/desk" }, other_sessions: { lines: ["Other work on this machine in this repo: 2 worktrees, 1 other running session.", "- /r/wt (b): you are here", "Rules while others work here: x"] } })
  assert.match(text, /^Desk boot: ready \| desk \/desk\nOther work on this machine in this repo: 2 worktrees, 1 other running session\.\n- \/r\/wt \(b\): you are here\nRules while others work here: x/u)
})

test("time spans read in minutes, hours and days, and a worktree with a session and no git activity still reads plainly", () => {
  const now = Date.parse("2026-11-13T12:00:00Z")
  const minute = 60 * 1000
  const tree = (dir, activity, sessions = 0, upMs = null) => ({ dir, branch: "b", activity, sessions, upMs })
  const lines = describe({
    trees: [tree("/r/main", now - 3 * minute), tree("/r/wt/h", now - 5 * 60 * minute, 2, 100 * minute), tree("/r/wt/d", null, 1, 3 * 24 * 60 * minute), tree("/r/wt/me", null)],
    current: "/r/wt/me", home: P("/h"), now,
  })
  assert.ok(lines.includes("- /r/main (the shared main checkout, b): last git activity 3 min ago"), lines.join("\n"))
  assert.ok(lines.includes("- /r/wt/h (b): 2 sessions running (up 2 h); last git activity 5 h ago"), lines.join("\n"))
  assert.ok(lines.includes("- /r/wt/d (b): 1 session running (up 3 days)"), lines.join("\n"))
  assert.ok(lines.includes("- /r/wt/me (b): you are here"), lines.join("\n"))
  assert.equal(describe({ trees: [tree("/r/wt/old", now - 5 * 24 * 60 * minute, 0), tree("/r/wt/me", null)], current: "/r/wt/me", home: P("/h"), now }).filter((line) => line.startsWith("- and ")).length, 1)
  assert.match(describe({ trees: [tree("/r/wt/old", now - 5 * 24 * 60 * minute), tree("/r/wt/me", null)], current: "/r/wt/me", home: P("/h"), now })[2], /^- and 1 more worktree, quiet/u)
  assert.equal(describe({ trees: [tree(path.join(P("/h"), "code", "x"), now - 1000, 0), tree("/r/wt/me", null)], current: "/r/wt/me", home: P("/h"), now }).some((line) => norm(line).startsWith("- ~/code/x ")), true)
})

test("a session whose folder is unknown, or outside every worktree, is not counted, and a machine with no sessions skips the folder lookup", async () => {
  const trees = [["/r/main", "main"], ["/r/wt/me", "mine"]]
  const base = { cwd: "/r/wt/me", env: {}, now: Date.now, home: "/h", platform: "linux" }
  const result = await otherSessions({ ...base, inspect: machine({ trees, processes: "  600     1 03:30 /bin/agency copilot --server\n  601     1 03:30 /bin/agency copilot --server\n", cwds: { 601: "/elsewhere" } }) })
  assert.equal(result.sessions, null)
  assert.doesNotMatch(result.lines[0], /0 other running/u)
  const calls = []
  const quiet = machine({ trees, processes: "" })
  await otherSessions({ ...base, inspect: async (file, args) => { calls.push(file); return quiet(file, args) } })
  assert.equal(calls.includes("lsof"), false)
})

test("a worktree whose .git file names no folder has no git activity to report", async () => {
  const base = realpathSync(await mkTempRoot("other-sessions-nogit-"))
  const wt = path.join(base, "wt")
  mkdirSync(wt)
  writeFileSync(path.join(wt, ".git"), "not a pointer\n")
  const result = await otherSessions({ cwd: wt, env: {}, now: Date.now, home: base, platform: "win32", inspect: async (file, args) => (args[0] === "worktree" ? porcelain([path.join(base, "main"), "main"], [wt, "mine"]) : `${wt}\n`) })
  assert.equal(view(result)[1], "- ~/wt (mine): you are here", "no activity fact for a worktree git cannot read")
  assert.match(view(result)[2], /^- and 1 more worktree, quiet/u)
})
