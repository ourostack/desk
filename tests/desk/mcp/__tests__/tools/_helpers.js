// Shared scaffolding for tool tests — isolated tmp desk root + matter parsing.

// Imported first so a test file run on its own (`node --test <file>`, not
// through `npm test`) also gets the temporary HOME and XDG folders and the
// real-home write guard: these fixtures feed task_create/task_update/
// task_archive, whose terminal-status transitions write factory state under
// whatever `$XDG_STATE_HOME` resolves to at call time.
import "../_isolated_env.mjs"
import { promises as fs } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { strict as assert } from "node:assert"
import { after } from "node:test"
import matter from "gray-matter"
import { removeTree } from "../_remove_tree.js"

const tempDeskRoots = new Set()

// A git child a test started can still be writing under .git/objects when the file ends, so removal retries as _temp_roots.js does.
after(() => Promise.all([...tempDeskRoots].map((root) => removeTree(root))))

export async function mkTempDeskRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-test-"))
  tempDeskRoots.add(root)
  return root
}

export async function readFront(filePath) {
  const raw = await fs.readFile(filePath, "utf8")
  return matter(raw)
}

export async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** The text of every friction entry in `root` (a desk or a person's folder), one file each, in file-name order. */
export async function readFriction(root) {
  const folder = path.join(root, "_meta", "_friction")
  const names = (await fs.readdir(folder)).filter((name) => name.endsWith(".md")).sort()
  return (await Promise.all(names.map((name) => fs.readFile(path.join(folder, name), "utf8")))).join("\n")
}

/** The task finished and its evidence held up. */
export function clean(result, label) {
  assert.ok(["updated", "archived"].includes(result.status), label)
  assert.equal(result.done_gaps, undefined, label)
  return result
}

/** The task finished, and the answer says what is missing and what adds it. */
export function gapped(result, pattern, label) {
  assert.ok(["updated", "archived"].includes(result.status), label)
  assert.match((result.done_gaps ?? []).join("\n"), pattern, label)
  return result
}
