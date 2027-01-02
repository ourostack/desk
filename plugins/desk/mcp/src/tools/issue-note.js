// Tell whoever saves a card which issues and pull requests `work` now leaves to the card (docs/work.md).

import { isDeepStrictEqual } from "node:util"
import { shownRepos } from "../desk/active-tasks.js"
import { nextStepText } from "../desk/card-text.js"
import { cardName, issuesHeldBy, refOf, unfinished, WORKED } from "../desk/held.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { reviewPulls, reviewsOf } from "../desk/review-pulls.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { readWait } from "../desk/waits.js"
import { commandRunner } from "../runtime/boot.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ghChildEnv } from "./delivery-gate.js"

const TIMEOUT_MS = 2000
const OWN = "the card's own"

const cardOf = ({ data, content }) => ({ status: data.status, rows: readSteps(content).rows ?? null, next: nextStepText(content), repos: shownRepos(data.repos) })
const lower = (ref) => ref.toLowerCase()

/** What GitHub says of each `owner/repo#number`, null for one it can't show. Empty when it doesn't answer. */
async function readRefs(refs, run) {
  const fields = refs.map((ref, index) => {
    const [, owner, name, number] = /^(.+)\/(.+)#(\d+)$/u.exec(ref)
    return `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { __typename ... on Issue { state } ... on PullRequest { state headRefName closingIssuesReferences(first: 5) { nodes { number repository { nameWithOwner } } } } } }`
  })
  try {
    // One link GitHub can't show makes gh exit 1, with the others' answers still on stdout.
    const { data } = JSON.parse((await run(["api", "graphql", "--hostname", "github.com", "-f", `query={ ${fields.join(" ")} }`], { timeoutMs: TIMEOUT_MS })).stdout)
    return new Map(refs.map((ref, index) => [ref, data[`l${index}`]?.issueOrPullRequest ?? null]))
  } catch {
    return new Map()
  }
}

function pullNote(previous, current, refs, branches) {
  const known = new Map([...refs].map(([ref, node]) => [lower(ref), node]))
  // An unread companion might be an issue or another pull request. Don't infer that a wait was for the card's own review.
  const complete = ({ names }) => names.every((ref) => known.get(lower(ref)))
  const definite = (rows) => new Set([...reviewPulls(rows.filter(complete), known), ...reviewPulls(rows, new Map())])
  const had = definite(previous)
  const has = definite(current)
  const uncertain = previous.filter((row) => !complete(row)).flatMap(({ names }) => names.map(lower))
  const changed = current.filter((row) => !previous.some((old) => isDeepStrictEqual(old, row)))
  const open = []
  const unread = []
  for (const ref of new Set(changed.flatMap(({ names }) => names.map(lower)))) {
    const node = known.get(ref)
    if (had.has(ref) || (node && (node.__typename !== "PullRequest" || node.state !== "OPEN"))) continue
    if (has.has(ref) && !uncertain.includes(ref)) open.push(ref)
    else if (has.has(ref) || changed.some((row) => !complete(row) && row.names.some((name) => lower(name) === ref))) unread.push(ref)
  }
  if (!open.length && !unread.length && !branches.length) return {}
  const said = [
    ...(open.length ? [`This card now has ${open.join(" and ")} in review. \`work\` opens no separate agent for ${open.length === 1 ? "it" : "them"}, even while the card is paused.`] : []),
    ...(unread.length ? [`GitHub didn't answer in full. For ${unread.join(" and ")}, \`work\` may leave an open pull request to this card.`] : []),
    ...(branches.length ? [`If ${branches.join(" or ")} is on this card's branch, \`work\` opens no separate agent for it now that the card is open again.`] : []),
  ]
  if (open.length || unread.length) said.push(`To wait instead, use \`task_update\` and name the pull request only in the wait, for example \`Waits for ${open[0] ?? unread[0]} to merge\`. A pull request on the card's own branch stays with it.`)
  return { pull_note: said.join(" ") }
}

/**
 * `issue_note` and `pull_note` for the open work this save gives the card, in one GitHub read.
 * Cards are `{ data, content }`. GitHub is asked only when the card newly has something that could be one.
 */
