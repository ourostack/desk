// Who is working on a seat. A seat is one ref in the shared Desk repo, `refs/seats/<sha256 of its id>`, holding who is there and since when.
// Taking it, showing you're still there and leaving it are each one push that names the commit you last saw, so Git lets exactly one of two
// hosts through and refuses the other before its agent starts. Nothing has to be given back: a seat whose process is gone from this machine,
// or that hasn't changed for ten minutes, is taken over by whoever looks next. Those ten minutes are measured by the looking host alone,
// from when it first saw the seat like that, so no two hosts' clocks are compared.
import { createHash } from "node:crypto"
import * as os from "node:os"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { drainsHome } from "./drains.js"
import { readStates, savePolled } from "./poll-state.js"
import { processGone } from "./process-gone.js"

export const RECENT_MS = 10 * 60_000
// Every Git repository has the empty tree, so a seat's commit sends nothing else along.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const WORK_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/([1-9]\d*)$/u

export function validateWork(value, field) {
  if (value === undefined || value === null) return null
  if (typeof value === "string" && WORK_URL.test(value.trim())) return value.trim()
  throw new AxError({ code: "launch-mission-invalid", exit: 1, thing: "launch", problem: `${field} must be a GitHub issue or pull request URL`, fix: `Set ${field} to a URL such as https://github.com/owner/repo/issues/12, or omit it when nobody tracks this work on GitHub, then run drains launch again` })
}

function githubLogins(args, { env, spawn }) {
  const run = spawn("gh", ["api", ...args], { encoding: "utf8", env, timeout: 15_000, windowsHide: true })
  if (run.status !== 0) throw new Error(String(run.stderr || run.error?.message || `gh exited ${run.status}`).trim().split(/\r?\n/u)[0])
  return String(run.stdout).split(/\s+/u).filter(Boolean)
}

/** Why this host must leave the work to someone else, or null when the work is its own or nobody's. */
function ownedElsewhere(work, tools) {
  if (!work) return null
  const [, owner, repo, number] = WORK_URL.exec(work)
  try {
    const owners = githubLogins([`repos/${owner}/${repo}/issues/${number}`, "--jq", "if .pull_request then .user.login else .assignees[].login end"], tools)
    if (owners.length === 0) return null
    const [me] = githubLogins(["user", "--jq", ".login"], tools)
    return owners.includes(me) ? null : { reason: `owned_by:${owners.join(",")}`, owner: owners.join(",") }
  } catch (error) {
    return { reason: `owner_unreadable:${error.message}`, owner: null }
  }
}

export const hashOf = (id) => createHash("sha256").update(id).digest("hex")

/** Every seat somebody shows, or only `ref`'s, as a Map from ref to `{ sha, at, record, live }`. `at` is when this host first saw it like that. */
export function readSeats({ git, host, env, clock = Date.now, ref = "refs/seats/*" }) {
  const file = path.join(drainsHome({ env }), "seats-seen.json")
  // A process id from before this machine last started belongs to something else by now.
  const gone = ({ pid, startedAt }) => processGone(pid) || Date.parse(startedAt) < Date.now() - os.uptime() * 1000
  const before = readStates(file)
  const shown = git(["ls-remote", "origin", ref]).stdout.split("\n").map((line) => line.split("\t")).filter(([, name]) => /^refs\/seats\/[0-9a-f]{64}$/u.test(name))
  const fresh = shown.filter(([sha, name]) => before[name]?.sha !== sha)
  if (fresh.length > 0) git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", ...fresh.map(([, name]) => name)])
  const seats = shown.map(([sha, name]) => {
    if (before[name]?.sha === sha) return [name, before[name]]
    let record = null
    try { record = JSON.parse(git(["log", "-1", "--format=%s", sha]).stdout) } catch { /* not a seat's record, so it shows nobody working */ }
    return [name, { sha, at: clock(), record }]
  })
  // One not shown here may be another desk's, so it's only forgotten after a day.
  savePolled(file, before, Object.fromEntries([...Object.entries(before).filter(([, seen]) => clock() - seen.at < 24 * 3_600_000), ...seats]))
  return new Map(seats.map(([name, seen]) => [name, { ...seen, live: seen.record !== null && clock() - seen.at < RECENT_MS && !(seen.record.host === host && gone(seen.record)) }]))
}

/**
 * Takes `seat` for this session unless its work is someone else's or another live session is on it. Returns `{ reason, owner, host }`
 * when there is nothing to start here. Otherwise returns `{ record, active, overtaken, leave }`: call `active` every so often while the
 * session works (false once another session has the seat), `overtaken` before publishing (it returns `{ reason, owner, host }` when this
 * session was replaced or the card changed, so it stands down), and `leave` when the session ends. `cardBlob` is the card as this session
 * read it, or null not to compare it: a card changed since then may be finished work. `git(args, { allowFailure })` runs in a clone of the
 * shared Desk.
 */
export function startSeat({ seat, work, session, host, deskBranch, cardBlob = null, git, env, spawn, clock = Date.now }) {
  const elsewhere = ownedElsewhere(work, { env, spawn })
  if (elsewhere) return { ...elsewhere, host: null }
  const ref = `refs/seats/${hashOf(seat)}`
  const record = { seat, session, host, pid: process.pid, startedAt: new Date(clock()).toISOString() }
  let mine = ""
  const other = () => {
    const { sha = "", live = false, record: seen = null } = readSeats({ git, host, env, clock, ref }).get(ref) ?? {}
    return { sha, live: live && seen.session !== session, taken: { reason: `running_on:${seen?.host ?? "nobody"}`, owner: seen?.session ?? null, host: seen?.host ?? null } }
  }
  /** Puts a new commit of ours where `expected` is. False means somebody else's is there. */
  const show = (expected) => {
    record.lastActivityAt = new Date(clock()).toISOString()
    const commit = git(["commit-tree", EMPTY_TREE, "-m", JSON.stringify(record)]).stdout.trim()
    const push = git(["push", "-q", `--force-with-lease=${ref}:${expected}`, "origin", `${commit}:${ref}`], { allowFailure: true })
    // A push whose answer got lost may have arrived, so the ref itself decides.
    const now = push.status === 0 ? commit : other().sha
    if (now === expected) throw new Error(String(push.stderr || push.error?.message || "the push did not arrive").trim())
    if (now === commit) mine = commit
    return now === commit
  }
  // A look that fails is tried again; when it keeps failing nobody can tell who is on the seat, and the reason says so.
  const look = (what) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return what()
      } catch (error) {
        if (attempt === 3) return { reason: `activity_unreadable:${error.message}`, owner: null, host: null }
      }
    }
  }
  const overtaken = () => look(() => {
    const seen = other()
    if (seen.sha !== mine) return seen.taken
    if (cardBlob === null) return null
    git(["fetch", "-q", "origin", deskBranch])
    const card = git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${deskBranch}:${seat}/task.md`], { allowFailure: true }).stdout.trim()
    return card === cardBlob ? null : { reason: "card_changed", owner: null, host: null }
  })
  const leave = () => { if (mine) git(["push", "-q", `--force-with-lease=${ref}:${mine}`, "origin", `:${ref}`], { allowFailure: true }) }

  const blocked = look(() => {
    const seen = other()
    return seen.live || !show(seen.sha) ? other().taken : null
  }) ?? overtaken()
  if (blocked) {
    leave()
    return blocked
  }
  // A note that can't be sent is only a missed sighting; the next one follows shortly.
  return { record, overtaken, leave, active: () => { try { return show(mine) } catch { return true } } }
}
