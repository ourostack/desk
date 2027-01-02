// Show what has changed since the card was written. Opening a card checks its pull requests and issues in one request.
// Opening or updating it also checks Actions runs linked from open steps. A run result never sets a step's state.

import { promises as fs } from "node:fs"
import * as path from "node:path"
import { linksIn } from "../desk/card-links.js"
import { readStepLinks } from "../desk/step-delivery.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { readWait } from "../desk/waits.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { commandRunner } from "../runtime/boot.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { readInspectionGit } from "../runtime/git-inspection.js"
import { gitHubWaitsAhead } from "../runtime/work-ready.js"
import { ghChildEnv } from "./delivery-gate.js"
import { handedTo } from "./ready.js"
import { redactCredentialLikeText } from "../util/redact.js"

const TIMEOUT_MS = 2000
// On a busy machine `gh` can take half a minute. A run's lookup goes on this long after the reply, for the next one to use.
const LATE_MS = 60_000
const STILL_ASKING = "GitHub is slow to answer, so Desk is still asking. Open the card again in a minute."
const EARLIER = "GitHub hasn't answered this time, so this is its answer at `seen_at`. It doesn't show whether the run was started again since."
const githubReader = (gh, env) => gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) })
const NOTE = "GitHub says these have merged or closed. Go by this, not by the card: if a sentence or step still treats one as open, fix it with task_update `correct`."

export { linksIn }

