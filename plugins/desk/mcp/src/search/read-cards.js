import { closeSync, openSync, readdirSync, readSync } from "node:fs"
import * as path from "node:path"
import { Worker } from "node:worker_threads"
import { LABEL_LINE, withoutFences } from "../desk/card-text.js"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import { readSteps } from "../desk/steps.js"

const HEAD_BYTES = 64 * 1024
const BATCH = 100
const HEADING = /^#{1,6}\s+(.*)$/u
const OUTCOME_LABEL = /^\s*(?:>\s*)?(?:[-*+]\s+)?\*\*Outcome:\*\*\s*/iu
const RECORD_SECTION = /\b(?:steps|log|resources|history)\b/iu

/** What the card is meant to bring about, as one line: its Outcome, else its first paragraph of prose. "" when it has neither. */
export function outcomeOf(body) {
  const lines = withoutFences(body).split("\n")
  const paragraph = (start) => {
    let end = start
    while (end < lines.length && lines[end].trim() !== "" && !HEADING.test(lines[end]) && (end === start || !LABEL_LINE.test(lines[end]))) end += 1
    return lines.slice(start, end).join(" ").replace(/\s+/gu, " ").trim()
  }
  const label = lines.findIndex((line) => OUTCOME_LABEL.test(line))
  const heading = lines.findIndex((line) => /^outcome\b/iu.test(HEADING.exec(line)?.[1] ?? ""))
  if (heading !== -1) {
    const first = lines.findIndex((line, index) => index > heading && line.trim() !== "")
    if (first !== -1 && !HEADING.test(lines[first])) return paragraph(first)
  }
  if (label !== -1) return paragraph(label).replace(OUTCOME_LABEL, "")
  let section = ""
  let fresh = true
  for (const [index, line] of lines.entries()) {
    const title = HEADING.exec(line)?.[1]
    if (title !== undefined) section = title
    else if (fresh && line.trim() !== "" && !RECORD_SECTION.test(section) && !LABEL_LINE.test(line) && !/^\s*(?:\||<!--|-{3,}\s*$)/u.test(line)) return paragraph(index)
    fresh = title !== undefined || line.trim() === ""
  }
  return ""
}

function readHead(file) {
  const handle = openSync(file, "r")
  try {
    const bytes = Buffer.alloc(HEAD_BYTES)
    const size = readSync(handle, bytes, 0, HEAD_BYTES, 0)
    return { text: bytes.toString("utf8", 0, size), truncated: size === HEAD_BYTES }
  } finally {
    closeSync(handle)
  }
}

function describe(file, slug) {
  const { text, truncated } = readHead(file)
  let data = {}
  let content = text
  try {
    ({ data, content } = parseFrontmatterLite(text))
  } catch {
    // A card whose frontmatter can't be read is still a card: its folder names it.
  }
  const said = (value) => (typeof value === "string" ? value.trim() : "")
  // Its work went on in a card on another desk, so asking again belongs there.
  if (said(data.merged_into) !== "" && said(data.status) === "cancelled") return null
  return {
    title: said(data.title) || slug,
    status: said(data.status),
    updated: data.updated instanceof Date ? data.updated.toJSON() ?? "" : said(data.updated),
    outcome: outcomeOf(content),
    delivered: (readSteps(content, { truncated }).rows ?? []).filter((row) => row.state === "delivered").map((row) => row.id),
  }
}

/** Every card under `base` (a desk's root or a Crew member's folder), live and archived, given to `take` as it is read. True when part of it couldn't be read. */
function readCards(base, take) {
  let unread = false
  const missing = (error) => error.code === "ENOENT" || error.code === "ENOTDIR"
  const folders = (rel) => {
    try {
      return readdirSync(path.join(base, rel), { withFileTypes: true }).filter((entry) => entry.isDirectory() && !/^[._]/u.test(entry.name)).map((entry) => entry.name)
    } catch (error) {
      if (!missing(error) || rel === "") unread = true
      return []
    }
  }
  const tasks = (trackRel, track, trackArchived) => {
    for (const archived of [false, true]) {
      const parent = archived ? path.join(trackRel, "_archive") : trackRel
      for (const slug of folders(parent)) {
        const rel = path.join(parent, slug, "task.md")
        try {
          const described = describe(path.join(base, rel), slug)
          if (described !== null) take({ track, slug, rel, archived, trackArchived, ...described })
        } catch (error) {
          if (!missing(error)) unread = true
        }
      }
    }
  }
  for (const track of folders("")) tasks(track, track, false)
  for (const track of folders("_archive")) tasks(path.join("_archive", track), track, true)
  return unread
}

/** Posts the cards under `base` to `port` in batches, the last one with `ended`. */
export function postCards(base, port) {
  let batch = []
  const unread = readCards(base, (card) => {
    if (batch.push(card) < BATCH) return
    port.postMessage({ cards: batch })
    batch = []
  })
  port.postMessage({ cards: batch, ended: true, unread })
}

const SOURCE = `
  const { workerData: { url, base }, parentPort } = require("node:worker_threads")
  import(url).then(mod => mod.postCards(base, parentPort))
`

/**
 * Reads one desk's cards on its own thread, so a folder that never answers holds up neither the server's work nor Node's few file threads. (The server's exit still waits for a read the folder never answers, as it does for any other file read.)
 * `cards` fills as they are read; `ended` settles to whether part of the desk couldn't be read; `stop` ends it early.
 */
export function startReading(base) {
  const cards = []
  const worker = new Worker(SOURCE, { eval: true, workerData: { url: import.meta.url, base } })
  worker.unref()
  const ended = new Promise((resolve) => {
    worker.on("message", (message) => {
      cards.push(...message.cards)
      if (message.ended) resolve(message.unread)
    })
    for (const event of ["error", "exit"]) worker.once(event, () => resolve(true))
  })
  return { cards, ended, stop: () => { void worker.terminate() } }
}
