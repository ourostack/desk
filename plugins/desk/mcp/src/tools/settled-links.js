// Show what has changed since the card was written. Opening a card checks its pull requests and issues in one request.
// That answer and local evidence also give an overlap hint. Focused creation only checks local evidence; it needn't wait for GitHub.
// Opening or updating it also checks Actions runs linked from open steps. A run result never sets a step's state.

import { cardRepos, currentText, linksIn } from "../desk/card-links.js"
import { nextStepText } from "../desk/card-text.js"
import { openResources } from "../desk/resources.js"
import { readStepLinks } from "../desk/step-delivery.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { isCredentialLike } from "../factory/credential.js"
import { githubRepoOfRemote } from "../factory/desk-visibility.js"
import { readRemotes } from "../util/git-config-file.js"
import { commandRunner } from "../runtime/boot.js"
import { fastGitAnswer } from "../runtime/fast-refs.js"
import { localWorktrees, recentWork, reviewBranch, worktreeNotice } from "../runtime/other-sessions.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ghChildEnv } from "./delivery-gate.js"

const TIMEOUT_MS = 2000
const INTAKE_LINKS = 5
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

export async function settledLinks(input) {
  return (await cardLinkDetails(input)).answer
}

async function lookup(links, env, gh, intake) {
  if (links.length === 0) return null
  const run = githubReader(gh, env)
  const head = "headRefName headRepository { nameWithOwner }"
  const linked = `closedByPullRequestsReferences(first: 3) { nodes { state number ${head} repository { nameWithOwner } } }`
  const fields = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { __typename ... on PullRequest { state closedAt ${intake ? head : ""} } ... on Issue { state closedAt ${intake && index < INTAKE_LINKS ? linked : ""} } } }`)
  try {
    // One link GitHub cannot show makes gh exit 1, with the others' answers still on stdout.
    return JSON.parse((await run(["api", "graphql", "--hostname", "github.com", "-f", `query={ ${fields.join(" ")} }`], { timeoutMs: TIMEOUT_MS })).stdout).data
  } catch {
    return null
  }
}

const reviewOnly = text => /^(?:review|re-review|audit|verify|verification|validate|validation|watch|monitor|wait for|check on)\b/iu.test(text)
function handoff(text) {
  const work = /^(?:handed (?:off )?to|assigned to|delegated (?:[\w-]+ )?to|handoff:)\s+([^,;.\n]+)/iu.exec(text)?.[1]
  return Boolean(work && !/\b(?:review(?:er)?|audit|verify|verification|validate|validation|me|you)\b/iu.test(work))
}

/** Only the newest task-log entry, already read by the caller. Never echo a session id or the handoff text. */
function logHandoff(latest, env) {
  const entry = /^(\d{4}-\d\d-\d\d \d\d:\d\d): Child session: ([\w.:-]+)\s+(.+)$/su.exec(latest ?? "")
  if (!entry || entry[2] === (env.COPILOT_AGENT_SESSION_ID || env.AGENCY_SESSION_ID)) return undefined
  // An imperative alone is not an assignment. Here the log explicitly names the child it went to.
  if (!handoff(entry[3]) && !/^(?:implement|(?:build|fix) (?:the|a|an))\s+\S/iu.test(entry[3])) return undefined
  if (!recentWork(Date.parse(entry[1].replace(" ", "T")))) return undefined
  return "The latest task log records a handoff. Confirm who is building it and coordinate before editing."
}

// Only offer a draft for a distinct, locally resolvable tip. The caller compares the actual change and decides whether to share.
function worktreeComparison(local, { track, slug }) {
  if (![track, slug].every(name => typeof name === "string" && /^[a-z0-9-]{1,48}$/u.test(name) && !isCredentialLike(name))) return undefined
  const tip = branch => fastGitAnswer(local.current, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`])?.stdout.trim()
  let own
  return branch => {
    own ??= tip(local.branch) ?? ""
    if (!own) return undefined
    const peer = tip(branch)
    if (!peer || peer === own) return undefined
    const log = `Deferring to ${peer.slice(0, 12)}. I volunteer to verify.`
    return `\`git diff HEAD...${peer} --\` omits uncommitted work. Edit only confirmed independent work. Coordinate partial, empty, failed or unclear diffs. Verified duplicate? Don't redo or adopt it; if you volunteer and may share: \`task_update\` ${JSON.stringify({ track, slug, log })}`
  }
}

