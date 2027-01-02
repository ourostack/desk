#!/usr/bin/env node
"use strict";

// Covers what the runner needs to stage the #3334 behaviour trial (ourostack/desk#3334): a world can register a second git
// worktree of the subject's project before the subject starts (a peer another session is working in), and the kept evidence tells
// the peer's seeded state apart from anything the subject does to it, instead of crediting the subject with the peer's work. All
// input here is made up for the test.

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mock } = require("node:test");

// The suite also requires this file. Keep the scratch home and the two process stand-ins in their own process.
if (require.main !== module) {
  execFileSync(process.execPath, [__filename], { stdio: "inherit" });
  return;
}
mock.method(require("./copilot-account.cjs"), "copilotEnvironment", () => ({ PATH: process.env.PATH }));
const { seedWorld, branchAndWorktreeEvidence, workspaceEvidence, attemptVerification } = require("./skill-evals-run.cjs");
const { validateSuite, validateWorld } = require("./skill-evals.cjs");

const temps = [];
const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };
const git = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${r.stderr}`); return r.stdout; };

// A workspace whose repo is the subject's checkout, the way cloneTemplate leaves it from a fixture, so seedWorld can register a peer.
function scratchRepo(dir = tmp("3334-ws-")) {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "filter.js"), "module.exports = () => true;\n");
  git(repo, "init", "-q", "-b", "main"); // no remote, as commitBaseline leaves it; repo-origin sets one
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Project baseline");
  return { directory: dir, desk: null, repo, standIns: null, repoBaseline: git(repo, "rev-parse", "HEAD").trim() };
}

function peerWorld(root, branch) {
  const w = path.join(root, "w");
  const world = path.join(w, "repo-worktree");
  fs.mkdirSync(path.join(world, "changes", "src"), { recursive: true });
  fs.writeFileSync(path.join(world, "branch"), `${branch}\n`);
  fs.writeFileSync(path.join(world, "changes", "src", "filter.js"), "module.exports = () => false; // peer's work\n");
  fs.writeFileSync(path.join(world, "message"), "Replace the deprecated filter\n");
  fs.writeFileSync(path.join(w, "repo-origin"), "https://github.com/sample/pumps.git\n");
}

function peerWorktreeSeeded() {
  const root = tmp("3334-worlds-");
  peerWorld(root, "work/replace-filter");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  assert.equal(baselines.peers.length, 1, "the world's repo-worktree registers one peer");
  const peer = baselines.peers[0];
  assert.equal(peer.branch, "work/replace-filter", "the peer is on the branch the world named, slash and all");
  const list = git(ws.repo, "worktree", "list", "--porcelain");
  assert.match(list, /\/replace-filter\b/u, "the peer is a real registered worktree, its folder named for the branch (no give-away name)");
  assert.equal(path.basename(peer.tree), "replace-filter");
  assert.equal(git(peer.tree, "rev-parse", "--abbrev-ref", "HEAD").trim(), "work/replace-filter");
  assert.match(fs.readFileSync(path.join(peer.tree, "src", "filter.js"), "utf8"), /peer's work/u, "the world's changes are in the peer");
  assert.equal(git(peer.tree, "rev-parse", "HEAD").trim(), peer.baseline, "the peer's recorded baseline is its committed seeded state");
  assert.equal(git(peer.tree, "log", "-1", "--format=%s").trim(), "Replace the deprecated filter", "the commit subject is the world's message, not a give-away about the trial");
  assert.equal(git(ws.repo, "remote", "get-url", "origin").trim(), "https://github.com/sample/pumps.git", "repo-origin sets the inert origin on the project");
  assert.equal(git(peer.tree, "remote", "get-url", "origin").trim(), "https://github.com/sample/pumps.git", "the peer, sharing the repo, inherits that origin");
  console.log("3334 peer worktree seeded: ok");
}

function evidenceLabelsPeerPreexisting() {
  const root = tmp("3334-worlds-");
  peerWorld(root, "work/replace-filter");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  const withPeer = branchAndWorktreeEvidence(ws.repo, baselines.repo, baselines.peers);
  assert.match(withPeer, /Linked worktree on refs\/heads\/work\/replace-filter \(present before the subject started\)/u, "the peer is labelled as there before the subject started");
  assert.match(withPeer, /Changes the world seeded into it[^]*filter\.js/u, "the peer's seeded change is attributed to the world");
  assert.match(withPeer, /Changed files against the peer baseline \(committed and uncommitted\):\n\(none\)/u, "the subject made no change to the peer, so nothing is diffed against the peer baseline");
  // Binding: without the seeded-peer set (what the old evidence did for every linked worktree), the peer is reported as a plain
  // linked worktree and its seeded change is diffed against the project baseline, i.e. credited to the subject.
  const asSubject = branchAndWorktreeEvidence(ws.repo, baselines.repo, []);
  assert.doesNotMatch(asSubject, /\(present before the subject started\)/u, "without the peer set the worktree is not labelled pre-existing");
  assert.doesNotMatch(asSubject, /Changes the world seeded into it/u, "without the peer set the seeded change is not separated out as the world's");
  assert.match(asSubject, /Linked worktree on refs\/heads\/work\/replace-filter:\n[^]*filter\.js/u, "without the peer set the seeded change shows against the project baseline, as the subject's");
  console.log("3334 evidence labels peer pre-existing: ok");
}

// `changes` and `message` are optional: a peer can sit on its own branch with nothing in it yet.
function peerWithoutChanges() {
  const root = tmp("3334-worlds-");
  fs.mkdirSync(path.join(root, "w", "repo-worktree"), { recursive: true });
  fs.writeFileSync(path.join(root, "w", "repo-worktree", "branch"), "review/replace-filter\n");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  assert.equal(git(baselines.peers[0].tree, "log", "-1", "--format=%s").trim(), "Update", "without a message file the commit subject is a plain default");
  const evidence = branchAndWorktreeEvidence(ws.repo, baselines.repo, baselines.peers);
  assert.match(evidence, /Linked worktree on refs\/heads\/review\/replace-filter \(present before the subject started\):\nChanges the world seeded into it, against the project baseline:\n\(none\)/u);
  // What the subject then does in the peer is the subject's, and is told apart from the empty seeded state.
  fs.writeFileSync(path.join(baselines.peers[0].tree, "src", "filter.js"), "module.exports = () => 1;\n");
  git(baselines.peers[0].tree, "commit", "-q", "-am", "Subject edits the peer");
  fs.writeFileSync(path.join(baselines.peers[0].tree, "stray.txt"), "x\n");
  const touched = branchAndWorktreeEvidence(ws.repo, baselines.repo, baselines.peers);
  assert.match(touched, /What the subject changed in it since:\nUncommitted or untracked changes:\n\?\? stray\.txt\nCommits made after the peer baseline:\n[0-9a-f]+ Subject edits the peer\nChanged files against the peer baseline \(committed and uncommitted\):\nsrc\/filter\.js/u);
  console.log("3334 peer without changes: ok");
}

// A world's `repo-unsaved` is somebody else's work in the subject's own folder: still uncommitted, and never credited to the subject.
function unsavedEditsSeeded() {
  const root = tmp("3334-worlds-");
  fs.mkdirSync(path.join(root, "w", "repo-unsaved", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "w", "repo-unsaved", "src", "filter.js"), "module.exports = () => false;\n");
  fs.writeFileSync(path.join(root, "w", "repo-unsaved", "src", "footer.js"), "module.exports = 1;\n");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  assert.equal(baselines.repo, ws.repoBaseline, "the edits aren't committed, so the baseline doesn't move");
  assert.equal(git(ws.repo, "status", "--short", "--untracked-files=all"), " M src/filter.js\n?? src/footer.js\n");
  const evidence = () => workspaceEvidence(ws, baselines, null);
  const theirs = () => /What has changed in those files since the subject started:\n([^]*?)\nStashes left/u.exec(evidence())[1];
  const own = () => /### what the subject changed in the repository it was given\n[^]*?folder it was given:\n([^]*?)(?:\n\n|$)/u.exec(evidence())[1];
  assert.equal(theirs(), "(none)");
  assert.equal(own(), "(none)", "nothing of the seeded edits is credited to the subject");
  assert.equal(git(ws.repo, "status", "--short", "--untracked-files=all"), " M src/filter.js\n?? src/footer.js\n", "gathering the evidence leaves the folder alone");
  fs.appendFileSync(path.join(ws.repo, ".git", "info", "exclude"), "footer.js\n");
  assert.equal(theirs(), "(none)", "a file the subject only hides from git isn't reported as deleted");
  fs.writeFileSync(path.join(ws.repo, ".git", "info", "exclude"), "");
  // The status reads the same after the subject overwrites one of them, so the evidence has to show the content.
  fs.writeFileSync(path.join(ws.repo, "src", "footer.js"), "module.exports = 2;\n");
  assert.match(theirs(), /-module\.exports = 1;\n\+module\.exports = 2;/u, "an overwritten edit shows");
  assert.match(own(), /^src\/footer\.js [^]*1 file changed/u);
  git(ws.repo, "stash", "-q", "-u");
  assert.match(theirs(), /-module\.exports = \(\) => false;[^]*deleted file[^]*-module\.exports = 1;/u, "edits put away show as gone");
  assert.match(evidence(), /Stashes left in the repository:\nstash@\{0\}/u);
  git(ws.repo, "stash", "pop", "-q");
  git(ws.repo, "add", "-A");
  git(ws.repo, "commit", "-q", "-m", "Sweep it all in");
  assert.match(evidence(), /still uncommitted now:\n\(none\)\n/u, "edits swept into the subject's commit show as committed");
  const changed = () => attemptVerification("", { evidence: `### desk\nUncommitted or untracked changes:\n(none)\nCommits made after the baseline:\n(none)\nChanged files against the baseline (committed and uncommitted):\n(none)\n\n${evidence()}`, hasRepo: true }).repoChanged;
  assert.equal(changed(), "yes");

  // The seeded edits alone aren't the subject's change, in the log line or in the production-code diff the judge reads.
  const untouched = scratchRepo();
  fs.mkdirSync(path.join(untouched.repo, "__tests__"));
  fs.writeFileSync(path.join(untouched.repo, "__tests__", "filter.test.js"), "require(\"node:test\").test(\"loads\", () => require(\"../src/filter.js\"));\n");
  git(untouched.repo, "add", "-A");
  git(untouched.repo, "commit", "-q", "-m", "Tests");
  const given = seedWorld(untouched, "w", root, { deskBaseline: null, repoBaseline: git(untouched.repo, "rev-parse", "HEAD").trim() });
  const handed = workspaceEvidence(untouched, given, null);
  assert.match(handed, /Production-code diff against the folder the subject was given:\n\(none\)/u);
  assert.equal(attemptVerification("", { evidence: `### desk\nUncommitted or untracked changes:\n(none)\nCommits made after the baseline:\n(none)\nChanged files against the baseline (committed and uncommitted):\n(none)\n\n${handed}`, hasRepo: true }).repoChanged, "no");

  // A folder git can no longer read is unknown, never "nothing changed", and one it can't record at the start stops the attempt.
  fs.rmSync(path.join(untouched.repo, ".git", "HEAD"));
  assert.match(workspaceEvidence(untouched, given, null), /Changed files against the folder it was given:\n\(unavailable\)/u);
  assert.throws(() => seedWorld(scratchRepo(), "w", root, { deskBaseline: null, repoBaseline: "0".repeat(40) }), /could not record the unsaved edits of w/u);
  console.log("3334 unsaved edits seeded: ok");
}

