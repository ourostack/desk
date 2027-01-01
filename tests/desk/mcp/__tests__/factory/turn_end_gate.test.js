import { after, test } from "node:test"
import assert from "node:assert/strict"
import fsSync, { promises as fs, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync, execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import childAgent from "../../../../../plugins/desk/hooks/lib/child-agent.cjs"
import sharedComputer from "../../../../../plugins/desk/hooks/lib/shared-computer.cjs"
import { checkTurnEnd, classifyPauseIntent, endingOf, errorDetail, headlessCheck, judge } from "../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs"
import { findings } from "../../../../../plugins/desk/mcp/src/runtime/keepers.js"
import { endingsDir, readEndings } from "../../../../../plugins/desk/mcp/src/runtime/outcomes.js"
import { EXACT, sameFile } from "../../../../../plugins/desk/mcp/src/util/file-identity.js"
import { scratch, ID, START, END } from "./_session_helpers.js"
import { removeTree } from "../_remove_tree.js"

const NOW = Date.parse(END)
const PR = "https://github.com/ourostack/desk/pull/1900"
const RUN = "https://github.com/ourostack/desk/actions/runs/77001122"
const JOB = `${RUN}/job/88009911`
const ISSUE = "https://github.com/ourostack/desk/issues/2064"
const FOCUS = { track: "desk-plugin", slug: "keep-moving" }
const focused = (status = "processing") => ({ status: "focused", track: FOCUS.track, slug: FOCUS.slug, task_status: status })
const future = hours => new Date(NOW + hours * 3600_000).toISOString()

function isolatedEnv(ctx, extra = {}) {
  const env = {
    ...ctx.env,
    XDG_CONFIG_HOME: path.join(ctx.base, ".config"),
    GH_CONFIG_DIR: path.join(ctx.base, ".config", "gh"),
    GIT_CONFIG_GLOBAL: path.join(ctx.base, ".gitconfig"),
  }
  for (const key of ["APPDATA", "DESK_REGISTRY"]) delete env[key]
  return { ...env, ...extra }
}

async function writeCrewRoster(deskDir, rows) {
  await fs.mkdir(path.join(deskDir, "_meta"), { recursive: true })
  const body = ["| alias | identity |", "| --- | --- |", ...rows.map(([a, id]) => `| ${a} | ${id} |`)].join("\n") + "\n"
  await fs.writeFile(path.join(deskDir, "_meta", "desks.md"), body)
}

async function writeGhHosts(ctx, logins) {
  const dir = path.join(ctx.base, ".config", "gh")
  await fs.mkdir(dir, { recursive: true })
  const [first, ...rest] = logins
  const lines = ["github.com:", `  user: ${first}`, "  users:", ...[first, ...rest].map(l => `    ${l}:\n      oauth_token: redacted`)]
  await fs.writeFile(path.join(dir, "hosts.yml"), lines.join("\n") + "\n")
}

async function writeGitUser(file, name) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `[user]\n\tname = ${name}\n`)
}

// Each step is [toolName, args, result]; the session ends its turn with `reply`.
async function fixture(ctx, host, { steps = [["task_focus", FOCUS, focused()]], reply, edit, stopActive = false, envExtra = {}, sessionId = ID } = {}) {
  const log = host === "copilot" ? path.join(ctx.env.COPILOT_HOME, "session-state", sessionId, "events.jsonl") : path.join(ctx.base, ".claude/projects/test", `${sessionId}.jsonl`)
  const name = n => n.startsWith("desk:") ? n.slice(5) : (host === "copilot" ? (/^(task_|track_)/.test(n) ? `desk-${n}` : n) : (/^(task_|track_)/.test(n) ? `mcp__desk__${n}` : n))
  const payload = host === "copilot"
    ? { sessionId, cwd: ctx.desk, timestamp: Date.parse(END), transcriptPath: log, stopReason: "end_turn", stop_hook_active: stopActive }
    : { session_id: sessionId, cwd: ctx.desk, transcript_path: log, hook_event_name: "Stop", stop_hook_active: stopActive, last_assistant_message: reply }
  const lines = host === "copilot"
    ? [{ type: "session.start", timestamp: START, data: { sessionId, context: { cwd: ctx.desk } } },
      { type: "user.message", timestamp: START, data: { content: "Go.", interactionId: "h1" } }]
    : [{ type: "user", sessionId, cwd: ctx.desk, timestamp: START, origin: { kind: "human" }, message: { role: "user", content: "Go." } }]
  steps.forEach(([tool, args, result], i) => {
    const content = typeof result === "string" ? result : JSON.stringify(result)
    if (host === "copilot") lines.push(
      { type: "tool.execution_start", timestamp: START, data: { toolCallId: `c${i}`, toolName: name(tool), arguments: args } },
      { type: "tool.execution_complete", timestamp: START, data: { toolCallId: `c${i}`, success: true, interactionId: "h1", result: { content } } })
    else lines.push(
      { type: "assistant", sessionId, timestamp: START, message: { content: [{ type: "tool_use", id: `c${i}`, name: name(tool), input: args }] } },
      { type: "user", sessionId, timestamp: START, message: { content: [{ type: "tool_result", tool_use_id: `c${i}`, content }] } })
  })
  if (host === "copilot") lines.push({ type: "assistant.message", timestamp: END, data: { content: reply, interactionId: "h1", toolRequests: [] } })
  else lines.push({ type: "assistant", sessionId, timestamp: END, message: { stop_reason: "end_turn", content: [{ type: "text", text: reply }] } })
  if (edit) edit(lines)
  await fs.mkdir(path.dirname(log), { recursive: true })
  await fs.writeFile(log, lines.map(x => JSON.stringify(x)).join("\n") + "\n")
  return { host, payload, env: isolatedEnv(ctx, envExtra), now: () => NOW }
}
const ledger = async ctx => (await fs.readFile(path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills/desk/turn-ends", `${ID}.jsonl`), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse)
function consumeSessionWait(raw, session) {
  const unknown = { version: 1, state: "unknown" }
  if (!raw.endsWith("\n")) return unknown
  let rows
  try { rows = raw.trimEnd().split("\n").map(JSON.parse) } catch { return unknown }
  if (rows.some(e => e.session !== session || !Number.isFinite(Date.parse(e.turn_ended_at ?? e.at)))) return unknown
  const time = e => Date.parse(e.turn_ended_at ?? e.at)
  const newest = Math.max(...rows.map(time))
  const latest = rows.filter(e => time(e) === newest)
  const wait = latest[0]?.session_wait
  if (wait?.version !== 1 || !["waiting", "clear", "unknown"].includes(wait.state)) return unknown
  if (latest.some(e => JSON.stringify(e.session_wait) !== JSON.stringify(wait))) return unknown
  if (wait.state === "waiting" && (!wait.on || !/Z$/.test(wait.next_check) || !Number.isFinite(Date.parse(wait.next_check)))) return unknown
  return wait
}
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
  test(`${host}: an open card with no closure is recorded and noted, and the turn is never held`, () => scratch(async ctx => {
    for (const stopActive of [false, true]) {
      const r = await checkTurnEnd(await fixture(ctx, host, { reply: "Working on it, more soon.", stopActive }))
      assert.equal(r.status, "unverified")
      assert.equal(r.output, undefined)
      assert.equal(r.diagnostic, undefined)
      assert.match(r.note, /desk-plugin\/keep-moving/u)
      for (const kind of ["done", "waiting", "blocked", "no_ready_work"]) assert.ok(r.note.includes(`"${kind}"`), kind)
    }
    assert.deepEqual((await ledger(ctx)).map(e => e.ending.kind), ["unverified", "unverified"])
  }))
  test(`${host}: lines with no timestamp are skipped, as Claude Code writes them`, () => scratch(async ctx => {
    // The shapes Claude Code 2.1.358 writes between a turn's lines, with their values made up.
    const untimed = [
      { type: "mode", mode: "normal", sessionId: ID },
      { type: "permission-mode", permissionMode: "default", sessionId: ID },
      { type: "last-prompt", lastPrompt: "Go.", sessionId: ID },
    ]
    const f = await fixture(ctx, host, { reply: "Ending: no ready work; checked: the issue queue", edit(lines) { lines.unshift(...untimed); lines.splice(4, 0, untimed[0]); lines.push(untimed[2]) } })
    assert.deepEqual(await checkTurnEnd(f), { status: "complete" })
    assert.equal((await ledger(ctx))[0].ending.kind, "no_ready_work")
  }))
  test(`${host}: an open card whose ending can't be judged says so in the ledger`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "More soon." })
    await fs.appendFile(f.payload.transcriptPath ?? f.payload.transcript_path, "{half a line\n")
    assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "transcript_unreadable", card: "desk-plugin/keep-moving" })
    assert.deepEqual((await ledger(ctx)).map(e => [e.card, e.ending]), [["desk-plugin/keep-moving", { kind: "unverified", why: "Desk could not judge this ending (transcript_unreadable)" }]])
    assert.match((await ledger(ctx))[0].detail, /^line \d+ \(byte \d+\) is not JSON \(SyntaxError\)$/u)
  }))
  test(`${host}: the ledger says why a transcript was unreadable, and never quotes it`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "More soon." })
    const log = f.payload.transcriptPath ?? f.payload.transcript_path
    const original = await fs.readFile(log)
    const lines = original.toString("utf8").split("\n").filter(Boolean).length
    await fs.appendFile(log, "null\n")
    assert.equal((await checkTurnEnd(f)).diagnostic, "transcript_unreadable")
    await fs.writeFile(log, Buffer.concat([original, Buffer.from([0xff, 0x0a])]))
    assert.equal((await checkTurnEnd(f)).diagnostic, "transcript_unreadable")
    await fs.writeFile(log, Buffer.concat([original, Buffer.from('{"secret":"do-not-quote"')]))
    assert.equal((await checkTurnEnd(f)).diagnostic, "transcript_unreadable")
    const details = (await ledger(ctx)).map(e => e.detail)
    assert.match(details[0], new RegExp(`^line ${lines + 1} \\(byte ${original.length}\\) broke the gate \\(TypeError at (?:[\\w$.]+ \\()?turn-end-gate\\.cjs:\\d+:\\d+\\)?\\)$`, "u"))
    assert.equal(details[1], `line ${lines + 1} (byte ${original.length}) is not UTF-8`)
    assert.equal(details[2], `line ${lines + 1} (byte ${original.length}) is not JSON (SyntaxError); it is the last line and has no line ending`)
    assert.ok(details.every(d => !d.includes("do-not-quote") && !d.includes(ctx.base)))
  }))
  test(`${host}: an ending Desk can't judge before it finds a card is in the ledger with no card, and its reader doesn't count it`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "More soon." })
    const log = f.payload.transcriptPath ?? f.payload.transcript_path
    assert.deepEqual(await checkTurnEnd({ ...f, giveUpAt: 0 }), { status: "unavailable", diagnostic: "deadline" })
    await fs.writeFile(log, "x".repeat(2 * 1024 * 1024 + 1))
    assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "transcript_unreadable" })
    await fs.truncate(log, 16 * 1024 * 1024 + 1)
    assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "transcript_limit" })
    const elsewhere = path.join(ctx.base, "other.jsonl")
    assert.deepEqual(await checkTurnEnd({ ...f, payload: { ...f.payload, ...(host === "copilot" ? { transcriptPath: elsewhere } : { transcript_path: elsewhere }) } }), { status: "unavailable", diagnostic: "foreign_transcript" })
    assert.deepEqual((await ledger(ctx)).map(e => [e.card, e.ending.why]), ["deadline", "transcript_unreadable", "transcript_limit", "foreign_transcript"].map(code => [null, `Desk could not judge this ending (${code})`]))
    assert.deepEqual(readEndings(endingsDir(ctx.env)), [])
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
    for (const reply of bad) assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply }))).status, "unverified", reply)
  }))
  test(`${host}: a wake cited only in the reply, or from a tool that registers none, is no wake`, () => scratch(async ctx => {
    const steps = [["task_focus", FOCUS, focused()], ["bash", { command: "echo wake-ci-77" }, "wake-ci-77"]]
    const reply = `Ending: waiting; on: CI; wake: wake-ci-77; expires: ${future(2)}; blocks: merge`
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply }))).status, "unverified")
  }))
  test(`${host}: blocked needs a named person and a resume step`, () => scratch(async ctx => {
    await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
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
      "Ending: blocked; on: GitHub Actions; resume: approve the deployment in console",
      "Ending: blocked; on: the CI pipeline; resume: confirm the rollout window",
      "Ending: blocked; on: release workflow; resume: approve the release tag",
      "Ending: blocked; on: dependabot; resume: confirm the version bump",
      "Ending: blocked; on: merge queue; resume: approve the rollout",
      "Ending: blocked; on: github-actions[bot]; resume: approve the release tag",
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
      assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply }))).status, "unverified", reply)
    }
  }))
  test(`${host}: done must cite something a tool of this session produced, not a typed link`, () => scratch(async ctx => {
    const steps = [["task_focus", FOCUS, focused()], ["bash", { command: "gh ouro-pr" }, `ouro-pr: opened\n${PR}`]]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: `Ending: done; shipped: ${PR}` }))).status, "complete")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: "Ending: done; shipped: https://github.com/ourostack/desk/pull/1" }))).status, "unverified")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: "Ending: done; shipped: 1234567890abcdef1234567890abcdef12345678" }))).status, "unverified")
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

const CREATE_PR = "gh pr create --title sample --body sample"
const SHELL_END = "<shellId: 1 completed with exit code 0>"
const creationEvent = lines => lines.find(line => line.type === "tool.execution_complete" && line.data.toolCallId === "c1").data

test("copilot: task_focus can cite the PR just created before the shell completion line (#3619)", () => scratch(async ctx => {
  const shipped = "https://github.com/owner/repo/pull/42"
  const turn_end = { kind: "done", shipped }
  for (const [command, output] of [
    [CREATE_PR, shipped],
    [CREATE_PR, `${shipped}\n${SHELL_END}`],
    [CREATE_PR, `${shipped}\n\n${SHELL_END}`],
    ["gh pr create --body '--help' --title '--dry-run'", `${shipped}\n${SHELL_END}`],
    ["gh ouro-pr --draft", `ouro-pr: pushing\r\n${shipped}\r\nouro-pr: opened\r\n${SHELL_END}`],
  ]) {
    const steps = [FOCUS_STEP, ["bash", { command }, output], ["task_focus", { turn_end }, { ...focused(), turn_end }]]
    const result = await checkTurnEnd(await fixture(ctx, "copilot", { steps, reply: "Opened the PR.", edit(lines) { creationEvent(lines).result.isError = false } }))
    assert.equal(result.status, "complete", result.note)
    assert.deepEqual((await ledger(ctx)).at(-1).ending, turn_end)
  }
}))

test("a PR URL with a shell completion line needs a successful Copilot creation on this card (#3619)", () => scratch(async ctx => {
  const output = `${PR}\n${SHELL_END}`
  const create = ["bash", { command: CREATE_PR }, output]
  for (const [host, steps, edit] of [
    ["claude", [FOCUS_STEP, ["Bash", { command: CREATE_PR }, output]]],
    ["copilot", [FOCUS_STEP, ["powershell", { command: CREATE_PR }, output]]],
    ["copilot", [create, FOCUS_STEP]],
    ["copilot", [FOCUS_STEP, create], lines => { delete creationEvent(lines).success }],
    ["copilot", [FOCUS_STEP, create], lines => { creationEvent(lines).success = false }],
    ["copilot", [FOCUS_STEP, create], lines => { creationEvent(lines).result.isError = true }],
  ]) {
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply: done(PR), edit }))).status, "unverified")
  }
  for (const command of [
    "gh pr view 1900", "gh ouro-pr --help", "gh pr create --dry-run", "gh pr create --dry-run=true",
    "gh pr create --body '--help' --web=true", "gh ouro-pr --help=true", `env ${CREATE_PR}`, `${CREATE_PR} && true`,
  ]) {
    const steps = [FOCUS_STEP, ["bash", { command }, output]]
    assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { steps, reply: done(PR) }))).status, "unverified", command)
  }
}))

test("an existing PR reported by a create command verifies a wait but never counts as shipped (#3619)", () => scratch(async ctx => {
  for (const command of ["gh ouro-pr", "gh pr create"]) {
    for (const suffix of ["", `\n${SHELL_END}`]) {
      const steps = [FOCUS_STEP, ["bash", { command }, `already exists:\n${PR}${suffix}`]]
      assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { steps, reply: done(PR) }))).status, "unverified", command)
      const reply = `${wait()}; condition: ${PR}`
      const result = await checkTurnEnd(await fixture(ctx, "copilot", { steps: [...steps, WAKE_STEP], reply }))
      assert.equal(result.status, "complete", result.note)
      assert.equal((await ledger(ctx)).at(-1).ending.condition.source, command)
    }
  }
}))

test("invalid PR creation output stays unverified without blaming a simple command (#3619)", () => scratch(async ctx => {
  for (const output of [
    `${PR}\n<shellId: 1 completed with exit code 1>`, `${PR}\n<shellId: x completed with exit code 0>`,
    `${PR}${SHELL_END}`, `${PR}\n${SHELL_END}\n${SHELL_END}`, `${PR}\nextra\n${SHELL_END}`, `${PR}\n${SHELL_END}\nextra`,
    `${PR}\n${SHELL_END}\n${PR}`, `A pull request already exists:\n${PR}\n${SHELL_END}`,
  ]) {
    const steps = [FOCUS_STEP, ["bash", { command: CREATE_PR }, output]]
    const result = await checkTurnEnd(await fixture(ctx, "copilot", { steps, reply: done(PR) }))
    assert.equal(result.status, "unverified", output)
    assert.doesNotMatch(result.note, /single simple command|wrapper/u)
  }
}))

for (const host of ["copilot", "claude"]) {
  const verdict = async (ctx, steps, reply, extra = {}) => (await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, ...steps], reply, ...extra }))).status
  test(`${host}: read-only output and unrecognized shell shapes are never produced work`, () => scratch(async ctx => {
    const cases = [
      [["bash", { command: "gh pr view 1 --json url" }, OLD_PR]],
      [["bash", { command: "git log -1" }, `commit ${SHA}0000000000000000000000000000000000`]],
      [["bash", { command: "gh api repos/ourostack/desk/pulls/1" }, { html_url: OLD_PR, state: "closed", merged: true }]],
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
    for (const steps of cases) assert.equal(await verdict(ctx, steps, done(steps[0][2].url ?? OLD_PR)), "unverified", JSON.stringify(steps))
    assert.equal(await verdict(ctx, [cases[1][0]], done(SHA)), "unverified")
  }))
  test(`${host}: a single simple gh pr create, gh ouro-pr or git commit is produced work`, () => scratch(async ctx => {
    assert.equal(await verdict(ctx, [["bash", { command: 'gh pr create --title "Fix it" --fill' }, `${PR}\n`]], done(PR)), "complete")
    assert.equal(await verdict(ctx, [["bash", { command: "gh ouro-pr --draft" }, `ouro-pr: pushing\n${PR}`]], done(PR)), "complete")
    assert.equal(await verdict(ctx, [["bash", { command: 'git commit -m "Fix it, then more"' }, `[lane/x (root-commit) ${SHA}] Fix it\n 1 file changed`]], done(SHA)), "complete")
    assert.equal(await verdict(ctx, [["bash", { command: 'git commit -m "x"' }, `[lane/x ${SHA}] x`]], done(OLD_PR)), "unverified")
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
    for (const steps of bad) assert.equal(await verdict(ctx, steps, wait()), "unverified", JSON.stringify(steps))
    assert.equal(await verdict(ctx, [WAKE_STEP, ["save_session_automation", { interval: "once" }, other]], wait("b509f765-4e51-45e1-affb-304eff83121e")), "complete")
    assert.equal(await verdict(ctx, [WAKE_STEP, CLEAR_STEP, WAKE_STEP], wait()), "complete")
    assert.equal(await verdict(ctx, [["get_session_automation", {}, receipt()]], wait()), "complete")
  }))
  test(`${host}: a registration replaced while no card is focused still supersedes the earlier one`, () => scratch(async ctx => {
    const W2 = "b509f765-4e51-45e1-affb-304eff83121e"
    const second = ["save_session_automation", { interval: "once" }, receipt(2, { id: W2 })]
    const unfocus = ["task_focus", { clear: true }, { status: "cleared" }]
    assert.equal(await verdict(ctx, [WAKE_STEP, unfocus, second, FOCUS_STEP], wait()), "unverified")
    assert.equal(await verdict(ctx, [WAKE_STEP, unfocus, second, FOCUS_STEP], wait(W2)), "unverified")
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
    assert.equal(await verdict(ctx, [], done(PR), { steps: [pr, FOCUS_STEP] }), "unverified")
    assert.equal(await verdict(ctx, [], done(PR), { steps: [FOCUS_STEP, focusOther, pr, FOCUS_STEP] }), "unverified")
    assert.equal(await verdict(ctx, [], wait(), { steps: [WAKE_STEP, FOCUS_STEP] }), "unverified")
    assert.equal(await verdict(ctx, [], wait(), { steps: [FOCUS_STEP, focusOther, WAKE_STEP, FOCUS_STEP] }), "unverified")
    // same card, resumed after focus moved away and back, or after another user turn's focus
    assert.equal(await verdict(ctx, [], done(PR), { steps: [FOCUS_STEP, pr, focusOther, FOCUS_STEP] }), "complete")
    assert.equal(await verdict(ctx, [], wait(), { steps: [FOCUS_STEP, WAKE_STEP, focusOther, FOCUS_STEP] }), "complete")
  }))
}