// A sentence can end in a run link followed by a period. A suffix such as ".json" is part of a different path.
const RUN_LINK = /https:\/\/(?:www\.)?github\.com\/([\w-]+\/(?!\.{1,2}\/)[\w.-]+)\/actions\/runs\/([1-9]\d*)(?:\/(job|attempts)\/([1-9]\d*))?\/?(?=[?#]|[.,;:!]*(?:$|[\s'"`)\]>]))/giu
const ACTIVE = new Set(["queued", "in_progress", "pending", "requested", "waiting"])
const CONCLUSIONS = new Set(["success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped", "stale", "startup_failure"])

function runsIn({ id: step, state, evidence }) {
  if (SETTLED.includes(state)) return []
  const runs = new Map()
  for (const [, name, id, target, number] of evidence.matchAll(RUN_LINK)) {
    const repo = name.toLowerCase()
    const job = target?.toLowerCase() === "job"
    const suffix = target ? `/${target.toLowerCase()}/${number}` : ""
    const url = `https://github.com/${repo}/actions/runs/${id}${suffix}`
    const route = `/repos/${repo}/actions/${job ? `jobs/${number}` : `runs/${id}${suffix}`}`
    runs.set(url, { step, url, repo, id, job, number, route })
  }
  return [...runs.values()]
}

const sameId = (value, expected) => Number.isSafeInteger(value) && String(value) === expected

async function readRun(gh, { repo, id, job, number, route }) {
  let run
  try {
    const result = await gh(["api", "--hostname", "github.com", route], { timeoutMs: LATE_MS, background: true })
    if (result.code !== 0) return null
    run = JSON.parse(result.stdout)
  } catch {
    return null
  }
  if (job) {
    if (!sameId(run?.id, number) || !sameId(run.run_id, id) || typeof run.run_url !== "string" || run.run_url.toLowerCase() !== `https://api.github.com/repos/${repo}/actions/runs/${id}`) return null
  } else {
    if (!sameId(run?.id, id) || typeof run.repository?.full_name !== "string" || run.repository.full_name.toLowerCase() !== repo) return null
    if (number && !sameId(run.run_attempt, number)) return null
  }
  if (ACTIVE.has(run.status)) return { status: run.status }
  if (run.status !== "completed") return null
  return { status: "completed", conclusion: CONCLUSIONS.has(run.conclusion) ? run.conclusion : "unavailable" }
}

// By reader and then by URL: when it was last asked about (`turn`), the lookup under way (`pending`) and the last answer (`seen`), for as long as this process lives.
const lookups = new WeakMap()
let turns = 0

function lookupsOf(reader) {
  if (!lookups.has(reader)) lookups.set(reader, new Map())
  return lookups.get(reader)
}

function lookUp(known, gh, link) {
  const entry = known.get(link.url) ?? {}
  known.set(link.url, entry)
  entry.turn = turns += 1
  entry.pending ??= readRun(gh, link).then((answer) => {
    entry.pending = undefined
    if (answer !== null) entry.seen = { ...answer, seen_at: new Date().toISOString() }
    return answer
  })
  return entry.pending
}

// What to say about a link GitHub hasn't answered for this time.
function lastKnown({ seen, pending } = {}) {
  if (seen?.status === "completed") return { ...seen, note: EARLIER }
  const before = seen ? `It was ${seen.status} at ${seen.seen_at}. ` : ""
  const note = `${before}${pending ? STILL_ASKING : ""}`.trim()
  return { status: "unavailable", ...(note ? { note } : {}) }
}

/** Only finished or unchecked runs need attention. Keep the step and the link together even if the card body is cut short. */
export async function stepRuns(body, { env = process.env, gh, budgetMs = TIMEOUT_MS }) {
  if (!/\/actions\/runs\//iu.test(body) || (gh === undefined && looksLikeNodeTestRunner(env))) return {}
  const links = (readSteps(body).rows ?? []).flatMap(runsIn)
  if (links.length === 0) return {}
  const run = githubReader(gh, env)
  const known = lookupsOf(gh ?? commandRunner)
  // Only a few are asked about at once, so they take turns.
  const order = [...links].sort((a, b) => (known.get(a.url)?.turn ?? 0) - (known.get(b.url)?.turn ?? 0))
  const answers = await readStepLinks(order, (link) => lookUp(known, run, link), budgetMs)
  const shown = []
  for (const { step, url, job } of links) {
    const answer = answers.get(url) ?? lastKnown(known.get(url))
    if (!ACTIVE.has(answer.status)) shown.push({ step, url, ...(job ? { kind: "job" } : {}), ...answer })
  }
  return shown.length === 0 ? {} : { step_runs: shown }
}

const day = (at) => new Date(at).toISOString().replace("T00:00:00.000Z", "").replace(":00.000Z", "Z")
/** One wait in the words a card uses. */
const inWords = ({ at, ref, tag, closes }) => at !== undefined ? day(at) : `${ref.includes("/actions/runs/") ? `https://github.com/${ref}` : ref}${tag ? ` to be released in ${tag}` : closes ? " to close" : ""}`
/** Whether `other` still waits for all that `wait` did. A release comes after the merge, so a wait for the merge alone doesn't cover it. */
const covers = (wait, other) => wait.ref === undefined ? wait.at === other.at : wait.ref.toLowerCase() === other.ref?.toLowerCase() && (!wait.tag || wait.tag === other.tag)
const listed = (words) => words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`

function ago(at) {
  const minutes = Math.floor((Date.now() - at) / 60_000)
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"]
  return count < 1 ? "less than a minute ago" : `${count} ${unit}${count === 1 ? "" : "s"} ago`
}

// Git prints the whole card for each version, and its output is cut off at 1 MB.
const VERSIONS = 30
const VERSIONS_BYTES = 900_000

/** When each of `waits` was added to step `id`. Only the last week is read: in a big desk, a card's whole history takes Git seconds. */
async function addedAt(file, id, waits, oldRepo) {
  const added = new Map()
  const waitsIn = (lines, side) => {
    const row = readSteps(lines.filter((line) => line[0] === " " || line[0] === side).map((line) => line.slice(1)).join("\n")).rows?.find((one) => one.id === id)
    return (row && readWait(row.evidence, row.repo ?? oldRepo).waits) ?? []
  }
  try {
    const count = Math.max(1, Math.min(VERSIONS, Math.floor(VERSIONS_BYTES / (await fs.stat(file)).size)))
    // Only commits that changed the step's row are read. Each commit is compared with its own parent: after a merge, the next one in the log can be from another computer's line.
    const git = (args) => readInspectionGit(path.dirname(file), args, { timeoutMs: TIMEOUT_MS })
    const [shallow, { stdout }] = await Promise.all([git(["rev-parse", "--is-shallow-repository"]), git(["log", "--follow", "--since=7.days", "-n", String(count), `-G^[[:space:]]*\\|[[:space:]]*${id}[[:space:]]*\\|`, "--format=%x00%at", "--patch", "--unified=1000000", "--no-ext-diff", "--no-textconv", "--no-color", "--", path.basename(file)])])
    // Where a shallow copy's history starts, Git shows the whole card as new.
    if (shallow.stdout !== "false") return added
    for (const version of stdout.split("\0").slice(1)) {
      const lines = version.split("\n")
      const start = lines.findIndex((line) => line.startsWith("@@"))
      if (start < 0) continue
      const [had, has] = ["-", "+"].map((side) => waitsIn(lines.slice(start + 1), side))
      for (const wait of waits) {
        if (!added.has(wait) && has.some((one) => covers(wait, one)) && !had.some((one) => covers(wait, one))) added.set(wait, Number(lines[0]) * 1000)
      }
      if (added.size === waits.length) break
    }
  } catch {
    // Without a history to read, the answer leaves out when the wait was added.
  }
  return added
}

/** Say which waits a save took out. Compare the rows actually replaced and saved, including edits made with `correct` or `replace_section`. */
export async function droppedWaitNotes(before, after, { oldRepo, repo, env, gh, card, file, cardStatus }) {
  const prior = new Map(before.map((row) => [row.id, row]))
  const lost = []
  const now = Date.now()
  const workerCard = env.DESK_WORK_CARD?.endsWith(`/${card}`) ? env.DESK_WORK_CARD : undefined
  const handoffs = async (row) => {
    const active = []
    for (const ref of handedTo(row)) {
      if (ref === card) continue
      const status = await cardStatus(...ref.split("/")).catch(() => null)
      if (status && !TERMINAL_STATES.includes(status)) active.push(`task:${ref}`)
    }
    return active
  }
  for (const row of after) {
    const old = prior.get(row.id)
    if (!old || SETTLED.includes(row.state)) continue
    if (old.evidence === row.evidence && (old.repo ?? oldRepo) === (row.repo ?? repo)) continue
    const left = readWait(row.evidence, row.repo ?? repo).waits
    const working = row.state === "in progress"
    // A step that moved on without a wait was settled by its writer, unless work on it goes on.
    if (!left && !working && row.state !== old.state) continue
    const { waits, text, names } = readWait(old.evidence, old.repo ?? oldRepo, { includeText: true })
    const dated = left?.some(({ at, by }) => at !== undefined || by !== undefined)
    const pending = (waits ?? []).filter((wait) => (wait.at ?? wait.by ?? Infinity) > now)
      // A new date or a better wait replaces a date on its own. One taken from a list is lost.
      .filter((wait) => !left || (wait.ref === undefined ? waits.length > 1 && !dated : !left.some((one) => covers(wait, one))))
    const others = !left && working ? await handoffs(old) : []
    if ((!pending.length && !others.length) || (!left && (await handoffs(row)).length)) continue
    const reviews = old.state === "in review" ? names : []
    lost.push({ id: row.id, old, left, whole: !left && working, text: others.length ? others.join(" and ") : text, pending, others, reviews })
  }
  if (!lost.length) return []
  const onGitHub = ({ pending }) => pending.filter(({ ref }) => ref !== undefined)
  const links = lost.filter((row) => !row.others.length && onGitHub(row).length).map((row) => ({ url: row.id, row }))
  const run = githubReader(gh, env)
  const histories = lost.map(({ id, old, pending, others }) => others.length ? new Map() : addedAt(file, id, pending, old.repo ?? oldRepo))
  const answers = await readStepLinks(links, async ({ row }, remaining) => {
    if (!gh && looksLikeNodeTestRunner(env)) return null
    const until = Date.now() + remaining
    try {
      return await gitHubWaitsAhead({ pending: onGitHub(row), reviews: row.reviews }, async (args, { partial = false } = {}) => {
        const timeoutMs = until - Date.now()
        if (timeoutMs <= 0) throw Object.assign(new Error("Check the wait on GitHub: Desk ran out of time."), { code: "step_wait_timeout" })
        const response = await run(["api", ...args, "--hostname", "github.com"], { timeoutMs })
        if (response.code !== 0 && !partial) throw new Error(response.stderr)
        return JSON.parse(response.stdout)
      }, workerCard)
    } catch {
      return null
    }
  }, TIMEOUT_MS)
  const notes = await Promise.all(lost.map(async ({ id, left, whole, text, pending, others }, index) => {
    const asked = onGitHub({ pending })
    const ahead = new Map(asked.map((wait, at) => [wait, answers.get(id)?.[at] ?? null]))
    const open = pending.filter((wait) => ahead.get(wait) !== false)
    if (!open.length && !others.length) return []
    const unread = !others.length && open.some((wait) => ahead.get(wait) === null)
    const added = await histories[index]
    const when = (at) => at === undefined ? "" : ` (added ${ago(at)})`
    if (whole) {
      const unsure = unread && !open.some((wait) => ahead.get(wait) !== null) ? " Desk couldn't check whether that wait ended on GitHub." : ""
      const times = open.flatMap((wait) => added.get(wait) ?? [])
      const newest = times.length ? Math.max(...times) : undefined
      return [`Step "${id}" lost its wait: ${JSON.stringify(redactCredentialLikeText(text))}${when(newest)}.${unsure} Without a wait, Desk will open another worker when the card is ready. If still waiting, use task_update to make the wait the last sentence of step.evidence. Desk reads "Waits for owner/repo#12 to merge", "to close" or "to be released in v2-*", "Waits for https://github.com/owner/repo/actions/runs/34", "Waits for YYYY-MM-DD" (join waits with "and") or "Look again by: YYYY-MM-DDThh:mmZ". For a handoff, use "task:track/slug".`]
    }
    const groups = Map.groupBy(open, (wait) => when(added.get(wait)))
    const taken = [...groups].map(([said, waits]) => `${listed(waits.map(inWords))}${said}`).join("; ")
    const unsure = unread ? " Desk couldn't check on GitHub whether all of them are still open." : ""
    const it = open.length === 1 ? "it" : "them"
    const how = left ? `, in the "Waits for" sentence that ends step.evidence, joined with "and"` : `: end step.evidence with ${JSON.stringify(redactCredentialLikeText(text))}`
    return [`Your save took this out of what step "${id}" waits for: ${redactCredentialLikeText(taken)}.${unsure} If you didn't mean to, add ${it} back with task_update${how}. If you did, leave ${it} out.`]
  }))
  return notes.flat()
}

