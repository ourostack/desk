// Show what has changed since the card was written. Opening a card checks its pull requests and issues in one request.
// Opening or updating it also checks Actions runs linked from open steps. A run result never sets a step's state.

import { nextStepText, withoutFences } from "../desk/card-text.js"
import { readStepLinks } from "../desk/step-delivery.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { commandRunner } from "../runtime/boot.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ghChildEnv } from "./delivery-gate.js"

const TIMEOUT_MS = 2000
// On a busy machine `gh` can take half a minute. A run's lookup goes on this long after the reply, for the next one to use.
const LATE_MS = 60_000
const STILL_ASKING = "GitHub is slow to answer, so Desk is still asking. Open the card again in a minute."
const EARLIER = "GitHub hasn't answered this time, so this is its answer at `seen_at`. It doesn't show whether the run was started again since."
const githubReader = (gh, env) => gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) })
// A URL, `owner/repo#12`, or a bare `#12` (two digits or more, so "#1 priority" is not one), read as a full link with that number on the same card, else as the card's only repository's.
const LINK = /(?:https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/|(?<![\w./-])([\w-]+)\/([\w.-]+)#)(\d+)|(?<![\w./#&-])#(\d{2,})\b/giu
const REPO = /^(?:https:\/\/(?:www\.)?github\.com\/)?([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/iu
// A dated entry says what was true that day, so what happened since does not make it wrong.
const DATED = /^\s*[-*]\s+\**\d{4}-\d\d-\d\d\b/u
const NOTE = "GitHub says these have merged or closed. Go by this, not by the card: if a sentence or step still treats one as open, fix it with task_update `correct`."

// The card's words that claim to be true now: its next step, then its body without the progress log and other dated entries.
function currentText(content) {
  const kept = [nextStepText(content) ?? ""]
  let past = false
  let log = false
  for (const line of withoutFences(content).split("\n")) {
    if (/^#{1,2}\s/u.test(line)) log = /^##\s+Progress log\s*$/iu.test(line)
    past = DATED.test(line) || (past && /^\s+\S/u.test(line))
    if (!log && !past) kept.push(line)
  }
  return kept.join("\n")
}

const cardRepos = (repos) => new Map((Array.isArray(repos) ? repos : []).map((repo) => REPO.exec(repo?.url ?? repo?.name ?? "")).filter(Boolean).map(([, owner, name]) => [`${owner}/${name}`.toLowerCase(), { owner, name }]))

/** Every distinct pull request and issue the card's current words name, in order, as `{ links: [{ owner, name, number }], unnamed: ["#12"] }`; `unnamed` are bare numbers on a card without exactly one GitHub repository. */
export function linksIn(content, repos) {
  const known = cardRepos(repos)
  const links = new Map()
  const add = (owner, name, number) => {
    const key = `${owner}/${name}#${number}`.toLowerCase()
    if (!links.has(key)) links.set(key, { owner, name, number })
  }
  const bares = new Set()
  for (const [, urlOwner, urlName, owner = urlOwner, name = urlName, number, bare] of currentText(content).matchAll(LINK)) {
    if (bare === undefined) add(owner, name, Number(number))
    else bares.add(Number(bare))
  }
  // A number the card also links in full is that link, not one in the card's own repository.
  const linked = new Set([...links.values()].map(({ number }) => number))
  const unnamed = []
  for (const number of bares) {
    if (linked.has(number)) continue
    if (known.size === 1) for (const { owner, name } of known.values()) add(owner, name, number)
    else unnamed.push(`#${number}`)
  }
  return { links: [...links.values()], unnamed }
}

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
