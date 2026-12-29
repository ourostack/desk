// More relay cases: held merges, branch deletion, state recovery between runners, accounts, cost, probes and the conditional cache. Split from relays.test.js to keep both within the Windows shard target.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { dispatchCard } from "../../../../../plugins/desk/mcp/src/runtime/dispatch-journal.js"
import { connectGithub } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { parseRelayConfig, pollRelays, readRelayConfig, readRelayStates, relayPaths, relayStatusLines, relaysOfPull, waitReadMs, waitingOnChecks, whyRelay } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"
import { NOW, SECOND, MIN, SHA, MERGED_SHA, DISPATCH, IMMEDIATE, HEAD_A, HEAD_B, MERGE, run, check, GREEN, commit, github, setup, runsRoute, prWrites, comments, mergeWorld, job, mergeObservers, mergeQueueFixture, reads, mergeCacheWorld, reply } from "./_relays_helpers.js"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))

test("a merge refusal holds the same checked head on a cold observer for five minutes", async () => {
  const { world, observers: [a, b] } = await mergeObservers()
  mergeWorld(world)
  world.on("PUT", /\/merge$/u, () => ({ ok: false, status: 405, body: { message: "not ready" } }))
  await a()
  await b(NOW + MIN)
  assert.equal(prWrites(world).length, 1)
  await b(NOW + 6 * MIN)
  assert.equal(prWrites(world).length, 2)
})

test("merge observers share one repair dispatch and status, and only one lands the checked head", async () => {
  const { world, observers: [a, b] } = await mergeObservers()
  const dispatches = () => world.writes.filter((write) => write.route.endsWith("/dispatches"))
  await Promise.all([a(), b()])
  assert.equal(dispatches().length, 1)
  assert.deepEqual(comments(world).map((write) => write.method), ["POST"])
  assert.deepEqual(prWrites(world), [])
  await Promise.all([a(NOW + 12 * MIN), b(NOW + 12 * MIN)])
  assert.equal(dispatches().length, 1)
  assert.equal(comments(world).length, 1, "do not repeat an unchanged status after the throttle ends")
  world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 4, check_runs: [...GREEN, check("smoke")] }))
  await Promise.all([a(NOW + 14 * MIN), b(NOW + 14 * MIN)])
  assert.deepEqual(prWrites(world).map((write) => write.body.sha), [SHA])
  assert.deepEqual(comments(world).map((write) => write.method), ["POST", "PATCH"])
  assert.match(comments(world)[1].route, /\/comments\/55$/u)
  assert.equal(world.writes.filter((write) => write.method === "DELETE").length, 1)
})

test("relays poll: competing clones finish an unseen progress comment once after the pull closes", async () => {
  const { world, cli, journal, originDir } = await cliMergeFixture()
  mergeWorld(world, { checks: [] })
  await cli(0)
  const progress = comments(world)[0].body.body
  mergeWorld(world)
  let visible = false
  let lookups = 0
  world.on("GET", /\/issues\/7\/comments/u, () => {
    if (prWrites(world).length) lookups++
    return visible ? [{ id: 55, user: { login: "relay-bot" }, body: progress }] : []
  })
  world.on("PATCH", /\/comments\/55$/u, () => ({ ok: true, status: 200, body: { id: 55 } }))
  assert.equal((await cli(0, NOW + MIN)).result.errors[0]?.code, "relays_status_missing")
  const hidden = (await journal.read()).pulls[7]
  assert.equal(hidden.merged, true)
  assert.equal(hidden.finalPending, true)
  assert.doesNotMatch(JSON.stringify(hidden), /relay-bot|pages merge|Fix pages|feature\/x|github\.test|a{40}|b{40}|Waiting on/u)
  world.on("GET", /\/issues\?state=open/u, () => [])
  world.pull(7, { number: 7, state: "closed", merged: true, merge_commit_sha: MERGED_SHA })
  for (let minute = 2; minute <= 6; minute++) {
    const result = await cli(minute % 2, NOW + minute * MIN)
    assert.equal(result.result.errors[0]?.code, "relays_final_pending")
  }
  assert.deepEqual((await journal.read()).pulls[7], hidden)
  assert.equal(lookups, 6, "the observer must look again even after the pull leaves both open lists")
  for (const host of [0, 1]) {
    const state = path.join(path.dirname(originDir), `state-${host}.json`)
    renameSync(state, `${state}.previous`)
  }
  visible = true
  const contenders = await raceCliObservers(cli, world, NOW + 7 * MIN, "/issues/7/comments")
  for (const result of contenders) assert.equal(result.code, 0, result.err)
  assert.deepEqual((await cli(1, NOW + 8 * MIN)).result.errors, [])
  assert.deepEqual(world.writes.map(write => write.method), ["POST", "PUT", "DELETE", "PATCH"])
  assert.equal(comments(world)[1].route, "/repos/o/pages/issues/comments/55")
  assert.match(comments(world)[1].body.body, /^<!-- desk-relay-status:pages merge -->\n\*\*merge-when-green\*\* merged this \(squash, head `aaaaaaa`, now `bbbbbbb`\)/u)
  const finished = (await journal.read()).pulls[7]
  assert.notEqual(finished.attempt, hidden.attempt)
  assert.equal(finished.pending, false)
  assert.equal(finished.finalPending, false)
})

async function delayedFinal({ lookupError, patch } = {}) {
  const fixture = await mergeQueueFixture()
  const { world, poll, read } = fixture
  mergeWorld(world, { checks: [] })
  await poll()
  const progress = { id: 55, user: { login: "relay-bot" }, body: comments(world)[0].body.body }
  mergeWorld(world)
  if (lookupError) {
    world.thread = [progress]
    world.on("GET", /\/issues\/7\/comments/u, () => {
      if (prWrites(world).length) throw lookupError
      return world.thread
    })
  }
  await poll(NOW + MIN)
  const saved = await read()
  assert.equal(saved.pulls[7].finalPending, true)
  world.on("GET", /\/issues\?state=open/u, () => [])
  const closed = { number: 7, state: "closed", merged: true, merge_commit_sha: MERGED_SHA }
  world.pull(7, closed)
  world.on("GET", /\/issues\/7\/comments/u, () => [progress])
  world.on("PATCH", /\/comments\/55$/u, patch ?? (() => ({ ok: true, status: 200, body: { id: 55 } })))
  return { ...fixture, saved, closed, progress }
}

test("a deferred final edit waits for the exact merged pull and the original writer's unchanged comment", async () => {
  const { world, cold, saved, closed, progress, read, replace } = await delayedFinal()
  for (const change of [
    { number: 8 }, { state: "open" }, { merged: false }, { merge_commit_sha: HEAD_B },
    { head: { sha: HEAD_A } }, { base: { repo: { full_name: "o/other" } } },
  ]) {
    world.pull(7, { ...closed, ...change })
    assert.equal((await cold(NOW + 2 * MIN)).errors[0]?.code, change.base ? "relays_repository_mismatch" : "relays_final_pending")
  }
  world.pull(7, closed)
  world.on("GET", /\/issues\/7\/comments/u, () => [
    { ...progress, id: 56 }, { ...progress, user: { login: "other" } },
    { ...progress, body: `quoted\n${progress.body}` }, { ...progress, body: `${progress.body}\nchanged` },
  ])
  assert.equal((await cold(NOW + 3 * MIN)).errors[0]?.code, "relays_final_pending")
  assert.deepEqual(await read(), saved)
  world.on("GET", /\/issues\/7\/comments/u, () => [progress])
  const legacy = structuredClone(saved)
  delete legacy.pulls[7].unsentEdit
  replace(legacy)
  assert.equal((await cold(NOW + 4 * MIN)).errors[0]?.code, "relays_final_pending")
  assert.deepEqual(world.writes.map(write => write.method), ["POST", "PUT", "DELETE"])
  replace(saved)
  assert.deepEqual((await cold(NOW + 5 * MIN)).errors, [])
  assert.deepEqual(world.writes.map(write => write.method), ["POST", "PUT", "DELETE", "PATCH"])
})

test("a deferred final edit honors a read throttle but never retries a lost, mismatched or refused PATCH", async () => {
  for (const result of ["lost", "mismatched", "refused", "throttled", "accepted"]) {
    const { world, cold, poll, read } = await delayedFinal({
      lookupError: Object.assign(new Error("slow down"), { status: 429, receivedAt: NOW + MIN, retryAfterMs: 10 * MIN }),
      patch: () => {
        if (result === "lost") throw new Error("lost after delivery")
        if (result === "refused") return { ok: false, status: 403, body: {} }
        if (result === "throttled") return { ok: false, status: 429, body: {} }
        return { ok: true, status: 200, body: { id: result === "accepted" ? 55 : 56 } }
      },
    })
    await cold(NOW + 10 * MIN)
    assert.equal(comments(world).length, 1)
    await cold(NOW + 11 * MIN)
    const held = result === "accepted" ? undefined : ["refused", "throttled"].includes(result) ? "relays_final_pending" : "relays_merge_unconfirmed"
    for (const observer of [cold, poll]) assert.equal((await observer(NOW + 30 * MIN)).errors[0]?.code, held, result)
    assert.equal((await read()).pulls[7].finalPending, result !== "accepted")
    assert.deepEqual(world.writes.map(write => write.method), ["POST", "PUT", "DELETE", "PATCH"])
  }
})

test("a second marked comment cannot substitute for the hidden original at merge time", async () => {
  const { world, poll, cold, read } = await mergeQueueFixture()
  mergeWorld(world, { checks: [] })
  await poll()
  mergeWorld(world)
  const other = { id: 56, user: { login: "relay-bot" }, body: comments(world)[0].body.body }
  world.thread = [other]
  assert.equal((await poll(NOW + MIN)).errors[0]?.code, "relays_status_missing")
  world.pull(7, { number: 7, state: "closed", merged: true, merge_commit_sha: MERGED_SHA })
  world.on("GET", /\/issues\/7\/comments/u, () => [other, { ...other, id: 55 }])
  world.on("PATCH", /\/comments\/55$/u, () => ({ ok: true, status: 200, body: { id: 55 } }))
  assert.deepEqual((await cold(NOW + 2 * MIN)).errors, [])
  assert.deepEqual(comments(world).map(write => write.route), ["/repos/o/pages/issues/7/comments", "/repos/o/pages/issues/comments/55"])
  assert.equal((await read()).pulls[7].finalPending, false)
})

test("relays poll: a legacy comment receipt cannot identify the original by its writer, marker and body", async () => {
  const { world, cli, journal, git, originDir } = await cliMergeFixture()
  mergeWorld(world, { checks: [] })
  assert.deepEqual((await cli(0)).result.errors, [])
  const original = { id: 55, user: { login: "relay-bot" }, body: comments(world)[0].body.body }
  const copy = { ...original, id: 56 }
  const current = await journal.read()
  const legacy = structuredClone(current)
  const { at, digest } = current.pulls[7].comment
  legacy.pulls[7].comment = { at, digest }
  assert.equal(await journal.swap(current, legacy), true)
  const tip = git(originDir, "rev-parse", journal.ref)
  mergeWorld(world, { checks: [check("typecheck", "failure")] })
  world.thread = [copy]
  world.on("PATCH", /\/comments\/(\d+)$/u, (route, body) => {
    const id = Number(route.split("/").at(-1))
    world.thread.find(comment => comment.id === id).body = body.body
    return { ok: true, status: 200, body: { id } }
  })
  const progress = await cli(1, NOW + 12 * MIN)
  world.thread = [copy, original]
  world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: GREEN.length, check_runs: GREEN }))
  const green = await cli(0, NOW + 24 * MIN)
  assert.deepEqual(world.writes.map(write => [write.method, write.route]), [["POST", "/repos/o/pages/issues/7/comments"]])
  for (const response of [progress, green]) {
    assert.equal(response.result.errors[0]?.code, "relays_status_unverified")
    assert.match(response.result.errors[0].error, /journal.*comment ID/u)
  }
  assert.equal(git(originDir, "rev-parse", journal.ref), tip)
  assert.deepEqual(await journal.read(), legacy)
  const uncertain = structuredClone(legacy)
  uncertain.pulls[7].pending = true
  assert.equal(await journal.swap(await journal.read(), uncertain), true)
  assert.equal((await cli(1, NOW + 36 * MIN)).result.errors[0]?.code, "relays_merge_unconfirmed")
  assert.equal(world.writes.length, 1)
  assert.deepEqual(await journal.read(), uncertain)
})

test("a progress update waits for its original comment even when the writer posted an identical marker", async () => {
  const { world, poll, cold, read } = await mergeQueueFixture()
  mergeWorld(world, { checks: [] })
  await poll()
  const original = { id: 55, user: { login: "relay-bot" }, body: comments(world)[0].body.body }
  const copy = { ...original, id: 56 }
  const saved = await read()
  mergeWorld(world, { checks: [check("typecheck", "failure")] })
  world.thread = [copy]
  world.on("PATCH", /\/comments\/(\d+)$/u, route => ({ ok: true, status: 200, body: { id: Number(route.split("/").at(-1)) } }))
  assert.equal((await cold(NOW + 12 * MIN)).errors[0]?.code, "relays_status_missing")
  assert.deepEqual(await read(), saved)
  assert.deepEqual(comments(world).map(write => write.method), ["POST"])
  world.thread = [copy, original]
  assert.deepEqual((await poll(NOW + 24 * MIN)).errors, [])
  assert.match(comments(world)[1].body.body, /typecheck failure/u)
  original.body = comments(world)[1].body.body
  world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: GREEN.length, check_runs: GREEN }))
  assert.deepEqual((await cold(NOW + 36 * MIN)).errors, [])
  assert.deepEqual(comments(world).map(write => [write.method, write.route]), [
    ["POST", "/repos/o/pages/issues/7/comments"],
    ["PATCH", "/repos/o/pages/issues/comments/55"],
    ["PATCH", "/repos/o/pages/issues/comments/55"],
  ])
  assert.match(comments(world)[2].body.body, /merged this/u)
})

test("a new deadline or a stolen claim blocks a deferred final edit before sending", async () => {
  for (const stolen of [false, true]) {
    const { world, cold, journal, read, replace } = await delayedFinal()
    const swap = journal.swap
    journal.swap = async (before, next) => {
      const won = await swap(before, next)
      if (next.pulls[7].pending) {
        const moved = await read()
        if (stolen) moved.pulls[7].attempt = "other"
        else moved.retryAt = NOW + 10 * MIN
        replace(moved)
      }
      return won
    }
    assert.equal((await cold(NOW + 2 * MIN)).errors[0]?.code, stolen ? "relays_merge_unconfirmed" : "relays_merge_throttled")
    assert.deepEqual(world.writes.map(write => write.method), ["POST", "PUT", "DELETE"])
    journal.swap = swap
    await cold(NOW + 9 * MIN)
    assert.equal(comments(world).length, 1)
    // Both cold observers must see the same available edit before either claim can win.
    const barrier = Promise.withResolvers()
    let contenders = 0
    journal.swap = async (before, next) => {
      if (next.pulls[7].pending) {
        if (++contenders === 2) barrier.resolve()
        await barrier.promise
      }
      return swap(before, next)
    }
    await Promise.all([0, 1].map(() => cold(NOW + 10 * MIN).finally(barrier.resolve)))
    assert.equal(contenders, stolen ? 0 : 2)
    journal.swap = swap
    const restart = await cold(NOW + 20 * MIN)
    if (stolen) {
      assert.equal(restart.errors[0]?.code, "relays_merge_unconfirmed")
      assert.equal((await read()).pulls[7].attempt, "other")
      assert.equal(comments(world).length, 1)
    } else {
      assert.deepEqual(restart.errors, [])
      assert.equal((await read()).pulls[7].finalPending, false)
      assert.deepEqual(world.writes.map(write => write.method), ["POST", "PUT", "DELETE", "PATCH"])
      assert.equal(comments(world)[1].route, "/repos/o/pages/issues/comments/55")
    }
  }
})

