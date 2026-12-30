// Cards still waiting on an issue that somebody else's change has closed. Nothing tells the first worker, so session start asks GitHub about the
// issues each open card is for or waits on, and lists those that closed after the card was written (ourostack/desk#4336).
//
// Only facts are listed: when the issue closed, and by what or after which merged pull requests. Whether that meets the card's conditions is for
// the worker to read, so nothing here changes a card. An issue closed with no merged change behind it isn't listed: that shows no delivery.
// Left to the reply that opens the card (../tools/settled-links.js): a bare number on a card with several repositories, and a wait on a pull request alone.

import { blockerOf, stepsOf } from "./active-tasks.js"
import { linksIn } from "./card-links.js"
import { nextStepText } from "./card-text.js"

const SHOWN = 10
const CHANGES_SHOWN = 3
const ISSUES_AT_ONCE = 100
// On a busy machine `gh` alone takes seconds to start, and that is where several workers share a desk.
const BUDGET_MS = 15_000
// Somebody closing an issue by hand can be a little ahead of the merge.
const CLOSED_EARLY_MS = 60 * 60_000

export const DELIVERED_FIX = "These issues closed after the cards were written, so what a card waits for may be done. After what the operator asked for, take each card that is yours: read the changes below and the issue's last comments against the card's own conditions. A pull request that only mentions the issue may have delivered nothing. Then use task_update: end only the wait that was met, keep every condition that wasn't, and say in `next_step` or a `note` what you read, with the pull request's number, which takes the card off this list. Finish the card only when all its conditions are met. A closed issue doesn't show that a checkout or other copy the card names is safe to remove. If another open session has the card, message it instead."

const keyOf = ({ owner, name, number }) => `${owner}/${name}#${number}`.toLowerCase()

// What stands above the card's first section, and a section that says what the task is, name the issues the task is for.
const PURPOSE = /^##\s+(?:outcome|goal|task|issue|request|scope)\b/iu
function purpose(body) {
  const [first, ...sections] = body.replace(/^\*\*Next step:\*\*(?:.+\n?)*/mu, "").split(/^(?=##\s)/mu)
  return [first, ...sections.filter((section) => PURPOSE.test(section))].join("\n")
}

const WAITING = /\b(?:after|once|until|when|waits?|waiting|awaiting|blocked|pending|depends on)\b/iu
const NOT_WAITING = /\b(?:no longer|not|stopped) (?:waiting|blocked|pending)\b/iu
const waitingSentences = (text) => text.split(/(?<=[.;!?])\s+/u).filter((sentence) => WAITING.test(sentence) && !NOT_WAITING.test(sentence))

/** The issues or pull requests an open card is for or waits on, as links: those that say what the task is, then those in its blocker, its pause reason, its blocked steps and its next step's waits. */
export function waitedLinks({ body, repos, pause = "" }) {
  const reasons = (stepsOf(body).steps?.blocked ?? []).map(({ reason }) => reason)
  const waits = [purpose(body), blockerOf(body) ?? "", pause, ...reasons, ...waitingSentences(nextStepText(body) ?? "")]
  return [...new Map(waits.flatMap((text) => linksIn(text, repos, body).links).map((link) => [keyOf(link), link])).values()]
}

// One request for up to 100 links. A link GitHub can't show makes gh exit 1 with the others' answers still on stdout; `missed` says an answer is missing for another reason.
async function ask(links, fields, runner, timeoutMs) {
  const query = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { ...F } }`)
  try {
    const { data, errors = [] } = JSON.parse((await runner(["api", "graphql", "--hostname", "github.com", "-f", `query=query { ${query.join(" ")} } ${fields}`], { timeoutMs })).stdout)
    return { answers: links.map((link, index) => ({ link, issue: data[`l${index}`]?.issueOrPullRequest ?? {} })), missed: errors.some(({ type }) => type !== "NOT_FOUND") }
  } catch {
    return { answers: [], missed: true }
  }
}

const STATE = "fragment F on Issue { state stateReason }"
const LANDED = `fragment P on PullRequest { number state mergedAt repository { nameWithOwner } }
fragment F on Issue { closedAt
closing: timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { closer { ...P ... on Commit { abbreviatedOid committedDate repository { nameWithOwner } associatedPullRequests(first: 3) { nodes { ...P } } } } } } }
linked: closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ...P } }
mentions: timelineItems(last: 50, itemTypes: [CROSS_REFERENCED_EVENT]) { nodes { ... on CrossReferencedEvent { source { ...P } } } } }`

// GitHub leaves null where the account can't see something.
const nodes = (list) => (list?.nodes ?? []).filter(Boolean)
const merged = (pulls) => pulls.filter((pull) => pull?.state === "MERGED")
const newestFirst = (pulls) => [...new Set(pulls.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).map(({ number, repository }) => `${repository.nameWithOwner}#${number}`))]

