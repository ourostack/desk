import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { removeTree } from "../_remove_tree.js"
import { createWorkJournal, runWorkCommand } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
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
  return { a, b, origin: path.join(root, "shared.git"), journal: (repo, extra = {}) => createWorkJournal({ repo, card: card.id, ...extra }) }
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

test("an exact old ref is required at push time even when a stale fast-forward would otherwise create it", async (t) => {
  const f = fixture(t)
  git(f.origin, "config", "receive.denyNonFastForwards", "true")
  const writer = f.journal(f.a)
  assert.equal(await writer.swap(null, { revision: 1 }), true)
  const first = git(f.origin, "rev-parse", writer.ref)
  assert.equal(await writer.swap(await writer.read(), { revision: 2 }), true)
  assert.equal(git(f.origin, "rev-parse", `${writer.ref}^`), first)
  const stale = f.journal(f.b, { spawn: async (command, args, options) => {
    if (args.includes("push")) git(f.origin, "update-ref", "-d", writer.ref, git(f.origin, "rev-parse", writer.ref))
    return runWorkCommand(command, args, options)
  } })
  const before = await stale.read()
  assert.equal(await writer.swap(await writer.read(), { revision: 3 }), true)
  assert.equal(await stale.swap(before, { revision: 4 }), false)
  assert.equal(await writer.read(), null)
})

test("a pinned clone never moves its continuation backward when another reader observes a concurrent writer", async (t) => {
  const f = fixture(t)
  const writer = f.journal(f.b)
  assert.equal(await writer.swap(null, { revision: 1 }), true)
  const initialCommit = git(f.origin, "rev-parse", writer.ref)
  const observer = f.journal(f.a, { initialCommit })
  const stale = await observer.read()
  let moved = false
  const delayed = f.journal(f.a, { initialCommit, spawn: async (command, args, options) => {
    const result = await runWorkCommand(command, args, options)
    if (!moved && args.includes("show")) {
      moved = true
      assert.equal(await writer.swap(await writer.read(), { revision: 2 }), true)
      assert.equal((await observer.read()).revision, 2)
    }
    return result
  } })
  await assert.rejects(delayed.read(), { code: "work_journal_history_mismatch" })
  assert.equal(await observer.swap(stale, { revision: 3 }), false)
  assert.equal((await f.journal(f.a, { initialCommit }).read()).revision, 2)
  assert.equal((await writer.read()).revision, 2)
})

test("concurrent polls recording the same verified head can both read it", async (t) => {
  const f = fixture(t)
  const writer = f.journal(f.b)
  assert.equal(await writer.swap(null, { revision: 1 }), true)
  const initialCommit = git(f.origin, "rev-parse", writer.ref)
  const observer = f.journal(f.a, { initialCommit })
  await observer.read()
  assert.equal(await writer.swap(await writer.read(), { revision: 2 }), true)
  const delayed = f.journal(f.a, { initialCommit, spawn: async (command, args, options) => {
    if (args.includes("update-ref")) assert.equal((await observer.read()).revision, 2)
    return runWorkCommand(command, args, options)
  } })
  assert.equal((await delayed.read()).revision, 2)
})

