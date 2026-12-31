// `work`: opens a fresh agent for every card, issue or stopped pull request that is ready (work-ready.js), while this machine has room.
// `serve` looks and opens, `run` is one worker: it takes the seat (seats.js), so no other machine starts the same work, and ends with its agent.
// Nothing is handed out or kept for later: a worker that dies leaves its work ready, and the next look starts another one.
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, watchFile, writeFileSync } from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { askedFor } from "../desk/card-text.js"
import { loadFrontmatterParser } from "../desk/organization.js"
import { readStates, writeStates } from "./poll-state.js"
import { hashOf, startSeat } from "./seats.js"
import { stopTree } from "./spawn-git-async.js"
import { cardName, lookAt, notRead, openDesk, readConfig, WORKED, workHome } from "./work-ready.js"

const MINUTE = 60_000
const LOOK_MS = 10 * MINUTE
const SILENT_MS = 120 * MINUTE
const ISSUE = /^[\w.-]+\/[\w.-]+#\d+$/u

const parseCard = loadFrontmatterParser()
const fill = (argv, values) => argv.map((arg) => arg.replace(/\{(\w+)\}/gu, (whole, name) => values[name] ?? whole))
const quoted = (argv) => argv.map((arg) => (process.platform === "win32" ? `"${arg}"` : `'${arg.replaceAll("'", String.raw`'\''`)}'`)).join(" ")
const minutes = (ms) => `${Math.round(ms / MINUTE)} min`

/** Where `serve` listens. A socket's path has to be short, so a long one moves to the temp folder. */
function socketPath(env) {
  const home = workHome(env)
  const short = `desk-work-${hashOf(home).slice(0, 12)}`
  if (process.platform === "win32") return `\\\\.\\pipe\\${short}`
  return [path.join(home, "serve.sock"), path.join(os.tmpdir(), short), `/tmp/${short}`].find((file) => Buffer.byteLength(file) < 100)
}

/** Tells `serve` that this worker is there for as long as this process lives, again after `serve` restarts. `end` says how it went. */
function tellServe(env, id) {
  let socket
  let over = false
  const open = () => {
    socket = net.connect(socketPath(env)).on("error", () => {})
    socket.write(`${JSON.stringify({ id })}\n`)
    socket.on("close", () => { if (!over) setTimeout(open, 1000).unref() })
  }
  open()
  return (end) => new Promise((resolve) => {
    over = true
    if (socket.destroyed) return resolve()
    const late = setTimeout(() => socket.destroy(), 2000)
    socket.on("close", () => { clearTimeout(late); resolve() }).end(`${JSON.stringify({ id, end })}\n`)
  })
}

/** Sends `name` to process `root`, all it started and their process groups. `born` is when `root` started, in case its number is another's by now. */
function signalAll(root, born, name) {
  const rows = processes()
  if (rows.some(([pid, , , at]) => pid === root && at !== born)) return
  const family = new Set([root])
  for (let size = 0; size !== family.size;) {
    size = family.size
    for (const [pid, parent, group] of rows) if (family.has(parent) || family.has(group)) family.add(pid)
  }
  for (const pid of rows.length > 0 ? family : [-root]) try { process.kill(pid, name) } catch { /* it has ended */ }
}
const processes = () => (spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, maxBuffer: 1 << 26 }).stdout ?? "")
  .split("\n").flatMap((line) => { const [, pid, parent, group, at] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line) ?? []; return pid ? [[Number(pid), Number(parent), Number(group), at]] : [] })

const agentFile = (env, id) => path.join(workHome(env), `${cardName(id)}.agent`)
/** Ends the agent of a worker that was killed: nobody shows its seat any more, so the next one may start. */
function endOrphan(env, id) {
  if (!existsSync(agentFile(env, id))) return
  const { pid, born } = JSON.parse(readFileSync(agentFile(env, id), "utf8"))
  signalAll(pid, born, "SIGKILL")
  rmSync(agentFile(env, id), { force: true })
}

const refused = (id, problem, fix = "leave it to them, or see what else is ready with work ready") => new AxError({ code: "work-refused", exit: 1, thing: id, problem, fix })

