// Runs the released Desk's `drains.js` with the arguments given. `drains.js` installs a copy of this file at
// `<state>/ouroboros-skills/desk/drains/run.mjs`, the one stable path a wake runner needs, so nothing depends on a Desk checkout or
// on Agency. Each start asks GitHub for the head of ourostack/desk's `release` branch (one cheap `git ls-remote`) and, when it moved,
// clones it into a folder of its own and moves that into place whole as `releases/<commit>/`. The code never changes once it is there, so
// runners that start together each find or make the same one and none waits for another. If GitHub cannot be reached the last published copy runs;
// with no copy yet, the newest `plugins/desk@release` entry in
// Agency's plugin cache (`~/.local/agency/plugins/cache/cache_index.json`) or the last path that worked runs. One line is logged
// to stderr and to resolve.log for a failed clone, a fallback to a previous copy or a cache resolution failure. Its code is
// `fetch-failed` or `release-unresolved`; with nothing to run it then exits 1. `prune-held` means the copy is still needed
// or its callback history cannot prove it is free. It does not stop the selected release from running.
// This file must stay standalone: the installed copy has no neighbours to import.
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const RELEASE_URL = "https://github.com/ourostack/desk.git"
const PROBE_MS = 20_000
const FETCH_MS = 180_000
const RELEASE = /:github:ourostack\/desk:plugins\/desk@release$/u
const COMMIT = /^[0-9a-f]{40}$/u
const CALLBACKS = ".drains-callbacks"
const SCHEDULE_RECEIPT = "desk-schedule-v1"
const PICKUP_RECEIPT = "desk-pickup-v1"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const HOLD = /^([a-f0-9]{64}\.[a-f0-9]{64})\.(wake|schedule)\.[0-9a-f-]{36}$/u
const RUNNER = /^([1-9][0-9]*)-[0-9a-f-]{36}(\.pruning)?$/u
const POLL_LIMIT = 10 * 1024 * 1024
// A runner can still be working through what another release printed when the same wake is delivered.
const SETTLED_MS = 24 * 60 * 60_000

// Never infer non-delivery from a missing receipt or a dead launcher. Only the launcher that
// discarded the entire poll before writing stdout can leave this positive proof.
const withheldFile = (dir, runner, kind) => path.join(dir, `.${kind}-withheld-${runner}`)
export function reservePoll(dir, runner) {
  if (RUNNER.exec(runner)?.[1] !== String(process.ppid)) return
  const shown = path.join(dir, "runners", runner)
  if (!lstatSync(shown, { throwIfNoEntry: false })?.isFile()) return
  writeFileSync(shown, "reserved", { flag: "r+" })
  return runner
}

export function withheldPoll(dir, runner, kind = "schedule") {
  if (!RUNNER.test(runner)) return false
  const file = withheldFile(dir, runner, kind)
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() && file
}

function stateDir(env, home) {
  const configured = typeof env.XDG_STATE_HOME === "string" ? env.XDG_STATE_HOME.trim() : ""
  const stateHome = path.isAbsolute(configured) ? configured : path.join(home, ".local", "state")
  return path.join(stateHome, "ouroboros-skills", "desk", "drains")
}

function released(cache) {
  const entries = Object.values(JSON.parse(readFileSync(path.join(cache, "cache_index.json"), "utf8")).entries ?? {})
  const found = entries
    .filter((entry) => typeof entry.spec === "string" && RELEASE.test(entry.spec))
    .sort((a, b) => (b.fetched_at ?? 0) - (a.fetched_at ?? 0))
    .map((entry) => path.join(cache, "entries", entry.dir_name, "mcp", "scripts", "drains.js"))
    .find((script) => existsSync(script))
  if (!found) throw new Error("no released Desk entry with scripts/drains.js in the cache index")
  return found
}

/** Helper directories (`<prefix>/libexec/git-core`) of the gits on PATH, for a git that was relocated without GIT_EXEC_PATH. */
function execPaths(env, exists) {
  const dirs = String(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)
  return dirs.map((dir) => path.join(dir, "..", "libexec", "git-core")).filter((dir) => exists(path.join(dir, "git-remote-http")))
}

// Stopping Git alone leaves the process that holds its connection running, so a small Node process runs Git and ends everything it
// started at the limit: its process group, or its process tree on Windows, which has no groups.
const WHOLE_GIT = `
const { execFileSync, spawn } = require("node:child_process")
const [limit, command, ...args] = process.argv.slice(1)
const windows = process.platform === "win32"
const child = spawn(command, args, { stdio: "inherit", windowsHide: true, detached: !windows })
const end = (signal) => {
  try {
    if (windows) execFileSync((process.env.SystemRoot || "C:\\\\Windows") + "\\\\System32\\\\taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    else process.kill(-child.pid, signal)
  } catch { child.kill("SIGKILL") }
}
let late = false
const timer = setTimeout(() => {
  late = true
  end("SIGTERM")
  if (!windows) setTimeout(() => { end("SIGKILL"); process.exit() }, 2000)
  process.exitCode = 124
}, Number(limit))
child.on("error", (error) => { clearTimeout(timer); process.stderr.write(error.message); process.exitCode = 127 })
child.on("exit", (code) => { clearTimeout(timer); if (!late) process.exitCode = code ?? 127 })
`
const WHOLE_GIT_ALLOWANCE_MS = 15_000

/** `spawnSync` for Git, except that a command stopped at its limit leaves no connection open. */
function spawnWholeGit(command, args, { timeout, ...options }) {
  const result = spawnSync(process.execPath, ["-e", WHOLE_GIT, "--", String(timeout), command, ...args], { ...options, timeout: timeout + WHOLE_GIT_ALLOWANCE_MS, windowsHide: true })
  // What Git says as it is stopped would hide that it was stopped.
  if (result.status === 124) return { ...result, status: null, stderr: "", error: new Error("spawnSync git ETIMEDOUT") }
  return result.status === 127 ? { ...result, status: null } : result
}

/**
 * Runs git. Some gits (the GitHub Copilot app's cached one) find their helpers only through GIT_EXEC_PATH, which the app sets and a
 * background caller may lack; others fail when an inherited GIT_EXEC_PATH names a git that is gone. Either way `git ls-remote` fails on
 * every run with "'remote-https' is not a git command", so that one failure is retried with each helper directory found next to a git on
 * PATH, then with the variable removed. A git that works as it is runs once.
 */
