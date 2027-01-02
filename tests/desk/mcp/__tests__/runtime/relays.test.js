// Relays: a dispatch relay fires once per new successful run, and a merge-when-green relay merges only when every required check is green.
// A fake GitHub answers by route pattern with real ETag semantics; every config, state and lock file lives under a temporary root.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { assertActionable } from "./_guard_text.js"
import { connectGithub } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { parseRelayConfig, pollRelays, readRelayConfig, readRelayStates, relayStatusLines, waitingOnChecks, whyRelay } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"
import { NOW, SECOND, MIN, SHA, MERGED_SHA, DISPATCH, IMMEDIATE, HEAD_A, HEAD_B, MERGE, run, check, GREEN, comparison, commit, github, setup, runsRoute, prWrites, comments, mergeWorld, job, mergeObservers, mergeQueueFixture, reads, mergeCacheWorld, reply } from "./_relays_helpers.js"

const cloudLine = "Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"
const credit = `Private subject\n\n${cloudLine}`
const waitComment = (body, author_association = "MEMBER") => ({ body, author_association })

test("a relay config is validated: a bad entry is named, never dropped", () => {
  const bad = (entry, message) => assert.throws(() => parseRelayConfig(JSON.stringify({ relays: [entry] }), "relays.json"), message)
  bad({ ...DISPATCH, type: "other" }, /relays\[0\]\.type is not "dispatch" or "merge-when-green"/u)
  bad({ ...DISPATCH, fire: { repo: "o/pages", workflow: "a.yml", event: "x" } }, /exactly one of "workflow"/u)
  bad({ ...DISPATCH, fire: { repo: "o/pages", workflow: "a.yml", inputs: { a: "{{run.secret}}" } } }, /names \{\{run\.secret\}\}/u)
  bad({ ...DISPATCH, watch: { ...DISPATCH.watch, conclusion: "failure" } }, /the only conclusion that fires/u)
  bad({ ...MERGE, requiredChecks: [] }, /requiredChecks is not a non-empty list/u)
  bad({ ...MERGE, method: "fast-forward" }, /method is not "squash", "merge" or "rebase"/u)
  bad({ ...MERGE, everySeconds: 3 }, /everySeconds is not a whole number of seconds, 10 or more/u)
  const mergeless = { name: "m", type: "merge-when-green", repo: "o/r", requiredChecks: ["ci"] }
  bad("x", /relays\[0\] is not an object/u)
  bad({ ...DISPATCH, name: "" }, /\.name is not a name/u)
  bad({ ...DISPATCH, account: 5 }, /\.account is not a GitHub login/u)
  bad({ ...DISPATCH, readAccount: 5 }, /\.readAccount is not a GitHub login/u)
  bad({ ...DISPATCH, watch: { repo: "o/data" } }, /\.watch needs "repo" \(owner\/name\) and "workflow"/u)
  bad({ ...DISPATCH, watch: { ...DISPATCH.watch, branch: 5 } }, /watch\.branch is not a branch name/u)
  bad({ ...DISPATCH, fire: {} }, /\.fire needs "repo"/u)
  bad({ ...DISPATCH, fire: { repo: "o/p", workflow: "a.yml", ref: 5 } }, /fire\.ref is not a branch name/u)
  bad({ ...DISPATCH, fire: { repo: "o/p", workflow: "a.yml", inputs: "x" } }, /fire\.inputs is not an object/u)
  bad({ ...DISPATCH, fire: { repo: "o/p", workflow: "a.yml", inputs: { a: 1 } } }, /fire\.inputs\.a is not text/u)
  bad({ ...DISPATCH, fire: { repo: "o/p", event: "x", inputs: { a: "b" } } }, /inputs only goes with "workflow"/u)
  bad({ ...mergeless, repo: "nope" }, /\.repo is not "owner\/name"/u)
  bad({ ...mergeless, label: 5 }, /\.label is not a label name/u)
  bad({ ...mergeless, deleteBranch: "yes" }, /deleteBranch is not true or false/u)
  bad({ ...mergeless, requireMainWorkflowGreen: 5 }, /requireMainWorkflowGreen is not a workflow file name/u)
  assert.throws(() => parseRelayConfig("null", "relays.json"), /has no "relays" array/u)
  assert.throws(() => parseRelayConfig(JSON.stringify({ relays: [DISPATCH, DISPATCH] }), "relays.json"), /reuses the name data to pages/u)
  bad({ ...DISPATCH, settleSeconds: -1 }, /\.settleSeconds is not a whole number of seconds, from 0 to 3600/u)
  bad({ ...DISPATCH, settleSeconds: 1.5 }, /\.settleSeconds is not a whole number/u)
  bad({ ...DISPATCH, settleSeconds: 3601 }, /\.settleSeconds is not a whole number/u)
  const [loose, full] = parseRelayConfig(JSON.stringify({ relays: [{ name: " x ", type: "dispatch", account: " me ", everySeconds: 45, watch: { repo: "o/a", workflow: " a.yml " }, fire: { repo: "o/b", workflow: " b.yml ", ref: " dev " } }, { ...mergeless, label: " go ", method: "rebase", deleteBranch: false, requireMainWorkflowGreen: " ci.yml " }] }), "relays.json")
  assert.deepEqual(loose, { name: "x", type: "dispatch", account: "me", everySeconds: 45, watch: { repo: "o/a", workflow: "a.yml", conclusion: "success" }, fire: { repo: "o/b", workflow: "b.yml", ref: "dev" }, settleSeconds: 60 })
  assert.equal(parseRelayConfig(JSON.stringify({ relays: [{ ...DISPATCH, settleSeconds: 0 }] }), "relays.json")[0].settleSeconds, 0)
  assert.deepEqual(full, { name: "m", type: "merge-when-green", everySeconds: 30, repo: "o/r", label: "go", method: "rebase", deleteBranch: false, requiredChecks: ["ci"], requireMainWorkflowGreen: "ci.yml" })
  assert.throws(() => parseRelayConfig("{", "relays.json"), /is not valid JSON/u)
  const [merge] = parseRelayConfig(JSON.stringify({ relays: [mergeless] }), "relays.json")
  assert.deepEqual({ label: merge.label, method: merge.method, deleteBranch: merge.deleteBranch, everySeconds: merge.everySeconds }, { label: "merge-when-green", method: "squash", deleteBranch: true, everySeconds: 30 })
})

test("a missing relays file is no relays, and an unreadable one is an error that says what to do", async () => {
  const dir = await mkTempRoot("desk-relays-")
  assert.deepEqual(readRelayConfig(path.join(dir, "none.json")), [])
  assert.throws(() => readRelayConfig(dir), /relays config: .*cannot be read \(EISDIR\)/u)
  assert.deepEqual(readRelayStates(path.join(dir, "none.json")), {})
  writeFileSync(path.join(dir, "state.json"), "[]")
  assert.deepEqual(readRelayStates(path.join(dir, "state.json")), {})
})

test("dispatch: the first poll only records the runs that already succeeded, then each new run fires once", async () => {
  const w = await setup([IMMEDIATE])
  let runs = [run(1), run(2)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "trunk" }))
  assert.deepEqual((await w.poll(NOW)).wakes, [])
  assert.deepEqual(w.world.writes, [], "runs that were already green do not fire")
  assert.deepEqual((await w.poll(NOW + 30 * SECOND)).errors, [])
  assert.deepEqual(w.world.writes, [])

  runs = [run(3), ...runs]
  await w.poll(NOW + 60 * SECOND)
  assert.equal(w.world.writes.length, 1)
  assert.deepEqual(w.world.writes[0], { method: "POST", route: "/repos/o/pages/actions/workflows/pages.yml/dispatches", body: { ref: "trunk", inputs: { cit_commit: "sha3", delivery_id: "relay-3" } } })
  await w.poll(NOW + 90 * SECOND)
  assert.equal(w.world.writes.length, 1, "the same run never fires twice")
  assert.equal(w.state("data to pages").lastFire.runId, 3)

  runs = [run(4), ...runs]
  await w.poll(NOW + 120 * SECOND)
  assert.equal(w.world.writes.length, 2)
  assert.equal(w.world.writes[1].body.inputs.cit_commit, "sha4")
})

test("dispatch: a failed run never fires, and runs that pile up between polls fire once for the newest", async () => {
  const w = await setup([{ ...IMMEDIATE, fire: { repo: "o/pages", event: "data-ready" } }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  await w.poll(NOW)
  runs = [run(2, { conclusion: "failure" }), run(3, { status: "in_progress", conclusion: null }), ...runs]
  await w.poll(NOW + MIN)
  assert.deepEqual(w.world.writes, [])
  runs = [run(6), run(5), run(4), ...runs]
  await w.poll(NOW + 2 * MIN)
  assert.equal(w.world.writes.length, 1)
  assert.deepEqual(w.world.writes[0], { method: "POST", route: "/repos/o/pages/dispatches", body: { event_type: "data-ready", client_payload: { relay: "data to pages", run_id: 6, run_url: "https://github.test/runs/6", head_sha: "sha6", head_branch: "main" } } })
  assert.match(relayStatusLines([DISPATCH], { [DISPATCH.name]: w.state(DISPATCH.name) }, NOW + 2 * MIN)[0], /last fired .* for run 6/u)
  assert.equal(w.state(DISPATCH.name).lastFire.runs, 3)
})

test("dispatch: a 304 costs nothing and changes nothing, across a restart too, and a new run after it still fires", async () => {
  const w = await setup([IMMEDIATE])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll(NOW)
  assert.equal(w.world.reads[0].etag, undefined)
  await w.poll(NOW + 30 * SECOND)
  const second = w.world.reads.at(-1)
  assert.match(second.etag, /^"[0-9a-f]{12}"$/u, "the stored tag goes out as If-None-Match")
  assert.equal(w.world.notModified, 1)
  assert.equal(w.world.writes.length, 0)
  runs = [run(2), ...runs]
  await w.poll(NOW + 60 * SECOND)
  assert.equal(w.world.notModified, 1, "a changed list is a full answer")
  assert.equal(w.world.writes.length, 1)
  assert.equal(Object.values(w.state(DISPATCH.name).cache).find((entry) => Array.isArray(entry.value)).value.length, 2, "the answer's meaning is kept next to its tag")
})

test("a relay failure that carries a stable code keeps it beside its text until the next good poll", async () => {
  const w = await setup([IMMEDIATE])
  w.world.on("GET", runsRoute, () => { throw Object.assign(new Error("no token"), { code: "relay_no_token" }) })
  const failed = await w.poll(NOW)
  assert.deepEqual(failed.errors, [{ relay: DISPATCH.name, error: "no token", code: "relay_no_token" }])
  w.world.on("GET", runsRoute, () => { throw new Error("plain") })
  assert.equal("code" in (await w.poll(NOW + 10 * MIN)).errors[0], false)
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [] }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  assert.deepEqual((await w.poll(NOW + 20 * MIN)).errors, [])
  assert.equal(w.state(DISPATCH.name).lastErrorCode, undefined)
})

test("dispatch: the handled runs survive a restart, so nothing fires again, and a refused fire is kept for a retry", async () => {
  const w = await setup([IMMEDIATE])
  const runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll(NOW)
  runs.unshift(run(2))
  let refuse = true
  w.world.on("POST", /dispatches$/u, () => (refuse ? { ok: false, status: 422, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } } : { ok: true, status: 204, body: {} }))
  const failed = await w.poll(NOW + MIN)
  assert.match(failed.errors[0].error, /HTTP 422 \(Workflow does not have 'workflow_dispatch' trigger\)/u)
  assert.equal(w.state(DISPATCH.name).lastFire, undefined)
  await w.poll(NOW + 2 * MIN)
  assert.equal(w.world.writes.length, 1, "a refused fire waits five minutes before it tries again")
  assert.match(w.state(DISPATCH.name).waitingOn, /^a fire GitHub refused, to be tried again after 2026-11-14T12:06:00\.000Z$/u)
  refuse = false
  await w.poll(NOW + 7 * MIN)
  assert.equal(w.world.writes.length, 2)
  assert.deepEqual((await w.poll(NOW + 8 * MIN)).errors, [])
  assert.equal(w.world.writes.length, 2)
  const again = await setup([IMMEDIATE])
  writeFileSync(again.paths.state, readFileSync(w.paths.state))
  again.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  await again.poll(NOW + 9 * MIN)
  assert.equal(again.world.writes.length, 0, "a fresh process with the saved state does not fire the handled run")
})

test("dispatch: two polls that overlap fire a head once", async () => {
  // A lease keeps one host's polls apart (relay_lease.test.js); this keeps what still holds if two ever meet, so its lease never refuses.
  const overlapping = (file, { until }) => ({ until: new Date(until).toISOString(), holds: () => true, release: () => {} })
  const w = await setup([IMMEDIATE])
  let runs = []
  let during = null
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll()
  runs = [{ id: 2, status: "completed", conclusion: "success", head_sha: "b".repeat(40), head_branch: "main", html_url: "https://github.test/runs/2", run_number: 2 }]
  const { paths, drainFiles } = w
  const connect = async (...args) => {
    const api = await w.world.connect(...args)
    return { ...api, get: async (...call) => { const answer = await api.get(...call); await during?.(); return answer } }
  }
  during = async () => { during = null; await pollRelays({ paths, drainFiles, connect: w.world.connect, now: NOW + 60_000, lease: overlapping }) }
  await pollRelays({ paths, drainFiles, connect, now: NOW + 60_000, lease: overlapping })
  assert.equal(w.world.writes.length, 1)
  await w.poll(NOW + 120_000)
  assert.equal(w.world.writes.length, 1)
})

test("dispatch: the same head succeeding five times fires once, for that head, and later successes on it never fire", async () => {
  const w = await setup([DISPATCH])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll(NOW)
  for (const id of [2, 3, 4, 5, 6]) {
    runs = [run(id, { head_sha: HEAD_A }), ...runs]
    await w.poll(NOW + (id - 1) * 30 * SECOND)
  }
  assert.equal(w.world.writes.length, 1, "the head fires once, after its settle, and not on each success")
  assert.equal(w.world.writes[0].body.inputs.cit_commit, HEAD_A)
  const state = w.state(DISPATCH.name)
  assert.deepEqual({ runId: state.lastFire.runId, headSha: state.lastFire.headSha, runs: state.lastFire.runs }, { runId: 4, headSha: HEAD_A, runs: 3 }, "it names the newest run on the head, and counts the successes it covers")
  const [relay] = readRelayConfig(w.paths.config)
  const [line] = relayStatusLines([relay], { [relay.name]: state }, NOW + 150 * SECOND)
  assert.match(line, /last fired 1m ago for run 4 on head 1111111 -> o\/pages pages\.yml, settle 60s, waiting on/u)
  assert.equal(whyRelay([relay], { [relay.name]: state }, relay.name).lastFiredHead, HEAD_A)
})