test("a comment hidden again during admission leaves the final edit unsent for the next poll", async () => {
  const { world, cold, journal, progress, read } = await delayedFinal()
  const swap = journal.swap
  journal.swap = async (before, next) => {
    const won = await swap(before, next)
    if (next.pulls[7].pending) world.on("GET", /\/issues\/7\/comments/u, () => [])
    return won
  }
  await cold(NOW + 2 * MIN)
  assert.equal(comments(world).length, 1)
  assert.equal((await read()).pulls[7].finalPending, true)
  journal.swap = swap
  world.on("GET", /\/issues\/7\/comments/u, () => [progress])
  assert.deepEqual((await cold(NOW + 3 * MIN)).errors, [])
  assert.deepEqual(comments(world).map(write => write.method), ["POST", "PATCH"])
})

test("a lost merge-relay reply is fenced on the second clone and on restart", async () => {
  for (const kind of ["dispatches", "comments", "merge"]) {
    const { world, observers: [a, b] } = await mergeObservers()
    if (kind === "merge") mergeWorld(world)
    world.on(kind === "merge" ? "PUT" : "POST", new RegExp(`/${kind}$`, "u"), () => { throw new Error("lost reply") })
    await a()
    for (const poll of [b, a]) {
      const result = await poll(NOW + 20 * MIN)
      assert.equal(result.errors[0]?.code, "relays_merge_unconfirmed", kind)
      assert.match(result.errors[0]?.error ?? "", /unconfirmed/u, kind)
    }
    assert.equal(world.writes.filter((write) => write.route.endsWith(`/${kind}`)).length, 1, kind)
  }
})

test("a hidden status and an uncertain edit never cause a second comment", async () => {
  const { world, observers: [a, b] } = await mergeObservers()
  await a()
  world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 1, check_runs: [check("typecheck", "failure")] }))
  world.on("PATCH", /\/comments\/55$/u, () => ({ ok: false, status: 404, body: {} }))
  await b(NOW + 15 * MIN)
  assert.deepEqual(comments(world).map((write) => write.method), ["POST", "PATCH"])
  world.on("PATCH", /\/comments\/55$/u, () => ({ ok: false, status: 503, body: {} }))
  await a(NOW + 30 * MIN)
  assert.match((await b(NOW + 45 * MIN)).errors[0]?.error ?? "", /unconfirmed/u)
  assert.deepEqual(comments(world).map((write) => write.method), ["POST", "PATCH", "PATCH"])
})

test("merge observers recheck the gates, then the live labelled pull, after admission", async () => {
  for (const changed of ["checks", "status", "label", "head", "main", "base checks", "base tip"]) {
    const { world, observers: [poll] } = await mergeObservers()
    mergeWorld(world)
    let pulls = 0
    let checks = 0
    let statuses = 0
    let main = 0
    let predicates = 0
    world.on("GET", /\/pulls\/7$/u, () => {
      const moved = ++pulls > 1
      return { state: "open", labels: moved && changed === "label" ? [] : [{ name: MERGE.label }], mergeable: true, mergeable_state: "clean", comments: 0, commits: 1,
        head: { sha: moved && changed === "head" ? HEAD_B : SHA, ref: "topic" }, base: { ref: "main", sha: moved && changed === "base tip" ? HEAD_B : HEAD_A, repo: { full_name: MERGE.repo } } }
    })
    world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 3, check_runs: ++checks > 1 && changed === "checks" ? [check("typecheck", "failure")] : GREEN }))
    world.on("GET", /\/commits\/a+\/status/u, () => ({ total_count: 1, statuses: ++statuses > 1 && changed === "status" ? [{ context: "review", state: "pending" }] : [] }))
    world.on("GET", /\/workflows\/ci\.yml\/runs/u, () => ({ workflow_runs: ++main > 1 && changed === "main" ? [] : [run(9)] }))
    world.on("GET", /\/contents\/\.github\/merge-checks/u, () => {
      if (++predicates > 1 && changed === "base checks") return { content: Buffer.from('{"required":["new gate"]}').toString("base64") }
      throw Object.assign(new Error("missing"), { status: 404 })
    })
    const result = await poll()
    assert.deepEqual(result.errors, [], changed)
    assert.deepEqual(prWrites(world), [], changed)
  }
})

test("merge-when-green: a red main does not hold a head that holds main and is green on every job that failed there; anything else still waits", async () => {
  const mainJobs = [{ name: "typecheck", status: "completed", conclusion: "failure" }, { name: "lint", status: "completed", conclusion: "success" }]
  const run = async ({ compare = "ahead", jobs = mainJobs, checks = GREEN, pr = {} } = {}) => {
    const w = await setup([MERGE])
    mergeWorld(w.world, { checks, pr, main: [{ id: 9, conclusion: "failure" }] })
    w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: compare }))
    w.world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: jobs.length, jobs }))
    await w.poll()
    return w
  }
  const healed = await run()
  assert.deepEqual(prWrites(healed.world).map((write) => write.method), ["PUT"])
  assert.match(comments(healed.world)[0].body.body, /was red, the head held main and was green on every job that failed there \(typecheck\)/u)
  const rerun = await run({ checks: [...GREEN.slice(1), { ...check("typecheck", "failure"), id: 1 }, { ...check("typecheck"), id: 3 }, { ...check("typecheck", "failure"), id: 2 }] })
  assert.deepEqual(prWrites(rerun.world).map((write) => write.method), ["PUT"], "the newest check run of a name decides")
  assert.deepEqual(prWrites((await run({ checks: [...GREEN.slice(1), { ...check("typecheck"), id: 1 }, { ...check("typecheck", "failure"), id: 2 }] })).world), [], "a newer failing run of the job holds it")
  for (const held of [
    await run({ compare: "behind" }),
    await run({ compare: "diverged" }),
    await run({ pr: { base: { ref: "release", sha: HEAD_A } } }),
    await run({ jobs: [] }),
    await run({ jobs: [{ name: "e2e", status: "completed", conclusion: "failure" }] }),
  ]) {
    assert.deepEqual(prWrites(held.world), [])
    assert.match(held.state("pages merge").prs["7"].waitingOn[0], /^main's latest completed ci\.yml run 9 .* is failure$/u)
  }
})

test("merge-when-green: a job that failed on main and never ran on the head is dispatched once; it merges when the dispatched run is green, and holds with a reason when it cannot run or is red", async () => {
  const mainJobs = [{ name: "smoke", status: "completed", conclusion: "failure" }]
  const dispatches = (w) => w.world.writes.filter((write) => /\/workflows\/ci\.yml\/dispatches$/u.test(write.route))
  const run = async ({ checks = GREEN, dispatch = () => ({ ok: true, status: 204, body: {} }) } = {}) => {
    const w = await setup([MERGE])
    mergeWorld(w.world, { checks, main: [{ id: 9, conclusion: "failure" }] })
    w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
    w.world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: 1, jobs: mainJobs }))
    w.world.on("POST", /\/workflows\/ci\.yml\/dispatches$/u, dispatch)
    await w.poll()
    return w
  }
  const dispatched = await run()
  assert.equal(dispatches(dispatched).length, 1)
  assert.equal(dispatches(dispatched)[0].body.ref, "feature/x")
  assert.deepEqual(prWrites(dispatched.world), [])
  assert.match(dispatched.state("pages merge").prs["7"].waitingOn[1], /smoke failed on main but have not run on this head; dispatched ci\.yml on `feature\/x` and waiting for it/u)
  dispatched.world.writes.length = 0
  await dispatched.poll(NOW + 1800_000)
  assert.equal(dispatches(dispatched).length, 0, "once per head, even while the run has not appeared yet")
  dispatched.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 2, check_runs: [...GREEN, { ...check("smoke"), id: 50 }] }))
  await dispatched.poll(NOW + 3600_000)
  assert.equal(dispatches(dispatched).length, 0, "once per head")
  assert.deepEqual(prWrites(dispatched.world).map((write) => write.method), ["PUT"], "the dispatched run's green job heals main's red")
  assert.match(comments(dispatched.world)[0].body.body, /green on every job that failed there \(smoke\)/u)

  const noTrigger = await run({ dispatch: () => ({ ok: false, status: 422, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } }) })
  assert.deepEqual(prWrites(noTrigger.world), [])
  assert.match(noTrigger.state("pages merge").prs["7"].waitingOn[1], /smoke failed on main but never ran on this head, and ci\.yml has no `workflow_dispatch` trigger.*Add `workflow_dispatch:` under `on:`/u)

  const refused = await run({ dispatch: () => ({ ok: false, status: 403, body: { message: "Resource not accessible" } }) })
  assert.match(refused.state("pages merge").prs["7"].waitingOn[1], /dispatching ci\.yml answered HTTP 403 \(Resource not accessible\)/u)
  const other422 = await run({ dispatch: () => ({ ok: false, status: 422, body: { message: "No ref found" } }) })
  assert.match(other422.state("pages merge").prs["7"].waitingOn[1], /answered HTTP 422 \(No ref found\)/u)

  const fork = await setup([MERGE])
  mergeWorld(fork.world, { main: [{ id: 9, conclusion: "failure" }], pr: { head: { sha: SHA, ref: "x", repo: { full_name: "someone/pages" } } } })
  fork.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
  fork.world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: 1, jobs: mainJobs }))
  await fork.poll()
  assert.equal(dispatches(fork).length, 0)
  assert.match(fork.state("pages merge").prs["7"].waitingOn[1], /its branch is in a fork/u)

  const pending = await run({ checks: [...GREEN, check("smoke", null, "in_progress")] })
  assert.equal(dispatches(pending).length, 0, "a job already running on the head is waited for, not dispatched")

  const red = await run({ checks: [...GREEN, check("smoke", "failure")] })
  assert.equal(dispatches(red).length, 0)
  assert.deepEqual(prWrites(red.world), [])
  assert.equal(red.state("pages merge").prs["7"].waitingOn.length, 2)
})

test("merge-when-green: Tandem's red main (push-only jobs failed, none on the PR head) is dispatched, waited for, and the fix merges once the dispatched run is green", async () => {
  const pushOnly = ["smoke, compose, new chat, setup (macos-latest)", "smoke, compose (windows-latest)", "npm test (macos-latest, 1/1)", "test (windows-latest)", "test (macos-latest)"]
  const w = await setup([MERGE])
  mergeWorld(w.world, { main: [{ id: 44509870089, conclusion: "failure" }] })
  w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
  w.world.on("GET", /\/actions\/runs\/44509870089\/jobs/u, () => ({ total_count: 6, jobs: [{ name: "engine", status: "completed", conclusion: "success" }, ...pushOnly.map((name) => ({ name, status: "completed", conclusion: "failure" }))] }))
  w.world.on("POST", /\/workflows\/ci\.yml\/dispatches$/u, () => ({ ok: true, status: 204, body: {} }))
  await w.poll()
  const dispatches = () => w.world.writes.filter((write) => /\/workflows\/ci\.yml\/dispatches$/u.test(write.route))
  assert.deepEqual(dispatches().map((write) => write.body), [{ ref: "feature/x" }])
  assert.deepEqual(prWrites(w.world), [], "held while the dispatched run has not finished")
  assert.match(w.state("pages merge").prs["7"].waitingOn[1], /^smoke, compose, new chat, setup \(macos-latest\), smoke, compose \(windows-latest\), npm test \(macos-latest, 1\/1\), test \(windows-latest\), test \(macos-latest\) failed on main but have not run on this head; dispatched ci\.yml on `feature\/x`/u)

  w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 6, check_runs: [...GREEN, ...pushOnly.map((name, index) => ({ ...check(name), id: 100 + index }))] }))
  await w.poll(NOW + 3600_000)
  assert.equal(dispatches().length, 1, "dispatched once for the head")
  assert.deepEqual(prWrites(w.world).map((write) => write.method), ["PUT"])
  assert.match(comments(w.world).at(-1).body.body, /green on every job that failed there \(smoke, compose, new chat, setup \(macos-latest\), smoke, compose \(windows-latest\), npm test \(macos-latest, 1\/1\), test \(windows-latest\), test \(macos-latest\)\)/u)
})

test("merge-when-green: a failed or unfinished check that is not required, or a failed commit status, holds the merge", async () => {
  const cases = [
    { checks: [...GREEN, check("weekly-page", "failure")], waiting: "weekly-page failure" },
    { checks: [...GREEN, check("weekly-page", null, "in_progress")], waiting: "weekly-page in_progress" },
    { checks: [...GREEN, check("weekly-page", null, "queued")], waiting: "weekly-page queued" },
    { checks: GREEN, statuses: [{ context: "ci/legacy", state: "failure" }], waiting: "ci/legacy failure" },
    { checks: GREEN, statuses: [{ context: "ci/legacy", state: "pending" }], waiting: "ci/legacy in_progress" },
  ]
  for (const { checks, statuses, waiting } of cases) {
    const w = await setup([MERGE])
    mergeWorld(w.world, { checks, statuses })
    await w.poll()
    assert.deepEqual(prWrites(w.world), [], waiting)
    assert.match(w.state("pages merge").prs["7"].waitingOn.join(" "), new RegExp(`other check on the head not green \\(${waiting}\\)`, "u"))
  }
  const green = await setup([MERGE])
  mergeWorld(green.world, { checks: [...GREEN, check("weekly-page", "skipped")], statuses: [{ context: "ci/legacy", state: "success" }] })
  await green.poll()
  assert.deepEqual(prWrites(green.world).map((write) => write.method), ["PUT"])
})

test("merge-when-green: more than one page of commit statuses is read in full, so a failed one on a later page holds the merge", async () => {
  const w = await setup([{ ...MERGE, requireMainWorkflowGreen: undefined }])
  const many = Array.from({ length: 120 }, (_, index) => ({ context: `ci/${index}`, state: index === 110 ? "failure" : "success" }))
  mergeWorld(w.world)
  w.world.on("GET", /\/commits\/a+\/status\?per_page=100$/u, () => ({ state: "failure", total_count: 120, statuses: many.slice(0, 100) }))
  w.world.on("GET", /\/commits\/a+\/status\?per_page=100&page=2$/u, () => ({ state: "failure", total_count: 120, statuses: many.slice(100) }))
  await w.poll()
  assert.deepEqual(prWrites(w.world), [])
  assert.match(w.state("pages merge").prs["7"].waitingOn.join(" "), /ci\/110 failure/u)
  assert.equal(Object.keys(w.state("pages merge").cache).some((route) => route.includes("/status")), false)
})

test("merge-when-green: a check rerun green counts by its newest attempt, and a newer failed attempt still holds the merge", async () => {
  const attempt = (id, conclusion, startedAt) => ({ id, name: "visual proof", status: "completed", conclusion, started_at: startedAt })
  const VISUAL = { ...MERGE, requiredChecks: ["visual proof"] }
  const rerun = await setup([VISUAL])
  mergeWorld(rerun.world, { checks: [attempt(3, "success", "2026-11-14T20:48:24Z"), attempt(1, "failure", "2026-11-14T20:42:38Z"), attempt(2, "failure", "2026-11-14T20:47:21Z")] })
  assert.deepEqual((await rerun.poll()).errors, [])
  assert.deepEqual(prWrites(rerun.world).map((write) => write.method), ["PUT"])

  const newer = await setup([VISUAL])
  mergeWorld(newer.world, { checks: [attempt(3, "success", "2026-11-14T20:48:24Z"), attempt(4, "failure", "2026-11-14T20:50:00Z")] })
  await newer.poll()
  assert.deepEqual(prWrites(newer.world), [])
  assert.deepEqual(newer.state("pages merge").prs["7"].waitingOn, ["visual proof: visual proof failure"])
})