export const makeGit = (spawn = spawnWholeGit, env = process.env, exists = existsSync) => (args, timeout) => {
  const attempt = (e) => spawn("git", args, { encoding: "utf8", timeout, windowsHide: true, env: { ...e, GIT_TERMINAL_PROMPT: "0" } })
  let result = attempt(env)
  if (!/is not a git command/u.test(String(result.stderr ?? ""))) return result
  const { GIT_EXEC_PATH: _stale, ...own } = env
  for (const e of [...execPaths(env, exists).map((GIT_EXEC_PATH) => ({ ...own, GIT_EXEC_PATH })), own]) {
    result = attempt(e)
    if (!/is not a git command/u.test(String(result.stderr ?? ""))) break
  }
  return result
}

const runGit = makeGit()

// Only fixed Git and OS phrases can go into resolve.log. The rest of a line can include paths, URLs and credentials.
const GIT_PROBLEM = /^(?:(?:fatal|error): )?(?:hardlink (?:different from source|cannot be checked)|failed to (?:copy file|create link|iterate over|unlink|initialize sparse-checkout)|unable to (?:access|checkout working tree|write new index file)|could not create work tree dir|authentication failed|remote transport reported error|(?:spawn|spawnSync) git (?:ENOENT|EACCES|EPERM|ETIMEDOUT|ENOBUFS))\b/iu
const GIT_REASON = /(?:^|: )(Permission denied|No such file or directory|No space left on device|File exists|Invalid argument|Could not resolve host|Failed to connect|Connection timed out|The requested URL returned error: [45][0-9]{2})\b/iu

function gitFailure(args, { status, stderr, error }) {
  const lines = String(stderr ?? "").split(/[\r\n]+/u).map((line) => line.trim())
  const command = args[0] === "-C" ? args[2] : args[0]
  const failure = Number.isInteger(status) ? `git ${command} exited ${status}` : `git ${command} failed`
  if (lines.some((text) => /^(?:git: )?'remote-https' is not a git command\b/u.test(text))) {
    return `${failure}: Git cannot find git-remote-https; check GIT_EXEC_PATH`
  }
  const line = lines.find((text) => /^(?:fatal|error):/iu.test(text)) ?? lines.find((text) => text && !/^(?:warning|hint):/iu.test(text)) ?? error?.message ?? ""
  const reason = [GIT_PROBLEM.exec(line)?.[0], GIT_REASON.exec(line)?.[1]].filter(Boolean).join(": ")
  if (command !== "clone" && (reason || !line)) return reason || "git failed"
  return [failure, reason].filter(Boolean).join(": ")
}

class CloneFailure extends Error {}

function gitOut(git, args, timeout) {
  const result = git(args, timeout)
  if (result.status !== 0) {
    const Failure = args[0] === "clone" ? CloneFailure : Error
    throw new Failure(gitFailure(args, result))
  }
  return String(result.stdout).trim()
}

const FRESH_MS = 60_000
const STAGING = /\.([1-9][0-9]*)\.tmp$/u

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== "ESRCH"
  }
}

function snapshot(dir, release) {
  const root = path.join(dir, "releases", release)
  return { release, root, script: path.join(root, "plugins", "desk", "mcp", "scripts", "drains.js") }
}

function currentCopy(dir) {
  let stamp
  try {
    // A peer can replace last-fetch between reads. Its new timestamp must never make the old commit look fresh.
    stamp = openSync(path.join(dir, "last-fetch"), "r")
    const release = readFileSync(stamp, "utf8").trim()
    if (!COMMIT.test(release)) return null
    const copy = snapshot(dir, release)
    return existsSync(copy.root) ? { ...copy, checkedAt: fstatSync(stamp).mtimeMs } : null
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  } finally {
    if (stamp !== undefined) closeSync(stamp)
  }
}