test("dispatch: a late success on a head that already fired, or was replaced by a newer head, never fires after the newer head", async () => {
  const w = await setup([{ ...DISPATCH, everySeconds: 10 }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll(NOW)
  const at = async (seconds, add) => {
    if (add) runs = [add, ...runs]
    await w.poll(NOW + seconds * SECOND)
  }
  await at(10, run(2, { head_sha: HEAD_A }))
  await at(20, run(3, { head_sha: HEAD_B }))
  await at(90)
  assert.deepEqual(w.world.writes.map((write) => write.body.inputs.cit_commit), [HEAD_B], "head A was replaced inside the settle")
  await at(100, run(4, { head_sha: HEAD_A }))
  await at(200, run(5, { head_sha: HEAD_B }))
  await at(400)
  assert.equal(w.world.writes.length, 1, "a later run on the replaced head, or on the fired head, fires nothing")
  await at(410, run(6, { head_sha: "3".repeat(40) }))
  await at(500)
  await at(510, run(7, { head_sha: HEAD_B }))
  await at(600)
  assert.deepEqual(w.world.writes.map((write) => write.body.inputs.cit_commit), [HEAD_B, "3".repeat(40)], "a fired head stays fired after a newer head fired")
})

test("dispatch: two heads 20 seconds apart fire once, for the newer, once the newer one has settled", async () => {
  const w = await setup([{ ...DISPATCH, everySeconds: 10 }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll(NOW)
  for (let at = 10; at <= 90; at += 10) {
    if (at === 10) runs = [run(2, { head_sha: HEAD_A }), ...runs]
    if (at === 30) runs = [run(3, { head_sha: HEAD_B }), ...runs]
    await w.poll(NOW + at * SECOND)
    assert.equal(w.world.writes.length, at === 90 ? 1 : 0, `at ${at}s`)
    if (at === 70) {
      const [relay] = readRelayConfig(w.paths.config)
      const states = { [relay.name]: w.state(relay.name) }
      assert.match(relayStatusLines([relay], states, NOW + at * SECOND)[0], /head 2222222 \(run 3\) pending, settle 60s, waiting on 60s with no newer/u)
      assert.deepEqual([whyRelay([relay], states, relay.name).pending.run.id, whyRelay([relay], states, relay.name).lastFiredHead], [3, null])
    }
  }
  assert.deepEqual(w.world.writes[0].body.inputs, { cit_commit: HEAD_B, delivery_id: "relay-3" }, "the older head never fires")
  assert.equal(w.state(DISPATCH.name).lastFire.runs, 2)
  assert.equal(w.state(DISPATCH.name).pending, undefined)
})

test("dispatch: an older run that is listed late does not displace the newer head that is pending", async () => {
  const w = await setup([{ ...DISPATCH, everySeconds: 10 }])
  let runs = [run(1)]
  w.world.on("GET", runsRoute, () => ({ workflow_runs: runs }))
  w.world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  await w.poll(NOW)
  runs = [run(3, { head_sha: HEAD_B }), ...runs]
  await w.poll(NOW + 30 * SECOND)
  runs = [run(2, { head_sha: HEAD_A }), ...runs]
  await w.poll(NOW + 40 * SECOND)
  await w.poll(NOW + 60 * SECOND)
  assert.equal(w.world.writes.length, 0, "the newer head keeps its own quiet period")
  await w.poll(NOW + 90 * SECOND)
  assert.deepEqual(w.world.writes.map((write) => write.body.inputs), [{ cit_commit: HEAD_B, delivery_id: "relay-3" }])
})

test("dispatch: a restart neither refires a fired head nor loses a fire that is still settling", async () => {
  const mocks = (world, current) => {
    world.on("GET", runsRoute, () => ({ workflow_runs: current() }))
    world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  }
  const w = await setup([DISPATCH])
  let runs = [run(1)]
  mocks(w.world, () => runs)
  await w.poll(NOW)
  runs = [run(2, { head_sha: HEAD_A }), ...runs]
  await w.poll(NOW + 30 * SECOND)
  const restarted = await setup([DISPATCH])
  writeFileSync(restarted.paths.state, readFileSync(w.paths.state))
  mocks(restarted.world, () => runs)
  await restarted.poll(NOW + 60 * SECOND)
  assert.equal(restarted.world.writes.length, 0, "the pending fire is still settling after the restart")
  await restarted.poll(NOW + 90 * SECOND)
  assert.equal(restarted.world.writes.length, 1, "and it fires once the settle has passed")
  const again = await setup([DISPATCH])
  writeFileSync(again.paths.state, readFileSync(restarted.paths.state))
  mocks(again.world, () => runs)
  await again.poll(NOW + 3 * MIN)
  await again.poll(NOW + 4 * MIN)
  assert.equal(again.world.writes.length, 0, "a fired head does not fire again after a restart")
  assert.equal(again.state(DISPATCH.name).lastFire.headSha, HEAD_A)
})

test("a relay polls about every 30 seconds, never twice as often, and pauses when the quota is nearly spent", async () => {
  const w = await setup([DISPATCH], { drains: [{ repo: "o/data", session: "s", account: "acct" }, { repo: "o/other", session: "s", account: "acct" }] })
  w.world.on("GET", runsRoute, () => ({ workflow_runs: [run(1)] }))
  await w.poll(NOW)
  await w.poll(NOW + 10 * SECOND)
  assert.equal(w.world.reads.length, 1)
  await w.poll(NOW + 26 * SECOND)
  assert.equal(w.world.reads.length, 2, "a runner that jitters a few seconds early still polls")
  await w.poll(NOW + 56 * SECOND)
  assert.equal(w.world.reads.length, 3)
  w.world.quota = { remaining: 20, limit: 5000, reset: NOW / 1000 + 3600, at: new Date(NOW + 56 * SECOND).toISOString() }
  await w.poll(NOW + 90 * SECOND)
  const held = await w.poll(NOW + 2 * MIN)
  assert.equal(w.world.reads.length, 4, "the quota reading from the last poll holds the next one")
  assert.match(held.status.join("\n"), /held: 20\/5000 calls left, paused until/u)
  w.world.quota = null
  writeFileSync(w.drainFiles.state, JSON.stringify({ "o/data": { quota: { remaining: 4000, limit: 5000, reset: NOW / 1000 + 3600, at: new Date(NOW + 3 * MIN).toISOString() } } }))
  await w.poll(NOW + 3 * MIN)
  assert.equal(w.world.reads.length, 5, "a fresher reading from the issue drains of the same account lifts the hold")
  writeFileSync(w.drainFiles.state, JSON.stringify({ "o/data": { quota: { remaining: 10, limit: 5000, reset: NOW / 1000 + 3600, at: new Date(NOW + 4 * MIN).toISOString() } } }))
  await w.poll(NOW + 4 * MIN)
  assert.equal(w.world.reads.length, 5, "and a low one from them holds this relay")
})

test("an account comes from the relay, else from the drains config of its repository", async () => {
  const seen = []
  const w = await setup([DISPATCH, { ...MERGE, name: "own", account: "mine" }], { drains: [{ repo: "o/data", session: "s", account: "work" }] })
  w.world.on("GET", /.*/u, () => ({ workflow_runs: [], check_runs: [], total_count: 0 }))
  const connect = async (account, options) => { seen.push([account, options.login]); return w.world.connect() }
  await pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: NOW })
  assert.deepEqual(seen.sort(), [["mine", "mine"], ["work", "work"]])
})

test("waitingOnChecks names every required check that is missing, pending or not green", () => {
  assert.deepEqual(waitingOnChecks(["typecheck", "npm test (ubuntu-latest, *)"], GREEN), [])
  assert.deepEqual(waitingOnChecks(["typecheck"], [check("typecheck", null, "in_progress")]), ["typecheck: typecheck in_progress"])
  assert.deepEqual(waitingOnChecks(["typecheck"], [check("typecheck", "skipped")]), ["typecheck: typecheck skipped"])
  assert.deepEqual(waitingOnChecks(["visual proof"], GREEN), ["visual proof: not started"])
  assert.deepEqual(waitingOnChecks(["npm test (ubuntu-latest, *)"], [check("npm test (ubuntu-latest, 1/2)"), check("npm test (ubuntu-latest, 2/2)", "failure")]), ["npm test (ubuntu-latest, *): 1 of 2 not green (npm test (ubuntu-latest, 2/2) failure)"])
  assert.deepEqual(waitingOnChecks(["a.b"], [check("axb")]), ["a.b: not started"], "only * is a wildcard")
})

test("waitingOnChecks: a check that is not required blocks while it failed or runs, and a skipped one that nothing requires does not", () => {
  const verdict = (runs, statuses) => waitingOnChecks(["typecheck"], [check("typecheck"), ...runs], false, statuses)
  assert.deepEqual(verdict([check("weekly-page", "failure")]), ["1 other check on the head not green (weekly-page failure)"])
  assert.deepEqual(verdict([check("weekly-page", null, "in_progress")]), ["1 other check on the head not green (weekly-page in_progress)"])
  assert.deepEqual(verdict([check("weekly-page", null, "queued"), check("docs", "cancelled")]), ["1 other check on the head not green (weekly-page queued)"])
  assert.deepEqual(verdict([check("docs", "cancelled")]), [], "a cancelled check that is not required does not hold")
  for (const conclusion of ["timed_out", "action_required", "stale", "startup_failure"]) assert.equal(verdict([check("weekly-page", conclusion)]).length, 1, conclusion)
  assert.deepEqual(verdict([check("weekly-page", "skipped"), check("docs", "neutral"), check("lint")]), [])
  assert.deepEqual(waitingOnChecks(["typecheck"], [check("typecheck"), check("weekly-page", "skipped")], true), [])
})

test("waitingOnChecks: a failed attempt superseded by a green rerun of a check that is not required does not block, and a newer failed one does", () => {
  const attempt = (id, conclusion, startedAt) => ({ id, name: "weekly-page", status: "completed", conclusion, started_at: startedAt })
  const rest = [check("typecheck")]
  assert.deepEqual(waitingOnChecks(["typecheck"], [attempt(1, "failure", "2026-11-14T20:42:38Z"), attempt(2, "success", "2026-11-14T20:47:21Z"), ...rest]), [])
  assert.deepEqual(waitingOnChecks(["typecheck"], [attempt(1, "success", "2026-11-14T20:42:38Z"), attempt(2, "failure", "2026-11-14T20:47:21Z"), ...rest]), ["1 other check on the head not green (weekly-page failure)"])
})

test("waitingOnChecks: every commit status on the head must be success, a pending one counts as running, and a required name can be a status context", () => {
  const verdict = (statuses, required = ["typecheck"]) => waitingOnChecks(required, [check("typecheck")], false, statuses)
  assert.deepEqual(verdict([{ context: "ci/legacy", state: "success" }]), [])
  assert.deepEqual(verdict([{ context: "ci/legacy", state: "failure" }]), ["1 other check on the head not green (ci/legacy failure)"])
  assert.deepEqual(verdict([{ context: "ci/legacy", state: "error" }]), ["1 other check on the head not green (ci/legacy failure)"])
  assert.deepEqual(verdict([{ context: "ci/legacy", state: "pending" }]), ["1 other check on the head not green (ci/legacy in_progress)"])
  assert.deepEqual(verdict([{ context: "ci/legacy", state: "success" }], ["typecheck", "ci/*"]), [])
  assert.deepEqual(verdict([{ context: "ci/legacy", state: "pending" }], ["typecheck", "ci/*"]), ["ci/*: ci/legacy in_progress"])
  assert.deepEqual(waitingOnChecks(["typecheck"], [check("ci/legacy", "failure"), check("typecheck")], false, [{ context: "ci/legacy", state: "success" }]), ["1 other check on the head not green (ci/legacy failure)"], "a status does not hide a failed check run of the same name")
})

test("waitingOnChecks judges the newest attempt of a check, and a plain list with no attempt times takes its later entry", () => {
  assert.deepEqual(waitingOnChecks(["x"], [check("x", "failure"), check("x")]), [])
  assert.deepEqual(waitingOnChecks(["x"], [check("x"), check("x", "failure")]), ["x: x failure"])
})

test("waitingOnChecks with skippedPasses: skipped and neutral pass, while every other conclusion, a pending check and a missing one still hold", () => {
  const verdict = (runs) => waitingOnChecks(["typecheck", "shard-*"], runs, true)
  assert.deepEqual(verdict([check("typecheck", "skipped"), check("shard-1", "neutral"), check("shard-2")]), [])
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"]) {
    assert.deepEqual(verdict([check("typecheck", conclusion), check("shard-1")]), [`typecheck: typecheck ${conclusion}`])
  }
  assert.deepEqual(verdict([check("typecheck", null, "in_progress"), check("shard-1")]), ["typecheck: typecheck in_progress"])
  assert.deepEqual(verdict([check("shard-1")]), ["typecheck: not started"])
  assert.deepEqual(verdict([check("typecheck", "skipped"), check("shard-1", "skipped"), check("shard-2", "failure")]), ["shard-*: 1 of 2 not green (shard-2 failure)"])
})

test("waitingOnChecks: a matrix job skipped under its unexpanded template name satisfies the pattern that starts like it, as a skipped check", () => {
  const TEMPLATE = "npm test (${{ matrix.os }}, ${{ matrix.shard }}/${{ strategy.job-total }})"
  const required = ["npm test (ubuntu-latest, *)"]
  assert.deepEqual(waitingOnChecks(required, [check(TEMPLATE, "skipped")], true), [])
  assert.deepEqual(waitingOnChecks(required, [check(TEMPLATE, "skipped")]), [`npm test (ubuntu-latest, *): ${TEMPLATE} skipped`], "without skippedPasses a skipped check still holds")
  assert.deepEqual(waitingOnChecks(required, [check(TEMPLATE, "failure")], true), ["npm test (ubuntu-latest, *): not started", `1 other check on the head not green (${TEMPLATE} failure)`], "only a skipped template matches, so a failed one still holds")
  assert.deepEqual(waitingOnChecks(required, [check(TEMPLATE, "success")], true), ["npm test (ubuntu-latest, *): not started"], "only a skipped template matches")
  assert.deepEqual(waitingOnChecks(["lint (*)"], [check(TEMPLATE, "skipped")], true), ["lint (*): not started"], "a different prefix does not match")
})

test("waitingOnChecks: a skipped template next to the expanded matrix jobs is ignored, whatever skippedPasses says", () => {
  const TEMPLATE = "npm test (${{ matrix.os }}, ${{ matrix.shard }}/${{ strategy.job-total }})"
  const required = ["npm test (ubuntu-latest, *)"]
  const ran = [check(TEMPLATE, "skipped"), check("npm test (ubuntu-latest, 1/2)"), check("npm test (ubuntu-latest, 2/2)")]
  assert.deepEqual(waitingOnChecks(required, ran), [])
  assert.deepEqual(waitingOnChecks(required, ran, true), [])
  assert.deepEqual(waitingOnChecks(required, [check(TEMPLATE, "skipped"), check("npm test (ubuntu-latest, 1/2)", "failure"), check("npm test (ubuntu-latest, 2/2)")]), ["npm test (ubuntu-latest, *): 1 of 2 not green (npm test (ubuntu-latest, 1/2) failure)"])
})

test("waitingOnChecks: a matrix job cancelled before it expanded is ignored when its shards ran, and a real failure or a lone cancelled template still holds", () => {
  const TEMPLATE = "site (${{ matrix.shard }})"
  const shards = [check("site (1/2)"), check("site (2/2)")]
  assert.deepEqual(waitingOnChecks([], [check(TEMPLATE, "cancelled"), ...shards]), [])
  assert.deepEqual(waitingOnChecks(["site (*"], [check(TEMPLATE, "cancelled"), ...shards]), [])
  assert.deepEqual(waitingOnChecks([], [check(TEMPLATE, "cancelled"), check("site (1/2)", "failure"), check("site (2/2)")]), ["1 other check on the head not green (site (1/2) failure)"])
  assert.deepEqual(waitingOnChecks([], [check(TEMPLATE, "cancelled")]), [])
  assert.deepEqual(waitingOnChecks([], [check(TEMPLATE, "failure"), ...shards]), [`1 other check on the head not green (${TEMPLATE} failure)`])
  assert.deepEqual(waitingOnChecks([], [check("lint (${{ matrix.x }})", "cancelled"), ...shards]), [], "a cancelled check that is not required does not hold")
})

test("merge-when-green: main's cancelled runs are skipped and the latest completed run that was not cancelled is judged", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { main: [{ id: 11, conclusion: "cancelled" }, { id: 10, conclusion: "cancelled" }, { id: 9, conclusion: "success" }] })
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(prWrites(w.world).map((write) => write.method), ["PUT"])
  const red = await setup([MERGE])
  mergeWorld(red.world, { main: [{ id: 11, conclusion: "cancelled" }, { id: 9, conclusion: "failure" }] })
  await red.poll()
  assert.deepEqual(prWrites(red.world), [])
  assert.deepEqual(red.state("pages merge").prs["7"].waitingOn, ["main's latest completed ci.yml run 9 (https://github.test/runs/9) is failure"])
})

test("skippedPasses is true or false on a merge relay, and anything else is named", () => {
  const merge = (extra) => parseRelayConfig(JSON.stringify({ relays: [{ ...MERGE, ...extra }] }), "relays.json")[0]
  assert.equal(merge({ skippedPasses: true }).skippedPasses, true)
  assert.throws(() => merge({ skippedPasses: "yes" }), /relays\[0\]\.skippedPasses is not true or false/u)
  assert.throws(() => merge({ updateBehind: "yes" }), /relays\[0\]\.updateBehind is not true or false/u)
})

test("merge-when-green: with skippedPasses a skipped or neutral check merges, and a cancelled one still holds the pull request", async () => {
  const passing = await setup([{ ...MERGE, skippedPasses: true }])
  mergeWorld(passing.world, { checks: [check("typecheck", "skipped"), check("npm test (ubuntu-latest, 1/2)", "neutral"), check("npm test (ubuntu-latest, 2/2)")] })
  assert.deepEqual((await passing.poll()).errors, [])
  assert.deepEqual(prWrites(passing.world).map((write) => write.method), ["PUT"])

  const held = await setup([{ ...MERGE, skippedPasses: true }])
  mergeWorld(held.world, { checks: [check("typecheck", "skipped"), check("npm test (ubuntu-latest, 1/2)", "cancelled"), check("npm test (ubuntu-latest, 2/2)")] })
  await held.poll()
  assert.deepEqual(prWrites(held.world), [])
  assert.match(comments(held.world)[0].body.body, /npm test \(ubuntu-latest, \*\): 1 of 2 not green \(npm test \(ubuntu-latest, 1\/2\) cancelled\)/u)
})

test("merge-when-green: with every check green and main green it squash-merges at the checked head, deletes the branch and comments once", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  const polled = await w.poll()
  assert.deepEqual(polled.errors, [])
  assert.deepEqual(prWrites(w.world), [{ method: "PUT", route: "/repos/o/pages/pulls/7/merge", body: { merge_method: "squash", sha: SHA, commit_title: "Fix pages (#7)", commit_message: "Why.\n\nCo-authored-by: Ana <ana@example.com>" } }])
  assert.deepEqual(w.world.writes.filter((write) => write.method === "DELETE").map((write) => write.route), ["/repos/o/pages/git/refs/heads/feature/x"])
  assert.equal(comments(w.world).length, 1)
  assert.equal(comments(w.world)[0].method, "POST")
  assert.match(comments(w.world)[0].body.body, /^<!-- desk-relay-status:pages merge -->\n\*\*merge-when-green\*\* merged this \(squash, head `aaaaaaa`, now `bbbbbbb`\)\. Every check and status on the head was green and main's latest completed ci\.yml run 9 \(https:\/\/github\.test\/runs\/9\) was green; the branch is deleted\./u)
  assert.equal(w.state("pages merge").lastMerge.number, 7)
  assert.match(relayStatusLines([MERGE], { "pages merge": w.state("pages merge") }, NOW)[0], /last merged #7/u)
  assert.equal(JSON.stringify(w.world.writes).match(/admin|bypass|auto_merge/iu), null, "no bypass of any kind is ever sent")
})

test("merge-when-green: prose about removing a Copilot trailer does not block a squash", async () => {
  const { world, poll } = await setup([MERGE])
  mergeWorld(world)
  world.on("GET", comparison, () => ({ total_commits: 1, commits: [commit(SHA, "Remove Co-authored-by: Copilot\n\nCo-authored-by: Ana <ana@example.test>")] }))
  assert.deepEqual((await poll()).errors, [])
  assert.deepEqual(prWrites(world).map(write => write.body.merge_method), ["squash"])
})

test("merge-when-green: a comment that can't be read holds the merge", async () => {
  const { world, poll } = await setup([MERGE])
  mergeWorld(world)
  world.thread = [waitComment(null)]
  assert.deepEqual((await poll()).errors, [])
  assert.deepEqual(world.writes.map(write => write.method), ["POST"])
  assert.match(comments(world)[0].body.body, /every comment/u)
})

test("merge-when-green: a wait holds the merge in either word, and a remark about waiting neither holds nor ends one", async () => {
  const time = "\n\nLook again by: 2027-01-03T10:00Z\nMore."
  const toolEnd = (came, id) => `No longer waiting: ${came}\n\nThat ends [this wait](https://github.com/acme/tools/pull/7#issuecomment-${id}).\n\n<!-- ouro-hold-ended: ${id} -->`
  const ended = (words, id) => `${words}\n\n<!-- ouro-hold-ended: ${id} -->`
  for (const [thread, merges] of [
    [["Waiting on #12 to merge"], false],
    [[`Waiting for #12 to merge, because this needs its change${time}`], false],
    [[`**Waiting for** a person: a reader${time}`.replaceAll("\n", "\r\n")], false],
    [[`Waiting for #12${time}`, ended("No longer waiting for #12", 1)], true],
    [[`Waiting for #12${time}`, ended("No longer waiting: it merged", 1)], true],
    [[`Waiting for #12${time}`, "No longer waiting on #12"], true],
    [["Waiting on #12", ended("No longer waiting for #12", 1)], true],
    [["Waiting on #12's security review", "No longer waiting for CI"], false],
    [["Waiting on #12", `Waiting for #13${time}`, ended("No longer waiting for #12", 1)], false],
    [["Waiting on #12", `Waiting for #13${time}`, ended("No longer waiting for #12", 1), ended("No longer waiting for #13", 2)], true],
    [[`Waiting for #12${time}`, { ...waitComment(ended("No longer waiting for #12", 1)), author_association: "NONE" }], false],
    [[waitComment(`Waiting for #12${time}`, "NONE")], true],
    [[`Waiting for #12${time}\n\n<!-- ouro-claim: worker -->`], true],
    [["Waiting for CI"], true],
    // The shape of three real ones: the time is on line 5, on line 4 and already past, and on line 3.
    [["Waiting for [the replacement](https://github.com/acme/tools/issues/3#issuecomment-1), not a merge of this one.\n\nThe runtime change passed.\n\nLook again by: 2027-01-02T00:00Z\nThe drain checks it."], false],
    [["Waiting for `worker-3` to integrate the correction.\n\n#12 landed.\nLook again by: 2020-01-01T19:00Z\nWho looks: the drain"], false],
    [["Waiting for [group 18](https://github.com/acme/tools/pull/12) to land.\n\nLook again by: 2027-01-02T00:00Z\n\n<!-- ouro-drain-status: a-drain -->"], false],
    [["Waiting for CI\n\n```\nLook again by: 2027-01-03T10:00Z\n```"], true],
    [["Waiting for CI\n\nLook again by: tomorrow"], true],
    [[`_Waiting for_ #12${time}`], false],
    [[`Waiting for #12\n\n\`\`\`npm test\`\`\` fails${time}`], false],
    [[`Waiting for #12\n\n- \`\`\`\n  x\n  \`\`\`${time}`], false],
    [[`Waiting for #12\n\n1. \`\`\`\n   npm test\n   \`\`\`${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [["Waiting on #12", "Waiting on #13", ended("No longer waiting for #13, unlike:\n\n```\n<!-- ouro-hold-ended: 1 -->\n```", 2)], false],
    [["Waiting on #12", "Waiting on #13", ended("No longer waiting for #13, unlike:\n\n```\n<!-- ouro-hold-ended: 1 -->\n```", 2), ended("No longer waiting for #12", 1)], true],
    ...["No longer waiting on #13: it merged", "No longer waiting: #13 merged", "No longer waiting for #13"].flatMap(words => [
      [["Waiting on #12", "Waiting on #13", ended(`${words}\n\n\`\`\`\n<!-- ouro-hold-ended: 1 -->\n\`\`\``, 2)], false],
      [["Waiting on #12", "Waiting on #13", ended(`${words}\n\n\`\`\`\n<!-- ouro-hold-ended: 1 -->\n\`\`\``, 2), ended("No longer waiting: done", 1)], true],
      [["Waiting on #12", "Waiting on #13", ended(`${words}\n\nNot \`<!-- ouro-hold-ended: 1 -->\` but this:`, 2), ended("No longer waiting: done", 1)], true],
      [["Waiting on #12", "Waiting on #13", ended(words, 2)], false],
      [["Waiting on #12", "Waiting on #13", ended(words, 2), ended("No longer waiting: done", 1)], true],
    ]),
    // What `gh ouro-pr merge --done-waiting` writes, with a code block in what came of it: in a new comment, and in the waiting one.
    ...["```\n12 passed\n```", "passed:\n- ```\n  ok"].flatMap(came => [
      [["Waiting on #12", "Waiting on #13", toolEnd(came, 2), ended("No longer waiting: done", 1)], true],
      [["Waiting on #12", "Waiting on #13", toolEnd(came, 2)], false],
      [["Waiting on #12", `No longer waiting: ${came}\n\n<!-- ouro-hold-ended: 2 -->\n\nThis wait ended at 22:00. It was:\n\n> Waiting on #13`], false],
    ]),
    // Nobody can tell what is code in these, so the hold stands.
    [["Waiting on #12", "No longer waiting on #12", "Waiting on #13", "No longer waiting: #12 merged\n- ```\n  ok\n\n<!-- ouro-hold-ended: 1 -->"], false],
    [["Waiting on #12", "No longer waiting on #12", "Waiting on #13", "No longer waiting: #12 merged\n\n```\n<!-- ouro-hold-ended: 1 -->\n```"], false],
    [["Waiting on #12", "No longer waiting on #12", "No longer waiting: #12 merged. <!-- ouro-hold-ended: 1 -->", "Waiting on #13", "No longer waiting on #12, confirmed"], false],
    [["Waiting on #12", "Waiting on #13", "No longer waiting: done\n\n```\n<testsuite/>\n```\n\n<!-- ouro-hold-ended: 1 -->", ended("No longer waiting: done", 2)], true],
    [["Waiting on #12", "No longer waiting on #13, unlike:\r```\n<!-- ouro-hold-ended: 1 -->\n```\nx\n```"], false],
    [["Waiting on #12", "No longer waiting only on CI"], false],
    ...["- ", "> ", "    ", "See "].map(lead => [["Waiting on #12", "No longer waiting on #12", "Waiting on #13", `No longer waiting: #12 merged\n\n${lead}<!-- ouro-hold-ended: 1 -->`], false]),
    [["Waiting on #12", "Waiting on #13", "No longer waiting: done\n\n   <!-- ouro-hold-ended: 1 -->", ended("No longer waiting: done", 2)], true],
    [[`Waiting for #12${time}\n\n  <!-- ouro-claim: x -->`], true],
    [["Waiting on #12", "Waiting on #13", "No longer waiting for CI, unlike:\n\n```\nx\n```\u00a0\n<!-- ouro-hold-ended: 1 -->\n```", ended("No longer waiting: done", 2)], false],
    [[`Waiting for #12\n\n \`\`\`\nx\n\`\`\`${time}\n\n\`\`\`\ny\n\`\`\``], false],
    [["Waiting on #12", "No longer waiting for CI\n\n<div>\n```\n</div>\n\n```\n<!-- ouro-hold-ended: 1 -->\n```"], false],
    [[`Waiting for #12\n\n<div>\n\`\`\`\n</div>${time}\n\n\`\`\`\ny\n\`\`\``], false],
    [["Waiting on #12", "No longer waiting for CI, unlike:\n\n```\nThat ends [this wait](https://github.com/acme/tools/pull/7#issuecomment-1).\n\n<!-- ouro-hold-ended: 1 -->"], false],
    [["Waiting on #12", "No longer waiting for CI, unlike\u2028<!-- ouro-hold-ended: 1 -->"], false],
    [["Waiting on #12", "No longer waiting for CI, unlike:\n\n> ```\n> log\n\n```\n<!-- ouro-hold-ended: 1 -->\n```"], false],
    [[`Waiting for #12${time}\n\n> \`\`\`\n> log\n\n\`\`\`\n<!-- ouro-claim: x -->\n\`\`\``], false],
    [[`Waiting for #12\n\n\`\`\`\n> \`\`\`\n\`\`\`${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [[`Waiting for #12\n\n\`\`\`\n    \`\`\`\n\`\`\`${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [[`Waiting for #12\n\n<!--\n\`\`\`\n-->${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [["Waiting on #12", "No longer waiting for CI, unlike:\n\n    <!-- ouro-hold-ended: 1 -->"], false],
    [["Waiting on #12", "No longer waiting for CI, unlike:\n\n```\n<!-- ouro-hold-ended: 1 -->"], false],
    [[`Waiting for #12${time}\n\n    <!-- ouro-claim: x -->`], false],
    [[`Waiting for #12${time}\n\n\`\`\`\n<!-- ouro-claim: x -->`], false],
    [[`Waiting for #12\n\n> \`\`\`\n> log${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [[`Waiting for #12\n\n- \`\`\`\n  log${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [[`Waiting for #12\n\n- See:\n\n  \`\`\`\n  log${time}\n\n\`\`\`\nx\n\`\`\``], false],
    [[`Waiting for #12, after \`<!-- ouro-claim: x -->\`${time}`], false],
    [["Waiting on #12", "No longer waiting for CI, unlike `<!-- ouro-hold-ended: 1 -->`"], false],
  ]) {
    const { world, poll } = await setup([MERGE])
    mergeWorld(world, { pr: { comments: thread.length } })
    world.thread = thread.map((comment, i) => ({ id: i + 1, ...(typeof comment === "string" ? waitComment(comment) : comment) }))
    assert.deepEqual((await poll()).errors, [])
    assert.equal(prWrites(world).length > 0, merges, JSON.stringify(thread))
  }
})

test("merge-when-green: a long comment of list marks and fences is read promptly", async () => {
  for (const line of ["- ".repeat(32_000), "> ".repeat(32_000), "~~~~x\n".repeat(10_000), "<!--\n".repeat(12_000), `\`\`\`\n\`\`\`${" ".repeat(64_000)}x`]) {
    const { world, poll } = await setup([MERGE])
    mergeWorld(world, { pr: { comments: 2 } })
    world.thread = [`Waiting for CI\n\n${line}`, `No longer waiting for CI\n\n${line}`].map((body, i) => ({ id: i + 1, ...waitComment(body) }))
    const from = performance.now()
    assert.deepEqual((await poll()).errors, [])
    assert.ok(performance.now() - from < 5000, line.slice(0, 8))
  }
})

test("merge-when-green: a stale extra resolution on the final page cannot end a wait", async () => {
  const { world, poll } = await setup([MERGE])
  mergeWorld(world, { pr: { comments: 101 } })
  world.thread = [...Array.from({ length: 100 }, () => waitComment("Discussion")), waitComment("Waiting on review"), waitComment("No longer waiting")]
  assert.deepEqual((await poll()).errors, [])
  assert.deepEqual(world.writes.map(write => write.method), ["POST"])
  assert.match(comments(world)[0].body.body, /every comment/u)
})

test("merge-when-green: a squash carries the line Copilot's cloud requires once, when a commit has it and whatever the description says", async () => {
  const ana = "Co-authored-by: Ana <ana@example.com>"
  for (const [body, commits, message] of [
    ["Why.", [credit], `Why.\n\n${cloudLine}`],
    [`Why.\n\n${cloudLine}`, [credit, "Plain", credit], `Why.\n\n${cloudLine}`],
    [`Why.\r\n\r\n${ana}\r\n`, [`Fix\r\n\r\n${cloudLine}\r\nSession: 1\r\n`], `Why.\n\n${ana}\n${cloudLine}`],
    ["", [credit], cloudLine],
    [null, [credit], cloudLine],
    [`Why.\n\n${cloudLine}`, ["Plain"], "Why."],
    ["Why.\n\nAssisted-by: Claude", ["Fix\n\nCo-authored-by: Copilot <c@example.com>", `See \`${cloudLine}\`:\n\n    ${cloudLine}`], "Why."],
    ["Why.\n\nCo-authored-by: GitHubCopilot <x@example.com>\nCo-authored-by: ClaudeCode <x@example.com>\nCo-authored-by: OpenAIBot <x@example.com>", ["Plain"], "Why."],
    ["Why.\n\nCo-authored-by: Ari Mendelow <ari.claude9@mendelow.me>", ["Plain"], "Why.\n\nCo-authored-by: Ari Mendelow <ari.claude9@mendelow.me>"],
  ]) {
    const w = await setup([MERGE])
    mergeWorld(w.world, { pr: { body, commits: commits.length } })
    w.world.on("GET", comparison, () => ({ total_commits: commits.length, commits: commits.map((text, i) => commit(i === commits.length - 1 ? SHA : String(i).repeat(40), text)) }))
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(prWrites(w.world).map((write) => write.body.commit_message), [message])
  }
})

test("merge-when-green: the cloud's line is found beyond GitHub's 250-commit pull list, and in a page saved before the relay looked for it", async () => {
  const w = await mergeCacheWorld()
  mergeWorld(w.world, { pr: { commits: 252 } })
  const branch = Array.from({ length: 251 }, (_, i) => commit(i.toString(16).padStart(40, "0")))
  branch[250] = commit(HEAD_B, credit)
  branch.push(commit(SHA))
  w.world.on("GET", comparison, route => {
    const page = Number(route.match(comparison)[2])
    return { total_commits: branch.length, commits: branch.slice((page - 1) * 100, page * 100) }
  })
  w.world.thread = [waitComment("Waiting on private decision")]
  assert.deepEqual((await w.poll(NOW)).errors, [])
  assert.deepEqual(prWrites(w.world), [])
  const saved = w.state(MERGE.name)
  assert.doesNotMatch(JSON.stringify(saved), /private subject|private decision/iu)
  const pages = Object.keys(saved.cache).filter((route) => comparison.test(route))
  assert.equal(pages.length, 3)
  assert.deepEqual(pages.map((route) => saved.cache[route].value.credited), [false, false, true], "an older Desk pauses on this page")
  for (const route of pages) delete saved.cache[route].value.cloud
  writeFileSync(w.paths.state, JSON.stringify({ [MERGE.name]: saved }))
  w.world.thread.push(waitComment("No longer waiting: approved", "OWNER"))
  assert.deepEqual((await w.poll(NOW + 12 * MIN)).errors, [])
  assert.deepEqual(prWrites(w.world).map((write) => write.body.commit_message.split(cloudLine).length - 1), [1])
})

test("merge-when-green: trusted waits hold every method, and resolution releases only the wait", async () => {
  for (const method of ["merge", "rebase", "squash"]) {
    const w = await setup([{ ...MERGE, method }])
    mergeWorld(w.world)
    w.world.on("GET", comparison, () => ({ total_commits: 1, commits: [commit(SHA, credit)] }))
    w.world.thread = [
      waitComment("No longer waiting"),
      waitComment("  _**WaItInG** on private approval  \r\nsecond line", "COLLABORATOR"),
      waitComment("No longer waiting", "CONTRIBUTOR"),
      waitComment("Other news\nNo longer waiting", "OWNER"),
    ]
    assert.deepEqual((await w.poll()).errors, [], method)
    assert.deepEqual(w.world.writes.map(write => write.method), ["POST"], method)
    assert.match(comments(w.world)[0].body.body, /gh ouro-pr/u)
    assert.doesNotMatch(JSON.stringify(w.state(MERGE.name)), /private approval/iu)
    w.world.thread.push(waitComment("**NO LONGER WAITING** on approval", "OWNER"), waitComment("Waiting on something", "NONE"))
    assert.deepEqual((await w.poll(NOW + 12 * MIN)).errors, [])
    assert.doesNotMatch(comments(w.world).at(-1).body.body, /gh ouro-pr/u)
    assert.deepEqual(prWrites(w.world).map(write => write.body.merge_method), [method])
    assert.equal(w.world.reads.some(read => comparison.test(read.route)), method === "squash")
  }
})

test("merge-when-green: every gh ouro-pr hold counts until it ends, on whichever page it was put (ourostack/.github#753)", async () => {
  const hold = (id, what) => ({ ...waitComment(`Waiting on ${what}, because it matters`), id })
  const ended = (id) => waitComment(`No longer waiting: done\n\n<!-- ouro-hold-ended: ${id} -->`)
  const chat = Array.from({ length: 100 }, () => waitComment("Discussion"))
  const [a, b] = [hold(101, "the runs"), hold(102, "an answer")]
  for (const [name, thread, merges] of [
    ["one of two ended", [a, b, ended(102)], false],
    ["both ended, in either order", [a, b, ended(102), ended(101)], true],
    ["two, and an end that doesn't say which", [a, b, waitComment("No longer waiting: done")], false],
    ["one, and an end that doesn't say which", [a, waitComment("No longer waiting: done")], true],
    ["a second note about a hold already ended", [a, b, ended(102), waitComment("No longer waiting on an answer: yes")], false],
    ["an end that names no standing hold", [a, ended(999)], false],
    ["a quoted end", [a, waitComment("> No longer waiting: done")], false],
    ["a quoted hold", [waitComment("> Waiting on the runs")], true],
    ["a note that the wait goes on", [a, waitComment("Waiting: the runs are still going"), waitComment("Waiting")], false],
    ["holds on two pages, the later ended", [a, ...chat, b, ended(102)], false],
    ["holds on two pages, both ended", [a, ...chat, b, ended(101), ended(102)], true],
  ]) {
    const w = await setup([MERGE])
    mergeWorld(w.world)
    w.world.thread = thread
    assert.deepEqual((await w.poll()).errors, [], name)
    assert.equal(prWrites(w.world).length, merges ? 1 : 0, name)
  }
})

test("merge-when-green: a comments page saved before every hold counted is read again", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.thread = [{ ...waitComment("Waiting on review"), id: 101 }]
  // The first poll adds the relay's status comment, so only the second one's page stays unchanged.
  await w.poll()
  await w.poll(NOW + 12 * MIN)
  let old = 0
  writeFileSync(w.paths.state, JSON.stringify(JSON.parse(readFileSync(w.paths.state, "utf8")), (route, entry) => {
    if (!route.includes("/issues/7/comments") || !entry?.value) return entry
    old++
    return { ...entry, value: { open: false, count: 1, more: false } }
  }))
  assert.equal(old, 1)
  assert.deepEqual((await w.poll(NOW + 40 * MIN)).errors, [])
  assert.deepEqual(prWrites(w.world), [])
})

test("merge-when-green: a comments page saved before \"Waiting for\" counted is read again, though GitHub says it hasn't changed", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.thread = [{ ...waitComment("Waiting for #12\n\nLook again by: 2027-01-03T10:00Z"), id: 101 }]
  await w.poll()
  await w.poll(NOW + 12 * MIN)
  let old = 0
  writeFileSync(w.paths.state, JSON.stringify(JSON.parse(readFileSync(w.paths.state, "utf8")), (route, entry) => {
    if (!route.includes("/issues/7/comments") || !entry?.value) return entry
    old++
    return { ...entry, value: { marks: [], count: entry.value.count, more: false } }
  }))
  assert.equal(old, 1)
  assert.deepEqual((await w.poll(NOW + 40 * MIN)).errors, [])
  assert.deepEqual(prWrites(w.world), [])
  const saved = () => Object.entries(Object.values(JSON.parse(readFileSync(w.paths.state, "utf8"))).find(state => state?.cache)?.cache ?? {}).find(([route]) => route.includes("/issues/7/comments"))?.[1]
  assert.equal(saved()?.value.waitMarks.length, 1, "once is enough")
  assert.equal(saved().value.marks, undefined, "an older version reads the page again instead of misreading it")
})

