// task_update's side of the save receipt (runtime/save-receipt.js): what the same call sent again does about the save it finds.

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { fileHash } from "../runtime/save-receipt.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { nextStepText } from "../desk/card-text.js"
import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { shownPauseReason } from "../desk/pause-reason.js"
import { parseMarkdownText } from "../util/fm.js"
import { gitRepositoryState } from "../util/git-stage.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { personPrefix } from "../util/paths.js"
import { stillToDo, TASK_MOVE_FIELDS, shownRelPath, taskMoveRequested } from "./move.js"
import { oneLine, sectionText } from "./task-body.js"
import { findCard } from "./task-card-file.js"
import { commitLogEntry } from "./task-log.js"
import { correctionList, finishCardSave, ordinaryForm } from "./task.js"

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
  // The same call sent again carries over only what is missing (`carryOver` in move.js), unless somebody has changed the kept card since: then only its caller can say what still counts.
  if (step.part === "kept_card") {
    // Nothing was written there yet, and an archived card hasn't come back.
    if (step.card === undefined) return fileHash(step.file) === step.before ? false : null
    return [step.card.before, step.card.after].includes(fileHash(step.card.file)) ? false : null
  }
  // A move is put back when somebody else changed its files meanwhile.
  if (step.part === "move" && existsSync(path.join(step.from, "task.md")) && !existsSync(step.to)) return false
  if (step.part === "move") return step.done && existsSync(path.join(step.to, step.card)) ? true : null
  if (step.part === "log") {
    if (existsSync(step.file) && readFileSync(step.file, "utf8").includes(step.id)) return true
    // A log that isn't where it was says nothing once its card has gone from there too.
    return step.done || !existsSync(path.join(path.dirname(step.file), "task.md")) ? null : false
  }
  const now = fileHash(step.file)
  if (now !== null && now === step.after) return true
  return !step.done && now === step.before ? false : null
}

const GUARDS = ["expected_hash", "expected_mtime", "child_session"]
const ADDED = ["note", "body_append", "correct", "log"]
// What the call corrects, or nothing: the update itself refuses a `correct` that can't be read.
function correctionsIn(input) {
  try {
    return correctionList(input.correct) ?? []
  } catch {
    return []
  }
}
// Either text can hold the other. New text that is part of the old shows nothing while the old is there, and old text inside the new isn't left over. Desk puts its "(checked ...)" before a closing mark.
function isCorrected(text, { wrong, right }) {
  const old = plain(wrong).trim()
  const now = plain(right).trim().replace(/[,;:]$/u, "")
  if (old.includes(now)) return text.includes(now) && !text.includes(old)
  return text.includes(now) && !text.split(now).some((rest) => rest.includes(old))
}
/** Which of the call's added texts are in the card at `file` and its log now. Each is `true`, `false`, or left out when the call has none. */
function textsThere(input, file, entry) {
  const text = existsSync(file) ? plain(readFileSync(file, "utf8")) : ""
  const logFile = path.join(path.dirname(file), "log.md")
  const log = existsSync(logFile) ? plain(readFileSync(logFile, "utf8")) : ""
  const corrections = correctionsIn(input)
  const there = {
    correct: () => corrections.every((item) => isCorrected(text, item)),
    log: () => entry === undefined ? false : log.includes(entry.id),
    note: () => text.split("\n").some((line) => /^- \d{4}-\d\d-\d\d: /u.test(line) && line.slice(14) === oneLine(input.note)),
    // Whole lines, since other text can hold the same words.
    body_append: () => `\n${text}\n`.includes(`\n${plain(input.body_append).trim()}\n`),
  }
  // A correction writes its own log entry, also without `log`.
  const asked = (name) => typeof input[name] === "string" || (corrections.length > 0 && (name === "correct" || (name === "log" && entry !== undefined)))
  return Object.fromEntries(ADDED.filter(asked).map((name) => [name, there[name]()]))
}