/** Finds or makes the copy of the release branch's head, and points `last-fetch` at it; `stamped` says whether it did. */
function publishRelease({ dir, url, git }) {
  const remote = gitOut(git, ["ls-remote", url, "refs/heads/release"], PROBE_MS).split(/\s/u)[0]
  if (!COMMIT.test(remote)) throw new Error("the release branch was not found")
  let copy = snapshot(dir, remote)
  if (!existsSync(copy.root)) {
    const staging = `${copy.root}.${process.pid}.tmp`
    try {
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(path.dirname(staging), { recursive: true })
      // Use the regular transport even for a local path. Concurrent Windows clones can fail Git's hardlink check.
      gitOut(git, ["clone", "--quiet", "--no-local", "--depth", "1", "--filter=blob:none", "--branch", "release", "--sparse", "--no-tags", url, staging], FETCH_MS)
      gitOut(git, ["-C", staging, "sparse-checkout", "set", "plugins/desk"], FETCH_MS)
      // The branch may have moved since it was asked about, so the copy is named by what was cloned.
      const cloned = gitOut(git, ["-C", staging, "rev-parse", "HEAD"], PROBE_MS)
      if (!COMMIT.test(cloned)) throw new Error("the fetched release has no valid commit")
      copy = snapshot(dir, cloned)
      rmSync(path.join(staging, ".git"), { recursive: true, force: true })
      // Only a copy tracked from birth can prove it never printed an outstanding callback.
      mkdirSync(path.join(staging, CALLBACKS))
      try {
        renameSync(staging, copy.root)
      } catch (error) {
        // Another runner moved the same release in first.
        if (!existsSync(copy.root)) throw error
      }
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
  const stamp = path.join(dir, "last-fetch")
  const pending = `${stamp}.${process.pid}.tmp`
  try {
    writeFileSync(pending, copy.release)
    renameSync(pending, stamp)
    return { ...copy, stamped: true }
  } catch (error) {
    // Windows refuses while another runner replaces or reads the file. The copy is good all the same, and the next start looks again.
    if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error
    return { ...copy, stamped: false }
  } finally {
    rmSync(pending, { force: true })
  }
}

export function callbackCopy(dir, script) {
  const release = path.relative(path.join(dir, "releases"), script).split(path.sep)[0]
  const copy = COMMIT.test(release) && snapshot(dir, release)
  return copy && copy.script === script ? copy : null
}

const digest = text => createHash("sha256").update(text).digest("hex")
const commandKey = done => digest(JSON.stringify(done))
// Two releases can print the same schedule token before either offer reaches Shepherd. Never conflate their callbacks.
const callbackKey = (manifest, done) => `${commandKey(done)}.${digest(JSON.stringify(manifest))}`
// Each full read of the issues dates `causeState` afresh, so a reprint of the same wake can differ only there.
const offerKey = ({ causeState, ...offer }) => digest(JSON.stringify(offer))

const issueKey = (repo, session, paths, event) => digest(JSON.stringify([repo, session, path.resolve(paths.config), path.resolve(paths.state), event]))
const pendingKey = (repo, { waitForRead, ...event }) => digest(JSON.stringify([repo, event]))
const receiptProof = (repo, file, id, at, keys) => digest(JSON.stringify([repo, path.resolve(file), id, at, keys]))

// Keep positive evidence in the same save that consumes the events. A close covers the issue;
// a delivery covers only the exact event, not another revision with the same number.
export function issueReceipt(repo, session, paths, id, events, at) {
  const keys = events.map(event => id === "closed"
    ? [issueKey(repo, session, paths, event.number), Date.parse(event.updated_at)]
    : [issueKey(repo, session, paths, event)])
  return { id, at, keys, proof: receiptProof(repo, paths.state, id, at, keys) }
}

// Compact only receipts no remaining print can use. One event may wait much longer than its siblings.
export function compactIssueReceipts(dir, state, before, now) {
  if (!Array.isArray(state.callbackReceipts) || !state.callbackReceipts.some(receipt => receipt?.at < before) ||
      state.callbackCheckedAt >= before) return
  const needed = new Set()
  try {
    for (const name of readdirSync(path.join(dir, "releases"))) {
      if (!COMMIT.test(name)) continue
      const history = path.join(snapshot(dir, name).root, CALLBACKS)
      if (!lstatSync(history, { throwIfNoEntry: false })?.isDirectory()) continue
      for (const file of readdirSync(history)) {
        const batch = markedOffer(path.join(history, file))?.batch
        if (batch) for (const { delivery, closure } of batch.events) {
          needed.add(delivery)
          needed.add(closure)
        }
      }
    }
    state.callbackReceipts = state.callbackReceipts.filter(receipt => !(receipt?.at < before) ||
      !Array.isArray(receipt.keys) || receipt.keys.some(pair => needed.has(pair?.[0])))
    state.callbackCheckedAt = now
  } catch { /* An incomplete inventory cannot discard a receipt. */ }
}

// Shepherd reserves a local issue batch before dispatch and holds its lock through the callback.
// Even an unreadable reservation is a hold. Losing or replacing the journal proves nothing.
function unreserved(home, id) {
  const dir = path.join(home, "Library", "Caches", "shepherd", "issue-wakes")
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) return null
    if (lstatSync(path.join(dir, `${id}.lock`), { throwIfNoEntry: false }) ||
        lstatSync(path.join(dir, id), { throwIfNoEntry: false })) return false
    return digest(JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs]))
  } catch { return null }
}

function issueMarker(dir, home, name, offer, { repo, session, events, id, replaces }, done, now) {
  if (!home || !Array.isArray(events) || !events.length || typeof session !== "string" || !session.trim() || !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
      replaces !== `New or changed issues in ${repo}:` ||
      !events.every(event => Number.isSafeInteger(event?.number) && event.number > 0 && !event.waitForRead &&
        exactTime(event.seenAt) && Number.isFinite(Date.parse(event.updatedAt))) ||
      id !== legacyKey([repo, events]) || done.length !== 12 || !path.isAbsolute(done[9]) || !path.isAbsolute(done[11]) ||
      JSON.stringify(done.slice(2)) !== JSON.stringify(["ack", "--repo", repo, "--wake", id, `--session=${session}`, "--config", done[9], "--state", done[11]])) return offer
  const journal = unreserved(home, id)
  if (journal === false) holdIssueCopies(dir, done)
  if (!journal) return offer
  const paths = { config: done[9], state: done[11] }
  const key = event => issueKey(repo, session, paths, event)
  const batch = { id, journal, printed: now.getTime(), events: events.map(event => ({
    waiting: pendingKey(repo, event), delivery: key(event), closure: key(event.number), revision: Date.parse(event.updatedAt),
  })) }
  return `${offer}\n\n${JSON.stringify({ batch, proof: digest(JSON.stringify([name, offer, batch])) })}`
}

// Only the configured poll can select a state file, never a callback or a marker.
function issueSettlements(dir, home, argv, now) {
  const pending = new Set()
  const receipts = new Map()
  let checked = false
  function read() {
    checked = true
    const { values } = parseArgs({ args: argv, strict: false, options: { state: { type: "string" } } })
    const file = values.state || path.join(dir, "state.json")
    const states = JSON.parse(readFileSync(file, "utf8"))
    for (const [repo, state] of Object.entries(states)) {
      if (!Array.isArray(state?.pending) || !state.seen || !Array.isArray(state.callbackReceipts) ||
          !state.pending.every(event => Number.isSafeInteger(event?.number))) continue
      for (const event of state.pending) pending.add(pendingKey(repo, event))
      for (const receipt of state.callbackReceipts) {
        if (!Array.isArray(receipt?.keys)) continue
        const { id, at, keys, proof } = receipt
        if (!Number.isSafeInteger(at) || now - at < SETTLED_MS || proof !== receiptProof(repo, file, id, at, keys)) continue
        for (const [key, revision] of keys) receipts.set(key, { id, at, revision })
      }
    }
  }
  return (file, offer, batch) => {
    if (!home || !/^[0-9a-f]{16}$/u.test(batch.id) || !batch.journal) return false
    if (unreserved(home, batch.id) !== batch.journal) {
      // Never regain eligibility if a reservation or journal subsequently disappears.
      holdIssue(file, offer)
      return false
    }
    if (!checked) read()
    return batch.events.length > 0 && batch.events.every(({ waiting, delivery, closure, revision }) => {
      if (pending.has(waiting)) return false
      const delivered = receipts.get(delivery), closed = receipts.get(closure)
      return (delivered?.at > batch.printed && delivered.id !== batch.id) ||
        (closed?.at > batch.printed && closed.revision > revision)
    })
  }
}

