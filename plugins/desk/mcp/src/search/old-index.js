// Desk versions that index differently each keep their own index file (db/init.js), and builds before that kept one in
// `.state/desk-index.sqlite`, which could grow to many gigabytes. At start this build removes every index but its own
// that no process has open: another version still running in a session keeps its file, or builds it again, and a later
// start tries again.
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile, rm, stat, unlink } from "node:fs/promises"
import * as path from "node:path"
import { indexDbPath } from "../db/init.js"
import { LAST_START_ROOTS_DIR } from "../runtime/last-start.js"

const INDEX_FILE = /^(desk-index(?:-[0-9a-f]{12})?\.sqlite)(?:\.corrupt-\d+)?(?:-wal|-shm)?$/u

// True only when `lsof` ran and found none of `files` open: it exits 1 with no output then. Windows has no lsof, and
// there a file another process has open cannot be deleted, so the deletion itself is the check.
async function noneOpen(files, { platform, run }) {
  if (platform === "win32") return true
  const result = await run("lsof", ["-t", "--", ...files])
  return result.error === undefined && result.status === 1 && String(result.stdout).trim() === ""
}

/** Runs a command and resolves with its exit status and output, or with the error that kept it from running. */
export function runCommand(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, encoding: "utf8", timeout: 10_000 }, (error, stdout) => {
      resolve(error === null ? { status: 0, stdout } : typeof error.code === "number" ? { status: error.code, stdout } : { error, stdout })
    })
  })
}

export async function removeOldIndex(stateDir, { platform = process.platform, run = runCommand } = {}) {
  const indexes = new Map()
  try {
    for (const name of await readdir(stateDir)) {
      const index = INDEX_FILE.exec(name)?.[1]
      if (index !== undefined && index !== path.basename(indexDbPath(stateDir))) indexes.set(index, [...(indexes.get(index) ?? []), path.join(stateDir, name)])
    }
  } catch {
    return { removed: false, bytes: 0 }
  }
  let bytes = 0
  for (const files of indexes.values()) {
    if (!await noneOpen(files, { platform, run })) continue
    for (const file of files) {
      try {
        const size = (await stat(file)).size
        await unlink(file)
        bytes += size
      } catch {
        // In use (Windows) or already gone: left for the next start.
      }
    }
  }
  return { removed: bytes > 0, bytes }
}

/** A worktree of a desk keeps its search files in `<deskStateDir>/search/<root key>`. Removes the folders whose worktree, named by its last-start record, is gone. */
export async function removeGoneWorktreeSearch(deskStateDir) {
  const searchDir = path.join(deskStateDir, "search")
  for (const key of await readdir(searchDir).catch(() => [])) {
    try {
      const { root } = JSON.parse(await readFile(path.join(deskStateDir, LAST_START_ROOTS_DIR, `${key}.json`), "utf8"))
      if (typeof root === "string" && !existsSync(root)) await rm(path.join(searchDir, key), { recursive: true, force: true })
    } catch {
      // No record of whose folder it is, or a file still in use: left alone.
    }
  }
}