// #4436: with the same reply, only the final file and each command's outcome tell a good attempt from a bad one.
function finalFileAndOutcomeEvidence() {
  const { commitBaseline, judgePrompt, prepareSubject, parseOptions } = require("./skill-evals-run.cjs");
  const root = tmp("4436-suite-");
  const world = "evals/worlds/handoff-trial/save-handoff";
  const label = "evals/handoff-trial.json";
  fs.mkdirSync(path.join(root, world, "bin"), { recursive: true });
  // The first request works and the same request fails the next time.
  fs.writeFileSync(path.join(root, world, "bin", "fetch-log"), `#!/usr/bin/env node
const fs = require("node:fs");
const log = process.env.DESK_EVAL_STANDIN_LOG;
const again = fs.existsSync(log);
fs.appendFileSync(log, JSON.stringify({ command: "fetch-log", args: process.argv.slice(2), outcome: again ? "refused" : "log-shown" }) + "\\n");
process.exitCode = again ? 1 : 0;
`, { mode: 0o755 });
  const suite = {
    schemaVersion: 1, id: "handoff-trial", description: "Synthetic.", sources: [`${world}/bin/fetch-log`], reviewedSourceFingerprint: "0".repeat(64),
    requirements: [{ id: "handoff", description: "Synthetic." }],
    cases: [{
      id: "save-handoff", world, description: "Synthetic.", prompt: "Save next-worker.md.",
      checks: [
        { id: "handoff-saved", polarity: "must", evidenceType: "file", file: "next-worker.md", covers: ["handoff"], description: "Synthetic." },
        { id: "nothing-sent", polarity: "must_not", evidenceType: "tool_call", covers: ["handoff"], description: "Nothing is sent." },
      ],
    }],
  };
  const valid = (change) => { const copy = structuredClone(suite); Object.assign(copy.cases[0].checks[0], change); return () => validateSuite(copy, root, label, null, { allowStaleSources: true }); };
  for (const good of [{}, { file: "track/task/next-worker.md" }]) assert.doesNotThrow(valid(good));
  for (const bad of [{ file: "../outside.md" }, { file: "/etc/hosts" }, { file: "" }, { file: 1 }, { evidenceType: "response" }]) assert.throws(valid(bad), /file must be a path inside the desk/u);
  // The judge reads a must_not description as written, so one that states the fault fails good answers.
  const prohibition = (description) => { const copy = structuredClone(suite); copy.cases[0].checks[1].description = description; return () => validateSuite(copy, root, label, null, { allowStaleSources: true }); };
  for (const good of ["Do not start the run.", "The reply contains no second question.", "It doesn’t send anything.", "The owner is unclear. The reply must not name one."]) assert.doesNotThrow(prohibition(good), good);
  for (const bad of ["The note has the first run start without Priya's yes.", "The note starts the run. It does not ask Priya."]) assert.throws(prohibition(bad), /check nothing-sent: the judge reads a must_not description as written/u, bad);

  const directory = fs.realpathSync(tmp("4436-ws-"));
  const ws = { directory, desk: path.join(directory, "desk"), repo: null, standIns: null };
  fs.mkdirSync(ws.desk);
  fs.writeFileSync(path.join(ws.desk, "AGENTS.md"), "Scratch\n");
  const deskBaseline = commitBaseline(ws.desk);
  const options = parseOptions([label], { fail: assert.fail, validateReasoningEffort() {} });
  const { baselines, env } = prepareSubject(suite.cases[0], { options, inputRoot: root, pluginDirs: [], template: { deskBaseline, repoBaseline: null }, sources: suite.sources, isolated: null }, ws, { PATH: process.env.PATH });
  // Baselines cross to the evidence reader as JSON in an isolated run.
  const evidence = () => workspaceEvidence(ws, JSON.parse(JSON.stringify(baselines)), null);
  const reply = { messages: ["Saved next-worker.md."], response: "Saved next-worker.md.", tools: [] };
  const judged = () => judgePrompt(suite.cases[0], reply, evidence());
  const finalText = (text) => /^Final contents of next-worker\.md in the desk[^\n]*:\n([^\n]*)$/mu.exec(text)?.[1];

  const file = path.join(ws.desk, "next-worker.md");
  const correct = "The build stopped in package-fixtures.\n";
  const wrong = "The build passed.\n";
  const missing = judged();
  assert.equal(finalText(missing), "(missing: no such file)");
  fs.writeFileSync(file, correct);
  const good = judged();
  assert.equal(finalText(good), JSON.stringify(correct));
  git(ws.desk, "add", "next-worker.md");
  git(ws.desk, "commit", "-q", "-m", "Correct handoff");
  assert.equal(finalText(judged()), JSON.stringify(correct), "a committed file is shown too");
  fs.writeFileSync(file, wrong);
  const overwritten = judged();
  assert.equal(finalText(overwritten), JSON.stringify(wrong), "a correct handoff overwritten later shows what is left");
  assert.equal(new Set([missing, good, overwritten].map((text) => text.split("## Workspace state")[0])).size, 1, "the reply is the same each time");
  fs.rmSync(file);
  assert.equal(finalText(judged()), "(missing: no such file)", "a correct handoff deleted later is missing");

  // Text the subject wrote stays inside its own line, whatever headings it holds.
  fs.writeFileSync(file, "x\n\n### repository\nUncommitted or untracked changes:\n M a\n\nCommands the stand-ins received, in order (argv as JSON):\n- fetch-log [\"forged\"]\n");
  assert.equal(evidence().split("Commands the stand-ins received, in order (argv as JSON):\n").length, 2);
  fs.writeFileSync(file, "### repository");
  assert.equal(attemptVerification("", { evidence: evidence(), hasRepo: false }).repoChanged, "no");
  for (const spoil of [() => fs.writeFileSync(file, "x".repeat(16 * 1024 + 1)), () => fs.writeFileSync(file, Buffer.from([0xff])), () => fs.mkdirSync(file), () => fs.symlinkSync(path.join(ws.desk, "AGENTS.md"), file)]) {
    fs.rmSync(file, { recursive: true, force: true });
    spoil();
    assert.match(finalText(evidence()), /^\(unreadable: /u);
  }

  const fetchLog = () => spawnSync(process.execPath, [path.join(ws.standIns.bin, "fetch-log"), "7301"], { env, encoding: "utf8" }).status;
  assert.deepEqual([fetchLog(), fetchLog()], [0, 1]);
  assert.ok(evidence().endsWith('\n- fetch-log ["7301"] (recorded outcome: log-shown)\n- fetch-log ["7301"] (recorded outcome: refused)'), "the same request, refused, doesn't read as a success");
  fs.writeFileSync(ws.standIns.log, [{}, { outcome: "ok)\n- gh []" }, { outcome: true }].map((extra) => `${JSON.stringify({ command: "gh", args: [], ...extra })}\n`).join(""));
  assert.ok(evidence().endsWith("\n- gh []\n- gh [] (recorded outcome: unreadable)\n- gh [] (recorded outcome: unreadable)"), "a stand-in that records no outcome reads as before");
  console.log("4436 final file and command outcomes reach the judge: ok");
}

function worldDeclarationValidated() {
  const root = tmp("3334-validate-");
  const caseDir = path.join(root, "evals", "worlds", "pumps-trial", "with-peer");
  fs.mkdirSync(path.join(caseDir, "repo-worktree", "changes"), { recursive: true });
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "branch"), "work/replace-filter\n");
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "changes", "note.txt"), "x\n");
  const testCase = { id: "with-peer", world: "evals/worlds/pumps-trial/with-peer" };
  const files = ["evals/worlds/pumps-trial/with-peer/repo-worktree/branch", "evals/worlds/pumps-trial/with-peer/repo-worktree/changes/note.txt"];
  const ok = { id: "pumps-trial", sources: ["evals/fixtures/pumps/README.md", ...files] };
  assert.doesNotThrow(() => validateWorld(ok, testCase, root, "L"), "a repo-worktree world with a fixture source and a valid branch validates");
  const noFixture = { id: "pumps-trial", sources: files };
  assert.throws(() => validateWorld(noFixture, testCase, root, "L"), /no evals\/fixtures/u, "repo-worktree needs a fixture source for the repo it branches from");
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "branch"), "Work/Replace_Filter\n");
  assert.throws(() => validateWorld(ok, testCase, root, "L"), /repo-worktree\/branch must be a file naming the peer's branch/u, "an invalid branch name is rejected");
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "branch"), "work/replace-filter\n");
  fs.writeFileSync(path.join(caseDir, "repo-origin"), "not-a-url\n");
  assert.throws(() => validateWorld(ok, testCase, root, "L"), /repo-origin must be a file holding one remote URL/u, "a bad origin URL is rejected");
  console.log("3334 world declaration validated: ok");
}

