// The boot script's readable output. Agents read the boot result straight off a Bash call, and round B's critiques
// all said the same thing: the instructions sat buried in a JSON array among fields they did not need. By default the
// script now prints plain text (one status line, the work grouped by state with each task's push route, then only the
// instructions that apply to this boot), and
// `--json` keeps the structured result for tools and tests. This module also holds the two pieces of desk state the
// text shows that are not part of the scan itself: the desk's own AGENTS.md (included, size-capped, so no agent has
// to be told to go and read it) and when the local desk was last in sync with its remote.

import * as path from "node:path"
import { AGENTS_MD_CAP_BYTES, PERSON_AGENTS_MIN_BYTES } from "./agents-md.js"
import { topicList } from "./lessons-shelf.js"
import { ELSEWHERE_NOTE, saysElsewhere } from "./elsewhere-note.js"
import { readSyncStatus, WORKTREE_SYNC } from "./sync-worker.js"
import { sizeClause } from "./unmerged-saves.js"
import { failedWhen } from "./admission-isolation.js"
import { blockedWords } from "./deliver.js"
import { unsignedLines } from "../desk/unsigned-deliveries.js"
import { memberSourceLabel } from "../desk/crew-member.js"
import { machineDesksLine } from "../desk/machine-desks.js"
import { unpushedLines } from "../desk/unpushed-work.js"
import { deliveredLines } from "../desk/delivered-waits.js"

// The AGENTS.md reader lives in its own dependency-free module so the hosted front door can use it too.
export { AGENTS_MD_CAP_BYTES, readAgentsMd } from "./agents-md.js"

/**
 * When the local desk last finished a real pull, as ISO text, or null when none is recorded. This reads the sync
 * record's `last_success_at` (written when a pull completes), never FETCH_HEAD's modified time: a failed fetch touches
 * FETCH_HEAD too, so its time would claim a sync that did not happen.
 */
export function lastSyncedAt({ root, env }, { readStatus = readSyncStatus } = {}) {
  try {
    const at = readStatus({ root, env })?.last_success_at
    return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : null
  } catch {
    return null
  }
}

const FAILURE_WORDS = {
  unreachable: "remote unreachable",
  auth_failed: "remote refused this host's credentials",
  deadline: "git timed out",
  git_timed_out: "a local Git command did not answer in time, so the checkout was not moved",
  local_changes: "files the remote also changed are modified or untracked here, so the checkout was not moved",
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`

/**
 * One plain sentence about the sync. Failure does not establish absent effects; a desk with no remote or upstream has
 * nothing to sync, which is not a sync that worked. `sync` is `syncWorkspace`'s answer (null when it did not return
 * one); `timedOut` says boot stopped waiting, not that the operation stopped; `lastSyncAt` is ISO text or null.
 */
export function syncSummary({ sync, timedOut = false, lastSyncAt = null, checkoutWarning = sync?.checkout_warning }) {
  const asOf = `local desk is as of ${lastSyncAt ?? "unknown"}`
  const failed = (why) => `sync failed: ${why}; effects unverified; ${asOf}`
  const stale = checkoutWarning ? ` ${checkoutWarning}` : ""
  if (timedOut) return `sync pending: it did not finish within the boot's time budget; effects unknown; verify with direct Git${stale}`
  if (sync === null || sync === undefined) return failed("it did not run") + stale
  const unpushed = unpushedText(sync.unpushed)
  if (checkoutWarning && (sync.state !== "unresolved" || sync.cause === "local_changes" || sync.cause === "index_unverified" || sync.cause === "git_timed_out")) return `${checkoutWarning}${unpushed}`
  if (sync.state === "unresolved") {
    const paths = sync.cause === "local_changes" && Array.isArray(sync.conflicted) && sync.conflicted.length > 0 ? ` (in the way: ${sync.conflicted.join(", ")})` : ""
    return `${failed(FAILURE_WORDS[sync.cause] ?? "the fetch did not complete")}${paths}${unpushed}${stale}`
  }
  if (sync.nothingToSync === "headless") return "headless session; nothing synced"
  if (sync.nothingToSync === "worktree") return WORKTREE_SYNC
  if (sync.nothingToSync === "no_remote") return "no remote; nothing to sync"
  if (sync.nothingToSync === "no_upstream") return "no upstream branch; branch sync skipped"
  return `sync ok${unpushed}`
}

/**
 * The clause boot adds when local commits are not on the remote, from `syncWorkspace`'s `unpushed` field: how many,
 * why when a push failed, and whether Desk is delivering them now or cannot until the remote is usable. Empty otherwise.
 */
function unpushedText(unpushed) {
  if (!(unpushed?.count > 0)) return ""
  const commits = `${plural(unpushed.count, "local commit")} ${unpushed.count === 1 ? "is" : "are"} not on the remote`
  const when = failedWhen(unpushed.failed_at)
  const verb = unpushed.partial_delivery === true ? `the last push partially delivered, then stopped${when} because` : `the last push failed${when} because`
  const why = unpushed.reason ? ` (${verb} ${blockedWords(unpushed.reason, unpushed.paths ?? [], unpushed.blocking ?? [])})` : ""
  return unpushed.delivering
    ? `; ${commits}${why}; Desk is delivering them from a clean copy in the background`
    : `; ${commits}${why}; they stay on this machine until a push succeeds`
}

