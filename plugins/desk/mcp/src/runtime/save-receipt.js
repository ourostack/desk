// A `task_update` or `desk_save` that can't finish within ANSWER_BUDGET_MS is answered with what it has saved. This receipt is how the tool says so, and how the same call sent again finishes that save instead of making a second one.
//
// The rule: the same call sent again is the same save. A save has one record in `late-saves/`, named after the call's content and kept until a caller has the save's complete answer. The record lists each write in order, how to tell that it landed, how to finish its commit, and the result. A call that finds a record waits for that save while it runs, and tools/task-late-save.js then returns its result or finishes it.
//
// A `desk_save` puts whole files in place and commits what differs, so the same call sent again waits for the first and then runs: returning the first one's answer would leave out what was edited in between.
//
// Each call also has a file that only its server or the idle proxy can create (late-answer.cjs), so a caller told that nothing was written is told the truth.
//
// The session loads this before the runtime's packages are installed, so it imports only Node.

import { createHash, randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import lateAnswer from "./late-answer.cjs"

const { callFile, claim, contentKey, guardKey, notSaved, repeatable, saving } = lateAnswer

// The four limits below are an agent's choices of 28 December 2026 for #4405, from no measurement beyond the one named.
// Under the 60 seconds that common MCP clients wait for a tool call, with room for the idle proxy's own 50.
export const ANSWER_BUDGET_MS = 45_000
// A day covers an agent that comes back to the task the next morning.
const RECORD_MS = 24 * 60 * 60 * 1000
// Past every limit a save has (a commit hook may take 600 s), so a process that has since got the same id doesn't hold a call up.
const OWNER_MS = 60 * 60 * 1000
const LOOK_AGAIN_MS = 250

// This process, whatever pid a later one gets.
const OWNER = randomUUID()
// Records that couldn't be written to the disk, by the file they belong in.
const unwritten = new Map()

export const textHash = (text) => createHash("sha256").update(text).digest("hex")
/** The hash of the file's bytes, or null when it can't be read. */
export function fileHash(file) {
  try {
    return textHash(readFileSync(file))
  } catch {
    return null
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

const failure = (tool, code, message) => Object.assign(new Error(`${tool}: ${message}`), { code: `${tool}_${code}` })

/**
 * `input` is the call's arguments as the agent sent them. `key` is the call's name in `stateDir`; with `shared`, the idle proxy may claim it too, so a call that can't create its file doesn't write.
 * `report` is told the step the call waits on and what is saved, each time either changes. `signal` is the caller's own cancellation.
 */
export function createSaveReceipt({ tool = "task_update", stateDir, input, key = randomUUID(), shared = false, report = () => {}, signal, now = Date.now }) {
  let file = null
  let prior = null
  let kept = []
  let record = null
  let settled = false
  let expired = false
  let late = false
  let last = null
  let replaced = null
  let overBefore = null
  let waiting = "Desk's startup check"

  const saved = () => record === null || record.steps.some((step) => step.part === "unknown") ? null : Object.fromEntries(record.steps.map((step) => [step.part, step.done]))
  const written = () => last !== null && kept.length === 0 && record !== null && record.steps.at(-1).part === last && record.steps.every((step) => step.done)
  const tell = () => report({ waiting_on: waiting, saved: saved(), written: written() })
  const gaveUp = () => expired || signal?.aborted === true
  const savingElsewhere = () => failure(tool, "saving_elsewhere", repeatable(input, tool) ? "Send exactly this call again: another Desk server took this same call, and this one committed nothing. It writes no text, so it only commits what is still missing." : "Read the file in a minute, and send this only if its text isn't there: another Desk server took this same call, and this one wrote nothing.")
  // What an earlier send of a fold did to the card that stays. Every later record keeps it, however many sends were cut off, so none takes itself for the first.
  const keptCard = (steps) => {
    const earlier = prior?.steps.findLast(({ part }) => part === "kept_card")
    return earlier === undefined || [...kept, ...steps].some(({ part }) => part === "kept_card") ? [] : [earlier]
  }
  const refuseLateWrite = () => failure(tool, "answered_before_writing", "Send the call again: its caller was already told that nothing was written, or had cancelled it.")

  function dropOldRecords() {
    for (const name of readdirSync(stateDir)) {
      const old = path.join(stateDir, name)
      try {
        if (now() - statSync(old).mtimeMs > RECORD_MS) rmSync(old, { force: true })
      } catch {
        // Another session dropped it first.
      }
    }
  }

  function remove(name) {
    try {
      rmSync(name, { force: true })
    } catch {
      // It lapses after a day.
    }
  }

  const nextFile = (id) => path.join(stateDir, `next-${id}.json`)
  function taken(id) {
    try {
      return JSON.parse(readFileSync(nextFile(id), "utf8"))
    } catch {
      return null
    }
  }

  function load() {
    let found = unwritten.get(file)
    try {
      found ??= JSON.parse(readFileSync(file, "utf8"))
    } catch (error) {
      if (error instanceof SyntaxError) remove(file)
      return null
    }
    for (let next = found; next !== null; next = taken(found.id)) found = next
    if (now() - found.at <= RECORD_MS) return found
    forget()
    return null
  }

  function forget() {
    unwritten.delete(file)
    remove(file)
  }

  // Which save of this same call was the last to end with its answer read. Its record is gone by then, so a server that looked before it began would not see it.
  const overFile = () => path.join(path.dirname(file), path.basename(file).replace("save-", "over-"))
  function lastOver() {
    try {
      return readFileSync(overFile(), "utf8")
    } catch {
      return null
    }
  }

  const running = (one) => !one.ended && (one.owner === OWNER || (one.pid !== process.pid && now() - one.at < OWNER_MS && alive(one.pid)))

  // False when another server has just taken this save. Only one can make the file that says who finishes `prior`, whatever has become of the record meanwhile, and it holds the new record, so a server that dies right after leaves it to be found.
  function create() {
    if (prior !== null && unwritten.has(file)) {
      if (unwritten.get(file).id !== prior.id) return false
      unwritten.set(file, record)
      return true
    }
    const aside = `${file}.${record.id}`
    try {
      writeFileSync(aside, JSON.stringify(record))
      linkSync(aside, prior === null ? file : nextFile(prior.id))
      if (prior !== null) renameSync(aside, file)
      unwritten.delete(file)
    } catch (error) {
      if (error.code === "EEXIST") return false
      unwritten.set(file, record)
    } finally {
      remove(aside)
    }
    // An old one may lapse meanwhile, which says nothing.
    if ([null, overBefore].includes(lastOver())) return true
    // The same call was saved and answered by another server meanwhile.
    forget()
    return false
  }

  function store() {
    try {
      writeFileSync(`${file}.new`, JSON.stringify(record))
      renameSync(`${file}.new`, file)
      unwritten.delete(file)
    } catch {
      unwritten.set(file, record)
    }
  }

  tell()

  return {
    get begun() { return record !== null },
    get prior() { return prior },
    get steps() { return record.steps },
    step(text) {
      if (text === waiting) return
      waiting = text
      tell()
    },

    /** The record of the same call sent earlier for this desk and person, once that call no longer runs, or null. */
    async find({ deskRoot, person }) {
      file = path.join(stateDir, `save-${textHash(JSON.stringify([deskRoot, person ?? null, contentKey(input, tool)])).slice(0, 32)}.json`)
      // Read before the first look, so a save this call waits for, and whose answer is then read, isn't made again.
      overBefore = lastOver()
      for (;;) {
        prior = load()
        if (gaveUp()) throw refuseLateWrite()
        if (prior === null || !running(prior)) break
        this.step("the same call sent earlier to finish")
        await delay(LOOK_AGAIN_MS)
      }
      replaced = prior?.replaced ?? null
      this.step("reading the card and checking Git")
      return prior
    },

    /** All of this call's text is in once `part` is written, so the idle proxy can say so while the commit goes on. */
    endsWith(part) {
      last = part
    },

    /** Whether the sender has read the file since the earlier same call: it expects another revision than that one did. */
    get informed() { return guardKey(input) !== "" && guardKey(input) !== prior.guard },

    /** What a resend is about to change in a card somebody may have moved on. It stays in the record, so each later answer can name it until the caller has read one. */
    // `afresh`: no earlier send got as far as changing the card, so what one noted here never happened.
    replacing(values, { afresh = false } = {}) {
      const all = { ...(afresh ? {} : replaced), ...values }
      // A reason belongs to the pause it was given for.
      if (values.status !== undefined && values.pause_reason === undefined) delete all.pause_reason
      replaced = Object.keys(all).length > 0 ? all : null
    },
    get replaced() { return replaced },

    /** This call finishes the earlier save, of which `steps` have landed. */
    resume(steps) {
      kept = steps.map((step) => ({ ...step, done: true }))
    },
    landed: (part) => kept.some((step) => step.part === part),

    /** Called before a write. Throws when the caller was told that nothing would be written, or another server has this save. */
    begin(...steps) {
      if (record !== null) {
        record.steps.push(...steps.map((step) => ({ ...step, done: false })))
        store()
        return tell()
      }
      if (gaveUp()) throw refuseLateWrite()
      let claimed = true
      try {
        mkdirSync(stateDir, { recursive: true })
        dropOldRecords()
        if (shared) claimed = claim(stateDir, key, { v: 1, at: now(), pid: process.pid })
      } catch (error) {
        if (shared) throw failure(tool, "record_failed", `Make room on the disk or make ${stateDir} writable, then send the call again. Nothing was written, because Desk first notes each save there and got ${error.code}.`)
        // Nobody else can claim this call, and its record is kept in memory.
      }
      if (!claimed) throw refuseLateWrite()
      record = { v: 1, id: randomUUID(), at: now(), pid: process.pid, owner: OWNER, guard: guardKey(input), ended: false, complete: false, ...(replaced && { replaced }), steps: [...keptCard(steps), ...kept, ...steps.map((step) => ({ ...step, done: false }))] }
      if (!create()) {
        record = null
        throw savingElsewhere()
      }
      tell()
    },

    /** `more` is what the record needs to finish the save from here. */
    wrote(part, next, more = {}) {
      const step = record.steps.findLast((one) => one.part === part)
      Object.assign(step, more, { done: true })
      // A card's own text is checked again before an unfinished save is called saved.
      if (part === "card") step.after ??= fileHash(step.file)
      waiting = next
      store()
      tell()
    },

    /** What the record needs to know of a part that isn't finished yet. */
    note(part, more) {
      Object.assign(record.steps.findLast((step) => step.part === part), more)
      store()
    },

    /** The tool has finished. `end` is `{ complete, result }`, `{ complete: false, problem }` for an error, and where the card is now. */
    ended(end) {
      if (record === null) return
      Object.assign(record, end, { ended: true })
      store()
    },

    /** Throws when another server has taken the earlier save since this one looked, so what this one knows of it is out of date. */
    assertCurrent() {
      if (load()?.id !== prior.id) throw savingElsewhere()
    },

    /** This call's answer is the last word on the earlier save. */
    settle() {
      settled = true
    },

    /** Whether the caller got the real answer. A save whose complete answer was read is over, so the same call sent again is a new one. */
    heard(yes) {
      if (!yes) late = true
      if (late) return
      if (record !== null && shared) remove(callFile(stateDir, key))
      const over = record === null ? settled && prior : record.complete && record
      if (!over || load()?.id !== over.id) return
      try {
        writeFileSync(overFile(), over.id)
      } catch {
        // Only a server that looked before this moment needs it.
      }
      forget()
    },

    /** What to answer when the time is up. From here on a call that has not begun never writes. */
    expire(budgetMs) {
      const seconds = Math.round(budgetMs / 1000)
      expired = true
      // Whatever this call found or wrote, its caller gets this answer and not the save's own.
      late = true
      if (record === null) return notSaved(seconds, waiting, tool)
      return saving(seconds, waiting, saved(), tool)
    },
  }
}
