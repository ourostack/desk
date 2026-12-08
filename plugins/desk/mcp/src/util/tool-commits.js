// The commits Desk's own write tools made in a desk checkout, kept as a list of ids in Desk's state folder.
//
// A desk's commits wait locally until the background push delivers them, which on a repository that merges through a
// checked pull request takes minutes. A purpose policy (`desk/content-home.js`) used to refuse every write in that
// window, because the checkout was ahead of the published base. Knowing which of the held commits Desk itself made lets
// the policy say yes to Desk's own follow-up writes and still refuse a commit made by hand.
//
// Best effort: a state folder that cannot be written only leaves a commit unrecorded, which is the old, stricter answer.

import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fastGitAnswer } from "../runtime/fast-refs.js"
import { lastStartRootKey, resolveDeskStateDir } from "../runtime/last-start.js"
import { assertNotRealStateUnderTest } from "../runtime/test-state-guard.js"

const FOLDER = "tool-commits"
// Older ids are long since on the remote; the newest are what a held range can name.
const KEEP = 2000
const SHA = /^[0-9a-f]{40,64}$/u

// Callers name the checkout by whatever folder they work in (a task's folder, the desk's folder), so the list is kept per repository: its top level.
const tops = new Map()

// The nearest folder at or above `root` that holds a `.git` entry is the checkout's top, as Git decides it, and a read of the folders needs no Git process that a busy machine could cut off.
function topByFolders(root) {
  let dir = realpathSync(root)
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function topOf(root) {
  if (!tops.has(root)) {
    let top = null
    // With GIT_DIR or GIT_WORK_TREE set, the top is whatever Git says, not what the folders say.
    if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE) {
      try { top = topByFolders(root) } catch { /* Git is asked below. */ }
    }
    if (top === null) {
      const asked = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true, timeout: 5000 })
      if (asked.status !== 0 || String(asked.stdout).trim() === "") return root
      top = String(asked.stdout).trim()
    }
    tops.set(root, path.resolve(top))
  }
  return tops.get(root)
}

function ledgerPath(root, env) {
  return path.join(resolveDeskStateDir({ env }), FOLDER, `${lastStartRootKey(topOf(root))}.txt`)
}

/** Records the commit now at HEAD of `root` as one Desk's tools made. Never throws. */
export function recordToolCommit(root, env = process.env) {
  try {
    const head = fastGitAnswer(root, ["rev-parse", "--verify", "HEAD^{commit}"]) ?? spawnSync("git", ["-C", root, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", windowsHide: true, timeout: 5000 })
    const sha = head.status === 0 ? head.stdout.trim() : ""
    if (!SHA.test(sha)) return
    const file = ledgerPath(root, env)
    assertNotRealStateUnderTest(path.dirname(file), { env })
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${sha}\n`)
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    if (lines.length > KEEP * 2) writeFileSync(file, `${lines.slice(-KEEP).join("\n")}\n`)
  } catch {
    // The commit stays unrecorded, and a policy that asks sees it as held.
  }
}

/** The ids of the commits Desk's tools made in `root`, or an empty set. Never throws. */
export function readToolCommits(root, env = process.env) {
  try {
    return new Set(readFileSync(ledgerPath(root, env), "utf8").split("\n").filter(Boolean))
  } catch {
    return new Set()
  }
}
