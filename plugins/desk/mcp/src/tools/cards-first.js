// `task_create` over MCP shows the cards already there before it makes a new one, so asking for something again goes back to its own card.
// Words find the right card only about half the time, so the agent decides, and it also sees every open card in the track the new one is for.
// Nothing is stored: the same call made again makes the card.

import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import * as path from "node:path"
import Database from "../db/sqlite.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { machineRegistries, registeredFolders } from "../desk/machine-desks.js"
import { readDesks } from "../desk/read-desks.js"
import { outcomeOf, startReading } from "../search/read-cards.js"
import { personPrefix } from "../util/paths.js"
import { redactCredentialLikeText, redactTitle } from "../util/redact.js"
import { silentOf, takesDesk } from "./card-elsewhere.js"
import { noteShown, shownSince } from "./taken-names.js"
import { trackBackCommand } from "./task-card-file.js"

const CLOSEST = 10
const OUTCOME_CHARS = 160
const SHORT_TITLE_CHARS = 40
// How long the desks' folders have to answer at all, and then to be read.
const ANSWER_MS = 500
const READ_MS = 2000
// A repeat days later gives the new card the same name, and a server can run that long, so an old showing doesn't count.
const SHOWN_MS = 10 * 60 * 1000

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

/** The cards in the order of how well their title and outcome match the new one's, then the open ones, then the rest. */
function closest(cards, wanted) {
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
  const rest = cards.filter((card) => !byWords.includes(card)).sort(newestFirst)
  return [...byWords, ...rest.filter(live), ...rest.filter((card) => !live(card))].slice(0, CLOSEST)
}

const shorten = (line, chars) => (line.length <= chars ? line : `${line.slice(0, chars).replace(/\s+\S*$/u, "")}…`)

/** `rel` is under the member's folder on a Crew desk. This session's own desk needs no full path. */
function shownPath(desk, rel) {
  const file = path.join(personPrefix(desk.path, desk.person), rel)
  return desk.current ? path.relative(desk.path, file).split(path.sep).join("/") : file
}

function show(card, { session, env }) {
  const { desk, track, slug } = card
  const file = path.join(personPrefix(desk.path, desk.person), card.rel)
  const call = {
    ...(!desk.current && { desk: desk.path }), track, slug,
    ...(card.archived && { unarchive: true }),
    ...(finished(card) && { status: "processing" }),
    ...(card.status === "done" && { return_reason: "agent_error" }),
  }
  const reached = desk.current || takesDesk({ desk, writer: session.person, env })
  let update = call
  if (!reached || card.trackArchived) {
    const back = card.whole ? trackBackCommand({ deskRoot: desk.path, file, track, slug, from: desk.path }) : "Bring the track's folder out of _archive"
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
  }
}

/** The rest of the track's open cards, one short line each: a big track has dozens. */
function othersInTrack(cards, { track }) {
  const { desk } = cards[0]
  const file = shownPath(desk, path.join(track, "<slug>", "task.md"))
  return {
    how: `The track's other open cards, each "<slug> (<status>): <title>", at ${file}. One with no status is processing. The \`update\` for one is ${JSON.stringify({ ...(!desk.current && { desk: desk.path }), track, slug: "<slug>" })}.`,
    cards: cards.map((card) => `${card.slug}${card.status === "processing" ? "" : ` (${card.status || "status missing"})`}: ${shorten(redactTitle(card.title), SHORT_TITLE_CHARS)}`),
  }
}

const STEP = '"step":{"id":"<the part that failed>","state":"in progress","evidence":"<what they say is wrong>"}'
const NEW_STEP = '"step":{"id":"<the new part>","state":"pending"}'

function answerWith(cards, others, { input, notRead }) {
  return {
    status: "not_created",
    next: "Decide whether one of these cards is already meant to bring about what the person wants; no new card is made yet. Go by the outcome they want, not the wording: asking again, hurrying it, adding to it, or saying it still isn't right all belong on that card, open or done. A card that only shares words or an app isn't it. Read a card's file if its line doesn't settle it.",
    if_it_is_one_of_these: `Make no new card. Call task_update with that card's \`update\` and a \`log\` of the date, who asked, their own words, and what didn't work. A \`return_reason\` of "agent_error" says what was delivered doesn't hold up, so keep it while the cause isn't known; make it "changed_ask" if they now want something different, or "external" if something outside broke it. On a card with \`delivered_steps\`, name the part: if one failed, add ${STEP} and the rest stays delivered; if they want one more, add ${NEW_STEP}. A paused or blocked card stays so: add "status":"processing" if they want it carried on now and nothing stops it.${input.focus === true ? " If the card is on this desk, then call task_focus for it." : ""}`,
    if_it_is_none_of_these: "Make the same task_create call again: it makes the card.",
    ...(notRead.length > 0 && { desks_not_read: notRead }),
    cards,
    ...(others.length > 0 && { other_open_cards: othersInTrack(others, input) }),
  }
}

/**
 * `{ answer }` when there are cards to show first, else `{ notRead }`, the desks that weren't read, for the answer of the card being made.
 * `deskRoot` and `person` are where the new card goes; `session` is the desk this session is on. Trouble in the look never fails the call.
 */
export async function cardsFirst({ deskRoot, person = null, input, env = process.env, session = { deskRoot, person }, signal, now = Date.now(), stat = fs.stat, readMs = READ_MS, read = (desk) => startReading(personPrefix(desk.path, desk.person)) }) {
  const key = ["task_create", deskRoot, person, input.track, input.slug]
  if (shownSince(now - SHOWN_MS, ...key)) return {}
  const notRead = []
  try {
    const cards = await readAll(await desksToRead({ session, env, stat, notRead }), { read, readMs, signal, notRead })
    signal?.throwIfAborted()
    if (cards.length === 0) return { notRead }
    const outcome = input.intake_proposal?.outcome ?? (typeof input.body === "string" ? outcomeOf(input.body) : "")
    const near = closest(cards, `${input.title} ${input.slug} ${outcome}`)
    const inTrack = cards.filter((card) => card.desk.path === deskRoot && card.track === input.track && live(card) && !near.includes(card)).sort(newestFirst)
    const answer = answerWith(near.map((card) => show(card, { session, env })), inTrack, { input, notRead })
    noteShown(now, ...key)
    return { answer }
  } catch (error) {
    if (signal?.aborted) throw error
    return { notRead: [...notRead, "the cards already there (looking for them failed)"] }
  }
}
