import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import { spawn, execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { checkTurnEnd, endingOf, headlessCheck } from "../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs"
import { findings } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"
import { endingsDir, readEndings } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"
import { scratch, ID, START, END } from "./_session_helpers.js"

const NOW = Date.parse(END)
const PR = "https://github.com/ourostack/desk/pull/1900"
const FOCUS = { track: "desk-plugin", slug: "keep-moving" }
const focused = (status = "processing") => ({ status: "focused", track: FOCUS.track, slug: FOCUS.slug, task_status: status })
const future = hours => new Date(NOW + hours * 3600_000).toISOString()

// Each step is [toolName, args, result]; the session ends its turn with `reply`.
async function fixture(ctx, host, { steps = [["task_focus", FOCUS, focused()]], reply, edit, stopActive = false } = {}) {
  const log = host === "copilot" ? path.join(ctx.env.COPILOT_HOME, "session-state", ID, "events.jsonl") : path.join(ctx.base, ".claude/projects/test", `${ID}.jsonl`)
  const name = n => n.startsWith("desk:") ? n.slice(5) : (host === "copilot" ? (/^(task_|track_)/.test(n) ? `desk-${n}` : n) : (/^(task_|track_)/.test(n) ? `mcp__desk__${n}` : n))
  const payload = host === "copilot"
    ? { sessionId: ID, cwd: ctx.desk, timestamp: Date.parse(END), transcriptPath: log, stopReason: "end_turn", stop_hook_active: stopActive }
    : { session_id: ID, cwd: ctx.desk, transcript_path: log, hook_event_name: "Stop", stop_hook_active: stopActive, last_assistant_message: reply }
  const lines = host === "copilot"
    ? [{ type: "session.start", timestamp: START, data: { sessionId: ID, context: { cwd: ctx.desk } } },
      { type: "user.message", timestamp: START, data: { content: "Go.", interactionId: "h1" } }]
    : [{ type: "user", sessionId: ID, cwd: ctx.desk, timestamp: START, origin: { kind: "human" }, message: { role: "user", content: "Go." } }]
  steps.forEach(([tool, args, result], i) => {
    const content = typeof result === "string" ? result : JSON.stringify(result)
    if (host === "copilot") lines.push(
      { type: "tool.execution_start", timestamp: START, data: { toolCallId: `c${i}`, toolName: name(tool), arguments: args } },
      { type: "tool.execution_complete", timestamp: START, data: { toolCallId: `c${i}`, success: true, interactionId: "h1", result: { content } } })
    else lines.push(
      { type: "assistant", sessionId: ID, timestamp: START, message: { content: [{ type: "tool_use", id: `c${i}`, name: name(tool), input: args }] } },
      { type: "user", sessionId: ID, timestamp: START, message: { content: [{ type: "tool_result", tool_use_id: `c${i}`, content }] } })
  })
  if (host === "copilot") lines.push({ type: "assistant.message", timestamp: END, data: { content: reply, interactionId: "h1", toolRequests: [] } })
  else lines.push({ type: "assistant", sessionId: ID, timestamp: END, message: { stop_reason: "end_turn", content: [{ type: "text", text: reply }] } })
  if (edit) edit(lines)
  await fs.mkdir(path.dirname(log), { recursive: true })
  await fs.writeFile(log, lines.map(x => JSON.stringify(x)).join("\n") + "\n")
  return { host, payload, env: ctx.env, now: () => NOW }
}
const ledger = async ctx => (await fs.readFile(path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills/desk/turn-ends", `${ID}.jsonl`), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse)
// Shape of a real save_session_automation result, from the Copilot app's historical store (session e4656c50, call toolu_0172v8fa5rQ6ubR3fVBm2Ubg,
// 2026-11-27T11:10:44Z; the clear at 12:01:16Z returned only { sessionId }). Prompt text is redacted. It has no enabled or status field. The shape is
// observed in that store, not in today's hook transcript.
const WAKE_ID = "a509f765-4e51-45e1-affb-304eff83121e"
const receipt = (hours = 2, over = {}) => ({ sessionId: ID, automation: { id: WAKE_ID, execution: "session", sessionId: ID, prompt: "<redacted>", interval: "once", nextRunAt: future(hours), updatedAt: future(0), cadenceLabel: "Once", ...over } })
const WAKE_STEP = ["save_session_automation", { interval: "once", prompt: "<redacted>" }, receipt()]
const CLEAR_STEP = ["save_session_automation", { clear: true }, { sessionId: ID }]
const FOCUS_STEP = ["task_focus", FOCUS, focused()]

test("an expired gate-recorded CI wait survives no-ready-work and clears only via an explicitly associated merged PR (#2044)", () => scratch(async ctx => {
  const waitCi = await fixture(ctx, "copilot", {
    steps: [FOCUS_STEP, WAKE_STEP],
    reply: `Ending: waiting; on: CI run 77; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: merge`,
  })
  assert.equal((await checkTurnEnd(waitCi)).status, "complete")
  const waitRel = await fixture(ctx, "copilot", {
    steps: [FOCUS_STEP, WAKE_STEP],
    reply: `Ending: waiting; on: release 77; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: publish`,
  })
  assert.equal((await checkTurnEnd({ ...waitRel, now: () => NOW + 60_000 })).status, "complete")
  const noWork = await fixture(ctx, "copilot", { reply: "Ending: no ready work; checked: issue queue" })
  const expiredNow = NOW + 3 * 3600_000
  assert.equal((await checkTurnEnd({ ...noWork, now: () => expiredNow })).status, "complete")
  const beforeFix = findings({ endings: readEndings(endingsDir(ctx.env)), now: expiredNow })
  assert.deepEqual(beforeFix.map(({ kind, card, on }) => [kind, card, on]), [
    ["fix_system", "desk-plugin/keep-moving", "CI run 77"],
    ["fix_system", "desk-plugin/keep-moving", "release 77"],
  ])

  // Headless done naming fixes preserves fixes and clears only the named wait; an unassociated done clears neither.
  const prStep = ["bash", { command: "gh pr create --fill" }, PR]
  const unassoc = await fixture(ctx, "copilot", {
    steps: [FOCUS_STEP, prStep, ["task_focus", { turn_end: { kind: "done", shipped: PR } }, { ...focused(), turn_end: { kind: "done", shipped: PR } }]],
    reply: "Shipped unrelated card work.",
  })
  const t1 = expiredNow + 60_000
  assert.equal((await checkTurnEnd({ ...unassoc, now: () => t1 })).status, "complete")
  const lookup = () => ({ merged: true, mergedAt: new Date(t1 - 10_000).toISOString() })
  assert.equal(findings({ endings: readEndings(endingsDir(ctx.env)), now: t1, lookup }).length, 2)

  const headless = headlessCheck({
    session: "lane-1",
    output: `Fixed CI.\nEnding: done; shipped: ${PR}; fixes: CI run 77`,
    repo: "ourostack/desk",
    head: "fix-ci",
    card: "desk-plugin/keep-moving",
    prExists: () => PR,
    env: ctx.env,
    now: () => t1 + 60_000,
  })
  assert.equal(headless.code, 0)
  const afterCiFix = findings({ endings: readEndings(endingsDir(ctx.env)), now: t1 + 60_000, lookup })
  assert.deepEqual(afterCiFix.map(({ kind, on }) => [kind, on]), [["fix_system", "release 77"]])

  // Structured task_focus done with fixes clears the remaining obligation.
  const relDone = await fixture(ctx, "copilot", {
    steps: [FOCUS_STEP, prStep, ["task_focus", { turn_end: { kind: "done", shipped: PR, fixes: "release 77" } }, { ...focused(), turn_end: { kind: "done", shipped: PR, fixes: "release 77" } }]],
    reply: "Fixed release.",
  })
  const t2 = t1 + 120_000
  assert.equal((await checkTurnEnd({ ...relDone, now: () => t2 })).status, "complete")
  assert.deepEqual(findings({ endings: readEndings(endingsDir(ctx.env)), now: t2, lookup }), [])
}))

for (const host of ["copilot", "claude"]) {
  test(`${host}: an open card with no closure gets one correction asking for structured task_focus turn_end, never an Ending reply line`, () => scratch(async ctx => {
    const r = await checkTurnEnd(await fixture(ctx, host, { reply: "Working on it, more soon." }))
    assert.equal(r.status, "correction")
    assert.match(r.output.reason, /\[DESK_TURN_END_GATE\]/u)
    assert.match(r.output.reason, /never add an Ending: line/iu)
    for (const kind of ['"done"', '"waiting"', '"blocked"', '"no_ready_work"']) assert.ok(r.output.reason.includes(`kind: ${kind}`), kind)
  }))
  test(`${host}: the correction is spent once, so the gate cannot loop`, () => scratch(async ctx => {
    const r = await checkTurnEnd(await fixture(ctx, host, { reply: "Still going.", stopActive: true }))
    assert.deepEqual(r, { status: "unverified", diagnostic: "turn_end_gate_exhausted" })
    assert.equal((await ledger(ctx))[0].ending.kind, "unverified")
  }))
  test(`${host}: "no ready work" is a valid, recorded ending`, () => scratch(async ctx => {
    const r = await checkTurnEnd(await fixture(ctx, host, { reply: "Nothing to do.\nEnding: no ready work; checked: roadmap ready list and the issue queue" }))
    assert.equal(r.status, "complete")
    assert.deepEqual((await ledger(ctx))[0].ending, { kind: "no_ready_work", checked: "roadmap ready list and the issue queue" })
  }))
  test(`${host}: a wait needs a wake this session registered, a near expiry and what it blocks`, () => scratch(async ctx => {
    const ok = `Ending: waiting; on: CI run 77; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: the merge of ${PR}`
    const steps = [["task_focus", FOCUS, focused()], WAKE_STEP]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: ok }))).status, "complete")
    assert.equal((await ledger(ctx))[0].ending.wake, WAKE_ID)
  }))
  test(`${host}: gaming a wait fails (invented wake, far or past expiry, no blocks)`, () => scratch(async ctx => {
    const steps = [["task_focus", FOCUS, focused()], WAKE_STEP]
    const bad = [
      `Ending: waiting; on: CI; wake: wake-made-up; expires: ${future(2)}; blocks: merge`,
      `Ending: waiting; on: CI; wake: ${WAKE_ID}; expires: ${future(24 * 30)}; blocks: merge`,
      `Ending: waiting; on: CI; wake: ${WAKE_ID}; expires: ${future(-1)}; blocks: merge`,
      `Ending: waiting; on: CI; wake: ${WAKE_ID}; expires: ${future(2)}`,
      `Ending: waiting; on: CI; wake: ${ID}; expires: ${future(2)}; blocks: merge`,
    ]
    for (const reply of bad) assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply }))).status, "correction", reply)
  }))
  test(`${host}: a wake cited only in the reply, or from a tool that registers none, is no wake`, () => scratch(async ctx => {
    const steps = [["task_focus", FOCUS, focused()], ["bash", { command: "echo wake-ci-77" }, "wake-ci-77"]]
    const reply = `Ending: waiting; on: CI; wake: wake-ci-77; expires: ${future(2)}; blocks: merge`
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply }))).status, "correction")
  }))
  test(`${host}: blocked needs a named person and a resume step`, () => scratch(async ctx => {
    for (const reply of [
      "Ending: blocked; on: Ari; resume: say go and I rerun the release",
      "Ending: blocked; on: Ari; resume: approve 47 in GitHub Mobile",
      "Ending: blocked; on: Ari; resume: say go and I open the PR",
      "Ending: blocked; on: Ari; resume: say go and I fork the repo",
      "Ending: blocked; on: Ari; resume: approve the PR description and I open the pull request",
      "Ending: blocked; on: Ari; resume: authorize outreach so I can fork the repository and open a PR",
      "Ending: blocked; on: Ari; resume: authorize us to fork the repository and open a PR",
      "Ending: blocked; on: Ari; resume: confirm we may open a pull request to the partner repo",
    ]) {
      assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply }))).status, "complete", reply)
    }
    for (const reply of [
      "Ending: blocked; on: CI; resume: rerun the release later",
      "Ending: blocked; on: me; resume: keep going",
      "Ending: blocked; on: Ari; resume: ok",
      "Ending: blocked; on: Ari; resume: Ari signs in and pastes the token",
      "Ending: blocked; on: Ari; resume: click approve in the portal",
      "Ending: blocked; on: Ari; resume: fork the repo and open the PR",
      "Ending: blocked; on: Ari; resume: Ari opens the PR in the browser",
      "Ending: blocked; on: Ari; resume: Ari forks the repo manually and I open the PR",
      "Ending: blocked; on: Ari; resume: Ari forks the repo manually; I open the PR",
      "Ending: blocked; on: Ari; resume: Ari opens the PR manually, then I fork the repo",
      "Ending: blocked; on: Ari; resume: I open the PR after Ari forks the repo",
      "Ending: blocked; on: Ari; resume: say go and Ari forks the repo",
      "Ending: blocked; on: Ari; resume: say go and fork the repo",
      "Ending: blocked; on: Ari; resume: open https://git.example.com/sso?authorization_request=abc to authorize",
    ]) {
      assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply }))).status, "correction", reply)
    }
  }))
  test(`${host}: done must cite something a tool of this session produced, not a typed link`, () => scratch(async ctx => {
    const steps = [["task_focus", FOCUS, focused()], ["bash", { command: "gh ouro-pr" }, `ouro-pr: opened\n${PR}`]]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: `Ending: done; shipped: ${PR}` }))).status, "complete")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: "Ending: done; shipped: https://github.com/ourostack/desk/pull/1" }))).status, "correction")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: "Ending: done; shipped: 1234567890abcdef1234567890abcdef12345678" }))).status, "correction")
  }))
  test(`${host}: a closed, drafting or missing card has no open job`, () => scratch(async ctx => {
    for (const steps of [[["task_focus", FOCUS, focused("done")]], [["task_focus", FOCUS, focused("drafting")]], [],
      [["task_focus", FOCUS, focused()], ["task_update", { ...FOCUS, status: "done" }, { status: "updated" }]],
      [["task_focus", FOCUS, focused()], ["task_focus", { clear: true }, { status: "cleared" }]]]) {
      assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: "Done talking." }))).status, "no_open_job")
    }
  }))
  test(`${host}: an interrupted turn is never corrected`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "Stopped.", edit(lines) {
      if (host === "copilot") lines.splice(2, 0, { type: "abort", timestamp: START, data: {} })
      else lines.splice(1, 0, { type: "user", sessionId: ID, timestamp: START, message: { content: "[Request interrupted by user]" } })
    } })
    assert.equal((await checkTurnEnd(f)).status, "no_open_job")
  }))
}

