// Who is working on a seat. A seat is one ref in the shared Desk repo, `refs/seats/<sha256 of its id>`, holding who is there and since when.
// Each change is one push that names the commit you last saw, so Git lets exactly one of two hosts through. A seat whose process is gone from
// this machine, or that hasn't changed for ten minutes since this host first saw it like that, is taken over by whoever looks next.
import { createHash } from "node:crypto"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { drainsHome, readStates, savePolled } from "./poll-state.js"
import { processGone } from "./process-gone.js"

const RECENT_MS = 10 * 60_000
// Every Git repository has the empty tree, so a seat's commit sends nothing else along.
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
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
export function readSeats({ git, host, env, clock = Date.now, staleMs, ref = "refs/seats/*" }) {
  const file = path.join(drainsHome({ env }), "seats-seen.json")
  const before = readStates(file)
  const shown = git(["ls-remote", "origin", ref]).stdout.split("\n").map((line) => line.split("\t")).filter(([, name]) => /^refs\/seats\/[0-9a-f]{64}$/u.test(name))
  const fresh = shown.filter(([sha, name]) => before[name]?.sha !== sha)
  // By commit, because a seat can change or go since it was listed, and then its name fails for all of them.
  if (fresh.length > 0) git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", ...fresh.map(([sha]) => sha)])
  const seats = shown.map(([sha, name]) => {
    if (before[name]?.sha === sha) return [name, before[name]]
    const said = git(["log", "-1", "--format=%s", sha]).stdout
    let record = null
    try { record = JSON.parse(said) } catch { /* not a seat's record, so it shows nobody working */ }
    return [name, { sha, at: clock(), record }]
  })
  // One not shown here may be another desk's, so it's only forgotten after a day.
  savePolled(file, before, Object.fromEntries([...Object.entries(before).filter(([, seen]) => clock() - seen.at < 24 * 3_600_000), ...seats]))
  return new Map(seats.map(([name, seen]) => [name, { ...seen, live: seen.record !== null && !seen.record.unfinished && clock() - seen.at < staleMs && !(seen.record.host === host && processGone(seen.record.pid)) }]))
}

/**
 * Takes `seat` for this session. Returns `{ reason, owner, host }` when its work is someone else's or another live session is on it, else
 * `{ record, before, active, overtaken, leave }`, `before` being the record of a session that didn't take its seat away. Call `active` every so often while the session works (false once another session has the seat, null
 * when it couldn't be sent), `overtaken` before publishing (`{ reason, owner, host }` when this session was replaced or the card is no longer
 * `cardBlob`), and `leave` at the end; `leave(true)` lets the seat show that the work was cut off halfway. It returns false when the seat is still there. `work` starts without `cardBlob` and never asks. `git(args, { allowFailure })` runs in a clone of the shared Desk.
 */
export function startSeat({ seat, work, session, host, deskBranch, cardBlob = null, pid = process.pid, git, env, spawn, clock = Date.now, staleMs = RECENT_MS }) {
  const elsewhere = ownedElsewhere(work, { env, spawn })
  if (elsewhere) return { ...elsewhere, host: null }
  const ref = `refs/seats/${hashOf(seat)}`
  const record = { seat, session, host, pid, startedAt: new Date(clock()).toISOString() }
  let mine = ""
  let before = null
  const other = () => {
    const { sha = "", live = false, record: seen = null } = readSeats({ git, host, env, clock, staleMs, ref }).get(ref) ?? {}
    const ours = seen?.session === session
    return { sha, ours, seen, live: live && !ours, taken: { reason: `running_on:${seen?.host ?? "nobody"}`, owner: seen?.session ?? null, host: seen?.host ?? null } }
  }
  /** Puts a new commit of ours where `expected` is. False means somebody else's is there. */
  const show = (expected) => {
    record.lastActivityAt = new Date(clock()).toISOString()
    const commit = git(["commit-tree", EMPTY_TREE, "-m", JSON.stringify(record)]).stdout.trim()
    const push = git(["push", "-q", `--force-with-lease=${ref}:${expected}`, "origin", `${commit}:${ref}`], { allowFailure: true })
    // A push whose answer got lost may have arrived, even an earlier one, so the ref itself decides.
    const now = push.status === 0 ? { sha: commit, ours: true } : other()
    if (now.sha === expected) throw new Error(String(push.stderr || push.error?.message || "the push did not arrive").trim())
    if (now.ours) mine = now.sha
    return now.ours
  }
  // A look that fails is tried again; when it keeps failing nobody can tell who is on the seat, and the reason says so.
  const look = (what) => {
    for (let attempt = 1; ; attempt += 1) {
      try { return what() } catch (error) { if (attempt === 3) return { reason: `activity_unreadable:${error.message}`, owner: null, host: null } }
    }
  }
  const overtaken = () => look(() => {
    const seen = other()
    if (!seen.ours) return seen.taken
    git(["fetch", "-q", "origin", deskBranch])
    const card = git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${deskBranch}:${seat}/task.md`], { allowFailure: true }).stdout.trim()
    return card === cardBlob ? null : { reason: "card_changed", owner: null, host: null }
  })
  const leave = (unfinished = false) => {
    if (!mine) return true
    if (unfinished) {
      record.unfinished = true
      try { show(mine) } catch { /* it's free anyway once it's stale */ }
      return true
    }
    const gone = () => git(["push", "-q", `--force-with-lease=${ref}:${mine}`, "origin", `:${ref}`], { allowFailure: true }).status === 0
    // A delete whose answer got lost is refused the second time, and so is one of somebody else's seat.
    if (gone() || gone()) return true
    try { return !other().ours } catch { return false }
  }

  const blocked = look(() => {
    const seen = other()
    // A second look may find our own, when the answer to the first push got lost.
    if (!seen.ours) before = seen.seen
    if (!seen.live && show(seen.sha)) return null
    const { live, taken } = other()
    if (!live) throw new AxError({ code: "seat-came-free", exit: 1, thing: "seat", problem: "it came free while it was read", fix: "start the work again" })
    return taken
  }) ?? (cardBlob === null ? null : overtaken())
  if (blocked) {
    leave()
    return blocked
  }
  return { record, before, overtaken, leave, active: () => { try { return show(mine) } catch { return null } } }
}
