// A `task_update` that can't finish within ANSWER_BUDGET_MS is answered with what it has saved. This receipt is how the tool says so, and how the same call sent again leaves out text already saved.
//
// Before its first write the tool calls `begin`, which creates the call's record in `late-saves/`, or throws when the caller has been told that nothing was written. The record holds each log, note and appended text the call is about to write and how many copies there were. Once the caller has the real answer, the record goes. If the caller was answered early (`<key>.late`) or the server died, it stays: the next call with the same text for the same task waits for that write to end and leaves the text out when there are more copies than the record counted.
//
// The session loads this before the runtime's packages are installed, so it imports only Node: tools/task-late-save.js passes in the card helpers.

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import lateAnswer from "./late-answer.cjs"

const { callFile, claim, markLate, notSaved, saving } = lateAnswer

// The four limits below are an agent's choices of 28 December 2026 for #4405, from no measurement beyond the one named.
// Under the 60 seconds that common MCP clients wait for a tool call, with room for the idle proxy's own 50.
export const ANSWER_BUDGET_MS = 45_000
// A day covers an agent that comes back to the task the next morning.
const RECORD_MS = 24 * 60 * 60 * 1000
// Past every limit a save has (a commit hook may take 600 s), so a process that has since got the same id doesn't hold a call up.
const OWNER_MS = 60 * 60 * 1000
const LOOK_AGAIN_MS = 250

const TEXT_FIELDS = ["log", "note", "body_append"]
const MOVE_FIELDS = ["to_track", "to_slug", "unarchive", "allow_dirty"]
// Fields that say where to write or guard it, so a call left with only these has nothing more to save.
const ADDRESS_FIELDS = new Set(["track", "slug", "handle", "child_session", "display_label", "content_home", "expected_hash", "expected_mtime"])
const LOG_ENTRY_START = /^## \d{4}-\d\d-\d\d \d\d:\d\d\n\n<!-- desk-log-id: [0-9a-f-]+ -->\n\n/mu