const OLD_PR = "https://github.com/ourostack/desk/pull/1"
const SHA = "1a2b3c4d5e6f"
const done = ref => `Ending: done; shipped: ${ref}`
const wait = (id = WAKE_ID) => `Ending: waiting; on: CI; wake: ${id}; expires: ${future(2)}; blocks: merge`

for (const host of ["copilot", "claude"]) {
  const verdict = async (ctx, steps, reply, extra = {}) => (await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, ...steps], reply, ...extra }))).status
  test(`${host}: read-only output and unrecognized shell shapes are never produced work`, () => scratch(async ctx => {
    const cases = [
      [["bash", { command: "gh pr view 1 --json url" }, OLD_PR]],
      [["bash", { command: "git log -1" }, `commit ${SHA}0000000000000000000000000000000000`]],
      [["bash", { command: "cat notes.txt" }, OLD_PR]],
      [["view", { path: "/x" }, OLD_PR]],
      [["bash", { command: 'echo "gh pr create"' }, OLD_PR]],
      [["bash", { command: `gh pr create --fill && echo ${OLD_PR}` }, OLD_PR]],
      [["bash", { command: "gh pr create; gh pr view 1 --json url" }, OLD_PR]],
      [["bash", { command: "bash -c 'gh pr create'" }, OLD_PR]],
      [["bash", { command: "env X=1 gh pr create" }, OLD_PR]],
      [["bash", { command: "gh pr create > out.txt" }, OLD_PR]],
      [["bash", { command: "echo $(gh pr create)" }, OLD_PR]],
      [["bash", { command: "gh pr create --fill" }, `a pull request for branch "x" already exists:\n${OLD_PR}`]],
      [["bash", { command: "gh pr create --fill" }, `Creating pull request\n${OLD_PR}\nstill uploading`]],
      [["create_pull_request", { title: "t" }, { url: OLD_PR }]],
      [["bash", { command: "git commit --dry-run" }, `[main ${SHA}] x`]],
    ]
    for (const steps of cases) assert.equal(await verdict(ctx, steps, done(steps[0][2].url ?? OLD_PR)), "correction", JSON.stringify(steps))
    assert.equal(await verdict(ctx, [cases[1][0]], done(SHA)), "correction")
  }))
  test(`${host}: a single simple gh pr create, gh ouro-pr or git commit is produced work`, () => scratch(async ctx => {
    assert.equal(await verdict(ctx, [["bash", { command: 'gh pr create --title "Fix it" --fill' }, `${PR}\n`]], done(PR)), "complete")
    assert.equal(await verdict(ctx, [["bash", { command: "gh ouro-pr --draft" }, `ouro-pr: pushing\n${PR}`]], done(PR)), "complete")
    assert.equal(await verdict(ctx, [["bash", { command: 'git commit -m "Fix it, then more"' }, `[lane/x (root-commit) ${SHA}] Fix it\n 1 file changed`]], done(SHA)), "complete")
    assert.equal(await verdict(ctx, [["bash", { command: 'git commit -m "x"' }, `[lane/x ${SHA}] x`]], done(OLD_PR)), "correction")
  }))
  test(`${host}: a registration that is failed, cleared, replaced, inactive, or expired is no wake`, () => scratch(async ctx => {
    const other = receipt(2, { id: "b509f765-4e51-45e1-affb-304eff83121e" })
    const bad = [
      [["get_session_automation", {}, { sessionId: ID, automation: null }]],
      [["get_session_automation", {}, receipt(-1)]],
      [["get_session_automation", {}, receipt(2, { enabled: false })]],
      [["get_session_automation", {}, receipt(2, { status: "cancelled" })]],
      [["save_session_automation", { interval: "once" }, { sessionId: ID }]],
      [["save_session_automation", { interval: "once" }, receipt(2, { sessionId: "00000000-0000-4000-8000-000000000000" })]],
      [["save_session_automation", { interval: "once" }, receipt(-1)]],
      [["save_session_automation", { interval: "once" }, receipt(2, { nextRunAt: "soon" })]],
      [WAKE_STEP, CLEAR_STEP],
      [WAKE_STEP, ["get_session_automation", {}, { sessionId: ID, automation: null }]],
      [WAKE_STEP, ["save_session_automation", { interval: "once" }, other]],
      [["save_workflow", { name: "n" }, { id: "wf-77777", enabled: true }]],
      [["create_automation", { name: "n" }, { id: "auto-77777" }]],
    ]
    for (const steps of bad) assert.equal(await verdict(ctx, steps, wait()), "correction", JSON.stringify(steps))
    assert.equal(await verdict(ctx, [WAKE_STEP, ["save_session_automation", { interval: "once" }, other]], wait("b509f765-4e51-45e1-affb-304eff83121e")), "complete")
    assert.equal(await verdict(ctx, [WAKE_STEP, CLEAR_STEP, WAKE_STEP], wait()), "complete")
    assert.equal(await verdict(ctx, [["get_session_automation", {}, receipt()]], wait()), "complete")
  }))
  test(`${host}: a registration replaced while no card is focused still supersedes the earlier one`, () => scratch(async ctx => {
    const W2 = "b509f765-4e51-45e1-affb-304eff83121e"
    const second = ["save_session_automation", { interval: "once" }, receipt(2, { id: W2 })]
    const unfocus = ["task_focus", { clear: true }, { status: "cleared" }]
    assert.equal(await verdict(ctx, [WAKE_STEP, unfocus, second, FOCUS_STEP], wait()), "correction")
    assert.equal(await verdict(ctx, [WAKE_STEP, unfocus, second, FOCUS_STEP], wait(W2)), "correction")
  }))
  test(`${host}: a failed call neither registers a wake nor cancels one`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, CLEAR_STEP], reply: wait(), edit(lines) {
      const i = lines.findLastIndex(l => l.type === "tool.execution_complete" || l.message?.content?.[0]?.type === "tool_result")
      if (host === "copilot") lines[i].data.success = false; else lines[i].message.content[0].is_error = true
    } })
    assert.equal((await checkTurnEnd(f)).status, "complete")
  }))
  test(`${host}: evidence belongs to the card focused when it was produced`, () => scratch(async ctx => {
    const OTHER = { track: "desk-plugin", slug: "other" }
    const pr = ["bash", { command: "gh pr create --fill" }, PR]
    const focusOther = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing" }]
    // produced before any focus, or under another card
    assert.equal(await verdict(ctx, [], done(PR), { steps: [pr, FOCUS_STEP] }), "correction")
    assert.equal(await verdict(ctx, [], done(PR), { steps: [FOCUS_STEP, focusOther, pr, FOCUS_STEP] }), "correction")
    assert.equal(await verdict(ctx, [], wait(), { steps: [WAKE_STEP, FOCUS_STEP] }), "correction")
    assert.equal(await verdict(ctx, [], wait(), { steps: [FOCUS_STEP, focusOther, WAKE_STEP, FOCUS_STEP] }), "correction")
    // same card, resumed after focus moved away and back, or after another user turn's focus
    assert.equal(await verdict(ctx, [], done(PR), { steps: [FOCUS_STEP, pr, focusOther, FOCUS_STEP] }), "complete")
    assert.equal(await verdict(ctx, [], wait(), { steps: [FOCUS_STEP, WAKE_STEP, focusOther, FOCUS_STEP] }), "complete")
  }))
}