function beforeEditing({ card, task, links, data, local, env }) {
  const next = nextStepText(card.content) ?? ""
  if (reviewOnly(next) || reviewOnly(card.data.title) || reviewBranch(local?.branch)) return undefined
  const repo = githubRepoOfRemote(readRemotes(local?.current)?.remotes.origin?.trim() || null)?.toLowerCase()
  const stores = cardRepos(card.data.repos)
  const keys = text => linksIn(text, card.data.repos, card.content).links.map(({ owner, name, number }) => `${owner}/${name}#${number}`.toLowerCase())
  const targets = new Set(keys(next))
  const comparisons = new Set(next.split(/(?<=[.!?;])\s+|,\s*(?=using\b|compare\b|for comparison\b)/iu)
    .filter(clause => /\b(?:for comparison|comparison only|compare (?:with|to|against))\b/iu.test(clause))
    .map(keys).filter(refs => refs.length === 1).flat())
  const explicit = new Set(Array.from(currentText(card.content).matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/giu), m => `${m[1].toLowerCase()}#${m[2]}`))
  const issues = []
  let linked
  for (const [index, { owner, name, number }] of links.slice(0, INTAKE_LINKS).entries()) {
    const item = data?.[`l${index}`]?.issueOrPullRequest
    const store = `${owner}/${name}`
    const key = `${store}#${number}`.toLowerCase()
    if (stores.size && !stores.has(store.toLowerCase())) continue
    if (comparisons.has(key) || (targets.size && !targets.has(key))) continue
    const issue = item ? item.__typename === "Issue" && item.state === "OPEN" : explicit.has(key)
    if (issue && store.toLowerCase() === repo) issues.push(String(number))
    if (item?.state !== "OPEN") continue
    const pulls = item.__typename === "PullRequest" ? [{ ...item, number }] : item.closedByPullRequestsReferences?.nodes
    if (!Array.isArray(pulls)) continue
    for (const pr of pulls) {
      if (pr?.state !== "OPEN" || !Number.isSafeInteger(pr.number) || pr.number < 1 || typeof pr.headRefName !== "string" || reviewBranch(pr.headRefName)) continue
      if (pr.repository && String(pr.repository.nameWithOwner).toLowerCase() !== store.toLowerCase()) continue
      if (local && pr.headRefName === local.branch && String(pr.headRepository?.nameWithOwner ?? store).toLowerCase() === repo) continue
      linked ??= `Open pull request ${store}#${pr.number} is linked to this task. Check its changes and coordinate before editing if they overlap.`
      if (targets.size === 1) return linked
    }
  }
  if (local) {
    const resources = openResources(card.content, { undecided: true })
    const slug = stores.has(repo) ? task.slug : ""
    const notice = worktreeNotice({ ...local, now: Date.now(), repo, issues, slug, resources, compare: worktreeComparison(local, task) })
    if (notice) return notice
  }
  const fallback = logHandoff(task.latest, env) ?? linked
  if (card.data.updated && !recentWork(new Date(card.data.updated).getTime())) return fallback
  const rows = readSteps(card.content).rows ?? []
  const words = new Set(next.toLowerCase().match(/[a-z0-9-]+/gu))
  const named = rows.filter(row => words.has(row.id))
  const step = named.length === 1 ? named[0] : rows.length === 1 ? rows[0] : null
  if (step?.state === "in progress" && !reviewOnly(step.id) && /^task:[\w.-]+\/[\w.-]+$/u.test(step.evidence) && step.evidence !== `task:${task.track}/${task.slug}`) {
    return `The card marks ${step.id} as delegated. Confirm who is building it and coordinate before editing that step.`
  }
  if (handoff(next)) {
    return "The next step records a handoff. Confirm who is building it and coordinate before editing."
  }
  return fallback
}

/**
 * One bounded GitHub read for settled links and, on intake, a possible overlap. Missing evidence never grants clearance.
 * `unchecked` keeps the references nobody could look up apart from their explanation, so a budgeted reply can show the names alone.
 */
export async function cardLinkDetails({ card, env = process.env, gh, task, inspect }) {
  const { status, repos } = card.data
  if (TERMINAL_STATES.includes(status)) return { answer: {} }
  const { links, unnamed } = linksIn(card.content, repos)
  const ask = !task?.creating && (gh !== undefined || !looksLikeNodeTestRunner(env))
  const project = links.length || repos?.length || card.content.includes("## Resources") ? task?.launchCwd : null
  const [data, runs, local] = await Promise.all([
    ask ? lookup(links, env, gh, task) : null,
    ask ? stepRuns(card.content, { env, gh }) : {},
    localWorktrees(project, inspect),
  ])
  const notice = task && beforeEditing({ card, task, links, data, local, env })
  const { unchecked, ...issues } = ask ? settledIssues(links, unnamed, data) : {}
  return { answer: { ...(notice ? { before_editing: notice } : {}), ...issues, ...runs }, unchecked }
}

function settledIssues(links, unnamed, data) {
  const settled = []
  const unknown = []
  for (const [index, { owner, name, number }] of links.entries()) {
    const item = data?.[`l${index}`]?.issueOrPullRequest
    const shown = `${owner}/${name}#${number}`
    if (!item || (item.state !== "OPEN" && typeof item.closedAt !== "string")) unknown.push(shown)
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