// What closed the issue this time, else the merged pull requests linked to it or naming it, since many issues are closed by hand.
function landedChanges({ closedAt, closing, linked, mentions }) {
  const closer = nodes(closing)[0]?.closer
  const closers = newestFirst(merged([closer, ...nodes(closer?.associatedPullRequests)]))
  if (closers.length > 0) return { closed_by: closers }
  if (closer?.abbreviatedOid) return { closed_by: [`${closer.repository.nameWithOwner}@${closer.abbreviatedOid}`] }
  const known = merged([...nodes(linked), ...nodes(mentions).map(({ source }) => source)])
  return { named_by: newestFirst(known.filter(({ mergedAt }) => Date.parse(mergedAt) <= Date.parse(closedAt) + CLOSED_EARLY_MS)) }
}

/**
 * What landed for the issues among `links`, as `{ landed: Map(key -> { closed, closed_by | named_by }), pending: [line] }`. The first request asks only
 * which are closed as completed, and the second only about those, so a desk whose issues are open costs one small request.
 */
export async function landedIssues({ links, runner, budgetMs = BUDGET_MS, now = Date.now }) {
  const until = now() + budgetMs
  let missed = false
  const askAll = async (all, fields) => {
    const groups = Array.from({ length: Math.ceil(all.length / ISSUES_AT_ONCE) }, (_, index) => all.slice(index * ISSUES_AT_ONCE, (index + 1) * ISSUES_AT_ONCE))
    const replies = await Promise.all(groups.map((group) => ask(group, fields, runner, Math.max(1, until - now()))))
    missed ||= replies.some((reply) => reply.missed)
    return replies.flatMap(({ answers }) => answers)
  }
  const states = await askAll([...new Map(links.map((link) => [keyOf(link), link])).values()], STATE)
  const closed = states.filter(({ issue }) => issue.state === "CLOSED" && issue.stateReason === "COMPLETED").map(({ link }) => link)
  const details = (await askAll(closed, LANDED)).filter(({ issue }) => issue.closedAt)
  return {
    landed: new Map(details.map(({ link, issue }) => [keyOf(link), { closed: issue.closedAt, ...landedChanges(issue) }])),
    pending: missed ? ["issues that open tasks wait on: GitHub didn't answer for all of them, so one that has closed may be missing here"] : [],
  }
}

// Whether the card names the change, by link, `owner/repo#12`, commit or bare number.
function names(body, change) {
  const [repo, number] = change.split("#")
  if (number === undefined) return body.includes(change.split("@")[1])
  return new RegExp(`(?:(?<![\\w./-])|(?<![\\w./-])${repo.replaceAll(".", "\\.")})#${number}\\b|github\\.com/${repo.replaceAll(".", "\\.")}/pull/${number}\\b`, "iu").test(body)
}

/**
 * `{ count, issues: [{ card, issue, closed, closed_by | named_by }], fix }` for the open cards (`[{ card, created, updated, body, repos, pause }]`) with
 * an issue that closed after they were written, those untouched longest first, or null. A card is done with an issue once it has been updated since and
 * names one of the changes. Naming alone isn't enough, because a card can name the pull request it waits for.
 */
export function deliveredWaits(cards, landed) {
  const issues = []
  for (const entry of [...cards].sort((a, b) => a.updated - b.updated)) {
    for (const link of waitedLinks(entry)) {
      const { closed, ...by } = landed.get(keyOf(link)) ?? {}
      const changes = Object.values(by).flat()
      const at = Date.parse(closed)
      if (changes.length === 0 || at < entry.created || (entry.updated >= at && changes.some((change) => names(entry.body, change)))) continue
      issues.push({ card: entry.card, issue: `${link.owner}/${link.name}#${link.number}`, closed: `${closed.slice(0, 16)}Z`, ...by })
    }
  }
  return issues.length === 0 ? null : { count: new Set(issues.map(({ card }) => card)).size, issues, fix: DELIVERED_FIX }
}

/** The session-start lines for `deliveredWaits`. With a named task (`only`), only its own. */
export function deliveredLines(waits, only = null) {
  const issues = (waits?.issues ?? []).filter(({ card }) => only === null || card === only)
  if (issues.length === 0) return []
  const listed = (changes) => `${changes.slice(0, CHANGES_SHOWN).join(", ")}${changes.length > CHANGES_SHOWN ? ` and ${changes.length - CHANGES_SHOWN} older` : ""}`
  const line = ({ card, issue, closed, closed_by: closers, named_by: namers }) => `- ${card}: ${issue} closed ${closed}${closers ? ` by ${listed(closers)}` : ` by hand. Merged pull requests that mention it: ${listed(namers)}`}`
  return ["", `Cards with an issue that has closed since (${only === null ? waits.count : 1}): ${waits.fix}`, ...issues.slice(0, SHOWN).map(line), ...(issues.length > SHOWN ? [`- and ${issues.length - SHOWN} more, listed as these are dealt with`] : [])]
}