test("an unsupported registrar or a shell compound is named in the correction, not counted", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, ["save_workflow", { name: "n" }, { id: "wf-77777" }]], reply: wait("wf-77777") })
  const r = await checkTurnEnd(f)
  assert.equal(r.status, "correction")
  assert.match(r.output.reason, /save_workflow/u)
  assert.match(r.output.reason, /only save_session_automation/u)
  const g = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, ["bash", { command: `gh pr create && echo ${PR}` }, PR]], reply: done(PR) })
  assert.match((await checkTurnEnd(g)).output.reason, /single simple command/u)
}))

test("an unwritable ledger is an unverified diagnostic, never a verified ending", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" })
  const file = path.join(ctx.base, "not-a-dir")
  await fs.writeFile(file, "x")
  const r = await checkTurnEnd({ ...f, env: { ...f.env, XDG_STATE_HOME: file } })
  assert.deepEqual(r, { status: "unavailable", diagnostic: "ledger_unwritable" })
}))

// The card a call belongs to is the one focused when it was invoked, not the one focused when its result arrives.
const OTHER = { track: "desk-plugin", slug: "other-card" }
const resultAfter = (host, firstId, lastId) => lines => {
  const isResult = (l, id) => host === "copilot" ? l.type === "tool.execution_complete" && l.data.toolCallId === id : l.type === "user" && l.message?.content?.[0]?.tool_use_id === id
  const at = lines.findIndex(l => isResult(l, firstId))
  const [moved] = lines.splice(at, 1)
  lines.splice(lines.findIndex(l => isResult(l, lastId)) + 1, 0, moved)
}
const CREATE = ["bash", { command: "gh pr create --fill" }, `Creating pull request\n${PR}`]
for (const host of ["copilot", "claude"]) {
  const verdict = async (steps, reply, moveFrom, moveTo) => scratch(async ctx => (await checkTurnEnd(await fixture(ctx, host, { steps, reply, edit: resultAfter(host, moveFrom, moveTo) }))).status)
  test(`${host}: a call invoked under one card, finished after focus moved to another, is no work or wake for the other`, async () => {
    const toOther = ["task_focus", OTHER, focused()]
    assert.equal(await verdict([FOCUS_STEP, CREATE, toOther], done(PR), "c1", "c2"), "correction")
    assert.equal(await verdict([CREATE, FOCUS_STEP], done(PR), "c0", "c1"), "correction")
    assert.equal(await verdict([FOCUS_STEP, WAKE_STEP, toOther], wait(), "c1", "c2"), "correction")
    assert.equal(await verdict([WAKE_STEP, FOCUS_STEP], wait(), "c0", "c1"), "correction")
  })
  test(`${host}: a call invoked under a card still counts for it after focus leaves and returns before the result`, async () => {
    const toOther = ["task_focus", OTHER, focused()]
    assert.equal(await verdict([FOCUS_STEP, CREATE, toOther, FOCUS_STEP], done(PR), "c1", "c3"), "complete")
    assert.equal(await verdict([FOCUS_STEP, WAKE_STEP, toOther, FOCUS_STEP], wait(), "c1", "c3"), "complete")
  })
}

