// Two writers change one synthetic Desk card before either sees the other's change. Drives the installed Desk through its own MCP server
// and its own sync worker. Usage: node trials.mjs <plugin root> <work dir> <result file>
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

const [plugin, work, resultFile] = process.argv.slice(2)
fs.mkdirSync(work, { recursive: true })
const TRACK = "demo-track", SLUG = "paint-the-shed"
const CARD = `${TRACK}/${SLUG}/task.md`, LOG = `${TRACK}/${SLUG}/log.md`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GH_|GITHUB_|ACTIONS_|CI$|DESK|CLAUDE)/.test(k)))
const envFor = (who, root) => {
  const home = path.join(work, "homes", who)
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, ".gitconfig"), `[user]\n\tname = Writer ${who}\n\temail = writer-${who.toLowerCase()}@example.invalid\n[init]\n\tdefaultBranch = main\n[safe]\n\tdirectory = *\n`)
  return { ...cleanEnv, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"), XDG_STATE_HOME: path.join(home, ".local/state"), DESK: root, CLAUDE_PLUGIN_ROOT: plugin }
}
const git = (who, root, ...args) => {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: envFor(who, root) })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout
}

// The server exactly as the plugin declares it.
const declared = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.claude-codex.json"), "utf8")).mcpServers.desk
class Desk {
  constructor(who, root) {
    const env = envFor(who, root)
    for (const [k, v] of Object.entries(declared.env ?? {})) env[k] = v.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin)
    this.child = spawn(declared.command, declared.args, { cwd: plugin, env, stdio: ["pipe", "pipe", "pipe"] })
    this.err = ""; this.child.stderr.on("data", (d) => { this.err = (this.err + d).slice(-3000) })
    this.wait = new Map(); this.id = 0; let buf = ""
    this.child.on("exit", (code) => { for (const w of this.wait.values()) w.reject(new Error(`server exited ${code}: ${this.err}`)); this.wait.clear() })
    this.child.stdout.on("data", (d) => {
      buf += d; let n
      while ((n = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, n).trim(); buf = buf.slice(n + 1)
        let m; try { m = JSON.parse(line) } catch { continue }
        if (m.id !== undefined && m.method) { this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } }) + "\n"); continue }
        const w = this.wait.get(m.id); if (w) { this.wait.delete(m.id); w.resolve(m) }
      }
    })
  }
  request(method, params, ms = 180000) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.wait.delete(id); reject(new Error(`${method} timed out: ${this.err}`)) }, ms)
      this.wait.set(id, { resolve: (m) => { clearTimeout(t); resolve(m) }, reject: (e) => { clearTimeout(t); reject(e) } })
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  }
  async open() {
    this.info = (await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "trials", version: "1" } })).result?.serverInfo
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
    return this
  }
  async call(name, args) {
    const m = await this.request("tools/call", { name, arguments: args })
    const texts = (m.result?.content ?? []).map((c) => c.text ?? "")
    let json = m.result?.structuredContent ?? null
    for (const t of texts) { if (json) break; try { json = JSON.parse(t) } catch {} }
    return { ok: !m.error && !m.result?.isError, json, text: (m.error ? JSON.stringify(m.error) : texts.join("\n")).slice(0, 1500) }
  }
  // While the server is still starting it answers with a refusal, so ask again for up to two minutes.
  async must(name, args) {
    for (let i = 0; ; i++) {
      const r = await this.call(name, args)
      if (r.ok && !/^degraded/.test(r.json?.status ?? "")) return r
      if (i >= 24 || !/starting|not ready|still loading|degraded|installing/i.test(r.text)) throw new Error(`${name}: ${r.text}`)
      await sleep(5000)
    }
  }
  async close() { this.child.stdin.end(); await Promise.race([new Promise((r) => this.child.on("exit", r)), sleep(4000)]); this.child.kill() }
}

