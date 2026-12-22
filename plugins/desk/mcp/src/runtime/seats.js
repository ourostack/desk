// Who is working on a seat, decided from what can be seen. A seat's id is its Desk card, `<track>/<slug>`, the same on every host.
// Ownership comes first: a seat linked to a GitHub issue or pull request belongs to the issue's assignees or the pull request's
// author. Only where nobody owns it, or two hosts share its owner's account, can two launchers both start it; then each shows
// what its session was last seen doing on `refs/seats/<seat>/<session>` in the shared Desk repo. These records are observations:
// nothing is granted or renewed, and a seat with no recent activity is simply missing, so the next host to look starts it.
// "Recent" is measured by the looking host alone: it notes when it first saw each record, so no two hosts' clocks are compared.
import { createHash } from "node:crypto"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { drainsHome } from "./drains.js"
import { readStates, savePolled } from "./poll-state.js"

const RECENT_MS = 10 * 60_000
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

function processGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === "ESRCH"
  }
}

const olderFirst = (a, b) => a.startedAt.localeCompare(b.startedAt) || a.session.localeCompare(b.session)

/**
 * Starts `seat` for this session unless its work is someone else's or another live session is on it. Returns `{ reason, owner, host }`
 * when there is nothing to start here. Otherwise returns `{ record, active, overtaken, leave }`: call `active` every so often while the
 * session works, `overtaken` before publishing (it returns `{ reason, owner, host }` when a live session started first or the card
 * changed, so this one is the duplicate and stands down), and `leave` when the session ends. `cardBlob` is the card as this session
 * read it: a card changed since then may be finished work. `git(args, { allowFailure })` runs in a clone of the shared Desk.
 */
export function startSeat({ seat, work, session, host, deskBranch, cardBlob, git, env, spawn, clock = Date.now }) {
  const elsewhere = ownedElsewhere(work, { env, spawn })
  if (elsewhere) return { ...elsewhere, host: null }
  const folder = `refs/seats/${createHash("sha256").update(seat).digest("hex").slice(0, 16)}`
  const ref = `${folder}/${session}`
  const sightings = path.join(drainsHome({ env }), "seats-seen.json")
  const others = () => {
    git(["fetch", "-q", "--prune", "--no-tags", "origin", `+${folder}/*:${folder}/*`])
    const lines = git(["for-each-ref", "--format=%(refname) %(objectname) %(contents:subject)", folder]).stdout.split("\n").filter(Boolean)
    const seen = { live: [], ended: [] }
    const before = readStates(sightings)
    const after = Object.fromEntries(Object.entries(before).filter(([name]) => !name.startsWith(`${folder}/`)))
    for (const line of lines) {
      const [name, sha] = line.split(" ", 2)
      if (name === ref) continue
      const at = before[name]?.sha === sha ? before[name].at : clock()
      after[name] = { sha, at }
      let record = null
      try { record = JSON.parse(line.slice(name.length + sha.length + 2)) } catch { /* not an activity record, so it shows nobody working */ }
      const live = record?.seat === seat && clock() - at < RECENT_MS && !(record.host === host && processGone(record.pid))
      if (live) seen.live.push(record)
      else seen.ended.push(name)
    }
    savePolled(sightings, before, after)
    seen.live.sort(olderFirst)
    return seen
  }
  const record = { seat, session, host, pid: process.pid, startedAt: new Date(clock()).toISOString() }
  const show = (options) => {
    record.lastActivityAt = new Date(clock()).toISOString()
    const commit = git(["commit-tree", "HEAD^{tree}", "-m", JSON.stringify(record)]).stdout.trim()
    git(["push", "-q", "origin", `+${commit}:${ref}`], options)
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
  const runningOn = (other) => ({ reason: `running_on:${other.host}`, owner: other.session, host: other.host })
  const overtaken = () => look(() => {
    const elder = others().live.find((other) => olderFirst(other, record) < 0)
    if (elder) return runningOn(elder)
    git(["fetch", "-q", "origin", deskBranch])
    const card = git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${deskBranch}:${seat}/task.md`], { allowFailure: true }).stdout.trim()
    return card === cardBlob ? null : { reason: "card_changed", owner: null, host: null }
  })
  const leave = () => { git(["push", "-q", "origin", "--delete", ref], { allowFailure: true }) }

  const blocked = look(() => {
    const seen = others()
    if (seen.live.length > 0) return runningOn(seen.live[0])
    if (seen.ended.length > 0) git(["push", "-q", "origin", "--delete", ...seen.ended], { allowFailure: true })
    show()
    return null
  }) ?? overtaken()
  if (blocked) {
    leave()
    return blocked
  }
  // A note that fails to go out is only a missed sighting; the next one follows shortly.
  return { record, overtaken, leave, active: () => { try { show({ allowFailure: true }) } catch { /* see above */ } } }
}