// The real hook, run with the command each host's manifest registers, against isolated session fixtures.
const PLUGIN = fileURLToPath(new URL("../../../../../plugins/desk", import.meta.url))
const manifest = async name => JSON.parse(await fs.readFile(path.join(PLUGIN, "hooks", name), "utf8"))
async function runHook(host, f, { stdin = JSON.stringify(f.payload), keepOpen = false } = {}) {
  const m = host === "copilot" ? (await manifest("copilot-hooks.json")).hooks.agentStop[0] : (await manifest("hooks.json")).hooks.Stop[0].hooks[0]
  const command = (host === "copilot" ? m.bash : m.command).replaceAll("${PLUGIN_ROOT}", PLUGIN).replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN)
  const started = Date.now()
  return new Promise(resolve => {
    const child = spawn(command, { shell: true, env: { ...f.env, CLAUDE_CONFIG_DIR: undefined }, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", c => { stdout += c }); child.stderr.on("data", c => { stderr += c })
    child.on("close", code => resolve({ code, stdout, stderr, ms: Date.now() - started, timeout: m.timeout ?? m.timeoutSec }))
    child.stdin.on("error", () => {})
    if (keepOpen) child.stdin.write(stdin); else child.stdin.end(stdin)
  })
}
const stateFiles = async ctx => (await fs.readdir(path.join(ctx.env.XDG_STATE_HOME), { recursive: true }).catch(() => [])).filter(x => x.endsWith(".jsonl") || x.endsWith(".json") || x.endsWith(".lock"))

for (const host of ["copilot", "claude"]) {
  test(`${host}: the registered turn-end command blocks an open task once, then records unverified, and passes genuine no ready work`, () => scratch(async ctx => {
    const open = await fixture(ctx, host, { reply: "Working on it, more soon." })
    const first = await runHook(host, open)
    assert.equal(first.code, 0)
    assert.equal(first.timeout, 3)
    assert.ok(first.ms < 1500, `${first.ms} ms`)
    assert.equal(JSON.parse(first.stdout).decision, "block")
    assert.match(JSON.parse(first.stdout).reason, /\[DESK_TURN_END_GATE\]/u)
    assert.equal(first.stderr, "")
    const second = await runHook(host, await fixture(ctx, host, { reply: "Still going.", stopActive: true }))
    assert.equal(second.stdout, "")
    assert.match(second.stderr, /\[desk-turn-end\] unverified: turn_end_gate_exhausted/u)
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "unverified")
    const rest = await runHook(host, await fixture(ctx, host, { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" }))
    assert.deepEqual([rest.code, rest.stdout, rest.stderr], [0, "", ""])
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "no_ready_work")
    // no factory capture ran: the only state written is the turn-end ledger
    assert.deepEqual((await stateFiles(ctx)).map(x => path.basename(path.dirname(x))), ["turn-ends"])
  }))
  test(`${host}: the registered turn-end command reports unreadable input, a foreign transcript and a missed deadline as unverified, never as a block`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "x" })
    const junk = await runHook(host, f, { stdin: "not json" })
    assert.deepEqual([junk.code, junk.stdout], [0, ""])
    assert.match(junk.stderr, /unverified: input_unavailable/u)
    const stuck = await runHook(host, f, { keepOpen: true })
    assert.deepEqual([stuck.code, stuck.stdout], [0, ""])
    assert.match(stuck.stderr, /unverified: input_unavailable/u)
    const foreign = host === "copilot" ? { ...f.payload, transcriptPath: path.join(ctx.base, "other.jsonl") } : { ...f.payload, transcript_path: path.join(ctx.base, "other.jsonl") }
    const r = await runHook(host, f, { stdin: JSON.stringify(foreign) })
    assert.deepEqual([r.code, r.stdout], [0, ""])
    assert.match(r.stderr, /unverified: foreign_transcript/u)
  }))
}

