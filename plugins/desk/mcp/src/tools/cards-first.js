// `task_create` over MCP makes its card and shows the cards already there, so asking for something again ends on its own card.
// Words find the right card only about half the time, so the agent decides, and it also sees every open card in the track the new one is for.

import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import * as path from "node:path"
import Database from "../db/sqlite.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { machineRegistries, registeredFolders } from "../desk/machine-desks.js"
import { titleKey } from "../desk/naming.js"
import { readDesks } from "../desk/read-desks.js"
import { outcomeOf, startReading } from "../search/read-cards.js"
import { personPrefix } from "../util/paths.js"
import { redactCredentialLikeText, redactTitle } from "../util/redact.js"
import { silentOf, takesDesk } from "./card-elsewhere.js"
import { trackBackCommand } from "./task-card-file.js"

const CLOSEST = 10
const OUTCOME_CHARS = 160
const SHORT_TITLE_CHARS = 40
// How long the desks' folders have to answer at all, and then to be read.
const ANSWER_MS = 500
const READ_MS = 2000

const finished = (card) => TERMINAL_STATES.includes(card.status)
const live = (card) => !card.archived && !card.trackArchived && !finished(card)
const newestFirst = (a, b) => (a.updated ?? "") < (b.updated ?? "") ? 1 : -1

async function desksToRead({ session, env, stat, notRead }) {
  const homeDir = env.HOME || homedir()
  const registries = machineRegistries({ homeDir, env })
  const own = { ...session, env, homeDir }
  if ((await silentOf(registries, stat, ANSWER_MS)).size > 0) {
    notRead.push("the other registered desks (the list of them did not answer in time)")
    return [{ name: path.basename(session.deskRoot), path: session.deskRoot, person: session.person, current: true }]
  }
  const silent = await silentOf(registeredFolders(registries, { homeDir }), stat, ANSWER_MS)
  const { targets, skipped } = readDesks({ ...own, silent })
  notRead.push(...skipped.map(({ desk, reason }) => `${desk} (${reason.replace(/\.$/u, "")})`))
  return targets
}

async function readAll(desks, { read, readMs, signal, notRead }) {
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, readMs, "late")
    signal?.addEventListener("abort", () => resolve("late"), { once: true })
  })
  const lists = await Promise.all(desks.map(async (desk) => {
    let reading
    try {
      reading = read(desk)
      const ended = await Promise.race([reading.ended, late])
      if (ended === "late") notRead.push(`${desk.name} (not all of it could be read in time)`)
      else if (ended) notRead.push(`${desk.name} (part of it couldn't be read)`)
      return reading.cards.map((card) => ({ ...card, desk, whole: !ended }))
    } catch {
      notRead.push(`${desk.name} (it couldn't be read)`)
      return []
    } finally {
      reading?.stop?.()
    }
  }))
  clearTimeout(timer)
  return lists.flat()
}

/** The cards with the new one's own title, then the others in the order of how well their title and outcome match, then the open ones, then the rest. */
function closest(cards, wanted, isSame) {
  const words = [...new Set(wanted.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])]
  const byWords = []
  if (words.length > 0) {
    const db = new Database(":memory:")
    try {
      db.exec("CREATE VIRTUAL TABLE cards USING fts5(title, outcome, tokenize = 'porter unicode61')")
      const add = db.prepare("INSERT INTO cards (rowid, title, outcome) VALUES (?, ?, ?)")
      cards.forEach((card, index) => add.run(index + 1, `${card.title} ${card.slug}`, card.outcome ?? ""))
      byWords.push(...db.prepare("SELECT rowid AS id FROM cards WHERE cards MATCH ? ORDER BY bm25(cards) LIMIT ?").all(words.map((word) => `"${word}"`).join(" OR "), CLOSEST).map(({ id }) => cards[id - 1]))
    } finally {
      db.close()
    }
  }
  const same = cards.filter(isSame).sort(newestFirst)
  const rest = cards.filter((card) => !byWords.includes(card)).sort(newestFirst)
  return [...new Set([...same, ...byWords, ...rest.filter(live), ...rest.filter((card) => !live(card))])].slice(0, CLOSEST)
}

