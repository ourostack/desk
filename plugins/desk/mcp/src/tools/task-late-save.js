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
import { keptStatus, notWritten, stillToDo, TASK_MOVE_FIELDS, finishMove, shownRelPath, taskMoveRequested } from "./move.js"
import { oneLine, sectionText } from "./task-body.js"
import { findCard } from "./task-card-file.js"
import { commitLogEntry } from "./task-log.js"
import { finishCardSave, ordinaryForm } from "./task.js"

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
const ADDED = ["note", "body_append", "log"]
/** Which of the call's added texts are in the card at `file` and its log now. Each is `true`, `false`, or left out when the call has none. */
function textsThere(input, file, entry) {
  const text = existsSync(file) ? plain(readFileSync(file, "utf8")) : ""
  const logFile = path.join(path.dirname(file), "log.md")
  const log = existsSync(logFile) ? plain(readFileSync(logFile, "utf8")) : ""
  const there = {
    log: () => entry === undefined ? false : log.includes(entry.id),
    note: () => text.split("\n").some((line) => /^- \d{4}-\d\d-\d\d: /u.test(line) && line.slice(14) === oneLine(input.note)),
    // Whole lines, since other text can hold the same words.
    body_append: () => `\n${text}\n`.includes(`\n${plain(input.body_append).trim()}\n`),
  }
  return Object.fromEntries(ADDED.filter((name) => typeof input[name] === "string").map((name) => [name, there[name]()]))
}

/** Somebody else's later change to the card is no loss when this call only added text and all of it is still there. */
function addedAndThere(input, step, steps) {
  if (step.part !== "card" || Object.keys(input).some((name) => input[name] !== undefined && ![...TARGET_FIELDS, ...ADDED, ...GUARDS].includes(name))) return false
  return Object.values(textsThere(input, step.file, steps.find(({ part }) => part === "log"))).every(Boolean)
}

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
  const gone = ADDED.filter((name) => there[name] === false)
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
  const there = ADDED.filter((name) => texts[name])
  // A card that has moved already takes only the rest, where it is now. A fold's rest has gone with the card that stays.
  const moved = steps.find((step) => step.part === "move" && !existsSync(path.join(step.from, "task.md")))
  const move = moved && existsSync(path.join(moved.to, moved.card)) ? moved : undefined
  // One that has gone on from there is left to the caller, who is told where it is.
  if (moved && (!move || input.into_task !== undefined)) return null
  const left = Object.entries(input).filter(([name]) => !there.includes(name) && !(move && TASK_MOVE_FIELDS.includes(name)))
  if (!left.some(([name]) => ![...TARGET_FIELDS, ...GUARDS].includes(name))) return null
  return { file, there, move, input: { ...Object.fromEntries(left), ...(move ? taskAt(move.to) : {}) }, kept: texts.log ? [{ ...log, file: path.join(path.dirname(file), "log.md") }] : [] }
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

// Of those, the ones somebody changed after the move had read the card. What it said before is what the call meant to change.
function changedSinceMove(input, { to, card, was }) {
  const { frontmatter = {}, ...others } = valuesItReplaces(input, path.join(to, card))
  const fields = Object.entries(frontmatter).filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(was.frontmatter?.[name]))
  const now = Object.entries({ ...others, ...(fields.length > 0 && { frontmatter: Object.fromEntries(fields) }) })
  const newer = now.filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(was[name])).map(([name]) => name)
  // A pause is sent back with its reason.
  return Object.fromEntries(now.filter(([name]) => newer.includes(name) || (name === "status" && newer.includes("pause_reason"))))
}

const withReplaced = (answer, replaced, into) => replaced === null ? answer
  : { ...answer, replaced, replaced_note: into !== undefined ? `Send what still counts of \`replaced\` to ${into} with task_update: the card merged into it had these values, and this call, first sent earlier, changes them.` : "Send `replaced` back with task_update if it was newer: the card had these values, and this call, first sent earlier, changes them." }

