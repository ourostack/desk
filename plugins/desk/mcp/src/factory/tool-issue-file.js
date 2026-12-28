// Files one failure of a tool Ari's agents own as an issue on that tool's repo, where its issue drain picks it up.
// `friction_add` with `about: "system"` and `plugin: <tool>` calls this for every owned tool but Desk (Desk's own
// friction keeps its kaizen and desk-problem routes). The repos are public and the issue is a defect report with
// evidence. `friction_add` rewrites machine paths and email addresses, and shows the agent anything that looks like a
// credential, before it calls this.
//
// Every distinct failure is filed; none is held back by a count. The issue is labelled `tool-friction` and carries a
// fingerprint marker (a hash of the tool and the normalized title). The repo's open issues are read for it first; a match
// gets the new evidence as a comment and the result is `known` with its URL, so a repeat never opens a duplicate. A closed
// issue does not match: the failure came back, so it is filed again. One closed as a duplicate sends the evidence to the open
// issue that covers it, in whichever `ourostack` repo that is. A filed issue comes back with the open issues closest to
// it in meaning, for the agent to read: the marker finds only the same title, and the list never holds a filing back. Account: `chooseAccount`'s own pick (never a managed
// login, never one that cannot see the repo).
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/` files.

import { createHash } from "node:crypto"

import { chooseAccount, ghRunner } from "./flush.js"
import { normalizeTitle } from "./kaizen-file.js"
import { fileOnce, issueWithMarker, issuesClient } from "./store-issues.js"

// Every tool owned in `ourostack`, by the name an agent knows it by, with the repo its issue drain reads.
export const OWNED_TOOLS = Object.freeze({
  m365crawl: "ourostack/m365crawl",
  shepherd: "ourostack/shepherd",
  housesitter: "ourostack/housesitter",
  hackamore: "ourostack/hackamore",
  ouroboros: "ourostack/ouroboros",
  desk: "ourostack/desk",
  superpowers: "ourostack/desk",
})
const LABEL = "tool-friction"
const MARKER_PREFIX = "<!-- desk-tool-issue: "
// GitHub takes a title of 256 characters and a body of 65,536; the marker needs a little of that.
const MAX_TITLE = 256
const MAX_BODY = 65000

// GitHub allows 10 of these searches a minute on an account many agents share, so a refused or slow one means no list.
const CLOSEST = 5
const CLOSEST_FROM_REPO = 3
const CLOSEST_TIMEOUT_MS = 15000

const isOwnedTool = (name) => typeof name === "string" && Object.hasOwn(OWNED_TOOLS, name)

/** `ownedToolFor(name) -> string | null`: the owned tool a `plugin` value names; Desk's own parts (`desk-web`, `desk_status`) are Desk. */
export const ownedToolFor = (name) => {
  if (isOwnedTool(name)) return name
  return /^desk[-_]/u.test(name) ? "desk" : null
}

/** `toolIssueFingerprint(tool, title) -> string`: the 32 hex the issue's marker carries. */
export const toolIssueFingerprint = (tool, title) => createHash("sha256").update(`${tool}\n${normalizeTitle(title)}`).digest("hex").slice(0, 32)

/** `openCoveringIssue(client, { repo, fingerprint })`: where an earlier filing of this failure went when it was closed as a duplicate, or `undefined`. */
async function openCoveringIssue(client, { repo, fingerprint }) {
  try {
    const covering = await client.coveringIssue(fingerprint)
    return covering?.repo.split("/")[0] === repo.split("/")[0] ? covering : undefined
  } catch {
    return undefined
  }
}

/**
 * `closestOpenIssues(client, { repo, title }) -> [{ title, url }]`: GitHub's first five for the title across the organization,
 * then up to three in all from `repo`, whose covering issue often ranks below another repository's. Empty when the search fails.
 */
async function closestOpenIssues(client, { repo, title }) {
  // A quote, a bracket or OR turns the search by meaning off, a colon can make a word a filter, and a query much past 200 characters is refused.
  const words = title.replace(/[^\p{L}\p{N}_\s'.,/#-]|(?<!\S)-+|\b(?:AND|OR|NOT)\b/gu, " ").split(/\s+/u).filter(Boolean).join(" ").slice(0, 180)
  if (words === "") return []
  try {
    const found = await client.searchOpen(words)
    const first = found.slice(0, CLOSEST)
    const own = found.filter((issue) => issue.url?.startsWith(`https://github.com/${repo}/issues/`)).slice(0, CLOSEST_FROM_REPO)
    return [...new Set([...first, ...own])].map((issue) => ({ title: issue.title, url: issue.url }))
  } catch {
    return []
  }
}

