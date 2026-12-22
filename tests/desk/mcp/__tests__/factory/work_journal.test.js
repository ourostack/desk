import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { removeTree } from "../_remove_tree.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { reconcileWork } from "../../../../../plugins/desk/mcp/src/factory/work-reconcile.js"

const journalUrl = new URL("../../../../../plugins/desk/mcp/src/factory/work-journal.js", import.meta.url).href
const card = { id: "github.com/example/desk#work/repair", revision: "a", status: "processing", nudge: true, rest: null }
function git(repo, ...args) {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "work-journal-"))
  t.after(() => removeTree(root))
  git(root, "init", "--bare", "--quiet", "shared.git")
  git(root, "clone", "--quiet", path.join(root, "shared.git"), "host-a")
  git(root, "clone", "--quiet", path.join(root, "shared.git"), "host-b")
  const a = path.join(root, "host-a")
  const b = path.join(root, "host-b")
  return { a, b, journal: (repo, extra = {}) => createWorkJournal({ repo, card: card.id, ...extra }) }
}

test("separate processes in separate clones cannot replace the same shared version with different records", { timeout: 60_000 }, async (t) => {
  const f = fixture(t)
  const children = [f.a, f.b].map((repo, index) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { createWorkJournal } = await import(process.argv[2])
      const journal = createWorkJournal({ repo: process.argv[1], card: ${JSON.stringify(card.id)} })
      const before = await journal.read()
      process.send({ ready: true })
      process.once("message", async () => {
        try { process.send({ swapped: await journal.swap(before, { revision: 1, writer: ${index} }) }) }
        catch (error) { process.send({ error: error.stack }) }
        process.disconnect()
      })
    `, repo, journalUrl], { stdio: ["ignore", "pipe", "pipe", "ipc"] })
    const exited = once(child, "exit")
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += chunk })
    t.after(() => { if (child.exitCode === null) child.kill() })
    return { child, ready: once(child, "message"), exited, stderr: () => stderr }
  })
  await Promise.all(children.map(({ ready }) => ready))
  const replies = children.map(({ child }) => once(child, "message"))
  children.forEach(({ child }) => child.send("go"))
  const results = (await Promise.all(replies)).map(([reply]) => reply)
  assert.ok(results.every((reply) => !reply.error), JSON.stringify(results))
  assert.equal(results.filter((reply) => reply.swapped).length, 1)
  await Promise.all(children.map(async ({ exited, stderr }) => assert.equal((await exited)[0], 0, stderr())))
  const record = await f.journal(f.a).read()
  assert.equal(record.writer, results.findIndex((reply) => reply.swapped))
  assert.deepEqual(await f.journal(f.b).read(), record)
  assert.equal(git(f.a, "status", "--porcelain"), "")
})

test("a lost push reply is confirmed by remote readback, not replayed or mistaken for rejection", async (t) => {
  const f = fixture(t)
  const journal = f.journal(f.a, { spawn: (...args) => {
    const result = spawnSync(...args)
    return args[1].includes("push") && result.status === 0
      ? { ...result, status: 128, stderr: "simulated disconnect after the remote accepted the push" } : result
  } })
  const first = { revision: 1, operation: "pending" }
  assert.equal(await journal.swap(null, first), true)
  assert.deepEqual(await f.journal(f.b).read(), first)
  const before = await journal.read()
  assert.equal(await journal.swap(before, { revision: 2, operation: "observed" }), true)
  assert.equal((await f.journal(f.b).read()).revision, 2)
})

test("a second clone helps an interrupted pending effect with the original key and then verifies activity", async (t) => {
  const f = fixture(t)
  const now = Date.parse("2026-12-22T12:00:00Z")
  let actual = { observed_at: new Date(now).toISOString(), card: { ...card, status: "processing" }, lanes: [] }
  const keys = []
  const options = {
    card, now, mode: "act", launch: true, inspect: async () => actual,
    routes: [async (operation) => { keys.push(operation.key); throw new Error("simulated host disconnect") }],
  }
  assert.equal((await reconcileWork({ ...options, ...f.journal(f.a) })).result, "effect_unknown")
  const second = await reconcileWork({
    ...options, ...f.journal(f.b), inspect: async ({ key }) => ({ ...actual, effect: actual.effect ?? { key, state: "absent" } }), routes: [async (operation) => {
      keys.push(operation.key)
      actual = { ...actual, lanes: [{ id: "lane", card_revision: "a", last_tool_at: new Date(now).toISOString(), writer: "active", open_work: false, phase: "working" }], effect: { key: operation.key, state: "present", lane: "lane" } }
      return { state: "applied", key: operation.key }
    }],
  })
  assert.equal(second.result, "progress_observed")
  assert.equal(new Set(keys).size, 1)
  assert.equal((await f.journal(f.a).read()).result, "covered")
})

test("reading an existing journal never overwrites the caller's FETCH_HEAD", async (t) => {
  const f = fixture(t)
  git(f.a, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "caller history")
  git(f.a, "push", "--quiet", "origin", "HEAD:refs/heads/main")
  git(f.b, "fetch", "--quiet", "origin", "main")
  const file = path.join(f.b, ".git", "FETCH_HEAD")
  const before = readFileSync(file, "utf8")
  assert.equal(await f.journal(f.a).swap(null, { revision: 1, operation: "pending" }), true)
  for (let n = 0; n < 2; n += 1) {
    assert.equal((await f.journal(f.b).read()).operation, "pending")
    assert.equal(readFileSync(file, "utf8"), before)
  }
})