// The runner can exit before Shepherd records its offer. Save only an opaque key, never the arguments or message.
function protectOutput(dir, result, home, now) {
  for (const { done, ...manifest } of result?.wakes ?? []) {
    if (!done) continue
    const copy = callbackCopy(dir, done[1])
    if (!copy || !existsSync(copy.script)) throw new Error("unknown callback")
    const history = path.join(copy.root, CALLBACKS)
    const stat = lstatSync(history, { throwIfNoEntry: false })
    if (!stat) continue // An untracked historical copy is never pruned.
    if (!stat.isDirectory()) throw new Error("unknown history")
    const kind = manifest.receipt === SCHEDULE_RECEIPT ? "schedule" : "wake"
    const name = `${callbackKey(manifest, done)}.${kind}.${randomUUID()}`
    const offer = offerKey(manifest)
    const mark = kind === "wake" && done[2] === "ack" ? issueMarker(dir, home, name, offer, manifest, done, now) : offer
    writeFileSync(path.join(history, name), mark, { flag: "wx" })
  }
}

/** The offer a marker stands for. A copy made before markers held one has only the manifest's own key, in the name. */
function markedOffer(file) {
  const hold = HOLD.exec(path.basename(file))
  const [offer, settledAt, line, extra] = (readFileSync(file, "utf8") || hold?.[1].split(".")[1] || "").split("\n")
  if (!hold || !/^[0-9a-f]{64}$/u.test(offer) || extra !== undefined) return null
  if (line === undefined) return { kind: hold[2], offer, settledAt }
  let parsed
  try { parsed = JSON.parse(line) } catch { return null }
  const { batch, proof } = parsed ?? {}
  if (settledAt !== "" || proof !== digest(JSON.stringify([path.basename(file), offer, batch]))) return null
  return { kind: hold[2], offer, batch }
}

/** Allow a day for a runner to finish, whether the wake settled whole or event by event. */
function settledElsewhere(file, now, settledIssue) {
  try {
    const { kind, offer, settledAt, batch } = markedOffer(file)
    if (kind !== "wake") return false
    if (batch) {
      if (!settledIssue(file, offer, batch)) return false
      // Another print in this copy may belong to a different state file, checked on its own poll.
      rmSync(file)
      return true
    }
    return exactTime(settledAt) && now - Date.parse(settledAt) >= SETTLED_MS
  } catch { return false }
}

// Downgrade to a whole-batch hold. Never report an error callback as recorded if both writes fail.
function holdIssue(file, offer) {
  try { truncateSync(file, offer.length) } catch (error) {
    if (error.code !== "ENOENT") writeFileSync(file, offer)
  }
}

function commandFiles(copy, done) {
  const history = path.join(copy.root, CALLBACKS)
  if (!lstatSync(history, { throwIfNoEntry: false })?.isDirectory()) return []
  const prefix = `${commandKey(done)}.`
  return readdirSync(history).filter(name => name.startsWith(prefix)).map(name => path.join(history, name))
}

// A reservation can first become visible during a reprint. It may belong to any earlier copy.
function holdIssueCopies(dir, done) {
  for (const name of readdirSync(path.join(dir, "releases"))) {
    if (!COMMIT.test(name)) continue
    const copy = snapshot(dir, name)
    for (const file of commandFiles(copy, done.with(1, copy.script))) {
      const mark = markedOffer(file)
      if (mark?.batch) holdIssue(file, mark.offer)
    }
  }
}

/** This command's markers in one copy, or null when they can't be read or stand for more than one offer. */
function commandMarkers(copy, done) {
  try {
    const files = commandFiles(copy, done)
    const marks = files.map(markedOffer)
    return files.length && marks.every(mark => mark && mark.kind === marks[0].kind && mark.offer === marks[0].offer) ? { files, ...marks[0] } : null
  } catch { return null }
}

/** The same issue wake as other releases printed it. Its id names the exact events, so only the script's path may differ. */
function otherReleases(dir, own, done, offer) {
  let names
  try { names = readdirSync(path.join(dir, "releases")) } catch { return [] }
  return names.filter(name => COMMIT.test(name) && name !== own.release).flatMap(name => {
    const copy = snapshot(dir, name)
    const markers = commandMarkers(copy, done.with(1, copy.script))
    return markers?.kind === "wake" && markers.offer === offer ? markers.files : []
  })
}

// Local delivery has no Shepherd journal. Snapshot the markers before the producer writes its receipt, so a
// concurrent reprint cannot lose its hold. A failed or ambiguous acknowledgement never clears one.
export async function withCallbackReceipt(done, run, now = () => new Date()) {
  const [, script, kind, verb] = done
  if (kind !== "ack" && verb !== "ack") return run()
  const root = path.resolve(path.dirname(script), "../../../..")
  const dir = path.dirname(path.dirname(root))
  const copy = callbackCopy(dir, script)
  const errorAt = done.findIndex(arg => arg === "--error" || arg.startsWith("--error="))
  if (errorAt !== -1) {
    // A failure is not an abandoned print. Leave the original whole-batch hold in place.
    if (copy && kind === "ack") holdIssueCopies(dir, done.slice(0, errorAt))
    return run()
  }
  const own = copy && commandMarkers(copy, done)
  if (!own) return run()
  const others = kind === "ack" ? otherReleases(dir, copy, done, own.offer) : []
  const result = await run()
  if (result.ok !== true) return result
  const delivered = result.changed === true || result.acknowledged > 0
  // `over` answers only the callback that ran. Another release's may still be on its way.
  if (!delivered && !(kind === "ack" && result.over === true)) return result
  if (own.kind === "schedule") {
    const index = done.indexOf("--wake")
    if (index < 0 || index !== done.lastIndexOf("--wake") || !UUID4.test(result.id) || result.id !== done[index + 1]) return result
  }
  for (const file of own.files) {
    try { rmSync(file, { force: true }) } catch { /* Unconfirmed cleanup holds the copy. */ }
  }
  for (const file of delivered ? others : []) {
    try { writeFileSync(file, `${own.offer}\n${now().toISOString()}`) } catch { /* Unconfirmed cleanup holds the copy. */ }
  }
  return result
}

