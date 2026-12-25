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
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const RELEASE_URL = "https://github.com/ourostack/desk.git"
const PROBE_MS = 20_000
const FETCH_MS = 180_000
const RELEASE = /:github:ourostack\/desk:plugins\/desk@release$/u
const COMMIT = /^[0-9a-f]{40}$/u
const CALLBACKS = ".drains-callbacks"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const RUNNER = /^([1-9][0-9]*)-[0-9a-f-]{36}(\.pruning)?$/u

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

/**
 * Runs git. Some gits (the GitHub Copilot app's cached one) find their helpers only through GIT_EXEC_PATH, which the app sets and a
 * background caller may lack; others fail when an inherited GIT_EXEC_PATH names a git that is gone. Either way `git ls-remote` fails on
 * every run with "'remote-https' is not a git command", so that one failure is retried with each helper directory found next to a git on
 * PATH, then with the variable removed. A git that works as it is runs once.
 */
export const makeGit = (spawn = spawnSync, env = process.env, exists = existsSync) => (args, timeout) => {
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

function callbackCopy(dir, script) {
  const release = path.relative(path.join(dir, "releases"), script).split(path.sep)[0]
  const copy = COMMIT.test(release) && snapshot(dir, release)
  return copy && copy.script === script ? copy : null
}

// Only the schedule receipt binds the same offer across a release change. All other arguments and the original
// manifest still have to agree. A legacy command is always pinned byte for byte.
function callbackKey(dir, manifest, done) {
  const [node, script, kind, verb, ...args] = done
  const wake = args.indexOf("--wake")
  if (manifest.receipt === "desk-schedule-v1" && UUID.test(manifest.id) &&
      kind === "schedule" && verb === "ack" && wake >= 0 && args[wake + 1] === manifest.id && args.lastIndexOf("--wake") === wake && callbackCopy(dir, script)) {
    done = [node, null, kind, verb, ...args]
  }
  return createHash("sha256").update(JSON.stringify([manifest, done])).digest("hex")
}

// The runner can exit before Shepherd records its offer. Save only an opaque key, never the arguments or message.
function protectOutput(dir, output) {
  let result
  try { result = JSON.parse(output) } catch { return } // Help and other non-JSON output cannot offer a wake.
  for (const { done, ...manifest } of result?.wakes ?? []) {
    if (!done) continue
    const copy = callbackCopy(dir, done[1])
    if (!copy || !existsSync(copy.script)) throw new Error("unknown callback")
    const history = path.join(copy.root, CALLBACKS)
    const stat = lstatSync(history, { throwIfNoEntry: false })
    if (!stat) continue // An untracked historical copy is never pruned.
    if (!stat.isDirectory()) throw new Error("unknown history")
    writeFileSync(path.join(history, callbackKey(dir, manifest, done)), "", { flag: "a" })
  }
}

// Shepherd keeps a pin and any replacements separately. Landing is not an acknowledgement. Older records were bare pins.
function callbackEvidence(dir, home) {
  const records = path.join(home, "Library", "Caches", "shepherd", "remote-wakes")
  const held = new Set(), settled = new Set()
  const stat = lstatSync(records, { throwIfNoEntry: false })
  if (!stat) return { held, settled }
  if (!stat.isDirectory()) throw new Error("unknown history")
  for (const entry of readdirSync(records, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) throw new Error("unfinished record")
    const record = JSON.parse(readFileSync(path.join(records, entry.name), "utf8"))
    const slot = record.version === 2 ? record : { owner: record.runner, pin: record, held: [] }
    if (typeof record.occurrence !== "string" || !record.occurrence || typeof slot.owner !== "string" || !slot.owner ||
        !Array.isArray(slot.held) || slot.reporting || (record.version !== undefined && record.version !== 2)) throw new Error("unknown offer")
    for (const offer of [...slot.held, ...(slot.pin === null ? [] : [slot.pin])]) {
      if (offer.occurrence !== record.occurrence || offer.runner !== slot.owner || !["pending", "landed", "acked"].includes(offer.phase)) throw new Error("bad pin")
      const acked = offer === slot.pin && offer.phase === "acked" && !offer.blocked && !offer.rejected && !offer.lastError &&
        typeof offer.ackedAt === "string" && typeof offer.landedAt === "string" && Date.parse(offer.ackedAt) >= Date.parse(offer.landedAt)
      if (acked && offer.done === undefined) continue
      if (!Array.isArray(offer.done) || !offer.done.length || !offer.done.every(arg => typeof arg === "string")) throw new Error("unknown callback")
      if (acked) {
        if (offer.manifest?.occurrence === record.occurrence) settled.add(callbackKey(dir, offer.manifest, offer.done))
        continue
      }
      for (const arg of offer.done) {
        for (const match of arg.matchAll(/(?:^|[\\/])releases[\\/]([0-9a-f]{40})(?:[\\/]|$)/giu)) held.add(match[1].toLowerCase())
      }
    }
  }
  return { held, settled }
}

/** A publisher that entered earlier is visible in runners; a later one sees the pruning marker and uses last-fetch. */
function pruneCopies(dir, current, runner, home, complain) {
  const marker = path.join(dir, "runners", `${runner}.pruning`)
  writeFileSync(marker, "")
  try {
    pruneIdle(dir, current, runner, home, complain)
  } finally {
    rmSync(marker, { force: true })
  }
}

function pruneIdle(dir, current, runner, home, complain) {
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
  let evidence
  const unknown = [], waiting = []
  for (const name of readdirSync(path.join(dir, "releases"))) {
    const cloning = STAGING.exec(name)
    const root = path.join(dir, "releases", name)
    if (cloning) {
      if (!alive(Number(cloning[1]))) rmSync(root, { recursive: true, force: true })
    } else if (COMMIT.test(name) && name !== current) {
      try { evidence ??= callbackEvidence(dir, home) } catch {
        complain("prune-held", "kept older releases because Shepherd's callback records are incomplete or unreadable; check shepherd wakes status")
        return
      }
      const history = path.join(root, CALLBACKS)
      let pending
      if (lstatSync(history, { throwIfNoEntry: false })?.isDirectory()) pending = readdirSync(history)
      if (!pending) unknown.push(name.slice(0, 8))
      else if (evidence.held.has(name) || pending.some(key => !evidence.settled.has(key))) waiting.push(name.slice(0, 8))
      else rmSync(root, { recursive: true, force: true })
    }
  }
  const legacy = path.join(dir, "desk-release")
  if (lstatSync(legacy, { throwIfNoEntry: false }) && readdirSync(legacy).length) {
    unknown.push("desk-release")
  } else {
    for (const name of ["desk-release", "fetch.lock"]) rmSync(path.join(dir, name), { recursive: true, force: true })
  }
  for (const [copies, reason] of [[unknown, "missing callback history"], [waiting, "no confirmed wake callback receipt"]]) {
    if (copies.length) complain("prune-held", `kept ${copies[0]}${copies.length > 1 ? ` and ${copies.length - 1} more` : ""}: ${reason}; check shepherd wakes status`)
  }
}

/** The current copy when it was looked up in the last minute, else the release branch's head, else the current copy with the reason. */
function latestCopy({ dir, url, git, now, runner, home, complain }) {
  for (const name of readdirSync(path.join(dir, "runners"))) {
    const peer = RUNNER.exec(name)
    if (peer?.[2] && alive(Number(peer[1]))) return currentCopy(dir)
  }
  const current = currentCopy(dir)
  if (current) {
    // Windows can stamp a file a moment ahead of the clock.
    if (Math.abs(now() - current.checkedAt) < FRESH_MS) return current
  }
  let copy
  try { copy = publishRelease({ dir, url, git }) } catch (error) {
    if (current) return { ...current, fetchError: error }
    throw error
  }
  if (copy.stamped) {
    try { pruneCopies(dir, copy.release, runner, home, complain) } catch {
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

function runRelease({ argv, env, home, spawn, git, stderr, stdout, execPath, now, dir, runner }) {
  const cache = env.AGENCY_PLUGIN_CACHE ?? path.join(home, ".local", "agency", "plugins", "cache")
  const lastGood = path.join(dir, "last-good-script")
  const complain = (code, text) => {
    const line = `${now().toISOString()} ${code}: ${text}`
    stderr.write(`${line}\n`)
    mkdirSync(dir, { recursive: true })
    appendFileSync(path.join(dir, "resolve.log"), `${line}\n`)
  }
  let copy = null
  let fetchError = null
  try {
    copy = latestCopy({ dir, url: env.DESK_DRAINS_RELEASE_URL ?? RELEASE_URL, git, now, runner, home, complain })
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
  const poll = release && argv.includes("poll")
  const result = spawn(execPath, [script, ...argv], { stdio: poll ? ["inherit", "pipe", "inherit"] : "inherit", maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: { ...process.env, ...(release ? { DESK_DRAINS_RELEASE: release } : {}) } })
  if (poll && result.stdout) {
    try { protectOutput(dir, result.stdout) } catch {
      complain("callback-unrecorded", "could not protect this release for wake callbacks; check the drains release folder and retry the poll")
      return 1
    }
    stdout.write(result.stdout)
  }
  return result.status ?? 1
}

/* istanbul ignore next -- the entry line: tests call launch() directly and run the installed copy as a program. */
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = launch({ argv: process.argv.slice(2) })