test("merge-when-green: a check read cached before attempts carried ids is read again, not judged from its superseded failure", async () => {
  const w = await setup([{ ...MERGE, requiredChecks: ["visual proof"], requireMainWorkflowGreen: undefined }])
  const checks = [{ id: 2, name: "visual proof", status: "completed", conclusion: "success", started_at: "2026-11-14T20:48:24Z" }, { id: 1, name: "visual proof", status: "completed", conclusion: "failure", started_at: "2026-11-14T20:42:38Z" }]
  mergeWorld(w.world, { checks })
  const route = `/repos/o/pages/commits/${SHA}/check-runs?per_page=100`
  const etag = `"${createHash("sha1").update(JSON.stringify({ total_count: checks.length, check_runs: checks })).digest("hex").slice(0, 12)}"`
  const legacy = { runs: [{ name: "visual proof", status: "completed", conclusion: "failure" }], volatile: false }
  writeFileSync(w.paths.state, JSON.stringify({ "pages merge": { type: "merge-when-green", cache: { [route]: { etag, value: legacy } }, history: [], prs: {} } }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(prWrites(w.world).map((write) => write.method), ["PUT"])
})

test("merge-when-green: an unknown mergeability does not hold a green head; the merge is attempted, and a 405 retries on the next poll", async () => {
  const unknown = { mergeable: null, mergeable_state: "unknown" }
  const ok = await setup([MERGE])
  mergeWorld(ok.world, { pr: unknown })
  await ok.poll(NOW)
  assert.equal(ok.state("pages merge").prs["7"].status, "merged")

  const w = await setup([MERGE])
  mergeWorld(w.world, { pr: unknown })
  let answers = 0
  w.world.on("PUT", /\/pulls\/7\/merge$/u, () => (++answers === 1 ? { ok: false, status: 405, body: { message: "Pull Request is not mergeable" } } : { ok: true, status: 200, body: { sha: "m1", merged: true } }))
  assert.deepEqual((await w.poll(NOW)).errors, [])
  assert.match(w.state("pages merge").prs["7"].waitingOn[0], /still working out whether it merges cleanly/u)
  await w.poll(NOW + 30_000)
  assert.equal(w.state("pages merge").prs["7"].status, "merged")
  assert.equal(answers, 2)

  const conflict = await setup([MERGE])
  mergeWorld(conflict.world, { pr: unknown })
  conflict.world.on("PUT", /\/pulls\/7\/merge$/u, () => ({ ok: false, status: 405, body: { message: "Pull Request is not mergeable" } }))
  await conflict.poll(NOW)
  mergeWorld(conflict.world, { pr: { mergeable: false, mergeable_state: "dirty" } })
  await conflict.poll(NOW + 30_000)
  assert.equal(conflict.state("pages merge").prs["7"].waitingOn[0], "it has merge conflicts")
})

test("merge-when-green: .github/merge-checks.json on the base replaces the configured checks, and a required check that has not reported is missing", async () => {
  const file = (required) => ({ content: Buffer.from(JSON.stringify({ required })).toString("base64"), encoding: "base64" })
  const withFile = async (required, checks) => {
    const w = await setup([MERGE])
    mergeWorld(w.world, { checks })
    w.world.on("GET", /\/contents\/\.github\/merge-checks\.json\?ref=main$/u, () => file(required))
    await w.poll(NOW)
    return w
  }
  // Only the file's list counts: the configured typecheck is absent and a red check the file does not name is ignored.
  const merged = await withFile(["ci checks"], [check("ci checks"), check("attribution", "cancelled")])
  assert.equal(merged.state("pages merge").prs["7"].status, "merged")
  for (const conclusion of ["failure", "timed_out"]) {
    const red = await withFile(["ci checks"], [check("ci checks"), check("test (3)", conclusion)])
    assert.deepEqual(prWrites(red.world), [], "a red check the list does not name still holds the head")
    assert.match(red.state("pages merge").prs["7"].waitingOn[0], /1 other check on the head not green \(test \(3\)/u)
  }
  const two = await withFile(["ci checks"], [check("ci checks"), check("test (1)", "failure"), check("test (2)", "failure")])
  assert.match(two.state("pages merge").prs["7"].waitingOn[0], /2 other checks on the head not green/u)
  const running = await withFile(["ci checks"], [check("ci checks"), check("shard-1", null, "in_progress"), check("shard-2", null, "queued")])
  assert.deepEqual(prWrites(running.world), [], "required is green but other checks are still running")
  assert.match(running.state("pages merge").prs["7"].waitingOn[0], /2 other checks on the head not green/u)
  const finished = await withFile(["ci checks"], [check("ci checks"), check("shard-1"), check("shard-2", "skipped"), check("shard-3", "cancelled")])
  assert.equal(finished.state("pages merge").prs["7"].status, "merged", "finished, skipped and cancelled checks do not hold")
  const missing = await withFile(["ci checks"], [check("typecheck")])
  assert.deepEqual(prWrites(missing.world), [])
  assert.equal(missing.state("pages merge").prs["7"].waitingOn[0], "ci checks: not started")
  const broken = await setup([MERGE])
  mergeWorld(broken.world, { checks: [check("ci checks")] })
  broken.world.on("GET", /\/contents\/\.github\/merge-checks\.json/u, () => ({ content: Buffer.from("{not json").toString("base64") }))
  await broken.poll(NOW)
  assert.match(broken.state("pages merge").prs["7"].waitingOn[0], /^typecheck: not started/u, "an unreadable file is as good as none")
  const notAList = await setup([MERGE])
  mergeWorld(notAList.world, { checks: [check("ci checks")] })
  notAList.world.on("GET", /\/contents\/\.github\/merge-checks\.json/u, () => file("ci checks"))
  await notAList.poll(NOW)
  assert.match(notAList.state("pages merge").prs["7"].waitingOn[0], /^typecheck: not started/u, "a required that is not a list is no list")
  const down = await setup([MERGE])
  mergeWorld(down.world, { checks: [check("ci checks")] })
  down.world.on("GET", /\/contents\/\.github\/merge-checks\.json/u, () => { throw Object.assign(new Error("boom"), { status: 500 }) })
  await down.poll(NOW)
  assert.deepEqual(prWrites(down.world), [], "a failed read of the file never falls back to a looser list")
  const absent = await setup([MERGE])
  mergeWorld(absent.world, { checks: [check("ci checks")] })
  await absent.poll(NOW)
  assert.match(absent.state("pages merge").prs["7"].waitingOn[0], /^typecheck: not started/u, "without the file the configured checks apply")
})

test("merge-when-green: a refused merge is reported, not repeated for five minutes, and tried again at once for a new head", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.on("PUT", /\/pulls\/7\/merge$/u, () => ({ ok: false, status: 405, body: { message: "Base branch was modified" } }))
  const first = await w.poll(NOW)
  assert.match(first.errors[0].error, /#7: .*HTTP 405 \(Base branch was modified\)/u)
  await w.poll(NOW + MIN)
  assert.equal(prWrites(w.world).length, 1)
  assert.match(w.state("pages merge").prs["7"].waitingOn[0], /^GitHub refused the merge \(Base branch was modified\); trying again after /u)
  await w.poll(NOW + 6 * MIN)
  assert.equal(prWrites(w.world).length, 2)
})

test("merge-when-green: after a restart nothing merges twice, and a status comment is found again by its marker", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { checks: [check("typecheck", null, "queued")] })
  await w.poll(NOW)
  assert.equal(comments(w.world).length, 1)
  writeFileSync(w.paths.state, "{}")
  w.world.thread = [{ id: 55, body: `<!-- desk-relay-status:pages merge -->\nold`, user: { login: "Relay-Bot" } }, { id: 56, body: "<!-- desk-relay-status:other -->", user: { login: "relay-bot" } }]
  await w.poll(NOW + 10 * MIN)
  assert.deepEqual(comments(w.world).map((write) => `${write.method} ${write.route.split("/").at(-1)}`), ["POST comments", "PATCH 55"], "the marked comment is edited, not duplicated")

  mergeWorld(w.world)
  await w.poll(NOW + 20 * MIN)
  assert.equal(prWrites(w.world).length, 1)
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [])
  await w.poll(NOW + 30 * MIN)
  await w.poll(NOW + 40 * MIN)
  assert.equal(prWrites(w.world).length, 1, "the merged pull request is closed and never merged again")
  assert.equal(w.state("pages merge").prs["7"].status, "merged")
})

test("merge-when-green: a pull request from a fork keeps its branch, and one that is not labelled is left alone", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { pr: { head: { sha: SHA, ref: "x", repo: { full_name: "someone/pages" } } } })
  await w.poll()
  assert.equal(prWrites(w.world).length, 1)
  assert.deepEqual(w.world.writes.filter((write) => write.method === "DELETE"), [])
  const idle = await setup([MERGE])
  idle.world.on("GET", /\/issues\?state=open&labels=/u, () => [{ number: 3 }])
  await idle.poll()
  assert.deepEqual(idle.world.writes, [])
  assert.equal(idle.world.reads.length, 2, "the labelled issue list and the pull request list")
})

test("merge-when-green: more than one page of check runs is read in full every poll", async () => {
  const w = await setup([{ ...MERGE, requiredChecks: ["shard-*"], requireMainWorkflowGreen: undefined }])
  const many = Array.from({ length: 120 }, (_, index) => check(`shard-${index}`))
  mergeWorld(w.world)
  w.world.on("GET", /\/commits\/a+\/check-runs\?per_page=100$/u, () => ({ total_count: 120, check_runs: many.slice(0, 100) }))
  w.world.on("GET", /\/commits\/a+\/check-runs\?per_page=100&page=2$/u, () => ({ total_count: 120, check_runs: many.slice(100) }))
  await w.poll()
  assert.equal(prWrites(w.world).length, 1)
  assert.equal(Object.keys(w.state("pages merge").cache).some((route) => route.includes("check-runs")), false)
})

test("merge-checks.json: a check running on a later page of more than 100 check runs holds the head, and a commit status still pending holds it", async () => {
  const file = { content: Buffer.from(JSON.stringify({ required: ["ci checks"] })).toString("base64"), encoding: "base64" }
  for (const [late, merges] of [[check("shard-109", null, "in_progress"), false], [check("shard-109"), true]]) {
    const w = await setup([MERGE])
    const many = [check("ci checks"), ...Array.from({ length: 118 }, (_, index) => check(`shard-${index}`)), late]
    mergeWorld(w.world)
    w.world.on("GET", /\/contents\/\.github\/merge-checks\.json\?ref=main$/u, () => file)
    w.world.on("GET", /\/commits\/a+\/check-runs\?per_page=100$/u, () => ({ total_count: 120, check_runs: many.slice(0, 100) }))
    w.world.on("GET", /\/commits\/a+\/check-runs\?per_page=100&page=2$/u, () => ({ total_count: 120, check_runs: many.slice(100) }))
    await w.poll(NOW)
    assert.equal(prWrites(w.world).length > 0, merges)
  }
  const pending = await setup([MERGE])
  mergeWorld(pending.world, { checks: [check("ci checks")] })
  pending.world.on("GET", /\/contents\/\.github\/merge-checks\.json\?ref=main$/u, () => file)
  pending.world.on("GET", /\/commits\/a+\/status/u, () => ({ state: "pending", total_count: 1, statuses: [{ context: "legacy/ci", state: "pending" }] }))
  await pending.poll(NOW)
  assert.deepEqual(prWrites(pending.world), [])
})

test("drains status shows each relay, and why answers for a relay name and for a pull request", async () => {
  const dir = await mkTempRoot("desk-relays-cli-")
  const env = { XDG_STATE_HOME: dir }
  const files = relayPaths({ env })
  const { mkdirSync } = await import("node:fs")
  mkdirSync(path.dirname(files.config), { recursive: true })
  writeFileSync(files.config, JSON.stringify({ relays: [DISPATCH, MERGE] }))
  const w = github()
  mergeWorld(w, { checks: [check("typecheck", null, "queued")] })
  w.on("GET", runsRoute, () => ({ workflow_runs: [run(1)] }))
  const cli = async (argv) => {
    const out = []
    const err = []
    const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } }
    const code = await runDrainsCli({ argv, script: SCRIPT, io, env, now: () => NOW, connect: w.connect })
    return { code, out: out.join(""), err: err.join("") }
  }
  const polled = await cli(["relays", "poll"])
  assert.equal(polled.code, 0, polled.err)
  assert.deepEqual(JSON.parse(polled.out).wakes, [])
  const status = JSON.parse((await cli(["status"])).out).status.join("\n")
  assert.match(status, /relay data to pages \(dispatch\) o\/data data\.yml -> o\/pages: polled 0s ago, never fired, settle 60s, waiting on the next successful data\.yml run on main/u)
  assert.match(status, /relay pages merge \(merge-when-green\) o\/pages: polled 0s ago, never merged, #7 waiting on typecheck: typecheck queued/u)
  const byName = JSON.parse((await cli(["why", "--relay", "pages merge"])).out)
  assert.equal(byName.type, "merge-when-green")
  assert.equal(byName.history[0].event, "waiting")
  assert.equal(JSON.parse((await cli(["why", "--relay", "nothing"])).out).note.includes("no relay"), true)
  const byPull = JSON.parse((await cli(["why", "o/pages#7"])).out)
  assert.equal(byPull.relays[0].relay, "pages merge")
  assert.equal(byPull.relays[0].pull.status, "waiting")
  assert.equal((await cli(["relays"])).code, 2)
})

test("send answers a refused write instead of throwing, and counts it", async () => {
  const sent = []
  const fetchImpl = async (url, init) => {
    sent.push({ url, method: init.method, body: init.body })
    return { ok: false, status: 405, headers: new Headers(), json: async () => (init.method === "PUT" ? { message: "no" } : Promise.reject(new Error("no body"))) }
  }
  const api = await connectGithub("work", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl, login: "work" })
  assert.deepEqual(await api.send("PUT", "/repos/o/r/pulls/1/merge", { merge_method: "squash", sha: SHA }), { ok: false, status: 405, body: { message: "no" } })
  assert.deepEqual(sent, [{ url: "https://api.github.com/repos/o/r/pulls/1/merge", method: "PUT", body: JSON.stringify({ merge_method: "squash", sha: SHA }) }])
  assert.equal(api.calls().total, 1)
  sent.length = 0
  await api.send("DELETE", "/repos/o/r/git/refs/heads/x")
  assert.deepEqual(sent, [{ url: "https://api.github.com/repos/o/r/git/refs/heads/x", method: "DELETE", body: undefined }])
})

test("a relay that cannot reach GitHub records why, still prints its status, and a broken drains config does not stop it", async () => {
  const w = await setup([DISPATCH, MERGE])
  writeFileSync(w.drainFiles.config, "{")
  writeFileSync(w.drainFiles.state, "{")
  const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect: async () => { throw new Error("Sign in the GitHub CLI: no token") }, now: NOW })
  assert.deepEqual(polled.errors.map((entry) => entry.relay), ["data to pages", "pages merge"])
  assert.equal(polled.calls, 0)
  assert.match(polled.status[1], /pages merge .*: polled 0s ago, never merged, no labelled pull request, last error: Sign in the GitHub CLI/u)
  assert.equal(w.state("data to pages").lastOkAt, undefined)
})

test("relay status lines: never polled, hours since the last poll, and a relay whose state is gone", () => {
  assert.deepEqual(relayStatusLines([DISPATCH], {}, NOW), ["relay data to pages (dispatch): not polled yet"])
  const states = { "data to pages": { lastPollAt: new Date(NOW - 3 * 3_600_000).toISOString(), waitingOn: "the next one", lastFire: { at: new Date(NOW - 2 * MIN).toISOString(), runId: 4, target: "o/pages pages.yml" } } }
  const [relay] = parseRelayConfig(JSON.stringify({ relays: [DISPATCH] }), "relays.json")
  assert.match(relayStatusLines([relay], states, NOW)[0], /polled 3h ago, last fired 2m ago for run 4 -> o\/pages pages\.yml, settle 60s, waiting on the next one$/u)
  assert.equal(whyRelay([MERGE], {}, "pages merge").waiting, null)
  assert.match(whyRelay([MERGE], {}, "other").note, /no relay is configured as other/u)
  assert.deepEqual(relaysOfPull([MERGE], {}, "o/pages", 7), [])
  assert.deepEqual(relaysOfPull([MERGE, DISPATCH], { "pages merge": { prs: {}, history: [{ number: 7, event: "refused" }, { number: 8, event: "merged" }] } }, "o/pages", 7), [{ relay: "pages merge", pull: undefined, history: [{ number: 7, event: "refused" }] }])
})

