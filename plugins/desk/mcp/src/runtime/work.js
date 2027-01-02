// `work`: opens a fresh agent for every card, issue or stopped pull request that is ready (work-ready.js), while this machine has room.
// `serve` looks and opens, `run` is one worker: it takes the seat (seats.js), so no other machine starts the same work, and ends with its agent.
// Nothing is handed out or kept for later: a worker that dies leaves its work ready, and the next look starts another one.
import { fork, spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, unwatchFile, watchFile, writeFileSync } from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { askedFor } from "../desk/card-text.js"
import { loadFrontmatterParser } from "../desk/organization.js"
import { ownerState } from "../factory/loop-worker-state.js"
import { assertOutsideGitWorkspace, ensureOwnerOnlyDirectory, protectLeafFile, realpathExistingPrefix } from "../factory/os-protect.js"
import { protectWindowsPaths } from "../factory/windows-acl.js"
import { readOwnProcessStart, readProcessStart } from "../readiness/process-start.js"
import { readStates, updateStates, writeStates } from "./poll-state.js"
import { hashOf, startSeat } from "./seats.js"
import { spawnGitAsync, stopTree } from "./spawn-git-async.js"
import { LATER, onlyIn, usedBy } from "./work-folders.js"
import { forgetPushes, holderOf, overtakePushes, pendingPushes, watchPushes } from "./work-push.js"
import { asksGitHub, asksOf, beforeTurn, cardName, claimKept, endedWorker, hadElsewhere, judgeAgain, lookAt, noteFile, noteStarts, notRead, openDesk, openRefs, readConfig, saidBy, sameWork, seatsNow, stopOf, waitMs, WORKED, workHome } from "./work-ready.js"

const MINUTE = 60_000
const LOOK_MS = 10 * MINUTE
const CLAIM_MS = 5 * MINUTE
// A beat comes every second, so a longer time between two means that the machine was asleep.
const ASLEEP_MS = 30_000
// How often it's asked again whose the work is while that isn't known.
const RETRY_MS = 5000
// What an agent started may take a moment to end after it.
const LINGER_MS = 10_000
const ISSUE = /^[\w.-]+\/[\w.-]+#\d+$/u

const parseCard = loadFrontmatterParser()
const fill = (argv, values) => argv.map((arg) => arg.replace(/\{(\w+)\}/gu, (whole, name) => values[name] ?? whole))
const quoted = (argv) => argv.map((arg) => (process.platform === "win32" ? /* istanbul ignore next -- Windows only, and coverage is measured on Linux */ `"${arg}"` : `'${arg.replaceAll("'", String.raw`'\''`)}'`)).join(" ")
const noop = () => {}
const minutes = (ms) => `${Math.round(ms / MINUTE)} min`

/** Where `serve` listens. A socket's path has to be short, so a long one moves to the temp folder. */
function socketPath(env) {
  const home = workHome(env)
  const short = `desk-work-${hashOf(home).slice(0, 12)}`
  /* istanbul ignore next -- Windows only, and coverage is measured on Linux */ 
  if (process.platform === "win32") return `\\\\.\\pipe\\${short}`
  return [path.join(home, "serve.sock"), path.join(os.tmpdir(), short), `/tmp/${short}`].find((file) => Buffer.byteLength(file) < 100)
}

/**
 * Tells `serve` that this worker is there for as long as this process lives, again after `serve` restarts. `started` says its agent runs, `end` how it went.
 * `run` names this worker. If `serve` opened it, or once one was there, `end` tries for up to a minute until one has heard it, also the next one.
 * After `hurry` it tries only once, because somebody wants this worker gone.
 */
function tellServe(env, id, run, opened) {
  let socket
  let served = opened
  let over = false
  let hurried = false
  let heard = noop
  const line = (more) => `${JSON.stringify({ id, run, ...more })}\n`
  const open = () => new Promise((told) => {
    socket = net.connect(socketPath(env)).on("error", noop).on("connect", () => { served = true }).on("data", () => heard(true)).on("close", () => {
      heard(false)
      setTimeout(() => { if (!over) open() }, 1000).unref()
    })
    socket.write(line(), told)
  })
  return {
    told: open(),
    started: () => socket.write(line({ started: true })),
    hurry: () => { hurried = true },
    end: async (end) => {
      over = true
      const until = Date.now() + MINUTE
      const tell = () => new Promise((resolve) => {
        heard = resolve
        if (socket.destroyed) return resolve(false)
        socket.write(line({ end }))
        // Hanging up is all that a `serve` from before this answer waits for. Any sooner, and it would be told again and again.
        setTimeout(() => {
          socket.end()
          resolve(true)
        }, until - Date.now()).unref()
      })
      while (!await tell() && served && !hurried && Date.now() < until) {
        await sleep(250)
        open()
      }
    },
  }
}

// `signal KILL 123` in a shell: to process 123, its group and all they started, in whatever group. Listed first, because a child of one that ended is nobody's.
const SIGNAL = `signal() {
  all=$(ps -axo pid=,ppid=,pgid= | awk -v root=$2 '{ parent[$1] = $2; group[$1] = $3 } END { all[root]; do { more = 0; for (pid in parent) if (!(pid in all) && (parent[pid] in all || group[pid] in all)) { all[pid]; more = 1 } } while (more); for (pid in all) print pid }')
  kill -s $1 -- -$2 $all
} 2>/dev/null
`
const signalAll = (root, name) => spawnSync("sh", ["-c", `${SIGNAL}signal ${name} ${root}`], { stdio: "ignore", timeout: MINUTE, windowsHide: true })
/** Ends the agent it's told of when this process is gone, however that happened: only this process holds the other end of its input. */
function guard() {
  /* istanbul ignore next -- Windows only, and coverage is measured on Linux */ 
  if (process.platform === "win32") return { pid: process.pid, watch: noop, end: noop }
  const child = spawn("sh", ["-c", `${SIGNAL}read -r root; read -r _; [ -z "$root" ] || { signal STOP $root; signal KILL $root; }`], { detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true })
  child.on("error", noop).stdin.on("error", noop)
  return { pid: child.pid, watch: (pid) => child.stdin.write(`${pid}\n`), end: () => child.kill("SIGKILL") }
}