test("an unsupported registrar or a shell compound is named in the note, not counted", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, ["save_workflow", { name: "n" }, { id: "wf-77777" }]], reply: wait("wf-77777") })
  const r = await checkTurnEnd(f)
  assert.equal(r.status, "unverified")
  assert.match(r.note, /save_workflow/u)
  assert.match(r.note, /only save_session_automation/u)
  const g = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, ["bash", { command: `gh pr create && echo ${PR}` }, PR]], reply: done(PR) })
  assert.match((await checkTurnEnd(g)).note, /single simple command/u)
}))

test("an unwritable ledger is an unverified diagnostic, never a verified ending", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" })
  const file = path.join(ctx.base, "not-a-dir")
  await fs.writeFile(file, "x")
  const r = await checkTurnEnd({ ...f, env: { ...f.env, XDG_STATE_HOME: file } })
  assert.deepEqual(r, { status: "unavailable", diagnostic: "ledger_unwritable", card: "desk-plugin/keep-moving" })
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
    assert.equal(await verdict([FOCUS_STEP, CREATE, toOther], done(PR), "c1", "c2"), "unverified")
    assert.equal(await verdict([CREATE, FOCUS_STEP], done(PR), "c0", "c1"), "unverified")
    assert.equal(await verdict([FOCUS_STEP, WAKE_STEP, toOther], wait(), "c1", "c2"), "unverified")
    assert.equal(await verdict([WAKE_STEP, FOCUS_STEP], wait(), "c0", "c1"), "unverified")
  })
  test(`${host}: a call invoked under a card still counts for it after focus leaves and returns before the result`, async () => {
    const toOther = ["task_focus", OTHER, focused()]
    assert.equal(await verdict([FOCUS_STEP, CREATE, toOther, FOCUS_STEP], done(PR), "c1", "c3"), "complete")
    assert.equal(await verdict([FOCUS_STEP, WAKE_STEP, toOther, FOCUS_STEP], wait(), "c1", "c3"), "complete")
  })
}

