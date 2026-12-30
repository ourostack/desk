// Cards still waiting on an issue that somebody else's change has closed. Nothing tells the first worker, so session start asks GitHub about the
// issues each open card is for or waits on, and lists those that closed after the card was written (ourostack/desk#4336).
//
// Only facts are listed: when the issue closed, and by what or after which merged pull requests. Whether that meets the card's conditions is for
// the worker to read, so nothing here changes a card. An issue closed with no merged change behind it isn't listed: that shows no delivery.
// Out of reach here: a wait on a pull request alone and a bare number on a card without exactly one GitHub repository (the reply that opens the
// card, ../tools/settled-links.js, covers both), a merge over an hour after a close by hand, mentions before the newest 50, and, on a desk of one person,
// a card that this same start's sync brought in (the next start lists it).

import { blockerOf, stepsOf } from "./active-tasks.js"
import { linksIn } from "./card-links.js"
import { LABEL_LINE, withoutFences } from "./card-text.js"

const SHOWN = 10
const CHANGES_SHOWN = 3
const ISSUES_AT_ONCE = 100
// On a busy machine `gh` alone takes seconds to start, and that is where several workers share a desk. Boot itself waits no longer than it says there.
const BUDGET_MS = 30_000
// Somebody closing an issue by hand can be a little ahead of the merge.
const CLOSED_EARLY_MS = 60 * 60_000

export const DELIVERED_FIX = "What these cards wait for may be done. After what the operator asked for, take each card you or an earlier session of yours worked on. Take another only when neither your host's list of sessions nor an entry from the last day in the card shows somebody at work on it. For each, read the changes below and the issue's last comments against the card's own conditions. A pull request that only mentions the issue may have delivered nothing. Then use task_update: end only the wait that was met, keep every condition that wasn't, and add one `note` that starts with `Landed:` and names each change shown for the card, such as `Landed: acme/widgets#51 ran the seal check; acme/widgets#52 only mentions it.` That takes the card off this list. Finish the card only when all its conditions are met. A closed issue doesn't show that a checkout or other copy the card names is safe to remove. If somebody else is at work on the card, message them instead."

const keyOf = ({ owner, name, number }) => `${owner}/${name}#${number}`.toLowerCase()

