import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { filesAt } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"

const git = (cwd, ...a) => {
  const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" })
  assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`)
  return r.stdout
}

// `filesAt` read main's version of a `track.md`/`log.md` by splitting each `ls-tree` line on every tab. A path that itself holds a tab
// was cut short, so the file was not found and its newer text was dropped on publication. It must split at the first tab only (#3460).
test("filesAt keeps the whole name of a file under a path that holds a tab", { skip: process.platform === "win32" && "Windows refuses a tab in a file name" }, () => {
  const top = mkdtempSync(path.join(os.tmpdir(), "desk-nt-"))
  git(top, "init", "-b", "main")
  git(top, "config", "user.email", "t@example.com")
  git(top, "config", "user.name", "T")
  const rel = "we\tird/track.md" // a directory name with a tab in it: legal in Git, and the exact shape that broke the naive split
  mkdirSync(path.join(top, "we\tird"), { recursive: true })
  writeFileSync(path.join(top, rel), "newer text\n")
  git(top, "add", "--", rel)
  git(top, "commit", "-m", "track under a tabbed path")
  const got = filesAt(spawnSync, top, "HEAD", [rel])
  assert.ok(got instanceof Map, "filesAt should read the tree")
  assert.ok(got.has(rel), `the whole tabbed path must be a key: ${JSON.stringify([...got.keys()])}`)
})