async function writeStallPreload(base) {
  const preload = path.join(base, "stall-gate.cjs")
  await fs.writeFile(preload, `const fs = require("node:fs"), orig = fs.lstatSync;
fs.lstatSync = function (p, ...r) {
  if (String(p).includes("turn-ends")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  return orig.call(this, p, ...r);
};
`)
  return preload
}

for (const host of ["copilot", "claude"]) {
  // Blocking synchronously inside the gate child's ledger check proves the supervisor kills it at the deadline.
  test(`${host}: a gate blocked in synchronous work still ends at the deadline with an unverified diagnostic and no late success`, { skip: process.platform === "win32" }, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" })
    const preload = await writeStallPreload(ctx.base)
    const r = await runHook(host, { ...f, env: { ...f.env, NODE_OPTIONS: `--require=${preload}` } })
    assert.equal(r.code, 0)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /unverified: deadline/u)
    assert.ok(r.ms < 2500, `${r.ms} ms`)
  }))
}

test("a turn-end hook that outlives its deadline exits 0 with an unverified diagnostic and no block", async () => {
  const code = `require(${JSON.stringify(path.join(PLUGIN, "hooks/lib/turn-end.cjs"))}).main(["node","x","copilot"], process.stdin, undefined, 20)`
  const r = await new Promise(resolve => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", c => { stdout += c }); child.stderr.on("data", c => { stderr += c })
    child.on("close", c => resolve({ c, stdout, stderr }))
  })
  assert.deepEqual([r.c, r.stdout, r.stderr], [0, "", "[desk-turn-end] unverified: deadline\n"])
})

