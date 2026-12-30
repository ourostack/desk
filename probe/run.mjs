// Runs Desk's own background scripts, in real time, against made-up slow gh and git commands. Usage: run.mjs <repo with plugins/desk> <case> <before|after> <commit>. Saves results.json.
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
const repo = path.resolve(process.argv[2]), which = process.argv[3], plugin = path.join(repo, "plugins/desk")
const version = JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin/plugin.json"), "utf8")).version
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "p4382-"))), home = path.join(tmp, "home"), bin = path.join(tmp, "bin"), log = path.join(tmp, "gh.log")
fs.mkdirSync(home); fs.mkdirSync(bin); fs.writeFileSync(log, "")
const env = { HOME: home, USER: "probe", LANG: "C", PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, XDG_STATE_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config"), GH_CONFIG_DIR: path.join(home, "gh"), PROBE_LOG: log }
const side = process.argv[4], commit = process.argv[5], checks = [], facts = {}
const clean = (v) => String(v).replace(/[^\x20-\x7e\n]/g, " ")
let bad = 0
const check = (ok, text) => { checks.push({ ok, text }); console.log(`${ok ? "OK  " : "FAIL"} ${text}`); if (!ok) bad += 1 }
const go = (args, extra = {}) => new Promise((resolve) => {
  const start = Date.now(), p = spawn(process.execPath, args, { env: { ...env, ...extra }, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] })
  let out = ""; p.stdout.on("data", (d) => { out += d }); p.stderr.on("data", (d) => { out += d })
  const guard = setTimeout(() => { p.kill("SIGKILL"); out += "\nPROBE GUARD: still running after 15 minutes" }, 15 * 60_000)
  p.on("close", (code) => { clearTimeout(guard); resolve({ code, out: out.replaceAll(tmp, "<tmp>").slice(0, 8000), start, seconds: Math.round((Date.now() - start) / 1000), ms: Date.now() - start }) })
})
fs.writeFileSync(path.join(bin, "gh"), `#!${process.execPath}
const fs = require("node:fs"), a = process.argv.slice(2), t = Date.now()
fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify({ t, a }) + "\\n")
const say = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v))
const store = "repos/ourostack/desk", route = String(a[7])
setTimeout(() => {
  if (a[0] === "--version") return say("gh version 2.99.0 (2026-01-01)\\n")
  if (a[0] === "auth" && a[1] === "status") return say("github.com\\n  ✓ Logged in to github.com account alice (keyring)\\n  - Active account: true\\n")
  if (a[0] === "auth" && a[1] === "token") return say("token-alice\\n")
  if (a[0] === "api" && a[1] === "user") return say(a.includes("--jq") ? "alice\\n" : { login: "alice" })
  if (route === store) return say({ private: false, permissions: { push: true, pull: true } })
  if (route.startsWith(store + "/issues?")) return say([])
  if (a[2] === "POST" && route === store + "/issues") return say({ number: 42, html_url: "https://github.com/ourostack/desk/issues/42" })
  process.stderr.write("unexpected call\\n"); process.exitCode = 1
}, Number(process.env.PROBE_SECONDS) * 1000)
`, { mode: 0o755 })
const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
console.log(`== Desk ${version}, ${which}`)
if (which.startsWith("lookup")) {
  const root = path.join(tmp, "desk"); fs.mkdirSync(root)
  const hang = which === "lookup-hang", r = await go([path.join(plugin, "mcp/scripts/tidy-status.js"), "--refresh-identity", "--root", root], { PROBE_SECONDS: hang ? "3600" : "20" })
  const file = path.join(env.XDG_STATE_HOME, "ouroboros-skills/desk/identity-cache.json")
  const saved = fs.existsSync(file) ? Object.values(JSON.parse(fs.readFileSync(file, "utf8")))[0]?.identity : "nothing saved"
  console.log(`ended after ${r.seconds} s, exit ${r.code}, gh calls ${calls().length}, saved identity: ${saved}\n${r.out}`)
  Object.assign(facts, { seconds: r.seconds, exit: r.code, ghCalls: calls().length, savedIdentity: saved, output: clean(r.out) })
  check(calls().length > 0, "the made-up gh was called")
  if (hang) { check(r.seconds >= 295 && r.seconds <= 330, "a lookup that hangs is stopped at five minutes"); check(saved === null, "it finds nobody") }
  else check(saved === "alice", "a lookup that takes 20 seconds finds the member")
} else if (which === "startup-lookup") {
  const root = path.join(tmp, "desk"); fs.mkdirSync(path.join(root, "_meta"), { recursive: true })
  fs.writeFileSync(path.join(root, "_meta/desks.md"), "# Desks\n\n| alias | identity | path |\n|---|---|---|\n| ann | alice | desks/ann |\n| bob | bob | desks/bob |\n")
  const r = await go([path.join(plugin, "mcp/scripts/tidy-status.js"), "--detect"], { PROBE_SECONDS: "3600", DESK: root })
  await new Promise((resolve) => setTimeout(resolve, 5000))
  Object.assign(facts, { milliseconds: r.ms, exit: r.code, ghCalls: calls().length, output: clean(r.out) })
  check(calls().length > 0, "the background lookup was started"); check(r.ms < 5000, "session start's own check doesn't wait for a hung lookup")
} else if (which === "startup-worktrees") {
  const fx = await import(pathToFileURL(path.join(repo, "tests/desk/mcp/__tests__/runtime/_workspace_tidy_fixture.js")))
  const f = await fx.fixture(), done = await fx.worktree(f)
  const { runBootChecks, workspaceTidyCheck } = (await import(pathToFileURL(path.join(plugin, "hooks/lib/boot-checks.cjs")))).default
  let launched = 0
  const options = { host: "claude", env: { ...env, DESK: f.desk }, checks: [workspaceTidyCheck], launch: async () => { launched += 1 } }
  await runBootChecks(options)
  fs.writeFileSync("/tmp/probe-list-seconds", "3600")
  const start = performance.now(), line = await runBootChecks(options), ms = Math.round(performance.now() - start)
  const slowed = fs.existsSync("/tmp/probe-list-count")
  Object.assign(facts, { milliseconds: ms, line: clean(line), listReached: slowed, repairsLaunched: launched, finishedWorktreeThere: fs.existsSync(done.directory) })
  check(slowed, "the hung worktree list was reached"); check(ms < 1000, "session start stops waiting within a second"); check(fs.existsSync(done.directory), "and nothing is removed")
} else if (which.startsWith("report")) {
  const wait = { "report-slow": 8, "report-too-slow": 45, "report-hang": 3600 }[which]
  const r = await go([path.join(plugin, "mcp/scripts/file-desk-problem.js"), "--mechanism", "desk-sync", "--reason", "push rejected by a made-up remote", "--host", "claude"], { PROBE_SECONDS: String(wait) })
  const all = calls(), filed = all.filter(({ a }) => a[2] === "POST" && a[7] === "repos/ourostack/desk/issues").length
  console.log(`ended after ${r.seconds} s, exit ${r.code}, filed ${filed}; calls started at ${all.map(({ t, a }) => `${Math.round((t - r.start) / 1000)}s ${a[0] === "api" ? `${a[2]} ${String(a[7]).split("?")[0]}` : a.slice(0, 2).join(" ")}`).join("; ")}\n${r.out}`)
  Object.assign(facts, { seconds: r.seconds, exit: r.code, createCallsStarted: filed, calls: all.map(({ t, a }) => ({ atSecond: Math.round((t - r.start) / 1000), call: a[0] === "api" ? `${a[2]} ${String(a[7]).split("?")[0]}` : a.slice(0, 2).join(" ") })), output: clean(r.out) })
  check(all.length > 0, "the made-up gh was called")
  if (which === "report-slow") check(filed === 1, "a slow report files once")
  else { check(r.seconds >= 295 && r.seconds <= 330, "the report ends at five minutes"); check(all.every(({ t }) => t - r.start <= 302_000), "no call starts after five minutes") }
} else {
  const fx = await import(pathToFileURL(path.join(repo, "tests/desk/mcp/__tests__/runtime/_workspace_tidy_fixture.js")))
  const f = await fx.fixture(), done = await fx.worktree(f), open = path.join(f.root, "open")
  fx.git(f.repo, "worktree", "add", "-b", "open", open, "main")
  const hang = which === "worktrees-hang"
  fs.writeFileSync("/tmp/probe-list-seconds", hang ? "3600" : which === "worktrees-30" ? "30" : "60")
  const r = await go([path.join(plugin, "hooks/boot-checks.cjs"), "--repair", f.desk])
  fs.rmSync("/tmp/probe-list-seconds")
  const slowed = fs.existsSync("/tmp/probe-list-count") ? fs.readFileSync("/tmp/probe-list-count", "utf8").trim().split("\n").length : 0
  console.log(`ended after ${r.seconds} s, exit ${r.code}, slowed lists ${slowed}; finished worktree there: ${fs.existsSync(done.directory)}, open one there: ${fs.existsSync(open)}\n${r.out}`)
  Object.assign(facts, { seconds: r.seconds, exit: r.code, slowedLists: slowed, finishedWorktreeThere: fs.existsSync(done.directory), openWorktreeThere: fs.existsSync(open), output: clean(r.out) })
  check(slowed > 0, "the slow worktree list ran"); check(fs.existsSync(open), "the open worktree is kept")
  if (hang) { check(r.seconds >= 295 && r.seconds <= 330, "a list that hangs is stopped at five minutes"); check(fs.existsSync(done.directory), "and nothing is removed") }
  else check(!fs.existsSync(done.directory), "a slow list still lets the finished worktree be removed")
}
// The release before the fix should show the old limits in every case but session start's, which didn't change.
const wanted = side === "after" || which.startsWith("startup") ? bad === 0 : bad > 0
fs.writeFileSync("results.json", JSON.stringify({ version, commit, side, case: which, allChecksPassed: bad === 0, asExpectedForThisSide: wanted, checks, ...facts }, null, 2))
console.log(wanted ? "RESULT as expected for this side" : "RESULT not as expected for this side")
process.exit(wanted ? 0 : 1)
