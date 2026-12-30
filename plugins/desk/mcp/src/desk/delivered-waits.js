// Cards still waiting on an issue that another worker's change has closed. Nothing tells the first worker, so session start asks GitHub about
// the issue each open card is for and those its words wait on, and lists the ones that closed after a change the card doesn't name (ourostack/desk#4336).
//
// Only facts are listed: when the issue closed and which pull requests had merged by then. Whether they meet the card's conditions is for the
// worker to read, so nothing here changes a card. An issue closed with no merged pull request behind it isn't listed: that shows no delivery.

import { blockerOf, stepsOf } from "./active-tasks.js"
import { linksIn } from "./card-links.js"
import { nextStepText } from "./card-text.js"

const SHOWN = 10
const PULLS_SHOWN = 3
const ISSUES_AT_ONCE = 100
const BUDGET_MS = 10_000

export const DELIVERED_FIX = "Somebody's change landed after these cards were written. After what the operator asked for, take each of yours: read those pull requests and the issue's last comments against the card's own conditions. A pull request that only mentions the issue delivers nothing. With task_update, end only the wait that was met, keep every condition that wasn't, and name on the card each pull request you read, which takes it off this list. The issue being closed doesn't show that a checkout or other copy the card names is safe to remove. If an open session has the card, message it instead."

const keyOf = ({ owner, name, number }) => `${owner}/${name}#${number}`.toLowerCase()

