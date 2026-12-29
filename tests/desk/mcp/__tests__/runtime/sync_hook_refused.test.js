// #4217: a pre-push hook on this machine can refuse Desk's saves. Desk says so, keeps the saves and the refusal, and tries again only
// when something the refusal depended on has changed.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, instantClock, logBacklog, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { deskPushReceipt, readSyncStatus, runPushWorker, runSyncPushCli } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { deliver, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { overdueWords } from "../../../../../plugins/desk/mcp/src/runtime/overdue-words.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"

const SECRET = "printed-by-the-hook"

// The hook records each run outside the checkout, so a test can count pushes the way the hook's owner would.
async function hookOn(desk, body) {
  const ran = path.join(await mkTempRoot("desk-hook-runs-"), "ran")
  const write = (next) => writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh\necho ran >> '${ran}'\n${next}\n`, { mode: 0o755 })
  write(body)
  return { write, runs: () => existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").length : 0 }
}

const REFUSE = `echo 'fatal: unable to access: Connection timed out ${SECRET}' >&2\nexit 1`

function counting() {
  const seen = { picks: 0, pushes: 0 }
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick")) seen.picks += 1
    if (args.includes("push")) seen.pushes += 1
    return spawnSync(cmd, args, opts)
  }
  return { seen, spawnGit }
}

const work = (desk, options = {}) => runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, ...options })
const status = (desk) => readSyncStatus({ root: desk, env: process.env })

async function upstreamMoves(elsewhere, name) {
  await commit(elsewhere, name, "elsewhere\n", `elsewhere: ${name}`)
  git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
}

test("twenty refused saves are replayed and pushed once, then left alone until the remote, the saves or the hook change", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  const entries = logBacklog(desk, 20)
  const hook = await hookOn(desk, REFUSE)

  const first = counting()
  assert.equal((await work(desk, { spawnGit: first.spawnGit })).reason, "hook_refused")
  const refused = status(desk)
  assert.equal(refused.reason, "hook_refused")
  assert.equal(JSON.stringify(refused).includes(SECRET), false, "what the hook printed is not kept")
  const runs = hook.runs()

  for (let round = 0; round < 2; round += 1) {
    const later = counting()
    assert.equal((await work(desk, { spawnGit: later.spawnGit })).reason, "hook_refused")
    assert.deepEqual(later.seen, { picks: 0, pushes: 0 })
  }
  assert.equal(hook.runs(), runs)
  assert.equal(undeliveredCommits({ root: desk }).length, 20)
  assert.deepEqual(status(desk).hook_refusal, refused.hook_refusal)
  assert.equal(status(desk).at, refused.at, "a look that pushed nothing does not make the refusal newer")

  await upstreamMoves(elsewhere, "notes/again.md")
  await work(desk)
  assert.ok(hook.runs() > runs, "a changed remote is tried")
  const afterTip = hook.runs()

  await commit(desk, "tasks/one-more.md", "more\n", "one more")
  await work(desk)
  assert.ok(hook.runs() > afterTip, "a new save is tried")
  assert.equal(status(desk).blocked, true)

  hook.write("exit 0")
  assert.equal((await work(desk)).result, "ok")
  assert.equal(status(desk).blocked, false)
  assert.equal(status(desk).hook_refusal, undefined)
  for (const subject of [...entries, "one more"]) assert.ok(subjectsOnOrigin(origin).includes(subject), subject)
})

test("saves that need no replay are refused once too, and an edit nobody saved does not decide it", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)

  writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
  hook.write("grep -q half-written notes/shared.md && exit 1\nexit 0")
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
  assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "half-written\n")
})

test("a later save that repairs what the hook refuses in the first batch gets every save through", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  await hookOn(desk, "read -r _ sha _\ngit show \"$sha:tasks/log.md\" | grep -q 'entry 20' || exit 1")
  assert.equal(deliver({ root: desk }).state, "delivered")
  assert.ok(subjectsOnOrigin(origin).includes("entry 20"))
})

test("a push that is lost to a race is not called the hook's refusal", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  await commit(elsewhere, "notes/race.md", "race\n", "elsewhere: race")
  await hookOn(desk, "exit 0")
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push") && !raced) {
      raced = true
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(result.hook_refusal, undefined)
  assert.ok(subjectsOnOrigin(origin).includes("desk: local change"))
})

test("a hook that is ended by a signal, or that Git gave no record of, has refused nothing", async () => {
  for (const [label, body, keepRecord] of [["signal", "exec sh -c 'exit 143'", true], ["no record", "exit 1", false]]) {
    const { desk } = await mkDiverged()
    await hookOn(desk, body)
    const spawnGit = keepRecord ? spawnSync : (cmd, args, opts) => {
      const env = { ...opts?.env }
      delete env.GIT_TRACE2_EVENT
      return spawnSync(cmd, args, { ...opts, env })
    }
    const result = deliver({ root: desk, spawnGit })
    assert.equal(result.reason, "push_rejected", label)
    assert.equal(result.hook_refusal, undefined, label)
  }
})

test("the record Git makes of a push is removed", async () => {
  const { desk } = await mkDiverged()
  await hookOn(desk, "exit 1")
  let trace
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) trace = opts.env.GIT_TRACE2_EVENT
    return spawnSync(cmd, args, opts)
  }
  assert.equal(deliver({ root: desk, spawnGit }).reason, "hook_refused")
  assert.match(trace, /\.trace$/u)
  assert.equal(existsSync(trace), false)
})

test("when another worker publishes everything midway, the rest is neither replayed nor pushed", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 12)
  const { seen, spawnGit: counted } = counting()
  let published = false
  const spawnGit = (cmd, args, opts) => {
    const result = counted(cmd, args, opts)
    if (!published && args.includes("cherry-pick")) {
      published = true
      git(elsewhere, ["fetch", "-q", desk, "main"])
      git(elsewhere, ["merge", "-q", "--no-edit", "FETCH_HEAD"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
      git(desk, ["fetch", "-q", "origin"])
    }
    return result
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(published, true)
  assert.equal(result.state, "nothing", JSON.stringify(result))
  assert.equal(seen.pushes, 0)
  assert.ok(seen.picks < 12, `${seen.picks} steps`)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]).trim().split("\n").length, 12)
})

test("a sync somebody runs by hand tries a refused push again, and a background one does not", async () => {
  const { desk } = await mkDiverged()
  const hook = await hookOn(desk, `test -f '${path.join(desk, "allowed")}' || exit 1`)
  await work(desk)
  const runs = hook.runs()
  const said = []
  const io = { stdout: { write: (text) => said.push(text) }, stderr: { write: (text) => said.push(text) } }
  const runWorker = (options) => runPushWorker({ ...options, clock: instantClock, fileProblem: () => {} })
  await runSyncPushCli({ argv: ["--root", desk, "--debounce-ms", "0"], env: process.env, runWorker, io })
  assert.equal(hook.runs(), runs)
  assert.match(said.join(""), /pre-push hook refused it/u)
  assert.match(said.join(""), /push --dry-run/u)

  writeFileSync(path.join(desk, "allowed"), "")
  await runSyncPushCli({ argv: ["--root", desk], env: process.env, runWorker, io })
  assert.ok(hook.runs() > runs)
  assert.equal(status(desk).blocked, false)
})

test("a refused save is named with its age and the way out, by the save and by desk_status", async () => {
  const { desk } = await mkDiverged()
  await hookOn(desk, REFUSE)
  await work(desk)

  const reply = deskPushReceipt({ root: desk, schedulePush: () => "pending", note: "Pushing." })
  const full = await desk_status({ deskRoot: desk })
  const spoken = compactStatus(full)
  for (const text of [JSON.stringify(reply), JSON.stringify(spoken)]) {
    assert.match(text, /pre-push hook refused it/u)
    assert.match(text, /less than a minute|1 minute/u)
    assert.match(text, /push --dry-run/u)
    assert.match(text, /without skipping the hook/u)
    assert.equal(text.includes(SECRET), false)
  }
  assert.equal(/retries with every write/u.test(JSON.stringify(reply)), false)
  assert.equal(full.sync.reason, "hook_refused")
})

test("a refusal outlives an attempt that never reached the remote", async () => {
  const { origin, desk } = await mkDiverged()
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  const { hook_refusal: kept } = status(desk)
  const runs = hook.runs()
  git(desk, ["remote", "set-url", "origin", `${origin}-gone`])
  await work(desk)
  assert.notEqual(status(desk).reason, "hook_refused")
  git(desk, ["remote", "set-url", "origin", origin])
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.deepEqual(status(desk).hook_refusal, kept)
  assert.equal(hook.runs(), runs)
})

test("a hooks folder Git cannot name or Desk cannot read never hides a refusal", async () => {
  const { desk } = await mkDiverged()
  await hookOn(desk, "exit 1")
  const spawnGit = (cmd, args, opts) => args.includes("--git-path") && args.includes("hooks") ? { status: 128, stdout: "", stderr: "fatal: boom\n" } : spawnSync(cmd, args, opts)
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.reason, "hook_refused")
  assert.equal(result.hook_refusal, undefined)
})

test("ages under two minutes read as words", () => {
  assert.match(overdueWords({ saved_at: "2026-01-01T00:00:00Z", age_minutes: 0 }), /less than a minute/u)
  assert.match(overdueWords({ saved_at: "2026-01-01T00:00:00Z", age_minutes: 1 }), /1 minute\b/u)
})
