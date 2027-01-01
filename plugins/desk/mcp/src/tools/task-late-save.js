// task_update's side of the save receipt (runtime/save-receipt.js): what the same call sent again does about the save it finds.

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { fileHash } from "../runtime/save-receipt.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { personPrefix } from "../util/paths.js"
import { TASK_MOVE_FIELDS, finishMove, shownRelPath, taskMoveRequested } from "./move.js"
import { oneLine } from "./task-body.js"
import { findCard } from "./task-card-file.js"
import { commitLogEntry } from "./task-log.js"
import { finishCardSave } from "./task.js"

const TARGET_FIELDS = ["track", "slug", "display_label", "content_home"]
const plain = (text) => text.replace(/\r\n/gu, "\n")

/** The write that ends a call with these fields: once it has landed, only its commit can be missing. */
function lastWrite(input) {
  const others = Object.keys(input).filter((name) => input[name] !== undefined && ![...TARGET_FIELDS, ...TASK_MOVE_FIELDS].includes(name))
  if (input.into_task !== undefined || (taskMoveRequested(input) && others.every((name) => name.startsWith("expected_")))) return "move"
  return others.every((name) => name === "log" || name === "child_session") ? "log" : "card"
}

// True or false when the disk shows it, null when it can't.
function landed(step) {
  // The same call sent again carries over only what is missing (`carryOver` in move.js), so this part is never in the way.
  if (step.part === "kept_card") return false
  // A move is put back when somebody else changed its files meanwhile.
  if (step.part === "move" && existsSync(path.join(step.from, "task.md")) && !existsSync(step.to)) return false
  if (step.done) return true
  if (step.part === "log") return existsSync(step.file) && readFileSync(step.file, "utf8").includes(step.id)
  if (step.part === "move") return null
  const now = fileHash(step.file)
  return now === step.after ? true : now === step.before ? false : null
}

/** Where the save's last write left the card. */
function cardFile(steps) {
  const { part, to, card, file } = steps.at(-1)
  return part === "move" ? path.join(to, card) : path.join(path.dirname(file), "task.md")
}

const taskAt = (dir) => {
  const parent = path.dirname(dir)
  return { track: path.basename(path.basename(parent) === "_archive" ? path.dirname(parent) : parent), slug: path.basename(dir) }
}

async function run(receipt, args, update) {
  try {
    const result = await update(args)
    const file = cardFile(receipt.steps)
    receipt.ended({ complete: !(result.commit?.status ?? result.update?.commit?.status), result, card: { file, hash: fileHash(file) } })
    return result
  } catch (error) {
    receipt.ended({ problem: error.message })
    throw error
  }
}

/** The answer for a save that has finished, with its result as long as the card is still as it left it. */
async function alreadySaved({ deskRoot, person = null, input }, { steps, result, card }) {
  const note = "Desk had already saved this same call, so it didn't save it again. Send it once more only if you want a second copy."
  const file = existsSync(card.file) ? card.file : (await findCard({ deskRoot, person, ...taskAt(path.dirname(card.file)) }))?.file
  const place = file ?? card.file
  const answer = { status: "already_saved", path: shownRelPath(deskRoot, place), ...(result.to === undefined ? {} : { from: result.from, to: shownRelPath(deskRoot, path.dirname(place)) }) }
  if (file === undefined) return { ...answer, already_saved_note: `Look for the card with desk_search: this call was saved at \`path\`, and the card has moved since. ${note}` }
  if (fileHash(file) === card.hash) return { ...result, ...answer, already_saved_note: note }
  const text = plain(readFileSync(file, "utf8"))
  const entry = steps.find(({ part }) => part === "log")
  const log = path.join(path.dirname(file), "log.md")
  const gone = [
    input.note !== undefined && !text.split("\n").some((line) => /^- \d{4}-\d\d-\d\d: /u.test(line) && line.slice(14) === oneLine(input.note)) && "note",
    input.body_append !== undefined && !text.includes(plain(input.body_append).trim()) && "body_append",
    entry !== undefined && !(existsSync(log) && readFileSync(log, "utf8").includes(entry.id)) && "log",
  ].filter(Boolean)
  return {
    ...answer, ...(gone.length > 0 ? { no_longer_there: gone } : {}),
    already_saved_note: `Read the card before you send more: it has changed since this call was saved.${gone.length > 0 ? ` The text in \`no_longer_there\` was changed or removed after that, so send only those fields if you still want it there.` : ""} ${note}`,
  }
}

/** The answer when Desk can't finish the save: what landed, and what the caller does. */
function unfinished({ deskRoot }, { steps, result, problem }) {
  const files = [...new Set(steps.flatMap((step) => step.part === "move" ? [step.from, step.to] : [step.file]))].filter((file) => existsSync(file))
  const why = problem ?? result?.commit?.reason
  return {
    status: "unfinished",
    saved: Object.fromEntries(steps.map((step) => [step.part, step.part === "kept_card" ? step.done : step.landed ?? "unknown"])),
    files: files.map((file) => shownRelPath(deskRoot, file)),
    summary: `task_update: Read \`files\`, send only what is missing, then save them with desk_save \`paths\`: this same call stopped before it finished, and Desk can't safely finish it.${steps.some(({ part }) => part === "move") ? " Check the task's row in each track.md too." : ""}${why ? ` It stopped with: ${why}` : ""}`,
  }
}