/** Saves what `stillMissing` found. */
async function saveMissing(args, { file, there, move, input, kept }, update) {
  const { deskRoot, saveReceipt: receipt } = args
  receipt.replacing(valuesItReplaces(input, file))
  // Once the card has moved, a later send must know it too.
  receipt.resume([...(move ? [move] : []), ...kept])
  const result = await run(receipt, { ...args, input }, update)
  return {
    ...result,
    ...(there.length > 0 ? { already_there: there, already_there_note: "Desk left out `already_there`: an earlier send of this same call had written it." } : {}),
    ...(move ? { to: shownRelPath(deskRoot, move.to), check_paths: placesOf(move).map((place) => shownRelPath(deskRoot, place)), check_note: "Save `check_paths` with desk_save `paths` if `git status` lists them, and check the task's row in each track.md: the move was cut off after the folder moved." } : {}),
  }
}

/** The answer when Desk can't finish the save: what landed, and what the caller does. */
async function unfinished(args, { steps, result, problem }) {
  const { deskRoot, input } = args
  const named = [...new Set(steps.flatMap((step) => step.part === "move" ? placesOf(step) : [step.file]))]
  const files = named.filter((file) => existsSync(file))
  // Somebody can have moved the card since.
  const at = files.length === 0 && steps.at(-1).part !== "move" && await cardNow(args, steps)
  const there = at ? textsThere(input, at, steps.find(({ part }) => part === "log")) : {}
  if (at) files.push(at)
  const why = problem ?? result?.commit?.reason
  return {
    status: "unfinished",
    saved: Object.fromEntries(steps.map((step) => [step.part, step.part === "kept_card" ? step.done : step.landed ?? (step.part === "log" ? there.log : undefined) ?? "unknown"])),
    files: files.map((file) => shownRelPath(deskRoot, file)),
    summary: `task_update: Read ${files.length === 0 ? "the card, which desk_search finds," : "\`files\`"} and send only what is missing, then save them with desk_save \`paths\`: this same call stopped before it finished, and the card has changed since or Desk can't tell, so it won't run exactly this call again. If all of it is missing, add the card's current hash as \`expected_hash\`.${steps.some(({ part }) => part === "move") ? " Check the task's row in each track.md too." : ""}${why ? ` It stopped with: ${why}` : ""}`,
  }
}

// Both folders, and the file a linked card keeps its text in.
const placesOf = ({ from, to, linked = [] }) => [from, to, ...linked.filter((file) => existsSync(file))]

const failedAs = (commit) => commit.status === "unknown" ? "commit_unknown" : "commit_failed"