test("a late continuation update cannot overwrite the newer revision another reader recorded in the same clone", async (t) => {
  const f = fixture(t)
  const writer = f.journal(f.b)
  assert.equal(await writer.swap(null, { revision: 1 }), true)
  const initialCommit = git(f.origin, "rev-parse", writer.ref)
  const observer = f.journal(f.a, { initialCommit })
  await observer.read()
  assert.equal(await writer.swap(await writer.read(), { revision: 2 }), true)
  const delayed = f.journal(f.a, { initialCommit, spawn: async (command, args, options) => {
    if (args.includes("update-ref")) {
      assert.equal(await writer.swap(await writer.read(), { revision: 3 }), true)
      assert.equal((await observer.read()).revision, 3)
    }
    return runWorkCommand(command, args, options)
  } })
  await assert.rejects(delayed.read(), { code: "work_journal_history_mismatch" })
  assert.equal(git(f.a, "for-each-ref", "--format=%(objectname)", "refs/desk-journal-seen"), git(f.origin, "rev-parse", writer.ref))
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

function scriptedJournal(t, steps) {
  const calls = []
  t.after(() => assert.equal(steps.length, 0, "every expected Git command must run"))
  return {
    calls,
    ...createWorkJournal({
      repo: "journal-fixture", card: card.id,
      spawn: async (command, args, options) => {
        const step = steps.shift()
        assert.ok(step, `unexpected command: ${args.join(" ")}`)
        assert.equal(command, "git")
        assert.ok(args.includes(step.command), `${step.command}: ${args.join(" ")}`)
        calls.push({ args, input: options.input })
        return { status: 0, stdout: "", stderr: "", ...step.result }
      },
    }),
  }
}

const parentHead = "a".repeat(40)
const proposedHead = "b".repeat(40)
const readSteps = (value, head = parentHead) => [
  { command: "ls-remote", result: { stdout: `${head}\trefs/heads/fixture\n` } },
  { command: "fetch" },
  { command: "show", result: { stdout: JSON.stringify(value) } },
]
const writeSteps = (push) => [
  { command: "hash-object", result: { stdout: `${"c".repeat(40)}\n` } },
  { command: "mktree", result: { stdout: `${"d".repeat(40)}\n` } },
  { command: "commit-tree", result: { stdout: `${proposedHead}\n` } },
  { command: "push", result: push },
]
const absentStep = () => ({ command: "ls-remote", result: { status: 2 } })

test("the asynchronous command transport writes stdin and preserves stdout, stderr and exit failures", { timeout: 15_000 }, async () => {
  const successful = await runWorkCommand(process.execPath, ["-e", `
    let input = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => { input += chunk })
    process.stdin.on("end", () => {
      process.stdout.write(input.toUpperCase())
      process.stderr.write("diagnostic")
    })
  `], { input: "record\n", encoding: "utf8", timeout: 5_000 })
  assert.deepEqual(successful, { status: 0, stdout: "RECORD\n", stderr: "diagnostic", error: null })
  const failed = await runWorkCommand(process.execPath, ["-e", "process.stderr.write('Git access refused'); process.exitCode = 7"], {
    encoding: "utf8", timeout: 5_000,
  })
  assert.equal(failed.status, 7)
  assert.equal(failed.error.code, 7)
  assert.equal(failed.stderr, "Git access refused")
})

test("an early stdin close is a transport failure even when the child exits successfully", { timeout: 10_000 }, async () => {
  const result = await runWorkCommand(process.execPath, ["-e", "process.stdout.write('input was not read')"], {
    input: Buffer.alloc(8 * 1024 * 1024, "x"), encoding: "utf8", timeout: 5_000,
  })
  assert.equal(result.status, null)
  assert.ok(["EPIPE", "ECONNRESET", "EOF"].includes(result.error?.code), result.error?.stack)
  assert.equal(result.stdout, "input was not read")
})

test("Git access failures retain the available diagnostic and the failed command", async (t) => {
  for (const [result, message] of [
    [{ status: 128, stderr: " permission denied\n" }, "permission denied"],
    [{ status: null, error: new Error("transport disconnected") }, "transport disconnected"],
    [{ status: 3 }, "exit 3"],
  ]) {
    const journal = scriptedJournal(t, [{ command: "ls-remote", result }])
    await assert.rejects(journal.read(), (error) => {
      assert.equal(error.code, "work_journal_git_failed")
      assert.ok(error.message.endsWith(message), error.message)
      assert.deepEqual(error.command, ["git", "-C", "journal-fixture", "ls-remote", "--exit-code", "origin", journal.ref])
      return true
    })
  }
})

test("malformed remote heads and non-object records fail before a journal version can be replaced", async (t) => {
  const invalidHead = scriptedJournal(t, [{ command: "ls-remote", result: { stdout: "not-a-commit\trefs/heads/fixture\n" } }])
  await assert.rejects(invalidHead.read(), { code: "work_journal_head_invalid" })
  assert.equal(invalidHead.calls.length, 1)
  for (const value of [null, [], 42, "not a record"]) {
    const journal = scriptedJournal(t, readSteps(value))
    await assert.rejects(journal.read(), { code: "work_journal_record_invalid" })
  }
  const invalidJson = readSteps({})
  invalidJson.at(-1).result.stdout = "{truncated"
  await assert.rejects(scriptedJournal(t, invalidJson).read(), SyntaxError)
})

test("a copied record cannot substitute for the version read by this journal", async (t) => {
  const journal = scriptedJournal(t, readSteps({ revision: 1 }))
  const before = await journal.read()
  await assert.rejects(journal.swap({ ...before }, { revision: 2 }), { code: "work_journal_read_first" })
  assert.equal(journal.calls.length, 3, "reject the replacement before writing Git objects")
})

test("a successful push without matching readback never claims a confirmed replacement", async (t) => {
  for (const readback of [[absentStep()], readSteps({ revision: 1 }, proposedHead)]) {
    const journal = scriptedJournal(t, [...writeSteps({ status: 0 }), ...readback])
    assert.equal(await journal.swap(null, { revision: 2 }), false)
  }
})

test("explicit Git rejection is contention even when the remote ref is still absent", async (t) => {
  for (const push of [
    { status: 1, stdout: "! [rejected] fixture (fetch first)" },
    { status: 128, stderr: "fatal: cannot lock ref 'refs/heads/fixture': reference already exists" },
    { status: null, stdout: "! [rejected] fixture (non-fast-forward)" },
  ]) {
    const journal = scriptedJournal(t, [...writeSteps(push), absentStep()])
    assert.equal(await journal.swap(null, { revision: 1 }), false)
  }
})

test("Git without expected-ref support fails closed instead of falling back to an unconditional push", async (t) => {
  const journal = scriptedJournal(t, [...readSteps({ revision: 1 }), ...writeSteps({ status: 129, stderr: "unknown option" })])
  await assert.rejects(journal.swap(await journal.read(), { revision: 2 }), { code: "work_journal_git_failed" })
  assert.equal(journal.calls.filter(({ args }) => args.includes("push")).length, 1)
})

test("an unconfirmed transport failure with no competing version remains an error", async (t) => {
  for (const existing of [false, true]) {
    const before = { revision: 1 }
    const journal = scriptedJournal(t, [
      ...(existing ? readSteps(before) : []),
      ...writeSteps({ status: 128, stderr: "connection lost before confirmation" }),
      ...(existing ? readSteps(before) : [absentStep()]),
    ])
    const observed = existing ? await journal.read() : null
    await assert.rejects(journal.swap(observed, { revision: 2 }), (error) => {
      assert.equal(error.code, "work_journal_push_unconfirmed")
      assert.ok(error.message.endsWith("connection lost before confirmation"))
      assert.deepEqual(error.command, ["git", "-C", "journal-fixture", "push", "--porcelain", `--force-with-lease=${journal.ref}:${existing ? parentHead : ""}`, "origin", `${proposedHead}:${journal.ref}`])
      return true
    })
  }
})
