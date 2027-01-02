import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// Before HEAD detaches, the directory can contain only `autostash`. `git am` shares
// rebase-apply but marks it with `applying`; it keeps its own commit rules.
export function rebaseDir(gitDir, exists = existsSync) {
  if (!gitDir) return null
  // A pull that can fast-forward uses merge's autostash instead of replaying.
  if (exists(path.join(gitDir, "MERGE_AUTOSTASH"))) return gitDir
  const merge = path.join(gitDir, "rebase-merge")
  if (exists(merge)) return merge
  const apply = path.join(gitDir, "rebase-apply")
  return exists(apply) && !exists(path.join(apply, "applying")) ? apply : null
}

const advice = "Wait for the session running the Git pull or rebase to finish. `git status` shows its progress in this checkout."
export const REBASE_HELD = `${advice} Desk did not commit. Read back the files before repeating any edit.`
export const REBASE_BUSY = `${advice} Desk wrote nothing. Then retry the same call.`

function read(file) {
  try {
    return readFileSync(file, "utf8").trim()
  } catch (error) {
    // A missing head-name is normal before detaching. Any other read failure
    // leaves the original branch unverified, even if the marker goes away.
    return error.code === "ENOENT" ? "" : "unknown"
  }
}

// Only wait before reading the files to edit. Once a write has started, its
// inputs may be stale or in the autostash: never replay it against a new HEAD.
export async function waitForRebase(gitDir) {
  const dir = rebaseDir(gitDir)
  if (!dir) return null
  const head = () => read(path.join(gitDir, "HEAD")).replace(/^ref: /u, "")
  const branch = read(path.join(dir, "head-name")) || head()
  const deadline = Date.now() + 1000
  while (rebaseDir(gitDir)) {
    if (process.env.DESK_GIT_YIELD === "1" || Date.now() >= deadline) return REBASE_BUSY
    await delay(50)
  }
  if (!branch.startsWith("refs/heads/") || head() !== branch)
    return "Check the checkout before retrying. The rebase ended without confirming the original branch. Desk wrote nothing."
  return null
}
