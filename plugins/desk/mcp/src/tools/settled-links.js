// What a card's words cannot know: which pull requests and issues it names have merged or closed. A step in the `## Steps` table is read
// from GitHub when the card is written (desk/step-delivery.js), but a sentence such as "wait for #12" stays as it was typed. So the tools
// that open one card (task_focus, desk_context) ask GitHub, in one request, and answer beside the card's text. Nothing is written.

import { withoutFences } from "../desk/card-text.js"
import { commandRunner } from "../runtime/boot.js"
import { looksLikeNodeTestRunner } from "../runtime/test-state-guard.js"
import { ghChildEnv } from "./delivery-gate.js"

const TIMEOUT_MS = 3000
const LINK = /(?:https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/|(?<![\w./-])([\w-]+)\/([\w.-]+)#)(\d+)/giu
// A dated log entry says what was true that day, so what happened since does not make it wrong.
const DATED = /^\s*[-*]\s+\d{4}-\d\d-\d\d\b/u
const NOTE = "GitHub says these have merged or closed. Go by this, not by the card: if a sentence or step still treats one as open, correct it with task_update."

/** Every distinct pull request and issue the card names outside its dated entries, as `{ owner, name, number }`, in order. */
export function linksIn(content) {
  const found = new Map()
  for (const line of withoutFences(content).split("\n")) {
    if (DATED.test(line)) continue
    for (const [, urlOwner, urlName, owner = urlOwner, name = urlName, number] of line.matchAll(LINK)) {
      const key = `${owner}/${name}#${number}`.toLowerCase()
      if (!found.has(key)) found.set(key, { owner, name, number: Number(number) })
    }
  }
  return [...found.values()]
}

/**
 * `{ settled_links: { note, links } }` for a card that names a merged or closed pull request or issue, with `not_checked` naming those
 * GitHub did not answer for; nothing for a card that names none, whose links are all open, or that is itself finished. Never throws.
 */
export async function settledLinks({ content, status, env = process.env, gh }) {
  const links = linksIn(content)
  if (links.length === 0 || status === "done" || status === "cancelled" || (gh === undefined && looksLikeNodeTestRunner(env))) return {}
  // istanbul ignore next -- every test hands its own runner.
  const run = gh ?? commandRunner("gh", { env: ghChildEnv(env, process.platform) })
  const fields = links.map(({ owner, name, number }, index) => `l${index}: repository(owner: "${owner}", name: "${name}") { issueOrPullRequest(number: ${number}) { __typename ... on PullRequest { state closedAt } ... on Issue { state closedAt } } }`)
  let data
  try {
    // One link GitHub cannot show makes gh exit 1, with the others' answers still on stdout.
    data = JSON.parse((await run(["api", "graphql", "-f", `query={ ${fields.join(" ")} }`], { timeoutMs: TIMEOUT_MS })).stdout).data
  } catch {
    data = null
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
  if (settled.length === 0 && unknown.length === 0) return {}
  return {
    settled_links: {
      ...(settled.length === 0 ? {} : { note: NOTE, links: settled }),
      ...(unknown.length === 0 ? {} : { not_checked: `GitHub did not answer for ${unknown.join(", ")}; check before you rely on what the card says about them.` }),
    },
  }
}