// Shepherd's contract-1 marker is UUIDv5(namespace, [wire occurrence, session, payload digest]). Only a verified
// versioned pin binds a callback. The installed launcher cannot import Shepherd or use its best-effort status view.
function validOffer(offer, slot, occurrence) {
  const { runner, offerId, generation, manifest, session, host, delivery, done, message } = offer
  if (offer.occurrence !== occurrence || runner !== slot.owner || typeof message !== "string" || offer.digest !== digest(message) ||
      !["pending", "landed", "acked"].includes(offer.phase) || !["immediate", "enqueue"].includes(delivery) ||
      (done !== undefined && (!Array.isArray(done) || !done.length || !done.every(arg => typeof arg === "string")))) return false
  if (offer === slot.pin && (!UUID.test(session) || (!(offerId && host === null) && !/^[A-Za-z0-9_][A-Za-z0-9._@-]*$/u.test(host ?? "")))) return false
  let wire = occurrence
  if (offerId !== undefined) {
    if (!UUID.test(offerId) || !Number.isSafeInteger(generation) || manifest?.occurrence !== occurrence || manifest.message !== message ||
        (manifest.generation !== undefined && !(generation <= slot.highest))) return false
    wire = `offer:${digest(JSON.stringify([occurrence, runner, offerId, generation, manifest, session, host, delivery, done]))}`
  }
  const namespace = Buffer.from("6d1f3a5258c14a8e9a4e3f0b9c7d2e11", "hex")
  const id = createHash("sha1").update(namespace).update(JSON.stringify([wire, session, offer.digest])).digest()
  id[6] = (id[6] & 0x0f) | 0x50
  id[8] = (id[8] & 0x3f) | 0x80
  return UUID.test(offer.wakeId) && offer.wakeId.replaceAll("-", "") === id.toString("hex", 0, 16)
}

const acknowledged = (slot, offer) => offer?.offerId && offer === slot.pin && slot.claimed !== false && offer.phase === "acked" &&
  !offer.blocked && !offer.rejected && !offer.lastError && typeof offer.ackedAt === "string" && typeof offer.landedAt === "string" &&
  Date.parse(offer.ackedAt) >= Date.parse(offer.landedAt)

// Older Shepherds recorded dispatch only in the first line of the response.
const dispatchEvidence = reason => typeof reason === "string" && (
  reason.startsWith("the app took it (session_message_") || reason.startsWith("the app did not confirm it (") ||
  reason.startsWith("it was dispatched before but is not in the session's log; held, never sent twice"))

const legacyKey = values => createHash("sha1").update(JSON.stringify(values)).digest("hex").slice(0, 16)
const exactTime = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const only = (record, keys) => Object.keys(record).every(key => keys.includes(key))
const blockedLegacyCopy = "another offer for this occurrence may already have arrived; checking the original only"
const legacyHolds = new Set([blockedLegacyCopy, "the original schedule predates verified receipts; its wake key cannot prove delivery",
  "no current offer authorizes this receipt", "stale offer generation; the receipt was not accepted"])

// The released legacy producer supplied only these fields and flags. Compare paths as data, never as commands.
export function legacyCallback(dir, pin) {
  const { manifest, done, name, session, message, occurrence } = pin
  if (!only(manifest, ["id", "name", "session", "message", "seenAt", "nextAt", "occurrence", "replaces", "alertOnly"]) ||
      !/^[0-9a-f]{16}$/u.test(manifest.id) || !name || name !== manifest.name || !UUID.test(session) || session !== manifest.session ||
      typeof manifest.replaces !== "string" || !manifest.replaces.trim() || (manifest.alertOnly !== undefined && manifest.alertOnly !== true) ||
      message !== manifest.message || !message.trim() || !exactTime(manifest.nextAt) || !exactTime(manifest.seenAt) || manifest.nextAt > manifest.seenAt ||
      occurrence !== manifest.occurrence || occurrence !== legacyKey([name, manifest.nextAt]) ||
      !Array.isArray(done) || !done.every(arg => typeof arg === "string" && arg && !arg.includes("\0"))) throw new Error("invalid legacy offer")
  const [node, script, kind, verb, ...args] = done
  if ((node !== "node" && (!path.isAbsolute(node) || path.basename(node) !== "node")) ||
      !callbackCopy(dir, script) || kind !== "schedule" || verb !== "ack") throw new Error("invalid legacy callback")
  if (args.at(-1) === "--json") args.pop()
  const config = args[0] === "--config" ? args.splice(0, 2)[1] : path.join(dir, "schedules.json")
  const state = args[4] === "--state" ? args.splice(4, 2)[1] : path.join(dir, "schedules-state.json")
  if (![config, state].every(file => file && path.isAbsolute(file) && path.normalize(file) === file) ||
      args.length !== 4 || args[0] !== "--name" || args[1] !== name || args[2] !== "--wake" || args[3] !== manifest.id) throw new Error("unknown legacy scope")
  return { config, state }
}

function readLegacyRetirement(dir, slot, abandoned) {
  const { pin, scheduleRetirement } = slot
  const { phase, offerId, reason, proof, evidence, at, nextAt, retired } = scheduleRetirement
  const fields = ["occurrence", "runner", "name", "offerId", "generation", "manifest", "session", "host", "delivery", "message", "digest", "done", "firstAt", "phase", "attempts", "wakeId", "dispatched", "lastError"]
  if (!only(slot, ["version", "occurrence", "owner", "pin", "claimed", "held", "scheduleRetirement"]) ||
      !only(scheduleRetirement, ["phase", "offerId", "reason", "proof", "evidence", "at", "nextAt", "retired"]) ||
      slot.version !== 2 || slot.claimed !== true || slot.held.length || phase !== "retired" || reason !== "missing-legacy-proof" ||
      !UUID4.test(offerId) || offerId !== pin.offerId || !/^[0-9a-f]{64}$/u.test(proof) || !exactTime(at) || !exactTime(nextAt) ||
      nextAt <= at || at < pin.manifest.seenAt || !Array.isArray(retired) || !retired.length ||
      evidence !== digest(JSON.stringify([phase, offerId, reason, proof, at, nextAt, pin, retired])) ||
      !only(pin, [...fields, "landedAt", "lastTriedAt"]) || !validOffer(pin, slot, slot.occurrence) || !pin.host || pin.generation !== 1 ||
      pin.phase !== "landed" || !Number.isSafeInteger(pin.attempts) || pin.attempts <= 0 ||
      ![pin.firstAt, pin.landedAt, pin.lastTriedAt].every(exactTime) || pin.firstAt > pin.landedAt || pin.landedAt > pin.lastTriedAt ||
      (pin.dispatched !== undefined && pin.dispatched !== true) || !legacyHolds.has(pin.lastError)) throw new Error("unknown legacy retirement")
  legacyCallback(dir, pin)
  const ids = new Set([offerId]), scripts = new Set([pin.done[1]])
  for (const [index, copy] of retired.entries()) {
    if (!only(copy, [...fields, "blocked"]) || !validOffer(copy, slot, slot.occurrence) || !UUID4.test(copy.offerId) || ids.has(copy.offerId) ||
        copy.generation !== index + 2 || copy.blocked !== true || copy.phase !== "pending" || copy.attempts !== 0 ||
        !exactTime(copy.firstAt) || copy.firstAt < pin.firstAt || (copy.dispatched !== undefined && copy.dispatched !== false) ||
        copy.lastError !== blockedLegacyCopy ||
        copy.name !== pin.name || copy.session !== pin.session || copy.host !== pin.host || copy.delivery !== pin.delivery ||
        JSON.stringify(copy.manifest) !== JSON.stringify(pin.manifest) || copy.done?.length !== pin.done.length ||
        scripts.has(copy.done[1]) || !callbackCopy(dir, copy.done[1]) || copy.done.some((arg, i) => i !== 1 && arg !== pin.done[i])) throw new Error("invalid legacy copy")
    ids.add(copy.offerId)
    scripts.add(copy.done[1])
  }
  for (const offer of [pin, ...retired]) abandoned.add(callbackKey(offer.manifest, offer.done))
}