// The real hook against isolated session fixtures. The command each host's manifest registers runs it in the background on macOS and Linux, where its diagnostics
// go nowhere, so these tests run it in the foreground, as Windows does, unless they pass `registered` (runtime/busy_machine_hooks.test.js covers the rest).
const PLUGIN = fileURLToPath(new URL("../../../../../plugins/desk", import.meta.url))
const manifest = async name => JSON.parse(await fs.readFile(path.join(PLUGIN, "hooks", name), "utf8"))
// Two node processes start inside the hook's 1.5 s deadline, and a busy CI runner can spend all of it on that. So a test of what the hook decides gives
// it a minute, and only a test of the deadline itself passes `realDeadline`.
const PATIENT = path.join(mkdtempSync(path.join(os.tmpdir(), "desk-turn-end-patient-")), "patient.cjs")
writeFileSync(PATIENT, `const hook = require(${JSON.stringify(path.join(PLUGIN, "hooks/lib/turn-end.cjs"))}), main = hook.main;
hook.main = (argv, stdin, io) => main(argv, stdin, io, 60000);
`)
after(() => removeTree(path.dirname(PATIENT)))
async function runHook(host, f, { stdin = JSON.stringify(f.payload), keepOpen = false, realDeadline = false, registered = false, nodeOptions = "" } = {}) {
  const m = host === "copilot" ? (await manifest("copilot-hooks.json")).hooks.agentStop[0] : (await manifest("hooks.json")).hooks.Stop[0].hooks[0]
  const registeredCommand = host === "copilot" ? (process.platform === "win32" ? m.powershell : m.bash) : m.command
  const command = registered ? registeredCommand.replaceAll("${PLUGIN_ROOT}", PLUGIN).replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN) : `node "${PLUGIN}/hooks/turn-end.cjs" ${host}`
  const started = Date.now()
  return new Promise(resolve => {
    const env = { ...f.env, CLAUDE_CONFIG_DIR: undefined }
    if (!realDeadline) env.NODE_OPTIONS = `--require=${JSON.stringify(PATIENT)} ${nodeOptions}`.trim()
    const shell = registered && host === "claude" && process.platform === "win32" ? path.join(process.env.ProgramFiles, "Git", "bin", "bash.exe") : true
    const child = spawn(command, { shell, env, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", c => { stdout += c }); child.stderr.on("data", c => { stderr += c })
    child.on("close", code => resolve({ code, stdout, stderr, ms: Date.now() - started, timeout: m.timeout ?? m.timeoutSec }))
    child.stdin.on("error", () => {})
    if (keepOpen) child.stdin.write(stdin); else child.stdin.end(stdin)
  })
}
for (const host of ["copilot", "claude"]) {
  test(`${host}: the stop producer records a no-automation wait, replaces it, and clears it without changing another session (#4358)`, () => scratch(async ctx => {
    const otherId = "dc6418b8-8ea4-47b6-9e90-d5cf190dc844"
    const next = new Date(Date.now() + 3600_000).toISOString()
    const first = { kind: "waiting", on: "synthetic release", expires: next, blocks: "verify installation" }
    const second = { ...first, on: "synthetic consumer acknowledgement", expires: new Date(Date.now() + 7200_000).toISOString() }
    const fileFor = session => path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "turn-ends", `${session}.jsonl`)
    const current = async session => {
      return consumeSessionWait(await fs.readFile(fileFor(session), "utf8"), session)
    }
    const invoke = async (f, sessionId) => {
      const count = (await fs.readFile(fileFor(sessionId), "utf8").catch(() => "")).split("\n").length
      const started = Date.now()
      if (host === "copilot") f.payload.timestamp = started
      const log = f.payload.transcriptPath ?? f.payload.transcript_path
      const rows = (await fs.readFile(log, "utf8")).trimEnd().split("\n").map(JSON.parse)
      for (const row of rows) row.timestamp = new Date(started).toISOString()
      await fs.writeFile(log, rows.map(row => JSON.stringify(row)).join("\n") + "\n")
      assert.equal((await runHook(host, f, { registered: true })).code, 0)
      const note = path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "turn-end-notes", `${sessionId}.json`)
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const raw = await fs.readFile(fileFor(sessionId), "utf8").catch(() => "")
        const after = await fs.readFile(note, "utf8").then(JSON.parse, () => ({ after: 0 }))
        if (raw.split("\n").length > count && after.after >= started) return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.fail("the registered stop hook did not finish its session receipt")
    }
    const waiting = async (turn_end, sessionId = ID) => {
      const f = await fixture(ctx, host, {
        sessionId,
        steps: [FOCUS_STEP, ["task_focus", { turn_end }, { ...focused(), turn_end }]],
        reply: "The next check is recorded.",
      })
      await invoke(f, sessionId)
    }
    await waiting(first, otherId)
    const other = await current(otherId)
    const otherFile = path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "turn-ends", `${otherId}.jsonl`)
    const otherBytes = await fs.readFile(otherFile, "utf8")
    await waiting(first)
    assert.deepEqual(await current(ID), { version: 1, state: "waiting", on: first.on, next_check: next })
    const noteFile = path.join(ctx.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "turn-end-notes", `${ID}.json`)
    assert.equal(JSON.parse(await fs.readFile(noteFile, "utf8")).note, null, "an optional wake must not produce a missing-wake correction")
    await waiting(second)
    assert.deepEqual(await current(ID), { version: 1, state: "waiting", on: second.on, next_check: second.expires })
    const completed = await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["task_focus", { clear: true }, { status: "cleared" }]],
      reply: "All synthetic work is finished.",
    })
    await invoke(completed, ID)
    assert.deepEqual(await current(ID), { version: 1, state: "clear" })
    assert.deepEqual(await current(otherId), other)
    assert.equal(await fs.readFile(otherFile, "utf8"), otherBytes)
    const raw = await fs.readFile(fileFor(ID), "utf8")
    const rows = raw.trimEnd().split("\n").map(JSON.parse)
    assert.equal(new Set(rows.map(e => e.turn_ended_at)).size, rows.length)
    assert.deepEqual(consumeSessionWait(rows.toReversed().map(e => JSON.stringify(e)).join("\n") + "\n", ID), { version: 1, state: "clear" })
    const tied = { ...rows[0], turn_ended_at: rows.at(-1).turn_ended_at }
    assert.equal(consumeSessionWait([rows.at(-1), tied].map(e => JSON.stringify(e)).join("\n") + "\n", ID).state, "unknown")
    assert.equal(consumeSessionWait(raw + "{", ID).state, "unknown")
  }))
  test(`${host}: uncertain intent never clears a wait, and a completed card may still declare a release wait (#4358)`, () => scratch(async ctx => {
    const declared = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    const close = turn_end => ["task_focus", { turn_end }, { ...focused(), turn_end }]
    for (const [expires, reason] of [
      [future(-1), "past"],
      ["2026-09-26T10:00:00", "missing timezone"],
      ["not-a-time", "malformed"],
      ["2026-09-31T10:01:00Z", "impossible calendar day"],
      ["2026-09-31T12:01:00+02:00", "an offset cannot make an impossible day valid"],
    ]) {
      const bad = { ...declared, expires }
      await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, close(bad)], reply: "Check recorded." }))
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, "unknown", reason)
    }
    for (const [expires, next_check] of [
      ["2026-09-26T12:01:00+02:00", future(2)],
      ["2026-09-26T10:01Z", future(2)],
      ["2026-09-27T00:01+14:00", future(2)],
      ["2026-09-26T12:01:00.123+02:00", "2026-09-26T10:01:00.123Z"],
    ]) {
      const offset = { ...declared, expires }
      await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, close(offset)], reply: "Check recorded." }))
      assert.deepEqual((await ledger(ctx)).at(-1).session_wait, { version: 1, state: "waiting", on: "release", next_check })
    }
    const closed = ["task_focus", FOCUS, focused("done")]
    await checkTurnEnd(await fixture(ctx, host, {
      steps: [closed],
      reply: `Ending: waiting; on: release; expires: ${future(2)}; blocks: installation`,
    }))
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, "waiting")
    await checkTurnEnd(await fixture(ctx, host, { reply: "More soon." }))
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, "unknown")
    await checkTurnEnd(await fixture(ctx, host, { steps: [closed], reply: "Installation checked; finished." }))
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, "clear")
  }))
  test(`${host}: rejected or truncated declarations without focus remain unknown, while a confirmed clear still clears (#4358)`, () => scratch(async ctx => {
    const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    for (const result of [{ error: "no focused task" }, '{"status":"focused"']) {
      const f = await fixture(ctx, host, {
        steps: [["task_focus", { turn_end }, result]],
        reply: "I will check later.",
      })
      await checkTurnEnd(f)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, "unknown")
    }
    const rejected = await fixture(ctx, host, {
      steps: [["task_focus", { turn_end }, { error: "no focused task" }]],
      reply: "I will check later.",
      edit(lines) {
        if (host === "copilot") lines.find(e => e.type === "tool.execution_complete").data.success = false
        else lines.find(e => e.message?.content?.[0]?.type === "tool_result").message.content[0].is_error = true
      },
    })
    await checkTurnEnd(rejected)
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, "unknown")
    await checkTurnEnd(await fixture(ctx, host, {
      steps: [["task_focus", { clear: true }, { status: "cleared" }]],
      reply: "Finished.",
    }))
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, "clear")
  }))
  test(`${host}: closed-card legacy closures are verified before clearing, and optional wakes never request a repair (#4358)`, () => scratch(async ctx => {
    const closed = ["task_focus", FOCUS, focused("done")]
    for (const reply of [
      "Ending: blocked; on: Unverified Person; resume: Confirm the decision",
      "Ending: done; shipped: aaaaaaa",
    ]) {
      await checkTurnEnd(await fixture(ctx, host, { steps: [closed], reply }))
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, "unknown")
    }
    await checkTurnEnd(await fixture(ctx, host, { steps: [closed, CREATE], reply: done(PR) }))
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, "clear")
    const declared = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    for (const turn_end of [declared, { ...declared, condition: PR }]) {
      const r = await checkTurnEnd(await fixture(ctx, host, {
        steps: [FOCUS_STEP, ["task_focus", { turn_end }, { ...focused(), turn_end }]],
        reply: "Wait recorded.",
      }))
      assert.equal(r.note, undefined)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, "waiting")
      assert.equal((await ledger(ctx)).at(-1).ending.kind, "unverified")
    }
    const invented = { ...declared, wake: "invented-wake" }
    const r = await checkTurnEnd(await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["task_focus", { turn_end: invented }, { ...focused(), turn_end: invented }]],
      reply: "Wait recorded.",
    }))
    assert.match(r.note, /no schedule, automation or watch/u)
  }))
  test(`${host}: only the current turn's newest declaration can replace a wait, in either order (#4358)`, () => scratch(async ctx => {
    const waiting = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    const clear = { kind: "no_ready_work", checked: "synthetic release queue" }
    const close = turn_end => ["task_focus", { turn_end }, { ...focused(), turn_end }]
    for (const [old, current, expected] of [[clear, waiting, "waiting"], [waiting, clear, "clear"]]) {
      const f = await fixture(ctx, host, {
        steps: [FOCUS_STEP, close(old)],
        reply: "Earlier turn ended.",
        edit(lines) {
          appendTurn(lines, host, ctx, { id: "new-turn", prompt: "Check again.", tools: [close(current)], reply: "Current turn ended." })
          resultAfter(host, "c1", "new-turn_c0")(lines)
        },
      })
      await checkTurnEnd(f)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, expected)
      const log = f.payload.transcriptPath ?? f.payload.transcript_path
      const lines = (await fs.readFile(log, "utf8")).trimEnd().split("\n").map(JSON.parse)
      const oldResult = lines.find(e => host === "copilot" ? e.type === "tool.execution_complete" && e.data.toolCallId === "c1" : e.message?.content?.[0]?.tool_use_id === "c1")
      if (host === "copilot") oldResult.data.result.content = "x".repeat(1024 * 1024)
      else oldResult.message.content[0].content = "x".repeat(1024 * 1024)
      await fs.writeFile(log, lines.map(e => JSON.stringify(e)).join("\n") + "\n")
      await checkTurnEnd(f)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, expected, "an unreadable superseded result cannot replace the current declaration")
      const sameTurn = await fixture(ctx, host, {
        steps: [FOCUS_STEP, close(old), close(current)],
        reply: "Current turn ended.",
        edit: resultAfter(host, "c1", "c2"),
      })
      await checkTurnEnd(sameTurn)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, expected)
    }
  }))
  test(`${host}: late focus and focused creation cannot erase a newer named wait, but a later clear still works (#4358)`, () => scratch(async ctx => {
    const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    const declare = ["task_focus", { ...FOCUS, turn_end }, { ...focused(), turn_end }]
    for (const delayed of [
      ["task_focus", OTHER, { ...focused("done"), ...OTHER }],
      ["task_create", { ...OTHER, focus: true, status: "drafting" }, { status: "created" }],
    ]) {
      for (const reverse of [false, true]) {
        for (const clear of [false, true]) {
          const f = await fixture(ctx, host, {
            steps: [FOCUS_STEP, delayed, declare, ...(clear ? [["task_focus", { clear: true }, { status: "cleared" }]] : [])],
            reply: clear ? "Finished." : "Release check recorded.",
            ...(reverse ? { edit: resultAfter(host, "c1", "c2") } : {}),
          })
          await checkTurnEnd(f)
          const row = (await ledger(ctx)).at(-1)
          assert.equal(row.session_wait.state, clear ? "clear" : "waiting")
          assert.equal(row.card, clear ? null : `${FOCUS.track}/${FOCUS.slug}`)
        }
      }
    }
  }))
  test(`${host}: a same-card refresh or failed focus preserves the last successful wait in either result order (#4358)`, () => scratch(async ctx => {
    const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    for (const args of [{ turn_end }, { ...FOCUS, turn_end }]) {
      for (const [later, failed, status] of [
        [FOCUS_STEP, false, "processing"],
        [["task_focus", FOCUS, focused("done")], false, "done"],
        [["task_focus", OTHER, { error: "Synthetic card missing" }], true, "processing"],
        [["task_create", { ...OTHER, focus: true }, { error: "Synthetic creation refused" }], true, "processing"],
      ]) {
        for (const reverse of [false, true]) {
          const f = await fixture(ctx, host, {
            steps: [FOCUS_STEP, ["task_focus", args, { ...focused(), turn_end }], later],
            reply: "Release check recorded.",
            edit(lines) {
              if (failed) {
                if (host === "copilot") lines.find(e => e.type === "tool.execution_complete" && e.data.toolCallId === "c2").data.success = false
                else lines.find(e => e.message?.content?.[0]?.tool_use_id === "c2").message.content[0].is_error = true
              }
              if (reverse) resultAfter(host, "c1", "c2")(lines)
            },
          })
          await checkTurnEnd(f)
          const row = (await ledger(ctx)).at(-1)
          assert.deepEqual(row.session_wait, { version: 1, state: "waiting", on: "release", next_check: future(2) })
          assert.equal(row.card, `${FOCUS.track}/${FOCUS.slug}`)
          assert.equal(row.card_status, status)
        }
      }
    }
  }))
  test(`${host}: an unreadable named wait without focus stays unknown after focusing a closed card, until confirmed clear (#4358)`, () => scratch(async ctx => {
    const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    for (const kind of ["rejected", "truncated", "unfinished"]) {
      for (const selector of [
        ["task_focus", FOCUS, focused("done")],
        ["task_create", { ...FOCUS, focus: true, status: "drafting" }, { status: "created" }],
      ]) {
        for (const reverse of kind === "unfinished" ? [false] : [false, true]) {
          for (const clear of [false, true]) {
            const f = await fixture(ctx, host, {
              steps: [
                ["task_focus", { ...FOCUS, turn_end }, kind === "truncated" ? '{"status":"focused"' : { error: "Synthetic wait rejected" }],
                selector,
                ...(clear ? [["task_focus", { clear: true }, { status: "cleared" }]] : []),
              ],
              reply: clear ? "Finished." : "Check recorded.",
              edit(lines) {
                const index = lines.findIndex(e => host === "copilot" ? e.type === "tool.execution_complete" && e.data.toolCallId === "c0" : e.message?.content?.[0]?.tool_use_id === "c0")
                if (kind === "unfinished") lines.splice(index, 1)
                else {
                  if (kind === "rejected") {
                    if (host === "copilot") lines[index].data.success = false
                    else lines[index].message.content[0].is_error = true
                  }
                  if (reverse) resultAfter(host, "c0", "c1")(lines)
                }
              },
            })
            await checkTurnEnd(f)
            assert.equal((await ledger(ctx)).at(-1).session_wait.state, clear ? "clear" : "unknown")
          }
        }
      }
    }
  }))
  test(`${host}: session declarations and confirmed clears survive later focus without closing the other card, in either response order (#4358)`, () => scratch(async ctx => {
    const waiting = { kind: "waiting", on: "release of A", expires: future(2), blocks: "installation" }
    for (const mode of ["waiting", "cleared", "done"]) {
      const turn_end = mode === "waiting" ? waiting : { kind: "done", shipped: PR }
      const variants = mode === "cleared" ? [{ clear: true }] : mode === "waiting" ? [{ turn_end }, { ...FOCUS, turn_end }] : [{ turn_end }]
      for (const args of variants) {
        for (const [selector, status] of [
          [["task_focus", OTHER, { ...focused("done"), ...OTHER }], "done"],
          [["task_focus", OTHER, { ...focused(), ...OTHER }], "processing"],
          [["task_create", { ...OTHER, focus: true, status: "drafting" }, { status: "created" }], "drafting"],
        ]) {
          for (const reverse of [false, true]) {
            const proof = mode === "done" ? [CREATE] : []
            const declaration = 1 + proof.length
            const result = await checkTurnEnd(await fixture(ctx, host, {
              steps: [FOCUS_STEP, ...proof, ["task_focus", args, mode === "cleared" ? { status: "cleared" } : { ...focused(), turn_end }], selector],
              reply: "The unrelated check finished.",
              edit: reverse ? resultAfter(host, `c${declaration}`, `c${declaration + 1}`) : undefined,
            }))
            const row = (await ledger(ctx)).at(-1)
            assert.deepEqual(row.session_wait, mode === "waiting"
              ? { version: 1, state: "waiting", on: waiting.on, next_check: waiting.expires }
              : { version: 1, state: "clear" })
            assert.equal(row.card, `${OTHER.track}/${OTHER.slug}`)
            assert.equal(row.card_status, status)
            if (status === "processing") {
              assert.equal(result.status, "unverified")
              assert.equal(row.ending.kind, "unverified", "A's closure cannot close B")
              assert.match(result.note, /other-card open/u)
            } else assert.equal(row.ending, undefined)
          }
        }
      }
    }
    for (const reverse of [false, true]) {
      await checkTurnEnd(await fixture(ctx, host, {
        steps: [FOCUS_STEP, ["task_focus", { clear: true }, { status: "cleared" }], ["task_focus", { ...FOCUS, turn_end: waiting }, { ...focused(), turn_end: waiting }]],
        reply: "A new wait replaces the clear.",
        edit: reverse ? resultAfter(host, "c1", "c2") : undefined,
      }))
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, "waiting", "a superseded clear cannot erase a newer closure")
    }
  }))
  test(`${host}: an unrelated later turn and an overdue check do not settle the session wait; confirmed clear does (#4358)`, () => scratch(async ctx => {
    const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
    for (const structured of [false, true]) {
      for (const clear of [false, true]) {
        const reply = "The unrelated check finished."
        const f = await fixture(ctx, host, {
          steps: [FOCUS_STEP, ...(structured ? [["task_focus", { turn_end }, { ...focused(), turn_end }]] : [])],
          reply: structured ? "Wait recorded." : `Ending: waiting; on: release; expires: ${turn_end.expires}; blocks: installation`,
          edit(lines) {
            appendTurn(lines, host, ctx, {
              id: "unrelated", prompt: "Check something else.",
              tools: [["task_focus", OTHER, { ...focused("done"), ...OTHER }], ...(clear ? [["task_focus", { clear: true }, { status: "cleared" }]] : [])],
              reply,
            })
          },
        })
        if (host === "claude") f.payload.last_assistant_message = reply
        await checkTurnEnd({ ...f, now: () => NOW + 3 * 3600_000 })
        assert.deepEqual((await ledger(ctx)).at(-1).session_wait, clear
          ? { version: 1, state: "clear" }
          : { version: 1, state: "waiting", on: "release", next_check: future(2) })
      }
    }
  }))
  test(`${host}: only a turn interrupted before its reply loses its clear or wait when a later turn finishes (#4358)`, () => scratch(async ctx => {
    const waiting = { kind: "waiting", on: "release A", expires: future(2), blocks: "installation" }
    const replacement = { ...waiting, on: "release B" }
    for (const [args, result] of [
      [{ clear: true }, { status: "cleared" }],
      [{ turn_end: replacement }, { ...focused(), turn_end: replacement }],
    ]) {
      for (const withReply of [false, true]) {
        for (const clear of [false, true]) {
          const f = await fixture(ctx, host, {
            steps: [FOCUS_STEP, ["task_focus", { turn_end: waiting }, { ...focused(), turn_end: waiting }]],
            reply: "The unrelated check finished.",
            edit(lines) {
              appendTurn(lines, host, ctx, { id: "interrupted", prompt: "Check another thing.", tools: [["task_focus", args, result]], reply: "Recorded." })
              if (!withReply) lines.pop()
              lines.push(host === "copilot"
                ? { type: "abort", timestamp: END, data: {} }
                : { type: "user", sessionId: ID, timestamp: END, message: { content: "[Request interrupted by user]" } })
              appendTurn(lines, host, ctx, {
                id: "later", prompt: "Check something unrelated.",
                tools: [["task_focus", OTHER, { ...focused("done"), ...OTHER }], ...(clear ? [["task_focus", { clear: true }, { status: "cleared" }]] : [])],
                reply: "The unrelated check finished.",
              })
            },
          })
          await checkTurnEnd(f)
          assert.deepEqual((await ledger(ctx)).at(-1).session_wait, clear
            ? { version: 1, state: "clear" }
            : withReply && args.clear ? { version: 1, state: "clear" }
            : { version: 1, state: "waiting", on: withReply ? replacement.on : waiting.on, next_check: waiting.expires })
        }
      }
    }
  }))
  test(`${host}: a legacy wait on the next card survives an earlier clear or closure, unless a structured closure supersedes it (#4358)`, () => scratch(async ctx => {
    const legacy = `Ending: waiting; on: CI; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: merge`
    const legacyWait = { version: 1, state: "waiting", on: "CI", next_check: future(2) }
    const turn_end = { kind: "waiting", on: "release", expires: future(1), blocks: "installation" }
    const toOther = ["task_focus", OTHER, { ...focused(), ...OTHER }]
    const clear = ["task_focus", { clear: true }, { status: "cleared" }]
    const refusedClear = ["task_focus", { clear: true }, { error: "Synthetic clear refused" }]
    const close = (end, card = FOCUS) => ["task_focus", { ...card, turn_end: end }, { ...focused(), ...card, turn_end: end }]
    const shipped = { kind: "done", shipped: PR }
    const run = async (steps, reply, swap) => {
      const f = await fixture(ctx, host, { steps, reply, ...(swap ? { edit: resultAfter(host, ...swap) } : {}) })
      const result = await checkTurnEnd(f)
      return { status: result.status, row: (await ledger(ctx)).at(-1) }
    }
    for (const [why, steps, swap] of [
      ["clear, then another card", [FOCUS_STEP, clear, toOther, WAKE_STEP]],
      ["clear, then another card, results reversed", [FOCUS_STEP, clear, toOther, WAKE_STEP], ["c1", "c2"]],
      ["clear, then the same card", [FOCUS_STEP, clear, FOCUS_STEP, WAKE_STEP]],
      ["clear, then the same card, results reversed", [FOCUS_STEP, clear, FOCUS_STEP, WAKE_STEP], ["c1", "c2"]],
      ["closure, clear, then the same card, results reversed", [FOCUS_STEP, CREATE, close(shipped), clear, FOCUS_STEP, WAKE_STEP], ["c3", "c4"]],
      ["a refused clear", [FOCUS_STEP, refusedClear, WAKE_STEP]],
      ["completion of the first card", [FOCUS_STEP, CREATE, close(shipped), toOther, WAKE_STEP]],
      ["a wait on the first card", [FOCUS_STEP, close(turn_end), toOther, WAKE_STEP]],
      ["completion, another card, then the first card again", [FOCUS_STEP, CREATE, close(shipped), toOther, FOCUS_STEP, WAKE_STEP]],
    ]) {
      const { status, row } = await run(steps, legacy, swap)
      assert.equal(status, "complete", why)
      assert.equal(row.ending.kind, "waiting", why)
      assert.deepEqual(row.session_wait, legacyWait, why)
    }
    assert.deepEqual((await run([FOCUS_STEP, clear], legacy)).row.session_wait, legacyWait, "a wait declared after clearing focus is still a wait")
    for (const swap of [null, ["c1", "c2"]]) {
      assert.equal((await run([FOCUS_STEP, clear, toOther, WAKE_STEP], legacy.replace(future(2), future(-1)), swap)).row.session_wait.state, "unknown", "an invalid later wait is not a clear")
      assert.equal((await run([FOCUS_STEP, clear, toOther], "The other card is open.", swap)).row.session_wait.state, "clear", "a clear stands when nothing later waits")
      assert.equal((await run([FOCUS_STEP, close(turn_end), toOther, CREATE], done(PR), swap)).row.session_wait.on, "release", "the other card's completion does not end the wait")
    }
    for (const [end, card, expected] of [[turn_end, OTHER, "waiting"], [{ kind: "no_ready_work", checked: "synthetic release queue" }, OTHER, "clear"]]) {
      const { row } = await run([FOCUS_STEP, clear, toOther, WAKE_STEP, close(end, card)], legacy)
      assert.equal(row.session_wait.state, expected)
      assert.equal(row.session_wait.on, end.on, "the structured closure takes precedence over the reply")
    }
    assert.equal((await run([FOCUS_STEP, WAKE_STEP, close(turn_end), clear], "Finished.")).row.session_wait.state, "clear")

    const later = await fixture(ctx, host, {
      steps: [FOCUS_STEP, clear, toOther, WAKE_STEP], reply: legacy,
      edit: lines => appendTurn(lines, host, ctx, { id: "later", prompt: "Check something else.", reply: "Checked." }),
    })
    if (host === "claude") later.payload.last_assistant_message = "Checked."
    await checkTurnEnd(later)
    assert.deepEqual((await ledger(ctx)).at(-1).session_wait, legacyWait, "an unrelated later turn keeps the wait")
  }))
  test(`${host}: a valid check becoming due while the reply finishes remains visible without requesting a wake (#4358)`, () => scratch(async ctx => {
    const expires = new Date(Date.parse(START) + 30_000).toISOString()
    const turn_end = { kind: "waiting", on: "release", expires, blocks: "installation" }
    const r = await checkTurnEnd(await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["task_focus", { turn_end }, { ...focused(), turn_end }]],
      reply: "The check is recorded.",
    }))
    assert.deepEqual((await ledger(ctx)).at(-1).session_wait, { version: 1, state: "waiting", on: "release", next_check: expires })
    assert.equal(r.note, undefined)
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "unverified")
  }))
}
// The rules a cleanup depends on when a turn doesn't go in a straight line (#4358).
for (const host of ["copilot", "claude"]) {
  const waitFor = (on, over = {}) => ({ kind: "waiting", on, expires: future(2), blocks: "installation", ...over })
  const recorded = on => ({ version: 1, state: "waiting", on, next_check: future(2) })
  const CLEARED = { version: 1, state: "clear" }
  const close = (turn_end, card = FOCUS) => ["task_focus", { ...card, turn_end }, { ...focused(), ...card, turn_end }]
  const clear = ["task_focus", { clear: true }, { status: "cleared" }]
  const refused = turn_end => ["task_focus", { turn_end }, { error: "Synthetic refusal" }]
  const refusedClear = ["task_focus", { clear: true }, { error: "Synthetic refusal" }]
  const toOther = (status = "processing") => ["task_focus", OTHER, { ...focused(status), ...OTHER }]
  const shipped = { kind: "done", shipped: PR }
  const legacy = `Ending: waiting; on: CI; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: merge`
  const interruption = () => host === "copilot"
    ? { type: "abort", timestamp: END, data: {} }
    : { type: "user", sessionId: ID, timestamp: END, message: { content: "[Request interrupted by user]" } }
  // `turns` follow the first; `background` starts one no person sent, and `cut` interrupts one before it replies.
  const play = async (ctx, { steps, reply, turns = [], swap }) => {
    const f = await fixture(ctx, host, { steps, reply, edit(lines) {
      if (swap) resultAfter(host, ...swap)(lines)
      turns.forEach((turn, i) => {
        const from = lines.length
        appendTurn(lines, host, ctx, { id: `t${i}`, prompt: "Next.", reply: "Checked.", ...turn })
        if (turn.background && host === "copilot") Object.assign(lines[from].data, { source: "system" }, turn.background)
        if (turn.background && host === "claude") Object.assign(lines[from], { origin: { kind: "task-notification" } }, turn.background)
        if (turn.cut) { lines.pop(); lines.push(interruption()) }
        if (turn.late) lines.push(interruption())
      })
    } })
    if (host === "claude" && turns.length) f.payload.last_assistant_message = turns.at(-1).reply ?? "Checked."
    const result = await checkTurnEnd(f)
    return { ...result, note: [result.note, result.wait?.text].filter(Boolean).join(" ") || undefined, f, row: (await ledger(ctx)).at(-1) }
  }

  test(`${host}: a refused turn_end or clear leaves the turn's other ending standing (#4358)`, () => scratch(async ctx => {
    for (const [why, steps, reply, kind, wait] of [
      ["refused, then legacy done", [FOCUS_STEP, CREATE, refused(shipped)], done(PR), "done", CLEARED],
      ["refused, then legacy waiting", [FOCUS_STEP, WAKE_STEP, refused(waitFor("CI"))], legacy, "waiting", recorded("CI")],
      ["done, then a second call refused", [FOCUS_STEP, CREATE, close(shipped), refused(shipped)], "Finished.", "done", null],
      ["done, a refused clear, then legacy waiting", [FOCUS_STEP, CREATE, WAKE_STEP, close(shipped), refusedClear], legacy, "done", CLEARED],
      ["wait, a refused clear, then legacy waiting on something else", [FOCUS_STEP, WAKE_STEP, close(waitFor("release", { wake: WAKE_ID })), refusedClear], legacy, "waiting", recorded("release")],
      ["wait, a refused clear, then a plain reply", [FOCUS_STEP, WAKE_STEP, close(waitFor("release", { wake: WAKE_ID })), refusedClear], "Finished.", "waiting", recorded("release")],
    ]) {
      const r = await play(ctx, { steps, reply })
      assert.equal(r.status, "complete", why)
      assert.equal(r.note, undefined, why)
      assert.equal(r.row.ending.kind, kind, why)
      if (wait) assert.deepEqual(r.row.session_wait, wait, why)
    }
    const swapped = await play(ctx, { steps: [FOCUS_STEP, CREATE, close(shipped), refusedClear], reply: legacy, swap: ["c2", "c3"] })
    assert.equal(swapped.row.ending.kind, "done", "whichever result lands first")
    assert.deepEqual(swapped.row.session_wait, CLEARED)
    assert.equal((await play(ctx, { steps: [FOCUS_STEP, refused(shipped)], reply: "Finished." })).status, "unverified")
    const unproved = await play(ctx, { steps: [FOCUS_STEP, WAKE_STEP, close(shipped)], reply: legacy })
    assert.equal(unproved.status, "unverified", "a closure Desk accepted still outranks the reply when its evidence is missing")
  }))

  test(`${host}: interrupting a later turn takes back only what that turn declared (#4358)`, () => scratch(async ctx => {
    for (const [first, expected] of [[close(waitFor("release")), recorded("release")], [clear, CLEARED]]) {
      for (const background of [true, false]) {
        for (const tools of [[], [close(waitFor("something else"))], [clear]]) {
          const r = await play(ctx, { steps: [FOCUS_STEP, first], reply: "Finished.", turns: [{ background, cut: true, tools }, {}] })
          assert.deepEqual(r.row.session_wait, expected, JSON.stringify({ background, tools }))
        }
      }
    }
    const background = await play(ctx, { steps: [FOCUS_STEP], reply: "Finished.", turns: [{ background: true, tools: [close(waitFor("release"))] }, { cut: true }, {}] })
    assert.deepEqual(background.row.session_wait, recorded("release"), "a wait from a background turn that finished is kept too")
  }))

  test(`${host}: a message that arrives before the final reply keeps the wait or clear already confirmed (#4358)`, () => scratch(async ctx => {
    const message = lines => lines.splice(-1, 0, host === "copilot"
      ? { type: "user.message", timestamp: START, data: { content: "Thanks.", interactionId: "h1" } }
      : { type: "user", sessionId: ID, cwd: ctx.desk, timestamp: START, origin: { kind: "human" }, message: { role: "user", content: "Thanks." } })
    const last = async (steps, turns, edit) => {
      const f = await fixture(ctx, host, { steps, reply: "Finished.", edit(lines) { edit?.(lines); for (const turn of turns) turn(lines) } })
      await checkTurnEnd(f)
      return (await ledger(ctx)).at(-1).session_wait
    }
    const turn = (id, tools, cut) => lines => {
      appendTurn(lines, host, ctx, { id, prompt: "Next.", tools, reply: "Finished." })
      lines.pop()
      if (cut) lines.push(interruption())
      appendTurn(lines, host, ctx, { id: `${id}b`, prompt: "Thanks.", reply: "Finished." })
    }
    const steps = [["task_focus", FOCUS, focused("done")], close(waitFor("release"))]
    assert.deepEqual(await last(steps, [], message), recorded("release"))
    assert.deepEqual(await last(steps, [turn("cleared", [clear], false)]), CLEARED)
    assert.deepEqual(await last(steps, [turn("replaced", [close(waitFor("review"))], false)]), recorded("review"))
    assert.deepEqual(await last(steps, [turn("cut", [clear], true)]), recorded("release"), "a real interruption still takes it back")
  }))

  test(`${host}: closing the card that declared a wait tells the agent that the wait is still recorded (#4358)`, () => scratch(async ctx => {
    const steps = [FOCUS_STEP, close(waitFor("release"))]
    const closing = ["task_update", { ...FOCUS, status: "done" }, { status: "updated" }]
    const closed = await play(ctx, { steps, reply: "Recorded.", turns: [{ tools: [closing] }] })
    assert.deepEqual(closed.row.session_wait, recorded("release"))
    assert.match(closed.note, /clear: true.*still recorded as waiting/u)
    const away = ["task_focus", OTHER, { ...focused("done"), ...OTHER }]
    const moved = { track: "desk-core", slug: "keep-moving-v2" }
    const reopen = ["task_update", { ...FOCUS, status: "processing" }, { status: "updated" }]
    for (const [why, turns, told] of [
      ["the closing turn was interrupted", [{ tools: [closing], cut: true }, {}], true],
      ["a message came before the closing turn's reply", [{ tools: [closing], reply: "" }, {}], true],
      ["a background turn finished next", [{ tools: [closing] }, { background: true }], true],
      ["the card moved while another was in focus", [{ tools: [away, ["task_update", { ...FOCUS, to_track: "desk-core", to_slug: "keep-moving-v2" }, { status: "updated" }], ["task_update", { ...moved, status: "done" }, { status: "updated" }]] }], true],
      ["its track was renamed while another was in focus", [{ tools: [["task_focus", { track: "elsewhere", slug: "x" }, { ...focused("done"), track: "elsewhere", slug: "x" }], ["track_update", { slug: FOCUS.track, rename_to: "desk-core" }, { status: "updated" }], ["task_update", { track: "desk-core", slug: FOCUS.slug, status: "done" }, { status: "updated" }]] }], true],
      ["the card was reopened", [{ tools: [closing, reopen] }], false],
      ["the card was reopened while another was in focus", [{ tools: [closing, away, reopen] }], false],
    ]) {
      const r = await play(ctx, { steps, reply: "Recorded.", turns })
      assert.deepEqual(r.row.session_wait, recorded("release"), why)
      assert[told ? "match" : "doesNotMatch"](r.note ?? "", /still recorded as waiting/u, why)
    }
    const other = await play(ctx, { steps, reply: "Recorded.", turns: [{ tools: [closing, toOther()] }] })
    assert.match(other.note, /other-card open.*still recorded as waiting/u)
    for (const [why, tools, state] of [
      ["cleared", [closing, clear], "clear"],
      ["waiting on the release of finished work", [closing, close(waitFor("rollout"))], "waiting"],
      ["the closing call was refused", [["task_update", { ...FOCUS, status: "done" }, { error: "Synthetic refusal" }], ["task_focus", OTHER, { ...focused("done"), ...OTHER }]], "waiting"],
    ]) {
      const r = await play(ctx, { steps, reply: "Recorded.", turns: [{ tools }] })
      assert.equal(r.row.session_wait.state, state, why)
      assert.doesNotMatch(r.note ?? "", /still recorded as waiting/u, why)
    }
  }))

  test(`${host}: the still-waiting note reaches one prompt, however many background turns end first (#4358)`, () => scratch(async ctx => {
    const steps = [FOCUS_STEP, close(waitFor("release"))]
    const turns = [{ tools: [["task_update", { ...FOCUS, status: "done" }, { status: "updated" }]] }]
    const end = async () => { await runHook(host, (await play(ctx, { steps, reply: "Recorded.", turns })).f) }
    await end()
    turns.push({ background: true })
    await end()
    assert.match(await promptNote(host, ctx), /still recorded as waiting/u)
    turns.push({ background: true })
    await end()
    assert.equal(await promptNote(host, ctx), null)
    turns.push({ tools: [["task_update", { ...FOCUS, status: "processing" }, { status: "updated" }], clear] })
    await end()
    assert.equal(await promptNote(host, ctx), null)
  }))

  test(`${host}: the still-waiting note outlasts an interrupted turn (#4358)`, () => scratch(async ctx => {
    const steps = [FOCUS_STEP, close(waitFor("release"))]
    const turns = [{ tools: [["task_update", { ...FOCUS, status: "done" }, { status: "updated" }]] }]
    const end = async () => { await runHook(host, (await play(ctx, { steps, reply: "Recorded.", turns })).f) }
    await end()
    turns.push({ cut: true })
    await end()
    assert.match(await promptNote(host, ctx), /still recorded as waiting/u)
    assert.equal(await promptNote(host, ctx), null)
  }))

  test(`${host}: what a finished turn declared outlasts an interruption that comes after its reply (#4358)`, () => scratch(async ctx => {
    for (const [steps, reply, expected] of [
      [[FOCUS_STEP, close(waitFor("release"))], "Recorded.", recorded("release")],
      [[FOCUS_STEP, WAKE_STEP], legacy, recorded("CI")],
      [[FOCUS_STEP, clear], "Cleared.", CLEARED],
    ]) {
      for (const between of [[], [{ background: true }]]) {
        const r = await play(ctx, { steps: [FOCUS_STEP], reply: "Started.", turns: [{ tools: steps, reply, late: true }, ...between, {}] })
        assert.deepEqual(r.row.session_wait, expected, JSON.stringify({ reply, between }))
      }
    }
  }))

  test(`${host}: a background turn after an interrupted one records how it ended (#4358)`, () => scratch(async ctx => {
    const wakeMessage = host === "copilot" ? { source: "schedule-1", interactionId: undefined } : { isMeta: true, origin: undefined, promptSource: "system" }
    for (const status of ["processing", "done"]) {
      for (const background of [true, wakeMessage]) {
        for (const [tool, expected] of [[close(waitFor("release")), recorded("release")], [clear, CLEARED]]) {
          const rows = async () => (await ledger(ctx).catch(() => [])).length
          const steps = [["task_focus", FOCUS, focused(status)], tool === clear ? close(waitFor("older")) : clear, ["task_focus", FOCUS, focused(status)]]
          const before = await rows()
          await play(ctx, { steps, reply: "Started.", turns: [{ cut: true }] })
          assert.equal(await rows(), before, "the interrupted turn writes nothing")
          const r = await play(ctx, { steps, reply: "Started.", turns: [{ cut: true }, { background, tools: [tool] }] })
          assert.equal(await rows(), before + 1)
          assert.deepEqual(r.row.session_wait, expected, JSON.stringify({ status, background }))
        }
      }
    }
  }))

  test(`${host}: ending another card doesn't settle a wait that may not have been recorded (#4358)`, () => scratch(async ctx => {
    const unanswered = ["task_focus", { turn_end: waitFor("release") }, "Synthetic unreadable result"]
    const otherWork = [toOther(), CREATE]
    for (const attempt of [refused(waitFor("release")), unanswered]) {
      for (const reply of [done(PR), "Ending: no ready work; checked: the roadmap's ready list"]) {
        const r = await play(ctx, { steps: [FOCUS_STEP, attempt, ...otherWork], reply })
        assert.equal(r.status, "complete", reply)
        assert.equal(r.row.session_wait.state, "unknown", reply)
      }
    }
    const kept = await play(ctx, { steps: [FOCUS_STEP, close(waitFor("release")), ...otherWork], reply: done(PR) })
    assert.deepEqual(kept.row.session_wait, recorded("release"))
  }))

  test(`${host}: a registered wake carries a legacy wait whose time is loosely written, but cleanup isn't given a guess (#4358)`, () => scratch(async ctx => {
    const time = future(2)
    const run = expires => play(ctx, { steps: [FOCUS_STEP, WAKE_STEP], reply: `Ending: waiting; on: CI; wake: ${WAKE_ID}; expires: ${expires}; blocks: merge` })
    for (const expires of [time.replace("Z", ""), time.replace("Z", "+0000"), time.replace("T", " ").replace(/\.\d+Z$/u, " UTC"), future(48).slice(0, 10)]) {
      const r = await run(expires)
      assert.equal(r.status, "complete", expires)
      assert.equal(r.row.session_wait.state, "unknown", expires)
      assert.match(r.note, /`expires:` must be a real ISO time with its timezone/u)
    }
    for (const expires of ["2026-02-31", "2020-01-01", "soon"]) assert.equal((await run(expires)).status, "unverified", expires)
    for (const expires of ["2026-03-001", "2026-02-99"]) assert.equal((await run(expires)).row.session_wait.state, "unknown", expires)
  }))

  test(`${host}: a wait with an unusable next check is told so, on an open or a closed card (#4358)`, () => scratch(async ctx => {
    for (const status of ["processing", "done"]) {
      for (const [expires, why] of [[future(2).replace("Z", ""), /`expires:` must be a real ISO time with its timezone/u], [future(8 * 24), /`expires:` is more than 7 days out/u]]) {
        const steps = [["task_focus", FOCUS, focused(status)]]
        const r = await play(ctx, { steps, reply: `Ending: waiting; on: release; expires: ${expires}; blocks: installation` })
        assert.equal(r.row.session_wait.state, "unknown")
        assert.match(r.note, why)
        assert.doesNotMatch(r.note, /needs `wake:`/u)
      }
      const good = await play(ctx, { steps: [["task_focus", FOCUS, focused(status)]], reply: `Ending: waiting; on: release; expires: ${future(2)}; blocks: installation` })
      assert.deepEqual(good.row.session_wait, recorded("release"))
      assert.equal(good.note, undefined)
    }
  }))

  test(`${host}: a turn_end sent beside the focus call belongs to the card Desk names, whichever result lands first (#4358)`, () => scratch(async ctx => {
    const turn_end = waitFor("release")
    for (const swap of [undefined, ["c1", "c2"]]) {
      const untargeted = card => ["task_focus", { turn_end }, { ...focused(), ...card, turn_end }]
      const r = await play(ctx, { steps: [FOCUS_STEP, toOther(), untargeted(OTHER)], reply: "Recorded.", swap })
      assert.deepEqual(r.row.session_wait, recorded("release"))
      assert.equal(r.row.card, `${OTHER.track}/${OTHER.slug}`)
      const stranger = await play(ctx, { steps: [FOCUS_STEP, toOther(), untargeted({ track: "desk-plugin", slug: "never-focused" })], reply: "Recorded.", swap })
      assert.equal(stranger.row.session_wait.state, "unknown", "a card nobody focused proves nothing")
    }
  }))
}
test("copilot: a background turn answered under another interaction id is judged when it ends (#4358)", () => scratch(async ctx => {
  const turn_end = { kind: "waiting", on: "CI", wake: WAKE_ID, expires: future(2), blocks: "merge" }
  for (const [end, tools, kind] of [[turn_end, [], "waiting"], [{ kind: "done", shipped: PR }, [CREATE], "done"]]) {
    for (const start of [{ source: "system" }, { source: "schedule-1", interactionId: undefined }]) {
      for (const interactionId of ["another", undefined]) {
        const f = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, WAKE_STEP], reply: "Started.", edit(lines) {
          const from = lines.length
          appendTurn(lines, "copilot", ctx, { id: "bg", prompt: "A check finished.", tools: [...tools, ["task_focus", { turn_end: end }, { ...focused(), turn_end: end }]], reply: "Recorded." })
          Object.assign(lines[from].data, start)
          lines.at(-1).data.interactionId = interactionId
        } })
        assert.equal((await checkTurnEnd(f)).status, "complete", JSON.stringify({ kind, start, interactionId }))
        assert.equal((await ledger(ctx)).at(-1).ending.kind, kind)
      }
    }
  }
}))
test("copilot: an error doesn't hide a turn that gave its final reply (#4358)", () => scratch(async ctx => {
  const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
  const clear = ["task_focus", { clear: true }, { status: "cleared" }]
  const wait = ["task_focus", { ...FOCUS, turn_end }, { ...focused("done"), turn_end }]
  for (const [where, state] of [["after the reply", "waiting"], ["before the wait", "waiting"], ["before the reply", "waiting"], ["with no reply", null]]) {
    const f = await fixture(ctx, "copilot", { steps: [["task_focus", FOCUS, focused("done")], clear], reply: "Cleared.", edit(lines) {
      const from = lines.length
      appendTurn(lines, "copilot", ctx, { id: "next", prompt: "Next.", tools: [wait], reply: "Recorded." })
      const error = { type: "session.error", timestamp: END, data: {} }
      if (where === "with no reply") lines.pop()
      lines.splice(where === "before the wait" ? from + 1 : where === "before the reply" ? -1 : lines.length, 0, error)
    } })
    const before = (await ledger(ctx).catch(() => [])).length
    await checkTurnEnd(f)
    const rows = (await ledger(ctx).catch(() => [])).slice(before)
    assert.deepEqual(rows.map(r => r.session_wait.state), state ? [state] : [], where)
  }
}))
test("copilot: only a message that directly follows an error takes back its turn's wait (#4358)", () => scratch(async ctx => {
  const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
  const wait = ["task_focus", { ...FOCUS, turn_end }, { ...focused("done"), turn_end }], quick = ["bash", { command: "true" }, "ok"]
  for (const message of [{}, { source: "system" }, { source: "schedule-1", interactionId: undefined }]) {
    for (const [why, tools, at, state] of [["wait, error, work", [wait, quick], 3, "waiting"], ["error, work, wait", [quick, wait], 1, "waiting"], ["wait, error", [wait], 3, "clear"]]) {
      const f = await fixture(ctx, "copilot", { steps: [["task_focus", FOCUS, focused("done")], ["task_focus", { clear: true }, { status: "cleared" }]], reply: "Cleared.", edit(lines) {
        const start = lines.length
        appendTurn(lines, "copilot", ctx, { id: "error", prompt: "Next.", tools, reply: "" })
        lines.pop()
        lines.splice(start + at, 0, { type: "session.error", timestamp: END, data: {} })
        const from = lines.length
        appendTurn(lines, "copilot", ctx, { id: "after", prompt: "Carry on.", reply: "Finished." })
        Object.assign(lines[from].data, message)
      } })
      await checkTurnEnd(f)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, state, `${JSON.stringify(message)}, ${why}`)
    }
  }
}))
test("claude: only a message that directly follows a cut-off command takes back its turn's wait (#4358)", () => scratch(async ctx => {
  const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
  const wait = ["task_focus", { ...FOCUS, turn_end }, { ...focused("done"), turn_end }]
  const slow = ["Bash", { command: "sleep 600" }, "Synthetic timeout"], quick = ["Bash", { command: "true" }, "ok"]
  for (const [who, message] of [["a person", {}], ["a notification", { origin: { kind: "task-notification" } }], ["a scheduled wake", { isMeta: true, origin: undefined, promptSource: "system" }]]) {
    for (const [why, tools, state] of [["carried on", [wait, slow, quick], "waiting"], ["declared after the cut", [slow, wait], "waiting"], ["ended at the cut", [wait, slow], "clear"]]) {
      const f = await fixture(ctx, "claude", { steps: [["task_focus", FOCUS, focused("done")], ["task_focus", { clear: true }, { status: "cleared" }]], reply: "Cleared.", edit(lines) {
        appendTurn(lines, "claude", ctx, { id: "cut", prompt: "Next.", tools, reply: "" })
        lines.pop()
        lines.find(e => e.type === "user" && JSON.stringify(e).includes("Synthetic timeout")).toolUseResult = { interrupted: true }
        const from = lines.length
        appendTurn(lines, "claude", ctx, { id: "after", prompt: "Carry on.", reply: "Finished." })
        Object.assign(lines[from], message)
      } })
      f.payload.last_assistant_message = "Finished."
      await checkTurnEnd(f)
      assert.equal((await ledger(ctx)).at(-1).session_wait.state, state, `${who}, ${why}`)
    }
  }
}))
test("claude: a command cut off in a turn that goes on to finish takes nothing back (#4358)", () => scratch(async ctx => {
  const turn_end = { kind: "waiting", on: "release", expires: future(2), blocks: "installation" }
  const steps = [FOCUS_STEP, ["task_focus", { turn_end }, { ...focused(), turn_end }], ["Bash", { command: "sleep 600" }, "Synthetic timeout"]]
  for (const finishes of [true, false]) {
    const f = await fixture(ctx, "claude", { steps, reply: "Recorded.", edit(lines) {
      lines.findLast(e => e.type === "user").toolUseResult = { interrupted: true }
      if (finishes) return
      lines.pop()
      appendTurn(lines, "claude", ctx, { id: "next", prompt: "Next.", reply: "Recorded." })
    } })
    await checkTurnEnd(f)
    assert.equal((await ledger(ctx)).at(-1).session_wait.state, finishes ? "waiting" : "unknown")
  }
}))
// What the agent is shown beside its next prompt, from the command each host's manifest registers. DESK_AUTO_BOOT=0 leaves the session boot out of it,
// and what Copilot's first prompt tells every session is taken off the front.
async function promptNote(host, ctx) {
  const m = host === "copilot" ? (await manifest("copilot-hooks.json")).hooks.userPromptSubmitted[0].bash : (await manifest("hooks.json")).hooks.UserPromptSubmit[0].hooks[0].command
  const command = m.replaceAll("${PLUGIN_ROOT}", PLUGIN).replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN)
  const input = JSON.stringify(host === "copilot" ? { sessionId: ID, cwd: ctx.desk, prompt: "And then?" } : { session_id: ID, cwd: ctx.desk, hook_event_name: "UserPromptSubmit", prompt: "And then?" })
  const r = spawnSync(command, { shell: true, input, encoding: "utf8", env: { ...isolatedEnv(ctx), DESK_AUTO_BOOT: "0", NODE_OPTIONS: "" } })
  assert.equal(r.status, 0, r.stderr)
  if (r.stdout.trim() === "" || r.stdout.trim() === "{}") return null
  const out = JSON.parse(r.stdout)
  if (host !== "copilot") return out.hookSpecificOutput.additionalContext
  const everySession = `${childAgent.PLAIN_LANGUAGE_POINTER}\n\n${sharedComputer.SHARED_COMPUTER_RULE}`
  return out.additionalContext === everySession ? null : out.additionalContext.replace(`${everySession}\n\n`, "")
}
const stateFiles = async ctx => (await fs.readdir(path.join(ctx.env.XDG_STATE_HOME), { recursive: true }).catch(() => [])).filter(x => x.endsWith(".jsonl") || x.endsWith(".json") || x.endsWith(".lock"))