// Commits what landed. Returns the failed commit's answer, or the push receipts.
async function finishCommits(args, steps) {
  let answer = {}
  // What was written before a move was committed before it, or goes with it.
  for (const step of steps.slice(Math.max(0, steps.findLastIndex(({ part }) => part === "move")))) {
    const { deskRoot, spawnGit = spawnSync } = args
    if (step.part === "log") answer = { ...answer, log: commitLogEntry({ ...args, spawnGit, file: step.file }) }
    else {
      const done = await (step.part === "move" ? finishMove : finishCardSave)({ ...args, ...step })
      if (done.changed) return done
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
  receipt.willReplace = (file) => valuesItReplaces(input, file)
  if (!taskMoveRequested(input)) receipt.endsWith(lastWrite(input))
  if (prior === null) return run(receipt, args, update)
  if (prior.complete) {
    receipt.settle()
    return { ...await alreadySaved(args, prior), ...notWritten(input.into_task, prior.steps.findLast(({ part }) => part === "kept_card")?.not_written) }
  }
  // Nothing says what an earlier server did. Somebody has read the card since, and sends this at the revision it has now.
  if (prior.steps.some(({ part }) => part === "unknown")) return run(receipt, args, update)
  const kept = prior.steps.findLast(({ part }) => part === "kept_card")
  if (kept?.log && existsSync(kept.log.file)) commitLogEntry({ ...args, spawnGit: args.spawnGit ?? spawnSync, file: kept.log.file })
  if (kept?.card && fileHash(kept.card.file) === kept.card.after) {
    const { commit, ...rest } = await finishCardSave({ ...args, file: kept.card.file, commit: { message: `task_update: ${Object.values(taskAt(path.dirname(kept.card.file))).join("/")}` } })
    if (commit) return stillToDo({ ...rest, status: failedAs(commit), commit, path: shownRelPath(deskRoot, kept.card.file) }, "The rest of this call has not run.", "it isn't finished yet")
  }
  const steps = prior.steps.map((step) => ({ ...step, landed: landed(step) }))
  for (const step of steps) if (step.landed === null && step.done && addedAndThere(input, step, steps)) step.landed = true
  if (steps.every((step) => step.landed === false)) return namingUncommitted(args, kept, () => run(receipt, args, update))
  const done = steps.filter((step) => step.landed)
  const has = (part) => done.some((step) => step.part === part)
  const merges = input.into_task !== undefined
  // On a branch that publishes to the default one, a merge commits the card's update only with the move.
  const halfMerged = merges && has("card") && !has("move") && defaultBranchForPublication(personPrefix(deskRoot, person), args.spawnGit ?? spawnSync) !== null
  // The record stays: until somebody sends what is missing, this same call must not run again.
  if (halfMerged || steps.some((step) => step.landed === null || (step.part === "move" && step.landed && !step.commit)) || worktreePublication()) {
    const missing = receipt.informed ? await stillMissing(args, steps) : null
    if (missing !== null) return saveMissing(args, missing, update)
    const answer = await unfinished(args, { ...prior, steps })
    receipt.assertCurrent()
    return { ...answer, ...notWritten(input.into_task, kept?.not_written) }
  }
  if (!merges && has("move") && !has(lastWrite(input))) receipt.replacing(changedSinceMove(input, done.findLast(({ part }) => part === "move")), { afresh: true })
  receipt.resume(done)
  receipt.begin()
  return namingUncommitted(args, kept, () => run(receipt, args, async () => {
    const finished = await finishCommits(args, done)
    if (finished.changed) {
      const { saved, files } = await unfinished(args, { ...prior, steps })
      return { status: "unfinished", saved, files, check_paths: finished.changed, ...(finished.removed && { removed_paths: finished.removed }), summary: "task_update: Read `files`, save `check_paths` with desk_save `paths` once they are as they should be, then send exactly this call again: the folder has moved, but Git doesn't have the whole move, and somebody has committed part of it or removed a file of it since. Desk committed nothing now. The call then writes what is still missing of it, and nothing twice." }
    }
    if (finished.commit) return has(lastWrite(input)) ? finished : stillToDo(finished, "The rest of this call has not run.", "it isn't finished yet")
    const note = "Desk had already written part of this same call, so it finished the rest and wrote nothing twice."
    if (has(lastWrite(input))) return { ...finished, status: "updated", path: shownRelPath(deskRoot, cardFile(done)), ...(has("move") ? { to: shownRelPath(deskRoot, path.dirname(cardFile(done))) } : {}), ...notWritten(input.into_task, kept?.not_written), already_saved_note: note }
    if (merges && has("card")) {
      const carried = kept?.done === true
      const merged = await update({ ...args, carried, input: Object.fromEntries(Object.entries(input).filter(([name]) => TASK_MOVE_FIELDS.includes(name))) })
      if (carried && kept.unsure) return { ...merged, ...notWritten(input.into_task, kept.not_written), already_saved_note: note }
      const keeper = carried && [kept.card?.file, kept.file].find((file) => file && existsSync(file))
      return { ...merged, ...(keeper ? keptStatus({ into: input.into_task, now: parseMarkdownText(readFileSync(keeper, "utf8"), keeper).data.status, status: ordinaryForm(input).status }) : {}), already_saved_note: note }
    }
    if (!has("move")) return { ...await update(args), already_saved_note: note }
    const { to } = done.find(({ part }) => part === "move")
    const rest = Object.fromEntries(Object.entries(input).filter(([name]) => !TASK_MOVE_FIELDS.includes(name) && !name.startsWith("expected_")))
    const resourceTarget = input.resource === undefined && input.resources === undefined ? {} : { archived_track: false, archived_task: path.basename(path.dirname(to)) === "_archive" }
    return { status: "updated", to: shownRelPath(deskRoot, to), update: await update({ ...args, input: { ...rest, ...resourceTarget, ...taskAt(to) } }), already_saved_note: note }
  }))
}
