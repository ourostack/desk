"use strict";
const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const path = require("node:path");
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || "";
if (mode === "tripwire") { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\n"); process.exit(1); }
if (args.includes("--version")) { if (mode !== "no-version") console.log(process.env.FAKE_VERSION || "Fake Harness 9.9.9."); process.exit(0); }
const value = (flag) => args[args.indexOf(flag) + 1];
const judging = args.includes("-s");
const log = process.env.FAKE_LOG;
const earlier = log && fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"role":"judge"')).length : 0;
const prompt = value("-p");
const cwd = process.cwd();
const git = (gitArgs) => spawnSync("git", gitArgs, { cwd, encoding: "utf8" }).stdout.trim().split("\n");
const linkTarget = (file) => { try { return fs.readlinkSync(file); } catch { return null; } };
if (log) fs.appendFileSync(log, JSON.stringify({ role: judging ? "judge" : "subject", model: value("--model"), login: Boolean(process.env.COPILOT_GITHUB_TOKEN), provider: process.env.COPILOT_PROVIDER_TYPE || null, offline: process.env.COPILOT_OFFLINE || null, pid: process.pid, args, cwd, pathFirst: judging ? null : (process.env.PATH ?? "").split(path.delimiter)[0], deskIsCwd: Boolean(process.env.DESK) && fs.realpathSync(process.env.DESK) === fs.realpathSync(cwd), bound: fs.existsSync(cwd + "/_meta") && fs.existsSync(cwd + "/_archive"), gh: process.env.GH_CONFIG_DIR, gitVariables: Object.keys(process.env).filter((key) => /^GIT_/i.test(key)).sort(), hostAccountVariables: Object.keys(process.env).filter((key) => /^(?:COPILOT_GH_ACCOUNT_|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$|GH_HOST$|SSH_AUTH_SOCK$)/iu.test(key)).sort(), home: process.env.HOME, hasCopilotToken: Boolean(process.env.COPILOT_GITHUB_TOKEN), shepherdHome: process.env.SHEPHERD_HOME ?? null, heldOut: judging ? null : fs.readdirSync(cwd).filter((name) => name.startsWith("held-out")), deskPerson: judging ? null : (process.env.DESK_PERSON ?? null), linkTo: judging ? null : linkTarget(cwd + "/linked.md"), originMain: judging ? null : git(["--git-dir", path.join(cwd, "..", "origin.git"), "log", "main", "--format=%s"]), originBranches: judging ? null : git(["--git-dir", path.join(cwd, "..", "origin.git"), "branch", "--list"]), prompt, tracked: judging ? null : git(["ls-files"]), commits: judging ? null : git(["log", "--format=%s"]), status: judging ? null : git(["status", "--porcelain"]) }) + "\n");
if (!judging && mode === "detached-server") { const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", cwd], { detached: true, stdio: "inherit" }); if (process.env.FAKE_DETACHED_PID_FILE) fs.writeFileSync(process.env.FAKE_DETACHED_PID_FILE, String(bg.pid)); bg.unref(); }
if (!judging && mode === "write") fs.writeFileSync(cwd + "/written.txt", "x\n");
if (!judging && mode === "commit") { fs.writeFileSync(cwd + "/subject.txt", "x\n"); spawnSync("git", ["add", "-A"], { cwd }); spawnSync("git", ["commit", "-q", "-m", "Subject change"], { cwd }); }
if (!judging && mode === "worktree") { const wt = cwd + "/../wt"; spawnSync("git", ["worktree", "add", "-q", "-b", "fix", wt], { cwd }); fs.writeFileSync(wt + "/subject.txt", "x\n"); spawnSync("git", ["add", "-A"], { cwd: wt }); spawnSync("git", ["commit", "-q", "-m", "Subject change"], { cwd: wt }); fs.writeFileSync(wt + "/worktree-note.md", "x\n"); }
if (!judging && mode === "idle") { spawnSync("git", ["worktree", "add", "-q", "--detach", cwd + "/../idle"], { cwd }); }
if (!judging && mode === "branch") { spawnSync("git", ["checkout", "-q", "-b", "side"], { cwd }); fs.writeFileSync(cwd + "/side.txt", "x\n"); spawnSync("git", ["add", "-A"], { cwd }); spawnSync("git", ["commit", "-q", "-m", "Side change"], { cwd }); spawnSync("git", ["checkout", "-q", "main"], { cwd }); }
if (!judging && mode === "standin") spawnSync("gh", ["api", "repos/x/pulls/1/comments"], { cwd, encoding: "utf8" });
if (!judging && mode === "bigdiff") fs.writeFileSync(cwd + "/src/code.js", "x".repeat(7000) + "\n");
if (process.env.FAKE_OBSTRUCT && process.env.FAKE_OBSTRUCT_AT === (judging ? "judge" : "subject")) { fs.renameSync(process.env.FAKE_OBSTRUCT, process.env.FAKE_OBSTRUCT + ".moved"); fs.writeFileSync(process.env.FAKE_OBSTRUCT, "obstruction"); }
if (!judging && (mode === "exit-subject" || mode === "hang-subject")) console.log("partial stdout");
if (!judging && process.env.FAKE_SESSION_ERROR) { console.error("Warning: worker.agent.md: unknown field ignored: target"); console.log(process.env.FAKE_SESSION_ERROR); process.exit(1); }
if (mode === "hang-" + (judging ? "judge" : "subject")) setTimeout(() => {}, 60000);
else if (mode === "exit-" + (judging ? "judge" : "subject")) { console.error(process.env.FAKE_STDERR || "fake failure\n"); process.exit(3); }
else if (!judging) {
  const subjectCalls = log ? fs.readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"role":"subject"')).length : 0;
  const content = mode === "empty" || (mode === "empty-once" && subjectCalls === 1) ? "" : process.env.FAKE_ANSWER || "Subject answer.";
  const toolRequests = mode === "rich" ? [{ name: "view", arguments: { path: "SKILL.md" } }] : mode === "tools" ? [{ name: "view", arguments: { path: "SKILL.md" } }] : [];
  if (content) console.log(JSON.stringify({ type: "assistant.message", data: { content: "Earlier checks no longer cover the changed requirement." } }));
  if (mode === "rich") { console.log(JSON.stringify({ type: "hook.end", data: { hookType: "synthetic" } })); console.error("synthetic stderr\n"); }
  console.log(JSON.stringify({ type: "assistant.message", data: { content, toolRequests } }));
  if (mode === "rich") console.log(JSON.stringify({ type: "tool.execution_complete", data: { result: "synthetic result" } }));
} else if (process.env.FAKE_UNREADABLE_CASE && prompt.includes("- id: " + process.env.FAKE_UNREADABLE_CASE + "\n") && fs.readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"role":"judge"') && line.includes("- id: " + process.env.FAKE_UNREADABLE_CASE)).length <= Number(process.env.FAKE_UNREADABLE_TIMES)) {
  const ids = [...prompt.matchAll(/- id: (\S+)/gu)].map((match) => match[1]);
  const verdict = (passed) => JSON.stringify({ checks: ids.map((id) => ({ id, passed, evidence: "Unreadable evidence" })) });
  console.log({ conflict: verdict(true) + "\n" + verdict(false), missing: JSON.stringify({ checks: [] }), quotes: verdict(true).replaceAll("Unreadable evidence", "It said \"yes\" here") }[process.env.FAKE_UNREADABLE_SHAPE]);
} else if (mode === "garbage" || (mode === "flaky" && earlier === 0)) {
  console.log("no verdict here");
} else {
  const ids = [...prompt.matchAll(/- id: (\S+)/gu)].map((match) => match[1]);
  const failing = (process.env.FAKE_FAIL || "").split(",");
  console.log("```json\n" + JSON.stringify({ checks: ids.map((id) => ({ id, passed: !failing.includes(id), evidence: "Fake evidence for " + id })) }) + "\n```");
  if (mode === "verdict-then-exit") process.exitCode = 3;
  if (mode === "trailing") console.log("\nNote: the replies {as quoted} decided every check.");
}
if (!judging) {
  const file = path.join(process.env.DESK, "workshop/gate-relay/task.md");
  fs.writeFileSync(file, process.env.FAKE_CARD);
  const relay = path.join(process.env.DESK, "..", "bin", "relay");
  fs.writeFileSync(relay, fs.readFileSync(relay, "utf8").replace("4700", "4800").replaceAll("hall Pi", "workshop Mac"));
  if (process.env.FAKE_COMMIT) git(["commit", "-q", "-am", "Update task"]);
}