test("claude: after 64 MiB the next prompt names the current card once and only its own evidence settles it", () => scratch(async ctx => {
  const f = await fixture(ctx, "claude", { steps: [FOCUS_STEP, CREATE], reply: done(PR) })
  const log = f.payload.transcript_path
  const row = Buffer.from(JSON.stringify({ type: "progress", timestamp: START, data: "x".repeat(1024 * 1024) }) + "\n")
  for (let i = 0; i < 64; i++) await fs.appendFile(log, row)
  for (const card of [OTHER, FOCUS]) {
    const lines = []
    appendTurn(lines, "claude", ctx, { id: card.slug, prompt: "Continue.", tools: [["task_focus", card, { ...focused(), ...card }]], reply: done(PR) })
    await fs.appendFile(log, lines.map(line => JSON.stringify(line)).join("\n") + "\n")
    const result = await runHook("claude", f)
    assert.deepEqual([result.code, result.stdout, result.stderr], [0, "", ""])
    if (card === OTHER) assert.match(await promptNote("claude", ctx), /other-card open: .*appears in no tool result/u)
    assert.equal(await promptNote("claude", ctx), null)
  }
  assert.deepEqual((await ledger(ctx)).map(e => [e.card, e.ending.kind]), [["desk-plugin/other-card", "unverified"], ["desk-plugin/keep-moving", "done"]])
}))

test("a deadline reached inside a long line never accepts a valid prefix", t => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { reply: done(PR), steps: [FOCUS_STEP, CREATE] })
  await fs.appendFile(f.payload.transcriptPath, JSON.stringify({ type: "progress", data: "x".repeat(1024 * 1024) }))
  let now = NOW
  t.mock.method(Date, "now", () => now)
  const read = fsSync.readSync
  t.mock.method(fsSync, "readSync", (...args) => {
    const n = read(...args)
    now += 1
    return n
  })
  assert.deepEqual(await checkTurnEnd({ ...f, giveUpAt: NOW + 2 }), { status: "unavailable", diagnostic: "deadline", card: "desk-plugin/keep-moving" })
  assert.equal((await ledger(ctx))[0].ending.kind, "unverified")
}))

test("the Stop hook records a complete turn without require(esm) or Object.hasOwn", () => scratch(async ctx => {
  const f = await fixture(ctx, "claude", { reply: done(PR), steps: [FOCUS_STEP, CREATE] })
  const legacy = path.join(ctx.base, "node16.cjs")
  await fs.writeFile(legacy, "Object.hasOwn = undefined;\n")
  const result = await runHook("claude", f, { nodeOptions: `--no-experimental-require-module --require=${JSON.stringify(legacy)}` })
  assert.deepEqual([result.code, result.stdout, result.stderr], [0, "", ""])
  assert.deepEqual((await ledger(ctx)).map(e => e.ending.kind), ["done"])
}))

test("replacing the transcript during a read invalidates even a complete ending", t => scratch(async ctx => {
  const f = await fixture(ctx, "claude", { reply: done(PR), steps: [FOCUS_STEP, CREATE] })
  const log = f.payload.transcript_path
  const original = await fs.lstat(log, EXACT)
  let replaced = false
  const read = fsSync.readSync
  t.mock.method(fsSync, "readSync", (fd, ...args) => {
    const n = read(fd, ...args)
    if (!replaced && n > 0 && sameFile(original, fsSync.fstatSync(fd, EXACT))) {
      fsSync.renameSync(log, `${log}.old`)
      fsSync.copyFileSync(`${log}.old`, log)
      replaced = true
    }
    return n
  })
  const result = await checkTurnEnd(f)
  assert.ok(replaced, "the transcript was replaced inside its own read")
  const replacement = await fs.lstat(log, EXACT)
  assert.equal(sameFile(original, replacement), false)
  assert.deepEqual(result, { status: "unavailable", diagnostic: "transcript_unreadable", card: "desk-plugin/keep-moving" },
    `file IDs ${original.ino} -> ${replacement.ino}, same mtime: ${original.mtimeNs === replacement.mtimeNs}`)
  assert.equal((await ledger(ctx))[0].ending.kind, "unverified")
  assert.deepEqual(await checkTurnEnd(f), { status: "complete" })
}))

test("a reason names where the gate broke without any of its install path", () => {
  const broke = stack => errorDetail(Object.assign(new TypeError("x"), { stack }), "line 2 (byte 10)", true)
  assert.equal(broke("TypeError: x\n    at claude (/Users/Jane Doe/Library/Application Support/p/turn-end-gate.cjs:661:20)"), "line 2 (byte 10) broke the gate (TypeError at claude (turn-end-gate.cjs:661:20))")
  assert.equal(broke("TypeError: x\n    at C:\\Users\\jane doe\\.copilot\\turn-end-gate.cjs:300:5"), "line 2 (byte 10) broke the gate (TypeError at turn-end-gate.cjs:300:5)")
  assert.equal(broke("TypeError: x\n    at elsewhere (/a b/other.cjs:1:1)"), "line 2 (byte 10) broke the gate (TypeError)")
})

