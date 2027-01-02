// What a step or a next step waits for, in the words cards use. A sentence of its own says it: `Waits for owner/repo#12 to merge` (or `to close`,
// or `to be released in v2-*`), `Waits for https://github.com/owner/repo/actions/runs/34` to end, `Waits for 2027-01-05`, several joined by `and`, or `Look again by: 2027-01-05T10:00Z`, alone or after the others.
// A note in brackets may follow each: `Waits for #12 to merge (the API change) and #13 (its docs)`.
// A wait Desk can't read is no wait: the work is ready, and whoever takes it does it or puts the wait in words Desk can read.

import { linkTargets, withoutPullRequestCitations } from "./card-links.js"

const TIME = String.raw`(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?))?(?: ?(?:Z|UTC))?`
const LOOK_AGAIN = new RegExp(String.raw`\blook again by:? ${TIME}(?![\w:+])`, "giu")
const DATE = new RegExp(`^${TIME}$`, "iu")
const REF = /([\w.-]+\/[\w.-]+)?#(\d+)/gu
const githubRefs = (text) => text.replace(/<?https:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?:[/?#][^\s,;>)]*(?<![.!?]))?>?(?=[\s.,:;)!?]|$)/giu, "$1#$2")
const REF_WAIT = /^([\w.-]+\/[\w.-]+)?#(\d+)(?: to (?:be )?(?:merged?|(closed?)|(released) in (\S+)))?$/iu

const RUN = /^<?https:\/\/github\.com\/([\w.-]+\/[\w.-]+\/actions\/runs\/\d+)(?:[/?#][^\s>]*)?>?(?: to (?:end|finish))?$/iu

const timeOf = ([, day, hours = "00:00"]) => Date.parse(`${day}T${hours}Z`)
const plain = (text) => linkTargets(text.replace(/\s*\(was: .*\)$/su, ""))
  .replace(/\*\*|`|(?<=^|\s)\*/gu, "").replace(/\s+/gu, " ").trim()
// A note stays, and makes the wait unreadable, when dropping it could end the wait too early: it names an issue, link, date or time, or may add a condition or a next action.
const NOTE = /(?<![.!?;])\s+\(([^()]*)\)/gu
const NOTE_COUNTS = /#\d|https?:|\d{4}-\d\d-\d\d|\d:\d\d|(?:^|[.!?;])\s*(?:and|but|to)\b|\b(?:or|if|when|once|after|before|unless|until|only|plus|as well|whichever|then|closed?|released?)\b/iu
const cardNoteCounts = said => NOTE_COUNTS.test(said) || /\d\s*[ap]\.?m\b|\b(?:also|requires?|must|needs?|provided|noon|midnight|utc)\b/iu.test(said)
const withoutNotes = (text, card = false) => text.replace(NOTE, (note, said) => (card ? cardNoteCounts(said) : NOTE_COUNTS.test(said)) ? note : "")

// Keep references in examples visible as mentions, but don't take instructions from inside a quotation.
const QUOTED = /“[^”]*”|‘(?:[^’]|’(?=\w))*’|"[^"]*"|(?<!\w)'(?:[^']|'(?=\w))*'|`[^`]*`/gu
const cardText = text => text.replace(QUOTED, quote => quote.replace(/\*\*|`/gu, "").replace(/\b(?:waits\s+for|look\s+again\s+by)\b|[()]/giu, "…"))
const refsOf = (text, repo) => {
  const refs = githubRefs(withoutPullRequestCitations(text))
  return [...refs.matchAll(REF)].flatMap(([, named, number]) => (named ?? repo) ? [`${named ?? repo}#${number}`] : [])
}

/** The last `Look again by:` in `text`, in milliseconds, and where it begins and ends, or null. */
function lookAgain(text) {
  const match = [...text.matchAll(LOOK_AGAIN)].at(-1)
  const at = match && timeOf(match)
  return at ? { at, start: match.index, end: match.index + match[0].length } : null
}

// A note that survived withoutNotes may add a condition. Don't split it off or read examples inside it.
function cardSentences(words) {
  const sentences = []
  let start = 0
  let depth = 0
  for (const { 0: token, index } of words.matchAll(/[()]|[.!?] (?!\()|; /gu)) {
    if (token === "(") depth++
    else if (token === ")") {
      depth = Math.max(0, depth - 1)
      if (!depth && words[index + 1] === " " && /[.!?;]/u.test(words[index - 1])) {
        sentences.push(words.slice(start, index + 1))
        start = index + 2
      }
    } else if (depth === 0) {
      sentences.push(words.slice(start, index + 1))
      start = index + 2
    }
  }
  return [...sentences, words.slice(start)]
}

/**
 * `{ waits, names }`: `waits` is what `text` waits for, each `{ at }` in milliseconds or `{ ref, tag, closes, by }`, or null when it names no wait Desk can read.
 * A workflow run's `ref` is `owner/repo/actions/runs/34`.
 * All of them have to be over, or the time `by` has to come: `Waits for #12. Look again by: 2027-01-05` ends with whichever is first.
 * `names` are the issues and pull requests the rest of the text names. `repo` is the `owner/repo` a bare `#12` belongs to.
 * With `includeText`, `text` is just the wait Desk read, without the rest of the evidence.
 */
export function readWait(text, repo, { includeText = false } = {}) {
  return readWaitText(cardText(text ?? ""), repo, true, includeText)
}

function readWaitText(text, repo, card = false, includeText = false) {
  const own = /^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") ? repo : undefined
  const words = withoutNotes(plain(text), card)
  const lastSentence = (said) => Math.max(0, ...[...said.matchAll(/[.!?;]\s+/gu)].map((end) => end.index + end[0].length))
  const waitsFor = (said) => {
    const waits = /^waits for (.+?)\.?$/iu.exec(githubRefs(said))?.[1].split(/,? and |, /u).map((item, index) => {
      const part = card && index > 0 ? item.replace(/^waits for /iu, "") : item
      const date = DATE.exec(part)
      if (date) return Number.isNaN(timeOf(date)) ? null : { at: timeOf(date) }
      const run = RUN.exec(part)
      if (run) return { ref: run[1] }
      const [, named = own, number, closes, , tag] = REF_WAIT.exec(part) ?? []
      return named && number ? { ref: `${named}#${number}`, ...(tag && { tag }), ...(closes && { closes: true }) } : null
    })
    return waits && !waits.includes(null) ? waits : null
  }
  const again = lookAgain(words)
  const by = again && again.start >= lastSentence(words) ? again.at : null
  const before = by ? words.slice(0, again.start).replace(/[\s.,;(]*(?:\bor\s+)?$/iu, "") : words
  // Issue comments have their own line and adjacency rules. Never collect an earlier sentence from one.
  const sentences = card ? cardSentences(before) : [before.slice(lastSentence(before))]
  const waits = []
  const rest = []
  const waitText = []
  for (const sentence of sentences) {
    // After a full stop, only a completed aside can be dropped. A condition or time may qualify the wait.
    const said = card ? sentence.replace(/;$/u, "").replace(/(?<=[.!?]) \(([^()]*[.!?])\)$/u, (note, body) => cardNoteCounts(body) ? note : "") : sentence
    const list = waitsFor(said)
    if (list) {
      waits.push(...list)
      if (includeText) waitText.push(said)
    } else rest.push(sentence)
  }
  if (by && !waits.length) waits.push({ at: by })
  if (by && includeText) waitText.push(words.slice(again.start, again.end))
  const bounded = by ? waits.map(wait => wait.ref ? { ...wait, by } : { at: Math.min(wait.at, by) }) : waits
  return {
    waits: bounded.length ? bounded : null,
    names: refsOf(rest.join(" "), own),
    ...(waitText.length && { text: waitText.map((said, index) => index < waitText.length - 1 && !/[.!?]$/u.test(said) ? `${said}.` : said).join(" ") }),
  }
}

/** What the newest body waits for that has a readable `Waits for` line, read as in a card's step. In a body the last such line counts. */
function ownLine(bodies, repo) {
  for (const body of bodies.toReversed()) {
    const line = (body ?? "").split("\n").map(plain).findLast((one) => /^waits for /iu.test(one))
    const waits = line && readWaitText(line, repo).waits
    if (waits) return waits
  }
  return null
}

/**
 * The last `Look again by:` and its adjacent `Waits for`, in either order in the same body. Without a time in any body, a line of its own says it. Pass comments as separate bodies.
 * Such a line in a newer body replaces an older `Waits for` together with its time, and a time that had passed when that body was `written` (milliseconds, one for each body).
 */
export function readIssueWait(text, repo, written = []) {
  const said = [text].flat()
  const bodies = said.map((body) => withoutNotes(plain((body ?? "").replace(/\s*\n\s*/gu, ". "))))
  const last = bodies.findLastIndex((body) => lookAgain(body))
  if (last === -1) return ownLine(said, repo)
  const words = bodies[last]
  const again = lookAgain(words)
  const before = words.slice(0, again.start).replace(/[\s.,;(]*(?:\bor\s+)?$/iu, "")
  const prior = before.split(/[.!?;]\s+/u).at(-1)
  const after = words.slice(again.end).replace(/^[\s.,;]+/u, "").split(/[.!?;]\s+/u)[0]
  const wait = /^waits for /iu.test(prior) && readWaitText(prior, repo).waits ? words.slice(0, again.end) : `${after}. ${words.slice(again.start, again.end)}`
  const { waits } = readWaitText(wait, repo)
  const named = waits.some(({ ref }) => ref) || ownLine([said[last]], repo) !== null
  return ownLine(said.filter((_, index) => index > last && (named || written[index] > again.at)), repo) ?? waits
}

/** When the last date in `waits` comes, if that is after `now`, or null. */
export const dateAhead = (waits, now) => {
  const last = Math.max(0, ...(waits ?? []).map((wait) => wait.at ?? wait.by ?? 0))
  return last > now ? last : null
}
