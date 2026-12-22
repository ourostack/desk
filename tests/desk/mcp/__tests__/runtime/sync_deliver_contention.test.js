import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"

const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))

function git(root, ...args) {
  const run = spawnSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  return run.stdout.trim()
}

function commit(root, subject, content) {
  const file = subject === "second" ? "b.md" : "ship.md"
  writeFileSync(join(root, file), content)
  git(root, "add", file)
  git(root, "commit", "-qm", subject)
}

function report(file) {
  const commands = new Map()
  const problems = []
  for (const entry of readFileSync(file, "utf8").trim().split("\n").map(JSON.parse)) {
    if (entry.event === "cmd_name") commands.set(entry.sid, entry.name)
    if (entry.event === "error" && !/not a working tree|could not apply|cannot lock ref 'refs\/remotes\/|failed to push/u.test(entry.msg)) problems.push(`${commands.get(entry.sid)}: ${entry.msg}`)
    if (entry.event === "exit" && entry.code && !["merge-base", "worktree", "push", "fetch", "diff"].includes(commands.get(entry.sid))) problems.push(`${commands.get(entry.sid)}=${entry.code}`)
  }
  return problems
}

test("eight workers replay the same shared card", async () => {
  const origin = await mkTempRoot("desk-deliver-origin-")
  const desk = await mkTempRoot("desk-deliver-desk-")
  const other = await mkTempRoot("desk-deliver-other-")
  const card = (hour, body) => `---\ntitle: Ship it\nstatus: doing\nupdated: 2026-10-28T${hour}:00:00Z\n---\n\n## Progress\n\n- started\n${body}`
  git(origin, "init", "--bare", "-q", "--initial-branch=main")
  git(other, "init", "-q", "--initial-branch=main")
  git(other, "remote", "add", "origin", origin)
  commit(other, "seed", card(10, ""))
  git(other, "push", "-qu", "origin", "main")
  git(desk, "clone", "-q", origin, ".")
  git(desk, "config", "user.email", "test@example.com")
  git(desk, "config", "user.name", "Test")
  commit(other, "elsewhere", card(11, "- elsewhere\n"))
  git(other, "push", "-q", "origin", "main")
  commit(desk, "first", card(12, "- here\n"))
  commit(desk, "second", "b\n")
  const results = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(id => new Promise(resolve => {
    const trace = join(other, `worker-${id}.jsonl`)
    const child = spawn(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], {
      env: { ...process.env, GIT_TRACE2_EVENT: trace }, stdio: ["ignore", "ignore", "pipe"],
    })
    let said = ""
    child.stderr.on("data", chunk => { said += chunk })
    child.on("close", code => resolve({ code, trace, said }))
  })))
  const history = git(origin, "log", "--format=%s", "main")
  const errors = results.filter(result => result.code !== 0).map(({ code, trace, said }) => ({ code, events: report(trace), said: said.slice(0, 110) }))
  assert.equal(errors.length, 0, JSON.stringify({ errors, history }))
  assert.equal(history, "second\nfirst\nelsewhere\nseed")
})
