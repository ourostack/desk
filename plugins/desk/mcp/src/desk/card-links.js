// The pull requests and issues a card's words name. Used when a card is opened (../tools/settled-links.js) and at session start (./delivered-waits.js).

import { nextStepText, withoutFences } from "./card-text.js"
import { extractMarkdownLinks } from "../util/markdown-links.cjs"

/** Read inline links by destination, not by a PR number or URL in the label or title. */
export function linkTargets(text) {
  if (!text.includes("](")) return text
  let result = ""
  let from = 0
  for (const { form, destination, uses } of extractMarkdownLinks(text).links) {
    if (form !== "inline" || uses[0].kind !== "link") continue
    const { start, end } = uses[0]
    result += (start === from && from > 0 ? " " : text.slice(from, start)) + destination
    from = end
  }
  return result + text.slice(from)
}

// A comment, thread or review cites a PR rather than naming it as work. Stop before the next URL, even without a space.
const CITATION = /https:\/\/(?:www\.)?github\.com\/[^/\s?#()]+\/[^/\s?#()]+\/pull\/\d+(?:[/?](?:(?!https?:\/\/)[^#\s<>`"])*)?#(?:issuecomment-|discussion_r|pullrequestreview-)\d+/giu
export const withoutPullRequestCitations = (text) => text.replace(CITATION, " ")

// A URL, `owner/repo#12`, or a bare `#12` (two digits or more, so "#1 priority" is not one), read as a full link with that number on the same card, else as the card's only repository's.
const LINK = /(?:https:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/|(?<![\w./-])([\w-]+)\/([\w.-]+)#)(\d+)|(?<![\w./#&-])#(\d{2,})\b/giu
const REPO = /^(?:https:\/\/(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:\/])?([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/iu
// A dated entry says what was true that day, so what happened since does not make it wrong.
const DATED = /^\s*[-*]\s+\**\d{4}-\d\d-\d\d\b/u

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

/** Every distinct pull request and issue the card's current words name, in order, as `{ links: [{ owner, name, number }], unnamed: ["#12"] }`; `unnamed` are bare numbers on a card without exactly one GitHub repository. For a part of a card, `whole` is all of it, so a number it links in full elsewhere is known; the card's own repository comes first. */
export function linksIn(content, repos, whole = content) {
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
  const linked = new Map()
  for (const [, urlOwner, urlName, owner = urlOwner, name = urlName, number, bare] of currentText(whole).matchAll(LINK)) {
    if (bare === undefined) linked.set(Number(number), [...(linked.get(Number(number)) ?? []), { owner, name }])
  }
  const unnamed = []
  for (const number of bares) {
    const own = linked.get(number)?.find(({ owner, name }) => known.has(`${owner}/${name}`.toLowerCase())) ?? linked.get(number)?.[0]
    if (own !== undefined) add(own.owner, own.name, number)
    else if (known.size === 1) for (const { owner, name } of known.values()) add(owner, name, number)
    else unnamed.push(`#${number}`)
  }
  return { links: [...links.values()], unnamed }
}