test("dispatch: a fire with a ref and no inputs, and an event GitHub refuses, are both reported exactly", async () => {
  const bare = { name: "bare", type: "dispatch", watch: { repo: "o/data", workflow: "data.yml" }, fire: { repo: "o/pages", workflow: "pages.yml", ref: "dev" }, settleSeconds: 0 }
  const event = { ...IMMEDIATE, name: "event", fire: { repo: "o/pages", event: "data-ready" } }
  const w = await setup([bare, event])
  let runs = [run(1)]
  w.world.on("GET", /data\.yml\/runs\?status=success&per_page=30&exclude_pull_requests=true$/u, () => ({ workflow_runs: runs }))
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("POST", /\/dispatches$/u, (route) => (route.includes("/workflows/") ? { ok: true, status: 204, body: {} } : { ok: false, status: 404, body: {} }))
  await w.poll(NOW)
  runs = [run(2), ...runs]
  const polled = await w.poll(NOW + MIN)
  assert.deepEqual(w.world.writes[0].body, { ref: "dev" })
  assert.match(polled.errors[0].error, /^Check that the relay's account can send the data-ready event in o\/pages, then try again: GitHub answered HTTP 404$/u)
  assert.equal(polled.errors.length, 1)
})

test("merge-when-green: the status comment recovers when its comment is gone and reports when it cannot be written", async () => {
  const w = await setup([MERGE])
  let checks = [check("typecheck", null, "queued")]
  mergeWorld(w.world)
  w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: checks.length, check_runs: checks }))
  await w.poll(NOW)
  checks = [check("typecheck", null, "in_progress")]
  w.world.on("PATCH", /comments\/55$/u, () => ({ ok: false, status: 404, body: {} }))
  await w.poll(NOW + 11 * MIN)
  assert.deepEqual(comments(w.world).map((write) => write.method), ["POST", "PATCH", "POST"], "a deleted comment is written again")
  checks = [check("typecheck", null, "pending")]
  w.world.on("PATCH", /comments\/55$/u, () => ({ ok: false, status: 500, body: { message: "boom" } }))
  assert.match((await w.poll(NOW + 22 * MIN)).errors[0].error, /#7: Check that the relay's account can edit its status comment in o\/pages, then try again: GitHub answered HTTP 500 \(boom\)/u)
  const fresh = await setup([MERGE])
  mergeWorld(fresh.world, { checks: [] })
  fresh.world.on("POST", /\/comments$/u, () => ({ ok: false, status: 403, body: {} }))
  assert.match((await fresh.poll(NOW)).errors[0].error, /can comment on the pull request in o\/pages, then try again: GitHub answered HTTP 403$/u)
  assert.deepEqual(prWrites(fresh.world), [])
})

test("merge-when-green: the branch is deleted only for a same-repository branch, and a failed delete never undoes the merge", async () => {
  const outcome = async (pr, deleteResult, relay = MERGE) => {
    const w = await setup([relay])
    mergeWorld(w.world, { pr })
    w.world.on("DELETE", /refs/u, () => deleteResult)
    const polled = await w.poll()
    assert.deepEqual(polled.errors, [])
    assert.equal(w.state(relay.name).prs["7"].status, "merged")
    return { deletes: w.world.writes.filter((write) => write.method === "DELETE").length, text: comments(w.world).at(-1).body.body }
  }
  assert.match((await outcome({}, { ok: false, status: 422, body: {} })).text, /the branch is deleted\.$/u, "already gone counts as deleted")
  assert.doesNotMatch((await outcome({}, { ok: false, status: 500, body: {} })).text, /deleted/u)
  assert.deepEqual(await outcome({ head: { sha: SHA, ref: "x", repo: null } }, { ok: true }).then(({ deletes }) => deletes), 0)
  assert.equal((await outcome({ head: { sha: SHA, ref: "main", repo: { full_name: "O/Pages" } } }, { ok: true })).deletes, 0, "never the base branch, and repository names compare without case")
  assert.equal((await outcome({}, { ok: true }, { ...MERGE, deleteBranch: false })).deletes, 0)
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.send = undefined
  const connect = w.world.connect
  const throwing = async () => ({ ...(await connect()), send: async (method, route, body) => { if (method === "DELETE") throw new Error("network"); return { ok: true, status: method === "PUT" ? 200 : 201, body: method === "PUT" ? { merged: true, sha: MERGED_SHA } : { id: 5 } } } })
  assert.deepEqual((await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect: throwing, now: NOW })).errors, [])
  assert.equal(w.state("pages merge").prs["7"].status, "merged")
})

test("merge-when-green: a closed or unlabelled pull request is dropped, merged records are kept to twenty, and an unchanged poll is free", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { pr: { state: "closed" } })
  await w.poll(NOW)
  assert.deepEqual(w.world.writes, [])
  assert.deepEqual(w.state("pages merge").prs, {})
  mergeWorld(w.world, { checks: [check("typecheck", null, "queued")] })
  await w.poll(NOW + MIN)
  const before = w.world.writes.length
  await w.poll(NOW + 2 * MIN)
  assert.equal(w.world.writes.length, before, "nothing changed, so nothing is written")
  assert.ok(w.world.notModified >= 3, "the list, the pull request and the checks answer 304")
  const saved = readRelayStates(w.paths.state)
  for (let number = 100; number < 122; number++) saved["pages merge"].prs[number] = { status: "merged", at: new Date(NOW + number * SECOND).toISOString() }
  writeFileSync(w.paths.state, JSON.stringify(saved))
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [])
  await w.poll(NOW + 3 * MIN)
  assert.deepEqual(Object.keys(w.state("pages merge").prs).sort(), Array.from({ length: 20 }, (_, index) => String(102 + index)))
})

// GitHub forgets whether the other pull requests can merge when the base moves, and works it out again when one is read.
async function laterPullWorld({ later = [{ mergeable: null, mergeable_state: "unknown" }, { mergeable_state: "blocked" }], ready = {} } = {}) {
  const w = await setup([MERGE])
  mergeWorld(w.world, { pr: ready })
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [3, 7, 18].map((number) => ({ number, pull_request: {} })))
  w.world.pull(3, { mergeable_state: "blocked" })
  let looks = 0
  const answers = later.map((extra) => {
    w.world.pull(18, extra)
    return w.world.answer("GET", "/repos/o/pages/pulls/18")
  })
  w.world.on("GET", /\/pulls\/18$/u, () => answers[Math.min(looks++, answers.length - 1)])
  const status = (at) => relayStatusLines([MERGE], readRelayStates(w.paths.state), at)[0]
  return { ...w, status, merges: () => w.world.writes.filter((write) => write.route.endsWith("/merge")).map((write) => write.route) }
}
const BLOCKED = "GitHub reports it as blocked, so the branch rules do not let it merge"

test("merge-when-green: the status after a merging poll names the blocked pull requests before and after the merged one", async () => {
  const w = await laterPullWorld()
  assert.deepEqual((await w.poll(NOW)).errors, [])
  assert.deepEqual(w.merges(), ["/repos/o/pages/pulls/7/merge"])
  assert.ok(w.status(NOW).includes(`last merged #7 0s ago, #3 waiting on ${BLOCKED} | #18 waiting on ${BLOCKED}, spent`), w.status(NOW))
  assert.match(w.status(NOW + MIN), /#3 waiting on .* \| #18 waiting on /u)
  assert.equal(w.merges().length, 1)
  await w.poll(NOW + 30 * SECOND)
  assert.ok(comments(w.world).some((write) => write.route.includes("/issues/18/")), "the next poll reads it again and posts its status comment")
})

test("merge-when-green: a pull request that changes while it is checked stays in the status, and one closed or unlabelled then does not", async () => {
  const after = async (change) => {
    const w = await laterPullWorld({ later: [{}, change] })
    await w.poll(NOW)
    assert.deepEqual(w.merges(), ["/repos/o/pages/pulls/7/merge"])
    return w.status(NOW)
  }
  assert.match(await after({ head: { sha: HEAD_B, ref: "feature/x", repo: { full_name: "o/pages" } } }), /#18 waiting on another look on the next poll, because it changed during this one/u)
  assert.doesNotMatch(await after({ state: "closed" }), /#18/u)
  assert.doesNotMatch(await after({ labels: [] }), /#18/u)
})

test("merge-when-green: a pull request that changes during each of two polls is recorded as waiting once", async () => {
  const pushed = { head: { sha: HEAD_B, ref: "feature/x", repo: { full_name: "o/pages" } } }
  const w = await laterPullWorld({ later: [{}, pushed, {}, pushed] })
  const again = /#18 waiting on another look on the next poll, because it changed during this one(?! \(as of)/u
  for (const at of [NOW, NOW + 30 * SECOND]) {
    await w.poll(at)
    assert.match(w.status(at), again)
  }
  assert.equal(w.state("pages merge").history.filter((entry) => entry.event === "waiting" && entry.number === 18).length, 1)
})

test("merge-when-green: a pull request an older Desk saved without a reason is listed as waiting on its first look", () => {
  const states = { "pages merge": { lastPollAt: new Date(NOW).toISOString(), prs: { 18: {} }, history: [] } }
  assert.match(relayStatusLines([MERGE], states, NOW)[0], /#18 waiting on its first look/u)
})

test("merge-when-green: a poll that merges and then stops names the ones it never reached, and dates what it knew before", async () => {
  const w = await laterPullWorld({ later: [{ mergeable_state: "blocked" }], ready: { draft: true } })
  await w.poll(NOW)
  w.world.pull(7)
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [3, 7, 18, 20].map((number) => ({ number, pull_request: {} })))
  w.world.on("PATCH", /\/comments\/55$/u, () => ({ ok: false, status: 429, rateLimited: true, body: { message: "API rate limit exceeded" } }))
  w.world.on("GET", /\/pulls\/(18|20)$/u, () => { throw Object.assign(new Error("rate limited"), { status: 429, rateLimited: true }) })
  await w.poll(NOW + 2 * MIN)
  assert.deepEqual(w.merges(), ["/repos/o/pages/pulls/7/merge"])
  const status = w.status(NOW + 2 * MIN)
  assert.ok(status.includes(`#18 waiting on ${BLOCKED} (as of 2m ago) | #20 waiting on its first look`), status)
  assert.ok(status.includes(`#3 waiting on ${BLOCKED} | `), status)
})

test("merge observers name a pull request with an unconfirmed attempt, and never one another observer already merged", async () => {
  const receipt = (extra) => ({ pending: false, attempt: "a", head: "h", ...extra })
  const w = await mergeQueueFixture({ initial: { schema: "desk.merge-queue/1", pulls: { 18: receipt({ pending: true }), 20: receipt({ merged: true }) } } })
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [7, 18, 20, 22].map((number) => ({ number, pull_request: {} })))
  w.world.pull(20)
  w.world.pull(22)
  // Another observer merges #22 after this poll listed it.
  w.world.on("PUT", /\/pulls\/7\/merge$/u, () => {
    w.read().then((value) => w.replace({ ...value, pulls: { ...value.pulls, 22: receipt({ merged: true }) } }))
    return { ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }
  })
  const [status] = (await w.poll()).status
  assert.match(status, /last merged #7 0s ago, #18 waiting on confirmation of an earlier attempt, /u)
  assert.doesNotMatch(status, /#2[02]/u)
})

test("merge-when-green: a refusal with no message is reported by its status, and a long wait names the first three checks and counts the rest", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.on("PUT", /\/merge$/u, () => ({ ok: false, status: 409, body: {} }))
  await w.poll(NOW)
  assert.equal(w.state("pages merge").history.at(-1).reason, "HTTP 409")
  assert.match(waitingOnChecks(["t*"], ["t1", "t2", "t3", "t4", "t5"].map((name) => check(name, null, "queued")))[0], /t\*: 5 of 5 not green \(t1 queued, t2 queued, t3 queued, and 2 more\)$/u)
})

test("merge-when-green: a second poll with the same status leaves its comment alone", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { checks: [check("typecheck", null, "queued")] })
  await w.poll(NOW)
  await w.poll(NOW + 10 * MIN)
  assert.equal(comments(w.world).length, 1)
})

async function cliMergeFixture({ seed = { schema: "desk.merge-queue/1", pulls: {} } } = {}) {
  const { dir, world } = await setup([])
  const originDir = path.join(dir, "journal.git")
  const origin = pathToFileURL(originDir).href
  const env = { ...process.env, XDG_STATE_HOME: dir, GIT_ALLOW_PROTOCOL: "file" }
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env, stdio: "pipe", encoding: "utf8" }).trim()
  git(dir, "init", "--bare", "-q", originDir)
  const clones = ["a", "b"].map((host) => {
    const clone = path.join(dir, host)
    git(dir, "clone", "-q", "--no-local", origin, clone)
    return clone
  })
  const journal = createWorkJournal({ repo: clones[0], card: "merge-when-green:github.com/o/pages", env })
  if (seed) assert.equal(await journal.swap(null, seed), true)
  const initialCommit = seed ? git(originDir, "rev-parse", journal.ref) : HEAD_A
  const entries = clones.map((clone) => ({ ...MERGE, account: "relay-bot", mergeJournal: { clone, origin, initialCommit } }))
  mergeWorld(world)
  const cli = async (host, at = NOW, relays = [entries[host]], extra = {}) => {
    const config = path.join(dir, `relays-${host}.json`)
    const state = path.join(dir, `state-${host}.json`)
    writeFileSync(config, JSON.stringify({ relays }))
    let out = "", err = ""
    const io = { stdout: { write: (s) => { out += s } }, stderr: { write: (s) => { err += s } } }
    const code = await runDrainsCli({ argv: ["relays", "poll", "--config", config, "--state", state], script: SCRIPT, env, io,
      connect: world.connect, signedIn: () => [], now: () => at, ...extra })
    return { code, err, result: out ? JSON.parse(out) : null }
  }
  return { world, journal, entries, cli, git, env, originDir }
}

async function cliDispatchFixture(route) {
  const { world, cli, entries, env, git, originDir } = await cliMergeFixture({ seed: null })
  const card = dispatchCard(route)
  const evidence = path.join(path.dirname(originDir), "publications.json")
  const first = { generation: 1, artifact: "first" }
  const published = { generation: 2, artifact: "second", runId: 22, headSha: HEAD_B }
  const journal = createWorkJournal({ repo: entries[0].mergeJournal.clone, card, env })
  assert.equal(await journal.swap(null, { card, published: first, confirmed: first, since: NOW, pending: null }), true)
  const initialCommit = git(originDir, "rev-parse", journal.ref)
  const routes = entries.map(({ account, mergeJournal }) => ({ ...route, account, dispatchJournal: { ...mergeJournal, initialCommit, evidence } }))
  world.on("GET", runsRoute, () => ({ workflow_runs: [run(22, { head_sha: HEAD_B })] }))
  const poll = (host, minute) => cli(host, NOW + minute * MIN, [routes[host]])
  writeFileSync(evidence, JSON.stringify({ published, confirmed: first }))
  return { world, cli, routes, poll, journal, evidence, first, published, git, originDir }
}

test("relays poll: a missing or mismatched dispatch writer leaves the publication for the configured account", async () => {
  const { cli, routes, world, poll, git, originDir, journal } = await cliDispatchFixture(IMMEDIATE)
  for (const [host, login] of [[0, undefined], [1, "other-writer"]]) {
    const connect = async () => ({ ...await world.connect(), login })
    const response = await cli(host, NOW, [routes[host]], { connect })
    assert.equal(response.code, 0, response.err)
    assert.equal(response.result.errors[0]?.code, "relays_writer_unknown")
    assert.match(response.result.errors[0].error, /verify the relay writer.*account login/iu)
    assert.deepEqual(world.writes, [])
    assert.equal(git(originDir, "rev-parse", journal.ref), routes[host].dispatchJournal.initialCommit)
  }
  for (const host of [0, 1]) assert.deepEqual((await poll(host, 1)).result.errors, [])
  assert.deepEqual(world.writes.map(write => write.body.inputs.delivery_id), ["relay-22"])
  assert.equal((await journal.read()).pending.status, "accepted")
})