for (const host of ["copilot", "claude"]) {
  test(`${host}: terminating the hook kills its gate child`, { skip: process.platform === "win32" }, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" })
    const preload = await writeStallPreload(ctx.base)
    const code = `require(${JSON.stringify(path.join(PLUGIN, "hooks/lib/turn-end.cjs"))}).main(["node","x",${JSON.stringify(host)}], process.stdin, undefined, 60000)`
    const parent = spawn(process.execPath, ["-e", code], { env: { ...f.env, CLAUDE_CONFIG_DIR: undefined, NODE_OPTIONS: `--require=${preload}` }, stdio: ["pipe", "ignore", "ignore"] })
    parent.stdin.end(JSON.stringify(f.payload))
    let child = ""
    for (let i = 0; i < 40 && !child; i++) { await new Promise(r => setTimeout(r, 100)); try { child = execFileSync("pgrep", ["-P", String(parent.pid)]).toString().trim() } catch { /* not spawned yet */ } }
    assert.ok(child, "gate child started")
    const closed = new Promise(r => parent.on("close", r))
    parent.kill("SIGTERM")
    await closed
    await new Promise(r => setTimeout(r, 300))
    let alive = true
    try { process.kill(Number(child), 0) } catch { alive = false }
    if (alive) process.kill(Number(child), "SIGKILL")
    assert.equal(alive, false, "gate child outlived its supervisor")
  }))
}

test("an untrusted ledger (symlink, loose mode, or FIFO) is reported as ledger_untrusted and never written", { skip: process.platform === "win32" }, () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" })
  const dir = path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills/desk/turn-ends")
  const external = path.join(ctx.base, "outside")
  await fs.mkdir(external, { recursive: true })
  await fs.mkdir(path.dirname(dir), { recursive: true })
  await fs.symlink(external, dir)
  assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "ledger_untrusted" })
  assert.deepEqual(await fs.readdir(external), [])

  await fs.unlink(dir)
  await fs.mkdir(dir, { mode: 0o700 })
  await fs.chmod(dir, 0o777)
  assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "ledger_untrusted" })
  assert.deepEqual(await fs.readdir(dir), [])

  await fs.chmod(dir, 0o700)
  execFileSync("mkfifo", [path.join(dir, `${ID}.jsonl`)])
  assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "ledger_untrusted" })
}))