export async function settledLinks(input) {
  return (await cardLinkDetails(input)).answer
}

// Keep the unchecked references separate from their explanation so a budgeted reply can show the names alone.
export async function cardLinkDetails({ card, env = process.env, gh }) {
  if (TERMINAL_STATES.includes(card.data.status) || (gh === undefined && looksLikeNodeTestRunner(env))) return { answer: {} }
  const [{ unchecked, ...issues }, runs] = await Promise.all([
    settledIssues(card, env, gh),
    stepRuns(card.content, { env, gh }),
  ])
  return { answer: { ...issues, ...runs }, unchecked }
}

async function settledIssues(card, env, gh) {
  const { links, unnamed } = linksIn(card.content, card.data.repos)
  if (links.length + unnamed.length === 0) return {}
  const run = githubReader(gh, env)
  const fields = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { __typename ... on PullRequest { state closedAt } ... on Issue { state closedAt } } }`)
  let data = null
  try {
    // One link GitHub cannot show makes gh exit 1, with the others' answers still on stdout.
    if (links.length > 0) data = JSON.parse((await run(["api", "graphql", "--hostname", "github.com", "-f", `query={ ${fields.join(" ")} }`], { timeoutMs: TIMEOUT_MS })).stdout).data
  } catch {
    // Every link is then named as not checked.
  }
  const settled = []
  const unknown = []
  for (const [index, { owner, name, number }] of links.entries()) {
    const item = data?.[`l${index}`]?.issueOrPullRequest
    const shown = `${owner}/${name}#${number}`
    if (!item) unknown.push(shown)
    else if (item.state !== "OPEN") {
      const how = item.state === "MERGED" ? "merged" : item.__typename === "Issue" ? "issue closed" : "closed without merging"
      settled.push(`${shown} ${how} ${item.closedAt.slice(0, 16)}Z`)
    }
  }
  const notChecked = [
    ...(unknown.length === 0 ? [] : [`GitHub did not answer for ${unknown.join(", ")}`]),
    ...(unnamed.length === 0 ? [] : [`the card does not say which repository ${unnamed.join(", ")} is in`]),
  ]
  if (settled.length + notChecked.length === 0) return {}
  return {
    unchecked: [...unknown, ...unnamed],
    settled_links: {
      ...(settled.length === 0 ? {} : { note: NOTE, links: settled }),
      ...(notChecked.length === 0 ? {} : { not_checked: `${notChecked.join("; ")}. Check before you rely on what the card says about them.` }),
    },
  }
}
