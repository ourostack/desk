// #4405: a commit runs Git synchronously, so a slow pre-commit hook holds the server's only thread and no timer inside it can answer. Drives the real bootstrap.cjs, idle proxy, server and Git over stdio.

import assert from "node:assert/strict"
import { chmodSync, readFileSync } from "node:fs"
import * as path from "node:path"
import test from "node:test"
import { git, makeGitDesk, settled, startDesk, writeFile } from "../runtime/_admission_fixtures.js"

// Longer than the idle proxy's 50 seconds, so the server can't be the one that answers.
const HOOK_SECONDS = 65

test("while a commit hook holds the server, task_update is answered in time with what it saved, and sending it again adds nothing twice", async (t) => {
  const fixture = await makeGitDesk("desk-slow-hook-")
  git(fixture.desk, "config", "user.name", "Desk Test")
  git(fixture.desk, "config", "user.email", "desk-test@example.invalid")
  const held = path.join(fixture.root, "held").replaceAll("\\", "/")
  const hook = path.join(fixture.desk, ".git", "hooks", "pre-commit")
  writeFile(hook, `#!/bin/sh\n[ -e '${held}' ] && exit 0\n: > '${held}'\nsleep ${HOOK_SECONDS}\n`)
  chmodSync(hook, 0o755)
  const session = await startDesk(fixture, { entry: "bootstrap", args: ["--root", fixture.desk] })
  t.after(() => session.close())
  await session.statusUntil(settled, { deadlineMs: 60_000 })
  const update = { track: "ops", slug: "harbor-lights", log: "Ferry departed late", note: "Fog on the harbor" }

  // 60 seconds is what common MCP clients wait.
  const answer = await session.call("task_update", update, { timeout: 60_000 })
  assert.equal(answer.payload.status, "saving", JSON.stringify(answer.payload))
  assert.equal(answer.isError, false)
  assert.deepEqual(answer.payload.saved, { card: true, log: true })
  assert.equal(answer.payload.waiting_on, "committing the card")
  assert.match(answer.payload.summary, /after 50 seconds/u, "the idle proxy answered")

  const again = await session.call("task_update", update, { timeout: 60_000 })
  assert.equal(again.payload.status, "already_saved", JSON.stringify(again.payload))
  assert.deepEqual(again.payload.already_saved, ["log", "note"])
  assert.equal(again.payload.already_saved_problem, undefined)
  const count = (file, text) => readFileSync(path.join(fixture.desk, "ops/harbor-lights", file), "utf8").split(text).length - 1
  assert.equal(count("log.md", update.log), 1)
  assert.equal(count("task.md", update.note), 1)
  assert.match(git(fixture.desk, "log", "--format=%s"), /task_update: ops\/harbor-lights/u)
})