const STEPS = ["buy-paint", "sand-walls", "first-coat", "second-coat"]
const base = path.join(work, "base")
async function makeBase() {
  fs.mkdirSync(base, { recursive: true })
  spawnSync("git", ["init", "-q", "-b", "main", base], { env: envFor("Seed", base) })
  fs.writeFileSync(path.join(base, "README.md"), "# A made-up desk\n")
  git("Seed", base, "add", "."); git("Seed", base, "commit", "-qm", "Start a made-up desk")
  const d = await new Desk("Seed", base).open()
  await d.must("track_create", { slug: TRACK, title: "Demo", scope: "made-up jobs; not real work" })
  await d.must("task_create", { track: TRACK, slug: SLUG, title: "The shed is painted", status: "processing", body: "## Outcome\n\nThe shed is painted.\n" })
  for (const [i, id] of STEPS.entries()) await d.must("task_update", { track: TRACK, slug: SLUG, step: { id, state: "pending", repo: "—", depends_on: [], evidence: `start text ${i}` } })
  await sleep(1000); await d.close()
  await sleep(4000)
  if (git("Seed", base, "status", "--porcelain").trim()) { git("Seed", base, "add", "-A"); git("Seed", base, "commit", "-qm", "Seed leftovers") }
  console.log("BASE CARD\n" + fs.readFileSync(path.join(base, CARD), "utf8")); console.log("server", JSON.stringify(d.info))
}