test("merge-when-green: a later page can open and resolve a wait beyond the status lookup limit, even with an unchanged first page", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.thread = [...Array.from({ length: 500 }, () => waitComment("Waiting: previous review")), waitComment("Waiting on review", "OWNER")]
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(prWrites(w.world), [])
  w.world.thread.push(waitComment("No longer waiting: done"), waitComment("Waiting on review again"), waitComment("No longer waiting   "))
  assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
  assert.deepEqual(prWrites(w.world).map(write => write.body.sha), [SHA])
})

test("merge-when-green: incomplete, duplicated or stale evidence cannot clear a hold", async () => {
  for (const [pr, commits, total = pr.commits ?? 1] of [
    [{ commits: 2 }, [commit(SHA)]],
    [{ commits: 2 }, [commit(SHA), commit(SHA)]],
    [{}, [commit(SHA)], 2],
    [{}, [commit(HEAD_B)]],
    [{}, [commit(SHA, null)]],
    [{}, [commit(null)]],
    [{ commits: 0 }, []],
    [{ commits: undefined }, [commit(SHA)]],
    [{ comments: undefined }, [commit(SHA)]],
    [{ comments: null }, [commit(SHA)]],
    [{ comments: 1 }, [commit(SHA)]],
    [{ base: { ref: "main" } }, [commit(SHA)]],
    [{ head: { ref: "feature/x" } }, [commit(SHA)]],
  ]) {
    const w = await setup([MERGE])
    mergeWorld(w.world, { pr })
    w.world.on("GET", comparison, () => ({ total_commits: total, commits }))
    await w.poll()
    assert.deepEqual(prWrites(w.world), [], JSON.stringify({ pr, commits }))
  }
})

test("merge-when-green: a changed head or comment count during checks invalidates the decision", async () => {
  for (const moved of [{ head: { sha: HEAD_B } }, { comments: 1 }]) {
    const w = await setup([MERGE])
    mergeWorld(w.world)
    w.world.on("GET", /\/check-runs/u, () => {
      w.world.pull(7, moved)
      return { total_count: GREEN.length, check_runs: GREEN }
    })
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.world.writes, [])
  }
})

test("merge-when-green: a broken comments page cannot turn a partial resolution into permission to merge", async () => {
  for (const page of [[], [waitComment("No longer waiting")]]) {
    const w = await setup([MERGE])
    mergeWorld(w.world)
    w.world.on("GET", /\/issues\/7\/comments/u, () => page)
    w.world.more = route => route.includes("/comments")
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(prWrites(w.world), [])
    assert.match(comments(w.world)[0].body.body, /every comment/u)
  }
})

test("merge-when-green: neither unread commits nor a wait can start a branch update or dispatch", async () => {
  for (const heldBy of ["commits", "wait"]) {
    for (const repair of ["update", "dispatch"]) {
      const w = await setup([repair === "update" ? STRICT_RELAY : MERGE])
      if (repair === "update") strictWorld(w.world, { compare: "behind" })
      else {
        mergeWorld(w.world, { main: [{ id: 9, conclusion: "failure" }] })
        w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
        w.world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: 1, jobs: [check("smoke", "failure")] }))
      }
      if (heldBy === "commits") w.world.on("GET", comparison, () => ({ total_commits: 2, commits: [commit(SHA)] }))
      else w.world.thread = [waitComment("Waiting on review")]
      assert.deepEqual((await w.poll()).errors, [])
      assert.deepEqual(w.world.writes.map(write => write.method), ["POST"])
      assert.match(comments(w.world)[0].body.body, heldBy === "commits" ? /every commit/u : /gh ouro-pr/u)
    }
  }
})

test("merge-when-green: a wait edited during shared admission prevents both merge and repair", async () => {
  for (const relay of [MERGE, STRICT_RELAY]) {
    const { world, poll, read } = await mergeQueueFixture({ relay, contend() {
      world.thread = [waitComment("Waiting on private review")]
    } })
    if (relay === STRICT_RELAY) strictWorld(world, { compare: "behind" })
    world.thread = [waitComment("Review")]
    assert.deepEqual((await poll()).errors, [])
    assert.deepEqual(prWrites(world), [])
    assert.equal((await read()).pulls[7].pending, false)
    assert.doesNotMatch(JSON.stringify(await read()), /private review/u)
  }
})

test("merge-when-green: a labelled pull request the label-filtered issue list misses is found through the pull request list and noted once", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world)
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [])
  w.world.on("GET", /\/pulls\?state=open&per_page=100$/u, () => [{ number: 7, labels: [{ name: "merge-when-green" }] }, { number: 9, labels: [{ name: "other" }] }, { number: 10 }])
  const polled = await w.poll()
  assert.deepEqual(polled.errors, [])
  assert.deepEqual(prWrites(w.world).map((write) => write.route), ["/repos/o/pages/pulls/7/merge"])
  await w.poll(NOW + 10 * MIN)
  assert.deepEqual(w.state("pages merge").history.filter((entry) => entry.event === "label-list-lag").map((entry) => entry.numbers), [[7]])
})

test("merge-when-green: a merge commit gets a title and the body without AI trailers, and a rebase sends no message", async () => {
  const merged = await setup([{ ...MERGE, method: "merge" }])
  mergeWorld(merged.world)
  await merged.poll()
  assert.deepEqual(prWrites(merged.world)[0].body, { merge_method: "merge", sha: SHA, commit_title: "Merge pull request #7 from feature/x", commit_message: "Why.\n\nCo-authored-by: Ana <ana@example.com>" })
  const rebased = await setup([{ ...MERGE, method: "rebase" }])
  mergeWorld(rebased.world)
  await rebased.poll()
  assert.deepEqual(prWrites(rebased.world)[0].body, { merge_method: "rebase", sha: SHA })
})

test("merge-when-green: a matrix job skipped under its template name lets skippedPasses merge, and holds the merge without it", async () => {
  const TEMPLATE = "npm test (${{ matrix.os }}, ${{ matrix.shard }}/${{ strategy.job-total }})"
  const passing = await setup([{ ...MERGE, skippedPasses: true }])
  mergeWorld(passing.world, { checks: [check("typecheck"), check(TEMPLATE, "skipped")] })
  assert.deepEqual((await passing.poll()).errors, [])
  assert.deepEqual(prWrites(passing.world).map((write) => write.method), ["PUT"])

  const held = await setup([MERGE])
  mergeWorld(held.world, { checks: [check("typecheck"), check(TEMPLATE, "skipped")] })
  await held.poll()
  assert.deepEqual(prWrites(held.world), [])
})

test("merge-when-green: it never merges while a required check is missing, pending or failed, and keeps one status comment it edits", async () => {
  const w = await setup([MERGE])
  let checks = [check("typecheck", null, "in_progress"), check("npm test (ubuntu-latest, 1/2)")]
  mergeWorld(w.world)
  w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: checks.length, check_runs: checks }))
  await w.poll(NOW)
  assert.deepEqual(prWrites(w.world), [])
  assert.deepEqual(comments(w.world).map((write) => write.method), ["POST"])
  assert.match(comments(w.world)[0].body.body, /Waiting on:\n- typecheck: typecheck in_progress\n\nThis comment is edited as that changes\.$/u)
  assert.match(relayStatusLines([MERGE], { "pages merge": w.state("pages merge") }, NOW)[0], /#7 waiting on typecheck: typecheck in_progress/u)

  checks = [check("typecheck", "failure"), check("npm test (ubuntu-latest, 1/2)")]
  await w.poll(NOW + 3 * MIN)
  assert.equal(comments(w.world).length, 1, "a progress edit waits ten minutes")
  checks = [check("typecheck"), check("npm test (ubuntu-latest, 1/2)"), check("npm test (ubuntu-latest, 2/2)", null, "queued")]
  await w.poll(NOW + 11 * MIN)
  assert.deepEqual(comments(w.world).map((write) => write.method), ["POST", "PATCH"], "it edits the same comment")
  assert.equal(comments(w.world)[1].route, "/repos/o/pages/issues/comments/55")
  assert.deepEqual(prWrites(w.world), [])

  checks = []
  await w.poll(NOW + 14 * MIN)
  assert.deepEqual(prWrites(w.world), [], "checks that have not started are missing, not green")
  checks = GREEN
  await w.poll(NOW + 17 * MIN)
  assert.equal(prWrites(w.world).length, 1)
  assert.equal(comments(w.world).at(-1).method, "PATCH", "the merge result replaces the waiting text")
  assert.equal(w.world.writes.filter((write) => write.method === "POST").length, 1)
})

test("merge-when-green: a red or missing main run, a draft, a conflict and branch rules each hold the merge back and say why", async () => {
  const why = async (at, setupWorld) => {
    const fresh = await setup([MERGE])
    mergeWorld(fresh.world, setupWorld)
    await fresh.poll(at)
    assert.deepEqual(prWrites(fresh.world), [])
    return fresh.state("pages merge").prs["7"].waitingOn.join("; ")
  }
  assert.equal(await why(NOW, { main: [{ id: 9, conclusion: "failure" }] }), "main's latest completed ci.yml run 9 (https://github.test/runs/9) is failure")
  assert.equal(await why(NOW, { main: [{ id: 9, conclusion: "cancelled" }] }), "main has no completed ci.yml run that was not cancelled yet")
  assert.equal(await why(NOW, { main: [{ id: 9, conclusion: "failure" }], pr: { base: { ref: "stack", sha: HEAD_A, repo: { full_name: "o/pages" } } } }), "main's latest completed ci.yml run 9 (https://github.test/runs/9) is failure", "a pull request into another branch still waits on the default branch")
  assert.equal(await why(NOW, { main: [] }), "main has no completed ci.yml run that was not cancelled yet")
  assert.equal(await why(NOW, { pr: { draft: true } }), "it is a draft")
  assert.equal(await why(NOW, { pr: { mergeable: false, mergeable_state: "dirty" } }), "it has merge conflicts")
  assert.equal(await why(NOW, { pr: { mergeable_state: "behind" } }), "it is behind main")
  assert.equal(await why(NOW, { pr: { mergeable_state: "blocked" } }), "GitHub reports it as blocked, so the branch rules do not let it merge")
  assert.equal(await why(NOW, { pr: { labels: [] } }), "the merge-when-green label is gone")
})

const STRICT = { requiredWorkflows: ["ci"], advisoryJobs: ["budget"], advisoryWorkflows: ["resource"], requireCurrentBase: true }
const STRICT_RELAY = { ...MERGE, strict: STRICT }

/** A strict world: the ci workflow's jobs, a resource workflow, and where the head stands against main. */
function strictWorld(world, { jobs = [job("typecheck"), job("npm test (ubuntu-latest, 1/2)"), job("budget")], resourceJobs = [job("resource-macos")], compare = "ahead", ciStatus = "completed", checks = GREEN, runs = null, jobsTotal = null } = {}) {
  mergeWorld(world, { checks })
  world.on("GET", /\/actions\/runs\?branch=main&/u, () => ({ workflow_runs: [] }))
  const conclusion = !jobs.length || jobs.some(j => j.conclusion === "failure") ? "failure" : "success"
  world.on("GET", /\/actions\/runs\?head_sha=a+/u, () => ({ total_count: 2, workflow_runs: runs ?? [{ id: 100, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", run_number: 3 }, { id: 101, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status: ciStatus, conclusion: ciStatus === "completed" ? conclusion : null, run_number: 5 }, { id: 99, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", run_number: 4 }, { id: 102, workflow_id: 2, name: "resource", path: ".github/workflows/resource.yml", status: "completed", conclusion: "failure", run_number: 2 }] }))
  world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: jobsTotal ?? jobs.length, jobs }))
  world.on("GET", /\/actions\/runs\/102\/jobs/u, () => ({ total_count: resourceJobs.length, jobs: resourceJobs }))
  world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: compare }))
  world.on("PUT", /\/pulls\/7\/update-branch$/u, () => ({ ok: true, status: 202, body: { message: "Updating pull request branch." } }))
}

test("strict: a green current head merges, naming advisory jobs that are red as warnings it does not judge", async () => {
  const w = await setup([STRICT_RELAY])
  strictWorld(w.world, { jobs: [job("typecheck"), job("npm test (ubuntu-latest, 1/2)"), job("budget", "failure")], checks: [...GREEN, check("budget", "failure"), check("resource-macos", "failure")] })
  const polled = await w.poll()
  assert.deepEqual(polled.errors, [])
  assert.equal(prWrites(w.world).length, 1)
  assert.equal(w.world.writes.some((write) => write.route.endsWith("/update-branch")), false)
  assert.match(comments(w.world)[0].body.body, /Every job of ci on the head finished green and the head contained main.*Advisory, not judged: ci job budget failure \(advisory\); budget failure \(advisory\); resource-macos failure \(advisory\)\./su)
})

test("strict: requireCurrentBase false merges a green head that is behind, in parallel, with no update and no queue", async () => {
  const w = await setup([{ ...STRICT_RELAY, strict: { ...STRICT, requireCurrentBase: false, serial: false } }])
  strictWorld(w.world, { compare: "behind" })
  w.world.pull(7, { mergeable_state: "behind" })
  const polled = await w.poll()
  assert.deepEqual(polled.errors, [])
  assert.equal(prWrites(w.world).length, 1)
  assert.equal(w.world.writes.some((write) => write.route.endsWith("/update-branch")), false)
})

test("strict: a job an advisory workflow shares a name with a required job of ci stays judged", async () => {
  const w = await setup([STRICT_RELAY])
  strictWorld(w.world, { jobs: [job("typecheck", "failure"), job("budget")], resourceJobs: [job("typecheck", "failure")], checks: [check("typecheck", "failure"), check("npm test (ubuntu-latest, 1/2)")] })
  await w.poll()
  assert.deepEqual(prWrites(w.world), [])
  assert.deepEqual(w.state("pages merge").prs["7"].waitingOn.slice(0, 1), ["ci job typecheck finished failure"])
})

