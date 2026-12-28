import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { readCommittedCard } from "../../../../../plugins/desk/mcp/src/tools/committed-card.js"

const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" })

// `readCommittedCard` compared the committed card at a top and prefix read from Git. It called `.trim()` on both `--show-toplevel`
// and `--show-prefix`, which eats a leading or trailing space in the path, so a card under a repo whose own path ends in a space was
// looked for at the wrong top and read as absent. Strip only Git's trailing newline, as the rest of the publish path does (#3460).
test("readCommittedCard finds a card under a repo whose top path ends in a space", { skip: process.platform === "win32" && "Windows drops a trailing space from a folder name" }, () => {
  const parent = mkdtempSync(path.join(os.tmpdir(), "desk-cc-"))
  const top = path.join(parent, "desk ") // trailing space: `.trim()` on `--show-toplevel` would point the read one directory up
  mkdirSync(path.join(top, "work", "one"), { recursive: true })
  git(top, "init", "-b", "main")
  git(top, "config", "user.email", "t@example.com")
  git(top, "config", "user.name", "T")
  const card = path.join(top, "work", "one", "task.md")
  writeFileSync(card, "---\nstatus: processing\n---\n# One\n")
  git(top, "add", "-A")
  git(top, "commit", "-m", "card")
  const got = readCommittedCard(card, spawnSync)
  assert.equal(got.state, "present", JSON.stringify(got))
  assert.equal(got.status, "processing")
})