const refused = (id, problem, fix = "leave it to them, or see what else is ready with work ready") => new AxError({ code: "work-refused", exit: 1, thing: id, problem, fix })

const naming = { label: "work", subject: "worker brief" }
const noteWork = (env, id, more) => writeStates(noteFile(env, id), { ...readStates(noteFile(env, id)), id, ...more })

async function workFolder(env, id, protect = true) {
  const home = workHome(env)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const folder = path.join(home, cardName(id))
  if (protect) {
    const { real } = await realpathExistingPrefix(folder)
    await assertOutsideGitWorkspace(real, naming)
    const created = await ensureOwnerOnlyDirectory(folder, process.platform, naming)
    /* istanbul ignore next -- Windows only, and coverage is measured on Linux */
    if (process.platform === "win32") await protectWindowsPaths([{ path: folder, kind: "directory", created }], { label: naming.label })
  } else mkdirSync(folder, { recursive: true, mode: 0o700 })
  // Even a terminal that never opened can leave a file for the finished-folder sweep.
  noteWork(env, id)
  return folder
}

// A previous worker may still be reading its file. Protect a new, empty one before writing any words.
async function privateFile(folder, name, contents) {
  const file = path.join(folder, name)
  const fd = openSync(file, "wx", 0o600)
  try {
    await protectLeafFile(file, process.platform, naming)
    /* istanbul ignore next -- Windows only, and coverage is measured on Linux */
    if (process.platform === "win32") await protectWindowsPaths([{ path: file, kind: "file", created: true }], { label: naming.label })
    writeFileSync(fd, await contents())
  } finally {
    closeSync(fd)
  }
  return file
}

async function agentCommand({ config, folder, id, worker, checkReason }) {
  const card = cardName(id)
  const wantsBrief = config.agent.some((arg) => arg.includes("{brief}"))
  if (!wantsBrief && (ISSUE.test(id) || !config.agent.some((arg) => arg.includes("{id}")))) {
    await checkReason()
    return fill(config.agent, { worker, id })
  }
  const parts = [readFileSync(new URL("work-brief.md", import.meta.url), "utf8")]
  if (config.brief) parts.push(readFileSync(config.brief, "utf8"))
  const file = await privateFile(folder, `.brief-${randomBytes(12).toString("hex")}.md`, async () => {
    const because = await checkReason()
    return parts.join("\n").replaceAll("{id}", id).replaceAll("{card}", card).replaceAll("{worker}", worker).replaceAll("{reason}", () => because)
  })
  const brief = `Read this whole file before any other action, then follow its instructions: ${path.basename(file)}`
  return fill(config.agent, { brief, worker, id: wantsBrief ? card : brief })
}

