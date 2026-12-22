// Runs the released Desk's `drains.js` with the arguments given. `drains.js` installs a copy of this file at
// `<state>/ouroboros-skills/desk/drains/run.mjs`, the one stable path a wake runner needs, so nothing depends on a Desk checkout or
// on Agency. Each start asks GitHub for the head of ourostack/desk's `release` branch (one cheap `git ls-remote`) and, when it moved,
// clones it into a folder of its own and moves that into place whole as `releases/<commit>/`. A copy never changes once it is there, so
// runners that start together each find or make the same one and none waits for another. If GitHub cannot be reached the last published copy runs;
// with no copy yet, the newest `plugins/desk@release` entry in
// Agency's plugin cache (`~/.local/agency/plugins/cache/cache_index.json`) or the last path that worked runs. One line is logged
// to stderr and to resolve.log for a failed clone, a fallback to a previous copy or a cache resolution failure. Its code is
// `fetch-failed` or `release-unresolved`; with nothing to run it then exits 1.
// This file must stay standalone: the installed copy has no neighbours to import.
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const RELEASE_URL = "https://github.com/ourostack/desk.git"
const PROBE_MS = 20_000
const FETCH_MS = 180_000
const RELEASE = /:github:ourostack\/desk:plugins\/desk@release$/u
const COMMIT = /^[0-9a-f]{40}$/u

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
    return error.code === "EPERM"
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

/** Removes copies nothing runs from. `last-fetch` already names `current`, so a runner still using another copy showed itself in `runners/` before this looks. */
function pruneCopies(dir, current, runner) {
  let busy = false
  for (const name of readdirSync(path.join(dir, "runners"))) {
    if (name === runner) continue
    if (!/^[1-9][0-9]*-[0-9a-f-]{36}$/u.test(name)) {
      busy = true
      continue
    }
    const pid = Number(name.split("-")[0])
    if (alive(pid)) busy = true
    else rmSync(path.join(dir, "runners", name), { force: true })
  }
  if (busy) return
  for (const name of readdirSync(path.join(dir, "releases"))) {
    const cloning = STAGING.exec(name)
    if (cloning ? !alive(Number(cloning[1])) : COMMIT.test(name) && name !== current) rmSync(path.join(dir, "releases", name), { recursive: true, force: true })
  }
  // What an earlier Desk kept here: its shared clone and the lock around it.
  for (const name of ["desk-release", "fetch.lock"]) rmSync(path.join(dir, name), { recursive: true, force: true })
}

/** The current copy when it was looked up in the last minute, else the release branch's head, else the current copy with the reason. */
function latestCopy({ dir, url, git, now, runner }) {
  const current = currentCopy(dir)
  if (current) {
    // Windows can stamp a file a moment ahead of the clock.
    if (Math.abs(now() - current.checkedAt) < FRESH_MS) return current
  }
  try {
    const copy = publishRelease({ dir, url, git })
    if (copy.stamped) pruneCopies(dir, copy.release, runner)
    return copy
  } catch (error) {
    if (current) return { ...current, fetchError: error }
    throw error
  }
}

/** Resolves the script, shows this runner until the child exits so its copy is kept, and passes its commit as DESK_DRAINS_RELEASE. */
export function launch({ argv, env = process.env, home = homedir(), spawn = spawnSync, git = runGit, stderr = process.stderr, execPath = process.execPath, now = () => new Date() }) {
  const dir = stateDir(env, home)
  const runner = `${process.pid}-${randomUUID()}`
  const shown = path.join(dir, "runners", runner)
  mkdirSync(path.dirname(shown), { recursive: true })
  writeFileSync(shown, "")
  try {
    return runRelease({ argv, env, home, spawn, git, stderr, execPath, now, dir, runner })
  } finally {
    rmSync(shown, { force: true })
  }
}

function runRelease({ argv, env, home, spawn, git, stderr, execPath, now, dir, runner }) {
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
    copy = latestCopy({ dir, url: env.DESK_DRAINS_RELEASE_URL ?? RELEASE_URL, git, now, runner })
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
  return spawn(execPath, [script, ...argv], { stdio: "inherit", windowsHide: true, env: { ...process.env, ...(release ? { DESK_DRAINS_RELEASE: release } : {}) } }).status ?? 1
}

/* istanbul ignore next -- the entry line: tests call launch() directly and run the installed copy as a program. */
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = launch({ argv: process.argv.slice(2) })
