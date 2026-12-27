// Cards that wait for a hold. Nothing tells a parked card that its hold is over, so the boot and desk_status list each one, in its own words, until its next step stops waiting (ourostack/desk#3718).

// "Hold" as a thing someone called, not the verb ("the conditions hold", "a release holds it").
const HOLD = String.raw`(?:on hold|(?:the|a|this|that|any|\w+['’]s?|\w+ation|evidence) hold)\b`
const WAITS_FOR_HOLD = new RegExp([
  String.raw`\bon hold\b(?!\s+(?:of|to)\b)`,
  String.raw`\b(?:until|once|when|after|only|waits?|waiting)\b[^.;]{0,100}\b${HOLD}`,
  String.raw`\b(?:lifts?|ends?)\s+(?:\S+\s+){1,3}hold\b`,
  String.raw`\b\w+ hold\b[^.;]{0,60}\b(?:since|lifts|is (?:lifted|over)|(?:still )?waits?)\b`,
  // "Wait only for the word that files may go. Alex ended the rest of the hold": a part that outlived the hold.
  String.raw`\bwaits?\b[^;]{0,160}\bended\b[^.;]{0,30}\b${HOLD}`,
].join("|"), "iu")
// A note about when a fact was checked isn't a wait.
const CHECKED = /\s*\(checked \d{4}-\d\d-\d\d:[^)]*\)/gu
const QUOTE_CHARS = 160
const SHOWN = 10

export const HOLD_FIX = "Nothing tells a card that its hold is over. For each, find who called the hold and whether they still want it. If a person has ended it, or no named person called it, all of it is over: do what the card waited to do, unless a running session has it, and rewrite its next step with task_update."

/** The words in which a task waits for a hold, or null. Reads its next step, its blocker and its blocked steps' reasons. */
export function holdWait({ next_step: next, blocker, steps }) {
  for (const text of [next, blocker, ...(steps?.blocked ?? []).map(({ reason }) => reason)]) {
    const words = (text ?? "").replace(CHECKED, "")
    const found = WAITS_FOR_HOLD.exec(words)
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