const introduces = (text) => /:\**$/u.test(text)
// The card's sentences without fenced code, each with the headings it stands under, what introduces it ("Wait for these:", for the list or the
// paragraph below it and for a list under one of its items), whether it belongs to the next step, and the day of a dated entry.
function sentencesOf(body) {
  const found = []
  let path = [], headings = 0, lead = null, nested = null, open = null
  const close = () => {
    if (open === null) return
    const { indent, inner, step: own = false, day, text } = open
    const by = open.led && (indent !== undefined || lead?.listed === false) ? (nested ?? lead) : null
    const step = own || by?.step === true
    const parts = text.split(/(?<=[.;!?])\s+/u).map((part) => ({ text: part, path, headings, lead: by?.text ?? "", step, day, entry: text }))
    found.push(...parts)
    const last = parts.at(-1).text
    const next = introduces(last) ? { text: `${by?.text ?? ""} ${last}`, step, indent, listed: false } : null
    if (indent === undefined) [lead, nested] = [next, null]
    else {
      nested = next ?? nested
      // The latest item that isn't inside another: what is indented as far as its words is still inside the list.
      if (lead !== null && (lead.listed === false || indent <= lead.listed.indent)) lead.listed = { indent, inner }
    }
    open = null
  }
  const raw = body.split(/\r?\n/u)
  for (const [index, line] of withoutFences(body).split("\n").entries()) {
    // A code block is what its line introduced, not the text below it. One inside a list's item leaves the list going; one outside ends it.
    const [, fence] = line === "" ? (/^(\s*)(?:`{3}|~{3})/u.exec(raw[index]) ?? []) : []
    if (fence !== undefined) {
      close()
      if (lead !== null && (lead.listed === false || fence.length < lead.listed.inner)) [lead, nested] = [null, null]
    }
    const [, marks, name] = /^(#{1,6})\s+(.*)$/u.exec(line) ?? []
    const [, space, words] = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/u.exec(line) ?? []
    if (marks !== undefined) {
      close()
      path = [...path.filter(({ level }) => level < marks.length), { level: marks.length, name }]
      headings += 1
      open = { text: name }
      close()
      lead = null
    } else if (words !== undefined) {
      close()
      if (nested !== null && space.length <= nested.indent) nested = null
      open = { led: true, indent: space.length, inner: line.length - words.length, text: words, day: /^\**(\d{4}-\d\d-\d\d)\b/u.exec(words)?.[1] }
    } else if (line.trim() === "") close()
    else {
      const starts = LABEL_LINE.test(line) || line.startsWith("|")
      if (starts) close()
      if (open === null) open = { led: !starts, step: /^\*\*Next step:\*\*/u.test(line), text: line.trim() }
      else open.text += ` ${line.trim()}`
    }
  }
  close()
  return found
}

// What stands above the card's first section, and a section that says what the task is, name the issues the task is for. An issue set apart
// ("unlike #13 and #14", "#40 is out of scope") isn't one, nor is what a heading or a label such as "Out of scope:" introduces.
const PURPOSE = /^(?:(?:outcome|goal|summary|task|issue|request|scope)\b|(?:outcomes|goals|tasks|issues|requests)(?:\W*$|\s+(?:and|&)\s))/iu
const NOT_PURPOSE = /^(?:notes?|resources?|related|references?|background|history)\b/iu
const ASIDE = /\b(?:unlike|out of scope|see also|similar to|compared? (?:to|with)|not part of)\b/iu
const ASIDE_LEAD = new RegExp(`${ASIDE.source}[^,;]*:\\**$`, "iu")
const REF = String.raw`(?:\[[^\]\n]*\]\([^)\s]*\)|https://github\.com/[\w./-]*\d|[\w./-]*#\d+)`
const SET_APART = [
  new RegExp(String.raw`(?:${REF}\s+and\s+)?${REF}\s+(?:is|are)\s+(?:out of scope|not part of)\b`, "giu"),
  // "Unlike #10, #12 needs no valve" sets only #10 apart: a comma goes on with the list only when it ends in "and #13," or with the sentence.
  new RegExp(String.raw`${ASIDE.source}(?:(?!${REF})[^,;()])*\(?${REF}(?:(?:\s*,\s*${REF})*\s*,?\s+(?:and|or)\s+${REF}(?=\s*(?:[,;.)]|$))|(?:\s*,\s*${REF})+(?=\s*(?:[;.)]|$))|(?:\s+(?:and|or)\s+${REF})*)`, "giu"),
]
const withoutAsides = (text) => SET_APART.reduce((left, aside) => left.replace(aside, " "), text)
function purpose(sentences) {
  const says = ({ path, headings }) => headings === 0 || (headings === 1 && path[0].level === 1) || path.some(({ level, name }, index) => PURPOSE.test(name) && (level > 1 || path.length === 1) && !path.slice(index + 1).some((part) => NOT_PURPOSE.test(part.name) || ASIDE.test(part.name)))
  return sentences.filter((sentence) => !sentence.step && sentence.day === undefined && says(sentence) && !ASIDE_LEAD.test(sentence.lead)).map(({ text }) => withoutAsides(text))
}

// "Not blocked on #12, but waiting for #15" waits on #15 only.
const WAITING = /\b(?:after|once|until|when|waits?|waiting|awaiting|blocked|pending|depends on)\b/iu
const NOT_WAITING = /\b(?:no longer|not|never|stopped|don['’]t|needn['’]t)\s+(?:need to\s+)?(?:wait|waiting|blocked|pending)\b[^,;]*/giu
const nextWaits = (sentences) => sentences.filter(({ step }) => step).map(({ text, lead }) => [text, lead].map((words) => words.replace(NOT_WAITING, ""))).filter((words) => words.some((part) => WAITING.test(part))).map(([text]) => text)

/** The issues or pull requests an open card is for or waits on, as links: those that say what the task is, then those in its blocker, its pause reason, its blocked steps and its next step's waits. */
export function waitedLinks({ body, repos, pause }) {
  const sentences = sentencesOf(body)
  const reasons = (stepsOf(body).steps?.blocked ?? []).map(({ reason }) => reason)
  return linksIn([...purpose(sentences), blockerOf(body) ?? "", pause, ...reasons, ...nextWaits(sentences)].join("\n"), repos, body).links
}

// The card's dated entries that say what landed, as DELIVERED_FIX asks, written since the issue closed. Nobody can truly write "Landed" of a change that
// hasn't merged, while any other words can name one that is still waited for. An entry has its writer's own date, up to 12 hours behind the close's.
const HALF_DAY_MS = 12 * 60 * 60_000
function landedSince(sentences, at) {
  const from = new Date(at - HALF_DAY_MS).toISOString().slice(0, 10)
  return sentences.filter(({ day, entry }) => day >= from && /^\W*\d{4}-\d\d-\d\d\W+landed\b/iu.test(entry)).map(({ text }) => text).join("\n")
}

// One request for up to 100 links. A link GitHub can't show makes gh exit 1 with the others' answers still on stdout; `missed` says an answer is missing for another reason.
async function ask(links, fields, runner, timeoutMs) {
  const query = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { ...F } }`)
  try {
    const { data, errors = [] } = JSON.parse((await runner(["api", "graphql", "--hostname", "github.com", "-f", `query=query { ${query.join(" ")} } ${fields}`], { timeoutMs, background: true })).stdout)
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

// Whether the card's text names the change, by link, `owner/repo#12` or commit, or by bare number when it is in the issue's own repository.
function names(text, change, issueRepo) {
  const [repo, number] = change.split("#")
  if (number === undefined) return text.includes(change.split("@")[1])
  const name = repo.replaceAll(".", "\\.")
  const forms = [String.raw`(?<![\w./-])${name}#${number}\b`, String.raw`github\.com/${name}/pull/${number}\b`, ...(repo.toLowerCase() === issueRepo.toLowerCase() ? [String.raw`(?<![\w./-])#${number}\b`] : [])]
  return new RegExp(forms.join("|"), "iu").test(text)
}

/**
 * `{ count, issues: [{ card, issue, closed, closed_by | named_by }], fix }` for the open cards (`[{ card, created, updated, body, repos, pause }]`) with
 * an issue that closed after they were written, those untouched longest first, or null. A card is done with an issue once its dated
 * entries say what every change shown for it did.
 */
export function deliveredWaits(cards, landed) {
  const issues = []
  for (const entry of [...cards].sort((a, b) => a.updated - b.updated)) {
    const sentences = sentencesOf(entry.body)
    for (const link of waitedLinks(entry)) {
      const { closed, ...by } = landed.get(keyOf(link)) ?? {}
      const changes = Object.values(by).flat()
      const at = Date.parse(closed)
      if (changes.length === 0 || at < entry.created) continue
      const read = entry.updated >= at ? landedSince(sentences, at) : ""
      if (changes.slice(0, CHANGES_SHOWN).every((change) => names(read, change, `${link.owner}/${link.name}`))) continue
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
  const line = ({ card, issue, closed, closed_by: closers, named_by: namers }) => `- ${card}: ${issue} closed ${closed}${closers ? ` by ${listed(closers)}` : `. Merged pull requests that mention it: ${listed(namers)}`}`
  return ["", `Cards whose issue closed after they were written (${only === null ? waits.count : 1}): ${waits.fix}`, ...issues.slice(0, SHOWN).map(line), ...(issues.length > SHOWN ? [`- and ${issues.length - SHOWN} more, listed as these are dealt with`] : [])]
}
