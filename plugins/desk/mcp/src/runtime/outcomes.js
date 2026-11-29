// Progress from outcomes. A card's progress is what shipped and was checked: a merged pull request (in a release when one is named)
// or an acceptance check that passed on a named version. Messages, commits, turns and "busy" never add to it, because an agent can
// produce those without finishing anything. See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"

const PR_URL = /^https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)$/u

/** Where the turn-end gate records endings (the same place its hook writes them). */
export function endingsDir(env = process.env) {
  const home = env.HOME || os.homedir()
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, ".local", "state")
  return path.join(base, "ouroboros-skills", "desk", "turn-ends")
}

const unreadable = (target, error) => new AxError({ code: "turn-end-ledger-unreadable", exit: 1, thing: "turn-end ledger", problem: `${target} cannot be read (${error.code}), so no ending was counted`, fix: "Repair that path (a file where a folder belongs, or permissions) or point XDG_STATE_HOME at the right state folder, then run the command again" })

// Some platforms (Windows) report a path through a file as ENOENT; look at the path read-only to tell that from a ledger never created.
function blockingError(dir) {
  for (let at = dir, parent = path.dirname(at); ; at = parent, parent = path.dirname(at)) {
    try { return statSync(at).isDirectory() ? null : { code: "ENOTDIR" } } catch (error) {
      if (error.code !== "ENOENT") return error
      if (parent === at) return null
    }
  }
}

/**
 * Reads every ending the turn-end gate recorded, oldest first. A damaged line is skipped, never counted.
 * A ledger folder that was never created is an empty ledger; any other read failure throws, so a broken path never reads as "no endings".
 */
export function readEndings(dir) {
  let files
  try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")) } catch (error) {
    if (error.code !== "ENOENT") throw unreadable(dir, error)
    const blocked = blockingError(dir)
    if (blocked) throw unreadable(dir, blocked)
    return []
  }
  const entries = []
  for (const file of files) {
    let text
    try { text = readFileSync(path.join(dir, file), "utf8") } catch (error) { throw unreadable(path.join(dir, file), error) }
    for (const line of text.split("\n")) {
      try { const e = JSON.parse(line); if (e && typeof e === "object") entries.push(e) } catch { /* skipped */ }
    }
  }
  return entries.sort((a, b) => String(a.at).localeCompare(String(b.at)))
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
