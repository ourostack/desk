// task_update's side of the save receipt (runtime/save-receipt.js).

import * as path from "node:path"
import { taskMoveSource } from "./move.js"
import { oneLine } from "./task-body.js"
import { findCard } from "./task-card-file.js"

const problemOf = (result) => {
  const commit = result?.commit ?? result?.update?.commit
  return commit?.status ? `Its commit did not finish (${commit.status}): ${commit.reason ?? "no reason given"}` : undefined
}

async function write(receipt, args, update) {
  try {
    const result = await update(args)
    receipt.ended(problemOf(result))
    return result
  } catch (error) {
    receipt.failed(`It stopped with: ${error.message}`)
    throw error
  }
}

/** task_update's handler: leaves out what an earlier call, answered before it finished, already saved, and says so. */
export async function withSaveReceipt(args, update) {
  const { deskRoot, person = null, input, saveReceipt: receipt } = args
  if (!receipt) return update(args)
  let source
  try {
    source = taskMoveSource(deskRoot, person, input ?? {})
  } catch {
    // task_update says what is wrong with the address.
    return write(receipt, args, update)
  }
  const merges = input.into_task !== undefined
  const from = `${source.track}/${source.slug}`
  const to = merges ? from : `${input.to_track ?? source.track}/${input.to_slug ?? source.slug}`
  const find = async (name) => {
    const [track, slug] = name.split("/")
    return (await findCard({ deskRoot, person, track, slug }).catch(() => null))?.file ?? null
  }
  const { input: rest, saved, card, nothingElse, problem } = await receipt.alreadySaved({ deskRoot, person, input, from, to, find, oneLine })
  if (saved.length === 0) return write(receipt, args, update)
  const told = {
    already_saved: saved,
    already_saved_note: "An earlier call, answered before it finished, saved these, so this call did not add them again. If you meant a second copy, send it again now.",
    ...(problem === undefined ? {} : { already_saved_problem: problem }),
  }
  if (nothingElse) return { status: "already_saved", path: path.relative(deskRoot, card).split(path.sep).join("/"), ...told }
  return { ...await write(receipt, { ...args, input: rest }, update), ...told }
}