/** One worker: takes `id`, runs `command` or the config's agent, and leaves it. Returns `{ code, why }`. */
export async function runWork({ id, config, command, env = process.env, out = process.stdout, err = process.stderr, signals = process }) {
  const issue = ISSUE.test(id)
  const place = config.desks.find(({ name }) => id.startsWith(`${name}/`))
  if (!issue && !place) throw refused(id, "no desk in the config has it", "name it as <desk>/<track>/<slug> or <owner>/<repo>#<number>")
  const stale = config.staleSeconds * 1000
  // A name with the card in it says that a seat tells whether its worker is there. Without desks there are no seats.
  const worker = `${config.host}-${config.desks.length > 0 ? cardName(id) : cardName(id).replace("card", "alone")}-${randomBytes(2).toString("hex")}`
  const tell = tellServe(env, id)
  let shown = Date.now()
  let still = true
  let seat = null
  let end = { failed: true }
  // While an agent works, no Git command may take so long that the agent isn't still by the time somebody else could start.
  const limit = () => (still ? MINUTE : Math.min(MINUTE, Math.max(250, shown + 0.8 * stale - Date.now())))
  try {
    const desk = config.desks.length > 0 ? openDesk(issue ? config.desks[0] : place, env, limit) : null
    const readCard = () => {
      const text = desk.card(id.slice(place.name.length + 1))
      const { data, content } = parseCard(text ?? "")
      const { open, quotes } = askedFor(content)
      return { works: text !== null && WORKED.includes(data.status), status: text === null ? "not on the desk" : data.status, asked: [...open, ...quotes] }
    }
    const before = issue ? null : readCard()
    if (before && !before.works) throw refused(id, `the published card is ${before.status}, so there is nothing to do now`)
    if (desk) {
      seat = startSeat({ seat: id, session: worker, host: config.host, deskBranch: "", git: desk.git, env, staleMs: stale })
      if (!seat.record) {
        end = { taken: seat.host !== null }
        throw refused(id, seat.host === null ? `nobody can tell who has it: ${seat.reason}` : `an agent on ${seat.host} has it (${seat.owner})`)
      }
    }
    const folder = path.join(workHome(env), cardName(id))
    mkdirSync(folder, { recursive: true })
    endOrphan(env, id)
    if (issue && config.claim) {
      claim({ id, config, worker, folder, env, seat, err })
      shown = Date.now()
      if (seat && seat.active() !== true) throw refused(id, "somebody else took it while it was being claimed")
    }
    const brief = [readFileSync(new URL("work-brief.md", import.meta.url), "utf8"), ...(config.brief ? [readFileSync(config.brief, "utf8")] : [])].join("\n").replaceAll("{id}", id).replaceAll("{card}", cardName(id)).replaceAll("{worker}", worker)
    const [file, ...args] = command?.length > 0 ? command : fill(config.agent, { brief, worker, id })
    const started = Date.now()
    const child = spawn(file, args, { cwd: command?.length > 0 ? process.cwd() : folder, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true })
    const posix = process.platform !== "win32" && child.pid !== undefined
    const born = posix ? processes().find(([pid]) => pid === child.pid)?.[3] : null
    if (posix) writeFileSync(agentFile(env, id), JSON.stringify({ pid: child.pid, born }))
    let heard = started
    for (const [from, to] of [[child.stdout, out], [child.stderr, err]]) {
      from.on("data", (data) => { heard = Date.now(); to.write(data) })
      // A terminal that closed takes no more output. That's no reason to leave the agent alone.
      to.on("error", () => {})
    }
    let why = null
    let finish = () => {}
    // Windows can't pause a process.
    const signal = (name) => { if (posix) signalAll(child.pid, born, name) }
    const stop = (reason) => {
      if (why !== null) return
      why = reason
      // One that stands still has been replaced or can't tell, so it doesn't get to run again.
      if (!posix) return void (finish = stopTree(child, () => {}, { graceMs: MINUTE }))
      signal(still ? "SIGKILL" : "SIGTERM")
      const late = setTimeout(signal, MINUTE, "SIGKILL")
      finish = () => clearTimeout(late)
    }
    const pause = (on) => {
      if (still === on) return
      still = on
      heard = Date.now()
      signal(on ? "SIGSTOP" : "SIGCONT")
    }
    still = false
    const beat = () => {
      const now = Date.now()
      const late = () => { if (seat && Math.abs(Date.now() - shown) > 0.8 * stale) pause(true) }
      late()
      if (why === null && seat && (still || now - shown >= config.heartbeatSeconds * 1000)) {
        const there = seat.active()
        if (there === false) return stop("another agent has it now")
        if (there) {
          shown = now
          pause(false)
          let card = null
          try { card = issue ? null : readCard() } catch { /* the next beat reads it again */ }
          if (card && !card.works) return stop(`the published card is ${card.status}`)
          if (card?.asked.some((words) => !before.asked.includes(words))) return stop("what the card asks for changed")
        }
        late()
      }
      if (!command?.length && now - heard > SILENT_MS) stop(`it printed nothing for ${minutes(SILENT_MS)}`)
    }
    const beats = setInterval(beat, Math.min(5000, config.heartbeatSeconds * 300))
    const names = ["SIGINT", "SIGTERM", "SIGHUP"]
    const told = (name) => stop(`it was told to stop (${name})`)
    for (const name of names) signals.on(name, told)
    const code = await new Promise((resolve) => child.on("error", (error) => { err.write(`${error.message}\n`); resolve(127) }).on("exit", (exit) => {
      // Whatever it started ends with it. What it still had to say comes first.
      signal("SIGKILL")
      rmSync(agentFile(env, id), { force: true })
      child.on("close", () => resolve(exit ?? 1))
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 1000).unref()
    }))
    clearInterval(beats)
    for (const name of names) signals.off(name, told)
    finish()
    end = { why, code, ms: Date.now() - started, failed: why === null && code !== 0 && Date.now() - started < MINUTE }
    return { code: why === null ? code : 1, why }
  } catch (error) {
    end = { ...end, refused: error.shape?.problem ?? error.message, failed: error.shape?.code !== "work-refused" }
    throw error
  } finally {
    seat?.leave?.()
    await tell(end)
  }
}