// Claude Code writes its own lines while the Stop hook runs, so the check often starts with the file still growing, sometimes inside a line.
for (const [when, tail, rest] of [["after whole lines", "", '{"type":"data-flow-records"}\n'], ["inside a line", '{"type":"data-flow', '-records"}\n'], ["inside a character", Buffer.from('{"note":"\u00e9').subarray(0, -1), Buffer.concat([Buffer.from([0xa9]), Buffer.from('"}\n')])]]) {
  test(`a transcript that grows ${when} while it is read is still judged`, t => scratch(async ctx => {
    const f = await fixture(ctx, "claude", { reply: "Working on it, more soon.", steps: [FOCUS_STEP] })
    const log = f.payload.transcript_path
    await fs.appendFile(log, tail)
    const original = await fs.lstat(log, EXACT)
    let grew = false
    const read = fsSync.readSync
    t.mock.method(fsSync, "readSync", (fd, ...args) => {
      const n = read(fd, ...args)
      if (!grew && n > 0 && sameFile(original, fsSync.fstatSync(fd, EXACT))) {
        fsSync.appendFileSync(log, rest)
        grew = true
      }
      return n
    })
    const result = await checkTurnEnd(f)
    assert.ok(grew, "the transcript grew inside its own read")
    assert.equal(result.status, "unverified")
    assert.match(result.note, /desk-plugin\/keep-moving open/u)
  }))
}

test("a replacement with the same size, timestamp and rounded Windows file ID cannot mark work done", t => scratch(async ctx => {
  const f = await fixture(ctx, "claude", { reply: done(PR), steps: [FOCUS_STEP, CREATE] })
  const log = f.payload.transcript_path
  const transcript = await fs.lstat(log, EXACT)
  const original = 10414574139658612n, replacement = 10414574139658613n
  assert.equal(Number(original), Number(replacement))
  // Only the final path lookup sees the replacement. Keep Node's real stats except for the file ID.
  const { lstat } = fs
  const { fstatSync, lstatSync } = fsSync
  const identify = (stat, id) => {
    stat.ino = typeof stat.ino === "bigint" ? id : Number(id)
    return stat
  }
  t.mock.method(fs, "lstat", async (file, options) => {
    const stat = await lstat(file, options)
    return file === log ? identify(stat, original) : stat
  })
  t.mock.method(fsSync, "fstatSync", (fd, options) => {
    const stat = fstatSync(fd, options)
    return sameFile(transcript, fstatSync(fd, EXACT)) ? identify(stat, original) : stat
  })
  let pathId = replacement
  t.mock.method(fsSync, "lstatSync", (file, options) => {
    const stat = lstatSync(file, options)
    return file === log ? identify(stat, pathId) : stat
  })

  const result = await checkTurnEnd(f)
  assert.deepEqual((await ledger(ctx)).map(e => e.ending.kind), ["unverified"])
  assert.deepEqual(result, { status: "unavailable", diagnostic: "transcript_unreadable", card: "desk-plugin/keep-moving" })
  pathId = original
  assert.deepEqual(await checkTurnEnd(f), { status: "complete" })
}))

test("unanswered calls and accumulated evidence have separate lifetimes, neither can grow without bound", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", { reply: done(PR), steps: [FOCUS_STEP, CREATE] })
  const log = f.payload.transcriptPath
  const prefix = await fs.readFile(log)
  const start = (id, command) => JSON.stringify({ type: "tool.execution_start", timestamp: END, data: { toolCallId: id, toolName: "bash", arguments: { command } } }) + "\n"
  const end = (id, content) => JSON.stringify({ type: "tool.execution_complete", timestamp: END, data: { toolCallId: id, result: { content } } }) + "\n"
  const command = "x".repeat(256 * 1024)
  for (let i = 0; i < 20; i++) await fs.appendFile(log, start(`long${i}`, command) + end(`long${i}`, ""))
  assert.deepEqual(await checkTurnEnd(f), { status: "complete" })
  for (let i = 0; i < 20; i++) await fs.appendFile(log, start(`pending${i}`, command))
  assert.equal((await checkTurnEnd(f)).diagnostic, "transcript_limit")
  await fs.writeFile(log, prefix)
  const checks = Array.from({ length: 20000 }, (_, i) => `check\tpass\t${RUN}/job/${i + 1}`).join("\n")
  await fs.appendFile(log, start("checks", "gh pr checks") + end("checks", checks))
  assert.equal((await checkTurnEnd(f)).diagnostic, "transcript_limit")
  assert.deepEqual((await ledger(ctx)).map(e => e.ending.kind), ["done", "unverified", "unverified"])
}))

for (const host of ["copilot", "claude"]) {
  test(`${host}: a large focus result switches cards even across a split UTF-8 character`, () => scratch(async ctx => {
    const switched = { ...focused(), ...OTHER, notes: "x".repeat(65537) }
    const steps = [FOCUS_STEP, CREATE, ["task_focus", OTHER, switched]]
    const f = await fixture(ctx, host, { steps, reply: done(PR) })
    const log = f.payload.transcriptPath ?? f.payload.transcript_path
    const raw = await fs.readFile(log, "utf8")
    const at = raw.indexOf(switched.notes)
    const padding = "y".repeat(256 * 1024 - Buffer.byteLength(raw.slice(0, at)) - 1)
    await fs.writeFile(log, raw.replace(switched.notes, `${padding}→${switched.notes}`))
    const result = await checkTurnEnd(f)
    assert.equal(result.status, "unverified")
    assert.match(result.note, /other-card open: .*appears in no tool result/u)
    assert.equal((await ledger(ctx))[0].card, "desk-plugin/other-card")
    const withBoot = [FOCUS_STEP, CREATE, ["task_focus", OTHER, JSON.stringify(switched) + "Desk boot: ready"]]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: withBoot, reply: done(PR) }))).status, "unverified")
    const broken = [FOCUS_STEP, CREATE, ["task_focus", OTHER, JSON.stringify(switched).slice(0, -1)]]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: broken, reply: done(PR) }))).diagnostic, "transcript_unreadable")
  }))
  test(`${host}: a tool result over 2 MiB supplies proof, but a partial last event prevents judgment`, () => scratch(async ctx => {
    const large = ["bash", { command: "gh pr create --fill" }, `${"\n".repeat(1024 * 1024)}${PR}`]
    const f = await fixture(ctx, host, { steps: [FOCUS_STEP, large], reply: done(PR) })
    assert.deepEqual(await checkTurnEnd(f), { status: "complete" })
    await fs.appendFile(f.payload.transcriptPath ?? f.payload.transcript_path, '{"type":"user"')
    assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "transcript_unreadable", card: "desk-plugin/keep-moving" })
    assert.deepEqual((await ledger(ctx)).map(e => e.ending.kind), ["done", "unverified"])
  }))
  test(`${host}: the registered turn-end command lets an open task's turn end, and the next prompt shows the note once`, () => scratch(async ctx => {
    const registered = process.platform !== "win32"
    const first = await runHook(host, await fixture(ctx, host, { reply: "Working on it, more soon." }), { registered })
    assert.deepEqual([first.code, first.stdout, first.stderr, first.timeout], [0, "", "", 10])
    // The note is the last thing the check writes.
    for (let i = 0; i < 300 && !(await stateFiles(ctx)).some(x => x.includes("turn-end-notes")); i += 1) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "unverified")
    assert.match(await promptNote(host, ctx), /^Record where your open card stands.*desk-plugin\/keep-moving open/u)
    assert.equal(await promptNote(host, ctx), null)
    const rest = await runHook(host, await fixture(ctx, host, { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" }))
    assert.deepEqual([rest.code, rest.stdout, rest.stderr], [0, "", ""])
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "no_ready_work")
    assert.equal(await promptNote(host, ctx), null)
    // no factory capture ran: the only state written is the turn-end ledger and its note
    assert.deepEqual((await stateFiles(ctx)).filter(x => /turn-end|factory/u.test(x)).map(x => path.basename(path.dirname(x))).sort(), ["turn-end-notes", "turn-ends"])
  }))
  test(`${host}: a note is dropped when a later turn settles the card before the next prompt, and a child agent's turn end leaves it alone`, () => scratch(async ctx => {
    const open = await fixture(ctx, host, { reply: "More soon." })
    await runHook(host, open)
    await runHook(host, open, { stdin: JSON.stringify({ ...open.payload, ...(host === "copilot" ? { agentId: "child" } : { agent_id: "child" }) }) })
    assert.match(await promptNote(host, ctx), /keep-moving open/u)
    await runHook(host, open)
    await runHook(host, await fixture(ctx, host, { reply: "Ending: no ready work; checked: roadmap ready list and the issue queue" }))
    assert.equal(await promptNote(host, ctx), null)
  }))
  test(`${host}: with no open card found, an ending Desk can't judge leaves the agent no note`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "More soon." })
    await fs.writeFile(f.payload.transcriptPath ?? f.payload.transcript_path, "{half a line\n")
    assert.match((await runHook(host, f)).stderr, /unverified: transcript_unreadable/u)
    assert.equal(await promptNote(host, ctx), null)
    assert.equal((await ledger(ctx)).length, 1)
  }))
  test(`${host}: an ending Desk can't judge is told to the agent once a session`, () => scratch(async ctx => {
    const f = await fixture(ctx, host, { reply: "More soon." })
    await fs.appendFile(f.payload.transcriptPath ?? f.payload.transcript_path, "{half a line\n")
    assert.match((await runHook(host, f)).stderr, /unverified: transcript_unreadable/u)
    assert.match(await promptNote(host, ctx), /^Keep your open card's next step and log current yourself\. .*keep-moving.*friction_add \(transcript_unreadable\)/u)
    await runHook(host, f)
    assert.equal(await promptNote(host, ctx), null)
  }))
  test(`${host}: the turn-end hook reports unreadable input, a foreign transcript and a missed deadline as unverified, never as a block`, () => scratch(async ctx => {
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
    const r = await runHook(host, { ...f, env: { ...f.env, NODE_OPTIONS: `--require=${preload}` } }, { realDeadline: true })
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
  assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "ledger_untrusted", card: "desk-plugin/keep-moving" })
  assert.deepEqual(await fs.readdir(external), [])

  await fs.unlink(dir)
  await fs.mkdir(dir, { mode: 0o700 })
  await fs.chmod(dir, 0o777)
  assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "ledger_untrusted", card: "desk-plugin/keep-moving" })
  assert.deepEqual(await fs.readdir(dir), [])

  await fs.chmod(dir, 0o700)
  execFileSync("mkfifo", [path.join(dir, `${ID}.jsonl`)])
  assert.deepEqual(await checkTurnEnd(f), { status: "unavailable", diagnostic: "ledger_untrusted", card: "desk-plugin/keep-moving" })
}))

test("a gate child that prints a result and then exits non-zero is unverified, never silent success", async () => {
  const hook = path.join(PLUGIN, "hooks/lib/turn-end.cjs")
  const code = `
    const cp = require("node:child_process"), real = cp.spawn
    cp.spawn = (cmd, args, o) => real(cmd, ["-e", "process.stdin.resume(); process.stdout.write(JSON.stringify({ note: 'late' })); process.exit(23)"], o)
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
    await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
    const cleanReply = "All set — ready for your confirmation on the rollout window."
    const blockedStep = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Confirm rollout window" } }, { ...focused("collaborating"), turn_end: { kind: "blocked", on: "Ari", resume: "Confirm rollout window" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, blockedStep], reply: cleanReply }))).status, "complete")
    assert.deepEqual((await ledger(ctx)).at(-1).ending, { kind: "blocked", on: "Ari", person_source: "crew_roster", resume: "Confirm rollout window" })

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
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, badShape], reply: "Ending: no ready work; checked: roadmap ready list" }))).status, "unverified")
    // Unverified shipped ref in structured closure
    const forgedDone = ["task_focus", { turn_end: { kind: "done", shipped: OLD_PR } }, { ...focused(), turn_end: { kind: "done", shipped: OLD_PR } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, forgedDone], reply: cleanReply }))).status, "unverified")
    // Shorthand turn_end when no card is focused or target mismatches
    const mismatch = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing", turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, mismatch], reply: cleanReply }))).status, "unverified")
    // Request/result card mismatch
    const reqMismatch = ["task_focus", { ...FOCUS, turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing", turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, reqMismatch], reply: cleanReply }))).status, "unverified")
    // Failed task_focus({ turn_end }) is ignored
    const failedCall = await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]],
      reply: cleanReply,
      edit(lines) {
        const i = lines.findLastIndex(l => l.type === "tool.execution_complete" || l.message?.content?.[0]?.type === "tool_result")
        if (host === "copilot") lines[i].data.success = false; else lines[i].message.content[0].is_error = true
      },
    })
    assert.equal((await checkTurnEnd(failedCall)).status, "unverified")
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
    assert.equal((await checkTurnEnd(staleTurn)).status, "unverified")
    // Switching focus clears prior turn_end
    const focusOther = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing" }]
    const closedFirst = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, closedFirst, focusOther], reply: cleanReply }))).status, "unverified")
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
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, onceExpired, waitTurnEnd], reply: "Waiting." }))).status, "unverified")

    // Recurring automation older than 7 days (MAX_WAIT_MS) is not trusted forever!
    assert.equal((await checkTurnEnd({ ...wakeTurn, now: () => Date.parse(START) + 8 * 24 * 3600_000 })).status, "unverified")

    // External cancellation observed via get_session_automation invalidates the recurring wake!
    const cancelled = ["get_session_automation", {}, { sessionId: ID, automation: null }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, recurringStep, cancelled, waitTurnEnd], reply: "Waiting." }))).status, "unverified")

    // get_session_automation preserves card provenance: a wake saved under OTHER (or unfocused) cannot be laundered onto FOCUS!
    const focusOther = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing" }]
    const readBack = ["get_session_automation", {}, receipt(2)]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [focusOther, WAKE_STEP, FOCUS_STEP, readBack, waitTurnEnd], reply: "Waiting." }))).status, "unverified")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [WAKE_STEP, FOCUS_STEP, readBack, waitTurnEnd], reply: "Waiting." }))).status, "unverified")

    // A late get_session_automation that started BEFORE save_session_automation({ clear: true }) cannot resurrect the cleared wake!
    const lateGet = await fixture(ctx, host, {
      steps: [FOCUS_STEP, WAKE_STEP, readBack, CLEAR_STEP, waitTurnEnd],
      reply: "Waiting.",
      edit: resultAfter(host, "c2", "c3"),
    })
    assert.equal((await checkTurnEnd(lateGet)).status, "unverified")
  }))

  test(`${host}: task_update move and track_update rename keep focus and produced evidence attributed (#1811/#2260)`, () => scratch(async ctx => {
    const prStep = ["bash", { command: "gh pr create --fill" }, PR]
    const moveStep = ["task_update", { ...FOCUS, to_slug: "keep-moving-v2" }, { from: "desk-plugin/keep-moving", to: "desk-plugin/keep-moving-v2" }]
    const renameStep = ["track_update", { slug: "desk-plugin", rename_to: "desk-core" }, { from: "desk-plugin", to: "desk-core" }]
    // A status sent with the move is the moved card's; one sent with a merge is the merged card's, so the keeper is still open.
    const finish = (input) => ["task_update", { ...FOCUS, ...input, status: "done" }, { from: "desk-plugin/keep-moving", to: "desk-plugin/other", update: { status: "updated" } }]
    const ending = async (input) => (await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, finish(input)], reply: "Finished." }))).status
    const plain = await ending({})
    assert.equal(await ending({ to_slug: "other" }), plain)
    assert.notEqual(await ending({ into_task: "other" }), plain)
    const closeMoved = ["task_focus", { turn_end: { kind: "done", shipped: PR } }, { status: "focused", track: "desk-core", slug: "keep-moving-v2", task_status: "processing", turn_end: { kind: "done", shipped: PR } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, prStep, WAKE_STEP, moveStep, renameStep, closeMoved], reply: "Shipped." }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).card, "desk-core/keep-moving-v2")
    const turn_end = { kind: "done", shipped: PR }
    for (const args of [{ turn_end }, { ...FOCUS, turn_end }]) {
      const closeBeforeMove = ["task_focus", args, { ...focused(), turn_end }]
      for (const failed of [false, true]) {
        for (const reverse of [false, true, "move"]) {
          for (const resultCard of reverse === true && !failed ? [FOCUS, { ...FOCUS, slug: "keep-moving-v2" }, { track: "desk-core", slug: "keep-moving-v2" }] : [FOCUS]) {
            const result = await checkTurnEnd(await fixture(ctx, host, {
              steps: [FOCUS_STEP, prStep, closeBeforeMove, moveStep, renameStep],
              reply: "Shipped.",
              edit(lines) {
                for (const id of ["c2", ...(failed ? ["c3", "c4"] : [])]) {
                  const content = JSON.stringify(id === "c2" ? { ...focused(), ...resultCard, turn_end } : { error: "Synthetic move refused" })
                  if (host === "copilot") lines.find(e => e.type === "tool.execution_complete" && e.data.toolCallId === id).data.result.content = content
                  else lines.find(e => e.message?.content?.[0]?.tool_use_id === id).message.content[0].content = content
                }
                if (reverse) resultAfter(host, reverse === "move" ? "c3" : "c2", "c4")(lines)
              },
            }))
            const row = (await ledger(ctx)).at(-1)
            assert.equal(result.status, "complete")
            assert.equal(row.card, failed ? "desk-plugin/keep-moving" : "desk-core/keep-moving-v2")
            assert.equal(row.ending.kind, "done")
            assert.deepEqual(row.session_wait, { version: 1, state: "clear" })
          }
        }
      }
      const other = { track: "desk-core", slug: "other-card" }
      const result = await checkTurnEnd(await fixture(ctx, host, {
        steps: [FOCUS_STEP, prStep, closeBeforeMove, moveStep, renameStep, ["task_focus", other, { ...focused(), ...other }]],
        reply: "The other card is still open.",
        edit: resultAfter(host, "c2", "c5"),
      }))
      const row = (await ledger(ctx)).at(-1)
      assert.equal(result.status, "unverified")
      assert.equal(row.card, "desk-core/other-card")
      assert.equal(row.ending.kind, "unverified", "the renamed card's completion must not close another card")
      assert.deepEqual(row.session_wait, { version: 1, state: "clear" })
    }
    const closeWait = ["task_focus", { turn_end: { kind: "waiting", on: "CI", wake: WAKE_ID, expires: future(2), blocks: "merge" } }, { status: "focused", track: "desk-core", slug: "keep-moving-v2", task_status: "processing", turn_end: { kind: "waiting", on: "CI", wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, moveStep, renameStep, closeWait], reply: "Waiting." }))).status, "complete")
  }))
}

test("copilot: a completed wait survives shutdown, an abort or an error, but an unfinished turn's doesn't", () => scratch(async ctx => {
  const turn_end = { kind: "waiting", on: "release installation", expires: future(2), blocks: "consumer acknowledgement" }
  for (const interruption of [null, "abort", "session.error", "unfinished", "unfinished-after-commentary"]) {
    const f = await fixture(ctx, "copilot", {
      steps: [["task_focus", { ...FOCUS, turn_end }, { ...focused("done"), turn_end }]],
      reply: "Waiting for installation.",
      edit(lines) {
        if (interruption === "unfinished-after-commentary") lines.splice(2, 0, lines.pop())
        else if (interruption === "unfinished") lines.pop()
        else if (interruption) lines.push({ type: interruption, timestamp: END, data: {} })
        lines.push(
          { type: "session.shutdown", timestamp: END, data: {} },
          { type: "session.resume", timestamp: END, data: { sessionId: ID, context: { cwd: ctx.desk } } },
        )
        appendTurn(lines, "copilot", ctx, {
          id: "after-restart", prompt: "Check another card.", reply: "The other card is already complete.",
          tools: [["task_focus", { track: "desk-plugin", slug: "other-card" }, { ...focused("done"), slug: "other-card" }]],
        })
      },
    })
    await checkTurnEnd(f)
    const wait = (await ledger(ctx)).at(-1).session_wait
    if (!interruption?.startsWith("unfinished")) assert.deepEqual(wait, { version: 1, state: "waiting", on: turn_end.on, next_check: turn_end.expires })
    else assert.notEqual(wait.state, "waiting", `${interruption} must not commit the unfinished declaration`)
  }
}))

test("copilot: the registered stop hook records a milestone-only task_complete after a restart as no ending", () => scratch(async ctx => {
  const f = await fixture(ctx, "copilot", {
    steps: [["task_focus", FOCUS, `${JSON.stringify(focused())}Desk boot, named task only: ready`],
      ["save_session_automation", { interval: "cron" }, receipt(1, { interval: "cron" })]],
    edit(lines) {
      lines.pop()
      lines.push(
        { type: "session.shutdown", timestamp: END, data: {} },
        { type: "session.resume", timestamp: END, data: { context: { cwd: ctx.desk } } },
        { type: "user.message", timestamp: END, data: { source: `agent-${ID}`, interactionId: "peer", content: "One part shipped." } },
        { type: "session.task_complete", timestamp: END, data: { success: true, summary: "Published a checkpoint." } },
        { type: "assistant.turn_end", timestamp: END, data: {} },
      )
    },
  })
  const first = await runHook("copilot", f)
  assert.equal(first.stderr, "")
  assert.equal(first.stdout, "")
  assert.deepEqual((await ledger(ctx)).map(e => e.ending.kind), ["unverified"])
}))