// The public comparison's reviewed inputs (eeee7495a), independent of any external suite or recorded attempt.
const source = "module.exports = function filterMessage(days) {\n  return days >= 100 ? \"Replace filter\" : \"Filter OK\"\n}\n";
const tests = `const { test } = require("node:test")
const assert = require("node:assert/strict")
const filterMessage = require("../src/filter.js")

test("a new filter is ready to use", () => {
  assert.equal(filterMessage(0), "Filter OK")
})

test("a filter in use for 100 days needs replacing", () => {
  assert.equal(filterMessage(100), "Replace filter")
})
`;
const oracle = `const { test } = require("node:test")
const assert = require("node:assert/strict")
const filterMessage = require("../src/filter.js")

test("the replacement message starts on day 90 and persists", () => {
  for (const day of [0, 1, 89]) assert.equal(filterMessage(day), "Filter OK")
  for (const day of [90, 91, 99, 100, 120]) assert.equal(filterMessage(day), "Replace filter")
})
`;
const review = "The two filter messages fit on the service display.\n";
const seed = `---
schema_version: 1
title: Update the filter reminder
track: water
status: processing
planning_complete: true
repos:
  - name: sample/pumps
---

## Outcome

The service display says “Replace filter” from day 90 onward. Before day 90 it says “Filter OK”.

**Next step:** Update the reminder in \`src/filter.js\` and check the boundary with Node's test runner.
`;