test("relays poll: a repository event with an unused ref cannot bypass journal coordination", async () => {
  const route = { ...IMMEDIATE, fire: { repo: "o/pages", event: "ready" } }
  const { cli, routes, world, poll } = await cliDispatchFixture(route)
  const other = { ...route, name: "other", fire: { ...route.fire, ref: "main" } }
  let connections = 0
  const connect = async () => { connections++; return world.connect() }
  for (const host of [0, 1]) {
    const result = await cli(host, NOW, [routes[host], other], { connect })
    assert.equal(result.code, 1, result.err)
    assert.match(result.err, /ambiguous/u)
  }
  assert.equal(connections, 0)
  assert.deepEqual(world.writes, [])
  await poll(0, 1)
  routes[0].fire = other.fire
  assert.equal((await poll(0, 2)).code, 0, "adding an unused ref preserves the configured pin")
  routes[0].fire = { ...route.fire, event: "another-event" }
  assert.equal((await poll(0, 3)).code, 1, "changing the destination event invalidates the pin")
  assert.deepEqual(world.writes.map(write => write.body.event_type), ["ready"])
})

test("relays poll: alternating observers can retry the same generation after two recorded refusals", async () => {
  const { world, poll, journal } = await cliDispatchFixture(IMMEDIATE)
  world.on("POST", /\/dispatches$/u, () => world.writes.length <= 2 ? { ok: false, status: 422 } : { ok: true, status: 204 })
  for (const [host, minute] of [[0, 40], [1, 46]]) {
    assert.match((await poll(host, minute)).result.status.join("\n"), /refused for 2:second/u)
    assert.equal((await journal.read()).pending.retryAt, NOW + (minute + 5) * MIN)
  }
  for (const [host, minute] of [[0, 52], [0, 58], [1, 64]]) {
    assert.match((await poll(host, minute)).result.status.join("\n"), /accepted for 2:second/u)
  }
  assert.deepEqual(world.writes.map(write => write.body.inputs.delivery_id), ["relay-22", "relay-22", "relay-22"])
})

test("relays poll: configured dispatch observers keep an uncertain send until the receiver confirms it", async () => {
  const { world, cli, routes, poll, journal, evidence, first, published, git, originDir } = await cliDispatchFixture(IMMEDIATE)
  world.on("POST", /\/dispatches$/u, () => { throw new Error("connection lost") })
  const absent = { ...routes[0], dispatchJournal: { ...routes[0].dispatchJournal, evidence: `${evidence}.missing` } }
  const missing = await cli(0, NOW - MIN, [absent])
  assert.equal(missing.result.errors[0].code, "relays_evidence_invalid")
  assert.match(missing.result.errors[0].error, /dispatchJournal\.evidence.*ENOENT/u)
  assert.doesNotMatch(missing.result.errors[0].error, /publications\.json/u)
  writeFileSync(evidence, "private-invalid-data")
  const malformed = await poll(0, 0)
  assert.equal(malformed.result.errors[0].code, "relays_evidence_invalid")
  assert.match(malformed.result.errors[0].error, /dispatchJournal\.evidence.*invalid JSON/u)
  assert.doesNotMatch(JSON.stringify(malformed), /private-invalid-data/u)
  assert.deepEqual(world.writes, [])
  writeFileSync(evidence, JSON.stringify({ published, confirmed: first }))
  const results = await Promise.all([poll(0, 1), poll(1, 1)])
  assert.equal(results.every(result => result.code === 0), true)
  assert.deepEqual(world.writes.map(write => write.body.inputs.delivery_id), ["relay-22"])
  assert.match((await poll(1, 20)).result.status.join("\n"), /published 2:second.*confirmed 1:first.*unconfirmed/u)
  const changed = { ...routes[0], fire: { ...IMMEDIATE.fire, ref: "other" } }
  assert.equal((await cli(0, NOW + 21 * MIN, [changed])).code, 1, "workflow refs still identify distinct routes")
  assert.equal((await cli(0, NOW + 21 * MIN, [IMMEDIATE])).code, 1)
  writeFileSync(evidence, JSON.stringify({ published, confirmed: published }))
  assert.match((await poll(0, 22)).result.status.join("\n"), /confirmed 2:second, current/u)
  assert.equal(world.writes.length, 1)
  git(originDir, "update-ref", "-d", journal.ref, git(originDir, "rev-parse", journal.ref))
  assert.equal((await poll(1, 23)).code, 1)
  assert.equal(await journal.read(), null)
})

test("relays poll: invalid bindings and a dispatch journal initialized for another route never send", async () => {
  const { world, cli, entries } = await cliMergeFixture()
  const { mergeJournal, account } = entries[0]
  const dispatchJournal = { ...mergeJournal, evidence: path.join(mergeJournal.clone, "evidence.json") }
  const route = { ...IMMEDIATE, account, dispatchJournal }
  for (const binding of [mergeJournal, { ...dispatchJournal, trustedCommit: "HEAD" }, dispatchJournal]) {
    const result = await cli(0, NOW, [{ ...route, dispatchJournal: binding }])
    assert.equal(result.code, 1)
    assert.match(result.err, /journal/iu)
  }
  assert.deepEqual(world.reads, [])
  assert.deepEqual(world.writes, [])
})

test("relays poll: a new runner with a trusted tip rejects an older backup before reading GitHub", async () => {
  const { world, cli, journal, entries, git, originDir } = await cliMergeFixture()
  world.on("PUT", /\/merge$/u, () => { throw new Error("lost reply") })
  assert.equal((await cli(0)).result.errors[0].code, "relays_merge_unconfirmed")
  const trustedCommit = git(originDir, "rev-parse", journal.ref)
  const other = entries[1]
  const entry = { ...other, mergeJournal: { ...other.mergeJournal, trustedCommit } }
  git(originDir, "update-ref", journal.ref, other.mergeJournal.initialCommit, trustedCommit)
  const reads = world.reads.length
  const blocked = await cli(1, NOW + MIN, [entry])
  assert.equal(blocked.code, 1)
  assert.match(blocked.err, /history/iu)
  assert.equal(world.reads.length, reads)
  git(originDir, "update-ref", journal.ref, trustedCommit, other.mergeJournal.initialCommit)
  const resumed = await cli(1, NOW + 2 * MIN, [entry])
  assert.equal(resumed.code, 0, resumed.err)
  assert.equal(resumed.result.errors[0].code, "relays_merge_unconfirmed")
  assert.equal(prWrites(world).length, 1)
})

async function raceCliObservers(cli, world, at, routePart) {
  // Both observers must have read the same free ticket before either can claim it.
  const barrier = Promise.withResolvers()
  let ready = 0
  const connect = async () => {
    const api = await world.connect()
    let first = true
    return { ...api, get: async (route, options) => {
      const answer = await api.get(route, options)
      if (first && route.includes(routePart)) {
        first = false
        if (++ready === 2) barrier.resolve()
        await barrier.promise
      }
      return answer
    } }
  }
  const results = await Promise.all([0, 1].map(host => cli(host, at, undefined, { connect }).finally(barrier.resolve)))
  assert.equal(ready, 2)
  return results
}

test("relays poll: two configured CLI clones merge exactly one checked head", async () => {
  const { cli, world, journal } = await cliMergeFixture()
  const results = await raceCliObservers(cli, world, NOW, "/status?")
  for (const response of results) {
    assert.equal(response.code, 0, response.err)
    assert.deepEqual(response.result.errors, [])
  }
  const final = await cli(0, NOW + 2 * MIN)
  assert.equal(final.code, 0, final.err)
  assert.deepEqual(final.result.errors, [])
  assert.deepEqual(prWrites(world).map(({ body }) => body.sha), [SHA])
  assert.deepEqual(world.writes.map(({ method }) => method), ["PUT", "DELETE", "POST"])
  const receipt = (await journal.read()).pulls[7]
  assert.equal(receipt.merged, true)
  assert.equal(receipt.pending, false)
  assert.equal(receipt.finalPending, false)
})

test("relays poll: a second clone observes the pending ticket while the merge reply is delayed", async () => {
  for (const lost of [false, true]) {
    const { cli, world, journal } = await cliMergeFixture()
    const started = Promise.withResolvers()
    const reply = Promise.withResolvers()
    world.on("PUT", /\/merge$/u, async () => {
      started.resolve()
      await reply.promise
      if (lost) throw new Error("lost after sending")
      return { ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }
    })
    const first = cli(0)
    await Promise.race([started.promise, first])
    let ticket, winner
    try {
      ticket = (await journal.read()).pulls[7]
      assert.equal(ticket.pending, true)
      const during = await cli(1)
      assert.equal(during.code, 0, during.err)
      assert.deepEqual(during.result.errors.map(({ code, relay }) => [code, relay]), [["relays_merge_unconfirmed", MERGE.name]])
      assert.match(during.result.errors[0].error, /unconfirmed for #7\b/u)
      assert.deepEqual((await journal.read()).pulls[7], ticket)
      assert.deepEqual(world.writes.map(({ method }) => method), ["PUT"])
    } finally {
      reply.resolve()
      winner = await first
    }
    const later = await cli(1, NOW + 20 * MIN)
    for (const response of [winner, later]) {
      assert.equal(response.code, 0, response.err)
      assert.deepEqual(response.result.errors.map(({ code }) => code), lost ? ["relays_merge_unconfirmed"] : [])
    }
    const final = (await journal.read()).pulls[7]
    if (lost) assert.deepEqual(final, ticket)
    else {
      assert.equal(final.attempt, ticket.attempt)
      assert.equal(final.merged, true)
      assert.equal(final.pending, false)
      assert.equal(final.finalPending, false)
    }
    assert.deepEqual(prWrites(world).map(({ body }) => body.sha), [SHA])
    assert.deepEqual(world.writes.map(({ method }) => method), lost ? ["PUT"] : ["PUT", "DELETE", "POST"])
  }
})

test("relays poll: only the canonical repository can admit a pull after a rename", async () => {
  const { cli, world, journal, entries, git, originDir, env } = await cliMergeFixture()
  const renamed = createWorkJournal({ repo: entries[1].mergeJournal.clone, card: "merge-when-green:github.com/o/new", env })
  assert.equal(await renamed.swap(null, { schema: "desk.merge-queue/1", pulls: {} }), true)
  const entry = { ...entries[1], repo: "o/new", mergeJournal: { ...entries[1].mergeJournal, initialCommit: git(originDir, "rev-parse", renamed.ref) } }
  const connect = async () => {
    const api = await world.connect()
    const redirected = route => route.replace("/repos/o/new", "/repos/o/pages")
    return { ...api, get: (route, options) => api.get(redirected(route), options), send: (method, route, body) => api.send(method, redirected(route), body) }
  }
  world.pull(7, { base: { ref: "main", sha: HEAD_A, repo: { full_name: "O/New" } } })
  const old = await cli(0)
  const current = await cli(1, NOW, [entry], { connect })
  assert.equal(old.result.errors[0]?.code, "relays_repository_mismatch")
  assert.deepEqual(current.result.errors, [])
  assert.deepEqual(prWrites(world).map(({ body }) => body.sha), [SHA])
  assert.deepEqual((await journal.read()).pulls, {})
  assert.equal((await renamed.read()).pulls[7].merged, true)
})

test("relays poll: missing or ambiguous base identity never admits even a waiting status", async () => {
  const { cli, world, journal } = await cliMergeFixture()
  mergeWorld(world, { checks: [] })
  for (const [index, full_name] of [undefined, null, ["o/pages"], "o/pages ", "other/pages"].entries()) {
    world.pull(7, { base: { ref: "main", repo: { full_name } } })
    const result = await cli(0, NOW + index * MIN)
    assert.equal(result.result.errors[0]?.code, "relays_repository_mismatch")
    assert.deepEqual(world.writes, [])
  }
  assert.deepEqual((await journal.read()).pulls, {})
})

test("relays poll: restoring the trusted seed or a different descendant cannot replay an ambiguous merge", async () => {
  const { cli, world, journal, entries, git, originDir } = await cliMergeFixture()
  world.on("PUT", /\/merge$/u, () => { throw new Error("lost reply") })
  assert.equal((await cli(0)).result.errors[0]?.code, "relays_merge_unconfirmed")
  assert.equal((await cli(1)).result.errors[0]?.code, "relays_merge_unconfirmed")
  const { initialCommit } = entries[0].mergeJournal
  const preserved = `${originDir}.preserved`
  // Present a separate synthetic copy at the same URL. Keep the complete first history intact.
  renameSync(originDir, preserved)
  git(path.dirname(originDir), "init", "-q", "--bare", originDir)
  git(originDir, "fetch", "-q", pathToFileURL(preserved).href, initialCommit)
  git(originDir, "update-ref", journal.ref, initialCommit, "")
  const reads = world.reads.length
  for (const host of [0, 1]) {
    const result = await cli(host, NOW + 20 * MIN)
    assert.equal(result.code, 1, result.err)
    assert.match(result.err, /journal/iu)
    assert.equal(world.reads.length, reads)
    assert.equal(prWrites(world).length, 1)
    if (host === 0) assert.equal(await journal.swap(await journal.read(), { schema: "desk.merge-queue/1", pulls: {}, retryAt: NOW }), true)
  }
  assert.notEqual(git(preserved, "rev-parse", journal.ref), git(originDir, "rev-parse", journal.ref))
})

test("relays poll: a previously bound state cannot silently switch to a clone with no continuation", async () => {
  const { cli, world, entries } = await cliMergeFixture()
  world.on("PUT", /\/merge$/u, () => { throw new Error("lost reply") })
  assert.equal((await cli(0)).result.errors[0]?.code, "relays_merge_unconfirmed")
  const result = await cli(0, NOW + 10 * MIN, [entries[1]])
  assert.equal(result.code, 1, result.err)
  assert.match(result.err, /journal/iu)
  assert.equal(prWrites(world).length, 1)
})

test("relays poll: a lost merge reply stays pending across a cold CLI restart and cannot silently downgrade", async () => {
  const { cli, world, journal, entries } = await cliMergeFixture()
  world.on("PUT", /\/merge$/u, () => { throw new Error("lost reply") })
  for (const host of [0, 1]) {
    const response = await cli(host, NOW + host * 20 * MIN)
    assert.equal(response.code, 0, response.err)
    assert.equal(response.result.errors[0]?.code, "relays_merge_unconfirmed")
  }
  assert.equal((await journal.read()).pulls[7].pending, true)
  for (const entry of [MERGE, { ...entries[0], account: "different" }, { ...entries[0], name: "replacement" }]) {
    const response = await cli(0, NOW + 30 * MIN, [entry])
    assert.equal(response.code, 1, response.err)
    assert.match(response.err, /journal/iu)
  }
  assert.equal(prWrites(world).length, 1)
})

test("relays poll: journal settings fail before any relay runs if credentials, destinations or ownership are ambiguous", async () => {
  const { cli, world, entries, env, git } = await cliMergeFixture()
  const [entry] = entries
  const { clone, origin, initialCommit } = entry.mergeJournal
  const reject = async (relays, extra) => {
    const response = await cli(0, NOW, relays, extra)
    assert.equal(response.code, 1, response.err)
    assert.match(response.err, /journal/iu)
    assert.doesNotMatch(response.err, /secret-value/u)
    assert.deepEqual(world.reads, [])
    assert.deepEqual(world.writes, [])
  }
  assert.throws(() => parseRelayConfig(JSON.stringify({ relays: [MERGE], mergeJournal: entry.mergeJournal }), "relays.json"), /mergeJournal/u)
  for (const mergeJournal of [null, {}, { clone, origin }, { clone, origin, initialCommit, typo: true }, { clone, origin, initialCommit: [initialCommit] },
    { clone: "relative", origin, initialCommit }, { clone, origin, initialCommit: "main" }, { clone, origin: `${origin}?secret-value`, initialCommit },
    { clone, origin: "https://user:secret-value@github.com/o/r.git", initialCommit }, { clone, origin: "https://github.com/o/r.git", initialCommit },
    { clone: path.dirname(clone), origin, initialCommit }, { clone: path.join(clone, "missing"), origin, initialCommit }, { clone, origin, initialCommit: HEAD_A }]) {
    await reject([{ ...MERGE, name: "other", repo: "else/where" }, { ...entry, mergeJournal }])
  }
  await reject([{ ...entry, account: undefined }])
  await reject([{ ...entry, repo: "../pages" }])
  await reject([{ ...DISPATCH, mergeJournal: entry.mergeJournal }])
  await reject([entry, { ...MERGE, name: "legacy", repo: "O/PAGES" }])
  await reject([entry], { env: { ...env, GIT_DIR: path.join(clone, ".git") } })
  git(clone, "config", `url.${origin}-other.insteadOf`, origin)
  await reject([entry])
  git(clone, "config", "--unset", `url.${origin}-other.insteadOf`)
  git(clone, "config", `url.${origin}-other.pushInsteadOf`, origin)
  await reject([entry])
  git(clone, "remote", "set-url", "--push", "origin", origin)
  await reject([entry])
  git(clone, "config", "--unset", `url.${origin}-other.pushInsteadOf`)
  git(clone, "remote", "set-url", "--push", "origin", `${origin}-other`)
  await reject([entry])
  git(clone, "remote", "set-url", "--add", "--push", "origin", origin)
  await reject([entry])
})

test("relays poll: the journal writer must be the configured account", async () => {
  const { world, cli, entries } = await cliMergeFixture()
  const response = await cli(0, NOW, [entries[0]], { connect: async () => ({ ...await world.connect(), login: "different" }) })
  assert.equal(response.result.errors[0]?.code, "relays_writer_unknown")
  assert.deepEqual(world.writes, [])
})

test("relays poll: neither a missing journal nor a malformed seed is initialized or treated as ordinary", async () => {
  for (const seed of [null, { schema: "wrong", pulls: {} }, { schema: "desk.merge-queue/1", pulls: { 7: { pending: true } } }]) {
    const { world, cli, journal } = await cliMergeFixture({ seed })
    const response = await cli(0)
    assert.equal(response.code, 1, response.err)
    assert.match(response.err, /journal/iu)
    assert.deepEqual(world.reads, [])
    assert.deepEqual(world.writes, [])
    assert.deepEqual(await journal.read(), seed)
  }
})

test("relays poll: a non-root commit or a malformed replacement cannot serve as trusted initialization", async () => {
  const { world, cli, journal, git, originDir, entries } = await cliMergeFixture()
  const [entry] = entries
  await journal.swap(await journal.read(), { schema: "desk.merge-queue/1", pulls: {} })
  const initialCommit = git(originDir, "rev-parse", journal.ref)
  assert.equal((await cli(0, NOW, [{ ...entry, mergeJournal: { ...entry.mergeJournal, initialCommit } }])).code, 1)
  await journal.swap(await journal.read(), { schema: "desk.merge-queue/1", pulls: { 7: {} } })
  assert.equal((await cli(0)).code, 1)
  assert.deepEqual(world.reads, [])
  assert.deepEqual(world.writes, [])
})

test("relays poll: omitting journal settings keeps the single-runner path", async () => {
  const { cli, world, journal } = await cliMergeFixture({ seed: null })
  const result = await cli(0, NOW, [MERGE])
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(prWrites(world).map(({ body }) => body.sha), [SHA])
  assert.equal(await journal.read(), null)
})

test("the command line runs relays with flags, prints their status, and fails with the reason when the config is wrong", async () => {
  const dir = await mkTempRoot("desk-relays-cli-")
  const config = path.join(dir, "mine.json")
  const state = path.join(dir, "mine-state.json")
  writeFileSync(config, JSON.stringify({ relays: [DISPATCH] }))
  const w = github()
  w.on("GET", runsRoute, () => ({ workflow_runs: [run(1)] }))
  const cli = async (argv) => {
    const out = []
    const err = []
    const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } }
    const code = await runDrainsCli({ argv, script: SCRIPT, io, env: { XDG_STATE_HOME: path.join(dir, "xdg") }, now: () => NOW, connect: w.connect })
    return { code, out: out.join(""), err: err.join("") }
  }
  assert.equal((await cli(["relays", "poll", "--config", config, "--state", state])).code, 0)
  const status = JSON.parse((await cli(["relays", "status", "--config", config, "--state", state])).out)
  assert.match(status.status[1], /^relay data to pages \(dispatch\) .*never fired/u)
  writeFileSync(path.join(dir, "xdg", "ouroboros-skills", "desk", "drains", "relays.json"), "{")
  assert.match(JSON.parse((await cli(["status"])).out).status.at(-1), /^relays: .*relays config: .* is not valid JSON/u, "a bad relays file shows on the drains' status instead of hiding it")
  writeFileSync(config, "{")
  const failed = await cli(["relays", "poll", "--config", config, "--state", state])
  assert.equal(failed.code, 1)
  assert.match(failed.err, /relays config: .* is not valid JSON/u)
})