// Commits what landed. Returns the failed commit's answer, or the push receipts.
async function finishCommits(args, steps) {
  let answer = {}
  // What was written before a move was committed before it, or goes with it.
  for (const step of steps.slice(Math.max(0, steps.findLastIndex(({ part }) => part === "move")))) {
    const { deskRoot, spawnGit = spawnSync } = args
    if (step.part === "log") answer = { ...answer, log: commitLogEntry({ ...args, spawnGit, file: step.file }) }
    else {
      const done = await (step.part === "move" ? finishMove : finishCardSave)({ ...args, ...step })
      if (done.commit) return { ...done, status: done.commit.status === "unknown" ? "commit_unknown" : "commit_failed", path: shownRelPath(deskRoot, cardFile([step])) }
      answer = { ...answer, ...done }
    }
  }
  return answer
}

/** task_update's handler. The same call sent again returns the earlier save's result, or finishes that save. */
export async function withSaveReceipt(args, update) {
  const { deskRoot, person = null, input, saveReceipt: receipt } = args
  if (!receipt) return update(args)
  const { prior } = receipt
  if (prior === null) return run(receipt, args, update)
  if (prior.complete) {
    receipt.settle()
    return alreadySaved(args, prior)
  }
  const steps = prior.steps.map((step) => ({ ...step, landed: landed(step) }))
  if (steps.every((step) => step.landed === false)) return run(receipt, args, update)
  const done = steps.filter((step) => step.landed)
  const has = (part) => done.some((step) => step.part === part)
  const merges = input.into_task !== undefined
  // On a branch that publishes to the default one, a merge commits the card's update only with the move.
  const halfMerged = merges && has("card") && !has("move") && defaultBranchForPublication(personPrefix(deskRoot, person), args.spawnGit ?? spawnSync) !== null
  if (halfMerged || steps.some((step) => step.landed === null || (step.part === "move" && step.landed && !step.commit)) || worktreePublication()) {
    receipt.settle()
    return unfinished(args, { ...prior, steps })
  }
  receipt.resume(done)
  receipt.begin()
  return run(receipt, args, async () => {
    const finished = await finishCommits(args, done)
    if (finished.commit) return finished
    const note = "Desk had already written part of this same call, so it finished the rest and wrote nothing twice."
    if (has(lastWrite(input))) return { ...finished, status: "updated", path: shownRelPath(deskRoot, cardFile(done)), ...(has("move") ? { to: shownRelPath(deskRoot, path.dirname(cardFile(done))) } : {}), already_saved_note: note }
    if (merges && has("card")) {
      return { ...await update({ ...args, carried: steps.some(({ part, done: written }) => part === "kept_card" && written), input: Object.fromEntries(Object.entries(input).filter(([name]) => TASK_MOVE_FIELDS.includes(name))) }), already_saved_note: note }
    }
    if (!has("move")) return { ...await update(args), already_saved_note: note }
    const { to } = done.find(({ part }) => part === "move")
    const rest = Object.fromEntries(Object.entries(input).filter(([name]) => !TASK_MOVE_FIELDS.includes(name) && !name.startsWith("expected_")))
    const resourceTarget = input.resource === undefined && input.resources === undefined ? {} : { archived_track: false, archived_task: path.basename(path.dirname(to)) === "_archive" }
    return { status: "updated", to: shownRelPath(deskRoot, to), update: await update({ ...args, input: { ...rest, ...resourceTarget, ...taskAt(to) } }), already_saved_note: note }
  })
}