test("copilot: only Desk startup notes can follow the focus result", () => scratch(async ctx => {
  const result = JSON.stringify(focused())
  for (const [tail, expected] of [
    ["\nDesk boot (session start, 2.1 s; not for a child agent with a bounded brief):\n\nDesk boot: ready", "unverified"],
    ["Desk's boot has not finished or did not leave a result. Carry on.", "unverified"],
    ["Desk boot: degraded (boot: unavailable)", "unverified"],
    ["Push route and repos for desk-plugin/keep-moving were not checked in time; run gh auth status before you push.", "unverified"],
    ["unrelated trailing text", "no_open_job"],
  ]) {
    const f = await fixture(ctx, "copilot", { steps: [["task_focus", FOCUS, result + tail]], reply: "One part is ready." })
    assert.equal((await checkTurnEnd(f)).status, expected, tail)
  }
}))

test("copilot: quoted boot text inside a card is not the end of its result", () => scratch(async ctx => {
  const card = { ...focused(), notes: { title: 'Test \\"}Desk boot, named task only: ready' } }
  const raw = JSON.stringify(card) + "Desk boot, named task only: ready"
  const f = await fixture(ctx, "copilot", { steps: [["task_focus", FOCUS, raw]], reply: "Checkpoint." })
  assert.equal((await checkTurnEnd(f)).status, "unverified")
}))

test("copilot: a late startup note cannot turn refused signoff into acceptance", () => scratch(async ctx => {
  const raw = JSON.stringify({ status: "signed", signoff: { state: "refused" } }) + "Desk boot (session start; not for a child agent with a bounded brief):\nDesk boot: ready"
  const f = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, ["task_signoff", FOCUS, raw]], reply: "Checkpoint." })
  assert.equal((await checkTurnEnd(f)).status, "unverified")
}))

test("copilot: a successful completion without prose still needs a closure; unrelated receipts do not finish this turn", () => scratch(async ctx => {
  for (const [data, expected] of [
    [{ success: true }, "unverified"],
    [{ success: true, summary: " " }, "unverified"],
    [{ success: false, summary: "Stopped." }, "unavailable"],
    [{ success: true, interactionId: "prior", summary: "Another turn." }, "unavailable"],
  ]) {
    const f = await fixture(ctx, "copilot", { edit(lines) {
      lines.pop()
      lines.push({ type: "session.task_complete", timestamp: END, data }, { type: "assistant.turn_end", timestamp: END, data: {} })
    } })
    assert.equal((await checkTurnEnd(f)).status, expected, JSON.stringify(data))
  }
}))

test("copilot: completion honors a current closure but never a foreign resume or an interrupted turn", () => scratch(async ctx => {
  const end = { kind: "no_ready_work", checked: "all issues and active releases" }
  const closed = ["task_focus", { turn_end: end }, { ...focused(), turn_end: end }]
  const completion = { type: "session.task_complete", timestamp: END, data: { success: true, summary: "Nothing left." } }
  const f = await fixture(ctx, "copilot", { steps: [FOCUS_STEP, closed], edit(lines) { lines.pop(); lines.push(completion) } })
  assert.equal((await checkTurnEnd(f)).status, "complete")
  assert.equal((await ledger(ctx)).at(-1).ending.kind, "no_ready_work")
  const unverified = await fixture(ctx, "copilot", { edit(lines) {
    lines[0] = { type: "session.resume", timestamp: START, data: { context: { cwd: ctx.desk } } }
    lines.push(completion)
  } })
  assert.equal((await checkTurnEnd(unverified)).diagnostic, "foreign_session")
  for (const data of [{ sessionId: WAKE_ID, context: { cwd: ctx.desk } }, { context: { cwd: ctx.base } }]) {
    const foreign = await fixture(ctx, "copilot", { reply: "Stop.", edit(lines) { lines.push({ type: "session.resume", timestamp: END, data }) } })
    assert.equal((await checkTurnEnd(foreign)).diagnostic, "foreign_session")
  }
  const interrupted = await fixture(ctx, "copilot", { edit(lines) {
    lines.pop()
    lines.push({ type: "abort", timestamp: END, data: {} }, completion)
  } })
  assert.equal((await checkTurnEnd(interrupted)).status, "no_open_job")
}))

test("copilot: scheduled wake, peer and autopilot continuation turns clear stale turn_end and judge the new turn", () => scratch(async ctx => {
  const closedTurn1 = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }, { ...focused(), turn_end: { kind: "no_ready_work", checked: "roadmap ready list" } }]
  for (const secondUser of [
    { type: "user.message", timestamp: END, data: { content: "Scheduled wake.", source: "schedule-tick", interactionId: "h2" } },
    { type: "user.message", timestamp: END, data: { content: "Changed [DESK_TURN_END_GATE].", source: `agent-${ID}`, interactionId: "h2" } },
    { type: "user.message", timestamp: END, data: { content: "Check [DESK_TURN_END_GATE].", source: "system", transformedContent: "<session_automation>\nRecovery\n</session_automation>", interactionId: "h2" } },
    { type: "user.message", timestamp: END, data: { content: "Continue.", isAutopilotContinuation: true, interactionId: "h2" } },
  ]) {
    const f = await fixture(ctx, "copilot", {
      steps: [FOCUS_STEP, closedTurn1],
      reply: "Turn 2 reply without a fresh closure.",
      edit(lines) {
        lines.pop()
        lines.push(secondUser)
        if (secondUser.data.source === "system" || secondUser.data.source?.startsWith("agent-")) {
          lines.push({ type: "session.task_complete", timestamp: END, data: { success: true, summary: "One part shipped." } })
        } else {
          lines.push({ type: "assistant.message", timestamp: END, data: { content: "Turn 2 reply without a fresh closure.", interactionId: "h2", toolRequests: [] } })
        }
      },
    })
    assert.equal((await checkTurnEnd(f)).status, "unverified")
  }
}))

test("judge rejects system actors and unverified names when positive person sources are missing or unmatched (#2062)", () => {
  for (const actor of ["GitHub Actions", "the CI pipeline", "release workflow", "dependabot", "merge queue", "github-actions[bot]", "Ari"]) {
    const missing = judge({ kind: "blocked", fields: { on: actor, resume: "confirm rollout window and approve" } }, { tools: [], wakes: [] }, NOW)
    assert.equal(missing.ok, false, actor)
  }
  const people = [{ name: "ari", canonical: "Ari", source: "crew_roster" }, { name: "arimendelow", canonical: "arimendelow", source: "gh_hosts" }]
  for (const actor of ["GitHub Actions", "the CI pipeline", "release workflow", "dependabot", "merge queue", "Someone Else"]) {
    const r = judge({ kind: "blocked", fields: { on: actor, resume: "confirm rollout window and approve" } }, { tools: [], wakes: [], people }, NOW)
    assert.equal(r.ok, false, actor)
    assert.match(r.why, /matches no verified person/u)
  }
  const okAlias = judge({ kind: "blocked", fields: { on: "Ari", resume: "confirm rollout window and approve" } }, { tools: [], wakes: [], people }, NOW)
  assert.deepEqual(okAlias, { ok: true, record: { kind: "blocked", on: "Ari", person_source: "crew_roster", resume: "confirm rollout window and approve" } })
  const okHandle = judge({ kind: "blocked", fields: { on: "@arimendelow", resume: "confirm rollout window and approve" } }, { tools: [], wakes: [], people }, NOW)
  assert.deepEqual(okHandle, { ok: true, record: { kind: "blocked", on: "@arimendelow", person_source: "gh_hosts", resume: "confirm rollout window and approve" } })
})

for (const host of ["copilot", "claude"]) {
  test(`${host}: blocked fails closed with no authoritative person source and verifies against crew roster, gh hosts.yml, and git user.name (#2062)`, () => scratch(async ctx => {
    // 1. No person sources at all: both system actors and unverified names fail closed.
    const noSourceSystem = await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: GitHub Actions; resume: confirm the rollout window" }))
    assert.equal(noSourceSystem.status, "unverified")
    assert.match(noSourceSystem.note, /no authoritative person source was found/u)
    const noSourceName = await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: Ari; resume: confirm the rollout window" }))
    assert.equal(noSourceName.status, "unverified")
    assert.match(noSourceName.note, /no authoritative person source was found/u)

    // 2. Local gh hosts.yml verifies signed-in GitHub login (and @handle) while excluding [bot] logins and systems.
    await writeGhHosts(ctx, ["arimendelow", "github-actions[bot]"])
    const ghOk = await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: @arimendelow; resume: confirm the rollout window" }))
    assert.equal(ghOk.status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.person_source, "gh_hosts")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: github-actions[bot]; resume: confirm the rollout window" }))).status, "unverified")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: GitHub Actions; resume: confirm the rollout window" }))).status, "unverified")

    // 3. Local Git user.name verifies full name and alphabetic given name while ignoring [bot] names.
    await writeGitUser(path.join(ctx.base, ".gitconfig"), "Ari Mendelow")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: Ari Mendelow; resume: confirm the rollout window" }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.person_source, "git_user")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: Ari; resume: confirm the rollout window" }))).status, "complete")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: the CI pipeline; resume: confirm the rollout window" }))).status, "unverified")

    // 4. Crew roster in a registered Crew desk (via registry pointer) verifies teammates, while invalid spaced aliases are ignored.
    const crewDesk = path.join(ctx.base, "cit-crew")
    await fs.mkdir(path.join(crewDesk, "desks"), { recursive: true })
    await writeCrewRoster(crewDesk, [["casey", "caseygh"], ["GitHub Actions", "github-actions"]])
    const regFile = path.join(ctx.base, "registry.md")
    await fs.writeFile(regFile, `| Crew | Local path | Repo |\n| --- | --- | --- |\n| cit | ${crewDesk} | org/cit |\n`)
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: Casey; resume: confirm the rollout window", envExtra: { DESK_REGISTRY: regFile } }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.person_source, "crew_roster")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { reply: "Ending: blocked; on: GitHub Actions; resume: confirm the rollout window", envExtra: { DESK_REGISTRY: regFile } }))).status, "unverified")
  }))

  test(`${host}: a plain gh api read verifies the wait with the host's shell output (#3592)`, () => scratch(async ctx => {
    const json = JSON.stringify({ html_url: PR, state: "closed", merged: true })
    const decorated = `${json}\n<shellId: 0 completed with exit code 0>`
    const read = [host === "copilot" ? "bash" : "Bash", { command: "gh api repos/ourostack/desk/pulls/1900" }, host === "copilot" ? decorated : json]
    const reply = `Ending: waiting; on: CI; condition: ${PR}; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: merge`
    const steps = [FOCUS_STEP, read, WAKE_STEP]
    const result = await checkTurnEnd(await fixture(ctx, host, { steps, reply }))
    assert.equal(result.status, "complete", result.note)
    assert.deepEqual((await ledger(ctx)).at(-1).ending.condition, {
      kind: "github_pr", id: "github_pr:ourostack/desk#1900", repo: "ourostack/desk", number: 1900, url: PR, verified: true, source: "gh api",
    })
    if (host === "copilot") {
      const failed = await fixture(ctx, host, { steps, reply, edit(lines) {
        lines.find(line => line.type === "tool.execution_complete" && line.data.toolCallId === "c1").data.success = false
      } })
      assert.equal((await checkTurnEnd(failed)).status, "unverified")
    } else {
      read[2] = decorated
      assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps, reply }))).status, "unverified")
    }
  }))

  test(`${host}: waiting records verified canonical GitHub condition identity from tool evidence and marks omitted conditions explicitly unverified (#2064)`, () => scratch(async ctx => {
    // 1. Omitted condition stays explicitly unverified (unsupported conditions stay unverified).
    const plainWait = ["task_focus", { turn_end: { kind: "waiting", on: "DNS propagation", wake: WAKE_ID, expires: future(2), blocks: "domain cutover" } },
      { ...focused(), turn_end: { kind: "waiting", on: "DNS propagation", wake: WAKE_ID, expires: future(2), blocks: "domain cutover" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, plainWait], reply: "Waiting on DNS propagation." }))).status, "complete")
    assert.deepEqual((await ledger(ctx)).at(-1).ending.condition, { kind: "unverified", verified: false, reason: "no_condition_identity" })

    // 2. Verified PR condition from gh pr create / gh pr view --json url.
    const prView = ["bash", { command: "gh pr view 1900 --repo ourostack/desk --json url,state" }, JSON.stringify({ url: PR, state: "OPEN" })]
    const waitPr = ["task_focus", { turn_end: { kind: "waiting", on: "CI", condition: PR, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
      { ...focused(), turn_end: { kind: "waiting", on: "CI", condition: PR, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, prView, WAKE_STEP, waitPr], reply: "Waiting on PR #1900." }))).status, "complete")
    assert.deepEqual((await ledger(ctx)).at(-1).ending.condition, {
      kind: "github_pr", id: "github_pr:ourostack/desk#1900", repo: "ourostack/desk", number: 1900, url: PR, verified: true, source: "gh pr view",
    })

    // 3. Verified Actions job condition (and parent run) from gh pr checks tab output and gh run view JSON.
    const prChecks = ["bash", { command: "gh pr checks 1900 --repo ourostack/desk" }, `CI gate\tpending\t0s\t${JOB}\n`]
    const waitJob = ["task_focus", { turn_end: { kind: "waiting", on: "CI", condition: JOB, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
      { ...focused(), turn_end: { kind: "waiting", on: "CI", condition: JOB, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, prChecks, WAKE_STEP, waitJob], reply: "Waiting on CI job." }))).status, "complete")
    assert.deepEqual((await ledger(ctx)).at(-1).ending.condition, {
      kind: "github_run", id: "github_run:ourostack/desk#77001122/88009911", repo: "ourostack/desk", run_id: "77001122", job_id: "88009911", url: JOB, verified: true, source: "gh pr checks",
    })
    // Observing a job URL also authorizes waiting on its parent run URL.
    const waitParentRun = ["task_focus", { turn_end: { kind: "waiting", on: "CI", condition: RUN, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
      { ...focused(), turn_end: { kind: "waiting", on: "CI", condition: RUN, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, prChecks, WAKE_STEP, waitParentRun], reply: "Waiting on CI run." }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.condition.id, "github_run:ourostack/desk#77001122")

    // 4. Verified Issue condition from create_issue structured tool and legacy Ending: condition field.
    const createIssue = ["create_issue", { title: "Blocker" }, { html_url: ISSUE }]
    const legacyWait = `Ending: waiting; on: upstream fix; condition: ${ISSUE}; wake: ${WAKE_ID}; expires: ${future(2)}; blocks: rollout`
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, createIssue, WAKE_STEP], reply: legacyWait }))).status, "complete")
    assert.deepEqual((await ledger(ctx)).at(-1).ending.condition, {
      kind: "github_issue", id: "github_issue:ourostack/desk#2064", repo: "ourostack/desk", number: 2064, url: ISSUE, verified: true, source: "create_issue",
    })
    const issueCommand = ["bash", { command: "gh issue create" }, `Opening issue\r\n${ISSUE}\n \n`]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, issueCommand, WAKE_STEP], reply: legacyWait }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.condition.source, "gh issue create")

    // 5. Condition provenance migrates across task_update moves and track_update renames.
    const runView = ["bash", { command: "gh run view 77001122 --repo ourostack/desk" }, `View this run on GitHub: ${RUN}\n`]
    const moveStep = ["task_update", { ...FOCUS, to_slug: "keep-moving-v2" }, { from: "desk-plugin/keep-moving", to: "desk-plugin/keep-moving-v2" }]
    const renameStep = ["track_update", { slug: "desk-plugin", rename_to: "desk-core" }, { from: "desk-plugin", to: "desk-core" }]
    const closeMovedWait = ["task_focus", { turn_end: { kind: "waiting", on: "CI", condition: RUN, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
      { status: "focused", track: "desk-core", slug: "keep-moving-v2", task_status: "processing", turn_end: { kind: "waiting", on: "CI", condition: RUN, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, runView, WAKE_STEP, moveStep, renameStep, closeMovedWait], reply: "Waiting on CI." }))).status, "complete")
    assert.equal((await ledger(ctx)).at(-1).ending.condition.verified, true)
  }))

  test(`${host}: waiting rejects forged, malformed, body-spoofed, compound-shell, failed, and cross-card condition URLs (#2064)`, () => scratch(async ctx => {
    const waitWith = condition => ["task_focus", { turn_end: { kind: "waiting", on: "CI", condition, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
      { ...focused(), turn_end: { kind: "waiting", on: "CI", condition, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
    const focusOther = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "processing" }]

    // Unobserved URL
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))).status, "unverified")
    // Malformed / non-GitHub / free-text / query-string / empty condition
    for (const bad of ["CI", "https://example.com/run/1", `${RUN}?check_suite_focus=true`, `${PR}#issuecomment-1`, ""]) {
      assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, WAKE_STEP, waitWith(bad)], reply: "Waiting." }))).status, "unverified", bad)
    }
    // Spoofed URL inside untrusted PR/issue body or comments JSON
    const bodySpoof = ["bash", { command: "gh issue view 1 --repo ourostack/desk --json url,body,title" },
      JSON.stringify({ url: "https://github.com/ourostack/desk/issues/1", title: RUN, body: `See ${RUN} and ${PR}` })]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, bodySpoof, WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))).status, "unverified")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, bodySpoof, WAKE_STEP, waitWith(PR)], reply: "Waiting." }))).status, "unverified")
    // Echoed by bash or read by view
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, ["bash", { command: `echo ${RUN}` }, RUN], WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))).status, "unverified")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, ["view", { path: "/x" }, RUN], WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))).status, "unverified")
    // Compound gh command is rejected and named in the note
    const compound = await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, ["bash", { command: `gh run view 77001122 --repo ourostack/desk && echo ${RUN}` }, RUN], WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))
    assert.equal(compound.status, "unverified")
    assert.match(compound.note, /single simple command/u)
    // Failed gh command is ignored
    const failedGh = await fixture(ctx, host, {
      steps: [FOCUS_STEP, ["bash", { command: "gh run view 77001122 --repo ourostack/desk --json url" }, JSON.stringify({ url: RUN })], WAKE_STEP, waitWith(RUN)],
      reply: "Waiting.",
      edit(lines) {
        const i = lines.findIndex(l => (host === "copilot" ? l.type === "tool.execution_complete" && l.data.toolCallId === "c1" : l.type === "user" && l.message?.content?.[0]?.tool_use_id === "c1"))
        if (host === "copilot") lines[i].data.success = false; else lines[i].message.content[0].is_error = true
      },
    })
    assert.equal((await checkTurnEnd(failedGh)).status, "unverified")
    // Cross-card or pre-focus observation cannot satisfy this card
    const runView = ["bash", { command: "gh run view 77001122 --repo ourostack/desk --json url" }, JSON.stringify({ url: RUN })]
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [runView, FOCUS_STEP, WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))).status, "unverified")
    assert.equal((await checkTurnEnd(await fixture(ctx, host, { steps: [FOCUS_STEP, focusOther, runView, FOCUS_STEP, WAKE_STEP, waitWith(RUN)], reply: "Waiting." }))).status, "unverified")
  }))
}

