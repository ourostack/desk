// `task_update` answers within ANSWER_BUDGET_MS. The session races the call against it; this receipt is how the tool
// says what it has written so far, and how a call sent again after a late answer leaves out text already on the card.
//
// Before its first write the tool calls `begin`. If the answer went out first, `begin` throws, so "nothing was written"
// stays true. `begin` also leaves one marker file per log, note and appended text, holding how many copies the card had,
// and an answer in time removes it. A marker still there means the caller may not know the text was saved: the next call
// with the same text leaves it out when the card has more copies than the marker counted.
//
// The session loads this before the runtime's packages are installed, so it imports only Node: tools/task-late-save.js
// passes in the card helpers.

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"

// Under the 60 seconds that common MCP clients wait for a tool call.
export const ANSWER_BUDGET_MS = 45_000
const MARKER_MS = 24 * 60 * 60 * 1000
const TEXT_FIELDS = ["log", "note", "body_append"]
// Fields that say where to write, so a call left with only these has nothing more to save.
const ADDRESS_FIELDS = new Set(["track", "slug", "child_session", "display_label", "content_home"])
const LOG_ENTRY_START = /^## \d{4}-\d\d-\d\d \d\d:\d\d\n\n<!-- desk-log-id: [0-9a-f-]+ -->\n\n/mu

const read = (file) => {
  try {
    return readFileSync(file, "utf8").replace(/\r\n/gu, "\n")
  } catch {
    return ""
  }
}

function copies(card, field, text, childSession, oneLine) {
  const wanted = text.replace(/\r\n/gu, "\n").trim()
  if (field === "log") {
    const entry = `${childSession === undefined ? "" : `Child session: ${childSession}\n\n`}${wanted}`
    return read(path.join(path.dirname(card), "log.md")).split(LOG_ENTRY_START).slice(1).filter((body) => body.trim() === entry).length
  }
  if (field === "note") return read(card).split("\n").filter((line) => /^- \d{4}-\d\d-\d\d: /u.test(line) && line.slice(14) === oneLine(wanted)).length
  return read(card).split(wanted).length - 1
}

export function createSaveReceipt({ stateDir, now = Date.now }) {
  const planned = new Set()
  const written = new Set()
  const pending = new Map()
  const markers = new Set()
  let begun = false
  let expired = false
  let waiting = "Desk's startup check"

  function dropMarkersPastTheirDay() {
    for (const name of readdirSync(stateDir)) {
      const file = path.join(stateDir, name)
      if (now() - statSync(file).mtimeMs > MARKER_MS) rmSync(file, { force: true })
    }
  }

  return {
    get begun() { return begun },
    step(text) { waiting = text },

    /** The input without the text an earlier, late-answered call already saved, and the names of the fields left out. */
    async alreadySaved({ deskRoot, person, input }, { findCard, oneLine }) {
      const unchanged = { input, saved: [] }
      const { track, slug, to_track: toTrack = track, to_slug: toSlug = slug, child_session: childSession } = input ?? {}
      const fields = TEXT_FIELDS.filter((field) => typeof input?.[field] === "string" && input[field].trim() !== "")
      if (!stateDir || fields.length === 0) return unchanged
      let found
      try {
        // A call that also moved the card left its text at the new place.
        found = await findCard({ deskRoot, person, track, slug }) ?? await findCard({ deskRoot, person, track: toTrack, slug: toSlug })
      } catch {
        // task_update says what is wrong with the address.
        return unchanged
      }
      if (!found) return unchanged
      const rest = { ...input }
      const saved = []
      for (const field of fields) {
        const owner = field === "log" ? childSession : undefined
        const key = createHash("sha256").update(JSON.stringify([deskRoot, person, track, slug, field, owner ?? null, input[field].trim()])).digest("hex")
        const file = path.join(stateDir, `${key}.json`)
        const count = copies(found.file, field, input[field], owner, oneLine)
        let marker = null
        try {
          marker = JSON.parse(readFileSync(file, "utf8"))
        } catch {
          // No late call saved this text.
        }
        if (!marker) {
          try {
            for (const name of readdirSync(stateDir)) {
              try {
                const candidate = JSON.parse(readFileSync(path.join(stateDir, name), "utf8"))
                if (
                  candidate.field === field &&
                  candidate.text === input[field].trim() &&
                  candidate.deskRoot === deskRoot &&
                  JSON.stringify(candidate.person) === JSON.stringify(person) &&
                  candidate.owner === (owner ?? null) &&
                  now() - candidate.at <= MARKER_MS &&
                  count > candidate.copies
                ) {
                  marker = candidate
                  break
                }
              } catch {
                // Ignore an incomplete or stale marker.
              }
            }
          } catch {
            // No late-save markers exist yet.
          }
        }
        if (marker && now() - marker.at <= MARKER_MS && count > marker.copies) {
          delete rest[field]
          saved.push(field)
          markers.add(file)
        } else {
          pending.set(file, { count, field, text: input[field].trim(), deskRoot, person, owner: owner ?? null })
        }
      }
      if (saved.includes("log")) delete rest.child_session
      const nothingElse = saved.length > 0 && Object.keys(rest).every((name) => ADDRESS_FIELDS.has(name))
      return { input: rest, saved, ...(nothingElse ? { path: path.relative(deskRoot, found.file).split(path.sep).join("/") } : {}) }
    },

    /** Called before a write of `parts` ("card", "log" or "move"). */
    begin(...parts) {
      if (expired && !begun) {
        throw Object.assign(new Error("task_update: Send the call again: Desk had already answered that nothing was written."), { code: "task_update_answered_before_writing" })
      }
      for (const part of parts) planned.add(part)
      begun = true
      if (!stateDir || pending.size === 0) return
      try {
        mkdirSync(stateDir, { recursive: true })
        dropMarkersPastTheirDay()
        for (const [file, pendingMarker] of pending) {
          writeFileSync(file, JSON.stringify({ at: now(), copies: pendingMarker.count, ...pendingMarker }))
          markers.add(file)
        }
        pending.clear()
      } catch {
        // A save never fails because its retry marker could not be kept.
      }
    },

    wrote(part, next) {
      planned.add(part)
      written.add(part)
      waiting = next
    },

    /** The caller got the real answer in time, so a later identical text is meant. */
    settle() {
      for (const file of markers) {
        try {
          rmSync(file, { force: true })
        } catch {
          // It lapses after a day.
        }
      }
    },

    /** What to answer when the time is up. From here on a call that has not begun never writes. */
    expire(budgetMs) {
      expired = true
      const after = `after ${Math.round(budgetMs / 1000)} seconds`
      if (!begun) {
        return {
          status: "not_saved", tool: "task_update", waiting_on: waiting,
          summary: `task_update: Send the call again: nothing was written, and this call will not write later. Desk stopped ${after}, waiting on ${waiting}.`,
        }
      }
      const saved = Object.fromEntries([...planned].map((part) => [part, written.has(part)]))
      return {
        status: "saving", tool: "task_update", saved, waiting_on: waiting,
        summary: `task_update: Send this same call again to finish: Desk leaves out log, note and body_append text already on the card. It stopped waiting ${after}, on ${waiting}, and carries on in the background while its server runs. \`saved\` says what was written by then. If \`saved.card\` is true, read the card before sending \`correct\` or \`expected_hash\` again.`,
      }
    },
  }
}
