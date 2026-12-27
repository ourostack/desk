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

// The nearest folder at or above `root` that holds a `.git` entry is the checkout's top, as Git decides it. It is read from the folders, because a Git process on a loaded machine can run past its time and then file the commit under the subfolder. A folder that is no checkout is its own top; one that does not exist throws, which both callers answer with an empty ledger.
function topOf(root) {
  const start = realpathSync(root)
  if (!tops.has(start)) {
    let dir = start
    while (!existsSync(path.join(dir, ".git")) && path.dirname(dir) !== dir) dir = path.dirname(dir)
    tops.set(start, existsSync(path.join(dir, ".git")) ? dir : start)
  }
  return tops.get(start)
}

function ledgerPath(root, env) {
  return path.join(resolveDeskStateDir({ env }), FOLDER, `${lastStartRootKey(topOf(root))}.txt`)
}

/** Records `commitSha` (or the commit now at HEAD of `root` when omitted) as one Desk's tools made. Never throws. */
export function recordToolCommit(root, env = process.env, commitSha = null) {
  try {
    let sha = typeof commitSha === "string" ? commitSha.trim() : ""
    if (!SHA.test(sha)) {
      const head = fastGitAnswer(root, ["rev-parse", "--verify", "HEAD^{commit}"]) ?? spawnSync("git", ["-C", root, "rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", windowsHide: true, timeout: 5000 })
      sha = head.status === 0 ? head.stdout.trim() : ""
    }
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