const PENDING_REPO = /^repo state for (.+?) \(.*\): boot_budget_exceeded$/u
const PENDING_PUSH = /^push account for (.+?) \(.*\): boot_budget_exceeded$/u
const PENDING_PR = /^open pull requests: (.+)$/u

/**
 * The pending lines as printed, `{ rest, summaries }`: the per-repo and per-store lines that only say boot ran out of time become one line each with a count and the next action; other lines pass through.
 * The structured result keeps every line.
 */
function collapsePending(pending) {
  const repos = new Set()
  let prs = null
  const pushes = new Set()
  const rest = []
  const summaries = []
  for (const line of pending) {
    const repo = PENDING_REPO.exec(line)
    const store = PENDING_PR.exec(line)
    const push = PENDING_PUSH.exec(line)
    if (repo !== null) repos.add(repo[1])
    else if (store !== null) prs = store[1]
    else if (push !== null) pushes.add(push[1])
    else rest.push(line)
  }
  const plural = (count, one, many) => (count === 1 ? one : many)
  if (repos.size > 0) summaries.push(`Repo state not checked for ${repos.size} ${plural(repos.size, "repo", "repos")} (boot ran out of time); check a repo with git when you work in it.`)
  if (prs !== null) summaries.push(`Open pull requests: ${prs}; check a repo with gh pr list when you need it.`)
  if (pushes.size > 0) summaries.push(`Push route not checked for ${pushes.size} ${plural(pushes.size, "repo", "repos")} (boot ran out of time); run gh auth status before you push.`)
  return { rest, summaries }
}

/** How many active tasks the boot text lists; the rest are counted, never cut mid-sentence. */
export const TASKS_SHOWN_CAP = 5

const NO_NEXT_STEP = "no next step recorded"

/** The longest next step or blocker boot prints; longer ones are cut at a word boundary and point at the card. */
export const TEXT_CEILING = 300

/**
 * `text` as it is printed: whole when it fits `TEXT_CEILING`, otherwise cut at the last space inside the ceiling, backing
 * out of an open `code` span, so an identifier or a path is never split, then "... (see card)".
 */