test("a gate child that prints a result and then exits non-zero is unverified, never silent success", async () => {
  const hook = path.join(PLUGIN, "hooks/lib/turn-end.cjs")
  const code = `
    const cp = require("node:child_process"), real = cp.spawn
    cp.spawn = (cmd, args, o) => real(cmd, ["-e", "process.stdin.resume(); process.stdout.write(JSON.stringify({ output: { decision: 'block' } })); process.exit(23)"], o)
    require(${JSON.stringify(hook)}).main(["node","x","copilot"], process.stdin, undefined, 5000)`
  const r = await new Promise(resolve => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", c => { stdout += c }); child.stderr.on("data", c => { stderr += c })
    child.on("close", c => resolve({ c, stdout, stderr }))
    child.stdin.end(JSON.stringify({ sessionId: "s", transcriptPath: "/x" }))
  })
  assert.deepEqual([r.c, r.stdout, r.stderr], [0, "", "[desk-turn-end] unverified: guard_unavailable\n"])
})

test("a headless factory session and a subagent are excluded", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { reply: "x" })
  assert.equal((await checkTurnEnd({ ...f, env: { ...f.env, DESK_FACTORY_HEADLESS: "1" } })).status, "excluded")
  assert.equal((await checkTurnEnd({ ...f, payload: { ...f.payload, agentId: "a" } })).status, "excluded")
}))

test("the Ending line is read only from the reply's last lines", () => {
  assert.equal(endingOf("Ending: no ready work; checked: roadmap\n" + "x\n".repeat(8)), null)
  assert.equal(endingOf("**Ending: blocked; on: Ari; resume: say go**").kind, "blocked")
})