/** One worker: takes `id`, runs `command` or the config's agent, and leaves it. Returns `{ code, why }`. */
async function runWork({ id, config, command, reason, env, out, err, signals = process }) {
  // `serve` passes a one-use name through the terminal, not the card's title, path or next step.
  const launch = /^(card-[0-9a-f]{12})\.([0-9a-f]{24})$/u.exec(id)
  let idea
  if (launch) {
    const file = path.join(workHome(env), launch[1], `.start-${launch[2]}.json`)
    ;({ id, reason, idea } = JSON.parse(readFileSync(file, "utf8")))
  }
  const issue = ISSUE.test(id)
  const place = !issue && config.desks.find(({ name }) => id.startsWith(`${name}/`))
  if (!issue && !place) throw refused(id, "no desk in the config has it", "name it as <desk>/<track>/<slug> or <owner>/<repo>#<number>")
  const stale = config.staleSeconds * 1000
  // A name with the card in it says that a seat tells whether its worker is there. Without desks there are no seats.
  const worker = `${config.host}-${config.desks.length > 0 ? cardName(id) : cardName(id).replace("card", "alone")}-${randomBytes(2).toString("hex")}`
  const serve = tellServe(env, id, launch?.[2] ?? randomBytes(12).toString("hex"), launch !== null)
  const guarded = guard()
  // What follows blocks, and a slow claim must not look like a worker that never came.
  await serve.told
  let shown = Date.now()
  let still = true
  let seat = null
  let end = { failed: true }
  // Without a seat, says that nobody works under this worker's claim any more, or yet.
  let idle = noop
  // While an agent works, no Git command may take so long that the agent isn't still by the time somebody else could start.
  const limit = () => (still ? MINUTE : Math.min(MINUTE, Math.max(250, shown + 0.8 * stale - Date.now())))
  try {
    const folder = await workFolder(env, id, !command?.length)
    const desks = config.desks.map((one) => openDesk(one, env, limit))
    const desk = desks[issue ? 0 : config.desks.indexOf(place)]
    const file = place && `${id.slice(place.name.length + 1)}/task.md`
    const nothing = (problem, fix) => { end = { idle: true }; return refused(id, problem, fix) }
    const readCard = () => {
      const text = desk.read(file)
      // A finished card may be archived already.
      const { data, content } = parseCard(text ?? desk.read(file.replace(/[^/]+\/task\.md$/u, "_archive/$&")) ?? "")
      return { works: text !== null && WORKED.includes(data.status), status: data.status ?? "not on the desk", asks: asksOf(askedFor(content)) }
    }
    if (desk) {
      seat = startSeat({ seat: id, session: worker, host: config.host, deskBranch: "", pid: guarded.pid, git: desk.git, env, staleMs: stale })
      if (!seat.record) {
        end = { taken: seat.host !== null }
        throw refused(id, seat.host === null ? `nobody can tell who has it: ${seat.reason}` : `an agent on ${seat.host} has it (${seat.owner})`)
      }
    }
    const mayStart = () => {
      const halted = stopOf(desks)
      if (halted) throw refused(id, halted, "wait until _meta/work-stopped.md is gone from the desk")
    }
    mayStart()
    // Another machine may have no desk, so what guards an issue is its claim, and it's noted in its own repository. This comes before the claim, which would stay if it failed.
    const home = issue && config.claim && config.holder ? `https://github.com/${id.split("#")[0]}.git` : null
    const pushes = (home || seat) && { seat: id, worker, home, holder: home && fill(config.holder, { issue: id, worker }), log: path.join(workHome(env), "pushes.log"), desks: place ? [place, ...config.desks] : config.desks, git: home ? openRefs(home, env).git : desk.git, env, say: (line) => err.write(`${line}\n`) }
    const agentEnv = pushes ? watchPushes(pushes) : env
    const release = issue && config.claim && await claim({ id, config, worker, folder, env, seat, err })
    if (release && !seat) idle = () => { try { noteWork(env, id, { worker }) } catch { /* the claim then has to lapse first */ } }
    // Read once the seat is ours and a claim that took long is through, so what was published before that counts.
    const before = issue ? null : readCard()
    const asked = before?.asks ?? []
    if (before && !before.works) throw nothing(`the published card is ${before.status}, so there is nothing to do now`)
    let because = reason
    const checkWork = async () => {
      // Another worker may have finished or changed it since somebody looked.
      const selectedPull = issue && /^([\w.-]+\/[\w.-]+#\d+) for it /u.exec(reason)?.[1]
      const judged = await judgeAgain({ desk, path: file && path.posix.dirname(file), issue: issue && id, search: config.issues, prefix: config.claims, worker, selectedPull, branch: cardName(id), env, undecidedSeconds: config.undecidedSeconds })
      if (judged && !judged.reason) {
        const problem = `there is nothing to do now: ${judged.waits}`
        const left = release && await release("nothing was started")
        if (left) throw nothing(`${problem}. Its claim couldn't be released: ${left.why}`, left.fix)
        throw nothing(problem)
      }
      const manual = judged?.plain && !config.issues && !selectedPull
      if (judged && !manual) because = judged.reason + (reason?.match(/\. The last \d+ tries got no further$/u)?.[0] ?? "")
      if (judged?.saved) because = (because ?? judged.reason) + judged.saved
    }
    if (seat) {
      seat.record.asked = asked
      // How many before this one were cut off in a row at the same work: one that ends by itself takes its seat away.
      if (seat.before && sameWork(seat.before, asked)) seat.record.cuts = (seat.before.cuts ?? 0) + 1
    }
    const here = () => {
      shown = Date.now()
      if (seat && seat.active() !== true) throw refused(id, "somebody else may have taken it before the agent started")
      mayStart()
    }
    here()
    const notes = pushes && pendingPushes(pushes)
    // Leave the branch and its note alone when the card already belongs to somebody else.
    if (notes?.length && !issue && !command?.length) await checkWork()
    const handed = pushes && overtakePushes({ ...pushes, check: here }, notes) > 0
    // Somebody can claim a step while we check predecessor pushes or protect the new file.
    const checkReason = async () => {
      await checkWork()
      because ??= "somebody started you by hand"
      if (handed || (seat?.before && !seat.before.unfinished)) because += ". The worker before you went silent"
      return because
    }
    let child, started
    try {
      const [program, ...args] = command?.length > 0 ? command : await agentCommand({ config, folder, id, worker, checkReason })
      if (handed || !command?.length) here()
      started = Date.now()
      child = spawn(program, args, { cwd: command?.length > 0 ? process.cwd() : folder, env: agentEnv, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true })
      if (child.pid === undefined) {
        const [error] = await once(child, "error")
        throw new AxError({ code: "work-agent-unstarted", exit: 1, thing: id, problem: `its agent couldn't be started, because the program ${program} didn't run: ${error.message}`, fix: "see that it is on this machine and may run" })
      }
    } catch (error) {
      // Nobody worked here, so what the worker before left half done keeps its place.
      if (!end.idle && seat?.record.cuts) {
        seat.record.cuts -= 1
        end.cut = true
      }
      throw error
    }
    child.on("error", noop)
    const ended = idle
    idle = noop
    const posix = process.platform !== "win32"
    guarded.watch(child.pid)
    if (launch && config.turn) try { noteStarts(env, (starts) => (idea ? 0 : starts + 1)) } catch { /* then the next turn comes one start later */ }
    serve.started()
    let heard = started
    for (const [from, to] of [[child.stdout, out], [child.stderr, err]]) {
      from.on("data", (data) => { heard = Date.now(); to.write(data) })
      // A terminal that closed takes no more output. That's no reason to leave the agent alone.
      to.on("error", noop)
    }
    let why = null
    // Whether somebody or something else ended it before it was through.
    let cut = false
    let lost = false
    // Whether the published card says done. Then an agent that ends with 0 was through, also when that was seen first.
    let done = false
    // When it ended. Nothing said later changes how.
    let over = 0
    let unsaved = false
    // Whether it failed right after its start, which says something about this machine or its config.
    let early = false
    let finish = () => {}
    // Windows can't pause a process.
    const signal = (name) => posix && signalAll(child.pid, name)
    const stop = (reason, halfway = false) => {
      if (why !== null || over) return
      why = reason
      cut = halfway
      /* istanbul ignore next -- Windows only, and coverage is measured on Linux */ 
      if (!posix) return void (finish = stopTree(child, noop, { graceMs: MINUTE }))
      // One that stands still hears it when it may go on.
      signal("TERM")
      const late = setTimeout(signal, MINUTE, "KILL")
      finish = () => clearTimeout(late)
    }
    const pause = (on) => {
      if (still === on) return
      still = on
      heard = Date.now()
      signal(on ? "STOP" : "CONT")
    }
    still = false
    const taken = (reason, halfway) => {
      lost = true
      stop(reason, halfway)
      signal("KILL")
    }
    // Without a desk, only the claim says whether the work is still this worker's.
    const claimed = home !== null && !seat
    let beaten = started
    let askedAt = started
    let asking = null
    const slept = () => Math.abs(Date.now() - beaten) > ASLEEP_MS
    const ask = async () => {
      asking?.abort()
      const mine = asking = new AbortController()
      askedAt = Date.now()
      const now = await holderOf({ ...pushes, signal: mine.signal }).catch(noop)
      if (asking !== mine) return
      asking = null
      // Not read, or from before a sleep: a later beat asks again.
      if (!now || over || slept()) return
      // Its own pull request may have closed it. But after a sleep that may have been somebody else's.
      if (now.who === worker || (now.closed && !now.who && !still)) {
        unsure = 0
        return pause(false)
      }
      taken(now.who ? `another worker has it now (${now.who})` : "nobody has its claim any more")
    }
    // An agent that can't be paused goes on after a sleep. It may while GitHub can't be reached, because then it can do no harm there either.
    // But GitHub can also answer without saying whose the work is, for example when our allowance is used up. `unsure` is how long it has, in all.
    let unsure = 0
    let triedAt = started
    let trying = false
    /* istanbul ignore next -- Windows only, and coverage is measured on Linux */
    const reach = async () => {
      const since = Math.min(Date.now() - triedAt, 2 * RETRY_MS)
      triedAt = Date.now()
      trying = true
      const reached = await fetch(config.reach, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(RETRY_MS) }).then(() => true, () => false)
      trying = false
      if (!reached || !still || over || slept()) return
      unsure += since
      if (unsure >= config.unsureSeconds * 1000) taken(`nobody could tell who has its claim after this machine slept, though GitHub could be reached for ${config.unsureSeconds} seconds`, true)
    }
    const beat = () => {
      const now = Date.now()
      const woke = claimed && slept()
      beaten = now
      if (woke) {
        pause(true)
        triedAt = now
      }
      /* istanbul ignore next -- Windows only, and coverage is measured on Linux */
      if (!posix && claimed && still && !over && !trying && now - triedAt >= RETRY_MS) reach()
      if (claimed && !over && (woke || (!asking && Math.abs(now - askedAt) >= (still ? RETRY_MS : stale)))) ask()
      const late = () => { if (seat && Math.abs(Date.now() - shown) > 0.8 * stale) pause(true) }
      late()
      if (seat && (still || now - shown >= config.heartbeatSeconds * 1000)) {
        const there = seat.active()
        if (there === false) return taken("another agent has it now")
        if (there) {
          shown = now
          pause(false)
          if (why !== null || over) return
          let card = null
          let halt = null
          try {
            card = issue ? null : readCard()
            halt = stopOf(desks)
          } catch { /* the next beat reads it again */ }
          if (halt) return stop(halt, true)
          if (card && !card.works) {
            done = card.status === "done"
            return stop(`the published card is ${card.status}`)
          }
          if (card && !sameWork(seat.record, card.asks)) return stop("what the card asks for changed", true)
        }
        late()
      }
      if (!command?.length && !still && now - heard > config.silentSeconds * 1000) stop(`it printed nothing for ${minutes(config.silentSeconds * 1000)}`)
    }
    const beats = setInterval(beat, Math.min(1000, config.heartbeatSeconds * 300))
    const names = ["SIGINT", "SIGTERM", "SIGHUP"]
    const told = (name) => {
      serve.hurry()
      stop(`it was told to stop (${name})`, true)
    }
    for (const name of names) signals.on(name, told)
    // Desk publishes what an agent saved a while after it ended, from this machine's own copy of the desk. Until then others read the old card.
    const saved = () => {
      const left = desk.git(["-C", place.local, "log", "--format=%h", "--cherry-pick", "--right-only", "--no-merges", "@{upstream}...HEAD", "--", file], { allowFailure: true })
      return left.status === 0 && left.stdout === ""
    }
    const closed = new Promise((resolve) => child.on("close", resolve))
    let left = false
    const code = await new Promise((resolve) => child.on("exit", async (exit) => {
      over = Date.now()
      asking?.abort()
      finish()
      if (done && exit === 0) why = null
      const killed = exit === null && why === null
      if (killed) [why, cut] = ["its agent was killed", true]
      early = (why === null || killed) && exit !== 0 && over - started < MINUTE
      if (place?.local && !lost) {
        while ((unsaved = !saved()) && Date.now() - over < config.savedSeconds * 1000) await sleep(1000)
        if (unsaved) {
          why = `${why ?? "it ended"}, and what it saved on its card last isn't published after ${config.savedSeconds} seconds`
          // So that the others wait as well before they start from the old card.
          cut = true
          seat.record.cuts = (seat.record.cuts ?? 0) + 1
        }
      }
      // Work that is finished is nobody's to go on with, however its worker ended.
      if (cut && place && !lost) try { cut = readCard().works } catch { /* then it stays marked */ }
      // Whatever it started ends with it, Desk's own push too, so only now. What it still had to say comes first.
      signal("KILL")
      setTimeout(() => {
        // Something it started still holds its output, so it may still be at work.
        left = true
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1000).unref()
      await closed
      resolve(exit ?? 1)
    }))
    // The seat stays this worker's meanwhile. What somebody started with a command of their own works in a place of theirs, where nobody can tell what is left.
    const gives = release && !command?.length && why === null && !lost
    let kept = gives && (left ? "something its agent started may still be at work" : await keptClaim({ id, config, worker, folder, env }))
    // Looking through a large folder can outlast the seat.
    if (gives && !kept && seat && !lost) {
      const ours = seat.active()
      if (ours === false) lost = true
      else if (!ours) kept = "nobody can tell whether this worker still has its seat"
    }
    clearInterval(beats)
    for (const name of names) signals.off(name, told)
    const ms = over - started
    if (pushes && !lost) try { forgetPushes(pushes) } catch { /* the next worker then puts a commit on those branches */ }
    if (gives && !kept && !lost) kept = (await release(`The agent has ended, and everything it committed is pushed. Its folder ${cardName(id)} stays on ${config.host}, and the next worker there goes on from it.`))?.why
    if (kept) err.write(`${worker} keeps its claim on ${id}: ${kept}\n`)
    if (!left) ended()
    end = { why, cut, code, ms, early, failed: unsaved || (early && !cut) }
    return { code: why === null ? code : 1, why }
  } catch (error) {
    idle()
    end = { ...end, refused: error.shape?.problem ?? error.message, failed: error.shape?.code !== "work-refused" }
    throw error
  } finally {
    // Nobody's agent is at risk any more, so Git may take its time.
    still = true
    if (seat?.leave?.(end.cut) === false) end.seated = true
    guarded.end()
    await serve.end(end)
  }
}

const standardClaim = (config) => config.claim.slice(0, 3).join(" ") === "gh ouro-pr claim"

// A claim can reach GitHub before the command returns. Keep its name across a restart, independently of the ready queue.
const claimingFile = (env) => path.join(workHome(env), "claiming.json")
const unreadableClaims = (file) => new AxError({
  code: "work-claims-unreadable", exit: 1, thing: file,
  problem: "Desk expected a readable JSON object listing interrupted claims",
  fix: "check the file permissions and restore valid JSON without deleting pending claims",
})
function noteClaim({ env, worker, id }, owner) {
  const file = claimingFile(env)
  updateStates(file, (claims, invalid) => {
    if (invalid) throw unreadableClaims(file)
    if (owner) claims[worker] = { id, ...owner }
    else delete claims[worker]
    return { write: true }
  })
}

async function claimCommand({ id, worker, folder, env }, argv, values) {
  const [file, ...args] = fill(argv, { issue: id, worker, ...values })
  // Stop the command's children too: an abandoned helper could otherwise write the claim after we checked.
  const done = await spawnGitAsync(file, args, { cwd: folder, env, timeout: CLAIM_MS, windowsHide: true })
  if (done.error && !done.signal) return { ok: false, error: done.error, said: done.error.message }
  const cut = done.error?.code === "ETIMEDOUT" ? "timed out" : done.signal && `was stopped by ${done.signal}`
  return { ok: done.status === 0, cut, said: `${done.stdout}${done.stderr}`.trim() }
}

async function releaseClaim(context, why) {
  const { config, id, worker, err } = context
  const release = config.release ?? (standardClaim(config) && ["gh", "ouro-pr", "release", "{issue}", "--as", "{worker}", "{why}"])
  if (!release) return { why: "no release command is configured", fix: `release ${worker}'s claim on ${id} and set release in the work config` }
  const result = await claimCommand(context, release, { why })
  if (result.said) err?.write(`${result.said}\n`)
  if (!result.ok) return { why: result.cut || result.said.split("\n")[0] || "the release command failed", fix: `retry the release command for ${id} as ${worker}` }
}

function publishedClaimKept({ id, config, worker, env }, confirmed = false) {
  const prefix = config.claims ?? (standardClaim(config) ? "refs/ouro-claims/" : undefined)
  return claimKept(id, { prefix, worker, env, confirmed: confirmed && !prefix })
}

async function recoverClaim(context, owner) {
  const { config, worker, id, env } = context
  let ours
  try {
    ours = !config.holder || (await holderOf({ holder: fill(config.holder, { issue: id, worker }), env })).who === worker
    // A name alone doesn't tell us whether the published claim records an intentional wait.
    if (ours) ours = !await publishedClaimKept(context, Boolean(config.holder))
  } catch (error) {
    return `couldn't check ${worker}'s claim on ${id}: ${error.message}. \`work serve\` will check again`
  }
  if (ours) {
    const left = await releaseClaim(context, "the claim command was interrupted and no agent started")
    if (left) return `couldn't release ${worker}'s claim on ${id}: ${left.why}. \`work serve\` will check again`
  }
  // A request already at GitHub can still land. Count from the first negative answer, not from before a sleep.
  if (ours || Date.now() >= owner.until) noteClaim(context)
  else if (!owner.until) noteClaim(context, { ...owner, until: Date.now() + LOOK_MS })
  return ours ? `released ${worker}'s claim on ${id}` : `${id} has no claim to release for ${worker}`
}

// A boot ID becoming readable isn't evidence that the PID changed hands.
const knownStart = (start) => String(start).startsWith("linux:unknown-boot:") ? null : start

async function retryClaims(config, env, log) {
  if (!config.claim) return
  const file = claimingFile(env)
  const claims = readStates(file, null)
  if (!claims) throw unreadableClaims(file)
  for (const [worker, owner] of Object.entries(claims)) {
    if (typeof owner?.id !== "string" || !ISSUE.test(owner.id) || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
      log(`Check the interrupted claim for ${worker} in ${file}: it needs an owner/repo#number and a positive process ID`)
      continue
    }
    const { id } = owner
    const state = await ownerState({ pid: owner.pid, start: knownStart(owner.start) }, { startOf: async pid => knownStart(await readProcessStart(pid)) })
    if (state === "unknown") log(`couldn't tell whether ${worker} is still claiming ${id}`)
    // A later worker may have finished claiming while we were checking an earlier one.
    if (state !== "ended" || readStates(file)[worker]?.pid !== owner.pid) continue
    const folder = path.join(workHome(env), cardName(id))
    log(await recoverClaim({ config, env, id, worker, folder }, owner))
  }
}

/** Takes the claim, taking over from a worker that is gone, as the seat showed or, without desks, this machine's own note of who ended. Returns what gives it back, with why. */
async function claim(context) {
  const { id, config, worker, env, seat, err } = context
  const owner = { pid: process.pid, start: await readOwnProcessStart() }
  noteClaim(context, owner)
  let done = await claimCommand(context, config.claim)
  const named = done.said.match(/[\w.-]+-(?:card|alone)-[0-9a-f]{12}-[0-9a-f]{4}(?![\w-])/gu) ?? []
  const ended = seat ? null : endedWorker(env, id)
  const holder = named.find((name) => (seat ? name !== worker && name.includes(cardName(id)) : name === ended))
  if (!done.ok && !done.cut && !done.error && holder && config.takeOver) done = await claimCommand(context, config.takeOver, { holder, why: seat ? "Its agent has ended: nobody is on its seat." : "Its agent has ended on this machine." })
  if (done.cut) throw refused(id, `the claim command ${done.cut}: ${await recoverClaim(context, owner)}`, `check who has ${id} with gh ouro-pr status ${id}`)
  noteClaim(context)
  if (done.error) throw done.error
  err.write(done.said && `${done.said}\n`)
  if (!done.ok) throw refused(id, `it couldn't be claimed: ${done.said.split("\n")[0] || "the claim command failed"}`)
  return (why) => releaseClaim(context, why)
}

/** Why an issue or pull request keeps the claim of its worker, whose agent ended by itself, in words, or null. */
async function keptClaim({ id, config, worker, folder, env }) {
  try {
    const kept = await publishedClaimKept({ id, config, worker, env })
    if (kept) return kept
    let used
    for (const end = Date.now() + LINGER_MS; (used = usedBy(folder, env)) && Date.now() < end;) await sleep(1000)
    if (used) return used
    const only = await onlyIn(folder, env, new Map())
    return only === LATER ? "a remote of its folder can't be read" : only
  } catch (error) { return error.message }
}

/** Opens workers until it's told to stop, or its own files change, so that whatever keeps it running starts the new version. */
async function serveWork({ config, file, script, env, log, exit = process.exit }) {
  const home = workHome(env)
  mkdirSync(home, { recursive: true })
  const memoryFile = path.join(home, "serve.json")
  const memory = readStates(memoryFile)
  const seconds = (name) => config[`${name}Seconds`] * 1000
  const wait = (fails) => waitMs(config, fails)
  // Each worker's connection by its work.
  const connected = new Map()
  // The one that was opened last, until its agent has started or it is gone. Nothing else opens meanwhile, so `room` sees its load.
  let opening = null
  let github = notRead()
  // While GitHub is being read, and when that last began. `rough` says something was missing then.
  let reading = false
  let readAt = 0
  let rough = false
  const asks = () => asksGitHub(config, github)
  const old = () => asks() && !reading && Date.now() - readAt > seconds("github")
  let queue = []
  let prints = new Map()
  // `turns` is what `lookAt` says of the asks. `stuckWent` says the last one that started had stopped before, so it's the others' turn.
  let turns = new Map()
  let stuckWent = false
  let ideas = []
  let nextLook = 0
  // Whether GitHub is due but wasn't read, because nobody could be opened then.
  let owed = false
  let openAt = 0
  let quick = 0
  let problems = ""
  let stepping = false
  let timer
  let tidying = false
  let recovering
  let nextTidy = 0

  const plan = () => {
    clearTimeout(timer)
    const open = !opening ? (queue.length > 0 || owed ? openAt : Infinity) : opening.came ? Infinity : opening.at + seconds("start")
    if (!stepping) timer = setTimeout(step, Math.max(0, Math.min(nextLook, open) - Date.now()))
  }
  const event = () => {
    nextLook = Math.min(nextLook, Date.now() + seconds("debounce"))
    plan()
  }
  const closeLaunch = (id) => {
    if (opening?.id !== id) return
    try { rmSync(opening.file, { force: true }) } catch (error) { log(`couldn't remove ${opening.file}: ${error.message}`) }
    opening = null
  }
  // `run` is the worker it came from, if any. One from before a restart may be heard only once the next one on its work is being opened.
  const ended = (id, end, run = opening?.run) => {
    // What is remembered of the work may be about that next one already.
    const other = connected.has(id) && memory[id]?.run !== run
    if (run === opening?.run) closeLaunch(id)
    // The queue may be from before it ended. The next look decides about it again.
    queue = queue.filter((next) => next.id !== id)
    if (!end?.taken && !other) {
      const now = Date.now()
      const { fails = 0, same = 0 } = memory[id] ?? {}
      // `fails` is for the wait, `same` counts only those where an agent ran. Work where none ran keeps its place in line.
      // What GitHub said before may be why none ran, so that has to be read again first.
      const read = readAt + seconds("github") + 1
      const stale = !end?.failed && ISSUE.test(id)
      if (end?.idle) memory[id] = { ...memory[id], idle: prints.get(id), until: Math.max(now + seconds("retry"), read), unread: now }
      else if (end?.refused) memory[id] = { ...memory[id], idle: undefined, fails: fails + 1, until: Math.max(now + wait(fails + 1), stale ? read : 0), unread: stale ? now : undefined }
      else if (end?.failed) memory[id] = { ended: now, fails: fails + 1, same: same + 1, until: now + wait(fails + 1) }
      // Without a print the next look counts no failure: one that was cut off says nothing about the work.
      else memory[id] = { ...memory[id], ended: now, look: true, ...((!end || end.cut) && { print: "" }) }
      writeStates(memoryFile, memory)
    }
    const seat = end?.seated ? ". Its seat couldn't be taken away, so others can take it only once it's stale" : ""
    log((end?.refused ? `refused ${id}: ${end.refused}` : end?.why ? `stopped ${id}: ${end.why}` : `ended ${id}: ${end ? `exit ${end.code} after ${minutes(end.ms)}` : "its worker is gone"}`) + seat)
    if (end?.failed || end?.early) {
      quick += 1
      if (quick >= 3) openAt = Math.max(openAt, Date.now() + wait(quick - 2))
    } else if (!end?.refused) quick = 0
    event()
  }

  /**
   * Reads GitHub beside everything else, because it takes minutes: the list there is stays in use until all of the new one is there.
   * Only the first time there's nothing to go on with, so then it's waited for.
   */
  const readGitHub = async () => {
    const first = github.at === 0
    const fresh = { ...github }
    readAt = Date.now()
    reading = true
    const done = lookAt({ config, env, memory: {}, github: fresh }).then(() => {
      const listed = fresh.listed || !config.issues
      const missing = fresh.problems.length > 0
      // What is missing twice in a row may never come, and the rest has to go on.
      if (first || (listed && (!missing || rough))) github = fresh
      else github.problems = fresh.problems
      rough = missing
      nextLook = 0
    }).finally(() => { reading = false })
    if (first) {
      try { return await done } catch (error) { readAt = 0; throw error }
    }
    done.catch((error) => {
      log(`couldn't read GitHub: ${error.message}`)
      nextLook = Math.min(nextLook, Date.now() + seconds("retry"))
    }).then(plan)
  }

  const look = async () => {
    const begun = Date.now()
    // A read that ends meanwhile puts its own in place of this one.
    const known = github
    // Something may have happened on GitHub since it was read, but it's too early to ask again.
    nextLook = reading || old() || !asks() ? Date.now() + LOOK_MS : readAt + seconds("github") + 1
    // Whether a worker that ended got anywhere shows once its card has been read again.
    const judge = (now, sure) => {
      for (const [id, { look, print, ended, fails = 0, same = 0 }] of Object.entries(memory)) {
        // Whether a worker changed anything can't be told from what was read before it ended.
        if (look && (ended > begun || (ISSUE.test(id) && (known.at < ended || (!sure && !now.has(id)))))) continue
        const more = print === now.get(id) ? fails + 1 : 0
        if (look) memory[id] = { ended, ...(more > 0 && { fails: more, same: same + 1, until: ended + wait(more) }) }
        if (sure && !now.has(id)) delete memory[id]
      }
    }
    const found = await lookAt({ config, env, memory, judge, github: known, read: false })
    writeStates(memoryFile, memory)
    prints = found.prints
    turns = found.turns
    ideas = found.ideas
    queue = found.ready
    nextLook = Math.min(nextLook, Math.max(found.at, Date.now() + 1000))
    const now = found.problems.join("; ")
    if (now) nextLook = Math.min(nextLook, Date.now() + seconds("github"))
    if (now !== problems && now) log(`couldn't read everything: ${now}`)
    problems = now
    tidy()
  }
  // Goes on beside the looks, and not with each one, because it asks Git and GitHub about every folder that had to stay.
  const tidy = () => {
    if (tidying || Date.now() < nextTidy) return
    tidying = true
    nextTidy = Date.now() + 5 * seconds("github")
    const child = fork(new URL("./work-tidy.js", import.meta.url), { env, windowsHide: true })
    child.on("message", log).on("close", () => { tidying = false })
    /* istanbul ignore next -- only when the machine can't start another process */
    child.on("error", (error) => log(`couldn't look at finished work's folders: ${error.message}`))
    child.send({ config, open: [...connected.keys(), ...prints.keys()] })
  }
  const room = () => {
    if (!config.room) return true
    const [command, ...args] = config.room
    return spawnSync(command, args, { env, stdio: "ignore", timeout: MINUTE, windowsHide: true }).status === 0
  }
  // Chosen only now, because whoever was refused or already runs has left the queue since it was made.
  const next = () => {
    const idea = config.turn && beforeTurn(config, env) === 0 ? queue.findIndex(({ id }) => id === ideas.find((one) => queue.some((item) => item.id === one))) : -1
    if (idea >= 0) {
      // If it's refused, somebody else goes before the next idea is tried.
      noteStarts(env, () => config.turn.every - 2)
      return queue.splice(idea, 1)[0]
    }
    const others = turns.has(queue[0].id) ? queue.findIndex(({ id }) => turns.get(id) === !stuckWent) : 0
    return queue.splice(Math.max(others, 0), 1)[0]
  }
  const open = async ({ id, reason }) => {
    const card = cardName(id)
    const token = randomBytes(12).toString("hex")
    let launch
    try {
      launch = await privateFile(await workFolder(env, id), `.start-${token}.json`, () => JSON.stringify({ id, reason, idea: ideas.includes(id) }))
    } catch (error) {
      return ended(id, { failed: true, refused: `couldn't save its private instructions: the file operation reported ${error.message}. Check that ${path.join(home, card)} is writable and outside a Git checkout before the next try` })
    }
    const command = [process.execPath, script, "work", "run", `${card}.${token}`, "--config", file]
    const mine = { id, run: token, file: launch, at: Date.now(), stuck: turns.get(id) }
    opening = mine
    log(`opened ${id}: ${reason}`)
    if (config.open) {
      const [opener, ...args] = fill(config.open, { title: card, id: card, command: quoted(command) })
      const done = spawnSync(opener, args, { env, encoding: "utf8", timeout: MINUTE, windowsHide: true })
      if (done.status !== 0) ended(id, { failed: true, refused: `its terminal didn't open: ${saidBy(done)}` })
      return
    }
    const output = openSync(path.join(home, `${cardName(id)}.log`), "a")
    spawn(command[0], command.slice(1), { env, detached: true, stdio: ["ignore", output, output], windowsHide: true }).on("error", noop).on("exit", () => {
      // What it said before it ended may still be on its way.
      setTimeout(() => { if (opening === mine && !mine.came) ended(id, { failed: true, refused: "its worker ended before it started" }) }, 1000)
    }).unref()
    closeSync(output)
  }
  async function step() {
    stepping = true
    try {
      if (opening && !opening.came && Date.now() - opening.at >= seconds("start")) ended(opening.id, { failed: true, refused: "its worker never started" })
      const free = () => (queue = queue.filter(({ id }) => !connected.has(id))).length > 0 && !opening
      // GitHub is only read when somebody could be opened. Without anybody to open, that's what it is read for, and room isn't asked.
      const due = () => Date.now() >= nextLook
      if (due() || owed) {
        // Returning an abandoned claim needs neither launch capacity nor a readable desk.
        recovering ??= retryClaims(config, env, log)
          .catch(error => log(`Interrupted claims will be checked again on the next look: ${error.message}`))
          .finally(() => { recovering = null })
        const could = old() && !opening && Date.now() >= openAt
        const read = could && (!free() || room())
        if (could && !read) openAt = Date.now() + seconds("roomRetry")
        if (read) await readGitHub()
        if (due() || read) await look()
        owed = old()
      }
      if (!owed && free() && Date.now() >= openAt) {
        if (!room()) openAt = Date.now() + seconds("roomRetry")
        else {
          // The last look may be minutes old, and another machine may have taken some of it since.
          seatsNow({ desks: config.desks.map((desk) => openDesk(desk, env)), config, env, github })
          const still = queue.filter(({ id }) => !hadElsewhere(id, github))
          if (still.length < queue.length) event()
          queue = still
          if (queue.length > 0) await open(next())
        }
      }
    } catch (error) {
      log(`couldn't look: ${error.message}`)
      nextLook = Date.now() + seconds("retry")
      openAt = Math.max(openAt, nextLook)
    }
    stepping = false
    plan()
  }

  const at = socketPath(env)
  const server = net.createServer((socket) => {
    let text = ""
    let id, run
    const over = (end) => {
      if (connected.get(id) === socket) connected.delete(id)
      ended(id, end, run ?? "")
      id = undefined
    }
    socket.on("error", noop).on("data", (data) => {
      text += data
      for (let line; text.includes("\n"); text = text.slice(line.length + 1)) {
        line = text.slice(0, text.indexOf("\n"))
        let end, started
        ;({ id, run, end, started } = JSON.parse(line))
        if (opening && opening.run === run) opening.came = true
        if (!connected.has(id)) {
          connected.set(id, socket)
          // One that was there before a restart keeps what its work read like then, so that it still shows whether it got anywhere.
          if (memory[id]?.run !== run) {
            memory[id] = { ...memory[id], run, print: prints.get(id), look: undefined }
            writeStates(memoryFile, memory)
          }
        }
        if (end) {
          over(end)
          // Only now, so that a worker this one didn't get to tells the next one.
          socket.end("heard\n")
        }
        if (!started) continue
        connected.set(id, socket)
        if (opening && opening.run === run) {
          stuckWent = opening.stuck ?? stuckWent
          closeLaunch(id)
        }
        openAt = Math.max(openAt, Date.now() + seconds("settle"))
        plan()
      }
    }).on("close", () => { if (id) over() })
  })
  const answers = await new Promise((resolve) => { const probe = net.connect(at).on("connect", () => { probe.destroy(); resolve(true) }).on("error", () => resolve(false)) })
  if (answers) throw new AxError({ code: "work-already-serving", exit: 1, thing: "work serve", problem: "it already runs on this machine", fix: "stop that one first, or leave it running" })
  /* istanbul ignore else -- a Windows pipe is no file, and coverage is measured on Linux */
  if (process.platform !== "win32") rmSync(at, { force: true })
  await new Promise((resolve, reject) => server.on("error", reject).listen(at, resolve))

  for (const name of config.watch) watchFile(name, { interval: 500 }, event)
  const own = [file, "", "../work.js", "../work-ready.js", "../work-folders.js", "../work-tidy.js", "../work-push.js", "../seats.js", "../work-brief.md", "../../../../plugin.json"].map((name) => path.resolve(script, name)).filter(existsSync)
  // An update writes many files, so the new version starts when it has had a moment to finish.
  const renew = () => {
    for (const name of own) unwatchFile(name)
    log("ended itself: Desk or its config changed")
    setTimeout(() => exit(0), 3000)
  }
  for (const name of own) watchFile(name, { interval: 2000 }, renew)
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
        exit: ({ problems }) => (problems ? "error" : "ok"),
        text: ({ ready, waiting, problems = [] }) => [`${ready.length} ready${problems.length > 0 ? ", and there may be more:" : ""}`, ...problems.map((problem) => `  ${problem}`), ...ready.map(({ id, reason }) => `  ${id}: ${reason}`), `${waiting.length} waiting`, ...waiting.map(({ id, reason }) => `  ${id}: ${reason}`)].join("\n"),
        run: async (input) => {
          const config = readConfig(input.config)
          const { ready, ideas, waiting, problems } = await lookAt({ config, env, memory: readStates(path.join(workHome(env), "serve.json")) })
          // The next idea stands where its turn comes, unless it has a better place already.
          const at = ready.findIndex(({ id }) => id === ideas[0])
          if (at >= 0) ready.splice(Math.min(at, beforeTurn(config, env)), 0, ...ready.splice(at, 1))
          return { ready, waiting, ...(problems.length > 0 && { problems }) }
        },
      }),
      defineCommand({
        name: "serve", effect: "private", flags: CONFIG, output: "one line for each worker opened, refused, ended or stopped",
        summary: "Keep opening workers while something is ready and this machine has room. Runs until it is stopped, or Desk or the config changes.",
        run: (input) => serveWork({ config: readConfig(input.config), file: path.resolve(input.config), script, env, log: (line) => io.stdout.write(`${new Date().toISOString()} ${line}\n`) }),
      }),
      defineCommand({
        name: "run", effect: "private", flags: { ...CONFIG, reason: { type: "string", placeholder: "<text>", description: "Why the worker was opened. Before starting the agent, run checks the card or issue again." } }, output: "what the agent prints",
        args: [{ name: "id", required: true, description: "<desk>/<track>/<slug>, or <owner>/<repo>#<number>." }, { name: "command", rest: "list", description: "After --, your own command instead of the config's agent." }],
        summary: "Be the one worker on a card or issue until its agent ends. Refused, with who has it, when somebody already is.",
        text: ({ code, why }) => (why ? `Stopped: ${why}.` : `The agent ended with exit code ${code}.`),
        exit: ({ code }) => (code === 0 ? "ok" : "error"),
        run: (input) => runWork({ id: input.id, command: input.command, reason: input.reason, config: readConfig(input.config), env, out: io.stdout, err: io.stderr }),
      }),
    ],
  })
  return runCli(cli, argv, { stdout: io.stdout, stderr: io.stderr })
}
