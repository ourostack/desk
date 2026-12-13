// Progress from outcomes. A card's progress is what shipped and was checked: a merged pull request (in a release when one is named)
// or an acceptance check that passed on a named version. Messages, commits, turns and "busy" never add to it, because an agent can
// produce those without finishing anything. See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"

const PR_URL = /^https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)$/u
const SESSION_ID = /^(?!\.+$)[\w.-]{1,128}$/u
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
const HOSTS = new Set(["copilot", "claude", "headless"])

/** Where the turn-end gate records endings (the same place its hook writes them). */
export function endingsDir(env = process.env) {
  const home = env.HOME || os.homedir()
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state")
  return path.join(base, "ouroboros-skills", "desk", "turn-ends")
}

const unreadable = (target, error) => new AxError({ code: "turn-end-ledger-unreadable", exit: 1, thing: "turn-end ledger", problem: `${target} cannot be read (${error.code}), so no ending was counted`, fix: "Repair that path (a file where a folder belongs, or permissions) or point XDG_STATE_HOME at the right state folder, then run the command again" })
const untrusted = (target, reason) => new AxError({ code: "turn-end-ledger-untrusted", exit: 1, thing: "turn-end ledger", problem: `${target} is untrusted (${reason}), so no ending was counted`, fix: "Replace any symlink with a real folder and regular files owned by your user, set mode 700 on the folder and 600 on its files, then run the command again" })

// Some platforms (Windows) report a path through a file as ENOENT; look at the path read-only to tell that from a ledger never created.
function blockingError(at) {
  let info
  try { info = statSync(at) } catch (error) {
    if (error.code !== "ENOENT") return error
    const parent = path.dirname(at)
    return parent === at ? null : blockingError(parent)
  }
  return info.isDirectory() ? null : { code: "ENOTDIR" }
}

function checkPosixTrust(target, stat, { platform, uid }) {
  if (platform === "win32") return
  const expectedUid = uid ?? process.getuid()
  if (stat.uid !== expectedUid) throw untrusted(target, `owned by uid ${stat.uid}, not ${expectedUid}`)
  if ((stat.mode & 0o022) !== 0) throw untrusted(target, `writable by group or others (mode ${(stat.mode & 0o777).toString(8)})`)
}

const nonEmpty = (value) => typeof value === "string" && value.trim().length > 0
const validIso = (value) => typeof value === "string" && ISO_TIME.test(value) && Number.isFinite(Date.parse(value))

function validEnding(ending) {
  if (!ending || typeof ending !== "object" || Array.isArray(ending)) return false
  if (ending.kind === "done") return nonEmpty(ending.shipped) && (ending.fixes === undefined || nonEmpty(ending.fixes))
  if (ending.kind === "waiting") return nonEmpty(ending.on) && nonEmpty(ending.wake) && validIso(ending.expires) && nonEmpty(ending.blocks)
  if (ending.kind === "blocked") return nonEmpty(ending.on) && nonEmpty(ending.resume)
  if (ending.kind === "no_ready_work") return nonEmpty(ending.checked)
  if (ending.kind === "unverified") return nonEmpty(ending.why)
  return false
}

function validRecord(entry, session) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
  return entry.session === session
    && HOSTS.has(entry.host)
    && validIso(entry.at)
    && nonEmpty(entry.card)
    && (entry.card_status === undefined || entry.card_status === null || typeof entry.card_status === "string")
    && validEnding(entry.ending)
}

/**
 * Reads every valid ending the turn-end gate recorded, oldest first. Damaged, malformed, or session-mismatched lines are skipped, never counted.
 * A ledger folder that was never created is an empty ledger; symlinks, non-regular files, wrong owners, group/world-writable modes on POSIX,
 * and other read failures throw, so untrusted or broken ledger state never reads as valid endings or as "no endings".
 */
export function readEndings(dir, { platform = process.platform, uid } = {}) {
  const trust = { platform, uid }
  let dirStat
  try { dirStat = lstatSync(dir) } catch (error) {
    if (error.code !== "ENOENT") throw unreadable(dir, error)
    const blocked = blockingError(dir)
    if (blocked) throw unreadable(dir, blocked)
    return []
  }
  if (dirStat.isSymbolicLink()) throw untrusted(dir, "symbolic link")
  if (!dirStat.isDirectory()) throw unreadable(dir, { code: "ENOTDIR" })
  checkPosixTrust(dir, dirStat, trust)
  let files
  try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort() } catch (error) {
    if (error.code === "ENOENT") return []
    throw unreadable(dir, error)
  }
  const entries = []
  for (const file of files) {
    const filePath = path.join(dir, file)
    let fileStat
    try { fileStat = lstatSync(filePath) } catch (error) { throw unreadable(filePath, error) }
    if (fileStat.isSymbolicLink()) throw untrusted(filePath, "symbolic link")
    if (fileStat.isDirectory()) throw unreadable(filePath, { code: "EISDIR" })
    if (!fileStat.isFile()) throw untrusted(filePath, "not a regular file")
    checkPosixTrust(filePath, fileStat, trust)
    const session = file.slice(0, -".jsonl".length)
    if (!SESSION_ID.test(session)) continue
    let text
    try {
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try { text = readFileSync(fd, "utf8") } finally { closeSync(fd) }
    } catch (error) { throw unreadable(filePath, error) }
    for (const line of text.split("\n")) {
      try {
        const e = JSON.parse(line)
        if (validRecord(e, session)) entries.push(e)
      } catch { /* skipped */ }
    }
  }
  return entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

/** Looks a pull request up on GitHub with the gh CLI. Returns { merged, repo, mergedAt } or null when GitHub cannot say. */
function ghPull(url) {
  const m = PR_URL.exec(url) // progressOf only passes URLs that already matched
  const run = spawnSync("gh", ["pr", "view", url, "--json", "state,mergedAt", "-q", "[.state,.mergedAt]|@tsv"], { encoding: "utf8", timeout: 20_000, windowsHide: true })
  if (run.status !== 0) return null
  const [state, mergedAt] = run.stdout.trim().split("\t")
  return { repo: m[1], merged: state === "MERGED" && Boolean(mergedAt), mergedAt: mergedAt || null }
}

/**
 * Counts what shipped for one card. `evidence` is the list of claims to check; `lookup(url)` answers what GitHub says.
 * Each outcome counts once, however often it is claimed, and only when it checks out.
 */
export function progressOf({ card, endings = [], acceptance = [], lookup = ghPull }) {
  const shipped = []
  const unverified = []
  const seen = new Set()
  for (const e of endings) {
    if (e.card !== card || e.ending?.kind !== "done") continue
    const url = String(e.ending.shipped ?? "")
    if (seen.has(url.toLowerCase())) continue
    seen.add(url.toLowerCase())
    if (!PR_URL.test(url)) { unverified.push({ ref: url, why: "not a pull request URL, so nothing says it merged" }); continue }
    const pr = lookup(url)
    if (!pr) unverified.push({ ref: url, why: "GitHub could not confirm it" })
    else if (!pr.merged) unverified.push({ ref: url, why: "not merged" })
    else shipped.push({ kind: "merged_pr", ref: url, at: pr.mergedAt })
  }
  for (const a of acceptance) {
    if (a.card !== card) continue
    if (a.passed === true && typeof a.check === "string" && a.check && typeof a.version === "string" && a.version) shipped.push({ kind: "acceptance", ref: `${a.check}@${a.version}`, at: a.at ?? null })
    else unverified.push({ ref: String(a.check ?? ""), why: "an acceptance check counts only as passed on a named version" })
  }
  return { card, count: shipped.length, shipped, unverified }
}