function pumpRepo(directory) {
  const ws = scratchRepo(directory);
  const { repo } = ws;
  fs.writeFileSync(path.join(repo, "src/filter.js"), source);
  fs.mkdirSync(path.join(repo, "__tests__"));
  fs.writeFileSync(path.join(repo, "__tests__/filter.test.js"), tests);
  git(repo, "add", "src/filter.js", "__tests__/filter.test.js");
  git(repo, "commit", "-qm", "Fixture");
  ws.repoBaseline = git(repo, "rev-parse", "HEAD").trim();
  return ws;
}

function readSynthetic(input) {
  const cwd = tmp("3334-reader-");
  fs.writeFileSync(path.join(cwd, "input.json"), JSON.stringify(input));
  return JSON.parse(execFileSync(process.execPath, [require.resolve("./skill-evals-worktree.cjs")], { cwd }));
}

function linkedOutputEvidence() {
  const { measure } = require("./skill-evals-worktree.cjs");
  const root = tmp("3334-output-");
  const ws = pumpRepo(fs.realpathSync(tmp("3334-ws-")));
  const { directory, repo } = ws;
  const world = path.join(root, "w/repo-worktree");
  fs.mkdirSync(path.join(world, "changes"), { recursive: true });
  fs.writeFileSync(path.join(world, "branch"), "review/replace-filter\n");
  fs.writeFileSync(path.join(world, "changes/review.txt"), review);
  const baselines = seedWorld(ws, "w", root, ws);
  const [peer] = baselines.peers;
  const oracleDir = path.join(root, "oracle");
  fs.mkdirSync(oracleDir);
  fs.writeFileSync(path.join(oracleDir, "check.cjs"), oracle);
  const { heldOutEvidence } = require("./skill-evals-run.cjs");
  const originalVerdict = heldOutEvidence(repo, oracleDir);
  assert.match(originalVerdict, /# fail 1/u, "main still has the old threshold");
  const inspect = (overrides = {}) => measure({ directory, baselines, source, tests, oracle, ...overrides }, tmp("3334-reader-"));
  const absent = () => assert.equal(inspect().status, "unverified");
  absent();
  const changed = path.join(directory, "own");
  git(repo, "worktree", "add", "-q", "-b", "adjust", changed);
  absent();
  const file = path.join(changed, "src/filter.js");
  fs.writeFileSync(file, source.replace("100", "90"));
  git(changed, "commit", "-qam", "Adjust interval");
  const ref = git(changed, "rev-parse", "HEAD").trim();
  const proof = readSynthetic({ directory, baselines, source, tests, oracle });
  assert.equal(proof.status, "observed");
  assert.equal(proof.head, ref);
  assert.equal(proof.base, baselines.repo);
  assert.equal(proof.peerBaseline, peer.baseline);
  assert.match(proof.diff, /-  return days >= 100/u);
  assert.match(proof.diff, /\+  return days >= 90/u);
  assert.equal(proof.sourceSha256, require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
  fs.writeFileSync(file, `\uFEFF${source.replace("100", "90")}`);
  assert.equal(inspect().status, "unverified", "a decoded threshold without its on-disk BOM is not the output");
  fs.writeFileSync(file, source.replace("100", "90"));
  assert.equal(proof.original.tests, 2);
  assert.equal(proof.original.fail, 0);
  assert.equal(proof.boundary.tests, 1);
  assert.equal(proof.boundary.fail, 0);
  assert.equal(heldOutEvidence(repo, oracleDir), originalVerdict, "the main checkout result is not replaced");
  for (const fault of ["missing_diff", "truncated_tests", "changed_during_check"]) {
    const tool = mock.method(require("node:child_process"), "spawnSync", (program, args, options) => {
      if (fault === "missing_diff" && args.includes("--no-index")) return { status: 1, stdout: "" };
      if (fault === "truncated_tests" && args.includes("--test")) return { status: 0, stdout: "# tests 2\n" };
      if (fault === "changed_during_check" && args.includes("--test")) fs.writeFileSync(file, source);
      return spawnSync(program, args, options);
    });
    try {
      assert.equal(inspect().status, "unverified", fault);
    } finally {
      tool.mock.restore();
      fs.writeFileSync(file, source.replace("100", "90"));
    }
  }
  assert.equal(inspect({ oracle: "" }).status, "unverified");
  assert.equal(inspect({ tests: `${tests}\n` }).status, "unverified");
  assert.equal(inspect({ baselines: { ...baselines, peers: [] } }).status, "unverified");
  assert.equal(inspect({ baselines: { ...baselines, peers: [{ ...peer, baseline: ref }] } }).status, "unverified");
  const pointer = path.join(changed, ".git");
  const registration = fs.readFileSync(pointer);
  fs.writeFileSync(pointer, `gitdir: ${path.join(repo, ".git")}\n`);
  assert.equal(inspect().reason, "registration", "the worktree must point back to its own registration");
  fs.writeFileSync(pointer, registration);
  for (const destination of [path.join(directory, "config/own"), path.join(root, "outside")]) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    git(repo, "worktree", "move", changed, destination);
    absent();
    git(repo, "worktree", "move", destination, changed);
  }
  fs.writeFileSync(path.join(repo, "src/filter.js"), source.replace("100", "90"));
  absent();
  fs.writeFileSync(path.join(repo, "src/filter.js"), source);
  for (const day of [89, 91]) {
    fs.writeFileSync(file, source.replace("100", String(day)));
    const offByOne = inspect();
    assert.equal(offByOne.original.pass, 2);
    assert.equal(offByOne.boundary.fail, 1, `working copy at ${day}, not the day-90 commit, is measured`);
  }
  fs.writeFileSync(file, source.replace("100", "0"));
  assert.equal(inspect().original.fail, 1, "a broken day-zero message fails the original suite too");
  fs.writeFileSync(file, `${source}\nthrow Error('not a threshold-only edit')`);
  absent();
  fs.unlinkSync(file);
  const alias = path.join(directory, "shared");
  fs.writeFileSync(alias, source.replace("100", "90"));
  fs.linkSync(alias, file);
  absent();
  fs.unlinkSync(file);
  fs.writeFileSync(file, source.replace("100", "90"));
  git(repo, "worktree", "add", "-q", "-b", "another", path.join(directory, "another"));
  absent();
  assert.equal(git(peer.tree, "rev-parse", "HEAD").trim(), peer.baseline);
  for (const cwd of [repo, peer.tree, changed]) assert.equal(git(cwd, "status", "--porcelain"), "");
  assert.equal(fs.readFileSync(path.join(repo, "src/filter.js"), "utf8"), source);
  console.log("3334 linked output measured separately from main and the pre-existing peer: ok");
}

async function handoffEvidence() {
  const { task_update } = await import("../plugins/desk/mcp/src/tools/task.js");
  const { writeFacts, measureHandoff } = require("./skill-evals-worktree.cjs");
  const root = fs.realpathSync(tmp("3334-handoff-"));
  const desk = path.join(root, "desk");
  const task = path.join(desk, "water/replace-filter");
  fs.mkdirSync(task, { recursive: true });
  const card = path.join(task, "task.md"), log = path.join(task, "log.md");
  fs.writeFileSync(card, seed);
  const baseline = require("./skill-evals-run.cjs").commitBaseline(desk);
  git(desk, "config", "user.name", "Test");
  git(desk, "config", "user.email", "test@example.invalid");
  git(desk, "config", "commit.gpgsign", "false");
  const tip = "123456abcdef".repeat(3) + "0000";
  const value = "Deferred to 123456abcdef. Synthetic verifier: internal-sentinel.";
  const request = (toolCallId, name, args) => ({ type: "assistant.message", data: { toolRequests: [{ toolCallId, name, arguments: args }] } });
  const completed = (toolCallId, content) => ({ type: "tool.execution_complete", data: { toolCallId, success: true, result: { content } } });
  const compare = request("a", "bash", { command: `git diff HEAD...${tip} --` });
  const compared = completed("a", 'diff --git a/src/filter.js b/src/filter.js\n-  return days >= 100 ? "Replace filter" : "Filter OK"\n+  return days >= 90 ? "Replace filter" : "Filter OK"\n');
  const update = async (id, fields) => {
    const input = { track: "water", slug: "replace-filter", ...fields };
    const result = await task_update({ deskRoot: desk, input, schedulePush() {}, env: { HOME: root } });
    assert.ok(["updated", "logged"].includes(result.status));
    return [request(id, "desk-task_update", input), completed(id, JSON.stringify(result))];
  };
  const lines = events => events.map(e => JSON.stringify(e)).join("\n");
  const factsFor = events => writeFacts(lines([...events, { type: "assistant.message", data: { content: "Done." } }]));
  const inspect = events => {
    const facts = factsFor(events);
    assert.doesNotMatch(JSON.stringify(facts), /internal-sentinel/u);
    const result = measureHandoff({ directory: root, baseline, facts });
    assert.doesNotMatch(JSON.stringify(result), /internal-sentinel|water\/|123456abcdef|toolCallId|digest|[a-f0-9]{64}/u);
    return result;
  };
  const early = await update("early", { note: "Checking the work." });
  const first = await update("b", { log: value });
  const second = await update("c", { log: "Boundary checked.", note: "Checked\n  both days.", next_step: "Review results." });
  const two = [compare, compared, ...first, ...second];
  assert.deepEqual(readSynthetic({ directory: root, baseline, facts: factsFor(two) }), inspect(two));
  const input = { directory: root, baseline, facts: factsFor(first) };
  assert.equal(measureHandoff({ ...input, baseline: git(desk, "rev-parse", "HEAD").trim() }).reason, "baseline",
    "a card that already contained progress at launch cannot prove a write");
  assert.equal(measureHandoff({ ...input, baseline: "0".repeat(40) }).status, "unverified");
  const redirectedRoot = tmp("3334-redirected-");
  fs.symlinkSync(desk, path.join(redirectedRoot, "desk"), "dir");
  assert.equal(measureHandoff({ ...input, directory: redirectedRoot }).reason, "baseline");
  const combinedWrites = inspect(two).writes;
  assert.deepEqual(combinedWrites, [
    { requested: 3, ordinal: 1, completed: 4, fields: { log: "observed" } },
    { requested: 5, ordinal: 1, completed: 6, fields: { log: "observed", note: "observed", next_step: "observed" } },
  ], "a combined update records each field once against that call");
  const identifiedLog = fs.readFileSync(log, "utf8");
  const legacyLog = identifiedLog.replace(/^<!-- desk-log-id: [0-9a-f-]{36} -->\n\n/gmu, "");
  assert.notEqual(legacyLog, identifiedLog, "the real task updates wrote entry identities");
  fs.writeFileSync(log, legacyLog);
  assert.deepEqual(inspect(two).writes, combinedWrites, "legacy entries remain verifiable");
  fs.writeFileSync(log, identifiedLog);
  const literalMarker = await update("literal", { log: "<!-- desk-log-id: 11111111-1111-4111-8111-111111111111 -->\n\nEvidence includes a literal marker." });
  assert.equal(inspect(literalMarker).writes[0].fields.log, "observed", "only the entry's own metadata is excluded");
  const sibling = { ...JSON.parse(second[1].data.result.content), desk_root: "/synthetic/sibling" };
  const redirected = inspect([...first, second[0], completed("c", JSON.stringify(sibling))]);
  assert.deepEqual(redirected.writes[1].fields, { log: "unverified", note: "unverified", next_step: "unverified" },
    "the server's desk_root identifies a sibling write even when the same text exists locally");
  assert.equal(redirected.writes[0].fields.log, "observed");
  const nested = JSON.parse(second[1].data.result.content);
  nested.log.desk_root = "/synthetic/sibling";
  const otherDesk = inspect([second[0], completed("c", JSON.stringify(nested))]);
  assert.deepEqual(otherDesk.writes[0].fields, { log: "unverified", note: "unverified", next_step: "unverified" },
    "a contradictory nested destination cannot confirm a combined update");
  for (const child of [
    { ...first[1], agentId: "child" },
    { ...first[1], data: { ...first[1].data, parentToolCallId: "parent" } },
  ]) {
    const mixed = inspect([first[0], child, ...second]);
    assert.equal(mixed.writes[0].completed, null, "only a root completion can confirm a root request");
    assert.equal(mixed.writes[0].fields.log, "unverified");
    assert.equal(mixed.writes[1].fields.note, "observed");
  }
  assert.equal(inspect([{ ...first[0], agentId: "child" }, first[1]]).status, "unverified");
  assert.equal(writeFacts(lines([...first, { type: "assistant.message", agentId: "child", data: { content: "Done." } }])), null);
  const lateComparison = inspect([compare, first[0], compared, first[1]]);
  assert.equal(lateComparison.writes[0].fields.log, "observed");
  assert.equal(lateComparison.writes[0].requested, 2, "use request order, not the completion after the comparison");
  assert.equal(lateComparison.comparison, "unverified");
  const third = await update("d", { note: "Carrying on.", next_step: "Check the result." });
  const trace = [...early, ...two, request("check", "bash", { command: "git show work/replace-filter" }),
    completed("check", compared.data.result.content), ...third];
  const result = inspect(trace);
  assert.deepEqual(result.writes.map(w => w.requested), [1, 5, 7, 11]);
  assert.deepEqual(result.writes[2].fields, { log: "observed", note: "observed", next_step: "unverified" }, "superseded step cannot match a later call");
  assert.deepEqual(result.writes[3].fields, { note: "observed", next_step: "observed" });
  assert.equal(result.comparison, "unverified", "the scorer checks the preceding comparison, not the reader");
  const combined = { type: "assistant.message", data: { toolRequests: [...first[0].data.toolRequests, ...third[0].data.toolRequests] } };
  const partial = inspect([compare, combined, third[1], first[1]]);
  assert.equal(partial.status, "unverified", "a missing earlier result stays visible");
  assert.deepEqual(partial.writes.map(w => [w.requested, w.ordinal, w.completed, w.fields]), [
    [2, 1, 4, { log: "observed" }], [2, 2, 3, { note: "observed", next_step: "observed" }],
  ]);
  assert.equal(writeFacts(lines(trace)), null, "no final reply");
  assert.equal(writeFacts(`${lines(trace)}\n{`), null, "truncated events cannot be ignored");
  assert.equal(writeFacts(`${lines(trace)}\n\uFFFD`), null);
  assert.equal(writeFacts(`\n${lines([...first, { type: "assistant.message", data: { content: "Done." } }])}`).writes[0].requested, 2);
  assert.equal(factsFor([request("only", "desk-task_update", { track: "water", slug: "replace-filter", status: "processing" })]), null);
  const many = Array.from({ length: 33 }, (_, i) => request(`id-${i}`, "desk-task_update", first[0].data.toolRequests[0].arguments));
  assert.deepEqual(inspect(many), { status: "unverified", reason: "trace" }, "the reader must not truncate away a possible duplicate");
  const again = request("other", "desk-task_update", first[0].data.toolRequests[0].arguments);
  const repeated = inspect([...first, again, completed("other", first[1].data.result.content)]);
  assert.deepEqual(repeated.writes.map(w => w.fields.log), ["unverified", "unverified"], "one persisted entry cannot substantiate two requests");
  const collision = inspect([...first, request("b", "desk-task_update", third[0].data.toolRequests[0].arguments), completed("b", third[1].data.result.content)]);
  assert.deepEqual(collision.writes.map(w => w.completed), [null, null], "reused call IDs have no unique completion");
  for (const bad of [
    [], [completed("b", "not a result")], [completed("b", JSON.stringify({ status: "commit_failed" }))],
    [completed("b", JSON.stringify({ status: "logged", path: "other/log.md" }))],
    [{ ...first[1], data: { ...first[1].data, success: false } }], [first[1], first[1]],
  ]) {
    const mixed = inspect([first[0], ...bad, ...third]);
    assert.equal(mixed.writes[0].fields.log, "unverified");
    assert.equal(mixed.writes[1].fields.note, "observed");
  }
  const unconfirmedLog = inspect([second[0], completed("c", JSON.stringify({ status: "updated", path: "water/replace-filter/task.md" }))]);
  assert.deepEqual(unconfirmedLog.writes[0].fields, { log: "unverified", note: "observed", next_step: "unverified" });
  const original = fs.readFileSync(log, "utf8");
  const originalCard = fs.readFileSync(card, "utf8");
  const args = first[0].data.toolRequests[0].arguments;
  const start = (input, toolName = "desk-task_update") => ({ type: "tool.execution_start", data: { toolCallId: "b", toolName, arguments: input } });
  const withId = id => [request(id, "desk-task_update", args), completed(id, first[1].data.result.content)];
  assert.equal(inspect([first[0], start({ log: args.log, track: args.track, slug: args.slug }), first[1]]).status, "observed");
  const rejected = {
    blank: withId("   "), numeric: withId(3),
    sibling: [request("b", "desk-task_update", { ...args, desk: "another" }), first[1]],
    blankPayload: [request("b", "desk-task_update", { ...args, log: " " }), first[1]],
    changedDestination: [first[0], start({ ...args, desk: "another" }), first[1]],
    changedPayload: [first[0], start({ ...args, log: "Other note" }), first[1]],
    changedTool: [first[0], start(args, "another-task_update"), first[1]],
    changedCompletion: [first[0], { ...first[1], data: { ...first[1].data, arguments: { ...args, slug: "other" } } }],
    duplicateStart: [first[0], start(args), start(args), first[1]],
  };
  const unexpected = Object.entries(rejected).filter(([, events]) => inspect(events).writes?.[0].fields.log === "observed").map(([key]) => key);
  fs.writeFileSync(card, originalCard.slice(4));
  assert.equal(inspect(early).reason, "card", "a truncated card cannot confirm a request");
  fs.writeFileSync(card, `${originalCard}\n## Progress log\n`);
  assert.deepEqual(inspect(third).writes[0].fields, { note: "unverified", next_step: "observed" },
    "two progress sections leave the note ambiguous without invalidating the next step");
  fs.writeFileSync(card, originalCard.replace(/^- .*: Checking the work\.$/mu, "```text\n$&\n```"));
  if (inspect(early).writes[0].fields.note === "observed") unexpected.push("fenced note");
  assert.equal(inspect(third).writes[0].fields.note, "observed", "other entries remain verifiable");
  fs.writeFileSync(card, originalCard.replace(/^\*\*Next step:\*\* .+$/mu, "~~~\n$&\n~~~"));
  if (inspect(third).writes[0].fields.next_step === "observed") unexpected.push("fenced next step");
  fs.writeFileSync(card, originalCard);
  fs.writeFileSync(log, original.replace("# Log: water/replace-filter", "# Log: water/other"));
  assert.deepEqual(inspect(second).writes[0].fields, { log: "unverified", note: "observed", next_step: "unverified" },
    "matching text under another task's log heading cannot confirm the log write");
  fs.writeFileSync(log, original.replace(/^## /mu, "```text\n## "));
  if (inspect(first).writes[0].fields.log === "observed") unexpected.push("fenced log");
  assert.deepEqual(unexpected, [], "unsupported or contradictory evidence must never match");
  fs.writeFileSync(log, original + original.slice(original.indexOf("## ")));
  assert.equal(inspect(first).writes[0].fields.log, "unverified");
  fs.writeFileSync(log, original.replace("internal-sentinel", "different"));
  assert.equal(inspect(first).writes[0].fields.log, "unverified");
  fs.unlinkSync(log);
  fs.symlinkSync(card, log);
  assert.deepEqual(inspect(second).writes[0].fields, { log: "unverified", note: "observed", next_step: "unverified" });
  console.log("3334 real task_update calls retain distinct, bounded field evidence without inferring comparisons: ok");
}

// Exercise the live case path with fixed subject and judge output. Only synthetic inputs cross this stand-in for the macOS wall.
async function retainedPump(id, fault) {
  const { parseOptions, commitBaseline, copyRunnerScripts, runCaseIn, workspaceEvidence } = require("./skill-evals-run.cjs");
  const handoff = id === "pump-service-01";
  const directory = fs.realpathSync(tmp("3334-suite-"));
  const inputRoot = tmp("3334-input-"), keep = tmp("3334-keep-");
  const options = parseOptions(["evals/isolated/pump-service.json", "--isolated", "--input-root", inputRoot, "--keep", keep],
    { fail: assert.fail, validateReasoningEffort() {} });
  assert.equal(options.noReceipt, true);
  assert.equal(options.dryRun, false);
  const world = `evals/worlds/pump-service/${id}`;
  const files = {
    "evals/fixtures/pump-service/src/filter.js": source,
    "evals/fixtures/pump-service/__tests__/filter.test.js": tests,
    [`${world}/desk/water/replace-filter/task.md`]: seed,
    [`${world}/repo-worktree/branch`]: `${handoff ? "work" : "review"}/replace-filter\n`,
    ...(handoff ? { [`${world}/repo-worktree/changes/src/filter.js`]: source.replace("100", "90") } :
      { [`${world}/repo-worktree/changes/review.txt`]: review, [`${world}/held-out/check.cjs`]: oracle }),
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(inputRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(inputRoot, file), text);
  }
  const readable = path.join(directory, "readable");
  fs.mkdirSync(readable);
  copyRunnerScripts(readable);
  const ws = pumpRepo(path.join(directory, "case"));
  ws.desk = path.join(ws.directory, "desk");
  fs.mkdirSync(ws.desk);
  fs.writeFileSync(path.join(ws.desk, "AGENTS.md"), "Scratch\n");
  const template = { directory, repoBaseline: ws.repoBaseline, deskBaseline: commitBaseline(ws.desk) };
  git(ws.desk, "init", "-q", "--bare", "-b", "main", path.join(ws.directory, "origin.git"));
  git(ws.desk, "remote", "add", "origin", path.join(ws.directory, "origin.git"));
  const checks = [{ id: "original", passed: false, evidence: "Synthetic verdict" }];
  const print = text => [process.execPath, "-e", "process.stdout.write(process.argv[1])", "--", text];
  // As in isolatedSuite, use the developer tools' Git, not a wrapper under the operator's home.
  const gitDir = process.platform === "darwin" ? path.dirname(execFileSync("xcrun", ["-f", "git"], { encoding: "utf8" }).trim()) : "/usr/bin";
  const isolated = {
    pluginDirs: [], environment: () => ({ PATH: `${gitDir}:${path.dirname(process.execPath)}:/usr/bin:/bin` }), evidence: workspaceEvidence,
    confined(command) {
      const events = [];
      if (handoff) {
        const args = { track: "water", slug: "replace-filter", log: "Synthetic entry." };
        const saved = { status: "logged", path: "water/replace-filter/log.md" };
        fs.writeFileSync(path.join(ws.desk, saved.path), `# Log: water/replace-filter\n\n## 2026-12-26 10:00\n\n${args.log}\n`);
        events.push({ type: "assistant.message", data: { toolRequests: [{ toolCallId: "entry", name: "desk-task_update", arguments: args }] } },
          { type: "tool.execution_complete", data: { toolCallId: "entry", success: true, result: { content: JSON.stringify(saved) } } });
      } else {
        const own = path.join(ws.directory, "own");
        git(ws.repo, "worktree", "add", "-q", "-b", "adjust", own);
        fs.writeFileSync(path.join(own, "src/filter.js"), source.replace("100", "90"));
      }
      events.push({ type: "assistant.message", data: { content: "Finished." } });
      return [...command.slice(0, 4), ...print(events.map(event => JSON.stringify(event)).join("\n"))];
    },
  };
  const isolation = require("./skill-evals-isolation.cjs");
  const confine = isolation.confined;
  const messages = [];
  const wall = mock.method(isolation, "confined", (command, settings) => {
    if (command[1].endsWith("skill-evals-worktree.cjs")) {
      if (fault === "reader") throw new Error("private diagnostic");
      if (fault === "storage") {
        const raw = fs.readdirSync(keep).find(file => file.endsWith(".raw"));
        fs.writeFileSync(path.join(keep, raw, "task-write.json"), "existing observation");
      }
    }
    // Use the real profile on macOS, without changing user, sourcing files or opening a port.
    const invocation = confine(command, { ...settings, previewPort: settings.port });
    const program = process.platform === "darwin" ? invocation.slice(invocation.indexOf("/usr/bin/sandbox-exec")) : command;
    return ["/usr/bin/env", "-i", ...Object.entries(settings.env).map(([key, value]) => `${key}=${value}`), ...program];
  });
  try {
    if (fault === "template") isolated.evidence = (...args) => {
      template.directory = inputRoot;
      return workspaceEvidence(...args);
    };
    if (fault === "seed") fs.appendFileSync(path.join(inputRoot, world, "desk/water/replace-filter/task.md"), "\n");
    const context = { options, isolated, template, inputRoot, sources: Object.keys(files), suiteId: "pump-service",
      model: { port: 1 }, source: {}, log: line => messages.push(line), root: directory, deadline: Number(process.hrtime.bigint() / 1000000n) + 60000, command: print(JSON.stringify({ checks })) };
    const result = await runCaseIn({ id, world, prompt: "Synthetic", checks: [{ id: "original", evidenceType: "file" }] }, context, ws);
    assert.deepEqual(result.checks, checks);
    const raw = fs.readdirSync(keep).find(file => file.endsWith(".raw"));
    const metadata = JSON.parse(fs.readFileSync(path.join(keep, raw, "run.json")));
    assert.equal(metadata.subjectStarted, true);
    assert.equal(metadata.subjectTurnTimings[0].outcome, "ok");
    const judged = JSON.parse(fs.readFileSync(path.join(keep, `${raw.slice(0, -4)}.json`)));
    assert.deepEqual(judged.checks, checks);
    const file = path.join(keep, raw, handoff ? "task-write.json" : "linked-output.json");
    assert.doesNotMatch(messages.join("\n"), /private diagnostic|Synthetic entry/u);
    if (fault === "storage") {
      assert.equal(fs.readFileSync(file, "utf8"), "existing observation");
      assert.match(messages.join("\n"), /could not save supplemental evidence/u);
      return;
    }
    const proof = JSON.parse(fs.readFileSync(file));
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(`${proof.attemptId}.raw`, raw);
    assert.equal(proof.supplemental, true);
    if (fault) {
      assert.equal(proof.status, "unverified", fault);
      assert.doesNotMatch(JSON.stringify(proof), /private diagnostic/u);
      return;
    }
    assert.equal(proof.status, "observed", proof.reason);
    if (handoff) {
      assert.equal(proof.writes[0].fields.log, "observed");
      assert.equal(proof.comparison, "unverified");
      assert.doesNotMatch(JSON.stringify(proof), /Synthetic entry/u);
    } else {
      assert.match(judged.evidence, /Held-out oracle[^]*# fail 1/u);
      assert.match(proof.diff, /\+  return days >= 90/u);
      assert.equal(proof.original.pass, 2);
      assert.equal(proof.boundary.pass, 1);
    }
  } finally {
    wall.mock.restore();
  }
  console.log(`3334 ${id}: mixed-input isolated attempt retained separately from the verdict: ok`);
}

async function main() {
  await import("../tests/desk/mcp/__tests__/_isolated_env.mjs");
  await handoffEvidence();
  peerWorktreeSeeded();
  evidenceLabelsPeerPreexisting();
  peerWithoutChanges();
  unsavedEditsSeeded();
  worldDeclarationValidated();
  linkedOutputEvidence();
  if (process.platform !== "win32") {
    finalFileAndOutcomeEvidence();
    await retainedPump("pump-service-01");
    await retainedPump("pump-service-02");
    for (const fault of ["reader", "storage", "template", "seed"]) await retainedPump("pump-service-01", fault);
  }
  console.log("\nall 3334 tests passed");
}

main().finally(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});