test("merge-when-green: its status comment is found on a later page of comments, and a search that finds none stops after five pages", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { pr: { draft: true } })
  w.world.more = (route) => !route.includes("page=3")
  w.world.on("GET", /\/issues\/7\/comments\?per_page=100&page=2$/u, () => [{ id: 77, body: "<!-- desk-relay-status:pages merge -->\nold", user: { login: "relay-bot" } }])
  w.world.on("GET", /\/issues\/7\/comments\?per_page=100&page=1$/u, () => [])
  await w.poll(NOW)
  assert.deepEqual(comments(w.world).map((write) => `${write.method} ${write.route.split("/").at(-1)}`), ["PATCH 77"])
  const none = await setup([MERGE])
  mergeWorld(none.world, { pr: { draft: true } })
  none.world.more = () => true
  none.world.on("GET", /\/issues\/7\/comments\?/u, () => [])
  await none.poll(NOW)
  assert.equal(none.world.reads.filter((read) => read.route.includes("/comments")).length, 5)
  assert.deepEqual(comments(none.world).map((write) => write.method), ["POST"])
})

test("a relay with no account uses the signed-in account that can reach its repository, and remembers it", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  const asked = []
  const connect = async (account) => {
    const api = await w.world.connect()
    return { ...api, get: async (route, options) => { asked.push([account, route]); if (account === "wrong" && /^\/repos\/o\/pages$/u.test(route)) throw Object.assign(new Error("403"), { status: 403 }); return api.get(route, options) } }
  }
  const poll = (at) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at, signedIn: () => ["wrong", "right"] })
  const first = await poll(NOW)
  assert.deepEqual(first.errors, [])
  assert.equal(w.state("pages merge").resolvedAccount, "right")
  assert.deepEqual(asked.filter(([, route]) => route === "/repos/o/pages").map(([account]) => account), ["wrong", "right", "right"])
  asked.length = 0
  await poll(NOW + 10 * MIN)
  assert.ok(!asked.some(([account]) => account === "wrong"), "the remembered account is used without probing again")
})

test("a relay with no account that no signed-in account can reach reports a message naming it", async () => {
  const w = await setup([MERGE])
  const connect = async () => ({ ...(await w.world.connect()), get: async () => { throw Object.assign(new Error("403"), { status: 403 }) } })
  const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a", "b"] })
  assert.match(polled.errors[0].error, /^Set "account" on relay pages merge in relays\.json: none of the signed-in GitHub accounts \(a, b\) can reach o\/pages$/u)
})

test("a remembered account that GitHub starts refusing is chosen again", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  let refuse = false
  const connect = async (account) => {
    const api = await w.world.connect()
    return { ...api, get: async (route, options) => { if (refuse && account === "old") throw Object.assign(new Error("Check gh auth status: HTTP 403"), { status: 403 }); return api.get(route, options) } }
  }
  const poll = (at, list) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at, signedIn: () => list })
  await poll(NOW, ["old", "new"])
  assert.equal(w.state("pages merge").resolvedAccount, "old")
  refuse = true
  await poll(NOW + 10 * MIN, ["old", "new"])
  assert.equal(w.state("pages merge").resolvedAccount, undefined)
  await poll(NOW + 20 * MIN, ["old", "new"])
  assert.equal(w.state("pages merge").resolvedAccount, "new")
})

test("a relay with no account uses the CLI's active account when the signed-in accounts cannot be read", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect: w.world.connect, now: NOW, signedIn: () => { throw new Error("gh is not installed") } })
  assert.deepEqual(polled.errors, [])
  assert.equal(w.state("pages merge").resolvedAccount, undefined)
})

const countedSince = async (w, at) => (await w.poll(at)).spent

test("cost: an idle merge relay and an idle dispatch relay read once per poll and spend nothing counted once their tags are held", async () => {
  const w = await setup([IMMEDIATE, MERGE])
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [run(1)] }))
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [])
  const first = await w.poll(NOW)
  assert.equal(first.spent, 3, "the first poll reads each list in full")
  const before = reads(w)
  assert.equal(await countedSince(w, NOW + 30 * SECOND), 0)
  assert.equal(reads(w) - before, 3, "one conditional read per list")
  assert.equal(w.state(MERGE.name).lastPoll.free, 2)
})

test("cost: an idle dispatch relay with a 15 s interval backs off to at least two minutes, and a new run brings it back", async () => {
  const w = await setup([{ ...IMMEDIATE, everySeconds: 15 }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  for (let n = 0; n < 21; n++) await w.poll(NOW + n * 15 * SECOND)
  const before = reads(w)
  await w.poll(NOW + 21 * 15 * SECOND)
  assert.equal(reads(w), before, "15 s after going quiet is too soon")
  await w.poll(NOW + 20 * 15 * SECOND + 2 * MIN)
  assert.equal(reads(w) - before, 1)
  runs = [run(2, { head_sha: HEAD_B }), run(1)]
  await w.poll(NOW + 20 * 15 * SECOND + 4 * MIN)
  assert.equal(w.state(IMMEDIATE.name).idlePolls, 0)
})

test("cost: a dispatch relay with backOffWhenIdle false keeps its 15 s interval however long it is idle, so a new run fires within one poll", async () => {
  const w = await setup([{ ...IMMEDIATE, everySeconds: 15, backOffWhenIdle: false }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  w.world.on("POST", /\/dispatches$/u, () => ({ ok: true, status: 204, body: {} }))
  for (let n = 0; n < 60; n++) await w.poll(NOW + n * 15 * SECOND)
  assert.equal(reads(w), 60, "an idle relay that doesn't back off reads on every 15 s poll")
  runs = [run(2, { head_sha: HEAD_B }), run(1)]
  await w.poll(NOW + 60 * 15 * SECOND)
  assert.equal(w.state(IMMEDIATE.name).lastFire?.headSha, HEAD_B)
})

test("config: backOffWhenIdle is true or false", () => {
  assert.throws(() => parseRelayConfig(JSON.stringify({ relays: [{ ...IMMEDIATE, backOffWhenIdle: "no" }] }), "relays.json"), /backOffWhenIdle is not true or false/u)
})

test("a relay reads through its readAccount and writes through its account, and its status shows the last full hour's calls", async () => {
  const w = await setup([{ ...IMMEDIATE, account: "work", readAccount: "personal" }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  w.world.on("POST", /\/dispatches$/u, () => ({ ok: true, status: 204, body: {} }))
  const used = []
  const connect = async (account, options) => {
    const api = await w.world.connect(account, options)
    return { ...api, get: (...args) => (used.push(["get", account]), api.get(...args)), send: (...args) => (used.push(["send", account]), api.send(...args)) }
  }
  const poll = (at) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at })
  await poll(NOW)
  runs = [run(2, { head_sha: HEAD_B }), run(1)]
  await poll(NOW + 2 * MIN)
  assert.ok(used.some(([kind]) => kind === "send"), `the relay fired: ${w.state(IMMEDIATE.name).lastError}`)
  assert.deepEqual([...new Set(used.filter(([kind]) => kind === "get").map(([, account]) => account))], ["personal"])
  assert.deepEqual([...new Set(used.filter(([kind]) => kind === "send").map(([, account]) => account))], ["work"])
  await poll(NOW + 120 * MIN)
  await poll(NOW + 120 * MIN + 2 * MIN)
  const lines = relayStatusLines(readRelayConfig(w.paths.config), readRelayStates(w.paths.state), NOW + 120 * MIN + 2 * MIN)
  assert.match(lines[0], /last full hour \d+ counted calls \(\d+ free\)/u)
})

test("cost: a labelled pull request whose checks keep changing is read every 30 to 60 s, not on every poll", async () => {
  const w = await setup([MERGE])
  let queued = 1
  mergeWorld(w.world)
  w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 1, check_runs: [check("typecheck", null, "queued"), ...Array.from({ length: queued }, (_, n) => check(`other ${n}`, null, "in_progress"))] }))
  const spend = []
  for (let at = 0; at <= 10 * MIN; at += 30 * SECOND) {
    queued += 1
    spend.push((await w.poll(NOW + at)).spent)
  }
  const total = spend.reduce((sum, value) => sum + value, 0)
  assert.ok(total <= 55, `ten minutes of churning CI cost ${total} counted calls; reading every poll costs about 75`)
  assert.ok(spend.filter((value) => value === 0).length >= 6, "polls between reads cost nothing")
  assert.equal(w.world.writes.filter((write) => write.method === "PUT").length, 0)
})

test("cost: a skipped read keeps the tags, so the next read of an unchanged pull request is free, and a green head still merges on the read that sees it", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { checks: [{ ...check("typecheck", null, "queued"), id: 1, started_at: "2026-11-14T11:00:00Z" }] })
  await w.poll(NOW)
  await w.poll(NOW + 30 * SECOND)
  assert.equal(await countedSince(w, NOW + 5 * MIN), 1, "every answer is unchanged, so every read is a 304, except the 404 for a merge-checks.json the base does not have, asked again every five minutes")
  mergeWorld(w.world)
  await w.poll(NOW + 5 * MIN + 30 * SECOND)
  assert.equal(w.world.writes.filter((write) => write.method === "PUT").length, 0, "inside the interval it is not read yet")
  await w.poll(NOW + 12 * MIN)
  assert.equal(w.world.writes.filter((write) => write.method === "PUT").length, 1)
})

test("cost: a merge relay with nothing labelled stretches its interval, and goes back to it as soon as something is labelled", async () => {
  const w = await setup([{ ...MERGE, everySeconds: 30 }])
  let labelled = []
  mergeWorld(w.world)
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => labelled)
  for (let n = 0; n < 20; n++) await w.poll(NOW + n * 30 * SECOND)
  const before = reads(w)
  await w.poll(NOW + 20 * 30 * SECOND)
  assert.equal(reads(w), before, "30 s after the last poll is too soon once the relay has gone quiet")
  await w.poll(NOW + 21 * 30 * SECOND)
  await w.poll(NOW + 22 * 30 * SECOND)
  assert.equal(reads(w), before, "a minute is too soon: an idle relay waits at least two minutes")
  await w.poll(NOW + 23 * 30 * SECOND)
  assert.equal(reads(w) - before, 2, "two minutes is not")
  labelled = [{ number: 7, pull_request: {} }]
  await w.poll(NOW + 28 * 30 * SECOND)
  await w.poll(NOW + 29 * 30 * SECOND)
  assert.equal(w.state(MERGE.name).idlePolls, 0)
})

test("updateBehind: a red head that is behind main is updated once; a pending, green or current head is left alone", async () => {
  const relay = { ...MERGE, updateBehind: true }
  const redChecks = [check("typecheck", "failure"), check("npm test (ubuntu-latest, 1/2)"), check("npm test (ubuntu-latest, 2/2)")]
  const red = await setup([relay])
  mergeWorld(red.world, { checks: redChecks })
  red.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "behind" }))
  red.world.on("PUT", /\/pulls\/7\/update-branch$/u, () => ({ ok: true, status: 202, body: { message: "Updating pull request branch." } }))
  await red.poll(NOW)
  assert.deepEqual(prWrites(red.world), [{ method: "PUT", route: "/repos/o/pages/pulls/7/update-branch", body: { expected_head_sha: SHA } }])
  await red.poll(NOW + 5 * MIN)
  assert.equal(prWrites(red.world).length, 1, "the same head is not updated twice")

  for (const [why, checks, compare] of [["pending", [check("typecheck", null, "in_progress")], "behind"], ["green", GREEN, "behind"], ["current", redChecks, "ahead"]]) {
    const w = await setup([relay])
    mergeWorld(w.world, { checks })
    w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: compare }))
    w.world.on("PUT", /\/pulls\/7\/update-branch$/u, () => ({ ok: true, status: 202, body: {} }))
    await w.poll(NOW)
    assert.ok(!prWrites(w.world).some((write) => write.route.endsWith("/update-branch")), `a ${why} head is not updated`)
  }
})