/** Claims an issue or pull request on GitHub. Refused by an earlier worker of this same work, which the seat has just shown to be gone: takes it over. */
function claim({ id, config, worker, folder, env, seat, err }) {
  const run = (argv, values = {}) => {
    const [file, ...args] = fill(argv, { issue: id, worker, ...values })
    const done = spawnSync(file, args, { cwd: folder, env, encoding: "utf8", timeout: 5 * MINUTE, windowsHide: true })
    if (done.error) throw done.error
    return { ok: done.status === 0, said: `${done.stdout ?? ""}${done.stderr ?? ""}`.trim() }
  }
  let done = run(config.claim)
  const holder = done.said.match(new RegExp(`[\\w.-]+-${cardName(id)}-[0-9a-f]{4}(?![\\w-])`, "gu"))?.find((name) => name !== worker)
  if (!done.ok && holder && seat && config.takeOver) done = run(config.takeOver, { holder, why: "Its agent has ended: nobody is on its seat." })
  err.write(done.said && `${done.said}\n`)
  if (!done.ok) throw refused(id, `it couldn't be claimed: ${done.said.split("\n")[0] || "the claim command failed"}`)
}

/** Opens workers until it's told to stop, or its own files change, so that whatever keeps it running starts the new version. */
export async function serveWork({ config, file, script, env = process.env, log, exit = process.exit }) {
  const home = workHome(env)
  mkdirSync(home, { recursive: true })
  const memoryFile = path.join(home, "serve.json")
  const memory = readStates(memoryFile)
  const seconds = (name) => config[`${name}Seconds`] * 1000
  const wait = (fails) => Math.min(seconds("retryMax"), seconds("retry") * 2 ** (fails - 1))
  const connected = new Set()
  const opening = new Map()
  const github = notRead()
  const old = () => Date.now() - github.at > seconds("github")
  let queue = []
  let prints = new Map()
  let nextLook = 0
  let openAt = 0
  let quick = 0
  let problems = ""
  let stepping = false
  let timer

  const plan = () => {
    clearTimeout(timer)
    if (!stepping) timer = setTimeout(step, Math.max(0, Math.min(nextLook, queue.length > 0 ? openAt : Infinity) - Date.now()))
  }
  const event = () => {
    nextLook = Math.min(nextLook, Date.now() + seconds("debounce"))
    plan()
  }
  const ended = (id, end) => {
    connected.delete(id)
    opening.delete(id)
    if (!end) endOrphan(env, id)
    log(end?.refused ? `refused ${id}: ${end.refused}` : end?.why ? `stopped ${id}: ${end.why}` : `ended ${id}: ${end ? `exit ${end.code} after ${minutes(end.ms)}` : "its worker is gone"}`)
    if (!end?.taken) memory[id] = { ...memory[id], ended: Date.now(), look: end?.refused || end?.failed ? "failed" : "compare" }
    if (end?.failed) {
      quick += 1
      if (quick >= 3) openAt = Math.max(openAt, Date.now() + wait(quick - 2))
    } else if (!end?.refused) quick = 0
    // One that was refused weighs nothing, so the next needn't wait for it to settle.
    else if (quick < 3) openAt = Date.now()
    event()
  }

  const look = async (read) => {
    // Something may have happened on GitHub since it was read, but it's too early to ask again.
    nextLook = read || old() ? Date.now() + LOOK_MS : github.at + seconds("github") + 1
    // Whether a worker that ended got anywhere shows once its card has been read again.
    const judge = (now, sure) => {
      for (const [id, { look, print, ended, fails = 0 }] of Object.entries(memory)) {
        // Whether an issue changed can't be told from what GitHub said before its worker ended.
        if (look === "compare" && ISSUE.test(id) && github.at < ended) continue
        const more = look === "failed" || print === now.get(id) ? fails + 1 : 0
        if (look) memory[id] = { ended, ...(more > 0 && { fails: more, until: ended + wait(more) }) }
        if (sure && !now.has(id)) delete memory[id]
      }
    }
    const found = await lookAt({ config, env, memory, judge, github, read })
    writeStates(memoryFile, memory)
    prints = found.prints
    queue = found.ready
    nextLook = Math.min(nextLook, Math.max(found.at, Date.now() + 1000))
    const now = found.problems.join("; ")
    if (now) nextLook = Math.min(nextLook, Date.now() + seconds("github"))
    if (now !== problems && now) log(`couldn't read everything: ${now}`)
    problems = now
  }
  const room = () => {
    if (!config.room) return true
    const [command, ...args] = config.room
    return spawnSync(command, args, { env, stdio: "ignore", timeout: MINUTE, windowsHide: true }).status === 0
  }
  const open = ({ id, title, reason }) => {
    const command = [process.execPath, script, "work", "run", id, "--config", file]
    opening.set(id, Date.now())
    log(`opened ${id}: ${reason}`)
    if (config.open) {
      const [opener, ...args] = fill(config.open, { title, id, command: quoted(command) })
      const done = spawnSync(opener, args, { env, encoding: "utf8", timeout: MINUTE, windowsHide: true })
      if (done.status !== 0) ended(id, { failed: true, refused: `its terminal didn't open: ${(done.stderr || done.error?.message || `exit ${done.status}`).trim()}` })
      return
    }
    const output = openSync(path.join(home, `${cardName(id)}.log`), "a")
    spawn(command[0], command.slice(1), { env, detached: true, stdio: ["ignore", output, output], windowsHide: true }).on("error", () => {}).unref()
    closeSync(output)
  }
  async function step() {
    stepping = true
    try {
      for (const [id, at] of opening) if (Date.now() - at > MINUTE) ended(id, { failed: true, refused: "its worker never started" })
      let fits
      // GitHub is only read when somebody could be opened.
      if (Date.now() >= nextLook) await look(old() && (fits = room()))
      const free = () => (queue = queue.filter(({ id }) => !connected.has(id) && !opening.has(id))).length > 0
      if (free() && Date.now() >= openAt) {
        fits ??= room()
        openAt = Date.now() + seconds(fits ? "settle" : "roomRetry")
        if (fits && old()) await look(true)
        if (fits && free()) open(queue.shift())
      }
    } catch (error) {
      log(`couldn't look: ${error.message}`)
      nextLook = Date.now() + seconds("retry")
    }
    stepping = false
    plan()
  }

  const at = socketPath(env)
  const server = net.createServer((socket) => {
    let text = ""
    let id
    let end
    socket.on("error", () => {}).on("data", (data) => {
      text += data
      for (let line; text.includes("\n"); text = text.slice(line.length + 1)) {
        line = text.slice(0, text.indexOf("\n"))
        ;({ id, end } = JSON.parse(line))
        if (!connected.has(id)) memory[id] = { ...memory[id], print: prints.get(id) }
        connected.add(id)
        opening.delete(id)
      }
    }).on("close", () => { if (id) ended(id, end) })
  })
  const answers = await new Promise((resolve) => { const probe = net.connect(at).on("connect", () => { probe.destroy(); resolve(true) }).on("error", () => resolve(false)) })
  if (answers) throw new AxError({ code: "work-already-serving", exit: 1, thing: "work serve", problem: "it already runs on this machine", fix: "stop that one first, or leave it running" })
  if (process.platform !== "win32") rmSync(at, { force: true })
  await new Promise((resolve, reject) => server.on("error", reject).listen(at, resolve))

  for (const name of config.watch) watchFile(name, { interval: 500 }, event)
  const own = [file, "", "../work.js", "../work-ready.js", "../seats.js", "../work-brief.md", "../../../../plugin.json"].map((name) => path.resolve(script, name)).filter(existsSync)
  // An update writes many files, so the new version starts when it has had a moment to finish.
  for (const name of own) watchFile(name, { interval: 2000 }, () => { log("ended itself: Desk or its config changed"); setTimeout(() => exit(0), 3000) })
  step()
  return new Promise(() => {})
}