const shorten = (line, chars) => (line.length <= chars ? line : `${line.slice(0, chars).replace(/\s+\S*$/u, "")}…`)

/** `rel` is under the member's folder on a Crew desk. This session's own desk needs no full path. */
function shownPath(desk, rel) {
  const file = path.join(personPrefix(desk.path, desk.person), rel)
  return desk.current ? path.relative(desk.path, file).split(path.sep).join("/") : file
}

/** The new card, as a call names it. */
const madeCard = ({ deskRoot, input, session }) => ({ ...(deskRoot !== session.deskRoot && { desk: deskRoot }), track: input.track, slug: input.slug })

const sameDesk = (desk, { deskRoot, person }) => desk.path === deskRoot && (desk.person ?? null) === person

const foldInto = (made, track, slug) => ({ ...made, ...(track !== made.track && { to_track: track }), into_task: slug })

function show(card, context) {
  const { session, env } = context
  const { desk, track, slug } = card
  const file = path.join(personPrefix(desk.path, desk.person), card.rel)
  const made = madeCard(context)
  const folds = sameDesk(desk, context)
  const call = folds ? { ...foldInto(made, track, slug), ...(card.status === "done" && { return_reason: "agent_error" }) } : {
    ...(!desk.current && { desk: desk.path }), track, slug,
    ...(card.archived && { unarchive: true }),
    ...(finished(card) && { status: "processing" }),
    ...(card.status === "done" && { return_reason: "agent_error" }),
  }
  const reached = desk.current || takesDesk({ desk, writer: session.person, env })
  let update = call
  if (!reached || card.trackArchived) {
    const back = card.whole ? trackBackCommand({ deskRoot: desk.path, file, track, slug, from: desk.path, trackLive: folds && track === made.track }) : "Bring the track's folder out of _archive"
    const written = JSON.stringify(reached ? call : { ...call, desk: undefined })
    update = `${reached ? "" : `This session can't write to the ${desk.name} desk. Give this to a session there with the person's words, or tell the person if you can't: `}${card.trackArchived ? `Its whole track is archived. ${back}. Then call` : "Call"} task_update ${written}.`
  }
  return {
    desk: desk.name,
    path: shownPath(desk, card.rel),
    status: [card.status || "no status", ...(card.archived || card.trackArchived ? ["archived"] : [])].join(", "),
    title: redactTitle(card.title),
    ...(card.outcome && { outcome: shorten(redactCredentialLikeText(card.outcome), OUTCOME_CHARS) }),
    ...(card.delivered?.length > 0 && { delivered_steps: card.delivered }),
    update,
    ...(!folds && { then: { ...made, status: "cancelled", frontmatter: { merged_into: `${track}/${slug} in ${desk.path}` } } }),
  }
}

/** The rest of the track's open cards, one short line each: a big track has dozens. */
function othersInTrack(cards, context) {
  const { desk, track } = cards[0]
  const file = shownPath(desk, path.join(track, "<slug>", "task.md"))
  return {
    how: `The track's other open cards, each "<slug> (<status>): <title>", at ${file}. One with no status is processing. The \`update\` for one is ${JSON.stringify(foldInto(madeCard(context), track, "<slug>"))}.`,
    cards: cards.map((card) => `${card.slug}${card.status === "processing" ? "" : ` (${card.status || "status missing"})`}: ${shorten(redactTitle(card.title), SHORT_TITLE_CHARS)}`),
  }
}

const STEP = '"step":{"id":"<the part that failed>","state":"in progress","evidence":"<what they say is wrong>"}'

