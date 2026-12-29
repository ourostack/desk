// Cards that wait for a hold. Nothing tells a parked card that its hold is over, so the boot and desk_status list each one, in its own words, until its next step stops waiting (ourostack/desk#3718).

// "Hold" as a thing someone called, not the verb ("the conditions hold", "a release holds it").
const HOLD = String.raw`(?:on hold|(?:the|a|this|that|any|\w{1,40}['’]s?)\s+(?:[\w'’-]+[^\Ws]\s+|(?:records|logs|builds)\s+)?hold|\w{1,40}ation hold|evidence hold)\b`
// Up to `most` characters of one clause. A dot inside a path or a number doesn't end it.
const clause = (most) => String.raw`(?:[^.;]|\.(?=\S)){0,${most}}`
// Something named after a hold, such as a button or a list, and a hold that is over.
const NAMED = String.raw`(?!\s+(?:section|heading|title|button|menu|label|list|timer|page|check|feature|column|queue|music)\b)`
const OVER = String.raw`(?!\s+(?:(?:is|was|has|has been)\s+)?(?:released|removed|expired|lifted|off|done|over)\b|[^.;:]{0,30}(?<!(?:\bnot|n['’]t) (?:yet )?)\b(?:ended|no longer|never)\b)`
const WAITS_FOR_HOLD = new RegExp([
  String.raw`^(?:the |an? )?\w{1,40} hold:`,
  String.raw`\bon hold\b(?!\s+(?:of|to)\b)`,
  String.raw`\b(?:until|once|when|while|before|after|only|waits?|waiting|blocked|paused|kept|keep|stays)\b${clause(100)}\b${HOLD}`,
  String.raw`\b\w{1,40} hold\b${clause(60)}\b(?:since|lifts|ends|stands|applies|means|is (?:lifted|(?:still )?on)|(?:still )?waits?)\b`,
  // "Under the hold, remove nothing": at the start of a clause, or as what something still is, so work once done under a hold isn't a wait.
  String.raw`(?:^|[.;:(\]]\s*|\b(?:is|are|still|stays?|remains?|now)\s+)under ${HOLD}(?!\s+(?:we|I|they|he|she|it)\s+\w+ed\b)${NAMED}${OVER}`,
  // "Wait only for the word that files may go. Alex ended the rest of the hold": a part that outlived the hold.
  String.raw`\bwaits?\b[^;]{0,160}\bended\b${clause(30)}\b${HOLD}`,
].join("|"), "iu")
// What a task is blocked by names only what it waits for, so there it is enough that a hold comes first in an item ("The hold to be lifted"), is to be ended ("Marlow to end the hold"), or is what a word is awaited about.
const BLOCKED_BY_HOLD = new RegExp([
  String.raw`(?:^|; )(?:for |on |by )?${HOLD}${NAMED}${OVER}`,
  String.raw`\b(?:end|ending|lift|lifting|release|releasing|clear|clearing|call(?:ing)? off)\s+(?:of\s+)?${HOLD}${NAMED}`,
  String.raw`\b(?:word|decision|confirmation|answer|go-ahead)\b${clause(60)}\b${HOLD}${NAMED}`,
].join("|"), "iu")
// Words that aren't a wait: a hold already over, a phone call or key press, and a note about when a fact was checked.
const NOT_WAITING = /\s*\(checked \d{4}-\d\d-\d\d:[^)]*\)|\b(?:no longer|not|when|while) on hold\b|\bnow that\b[^,.;:]*|\bhold (?:is|was) over\b|\ba hold of\b/giu
// The words of a line without its bold and code marks, and without what it strikes out.
const plain = (text) => text.replace(/~~.*?~~|[*`]/gu, "")
// Most lines never say "hold", and this runs over every line of every card at session start, so they are ruled out before the slower matching.
const SAYS_HOLD = /\bhold\b/iu
const QUOTE_CHARS = 160
const SHOWN = 10

export const HOLD_FIX = "Nothing tells a card that its hold is over, so after what the operator asked for, read each of yours and find who called the hold. If they or the operator have ended it, all of it is over, except a part they said stays: do what the card waited to do. If an open session has the card, message it, since it may never see this list, or take the card over if that session is idle. If no person called it, follow preflight-actions, \"Told to stop, or about to tell others to\". Then rewrite the card's next step, or the line, section or resource row that waits, with task_update. Tell a teammate about theirs instead."

/** Whether a line says that something waits for a hold. */
export const waitsForHold = (text) => SAYS_HOLD.test(text) && WAITS_FOR_HOLD.test(plain(text).replace(NOT_WAITING, ""))

// In a card's body these are talk of holds in general, of something once put on hold, or of a hold that is over.
const BODY_NOT_WAITING = /\ba (?:real )?hold\b|\bput\b[^.;]{0,60}\bon hold\b|\bhold\b[^.;:]{0,30}\b(?:ended|no longer|never|was lifted)\b|\bhold lifted\b/giu

/** Whether a line of a card's body, below its next step, says that something waits for a hold. */
export const bodyWaitsForHold = (text) => SAYS_HOLD.test(text) && !/^\[x\]|\bnothing is held\b/iu.test(text) && waitsForHold(plain(text).replace(BODY_NOT_WAITING, ""))

/** The words in which a task waits for a hold, or null. Reads its next step, its blocker, its blocked steps' reasons and the first line of its body that waits. */
export function holdWait({ next_step: next, blocker, steps, hold_line: line }) {
  const reasons = [blocker, ...(steps?.blocked ?? []).map(({ reason }) => reason)]
  for (const text of [next, ...reasons, line]) {
    const words = plain(text ?? "").replace(NOT_WAITING, "")
    const found = WAITS_FOR_HOLD.exec(words) ?? (reasons.includes(text) ? BLOCKED_BY_HOLD.exec(words) : null)
    if (found === null) continue
    const start = found.index <= 30 ? 0 : words.indexOf(" ", found.index - 30) + 1
    const quote = words.slice(start, start + QUOTE_CHARS).trim()
    return `${start === 0 ? "" : "..."}${quote}${start + QUOTE_CHARS < words.length ? "..." : ""}`
  }
  return null
}

/** `{ waiting_for_hold }` for the tasks that wait for a hold, those that have waited longest first, or nothing. */
export function holdWaits(tracks) {
  const cards = tracks.flatMap((track) => track.tasks.map((task) => ({ card: [task.desk && `desks/${task.desk}`, track.track, task.slug].filter(Boolean).join("/"), updated: task.updated ?? "", waits: holdWait(task) })))
    .filter(({ waits }) => waits !== null)
    .sort((a, b) => a.updated.localeCompare(b.updated))
  if (cards.length === 0) return {}
  return { waiting_for_hold: { count: cards.length, cards: cards.slice(0, SHOWN).map(({ card, waits }) => ({ card, waits })), fix: HOLD_FIX } }
}
