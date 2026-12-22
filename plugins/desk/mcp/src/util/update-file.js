import { createHash, randomUUID } from "node:crypto"
import { linkSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"

import { renameWithRetry } from "./rename-retry.js"

function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

/** Moves `from` over `file`; false when another writer has already moved it. */
function moved(from, file) {
  try {
    renameWithRetry(from, file)
    return true
  } catch (error) {
    if (error.code === "ENOENT") return false
    throw error
  }
}

/**
 * Changes a small text file that other processes change too, keeping everybody's changes and never waiting on anyone. `change(text)` gets
 * the text as it is now (null when there is no file) and returns the new text, or null to leave it; it runs again when another writer got
 * in first, so it must only compute. Returns the text written, or null.
 *
 * The successor of each text has one name, made from that text, and `link` gives a name to one writer only. The others see it, move it
 * into place themselves if its writer has not, and change what it says, so a writer that dies leaves nothing to wait for. Only three
 * writers interleaving within the same few microseconds can still lose one change.
 */
export function updateFileSync(file, change, { link = linkSync } = {}) {
  for (;;) {
    const seen = readText(file)
    const text = change(seen)
    if (text === null) return null
    const mine = `${file}.${randomUUID()}.tmp`
    const next = `${file}.next-${createHash("sha256").update(seen ?? "").digest("hex").slice(0, 32)}`
    try {
      writeFileSync(mine, text, { mode: 0o600 })
      try {
        link(mine, next)
      } catch (error) {
        if (error.code === "EEXIST") {
          if (readText(file) === seen) moved(next, file)
          continue
        }
        // A disk without hard links: the last whole write wins.
        renameWithRetry(mine, file)
        return text
      }
      if (readText(file) !== seen) {
        // Either another writer moved this change into place, or it was made from an old text and is taken back.
        try {
          unlinkSync(next)
          continue
        } catch (error) {
          if (error.code !== "ENOENT") throw error
          return text
        }
      }
      moved(next, file)
      return text
    } finally {
      rmSync(mine, { force: true })
    }
  }
}
