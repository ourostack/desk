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

await scenario("#4193 first call", async () => {
  const { root, call, file, s } = await shared()
  console.log("server:", JSON.stringify(s.serverInfo))
  const r = await call("task_archive", archive)
  check("#4193 first call: archived", r.status === "archived", r)
  check("#4193 first call: log link changed once, plan link kept", same(linksOf(file), RIGHT), linksOf(file))
  check("#4193 first call: plan link opens the plan from the shared file", fs.existsSync(path.join(root, "t", "../plan.md")))
  check("#4193 first call: log link opens the log from the shared file", fs.existsSync(path.join(root, "t", "_archive/job/log.md")))
  check("#4193 first call: the archive's commit leaves the shared file out", !git(root, "log", "--format=", "--name-only", "--grep=task_archive").split("\n").includes("t/shared.md"), git(root, "log", "--name-only", "-3"))
})
await scenario("#4193 interrupted retry", async () => {
  const { root, call, file } = await shared()
  const first = await hold(root, () => call("task_archive", archive))
  const text = read(file)
  check("#4193 interrupted: the first call stops before its commit", first.status === "archive_pending", first)
  check("#4193 interrupted: links already right when it stopped", same(linksOf(file), RIGHT), linksOf(file))
  const r = await call("task_archive", { track: "t", slug: "job" })
  check("#4193 interrupted: the retry archives", r.status === "archived", r)
  check("#4193 interrupted: the retry leaves the shared file's text alone", read(file) === text, linksOf(file))
  check("#4193 interrupted: the commit leaves the shared file out", !git(root, "log", "--format=", "--name-only", "--grep=task_archive").split("\n").includes("t/shared.md"))
})
await scenario("control: ordinary card", async () => {
  const { root, call } = await desk(true)
  write(root, "plan.md", "# Plan\n"); write(root, "t/job/log.md", "log\n")
  fs.appendFileSync(path.join(root, "t/job/task.md"), "\n[Log](log.md)\n[Plan](../../plan.md)\n"); save(root, "links")
  const r = await call("task_archive", archive)
  check("control, ordinary card: archived, with its links right from the new folder", r.status === "archived" && same(linksOf(path.join(root, "t/_archive/job/task.md")), ["[Log](log.md)", "[Plan](../../../plan.md)"]), [r.status, linksOf(path.join(root, "t/_archive/job/task.md"))])
})
await scenario("control: card linked inside its folder", async () => {
  const { root, call } = await desk(true), card = path.join(root, "t/job/task.md")
  write(root, "plan.md", "# Plan\n"); write(root, "t/job/log.md", "log\n")
  fs.appendFileSync(card, "\n[Log](log.md)\n[Plan](../../plan.md)\n"); fs.renameSync(card, path.join(root, "t/job/card.md")); fs.symlinkSync("card.md", card); save(root, "links")
  const r = await call("task_archive", archive), now = path.join(root, "t/_archive/job/card.md")
  check("control, card linked inside its folder: archived, links right, committed", r.status === "archived" && same(linksOf(now), ["[Log](log.md)", "[Plan](../../../plan.md)"]) && git(root, "show", "HEAD:t/_archive/job/card.md") === read(now).trimEnd(), [r.status, linksOf(now)])
})

const RECORD = '{"doing":"t/job/task.md"}\n', LOCKED = ["_shared/locked.json", "_shared/private", "docs", "locked.md"]
for (const onGit of [true, false]) {
  const where = onGit ? "Git" : "no Git"
  const fixture = async (names, change) => {
    const d = await desk(onGit)
    await d.call("track_create", { slug: "u", title: "U" })
    write(d.root, "note.md", "See t/job/task.md\n"); write(d.root, "_shared/cites.json", RECORD)
    if (onGit) { write(d.root, ".gitignore", "docs/\nlocked.md\n_shared/locked.json\n_shared/private/\n"); save(d.root, "seed") }
    write(d.root, "docs/inside.md", "See t/job/task.md\n"); write(d.root, "locked.md", "See t/job/task.md\n")
    write(d.root, "_shared/locked.json", RECORD); write(d.root, "_shared/private/record.json", RECORD)
    for (const name of names) fs.chmodSync(path.join(d.root, name), 0)
    try { return { ...d, r: await change(d.call) } } finally { for (const name of names) fs.chmodSync(path.join(d.root, name), 0o755) }
  }
  await scenario(`#4224 move, ${where}`, async () => {
    const { root, r } = await fixture(LOCKED, call => call("task_update", { track: "t", slug: "job", to_track: "u" }))
    check(`#4224 move, ${where}: says it happened, and it did`, r.to === "u/job" && /move is done/u.test(r.not_checked_note) && fs.existsSync(path.join(root, "u/job/task.md")), r)
    check(`#4224 move, ${where}: names each unreadable path once`, same([...(r.not_checked ?? [])].sort(), LOCKED), r.not_checked)
    check(`#4224 move, ${where}: the readable record is updated`, read(root, "_shared/cites.json") === RECORD.replace("t/job", "u/job"), read(root, "_shared/cites.json"))
  })
  await scenario(`#4224 rename, ${where}`, async () => {
    const { root, r } = await fixture(LOCKED, call => call("track_update", { slug: "t", rename_to: "renamed" }))
    check(`#4224 rename, ${where}: says it happened, and it did`, r.to === "renamed" && /rename is done/u.test(r.not_checked_note) && fs.existsSync(path.join(root, "renamed/job/task.md")), r)
    // A rename never reads or changes the JSON records, by design (only a task move does), so it has no unreadable record to name.
    check(`#4224 rename, ${where}: names each unreadable path it looks in once`, same([...(r.not_checked ?? [])].sort(), LOCKED.slice(1)), r.not_checked)
    check(`#4224 rename, ${where}: the record is left as it was`, read(root, "_shared/cites.json") === RECORD)
    console.log(`     rename says: updated ${JSON.stringify(r.updated_files)}, mentions ${JSON.stringify(r.mentions)}`)
  })
}