export async function issueNote({ before, after, env = process.env, gh, now = Date.now() }) {
  if (gh === undefined && looksLikeNodeTestRunner(env)) return {}
  if (TERMINAL_STATES.includes(after.data.status)) return {}
  const was = before && !TERMINAL_STATES.includes(before.data.status) ? cardOf(before) : null
  const is = cardOf(after)
  if (was && WORKED.includes(was.status) === WORKED.includes(is.status) && isDeepStrictEqual(unfinished(was), unfinished(is))) return {}
  const added = (refs, sure = () => true, branch) => {
    const had = new Set((was ? issuesHeldBy(was, { refs, now, branch }) : []).filter(sure).map(lower))
    return [...new Map(issuesHeldBy(is, { refs, now, branch }).filter((ref) => !had.has(lower(ref))).map((ref) => [lower(ref), ref])).values()]
  }
  // Until GitHub says which issues a pull request fixes, nobody can tell whether a step that waited for one had the issues it named.
  const waits = (row) => (row.waits ?? []).flatMap(({ ref }) => (ref?.includes("#") ? [ref] : []))
  const sure = new Set((was ? unfinished(was) : []).filter((row) => waits(row).length === 0).flatMap(({ names }) => names.map(lower)))
  const maybe = added(new Map(), (ref) => sure.has(lower(ref)))
  const previous = was ? reviewsOf(was) : []
  const current = reviewsOf(is)
  const reviews = isDeepStrictEqual(previous, current) || !current.some(({ names }) => names.length) ? [] : [...previous, ...current].flatMap(({ names }) => names)
  const reopened = before && !was ? [...unfinished(is), readWait(is.next, is.repos[0]?.name)].flatMap((row) => [...row.names, ...waits(row)]) : []
  if (maybe.length === 0 && reviews.length === 0 && reopened.length === 0) return {}
  const refs = await readRefs([...new Set([...maybe, ...reviews, ...reopened, ...[was, is].filter(Boolean).flatMap(unfinished).flatMap(waits)])], gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) }))
  const has = added(refs)
  const open = has.filter((ref) => refs.get(ref)?.__typename === "Issue" && refs.get(ref).state === "OPEN")
  const links = new Set([...lower(after.content).matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gu)].map(([, repo, number]) => `${repo}#${number}`))
  const unread = has.filter((ref) => !refs.get(ref) && !links.has(lower(ref)))
  // `work` knows which branch is the card's own, and this doesn't. A pull request on a branch `work` made for no issue it fixes may be the card's.
  const own = new Map([...refs].map(([ref, node]) => [ref, /^card-[\da-f]{12}$/u.test(node?.headRefName) && !node.closingIssuesReferences.nodes.some((issue) => cardName(refOf(issue)) === node.headRefName) ? { ...node, headRefName: OWN } : node]))
  const branches = [...new Set(reopened.filter((ref) => !own.get(ref) || (own.get(ref).headRefName === OWN && own.get(ref).state === "OPEN")))]
  const pulls = pullNote(previous, current, refs, branches)
  const perhaps = added(own, undefined, OWN).filter((ref) => own.get(ref)?.__typename === "Issue" && own.get(ref).state === "OPEN" && !open.includes(ref))
  const said = [
    ...(open.length > 0 ? [`This card has ${open.join(" and ")} now, so \`work\` opens no agent for ${open.length === 1 ? "it" : "them"}.`] : []),
    ...(unread.length > 0 ? [`GitHub didn't say what ${unread.join(" and ")} ${unread.length === 1 ? "is" : "are"}. ${unread.length === 1 ? "If it's an open issue, it" : "Any open issue among them"} belongs to this card now, and \`work\` opens no agent for it.`] : []),
    ...(perhaps.length > 0 ? [`If the pull request a step waits for is this card's own, this card has ${perhaps.join(" and ")} now, and \`work\` opens no agent for ${perhaps.length === 1 ? "it" : "them"}.`] : []),
  ]
  if (said.length === 0) return pulls
  const where = (is.rows ?? []).some(({ state }) => !SETTLED.includes(state)) ? "a step's evidence" : "the next step"
  return { ...pulls, issue_note: `${said.join(" ")} If this card won't do that work, end ${where} with \`Waits for ${[...open, ...unread, ...perhaps][0]} to close\`, or leave the number out, and the issue stays in line for an agent of its own.` }
}