/** Runs the command line; returns the exit code. */
export async function runWorkCli({ argv, script, env = process.env, io = process }) {
  const CONFIG = { config: { type: "string", required: true, placeholder: "<file>", description: "This machine's work config, a JSON file." } }
  const cli = defineCli({
    name: "work",
    about: ["Opens a fresh agent for every card, issue or stopped pull request that is ready, while this machine has room."],
    commands: [
      defineCommand({
        name: "ready", readOnly: true, effect: "private", flags: CONFIG, output: "what is ready, in order, and what the rest waits for",
        summary: "Print what a worker could start on now, in order, and what everything else waits for. Starts nothing.",
        text: ({ ready, waiting }) => [`${ready.length} ready`, ...ready.map(({ id, reason }) => `  ${id}: ${reason}`), `${waiting.length} waiting`, ...waiting.map(({ id, reason }) => `  ${id}: ${reason}`)].join("\n"),
        run: async (input) => {
          const { ready, waiting, problems } = await lookAt({ config: readConfig(input.config, env), env, memory: readStates(path.join(workHome(env), "serve.json")) })
          for (const problem of problems) io.stderr.write(`${problem}\n`)
          return { ready, waiting, ...(problems.length > 0 && { problems }) }
        },
      }),
      defineCommand({
        name: "serve", effect: "private", flags: CONFIG, output: "one line for each worker opened, refused, ended or stopped",
        summary: "Keep opening workers while something is ready and this machine has room. Runs until it is stopped, or Desk or the config changes.",
        run: (input) => serveWork({ config: readConfig(input.config, env), file: path.resolve(input.config), script, env, log: (line) => io.stdout.write(`${new Date().toISOString()} ${line}\n`) }),
      }),
      defineCommand({
        name: "run", effect: "private", flags: CONFIG, output: "what the agent prints",
        args: [{ name: "id", required: true, description: "<desk>/<track>/<slug>, or <owner>/<repo>#<number>." }, { name: "command", rest: "list", description: "After --, your own command instead of the config's agent." }],
        summary: "Be the one worker on a card or issue until its agent ends. Refused, with who has it, when somebody already is.",
        text: ({ code, why }) => (why ? `Stopped: ${why}.` : `The agent ended with exit code ${code}.`),
        exit: ({ code }) => (code === 0 ? "ok" : "error"),
        run: (input) => runWork({ id: input.id, command: input.command, config: readConfig(input.config, env), env, out: io.stdout, err: io.stderr }),
      }),
    ],
  })
  return runCli(cli, argv, { stdout: io.stdout, stderr: io.stderr })
}