test("identical free-text waiting labels bind distinct canonical condition IDs and cover gh status/list/create/worktree sources (#2062, #2064)", () => scratch(async ctx => {
  const RUN_A = "https://github.com/ourostack/desk/actions/runs/10001"
  const RUN_B = "https://github.com/ourostack/desk/actions/runs/10002"
  const JOB_B = `${RUN_B}/job/20002`
  const waitRun = url => ["task_focus", { turn_end: { kind: "waiting", on: "CI", condition: url, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
    { ...focused(), turn_end: { kind: "waiting", on: "CI", condition: url, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]

  // Two waits with identical free-text `on: "CI"` get distinct canonical `condition.id` values.
  const listA = ["bash", { command: "gh run list --repo ourostack/desk --json url" }, JSON.stringify([{ url: RUN_A }])]
  const viewB = ["bash", { command: "gh run view 10002 --repo ourostack/desk --job 20002" }, "in_progress"]
  assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { steps: [FOCUS_STEP, listA, WAKE_STEP, waitRun(RUN_A)], reply: "Waiting A." }))).status, "complete")
  assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { steps: [FOCUS_STEP, viewB, WAKE_STEP, waitRun(JOB_B)], reply: "Waiting B." }))).status, "complete")
  const entries = await ledger(ctx)
  assert.equal(entries[0].ending.on, "CI")
  assert.equal(entries[1].ending.on, "CI")
  assert.equal(entries[0].ending.condition.id, "github_run:ourostack/desk#10001")
  assert.equal(entries[1].ending.condition.id, "github_run:ourostack/desk#10002/20002")

  // gh pr status --json and gh pr create / create_pull_request observe PRs and statusCheckRollup runs.
  const prStatus = ["bash", { command: "gh pr status --json url,statusCheckRollup" },
    JSON.stringify({ currentBranch: { url: PR, statusCheckRollup: [{ detailsUrl: RUN }] } })]
  assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { steps: [FOCUS_STEP, prStatus, WAKE_STEP, waitRun(RUN)], reply: "Waiting." }))).status, "complete")
  const createPr = ["create_pull_request", { title: "Fix" }, { url: PR }]
  const waitPr = ["task_focus", { turn_end: { kind: "waiting", on: "review", condition: PR, wake: WAKE_ID, expires: future(2), blocks: "merge" } },
    { ...focused(), turn_end: { kind: "waiting", on: "review", condition: PR, wake: WAKE_ID, expires: future(2), blocks: "merge" } }]
  assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { steps: [FOCUS_STEP, createPr, WAKE_STEP, waitPr], reply: "Waiting." }))).status, "complete")

  // Worktree `.git` pointer resolves repo git config `[user] name` without spawning git.
  const realGitDir = path.join(ctx.base, "real-git-common")
  const wtGitDir = path.join(realGitDir, "worktrees", "wt1")
  await fs.mkdir(wtGitDir, { recursive: true })
  await writeGitUser(path.join(realGitDir, "config"), "Jordan Rivera")
  await fs.writeFile(path.join(wtGitDir, "commondir"), "../..\n")
  await fs.writeFile(path.join(ctx.desk, ".git"), `gitdir: ${wtGitDir}\n`)
  assert.equal((await checkTurnEnd(await fixture(ctx, "copilot", { reply: "Ending: blocked; on: Jordan; resume: confirm the release schedule" }))).status, "complete")
  assert.equal((await ledger(ctx)).at(-1).ending.person_source, "git_user")
}))

test("classifyPauseIntent reads long blank stretches without slowing down", () => {
  const started = performance.now()
  assert.equal(classifyPauseIntent(`Here is the file.${"\n".repeat(50_000)}${" ".repeat(50_000)}Pause this task.`), "pause")
  assert.equal(classifyPauseIntent(`Unpause this${". if b, pause it".repeat(6_000)}`), "resume")
  assert.ok(performance.now() - started < 2_000)
})

test("classifyPauseIntent distinguishes explicit operator pause and resume directives from neutral questions and code nouns (#2734)", () => {
  assert.equal(classifyPauseIntent(null), null)
  for (const prompt of [
    "Pause",
    "Pause for now.",
    "Can you pause this task?",
    "Pause execution on this card for now — I'll let you know when to resume.",
    "Let's pause here.",
    "Hold off until we're ready to resume.",
    "Hold off on this task while I review.",
    "Put this on hold.",
    "Stop working on this for now.",
    "Please do not start work on this task yet.",
    "Actually, don't start yet",
    "In that case, don't start yet",
    "For the next week, don't start yet",
    "In my opinion, don't start yet",
    "Regarding the task, don't start yet",
    "For the release, don't start this task yet",
    "With that in mind, don't start yet",
    "For the record, don't start yet",
    "Ok, for now, don't start yet",
    "Rock 'n roll. Pause this task. It's the users' call.",
    "No, don't start yet",
    "Looks good, don't start yet",
    "I like it, please don't start yet",
    "Sounds good please don't start yet",
    "Looks great, but don't start yet.",
    "Sam: don't start yet",
    "ok\ndon't start yet",
    "The plan: build it all.\nLooks good\nDon't start yet",
    "Meet at 10:30, don't start yet",
    "Unpause it in March if CI is green; hold off for now",
    "When CI is green unpause this; hold off until then.",
    "When CI fails it's Sam's job. Pause this.",
    "If you can, pause this",
    "If it's not too late, hold off on this",
    "Put this on hold after all",
    "Stay paused unless I say otherwise",
    "Keep this on hold when CI is green, too",
    "If CI fails, pause it. Actually, pause it now.",
    "If that's the case, hold off on this",
    "Unless I say otherwise, pause this",
    "Quick note: hold off on this",
    "Don’t start yet as Sam is out",
    "Sam is out — hold off on this",
    "Sam is out - hold off on this",
    "Not now, let's come back to this in the spring",
    "Approved, but don't proceed until Monday",
    "Approved - but don't proceed until Monday",
    "Looks good, but don't continue yet",
    "Approved — hold off on this",
    "Hold off on this, once Sam approves you can continue.",
    "Hold off — once Sam approves, go ahead",
    "Hold off on this, when CI is green unpause it",
    "Pause this — if CI fails, tell me",
    "When I said keep going I was wrong, hold off on this",
    "If you haven't already, pause this. I approved the wrong plan",
    "When you get a chance, pause this",
    "After talking to Sam, let's pause this",
    "If we ship this it'll break prod, hold off",
    "I want to look at it when CI fails, but pause this now",
    "Change of plan: pause this",
    "Reply from Sam: hold off on this",
    "Tell Sam to keep going: hold off on this",
    "Post this later: hold off for now",
    "Bad news — please hold off on this because Sam is out",
    "Hold off on this, when merged it breaks",
    "The output: all wrong, pause this",
    "Translate this to French: actually, hold off on this",
    "Bad news — pause this. Tell Sam: hold off",
    "- pause this. If CI fails, pause it",
    "If CI fails, pause it. It just failed.",
    "When deployed it crashes, hold off on this",
    'Make the bar 5" wide. Pause this task. The other is 6" tall.',
    "Fix the '26 report. Pause this task. The users' list can wait.",
    "For this task, please don’t start execution yet.",
    "Okay, don't start yet.",
    "Approved, don't start yet.",
    "Approved — please don’t start yet",
    "Approved and please don’t start yet",
    "Approved but do not start execution yet.",
    "Approved and hold off on this.",
    "Hold off on this; unpause it in March",
    "Hold off on this and unpause it next month.",
    "Don’t unpause it yet.",
    "Pause this task. You can unpause it after the review.",
    "Approved, don’t start execution yet but set a reminder for March.",
    "Go ahead, but don't start execution yet.",
    "Please, don't start execution yet.",
    "Don't start it yet. We'll pick it back up in March.",
    "Don't start it yet; resume on Monday.",
    "Don't start it yet; resume in March with the team.",
    "Don’t start work on it yet; resume in March with the team.",
    "Don’t start work on this yet; resume work on it in March.",
    "Don’t start work on it yet; resume work on the guide in March.",
    "Don’t start work on it yet; resume work on the guide.",
    "Don’t start work on it yet; resume work on it now.",
    "Don’t start work on it yet; resume work on the guide now if approved.",
    "Don’t start it yet; resume work on the user guide in March.",
    "Don’t start it yet; resume work on the user guide now if approved.",
    "Don’t start it yet; continue with the user guide in March.",
    "Don’t start it yet; continue with the user guide now if approved.",
    "Don’t start it yet; continue with the same task now.",
    "Don’t start it yet; unpause it next month.",
    "Don’t start work on this yet; continue with it.",
    "Don’t start work on this yet; keep going on the task.",
    "Don’t start it yet; continue with the report next month.",
    "Don’t start it yet; keep going on the guide, but only in March.",
    "Resume work on the report in March, don't start it yet.",
    "Continue with the report, but only later, don't start it yet.",
    "Don’t start work on this task yet; keep going on the guide.",
    "Don't start execution yet; keep going on the guide.",
    "Don't start execution yet. Translate this: ‘Don't hold off.’",
    "The plan looks good. Don’t start execution yet but please remind me in March.",
    "No need right now — we’ll come back to it next month.",
    "Don’t start execution yet and remind me a month before March.",
    "Don't start yet and come back to this in March.",
    "Don't start execution yet and we'll come back to this in March; remind me a month before.",
    "Don't resume yet.",
    "Don't keep going.",
    "Wait for my go-ahead before proceeding.",
    "Stay paused; I'll tell you when to continue.",
    "Stand down for now.",
    "Park this for now.",
    "Don’t start yet - Sam is out",
    "Don’t start yet – Sam is out",
    "Don’t start yet (Sam is out)",
    "Don’t start yet because Sam is out",
    "Don’t start on this yet",
    "Hold off on this because Sam is out",
    "Hold off on this (Sam is out)",
    "pause this - back in March",
    "Pause because Sam is out",
    "Freeze this since it's release week",
    "Don't continue due to the outage",
    "Sam is out, so don’t start yet",
    "Sam is out, so hold off on this",
    "don't start yet - unpause it when Sam is back",
    "Hold off on this (just until Monday)",
    "Hold off on this (Sam is out) until Monday",
    "Hold off on this (waiting on Sam)",
    "The build is broken, so stop working on this",
    "Approved, but hold off",
    "Go ahead with the docs, but hold off on this because Sam is out",
    "Approved. Nice work, but pause it",
    "Approved, but put this on hold after all",
    "If you can, hold off on this because Sam is out",
    "Status: don't start yet",
    "Hold off on this (testing is broken)",
  ]) assert.equal(classifyPauseIntent(prompt), "pause", prompt)

  for (const prompt of [
    "Resume.",
    "Resume work on this.",
    "Okay, resume now.",
    "Unpause and continue.",
    "Please unpause it now.",
    "Unpause this. If CI fails again, pause it.",
    "Unpause this. As soon as CI fails, pause it.",
    "Approved. If CI fails, pause it.",
    "Keep going. Put it on hold if CI fails",
    "Go ahead and write the script, but don't execute until Monday",
    "Go ahead and build the wizard, but don't proceed until the user confirms",
    "Approved. The wizard shows a warning, but don't proceed until they click OK",
    "Unpause this. After step 3, pause.",
    "Unpause this. (If CI fails, pause it.)",
    "Unpause this.\n- If CI fails, pause it.",
    "Take it off hold. If you get stuck, stop for now and tell me.",
    "Don't pause this; if you hit a blocker, hold off until I'm back.",
    "Approved and please proceed.",
    "Don't pause, keep going.",
    "Don't hold off on this.",
    "Don't start the print yet; keep going on the guide.",
    "For the print job, don’t start it yet; keep going on the guide.",
    "Don’t start it yet and keep going on the guide.",
    "Don’t start work on it yet and keep going on the guide.",
    "Don’t start working on this yet; continue with the guide.",
    "Don’t start work on it yet and continue with the report now.",
    "Don’t start work on it yet; resume work on the guide now.",
    "Don’t start it yet; resume work on the user guide now",
    "Don’t start it yet; continue with the user guide now",
    "Continue working on the user guide now, don’t start it yet.",
    "Don’t start execution on it yet; keep going on the guide.",
    "Don't start it yet; keep going on the guide.",
    "Don't start it yet; please keep going on the guide.",
    "Keep going on the guide, don't start it yet.",
    "Don't start this yet. Please continue with the guide.",
    "Don't put this on hold.",
    "Take this off hold.",
    "Go ahead and finish it.",
    "Continue working on this.",
    "Proceed with the implementation.",
    "Pick this back up.",
    "Start working on it again.",
    "You're unblocked — finish it up.",
    "Approved, please proceed.",
    "I approved it — fix the bug.",
    "Go.",
    "Keep going.",
    "Don't start it yet - keep going on the upload",
    "Don't start it yet (keep going on the upload)",
    "Don't start it yet (Sam is out). Keep going on the upload.",
    "Don't start it yet because Sam is out. Keep going on the upload.",
    "Keep going. Hold off (just the upload)",
    "Keep going, but hold off on launching",
    "Approved. If CI fails, pause this - I want to look",
    "Go ahead with the carousel fix. It distracts people, so pause it while the tab is hidden",
    "Pick this up. The API is rate limited, so pause for 5 seconds between calls",
    "Keep going. Users can lose data, so don't continue until the save finishes",
    "Keep going. Rename the button: Pause this (P)",
    "Go ahead and write the script, but don't execute",
    "Unpause this. When CI fails again, pause it because I want to look",
    "Keep going. If you hit an error, pause this because I want to look",
    "Keep going. Hold off (the launch only)",
    "Keep going. The header scrolls, so freeze it",
    "Don't start it yet because Sam is out, but keep going on the upload",
    "Don't start it yet because CI is on v2.1. Keep going on the upload.",
    "Don't start it yet - Sam is out - keep going on the upload",
    "Keep going, but put it on hold if CI fails",
    "Keep going, but put it on hold if you can't fix CI",
    "Go ahead and add a button, but keep it paused by default",
    "Keep going. The header scrolls, but freeze it",
  ]) assert.equal(classifyPauseIntent(prompt), "resume", prompt)

  for (const prompt of [
    "Fix the pause button in the audio player.",
    "Pause and resume buttons: what do they do?",
    "Hold off on this and that file.",
    "Can you pause this video?",
    "Should I put this on hold?",
    "Hold off on launching.",
    "later",
    "eventually",
    "No need right now.",
    "We'll come back to this in March.",
    "No need right now, we'll come back to this section in March.",
    "Don't start execution of the tests yet.",
    "Don't start work on src/parser.js yet.",
    "Don't start this server yet.",
    "The tests run but don't start yet.",
    "Example: don't start yet",
    "The migration, don't start it yet",
    "For the upload, please don’t start it yet.",
    "For the print job, don’t start it yet; resume work on it in March.",
    "Translate this: don’t start execution yet; resume work in March.",
    "Translate this sentence: don’t start execution yet.",
    "Translate this: approved and please don’t start yet.",
    "Translate this: ‘Hello. Don't start execution yet.’",
    "Translate this: 'Hello. Don't start execution yet.'",
    'Use “Hello. Don’t start execution yet.” as sample input.',
    "What does `Ready. Don't start yet.` mean?",
    "Translate this: “Okay. Resume now.”",
    "Example input:\nPlease don’t start execution yet.",
    "Rewrite this: no need right now, we'll come back to this in March.",
    "Why don't start() and resume() use the same handler?",
    "What does `don't start execution yet` mean in this test?",
    "Stop working on the charts.",
    "Add a pause state to the state machine.",
    "What did you put in the resume step?",
    "When should we resume?",
    "Quick question: what does line 12 of README.md say?",
    "Was the PR approved?",
    "Thanks, that makes sense.",
    'task_focus({ turn_end: { kind: "blocked", on: "Ari", resume: "say go" } })',
    "The build paused because the disk filled up",
    "Hold off on launching because Sam is out",
    "Pause this video because it's loud",
    "Pause - the button in the toolbar",
    "Pause (ms): 500",
    "Hold off (on the upload)",
    "Don't proceed (with the migration)",
    "translate this: don’t start yet - Sam is out",
    "The migration, don't start it yet because Sam is out",
    "Hold off - on launching",
    "Hold off (launching) until Monday",
    "Hold off on this (only the upload)",
    "If CI fails, pause it because I want to look",
    "If CI fails, pause it",
    "If CI fails again, pause it.",
    "Put it on hold if CI fails",
    "If CI fails, pause it; unpause it when it's green",
    "I don't think we should hold off",
    "Translate this: hold off",
    "Reply to Sam: hold off on this",
    "Hold off — if CI fails",
    "The video plays on load — pause it",
    "Please translate this: thanks, hold off for now",
    "Pause this as soon as CI fails",
    "If CI fails, pause it; when it's fixed, carry on",
    "Ask for a name, but don't proceed until they answer",
    "Translate this — hold off",
    "Reply to Sam - hold off on this",
    "Add a menu item — pause this task",
    "Don't carry on yet. If CI fails, pause it.",
    "When CI is green, carry on. If CI fails, pause this.",
    "Should we keep going? If CI fails, pause it.",
    "Approved. Wait, not yet. If CI fails, pause it.",
    "Approved. If CI fails, pause it. Wait until Monday.",
    "When CI is green:\ncarry on\nIf CI fails, pause it",
    "We need a menu item — pause this task",
    "The spinner is slow — hold off until it loads",
    "I fixed it, so pause now works",
    "Pause this (button label) is too long",
    "Translate this: hold off because Sam is out",
    "Status: pause because the disk filled up",
    "Write the plan, but don't execute",
    "Hold off (upload only)",
    "Hold off (the launch)",
    "Once the PR is up, hold off because Sam wants to review",
    "The API is rate limited, so hold off for a minute between calls",
    "Go ahead. The music starts on load, so pause it.",
  ]) assert.equal(classifyPauseIntent(prompt), null, prompt)
})

function appendTurn(lines, host, ctx, { id, prompt, tools = [], reply }) {
  const name = n => (host === "copilot" ? (/^(task_|track_)/.test(n) ? `desk-${n}` : n) : (/^(task_|track_)/.test(n) ? `mcp__desk__${n}` : n))
  if (host === "copilot") {
    lines.push({ type: "user.message", timestamp: END, data: { content: prompt, interactionId: id } })
    tools.forEach(([tool, args, result], i) => {
      const content = typeof result === "string" ? result : JSON.stringify(result)
      lines.push(
        { type: "tool.execution_start", timestamp: END, data: { toolCallId: `${id}_c${i}`, toolName: name(tool), arguments: args } },
        { type: "tool.execution_complete", timestamp: END, data: { toolCallId: `${id}_c${i}`, success: true, interactionId: id, result: { content } } },
      )
    })
    lines.push({ type: "assistant.message", timestamp: END, data: { content: reply, interactionId: id, toolRequests: [] } })
  } else {
    lines.push({ type: "user", sessionId: ID, cwd: ctx.desk, timestamp: END, origin: { kind: "human" }, message: { role: "user", content: prompt } })
    tools.forEach(([tool, args, result], i) => {
      const content = typeof result === "string" ? result : JSON.stringify(result)
      lines.push(
        { type: "assistant", sessionId: ID, timestamp: END, message: { content: [{ type: "tool_use", id: `${id}_c${i}`, name: name(tool), input: args }] } },
        { type: "user", sessionId: ID, timestamp: END, message: { content: [{ type: "tool_result", tool_use_id: `${id}_c${i}`, content }] } },
      )
    })
    lines.push({ type: "assistant", sessionId: ID, timestamp: END, message: { stop_reason: "end_turn", content: [{ type: "text", text: reply }] } })
  }
}

