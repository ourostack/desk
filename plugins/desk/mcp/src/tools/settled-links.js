// What a card's words cannot know: which pull requests and issues it names have merged or closed. A step in the `## Steps` table is read
// from GitHub when the card is written (desk/step-delivery.js), but a sentence such as "wait for #12" stays as it was typed. So the tools
// that open one card (task_focus, desk_context) ask GitHub, in one request, and answer beside the card's text. Nothing is written.

import { nextStepText, withoutFences } from "../desk/card-text.js"
import { commandRunner } from "../runtime/boot.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ghChildEnv } from "./delivery-gate.js"

const TIMEOUT_MS = 2000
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

/**
 * `{ settled_links: { note, links } }` for a card that names a merged or closed pull request or issue, with `not_checked` naming those
 * nobody could look up; nothing for a card that names none, whose links are all open, or that is itself finished. Never throws.
 */
export async function settledLinks({ card, env = process.env, gh }) {
  const { status, repos } = card.data
  const { links, unnamed } = linksIn(card.content, repos)
  if (links.length + unnamed.length === 0 || status === "done" || status === "cancelled" || (gh === undefined && looksLikeNodeTestRunner(env))) return {}
  // istanbul ignore next -- every test hands its own runner.
  const run = gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) })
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
    settled_links: {
      ...(settled.length === 0 ? {} : { note: NOTE, links: settled }),
      ...(notChecked.length === 0 ? {} : { not_checked: `${notChecked.join("; ")}. Check before you rely on what the card says about them.` }),
    },
  }
}