test("strict: a red or pending job of the required workflow holds the merge and the status names it", async () => {
  const red = await setup([STRICT_RELAY])
  strictWorld(red.world, { jobs: [job("typecheck", "failure"), job("budget")] })
  await red.poll()
  assert.deepEqual(prWrites(red.world), [])
  assert.deepEqual(red.state("pages merge").prs["7"].waitingOn, ["ci job typecheck finished failure"])

  const pending = await setup([STRICT_RELAY])
  strictWorld(pending.world, { jobs: [job("typecheck"), job("npm test (ubuntu-latest, 1/2)", null, "in_progress")], ciStatus: "in_progress" })
  await pending.poll()
  assert.deepEqual(prWrites(pending.world), [])
  assert.deepEqual(pending.state("pages merge").prs["7"].waitingOn, ["ci job npm test (ubuntu-latest, 1/2) to finish (in_progress)"])
  assert.match(relayStatusLines([STRICT_RELAY], { "pages merge": pending.state("pages merge") }, NOW)[0], /#7 waiting on ci job npm test/u)

  const unstarted = await setup([STRICT_RELAY])
  strictWorld(unstarted.world, { jobs: [job("typecheck")], ciStatus: "in_progress" })
  await unstarted.poll()
  assert.deepEqual(unstarted.state("pages merge").prs["7"].waitingOn, ["ci to finish (more of its jobs have not started)"])
})

test("strict: a head behind main is updated once with its expected head, never merged, and then waits for ci on the new head", async () => {
  const w = await setup([STRICT_RELAY])
  strictWorld(w.world, { compare: "behind" })
  await w.poll(NOW)
  assert.deepEqual(prWrites(w.world), [{ method: "PUT", route: "/repos/o/pages/pulls/7/update-branch", body: { expected_head_sha: SHA } }])
  assert.match(w.state("pages merge").prs["7"].waitingOn[0], /^updated branch to main; waiting for GitHub to publish the new head/u)
  await w.poll(NOW + 5 * MIN)
  assert.equal(prWrites(w.world).length, 1, "the same head is not updated twice")

  const NEW = "c".repeat(40)
  w.world.pull(7, { head: { sha: NEW, ref: "feature/x", repo: { full_name: "o/pages" } } })
  w.world.on("GET", /\/compare\/main\.\.\.c+/u, () => ({ status: "ahead" }))
  w.world.on("GET", /\/actions\/runs\?head_sha=c+/u, () => ({ total_count: 1, workflow_runs: [{ id: 103, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status: "in_progress", conclusion: null, run_number: 6 }] }))
  w.world.on("GET", /\/commits\/c+\/check-runs/u, () => ({ total_count: 0, check_runs: [] }))
  w.world.on("GET", /\/commits\/c+\/status/u, () => ({ state: "pending", total_count: 0, statuses: [] }))
  w.world.on("GET", /\/actions\/runs\/103\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck", null, "in_progress")] }))
  assert.deepEqual((await w.poll(NOW + 10 * MIN)).errors, [])
  assert.equal(prWrites(w.world).length, 1)
  assert.deepEqual(w.state("pages merge").prs["7"].waitingOn.slice(0, 2), [`updated branch to main (the head was ${SHA.slice(0, 7)}); waiting for ci on the new head`, "ci job typecheck to finish (in_progress)"])
})

test("strict: pull requests are served in arrival order, and only the oldest behind head is updated while the others queue", async () => {
  const w = await setup([STRICT_RELAY])
  strictWorld(w.world, { compare: "behind" })
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [{ number: 9, pull_request: {} }, { number: 7, pull_request: {} }])
  w.world.pull(9)
  w.world.on("PUT", /\/pulls\/9\/update-branch$/u, () => ({ ok: true, status: 202, body: { message: "Updating pull request branch." } }))
  await w.poll(NOW)
  assert.deepEqual(prWrites(w.world).map((write) => write.route), ["/repos/o/pages/pulls/7/update-branch"])
  assert.match(w.state("pages merge").prs["9"].waitingOn[0], /^queued behind #7: /u)
  assert.match(w.state("pages merge").prs["7"].waitingOn[0], /^updated branch to main/u)
})

// Two consecutive red pushes. The repair branched from the first and restores its green parent's tree.
async function brokenLine({ mainGate = false, shared = false, contend, requiredWorkflows = ["ci"], skippedPasses } = {}) {
  const relay = { ...STRICT_RELAY, ...(skippedPasses ? { skippedPasses } : {}), strict: { ...STRICT, requiredWorkflows }, requireMainWorkflowGreen: mainGate ? "ci.yml" : undefined }
  const w = shared ? await mergeQueueFixture({ relay, contend }) : await setup([relay])
  const { world } = w
  const good = "3".repeat(40)
  const numbers = Array.from({ length: 11 }, (_, i) => i + 7)
  const sha = (number) => number.toString(16).padStart(40, "0")
  const push = (id, head_sha, conclusion) => run(id, { workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "push", head_sha, conclusion })
  const history = [push(12, HEAD_B, "failure"), push(11, HEAD_A, "failure"), push(10, good, "success")]
  const base = { ref: "main", sha: HEAD_B, repo: { full_name: "o/pages" } }
  const pulls = new Map()
  const candidate = push(101, SHA, "success")
  strictWorld(world, { runs: [candidate] })
  world.on("GET", /\/actions\/runs\?branch=main&/u, () => ({ workflow_runs: history }))
  world.on("GET", /\/workflows\/ci\.yml\/runs/u, () => ({ workflow_runs: history }))
  world.on("GET", /\/actions\/runs\/12\/attempts\/1$/u, () => push(12, HEAD_B, "failure"))
  world.on("GET", /\/actions\/runs\/1[123](?:\/attempts\/1)?\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck", "failure")] }))
  world.on("GET", /\/issues\?state=open&labels=/u, () => numbers.map((number) => ({ number, pull_request: {} })))
  for (const number of numbers) {
    const head = { sha: sha(number), ref: `change-${number}`, repo: base.repo }
    const pr = { base, head, title: number === 7 ? "Revert the failure" : "A change", body: number === 7 ? `This reverts commit ${HEAD_A}.` : "" }
    pulls.set(number, pr)
    world.pull(number, pr)
  }
  const forks = new Map([[sha(17), HEAD_A], [sha(7), HEAD_A]])
  const edits = new Map([[sha(17), []], [sha(7), ["source", "other"]]])
  world.on("GET", /\/commits\/[12]{40}$/u, () => ({ parents: [{ sha: good }], files: [{ filename: "source" }] }))
  world.on("GET", /\/commits\/5{40}$/u, () => ({ parents: [{ sha: HEAD_B }], files: [{ filename: "later" }] }))
  world.on("GET", /\/actions\/workflows\?per_page=100$/u, () => ({ workflows: [{ id: 1, name: "ci", path: ".github/workflows/ci.yml" }] }))
  world.on("GET", /\/actions\/workflows\/1\/runs\?/u, () => ({ workflow_runs: history }))
  world.on("GET", /\/contents\/\.github\/workflows\/[a-z]+\.yml\?ref=/u, () => ({ type: "file" }))
  world.on("GET", /\/compare\/2{40}\.\.\.3{40}\?per_page=1&page=1$/u, () => ({ status: "behind" }))
  world.on("GET", /\/compare\/main\.\.\./u, route => {
    const head = route.split("...")[1].split("?")[0]
    return { status: head === SHA && !forks.has(head) ? "ahead" : "diverged", base_commit: { sha: base.sha }, merge_base_commit: { sha: forks.get(head) ?? good }, files: [{ filename: "source" }] }
  })
  world.on("GET", /\/compare\/3+\.\.\..*per_page=1&page=1$/u, route => ({
    merge_base_commit: { sha: good }, files: edits.get(route.split("...")[1].split("?")[0])?.map(filename => ({ filename })),
  }))
  world.on("GET", /\/commits\/[0-9a-f]+\/check-runs/u, () => ({ total_count: GREEN.length, check_runs: GREEN }))
  world.on("GET", /\/commits\/[0-9a-f]+\/status/u, () => ({ total_count: 0, statuses: [] }))
  world.on("POST", /\/issues\/\d+\/comments$/u, route => ({ ok: true, status: 201, body: { id: Number(route.split("/").at(-2)) } }))
  world.on("PUT", /\/pulls\/\d+\/update-branch$/u, () => ({ ok: true, status: 202, body: {} }))
  world.on("PUT", /\/pulls\/17\/merge$/u, () => ({ ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }))
  return { ...w, base, numbers, pulls, history, push, sha, candidate, forks, edits, turn: () => prWrites(world).map(write => write.route.split("/pulls/")[1]) }
}

test("strict: with ten waiting on a red base, test the repair next without updating an unrelated green head", async () => {
  for (const [mainGate, count] of [[false, 10], [false, 11], [true, 10], [true, 11]]) {
    const w = await brokenLine({ mainGate })
    if (count === 10) w.numbers.splice(1, 1)
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.turn(), ["17/update-branch"])
    assert.deepEqual(prWrites(w.world)[0].body, { expected_head_sha: w.sha(17) })
    assert.equal(w.world.reads.filter(read => read.route.includes("/actions/runs?branch=")).length, 1)
    assert.match(w.state("pages merge").prs[7].waitingOn[0], /main.*ci.*failed/u)
    assert.doesNotMatch(w.state("pages merge").prs[17].waitingOn[0], /queued behind/u)
    await w.poll(NOW + MIN)
    assert.deepEqual(w.turn(), ["17/update-branch"], "the same head is not updated twice")
  }
})

test("strict: a repair already on the red tip is judged without updating the other nine", async () => {
  const w = await brokenLine()
  w.numbers.splice(1, 1)
  w.pulls.get(17).head.sha = SHA
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/merge"])
  assert.equal(prWrites(w.world)[0].body.sha, SHA)
})

test("strict: the named branch can advance without changing the pull's recorded base", async () => {
  for (const shared of [false, true]) {
    const w = await brokenLine({ shared })
    w.world.pull(17, { ...w.pulls.get(17), base: { ...w.base, sha: HEAD_A } })
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.turn(), ["17/update-branch"])
  }
  const w = await brokenLine()
  w.pulls.get(17).head.sha = SHA
  let current = true
  w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: current ? "ahead" : "diverged", base_commit: { sha: current ? HEAD_B : "5".repeat(40) } }))
  w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => {
    current = false
    return { total_count: 1, jobs: [job("typecheck")] }
  })
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), [])
})

test("strict: the required workflow and failed job must actually pass on the current repair", async () => {
  for (const reason of ["failure", "missing", "pending", "rerun", "other workflow", "advisory", "timeout"]) {
    const w = await brokenLine()
    w.pulls.get(17).head.sha = SHA
    if (["failure", "advisory", "timeout"].includes(reason)) w.candidate.conclusion = "failure"
    if (reason === "pending") w.candidate.status = "in_progress"
    if (reason === "other workflow") w.candidate.workflow_id = 2
    if (reason === "rerun") w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 4, check_runs: [
      { ...GREEN[0], id: 1, started_at: new Date(NOW).toISOString() }, { ...check("typecheck", null, "queued"), id: 2 }, ...GREEN.slice(1),
    ] }))
    const jobs = [job(reason === "missing" ? "other" : "typecheck"), job("budget", reason === "advisory" ? "failure" : reason === "timeout" ? "timed_out" : "success")]
    w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: jobs.length, jobs }))
    assert.deepEqual((await w.poll()).errors, [], reason)
    assert.deepEqual(w.turn(), ["advisory", "timeout"].includes(reason) ? ["17/merge"] : [], reason)
  }
})

test("strict: a custom check list cannot hide the failed job or a pending rerun", async () => {
  for (const reason of ["missing", "queued", "substitute", "passed"]) {
    const w = await brokenLine()
    w.pulls.get(17).head.sha = SHA
    w.world.on("GET", /\/contents\/\.github\/merge-checks/u, () => ({ content: Buffer.from('{"required":["typecheck"]}').toString("base64") }))
    w.world.on("GET", /\/actions\/runs\/12\/jobs/u, () => ({ total_count: 1, jobs: [job("smoke", "failure")] }))
    if (reason === "substitute") w.candidate.workflow_id = 2
    if (reason !== "missing") w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: 1, jobs: [job("smoke")] }))
    const checks = [{ ...check("typecheck"), id: 1, started_at: new Date(NOW).toISOString() }]
    if (reason !== "missing") checks.push(check("smoke"))
    if (reason === "queued") checks.push({ ...check("typecheck", null, "queued"), id: 2 })
    w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: checks.length, check_runs: checks }))
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.turn(), reason === "passed" ? ["17/merge"] : [], reason)
  }
})

test("strict: a retry retains the previous job evidence, not a blanket failure", async () => {
  for (const [prior, mainGate] of [["failure", false], ["success", false], ["failure", true], ["success", true]]) {
    const w = await brokenLine({ mainGate })
    Object.assign(w.history[0], { conclusion: "cancelled", run_attempt: 2 })
    w.world.on("GET", /\/actions\/runs\/12\/attempts\/1$/u, () => w.push(12, HEAD_B, prior))
    w.world.on("GET", /\/actions\/runs\/12\/attempts\/1\/jobs/u, () => ({ total_count: 1, jobs: [job("smoke", "failure")] }))
    w.pulls.get(17).head.sha = SHA
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.turn(), prior === "failure" ? [] : ["7/update-branch", "17/merge"])
  }
})

test("strict: every failed workflow needs its own result even with overlapping names", async () => {
  for (const paged of [false, true]) for (const reversed of [false, true]) {
    const w = await brokenLine({ requiredWorkflows: ["ci", "lint"] })
    w.pulls.get(17).head.sha = SHA
    const a = w.history.map(run => ({ ...run, path: "lint.yml" }))
    const b = w.history.map(run => ({ ...run, workflow_id: 2, name: "build" }))
    const [first, second] = reversed ? [b, a] : [a, b]
    w.world.more = route => paged && route.includes("runs?branch=") && route.endsWith("page=1")
    w.world.on("GET", /\/actions\/runs\?branch=/u, route => ({ workflow_runs: !paged ? [...first, ...second] : route.endsWith("page=1") ? first : second }))
    const runs = [{ ...w.candidate, path: "lint.yml" }]
    w.world.on("GET", /\/actions\/runs\?head_sha=a+/u, () => ({ workflow_runs: runs }))
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.turn(), [])
    runs.push({ ...w.candidate, workflow_id: 2, name: "build" })
    assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
    assert.deepEqual(w.turn(), ["17/merge"])
  }
})

test("strict: a main gate accepts actual passing evidence for an advisory job on a later page", async () => {
  const w = await brokenLine({ mainGate: true })
  w.pulls.get(17).head.sha = SHA
  w.world.on("GET", /\/actions\/runs\/12\/jobs/u, () => ({ total_count: 2, jobs: [job("typecheck", "failure"), job("budget", "failure")] }))
  w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 4, check_runs: [...GREEN, check("budget")] }))
  w.world.more = route => route.includes("workflows/ci.yml/runs") && !route.endsWith("&page=2")
  w.world.on("GET", /\/workflows\/ci\.yml\/runs/u, route => ({ workflow_runs: route.endsWith("&page=2") ? w.history : Array(20).fill(run(14, { conclusion: "cancelled" })) }))
  w.world.on("GET", /\/actions\/runs\?head_sha=a+/u, route => ({ total_count: 101, workflow_runs: route.endsWith("&page=2") ? [w.candidate] : Array(100).fill({ ...w.candidate, workflow_id: 2, name: "other", path: "other.yml" }) }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/merge"])
})

test("strict: a misleading repair claim, a held repair or a stale red result cannot take a repair turn", async () => {
  for (const reason of ["claim only", "held", "stale"]) {
    const w = await brokenLine()
    if (reason === "claim only") w.numbers.pop()
    if (reason === "held") {
      w.world.pull(17, { ...w.pulls.get(17), comments: 1 })
      w.world.on("GET", /\/issues\/17\/comments/u, () => [waitComment("Waiting on review")])
    }
    if (reason === "stale") {
      w.base.sha = "5".repeat(40)
      w.history.unshift({ ...w.push(13, w.base.sha, null), status: "in_progress" })
    }
    assert.deepEqual((await w.poll()).errors, [], reason)
    assert.deepEqual(w.turn(), [], reason)
  }
})

test("strict: passing alone is not enough; only the tested combined head can merge, then the oldest goes next", async () => {
  const w = await brokenLine()
  await w.poll()
  w.pulls.get(17).head.sha = SHA
  const jobs = [job("typecheck", "failure")]
  w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: jobs.length, jobs }))
  assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
  jobs[0] = job("typecheck")
  assert.deepEqual((await w.poll(NOW + 2 * MIN)).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch", "17/merge"])
  assert.equal(prWrites(w.world).at(-1).body.sha, SHA)
  w.numbers.pop()
  w.base.sha = MERGED_SHA
  w.history.unshift(w.push(13, MERGED_SHA, "success"))
  assert.deepEqual((await w.poll(NOW + 3 * MIN)).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch", "17/merge", "7/update-branch"])
})

test("strict: a red base that advances while the repair runs needs another update, not a stale merge", async () => {
  for (const later of ["unrelated", "source"]) for (const run of ["failure", "none"]) {
    const w = await brokenLine()
    await w.poll()
    w.pulls.get(17).head.sha = SHA
    w.base.sha = "5".repeat(40)
    // The later base commit can edit the very file the repair restores.
    w.world.on("GET", /\/commits\/5{40}$/u, () => ({ parents: [{ sha: HEAD_B }], files: [{ filename: later }] }))
    w.world.on("GET", /\/compare\/2{40}\.\.\.0+7\?per_page=1&page=1$/u, () => ({ merge_base_commit: { sha: HEAD_A } }))
    if (run === "failure") w.history.unshift(w.push(13, w.base.sha, "failure"))
    else w.world.on("GET", /\/compare\/2{40}\.\.\.5{40}/u, () => ({ status: "ahead" }))
    w.forks.set(SHA, HEAD_B)
    w.edits.set(SHA, ["unrelated"])
    assert.deepEqual((await w.poll(NOW + MIN)).errors, [], `${later} ${run}`)
    assert.deepEqual(w.turn(), ["17/update-branch", "17/update-branch"], `${later} ${run}`)
    assert.deepEqual(prWrites(w.world)[1].body, { expected_head_sha: SHA })
  }
})

test("strict: a current rollback may lack the job that failed on the base, but nothing else may", async () => {
  for (const reason of ["removed", "skipped", "not a rollback", "still failing", "skipped without skippedPasses"]) {
    const w = await brokenLine({ skippedPasses: reason !== "skipped without skippedPasses" })
    w.world.on("GET", /\/actions\/runs\/1[12]\/jobs/u, () => ({ total_count: 3, jobs: [job("typecheck"), job("new-job", "failure"), job("other-job", "failure")] }))
    w.pulls.get(17).head.sha = SHA
    w.forks.set(SHA, HEAD_B)
    w.edits.set(SHA, reason === "not a rollback" ? ["source"] : [])
    w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead", base_commit: { sha: w.base.sha }, merge_base_commit: { sha: HEAD_B }, files: [{ filename: "source" }] }))
    const jobs = [job("typecheck")]
    if (reason.startsWith("skipped")) jobs.push(job("new-job", "skipped"))
    if (reason === "still failing") jobs.push(job("new-job", "failure"))
    w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: jobs.length, jobs }))
    assert.deepEqual((await w.poll()).errors, [], reason)
    assert.deepEqual(w.turn(), ["removed", "skipped"].includes(reason) ? ["17/merge"] : [], reason)
  }
})

