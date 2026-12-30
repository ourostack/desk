// Drives a released copy of Desk over MCP in throwaway desks: #4193 and #4224's installed checks.
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
const [plugins, lib] = process.argv.slice(2)
const { McpSession } = await import(pathToFileURL(path.join(lib, "mcp.mjs")))
const { makeHome, personEnv, makeTempRoot } = await import(pathToFileURL(path.join(lib, "world.mjs")))
const top = makeTempRoot(), home = makeHome(top), env = personEnv(home)
const results = []
const check = (name, ok, got) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n     ${JSON.stringify(got)?.slice(0, 900)}`}`) }
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim()
const read = (...p) => fs.readFileSync(path.join(...p), "utf8")
const write = (root, file, text) => { const to = path.join(root, file); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, text) }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
let n = 0
const open = []
// Desk answers "still starting" for a while on a new machine; ask again until it has started.
async function ready(s, name, args) {
  for (let i = 0; ; i++) {
    const r = await s.call(name, args, 240000)
    if (i >= 60 || !/"code": ?"admitting"/u.test(r.text)) return r
    await new Promise(done => setTimeout(done, 5000))
  }
}
async function start(root) {
  const session = new McpSession({ command: process.execPath, args: [path.join(plugins, "desk/mcp/bootstrap.cjs")], cwd: root, env: { ...env, DESK: root }, name: path.basename(root) })
  open.push(session)
  await session.handshake("installed-check")
  return session
}
async function desk(onGit, prepare = () => {}) {
  const root = path.join(top, `around-${++n}`, "desk")
  fs.mkdirSync(root, { recursive: true })
  prepare(root)
  if (onGit) { git(root, "init", "-q", "-b", "main"); write(root, "README.md", "x\n"); git(root, "add", "-A"); git(root, "commit", "-qm", "start") }
  const s = await start(root)
  const call = async (name, args) => {
    const r = await ready(s, name, args)
    if (r.isError || !r.json) throw new Error(`${name}: ${r.text.slice(0, 700)}`)
    return r.json
  }
  await call("track_create", { slug: "t", title: "T" })
  await call("task_create", { track: "t", slug: "job", title: "Job" })
  return { root, s, call }
}
const save = (root, message) => { git(root, "add", "-A"); git(root, "commit", "-qm", message) }
const hold = async (root, run) => { const lock = path.join(root, ".git/refs/heads/main.lock"); fs.writeFileSync(lock, ""); try { return await run() } finally { fs.rmSync(lock, { force: true }) } }
const LINKS = "\n[Log](job/log.md)\n[Plan](../plan.md)\n"
const linksOf = file => read(file).match(/^\[(?:Log|Plan)\].*$/gmu)
const RIGHT = ["[Log](_archive/job/log.md)", "[Plan](../plan.md)"]
const archive = { track: "t", slug: "job", outcome: "cancelled" }

async function shared() {
  const d = await desk(true), file = path.join(d.root, "t/shared.md"), card = path.join(d.root, "t/job/task.md")
  write(d.root, "plan.md", "# Plan\n"); write(d.root, "t/job/log.md", "log\n")
  fs.appendFileSync(card, LINKS); fs.renameSync(card, file); fs.symlinkSync(file, card)
  save(d.root, "linked card")
  return { ...d, file }
}
async function scenario(name, run) {
  try { await run() } catch (error) { check(`${name}: ran`, false, error.message) }
  for (const s of open.splice(0)) await s.close().catch(() => {})
}

// A link that leads out of the desk, to a file beside it.
const outside = async (onGit, files = 0) => {
  const d = await desk(onGit)
  write(path.dirname(d.root), "outside.md", "x\n")
  fs.appendFileSync(path.join(d.root, "t/job/task.md"), "\n[Out](../../../outside.md)\n")
  for (let i = 0; i < files; i++) write(d.root, `t/job/n${i}.md`, "[Out](../../../outside.md)\n".repeat(400))
  if (onGit) save(d.root, "links")
  return d
}
const named = r => (r.links?.not_rewritten ?? []).filter(m => /outside\.md/u.test(m.destination ?? "") && m.file === "t/_archive/job/task.md").length

for (const files of [300, 300]) {
  const d = await outside(false, files), card = path.join(d.root, "t/_archive/job/task.md")
  console.log("track before:", read(d.root, "t/track.md").split("\n").filter(l => /job/u.test(l)))
  const answer = d.call("task_archive", archive).then(() => "answered", () => "killed")
  while (!fs.existsSync(card)) await new Promise(r => setImmediate(r))
  d.s.child.kill("SIGKILL")
  console.log(await answer); await new Promise(r => setTimeout(r, 2000))
  console.log("card:", read(card).match(/^status:.*$/mu)?.[0], "| track:", read(d.root, "t/track.md").split("\n").filter(l => /job/u.test(l)), "| old folder:", fs.existsSync(path.join(d.root, "t/job")))
  const again = await start(d.root), r = await ready(again, "task_archive", archive)
  console.log("again:", r.text.slice(0, 900))
  for (const s of open.splice(0)) await s.close().catch(() => {})
}