export function ceiling(text, limit = TEXT_CEILING) {
  if (text.length <= limit) return text
  let cut = text.slice(0, limit + 1)
  const space = cut.lastIndexOf(" ")
  // One unbroken word longer than the limit stays whole, up to the next space.
  if (space > 0) cut = cut.slice(0, space)
  else cut = text.indexOf(" ", limit) === -1 ? text : text.slice(0, text.indexOf(" ", limit))
  if ((cut.match(/`/gu) ?? []).length % 2 === 1 && cut.lastIndexOf("`") > 0) cut = cut.slice(0, cut.lastIndexOf("`"))
  return `${cut.trimEnd()} ... (see card)`
}

// A card with no step ready or moving and one blocked is blocked work whatever its status says; a card with a step still moving is not.
const stepsBlocked = (task) => task.steps !== undefined && task.steps.ready.length === 0 && task.steps.moving === 0 && task.steps.blocked.length > 0
const stepsLine = ({ delivered, total, ready }) => `  Steps: ${delivered} of ${total} delivered${ready.length > 0 ? `; ready: ${ready.join(", ")}` : ""}`

function stepLines(task) {
  const next = typeof task.next_step === "string" && task.next_step !== "" ? task.next_step : null
  const blocker = typeof task.blocker === "string" && task.blocker !== "" ? task.blocker : null
  const steps = task.steps === undefined ? [] : [stepsLine(task.steps)]
  if (task.status === "blocked") {
    if (blocker !== null) return [`  blocker: ${ceiling(blocker)}`, ...(next === null ? [] : [`  next: ${ceiling(next)}`]), ...steps]
    return [`  blocker: ${next === null ? "no blocker or next step recorded" : `no blocker recorded; next: ${ceiling(next)}`}`, ...steps]
  }
  const stuck = stepsBlocked(task) ? [`  blocker: ${ceiling(task.steps.blocked.map((step) => `${step.id}: ${step.reason}`).join("; "))}`] : []
  return [...stuck, `  next: ${next === null ? (task.card_kb > 0 ? `no next step found in this ${task.card_kb} KB card` : NO_NEXT_STEP) : ceiling(next)}`, ...steps]
}

// What Desk's own access check found for the active account, in words that claim nothing the check did not show.
const ACCESS_FINDINGS = {
  store_not_visible: "could not see the repository",
  auth_failed: "got no token from gh, so it never reached GitHub",
  auth_unverified: "stopped before checking push access because gh reported a login problem",
  token_refused: "sent a token that GitHub refused (HTTP 401)",
  forking_disabled: "found forking disabled",
  managed_account: "found a managed account",
}

/**
 * How to push a repo, naming the account every time and the fork when the route is one, and saying plainly what was and
 * was not checked about gh's active account when it is a different one: "push as arimendelow via fork
 * arimendelow/widgets. The active gh account is work; Desk routes this repo's pushes through the fork and did not check
 * that account's own access." An agent that read "is not the push account" once wrote "work cannot push" as fact, and
 * another wrote the active account into a card as the push account.
 */
export function pushRoute(entry) {
  const store = typeof entry.store === "string" ? entry.store : ""
  const repoName = store.split("/")[1]
  const fork = entry.route === "fork"
  const via = fork ? ` via fork ${repoName ? `${entry.account}/${repoName}` : `${entry.account}'s fork of ${store}`}` : entry.route ? ` (route ${entry.route})` : ""
  const active = Array.isArray(entry.accounts) ? entry.accounts[0]?.account : undefined
  if (typeof active !== "string" || active === entry.account) return `push as ${entry.account}${via}`
  const reason = entry.accounts[0].reason
  const checked = typeof reason === "string" && reason !== "" ? `its own access check ${ACCESS_FINDINGS[reason] ?? `returned ${reason}`}` : "did not check that account's own access"
  return `push as ${entry.account}${via}. The active gh account is ${active}; Desk routes this repo's pushes through ${fork ? "the fork" : entry.account} and ${checked}.`
}

export function pushCheckSummary(entry) {
  const checked = (entry.accounts ?? []).map(({ account, reason, route }) => `${account}: ${ACCESS_FINDINGS[reason] ?? reason ?? route}`)
  return [entry.result, ...checked].join("; ")
}

// The one push-route line for a repo of a task, or null when there is nothing to say (no GitHub remote, or a check that
// has not finished). It is the whole route: where to push, which account, and what never to do, so no second
// instruction repeats it.
function pushNote(entry) {
  const store = entry.store ?? entry.repo
  if (entry.result === "account_found") {
    const route = pushRoute(entry)
    const active = Array.isArray(entry.accounts) ? entry.accounts[0]?.account : undefined
    const fork = entry.route === "fork" ? ` Push your branch to the fork and open the pull request from it; never push to ${store} itself.` : ""
    // A direct push by the account gh already has active needs no line.
    if (entry.route !== "fork" && (typeof active !== "string" || active === entry.account)) return null
    const login = typeof active === "string" && active !== entry.account ? ` For git and gh calls use \`GH_TOKEN=$(gh auth token --user ${entry.account})\`, and name ${entry.account}, never ${active}, as the push account in any note.` : ""
    return `${store}: ${route}${route.endsWith(".") ? "" : "."}${fork}${login} ${SAY_ROUTE} ${ROUTE_CHECKED}`
  }
  if (entry.result === "no_account_can_deliver") {
    const reasons = Array.isArray(entry.accounts) && entry.accounts.length > 0 ? ` (${entry.accounts.map((item) => `${item.account}: ${item.reason}`).join("; ")})` : ""
    return `${store}: no signed-in account can push${reasons}. Do not push; ask the operator which account to use, or fork. ${SAY_ROUTE}`
  }
  if (entry.result === "not_a_github_repo") return null
  if (entry.result === "pending") return `${store}: push route not checked in time. Only if you come to push there, call task_focus again: it checks every account.`
  return `${store}: push access is unknown (${pushCheckSummary(entry)}). Only if you come to push there, call task_focus again: it checks every account.`
}

// A `--task-only` run has no task list to print the routes on, so they get their own section: every route, even a direct push by the active account.
function routeSection(entries) {
  const lines = entries.map((entry) => pushNote(entry) ?? (entry.result === "account_found" ? `${entry.store}: ${pushRoute(entry)}.` : null)).filter((line) => line !== null)
  return lines.length === 0 ? [] : ["", "Push routes:", ...lines.map((line) => `- ${line}`)]
}

const SAY_ROUTE = "Say this route in one line when you report on the task."
// Desk's own route is the answer to "which account and route can deliver"; an agent that re-checks it with gh and gets a failure goes on to probe the token itself.
export const ROUTE_CHECKED = "Desk resolved this route, so say it rather than re-checking it with gh. Using the token inside the git or gh call as above is fine; never print, count or test it on its own, and if a gh call fails, report the error as it is."

const taskKey = (desk, track, slug) => `${desk ?? ""}|${track}|${slug}`

// Each task's push-route lines, keyed by the task, one per distinct repo and route.
function pushNotesByTask(accounts) {
  const byTask = new Map()
  for (const entry of accounts ?? []) {
    const note = pushNote(entry)
    if (note === null) continue
    const key = taskKey(entry.desk, entry.track, entry.slug)
    const notes = byTask.get(key) ?? new Set()
    notes.add(note)
    byTask.set(key, notes)
  }
  return byTask
}

function checkoutEvidence({ checkout_evidence: counts }) {
  return counts ? `; evidence files for missing checkouts here: ${counts.verified} verified, ${counts.missing} missing, ${counts.unknown} unknown` : ""
}

const taskName = (track, task) => `${track.desk ? `${track.desk}/` : ""}${track.track}/${task.slug}`

function taskLines(track, task, pushNotes) {
  const named = taskName(track, task)
  const title = typeof task.title === "string" && task.title !== task.slug ? ` "${task.title}"` : ""
  const hidden = /redacted/u.test(named) ? ` (handle ${task.handle})` : ""
  const updated = typeof task.updated === "string" ? ` (updated ${task.updated.slice(0, 10)})` : ""
  const push = [...(pushNotes.get(taskKey(track.desk, track.track, task.slug)) ?? [])].map((note) => `  push: ${note}`)
  // A next step or blocker that says the thing lives only on another machine gets ELSEWHERE_NOTE (elsewhere-note.js, shared with the clone guard).
  const elsewhere = saysElsewhere(task) ? [`  ${ELSEWHERE_NOTE}`] : []
  const cleanup = task.cleanup_due_count > 0 ? [`  cleanup due: ${task.cleanup_due_count}${checkoutEvidence(task)}`] : []
  const large = task.card_kb > 0 ? [`  card is ${task.card_kb} KB; move history into its iteration folder (task_update replace_section) so boot can read all of it`] : []
  const scratch = typeof task.scratch_fix === "string" ? [`  ${task.scratch_fix}`] : []
  return [`- ${named}${title}${updated}${hidden}`, ...stepLines(task), ...large, ...cleanup, ...scratch, ...elsewhere, ...push]
}

// A repo's path as boot prints it: already expanded against this machine's HOME, with the card's own spelling after it ("/home/me/code/x (~/code/x)"), so an agent never expands `~` itself
// (round T: two agents guessed `/Users/aris/code/...` for `~/code/...` and edited files there).
export function shownRepoPath(state) {
  const recorded = state.local_path
  const absolute = typeof state.path === "string" && state.path !== "" ? state.path : recorded
  return absolute === recorded || typeof recorded !== "string" ? absolute : `${absolute} (${recorded})`
}

function repoLine(state) {
  const place = shownRepoPath(state)
  const where = `${state.desk ? `${state.desk}/` : ""}${state.track}/${state.slug}`
  if (state.present === false) return `- ${state.repo} (${where}): not at ${place}${state.url ? `; clone url ${state.url}` : ""}`
  const sync = state.local_only ? "no remote configured" : state.fetched ? "fetched" : "fetch failed"
  return `- ${state.repo} (${where}): ${place === undefined ? "" : `${place}, `}branch ${state.branch ?? "unknown"}, ${state.dirty ? "uncommitted changes" : "clean"}, ${sync}`
}

function prLine(pr) {
  return `- ${pr.store}#${pr.number} ${pr.title}${pr.draft ? " (draft)" : ""}${pr.review ? `, ${pr.review}` : ""}: ${pr.url}`
}

function namedTaskLines(task) {
  if (task === null || task === undefined) return []
  if (task.status === "resolved") {
    const shown = task.task
    return ["", `Named task: ${shown.track}/${shown.slug} (${shown.status}), card ${shown.card}`]
  }
  if (task.status === "ambiguous") return ["", `Named task: ambiguous, matches ${task.candidates.map((candidate) => `${candidate.track}/${candidate.slug}`).join(", ")}`]
  return ["", "Named task: matches no open task"]
}

// Two instructions name the active-task list. The structured result (`--json`) names it by its field, `active_tasks`;
// the plain-text boot prints it as the "Active tasks" section, and an agent reading plain text cannot map a field name
// to a section (boot acceptance rounds F, H and J: "where were we?" reported one task). So the text boot says the section.
// A boot that names no task checks no repo state and no push route (they cost a network call per repo and matter only
// once a task is picked), so the instruction says how to get them for the task the operator picks.
const PICKED_TASK_SENTENCE = " When the operator picks one, call task_focus for it before working on it: its reply carries the task's push route, repos and instructions."
const PICKED_TASK_SENTENCE_TEXT = " When the operator picks one, task_focus it first."
export const NO_TASK_INSTRUCTION = "No task was named: build the status block from active_tasks and open_prs, then ask which task to resume or whether to start new." + PICKED_TASK_SENTENCE
export const NO_TASK_INSTRUCTION_TEXT = "No task was named: report each active task (status, next step or blocker), ask which to resume or start." + PICKED_TASK_SENTENCE_TEXT
export const UNMATCHED_TASK_INSTRUCTION = "The name matches no open task: show the active_tasks status block and ask what to resume or start."
export const UNMATCHED_TASK_INSTRUCTION_TEXT = "The name matches no open task: report each task under \"Active tasks\" with its status and next step, then ask what to resume or start."
// A first message that describes new work is the answer to "resume or start new", and the boot had no line for it: a session ran the
// boot and went straight to design, with no Desk tool call and no task card (cold dry run, 2026-10-12). It follows both instructions
// that ask the operator which task to take up.
// The task alone read as the go when the first message left a choice to the agent ("how it shows them is up to you"): three of three
// sessions then changed the repository with no alignment, and three of three with the last sentence aligned and waited (2026-10-12).
export const NEW_WORK_GO_SENTENCE = " Creating it is not the go: state your assumptions and what done means, then wait for the go."
export const NEW_WORK_INSTRUCTION = "If the first message describes new work, skip the report: before any design, plan or code, task_create it with `focus: true` (desk:start-task)." + NEW_WORK_GO_SENTENCE + " A question is not new work."
// A session with no operator has nobody to give the go, so it gets the instruction without that sentence.
export const NEW_WORK_INSTRUCTION_UNATTENDED = NEW_WORK_INSTRUCTION.replace(NEW_WORK_GO_SENTENCE, "")

const PLAIN_TEXT_INSTRUCTIONS = new Map([
  [NO_TASK_INSTRUCTION, NO_TASK_INSTRUCTION_TEXT],
  [UNMATCHED_TASK_INSTRUCTION, UNMATCHED_TASK_INSTRUCTION_TEXT],
])

/**
 * The sync summary in the words the status line uses: "Desk synced with origin", or "Desk could not sync: <why>; local
 * state shown". `summary` is `syncSummary`'s sentence, which `--json` keeps as it is; any other wording passes through.
 */
export function syncWords(summary) {
  if (typeof summary !== "string" || summary === "") return null
  if (summary === "sync ok") return "Desk synced with origin"
  if (summary.startsWith("sync ok; ")) return `Desk synced with origin${summary.slice("sync ok".length)}`
  const moved = /^sync ok: moved (.+?) first, then pulled(.*)$/u.exec(summary)
  if (moved) return `Desk synced with origin (moved ${moved[1]} first)${moved[2]}`
  if (summary.startsWith("sync pending: ")) return `Desk sync pending: ${summary.slice("sync pending: ".length)}`
  const failed = /^sync failed: (.+?); (?:effects unverified|nothing was pulled or pushed); local desk is as of (\S+)(.*)$/u.exec(summary)
  if (failed) return `Desk could not sync: ${failed[1]}; local state shown${failed[2] === "unknown" ? "" : `, as of ${failed[2]}`}${failed[3]}`
  const nothing = /^no (remote); nothing to sync$/u.exec(summary)
  if (nothing) return `Desk has no ${nothing[1]}; nothing to sync`
  if (summary === "no upstream branch; branch sync skipped") return "Desk branch has no upstream; branch sync skipped (card and default-branch publication are separate)"
  if (summary.startsWith("sync: the pull succeeded, but ")) return `Desk pulled from origin, but ${summary.slice("sync: the pull succeeded, but ".length)}`
  return summary
}

// The state groups, blocked first, then the others in the order their most recently updated task appears.
function groupHeading(status, count) {
  return status === "blocked" ? `BLOCKED (${count}): these cannot move until the blocker clears` : `${status} (${count})`
}

function taskSection(result, lines) {
  const tracks = result.active_tasks?.tracks
  if (!Array.isArray(tracks)) {
    if (result.status !== "setup_required") lines.push("", "Active tasks: unavailable (see degraded)")
    return
  }
  // With one task named, it leads in full and the rest are one line: the operator asked for that task, and the others pushed the question below the fold (round S2).
  const named = result.task?.status === "resolved" ? result.task.task : null
  const namedOnly = named !== null && tracks.some((track) => track.tasks.some((task) => task.slug === named.slug && track.track === named.track && (track.desk ?? "") === (named.desk ?? "")))
  lines.push("", `Active tasks (${result.active_tasks.task_count})${namedOnly ? ", showing the named one" : ""}:`)
  if (tracks.length === 0) lines.push("- none")
  // Blocked tasks first, then the most recently updated, before the cap cuts the list.
  const rank = ({ task }) => (task.status === "blocked" || stepsBlocked(task) ? 0 : 1)
  const everyTask = tracks
    .flatMap((track) => track.tasks.map((task) => ({ track, task })))
    .sort((a, b) => rank(a) - rank(b) || (typeof b.task.updated === "string" ? b.task.updated : "").localeCompare(typeof a.task.updated === "string" ? a.task.updated : ""))
  // The task the operator named is always shown, first, whatever its rank: its push route is printed nowhere else.
  const pinnedAt = named === null ? -1 : everyTask.findIndex(({ track, task }) => track.track === named.track && task.slug === named.slug && (track.desk ?? "") === (named.desk ?? ""))
  const pinned = pinnedAt === -1 ? [] : everyTask.splice(pinnedAt, 1)
  const groups = new Map()
  const shownTasks = namedOnly ? pinned : [...pinned, ...everyTask.slice(0, TASKS_SHOWN_CAP - pinned.length)]
  for (const entry of shownTasks) {
    const status = stepsBlocked(entry.task) ? "blocked" : (entry.task.status ?? "no status")
    groups.set(status, [...(groups.get(status) ?? []), entry])
  }
  const pushNotes = pushNotesByTask(result.push_accounts)
  for (const [status, entries] of groups) {
    lines.push("", groupHeading(status, entries.length))
    for (const { track, task } of entries) lines.push(...taskLines(track, task, pushNotes))
  }
  const hidden = everyTask.length + pinned.length - shownTasks.length
  if (namedOnly) {
    if (hidden > 0) lines.push("", `Other active tasks: ${hidden} (say 'where were we' to list them)`)
  } else if (hidden > 0) lines.push("", `...and ${hidden} more active tasks (\`desk_status\` lists them)`)
}

// A card waiting only for cleanup can fall outside the short active-task listing above.
function cleanupLines(result) {
  const cleanup = result.active_tasks?.cleanup
  const tracks = result.active_tasks?.tracks ?? []
  const review = tracks.flatMap(track => track.tasks
    .filter(task => task.cleanup_review && task.steps?.delivered === task.steps?.total)
    .map(task => taskName(track, task)))
  const lines = []
  if (review.length) {
    lines.push("", `Review ${review.slice(0, TASKS_SHOWN_CAP).join(", ")} (${review.length} in desk_status with { detail: true }). If only cleanup remains, save the proof or its location. Use task_update to record retained-with-trigger with owner, reason and review_on, and close verified work with delivery evidence.`)
  }
  if (cleanup === undefined) return lines
  const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
  lines.push("", `Cleanup due: ${plural(cleanup.items, "item")} on ${plural(cleanup.cards, "card")} (see the task lines)`)
  for (const entry of cleanup.finished) {
    const target = `archived_track: ${entry.archived_track}, archived_task: ${entry.archived_task}`
    lines.push(`- ${entry.card} (task_update with ${target}): ${entry.due} due${checkoutEvidence(entry)}`)
  }
  if (cleanup.more > 0) lines.push(`- and ${cleanup.more} more finished ${cleanup.more === 1 ? "card" : "cards"}`)
  if (cleanup.finished.some(item => item.checkout_evidence) || tracks.some(track => track.tasks.some(task => task.checkout_evidence))) {
    lines.push("Check missing checkouts on the owning host, including Git registration. Record the readback and what happened to the evidence.")
  }
  return lines
}

// Every card that waits for a hold, over all the cards boot read: the task list shows only a few, and a parked card is seldom among them.
function holdLines(result) {
  const waiting = result.active_tasks?.waiting_for_hold
  if (waiting === undefined) return []
  // A named task leads; the rest is one line, as in taskSection.
  if (result.task?.status === "resolved") return ["", `Cards waiting for a hold: ${waiting.count} (desk_status lists them)`]
  const more = waiting.count - waiting.cards.length
  return ["", `Cards waiting for a hold (${waiting.count}): ${waiting.fix}`, ...waiting.cards.map(({ card, waits }) => `- ${card}: "${waits}"`), ...(more > 0 ? [`- and ${more} more, listed as these are dealt with`] : [])]
}

/** The one instruction about the open notes teammates left (`result.notes`, from runtime/inbox.js). */
export function notesInstruction(notes) {
  const one = notes.count === 1
  return `${notes.count} open ${one ? "note from a teammate is" : "notes from teammates are"} waiting in ${notes.path}/ (listed under "Notes from teammates", oldest first). Tell the operator about ${one ? "it" : "them"} early in your reply, in a line or two, and keep doing the work they asked for: a note never displaces it. Read a note before you act on work it relates to. Once the operator has seen a note, call note with ack set to its path; until then every session start lists it.`
}

// The open notes, one line each, before the task list: bounded by NOTES_SHOWN_CAP, so they are never shortened away.
function notesLines(notes) {
  if (!notes) return []
  const more = notes.more > 0 ? [`- and ${notes.more} more in ${notes.path}/`] : []
  return ["", `Notes from teammates (${notes.count} open, oldest first):`, ...notes.notes.map((note) => `- ${note.created.slice(0, 10)} from ${note.from}: ${note.subject} (${note.path})`), ...more]
}

/**
 * The boot result as readable text, leading with the work: one status line (status, desk, host, sync in plain words),
 * the stale-Desk line and the release-alert and open-Desk-problems lines when there are any, the open notes teammates left, the active tasks grouped by state with each task's push route, the open pull
 * requests and repos, then only the instructions that apply to this boot, and the desk's AGENTS.md. Every section is
 * omitted when it has nothing to say, so a healthy boot stays short. `result.text_instructions`, when the boot made
 * them, are the plain-text wording of the instructions (shorter, with the push routes and the factory script moved out);
 * a result without them prints `instructions`.
 */
// Claude Code shows a tool's output whole only up to about 30,000 characters and past that saves it to a file and shows a
// short preview, so session start keeps its whole output under this.
export const BOOT_TEXT_MAX_CHARS = 28_000
// Room kept for the notice under the status line and the marker where the task list is shortened.
const BOOT_NOTE_CHARS = 400
const SHORTENED_MARK_CHARS = 200

export function formatBootText(result) {
  // A sync call that threw has no summary reason but "it did not run"; its error message is in `degraded`, so say that.
  const thrown = (result.degraded ?? []).find((line) => line.startsWith("sync: "))
  const raw = syncWords(result.sync_summary)
  const sync = raw !== null && thrown !== undefined ? raw.replace("Desk could not sync: it did not run;", () => `Desk could not sync: ${thrown.slice("sync: ".length)};`) : raw
  // A failed sync leads the headline, so "degraded" never reads as a success: "Desk boot: degraded (sync failed: <why>; showing local state)".
  const syncFailed = sync !== null && sync.startsWith("Desk could not sync: ")
  const failing = []
  if (syncFailed) failing.push(`sync failed: ${sync.slice("Desk could not sync: ".length).replace(/; local state shown/u, "; showing local state")}`)
  const inHeadline = new Set()
  for (const line of result.degraded ?? []) {
    if (line.startsWith("sync: ")) continue
    if (failing.length < 3 && line.length <= 80) inHeadline.add(line)
    failing.push(line.length > 80 ? `${line.slice(0, 77)}...` : line)
  }
  const waiting = typeof result.needs_operator?.question === "string"
  const waitingWords = waiting ? `, waiting on you (${result.needs_operator.summary})` : ""
  // A `--task-only` run says so, so its short output is not read as a whole boot.
  const label = result.task_only === true ? "Desk boot, named task only" : "Desk boot"
  const headline = result.status === "degraded" && failing.length > 0 ? `${label}: degraded (${failing.slice(0, 3).join(" and ")}${failing.length > 3 ? ` and ${failing.length - 3} more` : ""})${waitingWords}` : `${label}: ${result.status}${waitingWords}`
  const status = [headline]
  if (result.root?.path) status.push(`desk ${result.root.path}${result.root.source ? ` (bound by ${result.root.source})` : ""}`)
  // In a Crew workspace: who this session writes as, from the same resolver as desk_status's write_scope.
  if (typeof result.person?.alias === "string") status.push(`person ${result.person.alias}, writes to ${result.person.write_path} (${memberSourceLabel(result.person)})`)
  else if (result.person) status.push("team workspace read-only: no person")
  if (result.host) status.push(`host ${result.host.hostname ?? "unknown"} / ${result.host.user ?? "unknown"} / ${result.host.agent ?? "unknown"}`)
  // The headline already says a failed sync; the sync words follow only for a sync that did not fail (it worked, or there was nothing to sync).
  if (sync !== null && !syncFailed) status.push(sync)
  const lines = [status.join(" | ")]
  if (waiting) lines.push(`Needs you first: ${result.needs_operator.question}`)
  if (typeof result.root?.cwd_mismatch?.warning === "string") lines.push(`Warning: ${result.root.cwd_mismatch.warning}`)
  if (typeof result.person?.problem === "string") lines.push(result.person.problem)
  if (typeof result.stale_desk?.line === "string") lines.push(result.stale_desk.line)
  if (typeof result.plugin_update?.line === "string") lines.push(result.plugin_update.line)
  if (Array.isArray(result.other_sessions?.lines)) lines.push(...result.other_sessions.lines)
  if (typeof result.release_alert?.line === "string") lines.push(result.release_alert.line)
  if (typeof result.desk_problems?.line === "string") lines.push(result.desk_problems.line)
  const desksLine = machineDesksLine(result.machine_desks ?? [])
  if (result.recall_desks) {
    const names = result.recall_desks
    lines.push(`Recall covers ${names.length} ${names.length === 1 ? "desk" : "desks"}${names.length ? `: ${names.join(", ")}` : ""}.`)
  }
  if (desksLine !== null) lines.push(desksLine)
  // The headline already says why the sync failed and what else failed (up to three short entries), so those entries would only repeat it.
  for (const line of result.degraded ?? []) if (!inHeadline.has(line) && (sync === null || !line.startsWith("sync: "))) lines.push(`- degraded: ${line}`)
  const { rest: pendingRest, summaries: pendingSummaries } = collapsePending(result.pending ?? [])
  for (const line of pendingSummaries) lines.push(`- ${line}`)
  for (const line of pendingRest) lines.push(line.startsWith("auth: ") ? `- warning: ${line.slice("auth: ".length)}` : `- pending (not finished in time, carry it): ${line}`)
  lines.push(...notesLines(result.notes))
  if (result.check_waiting_logs) lines.push("A log needed attention at startup. Call desk_ready to check it before you edit the log.")
  for (const conflict of result.desk_log_conflicts ?? []) lines.push(`- ${conflict.status === "unknown" ? "Log check unavailable" : "Waiting log"}: ${conflict.reason}`)
  // A save is not done until it is on main: any still waiting in a publication pull request past ten minutes gets its own heading.
  if ((result.unmerged_saves ?? []).length === 0 && result.unmerged_warnings) lines.push("", "## Unmerged saves", "", `- ${result.unmerged_warnings}`)
  else if (result.unmerged_warnings) lines.push("", `- ${result.unmerged_warnings}`)
  if ((result.unmerged_saves ?? []).length > 0) lines.push("", "## Unmerged saves", "", ...result.unmerged_saves.map((save) => `- ${save.url}: not on main after ${save.minutes} min${save.conflict === undefined ? "" : save.conflict.files.length > 0 ? `, conflicting with main in ${save.conflict.files.join(", ")}` : ", conflicting with main (DIRTY)"}${sizeClause(save)}. Tell the operator before you call this work saved.`))
  // The task list, deliveries, pull requests and repos can run long; they are what gets shortened when the output would
  // pass its limit. The status, the instructions and the AGENTS.md files (the rules that bind the session) never are.
  const middle = [...namedTaskLines(result.task)]
  if (result.task_only === true) middle.push(...routeSection(result.push_accounts))
  else taskSection(result, middle)
  if (result.task_only !== true) middle.push(...holdLines(result))
  const only = result.task?.status === "resolved" ? result.task.task : null
  middle.push(...deliveredLines(result.delivered_waits, only && [only.desk && `desks/${only.desk}`, only.track, only.slug].filter(Boolean).join("/")))
  middle.push(...cleanupLines(result))
  middle.push(...unpushedLines(result.unpushed_commits ?? []))
  middle.push(...unsignedLines(result.unsigned_deliveries))
  if ((result.open_prs ?? []).length > 0) middle.push("", "Open pull requests:", ...result.open_prs.map(prLine))
  if ((result.repo_states ?? []).length > 0) middle.push("", "Repos of open tasks:", ...result.repo_states.map(repoLine))
  const instructions = result.text_instructions ?? (result.instructions ?? []).map((instruction) => PLAIN_TEXT_INSTRUCTIONS.get(instruction) ?? instruction)
  const tail = instructions.length > 0 ? ["", ...(result.text_intro ? [result.text_intro] : []), "", "Instructions, in order:", ...instructions.map((instruction, index) => `${index + 1}. ${instruction}`)] : []
  const hostHasDeskFile = result.agents_md_in_host_instructions === true && Boolean(result.agents_md)
  const files = [[hostHasDeskFile ? null : result.agents_md, "The desk's AGENTS.md"], [result.person_agents_md, "Your own AGENTS.md"]].filter(([md]) => md)
  const size = (list) => list.reduce((total, line) => total + line.length + 1, 0)
  // Each file's heading, blank lines and cut marker, which names its path again.
  const frame = (md, name) => name.length + 2 * md.path.length + 100
  const notes = []
  const shelf = result.lessons_shelf
  const shelfLines = shelf
    ? ["", `## Your shelved lessons (${shelf.path})`, "", `${shelf.count} ${shelf.count === 1 ? "lesson is" : "lessons are"} on this shelf. Call task_focus for lessons related to your task, or read this file for the full list. Newest topics: ${topicList(shelf.topics)}.`]
    : []
  // Room for the AGENTS.md files and the shelf before anything else, so the shortening falls on the task list.
  let room = BOOT_TEXT_MAX_CHARS - size(lines) - size(tail) - size(shelfLines) - BOOT_NOTE_CHARS
  for (const [md, name] of files) room -= md.text.length + frame(md, name)
  let shown = middle
  if (size(middle) > Math.max(room, 0)) {
    room -= SHORTENED_MARK_CHARS
    let used = 0
    let kept = 0
    while (kept < middle.length && used + middle[kept].length + 1 <= room) used += middle[kept++].length + 1
    shown = [...middle.slice(0, kept), `[Shortened here: ${middle.length - kept} more lines of tasks, deliveries, pull requests and repos not shown. Call desk_status for all of them.]`]
    notes.push(`shortened the task list (${middle.length - kept} lines not shown)`)
  }
  lines.push(...shown, ...tail)
  // The host's own copy of the desk's file is already in the model's instructions: say so in a line, not a second copy. The first line lets the model check that it really is there (a host can be started without custom instructions).
  if (hostHasDeskFile) {
    const first = (result.agents_md.text.split(/\r?\n/u).find((line) => line.trim() !== "") ?? "").trim().slice(0, 80)
    lines.push("", `AGENTS.md (${result.agents_md.path}) binds this session; your host loaded it${first ? ` (it begins \`${first}\`)` : ""}, else read it.`)
  }
  // Only when even the status, instructions and AGENTS.md files do not fit are the files cut, and that is said too.
  let left = BOOT_TEXT_MAX_CHARS - size(lines) - size(shelfLines) - BOOT_NOTE_CHARS - files.reduce((total, [md, name]) => total + frame(md, name), 0)
  const cuts = []
  // The person's own file keeps its floor here too, so when both files do not fit the desk's file is cut first.
  const personText = result.agents_md && result.person_agents_md ? result.person_agents_md.text.replace(/\n+$/u, "") : ""
  const reserve = Math.min(personText.length, PERSON_AGENTS_MIN_BYTES)
  for (const [md, name] of files) {
    let text = md.text.replace(/\n+$/u, "")
    let { truncated } = md
    const room = Math.max(left - (md === result.agents_md ? reserve : 0), 0)
    if (text.length > room) {
      const end = text.lastIndexOf("\n", room)
      text = text.slice(0, Math.max(end, 0))
      truncated = true
    }
    left -= text.length
    // A heading, not a fence: the file's own text may hold any fence or rule line.
    lines.push("", `## ${name} (${md.path}); its rules bind this session`, "", text)
    if (truncated) {
      const bytes = Buffer.byteLength(text, "utf8")
      lines.push("", `[Cut after ${bytes} of ${md.bytes} bytes: read the rest at ${md.path}]`)
      cuts.push(`${md.path} (${bytes} of ${md.bytes} bytes shown)`)
    }
  }
  lines.push(...shelfLines)
  if (cuts.length > 0) notes.push(`cut ${cuts.join(" and ")}`)
  if (notes.length > 0) lines.splice(1, 0, `Session start ${notes.join(" and ")}, to stay within ${AGENTS_MD_CAP_BYTES / 1024} KB of AGENTS.md and ${BOOT_TEXT_MAX_CHARS} characters of output.${cuts.length > 0 ? " Read the rest of each file before relying on its rules." : ""}`)
  return `${lines.join("\n")}\n`
}