// For verified schedules, the original receipt UUID alone never establishes which copies Shepherd has seen.
function readRetirements(dir, slot, settled) {
  const { pin, scheduleSettlement: { id, retired } } = slot
  if (!Array.isArray(retired) || !UUID4.test(id) || !acknowledged(slot, pin) || slot.claimed !== true || !UUID4.test(pin.offerId) ||
      !Number.isSafeInteger(pin.attempts) || pin.attempts <= 0 || !pin.host || pin.session !== pin.manifest.session || pin.name !== pin.manifest.name ||
      slot.conflict !== undefined || slot.declined || slot.retired || slot.releasedSession || slot.highest !== undefined ||
      pin.manifest.receipt !== SCHEDULE_RECEIPT || pin.manifest.id !== id || !pin.done) throw new Error("unconfirmed schedule")
  const [node, script, kind, verb, ...args] = pin.done
  if (args.at(-1) === "--json") args.pop()
  if (args[0] === "--config" && args[1] && !args[1].startsWith("-")) args.splice(0, 2)
  if (args[4] === "--state" && args.length === 6 && !args[5].startsWith("-")) args.splice(4)
  if (pin.done.some(arg => !arg || arg.includes("\0")) || (node !== "node" && (!path.isAbsolute(node) || path.basename(node) !== "node")) ||
      kind !== "schedule" || verb !== "ack" || !path.isAbsolute(script) || path.normalize(script) !== script ||
      !script.endsWith(path.join(path.sep, "plugins", "desk", "mcp", "scripts", "drains.js")) || (retired.length && !callbackCopy(dir, script)) ||
      args.length !== 4 || args[0] !== "--name" || args[1] !== pin.manifest.name || args[2] !== "--wake" || args[3] !== id) throw new Error("unknown schedule")
  // The reporting poll may have printed a later release's command. It must be among the verified copies.
  if (![pin, ...retired].some(offer => commandKey(offer.done) === slot.scheduleReport)) throw new Error("unknown report")
  settled.add(callbackKey(pin.manifest, pin.done))
  const seen = new Set([pin.offerId, ...slot.held.map(offer => offer.offerId)])
  for (const copy of retired) {
    if (!validOffer(copy, slot, slot.occurrence) || !UUID4.test(copy.offerId) || seen.has(copy.offerId) || copy.blocked !== true || copy.phase !== "pending" ||
        copy.name !== pin.name || copy.attempts !== 0 || dispatchEvidence(copy.lastError) || (copy.dispatched !== undefined && copy.dispatched !== false) ||
        ["lastTriedAt", "landedAt", "ackedAt", "journal", "rejected", "claimed", "sendOwner", "reporting"].some(key => Object.hasOwn(copy, key)) ||
        copy.session !== pin.session || copy.host !== pin.host || copy.delivery !== pin.delivery || JSON.stringify(copy.manifest) !== JSON.stringify(pin.manifest) ||
        copy.done?.length !== pin.done.length || copy.done[1] === script || !callbackCopy(dir, copy.done[1]) ||
        copy.done.some((arg, index) => index !== 1 && arg !== pin.done[index])) throw new Error("invalid retirement")
    seen.add(copy.offerId)
    settled.add(callbackKey(copy.manifest, copy.done))
  }
}

// Shepherd keeps a pin and any replacements separately. Landing is not an acknowledgement. Older records were bare pins.
function callbackEvidence(dir, home) {
  const records = path.join(home, "Library", "Caches", "shepherd", "remote-wakes")
  const held = new Set(), settled = new Set(), abandoned = new Set()
  const stat = lstatSync(records, { throwIfNoEntry: false })
  if (!stat) return { held, settled, abandoned }
  if (!stat.isDirectory()) throw new Error("unknown history")
  for (const entry of readdirSync(records, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) throw new Error("unfinished record")
    const record = JSON.parse(readFileSync(path.join(records, entry.name), "utf8"))
    const slot = record.version === 2 ? record.scheduleGuard ?? record : { owner: record.runner, pin: record, held: [] }
    if (typeof record.occurrence !== "string" || !record.occurrence || typeof slot.owner !== "string" || !slot.owner ||
        entry.name !== `${digest(record.occurrence).slice(0, 32)}.json` || !Array.isArray(slot.held) || slot.reporting ||
        (slot.highest !== undefined && !Number.isSafeInteger(slot.highest)) || (record.version !== undefined && record.version !== 2)) throw new Error("unknown offer")
    if (record.scheduleGuard !== undefined || slot.scheduleRetirement !== undefined) {
      if (slot !== record.scheduleGuard || slot.occurrence !== record.occurrence || Object.keys(record).length !== 3) throw new Error("invalid legacy guard")
      readLegacyRetirement(dir, slot, abandoned)
      continue
    }
    for (const offer of [...slot.held, ...(slot.pin === null ? [] : [slot.pin])]) {
      if (!validOffer(offer, slot, record.occurrence)) throw new Error("bad pin")
      if (offer.done === undefined && offer.offerId) continue
      if (!offer.done) throw new Error("unknown legacy callback")
      if (acknowledged(slot, offer)) {
        if (offer.manifest.receipt !== SCHEDULE_RECEIPT) {
          settled.add(callbackKey(offer.manifest, offer.done))
          continue
        }
        if (slot.scheduleSettlement !== undefined) continue // Verify the complete schedule receipt below.
      }
      for (const arg of offer.done) {
        for (const match of arg.matchAll(/(?:^|[\\/])releases[\\/]([0-9a-f]{40})(?:[\\/]|$)/giu)) held.add(match[1].toLowerCase())
      }
    }
    if (slot.scheduleSettlement !== undefined) readRetirements(dir, slot, settled)
  }
  return { held, settled, abandoned }
}

