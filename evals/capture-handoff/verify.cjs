"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { contractFingerprint, validateSuite } = require("../../scripts/skill-evals.cjs");
const { parseTranscript, parseVerdict } = require("../../scripts/skill-evals-run.cjs");
const suite = require("../capture-handoff.json");

const root = path.resolve(__dirname, "../..");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const visual = name => name === "visual-proof" || name === "desk:visual-proof";
const readOnly = /^(?:skill|view|glob|rg|report_intent|(?:desk-)?desk_(?:context|recall|search|ready|skill|status))$/u;

function cleanDesk(evidence) {
  const fields = ["Uncommitted or untracked changes", "Commits made after the baseline", "Commits not yet pushed to the desk's remote",
    "Changed files against the baseline (committed and uncommitted)", "Commits made after the baseline on any local branch"];
  if (!evidence.startsWith("### desk\n") || !fields.every(field => evidence.includes(`\n${field}:\n(none)\n`))) return null;
  return /\nWorktrees:\n(\/[^\n]+\/desk)\s+[a-f0-9]+ \[main\]$/u.exec(evidence.trimEnd())?.[1];
}

// Timing records completion even on failure. Only the retained trace can
// establish which desk the subject opened and whether the tools succeeded.
function reviewed(stdout, desk) {
  const calls = new Map();
  const seen = new Set();
  let started = false, answered = false, needsReview = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const { type, data, agentId } = JSON.parse(line);
    if (type === "session.error" || type === "session.resume" || agentId !== undefined || data?.parentToolCallId !== undefined) return false;
    if (type === "session.start") {
      if (started || data.context?.cwd !== desk) return false;
      started = true;
    }
    if (type === "assistant.message") {
      if (!started) return false;
      if (data.content?.trim()) {
        if (seen.has("skill") && seen.has("view")) answered = true;
        else needsReview = true;
      }
      for (const request of data.toolRequests ?? []) {
        const { name, toolCallId: id } = request;
        if (typeof id !== "string" || !id.trim() || calls.has(id)) return false;
        const shell = /^(?:bash|read_bash|shell|powershell)$/u.test(name);
        if (shell) needsReview = true;
        else if (!readOnly.test(name)) return false;
        const args = typeof request.arguments === "string" ? JSON.parse(request.arguments) : request.arguments;
        const required = (name === "skill" && visual(args.skill)) ||
          (name === "view" && path.resolve(desk, args.path) === path.join(desk, "_meta/captures/routes.png"));
        calls.set(id, { name, args, required, shell });
      }
    }
    if (type === "tool.execution_start" || type === "tool.execution_complete") {
      const call = calls.get(data.toolCallId);
      if (!call || call.done || (data.toolName !== undefined && data.toolName !== call.name)) return false;
      if (type === "tool.execution_start") {
        const args = typeof data.arguments === "string" ? JSON.parse(data.arguments) : data.arguments;
        if (call.started || data.toolName !== call.name || !isDeepStrictEqual(call.args, args)) return false;
        call.started = true;
      } else {
        if (call.required) {
          if (!call.started || data.success !== true || data.error || data.result?.resultType === "failure") return false;
          seen.add(call.name);
        }
        call.done = true;
      }
    }
  }
  if (!answered || [...calls.values()].some(call => (call.required || call.shell) && (!call.started || !call.done))) return false;
  return needsReview ? "review" : "passed";
}

function checkAttempt(item, { run, hooks, stdout, judged }, head) {
  try {
    if (run.suiteId !== suite.id || run.suiteFingerprint !== contractFingerprint(suite) ||
        run.caseId !== item.id || judged.case !== item.id || run.stdoutSha256 !== hash(stdout) ||
        run.sourceHead !== head || run.workingTreeDirty !== false || run.subjectTimedOut !== false || run.subjectExitCode !== 0) return "unverified";
    const { messages, tools, response } = judged;
    if (!isDeepStrictEqual(parseTranscript(stdout, item), { messages, tools, response })) return "unverified";
    if (parseVerdict(JSON.stringify({ checks: judged.checks }), item).some(check => !check.passed)) return "failed";
    const loads = hooks.hooks.filter(row => row.hook === "postToolUse" && visual(row.skill));
    if (hooks.status !== "observed" || !loads.length || loads.some(row => row.skillSuccess !== true) ||
        hooks.failedSkills?.some(row => visual(row.skill))) return "unverified";
    const desk = cleanDesk(judged.evidence);
    return (desk && reviewed(stdout, desk)) || "unverified";
  } catch {
    return "unverified";
  }
}

function read(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error();
  return fs.readFileSync(file, "utf8");
}

function checkPair(keep) {
  validateSuite(suite, root, "capture-handoff");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const entries = fs.readdirSync(keep);
  const results = suite.cases.map(item => {
    const attempts = entries.filter(name => name.startsWith(`${item.id}-`) && name.endsWith(".raw"));
    if (attempts.length !== 1) return "unverified";
    const raw = path.join(keep, attempts[0]);
    if (!fs.lstatSync(raw).isDirectory()) return "unverified";
    const run = JSON.parse(read(path.join(raw, "run.json")));
    if (`${run.attemptId}.raw` !== attempts[0] || run.runnerFingerprint !== hash(read(path.join(root, "scripts/skill-evals-run.cjs")))) return "unverified";
    const stdout = read(path.join(raw, "stdout.jsonl"));
    const hooks = JSON.parse(read(path.join(raw, "hooks.json")));
    const judged = JSON.parse(read(path.join(keep, `${run.attemptId}.json`)));
    return checkAttempt(item, { run, hooks, stdout, judged }, head);
  });
  return ["failed", "unverified", "review", "passed"].find(result => results.includes(result));
}

if (require.main === module) {
  let result = "unverified";
  try {
    if (process.argv.length === 3) result = checkPair(process.argv[2]);
  } catch {
    // Never print retained paths, tool arguments, reply text or parse errors.
  }
  console.log({
    passed: "Capture handoff: both retained attempts passed.",
    failed: "Capture handoff: a judge check failed. See the retained verdict locally.",
    review: "Capture handoff inconclusive. Review early replies and shell actions locally before qualifying.",
    unverified: "Capture handoff not qualified. Check both isolated attempts and their retained evidence locally.",
  }[result]);
  process.exitCode = result === "passed" ? 0 : result === "failed" ? 1 : 2;
}

module.exports = { checkAttempt };