for (const host of ["copilot", "claude"]) {
  test(`${host}: structured task_focus turn_end lets clean operator replies pass without an Ending line (#2260)`, () => scratch(async ctx => {
    const cleanReply = "All set — ready for your confirmation on the rollout window."
    const blockedStep = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Confirm rollout window" } }, { ...focused("collaborating"), turn_end: { kind: "blocked", on: "Ari", resume: "Confirm rollout window" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, blockedStep], reply: cleanReply }))).status, "complete")
    assert.deepEqual((await ledger(ctx)).at(-1).ending, { kind: "blocked", on: "Ari", resume: "Confirm rollout window" })

    const prStep = ["bash", { command: "gh pr create --fill" }, PR]
    const doneStep = ["task_focus", { ...FOCUS, turn_end: { kind: "done", shipped: PR } }, { ...focused(), turn_end: { kind: "done", shipped: PR } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, prStep, doneStep], reply: "Opened the pull request." }))).status, "complete")

    const noWorkStep = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list and issue queue" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list and issue queue" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, noWorkStep], reply: "Nothing ready to pick up right now." }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "no_ready_work")

    const waitStep = ["task_focus", { turn_end: { kind: "waiting", on: "CI run", wake: WAKE_ID, expires: future(2), blocks: "merge" } }, { ...focused(), turn_end: { kind: "waiting", on: "CI run", wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, waitStep], reply: "Waiting for CI to finish." }))).status, "complete")
  }))

  test(`${host}: structured turn_end rejects stale, failed, malformed, mismatched, and unverified closures (#2260)`, () => scratch(async ctx => {
    const cleanReply = "Done talking."
    // Malformed turn_end in result (even if legacy Ending: is in prose, attempted structured closure is judged)
    const badShape = ["task_focus", { turn_end: { kind: "weird" } }, { ...focused(), turn_end: { kind: "weird" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, badShape], reply: "Ending: no ready work; checked: roadmap ready list" }))).status, "correction")
    // Unverified shipped ref in structured closure
    const forgedDone = ["task_focus", { turn_end: { kind: "done", shipped: OLD_PR } }, { ...focused(), turn_end: { kind: "done", shipped: OLD_PR } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, forgedDone], reply: cleanReply }))).status, "correction")
    // Shorthand turn_end when no card is focused or target mismatches
    const mismatch = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing", turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, mismatch], reply: cleanReply }))).status, "correction")
    // Request/result card mismatch
    const reqMismatch = ["task_focus", { ...FOCUS, turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing", turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, reqMismatch], reply: cleanReply }))).status, "correction")
    // Failed task_focus({ turn_end }) is ignored
    const failedCall = await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]],
      reply: cleanReply,
      edit(lines) {
        const i = lines.findLastIndex(l => l.type === "tool.execution_complete" || l.message?.content?.[0]?.type === "tool_result")
        if (host === "copilot") lines[i].data.success = false; else lines[i].message.content[0].is_error = true
      },
    })
    assert.equal((await checkTurnEnd(failedCall)).status, "correction")
    // Stale turn_end from an earlier turn does not carry into a new human turn
    const staleTurn = await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]],
      reply: cleanReply,
      edit(lines) {
        if (host === "copilot") {
          lines.pop()
          lines.push({ type: "user.message", timestamp: END, data: { content: "Check again.", interactionId: "h2" } })
          lines.push({ type: "assistant.message", timestamp: END, data: { content: cleanReply, interactionId: "h2", toolRequests: [] } })
        } else {
          lines.pop()
          lines.push({ type: "user", sessionId: ID, cwd: ctx.desk, timestamp: END, origin: { kind: "human" }, message: { role: "user", content: "Check again." } })
          lines.push({ type: "assistant", sessionId: ID, timestamp: END, message: { stop_reason: "end_turn", content: [{ type: "text", text: cleanReply }] } })
        }
      },
    })
    assert.equal((await checkTurnEnd(staleTurn)).status, "correction")
    // Switching focus clears prior turn_end
    const focusOther = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing" }]
    const closedFirst = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, closedFirst, focusOther], reply: cleanReply }))).status, "correction")
  }))

  test(`${host}: recurring save_session_automation survives subsequent scheduled wake turns while one-shot expiry and card provenance stay strict (#2226)`, () => scratch(async ctx => {
    // Turn 1 (at START = 08:00): recurring automation saved with initial nextRunAt = 08:00:30 (future at save time, past by END = 08:01!).
    const firstFire = new Date(Date.parse(START) + 30_000).toISOString()
    const recurringReceipt = receipt(0, { interval: "minutes", nextRunAt: firstFire })
    const recurringStep = ["save_session_automation", { interval: "minutes", every_minutes: 15, prompt: "safety net" }, recurringReceipt]
    const waitTurnEnd = ["task_focus", { turn_end: { kind: "waiting", on: "CI checks", wake: WAKE_ID, expires: future(2), blocks: "merge" } }, { ...focused(), turn_end: { kind: "waiting", on: "CI checks", wake: WAKE_ID, expires: future(2), blocks: "merge" } }]

    // Recurring automation still valid on Turn 2 after firstFire passed!
    const wakeTurn = await fixture(ctx, host, { steps: [FOCUS_STEP, recurringStep, waitTurnEnd], reply: "Still waiting on CI." })
    assert.equal((await checkTurnEnd(wakeTurn)).status, "complete")

    // One-shot automation whose nextRunAt passed is still rejected!
    const onceExpired = ["save_session_automation", { interval: "once", prompt: "once" }, receipt(0, { interval: "once", nextRunAt: firstFire })]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, onceExpired, waitTurnEnd], reply: "Waiting." }))).status, "correction")

    // Recurring automation older than 7 days (MAX_WAIT_MS) is not trusted forever!
    assert.equal((await checkTurnEnd({ ...wakeTurn, now: () => Date.parse(START) + 8 * 24 * 3600_000 })).status, "correction")

    // External cancellation observed via get_session_automation invalidates the recurring wake!
    const cancelled = ["get_session_automation", {}, { sessionId: ID, automation: null }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, recurringStep, cancelled, waitTurnEnd], reply: "Waiting." }))).status, "correction")

    // get_session_automation preserves card provenance: a wake saved under OTHER (or unfocused) cannot be laundered onto FOCUS!
    const focusOther = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing" }]
    const readBack = ["get_session_automation", {}, receipt(2)]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [focusOther, WAKE_STEP, FOCUS_STEP, readBack, waitTurnEnd], reply: "Waiting." }))).status, "correction")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [WAKE_STEP, FOCUS_STEP, readBack, waitTurnEnd], reply: "Waiting." }))).status, "correction")

    // A late get_session_automation that started BEFORE save_session_automation({ clear: true }) cannot resurrect the cleared wake!
    const lateGet = await fixture(ctx, host, {
      steps: [FOCUS_STEP, WAKE_STEP, readBack, CLEAR_STEP, waitTurnEnd],
      reply: "Waiting.",
      edit: resultAfter(host, "c2", "c3"),
    })
    assert.equal((await checkTurnEnd(lateGet)).status, "correction")
  }))

  test(`${host}: task_update move and track_update rename keep focus and produced evidence attributed (#1811/#2260)`, () => scratch(async ctx => {
    const prStep = ["bash", { command: "gh pr create --fill" }, PR]
    const moveStep = ["task_update", { ...FOCUS, to_slug: "keep-moving-v2" }, { from: "desk-plugin/keep-moving", to: "desk-plugin/keep-moving-v2" }]
    const renameStep = ["track_update", { slug: "desk-plugin", rename_to: "desk-core" }, { from: "desk-plugin", to: "desk-core" }]
    const closeMoved = ["task_focus", { turn_end: { kind: "done", shipped: PR } }, { status: "focused", track: "desk-core", slug: "keep-moving-v2", task_status: "processing", turn_end: { kind: "done", shipped: PR } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, prStep, WAKE_STEP, moveStep, renameStep, closeMoved], reply: "Shipped." }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).card, "desk-core/keep-moving-v2")
    const closeWait = ["task_focus", { turn_end: { kind: "waiting", on: "CI", wake: WAKE_ID, expires: future(2), blocks: "merge" } }, { status: "focused", track: "desk-core", slug: "keep-moving-v2", task_status: "processing", turn_end: { kind: "waiting", on: "CI", wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, moveStep, renameStep, closeWait], reply: "Waiting." }))).status, "complete")
  }))
}

test("copilot: scheduled wake and autopilot continuation turns clear stale turn_end and judge the new turn", () => scratch(async ctx => {
  const closedTurn1 = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
  for (const secondUser of [
    { type: "user.message", timestamp: END, data: { content: "Scheduled wake.", source: "schedule-tick", interactionId: "h2" } },
    { type: "user.message", timestamp: END, data: { content: "Continue.", isAutopilotContinuation: true, interactionId: "h2" } },
  ]) {
    const f = await fixture(ctx, "copilot", {
      steps: [FOCUS_STEP, closedTurn1],
      reply: "Turn 2 reply without a fresh closure.",
      edit(lines) {
        lines.pop()
        lines.push(secondUser)
        lines.push({ type: "assistant.message", timestamp: END, data: { content: "Turn 2 reply without a fresh closure.", interactionId: "h2", toolRequests: [] } })
      },
    })
    assert.equal((await checkTurnEnd(f)).status, "correction")
  }
}))