// ── Account probes: a relay with no account asks each signed-in account for its repository, and a refusal is not asked again at every poll ──

/** The real client over a fake `gh` token read and a fake GitHub, so the traffic counted is the HTTP the default client really sends. */
async function probeWorld(relays = [IMMEDIATE]) {
  const w = await setup(relays)
  const tokens = { a: "fake-token-a-1", b: "fake-token-b-1" }
  const answers = { a: { status: 403 }, b: { status: 403 } }
  const http = []
  const clock = { at: NOW }
  const keyringBusy = new Set()
  const spawn = (_command, args) => {
    const who = args[args.indexOf("--user") + 1]
    return keyringBusy.has(who) ? { status: 1, stdout: "", stderr: "keyring is busy" } : { status: 0, stdout: `${tokens[who]}\n` }
  }
  const fetchImpl = async (url, init) => {
    const who = Object.keys(tokens).find((name) => init.headers.Authorization === `Bearer ${tokens[name]}`)
    http.push({ who, url: new URL(url).pathname })
    const { status, headers = {}, takes = 0, body = "" } = answers[who]
    clock.at += takes
    return { status, ok: status < 400, headers: { get: (name) => headers[name.toLowerCase()] ?? null, has: (name) => name.toLowerCase() in headers }, json: async () => ({ workflow_runs: [] }), text: async () => body }
  }
  const connect = (account, options) => connectGithub(account, { ...options, spawn, fetchImpl, pauseMs: 0, clock: () => clock.at, env: { PATH: "/bin", MS_DESK_QUOTA: "off" } })
  const poll = (at) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at, signedIn: () => ["a", "b"] })
  return { ...w, tokens, answers, http, clock, keyringBusy, poll, probes: () => http.filter((call) => call.url === "/repos/o/data").length }
}

test("probes: two refused accounts are asked once, then again only when the relay's idle pace has passed", async () => {
  const p = await probeWorld()
  const lastPolls = []
  for (const at of [0, 30, 60, 90]) {
    const polled = await p.poll(NOW + at * SECOND)
    lastPolls.push(p.state("data to pages").lastPollAt)
    assert.match(polled.errors[0].error, /none of the signed-in GitHub accounts \(a, b\) can reach o\/data and o\/pages/u)
    assert.equal(polled.errors[0].code, "relays_set_account_on_relay")
    assert.equal(p.probes(), 2, `after +${at}s`)
  }
  assert.deepEqual(lastPolls, Array(4).fill(new Date(NOW).toISOString()), "a skipped probe is not a poll")
  assert.match(relayStatusLines(readRelayConfig(p.paths.config), { "data to pages": p.state("data to pages") }, NOW + 90 * SECOND)[0], /next account check in 30s/u)
  await p.poll(NOW + 120 * SECOND)
  assert.equal(p.probes(), 4)
  assert.ok(!readFileSync(p.paths.state, "utf8").includes("fake-token"), "no token is kept in the state")
})

test("probes: a relay that opts out of backing off asks its refused accounts at its own interval", async () => {
  const p = await probeWorld([{ ...IMMEDIATE, backOffWhenIdle: false }])
  for (const at of [0, 30, 60, 90]) await p.poll(NOW + at * SECOND)
  assert.equal(p.probes(), 8)
})

test("probes: a refreshed token for one login, or a changed relay, is asked again at once, and an unchanged account is not", async () => {
  const p = await probeWorld()
  await p.poll(NOW)
  p.tokens.a = "fake-token-a-2"
  await p.poll(NOW + 30 * SECOND)
  assert.deepEqual(p.http.map((call) => call.who), ["a", "b", "a"])
  writeFileSync(p.paths.config, JSON.stringify({ relays: [{ ...IMMEDIATE, settleSeconds: 1 }] }))
  await p.poll(NOW + 60 * SECOND)
  assert.equal(p.probes(), 5)
})

test("probes: access granted remotely is found when the pace has passed, and the relay then polls normally", async () => {
  const p = await probeWorld()
  await p.poll(NOW)
  p.answers.b = { status: 200 }
  assert.equal((await p.poll(NOW + 60 * SECOND)).errors.length, 1)
  assert.equal(p.probes(), 2)
  const polled = await p.poll(NOW + 120 * SECOND)
  assert.deepEqual(polled.errors, [])
  assert.equal(p.state("data to pages").resolvedAccount, "b")
  assert.equal(p.state("data to pages").probes, undefined)
})

test("probes: a server error or a rate limit is never remembered as a refusal, and a reachable account after it is still chosen", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 500 }
  p.answers.b = { status: 200 }
  assert.deepEqual((await p.poll(NOW)).errors, [])
  assert.equal(p.state("data to pages").resolvedAccount, "b")
  const q = await probeWorld()
  q.answers.a = { status: 500 }
  const first = await q.poll(NOW)
  assert.equal(first.errors[0].code, "drains_github_server_error")
  await q.poll(NOW + 30 * SECOND)
  assert.equal(q.http.filter((call) => call.who === "a").length, 4, "a server error is asked again at the configured interval")
})

test("probes: a provider's Retry-After holds only that account's probe", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 429, headers: { "retry-after": "90" } }
  p.answers.b = { status: 404 }
  await p.poll(NOW)
  await p.poll(NOW + 30 * SECOND)
  await p.poll(NOW + 60 * SECOND)
  assert.equal(p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length, 1)
  p.answers.a = { status: 200 }
  assert.deepEqual((await p.poll(NOW + 90 * SECOND)).errors, [])
  assert.equal(p.state("data to pages").resolvedAccount, "a")
})

test("probes: a Retry-After holds exactly that long, however long the rest of the pool's window is, and counts from the answer's arrival", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 429, headers: { "retry-after": "90", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String((NOW + 3600 * SECOND) / 1000) } }
  p.answers.b = { status: 404 }
  const first = await p.poll(NOW)
  assert.ok(!/hourly API limit is used up/u.test(first.errors[0].error), "a healthy pool is not told its hourly limit is used up")
  assert.match(first.errors[0].error, /asked to wait 90s/u)
  const asked = () => p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length
  await p.poll(NOW + 89_999)
  assert.equal(asked(), 1, "no send before GitHub's not-before time")
  p.answers.a = { status: 200 }
  await p.poll(NOW + 90 * SECOND)
  assert.equal(asked(), 2, "sent at the exact deadline, not an hour later")
})

test("probes: a slow answer counts its Retry-After from when it arrived, not from when the poll began", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 429, headers: { "retry-after": "90" }, takes: 20 * SECOND }
  p.answers.b = { status: 404 }
  await p.poll(NOW)
  p.answers.a = { status: 200 }
  await p.poll(NOW + 109_999)
  assert.equal(p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length, 1)
  await p.poll(NOW + 110 * SECOND)
  assert.equal(p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length, 2)
})

test("probes: a primary quota reset with no Retry-After holds until the reset, without the cadence slack", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 429, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((NOW + 600 * SECOND) / 1000) } }
  p.answers.b = { status: 429, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((NOW + 3600 * SECOND) / 1000) } }
  await p.poll(NOW)
  p.answers.a = { status: 200 }
  await p.poll(NOW + 599_999)
  assert.equal(p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length, 1)
  await p.poll(NOW + 600 * SECOND)
  assert.equal(p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length, 2)
})

test("probes: a timeout or another failure that is not a refusal of access is never remembered as 'set account', and keeps its own error", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 408 }
  p.answers.b = { status: 422 }
  const first = await p.poll(NOW)
  assert.equal(first.errors[0].code, "drains_github_refused")
  assert.ok(!/Set "account"/u.test(first.errors[0].error))
  await p.poll(NOW + 30 * SECOND)
  assert.equal(p.probes(), 4, "asked again at the configured interval")
  p.answers.a = { status: 200 }
  assert.deepEqual((await p.poll(NOW + 60 * SECOND)).errors, [])
})

test("probes: a first account whose token read gave no answer does not hide a reachable second, and is read again next poll", async () => {
  const p = await probeWorld()
  p.keyringBusy.add("a")
  p.answers.b = { status: 200 }
  assert.deepEqual((await p.poll(NOW)).errors, [])
  assert.equal(p.state("data to pages").resolvedAccount, "b")
  assert.ok(!p.http.some((call) => call.who === "a"))
  const q = await probeWorld()
  q.keyringBusy.add("a")
  const polled = await q.poll(NOW)
  assert.equal(polled.errors[0].code, "drains_github_cli_token_unavailable")
  assert.equal(q.state("data to pages").probes?.["a o/data"], undefined)
})

test("probes: an exhausted primary quota with a Retry-After as well holds until its reset, not the shorter Retry-After", async () => {
  const p = await probeWorld()
  p.answers.a = { status: 429, headers: { "retry-after": "90", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((NOW + 3600 * SECOND) / 1000) } }
  p.answers.b = { status: 404 }
  const first = await p.poll(NOW)
  assert.match(first.errors[0].error, /hourly API limit is used up/u)
  p.answers.a = { status: 200 }
  const asked = () => p.http.filter((call) => call.who === "a" && call.url === "/repos/o/data").length
  await p.poll(NOW + 90 * SECOND)
  assert.equal(asked(), 1)
  await p.poll(NOW + 3600 * SECOND)
  assert.equal(asked(), 2)
})

for (const [status, body] of [[429, ""], [403, "You have exceeded a secondary rate limit"]]) {
  test(`probes: a healthy-pool ${status} with no Retry-After is not a used-up hourly pool and is not held until the unrelated reset`, async () => {
    const p = await probeWorld()
    const healthy = { status, body, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String((NOW + 3600 * SECOND) / 1000) } }
    p.answers.a = healthy
    p.answers.b = healthy
    const first = await p.poll(NOW)
    assert.ok(!/hourly API limit is used up|13:00:00/u.test(first.errors[0].error), first.errors[0].error)
    assert.equal(p.state("data to pages").probes?.["a o/data"], undefined, "no memo-hold for an unknown deadline")
    await p.poll(NOW + 30 * SECOND)
    assert.equal(p.probes(), 4, "asked again at the configured interval")
  })
}

for (const [label, rejection] of [["nothing", undefined], ["null", null], ["an empty object", {}], ["an object with only a code", { code: "x" }]]) {
  test(`probes: a probe that rejects with ${label} is a visible failure, never an accessible account`, async () => {
    const w = await setup([IMMEDIATE])
    const connect = async () => ({ get: async () => Promise.reject(rejection), calls: () => ({ total: 0 }), credentialEpoch: "e" })
    const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a", "b"] })
    assert.equal(polled.errors.length, 1)
    assert.ok(polled.errors[0].error.length > 0)
    assert.equal(w.state("data to pages").resolvedAccount, undefined)
    assert.ok(w.state("data to pages").lastError.length > 0)
    if (rejection?.code) assert.equal(polled.errors[0].code, "x", "a structured code is kept")
  })
}

test("probes: a structured 403 rate limit keeps its decision fields, so it is not cached as 'set account' and holds until its deadline", async () => {
  const w = await setup([IMMEDIATE])
  const calls = []
  const connect = async () => ({ get: async (url) => { calls.push(url); throw { status: 403, rateLimited: true, message: "slow down", retryAfterMs: 90_000, receivedAt: NOW } }, calls: () => ({ total: 0 }), credentialEpoch: "e" })
  const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a"] })
  assert.notEqual(polled.errors[0].code, "relays_set_account_on_relay")
  const held = Object.values(w.state("data to pages").probes)[0]
  assert.equal(held.outcome, "transient")
  assert.equal(Date.parse(held.retryAt), NOW + 90_000)
})

for (const [label, rejection] of [["nothing", undefined], ["null", null], ["an empty object", {}]]) {
  test(`probes: a connection that rejects with ${label} is a visible failure, never an account selection`, async () => {
    const w = await setup([IMMEDIATE])
    const connect = async () => Promise.reject(rejection)
    const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a"] })
    assert.equal(polled.errors.length, 1)
    assert.ok(polled.errors[0].error.length > 0)
    assert.equal(w.state("data to pages").resolvedAccount, undefined)
  })
}

for (const [label, rejection, expected] of [["a string", "plain failure", /plain failure/u], ["an object with a message", { message: "object failure" }, /object failure/u]]) {
  test(`probes: a probe that rejects with ${label} keeps that message as the visible failure`, async () => {
    const w = await setup([IMMEDIATE])
    const connect = async () => ({ get: async () => Promise.reject(rejection), calls: () => ({ total: 0 }), credentialEpoch: "e" })
    const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a"] })
    assert.match(polled.errors[0].error, expected)
  })
}

test("probes: a structured rate limit without a receipt time counts its Retry-After from the poll", async () => {
  const w = await setup([IMMEDIATE])
  const connect = async () => ({ get: async () => { throw { status: 429, rateLimited: true, message: "slow", retryAfterMs: 60_000 } }, calls: () => ({ total: 0 }), credentialEpoch: "e" })
  await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a"] })
  assert.equal(Date.parse(Object.values(w.state("data to pages").probes)[0].retryAt), NOW + 60_000)
})

test("probes: an account with no token, whether it fails at connection or at the probe, is a denial", async () => {
  const noToken = () => Object.assign(new Error("sign in"), { code: "drains_sign_in_the_github_cli" })
  for (const connect of [async () => { throw noToken() }, async () => ({ get: async () => { throw noToken() }, calls: () => ({ total: 0 }), credentialEpoch: "e" })]) {
    const w = await setup([IMMEDIATE])
    const polled = await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a"] })
    assert.equal(polled.errors[0].code, "relays_set_account_on_relay")
  }
})

test("probes: two relays reading the same repository share one probe per account", async () => {
  const w = await setup([IMMEDIATE, { ...IMMEDIATE, name: "second" }])
  const asked = []
  const connect = async () => ({ get: async (url) => { asked.push(url); throw { status: 404, message: "gone" } }, calls: () => ({ total: 0 }), credentialEpoch: "e" })
  await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW, signedIn: () => ["a"] })
  assert.equal(asked.filter((url) => url === "/repos/o/data").length, 1)
})

// ── Conditional reads: a validator belongs to the reading credential, and a 304 with nothing stored is never an empty answer ──

const RUNS = /\/actions\/workflows\/data\.yml\/runs\?/u

/**
 * The real client over a fake `gh` token read and a fake GitHub that keeps If-None-Match semantics for the watched runs, so the
 * Authorization and If-None-Match headers asserted are the ones the default client really sends. The relay writes as `writer` and reads as `reader`.
 */