const rowsOf = (text) => {
  const out = []; let inSteps = false
  for (const line of text.split("\n")) {
    if (/^## /.test(line)) inSteps = /^## Steps\s*$/.test(line)
    else if (inSteps && /^\|/.test(line) && !/^\|\s*(Step\s*\||:?-)/.test(line)) { const c = line.split("|").slice(1, -1).map((x) => x.trim()); out.push({ id: c[0], state: c[3], evidence: c.slice(4).join("|") }) }
  }
  return out
}
const syncWorker = path.join(plugin, "mcp/scripts/sync-push.js")
function deliver(who, root) {
  const r = spawnSync(process.execPath, [syncWorker, "--root", root, "--debounce-ms", "0"], { encoding: "utf8", env: envFor(who, root), timeout: 180000 })
  return { status: r.status, text: `${r.stdout}${r.stderr}`.trim().replaceAll(work, "<work>").slice(0, 700) }
}
const step = (id, evidence, more = {}) => ({ step: { id, state: "in progress", evidence, ...more } })

// Each writer's edits, the ids to write to afterwards, and what must survive. `lost` texts may be on the card or in its log.
const scenarios = {
  "same step": (t) => ({ edits: { A: [step("sand-walls", `text from A ${t}`)], B: [step("sand-walls", `text from B ${t}`)] }, touch: ["sand-walls"], keep: [`text from A ${t}`, `text from B ${t}`] }),
  "two adjacent steps": (t) => ({ edits: { A: [step("sand-walls", `text from A ${t}`)], B: [step("first-coat", `text from B ${t}`)] }, touch: ["sand-walls", "first-coat"], own: { "sand-walls": `text from A ${t}`, "first-coat": `text from B ${t}` } }),
  "two steps with one between": (t) => ({ edits: { A: [step("buy-paint", `text from A ${t}`)], B: [step("first-coat", `text from B ${t}`)] }, touch: ["buy-paint", "first-coat"], own: { "buy-paint": `text from A ${t}`, "first-coat": `text from B ${t}` } }),
  "same step, same words": (t) => ({ edits: { A: [step("sand-walls", `same text ${t}`)], B: [step("sand-walls", `same text ${t}`)] }, touch: ["sand-walls"], own: { "sand-walls": `same text ${t}` } }),
  "both add a step of the same name": (t) => ({ edits: { A: [step("clean-up", `text from A ${t}`, { repo: "—", depends_on: [] })], B: [step("clean-up", `text from B ${t}`, { repo: "—", depends_on: [] })] }, touch: ["clean-up"], keep: [`text from A ${t}`, `text from B ${t}`], added: ["clean-up"] }),
  "each adds a different step": (t) => ({ edits: { A: [step("clean-up", `text from A ${t}`, { repo: "—", depends_on: [] })], B: [step("lock-up", `text from B ${t}`, { repo: "—", depends_on: [] })] }, touch: ["clean-up", "lock-up"], own: { "clean-up": `text from A ${t}`, "lock-up": `text from B ${t}` }, added: ["clean-up", "lock-up"] }),
  "each writes the same step twice": (t) => ({ edits: { A: [step("sand-walls", `first text from A ${t}`), step("sand-walls", `text from A ${t}`)], B: [step("sand-walls", `first text from B ${t}`), step("sand-walls", `text from B ${t}`)] }, touch: ["sand-walls"], keep: [`text from A ${t}`, `text from B ${t}`] }),
  "one drops the step the other updates": (t) => ({ edits: { A: [step("sand-walls", `text from A ${t}`)], B: [{ step: { id: "sand-walls", state: "dropped", reason: `reason from B ${t}` } }] }, touch: ["sand-walls"], keep: [`text from A ${t}`, `reason from B ${t}`] }),
  "step against next step and log": (t) => ({ edits: { A: [step("sand-walls", `text from A ${t}`)], B: [{ next_step: `next from B ${t}`, log: `log from B ${t}` }] }, touch: ["sand-walls"], own: { "sand-walls": `text from A ${t}` }, keep: [`next from B ${t}`, `log from B ${t}`] }),
  "three writers, same step": (t) => ({ edits: { A: [step("sand-walls", `text from A ${t}`)], B: [step("sand-walls", `text from B ${t}`)], D: [step("sand-walls", `text from D ${t}`)] }, touch: ["sand-walls"], keep: [`text from A ${t}`, `text from B ${t}`, `text from D ${t}`] }),
}

let serial = 0
async function trial(kind, { order, log, live = false, rep }) {
  const t = `t${++serial}`, dir = path.join(work, t), remote = path.join(dir, "remote.git")
  const s = scenarios[kind](t), writers = Object.keys(s.edits)
  const out = { trial: t, kind, order: live ? "own timing" : order.join(" then "), log, live, rep, misses: [] }
  const miss = (m) => out.misses.push(m)
  try {
    fs.mkdirSync(dir)
    const parent = path.join(dir, "parent")
    git("Seed", work, "clone", "-q", base, parent)
    if (log && !fs.existsSync(path.join(parent, LOG))) { fs.writeFileSync(path.join(parent, LOG), "# Log\n\n- 2026-01-01: The shed was measured.\n"); git("Seed", parent, "add", "-A"); git("Seed", parent, "commit", "-qm", "Track a log") }
    if (!log && fs.existsSync(path.join(parent, LOG))) { git("Seed", parent, "rm", "-q", LOG); git("Seed", parent, "commit", "-qm", "No log") }
    git("Seed", work, "clone", "-q", "--bare", parent, remote)
    const roots = {}
    for (const w of writers) { roots[w] = path.join(dir, w); git(w, work, "clone", "-q", remote, roots[w]); if (!live) git(w, roots[w], "remote", "remove", "origin") }
    const parentHead = git("Seed", parent, "rev-parse", "HEAD").trim()
    const desks = {}
    for (const w of writers) desks[w] = await new Desk(w, roots[w]).open()
    for (const w of writers) await desks[w].must("desk_status", {})
    const write = async (w) => { for (const e of s.edits[w]) { const r = await desks[w].call("task_update", { track: TRACK, slug: SLUG, ...e }); (out.writes ??= []).push(`${w}: ${r.ok ? r.json?.status ?? "ok" : r.text.slice(0, 300)}`); if (!r.ok) miss(`first write by ${w} was refused`) } }
    if (live) await Promise.all(writers.map(write))
    else for (const w of writers) { await write(w); await sleep(1200) }
    if (live) {
      // Nothing is run by hand: each write's own background worker delivers it.
      const until = Date.now() + 120000; let calm = 0
      while (Date.now() < until && calm < 4) { await sleep(3000); const heads = writers.map((w) => { try { git(w, roots[w], "fetch", "-q", "origin"); return Number(git(w, roots[w], "rev-list", "--count", "origin/main..HEAD")) + (git(w, roots[w], "status", "--porcelain").trim() ? 1 : 0) } catch { return 1 } }); calm = heads.every((n) => n === 0) ? calm + 1 : 0 }
      out.settled = calm >= 4; if (!out.settled) miss("a write had not reached the remote after 120 s")
      for (const w of writers) await desks[w].close()
    } else {
      for (const w of writers) await desks[w].close()
      await sleep(500)
      for (const w of writers) {
        if (git(w, roots[w], "rev-parse", "HEAD").trim() === parentHead) miss(`${w} had committed nothing before delivery`)
        git(w, roots[w], "remote", "add", "origin", remote); git(w, roots[w], "fetch", "-q", "origin"); git(w, roots[w], "branch", "-q", "--set-upstream-to=origin/main", "main")
      }
      out.sync = order.map((w) => { const r = deliver(w, roots[w]); if (r.status !== 0) miss(`the sync worker failed for ${w}`); return `${w}: ${r.status} ${r.text}` })
    }
    const reader = path.join(dir, "C"); git("C", work, "clone", "-q", remote, reader)
    const card = fs.readFileSync(path.join(reader, CARD), "utf8"), logText = fs.existsSync(path.join(reader, LOG)) ? fs.readFileSync(path.join(reader, LOG), "utf8") : ""
    const rows = rowsOf(card); out.rows = rows.map((r) => `${r.id} | ${r.state} | ${r.evidence}`)
    const want = [...STEPS, ...(s.added ?? [])]
    for (const id of want) { const n = rows.filter((r) => r.id === id).length; if (n !== 1) miss(`${id} has ${n} rows`) }
    if (rows.length !== new Set(rows.map((r) => r.id)).size) out.duplicate = true
    for (const [i, id] of STEPS.entries()) if (!s.touch.includes(id) && !rows.some((r) => r.id === id && r.evidence === `start text ${i}`)) miss(`untouched ${id} changed`)
    for (const [id, text] of Object.entries(s.own ?? {})) if (!rows.some((r) => r.id === id && r.evidence.includes(text))) miss(`${id} lost its new text`)
    for (const text of s.keep ?? []) { const where = [rows.some((r) => r.evidence.includes(text)) && "row", card.includes(text) && "card", logText.includes(text) && "log"].filter(Boolean); (out.kept ??= {})[text] = where.join("+") || "LOST"; if (!where.length) miss(`"${text}" is lost`) }
    if (/^(<{7}|={7}|>{7})/m.test(card + "\n" + logText)) miss("conflict markers")
    // The next person's write, from a fresh copy that has the shared remote, to every step that was touched.
    const c = await new Desk("C", reader).open(); await c.must("desk_status", {})
    for (const id of s.touch) {
      const dropped = rows.find((r) => r.id === id)?.state === "dropped"
      const r = await c.call("task_update", { track: TRACK, slug: SLUG, step: { id, ...(dropped ? {} : { state: "in progress" }), evidence: `next write ${t} ${id}` } })
      ;(out.next ??= []).push(`${id}: ${r.ok ? r.json?.status ?? "ok" : r.text.slice(0, 500)}`)
      const now = rowsOf(fs.readFileSync(path.join(reader, CARD), "utf8")).filter((x) => x.id === id)
      if (!r.ok) miss(`the next write to ${id} was refused`); else if (now.length !== 1 || !now[0].evidence.includes(`next write ${t}`)) miss(`the next write to ${id} is not on the card`)
    }
    await c.close()
    const last = deliver("C", reader); if (last.status !== 0) miss(`the sync worker failed for the next write: ${last.text}`)
    for (const id of s.touch) if (!git("C", reader, "--git-dir", remote, "show", `main:${CARD}`).includes(`next write ${t} ${id}`) && !out.misses.length) miss(`the next write to ${id} did not reach the remote`)
    if (out.misses.length) { out.card = card.slice(0, 3500); out.logText = logText.slice(0, 1500) }
  } catch (e) { out.error = String(e?.stack ?? e).slice(0, 1500) }
  out.pass = !out.error && out.misses.length === 0
  console.log(JSON.stringify(out)); return out
}

const results = []
const save = () => fs.writeFileSync(resultFile, JSON.stringify(results, null, 1))
await makeBase()
const AB = ["A", "B"], BA = ["B", "A"]
for (const kind of ["same step", "two adjacent steps"]) for (const order of [AB, BA]) for (const log of [false, true]) for (const rep of [1, 2]) { results.push({ set: "the 16", ...(await trial(kind, { order, log, rep })) }); save() }
for (const kind of Object.keys(scenarios).slice(2)) { const three = kind.startsWith("three"); for (const order of three ? [["A", "B", "D"], ["D", "B", "A"]] : [AB, BA]) { results.push({ set: "other ways", ...(await trial(kind, { order, log: true, rep: 1 })) }); save() } }
for (const kind of ["same step", "two adjacent steps", "three writers, same step"]) for (const rep of [1, 2, 3, 4]) { results.push({ set: "own timing", ...(await trial(kind, { live: true, order: AB, log: true, rep })) }); save() }
console.log("ALL DONE")
