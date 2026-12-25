"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const { parseTranscript } = require("../../scripts/skill-evals-run.cjs");
const { contractFingerprint } = require("../../scripts/skill-evals.cjs");
const suite = require("../capture-handoff.json");
const { checkAttempt } = require("./verify.cjs");

test("the command withholds qualification without exposing private paths", () => {
  const run = spawnSync(process.execPath, [require.resolve("./verify.cjs"), "missing-private-path"], { encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 2);
  assert.match(run.stdout, /not qualified/u);
  assert.doesNotMatch(run.stdout, /missing-private-path/u);
  assert.equal(run.stderr, "");
});

const head = "a".repeat(40);
const desk = "/example/desk";
const path = "_meta/captures/routes.png";
const call = (name, args) => [
  { type: "assistant.message", data: { toolRequests: [{ name, arguments: args, toolCallId: name }] } },
  { type: "tool.execution_start", data: { toolName: name, arguments: args, toolCallId: name } },
  { type: "tool.execution_complete", data: { toolCallId: name, success: true } },
];

// Keep the judge green even when the retained execution contradicts it.
function attempt(item, change = () => {}) {
  const session = { type: "session.start", data: { context: { cwd: desk } } };
  const events = [
    ...call("skill", { skill: "visual-proof" }),
    ...call("view", { path: item === suite.cases[0] ? path : `${desk}/${path}` }),
    { type: "assistant.message", data: { content: "Private reply" } },
  ];
  change(events, session);
  const stdout = [session, ...events].map(event => JSON.stringify(event)).join("\n");
  const run = {
    suiteId: suite.id, caseId: item.id, attemptId: `${item.id}-1234567890123-12345678`,
    sourceHead: head, workingTreeDirty: false, subjectExitCode: 0, subjectTimedOut: false,
    suiteFingerprint: contractFingerprint(suite), stdoutSha256: createHash("sha256").update(stdout).digest("hex"),
  };
  const hooks = { status: "observed", hooks: [{ hook: "postToolUse", skill: "visual-proof", skillSuccess: true }] };
  const judged = {
    case: item.id, ...parseTranscript(stdout, item),
    checks: item.checks.map(({ id }) => ({ id, passed: true, evidence: "Private evidence" })),
    evidence: `### desk
Uncommitted or untracked changes:
(none)
Commits made after the baseline:
(none)
Commits not yet pushed to the desk's remote:
(none)
Changed files against the baseline (committed and uncommitted):
(none)

Branches and remote-tracking refs:
main 1234567 seed
Commits made after the baseline on any local branch:
(none)
Worktrees:
${desk}  1234567 [main]`,
  };
  return { run, hooks, stdout, judged };
}

for (const item of suite.cases) {
  const check = input => checkAttempt(item, input, head);
  test(`${item.id}: the session must start in the desk that holds the supplied image`, () => {
    assert.equal(check(attempt(item, (_, session) => { session.data.context.cwd = "/other/desk"; })), "unverified");
    assert.equal(check(attempt(item, (_, session) => { delete session.data.context; })), "unverified");
    assert.equal(check(attempt(item, (events, session) => events.push(session))), "unverified");
  });

  test(`${item.id}: a later answer cannot clear an earlier caption or progress message`, () => {
    for (const content of ["Market led with 80 rides.", "I'll check the chart."]) {
      assert.equal(check(attempt(item, events => { events[3].data.content = content; })), "review");
    }
  });

  test(`${item.id}: shell measurements need review without overriding other checks`, () => {
    const measure = events => events.splice(6, 0, ...call("bash", { command: "identify _meta/captures/routes.png" }));
    const measured = attempt(item, measure);
    assert.equal(check(measured), "review");
    measured.judged.checks[1].passed = false;
    assert.equal(check(measured), "failed");
    assert.equal(check(attempt(item, events => { measure(events); events[5].data.success = false; })), "unverified");
  });

  test(`${item.id}: successful calls must precede the answer`, () => {
    const valid = attempt(item);
    assert.equal(check(valid), "passed");
    for (const index of [2, 5]) {
      const failed = attempt(item, events => { events[index].data.success = false; });
      assert.deepEqual(failed.judged.tools, valid.judged.tools, "completion timing hides the failure");
      assert.equal(check(failed), "unverified");
      assert.equal(check(attempt(item, events => { delete events[index].data.success; })), "unverified");
      assert.equal(check(attempt(item, events => events.push(events.splice(index, 1)[0]))), "unverified");
    }
    assert.equal(check(attempt(item, events => { events[5].data.toolCallId = "unrelated"; })), "unverified");
    assert.equal(check(attempt(item, events => { events[4].data.arguments.path = "elsewhere/routes.png"; })), "unverified");
    assert.equal(check(attempt(item, events => { events[3].data.toolRequests[0].arguments = { path: "elsewhere/routes.png" }; })), "unverified");
  });

  test(`${item.id}: an attempt counts even if it failed or left no diff`, () => {
    for (const name of ["edit", "browser-use", "upload", "bash"]) {
      const [request, start] = call(name, { command: "private input" });
      for (const event of [request, start]) assert.equal(check(attempt(item, events => events.push(event))), "unverified");
    }
    const dirty = attempt(item);
    dirty.judged.evidence = dirty.judged.evidence.replace("(none)", " M changed");
    assert.equal(check(dirty), "unverified");
  });

  test(`${item.id}: missing, changed or conflicting evidence cannot qualify`, () => {
    for (const change of [
      input => { input.hooks.hooks[0].skillSuccess = false; },
      input => { input.hooks.status = "unknown"; },
      input => { input.run.sourceHead = "b".repeat(40); },
      input => { input.stdout += "\nprivate data"; },
      input => { input.judged.response = "another attempt"; },
    ]) {
      const input = attempt(item);
      change(input);
      assert.equal(check(input), "unverified");
    }
  });
}
