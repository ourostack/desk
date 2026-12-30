// Shared helpers. Everything here uses made-up desks, projects and people.
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { randomUUID } from "node:crypto"

export const win = process.platform === "win32"
export const plugin = path.resolve(process.argv[2])
export const version = JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin/plugin.json"), "utf8")).version
export const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "p1602-")))
export const sleep = ms => new Promise(r => setTimeout(r, ms))
export const say = text => console.log(String(text).replaceAll(base, "<tmp>"))
export const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
export const read = file => fs.readFileSync(file, "utf8")

export function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", maxBuffer: 1 << 28 })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.trimEnd()
}

// A gh that never reaches GitHub. It logs each call, so an attempt to file an issue shows.
export function fakeGh(dir) {
  const bin = path.join(dir, "bin"), log = path.join(dir, "gh.log")
  fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(log, "")
  if (!win) { fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho "gh: offline stand-in" >&2\nexit 1\n`); fs.chmodSync(path.join(bin, "gh"), 0o755) }
  return { bin, log }
}

export function cleanEnv(home, extra = {}, bins = []) {
  fs.mkdirSync(home, { recursive: true })
  const e = { HOME: home, USER: "probe", LANG: "en_US.UTF-8", TMPDIR: process.env.TMPDIR ?? os.tmpdir(), PATH: [...bins, process.env.PATH].join(path.delimiter),
    XDG_STATE_HOME: path.join(home, ".local", "state"), XDG_CACHE_HOME: path.join(home, ".cache"), XDG_DATA_HOME: path.join(home, ".local", "share"), XDG_CONFIG_HOME: path.join(home, ".config"),
    GH_CONFIG_DIR: path.join(home, "gh"), GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_TERMINAL_PROMPT: "0", DESK_RUNTIME_REFRESH: "0", DESK_NEWEST_RELEASE: "0" }
  fs.writeFileSync(e.GIT_CONFIG_GLOBAL, "[user]\n\tname = Probe\n\temail = probe@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n")
  if (win) {
    for (const k of ["SystemRoot", "windir", "ComSpec", "PATHEXT", "PROCESSOR_ARCHITECTURE", "TEMP", "TMP", "ProgramFiles", "ProgramData"]) if (process.env[k]) e[k] = process.env[k]
    Object.assign(e, { USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") })
  }
  return { ...e, ...extra }
}

export const card = (title, track, body, status = "processing") => `---\nschema_version: 1\ntitle: "${title}"\nstatus: ${status}\ncreated: "2026-12-01T09:00:00Z"\nupdated: "2026-12-01T09:00:00Z"\ntrack: ${track}\nrepos: []\n---\n\n# ${title}\n\n${body}\n`

// A desk with its own bare remote.
export function makeDesk(desk, files = {}) {
  write(path.join(desk, "_meta", "desk.json"), JSON.stringify({ repo_owners: ["team"] }))
  write(path.join(desk, "_archive", ".gitkeep"), "")
  write(path.join(desk, "ops", "track.md"), "---\nschema_version: 1\ntitle: Ops\nslug: ops\nstatus: active\n---\n\n# Ops\n\nMade-up harbor work.\n")
  for (const [name, text] of Object.entries(files)) write(path.join(desk, name), text)
  git(desk, "init", "-q"); git(desk, "config", "user.name", "Probe"); git(desk, "config", "user.email", "probe@example.invalid"); git(desk, "config", "core.autocrlf", "false")
  git(desk, "add", "."); git(desk, "commit", "-qm", "desk")
  const bare = `${desk}-origin.git`
  git(path.dirname(desk), "init", "-q", "--bare", bare)
  git(desk, "remote", "add", "origin", bare); git(desk, "push", "-qu", "origin", "main")
  return { desk, bare }
}

// Desk's real server over stdio, started with the file every host starts.
export function server({ env, cwd, args = [], wrap }) {
  const argv = [path.join(plugin, "mcp", "bootstrap.cjs"), ...args]
  const [cmd, all] = wrap ? [wrap[0], [...wrap.slice(1), process.execPath, ...argv]] : [process.execPath, argv]
  const p = spawn(cmd, all, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
  let err = "", buf = "", id = 0
  const wait = new Map()
  p.on("error", e => { err += String(e) }); p.stdin.on("error", () => {})
  p.stderr.on("data", d => { err += d })
  p.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); wait.get(m.id)?.(m); wait.delete(m.id) } catch {} } })
  const send = m => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n")
  const request = (method, params = {}) => new Promise((res, rej) => { const n = ++id; const t = setTimeout(() => rej(new Error(`${method} timed out; stderr ${err.slice(-800)}`)), 120000); wait.set(n, m => { clearTimeout(t); res(m) }); send({ id: n, method, params }) })
  const call = async (name, a = {}) => { const r = await request("tools/call", { name, arguments: a }); return { error: r.result?.isError === true || !!r.error, text: r.error ? JSON.stringify(r.error) : (r.result?.content ?? []).map(c => c.text ?? "").join("\n") } }
  return {
    p, request, call, stderr: () => err,
    start: async () => {
      const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } })
      send({ method: "notifications/initialized" }); await request("tools/list")
      return init.result?.serverInfo
    },
    // desk_status, asked again until the server has finished starting
    status: async (tries = 60) => {
      let last, detail = null; const all = []
      for (let i = 0; i < tries; i++) {
        const r = await request("tools/call", { name: "desk_status", arguments: { detail: true } })
        const parts = (r.result?.content ?? []).map(c => c.text ?? "")
        detail = null
        for (const t of parts) try { detail = JSON.parse(t); break } catch {}
        all.push({ state: detail?.state ?? null, keys: detail ? Object.keys(detail).join(",") : "no JSON", root: detail?.root?.path ?? null, holds: (detail?.active_tasks?.waiting_for_hold ?? detail?.waiting_for_hold)?.count ?? null, text: parts.join("\n") })
        last = { all, detail, text: parts.join("\n"), prose: parts.filter(t => !t.startsWith("{")).join("\n") }
        if (detail && detail.state !== "admitting" && !/starting|admitting/.test(detail.state ?? "")) break
        await sleep(1000)
      }
      return last
    },
    stop: async () => { p.stdin.end(); await sleep(300); p.kill() },
  }
}

export function script(name, args, env, cwd, timeout = 180000) {
  const r = spawnSync(process.execPath, [path.join(plugin, "mcp/scripts", name), ...args], { encoding: "utf8", env, cwd: cwd ?? env.HOME, timeout, maxBuffer: 1 << 28 })
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` }
}
export const sessionId = () => randomUUID()
export const banner = part => say(`\n######## Desk ${version} | part ${part} | ${process.platform}-${process.arch} node ${process.version} | ${new Date().toISOString()}\nplugin folder: ${plugin}\ncommit: ${git(plugin, "log", "-1", "--format=%H %s")}`)