/**
 * `fileToolIssue(env, { tool, title, body, runner, now }) -> { result, repo?, url?, body? }`. `result` is `filed`, `known`
 * (both with `url`; `known` means the open issue got the new evidence as a comment, and `filed` has `closest`, the open issues
 * nearest to it, when the search found any), or `not_filed` with `reason` (`unknown_tool`, `invalid_title`, `invalid_body`,
 * `no_suitable_account`, or the issues client's code) and, once the text is valid, a paste-ready `body`.
 * Never throws for a filing failure.
 */
export async function fileToolIssue(env, { tool, title, body, runner = ghRunner({ env }), now = Date.now }) {
  if (!isOwnedTool(tool)) return { result: "not_filed", reason: "unknown_tool" }
  const repo = OWNED_TOOLS[tool]
  if (typeof title !== "string" || title.trim() === "" || /[\r\n]/u.test(title) || title.length > MAX_TITLE) return { result: "not_filed", reason: "invalid_title", repo }
  if (typeof body !== "string" || body.trim() === "" || body.length > MAX_BODY) return { result: "not_filed", reason: "invalid_body", repo }
  const fingerprint = toolIssueFingerprint(tool, title)
  const marker = `${MARKER_PREFIX}${fingerprint} -->`
  const text = `${body.trimEnd()}\n\n${marker}\n`
  const pasteReady = `${title.trim()}\n\n${text}`
  const chosen = await chooseAccount({ store: repo, runner, now })
  if (chosen.result !== "account_found") return { result: "not_filed", reason: "no_suitable_account", repo, body: pasteReady }
  try {
    const auth = await runner(["auth", "token", "--user", chosen.account])
    const token = auth.code === 0 ? String(auth.stdout ?? "").trim() : ""
    if (token === "") return { result: "not_filed", reason: "no_suitable_account", repo, body: pasteReady }
    const client = issuesClient({ runner, repo, token })
    const known = { marker, label: LABEL, state: "open" }
    const existing = await issueWithMarker(client, known)
    if (existing !== undefined) {
      await client.createComment(existing.number, `The same failure again:\n\n${body.trimEnd()}`)
      return { result: "known", repo, url: existing.url }
    }
    const covering = await openCoveringIssue(client, { repo, fingerprint })
    if (covering !== undefined) {
      await issuesClient({ runner, repo: covering.repo, token }).createComment(covering.number, `The same failure again:\n\n${body.trimEnd()}`)
      return { result: "known", repo: covering.repo, url: covering.url }
    }
    // Asked before filing, so the new issue can't be in its own list.
    const closest = await closestOpenIssues(issuesClient({ runner, repo, token, timeoutMs: CLOSEST_TIMEOUT_MS }), { repo, title })
    const filed = await fileOnce(client, { title: title.trim(), body: text, labels: ["bug", LABEL] }, known)
    return { repo, ...filed, ...(filed.result === "filed" && closest.length > 0 ? { closest } : {}) }
  } catch (error) {
    if (typeof error.code === "string") return { result: "not_filed", reason: error.code, repo, body: pasteReady }
    throw error
  }
}
