// What a card's words cannot know: which pull requests and issues it names have merged or closed. A step in the `## Steps` table is read
// from GitHub when the card is written (desk/step-delivery.js), but a sentence such as "wait for #12" stays as it was typed. So the tools
// that open one card (task_focus, desk_context, focused creation) ask GitHub in one request. The same answer can point
// to open work before a second agent starts. Nothing here writes or declares a claim.

import { nextStepText, withoutFences } from "../desk/card-text.js"
import { readSteps } from "../desk/steps.js"
import { openResources } from "../desk/resources.js"
import { githubRepoOfRemote } from "../factory/desk-visibility.js"
import { readRemotes } from "../util/git-config-file.js"
import { commandRunner } from "../runtime/boot.js"
import { localWorktrees, reviewBranch, worktreeNotice } from "../runtime/other-sessions.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ghChildEnv } from "./delivery-gate.js"

const TIMEOUT_MS = 2000
const INTAKE_LINKS = 5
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

async function lookup(links, env, gh, intake) {
  if (links.length === 0 || (gh === undefined && looksLikeNodeTestRunner(env))) return null
  // istanbul ignore next -- every test hands its own runner.
  const run = gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) })
  const head = "headRefName headRepository { nameWithOwner }"
  const linked = `closedByPullRequestsReferences(first: 3) { nodes { state number ${head} repository { nameWithOwner } } }`
  const fields = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { __typename ... on PullRequest { state closedAt ${intake ? head : ""} } ... on Issue { state closedAt ${intake && index < INTAKE_LINKS ? linked : ""} } } }`)
  try {
    // One link GitHub cannot show makes gh exit 1, with the others' answers still on stdout.
    return JSON.parse((await run(["api", "graphql", "--hostname", "github.com", "-f", `query={ ${fields.join(" ")} }`], { timeoutMs: intake?.creating ? 500 : TIMEOUT_MS })).stdout).data
  } catch {
    return null
  }
}

const reviewOnly = (text) => /^(?:review|re-review|audit|verify|watch|monitor|wait for|check on)\b/iu.test(text)
const handoff = (text) => /^(?:handed (?:off )?to|assigned to|delegated to|handoff:)\s/iu.test(text) && !/\b(?:review(?:er)?|audit|verification|me|you)\b/iu.test(text)

/** Only the newest task-log entry, already read by the caller. Never echo a session id or the handoff text. */
function logHandoff(latest, env) {
  const entry = /^(?:\d{4}-\d\d-\d\d \d\d:\d\d: )?Child session: ([\w.:-]+)\s+(.+)$/su.exec(latest ?? "")
  if (!entry || entry[1] === env.COPILOT_AGENT_SESSION_ID || !handoff(entry[2])) return undefined
  return "The latest task log records a handoff. Confirm who is building it and coordinate before editing."
}

function beforeEditing({ card, task, links, data, local, env }) {
  const next = nextStepText(card.content) ?? ""
  if (reviewOnly(next) || reviewOnly(card.data.title) || reviewBranch(local?.branch)) return undefined
  const repo = githubRepoOfRemote(readRemotes(local?.current)?.remotes.origin ?? null)?.toLowerCase()
  const targets = new Set(linksIn(next, card.data.repos).links.map(({ owner, name, number }) => `${owner}/${name}#${number}`.toLowerCase()))
  const explicit = new Set(Array.from(currentText(card.content).matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/giu), m => `${m[1].toLowerCase()}#${m[2]}`))
  const issues = []
  for (const [index, { owner, name, number }] of links.slice(0, INTAKE_LINKS).entries()) {
    const item = data?.[`l${index}`]?.issueOrPullRequest
    const store = `${owner}/${name}`
    const key = `${store}#${number}`.toLowerCase()
    if (targets.size && !targets.has(key)) continue
    const issue = item ? item.__typename === "Issue" && item.state === "OPEN" : explicit.has(key)
    if (issue && store.toLowerCase() === repo) issues.push(String(number))
    if (item?.state !== "OPEN") continue
    const pulls = item.__typename === "PullRequest" ? [{ ...item, number }] : item.closedByPullRequestsReferences?.nodes ?? []
    for (const pr of pulls) {
      if (pr?.state !== "OPEN" || !Number.isSafeInteger(pr.number) || reviewBranch(pr.headRefName)) continue
      if (pr.repository && pr.repository.nameWithOwner?.toLowerCase() !== store.toLowerCase()) continue
      if (local && pr.headRefName === local.branch && (pr.headRepository?.nameWithOwner ?? store).toLowerCase() === repo) continue
      return `Open pull request ${store}#${pr.number} is linked to this task. Check its changes and coordinate before editing if they overlap.`
    }
  }
  if (local) {
    const resources = openResources(card.content)
    const slug = cardRepos(card.data.repos).has(repo) ? task.slug : ""
    const notice = worktreeNotice({ ...local, now: Date.now(), repo, issues, slug, resources })
    if (notice) return notice
  }
  const step = readSteps(card.content).rows?.find(row => row.state === "in progress" && !reviewOnly(row.id)
    && /^task:[\w.-]+\/[\w.-]+$/u.test(row.evidence) && row.evidence !== `task:${task.track}/${task.slug}`)
  if (step) return `The card marks ${step.id} as delegated. Confirm who is building it and coordinate before editing that step.`
  if (handoff(next)) {
    return "The next step records a handoff. Confirm who is building it and coordinate before editing."
  }
  return logHandoff(task.latest, env)
}

/** One bounded GitHub read for settled links and, on intake, a possible overlap. Missing evidence never grants clearance. */
export async function settledLinks({ card, env = process.env, gh, task, inspect }) {
  const { status, repos } = card.data
  if (status === "done" || status === "cancelled") return {}
  const { links, unnamed } = linksIn(card.content, repos)
  if (task?.creating) links.splice(INTAKE_LINKS)
  const offline = looksLikeNodeTestRunner(env)
  const [data, local] = await Promise.all([
    lookup(links, env, gh, task),
    localWorktrees(offline && !inspect ? null : task?.launchCwd, inspect),
  ])
  const result = {}
  if (task) {
    try {
      const notice = beforeEditing({ card, task, links, data, local, env })
      if (notice) result.before_editing = notice
    } catch {
      // An unreadable hint must not turn a successful creation into a failed write.
    }
  }
  if (gh === undefined && offline) return result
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
  if (settled.length + notChecked.length === 0) return result
  return {
    ...result,
    settled_links: {
      ...(settled.length === 0 ? {} : { note: NOTE, links: settled }),
      ...(notChecked.length === 0 ? {} : { not_checked: `${notChecked.join("; ")}. Check before you rely on what the card says about them.` }),
    },
  }
}
