import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"

const task = "resume-quiet-drain-claims-1a106f3d-step-4420-attempt-1"
const installed = fs.realpathSync(process.argv[2])
const plugin = path.join(installed, "plugins", "desk")
const version = JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"))).version
if (version !== process.env.OBSERVE_VERSION) throw new Error("Installed version does not match the job")
const root = path.join(process.env.RUNNER_TEMP || os.tmpdir(), task, `${version}-${process.platform}`)
if (fs.existsSync(root)) throw new Error("Observation directory already exists; refusing reuse")
fs.mkdirSync(root, { recursive: true })
const resources = path.join(root, "resources.jsonl")
const note = (kind, value) => fs.appendFileSync(resources, JSON.stringify({ at: new Date().toISOString(), kind, ...value }) + "\n")
note("created-directory", { path: root })
note("created-file", { path: resources })
const mkdir = (p) => { fs.mkdirSync(p, { recursive: true }); note("created-directory", { path: p }) }
const write = (p, value, options) => { fs.writeFileSync(p, value, options); note("created-file", { path: p }) }
const observations = []
const record = (scenario, result) => {
  const row = { version, platform: process.platform, scenario, ...result }
  observations.push(row)
  console.log("OBSERVATION " + JSON.stringify(row))
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const realGit = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["git"], { encoding: "utf8" }).stdout.trim().split(/\r?\n/)[0]
if (!realGit) throw new Error("Git is missing")
const baseEnv = {
  PATH: process.env.PATH, HOME: path.join(root, "unused-home"), USERPROFILE: path.join(root, "unused-home"),
  SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
  LANG: "C.UTF-8", LC_ALL: "C.UTF-8", USER: "observer", USERNAME: "observer",
  GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
  DESK_FACTORY_AUTOSEND: "0",
}
const clean = (s) => String(s).replaceAll(root, "<probe-root>").replaceAll(installed, "<installed>").slice(0, 10000)
const active = new Set()
function launch(command, args, env, cwd, deadlineMs = 390000, detached = false) {
  const started = Date.now()
  const child = spawn(command, args, { env, cwd, detached, stdio: detached ? "ignore" : ["ignore", "pipe", "pipe"] })
  const entry = { child, command, args, deadline: started + deadlineMs }
  active.add(entry)
  note("process-start", { pid: child.pid, command, args, deadline: new Date(entry.deadline).toISOString() })
  let output = "", timedOut = false
  child.stdout?.on("data", (chunk) => { output = (output + chunk).slice(-20000) })
  child.stderr?.on("data", (chunk) => { output = (output + chunk).slice(-20000) })
  const timer = setTimeout(() => {
    timedOut = true
    if (child.exitCode === null && child.signalCode === null) {
      note("process-deadline", { pid: child.pid, command, args })
      child.kill("SIGTERM")
    }
  }, deadlineMs)
  const ended = new Promise((resolve) => {
    child.once("error", (error) => { output += error.message })
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      active.delete(entry)
      note("process-exit", { pid: child.pid, code, signal })
      resolve({ code, signal, timedOut, seconds: (Date.now() - started) / 1000, output: clean(output) })
    })
  })
  return { child, ended }
}
const git = (cwd, ...args) => {
  const r = spawnSync(realGit, args, { cwd, env: baseEnv, encoding: "utf8", timeout: 30000 })
  if (r.status !== 0) throw new Error(`Synthetic Git setup failed: ${clean(r.stderr)}`)
  return r.stdout.trim()
}
const readLines = (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
function fixture(name, extra = {}) {
  const dir = path.join(root, name), home = path.join(dir, "home"), bin = path.join(dir, "bin")
  for (const p of [dir, home, bin]) mkdir(p)
  const log = path.join(dir, "calls.jsonl")
  write(log, "")
  const env = {
    ...baseEnv, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"),
    LOCALAPPDATA: path.join(home, "local"), XDG_STATE_HOME: path.join(home, "state"),
    XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"),
    GH_CONFIG_DIR: path.join(home, "gh"), PATH: `${bin}${path.delimiter}${baseEnv.PATH}`,
    PROBE_LOG: log, PROBE_REAL_GIT: realGit, ...extra,
  }
  return { dir, home, bin, log, env }
}
const ghSource = `#!${process.execPath}
const fs = require("node:fs"), a = process.argv.slice(2);
fs.appendFileSync(process.env.PROBE_LOG, JSON.stringify({time:Date.now(),pid:process.pid,args:a.filter(x=>!String(x).startsWith("Authorization:"))})+"\\n");
const route = a.find(x=>x.startsWith("repos/"));
const post = a.includes("POST");
setTimeout(()=>{
 const say=x=>process.stdout.write(typeof x==="string"?x:JSON.stringify(x));
 if(a[0]==="--version") return say("gh version 2.99.0\\n");
 if(a[0]==="auth" && a[1]==="status") return say("github.com\\n  Logged in to github.com account probe-observer (keyring)\\n  - Active account: true\\n");
 if(a[0]==="auth" && a[1]==="token") return say("synthetic-offline-token\\n");
 if(a[0]==="api" && a.includes("user")) return say(a.includes("--jq")?"probe-observer\\n":{login:"probe-observer"});
 if(route && route.includes("/issues?")) return say(process.env.PROBE_EXISTING==="1"?[{number:42,html_url:"https://github.com/probe-observer/synthetic-desk/issues/42",state:"open",title:"Synthetic report",body:"synthetic"}]:[]);
 if(route && route.endsWith("/issues") && post) return say({number:42,html_url:"https://github.com/probe-observer/synthetic-desk/issues/42"});
 if(route && /\\/issues\\/\\d+/.test(route)) return say({number:42,state:"open",html_url:"https://github.com/probe-observer/synthetic-desk/issues/42"});
 if(route) return say({private:false,permissions:{push:true,pull:true}});
 process.stderr.write("OFFLINE STAND-IN: unsupported call\\n");process.exitCode=9;
},Number(process.env.PROBE_DELAY_MS||0));
`
const gitSource = `#!${process.execPath}
const fs=require("node:fs"),cp=require("node:child_process"),a=process.argv.slice(2);
const event=(kind)=>fs.appendFileSync(process.env.PROBE_LOG,JSON.stringify({time:Date.now(),pid:process.pid,kind,cwd:process.cwd(),args:a})+"\\n");
const list=a.includes("worktree")&&a.includes("list"), push=a.includes("push");
event("git-start");
setTimeout(()=>{
 if(list&&process.env.PROBE_LIST==="nonzero"){event("git-end");process.exit(8)}
 const r=cp.spawnSync(process.env.PROBE_REAL_GIT,a,{stdio:["ignore","pipe","pipe"],maxBuffer:16777216});
 if(list&&process.env.PROBE_LIST==="partial"){
   process.stdout.write(String(r.stdout||"").split("\\n\\n")[0]+"\\n\\n");
 }else if(r.stdout)process.stdout.write(r.stdout);
 if(r.stderr)process.stderr.write(r.stderr);
 event("git-end");process.exit(r.status===null?10:r.status);
},list?Number(process.env.PROBE_LIST_MS||0):push?Number(process.env.PROBE_PUSH_MS||0):0);
`
function posixStubs(f) {
  write(path.join(f.bin, "gh"), ghSource, { mode: 0o755 })
  write(path.join(f.bin, "git"), gitSource, { mode: 0o755 })
}
function initRepo(p) {
  mkdir(p)
  git(p, "init", "-b", "main")
  git(p, "config", "user.name", "Synthetic Observer")
  git(p, "config", "user.email", "observer@example.invalid")
  write(path.join(p, "tracked"), "synthetic base\n")
  git(p, "add", "tracked")
  git(p, "commit", "-m", "synthetic base")
}
async function lookup(name, delay) {
  const f = fixture(name, { PROBE_DELAY_MS: String(delay) })
  posixStubs(f)
  const desk = path.join(f.dir, "desk"); mkdir(desk)
  const result = await launch(process.execPath, [path.join(plugin, "mcp", "scripts", "tidy-status.js"), "--refresh-identity", "--root", desk], f.env, f.dir).ended
  const file = path.join(f.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "identity-cache.json")
  const cache = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null
  record(name, { issue: 4326, ...result, calls: readLines(f.log).length, cache })
}
async function report(name, delay, existing = false) {
  const f = fixture(name, { PROBE_DELAY_MS: String(delay), PROBE_EXISTING: existing ? "1" : "0" })
  posixStubs(f)
  const result = await launch(process.execPath, [path.join(plugin, "mcp", "scripts", "file-desk-problem.js"),
    "--mechanism", "desk-sync", "--reason", "synthetic offline remote rejected a save", "--host", "claude"], f.env, f.dir).ended
  const calls = readLines(f.log)
  record(name, { issue: 4328, ...result, filed: calls.filter(({ args }) => args?.includes("POST") && args.some((a) => a.endsWith("/issues"))).length,
    calls: calls.map(({ time, args }) => ({ secondsAfterFirst: (time - calls[0].time) / 1000, args })) })
}
async function workspace(name, delay, mode = "") {
  const f = fixture(name, { PROBE_LIST_MS: String(delay), PROBE_LIST: mode })
  posixStubs(f)
  const desk = path.join(f.dir, "desk"), repo = path.join(f.dir, "repo")
  initRepo(desk); initRepo(repo)
  const remote = path.join(f.dir, "remote.git")
  git(f.dir, "init", "--bare", remote)
  note("created-repository", { path: remote, owner: task })
  git(repo, "remote", "add", "origin", remote)
  git(repo, "push", "-u", "origin", "main")
  const card = path.join(desk, "track", "task", "task.md")
  mkdir(path.dirname(card))
  write(card, `---\nstatus: done\nupdated: "${new Date().toISOString()}"\nrepos:\n  - name: synthetic\n    local_path: ${JSON.stringify(repo)}\n    mode: local\n---\n`)
  const { readProcessStart } = await import(pathToFileURL(path.join(plugin, "mcp", "src", "readiness", "process-start.js")))
  const writer = launch(process.execPath, ["-e", "setTimeout(()=>{},30000)"], f.env, f.dir, 35000)
  let start
  for (let i = 0; i < 10 && !start; i++) { start = await readProcessStart(writer.child.pid); if (!start) await pause(100) }
  if (!start) throw new Error("Cannot establish own fixture writer identity")
  if (writer.child.exitCode === null && await readProcessStart(writer.child.pid) === start) writer.child.kill("SIGTERM")
  await writer.ended
  const trees = {}
  for (const branch of ["finished", "open", "dirty"]) {
    const directory = path.join(f.dir, branch)
    git(repo, "worktree", "add", "-b", branch, directory, "main")
    note("created-worktree", { repository: repo, path: directory, ref: `refs/heads/${branch}`, owner: task })
    trees[branch] = directory
    if (branch === "open") continue
    const stat = fs.statSync(directory, { bigint: true })
    const admin = git(directory, "rev-parse", "--absolute-git-dir")
    write(path.join(admin, "desk-closeout.json"), JSON.stringify({
      version: 2, task: "track/task/task.md", owner: task, disposition: "remove",
      repository: git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      worktree: directory, branch: `refs/heads/${branch}`, head: git(directory, "rev-parse", "HEAD"),
      base: "refs/heads/main", delivered: git(repo, "rev-parse", "main"),
      identity: { dev: String(stat.dev), ino: String(stat.ino) },
      release: { complete: true, host: "synthetic-observer", machine: os.hostname(),
        evidence: "synthetic-writer-exit", consumers: [], processes: [{ pid: writer.child.pid, start }] },
    }))
    if (branch === "dirty") write(path.join(directory, "tracked"), "synthetic unsaved edit\n")
  }
  const result = await launch(process.execPath, [path.join(plugin, "hooks", "boot-checks.cjs"), "--repair", desk], f.env, f.dir).ended
  const reportFiles = fs.readdirSync(path.join(desk, ".git")).filter((p) => /^desk-workspace-tidy-.*\.json$/.test(p))
  record(name, { issue: 4329, ...result, listed: readLines(f.log).filter((r) => r.kind === "git-start" && r.args.includes("worktree") && r.args.includes("list")).length,
    present: Object.fromEntries(Object.entries(trees).map(([k, p]) => [k, fs.existsSync(p)])),
    reports: reportFiles.map((p) => clean(fs.readFileSync(path.join(desk, ".git", p), "utf8"))) })
}
async function pushes() {
  const f = fixture("pushes", { PROBE_PUSH_MS: "1000" })
  posixStubs(f)
  const script = path.join(plugin, "mcp", "scripts", "sync-push.js")
  const desks = []
  for (let i = 0; i < 4; i++) {
    const desk = path.join(f.dir, `desk-${i}`), remote = path.join(f.dir, `remote-${i}.git`)
    initRepo(desk); git(f.dir, "init", "--bare", remote)
    note("created-repository", { path: remote, owner: task })
    git(desk, "remote", "add", "origin", remote); git(desk, "push", "-u", "origin", "main")
    desks.push({ desk, remote })
  }
  let failedDeliveries = 0, workers = 0
  const failures = []
  for (let round = 0; round < 20; round++) {
    const jobs = []
    for (const { desk } of desks) {
      for (let save = 0; save < 8; save++) {
        write(path.join(desk, `save-${round}-${save}.txt`), "synthetic save\n")
        git(desk, "add", `save-${round}-${save}.txt`)
        git(desk, "commit", "-m", `synthetic-save-${round}-${save}`)
        jobs.push(launch(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], f.env, desk, 120000, true).ended)
        workers++
      }
    }
    const results = await Promise.all(jobs)
    if (results.some((r) => r.timedOut)) failures.push({ round, reason: "worker deadline" })
    // The launcher may hand off to another owned worker after it exits.
    for (const { desk, remote } of desks) {
      const expected = git(desk, "rev-parse", "HEAD")
      const end = Date.now() + 30000
      while (git(remote, "rev-parse", "refs/heads/main") !== expected && Date.now() < end) await pause(500)
      if (git(remote, "rev-parse", "refs/heads/main") !== expected) { failedDeliveries++; failures.push({ round, desk: path.basename(desk), reason: "remote did not receive all saves" }) }
    }
  }
  const calls = readLines(f.log).filter((r) => r.args?.includes("push"))
  const live = new Map(), overlap = []
  for (const call of calls) {
    const set = live.get(call.cwd) || new Set()
    if (call.kind === "git-start") {
      if (set.size) overlap.push({ desk: path.basename(call.cwd), time: call.time, prior: [...set], next: call.pid })
      set.add(call.pid)
    } else set.delete(call.pid)
    live.set(call.cwd, set)
  }
  record("push-load", { issue: 4347, deskRounds: 80, saveCommits: 640, launchedWorkers: workers,
    gitPushes: calls.filter((r) => r.kind === "git-start").length, overlaps: overlap.length,
    failedDeliveries, failures, overlap, limitation: "Real installed worker CLI and local bare remotes; no forced short process-list case, worker kill, or 12-desk load in this revision." })
}
async function windows() {
  const f = fixture("windows-first-start")
  const source = path.join(f.dir, "offline-gh.cs"), executable = path.join(f.bin, "gh.exe")
  write(source, `using System; using System.IO; class OfflineGh {
 static int Main(string[] a) {
  File.AppendAllText(Environment.GetEnvironmentVariable("PROBE_LOG"),"called\\n");
  if(a.Length>0 && a[0]=="--version") Console.WriteLine("gh version 2.99.0");
  else if(a.Length>1 && a[0]=="auth" && a[1]=="status") Console.WriteLine("github.com\\n  Logged in to github.com account probe-observer (keyring)\\n  - Active account: true");
  else if(a.Length>1 && a[0]=="auth" && a[1]=="token") Console.WriteLine("synthetic-offline-token");
  else if(Array.IndexOf(a,"user")>=0) Console.WriteLine(Array.IndexOf(a,"--jq")>=0?"probe-observer":"{\\"login\\":\\"probe-observer\\"}");
  else {string route=Array.Find(a,x=>x.StartsWith("repos/"))??"";
   if(route.Contains("/issues?")) Console.WriteLine("[]");
   else if(route.EndsWith("/issues")) Console.WriteLine("{\\"number\\":42,\\"html_url\\":\\"https://github.com/probe-observer/synthetic-desk/issues/42\\"}");
   else if(route!="") Console.WriteLine("{\\"private\\":false,\\"permissions\\":{\\"push\\":true,\\"pull\\":true}}");
   else {Console.Error.WriteLine("OFFLINE STAND-IN: unsupported call");return 9;}
  } return 0;
 }}\n`)
  const compiler = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  const built = await launch(compiler, ["/nologo", `/out:${executable}`, source], baseEnv, f.dir, 60000).ended
  if (built.code !== 0) { record("windows-setup-gate", { issue: 4378, ...built }); return }
  note("created-file", { path: executable })
  let refusalRuns = 0, launched = 0
  const results = []
  for (let round = 0; round < 12; round++) {
    const h = path.join(f.home, `round-${round}`)
    mkdir(h)
    const env = { ...f.env, HOME: h, USERPROFILE: h, XDG_STATE_HOME: path.join(h, "state"),
      XDG_CONFIG_HOME: path.join(h, "config"), XDG_CACHE_HOME: path.join(h, "cache"),
      APPDATA: path.join(h, "appdata"), LOCALAPPDATA: path.join(h, "local"), GH_CONFIG_DIR: path.join(h, "gh") }
    const args = [path.join(plugin, "mcp", "scripts", "file-desk-problem.js"), "--mechanism", "desk-sync",
      "--reason", "synthetic simultaneous first start", "--host", "claude"]
    const pair = await Promise.all([0, 1].map(() => launch(process.execPath, args, env, f.dir, 120000).ended))
    launched += 2
    const refused = pair.some((r) => /ACL protection failed|acl_foreign_owner|another user/i.test(r.output))
    if (refused) refusalRuns++
    results.push({ round, refused, pair })
  }
  record("windows-unsynchronized-first-start", { issue: 4378, rounds: 12, launched, refusalRuns, results,
    limitation: "No ownership, ACL, elevation, or user changes by the observer. Scheduler-only race; no synchronized pre-owner-handoff interleaving, foreign-owner, or persistent Administrators-owner controls. An old-release non-reproduction cannot verify this fix." })
}
console.log(`INSTALLED Desk ${version}; platform=${process.platform}; separate disposable homes; all service responses offline`)
try {
  if (process.platform === "win32") await windows()
  else {
    const cases = [
      () => lookup("lookup-20-seconds", 20000),
      () => lookup("lookup-hang", 3600000),
      () => report("report-slow", 12000),
      () => report("report-hang", 3600000),
      () => report("report-existing", 0, true),
      () => workspace("worktrees-60-seconds", 60000),
      () => workspace("worktrees-hang", 3600000),
      () => workspace("worktrees-incomplete", 0, "partial"),
      () => workspace("worktrees-nonzero", 0, "nonzero"),
      () => pushes(),
    ]
    await Promise.all(cases.map(async (run, index) => {
      try { await run() } catch (error) { record(`scenario-${index}-gate`, { error: clean(error.stack) }) }
    }))
  }
} finally {
  const resultFile = path.join(root, "observations.json")
  write(resultFile, JSON.stringify(observations, null, 2))
  record("resource-handoff", { activeDirectChildren: [...active].map(({ child, deadline }) => ({ pid: child.pid, deadline })),
    retention: "Scripts remain on the probe branch; observations and resource receipts are also printed in hosted logs. Runner fixtures are ephemeral; no branch deletion is authorized until coordinator transfer.",
    screenshot: "No screenshot: these are headless background CLI processes, with no visible desktop surface to capture." })
  console.log("RESOURCE_RECEIPTS_BEGIN")
  console.log(clean(fs.readFileSync(resources, "utf8")))
  console.log("RESOURCE_RECEIPTS_END")
}
