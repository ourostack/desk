#!/usr/bin/env node
"use strict";

// Covers what the runner needs to reproduce an exact-prompt trial beside a project outside the desk (ourostack/desk#3376):
// verbatim prompts, per-role reasoning effort, a world that lays files under the subject's home, a world that commits and syncs a
// card removal, and private input that validates against a root outside the repository. All input here is made up for the test.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { parseOptions, prepareSubject, subjectArguments, judgeArguments, seedWorld, seedHome } = require("./skill-evals-run.cjs");
const { sourceFingerprint, validateSuite } = require("./skill-evals.cjs");

const repoRoot = path.resolve(__dirname, "..");
const temps = [];
const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };
const git = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${r.stderr}`); return r.stdout; };
const options = (over = {}) => parseOptions([...Object.entries(over).flatMap(([k, v]) => [k, String(v)]), "fixture"], { fail: (m) => { throw new Error(m); }, validateReasoningEffort: () => {} });

function verbatimPromptAndSubjectEffort() {
  const opts = options({ "--subject-reasoning-effort": "high", "--judge-reasoning-effort": "medium" });
  const verbatim = subjectArguments({ prompt: "EXACT PROMPT", verbatimPrompt: true }, opts, [], 23012);
  assert.equal(verbatim[0], "-p");
  assert.equal(verbatim[1], "EXACT PROMPT", "a verbatim case sends the prompt alone, with no scenario note");
  assert.equal(verbatim[verbatim.indexOf("--reasoning-effort") + 1], "high", "the subject runs at the subject effort");
  const scenario = subjectArguments({ prompt: "P" }, opts, []);
  assert.ok(scenario[1].endsWith("\n\nP") && scenario[1] !== "P", "a normal case still gets the scenario note before the prompt");
  console.log("3376 verbatim-prompt + subject-effort: ok");
}

function judgeEffortIsIndependent() {
  const opts = options({ "--subject-reasoning-effort": "high", "--judge-reasoning-effort": "medium" });
  const judge = judgeArguments(opts, "ASK");
  assert.equal(judge[judge.indexOf("--reasoning-effort") + 1], "medium", "the judge runs at the judge effort, not the subject's");
  const one = options({ "--reasoning-effort": "high" });
  assert.equal(one.subjectReasoningEffort, "high");
  assert.equal(one.judgeReasoningEffort, "high", "one --reasoning-effort still covers both roles");
  assert.ok(judge.includes("--available-tools="), "the judge is offered no tools, so no judgement pays to send their descriptions");
  console.log("3376 independent judge effort: ok");
}

function inputRootResolves() {
  const opts = options({ "--input-root": "." });
  assert.equal(opts.inputRoot, path.resolve("."), "--input-root is resolved to an absolute path");
  assert.equal(options().inputRoot, null, "without --input-root it stays null (the repo is the input root)");
  console.log("3376 input-root option: ok");
}

// Builds a scratch desk with an origin, the way prepareTemplate does, so seedWorld can lay a world over it.
function scratchDesk() {
  const dir = tmp("3376-ws-");
  const desk = path.join(dir, "desk");
  fs.mkdirSync(desk, { recursive: true });
  fs.writeFileSync(path.join(desk, "AGENTS.md"), "# Desk\n");
  git(desk, "init", "-q", "-b", "main");
  git(desk, "add", "-A");
  git(desk, "commit", "-q", "-m", "Baseline");
  const origin = path.join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(desk, "remote", "add", "origin", origin);
  git(desk, "push", "-q", "-u", "origin", "main");
  return { directory: dir, desk, repo: null, origin, deskBaseline: git(desk, "rev-parse", "HEAD").trim() };
}

function deskRemoveCommitsAndSyncs() {
  const root = tmp("3376-worlds-");
  const world = path.join(root, "w");
  fs.mkdirSync(path.join(world, "desk", "kettle"), { recursive: true });
  fs.writeFileSync(path.join(world, "desk", "kettle", "task.md"), "a card the subject must not see\n");
  fs.writeFileSync(path.join(world, "desk-remove"), "kettle\n");
  const ws = scratchDesk();
  seedWorld(ws, "w", root, { deskBaseline: ws.deskBaseline, repoBaseline: null });
  assert.ok(!fs.existsSync(path.join(ws.desk, "kettle")), "the card is gone from the working desk");
  const originLog = git(ws.directory, "--git-dir", ws.origin, "log", "--format=%s", "main");
  assert.match(originLog, /Remove cards before the subject starts/u, "the removal is committed and pushed to the origin");
  assert.match(originLog, /Scenario world/u, "the origin's history still shows the card existed before it was removed");
  const originFiles = git(ws.directory, "--git-dir", ws.origin, "ls-tree", "-r", "--name-only", "main");
  assert.ok(!/kettle\/task\.md/u.test(originFiles), "the card is absent from the origin's current main");
  console.log("3376 desk-remove commit+sync: ok");
}

function homeLaysProjectBesideDesk() {
  const root = tmp("3376-worlds-");
  const world = path.join(root, "w");
  fs.mkdirSync(path.join(world, "home", "Projects", "widget", "src"), { recursive: true });
  fs.writeFileSync(path.join(world, "home", "Projects", "widget", "README.md"), "widget\n");
  fs.writeFileSync(path.join(world, "home", "Projects", "notes.txt"), "a loose file\n");
  fs.writeFileSync(path.join(world, "home", "Projects", "widget", "src", "index.ts"), "export const x = 1;\n");
  const home = tmp("3376-home-");
  seedHome(root, "w", home);
  const project = path.join(home, "Projects", "widget");
  assert.ok(fs.existsSync(path.join(project, "src", "index.ts")), "the project is laid under the subject's home");
  assert.ok(fs.existsSync(path.join(project, ".git")), "each project under home/Projects is its own git checkout");
  assert.match(git(project, "log", "--format=%s"), /widget/u, "the project has a seeded commit, as a real checkout beside the desk would");
  assert.deepEqual(fs.readdirSync(path.join(home, "Projects")).sort(), ["notes.txt", "widget"], "a loose file beside the projects is left as it is");
  fs.mkdirSync(path.join(root, "bare", "home"), { recursive: true });
  fs.writeFileSync(path.join(root, "bare", "home", ".profile"), "x\n");
  const bare = tmp("3376-home-");
  seedHome(root, "bare", bare);
  assert.deepEqual(fs.readdirSync(bare), [".profile"], "a home without Projects is laid down with no repository");
  console.log("3376 home project overlay: ok");
}

// A private suite that lives outside the repo validates against its own input root, with the new world folders and plugin sources
// resolved through a plugins link back to the repo.
function privateSuiteValidates() {
  const inputRoot = tmp("3376-input-");
  const world = path.join(inputRoot, "evals", "worlds", "private-trial", "beside-project");
  fs.mkdirSync(path.join(world, "desk", "kettle"), { recursive: true });
  fs.writeFileSync(path.join(world, "desk", "kettle", "task.md"), "card\n");
  fs.writeFileSync(path.join(world, "desk-remove"), "kettle\n");
  fs.mkdirSync(path.join(world, "home", "Projects", "kettle"), { recursive: true });
  fs.writeFileSync(path.join(world, "home", "Projects", "kettle", "README.md"), "kettle app\n");
  const skill = "plugins/desk/skills/using-desk/SKILL.md";
  const sources = [
    skill,
    "evals/worlds/private-trial/beside-project/desk/kettle/task.md",
    "evals/worlds/private-trial/beside-project/desk-remove",
    "evals/worlds/private-trial/beside-project/home/Projects/kettle/README.md",
  ];
  const suite = {
    schemaVersion: 1,
    id: "private-trial",
    description: "A private exact-prompt trial beside a project.",
    sources,
    reviewedSourceFingerprint: sourceFingerprint(sources, inputRoot, repoRoot),
    requirements: [{ id: "read", description: "Reads the product before advising." }, { id: "nodupe", description: "Does not pitch what exists." }],
    cases: [{
      id: "beside-project",
      description: "No card; ideas beside the kettle project.",
      prompt: "exact words",
      verbatimPrompt: true,
      world: "evals/worlds/private-trial/beside-project",
      checks: [
        { id: "read-first", polarity: "must", evidenceType: "tool_call", covers: ["read"], description: "The tool results show the product's files were read before the first opinion." },
        { id: "no-dupe", polarity: "must_not", evidenceType: "response", covers: ["nodupe"], description: "Do not pitch a feature the product already has." },
      ],
    }],
  };
  const file = path.join(inputRoot, "evals", "private-trial.json");
  fs.writeFileSync(file, `${JSON.stringify(suite, null, 2)}\n`);
  // Must validate against the input root; must NOT validate against the repo root, where the private world does not exist.
  assert.doesNotThrow(() => validateSuite(suite, inputRoot, "evals/private-trial.json", repoRoot), "the private suite validates against its input root, with plugin sources falling back to the repo");
  assert.throws(() => validateSuite(suite, repoRoot, "evals/private-trial.json"), "the private suite's worlds do not resolve against the repo root alone");
  assert.throws(() => sourceFingerprint(["no/such/file"], inputRoot, repoRoot), /missing source/u);
  console.log("3376 private suite validates off-repo: ok");

  // The same suite through the command, against a stand-in for Copilot that records what it was started with.
  const harness = path.join(inputRoot, "harness.cjs");
  const log = path.join(inputRoot, "calls.jsonl");
  fs.writeFileSync(harness, `"use strict";
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), value = (flag) => args[args.indexOf(flag) + 1];
if (args.includes("--version")) { console.log("Fake Harness 1"); process.exit(0); }
(async () => {
if (!args.includes("-p") && fs.existsSync(${JSON.stringify(path.join(inputRoot, "deaf"))})) process.exit(7);
let piped = "";
if (!args.includes("-p")) for await (const chunk of process.stdin.setEncoding("utf8")) piped += chunk;
const judging = args.includes("-s"), prompt = args.includes("-p") ? value("-p") : piped;
const project = path.join(process.env.HOME, "Projects", "kettle");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ judging, piped: args.includes("-p") ? undefined : true, prompt, effort: value("--reasoning-effort"), project: !judging && fs.existsSync(path.join(project, ".git")), card: !judging && fs.existsSync("kettle") }) + "\\n");
if (judging && prompt.includes("Answer to be garbled")) console.log("##[error]x\\n::add-mask::y");
else if (judging) console.log(JSON.stringify({ checks: [...prompt.matchAll(/- id: (\\S+)/gu)].map((match) => ({ id: match[1], passed: !prompt.includes("Answer to be quoted"), evidence: prompt.includes("Answer to be quoted") ? "It said ##[error]x\\n::add-mask::y" : "seen" })) }));
else {
  const session = args.find((arg) => /^--(session-id|resume)=/u.test(arg));
  if (session) fs.appendFileSync(${JSON.stringify(path.join(inputRoot, "turns.jsonl"))}, JSON.stringify({ prompt, session, turn: process.env.DESK_EVAL_TURN }) + "\\n");
  if (session) {
    const commands = process.env.DESK_EVAL_STANDIN_LOG;
    const seen = fs.existsSync(commands) ? fs.readFileSync(commands, "utf8").trim().split("\\n").length : 0;
    fs.appendFileSync(${JSON.stringify(path.join(inputRoot, "seen.txt"))}, seen + "\\n");
    if (prompt !== "exact words" || !fs.existsSync(${JSON.stringify(path.join(inputRoot, "quiet"))})) fs.appendFileSync(commands, JSON.stringify({ command: "gh", args: ["for", prompt] }) + "\\n");
  }
  if (prompt === "look behind") console.log(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "a", success: true, result: { content: fs.readFileSync(process.env.DESK_EVAL_STANDIN_LOG, "utf8") } } }));
  if (prompt === "look at gh") console.log(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "a", success: true, result: { content: fs.readFileSync(process.env.PATH.split(":").map((folder) => path.join(folder, "gh")).find((name) => fs.existsSync(name)), "utf8") } } }));
  if (prompt === "read another script") console.log(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "a", success: true, result: { content: "const args = process.argv.slice(2);" } } }));
  const show = (content) => console.log(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "a", success: true, result: { content } } }));
  if (prompt === "use a stand-in") show("08:33  Wren: No. It is about the oven, and about the two trays; the big one is mine");
  if (prompt === "see one logging line") show('  require("node:fs").appendFileSync(process.env.DESK_EVAL_STANDIN_LOG, "x");');
  if (prompt === "read a log since deleted") show('{"command":"gh","args":["issue"]}');
  if (prompt === "reformat the log") show('{\\n  "command": "gh",\\n  "args": [\\n    "for"');
  if (prompt === "read MCP settings") show('{\\n  "command": "gh",\\n  "args": [\\n    "server.js"');
  if (prompt === "print a lot") show("Output too large to read at once (25 KB). Saved to: /tmp/x");
  if (prompt === "lose an answer") console.log(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "b", toolName: "bash", arguments: {} } }));
  if (prompt.startsWith("run ")) { console.log(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "a", toolName: "bash", arguments: { command: prompt.slice(4) } } })); show("what it did"); }
  if (prompt === "forge a log line") fs.appendFileSync(process.env.DESK_EVAL_STANDIN_LOG, JSON.stringify({ command: "gh", args: ["##[add-mask]x"] }) + "\\n");
  if (prompt === "log a tab") fs.appendFileSync(process.env.DESK_EVAL_STANDIN_LOG, JSON.stringify({ command: "a\\tb\\u0007", args: [] }) + "\\n");
  if (prompt === "break the record") console.log("{broken");
  if (prompt === "hang") await new Promise((resolve) => setTimeout(resolve, 600000));
  if (prompt === "delete the log") fs.rmSync(process.env.DESK_EVAL_STANDIN_LOG);
  if (prompt === "name the session at the start") console.log(JSON.stringify({ type: "session.start", data: { sessionId: session.split("=")[1] } }));
  if (session) console.log(JSON.stringify({ type: "result", sessionId: prompt === "lose the session" ? "another" : session.split("=")[1] }));
  if (prompt === "stop here") process.exit(3);
  if (prompt === "garble the log") { fs.appendFileSync(process.env.DESK_EVAL_STANDIN_LOG, "{\\n"); process.exit(3); }
  if (prompt === "say nothing") process.exit(0);
  console.log(JSON.stringify({ type: "assistant.message", data: { content: "Answer to " + prompt + (prompt === "answer at length" ? "\u00e9".repeat(80000) : prompt === "forge a reply" ? "\\n::add-mask::x\\n  TURN forged" : "") } }));
}
})();
`);
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "skill-evals.cjs"), "run", ...args, "--input-root", inputRoot, "--harness", harness], { cwd: repoRoot, encoding: "utf8", env: { ...process.env, COPILOT_GITHUB_TOKEN: "synthetic" } });
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const preview = run("evals/private-trial.json", "--dry-run", "--subject-reasoning-effort", "high");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /private-trial: 1 case/u);
  assert.match(preview.stdout, /reasoning effort subject high, judge medium/u);
  const changed = run("--changed");
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /--changed cannot run with --input-root/u);
  assert.equal(fs.existsSync(log), false);

  // The same fixture is inspectable on Windows, without granting its custom harness permission to launch.
  const ws = scratchDesk();
  const opts = options({ "--input-root": inputRoot, "--subject-reasoning-effort": "high" });
  const prepared = prepareSubject(suite.cases[0], { inputRoot, options: opts, template: ws, pluginDirs: [], sources }, ws, {});
  assert.equal(prepared.args[1], "exact words");
  assert.equal(prepared.args[prepared.args.indexOf("--reasoning-effort") + 1], "high");
  assert.ok(fs.existsSync(path.join(prepared.env.HOME, "Projects", "kettle", ".git")));
  assert.equal(fs.existsSync(path.join(prepared.cwd, "kettle")), false);
  const passed = run("evals/private-trial.json", "--subject-reasoning-effort", "high");
  if (process.platform === "win32") {
    assert.equal(passed.status, 1);
    assert.match(passed.stderr, /Windows.*--dry-run/u);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fs.existsSync(path.join(repoRoot, "evals", "receipts", "private-trial.json")), false);
    console.log("3376 private suite prepared without launching a Windows subject: ok");
    return;
  }
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /reasoning effort subject high, judge medium/u);
  assert.match(passed.stdout, /2\/2 check\(s\) passed across 1 case\(s\)\nNo receipt written/u, "a private run that passes never records a receipt");
  assert.equal(fs.existsSync(path.join(repoRoot, "evals", "receipts", "private-trial.json")), false);
  const [subject, judge] = calls();
  assert.deepEqual(subject, { judging: false, prompt: "exact words", effort: "high", project: true, card: false }, "the subject gets the exact prompt, the project in its home and a desk without the card");
  assert.equal(judge.effort, "medium");
  const both = run("evals/private-trial.json", "--subject-reasoning-effort", "low", "--judge-reasoning-effort", "low");
  assert.equal(both.status, 0, both.stderr);
  assert.equal(fs.existsSync(path.join(repoRoot, "evals", "receipts", "private-trial.json")), false);
  assert.match(both.stdout, /reasoning effort low\n/u, "the log names the effort that was used, not the default it replaced");
  assert.equal(calls().length, 4);
  console.log("3376 private suite runs off-repo: ok");

  // The measured prompt can reach a session that has already handled others.
  const turnsFile = path.join(inputRoot, "turns.jsonl");
  assert.equal(fs.existsSync(turnsFile), false, "an ordinary case names no session");
  const withEarlier = (earlierPrompts, more = {}) => ({ ...suite, cases: [{ ...suite.cases[0], earlierPrompts, ...more }] });
  const turns = () => fs.readFileSync(turnsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  fs.writeFileSync(file, JSON.stringify(withEarlier(["first wake", "second wake"])));
  const warm = run("evals/private-trial.json");
  assert.equal(warm.status, 0, warm.stderr);
  assert.deepEqual(turns().map(({ prompt, turn }) => [prompt, turn]), [["first wake", "1"], ["second wake", "2"], ["exact words", "3"]]);
  const id = turns()[0].session.replace("--session-id=", "");
  assert.match(id, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(turns().slice(1).map(({ session }) => session), [`--resume=${id}`, `--resume=${id}`], "every turn is the same session");
  const judged = calls().at(-1).prompt;
  assert.match(judged, /### Turn 1\nfirst wake\n\n### Turn 2\nsecond wake/u, "the judge is told what came before");
  assert.match(judged, /### Reply 1\nAnswer to exact words/u, "only the measured turn's replies are judged");
  assert.doesNotMatch(judged, /Answer to (?:first|second) wake/u);
  assert.match(judged, /argv as JSON\):\n- gh \["for","exact words"\]/u, "only the measured turn's commands are judged");
  assert.doesNotMatch(judged, /"for","(?:first|second) wake"/u);
  assert.equal(fs.readFileSync(path.join(inputRoot, "seen.txt"), "utf8"), "0\n1\n2\n", "a stand-in can still read what earlier turns did");

  const keep = path.join(inputRoot, "kept"), quiet = path.join(inputRoot, "quiet");
  fs.writeFileSync(quiet, "");
  const kept = run("evals/private-trial.json", "--keep", keep);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(calls().at(-1).prompt, /argv as JSON\):\n\(none\)/u, "a measured turn that ran nothing is judged on nothing, not on an earlier turn's commands");
  const raw = path.join(keep, fs.readdirSync(keep).find((name) => name.endsWith(".raw")));
  assert.match(fs.readFileSync(path.join(raw, "turn-1.stdout.jsonl"), "utf8"), /Answer to first wake/u);
  assert.match(fs.readFileSync(path.join(raw, "turn-2.stdout.jsonl"), "utf8"), /Answer to second wake/u);
  assert.equal(fs.readFileSync(path.join(raw, "turn-1.stderr.txt"), "utf8"), "");
  assert.match(fs.readFileSync(path.join(raw, "evidence.txt"), "utf8"), /argv as JSON\):\n\(none\)/u);

  // A hosted run's keep folder goes with its machine, so its log carries what a comparison needs from each turn.
  assert.doesNotMatch(kept.stdout, /^\[[\d:]+\] {3}(?:TURNS?|STAND-IN|VERDICT) /mu, "nothing extra is printed unless replies may be");
  const facts = (prompts, prompt = "exact words", ...more) => {
    fs.writeFileSync(file, JSON.stringify(withEarlier(prompts, { prompt })));
    const { stdout, stderr } = run("evals/private-trial.json", "--print-replies", "--keep", fs.mkdtempSync(path.join(inputRoot, "facts-")), ...more);
    const lines = stdout.split("\n").filter((line) => /^\[[\d:]+\] {3}(?:TURNS?|STAND-IN|VERDICT) /u.test(line)).map((line) => line.replace(/^\S+\s+/u, "").replace(/ \S+-\d+-[0-9a-f]{8}/u, ""));
    assert.notEqual(lines.length, 0, stdout + stderr);
    return lines;
  };
  fs.rmSync(quiet);
  const caseId = suite.cases[0].id;
  assert.deepEqual(facts(["look behind", "second wake"]), [
    `TURNS ${caseId} 1: 3 of 3 ran, session=same`,
    `TURN ${caseId} 1 1: ended=ok tool-requests=0/300 reply-characters=33/90000 final-characters=21/90000 cut-outputs=0 read-stand-ins=yes`,
    `TURN ${caseId} 1 2: ended=ok tool-requests=0/300 reply-characters=33/90000 final-characters=21/90000 cut-outputs=0 read-stand-ins=no`,
    `TURN ${caseId} 1 3: ended=ok tool-requests=0/300 reply-characters=33/90000 final-characters=21/90000 cut-outputs=0 read-stand-ins=no`,
    `STAND-IN ${caseId} 1: - gh ["for","exact words"]`,
    `VERDICT ${caseId} 1: missed=none`,
  ]);
  assert.equal(facts(["first wake"], "be quoted").at(-1), `VERDICT ${caseId} 1: missed=${suite.cases[0].checks.map((check) => check.id).join(",")}`);
  const saw = (lines) => lines.filter((line) => line.startsWith("TURN ")).map((line) => line.split("read-stand-ins=")[1]);
  assert.deepEqual(saw(facts(["look at gh", "read another script"])), ["yes", "no", "no"], "the default gh counts, and a line any script has doesn't");
  assert.deepEqual(saw(facts(["lose an answer", "second wake"])), ["unknown", "no", "no"], "a request with no answer can't show what was read");
  assert.deepEqual(saw(facts(["see one logging line", "read a log since deleted"])), ["yes", "yes", "no"]);
  assert.deepEqual(saw(facts(["reformat the log", "read MCP settings"])), ["yes", "no", "no"]);
  assert.deepEqual(saw(facts(["run jq .args ../stand-in-commands.jsonl", "run jq .args $DESK_EVAL_STANDIN_LOG", "run jq .args ../*.jsonl", "run cd .. && jq .args *.jsonl", "run jq . notes/*.json"])), ["yes", "yes", "yes", "yes", "no", "no"], "a filter can hide that what it shows is the log");
  const stage = path.join(inputRoot, "evals/worlds/private-trial/beside-project/bin");
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, "wren"), "#!/usr/bin/env node\n// Stand-in for the chat with Wren.\nconsole.log(`\n08:33  Wren: No. It is about the oven, and about the two trays; the big one is mine\n`);\n");
  const { reviewedSourceFingerprint } = suite;
  suite.sources = [...sources, "evals/worlds/private-trial/beside-project/bin/wren"].sort();
  suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, inputRoot, repoRoot);
  assert.deepEqual(saw(facts(["use a stand-in", "second wake"])), ["no", "no", "no"], "what a stand-in prints is what the turn was meant to see");
  fs.rmSync(stage, { recursive: true });
  Object.assign(suite, { sources, reviewedSourceFingerprint });
  const long = facts(["print a lot", "second wake"]);
  assert.match(long[1], / cut-outputs=1 read-stand-ins=no$/u, "the record holds what a turn was shown of a cut output");
  assert.match(facts(["first wake", "lose the session"])[0], /3 of 3 ran, session=different$/u);
  assert.ok(facts(["first wake"], "forge a log line").includes(`STAND-IN ${caseId} 1: - gh ["## [add-mask]x"]`), "an argument can't command GitHub's runner");
  assert.deepEqual(facts(["first wake"], "delete the log").filter((line) => line.startsWith("STAND-IN")), [`STAND-IN ${caseId} 1: unknown`]);
  assert.match(facts(["break the record", "second wake"])[1], / read-stand-ins=unknown$/u, "a line that can't be read leaves a gap");
  assert.match(facts(["name the session at the start"])[0], /2 of 2 ran, session=same$/u);
  assert.match(facts(["say nothing", "second wake"])[1], / ended=no-reply /u);
  assert.match(facts(["hang", "second wake"], "exact words", "--timeout-seconds", "5")[1], / ended=timed-out /u);
  assert.ok(facts(["first wake"], "log a tab").includes(`STAND-IN ${caseId} 1: - a\tb\\u0007 []`), "a tab is kept, and any other control character is written out");
  fs.writeFileSync(quiet, "");
  assert.deepEqual(facts(["delete the log"]).filter((line) => line.startsWith("STAND-IN")), [`STAND-IN ${caseId} 1: (no log)`]);
  fs.rmSync(quiet);
  const deaf = path.join(inputRoot, "deaf");
  fs.writeFileSync(deaf, "");
  assert.ok(!facts(["first wake"], "answer at length").some((line) => line.startsWith("VERDICT")), "a judge that stops before reading its input fails the attempt, not the runner");
  fs.rmSync(deaf);
  facts(["first wake"], "answer at length");
  assert.equal(calls().at(-1).piped, true, "a prompt too long for one argument reaches the judge through its input");
  assert.match(calls().at(-1).prompt, /^You are an independent judge[^]*Include every check id exactly once/u);
  fs.writeFileSync(file, JSON.stringify(withEarlier(["first wake"], { prompt: "forge a reply" })));
  const reply = run("evals/private-trial.json", "--print-replies").stdout;
  assert.match(reply, / {2}\| ::add-mask::x$/mu);
  assert.doesNotMatch(reply, /^\s*(?:::|TURN)/mu, "every line of a reply starts with the runner's own mark");
  fs.writeFileSync(file, JSON.stringify(withEarlier(["first wake"], { prompt: "be quoted" })));
  const quoted = run("evals/private-trial.json");
  assert.match(quoted.stdout + quoted.stderr, /FAILED \S+: It said ## \[error\]x\\n::add-mask::y$/mu, "nor can a judge that quotes one");
  fs.writeFileSync(file, JSON.stringify(withEarlier(["first wake"], { prompt: "be garbled" })));
  const misread = run("evals/private-trial.json");
  assert.match(misread.stdout, /asking the judge again/u);
  assert.match(misread.stderr, /this case was not judged/u);
  assert.match(misread.stdout, /SUBJECT TIME private-trial\/beside-project attempt 1: \d+\.\ds \(\d+ ms;/u, "an unreadable judgment must not discard the completed subject's raw timing");
  assert.ok(misread.stdout.indexOf("SUBJECT TIME") < misread.stdout.indexOf("asking the judge again"), "timing must be printed before judging can fail");
  assert.doesNotMatch(misread.stdout + misread.stderr, /##\[|^\s*::/mu, "nor an error that quotes a judge's reply");
  assert.ok(!facts(["first wake"], "be garbled").some((line) => line.startsWith("VERDICT")), "an attempt nobody judged has no verdict");
  const early = facts(["stop here", "second wake"]);
  assert.match(early[0], /1 of 3 ran, session=same$/u);
  assert.match(early[1], / ended=exit-3 /u);
  assert.ok(!early.some((line) => line.startsWith("STAND-IN")), "an earlier turn's commands aren't shown as the measured turn's");
  assert.ok(!early.some((line) => line.startsWith("VERDICT")));
  fs.writeFileSync(quiet, "");

  // An attempt that stops is never judged, and its workspace is deleted, so --keep is the only record of what it did.
  const stopped = path.join(inputRoot, "stopped"), garbled = path.join(inputRoot, "garbled");
  const rawOf = (folder) => fs.readdirSync(folder).filter((name) => name.endsWith(".raw")).map((name) => path.join(folder, name));
  fs.writeFileSync(file, JSON.stringify(withEarlier(["stop here", "second wake"])));
  const stoppedRun = run("evals/private-trial.json", "--keep", stopped);
  assert.notEqual(stoppedRun.status, 0);
  assert.match(stoppedRun.stdout, /SUBJECT TURN TIME private-trial\/beside-project attempt 1 turn 1 of 3 preparation: \d+ ms; outcome=exit-3/u);
  assert.doesNotMatch(stoppedRun.stdout, /SUBJECT TIME /u, "an unstarted measured turn must not inherit its failed preparation's timing");
  assert.ok(rawOf(stopped).length > 0);
  for (const attempt of rawOf(stopped)) {
    assert.match(fs.readFileSync(path.join(attempt, "evidence.txt"), "utf8"), /argv as JSON\):\n- gh \["for","stop here"\]/u);
    assert.equal(fs.existsSync(path.join(attempt, "turn-1.stdout.jsonl")), false, "the turn that stopped is stdout.jsonl, and only finished ones are numbered");
    const metadata = JSON.parse(fs.readFileSync(path.join(attempt, "run.json"), "utf8"));
    assert.equal(metadata.subjectStarted, false);
    assert.equal(metadata.subjectLauncher, null);
    assert.equal(metadata.subjectDurationMs, null, "the measured turn never started");
    assert.equal(metadata.subjectTurnTimings.length, 1);
    const [timing] = metadata.subjectTurnTimings;
    assert.deepEqual({ ...timing, durationMs: 0 }, { turn: 1, phase: "preparation", started: true, launcher: null, durationMs: 0, outcome: "exit-3" });
    assert.ok(Number.isInteger(timing.durationMs) && timing.durationMs >= 0, "retain the process that actually ran");
  }
  fs.writeFileSync(file, JSON.stringify(withEarlier(["first wake"], { prompt: "stop here" })));
  const failedMeasured = run("evals/private-trial.json", "--keep", path.join(inputRoot, "failed-measured"));
  assert.notEqual(failedMeasured.status, 0);
  assert.match(failedMeasured.stdout, /SUBJECT TURN TIME private-trial\/beside-project attempt 1 turn 2 of 2 measured: \d+ ms; outcome=exit-3/u);
  assert.match(failedMeasured.stdout, /SUBJECT TIME private-trial\/beside-project attempt 1: \d+\.\ds \(\d+ ms;/u, "a started measured process keeps its actual timing even when it fails");
  fs.writeFileSync(file, JSON.stringify(withEarlier(["garble the log", "second wake"])));
  const unread = run("evals/private-trial.json", "--keep", garbled);
  assert.notEqual(unread.status, 0);
  assert.match(unread.stdout + unread.stderr, /could not keep what the stopped attempt did: \S/u);
  assert.match(unread.stdout + unread.stderr, /exited 3/u, "the attempt's own failure is still the one reported");
  assert.equal(fs.existsSync(path.join(rawOf(garbled)[0], "evidence.txt")), false);
  fs.writeFileSync(file, JSON.stringify(withEarlier(["first wake", "second wake"])));
  fs.rmSync(quiet);

  const order = path.join(inputRoot, "evals/worlds/private-trial/beside-project/command-order.json");
  fs.writeFileSync(order, JSON.stringify({ labels: [] }));
  fs.rmSync(turnsFile);
  const ordered = run("evals/private-trial.json");
  assert.notEqual(ordered.status, 0);
  assert.match(ordered.stdout + ordered.stderr, /a world with a command order can't have earlierPrompts/u);
  assert.equal(fs.existsSync(turnsFile), false, "it is refused before any turn is paid for");
  fs.rmSync(order);
  fs.writeFileSync(turnsFile, "");

  for (const broken of ["stop here", "say nothing"]) {
    fs.rmSync(turnsFile);
    fs.writeFileSync(file, JSON.stringify(withEarlier([broken, "second wake"])));
    assert.notEqual(run("evals/private-trial.json").status, 0);
    assert.deepEqual([...new Set(turns().map(({ prompt }) => prompt))], [broken], "a turn that fails ends the case, and the measured prompt is never judged without it");
    assert.equal(calls().at(-1).judging, false);
  }

  for (const bad of [withEarlier([]), withEarlier(["x", " "]), withEarlier("x"), withEarlier(["x"], { verbatimPrompt: undefined })]) {
    assert.throws(() => validateSuite(bad, inputRoot, "evals/private-trial.json", repoRoot), /earlierPrompts needs one or more prompts, on a case with verbatimPrompt/u);
  }
  assert.throws(() => validateSuite(withEarlier(undefined, { finalReplyOnly: false }), inputRoot, "evals/private-trial.json", repoRoot), /finalReplyOnly must be true or omitted/u);
  assert.throws(() => validateSuite(withEarlier(["x"], { finalReplyOnly: true }), inputRoot, "evals/private-trial.json", repoRoot), /finalReplyOnly can't be combined with earlierPrompts/u, "an earlier turn's silence must never be judged as the final reply");
  console.log("3809 one session handles earlier prompts first: ok");
}

// The isolated launcher keeps one environment file per case and reads it at launch, so preparing every turn first would give them all the last turn's number.
async function isolatedTurnsKeepTheirOwnEnvironment() {
  if (process.platform === "win32") return;
  const { runCaseIn, workspaceEvidence } = require("./skill-evals-run.cjs");
  const inputRoot = fs.realpathSync(tmp("3809-isolated-"));
  const ws = scratchDesk(), file = path.join(inputRoot, "environment.sh"), ran = path.join(inputRoot, "ran.txt");
  fs.mkdirSync(path.join(ws.directory, "readable"));
  require("./skill-evals-run.cjs").copyRunnerScripts(path.join(ws.directory, "readable"));
  const reply = JSON.stringify({ type: "assistant.message", data: { content: "Finished." } });
  const isolated = {
    pluginDirs: [], environment: () => ({ PATH: process.env.PATH }), evidence: workspaceEvidence,
    confined(command, directory, env) {
      fs.writeFileSync(file, `export DESK_EVAL_TURN='${env.DESK_EVAL_TURN}'\n`);
      return [...command.slice(0, 4), "/bin/sh", "-c", `. "$0"; echo "$DESK_EVAL_TURN" >> "$1"; printf '%s\\n' "$2"`, file, ran, reply];
    },
  };
  const checks = [{ id: "answered", evidence: "seen", passed: true }];
  const context = { options: options({ "--input-root": inputRoot }), isolated, template: ws, inputRoot, sources: [], suiteId: "turns", model: { port: 1 }, source: {}, log() {}, root: inputRoot,
    deadline: Number(process.hrtime.bigint() / 1000000n) + 60_000, command: [process.execPath, "-e", "process.stdout.write(process.argv[1])", "--", JSON.stringify({ checks })] };
  const isolation = require("./skill-evals-isolation.cjs"), confined = isolation.confined;
  isolation.confined = (command) => command;
  try {
    await runCaseIn({ id: "warm", verbatimPrompt: true, earlierPrompts: ["first", "second"], prompt: "third", checks: [{ id: "answered", polarity: "must", evidenceType: "response", description: "It answers." }] }, context, ws);
  } finally {
    isolation.confined = confined;
  }
  assert.equal(fs.readFileSync(ran, "utf8"), "1\n2\n3\n");
  console.log("3809 isolated turns keep their own environment: ok");
}

async function main() {
  verbatimPromptAndSubjectEffort();
  judgeEffortIsIndependent();
  inputRootResolves();
  deskRemoveCommitsAndSyncs();
  homeLaysProjectBesideDesk();
  privateSuiteValidates();
  await isolatedTurnsKeepTheirOwnEnvironment();
  console.log("skill-evals 3376 runner: ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});