test("strict: a failed workflow whose file is gone from the base no longer holds it red once its replacement answers", async () => {
  for (const [gone, replacement, expected] of [[true, "success", "7/update-branch"], [false, "success", "17/update-branch"], [true, "in_progress", "17/update-branch"], [true, "none", "17/update-branch"], [true, "failure", "17/update-branch"]]) {
    const w = await brokenLine()
    if (replacement !== "none") {
      w.history.unshift({ ...w.push(14, HEAD_B, replacement === "in_progress" ? null : replacement), workflow_id: 3, path: ".github/workflows/checks.yml", ...(replacement === "in_progress" ? { status: "in_progress" } : {}) })
      w.world.on("GET", /\/actions\/runs\/14\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck", "failure")] }))
    }
    if (gone) w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=2{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
    const label = `${gone} ${replacement}`
    assert.deepEqual((await w.poll()).errors, [], label)
    assert.deepEqual(w.turn(), [expected], label)
  }
})

test("strict: a failing replacement keeps its own last green run, and another failing workflow never takes the renamed one's", async () => {
  for (const reason of ["own green", "other workflow"]) {
    const w = await brokenLine({ requiredWorkflows: reason === "other workflow" ? ["ci", "lint"] : ["ci"] })
    const as = (id, sha, conclusion, workflow_id, path) => ({ ...w.push(id, sha, conclusion), workflow_id, path, ...(workflow_id === 4 ? { name: "lint" } : {}) })
    // The replacement went red on the newest commit; with its own green on the one before, #17's rollback of that one isn't the repair.
    const replacement = [as(32, HEAD_B, "failure", 3, ".github/workflows/checks.yml"), ...(reason === "own green" ? [as(31, HEAD_A, "success", 3, ".github/workflows/checks.yml")] : [])]
    // lint fails on both commits and has no green run to compare with.
    const lint = reason === "other workflow" ? [as(42, HEAD_B, "failure", 4, ".github/workflows/lint.yml"), as(41, HEAD_A, "failure", 4, ".github/workflows/lint.yml")] : []
    w.history.unshift(...replacement, ...lint)
    w.world.on("GET", /\/actions\/runs\/[34][12]\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck", "failure")] }))
    w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=2{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
    assert.deepEqual((await w.poll()).errors, [], reason)
    assert.deepEqual(w.turn(), [], reason)
    assert.match(w.state("pages merge").prs[17].waitingOn[0], /waiting for a repair/u, reason)
  }
})

test("strict: a replacement whose only verdict predates the breaking commit does not clear the old failure", async () => {
  const w = await brokenLine()
  w.history.unshift({ ...w.push(14, HEAD_B, null), workflow_id: 3, path: ".github/workflows/checks.yml", status: "in_progress" })
  w.history.push({ ...w.push(9, "3".repeat(40), "success"), workflow_id: 3, path: ".github/workflows/checks.yml" })
  w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=2{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: a replacement green on a suspect older than the breaking red commit does not clear it", async () => {
  const five = "5".repeat(40)
  const w = await brokenLine()
  w.base.sha = five
  Object.assign(w.history[1], { conclusion: "cancelled" })
  w.history.unshift({ ...w.push(15, five, null), workflow_id: 3, path: ".github/workflows/checks.yml", status: "in_progress" })
  w.history.splice(3, 0, { ...w.push(14, HEAD_A, "success"), workflow_id: 3, path: ".github/workflows/checks.yml" })
  w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=5{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
  w.world.on("GET", /\/compare\/2{40}\.\.\.5{40}/u, () => ({ status: "ahead" }))
  w.world.on("GET", /\/compare\/2{40}\.\.\.1{40}/u, () => ({ status: "behind" }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: a renamed workflow's failure clears once the base is force-pushed past the break and its replacement judges the new tip", async () => {
  for (const replacement of ["success", "in_progress"]) {
    const five = "5".repeat(40)
    const w = await brokenLine()
    w.base.sha = five
    w.history.unshift({ ...w.push(15, five, replacement === "success" ? "success" : null), workflow_id: 3, path: ".github/workflows/checks.yml", ...(replacement === "success" ? {} : { status: "in_progress" }) })
    w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=5{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
    w.world.on("GET", /\/compare\/2{40}\.\.\.5{40}/u, () => ({ status: "diverged" }))
    assert.deepEqual((await w.poll()).errors, [], replacement)
    assert.deepEqual(w.turn(), replacement === "success" ? ["7/update-branch"] : [], replacement)
    if (replacement !== "success") assert.match(w.state("pages merge").prs[7].waitingOn[0], /main's ci failed/u)
  }
})

test("strict: a renamed workflow's failure stays cleared when the base moves on past the rewritten tip its replacement judged", async () => {
  for (const rewritten of [false, true]) {
    const five = "5".repeat(40), six = "6".repeat(40)
    const w = await brokenLine()
    w.base.sha = six
    w.history.unshift({ ...w.push(15, five, "success"), workflow_id: 3, path: ".github/workflows/checks.yml" })
    w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=[56]{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
    w.world.on("GET", /\/compare\/2{40}\.\.\.[56]{40}/u, () => ({ status: rewritten ? "diverged" : "ahead" }))
    w.world.on("GET", /\/compare\/5{40}\.\.\.6{40}/u, () => ({ status: "ahead" }))
    w.world.on("GET", /\/compare\/5{40}\.\.\.2{40}/u, () => ({ status: rewritten ? "diverged" : "behind" }))
    assert.deepEqual((await w.poll()).errors, [], String(rewritten))
    assert.deepEqual(w.turn(), ["7/update-branch"], String(rewritten))
  }
})

test("strict: a renamed workflow's replacement is judged by history, not by which workflow's runs were read first", async () => {
  const five = "5".repeat(40)
  for (const [yFirst, yOld, expected] of [[true, true, "17/update-branch"], [false, true, "17/update-branch"], [true, false, "7/update-branch"], [false, false, "7/update-branch"]]) {
    const w = await brokenLine()
    const tip = yOld ? HEAD_B : five
    w.base.sha = tip
    const cron = Array.from({ length: 100 }, (_, i) => ({ ...w.history[0], id: 300 + i, name: "deploy", path: "deploy.yml", workflow_id: 2, event: "schedule" }))
    const y = { ...w.push(14, yOld ? "3".repeat(40) : five, "success"), workflow_id: 3, path: ".github/workflows/checks.yml" }
    w.world.more = route => route.includes("actions/runs?branch=") && !route.endsWith("page=4")
    w.world.on("GET", /\/actions\/runs\?branch=/u, route => ({ workflow_runs: Number(route.split("page=").at(-1)) < 4 ? cron : [] }))
    const X = { id: 1, name: "ci", path: ".github/workflows/ci.yml" }, Y = { id: 3, name: "ci", path: ".github/workflows/checks.yml" }
    w.world.on("GET", /\/actions\/workflows\?per_page=100$/u, () => ({ workflows: yFirst ? [Y, X] : [X, Y] }))
    w.world.on("GET", /\/actions\/workflows\/3\/runs\?/u, () => ({ workflow_runs: [y] }))
    w.world.on("GET", /\/contents\/\.github\/workflows\/ci\.yml\?ref=[25]{40}$/u, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
    w.world.on("GET", /\/compare\/2{40}\.\.\.5{40}/u, () => ({ status: "ahead" }))
    assert.deepEqual((await w.poll()).errors, [], `${yFirst} ${yOld}`)
    assert.deepEqual(w.turn(), [expected], `${yFirst} ${yOld}`)
  }
})

test("strict: the relay's own update of a ci rollback does not waive a resource job that failed on the new base", async () => {
  const w = await brokenLine({ requiredWorkflows: ["ci", "resource"] })
  const five = "5".repeat(40)
  const resource = (id, head_sha, conclusion) => ({ ...w.push(id, head_sha, conclusion), workflow_id: 2, name: "resource", path: ".github/workflows/resource.yml" })
  w.history.unshift(resource(20, HEAD_B, "success"))
  w.world.on("GET", /\/actions\/runs\/1[123]\/jobs/u, () => ({ total_count: 2, jobs: [job("typecheck"), job("new-job", "failure")] }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
  w.base.sha = five
  w.history.unshift(w.push(13, five, "failure"), resource(21, five, "failure"))
  w.world.on("GET", /\/actions\/runs\/21\/jobs/u, () => ({ total_count: 2, jobs: [job("resource-macos"), job("resource-new", "failure")] }))
  w.world.on("GET", /\/commits\/5{40}$/u, () => ({ parents: [{ sha: HEAD_B }], files: [{ filename: "source" }] }))
  w.pulls.get(17).head.sha = SHA
  w.edits.set(SHA, ["source"])
  w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead", base_commit: { sha: five }, merge_base_commit: { sha: five }, files: [{ filename: "source" }] }))
  w.world.on("GET", /\/compare\/[25]{40}\.\.\.[0-9a-f]{40}\?per_page=1&page=1$/u, () => ({ merge_base_commit: { sha: HEAD_B }, files: [{ filename: "source" }] }))
  w.world.on("GET", /\/commits\/a{40}$/u, () => ({ parents: [{ sha: w.sha(17) }, { sha: five }] }))
  w.world.on("GET", /\/actions\/runs\?head_sha=a+/u, () => ({ total_count: 2, workflow_runs: [w.candidate, { id: 103, workflow_id: 2, name: "resource", path: ".github/workflows/resource.yml", status: "completed", conclusion: "success", run_number: 7 }] }))
  w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck")] }))
  w.world.on("GET", /\/actions\/runs\/103\/jobs/u, () => ({ total_count: 1, jobs: [job("resource-macos")] }))
  assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: the relay's own update of a proven rollback may lack the failed job after the base edits the same file", async () => {
  for (const by of ["relay", "someone else"]) {
    const w = await brokenLine()
    const five = "5".repeat(40)
    w.world.on("GET", /\/actions\/runs\/1[123]\/jobs/u, () => ({ total_count: 2, jobs: [job("typecheck"), job("new-job", "failure")] }))
    assert.deepEqual((await w.poll()).errors, [], by)
    w.base.sha = five
    w.history.unshift(w.push(13, five, "failure"))
    w.world.on("GET", /\/commits\/5{40}$/u, () => ({ parents: [{ sha: HEAD_B }], files: [{ filename: "source" }] }))
    w.pulls.get(17).head.sha = SHA
    w.edits.set(SHA, ["source"])
    w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead", base_commit: { sha: five }, merge_base_commit: { sha: five }, files: [{ filename: "source" }] }))
    w.world.on("GET", /\/compare\/[25]{40}\.\.\.[0-9a-f]{40}\?per_page=1&page=1$/u, () => ({ merge_base_commit: { sha: HEAD_B }, files: [{ filename: "source" }] }))
    w.world.on("GET", /\/commits\/a{40}$/u, () => ({ parents: [{ sha: by === "relay" ? w.sha(17) : "6".repeat(40) }, { sha: five }] }))
    w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck")] }))
    assert.deepEqual((await w.poll(NOW + MIN)).errors, [], by)
    assert.deepEqual(w.turn(), by === "relay" ? ["17/update-branch", "17/merge"] : ["17/update-branch"], by)
  }
})

test("strict: only a complete, exact rollback of a suspect that the branch contains earns the turn", async () => {
  for (const reason of ["renamed", "renamed back", "300 files", "cut off", "not descended", "one of two workflows", "both workflows"]) {
    const two = reason.endsWith("workflows")
    const w = await brokenLine({ requiredWorkflows: two ? ["ci", "lint"] : ["ci"] })
    const paths = { renamed: ["new"], "renamed back": ["new", "old"], "both workflows": ["source", "lint"] }[reason] ?? ["source"]
    w.world.on("GET", /\/compare\/main\.\.\.0+11\?/u, () => ({ status: "diverged", base_commit: { sha: w.base.sha }, merge_base_commit: { sha: two ? HEAD_B : HEAD_A }, files: paths.map(filename => ({ filename })) }))
    if (reason.startsWith("renamed")) w.world.on("GET", /\/commits\/[12]{40}$/u, () => ({ parents: [{ sha: "3".repeat(40) }], files: [{ filename: "new", previous_filename: "old" }] }))
    if (reason === "300 files") w.world.on("GET", /\/commits\/[12]{40}$/u, () => ({ parents: [{ sha: "3".repeat(40) }], files: Array.from({ length: 300 }, (_, i) => ({ filename: i ? `f${i}` : "source" })) }))
    if (reason === "cut off") w.world.more = route => /\/commits\/[12]{40}$/u.test(route)
    if (reason === "not descended") {
      w.forks.set(w.sha(17), "4".repeat(40))
      w.world.on("GET", /\/compare\/main\.\.\.0+11\?/u, () => ({ status: "diverged", base_commit: { sha: w.base.sha }, merge_base_commit: { sha: "4".repeat(40) }, files: [{ filename: "source" }] }))
      w.world.on("GET", /\/compare\/[12]{40}\.\.\.0+11\?per_page=1&page=1$/u, () => ({ merge_base_commit: { sha: "4".repeat(40) } }))
    }
    if (two) {
      w.history.unshift({ ...w.push(22, HEAD_B, "failure"), workflow_id: 2, name: "lint", path: ".github/workflows/lint.yml" }, { ...w.push(20, "3".repeat(40), "success"), workflow_id: 2, name: "lint", path: ".github/workflows/lint.yml" })
      w.world.on("GET", /\/actions\/runs\/22\/jobs/u, () => ({ total_count: 1, jobs: [job("lint", "failure")] }))
      w.world.on("GET", /\/commits\/2{40}$/u, () => ({ parents: [{ sha: HEAD_A }], files: [{ filename: "lint" }] }))
      w.world.on("GET", /\/compare\/1{40}\.\.\..*page=1$/u, () => ({ merge_base_commit: { sha: HEAD_A }, files: [] }))
    }
    assert.deepEqual((await w.poll()).errors, [], reason)
    assert.deepEqual(w.turn(), ["renamed back", "both workflows"].includes(reason) ? ["17/update-branch"] : [], reason)
  }
})

test("strict: judge the net rollback across intervening changes, not a discarded first revert", async () => {
  const w = await brokenLine()
  w.forks.set(w.sha(17), HEAD_B)
  w.edits.set(w.sha(17), ["other"])
  w.base.sha = "5".repeat(40)
  w.history.unshift(w.push(13, w.base.sha, "failure"))
  w.history[1].conclusion = "cancelled"
  w.world.on("GET", /\/compare\/1+\.\.\..*per_page=1&page=1$/u, () => ({ merge_base_commit: { sha: HEAD_A } }))
  w.world.on("GET", /\/compare\/main\.\.\.0+7/u, () => ({ status: "diverged", base_commit: { sha: w.base.sha }, merge_base_commit: { sha: HEAD_A },
    files: [{ filename: "source" }], commits: [{ parents: [{ sha: HEAD_A }], commit: { tree: { sha: "4".repeat(40) } } }] }))
  w.world.on("GET", /\/compare\/main\.\.\.0+8/u, () => ({ status: "diverged", base_commit: { sha: w.base.sha }, merge_base_commit: { sha: HEAD_B }, files: [{ filename: "docs" }] }))
  w.edits.set(w.sha(8), ["docs"])
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: an unrelated current check does not occupy the next repair turn", async () => {
  const w = await brokenLine({ mainGate: true })
  let reads = 0
  w.history[0].conclusion = "success"
  w.world.on("GET", /\/workflows\/ci\.yml\/runs/u, () => {
    if (++reads === 2) w.history[0].conclusion = "failure"
    return { workflow_runs: w.history }
  })
  w.pulls.get(7).head.sha = SHA
  w.candidate.status = "in_progress"
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: retries of a failed base do not release waiting heads until recovery, even with later arrivals", async () => {
  for (const step of [30, 45, 60]) {
    const w = await brokenLine()
    w.numbers.pop()
    w.history.splice(1, 1)
    await w.poll()
    let now = NOW + 5 * MIN
    for (const status of ["queued", "in_progress", "completed"]) {
      Object.assign(w.history[0], { status, conclusion: status === "completed" ? "cancelled" : null, run_attempt: 2 })
      assert.deepEqual((await w.poll(now)).errors, [])
      assert.deepEqual(w.turn(), [])
      now += step * SECOND
    }
    w.numbers.push(17)
    w.history[0].conclusion = "success"
    assert.deepEqual((await w.poll(now)).errors, [])
    assert.deepEqual(w.turn(), ["7/update-branch"])
  }
})

test("strict: find a required failure beyond unrelated workflows and an advisory-only predecessor", async () => {
  const w = await brokenLine()
  w.history[0].event = "workflow_dispatch"
  w.history[2].conclusion = "failure"
  w.world.on("GET", /\/actions\/runs\/10\/jobs/u, () => ({ total_count: 1, jobs: [job("budget", "failure")] }))
  w.world.more = route => route.includes("runs?branch=") && route.endsWith("page=1")
  w.world.on("GET", /\/actions\/runs\?branch=.*page=1$/u, () => ({ workflow_runs: Array.from({ length: 100 }, (_, i) => ({ ...w.history[0], id: 200 + i, name: "other", path: "other.yml", workflow_id: 2 })) }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: a newer base commit with no run coming still lets the repair go next, unless history was rewritten", async () => {
  for (const status of ["ahead", "diverged"]) {
    const w = await brokenLine()
    w.base.sha = "5".repeat(40)
    w.world.on("GET", /\/compare\/2+\.\.\.5+/u, () => ({ status }))
    assert.deepEqual((await w.poll()).errors, [], status)
    assert.deepEqual(w.turn(), status === "ahead" ? ["17/update-branch"] : [], status)
  }
})

test("strict: a commit whose run never finished since green is a suspect, and its revert can go next", async () => {
  const w = await brokenLine()
  w.history[1].conclusion = "cancelled"
  w.world.on("GET", /\/commits\/2{40}$/u, () => ({ parents: [{ sha: HEAD_A }], files: [{ filename: "docs" }] }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
})

test("strict: a skipped or cancelled run before the first red one does not stop the red commit's revert", async () => {
  for (const before of ["skipped", "cancelled"]) {
    const w = await brokenLine()
    w.base.sha = "5".repeat(40)
    w.history.unshift(w.push(13, w.base.sha, "failure"))
    w.history[2].conclusion = before
    w.world.on("GET", /\/actions\/runs\/11\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck", before === "skipped" ? "skipped" : "cancelled")] }))
    w.world.on("GET", /\/commits\/1{40}$/u, () => ({ parents: [{ sha: "3".repeat(40) }], files: [{ filename: "docs" }] }))
    w.world.on("GET", /\/commits\/2{40}$/u, () => ({ parents: [{ sha: HEAD_A }], files: [{ filename: "source" }] }))
    w.forks.set(w.sha(17), HEAD_B)
    w.world.on("GET", /\/compare\/1{40}\.\.\./u, route => ({ merge_base_commit: { sha: HEAD_A }, files: (w.edits.get(route.split("...")[1].split("?")[0]) ?? ["source"]).map(filename => ({ filename })) }))
    assert.deepEqual((await w.poll()).errors, [], before)
    assert.deepEqual(w.turn(), ["17/update-branch"], before)
  }
})

test("strict: other workflows' runs cannot bury a red base's failure or its last green run", async () => {
  for (const buried of ["failure", "green"]) {
    const w = await brokenLine()
    const cron = Array.from({ length: 100 }, (_, i) => ({ ...w.history[0], id: 300 + i, name: "deploy", path: "deploy.yml", workflow_id: 2, event: "schedule" }))
    w.world.more = route => route.includes("actions/runs?branch=") && !route.endsWith("page=4")
    w.world.on("GET", /\/actions\/runs\?branch=/u, route => {
      const page = Number(route.split("page=").at(-1))
      if (buried === "failure") return { workflow_runs: page < 4 ? cron : w.history }
      return { workflow_runs: page === 1 ? [w.history[0], w.history[1], ...cron.slice(2)] : page < 4 ? cron : [w.history[2]] }
    })
    assert.deepEqual((await w.poll()).errors, [], buried)
    assert.deepEqual(w.turn(), ["17/update-branch"], buried)
    assert.equal(w.world.reads.filter(read => read.route.includes("/actions/runs?branch=")).length, 3, buried)
  }
})

test("strict: a run whose jobs were all skipped is neither a failure on the base nor red on the head", async () => {
  const w = await brokenLine({ skippedPasses: true })
  w.history[0].conclusion = "skipped"
  w.history[1].conclusion = "success"
  w.world.on("GET", /\/actions\/runs\/12\/jobs/u, () => ({ total_count: 1, jobs: [job("typecheck", "skipped")] }))
  w.pulls.get(17).head.sha = SHA
  w.candidate.conclusion = "skipped"
  w.world.on("GET", /\/actions\/runs\/101\/jobs/u, () => ({ total_count: 2, jobs: [job("typecheck", "skipped"), job("budget", "skipped")] }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["7/update-branch", "17/merge"])
})

test("strict: a fork's failing pull request run is not the main gate's result", async () => {
  const w = await brokenLine({ mainGate: true })
  for (const run of w.history) run.conclusion = "success"
  const fork = run(20, { workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "pull_request", head_sha: "6".repeat(40), conclusion: "failure" })
  w.world.on("GET", /\/workflows\/ci\.yml\/runs/u, () => ({ workflow_runs: [fork, ...w.history] }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["7/update-branch"])
  assert.equal(w.world.reads.filter(read => read.route.includes("/actions/runs?branch=")).length, 1)
})

test("strict: a required workflow that never runs on the base costs a bounded read per poll", async () => {
  for (const forks of [false, true]) {
    const w = await brokenLine()
    w.world.more = route => (route.includes("actions/runs?branch=") || route.includes("/workflows/1/runs?")) && !route.endsWith("page=10")
    w.world.on("GET", /\/actions\/runs\?branch=/u, () => ({ workflow_runs: Array.from({ length: 100 }, (_, i) => ({ ...w.history[0], id: 200 + i, name: "deploy", path: "deploy.yml", workflow_id: 2 })) }))
    w.world.on("GET", /\/actions\/workflows\/1\/runs\?/u, () => ({ workflow_runs: forks ? Array.from({ length: 100 }, (_, i) => ({ ...w.history[0], id: 500 + i, event: "pull_request" })) : [] }))
    assert.deepEqual((await w.poll()).errors, [], String(forks))
    assert.deepEqual(w.turn(), ["7/update-branch"], String(forks))
    assert.equal(w.world.reads.filter(read => read.route.includes("/actions/runs?branch=")).length, 3, String(forks))
    assert.equal(w.world.reads.filter(read => read.route.includes("/workflows/1/runs?branch=")).length, 1, String(forks))
  }
})

test("strict: base reads stop at the first page that settles the base", async () => {
  for (const healthy of [false, true]) {
    const w = await brokenLine()
    if (healthy) for (const run of w.history) run.conclusion = "success"
    w.world.more = route => route.includes("actions/runs?branch=")
    assert.deepEqual((await w.poll()).errors, [], String(healthy))
    assert.deepEqual(w.turn(), [healthy ? "7/update-branch" : "17/update-branch"], String(healthy))
    assert.equal(w.world.reads.filter(read => read.route.includes("/actions/runs?branch=")).length, 1, String(healthy))
  }
})

test("strict: past the page cap, the gate's red run and a same-named workflow's green keep the search going in each workflow's own runs", async () => {
  for (const reason of ["gate run", "gate not required", "same name"]) {
    const w = await brokenLine({ mainGate: reason.startsWith("gate"), requiredWorkflows: reason === "gate not required" ? ["lint"] : ["ci"] })
    const cron = Array.from({ length: 100 }, (_, i) => ({ ...w.history[0], id: 300 + i, name: "deploy", path: "deploy.yml", workflow_id: 2, event: "schedule" }))
    const twin = { ...w.push(14, HEAD_B, "success"), workflow_id: 3, path: ".github/workflows/checks.yml" }
    w.world.more = route => route.includes("actions/runs?branch=") || (reason === "gate run" && route.includes("/workflows/1/runs?") && route.endsWith("page=1"))
    w.world.on("GET", /\/actions\/runs\?branch=/u, route => ({ workflow_runs: reason === "same name" && route.endsWith("page=1") ? [twin, w.history[0], w.history[1]] : cron }))
    w.world.on("GET", /\/actions\/workflows\?per_page=100$/u, () => ({ workflows: [{ id: 2, name: "deploy", path: "deploy.yml" }, { id: 1, name: "ci", path: ".github/workflows/ci.yml" }] }))
    w.world.on("GET", /\/actions\/workflows\/1\/runs\?/u, route => ({ workflow_runs: reason === "gate run" && route.endsWith("page=1") ? [] : w.history }))
    assert.deepEqual((await w.poll()).errors, [], reason)
    assert.deepEqual(w.turn(), ["17/update-branch"], reason)
    const reads = prefix => w.world.reads.filter(read => read.route.includes(prefix)).length
    assert.equal(reads("/workflows/1/runs?"), reason === "gate run" ? 2 : 1, reason)
    assert.equal(reads("/actions/workflows?per_page"), reason === "same name" ? 0 : 1, reason)
  }
})

test("strict: a failure the file check can't judge keeps the base red, and a gone file is read once", async () => {
  for (const reason of ["gate only", "not a file", "gone", "unreadable"]) {
    const w = await brokenLine({ mainGate: reason === "gate only", requiredWorkflows: reason === "gate only" ? ["lint"] : ["ci"] })
    // A gate with no required name, or a workflow that isn't a file (CodeQL, say), stays red even when a contents read finds nothing and a same-named workflow is green.
    if (reason === "not a file") {
      for (const run of w.history) run.path = "dynamic/ci"
      const twin = { ...w.push(14, HEAD_B, "success"), workflow_id: 3, path: ".github/workflows/checks.yml" }
      w.world.on("GET", /\/actions\/runs\?branch=main&/u, () => ({ workflow_runs: [twin, ...w.history] }))
    }
    const contents = /\/contents\/(?:\.github\/workflows\/ci\.yml|dynamic\/ci)\?ref=/u
    if (reason !== "unreadable") w.world.on("GET", contents, () => { throw Object.assign(new Error("Not Found"), { status: 404 }) })
    if (reason === "unreadable") w.world.on("GET", contents, () => { throw Object.assign(new Error("Bad Gateway"), { status: 502 }) })
    const { errors } = await w.poll()
    assert.equal(errors.length, reason === "unreadable" ? 1 : 0, reason)
    assert.deepEqual(w.turn(), reason === "unreadable" ? [] : ["17/update-branch"], reason)
    if (reason !== "gone") continue
    assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
    assert.equal(w.world.reads.filter(read => contents.test(read.route)).length, 1, "a file gone at a commit stays gone")
  }
})

test("strict: a head whose comparison with the base has no known status waits for another", async () => {
  const w = await serialLine()
  w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "unknown" }))
  assert.deepEqual((await w.poll(NOW)).errors, [])
  assert.deepEqual(w.updates(), [])
  assert.equal(w.state("pages merge").prs["7"].waitingOn[0], "another comparison with main because its tip could not be verified")
})

test("strict: a main gate that turns green during a poll gives the line another look", async () => {
  const w = await brokenLine({ mainGate: true })
  w.pulls.get(17).head.sha = SHA
  let calls = 0
  const green = w.push(13, HEAD_B, "success")
  w.world.on("GET", /\/workflows\/ci\.yml\/runs/u, () => ({ workflow_runs: calls++ ? [green, ...w.history] : w.history }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), [], "the repair is judged again rather than merged on a stale answer")
  assert.ok(w.state("pages merge").prs[17].waitingOn.includes("another look because the main workflow changed"))
})

test("strict: an advisory failure does not interrupt ordinary update order", async () => {
  const w = await brokenLine()
  w.world.on("GET", /\/actions\/runs\/12\/jobs/u, () => ({ total_count: 1, jobs: [job("budget", "failure")] }))
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["7/update-branch"])
})

test("strict: a shared repair turn needs admission, including a fresh base and hold check", async () => {
  for (const race of ["none", "base", "hold", "new failure", "recovered", "advanced"]) {
    const w = await brokenLine({ shared: true, contend(before, next) {
      if (race === "new failure" && next.serial?.number === 7 && next.pulls[7]?.pending) w.history[0].conclusion = "failure"
      if (next.serial?.number !== 17 || !next.pulls[17]?.pending) return
      if (race === "recovered") w.history[0].conclusion = "success"
      if (race === "advanced") {
        w.base.sha = "5".repeat(40)
        w.history.unshift(w.push(13, w.base.sha, "success"))
      }
      if (race === "base") w.base.sha = "5".repeat(40)
      if (race === "hold") {
        w.world.pull(17, { ...w.pulls.get(17), comments: 1 })
        w.world.on("GET", /\/issues\/17\/comments/u, () => [waitComment("Waiting on review")])
      }
    } })
    if (race === "new failure") w.history[0].conclusion = "success"
    if (race === "advanced") {
      w.numbers.push(18)
      w.world.pull(18, { base: w.base, head: { sha: w.sha(18), ref: "later", repo: w.base.repo } })
    }
    assert.deepEqual((await w.poll()).errors, [], race)
    assert.deepEqual(w.turn(), ["none", "new failure"].includes(race) ? ["17/update-branch"] : [], race)
    if (race === "none") {
      assert.deepEqual((await w.cold(NOW + MIN)).errors, [])
      assert.deepEqual(w.turn(), ["17/update-branch"])
    }
    if (race === "recovered" || race === "advanced") {
      assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
      assert.deepEqual(w.turn(), ["7/update-branch"])
    }
  }
})

test("strict: losing admission during recovery cannot cost the oldest its place", async () => {
  let race = false
  const w = await brokenLine({ shared: true, contend(before, next) {
    if (race && next.serial?.number === 7) w.history[0].conclusion = "failure"
  } })
  w.numbers.pop()
  assert.deepEqual((await w.poll()).errors, [])
  race = true
  w.history[0].conclusion = "success"
  assert.deepEqual((await w.poll(NOW + 5 * MIN)).errors, [])
  assert.deepEqual(w.turn(), [])
  race = false
  w.history[0].conclusion = "success"
  assert.deepEqual((await w.poll(NOW + 5 * MIN + 30 * SECOND)).errors, [])
  assert.deepEqual(w.turn(), ["7/update-branch"])
})

/** Two labelled pull requests behind main; `update` gives #7 its updated head (all "c"), whose ci run has `jobs`. */
async function serialLine(strict = {}, relay = {}) {
  const w = await setup([{ ...STRICT_RELAY, ...relay, strict: { ...STRICT, ...strict } }])
  strictWorld(w.world, { compare: "behind" })
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [{ number: 7, pull_request: {} }, { number: 9, pull_request: {} }])
  w.world.pull(9)
  w.world.on("PUT", /\/pulls\/9\/update-branch$/u, () => ({ ok: true, status: 202, body: { message: "Updating pull request branch." } }))
  const update = (jobs, status = "in_progress") => {
    w.world.pull(7, { head: { sha: "c".repeat(40), ref: "feature/x", repo: { full_name: "o/pages" } } })
    w.world.on("GET", /\/compare\/main\.\.\.c+/u, () => ({ status: "ahead" }))
    w.world.on("GET", /\/actions\/runs\?head_sha=c+/u, () => ({ total_count: 1, workflow_runs: [{ id: 103, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status, conclusion: status === "completed" ? "success" : null, run_number: 6 }] }))
    w.world.on("GET", /\/commits\/c+\/check-runs/u, () => ({ total_count: 0, check_runs: [] }))
    w.world.on("GET", /\/commits\/c+\/status/u, () => ({ state: "pending", total_count: 0, statuses: [] }))
    w.world.on("GET", /\/actions\/runs\/103\/jobs/u, () => ({ total_count: jobs.length, jobs }))
  }
  return { ...w, update, updates: () => w.world.writes.map((write) => write.route).filter((route) => route.endsWith("/update-branch")).map((route) => Number(route.split("/").at(-2))) }
}

test("strict: the oldest pull request keeps its place while its updated head is being checked, so a merge restarts one set of checks", async () => {
  const w = await serialLine()
  await w.poll(NOW)
  await w.poll(NOW + MIN)
  assert.deepEqual(w.updates(), [7], "the next poll does not update #9 before GitHub publishes #7's new head")
  w.update([job("typecheck", null, "in_progress")])
  await w.poll(NOW + 5 * MIN)
  await w.poll(NOW + 10 * MIN)
  assert.deepEqual(w.updates(), [7], "#9 waits for #7's checks")
  assert.match(w.state("pages merge").prs["9"].waitingOn[0], /^queued behind #7: /u)
})

test("strict: a head that turns red gives its place in line to the next one", async () => {
  const w = await serialLine()
  await w.poll(NOW)
  w.update([job("typecheck", "failure"), job("npm test (ubuntu-latest, 1/2)", null, "in_progress")])
  await w.poll(NOW + 5 * MIN)
  assert.deepEqual(w.updates(), [7, 9])
})

test("strict: the current queued rerun owns the turn, not its earlier failure", async () => {
  const w = await serialLine()
  await w.poll()
  w.update([job("typecheck")], "completed")
  const checks = [{ ...check("typecheck", "failure"), id: 1, started_at: new Date(NOW).toISOString() }, { ...check("typecheck", null, "queued"), id: 2 }, ...GREEN.slice(1)]
  w.world.on("GET", /\/commits\/c+\/check-runs/u, () => ({ total_count: checks.length, check_runs: checks }))
  assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
  assert.deepEqual(w.updates(), [7])
  checks[1] = { ...check("typecheck", "failure"), id: 2 }
  assert.deepEqual((await w.poll(NOW + 2 * MIN)).errors, [])
  assert.deepEqual(w.updates(), [7, 9])
})

test("strict: two pull requests that each pass alone but break together: the second is checked with the first in main, and does not merge", async () => {
  const w = await setup([STRICT_RELAY])
  strictWorld(w.world)
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [{ number: 7, pull_request: {} }, { number: 9, pull_request: {} }])
  // Both heads are green. #9's stops holding main the moment #7 merges, and with #7 in it its job fails.
  w.world.pull(9, { head: { sha: "b".repeat(40), ref: "feature/y", repo: { full_name: "o/pages" } } })
  const jobs = (sha, id, list) => {
    w.world.on("GET", new RegExp(`/actions/runs\\?head_sha=${sha[0]}+`, "u"), () => ({ total_count: 1, workflow_runs: [{ id, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status: "completed", conclusion: "success", run_number: id }] }))
    w.world.on("GET", new RegExp(`/actions/runs/${id}/jobs`, "u"), () => ({ total_count: list.length, jobs: list }))
    w.world.on("GET", new RegExp(`/commits/${sha[0]}+/check-runs`, "u"), () => ({ total_count: GREEN.length, check_runs: GREEN }))
    w.world.on("GET", new RegExp(`/commits/${sha[0]}+/status`, "u"), () => ({ state: "pending", total_count: 0, statuses: [] }))
  }
  jobs("b".repeat(40), 201, [job("typecheck")])
  const merges = () => w.world.writes.filter((write) => write.method === "PUT" && write.route.endsWith("/merge")).map((write) => write.route)
  w.world.on("GET", /\/compare\/main\.\.\.b+/u, () => ({ status: merges().length ? "diverged" : "ahead" }))
  w.world.on("PUT", /\/pulls\/9\/merge$/u, () => ({ ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }))
  w.world.on("PUT", /\/pulls\/9\/update-branch$/u, () => ({ ok: true, status: 202, body: {} }))
  await w.poll(NOW)
  assert.deepEqual(merges(), ["/repos/o/pages/pulls/7/merge"])
  assert.match(w.state("pages merge").prs["9"].waitingOn[0], /^updated branch to main/u)

  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [{ number: 9, pull_request: {} }])
  w.world.pull(9, { head: { sha: "d".repeat(40), ref: "feature/y", repo: { full_name: "o/pages" } } })
  w.world.on("GET", /\/compare\/main\.\.\.d+/u, () => ({ status: "ahead" }))
  jobs("d".repeat(40), 202, [job("typecheck", "failure")])
  await w.poll(NOW + 25 * MIN)
  assert.deepEqual(merges(), ["/repos/o/pages/pulls/7/merge"], "#9 never merges")
  assert.ok(w.state("pages merge").prs["9"].waitingOn.includes("ci job typecheck finished failure"))
})

test("strict: a check that never answers gives the place in line up after an hour", async () => {
  const w = await serialLine()
  await w.poll(NOW)
  w.update([job("typecheck", null, "queued")])
  await w.poll(NOW + 5 * MIN)
  await w.poll(NOW + 60 * MIN)
  assert.deepEqual(w.updates(), [7])
  await w.poll(NOW + 70 * MIN)
  assert.deepEqual(w.updates(), [7, 9])
})

test("strict: the place in line passes on once its holder merges, and nobody holds one with serial off", async () => {
  const w = await serialLine()
  await w.poll(NOW)
  w.update([job("typecheck")], "completed")
  w.world.on("GET", /\/commits\/c+\/check-runs/u, () => ({ total_count: GREEN.length, check_runs: GREEN }))
  await w.poll(NOW + 30 * MIN)
  assert.equal(w.state("pages merge").prs["7"].status, "merged")
  await w.poll(NOW + 35 * MIN)
  assert.deepEqual(w.updates(), [7, 9])

  const together = await serialLine({ serial: false })
  await together.poll(NOW)
  assert.deepEqual(together.updates(), [7, 9])
})

const FIX_TITLE = "Fixes main: revert the change that broke lint"

/** #7 and the younger #9 are both behind their base. #9 says it fixes `base`, by `title` or `labels`, and the open list says so too; `older` is #7's title. */
function saysFix(w, { title = FIX_TITLE, labels = [], base = "main", older = "Add a page" } = {}) {
  const named = [{ name: "merge-when-green" }, ...labels.map((name) => ({ name }))]
  w.world.on("GET", /\/pulls\?state=open&per_page=100$/u, () => [{ number: 9, title, labels: named, base: { ref: base } }, { number: 7, title: older, labels: [{ name: "merge-when-green" }], base: { ref: "main" } }])
  w.world.pull(9, { title, labels: named, base: { ref: base, sha: HEAD_A, repo: { full_name: "o/pages" } } })
  w.world.on("GET", new RegExp(`/compare/${base}\\.\\.\\.a+`, "u"), () => ({ status: "behind" }))
}

const redMainRun = (w) => w.world.on("GET", /\/workflows\/ci\.yml\/runs\?branch=main/u, () => ({ workflow_runs: [{ id: 9, status: "completed", conclusion: "failure", html_url: "https://github.test/runs/9" }] }))
// What a strict relay reads of its base: the newest completed runs on it, newest first, after a red run of a workflow it doesn't require.
const baseRuns = (w, ...conclusions) => baseRunsOf(w, "main", ...conclusions)
const baseRunsOf = (w, base, ...conclusions) => w.world.on("GET", new RegExp(`/actions/runs\\?branch=${base}&`, "u"), () => ({ workflow_runs: [{ id: 299, name: "docs", path: ".github/workflows/docs.yml", status: "completed", conclusion: "failure" }, ...conclusions.map((conclusion, at) => ({ id: 300 + at, name: "ci", path: ".github/workflows/ci.yml", status: "completed", conclusion }))] }))

/** Gives `number` the head `letter`, as an update does, with ci run `id` and its `jobs`; `status` completed makes its checks green. */
function headOf(w, number, letter, id, jobs, status = "in_progress", extra = {}) {
  w.world.pull(number, { head: { sha: letter.repeat(40), ref: `feature/${number}`, repo: { full_name: "o/pages" } }, ...extra })
  w.world.on("GET", new RegExp(`/compare/main\\.\\.\\.${letter}+`, "u"), () => ({ status: "ahead" }))
  w.world.on("GET", new RegExp(`/actions/runs\\?head_sha=${letter}+`, "u"), () => ({ total_count: 1, workflow_runs: [{ id, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status, conclusion: status === "completed" ? "success" : null, run_number: id }] }))
  w.world.on("GET", new RegExp(`/actions/runs/${id}/jobs`, "u"), () => ({ total_count: jobs.length, jobs }))
  w.world.on("GET", new RegExp(`/commits/${letter}+/check-runs`, "u"), () => (status === "completed" ? { total_count: GREEN.length, check_runs: GREEN } : { total_count: 0, check_runs: [] }))
  w.world.on("GET", new RegExp(`/commits/${letter}+/status`, "u"), () => ({ state: "pending", total_count: 0, statuses: [] }))
}

/** brokenLine's open pull request list, with #8 a second proven rollback; `claim` gives #17 the `fixes-main` label or `title`. */
function claimedLine(w, { claim = false, title = "A change" } = {}) {
  w.forks.set(w.sha(8), HEAD_A)
  w.edits.set(w.sha(8), [])
  w.pulls.get(17).title = title
  w.world.pull(17, w.pulls.get(17))
  w.world.on("GET", /\/pulls\?state=open&per_page=100$/u, () => w.numbers.map((number) => ({
    number, title: w.pulls.get(number).title, base: { ref: "main" },
    labels: [{ name: "merge-when-green" }, ...(claim && number === 17 ? [{ name: "fixes-main" }] : [])],
  })))
}

test("strict: while main is red, a younger proven rollback that says it fixes main is brought up to date before an older one, and a body that says it reverts earns nothing", async () => {
  for (const mainGate of [false, true]) {
    const claimed = await brokenLine({ mainGate })
    claimedLine(claimed, { claim: true })
    assert.deepEqual((await claimed.poll()).errors, [])
    assert.deepEqual(claimed.turn(), ["17/update-branch"], `mainGate ${mainGate}`)
    const prs = claimed.state("pages merge").prs
    assert.equal(prs[8].waitingOn[0], "queued behind #17: it fixes the red main, so it is brought up to date first")
    assert.match(prs[7].waitingOn[0], /main.*ci.*failed; waiting for a repair/u, "#7's body claims a revert it doesn't prove")

    // With no claim, or a title that only mentions one, the oldest proven rollback goes first.
    const unclaimed = await brokenLine({ mainGate })
    claimedLine(unclaimed, { title: "Tidy the readme, which mentions fixes main: twice" })
    assert.deepEqual((await unclaimed.poll()).errors, [])
    assert.deepEqual(unclaimed.turn(), ["8/update-branch"], `mainGate ${mainGate}`)
    assert.match(unclaimed.state("pages merge").prs[17].waitingOn[0], /^queued behind #8: the oldest labelled/u)
  }

  // Two fixes keep their order between them.
  const both = await brokenLine()
  claimedLine(both, { claim: true })
  both.pulls.get(8).title = "Fixes main: restore the source"
  both.world.pull(8, both.pulls.get(8))
  assert.deepEqual((await both.poll()).errors, [])
  assert.deepEqual(both.turn(), ["8/update-branch"])
  assert.equal(both.state("pages merge").prs[17].waitingOn[0], "queued behind #8: it fixes the red main, so it is brought up to date first")
})

/** Gives brokenLine's `numbers` a claim to fix main, by title or the `fixes-main` label; none of them reverts what broke it. */
function forwardFix(w, numbers, claim = "title") {
  for (const number of numbers) {
    const pull = w.pulls.get(number)
    if (claim === "title") pull.title = "Fixes main: make typecheck pass again"
    else pull.labels = [{ name: "merge-when-green" }, { name: "fixes-main" }]
    w.world.pull(number, pull)
  }
  w.world.on("GET", /\/pulls\?state=open&per_page=100$/u, () => w.numbers.map((number) => ({
    number, title: w.pulls.get(number).title, base: { ref: "main" }, labels: w.pulls.get(number).labels ?? [{ name: "merge-when-green" }],
  })))
}

test("strict: while main is red, a forward fix that says so is brought up to date first, one at a time, and the rest keep waiting", async () => {
  for (const [mainGate, claim] of [[false, "title"], [false, "label"], [true, "title"]]) {
    const w = await brokenLine({ mainGate })
    forwardFix(w, [12], claim)
    assert.deepEqual((await w.poll()).errors, [])
    assert.deepEqual(w.turn(), ["12/update-branch"], `${claim}, mainGate ${mainGate}`)
    const prs = w.state("pages merge").prs
    assert.equal(prs[17].waitingOn[0], "queued behind #12: it fixes the red main, so it is brought up to date first")
    for (const number of [7, 13]) assert.match(prs[number].waitingOn[0], /main.*ci.*failed; waiting for a repair/u)
    assert.equal(prs[12].update.repair, undefined, "an update isn't a proven rollback")
    assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
    assert.deepEqual(w.turn(), ["12/update-branch"], "the same head is not updated twice, and nobody else is")
  }

  // Two forward fixes go one at a time, oldest first.
  const two = await brokenLine()
  forwardFix(two, [12, 13])
  assert.deepEqual((await two.poll()).errors, [])
  assert.deepEqual(two.turn(), ["12/update-branch"])
  assert.equal(two.state("pages merge").prs[13].waitingOn[0], "queued behind #12: it fixes the red main, so it is brought up to date first")
  // #12's updated head is published, and branch rules call it blocked while its checks run: it keeps the front.
  headOf(two, 12, "e", 112, [job("typecheck", null, "in_progress")], "in_progress", { title: two.pulls.get(12).title, base: two.base, mergeable_state: "blocked" })
  assert.deepEqual((await two.poll(NOW + 5 * MIN)).errors, [])
  assert.deepEqual(two.turn(), ["12/update-branch"], "#13 waits while #12 is checked")
  assert.equal(two.state("pages merge").prs[12].inLine, true)

  // A shared journal admits the fix's update on the red base too.
  const shared = await brokenLine({ shared: true })
  shared.numbers.pop()
  forwardFix(shared, [12])
  assert.deepEqual((await shared.poll()).errors, [])
  assert.deepEqual(shared.turn(), ["12/update-branch"])
})

test("strict: with main green, or with no claim to fix it, the line stays oldest first", async () => {
  const green = await serialLine()
  saysFix(green)
  await green.poll(NOW)
  assert.deepEqual(green.updates(), [7])
  assert.match(green.state("pages merge").prs["9"].waitingOn[0], /^queued behind #7: the oldest labelled/u)

  const greenBase = await serialLine({}, { requireMainWorkflowGreen: undefined })
  saysFix(greenBase, { labels: ["fixes-main"] })
  baseRuns(greenBase, "cancelled", "success", "failure")
  await greenBase.poll(NOW)
  assert.deepEqual(greenBase.updates(), [7])

  // A red main says nothing of another base, where the required workflow hasn't run: #9 is updated there as any other, and #7 waits for main's repair.
  const otherBase = await serialLine()
  saysFix(otherBase, { title: "Fixes stack: revert the change that broke lint", base: "stack" })
  redMainRun(otherBase)
  baseRunsOf(otherBase, "stack")
  await otherBase.poll(NOW)
  assert.deepEqual(otherBase.updates(), [9])
  assert.match(otherBase.state("pages merge").prs["7"].waitingOn[0], /waiting for a repair/u)
  assert.doesNotMatch(otherBase.state("pages merge").prs["9"].waitingOn[0], /fixes the red/u)

  // A base whose runs can't be read is taken as not red.
  const unread = await serialLine({}, { requireMainWorkflowGreen: undefined })
  saysFix(unread, { labels: ["fixes-main"] })
  unread.world.on("GET", /\/actions\/runs\?branch=main&status=completed/u, () => { throw Object.assign(new Error("Bad Gateway"), { status: 502 }) })
  await unread.poll(NOW)
  assert.deepEqual(unread.updates(), [7])
})

test("strict: a fix for a red main takes the front from an older pull request being checked, and still merges only on its own green checks", async () => {
  const w = await brokenLine()
  claimedLine(w)
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["8/update-branch"])
  // The relay's update of #8 publishes and its checks run.
  const published = (number, head, status) => {
    w.pulls.get(number).head.sha = head
    w.world.pull(number, w.pulls.get(number))
    w.world.on("GET", new RegExp(`/compare/main\\.\\.\\.${head}`, "u"), () => ({ status: "ahead", base_commit: { sha: HEAD_B }, merge_base_commit: { sha: HEAD_B }, files: [{ filename: "source" }] }))
    w.world.on("GET", new RegExp(`/commits/${head}$`, "u"), () => ({ parents: [{ sha: w.sha(number) }, { sha: HEAD_B }] }))
    w.world.on("GET", new RegExp(`/actions/runs\\?head_sha=${head}`, "u"), () => ({ total_count: 1, workflow_runs: [{ ...w.push(104 + number, head, status === "completed" ? "success" : null), status }] }))
    w.world.on("GET", new RegExp(`/actions/runs/${104 + number}/jobs`, "u"), () => ({ total_count: 1, jobs: [job("typecheck", status === "completed" ? "success" : null, status)] }))
    w.world.on("GET", new RegExp(`/commits/${head}/check-runs`, "u"), () => (status === "completed" ? { total_count: GREEN.length, check_runs: GREEN } : { total_count: 0, check_runs: [] }))
  }
  published(8, "d".repeat(40), "in_progress")
  assert.deepEqual((await w.poll(NOW + 5 * MIN)).errors, [])
  assert.equal(w.state("pages merge").prs[8].inLine, true)

  claimedLine(w, { claim: true })
  assert.deepEqual((await w.poll(NOW + 10 * MIN)).errors, [])
  assert.deepEqual(w.turn(), ["8/update-branch", "17/update-branch"])
  assert.equal(w.state("pages merge").prs[8].inLine, undefined, "#8 gives up its place")

  published(17, "e".repeat(40), "in_progress")
  const merges = () => w.turn().filter((route) => route.endsWith("/merge"))
  assert.deepEqual((await w.poll(NOW + 15 * MIN)).errors, [])
  assert.deepEqual(merges(), [], "the fix waits for its own checks")
  assert.equal(w.state("pages merge").prs[17].inLine, true)
  assert.deepEqual(w.turn(), ["8/update-branch", "17/update-branch"], "#8 is not updated again while the fix holds the front")

  published(17, "e".repeat(40), "completed")
  assert.deepEqual((await w.poll(NOW + 30 * MIN)).errors, [])
  assert.deepEqual(merges(), ["17/merge"])
})

test("strict: a pull request list an earlier version saved as bare numbers is read again, so a fix is still known", async () => {
  const w = await serialLine()
  saysFix(w)
  assert.deepEqual((await w.poll(NOW)).errors, [])
  const saved = w.state("pages merge")
  const route = "/repos/o/pages/pulls?state=open&per_page=100"
  saved.cache[route].value = [9, 7]
  writeFileSync(w.paths.state, JSON.stringify({ "pages merge": saved }))
  redMainRun(w)
  assert.deepEqual((await w.poll(NOW + MIN)).errors, [])
  assert.equal(w.state("pages merge").cache[route].value[0].title, FIX_TITLE)
  // The fix is updated onto the red main ahead of #7, whose update is still being published.
  assert.deepEqual(w.updates(), [7, 9])
  assert.match(w.state("pages merge").prs["9"].waitingOn[0], /^updated branch to main/u)
})

test("strict: a fix whose checks never answer still gives up the front after an hour and goes behind", async () => {
  const w = await brokenLine()
  claimedLine(w, { claim: true })
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
  // The relay's update of #17 publishes, and its checks never start.
  w.pulls.get(17).head.sha = SHA
  w.candidate.status = "queued"
  w.candidate.conclusion = null
  w.world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead", base_commit: { sha: HEAD_B }, merge_base_commit: { sha: HEAD_B }, files: [{ filename: "source" }] }))
  w.world.on("GET", /\/commits\/a{40}$/u, () => ({ parents: [{ sha: w.sha(17) }, { sha: HEAD_B }] }))
  w.world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 0, check_runs: [] }))
  for (const minutes of [5, 60]) assert.deepEqual((await w.poll(NOW + minutes * MIN)).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch"])
  assert.deepEqual((await w.poll(NOW + 70 * MIN)).errors, [])
  assert.deepEqual(w.turn(), ["17/update-branch", "8/update-branch"])
  assert.deepEqual((await w.poll(NOW + 75 * MIN)).errors, [])
  const prs = w.state("pages merge").prs
  assert.equal(prs[17].lapsed, true)
  assert.equal(prs[17].inLine, undefined)
  assert.equal(prs[8].inLine, true, "a lapsed fix does not take the front back")
})

/** A serial queue over time: each pull request starts behind main, its checks take ten minutes once its head holds main, and every merge moves main. */
async function lineOverTime({ numbers, minutes, step = 30 * SECOND, never = [], arrive = () => {}, extra = () => [], unsure = () => false, rules = false, conflicts = () => false }) {
  const w = await setup([{ name: "pages merge", type: "merge-when-green", repo: "o/pages", method: "merge", requiredChecks: ["typecheck"], strict: { requiredWorkflows: ["ci"], advisoryJobs: ["budget"] } }])
  w.world.on("GET", /\/issues\/\d+\/comments\?/u, () => [])
  w.world.on("GET", /\/actions\/runs\?branch=main&/u, () => ({ workflow_runs: [] }))
  let now = NOW
  let main = 1
  let made = 0
  const events = []
  const pulls = new Map()
  const newHead = () => (made += 1).toString(16).padStart(40, "0")
  const add = (number) => pulls.set(number, { number, sha: newHead(), holds: 0, started: 0 })
  const byHead = (route) => [...pulls.values()].find((pull) => route.includes(pull.sha))
  const byNumber = (route) => pulls.get(Number(/\/pulls\/(\d+)/u.exec(route)[1]))
  const outcome = (pull) => (never.includes(pull.number) ? ["queued", null] : now - pull.started >= 10 * MIN ? ["completed", "success"] : ["in_progress", null])
  numbers.forEach(add)
  const shape = (pull) => ({ state: "open", draft: false, mergeable: unsure(pull.number) ? null : true, mergeable_state: unsure(pull.number) ? "unknown" : rules && pull.started && outcome(pull)[0] !== "completed" ? "blocked" : "clean", commits: 1, comments: 0, labels: [{ name: "merge-when-green" }], title: "A change", body: "", head: { sha: pull.sha, ref: `b${pull.number}`, repo: { full_name: "o/pages" } }, base: { ref: "main", repo: { full_name: "o/pages" } } })
  w.world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [...pulls.keys()].map((number) => ({ number, pull_request: {} })))
  w.world.on("GET", /\/pulls\?state=open/u, () => [...pulls.keys()].map((number) => ({ number, labels: [{ name: "merge-when-green" }] })))
  w.world.on("GET", /\/pulls\/\d+$/u, (route) => shape(byNumber(route)))
  w.world.on("GET", /\/compare\/main\.\.\./u, (route) => ({ status: byHead(route).holds === main ? "ahead" : "diverged" }))
  w.world.on("GET", /\/actions\/runs\?head_sha=/u, (route) => {
    const [status, conclusion] = outcome(byHead(route))
    return { total_count: 1, workflow_runs: [{ id: Number.parseInt(byHead(route).sha, 16), workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", status, conclusion, run_number: 1 }] }
  })
  w.world.on("GET", /\/actions\/runs\/\d+\/jobs/u, (route) => {
    const id = Number(/runs\/(\d+)/u.exec(route)[1])
    const [status, conclusion] = outcome([...pulls.values()].find((pull) => Number.parseInt(pull.sha, 16) === id))
    return { total_count: 1, jobs: [job("typecheck", conclusion, status)] }
  })
  w.world.on("GET", /\/commits\/[0-9a-f]+\/check-runs/u, (route) => {
    const [status, conclusion] = outcome(byHead(route))
    const runs = [{ id: 9, name: "typecheck", status, conclusion, started_at: new Date(now).toISOString() }, ...extra(byHead(route).number)]
    return { total_count: runs.length, check_runs: runs }
  })
  w.world.on("GET", /\/commits\/[0-9a-f]+\/status/u, () => ({ state: "pending", total_count: 0, statuses: [] }))
  w.world.on("PUT", /\/pulls\/\d+\/update-branch$/u, (route) => {
    const pull = byNumber(route)
    if (conflicts(pull.number)) return { ok: false, status: 422, body: { message: "merge conflict between base and head" } }
    if (pull.started && outcome(pull)[0] === "in_progress") events.push(`restart ${pull.number}`)
    Object.assign(pull, { sha: newHead(), holds: main, started: now })
    events.push(`update ${pull.number}`)
    return { ok: true, status: 202, body: {} }
  })
  w.world.on("PUT", /\/pulls\/\d+\/merge$/u, (route) => {
    const pull = byNumber(route)
    if (unsure(pull.number, true)) return { ok: false, status: 405, body: { message: "not mergeable yet" } }
    events.push(pull.holds === main ? `merge ${pull.number}` : `untested merge ${pull.number}`)
    pulls.delete(pull.number)
    main += 1
    return { ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }
  })
  w.world.on("POST", /\/comments$/u, () => ({ ok: true, status: 201, body: { id: 55 } }))
  w.world.on("PATCH", /\/comments\//u, () => ({ ok: true, status: 200, body: { id: 55 } }))
  for (; now < NOW + minutes * MIN; now += step) {
    arrive((now - NOW) / MIN, (number) => { if (!pulls.has(number) && !events.includes(`merge ${number}`)) add(number) }, pulls, newHead)
    assert.deepEqual((await w.poll(now)).errors, [])
  }
  return events
}

test("strict: a lower number labelled while others wait is next, whatever keeps arriving behind it", async () => {
  for (const step of [30 * SECOND, 45 * SECOND, 60 * SECOND]) {
    const events = await lineOverTime({
      numbers: [9, 11], minutes: 60, step,
      arrive: (minute, add) => { if (minute >= 12) add(7); if (minute >= 8 && Math.floor(minute) % 8 === 0) add(11 + 2 * Math.floor(minute / 8)) },
    })
    assert.deepEqual(events.slice(0, 6), ["update 9", "merge 9", "update 11", "merge 11", "update 7", "merge 7"], `polling every ${step / SECOND} s`)
    assert.deepEqual(events.filter((event) => /restart|untested/u.test(event)), [])
  }
})

test("strict: one whose checks never start costs the line one hour, then waits behind the others", async () => {
  const events = await lineOverTime({ numbers: [7, 9, 11], minutes: 200, never: [7], arrive: (minute, add) => { if (minute >= 100) add(13) } })
  assert.deepEqual(events, ["update 7", "update 9", "merge 9", "update 11", "merge 11", "update 7", "update 13", "merge 13", "update 7"])
})

test("strict: a push to one that lost its place puts it back in number order, even after a refused update", async () => {
  const never = [7]
  let conflict = false
  let pushed = false
  const events = await lineOverTime({
    numbers: [7, 9, 11], minutes: 180, never, conflicts: (number) => conflict && number === 7,
    arrive: (minute, add, pulls, newHead) => {
      if (minute >= 62 && !pushed) conflict = true
      if (minute >= 64 && Math.floor(minute) % 8 === 0) add(13 + 2 * Math.floor((minute - 64) / 8))
      if (minute >= 100 && !pushed) {
        pushed = true
        conflict = false
        never.length = 0
        pulls.get(7).sha = newHead()
        pulls.get(7).holds = 0
      }
    },
  })
  const merged = events.filter((event) => event.startsWith("merge "))
  assert.ok(merged.indexOf("merge 7") >= 0 && merged.indexOf("merge 7") <= 5, merged.join(", "))
})

test("strict: where branch rules require the checks, a head they call blocked while it is checked keeps its place", async () => {
  // A red check the config calls advisory doesn't cost the place either.
  const advisory = [{ id: 3, name: "budget", status: "completed", conclusion: "failure", started_at: "2026-01-01T00:00:00Z" }]
  const events = await lineOverTime({ numbers: [7, 9, 11, 13], minutes: 60, step: MIN, rules: true, extra: () => advisory })
  assert.deepEqual(events, [7, 9, 11, 13].flatMap((number) => [`update ${number}`, `merge ${number}`]))
})

test("strict: an attempt a rerun replaced, and a merge GitHub is still working out, do not cost the front its place", async () => {
  const replaced = [{ id: 1, name: "typecheck", status: "completed", conclusion: "failure", started_at: "2020-01-01T00:00:00Z" }]
  const expected = ["update 7", "merge 7", "update 9", "merge 9"]
  assert.deepEqual(await lineOverTime({ numbers: [7, 9], minutes: 30, step: MIN, extra: (number) => (number === 7 ? replaced : []) }), expected)
  let refusals = 0
  const unsure = (number, merging = false) => {
    if (number !== 7 || refusals > 1) return false
    if (merging) refusals += 1
    return true
  }
  assert.deepEqual(await lineOverTime({ numbers: [7, 9], minutes: 30, step: MIN, unsure }), expected)
})

test("strict: a repository's own list of merge checks holds the place in line too", async () => {
  const w = await serialLine()
  w.world.on("GET", /\/contents\/\.github\/merge-checks\.json/u, () => ({ encoding: "base64", content: Buffer.from(JSON.stringify({ required: ["typecheck"] })).toString("base64") }))
  await w.poll(NOW)
  w.update([])
  await w.poll(NOW + 5 * MIN)
  assert.deepEqual(w.updates(), [7])
})

test("strict: a conflict from update-branch is reported once and not retried for that head", async () => {
  const w = await setup([STRICT_RELAY])
  strictWorld(w.world, { compare: "diverged" })
  w.world.on("PUT", /\/pulls\/7\/update-branch$/u, () => ({ ok: false, status: 422, body: { message: "merge conflict between base and head" } }))
  await w.poll(NOW)
  await w.poll(NOW + 5 * MIN)
  assert.equal(prWrites(w.world).length, 1)
  assert.match(w.state("pages merge").prs["7"].waitingOn[0], /could not update the branch to main \(merge conflict between base and head\)/u)
})

test("strict: a pull request GitHub's branch rules call behind is updated too, and a head already current is not", async () => {
  const behind = await setup([STRICT_RELAY])
  strictWorld(behind.world, { compare: "behind" })
  behind.world.pull(7, { mergeable_state: "behind" })
  await behind.poll()
  assert.equal(prWrites(behind.world).length, 1)
  const current = await setup([STRICT_RELAY])
  strictWorld(current.world, { compare: "identical" })
  await current.poll()
  assert.equal(current.world.writes.some((write) => write.route.endsWith("/update-branch")), false)
})

test("strict: edge cases: no ci run yet, no jobs, a long job list, advisory jobs still running or skipped, and no currency check", async () => {
  const none = await setup([STRICT_RELAY])
  strictWorld(none.world, { runs: [] })
  await none.poll()
  assert.deepEqual(none.state("pages merge").prs["7"].waitingOn, ["ci has not started on this head"])

  const empty = await setup([STRICT_RELAY])
  strictWorld(empty.world, { jobs: [] })
  await empty.poll()
  assert.deepEqual(empty.state("pages merge").prs["7"].waitingOn, ["ci finished failure with no job to judge"])

  const long = await setup([STRICT_RELAY])
  strictWorld(long.world, { jobsTotal: 150 })
  await long.poll()
  assert.equal(long.world.reads.some((read) => read.route.includes("/runs/101/jobs") && read.route.endsWith("&page=2")), true)

  const lenient = await setup([{ ...STRICT_RELAY, skippedPasses: true, strict: { ...STRICT, requireCurrentBase: false } }])
  strictWorld(lenient.world, { compare: "behind", jobs: [job("typecheck"), job("e2e", "skipped"), job("budget", null, "in_progress")], checks: [...GREEN, check("budget", null, "in_progress")] })
  await lenient.poll()
  assert.equal(lenient.world.writes.some((write) => write.route.endsWith("/update-branch")), false, "without requireCurrentBase the head is not compared or updated")
  assert.equal(prWrites(lenient.world).length, 1)
  assert.match(comments(lenient.world)[0].body.body, /finished green, and every other check/u)
  assert.match(comments(lenient.world)[0].body.body, /ci job budget in_progress \(advisory\)/u)

  const refused = await setup([STRICT_RELAY])
  strictWorld(refused.world, { compare: "behind" })
  refused.world.on("PUT", /\/pulls\/7\/update-branch$/u, () => ({ ok: false, status: 500, body: {} }))
  await refused.poll()
  assert.match(refused.state("pages merge").prs["7"].waitingOn[0], /could not update the branch to main \(HTTP 500\)/u)
})

test("a strict block is validated: bad or unknown fields fail loudly", () => {
  const bad = (strict, message) => assert.throws(() => parseRelayConfig(JSON.stringify({ relays: [{ ...MERGE, strict }] }), "relays.json"), message)
  bad("ci", /strict is not an object/u)
  bad({}, /strict\.requiredWorkflows is not a non-empty list/u)
  bad({ requiredWorkflows: ["ci"], advisoryJob: ["x"] }, /strict\.advisoryJob is not a strict field/u)
  bad({ requiredWorkflows: ["ci"], serial: "no" }, /strict\.serial is not true or false/u)
  bad({ requiredWorkflows: ["ci"], advisoryJobs: "x" }, /advisoryJobs is not a list of names/u)
  bad({ requiredWorkflows: ["ci"], advisoryWorkflows: [5] }, /advisoryWorkflows is not a list of names/u)
  bad({ requiredWorkflows: ["ci"], requireCurrentBase: "yes" }, /requireCurrentBase is not true or false/u)
  const [parsed] = parseRelayConfig(JSON.stringify({ relays: [{ ...MERGE, strict: { requiredWorkflows: [" ci "] } }] }), "relays.json")
  assert.deepEqual(parsed.strict, { requiredWorkflows: ["ci"], advisoryJobs: [], advisoryWorkflows: [], requireCurrentBase: true, serial: true })
})

test("merge-when-green: a queued or in-progress main run is not judged, so the latest completed green one counts and is named", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { main: [{ id: 11, status: "queued", conclusion: null }, { id: 10, status: "in_progress", conclusion: null }, { id: 9, conclusion: "success" }] })
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual(prWrites(w.world).map((write) => write.method), ["PUT"])
  assert.match(comments(w.world)[0].body.body, /main's latest completed ci\.yml run 9 \(https:\/\/github\.test\/runs\/9\) was green/u)
})

test("merge-when-green: a red latest completed main run holds the merge back and names that run, even with a queued run newer than it", async () => {
  const w = await setup([MERGE])
  mergeWorld(w.world, { main: [{ id: 11, status: "queued", conclusion: null }, { id: 9, conclusion: "failure" }] })
  await w.poll()
  assert.deepEqual(prWrites(w.world), [])
  assert.deepEqual(w.state("pages merge").prs["7"].waitingOn, ["main's latest completed ci.yml run 9 (https://github.test/runs/9) is failure"])
})

test("a journaled squash carries the line Copilot's cloud requires, read again after admission", async () => {
  const { world, poll } = await mergeQueueFixture()
  world.on("GET", comparison, () => ({ total_commits: 1, commits: [commit(SHA, credit)] }))
  assert.deepEqual((await poll()).errors, [])
  assert.deepEqual(prWrites(world).map((write) => write.body.commit_message.split(cloudLine).length - 1), [1])
})

test("every order of a queued, failed and later-starting older green attempt holds the same head", async () => {
  const attempts = [
    { ...check("typecheck", null, "queued"), id: 11, started_at: null },
    { ...check("typecheck", "failure"), id: 12, started_at: "2026-11-14T10:00:00Z" },
    { ...check("typecheck"), id: 10, started_at: "2026-11-14T11:00:00Z" },
  ]
  for (const order of ["012", "021", "102", "120", "201", "210"]) {
    const { world, poll } = await mergeQueueFixture()
    mergeWorld(world, { checks: [...Array.from(order, (i) => attempts[i]), ...GREEN.slice(1)] })
    assert.deepEqual((await poll()).errors, [], order)
    assert.deepEqual(prWrites(world), [], order)
    assert.match(comments(world)[0].body.body, /typecheck failure/u, order)
  }
  const older = { ...check("x", "failure"), id: 20, startedAt: "2026-11-14T10:00:00Z" }
  const newer = { ...check("x"), id: 19, startedAt: "2026-11-14T11:00:00Z" }
  assert.deepEqual(waitingOnChecks(["x"], [newer, older]), [])
  assert.deepEqual(waitingOnChecks(["x"], [older, { ...newer, startedAt: older.startedAt }]), ["x: x failure"])
})

test("a read throttle on the first head stops the queue and a cold observer until GitHub's deadline", async () => {
  for (const when of ["list", "commits", "wait", "checks", "recheck", "comment"]) {
    const { world, poll, cold, read } = await mergeQueueFixture()
    let calls = 0
    const limited = () => { throw Object.assign(new Error("slow down"), { status: 429, retryAfterMs: 10 * MIN, receivedAt: NOW }) }
    world.pull(8)
    world.on("GET", /\/issues\?state=open/u, () => {
      if (when === "list" && !calls++) limited()
      return [7, 8].map((number) => ({ number, pull_request: {} }))
    })
    world.on("GET", /\/issues\/8\/comments/u, () => [])
    world.on("POST", /\/issues\/8\/comments/u, () => ({ ok: true, status: 201, body: { id: 56 } }))
    world.on("GET", comparison, () => {
      if (when === "commits" && !calls++) limited()
      return { total_commits: 1, commits: [commit(SHA)] }
    })
    world.on("GET", /\/check-runs/u, () => {
      if (["checks", "recheck"].includes(when) && ++calls === (when === "checks" ? 1 : 2)) limited()
      return { total_count: 3, check_runs: GREEN }
    })
    world.on("GET", /\/issues\/7\/comments/u, () => {
      if ((when === "wait" || (when === "comment" && prWrites(world).length)) && !calls++) limited()
      return []
    })
    assert.equal((await poll()).errors[0]?.code, "relays_merge_throttled", when)
    assert.equal((await read()).retryAt, NOW + 10 * MIN)
    const reads = world.reads.length
    await cold(NOW + 9 * MIN)
    assert.equal(world.reads.length, reads)
    assert.equal(prWrites(world).length, when === "comment" ? 1 : 0)
    assert.equal(comments(world).length, 0)
    await cold(NOW + 10 * MIN)
    assert.deepEqual(prWrites(world).map((write) => write.route), ["/repos/o/pages/pulls/7/merge", "/repos/o/pages/pulls/8/merge"])
  }
})

test("a competing deadline that preserves admission stops the merge and all later writes", async () => {
  const { world, poll, read } = await mergeQueueFixture({ contend(before, next) {
    if (next.pulls[7].pending) return { ...next, retryAt: NOW + 10 * MIN }
  } })
  assert.equal((await poll()).errors[0]?.code, "relays_merge_throttled")
  assert.deepEqual(world.writes, [])
  assert.equal((await read()).retryAt, NOW + 10 * MIN)
  assert.equal((await read()).pulls[7].pending, false)
})

test("a competing observer cannot shorten a read throttle or lose another pull's receipt", async () => {
  for (const race of ["shorter", "longer", "busy"]) {
    let attempts = 0
    const { world, poll, read } = await mergeQueueFixture({ contend(before) {
      if (++attempts > (race === "busy" ? 3 : 1)) return
      before.pulls[42] = { pending: false, attempt: `other-${attempts}` }
      if (race !== "busy") before.retryAt = NOW + (race === "longer" ? 20 : 5) * MIN
      return before
    } })
    world.on("GET", /\/check-runs/u, () => { throw Object.assign(new Error("quota"), { status: 403, rateLimited: true, retryAfterMs: 10 * MIN }) })
    assert.equal((await poll()).errors[0]?.code, race === "busy" ? "relays_retry_unconfirmed" : "relays_merge_throttled")
    const saved = await read()
    assert.equal(saved.pulls[42].attempt, race === "busy" ? "other-3" : "other-1")
    if (race !== "busy") assert.equal(saved.retryAt, NOW + (race === "longer" ? 20 : 10) * MIN)
    const reads = world.reads.length
    await poll(NOW + 9 * MIN)
    assert.equal(world.reads.length, reads)
    assert.equal((await read()).retryAt, NOW + (race === "longer" ? 20 : 10) * MIN)
    assert.deepEqual(world.writes, [])
  }
})

test("a throttled write stops the next pull even when the receipt cannot be published", async () => {
  for (const offline of [false, true]) {
    let contended = 0
    let interrupted = false
    const { world, poll, cold, read } = await mergeQueueFixture({ contend(before, next) {
      if (!interrupted || (!offline && next.pulls[7].pending)) return
      before.pulls[42] = { pending: false, attempt: `other-${++contended}` }
      return before
    } })
    world.pull(8)
    world.on("GET", /\/issues\?state=open/u, () => [7, 8].map((number) => ({ number, pull_request: {} })))
    world.on("PUT", /\/pulls\/7\/merge$/u, () => {
      interrupted = true
      return { ok: false, status: 429, body: {}, receivedAt: NOW, retryAfterMs: 10 * MIN }
    })
    const failed = await poll()
    assert.ok(failed.errors.length)
    assert.ok(contended >= 3)
    assert.deepEqual(world.writes.map(({ route }) => route), ["/repos/o/pages/pulls/7/merge"])
    assert.equal((await read()).pulls[7].pending, true)
    if (!offline) assert.equal((await read()).retryAt, NOW + 10 * MIN)
    interrupted = false
    const reads = world.reads.length
    await poll(NOW + 6 * MIN)
    await cold(NOW + 9 * MIN)
    assert.equal(world.reads.length, reads, "the local deadline survives restart and is shared once the journal recovers")
    assert.equal((await read()).retryAt, NOW + 10 * MIN)
    assert.equal(world.writes.length, 1)
  }
})

test("a deadline published with the first completed receipt stops the next labelled pull", async () => {
  const { world, poll } = await mergeQueueFixture({ contend(before, next) {
    if (next.pulls[7].merged) return { ...next, retryAt: NOW + 10 * MIN }
  } })
  world.pull(8)
  world.on("GET", /\/issues\?state=open/u, () => [7, 8].map((number) => ({ number, pull_request: {} })))
  const result = await poll()
  assert.deepEqual(result.errors, [])
  assert.equal(world.reads.some(({ route }) => route.endsWith("/pulls/8")), false)
  assert.deepEqual(prWrites(world).map(({ route }) => route), ["/repos/o/pages/pulls/7/merge"])
})

test("a new deadline or lost ownership between writes prevents branch deletion and status delivery", async () => {
  for (const stolen of [false, true]) {
    const { world, poll, read, replace } = await mergeQueueFixture()
    world.on("PUT", /\/merge$/u, async () => {
      const saved = await read()
      if (stolen) saved.pulls[7].attempt = "replacement"
      else saved.retryAt = NOW + 10 * MIN
      replace(saved)
      return { ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }
    })
    assert.equal((await poll()).errors[0]?.code, stolen ? "relays_merge_unconfirmed" : "relays_merge_throttled")
    assert.deepEqual(world.writes.map((write) => write.method), ["PUT"])
    if (stolen) assert.equal((await read()).pulls[7].attempt, "replacement")
    else assert.equal((await read()).pulls[7].finalPending, true)
  }
})

test("a truncated or mismatched edit response cannot confirm final delivery", async () => {
  for (const body of [{}, { id: 91 }, { id: "55" }, { id: 55 }]) {
    const { world, poll, cold, read } = await mergeQueueFixture()
    world.thread = [{ id: 55, user: { login: "relay-bot" }, body: "<!-- desk-relay-status:pages merge -->\nold" }]
    world.on("PATCH", /\/comments\/55$/u, () => ({ ok: true, status: 200, body }))
    const result = await poll()
    const confirmed = body.id === 55
    assert.equal(result.errors[0]?.code, confirmed ? undefined : "relays_merge_unconfirmed")
    const saved = (await read()).pulls[7]
    assert.equal(saved.finalPending, !confirmed)
    assert.equal(saved.pending, !confirmed)
    assert.equal((await cold(NOW + 20 * MIN)).errors[0]?.code, confirmed ? undefined : "relays_merge_unconfirmed")
    assert.deepEqual(comments(world).map((write) => write.method), ["PATCH"])
    assert.equal(prWrites(world).length, 1)
  }
})

test("a missing journal on a cold observer never authorizes replay after an ambiguous repair", async () => {
  const { world, poll, cold, replace } = await mergeQueueFixture()
  mergeWorld(world, { main: [{ id: 9, conclusion: "failure" }] })
  world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
  world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: 1, jobs: [check("smoke", "failure")] }))
  world.on("POST", /\/dispatches$/u, () => { throw new Error("lost response") })
  assert.equal((await poll()).errors[0]?.code, "relays_merge_unconfirmed")
  replace(null)
  for (const observer of [cold, poll]) assert.equal((await observer(NOW + 20 * MIN)).errors[0]?.code, "relays_journal_missing")
  assert.equal(world.writes.length, 1)
})

test("a journal lost after admission is never republished from a stale clone", async () => {
  const { world, poll, journal } = await mergeQueueFixture()
  const swap = journal.swap
  let attempts = 0
  journal.swap = async (...args) => {
    attempts++
    const result = await swap(...args)
    journal.read = async () => null
    return result
  }
  assert.equal((await poll()).errors[0]?.code, "relays_journal_missing")
  assert.equal(attempts, 1, "a Git push to an absent ref would recreate the lost journal")
  assert.deepEqual(world.writes, [])
})

test("a journal that can't be signed in to or reached stops the merge relay at the first pull request", async () => {
  for (const code of ["work_journal_sign_in", "work_journal_unreachable"]) {
    const { world, poll, journal } = await mergeQueueFixture()
    world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [{ number: 7, pull_request: {} }, { number: 8, pull_request: {} }])
    world.pull(8)
    let attempts = 0
    journal.swap = async () => { attempts++; throw Object.assign(new Error("the journal's own words"), { code }) }
    const [error, ...more] = (await poll()).errors
    assert.deepEqual([error.code, error.error, more], [code, "the journal's own words", []])
    assert.equal(attempts, 1)
    assert.deepEqual(world.writes, [])
  }
})

test("a stale clone cannot recreate a missing Git ref and repeat another observer's unconfirmed repair", async () => {
  const { world, observers: [a, b], origin, journal } = await mergeObservers()
  world.on("POST", /\/dispatches$/u, () => { throw new Error("lost reply") })
  const stale = {
    read: journal.read,
    swap: async (before, after) => {
      assert.equal((await b()).errors[0]?.code, "relays_merge_unconfirmed")
      assert.equal((await journal.read()).pulls[7].pending, true)
      const tip = execFileSync("git", ["-C", origin, "rev-parse", journal.ref], { encoding: "utf8" }).trim()
      execFileSync("git", ["-C", origin, "update-ref", "-d", journal.ref, tip])
      return journal.swap(before, after)
    },
  }
  const result = await a(NOW, () => stale)
  assert.equal(world.writes.filter(({ route }) => route.endsWith("/dispatches")).length, 1)
  assert.equal(await journal.read(), null)
  assert.equal(result.errors[0]?.code, "relays_journal_missing")
})

test("a label removed while admitting a waiting status fences both a new comment and an edit", async () => {
  for (const edit of [false, true]) {
    const { world, poll, read } = await mergeQueueFixture({ contend() { world.pull(7, { labels: [] }) } })
    mergeWorld(world, { checks: [] })
    if (edit) world.thread = [{ id: 55, user: { login: "relay-bot" }, body: "<!-- desk-relay-status:pages merge -->\nold" }]
    assert.deepEqual((await poll()).errors, [])
    assert.deepEqual(world.writes, [])
    assert.equal((await read()).pulls[7].pending, false)
  }
})

test("a missing journal schema or incomplete ownership receipt stops writes and names the problem", async () => {
  for (const [initial, code] of [
    [{ pulls: {} }, "relays_journal_invalid"],
    [{ schema: "desk.merge-queue/1", pulls: [] }, "relays_journal_invalid"],
    [{ schema: "desk.merge-queue/1", pulls: { 7: { attempt: "lost" } } }, "relays_merge_unconfirmed"],
    [{ schema: "desk.merge-queue/1", pulls: { 7: { pending: false, comment: {} } } }, "relays_merge_unconfirmed"],
    [{ schema: "desk.merge-queue/1", pulls: { 7: { pending: false, comment: null } } }, "relays_merge_unconfirmed"],
    [{ schema: "desk.merge-queue/1", pulls: { 7: { pending: false, comment: { digest: HEAD_A, target: "invalid" } } } }, "relays_status_unverified"],
  ]) {
    const { world, poll, read } = await mergeQueueFixture({ initial })
    assert.equal((await poll()).errors[0]?.code, code)
    assert.deepEqual(world.writes, [])
    assert.deepEqual(await read(), initial)
  }
})

test("compaction keeps unfinished work visible and a lagging list cannot repeat an old completed merge", async () => {
  const pulls = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 10, { merged: true, pending: false }]))
  pulls[1] = { pending: true }
  pulls[2] = { merged: true, pending: false, finalPending: true }
  const { world, poll, read } = await mergeQueueFixture({ initial: { schema: "desk.merge-queue/1", pulls } })
  for (const at of [NOW, NOW + MIN]) {
    const result = await poll(at)
    assert.match(result.errors[0].error, /#1\b.*#2\b/u)
  }
  assert.equal(prWrites(world).length, 1)
  const saved = (await read()).pulls
  assert.deepEqual(saved[1], pulls[1])
  assert.deepEqual(saved[2], pulls[2])
  world.pull(10)
  world.on("GET", /\/issues\?state=open/u, () => [{ number: 10, pull_request: {} }])
  await poll(NOW + 2 * MIN)
  assert.equal(prWrites(world).length, 1)
})

test("a concurrent journal change retries only the receipt, and recognizes an already published ticket or receipt", async () => {
  for (const race of ["ticket", "receipt", "other pull"]) {
    let moved = false
    const { world, poll, read } = await mergeQueueFixture({ contend(before, next) {
      if (moved || next.pulls[7].pending !== (race === "ticket")) return
      moved = true
      if (race !== "other pull") return next
      before.pulls[8] = { pending: false, merged: true }
      return before
    } })
    assert.deepEqual((await poll()).errors, [], race)
    assert.equal(prWrites(world).length, 1)
    assert.equal(comments(world).length, 1)
    const { pulls } = await read()
    assert.equal(pulls[7].merged, true)
    if (race === "other pull") assert.equal(pulls[8].merged, true)
  }
})

test("a changed owner, a conflicting receipt or repeated contention never repeats a GitHub write", async () => {
  for (const race of ["before admission", "lost ownership", "changed ticket", "other result", "busy"]) {
    const { world, poll } = await mergeQueueFixture({ contend(before, next) {
      if (next.pulls[7].pending) {
        if (race === "before admission") return { ...next, pulls: { 7: { attempt: "other", pending: true } } }
        if (race === "changed ticket") return { ...next, pulls: { 7: { ...next.pulls[7], pending: false } } }
        return
      }
      if (race === "lost ownership") before.pulls[7].attempt = "other"
      if (race === "other result") before.pulls[7].pending = false
      if (race === "busy") before.pulls[8] = { pending: false, attempt: String(Number(before.pulls[8]?.attempt ?? 0) + 1) }
      return before
    } })
    const result = await poll()
    if (race === "before admission") assert.deepEqual(result.errors, [])
    else assert.equal(result.errors[0]?.code, "relays_merge_unconfirmed", race)
    assert.equal(prWrites(world).length, ["before admission", "changed ticket"].includes(race) ? 0 : 1, race)
  }
})

test("new red main or base drift during admission holds the merge without starting a repair", async () => {
  for (const strict of [false, true]) {
    const { world, poll } = await mergeQueueFixture({ relay: strict ? STRICT_RELAY : MERGE })
    let reads = 0
    if (strict) {
      strictWorld(world)
      world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: ++reads === 1 ? "ahead" : "behind" }))
    } else {
      world.on("GET", /\/workflows\/ci\.yml\/runs/u, () => ({ workflow_runs: [run(9, { conclusion: ++reads === 1 ? "success" : "failure" })] }))
      world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
      world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: 1, jobs: [check("smoke", "failure")] }))
    }
    assert.deepEqual((await poll()).errors, [])
    assert.deepEqual(world.writes.map((write) => write.route), ["/repos/o/pages/issues/7/comments"])
    assert.match(comments(world)[0].body.body, strict ? /behind main/u : /is failure/u)
  }
})

test("a label removed while admitting a branch update releases the ticket without touching the branch", async () => {
  const { world, poll, read } = await mergeQueueFixture({ relay: STRICT_RELAY, contend() { world.pull(7, { labels: [] }) } })
  strictWorld(world, { compare: "behind" })
  assert.deepEqual((await poll()).errors, [])
  assert.deepEqual(world.writes, [])
  const saved = await read()
  assert.equal(saved.pulls[7].pending, false)
  assert.equal(saved.serial, undefined)
})

test("an explicit branch block holds even when GitHub has not computed mergeability", async () => {
  const { world, observers: [poll] } = await mergeObservers()
  mergeWorld(world, { pr: { mergeable: null, mergeable_state: "blocked" } })
  await poll()
  assert.deepEqual(prWrites(world), [])
})

test("a newer queued check without a start time holds regardless of response order", () => {
  const old = { ...check("test"), id: 11, startedAt: "2026-01-01T00:00:00Z" }
  const queued = { ...check("test", null, "queued"), id: 12, startedAt: null }
  for (const runs of [[old, queued], [queued, old]]) {
    assert.deepEqual(waitingOnChecks(["test"], runs, false, [], true), ["test: test queued"])
    assert.deepEqual(waitingOnChecks(["test"], runs), [])
  }
})

async function serialObservers() {
  const fixture = await mergeObservers(STRICT_RELAY)
  const { world } = fixture
  strictWorld(world, { compare: "behind" })
  world.pull(9)
  world.on("GET", /\/issues\?state=open/u, () => [9, 7].map((number) => ({ number, pull_request: {} })))
  world.on("GET", /\/issues\/9\/comments/u, () => [])
  world.on("POST", /\/issues\/9\/comments/u, () => ({ ok: true, status: 201, body: { id: 99 } }))
  return fixture
}

test("two serial observers update only the oldest branch until its head changes or it closes", async () => {
  const { world, observers: [a, b] } = await serialObservers()
  await Promise.all([a(), b()])
  await b(NOW + 2 * MIN)
  assert.deepEqual(prWrites(world).map((write) => write.route), ["/repos/o/pages/pulls/7/update-branch"])
  world.pull(7, { state: "closed" })
  world.on("GET", /\/issues\?state=open/u, () => [{ number: 9, pull_request: {} }])
  await a(NOW + 4 * MIN)
  assert.deepEqual(prWrites(world).map((write) => write.route), ["/repos/o/pages/pulls/7/update-branch", "/repos/o/pages/pulls/9/update-branch"])
})

test("an unconfirmed update holds the serial queue within the same poll and on a cold observer", async () => {
  const { world, observers: [a, b] } = await serialObservers()
  world.on("PUT", /\/pulls\/7\/update-branch$/u, () => { throw new Error("lost update reply") })
  await a()
  await b(NOW + 10 * MIN)
  assert.deepEqual(prWrites(world).map((write) => write.route), ["/repos/o/pages/pulls/7/update-branch"])
})

test("an unknown writer cannot adopt another author's marked comment", async () => {
  const { world, observers: [poll] } = await mergeObservers(MERGE, "")
  mergeWorld(world, { checks: [] })
  world.thread = [{ id: 95, body: "<!-- desk-relay-status:pages merge -->", user: { login: "other" } }]
  await poll()
  assert.deepEqual(comments(world), [])
})

test("the first coordinated write finds the current writer's marker instead of editing a cached id", async () => {
  const { world, observers: [poll], legacy } = await mergeObservers()
  mergeWorld(world, { checks: [] })
  await legacy()
  const body = comments(world)[0].body.body
  world.thread = [
    { id: 55, body, user: { login: "other" } },
    { id: 56, body: "unrelated", user: { login: "relay-bot" } },
    { id: 57, body, user: { login: "relay-bot" } },
  ]
  world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: 1, check_runs: [check("typecheck")] }))
  await poll(NOW + 12 * MIN)
  assert.deepEqual(comments(world).map((write) => write.route), ["/repos/o/pages/issues/7/comments", "/repos/o/pages/issues/comments/57"])
})

test("an ordinary relay still posts its status when the injected client's login is missing", async () => {
  const { world, paths, drainFiles } = await setup([MERGE])
  mergeWorld(world, { checks: [] })
  const connect = async () => ({ ...await world.connect(), login: "" })
  assert.deepEqual((await pollRelays({ paths, drainFiles, now: NOW, connect })).errors, [])
  assert.deepEqual(comments(world).map(write => write.method), ["POST"])
})

test("an ordinary relay keeps editing the cached status after upgrading", async () => {
  const { world, poll, paths } = await setup([MERGE])
  mergeWorld(world, { checks: [] })
  await poll()
  const states = readRelayStates(paths.state)
  delete states[MERGE.name].prs[7].commentWriter
  writeFileSync(paths.state, JSON.stringify(states))
  mergeWorld(world)
  const result = await poll(NOW + MIN)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(comments(world).map((write) => write.route), ["/repos/o/pages/issues/7/comments", "/repos/o/pages/issues/comments/55"])
})

test("a shared relay posts one waiting comment even when the draft itself blocks the merge", async () => {
  const { world, poll, cold } = await mergeQueueFixture()
  world.pull(7, { draft: true })
  await poll()
  await cold(NOW + 12 * MIN)
  assert.deepEqual(world.writes.map(write => write.method), ["POST"])
  assert.match(comments(world)[0].body.body, /draft/u)
})

test("a reader that cannot find the recorded writer's marker never creates a second status", async () => {
  const { world, poll } = await mergeQueueFixture()
  mergeWorld(world, { checks: [] })
  await poll()
  mergeWorld(world, { checks: [check("typecheck", "failure")] })
  world.thread = [{ id: 77, body: comments(world)[0].body.body, user: { login: "other" } }]
  assert.equal((await poll(NOW + 12 * MIN)).errors[0]?.code, "relays_status_missing")
  assert.deepEqual(comments(world).map((write) => write.method), ["POST"])
})

test("an incomplete comment search cannot establish that a coordinated status is missing", async () => {
  const { world, poll } = await mergeQueueFixture()
  world.pull(7, { draft: true })
  world.more = () => true
  const { errors } = await poll()
  assert.equal(errors[0]?.code, "relays_status_missing")
  assert.match(errors[0].error, /#7.*5 pages.*more/iu)
  assert.equal(world.reads.filter(({ route }) => route.includes("/issues/7/comments")).length, 5)
  assert.deepEqual(world.writes, [])
})

test("incomplete success or a timeout leaves a merge or status pending, even after restart", async () => {
  for (const [kind, answer] of [
    ["merge", { ok: true, status: 200, body: { merged: false } }],
    ["merge", { ok: true, status: 200, body: { merged: true } }],
    ["merge", { ok: false, status: 408, body: {} }],
    ["comments", { ok: true, status: 201, body: {} }],
    ["comments", { ok: true, status: 201, body: { id: 0 } }],
  ]) {
    const { world, poll } = await mergeQueueFixture()
    if (kind === "comments") mergeWorld(world, { checks: [] })
    world.on(kind === "merge" ? "PUT" : "POST", new RegExp(`/${kind}$`, "u"), () => answer)
    for (const at of [NOW, NOW + 30 * MIN]) {
      const { errors } = await poll(at)
      assert.equal(errors[0]?.code, "relays_merge_unconfirmed", JSON.stringify(answer))
      assertActionable(assert, errors[0].error)
    }
    assert.equal(world.writes.length, 1)
  }
})

test("a lost or throttled branch deletion stops final delivery and leaves a visible receipt", async () => {
  for (const limited of [false, true]) {
    const { world, poll, read } = await mergeQueueFixture()
    world.on("DELETE", /\/refs\//u, () => ({ ok: false, status: limited ? 429 : 503, body: {} }))
    assert.equal((await poll()).errors[0]?.code, limited ? "relays_merge_throttled" : "relays_merge_unconfirmed")
    assert.equal((await read()).pulls[7].finalPending, true)
    assert.equal((await poll(NOW + 20 * MIN)).errors[0]?.code, limited ? "relays_final_pending" : "relays_merge_unconfirmed")
    assert.deepEqual(world.writes.map((write) => write.method), ["PUT", "DELETE"])
  }
})

test("a cold observer can see refused or uncertain final delivery after the pull has closed, without replay", async () => {
  for (const lost of [false, true]) {
    const { world, observers: [a, b] } = await mergeObservers()
    mergeWorld(world)
    world.on("POST", /\/issues\/7\/comments$/u, () => {
      if (lost) throw new Error("lost final reply")
      return { ok: false, status: 403, body: {} }
    })
    await a()
    world.on("GET", /\/issues\?state=open/u, () => [])
    world.pull(7, { state: "closed" })
    for (const poll of [b, a]) {
      const result = await poll(NOW + 20 * MIN)
      assert.equal(result.errors[0]?.code, lost ? "relays_merge_unconfirmed" : "relays_final_pending")
      assert.match(result.errors[0].error, /#7/u)
      assert.match(result.errors[0].error, /final/u)
    }
    assert.equal(prWrites(world).length, 1)
    assert.equal(comments(world).length, 1)
  }
})

test("a throttled repair resumes only after the shared deadline", async () => {
  const { world, observers: [a, b] } = await mergeObservers()
  let requests = 0
  world.on("POST", /\/dispatches$/u, () => ++requests === 1
    ? { ok: false, status: 429, body: {}, retryAfterMs: 10 * MIN, receivedAt: NOW }
    : { ok: true, status: 204, body: {} })
  await a()
  await b(NOW + 6 * MIN)
  assert.equal(requests, 1)
  await a(NOW + 11 * MIN)
  assert.equal(requests, 2)
  await b(NOW + 13 * MIN)
  assert.equal(requests, 2)
})

test("a body-only rate limit permits a later repair, but a permission denial never does", async () => {
  for (const [message, expected] of [["You have exceeded a secondary rate limit.", 2], ["API rate limit exceeded", 2], ["Resource not accessible by integration", 1]]) {
    const { world, observers: [a, b] } = await mergeObservers()
    let calls = 0
    world.on("POST", /\/dispatches$/u, () => ++calls === 1 ? { ok: false, status: 403, body: { message } } : { ok: true, status: 204, body: {} })
    await a()
    await b(NOW + 2 * MIN)
    assert.equal(calls, 1)
    await b(NOW + 8 * MIN)
    assert.equal(calls, expected, message)
  }
})

test("the write client returns throttle timing only for rate-limit responses", async () => {
  const responses = [
    new Response("{}", { status: 403, headers: { "retry-after": "600" } }),
    new Response("{}", { status: 429, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / SECOND + 900) } }),
    new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "42" } }),
    new Response('{"message":"You have exceeded a secondary rate limit."}', { status: 403 }),
  ]
  const api = await connectGithub("observer", { login: "observer", spawn: () => ({ status: 0, stdout: "fixture" }), clock: () => NOW, fetchImpl: async () => responses.shift() })
  const send = () => api.send("POST", "/repos/o/pages/actions/workflows/ci.yml/dispatches", { ref: "topic" })
  assert.equal((await send()).retryAfterMs, 600 * SECOND)
  assert.equal((await send()).resetAt, NOW + 900 * SECOND)
  assert.equal((await send()).exhausted, true)
  assert.deepEqual(await send(), { ok: false, status: 403, body: {} })
  assert.equal((await send()).receivedAt, NOW)
})

test("a slow 403 write waits from receipt and honors a later reset only when the primary pool is empty", async () => {
  for (const exhausted of [false, true]) {
    const { world, poll } = await mergeQueueFixture()
    let calls = 0
    world.on("PUT", /\/merge$/u, () => ++calls === 1
      ? { ok: false, status: 403, rateLimited: true, body: {}, receivedAt: NOW + 2 * MIN, exhausted, resetAt: NOW + 20 * MIN }
      : { ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } })
    assert.equal((await poll()).errors[0]?.code, "relays_merge_throttled")
    const due = NOW + (exhausted ? 20 : 7) * MIN
    await poll(due - MIN)
    assert.equal(calls, 1)
    await poll(due)
    assert.equal(calls, 2)
  }
})
