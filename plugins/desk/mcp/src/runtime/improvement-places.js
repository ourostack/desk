// The improvement writer retries what it left uncommitted. A place file beside a card is not evidence that Desk wrote it, so its exact name and
// bytes are pinned in the checkout's own Git folder. A log entry's place is in that entry's record instead (`log-entries.js`).
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { gitDirs } from "./fast-refs.js"

function queue(folder) {
  const { gitDir, top } = gitDirs(folder)
  const id = createHash("sha256").update(path.relative(top, folder)).digest("hex").slice(0, 32)
  return path.join(gitDir, `desk-pending-places-${id}`)
}

const pinned = (bytes) => createHash("sha256").update(bytes).digest("hex")

/** Pins the place just written to `file`, so a later improvement commit may take it. */
export function queuePlace(file, text) {
  const dir = queue(path.dirname(file))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw Object.assign(new Error("Check the pending places folder in the Git directory and replace the link with a real folder. Desk cannot record a place outside its checkout."), { code: "desk_place_queue_unsafe" })
  const target = path.join(dir, path.basename(file))
  writeFileSync(`${target}.tmp`, JSON.stringify({ expected: pinned(text) }), { flag: "wx", mode: 0o600 })
  renameSync(`${target}.tmp`, target)
}

/** The receipt of a place Desk itself left beside an improvement card, or null: a matching name alone could be somebody's draft. */
export function pendingImprovementPlace(file) {
  if (!/^\.desk-place-improvement-[0-9a-f]{64}-[0-9a-f-]{36}\.json$/u.test(path.basename(file))) return null
  const receipt = path.join(queue(path.dirname(file)), path.basename(file))
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 1024 || !lstatSync(receipt, { throwIfNoEntry: false })?.isFile()) return null
  return JSON.parse(readFileSync(receipt, "utf8")).expected === pinned(readFileSync(file)) ? receipt : null
}
