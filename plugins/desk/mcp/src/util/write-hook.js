import { randomUUID } from "node:crypto"
import { chmodSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { renameWithRetry } from "./rename-retry.js"

/**
 * Puts `text` at `file` as an executable hook by renaming a finished copy over it. The shell reads a hook as it runs it, so
 * rewriting the live file lets a commit already inside it read the new text from its old offset and stop with a syntax
 * error (#3708). After a rename the running shell keeps the old file and the next run gets the whole new one. Where the
 * rename is still refused (Windows, with the hook open), the hook is written in place as before.
 */
export function writeHookAtomic(file, text, { rename } = {}) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, text)
    chmodSync(temporary, 0o755)
    renameWithRetry(temporary, file, rename ? { rename } : {})
  } catch {
    try {
      unlinkSync(temporary)
    } catch {
      // Nothing was left behind.
    }
    writeFileSync(file, text)
  }
  chmodSync(file, 0o755)
}