/** Somebody else's later change to the card is no loss when this call only added text and all of it is still there. */
function addedAndThere(input, step, steps) {
  if (step.part !== "card" || Object.keys(input).some((name) => input[name] !== undefined && ![...TARGET_FIELDS, ...ADDED, ...GUARDS].includes(name))) return false
  return Object.values(textsThere(input, step.file, steps.find(({ part }) => part === "log"))).every(Boolean)
}

/** A fold that brings nothing of its own to the card that stays can't undo what somebody set there. */
const foldsOnly = (input) => Object.keys(input).every((name) => input[name] === undefined || [...TASK_MOVE_FIELDS, ...GUARDS, "display_label"].includes(name))

/** Where the save's last write left the card. */
function cardFile(steps) {
  const { part, to, card, file } = steps.at(-1)
  if (part === "move") return path.join(to, card)
  // An archived kept card comes back before it is written, so its own update names it best.
  return path.join(path.dirname(part === "kept_card" && card ? card.file : file), "task.md")
}

const taskAt = (dir) => {
  const parent = path.dirname(dir)
  return { track: path.basename(path.basename(parent) === "_archive" ? path.dirname(parent) : parent), slug: path.basename(dir) }
}

async function run(receipt, args, update) {
  try {
    const result = await update(args)
    const file = cardFile(receipt.steps)
    receipt.ended({ complete: result.status !== "unfinished" && !(result.commit?.status ?? result.update?.commit?.status), result, card: { file, hash: fileHash(file) } })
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
  const there = textsThere(input, file, steps.find(({ part }) => part === "log"))
  const gone = ADDED.filter((name) => input[name] !== undefined && there[name] === false)
  return {
    ...answer, ...(gone.length > 0 ? { no_longer_there: gone } : {}),
    already_saved_note: `Read the card before you send more: it has changed since this call was saved.${gone.length > 0 ? ` The text in \`no_longer_there\` was changed or removed after that, so send only those fields if you still want it there.` : ""} ${note}`,
  }
}

/** Where the card of these steps is now, or undefined. */
async function cardNow({ deskRoot, person = null }, steps) {
  // A move alone names its two folders and no file.
  const move = steps.findLast(({ part }) => part === "move")
  const file = move && existsSync(path.join(move.to, move.card)) ? path.join(move.to, move.card) : steps.findLast((step) => step.file)?.file
  if (file === undefined) return undefined
  const card = path.join(path.dirname(file), "task.md")
  return existsSync(card) ? card : (await findCard({ deskRoot, person, ...taskAt(path.dirname(file)) }))?.file
}

/** For a caller who has read the card: the call without the texts that are there, or null when nothing else is left. */
async function stillMissing(args, steps) {
  const { input } = args
  const file = await cardNow(args, steps)
  if (file === undefined) return null
  const log = steps.find(({ part }) => part === "log")
  const texts = textsThere(input, file, log)
  const there = ADDED.filter((name) => input[name] !== undefined && texts[name])
  // A card that has begun to move is left to the caller, who is told where it is.
  if (steps.some((step) => step.part === "move" && step.landed !== false)) return null
  const left = Object.entries(input).filter(([name]) => !there.includes(name))
  if (!left.some(([name]) => ![...TARGET_FIELDS, ...GUARDS].includes(name))) return null
  return { file, there, input: Object.fromEntries(left), kept: texts.log ? [{ ...log, file: path.join(path.dirname(file), "log.md") }] : [] }
}

// The values this call is about to change in the card at `file`, in the shape that puts them back.
function valuesItReplaces(given, file) {
  const input = ordinaryForm(given)
  const { data, content } = parseMarkdownText(readFileSync(file, "utf8"), file)
  const differs = (now, wanted) => now !== undefined && now !== null && JSON.stringify(now) !== JSON.stringify(wanted)
  const fields = Object.fromEntries(Object.entries(input.frontmatter).filter(([name, value]) => differs(data[name], value)).map(([name]) => [name, data[name]]))
  // A fold's status and next step go to the card that stays, not to this one. A finished card, or one the call finishes, is merged and keeps them.
  const folds = input.into_task !== undefined && ![data.status, input.status].some((value) => TERMINAL_STATES.includes(value))
  const status = folds ? undefined : input.status
  const nextStep = folds ? undefined : input.next_step
  const next = nextStepText(content)
  // A pause goes with the reason somebody gave for it.
  const reason = !folds && data.status === "paused" ? shownPauseReason(data.pause_reason) : undefined
  const pause = reason && (differs("paused", status ?? "paused") || (input.pause_reason !== undefined && differs(reason, input.pause_reason))) ? { status: "paused", pause_reason: reason } : {}
  const heading = input.replace_section?.heading
  const under = typeof heading === "string" ? sectionText(content, heading) : null
  // The card's next step can stand at the end of a section, and a call that sends its own has that named apart.
  const section = nextStep === undefined || next === null ? under : under?.replace(`**Next step:** ${next}`, "").trim()
  return {
    ...(status !== undefined && differs(data.status, status) ? { status: data.status } : {}),
    ...pause,
    ...(Object.keys(fields).length > 0 ? { frontmatter: fields } : {}),
    ...(nextStep !== undefined && differs(next, nextStep) ? { next_step: next } : {}),
    ...(section && differs(section, plain(String(input.replace_section.markdown)).trim()) ? { replace_section: { heading, markdown: section } } : {}),
  }
}

const withReplaced = (answer, replaced, into) => replaced === null ? answer
  : { ...answer, replaced, replaced_note: into !== undefined ? `Send what still counts of \`replaced\` to ${into} with task_update: the card merged into it had these values, and this call, first sent earlier, changes them.` : "Send `replaced` back with task_update if it was newer: the card had these values, and this call, first sent earlier, changes them." }

/** Saves what `stillMissing` found. */
async function saveMissing(args, { file, there, input, kept }, update) {
  const { saveReceipt: receipt } = args
  receipt.replacing(valuesItReplaces(input, file))
  receipt.resume(kept)
  const result = await run(receipt, { ...args, input }, update)
  return {
    ...result,
    ...(there.length > 0 ? { already_there: there, already_there_note: "Desk left out `already_there`: an earlier send of this same call had written it." } : {}),
  }
}

/** The answer when Desk can't finish the save: what landed, and what the caller does. */
async function unfinished(args, { steps, result, problem }) {
  const { deskRoot, input } = args
  const named = [...new Set(steps.flatMap((step) => step.part === "move" ? placesOf(step) : [step.card?.file ?? step.file]))]
  const files = named.filter((file) => existsSync(file))
  // Somebody can have moved the card since.
  const at = files.length === 0 && steps.at(-1).part !== "move" && await cardNow(args, steps)
  const there = at ? textsThere(input, at, steps.find(({ part }) => part === "log")) : {}
  if (at) files.push(at)
  const why = problem ?? result?.commit?.reason
  const stoppedWith = why ? ` It stopped with: ${why}` : ""
  // Commits made since can't show what this call did: somebody can have made the same move, undone it or gone on from it. So Desk reports, and neither commits nor judges.
  const moving = steps.find((step) => step.part === "move" && step.landed !== false)
  const kept = steps.find((step) => step.part === "kept_card" && step.landed === null)
  return {
    status: "unfinished",
    saved: Object.fromEntries(steps.map((step) => [step.part, step.part === "kept_card" ? step.done || "unknown" : step.landed ?? (step.part === "log" ? there.log : undefined) ?? "unknown"])),
    files: files.map((file) => shownRelPath(deskRoot, file)),
    ...(kept && !moving && { fold_call: Object.fromEntries(Object.entries(input).filter(([name, value]) => value !== undefined && TASK_MOVE_FIELDS.includes(name))) }),
    ...(moving && { move_paths: movePaths(moving).map((file) => shownRelPath(deskRoot, file)) }),
    summary: moving ? `task_update: Get the move into Git before anything else: an earlier send of this same call began to move the task from ${shownRelPath(deskRoot, moving.from)} to ${shownRelPath(deskRoot, moving.to)}, and Desk doesn't know whether the move is in Git. Desk changed nothing now, and this same call won't run again. 1. If this desk publishes to a default branch, fetch it and look at the task there. If somebody has changed, moved or archived it since, stop: save nothing of this move, and work from their version. 2. Otherwise, if \`git status\` lists any of \`move_paths\`, save all of them in one desk_save \`paths\` call. 3. Only once that is saved, or \`git status\` lists none of them, send what is still missing of the other fields as an update of its own, for the task where it is now. Sent earlier, it would leave the task in two places.`
      : kept ? `task_update: Read ${files.length === 0 ? "the card that stays, which desk_search finds," : "\`files\`"} and decide what of this call still counts: it stopped before the fold was finished, and somebody has changed the card that stays since, or Desk can't tell. Send what you still want there as an update of that card, then call task_update with exactly \`fold_call\`, which folds this one. This same call won't run again, with or without a hash.${stoppedWith}`
      : `task_update: Read ${files.length === 0 ? "the card, which desk_search finds," : "\`files\`"} and send only what is missing, then save them with desk_save \`paths\`: this same call stopped before it finished, and the card has changed since or Desk can't tell, so it won't run exactly this call again. If all of it is missing, add the card's current hash as \`expected_hash\`.${stoppedWith}`,
  }
}

// All that goes into the move's commit: both folders, a linked card's own file and each track card.
function movePaths(move) {
  const trackCard = (dir) => {
    const parent = path.dirname(dir)
    return path.join(path.basename(parent) === "_archive" ? path.dirname(parent) : parent, "track.md")
  }
  // A fold goes into the kept card's own folder, so only the card it leaves has a row.
  const cards = [move.from, move.to].map(trackCard).filter((file) => existsSync(file))
  return [...new Set([...placesOf(move), ...cards])]
}

// Both folders, and the file a linked card keeps its text in.
const placesOf = ({ from, to, linked = [] }) => [from, to, ...linked.filter((file) => existsSync(file))]

const FINISH = "send exactly this call again: it isn't finished yet. That finishes the call and writes nothing twice."
const failedAs = (commit) => commit.status === "unknown" ? "commit_unknown" : "commit_failed"

// Commits what landed. Returns the failed commit's answer, or the push receipts.
async function finishCommits(args, steps) {
  let answer = {}
  for (const step of steps) {
    const { deskRoot, spawnGit = spawnSync } = args
    if (step.part === "log") answer = { ...answer, log: commitLogEntry({ ...args, spawnGit, file: step.file }) }
    else {
      const done = await finishCardSave({ ...args, ...step })
      if (done.commit) return { ...done, status: failedAs(done.commit), path: shownRelPath(deskRoot, cardFile([step])) }
      answer = { ...answer, ...done }
    }
  }
  return answer
}

// A server that died in a fold can have left the kept card out of Git, also where it was archived before. Only Git can say so once somebody has edited that card since.
async function namingUncommitted({ deskRoot, spawnGit = spawnSync }, kept, finish) {
  const answer = await finish()
  const files = [...new Set([kept?.file, kept?.card?.file, kept?.log?.file].filter(Boolean))]
  if (files.length === 0 || answer.commit) return answer
  const names = files.map((file) => shownRelPath(deskRoot, file))
  const unchecked = []
  const left = names.filter((name) => {
    const status = spawnGit("git", ["-C", deskRoot, "--literal-pathspecs", "status", "--porcelain", "--", name], { windowsHide: true, encoding: "utf8", timeout: 10000 })
    if (status.status !== 0) unchecked.push(name)
    return status.status === 0 && status.stdout !== ""
  })
  // A desk outside Git has nothing to commit.
  if (unchecked.length > 0 && ["git", "unreadable"].includes(gitRepositoryState(deskRoot, spawnGit).state)) {
    Object.assign(answer, { unchecked_paths: unchecked, unchecked_note: "Look at `unchecked_paths` with `git status`, and save what is uncommitted with desk_save `paths`: Git didn't answer for them." })
  }
  return left.length === 0 ? answer : { ...answer, uncommitted_paths: left, uncommitted_note: "Save `uncommitted_paths` with desk_save `paths`: an earlier Desk server stopped before it committed them." }
}

/** task_update's handler. The same call sent again returns the earlier save's result, or finishes that save. */
export async function withSaveReceipt(args, update) {
  const { saveReceipt: receipt } = args
  if (!receipt) return update(args)
  const answer = await answerWith(args, update)
  return withReplaced(answer, receipt.replaced, args.input.into_task)
}

async function answerWith(args, update) {
  const { deskRoot, person = null, input, saveReceipt: receipt } = args
  const { prior } = receipt
  if (!taskMoveRequested(input)) receipt.endsWith(lastWrite(input))
  if (prior === null) return run(receipt, args, update)
  if (prior.complete) {
    receipt.settle()
    return alreadySaved(args, prior)
  }
  // Nothing says what an earlier server did. Somebody has read the card since, and sends this at the revision it has now.
  if (prior.steps.some(({ part }) => part === "unknown")) return run(receipt, args, update)
  const kept = prior.steps.findLast(({ part }) => part === "kept_card")
  // A call that began to move its card is only reported, so nothing else of it is finished either.
  const began = prior.steps.some((step) => step.part === "move" && landed(step) !== false)
  if (!began && kept?.log && existsSync(kept.log.file)) commitLogEntry({ ...args, spawnGit: args.spawnGit ?? spawnSync, file: kept.log.file })
  if (!began && kept?.card && fileHash(kept.card.file) === kept.card.after) {
    const { commit, ...rest } = await finishCardSave({ ...args, file: kept.card.file, commit: { message: `task_update: ${Object.values(taskAt(path.dirname(kept.card.file))).join("/")}` } })
    if (commit) return stillToDo({ ...rest, status: failedAs(commit), commit, path: shownRelPath(deskRoot, kept.card.file) }, "The rest of this call has not run.", FINISH)
  }
  const steps = prior.steps.map((step) => ({ ...step, landed: step.part === "kept_card" && foldsOnly(input) ? false : landed(step) }))
  for (const step of steps) if (step.landed === null && step.done && addedAndThere(input, step, steps)) step.landed = true
  if (steps.every((step) => step.landed === false)) return namingUncommitted(args, kept, () => run(receipt, args, update))
  const done = steps.filter((step) => step.landed)
  const has = (part) => done.some((step) => step.part === part)
  const merges = input.into_task !== undefined
  // On a branch that publishes to the default one, a merge commits the card's update only with the move.
  const halfMerged = merges && has("card") && !has("move") && defaultBranchForPublication(personPrefix(deskRoot, person), args.spawnGit ?? spawnSync) !== null
  // The record stays: until somebody sends what is missing, this same call must not run again.
  if (halfMerged || steps.some((step) => step.landed === null || (step.part === "move" && step.landed)) || worktreePublication()) {
    // The hash says that its sender has read this card, and nothing about the one that stays.
    const keptChanged = steps.some((step) => step.part === "kept_card" && step.landed === null)
    const missing = receipt.informed && !keptChanged ? await stillMissing(args, steps) : null
    if (missing !== null) return saveMissing(args, missing, update)
    const answer = await unfinished(args, { ...prior, steps })
    receipt.assertCurrent()
    return answer
  }
  receipt.resume(done)
  receipt.begin()
  return namingUncommitted(args, kept, () => run(receipt, args, async () => {
    const finished = await finishCommits(args, done)
    if (finished.commit) return has(lastWrite(input)) ? finished : stillToDo(finished, "The rest of this call has not run.", FINISH)
    const note = "Desk had already written part of this same call, so it finished the rest and wrote nothing twice."
    if (has(lastWrite(input))) return { ...finished, status: "updated", path: shownRelPath(deskRoot, cardFile(done)), already_saved_note: note }
    // The card's own update is in, so only the merge is left.
    const left = merges && has("card") ? { carried: kept?.done === true, input: Object.fromEntries(Object.entries(input).filter(([name]) => TASK_MOVE_FIELDS.includes(name))) } : {}
    return { ...await update({ ...args, ...left }), already_saved_note: note }
  }))
}