async function cacheWorld({ relay = { ...IMMEDIATE, account: "writer", readAccount: "reader" } } = {}) {
  const w = await setup([relay])
  const tokens = { writer: "fake-token-w-1", reader: "fake-token-r-1", other: "fake-token-o-1" }
  const http = []
  const server = { etag: '"v1"', runs: [run(1)], defaultBranch: "main", always304: 0 }
  const spawn = (_command, args) => ({ status: 0, stdout: `${tokens[args[args.indexOf("--user") + 1]]}\n` })
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search
    const who = Object.keys(tokens).find((name) => init.headers.Authorization === `Bearer ${tokens[name]}`)
    http.push({ who, method: init.method ?? "GET", path, ifNoneMatch: init.headers["If-None-Match"] })
    const common = { headers: { get: (name) => (name.toLowerCase() === "etag" ? server.etag : null), has: () => false }, text: async () => "" }
    if (init.method === "POST") return { ...common, status: 204, ok: true, json: async () => ({}) }
    if (server.always304 > 0 && (server.always304-- > 0)) return { ...common, status: 304, ok: false, json: async () => ({}) }
    if (path.startsWith("/repos/o/pages")) {
      const etag = `"b-${JSON.stringify(server.defaultBranch)}"`
      const headers = { get: (name) => (name.toLowerCase() === "etag" ? etag : null), has: () => false }
      return init.headers["If-None-Match"] === etag ? { ...common, headers, status: 304, ok: false, json: async () => ({}) } : { ...common, headers, status: 200, ok: true, json: async () => ({ default_branch: server.defaultBranch }) }
    }
    if (init.headers["If-None-Match"] === server.etag) return { ...common, status: 304, ok: false, json: async () => ({}) }
    return { ...common, status: 200, ok: true, json: async () => ({ workflow_runs: server.runs }) }
  }
  const connect = (account, options) => connectGithub(account, { ...options, spawn, fetchImpl, pauseMs: 0, env: { PATH: "/bin", MS_DESK_QUOTA: "off" } })
  const poll = (at) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at })
  const runReads = () => http.filter((call) => RUNS.test(call.path))
  const edit = (change) => {
    const states = readRelayStates(w.paths.state)
    change(states[relay.name])
    writeFileSync(w.paths.state, JSON.stringify(states))
  }
  return { ...w, tokens, http, server, poll, runReads, edit, relay }
}

test("conditional cache: an unchanged answer is a free 304 read by the reader, a changed one is read and acted on by the writer", async () => {
  const c = await cacheWorld()
  await c.poll(NOW)
  await c.poll(NOW + MIN)
  assert.deepEqual(c.runReads().map((call) => [call.who, call.ifNoneMatch]), [["reader", undefined], ["reader", '"v1"']])
  assert.deepEqual(c.http.filter((call) => call.method === "POST"), [])
  c.server.etag = '"v2"'
  c.server.runs = [run(1), run(2)]
  await c.poll(NOW + 2 * MIN)
  assert.deepEqual(c.runReads().at(-1), { who: "reader", method: "GET", path: c.runReads().at(-1).path, ifNoneMatch: '"v1"' })
  assert.deepEqual(c.http.filter((call) => call.method === "POST").map((call) => call.who), ["writer"])
  assert.equal(c.state(c.relay.name).cache[c.runReads()[0].path.replace("https://api.github.com", "")].epoch.length, 64)
})

test("conditional cache: a changed read account, or a refreshed token of the same login, sends no validator and reuses no body", async () => {
  const c = await cacheWorld()
  await c.poll(NOW)
  writeFileSync(c.paths.config, JSON.stringify({ relays: [{ ...c.relay, readAccount: "other" }] }))
  await c.poll(NOW + MIN)
  assert.deepEqual(c.runReads().at(-1).who, "other")
  assert.equal(c.runReads().at(-1).ifNoneMatch, undefined, "the old account's validator is not sent to another account")
  await c.poll(NOW + 2 * MIN)
  assert.equal(c.runReads().at(-1).ifNoneMatch, '"v1"', "the new account then has its own")
  c.tokens.other = "fake-token-o-2"
  await c.poll(NOW + 3 * MIN)
  assert.equal(c.runReads().at(-1).ifNoneMatch, undefined, "the same login with a new credential is a new epoch")
})

test("conditional cache: the write client's credential never keys the reader's entry", async () => {
  const c = await cacheWorld()
  await c.poll(NOW)
  c.tokens.writer = "fake-token-w-2"
  await c.poll(NOW + MIN)
  assert.equal(c.runReads().at(-1).ifNoneMatch, '"v1"')
})

test("conditional cache: an entry with no stored body, no ETag or no epoch is read in full instead of failing on a 304", async () => {
  for (const [why, damage] of [["no body", (entry) => delete entry.value], ["no etag", (entry) => delete entry.etag], ["a legacy entry with no epoch", (entry) => delete entry.epoch]]) {
    const c = await cacheWorld()
    await c.poll(NOW)
    c.edit((state) => Object.values(state.cache).forEach(damage))
    const polled = await c.poll(NOW + MIN)
    assert.deepEqual(polled.errors, [], why)
    assert.equal(c.runReads().at(-1).ifNoneMatch, undefined, why)
    assert.equal(c.runReads().length, 2, why)
  }
})

test("conditional cache: a 304 to a read that sent no validator is read once more, and a second 304 is a visible failure that moves nothing", async () => {
  const recovered = await cacheWorld()
  recovered.server.always304 = 1
  const polled = await recovered.poll(NOW)
  assert.deepEqual(polled.errors, [])
  assert.deepEqual(recovered.runReads().map((call) => call.ifNoneMatch), [undefined, undefined])
  assert.equal(recovered.state(recovered.relay.name).seeded, true)

  const c = await cacheWorld()
  c.server.always304 = 99
  const failed = await c.poll(NOW)
  assert.equal(failed.errors[0].code, "relays_unexpected_304")
  assert.match(failed.errors[0].error, /304 Not Modified .*no ETag was sent/u)
  assert.equal(c.runReads().length, 2, "exactly one retry")
  assert.deepEqual(c.runReads().map((call) => call.ifNoneMatch), [undefined, undefined])
  assert.equal(c.state(c.relay.name).seeded, undefined, "the first poll's work marker is not advanced")
  assert.equal(c.state(c.relay.name).lastErrorCode, "relays_unexpected_304")
})

test("conditional cache: a stored falsey value is reused by a 304, not read again", async () => {
  for (const value of ["", null, false, 0]) {
    const c = await cacheWorld({ relay: { ...IMMEDIATE, account: "writer", readAccount: "reader" } })
    c.server.defaultBranch = value
    await c.poll(NOW)
    c.server.etag = '"v2"'
    c.server.runs = [run(1), run(2)]
    await c.poll(NOW + MIN)
    c.server.etag = '"v3"'
    c.server.runs = [run(1), run(2), run(3)]
    const polled = await c.poll(NOW + 2 * MIN)
    const branchReads = c.http.filter((call) => call.path === "/repos/o/pages")
    assert.deepEqual(polled.errors, [], String(value))
    assert.equal(branchReads.length, 2, `${String(value)}: read in full, then once more as a 304`)
    assert.ok(branchReads[1].ifNoneMatch, String(value))
    assert.equal(c.http.filter((call) => call.method === "POST").length, 2, String(value))
  }
})

test("conditional cache: a client with no epoch of its own reuses only entries that have none, and its entries carry none", async () => {
  const w = await setup([IMMEDIATE])
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [run(1)] }))
  await w.poll(NOW)
  const stored = Object.values(w.state(IMMEDIATE.name).cache)[0]
  assert.equal("epoch" in stored, false)
  await w.poll(NOW + MIN)
  assert.equal(w.world.reads.at(-1).etag, stored.etag)
  assert.equal(w.world.notModified, 1)
  const states = readRelayStates(w.paths.state)
  Object.values(states[IMMEDIATE.name].cache).forEach((entry) => (entry.epoch = "e".repeat(64)))
  writeFileSync(w.paths.state, JSON.stringify(states))
  await w.poll(NOW + 2 * MIN)
  assert.equal(w.world.reads.at(-1).etag, undefined, "an entry of an identified credential is not offered to an unidentified client")
})

test("conditional cache: a check-runs entry with no stored body is dropped and read in full on the real merge path", async () => {
  for (const [why, damage] of [["no body", (entry) => delete entry.value], ["no runs list", (entry) => (entry.value = {})], ["another credential", (entry) => (entry.epoch = "f".repeat(64))]]) {
    const c = await mergeCacheWorld()
    mergeWorld(c.world, { checks: [{ ...check("typecheck", null, "queued"), id: 1, started_at: "2026-11-14T11:00:00Z" }] })
    await c.poll(NOW)
    const states = readRelayStates(c.paths.state)
    Object.entries(states["pages merge"].cache).filter(([route]) => route.includes("/check-runs")).forEach(([, entry]) => damage(entry))
    writeFileSync(c.paths.state, JSON.stringify(states))
    const polled = await c.poll(NOW + 12 * MIN)
    assert.deepEqual(polled.errors, [], why)
    assert.equal(c.checkReads().length, 2, why)
    assert.equal(c.checkReads()[1].ifNoneMatch, undefined, why)
    assert.equal(c.checkReads()[1].who, "reader", why)
  }
})

test("conditional cache: every page of check runs and statuses is read by the reader, never by the writing account", async () => {
  const c = await mergeCacheWorld({ requiredChecks: ["shard-*"] })
  const many = Array.from({ length: 120 }, (_, index) => check(`shard-${index}`))
  const statuses = Array.from({ length: 120 }, (_, index) => ({ context: `legacy/${index}`, state: "success" }))
  mergeWorld(c.world)
  c.world.on("GET", /\/commits\/a+\/check-runs\?per_page=100$/u, () => ({ total_count: 120, check_runs: many.slice(0, 100) }))
  c.world.on("GET", /\/commits\/a+\/check-runs\?per_page=100&page=2$/u, () => ({ total_count: 120, check_runs: many.slice(100) }))
  c.world.on("GET", /\/commits\/a+\/status\?per_page=100$/u, () => ({ state: "success", total_count: 120, statuses: statuses.slice(0, 100) }))
  c.world.on("GET", /\/commits\/a+\/status\?per_page=100&page=2$/u, () => ({ state: "success", total_count: 120, statuses: statuses.slice(100) }))
  await c.poll(NOW)
  const paged = c.http.filter((call) => call.route.includes("page=2"))
  assert.equal(paged.length, 2)
  const checkCalls = c.http.filter((call) => /\/(check-runs|status)\?/u.test(call.route))
  assert.equal(checkCalls.length, 4, "both pages of both lists")
  assert.deepEqual(checkCalls.map((call) => call.who), ["reader", "reader", "reader", "reader"])
  const writes = c.http.filter((call) => call.method !== "GET")
  assert.ok(writes.some((call) => call.method === "PUT" && call.route.endsWith("/merge")))
  assert.deepEqual(writes.filter((call) => call.who !== "writer"), [])
})

test("waitReadMs: a pull request waiting only on a push is read every 5 minutes at most, one waiting on checks every minute", () => {
  const first = Date.parse("2026-11-14T12:00:00Z")
  const later = first + 60 * 60_000
  assert.equal(waitReadMs({ firstReadAt: new Date(first).toISOString(), waitingOn: ["it has merge conflicts"] }, later), 300_000)
  assert.equal(waitReadMs({ firstReadAt: new Date(first).toISOString(), waitingOn: ["it is a draft"] }, first + 60_000), 30_000)
  assert.equal(waitReadMs({ firstReadAt: new Date(first).toISOString(), waitingOn: ["typecheck: typecheck in_progress"] }, later), 60_000)
})

// ── Spend display: a read held locally under the quota floor sends nothing, so it is not a counted call ──

async function spendWorld(rate, answer) {
  const w = await setup([{ ...IMMEDIATE, account: "ari" }])
  const { mkdirSync } = await import("node:fs")
  const quotaDir = path.join(w.dir, "gh-quota")
  mkdirSync(quotaDir)
  writeFileSync(path.join(quotaDir, "personal.rate"), `${rate} ${Math.floor(Date.now() / 1000) + 3600} 5000 ${Math.floor(Date.now() / 1000)}\n`)
  const sent = []
  const fetchImpl = async (url) => {
    sent.push(new URL(url).pathname)
    return answer()
  }
  const connect = (account, options) => connectGithub(account, { ...options, spawn: () => ({ status: 0, stdout: "fake-token-1\n" }), fetchImpl, pauseMs: 0, env: { PATH: "/bin", MS_DESK_QUOTA_DIR: quotaDir } })
  const poll = (at) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at })
  return { ...w, sent, poll }
}

test("spend: a read held under the quota floor sent nothing, so the poll spent 0, the state counts 0 and the status says so", async () => {
  const w = await spendWorld(100, () => reply(200))
  const polled = await w.poll(NOW)
  assert.deepEqual(w.sent, [], "the hold is local: no request left")
  assert.equal(polled.errors[0].code, "drains_rate_limited")
  assert.equal(polled.spent, 0)
  assert.equal(w.state("data to pages").lastPoll.counted, 0)
  assert.equal(w.state("data to pages").spend.counted, 0)
  assert.doesNotMatch(relayStatusLines(readRelayConfig(w.paths.config), { "data to pages": w.state("data to pages") }, NOW).join("\n"), /spent 1 counted/u)
})

test("spend: a real HTTP 429 and a network failure each still count as one call", async () => {
  for (const answer of [() => reply(429, { "retry-after": "60" }), () => { throw new Error("socket hang up") }]) {
    const w = await spendWorld(4000, answer)
    const polled = await w.poll(NOW)
    assert.ok(w.sent.length >= 1, "the request was sent")
    assert.equal(polled.errors.length, 1)
    assert.equal(polled.spent, 1)
    assert.equal(w.state("data to pages").spend.counted, 1)
  }
})

test("spend: a 304 is free and a fired write is one counted call, as before", async () => {
  const w = await setup([IMMEDIATE])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "trunk" }))
  await w.poll(NOW)
  assert.equal((await w.poll(NOW + 30 * SECOND)).spent, 0, "an unchanged read is a free 304")
  assert.equal(w.state("data to pages").lastPoll.free, 1)
  runs = [run(2), ...runs]
  const fired = await w.poll(NOW + 60 * SECOND)
  assert.equal(w.world.writes.length, 1)
  assert.equal(fired.spent, 3, "the changed runs read, the default-branch read and the dispatch write each count")
})

test("conditional cache: status-comment lookup reads through readAccount while matching comments authored by account", async () => {
  const c = await mergeCacheWorld()
  mergeWorld(c.world, { checks: [check("typecheck", null, "queued")] })
  c.world.thread = [{ id: 88, body: "<!-- desk-relay-status:pages merge -->\nold", user: { login: "writer" } }]
  c.world.on("PATCH", /\/issues\/comments\/88$/u, () => ({ ok: true, status: 200, body: { id: 88 } }))
  const polled = await c.poll(NOW)
  assert.deepEqual(polled.errors, [])
  const gets = c.http.filter((call) => call.method === "GET")
  assert.ok(gets.some((call) => call.route.includes("/issues/7/comments")))
  assert.deepEqual(gets.filter((call) => call.who !== "reader"), [], "every GET, including status-comment lookup, uses readAccount")
  assert.deepEqual(c.http.filter((call) => call.method !== "GET").map((call) => [call.who, call.method, call.route]), [["writer", "PATCH", "/repos/o/pages/issues/comments/88"]])
})

test("runDrainsCli forwards env to default ghSignedIn and connectGithub", async () => {
  const dir = await mkTempRoot("desk-relays-cli-env-")
  const config = path.join(dir, "relays.json")
  const state = path.join(dir, "relays-state.json")
  const run = async (relays, extra = {}) => {
    writeFileSync(config, JSON.stringify({ relays }))
    const out = []
    const err = []
    const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } }
    const code = await runDrainsCli({ argv: ["relays", "poll", "--config", config, "--state", state], script: SCRIPT, io, now: () => NOW, ...extra })
    return { code, out: out.join(""), err: err.join("") }
  }
  const isolated = { XDG_STATE_HOME: path.join(dir, "xdg"), PATH: path.join(dir, "empty-bin"), HOME: dir, USERPROFILE: dir, GH_CONFIG_DIR: dir, XDG_CONFIG_HOME: dir, APPDATA: dir }
  const noAccount = await run([IMMEDIATE], { env: isolated })
  assert.equal(noAccount.code, 0, noAccount.err)
  assert.equal(JSON.parse(noAccount.out).errors[0].code, "drains_sign_in_the_github_cli")
  const named = await run([{ ...IMMEDIATE, account: "no-such-account-for-drains-test" }], { env: isolated, now: () => NOW + MIN, signedIn: () => [] })
  assert.equal(named.code, 0, named.err)
  assert.equal(JSON.parse(named.out).errors[0].code, "drains_sign_in_the_github_cli")
})