const plain = (text) => text.replace(/\r\n/gu, "\n")
const read = (file) => {
  try {
    return plain(readFileSync(file, "utf8"))
  } catch {
    return ""
  }
}
const readRecord = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function copies(card, { field, text, owner }, oneLine) {
  if (card === null) return 0
  if (field === "log") {
    const entry = `${owner === null ? "" : `Child session: ${owner}\n\n`}${text}`
    return read(path.join(path.dirname(card), "log.md")).split(LOG_ENTRY_START).slice(1).filter((body) => body.trim() === entry).length
  }
  if (field === "note") return read(card).split("\n").filter((line) => /^- \d{4}-\d\d-\d\d: /u.test(line) && line.slice(14) === oneLine(text)).length
  // Whole lines only: a short text can also be part of a longer line.
  const literal = text.replace(/[$()*+./?[\\\]^{|}]/gu, "\\$&")
  return [...read(card).matchAll(new RegExp(`(?<=^[ \\t]*)${literal}(?=[ \\t]*$)`, "gmu"))].length
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

const same = (one, other) => one.field === other.field && one.text === other.text && one.owner === other.owner

/** `input` without the fields named in `saved`. */
function leaveOut(input, saved, to) {
  if (saved.length === 0) return { input, saved, nothingElse: false }
  const rest = { ...input }
  for (const name of saved) delete rest[name]
  if (saved.includes("log")) delete rest.child_session
  if (saved.includes("move")) {
    for (const name of ["handle", ...MOVE_FIELDS]) delete rest[name]
    ;[rest.track, rest.slug] = to.split("/")
  }
  return { input: rest, saved, nothingElse: Object.keys(rest).every((name) => ADDRESS_FIELDS.has(name)) }
}

/**
 * `key` is the call's name in `stateDir`; with `shared`, the idle proxy may claim it too, so a call that can't create its record doesn't write.
 * `report` is told the step the call waits on and what is saved, each time either changes. `signal` is the caller's own cancellation.
 */
export function createSaveReceipt({ stateDir, key = randomUUID(), shared = false, report = () => {}, signal, now = Date.now }) {
  const planned = new Set()
  const written = new Set()
  let place = null
  let pending = []
  let count = () => []
  let earlier = []
  let begun = false
  let expired = false
  let late = false
  let closed = false
  let waiting = "Desk's startup check"

  const own = stateDir ? callFile(stateDir, key) : null
  const saved = () => planned.size === 0 ? null : Object.fromEntries([...planned].map((part) => [part, written.has(part)]))
  const tell = () => report({ waiting_on: waiting, saved: begun ? saved() : null })
  const gaveUp = () => expired || signal?.aborted === true
  const refuseLateWrite = () => Object.assign(new Error("task_update: Send the call again: its caller was already told that nothing was written, or had cancelled it."), { code: "task_update_answered_before_writing" })

  const record = () => ({ v: 1, at: now(), pid: process.pid, ended: false, ...place, fields: count() })

  function dropOldRecords() {
    for (const name of readdirSync(stateDir)) {
      const file = path.join(stateDir, name)
      try {
        if (now() - statSync(file).mtimeMs > RECORD_MS) rmSync(file, { force: true })
      } catch {
        // Another session dropped it first.
      }
    }
  }

  // Records of calls whose caller may not know they saved, for this task.
  function unheard() {
    let names
    try {
      names = readdirSync(stateDir).filter((name) => name.endsWith(".json") && name !== `${key}.json`)
    } catch {
      return []
    }
    return names.flatMap((name) => {
      const file = path.join(stateDir, name)
      const found = readRecord(file)
      if (!Array.isArray(found?.fields) || now() - found.at > RECORD_MS) return []
      if (found.deskRoot !== place.deskRoot || found.person !== place.person || !found.places.some((one) => place.places.includes(one))) return []
      const running = !found.ended && now() - found.at < OWNER_MS && alive(found.pid)
      if (!existsSync(file.replace(/json$/u, "late")) && alive(found.pid)) return []
      return [{ ...found, file, running }]
    })
  }

  tell()

  return {
    get begun() { return begun },
    step(text) {
      if (text === waiting) return
      waiting = text
      tell()
    },

    /**
     * The input without what an earlier call, answered before it finished, already saved, and the names of what was left out.
     * `from` and `to` are the task's `track/slug` before and after the call; `find` gives the card's file for one, or null.
     */
    async alreadySaved({ deskRoot, person, input, from, to, find, oneLine }) {
      place = { deskRoot, person: JSON.stringify(person ?? null), places: [...new Set([from, to])] }
      const texts = TEXT_FIELDS.filter((field) => typeof input[field] === "string" && input[field].trim() !== "")
        .map((field) => ({ field, text: plain(input[field]).trim(), owner: field === "log" ? input.child_session ?? null : null }))
      const wanted = from === to ? texts : [...texts, { field: "move", text: to, owner: null }]
      let records = stateDir && wanted.length > 0 ? unheard().filter((one) => one.fields.some((field) => wanted.some((want) => same(want, field)))) : []
      let source
      let card
      let left
      for (;;) {
        source = await find(from)
        card = source ?? (from === to ? null : await find(to))
        const landed = (want) => records.some((one) => one.fields.some((field) => same(want, field) &&
          (want.field === "move" ? source === null && card !== null : copies(card, want, oneLine) > field.copies)))
        left = leaveOut(input, wanted.filter(landed).map(({ field }) => field), to)
        // Two calls writing the same card at once could lose one's words, so this one waits unless it has nothing left to write.
        if (gaveUp()) throw refuseLateWrite()
        if (left.nothingElse || !records.some((one) => one.running)) break
        this.step("an earlier task_update with the same text to finish")
        await delay(LOOK_AGAIN_MS)
        records = unheard().filter((one) => records.some(({ file }) => file === one.file))
      }
      this.step("reading the card and checking Git")
      earlier = records.map((one) => ({ file: one.file, fields: one.fields.filter((field) => wanted.some((want) => same(want, field))) }))
      pending = wanted.filter(({ field }) => !left.saved.includes(field))
      count = () => pending.map((want) => ({ ...want, copies: want.field === "move" ? 0 : copies(card, want, oneLine) }))
      const problem = records.map((one) => one.running ? "That call is still finishing, so its commit may not be in yet."
        : one.ended ? one.problem : "Desk's server ended before that call finished, so its commit may be missing.").find(Boolean)
      return { ...left, card, problem }
    },

    /** Called before a write of `parts` ("card", "log" or "move"). Throws when the caller was told that nothing would be written. */
    begin(...parts) {
      if (!begun) {
        if (gaveUp()) throw refuseLateWrite()
        if (stateDir) {
          let created = true
          try {
            mkdirSync(stateDir, { recursive: true })
            dropOldRecords()
            created = claim(stateDir, key, record())
          } catch (error) {
            if (shared) throw Object.assign(new Error(`task_update: Free some disk space or make ${stateDir} writable, then send the call again: Desk could not record the save there, so nothing was written (${error.code ?? error.message}).`), { code: "task_update_record_failed" })
            // Nobody else can claim this call, so it saves without a record.
          }
          if (!created) throw refuseLateWrite()
        }
        begun = true
      }
      for (const part of parts) planned.add(part)
      tell()
    },

    wrote(part, next) {
      planned.add(part)
      written.add(part)
      waiting = next
      tell()
    },

    /** The tool has finished writing. `problem` is what a call sent again should be told about it. */
    ended(problem) {
      if (!begun || closed || own === null) return
      try {
        const found = readRecord(own)
        if (found === null || found.ended) return
        writeFileSync(`${own}.new`, JSON.stringify({ ...found, ended: true, ...(problem ? { problem } : {}) }))
        renameSync(`${own}.new`, own)
      } catch {
        // A call sent again then waits for this process to end.
      }
    },

    /** The tool threw. An error doesn't say what was left out, so the earlier records stay for the next try. */
    failed(problem) {
      earlier = []
      this.ended(problem)
    },

    /** Whether the caller got the real answer. If so, the same text sent again is meant. */
    heard(yes) {
      if (closed || own === null) return
      if (!yes) return this.answeredLate()
      if (late) return
      closed = true
      try {
        rmSync(own, { force: true })
        for (const { file, fields: used } of earlier) {
          const found = readRecord(file)
          if (found === null) continue
          found.fields = found.fields.filter((field) => !used.some((one) => same(one, field)))
          if (found.fields.length > 0) {
            writeFileSync(`${file}.new`, JSON.stringify(found))
            renameSync(`${file}.new`, file)
          } else {
            rmSync(file, { force: true })
            rmSync(file.replace(/json$/u, "late"), { force: true })
          }
        }
      } catch {
        // They lapse after a day.
      }
    },

    answeredLate() {
      late = true
      if (!begun || own === null) return
      try {
        markLate(stateDir, key)
      } catch {
        // The record still counts once this process has ended.
      }
    },

    /** What to answer when the time is up. From here on a call that has not begun never writes. */
    expire(budgetMs) {
      const seconds = Math.round(budgetMs / 1000)
      expired = true
      if (!begun) return notSaved(seconds, waiting)
      this.answeredLate()
      return saving(seconds, waiting, saved())
    },
  }
}
