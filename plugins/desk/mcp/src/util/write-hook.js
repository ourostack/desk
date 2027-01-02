import { randomUUID } from "node:crypto"
import { chmodSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { renameWithRetry } from "./rename-retry.js"

function resolvedDirectory(dir) {
  try {
    return realpathSync.native(dir)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    const parent = path.dirname(dir)
    return parent === dir ? dir : path.join(resolvedDirectory(parent), path.basename(dir))
  }
}

export function readHookTracking(root, dir, git) {
  const target = resolvedDirectory(path.resolve(dir))
  const relative = path.relative(resolvedDirectory(path.resolve(root)), target)
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) return git(["ls-files", "--", target])
  // A linked worktree shares hooks with the first (main) worktree, outside its own working directory.
  const worktrees = git(["worktree", "list", "--porcelain", "-z"])
  if (worktrees.status !== 0 || worktrees.error || worktrees.signal) return worktrees
  const first = worktrees.stdout?.split("\0")[0]
  if (!first?.startsWith("worktree ")) return { status: 1, stdout: "", stderr: "hooks_worktree_unknown: Run git worktree list --porcelain to check the owning worktree before retrying" }
  return git(["--work-tree", first.slice("worktree ".length), "ls-files", "--", target])
}

export function hookTrackingFailure(result, dir) {
  if (result.status === 0 && !result.error && !result.signal && typeof result.stdout === "string") return null
  const detail = result.error?.message || result.stderr?.trim() || (result.signal ? `terminated by ${result.signal}` : `exit status ${result.status}`)
  return `git ls-files could not check whether the hooks folder is tracked (${detail}); Desk left it alone. Run git ls-files -- "${dir}" in the owning worktree successfully before retrying the install (hooks_tracking_failed)`
}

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