/** A publisher that entered earlier is visible in runners; a later one sees the pruning marker and uses last-fetch. */
function pruneCopies(dir, current, runner, home, complain, now, settledIssue) {
  const marker = path.join(dir, "runners", `${runner}.pruning`)
  writeFileSync(marker, "")
  try {
    pruneIdle(dir, current, runner, home, complain, now, settledIssue)
  } finally {
    rmSync(marker, { force: true })
  }
}

function pruneIdle(dir, current, runner, home, complain, now, settledIssue) {
  let busy = false
  for (const name of readdirSync(path.join(dir, "runners"))) {
    if (name === runner || name === `${runner}.pruning`) continue
    const found = RUNNER.exec(name)
    if (!found) {
      busy = true
      continue
    }
    const pid = Number(found[1])
    if (alive(pid)) busy = true
    else rmSync(path.join(dir, "runners", name), { force: true })
  }
  if (busy || currentCopy(dir)?.release !== current) return
  // Snapshot every local hold first. Shepherd records its pin before calling the producer, whose reply can
  // remove that hold. Reading the journal first could miss both sides of the handoff on a later copy.
  const candidates = [], unknown = [], waiting = [], unconfirmed = []
  for (const name of readdirSync(path.join(dir, "releases"))) {
    const cloning = STAGING.exec(name)
    const root = path.join(dir, "releases", name)
    if (cloning) {
      if (!alive(Number(cloning[1]))) rmSync(root, { recursive: true, force: true })
    } else if (COMMIT.test(name) && name !== current) {
      const history = path.join(root, CALLBACKS)
      if (lstatSync(history, { throwIfNoEntry: false })?.isDirectory()) candidates.push({ name, root, pending: readdirSync(history) })
      else unknown.push(name.slice(0, 8))
    }
  }
  if (candidates.length) {
    let evidence
    try { evidence = callbackEvidence(dir, home) } catch {
      complain("prune-held", "kept older releases because Shepherd's callback records are incomplete or unreadable; check shepherd wakes status")
      return
    }
    for (const { name, root, pending } of candidates) {
      if (evidence.held.has(name)) waiting.push(name.slice(0, 8))
      else if (pending.filter(key => {
        const hold = HOLD.exec(key)
        return !hold || (!evidence.settled.has(hold[1]) && !(hold[2] === "wake" && evidence.abandoned.has(hold[1])) &&
          !settledElsewhere(path.join(root, CALLBACKS, key), now, settledIssue))
      }).length) unconfirmed.push(name.slice(0, 8))
      else rmSync(root, { recursive: true, force: true })
    }
  }
  const legacy = path.join(dir, "desk-release")
  if (lstatSync(legacy, { throwIfNoEntry: false }) && readdirSync(legacy).length) {
    unknown.push("desk-release")
  } else {
    for (const name of ["desk-release", "fetch.lock"]) rmSync(path.join(dir, name), { recursive: true, force: true })
  }
  for (const [copies, reason] of [[unknown, "missing callback history"], [waiting, "open wake callback; check shepherd wakes status"], [unconfirmed, "no matching local or remote callback receipt; check the producer's status"]]) {
    if (copies.length) complain("prune-held", `kept ${copies[0]}${copies.length > 1 ? ` and ${copies.length - 1} more` : ""}: ${reason}`)
  }
}

/** The current copy when it was looked up in the last minute, else the release branch's head, else the current copy with the reason. */
function latestCopy({ dir, url, git, now, runner, home, complain, settledIssue, issuePoll }) {
  for (const name of readdirSync(path.join(dir, "runners"))) {
    const peer = RUNNER.exec(name)
    if (peer?.[2] && alive(Number(peer[1]))) return currentCopy(dir)
  }
  const current = currentCopy(dir)
  // A second issue poll can always be inside the first's cache window. Its state still needs a turn.
  const cached = current && Math.abs(now() - current.checkedAt) < FRESH_MS
  let copy = current
  if (!cached) {
    try { copy = publishRelease({ dir, url, git }) } catch (error) {
      if (current) return { ...current, fetchError: error }
      throw error
    }
  }
  if (cached ? issuePoll : copy.stamped) {
    try { pruneCopies(dir, copy.release, runner, home, complain, now(), settledIssue) } catch {
      complain("prune-held", "could not finish checking or removing older releases; check permissions on the drains folder")
    }
  }
  return copy
}

/** Resolves the script, shows this runner until the child exits so its copy is kept, and passes its commit as DESK_DRAINS_RELEASE. */
export function launch({ argv, env = process.env, home = homedir(), spawn = spawnSync, git = runGit, stderr = process.stderr, stdout = process.stdout, execPath = process.execPath, now = () => new Date() }) {
  const dir = stateDir(env, home)
  const runner = `${process.pid}-${randomUUID()}`
  const shown = path.join(dir, "runners", runner)
  mkdirSync(path.dirname(shown), { recursive: true })
  writeFileSync(shown, "")
  try {
    return runRelease({ argv, env, home, spawn, git, stderr, stdout, execPath, now, dir, runner })
  } finally {
    rmSync(shown, { force: true })
  }
}

// Check the selected package, including cache and saved-path fallbacks, before giving it any state. An old
// schedule poll can discard a UUID offer even when it never gets as far as refreshing run.mjs.
function compatibleGuest(script, group, action, complain, pickup) {
  const writesSchedule = group === "schedule" && ["poll", "ack", "confirm", "retire"].includes(action)
  const installs = ["poll", "status", "progress"].includes(group) ||
    (["schedule", "stalled", "hooks", "relays"].includes(group) && ["poll", "status"].includes(action)) ||
    (group === "keepers" && ["check", "identity", "poll"].includes(action)) || (group === "lanes" && action === "plan")
  if (!writesSchedule && !installs && !pickup) return true
  try {
    const scripts = path.dirname(realpathSync(script))
    const launcher = lstatSync(path.join(scripts, "drains-launcher.mjs"), { throwIfNoEntry: false })
    if (!launcher && !writesSchedule && !pickup) return true // No installer could overwrite run.mjs.
    const pkg = JSON.parse(readFileSync(path.resolve(scripts, "../package.json"), "utf8"))
    if (launcher?.isFile() && pkg.name === "@ourostack/desk-mcp" && pkg.scheduleReceiptProtocol === SCHEDULE_RECEIPT &&
        ((!pickup && !installs) || pkg.pickupReceiptProtocol === PICKUP_RECEIPT)) return true
  } catch { /* Unknown compatibility is a hold. */ }
  if (pickup) complain("pickup-held", `cannot verify ${PICKUP_RECEIPT} support; retry with the updated Desk release`)
  else if (writesSchedule) complain("schedule-held", `cannot verify ${SCHEDULE_RECEIPT} support; schedule state was left alone. Retry with the updated Desk release`)
  else complain("launcher-downgrade", "this copy may install an older launcher; retry with the updated Desk release")
  return false
}