// "After #12 and #15 land, rebuild #20" waits on the first two: the links from a waiting word to the end of its clause.
const SENTENCE_END = /(?<=[.;!?])\s+/u
const WAITING = /\b(?:after|once|until|when|waits?|waiting|awaiting|blocked|pending|depends on)\b/iu
const CLAUSE_END = /[,:]\s+(?!(?:(?:and|or)\s+)?(?:#\d|https:|[\w-]+\/[\w.-]+#\d))/u

function waitingWords(text) {
  return text.split(SENTENCE_END).flatMap((sentence) => {
    const word = WAITING.exec(sentence)
    return word === null ? [] : [sentence.slice(word.index).split(CLAUSE_END)[0]]
  }).join("\n")
}

// What stands above the card's first heading and next step says what the task is for, and the first issue it links is the task's own. Later ones are context.
const opening = (body) => body.split(/^(?:#{1,6}\s|\*\*Next step:\*\*)/mu)[0]

/** The issues or pull requests an open card is for or waits on, as links: the first its opening names, then those in its blocker, its blocked steps and its next step's waits. */
export function waitedLinks(body, repos) {
  const reasons = [blockerOf(body), ...(stepsOf(body).steps?.blocked ?? []).map(({ reason }) => reason)]
  const waits = [...reasons, waitingWords(nextStepText(body) ?? "")].join("\n\n")
  const links = [...linksIn(opening(body), repos).links.slice(0, 1), ...linksIn(waits, repos).links]
  return [...new Map(links.map((link) => [keyOf(link), link])).values()]
}

// One request for up to 100 links. A link GitHub can't show makes gh exit 1 with the others' answers still on stdout; null when there is no answer at all.
async function ask(links, fields, runner, timeoutMs) {
  const query = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { ... on Issue { ${fields} } } }`)
  try {
    const { data } = JSON.parse((await runner(["api", "graphql", "--hostname", "github.com", "-f", `query={ ${query.join(" ")} }`], { timeoutMs })).stdout)
    return links.map((link, index) => ({ link, issue: data[`l${index}`]?.issueOrPullRequest ?? {} }))
  } catch {
    return null
  }
}

const PULL = "... on PullRequest { number state mergedAt repository { nameWithOwner } }"
const LANDED = `closedAt closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { ${PULL} } } timelineItems(last: 50, itemTypes: [CROSS_REFERENCED_EVENT]) { nodes { ... on CrossReferencedEvent { source { ${PULL} } } } }`

// The merged pull requests behind a closed issue: those GitHub says closed it, else those that name it and had merged by then, since many issues are closed by hand.
function landedPulls({ closedAt, closedByPullRequestsReferences: closers, timelineItems: mentions }) {
  const shown = (pulls) => [...new Map(pulls.map(({ number, repository, mergedAt }) => [`${repository.nameWithOwner}#${number}`, mergedAt]))].map(([pull, merged]) => ({ pull, merged }))
  const closed = closers.nodes.filter(({ state }) => state === "MERGED")
  if (closed.length > 0) return { closed_by: shown(closed) }
  return { named_by: shown(mentions.nodes.map(({ source }) => source).filter((source) => source?.state === "MERGED" && source.mergedAt <= closedAt)) }
}

/**
 * What landed for the issues among `links`, as `{ landed: Map(key -> { closed, closed_by? | named_by? }), pending: [line] }`. The first request asks only
 * which are closed as completed, and the second only about those, so a desk whose issues are open costs one small request.
 */
export async function landedIssues({ links, runner, budgetMs = BUDGET_MS, now = Date.now }) {
  const landed = new Map()
  const until = now() + budgetMs
  const askAll = async (all, fields) => {
    const unique = [...new Map(all.map((link) => [keyOf(link), link])).values()]
    const groups = Array.from({ length: Math.ceil(unique.length / ISSUES_AT_ONCE) }, (_, index) => unique.slice(index * ISSUES_AT_ONCE, (index + 1) * ISSUES_AT_ONCE))
    return Promise.all(groups.map((group) => ask(group, fields, runner, Math.max(1, until - now()))))
  }
  const states = await askAll(links, "state stateReason")
  const closed = states.flatMap((answers) => answers ?? []).filter(({ issue }) => issue.state === "CLOSED" && issue.stateReason === "COMPLETED")
  const details = await askAll(closed.map(({ link }) => link), LANDED)
  for (const { link, issue } of details.flatMap((answers) => answers ?? [])) {
    if (issue.closedAt) landed.set(keyOf(link), { closed: `${issue.closedAt.slice(0, 16)}Z`, ...landedPulls(issue) })
  }
  const unanswered = [...states, ...details].includes(null)
  return { landed, pending: unanswered ? ["issues that open tasks wait on: GitHub didn't answer for all of them, so a change that landed for one may be missing here"] : [] }
}

// Whether the card already names the pull request, by link or number.
const names = (body, pull) => new RegExp(`(?:#|/pull/)${pull.split("#")[1]}\\b`, "u").test(body)

/** `{ count, cards: [{ card, issue, closed, closed_by? | named_by? }], fix }` for the open cards (`[{ card, created, updated, body, repos }]`) with a change they don't name that landed after they were written, those untouched longest first, or null. */
export function deliveredWaits(cards, landed) {
  const found = []
  for (const { card, created, body, repos } of [...cards].sort((a, b) => a.updated - b.updated)) {
    for (const link of waitedLinks(body, repos)) {
      const { closed, ...by } = landed.get(keyOf(link)) ?? {}
      const [how, pulls] = Object.entries(by)[0] ?? [null, []]
      const unread = pulls.filter(({ pull, merged }) => Date.parse(merged) >= created && !names(body, pull)).map(({ pull }) => pull)
      if (unread.length > 0) found.push({ card, issue: `${link.owner}/${link.name}#${link.number}`, closed, [how]: unread })
    }
  }
  return found.length === 0 ? null : { count: found.length, cards: found, fix: DELIVERED_FIX }
}

/** The session-start lines for `deliveredWaits`. With a named task (`only`, the path of its card), only its own. */
export function deliveredLines(waits, only = null) {
  const cards = (waits?.cards ?? []).filter(({ card }) => only === null || `${card}/task.md` === only)
  if (cards.length === 0) return []
  const listed = (pulls) => `${pulls.slice(-PULLS_SHOWN).join(", ")}${pulls.length > PULLS_SHOWN ? ` and ${pulls.length - PULLS_SHOWN} earlier` : ""}`
  const line = ({ card, issue, closed, closed_by: closers, named_by: namers }) => `- ${card}: ${issue} closed ${closed}${closers ? ` by ${listed(closers)}` : `. Merged before that and naming it: ${listed(namers)}`}`
  return ["", `Cards whose issue closed after a change landed (${cards.length}): ${waits.fix}`, ...cards.slice(0, SHOWN).map(line), ...(cards.length > SHOWN ? [`- and ${cards.length - SHOWN} more, listed as these are dealt with`] : [])]
}