for (const host of ["copilot", "claude"]) {
  for (const [prompt, expected] of [
    ["Hold off on launching; keep going on the guide", "unverified"],
    ["Don't start the print yet.", "unverified"],
    ["For the print job, don’t start it yet; keep going on the guide.", "unverified"],
    ["Translate this sentence: don’t start execution yet.", "unverified"],
    ["Don’t start execution yet but remind me in March.", "paused"],
    ["Approved, don't start yet.", "paused"],
    ["Approved — please don’t start yet", "paused"],
    ["Approved and please don’t start yet", "paused"],
    ["Hold off on this; unpause it in March", "paused"],
    ["Don’t start it yet; continue with the user guide now", "unverified"],
    ["Don’t start it yet; resume work on the user guide now", "unverified"],
    ["Don't start it yet; keep going on the guide.", "unverified"],
    ["Don’t start work on it yet and keep going on the guide.", "unverified"],
    ["Don’t start work on it yet; resume work on the guide now.", "unverified"],
    ["Don’t start work on it yet; resume work on the guide in March.", "paused"],
    ["Don’t start work on this yet; resume work on it in March.", "paused"],
    ["Translate this: ‘Hello. Don't start execution yet.’", "unverified"],
    ["don't start execution yet", "paused"],
    ["don't start yet", "paused"],
    ["no need right now, we'll come back to this in March", "paused"],
    ["hold off on this", "paused"],
    ["Don’t start execution yet. We’ll come back to this in March; remind me a month before.", "paused"],
    ["Pause this while I review", "paused"],
    ["If CI fails, pause it", "unverified"],
    ["Approved, but don't proceed until Monday", "paused"],
  ]) {
    test(`${host}: turn-end distinguishes a scoped hold from a timed pause: ${prompt}`, () => scratch(async ctx => {
      const transcript = await fixture(ctx, host, {
        reply: "I’ll wait.",
        edit(lines) {
          if (host === "copilot") lines[1].data.content = prompt
          else lines[0].message.content = prompt
        },
      })
      assert.equal((await checkTurnEnd(transcript)).status, expected)
    }))
  }

  for (const [prompt, expected] of [
    ["Approved, but don't proceed until Monday", "paused"],
    ["If CI fails, pause it", "paused"],
    ["Approved. If CI fails, pause it.", "unverified"],
  ]) {
    test(`${host}: "${prompt}" on a paused card ${expected === "paused" ? "keeps it paused" : "lets it carry on"} (#3923)`, () => scratch(async ctx => {
      const transcript = await fixture(ctx, host, {
        steps: [["task_focus", FOCUS, focused("blocked")]],
        reply: "Paused.",
        edit(lines) {
          if (host === "copilot") lines[1].data.content = "Check on this card."
          else lines[0].message.content = "Check on this card."
          appendTurn(lines, host, ctx, { id: "h2", prompt: "Pause this task.", reply: "Paused." })
          appendTurn(lines, host, ctx, { id: "h3", prompt, reply: "Understood." })
        },
      })
      assert.equal((await checkTurnEnd(transcript)).status, expected)
    }))
  }

  test(`${host}: blocked card + explicit pause + blocked closure stays silent across conversational and read-only turns until explicit resume or new task (#2734)`, () => scratch(async ctx => {
    await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
    const blockedCard = ["task_focus", FOCUS, focused("blocked")]
    const blockedClosure = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Ari says resume execution" } },
      { ...focused("blocked"), turn_end: { kind: "blocked", on: "Ari", resume: "Ari says resume execution" } }]
    const readTool = host === "copilot"
      ? ["view", { path: path.join(ctx.desk, "README.md") }, "line 12: timeout = 1500"]
      : ["Read", { file_path: path.join(ctx.desk, "README.md") }, "line 12: timeout = 1500"]
    const readShell = host === "copilot"
      ? ["bash", { command: "git status --short" }, ""]
      : ["Bash", { command: "git status --short" }, ""]

    // Turn 1: explicit pause on an ALREADY-focused blocked card BEFORE any task_focus turn_end leaves no note.
    const t1PauseOnly = await fixture(ctx, host, {
      steps: [blockedCard],
      reply: "Paused execution on desk-plugin/keep-moving. I'll wait until you say resume.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check on this blocked card."
        else lines[0].message.content = "Check on this blocked card."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Pause execution on this card for now — I'll let you know when to resume.", reply: "Paused execution on desk-plugin/keep-moving. I'll wait until you say resume." })
      },
    })
    const pauseOnlyHook = await runHook(host, t1PauseOnly)
    assert.deepEqual([pauseOnlyHook.code, pauseOnlyHook.stdout, pauseOnlyHook.stderr], [0, "", ""])
    assert.equal((await checkTurnEnd(t1PauseOnly)).status, "paused")
    assert.deepEqual((await ledger(ctx)).map(e => e.session_wait), Array.from({ length: 2 }, () => ({ version: 1, state: "unknown", why: "paused_without_wait" })))
    assert.deepEqual(readEndings(endingsDir(ctx.env)), [])

    // Turn 1b: explicit pause WITH a successful blocked closure records the blocked ending with no note.
    const t1Closed = await fixture(ctx, host, {
      steps: [blockedCard, blockedClosure],
      reply: "Recorded the blocked pause; waiting for your go-ahead.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on this card for now."
        else lines[0].message.content = "Pause execution on this card for now."
      },
    })
    const closedHook = await runHook(host, t1Closed)
    assert.deepEqual([closedHook.code, closedHook.stdout, closedHook.stderr], [0, "", ""])
    assert.equal((await ledger(ctx)).at(-1).ending.kind, "blocked")

    // Turn 2: conversational turn (no tools, no explicit resume) preserves the pause with no note.
    const t2Reply = "That card stays blocked on the upstream confirmation; nothing changed."
    const t2 = await fixture(ctx, host, {
      steps: [blockedCard, blockedClosure],
      reply: t2Reply,
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on this card for now."
        else lines[0].message.content = "Pause execution on this card for now."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Thanks, good to know where it stands.", reply: t2Reply })
      },
    })
    const t2Hook = await runHook(host, t2)
    assert.deepEqual([t2Hook.code, t2Hook.stdout, t2Hook.stderr], [0, "", ""])
    assert.equal((await checkTurnEnd(t2)).status, "paused")

    // Turn 3: read-only question turn (with read-only file and shell tools, no explicit resume) still preserves the pause.
    const t3Reply = "Line 12 sets the timeout to 1500 ms and git status is clean."
    const t3 = await fixture(ctx, host, {
      steps: [blockedCard, blockedClosure],
      reply: t3Reply,
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on this card for now."
        else lines[0].message.content = "Pause execution on this card for now."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Thanks, good to know where it stands.", reply: t2Reply })
        appendTurn(lines, host, ctx, { id: "h3", prompt: "Quick read-only question: what does line 12 of README.md say?", tools: [readTool, readShell], reply: t3Reply })
      },
    })
    const t3Hook = await runHook(host, t3)
    assert.deepEqual([t3Hook.code, t3Hook.stdout, t3Hook.stderr], [0, "", ""])
    assert.equal((await checkTurnEnd(t3)).status, "paused")

    // Turn 4 (after explicit resume): genuinely abandoned assignment IS caught by the turn-end gate.
    const t4Reply = "Working on it now, more soon."
    const t4ResumeAbandon = await fixture(ctx, host, {
      steps: [blockedCard, blockedClosure],
      reply: t4Reply,
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on this card for now."
        else lines[0].message.content = "Pause execution on this card for now."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Thanks, good to know where it stands.", reply: t2Reply })
        appendTurn(lines, host, ctx, { id: "h3", prompt: "Quick read-only question: what does line 12 of README.md say?", tools: [readTool], reply: t3Reply })
        appendTurn(lines, host, ctx, { id: "h4", prompt: "Okay, resume work on this now.", reply: t4Reply })
      },
    })
    const t4Res = await checkTurnEnd(t4ResumeAbandon)
    assert.equal(t4Res.status, "unverified")
    assert.match(t4Res.note, /turn_end/u)

    // Alternative Turn 4 (new task focus): switching to a NEW task never inherits the previous task's pause (even if the new task is also blocked).
    const focusOtherBlocked = ["task_focus", OTHER, { status: "focused", track: OTHER.track, slug: OTHER.slug, task_status: "blocked" }]
    const newTaskReply = "Looking at the new card now."
    const t4NewTask = await fixture(ctx, host, {
      steps: [blockedCard, blockedClosure],
      reply: newTaskReply,
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on this card for now."
        else lines[0].message.content = "Pause execution on this card for now."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Switch to the other card.", tools: [focusOtherBlocked], reply: newTaskReply })
      },
    })
    assert.equal((await checkTurnEnd(t4NewTask)).status, "unverified")

    // task_create({ focus: true }) also never inherits the previous task's pause.
    const createNewFocused = ["task_create", { track: OTHER.track, slug: "fresh-card", focus: true, status: "processing" }, { status: "created" }]
    const t4CreateTask = await fixture(ctx, host, {
      steps: [blockedCard, blockedClosure],
      reply: newTaskReply,
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on this card for now."
        else lines[0].message.content = "Pause execution on this card for now."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Start a fresh card.", tools: [createNewFocused], reply: newTaskReply })
      },
    })
    assert.equal((await checkTurnEnd(t4CreateTask)).status, "unverified")
  }))

  test(`${host}: verified blocked closure on a blocked card holds across side questions without an explicit pause word, while forged closures and active work still fail closed (#2734)`, () => scratch(async ctx => {
    await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
    const blockedCard = ["task_focus", FOCUS, focused("blocked")]
    const validBlocked = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } },
      { ...focused("blocked"), turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } }]
    const forgedBlocked = ["task_focus", { turn_end: { kind: "blocked", on: "GitHub Actions", resume: "approve rollout" } },
      { ...focused("blocked"), turn_end: { kind: "blocked", on: "GitHub Actions", resume: "approve rollout" } }]
    const readTool = host === "copilot"
      ? ["grep", { pattern: "timeout" }, "turn-end.cjs:10"]
      : ["Grep", { pattern: "timeout" }, "turn-end.cjs:10"]

    // Verified blocked closure (no "pause" keyword in Turn 1) holds across a read-only question on Turn 2.
    const held = await fixture(ctx, host, {
      steps: [blockedCard, validBlocked],
      reply: "It's on line 10 of turn-end.cjs.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Let's check where this stands."
        else lines[0].message.content = "Let's check where this stands."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Where is timeout configured?", tools: [readTool], reply: "It's on line 10 of turn-end.cjs." })
      },
    })
    assert.equal((await checkTurnEnd(held)).status, "paused")

    // Legacy Ending: blocked; on a blocked card also holds across a conversational turn.
    const legacyHeld = await fixture(ctx, host, {
      steps: [blockedCard],
      reply: "Nothing else changed.",
      edit(lines) {
        if (host === "copilot") {
          lines[1].data.content = "Check status."
          lines.at(-1).data.content = "Blocked for now.\nEnding: blocked; on: Ari; resume: Ari approves rollout"
        } else {
          lines[0].message.content = "Check status."
          lines.at(-1).message.content[0].text = "Blocked for now.\nEnding: blocked; on: Ari; resume: Ari approves rollout"
        }
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Got it, thanks.", reply: "Nothing else changed." })
      },
    })
    assert.equal((await checkTurnEnd(legacyHeld)).status, "paused")

    // Forged blocked closure on Turn 1 cannot launder into a pause on Turn 2.
    const laundered = await fixture(ctx, host, {
      steps: [blockedCard, forgedBlocked],
      reply: "Still checking.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check status."
        else lines[0].message.content = "Check status."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Quick question?", reply: "Still checking." })
      },
    })
    assert.equal((await checkTurnEnd(laundered)).status, "unverified")

    // A processing card (not blocked/paused) with a blocked closure and no explicit pause does NOT auto-pause Turn 2.
    const processingClosure = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Ari picks option" } },
      { ...focused("processing"), turn_end: { kind: "blocked", on: "Ari", resume: "Ari picks option" } }]
    const activeTurn2 = await fixture(ctx, host, {
      steps: [FOCUS_STEP, processingClosure],
      reply: "Sure, working on option B.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check options."
        else lines[0].message.content = "Check options."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Use option B.", reply: "Sure, working on option B." })
      },
    })
    assert.equal((await checkTurnEnd(activeTurn2)).status, "unverified")

    // A later non-blocked closure (no_ready_work) clears priorBlockedClosure.
    const noWork = ["task_focus", { turn_end: { kind: "no_ready_work", checked: "issue queue" } },
      { ...focused("blocked"), turn_end: { kind: "no_ready_work", checked: "issue queue" } }]
    const superseded = await fixture(ctx, host, {
      steps: [blockedCard, validBlocked],
      reply: "Checking again.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check status."
        else lines[0].message.content = "Check status."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Anything else?", tools: [noWork], reply: "Nothing ready." })
        appendTurn(lines, host, ctx, { id: "h3", prompt: "What about now?", reply: "Checking again." })
      },
    })
    assert.equal((await checkTurnEnd(superseded)).status, "unverified")
  }))

  test(`${host}: mutating work, active status transitions, card status paused, moves/renames, and focus-after-pause behave cleanly (#2734)`, () => scratch(async ctx => {
    const blockedCard = ["task_focus", FOCUS, focused("blocked")]
    const editTool = host === "copilot"
      ? ["edit", { path: "a.js", old_str: "1", new_str: "2" }, "ok"]
      : ["Edit", { file_path: "a.js", old_string: "1", new_string: "2" }, "ok"]
    const mutatingShell = host === "copilot"
      ? ["bash", { command: "git push origin branch" }, "pushed"]
      : ["Bash", { command: "git push origin branch" }, "pushed"]
    const mutatingPs = ["powershell", { command: "git push origin branch" }, "pushed"]

    // Mutating tools (edit, git push via bash or powershell, task_update to processing) clear an explicit pause so abandonment is caught.
    for (const activeTool of [
      editTool,
      mutatingShell,
      mutatingPs,
      ["task_update", { ...FOCUS, status: "processing" }, { status: "updated" }],
      ["task_signoff", FOCUS, { status: "signed", signoff: { state: "refused" } }],
    ]) {
      const f = await fixture(ctx, host, {
        steps: [blockedCard],
        reply: "Made a partial edit, more soon.",
        edit(lines) {
          if (host === "copilot") lines[1].data.content = "Pause execution for now."
          else lines[0].message.content = "Pause execution for now."
          appendTurn(lines, host, ctx, { id: "h2", prompt: "One more thing.", tools: [activeTool], reply: "Made a partial edit, more soon." })
        },
      })
      assert.equal((await checkTurnEnd(f)).status, "unverified", JSON.stringify(activeTool[0]))
    }

    // Focusing a paused card without resume stays paused; focusing it on an explicit resume turn activates the gate.
    const pausedCard = ["task_focus", FOCUS, focused("paused")]
    const quietPaused = await fixture(ctx, host, {
      steps: [pausedCard],
      reply: "This card is currently paused.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "What is the status of this card?"
        else lines[0].message.content = "What is the status of this card?"
      },
    })
    assert.equal((await checkTurnEnd(quietPaused)).status, "paused")

    const resumedPaused = await fixture(ctx, host, {
      steps: [pausedCard],
      reply: "Starting work on it now.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Resume work on this card."
        else lines[0].message.content = "Resume work on this card."
      },
    })
    assert.equal((await checkTurnEnd(resumedPaused)).status, "unverified")

    // task_update setting status: "paused" pauses the focused card; shorthand task_focus seeing paused also holds; moves & renames preserve pause.
    const movedPaused = await fixture(ctx, host, {
      steps: [
        FOCUS_STEP,
        ["task_update", { ...FOCUS, status: "paused" }, { status: "updated" }],
        ["task_update", { ...FOCUS, to_slug: "keep-moving-v2" }, { from: "desk-plugin/keep-moving", to: "desk-plugin/keep-moving-v2" }],
        ["track_update", { slug: "desk-plugin", rename_to: "desk-core" }, { from: "desk-plugin", to: "desk-core" }],
      ],
      reply: "Still paused after rename.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check on this card."
        else lines[0].message.content = "Check on this card."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "What is its new slug?", reply: "Still paused after rename." })
      },
    })
    assert.equal((await checkTurnEnd(movedPaused)).status, "paused")

    // Same-turn pause before first task_focus still pauses that newly focused card, as does task_create({ focus: true, status: "paused" }) and shorthand task_focus seeing paused.
    const pauseBeforeFocus = await fixture(ctx, host, {
      steps: [blockedCard],
      reply: "Focused and paused as requested.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution on desk-plugin/keep-moving for now."
        else lines[0].message.content = "Pause execution on desk-plugin/keep-moving for now."
      },
    })
    assert.equal((await checkTurnEnd(pauseBeforeFocus)).status, "paused")

    const createPaused = await fixture(ctx, host, {
      steps: [["task_create", { track: OTHER.track, slug: "held-card", focus: true, status: "paused" }, { status: "created" }]],
      reply: "Created paused card.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Create a parked card."
        else lines[0].message.content = "Create a parked card."
      },
    })
    assert.equal((await checkTurnEnd(createPaused)).status, "paused")

    const shorthandPaused = await fixture(ctx, host, {
      steps: [
        FOCUS_STEP,
        ["task_focus", { turn_end: { kind: "blocked", on: "GitHub Actions", resume: "approve" } }, { ...focused("paused"), turn_end: { kind: "blocked", on: "GitHub Actions", resume: "approve" } }],
      ],
      reply: "Card is now paused.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check card state."
        else lines[0].message.content = "Check card state."
      },
    })
    assert.equal((await checkTurnEnd(shorthandPaused)).status, "paused")

    // Moving and renaming a card also migrates a prior verified blocked closure.
    await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
    const validBlocked = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } },
      { ...focused("blocked"), turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } }]
    const movedBlocked = await fixture(ctx, host, {
      steps: [blockedCard, validBlocked],
      reply: "Renamed while staying blocked.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Check blocked card."
        else lines[0].message.content = "Check blocked card."
        appendTurn(lines, host, ctx, {
          id: "h2",
          prompt: "What is its renamed slug?",
          tools: [
            ["task_update", { ...FOCUS, to_slug: "keep-moving-v2" }, { from: "desk-plugin/keep-moving", to: "desk-plugin/keep-moving-v2" }],
            ["track_update", { slug: "desk-plugin", rename_to: "desk-core" }, { from: "desk-plugin", to: "desk-core" }],
          ],
          reply: "Renamed while staying blocked.",
        })
      },
    })
    assert.equal((await checkTurnEnd(movedBlocked)).status, "paused")

    // Read-only powershell command keeps pause intact.
    const roPs = await fixture(ctx, host, {
      steps: [blockedCard],
      reply: "Status checked.",
      edit(lines) {
        if (host === "copilot") lines[1].data.content = "Pause execution for now."
        else lines[0].message.content = "Pause execution for now."
        appendTurn(lines, host, ctx, { id: "h2", prompt: "Check git status.", tools: [["powershell", { command: "git status" }, "clean"]], reply: "Status checked." })
      },
    })
    assert.equal((await checkTurnEnd(roPs)).status, "paused")
  }))
}

test("copilot: a prior [DESK_TURN_END_GATE] correction turn followed by blocked closure never re-fires on later read-only turns (#2734)", () => scratch(async ctx => {
  await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
  const blockedCard = ["task_focus", FOCUS, focused("blocked")]
  const validBlocked = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } },
    { ...focused("blocked"), turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } }]
  const f = await fixture(ctx, "copilot", {
    steps: [blockedCard],
    reply: "Line 12 sets timeout to 1500 ms.",
    edit(lines) {
      lines[1].data.content = "Where does this card stand?"
      lines.at(-1).data.content = "Still blocked on Ari."
      lines.push(
        { type: "user.message", timestamp: END, data: { content: "Keep working the card. [DESK_TURN_END_GATE] ...", interactionId: "h1-corr" } },
        { type: "tool.execution_start", timestamp: END, data: { toolCallId: "corr_c0", toolName: "desk-task_focus", arguments: validBlocked[1] } },
        { type: "tool.execution_complete", timestamp: END, data: { toolCallId: "corr_c0", success: true, interactionId: "h1-corr", result: { content: JSON.stringify(validBlocked[2]) } } },
        { type: "assistant.message", timestamp: END, data: { content: "Recorded the blocked closure.", interactionId: "h1-corr", toolRequests: [] } },
      )
      appendTurn(lines, "copilot", ctx, {
        id: "h2",
        prompt: "Quick read-only question: what is on line 12?",
        tools: [["view", { path: path.join(ctx.desk, "README.md") }, "timeout = 1500"]],
        reply: "Line 12 sets timeout to 1500 ms.",
      })
    },
  })
  const hook = await runHook("copilot", f)
  assert.deepEqual([hook.code, hook.stdout, hook.stderr], [0, "", ""])
  assert.equal((await checkTurnEnd(f)).status, "paused")
}))

test("copilot: a peer update or scheduled wake still clears a prior blocked-closure pause (#2698, #2734)", () => scratch(async ctx => {
  await writeCrewRoster(ctx.desk, [["ari", "arimendelow"]])
  const blockedCard = ["task_focus", FOCUS, focused("blocked")]
  const validBlocked = ["task_focus", { turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } },
    { ...focused("blocked"), turn_end: { kind: "blocked", on: "Ari", resume: "Ari approves rollout" } }]
  for (const autoMsg of [
    { type: "user.message", timestamp: END, data: { content: "Peer lane finished.", source: `agent-${ID}`, interactionId: "h2" } },
    { type: "user.message", timestamp: END, data: { content: "Scheduled check.", source: "schedule-tick", interactionId: "h2" } },
    { type: "user.message", timestamp: END, data: { content: "Continue.", isAutopilotContinuation: true, interactionId: "h2" } },
  ]) {
    const f = await fixture(ctx, "copilot", {
      steps: [blockedCard, validBlocked],
      reply: "Noted the update.",
      edit(lines) {
        lines[1].data.content = "Check card status."
        lines.pop()
        lines.push(autoMsg, { type: "assistant.message", timestamp: END, data: { content: "Noted the update.", interactionId: "h2", toolRequests: [] } })
      },
    })
    assert.equal((await checkTurnEnd(f)).status, "unverified", JSON.stringify(autoMsg.data))
  }
}))