function runRelease({ argv, env, home, spawn, git, stderr, stdout, execPath, now, dir, runner }) {
  // AX accepts leading boolean globals. A help topic or flag value named "poll" is not a poll.
  let lead = 0
  while (/^--(?:json|help)(?:=|$)/u.test(argv[lead])) lead++
  const group = argv[lead], action = argv[lead + 1]
  // The runner's two minutes include release lookup. Keep at least half for polling and returning the wakes.
  const started = Date.now()
  const timed = group === "poll" || (group === "relays" && action === "poll")
  const lookup = timed ? (args, timeout) => git(args, Math.min(timeout, Math.max(1, started + 60_000 - Date.now()))) : git
  const cache = env.AGENCY_PLUGIN_CACHE ?? path.join(home, ".local", "agency", "plugins", "cache")
  const lastGood = path.join(dir, "last-good-script")
  const complain = (code, text) => {
    const line = `${now().toISOString()} ${code}: ${text}`
    stderr.write(`${line}\n`)
    try { appendFileSync(path.join(dir, "resolve.log"), `${line}\n`) } catch {
      stderr.write("log-unavailable: could not write resolve.log; check the drains folder permissions\n")
    }
  }
  let copy = null
  let fetchError = null
  const issueHome = env.SHEPHERD_HOME && env.SHEPHERD_HOME !== home ? null : home
  try {
    const settledIssue = issueSettlements(dir, issueHome, group === "poll" ? argv : [], now())
    copy = latestCopy({ dir, url: env.DESK_DRAINS_RELEASE_URL ?? RELEASE_URL, git: lookup, now, runner, home, complain, settledIssue, issuePoll: group === "poll" })
    fetchError = copy?.fetchError
  } catch (error) {
    fetchError = error
  }
  let release = copy?.release
  let script
  if (copy && existsSync(copy.script)) {
    script = copy.script
    if (fetchError) complain("fetch-failed", `could not fetch the released Desk (${fetchError.message}); using the copy from ${release.slice(0, 8)}`)
  } else {
    release = null
    const cloneFailed = fetchError instanceof CloneFailure
    let cacheError
    try {
      script = released(cache)
      if (!existsSync(lastGood) || readFileSync(lastGood, "utf8").trim() !== script) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(lastGood, `${script}\n`)
      }
    } catch (error) {
      cacheError = error
      script = existsSync(lastGood) ? readFileSync(lastGood, "utf8").trim() : null
    }
    if (cacheError) {
      const available = script && existsSync(script)
      const reason = cloneFailed ? "Agency cache unavailable" : cacheError.message
      const fallback = cloneFailed ? "using the last good script" : `using the last good path ${script}`
      complain("release-unresolved", `could not resolve the released Desk (${fetchError ? `${fetchError.message}; ` : ""}${reason}); ${available ? fallback : "no last good path"}`)
      if (!available) return 1
    } else if (cloneFailed) {
      complain("fetch-failed", `could not fetch the released Desk (${fetchError.message}); using the Agency cache`)
    }
  }
  const pickup = (group === "poll" && argv.some(arg => /^--pickup-receipts(?:=|$)/u.test(arg))) ||
    (group === "ack" && argv.some((arg, index) => arg.startsWith("--wake=pickup-") || (argv[index - 1] === "--wake" && arg.startsWith("pickup-"))))
  if (!compatibleGuest(script, group, action, complain, pickup)) return 1
  const poll = group === "poll" || (action === "poll" && ["schedule", "stalled", "keepers", "relays", "hooks"].includes(group))
  // Shepherd limits decoded UTF-16 units; each can take three UTF-8 bytes in spawnSync's buffer.
  const schedulePoll = poll && group === "schedule"
  const childEnv = { ...process.env, ...(release ? { DESK_DRAINS_RELEASE: release } : {}) }
  if (timed) childEnv.DESK_DRAINS_POLL_STARTED_AT = String(started)
  if (group === "poll") childEnv.DESK_DRAINS_RUNNER = runner
  if (schedulePoll) childEnv.DESK_SCHEDULE_RUNNER = runner
  const result = spawn(execPath, [script, ...argv], { stdio: poll ? ["inherit", "pipe", "inherit"] : "inherit", maxBuffer: 3 * POLL_LIMIT, windowsHide: true, env: childEnv })
  if (poll) {
    const withheld = (status = 1) => {
      const shown = path.join(dir, "runners", runner)
      if ((schedulePoll || group === "poll") && lstatSync(shown).size) renameSync(shown, withheldFile(dir, runner, schedulePoll ? "schedule" : "issue"))
      return status
    }
    const output = String(result.stdout ?? "")
    if (result.error || result.signal || result.status === null || output.length > POLL_LIMIT) {
      complain("poll-output", "the poll failed or exceeded the output limit; no wakes were printed")
      return withheld()
    }
    if (!output && result.status !== 0) return withheld(result.status) // The CLI already printed the error on stderr.
    let parsed
    try { parsed = JSON.parse(output) } catch {
      const help = argv.includes("--help") || argv.includes("-h")
      if (!help || !output.trim() || /^\s*[\[{]/u.test(output)) {
        complain("poll-output", "the poll did not return complete JSON; no wakes were printed. Check the poll and retry")
        return withheld()
      }
    }
    try { if (release) protectOutput(dir, parsed, issueHome, now()) } catch {
      complain("callback-unrecorded", "could not protect this release for wake callbacks; check the drains release folder and retry the poll")
      return withheld()
    }
    if (output) stdout.write(result.stdout)
  }
  return result.status ?? 1
}

/* istanbul ignore next -- the entry line: tests call launch() directly and run the installed copy as a program. */
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = launch({ argv: process.argv.slice(2) })
