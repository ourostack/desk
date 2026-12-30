// task_update's side of the save receipt (runtime/save-receipt.js).

import { oneLine } from "./task-body.js"
import { findCard } from "./task-card-file.js"

/** task_update's handler: leaves out what a late-answered call already saved, and says so. */
export async function withSaveReceipt(args, update) {
  const receipt = args.saveReceipt
  if (!receipt) return update(args)
  const { input, saved, path: card } = await receipt.alreadySaved(args, { findCard, oneLine })
  if (saved.length === 0) return update(args)
  if (card !== undefined) {
    return { status: "already_saved", path: card, already_saved: saved, next: "Don't send it again: an earlier call, answered before it finished, saved this text." }
  }
  return { ...await update({ ...args, input }), already_saved: saved }
}