function wording(cards) {
  const some = (field) => cards.some((card) => card[field] !== undefined)
  return {
    next: "Before you start, see if one of these cards was already meant to bring about what the person wants. Go by the outcome they want, not the wording: asking again, hurrying it, adding to it, or saying it still isn't right all belong on that card, open or done. A card that only shares words or an app isn't it, and the same errand for a new occasion (June's, after May's) is a new card. Read a card's file if its line doesn't settle it. If none is, there's nothing to do: the new card is made.",
    if_it_is_one_of_these: `Call task_update with that card's \`update\`. It folds the new card into that one, which comes back if it was finished or archived, with the new card's words and date on it, and its steps if that one has none. Its own next step stays, after a sentence that it was asked for again, unless you add a \`next_step\`. Add a \`log\` of the person's own words if the new card doesn't have them.${some("delivered_steps") ? ` If a part in \`delivered_steps\` failed, add ${STEP}; the rest stays delivered.` : ""} A \`return_reason\` of "agent_error" says what was delivered doesn't hold up, so keep it while the cause isn't known; make it "changed_ask" if they now want something different, or "external" if something outside broke it. A paused or blocked card stays so: add "status":"processing" if they want it carried on now and nothing stops it.${some("then") ? " A card with a `then` is on another desk, where nothing can be folded: give its `update` a `log` of the person's words and the date, and a `step` for each new part, then call task_update again with its `then`, which closes the new card." : ""}`,
  }
}

/**
 * Looks at the cards already there before `task_create` makes one. `same` is the card on the new one's desk with its very title, an open one before a finished one, as `{ track, slug }`.
 * `answer(slug)`, with the name the new card got, is what the reply says of the rest: the closest ones, the track's other open ones and the desks that weren't read. Undefined when there is nothing to say.
 * `deskRoot` and `person` are where the new card goes; `session` is the desk this session is on. Trouble in the look never fails the call.
 */
export async function cardsFirst({ deskRoot, person = null, input, env = process.env, session = { deskRoot, person }, signal, stat = fs.stat, readMs = READ_MS, read = (desk) => startReading(personPrefix(desk.path, desk.person)) }) {
  const notRead = []
  const context = (slug = input.slug) => ({ deskRoot, person, input: { ...input, slug }, session, env })
  const failed = (error) => {
    if (signal?.aborted) throw error
    notRead.push("the cards already there (looking for them failed)")
  }
  let cards = []
  let same
  const key = titleKey(input.title)
  const isSame = (card) => key !== "" && titleKey(card.title) === key
  try {
    cards = await readAll(await desksToRead({ session, env, stat, notRead }), { read, readMs, signal, notRead })
    signal?.throwIfAborted()
    const near = (card) => (card.track !== input.track ? 0 : card.slug !== input.slug ? 1 : 2)
    same = cards.filter((card) => sameDesk(card.desk, context()) && !card.trackArchived && isSame(card)).sort((a, b) => live(b) - live(a) || near(b) - near(a) || newestFirst(a, b))[0]
  } catch (error) {
    failed(error)
  }
  const answer = (slug) => {
    const said = {}
    try {
      if (cards.length > 0) {
        const at = context(slug)
        const outcome = input.intake_proposal?.outcome ?? (typeof input.body === "string" ? outcomeOf(input.body) : "")
        const near = closest(cards, `${input.title} ${input.slug} ${outcome}`, isSame)
        const others = cards.filter((card) => sameDesk(card.desk, at) && card.track === input.track && live(card) && !near.includes(card)).sort(newestFirst)
        const shown = near.map((card) => show(card, at))
        Object.assign(said, wording(shown), { cards: shown }, others.length > 0 && { other_open_cards: othersInTrack(others, at) })
      }
    } catch (error) {
      failed(error)
    }
    if (notRead.length > 0) said.desks_not_read = notRead
    return Object.keys(said).length === 0 ? undefined : said
  }
  return { ...(same && { same: { track: same.track, slug: same.slug } }), answer }
}
