// Drives the installed Desk over stdio against throwaway repositories only.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { once } from "node:events"
const T = `${process.env.TESTS}/tests/desk/mcp/__tests__`
const { makeGitDesk, writeActivation, git } = await import(`${T}/runtime/_admission_fixtures.js`)
const { isolatedEnv } = await import(`${T}/launch/_mcp_handshake.js`)
const { openSession } = await import(`${T}/launch/_mcp_session.js`)
const P = `${process.env.RELEASED}/plugins/desk`
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, ok, detail = "") => { results.push([ok, name]); say(ok ? "PASS" : "FAIL", name, detail) }
say("version", JSON.parse(readFileSync(`${P}/.claude-plugin/plugin.json`, "utf8")).version, spawnSync("git", ["-C", P, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim())

const f = await makeGitDesk("desk-installed-")
const gitPath = "/usr/bin:/bin"
const s = await openSession({
  command: process.execPath, args: [`${P}/mcp/bootstrap.cjs`, "--activation-config", writeActivation(f)], cwd: f.root, timeoutMs: 600000,
  env: isolatedEnv(f, { DESK: undefined, PATH: `${path.dirname(process.execPath)}:${gitPath}` }),
})
for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"]]) git(f.desk, "config", k, v)
try {
  const status = await s.statusUntil((p) => p.state === "ready", { deadlineMs: 900000, intervalMs: 3000 })
  say("ready; desk", status.desk_root ?? f.desk)
  const call = async (name, args) => { const at = Date.now(); const r = await s.call(name, args, { timeout: 600000 }); return { ...r, ms: Date.now() - at } }

  // --- #4131: task_update ---
  const base = path.join(f.root, "code"); mkdirSync(base)
  const commit = (dir, name) => { writeFileSync(path.join(dir, `${name}.txt`), `${name}\n`); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", name) }
  const clone = (name, commits) => {
    const remote = path.join(base, `${name}.git`), dir = path.join(base, name)
    git(base, "init", "-q", "--bare", remote); git(base, "clone", "-q", remote, dir)
    git(dir, "checkout", "-q", "-B", "main"); commit(dir, "start"); git(dir, "push", "-q", "-u", "origin", "main")
    git(dir, "checkout", "-q", "-b", "work"); for (let i = 0; i < commits; i++) commit(dir, `work-${i}`)
    return { remote, dir }
  }
  const body = (dir, note = "") => `${note}\n\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| worktree:${dir} | t | — | remove | — |  |\n`
  const card = async (slug, dir, note) => { const r = await call("task_create", { track: "ops", slug, title: slug, body: body(dir, note), repos: [] }); if (r.isError) throw new Error(JSON.stringify(r.payload)) }
  const update = async (slug) => { const r = await call("task_update", { track: "ops", slug, note: "still going" }); if (r.isError) throw new Error(JSON.stringify(r.payload)); return r }
  // A slow Git keeps the notice silent and rests it, so a call that must speak gets several tries.
  const speaks = async (slug) => { for (let i = 0; i < 12; i++) { const r = await update(slug); if (r.payload.unpushed_commits) return { row: r.payload.unpushed_commits[0], note: r.payload.unpushed_note, tries: i + 1, ms: r.ms }; await sleep(10000) } return null }
  const quiet = async (slug) => { const out = []; for (let i = 0; i < 3; i++) { const r = await update(slug); out.push([r.payload.unpushed_commits, r.ms]) } return out }
  const isQuiet = (out) => out.every(([row]) => row === undefined)
  const times = (out) => out.map(([, ms]) => `${ms}ms`).join(" ")

  const open = clone("open", 2); await card("open-card", open.dir)
  let a = await speaks("open-card"); say(JSON.stringify(a))
  check("open card: two commits, with a push command", a?.row.commits === 2 && /^Push: `git -C .* push/u.test(a.row.next))
  git(open.dir, "push", "-q", "-u", "origin", "HEAD")
  let q = await quiet("open-card"); commit(open.dir, "later"); a = await speaks("open-card")
  check("open card: silent once published, then counts one new commit", isQuiet(q) && a?.row.commits === 1, times(q) + ` / again after ${a?.tries}`)

  const held = clone("held", 1); await card("held-card", held.dir, "Ari said: do not push this yet.")
  a = await speaks("held-card"); say(JSON.stringify(a))
  check("held card: names the commit, gives no push command", a?.row.commits === 1 && !/git -C .* push/u.test(a.row.next))

  const away = clone("away", 1); await card("away-card", away.dir)
  a = await speaks("away-card"); renameSync(away.remote, `${away.remote}-gone`)
  q = await quiet("away-card"); renameSync(`${away.remote}-gone`, away.remote); const b = await speaks("away-card")
  check("unreadable remote: silent, and speaks before and after", a?.row.commits === 1 && isQuiet(q) && b?.row.commits === 1, times(q))

  const sq = clone("squash", 2); await card("squash-card", sq.dir)
  a = await speaks("squash-card")
  git(sq.dir, "push", "-q", "-u", "origin", "HEAD"); git(sq.dir, "checkout", "-q", "main"); git(sq.dir, "merge", "-q", "--squash", "work"); git(sq.dir, "commit", "-q", "-m", "squashed")
  git(sq.dir, "push", "-q", "origin", "main"); git(sq.dir, "push", "-q", "origin", "--delete", "work"); git(sq.dir, "checkout", "-q", "work")
  q = await quiet("squash-card"); commit(sq.dir, "after"); const c = await speaks("squash-card"); say(JSON.stringify(c))
  check("squash-merged, remote branch deleted: silent, and speaks before and after a new commit", a?.row.commits === 2 && isQuiet(q) && c !== null, times(q))

  // --- #4101: a killed git status ---
  const lock = path.join(f.desk, ".git", "index.lock")
  const until = async (fn, n) => { for (let i = 0; i < n; i++) { if (fn()) return true; await sleep(100) } return false }
  // Desk's own background work may hold the lock for a moment.
  await until(() => !existsSync(lock), 600)
  mkdirSync(path.join(f.desk, "new")); writeFileSync(path.join(f.desk, "new", "a.md"), "a\n")
  spawnSync("/usr/bin/mkfifo", [path.join(f.desk, "new", ".gitignore")])
  const later = new Date(Date.now() + 86400000); utimesSync(path.join(f.desk, "_meta", "friction.md"), later, later)
  const env = { ...process.env }; delete env.GIT_OPTIONAL_LOCKS
  const child = spawn("/usr/bin/git", ["-C", f.desk, "status"], { env, stdio: "ignore" })
  const ended = once(child, "exit")
  const holds = await until(() => existsSync(lock), 600)
  say("git status holds the lock:", holds, spawnSync("/usr/bin/git", ["--version"], { encoding: "utf8" }).stdout.trim())
  if (!(Number.isInteger(child.pid) && child.pid > 1)) throw new Error("no real process number")
  child.kill("SIGKILL"); await ended
  unlinkSync(path.join(f.desk, "new", ".gitignore"))
  check("a killed git status left its lock", holds && existsSync(lock) && lstatSync(lock).size === 0)
  if (holds) {
    const refused = await call("desk_save", { message: "save after a killed git", files: [{ path: "ops/saved.md", content: "saved\n" }] })
    say(JSON.stringify(refused.payload))
    const text = JSON.stringify(refused.payload)
    check("the save says what holds the index and what to do", /index is locked by/u.test(text) && /lsof -a -c git -d cwd/u.test(text) && existsSync(lock) && readFileSync(path.join(f.desk, "ops/saved.md"), "utf8") === "saved\n")
    const look = spawnSync("lsof", ["-a", "-c", "git", "-d", "cwd"], { encoding: "utf8", env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin` } })
    check("its lsof command runs and lists no Git in this desk", look.error === undefined && !look.stdout.includes(f.desk), `exit ${look.status}, ${look.stdout.split("\n").length} lines`)
    renameSync(lock, path.join(f.root, "moved-index.lock"))
    const steps = (refused.payload.commit?.route_around ?? refused.payload.route_around)?.steps
    const step = steps?.find((x) => x.tool === "desk_save")
    const again = await call("desk_save", step.arguments); say(JSON.stringify(again.payload).slice(0, 600))
    check("following the steps commits the save", again.payload.status === "committed")
    let landed = false
    for (let i = 0; i < 60 && !landed; i++) { landed = spawnSync("git", ["-C", f.origin, "show", "main:ops/saved.md"], { encoding: "utf8" }).stdout === "saved\n"; if (!landed) await sleep(5000) }
    check("the save reaches the desk's remote", landed)
  }
} finally {
  await s.close()
  say("folder", f.root)
  if (results.length < 10 || results.some(([ok]) => !ok)) process.exitCode = 1
  say(`${results.filter(([ok]) => ok).length} of ${results.length} passed`)
}