// A link that leads out of the desk, to a file beside it.
const outside = async (onGit, files = 0, row = false) => {
  const d = await desk(onGit)
  if (row) fs.appendFileSync(path.join(d.root, "t/track.md"), "\n| Task | Status |\n|---|---|\n| [job](job/task.md) | processing |\n")
  write(path.dirname(d.root), "outside.md", "x\n")
  fs.appendFileSync(path.join(d.root, "t/job/task.md"), "\n[Out](../../../outside.md)\n")
  for (let i = 0; i < files; i++) write(d.root, `t/job/n${i}.md`, "[Out](../../../outside.md)\n".repeat(400))
  if (onGit) save(d.root, "links")
  return d
}
const named = r => (r.links?.not_rewritten ?? []).filter(m => /outside\.md/u.test(m.destination ?? "") && m.file === "t/_archive/job/task.md").length
for (const onGit of [true, false]) await scenario(`#4224 whole archive, ${onGit ? "Git" : "no Git"}`, async () => {
  const { call } = await outside(onGit), r = await call("task_archive", archive)
  check(`#4224 uninterrupted archive, ${onGit ? "Git" : "no Git"}: warns about the outside link once`, named(r) === 1, [r.status, r.links])
})
await scenario("#4224 stopped archive, Git", async () => {
  const { root, call } = await outside(true), first = await hold(root, () => call("task_archive", archive)), r = await call("task_archive", { track: "t", slug: "job" })
  check("#4224 stopped archive, Git: the retry finishes and warns once", first.status === "archive_pending" && r.status === "archived" && named(r) === 1, [first.status, r.status, r.links])
})
for (const row of [true, false]) await scenario(`#4224 stopped archive, no Git, ${row ? "track card links the task" : "track card doesn't name the task"}`, async () => {
  let done = false
  for (let attempt = 1; attempt <= 6 && !done; attempt++) {
    const d = await outside(false, 300, row), card = path.join(d.root, "t/_archive/job/task.md")
    const all = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n").map(l => l.trim().split(/\s+/u).map(Number))
    const tree = [d.s.child.pid]
    for (const pid of tree) for (const [child, parent] of all) if (parent === pid) tree.push(child)
    const answer = d.call("task_archive", archive).then(() => "answered", () => "killed")
    while (!fs.existsSync(card)) await new Promise(r => setImmediate(r))
    // The bootstrap runs the server as its own child, so the child goes first: killing only the bootstrap lets the archive finish.
    for (const pid of tree.toReversed()) try { process.kill(pid, "SIGKILL") } catch { /* gone */ }
    if (await answer === "answered") { console.log(`     attempt ${attempt}: it finished before the stop`); continue }
    await new Promise(r => setTimeout(r, 1500))
    console.log(`     stopped ${tree.length} processes; card ${read(card).match(/^status:.*$/mu)?.[0]}; track still links the old folder: ${/\(job\/task\.md\)/u.test(read(d.root, "t/track.md"))}; old folder there: ${fs.existsSync(path.join(d.root, "t/job"))}`)
    const again = await start(d.root), r = (await ready(again, "task_archive", archive)).json
    done = true
    check(`#4224 stopped archive, no Git, ${row ? "with" : "without"} a row in the track card: the server was killed after the folder moved; the retry says ${r?.status} and warns about the outside link once`, r?.status === "already_archived" && named(r) === 1, [r?.status, r?.links?.not_rewritten?.slice(0, 3)])
  }
  if (!done) check("#4224 stopped archive, no Git: stopped in time", false)
})
console.log(`${results.filter(Boolean).length}/${results.length} passed; platform ${process.platform}, node ${process.version}`)
process.exitCode = results.every(Boolean) ? 0 : 1
