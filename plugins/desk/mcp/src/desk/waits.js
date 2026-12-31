// What a step or a next step waits for, in the words cards use. The last sentence says it: `Waits for owner/repo#12 to merge` (or `to close`,
// or `to be released in v2-*`), `Waits for 2027-01-05`, several joined by `and`, or `Look again by: 2027-01-05T10:00Z`.
// A wait Desk can't read is no wait: the work is ready, and whoever takes it does it or puts the wait in words Desk can read.

const TIME = String.raw`(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?))?(?: ?(?:Z|UTC))?`
const LOOK_AGAIN = new RegExp(String.raw`\blook again by:? ${TIME}(?![\w:+])`, "giu")
const DATE = new RegExp(`^${TIME}$`, "iu")
const REF = /([\w.-]+\/[\w.-]+)?#(\d+)/gu
const REF_WAIT = /^([\w.-]+\/[\w.-]+)?#(\d+)(?: to (?:be )?(?:merged?|(closed?)|(released) in (\S+)))?$/iu

const timeOf = ([, day, hours = "00:00"]) => Date.parse(`${day}T${hours}Z`)
const plain = (text) => text
  .replace(/\s*\(was: .*\)$/su, "")
  .replace(/\[[^\]]*\]\(([^)\s]+)\)/gu, "$1")
  .replace(/<?https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?:[/?#][^\s,;>)]*)?>?(?=[\s.,;)]|$)/gu, "$1#$2")
  .replace(/\*\*|`|(?<=^|\s)\*/gu, "").replace(/\s+/gu, " ").trim()
const refsOf = (text, repo) => [...text.matchAll(REF)].flatMap(([, named, number]) => (named ?? repo) ? [`${named ?? repo}#${number}`] : [])

/** The last `Look again by:` in `text`, in milliseconds, or null. */
export const lookAgainBy = (text) => [...plain(text).matchAll(LOOK_AGAIN)].map(timeOf).at(-1) || null

/**
 * `{ waits, names }`: `waits` is what `text` waits for, each `{ at }` in milliseconds or `{ ref, tag, closes }`, or null when it names no wait Desk can read.
 * `names` are the issues and pull requests the rest of the text names. `repo` is the `owner/repo` a bare `#12` belongs to.
 */
export function readWait(text, repo) {
  const own = /^[\w.-]+\/[\w.-]+$/u.test(repo ?? "") ? repo : undefined
  const words = plain(text ?? "")
  const at = Math.max(0, ...[...words.matchAll(/[.!?;]\s+/gu)].map((end) => end.index + end[0].length))
  const last = words.slice(at).replace(/\.$/u, "")
  const read = () => {
    const again = lookAgainBy(last)
    if (again !== null) return [{ at: again }]
    const asked = /^waits for (.+)$/iu.exec(last)
    const waits = asked?.[1].split(/,? and |, /u).map((part) => {
      const date = DATE.exec(part)
      if (date) return Number.isNaN(timeOf(date)) ? null : { at: timeOf(date) }
      const [, named = own, number, closes, , tag] = REF_WAIT.exec(part) ?? []
      return named && number ? { ref: `${named}#${number}`, ...(tag && { tag }), ...(closes && { closes: true }) } : null
    })
    return waits && !waits.includes(null) ? waits : null
  }
  const waits = read()
  return { waits, names: refsOf(waits ? words.slice(0, at) : words, own) }
}

/** When the last date in `waits` comes, if that is after `now`, or null. */
export const dateAhead = (waits, now) => {
  const last = Math.max(0, ...(waits ?? []).map((wait) => wait.at ?? 0))
  return last > now ? last : null
}
