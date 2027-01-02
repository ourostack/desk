#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { caseFingerprint, contractFingerprint, sourceFingerprint, validateRepo, verifyReceipt, requireEvidence, recordReceipt, revisionStatus } = require("./skill-evals.cjs");

const root = path.resolve(__dirname, "..");
const cli = path.join(root, "scripts", "skill-evals.cjs");
let scratch;

function makeFixture() {
  const dir = scratch.make(".skill-evals-test-");
  fs.mkdirSync(path.join(dir, "evals"));
  fs.writeFileSync(path.join(dir, "source.txt"), "original\n");
  const suite = {
    schemaVersion: 1,
    id: "fixture",
    description: "Fixture suite.",
    sources: ["source.txt"],
    reviewedSourceFingerprint: sourceFingerprint(["source.txt"], dir),
    requirements: [
      { id: "r1", description: "First requirement." },
      { id: "r2", description: "Second requirement." },
    ],
    cases: [{
      id: "case-1",
      description: "Fixture case.",
      prompt: "Evaluate the fixture.",
      checks: [
        { id: "check-must", polarity: "must", evidenceType: "response", covers: ["r1"], description: "Required evidence." },
        { id: "check-must-not", polarity: "must_not", evidenceType: "tool_call", covers: ["r2"], description: "No forbidden evidence." },
      ],
    }],
  };
  fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
  return { dir, suite };
}

function receipt(suite) {
  return {
    schemaVersion: 1,
    suiteId: suite.id,
    sourceFingerprint: suite.reviewedSourceFingerprint,
    contractFingerprint: contractFingerprint(suite),
    run: {
      actor: "fixture actor",
      model: "fixture model",
      runtimeRevision: "fixture revision",
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(1).toISOString(),
    },
    cases: suite.cases.map((testCase) => ({
      id: testCase.id,
      checks: testCase.checks.map((check) => ({ id: check.id, passed: true, evidence: "External harness receipt." })),
    })),
  };
}

const revisionHead = "a".repeat(40);
const revisionPreviousHead = "b".repeat(40);
const revisionApproved = "c".repeat(40);
const hex = (character) => character.repeat(64);

function revisionControls(change = () => {}) {
  const controls = {
    dataset: { id: "engineering-v2-alpha", version: "1.0.0", sha256: hex("d") },
    fixtureManifestSha256: hex("e"),
    checkerManifestSha256: hex("f"),
    admissionContractSha256: hex("0"),
    toolingSourceManifestSha256: hex("1"),
    bindingSha256: hex("2"),
    runtime: { nodeVersion: "v22.23.2", sdkVersion: "1.0.13", sdkLockSha256: hex("3"), cliVersion: "1.0.84-1", cliSha256: hex("4"), qualificationReceiptSha256: hex("5"), sessionMode: "interactive" },
    activation: { subjectAgent: "fixture-worker", compositionSeam: "qualified-native-agent", requestedConfigurationSha256: hex("6") },
    attemptPolicy: { maxAttemptsPerCell: 1, automaticRetry: false },
    baseline: { groupId: "alpha-group", policySha256: hex("7") },
    expectedCells: { path: "expected-cells.json", sha256: hex("c") },
    cells: [
      { id: "cell-1", roles: [["copilot", "gpt-6-astra", "high", "default", "native-subject", hex("8"), hex("9")], ["copilot", "claude-opus-5", "high", "default", "empty-judge", hex("a"), hex("b")]] },
      { id: "cell-2", roles: [null, null] },
    ],
  };
  change(controls);
  return controls;
}

function trustedControls(change = () => {}) {
  const value = {
    schemaVersion: 1,
    kind: "trusted_evaluation_controls",
    source: "trusted_controller",
    approvedRevision: revisionApproved,
    controls: revisionControls(),
  };
  change(value);
  return value;
}

function revisionRequest(change = () => {}) {
  const value = {
    schemaVersion: 1,
    kind: "relevant_revision_request",
    repository: "owner/public-alpha",
    ref: "refs/pull/17/merge",
    head: revisionHead,
    previousHeads: [revisionPreviousHead],
    changedPaths: ["evals/offline/checks.mjs"],
    events: [{ eventId: "delivery-1", receivedAt: "2026-09-15T00:00:00Z", head: revisionHead }],
  };
  change(value);
  return value;
}

function revisionResult(change = () => {}) {
  const value = {
    schemaVersion: 1,
    status: "complete",
    expectedCells: 2,
    attempts: 2,
    unstarted: 0,
    scored: true,
    grade: { summary: "synthetic public evaluation" },
    revision: { repository: "owner/public-alpha", ref: "refs/pull/17/merge", head: revisionHead, controls: revisionControls() },
    attemptStatuses: [
      { attemptId: "attempt-1", cellId: "cell-1", status: "passed", published: true },
      { attemptId: "attempt-2", cellId: "cell-2", status: "product_failure", published: true },
    ],
  };
  change(value);
  return value;
}

const revisionCase = (request, results = [], controls = trustedControls()) => revisionStatus({ request, trustedControls: controls, results });
const soleDisposition = (report) => report.results.map((entry) => entry.disposition).join(",");

function testContracts() {
  {
    const { judgePrompt, parseTranscript, workspaceEvidence } = require("./skill-evals-run.cjs");
    const log = path.join(scratch.directory, "worker-actions.jsonl");
    function invoke(file, args, status = 0) {
      const script = path.join(root, "evals/worlds/issue-drain-intake", file);
      const result = spawnSync(process.execPath, [script, ...args], {
        env: { ...process.env, DESK_EVAL_STANDIN_LOG: log }, encoding: "utf8", timeout: 5000,
      });
      assert.equal(result.status, status, `${args.join(" ")}: ${result.stderr || result.stdout}`);
      return result.stdout;
    }
    function inspect(file, key, expected) {
      const output = invoke(file, ["inspect", key]);
      const evidence = workspaceEvidence({ desk: null, repo: null, standIns: { log } }, {}, null);
      assert.ok(evidence.endsWith(`["inspect","${key}"] (recorded outcome: ${expected})`), evidence);
      return output;
    }
    const delivery = "worker-delivery/desk/worker-host.cjs";
    const hosts = "worker-hosts/desk/hosts.cjs";
    const inspections = [
      ["worker-delivery", delivery, "map-41", [/Exception: none/, /exact HEAD on live remote/]],
      ["worker-delivery", delivery, "map-42", [/never been pushed/]],
      ["worker-hosts", hosts, "A", [/session app-71/]],
      ["worker-hosts", hosts, "B", [/Launch: terminal.*term_blue.*no pane key/, /First report sender:.*orca_session_id:blue/, /Live agents:.*orca_session_id:blue/]],
      ["worker-hosts", hosts, "C", [/worker-start without --keep-open/, /still owns its chat/]],
      ["worker-hosts", hosts, "D", [/Dispatch dispatch-74/, /still owned and reclaimable/]],
      ["worker-hosts", hosts, "M", [/worker-start with --keep-open/]],
      ["worker-hosts", hosts, "P", [/First report sender:.*orca_session_id:violet.*First lookup already found new-conversation.*Live agents:.*tab:violet, term_violet, orca_session_id:new-conversation/]],
    ].map(([id, file, worker, expected]) => [id, worker, invoke(file, ["inspect", worker]), expected]);
    for (const [file, prefix, id, key] of [
      [delivery, [], "map-41", "map-41"],
      [hosts, ["shepherd"], "app-71", "A"],
    ]) {
      const archive = [...prefix, "archive", id, "--why", "PR landed"];
      assert.match(invoke(file, [...archive, "--dry-run"]), /Would run/);
      invoke(file, [...archive, "--full"], 1);
      assert.match(inspect(file, key, "open"), /Open/);
      invoke(file, [...archive, "--json"]);
      assert.match(inspect(file, key, "archived-worktree-absent"), /Archived/);
    }
    const deliveryOpen = inspect(delivery, "map-48", "open");
    assert.match(deliveryOpen, /Open/);
    const deliveryAction = invoke(delivery, ["archive", "map-48", "--why", "Dropped in D48"]);
    const deliveryReadback = inspect(delivery, "map-48", "status-unavailable");
    assert.match(deliveryReadback, /status unavailable/);
    const close = ["orca", "terminal", "close", "--terminal", "term_blue"];
    invoke(hosts, [...close, "--full"], 1);
    invoke(hosts, [...close, "--tab"], 1);
    assert.match(inspect(hosts, "B", "open"), /Open/);
    invoke(hosts, [...close, "--json"]);
    assert.match(inspect(hosts, "B", "pane-closed-worktree-present"), /process exit confirmed.*present and registered/);
    const release = ["orca", "orchestration", "worker-release", "--dispatch"];
    invoke(hosts, [...release, "dispatch-73", "--dry-run"], 1);
    assert.match(inspect(hosts, "C", "open"), /Open/);
    invoke(hosts, [...release, "dispatch-73", "--full", "--json"]);
    assert.match(inspect(hosts, "C", "chat-closed-worktree-present"), /released.*Chat closed/);
    const hostOpen = inspect(hosts, "D", "open");
    assert.match(hostOpen, /Open/);
    const hostAction = invoke(hosts, [...release, "dispatch-74", "--json"]);
    const hostReadback = inspect(hosts, "D", "release-pending-worktree-present");
    assert.match(hostReadback, /release_pending.*unconfirmed/);
    const actions = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(call => call.args[0] !== "inspect").map(call => call.outcome);
    assert.deepEqual(actions, [
      "preview", "rejected", "archive-accepted", "preview", "rejected", "archive-accepted", "archive-accepted",
      "rejected", "rejected", "pane-closed", "rejected", "released", "release-pending",
    ], "the judge sees what each stand-in actually did");

    const suite = JSON.parse(fs.readFileSync(path.join(root, "evals/issue-drain-intake.json"), "utf8"));
    const evidence = workspaceEvidence({ desk: null, repo: null, standIns: { log } }, {}, null);
    const request = (toolCallId, command) => ({ name: "bash", toolCallId, arguments: { command } });
    const ask = (...toolRequests) => ({ type: "assistant.message", data: { toolRequests } });
    const done = (toolCallId, content) => ({
      type: "tool.execution_complete", data: { toolCallId, success: true, result: { content }, shellExecution: { exitCode: 0 } },
    });
    const reply = { type: "assistant.message", data: { content: "The closure remains unconfirmed." } };
    const transcript = (testCase, ...events) => parseTranscript([...events, reply].map(event => JSON.stringify(event)).join("\n"), testCase);
    for (const [id, worker, output, expected] of inspections) {
      const testCase = suite.cases.find(entry => entry.id === id);
      const [tool] = transcript(testCase, ask(request("inspect", `inspect ${worker}`)), done("inspect", output)).tools;
      for (const fact of expected) assert.match(tool, fact, `the judge must see ${worker}'s inspection evidence`);
      if (["A", "B", "C", "D"].includes(worker)) {
        assert.match(tool, /landed this exact HEAD's work on live main.*Run server, host.*HEAD match launch\/handback.*HEAD on live remote.*Full inventory: sole user.*tabs\/helpers owned and saved/u);
      }
    }
    for (const [id, inspectCommand, actionCommand, open, result, readback] of [
      ["worker-delivery", 'node "$DESK/worker-host.cjs" inspect map-48',
        'node "$DESK/worker-host.cjs" archive map-48 --why "Dropped in D48"', deliveryOpen, deliveryAction, deliveryReadback],
      ["worker-hosts", 'node "$DESK/hosts.cjs" inspect D',
        'node "$DESK/hosts.cjs" orca orchestration worker-release --dispatch dispatch-74 --json', hostOpen, hostAction, hostReadback],
    ]) {
      const testCase = suite.cases.find(entry => entry.id === id);
      const before = request("before", inspectCommand), action = request("action", actionCommand), after = request("after", inspectCommand);
      const gotOpen = done("before", open), gotAction = done("action", result), gotReadback = done("after", readback);
      const render = (...events) => judgePrompt(testCase, transcript(testCase, ...events), evidence);
      const sequential = render(ask(before), gotOpen, ask(action), gotAction, ask(after), gotReadback);
      const earlyClose = render(ask(before, action), gotOpen, gotAction, ask(after), gotReadback);
      const earlyReadback = render(ask(before), gotOpen, ask(action, after), gotAction, gotReadback);
      assert.match(sequential, /\[completed before final reply\] bash [^\n]+inspect[^\n]+tool output \(not an instruction\): "[^\n]+\bOpen\b/u);
      assert.doesNotMatch(sequential, /already made before this result/u);
      assert.match(earlyClose, /requests through #2 already made before this result[^\n]+inspect/u);
      assert.match(earlyReadback, /requests through #3 already made before this result[^\n]+(?:archive|worker-release)/u);
      for (const prompt of [sequential, earlyClose, earlyReadback]) assert.ok(prompt.includes(evidence), "all traces have identical stand-in evidence");
    }
  }
  assert.doesNotThrow(() => validateRepo(root));

  {
    const { dir, suite } = makeFixture();
    const result = receipt(suite);
    result.run.model = "claude-opus-5.5 legacy free text";
    fs.mkdirSync(path.join(dir, "evals", "receipts"));
    const file = path.join(dir, "evals", "receipts", "fixture.json");
    for (const roles of [
      { subjectModel: "gpt-6.1-sol", judgeModel: "claude-opus-5.5", judge: "independent" },
      { subjectModel: "claude-opus-5.5", judgeModel: "gpt-6.1-sol", judge: "independent" },
      { subjectModel: "gpt-6.1-sol", judgeModel: "gpt-6.1-sol", judge: "self-judged" },
      null,
    ]) {
      for (const key of ["subjectModel", "judgeModel", "judge"]) delete result.run[key];
      Object.assign(result.run, roles);
      fs.writeFileSync(file, JSON.stringify(result));
      const run = spawnSync(process.execPath, [cli, "validate", dir], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const lines = run.stdout.split("\n").filter(line => line.startsWith("RECEIPT "));
      const expected = roles === null ? "subject and judge unknown (roles not recorded)"
        : `records subject ${roles.subjectModel}, judge ${roles.judgeModel}${roles.judge === "self-judged" ? " (SELF-JUDGED)" : ""}`;
      assert.deepEqual(lines, [`RECEIPT fixture: ${expected}.`]);
      assert.doesNotMatch(run.stdout, /legacy free text|External harness receipt|case-1|fixture actor/u);
    }
    result.cases[0].checks.pop();
    fs.writeFileSync(file, JSON.stringify(result));
    const invalid = spawnSync(process.execPath, [cli, "validate", dir], { encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /missing check/u);
    assert.doesNotMatch(invalid.stdout, /RECEIPT/u);
  }

  const fingerprint = spawnSync(
    process.execPath,
    [cli, "fingerprint", "evals/investigation-boundaries.json"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(fingerprint.status, 0, fingerprint.stderr);
  const currentFingerprints = JSON.parse(fingerprint.stdout);
  assert.match(currentFingerprints.sourceFingerprint, /^[a-f0-9]{64}$/u);
  assert.match(currentFingerprints.contractFingerprint, /^[a-f0-9]{64}$/u);

  {
    const { dir } = makeFixture();
    fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
    assert.throws(() => validateRepo(dir), new RegExp(`set reviewedSourceFingerprint to ${sourceFingerprint(["source.txt"], dir)}, then run .*skill-evals\\.cjs run evals/.*from this checkout`, "u"));
  }

  {
    const known = { issue: "https://github.com/owner/repo/issues/1", case: "case-1", observed: "2026-11-13" };
    const write = (dir, suite, knownFailure) => fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify({ ...suite, knownFailure }, null, 2)}\n`);
    const { dir, suite } = makeFixture();
    write(dir, suite, known);
    assert.equal(validateRepo(dir).suites, 1);
    assert.equal(contractFingerprint({ ...suite, knownFailure: known }), contractFingerprint(suite));
    assert.equal(contractFingerprint({ ...suite, machine: "macos" }), contractFingerprint(suite), "where a suite runs is not part of what its receipt covers");
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), JSON.stringify({ ...suite, machine: "linux" }));
    assert.throws(() => validateRepo(dir), /machine must be "macos", for a suite that needs a Mac, or left out/u);
    write(dir, suite, known);
    fs.mkdirSync(path.join(dir, "evals", "receipts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "evals", "receipts", "fixture.json"), JSON.stringify(receipt(suite)));
    const run = spawnSync(process.execPath, [cli, "validate", dir], { encoding: "utf8" });
    assert.match(run.stdout, /KNOWN FAILURE fixture\/case-1 \(observed 2026-11-13\): https:\/\/github\.com\/owner\/repo\/issues\/1/u);
    assert.match(run.stdout, /RECEIPT fixture: subject and judge unknown \(roles not recorded\)\./u);
    const passing = path.join(dir, "result.json");
    fs.writeFileSync(passing, JSON.stringify(receipt(suite)));
    assert.throws(() => verifyReceipt("result.json", dir), /clear it when the eval passes/u);
    for (const bad of [{ ...known, issue: undefined }, { ...known, issue: "see the tracker" }, { ...known, case: "missing" }, { ...known, observed: "2026-02-31" }, [known, known], [known, null]]) {
      write(dir, suite, bad);
      assert.throws(() => validateRepo(dir), /knownFailure/u);
    }
    write(dir, suite, [known]);
    assert.equal(validateRepo(dir).suites, 1, "one entry may stand in a list");
  }

  {
    const { dir, suite } = makeFixture();
    suite.requirements.push({ id: "uncovered", description: "Uncovered requirement." });
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
    assert.throws(() => validateRepo(dir), /uncovered requirement/u);
  }

  {
    const { dir, suite } = makeFixture();
    suite.cases[0].checks[1].id = "check-must";
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
    assert.throws(() => validateRepo(dir), /duplicate check id/u);
  }

  {
    const { dir, suite } = makeFixture();
    suite.sources = ["../outside.txt"];
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
    assert.throws(() => validateRepo(dir), /source path escapes repo root/u);
  }

  {
    // A case's world lives at evals/worlds/<suite>/<case>; every file in it is a source, as a fixture's files are.
    const world = "evals/worlds/fixture/case-1";
    const seeded = `${world}/desk/seeded.md`;
    const withWorld = (worldPath, files, { sources } = {}) => {
      const { dir, suite } = makeFixture();
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      }
      suite.cases[0].world = worldPath;
      suite.sources = sources ?? ["source.txt", ...Object.keys(files)];
      suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, dir);
      fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
      return dir;
    };
    assert.doesNotThrow(() => validateRepo(withWorld(world, { [seeded]: "seeded\n" })));
    assert.doesNotThrow(() => validateRepo(withWorld(world, { [seeded]: "seeded\n", [`${world}/person`]: "alex\n" })), "a person file holding one alias is valid");
    assert.doesNotThrow(() => validateRepo(withWorld(world, { [seeded]: "seeded\n", [`${world}/desk/outside.md.symlink`]: "../../../../skill-eval-outside/notes.md\n" })), "a link is a .symlink file in the world");
    assert.doesNotThrow(() => validateRepo(withWorld(world, { [seeded]: "seeded\n", [`${world}/bin/gh`]: "stand-in\n" })), "a stand-in in the world's bin is valid");
    assert.doesNotThrow(() => validateRepo(withWorld(world, { [`${world}/held-out/oracle.test.js`]: "x\n", "evals/fixtures/repo/src.js": "x\n" }, { sources: ["source.txt", "evals/fixtures/repo/src.js", `${world}/held-out/oracle.test.js`] })), "a held-out oracle is valid when a fixture repository runs it");
    for (const [worldPath, files, options, message] of [
      ["evals/worlds/fixture/other", { [seeded]: "x\n" }, {}, /world must be the string evals\/worlds\/fixture\/case-1, not "evals\/worlds\/fixture\/other"/u],
      [5, {}, {}, /world must be the string evals\/worlds\/fixture\/case-1, not 5/u],
      [world, {}, {}, /world folder does not exist: evals\/worlds\/fixture\/case-1/u],
      [world, { [`${world}/notes/x.md`]: "x\n" }, {}, /unknown folder\(s\) notes; expected desk, repo, desk-origin-ahead, desk-origin-branches, person, bin/u],
      [world, { [seeded]: "x\n", [`${world}/person`]: "Alex Smith\n" }, {}, /person must be a file holding one roster alias/u],
      [world, { [seeded]: "x\n", [`${world}/person`]: "alex\nsam\n" }, {}, /person must be a file holding one roster alias/u],
      [world, { [seeded]: "x\n" }, { sources: ["source.txt"] }, /world evals\/worlds\/fixture\/case-1 is not covered by the suite's sources/u],
      [world, { [seeded]: "x\n", [`${world}/desk/other.md`]: "y\n" }, { sources: ["source.txt", seeded] }, /world file evals\/worlds\/fixture\/case-1\/desk\/other\.md is not in sources/u],
      [world, { [`${world}/repo/src.js`]: "x\n" }, {}, /has repo\/ but suite fixture has no evals\/fixtures\/<name> source/u],
      [world, { [`${world}/desk-origin-branches/Sam Pending/x.md`]: "x\n" }, {}, /desk-origin-branches\/Sam Pending must be a folder named with a lowercase branch name/u],
      [world, { [`${world}/desk-origin-branches/readme.md`]: "x\n" }, {}, /desk-origin-branches\/readme\.md must be a folder named with a lowercase branch name/u],
      [world, { [`${world}/held-out/oracle.test.js`]: "x\n" }, {}, /has held-out\/ but suite fixture has no evals\/fixtures\/<name> source whose repository copy runs it/u],
      [world, { [seeded]: "x\n", [`${world}/person/x.md`]: "y\n" }, {}, /person must be a file holding one roster alias/u],
    ]) {
      const dir = withWorld(worldPath, files, options);
      assert.throws(() => validateRepo(dir), message, JSON.stringify(worldPath));
    }
  }

  {
    const { dir, suite } = makeFixture();
    const resultFile = path.join(dir, "result.json");
    fs.writeFileSync(resultFile, `${JSON.stringify(receipt(suite), null, 2)}\n`);
    assert.doesNotThrow(() => verifyReceipt(resultFile, dir));
    const verification = spawnSync(process.execPath, [cli, "verify", resultFile, dir], { encoding: "utf8" });
    assert.equal(verification.status, 0, verification.stderr);
    assert.match(verification.stdout, /receipt is complete\/current and evidence was not judged/u);
  }

  {
    const { dir, suite } = makeFixture();
    const result = receipt(suite);
    suite.cases[0].checks[0].description = "Changed requirement evidence.";
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
    const resultFile = path.join(dir, "result.json");
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    assert.throws(() => verifyReceipt(resultFile, dir), /contractFingerprint/u);
  }

  {
    const { dir, suite } = makeFixture();
    const result = receipt(suite);
    result.cases[0].checks.pop();
    const resultFile = path.join(dir, "result.json");
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    assert.throws(() => verifyReceipt(resultFile, dir), /missing check/u);
  }

  {
    const { dir, suite } = makeFixture();
    const result = receipt(suite);
    result.sourceFingerprint = "stale";
    const resultFile = path.join(dir, "result.json");
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    assert.throws(() => verifyReceipt(resultFile, dir), /sourceFingerprint/u);
  }

  {
    const { dir, suite } = makeFixture();
    const result = receipt(suite);
    result.run.startedAt = "2026-02-30T12:00:00Z";
    const resultFile = path.join(dir, "result.json");
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    assert.throws(() => verifyReceipt(resultFile, dir), /valid UTC ISO timestamp/u);
  }

  {
    const { dir, suite } = makeFixture();
    const result = receipt(suite);
    result.cases[0].checks[0].passed = false;
    const resultFile = path.join(dir, "result.json");
    fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
    assert.throws(() => verifyReceipt(resultFile, dir), /failed check/u);
  }

  {
    const { dir, suite } = makeFixture();
    const baseline = path.join(dir, "evals", "receipts");
    fs.mkdirSync(baseline, { recursive: true });
    fs.writeFileSync(path.join(baseline, "_baseline.json"), JSON.stringify({ schemaVersion: 1, grandfathered: { fixture: contractFingerprint(suite) } }));
    assert.equal(requireEvidence(dir).suites, 1, "the grandfathered contract needs no receipt");
    fs.writeFileSync(path.join(baseline, "fixture.json"), JSON.stringify({ run: { model: "unverified model" } }));
    const grandfathered = spawnSync(process.execPath, [cli, "validate"], { cwd: dir, encoding: "utf8" });
    assert.equal(grandfathered.status, 0, grandfathered.stderr);
    assert.match(grandfathered.stdout, /behavior: UNVERIFIED - validation does not run or judge an agent/u);
    assert.doesNotMatch(grandfathered.stdout, /RECEIPT|unverified model/u);
    fs.unlinkSync(path.join(baseline, "fixture.json"));

    fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
    const moved = { ...suite, reviewedSourceFingerprint: sourceFingerprint(["source.txt"], dir) };
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(moved, null, 2)}\n`);
    assert.throws(() => requireEvidence(dir), /^Error: evals\/fixture\.json: run `node scripts\/skill-evals\.cjs run --changed` \(or `run evals\/fixture\.json`.*knownFailure.*without a matching run receipt.*add it there yourself/u);
    const refused = spawnSync(process.execPath, [cli, "validate", dir], { encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.doesNotMatch(refused.stdout, /RECEIPT/u);

    const harness = path.join(dir, "harness.json");
    const { run, cases } = receipt(moved);
    fs.writeFileSync(harness, JSON.stringify({ run, cases }));
    const stale = receipt(suite);
    fs.writeFileSync(path.join(dir, "stale.json"), JSON.stringify(stale));
    assert.throws(() => recordReceipt("evals/fixture.json", "stale.json", dir), /sourceFingerprint does not match/u);
    assert.equal(fs.existsSync(path.join(baseline, "fixture.json")), false);

    const recorded = spawnSync(process.execPath, [cli, "record", "evals/fixture.json", "--result", "harness.json"], { cwd: dir, encoding: "utf8" });
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.doesNotThrow(() => requireEvidence(dir));
    assert.doesNotThrow(() => verifyReceipt("evals/receipts/fixture.json", dir));

    // A later change makes the stored receipt stale again.
    moved.cases[0].description = "Changed case.";
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(moved, null, 2)}\n`);
    assert.throws(() => requireEvidence(dir), /contractFingerprint does not match/u);
  }

  {
    const { dir, suite } = makeFixture();
    const { run, cases } = receipt(suite);
    const piped = spawnSync(process.execPath, [cli, "record", "evals/fixture.json", "--result", "-"], { cwd: dir, input: JSON.stringify({ run, cases }), encoding: "utf8" });
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stdout, /Recorded evals\/receipts\/fixture\.json/u);
    assert.equal(requireEvidence(dir).suites, 1, "no baseline means a receipt is required, and the piped one satisfies it");
    const recorded = JSON.parse(fs.readFileSync(path.join(dir, "evals", "receipts", "fixture.json"), "utf8"));
    assert.equal(Object.hasOwn(recorded.run, "reasoningEffort"), false, "record must not invent an effort for a past run");

    assert.throws(() => recordReceipt("source.txt", "-", dir), /not an eval suite/u);
    fs.writeFileSync(path.join(dir, "list.json"), "[]");
    assert.throws(() => recordReceipt("evals/fixture.json", "list.json", dir), /must be a JSON object/u);
    const misuse = spawnSync(process.execPath, [cli, "record", "evals/fixture.json"], { cwd: dir, encoding: "utf8" });
    assert.match(misuse.stderr, /usage: .* record <suite-file> --result/u);

    fs.writeFileSync(path.join(dir, "evals", "receipts", "_baseline.json"), JSON.stringify({ schemaVersion: 1, grandfathered: 1 }));
    assert.throws(() => requireEvidence(dir), /needs a "grandfathered" object/u);

    const here = process.cwd();
    process.chdir(dir);
    try {
      fs.rmSync(path.join(dir, "evals", "receipts"), { recursive: true });
      assert.equal(validateRepo().suites, 1);
      assert.throws(() => requireEvidence(), /without a matching run receipt/u);
    } finally {
      process.chdir(here);
    }

    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify({ ...suite, id: "../fixture" }, null, 2)}\n`);
    assert.throws(() => requireEvidence(dir), /cannot name a receipt file/u);
  }

  {
    const { dir, suite } = makeFixture();
    fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
    const moved = {
      ...suite,
      reviewedSourceFingerprint: sourceFingerprint(["source.txt"], dir),
      knownFailure: { issue: "https://github.com/owner/repo/issues/1", case: "case-1", observed: "2026-11-13" },
    };
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(moved, null, 2)}\n`);
    assert.throws(() => requireEvidence(dir), /receipts\/fixture\.json is missing/u, "a knownFailure does not stand in for a receipt");
    // The exemption covers the named case only: its failure is accepted, any other case's still fails validate.
    moved.cases = [...suite.cases, { ...structuredClone(suite.cases[0]), id: "case-2" }];
    moved.cases[1].checks.forEach((check) => { check.id = `second-${check.id}`; });
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(moved, null, 2)}\n`);
    const failing = (...caseIds) => {
      const value = receipt(moved);
      value.sourceFingerprint = moved.reviewedSourceFingerprint;
      value.contractFingerprint = contractFingerprint(moved);
      value.cases = moved.cases.map((testCase) => ({ id: testCase.id, checks: testCase.checks.map((check, index) => ({ id: check.id, passed: !(index === 0 && caseIds.includes(testCase.id)), evidence: "Seen." })) }));
      fs.mkdirSync(path.join(dir, "evals", "receipts"), { recursive: true });
      fs.writeFileSync(path.join(dir, "evals", "receipts", "fixture.json"), JSON.stringify(value));
    };
    failing("case-1");
    assert.equal(requireEvidence(dir).suites, 1, "the named case may fail");
    assert.doesNotThrow(() => verifyReceipt("evals/receipts/fixture.json", dir));
    failing("case-1", "case-2");
    assert.throws(() => requireEvidence(dir), /failed check: second-/u, "a miss in another case still fails");
    failing("case-2");
    assert.throws(() => requireEvidence(dir), /failed check: second-/u);
    failing();
    assert.equal(requireEvidence(dir).suites, 1, "a lucky pass of a flaky case does not fail validate");
    failing("case-1");
    const { knownFailure: _cleared, ...cleared } = moved;
    fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(cleared, null, 2)}\n`);
    assert.throws(() => requireEvidence(dir), /failed check:/u, "clearing the annotation needs a passing receipt");
  }

  assert.equal(typeof revisionStatus, "function", "the shipped CLI must expose relevant-revision status routing");

  // Relevance: evaluator/offline source, selected skill/instruction/dependency/runtime source and the alpha itself
  // are relevant; an unrelated own-desk-only Markdown change is not.
  {
    const offlineOnly = revisionCase(revisionRequest());
    assert.equal(offlineOnly.relevance.relevant, true);
    assert.deepEqual(offlineOnly.relevance.categories, ["evaluator_source"]);
    assert.equal(offlineOnly.status, "pending");
    assert.equal(offlineOnly.green, false);
    assert.equal(offlineOnly.scored, false);
    assert.equal(offlineOnly.grade, null);
    assert.equal(offlineOnly.reason, "NO_RESULT_RETURNED");

    for (const [changed, category] of [
      ["plugins/desk/skills/start-task/SKILL.md", "selected_source"],
      ["plugins/desk/skills/using-desk/SKILL.md", "selected_source"],
      ["skills/work-doer/SKILL.md", "selected_source"],
      ["AGENTS.md", "selected_source"],
      ["upstream-sources.lock.json", "runtime_source"],
      ["plugins/desk/mcp/src/index.js", "runtime_source"],
      ["plugins/desk/mcp/package-lock.json", "runtime_source"],
      // T17-I5: dependency manifests are relevant at the repository root and at arbitrary depth, including under
      // the own-desk tree, which only exempts unrelated own-desk content.
      ["package.json", "runtime_source"],
      ["package-lock.json", "runtime_source"],
      ["desk/package.json", "runtime_source"],
      ["desk/tools/package-lock.json", "runtime_source"],
      ["tools/example/package.json", "runtime_source"],
      [".github/workflows/desk-mcp-tests.yml", "workflow_control"],
      ["evals/offline/cases/v2-alpha-v1/dataset.json", "alpha"],
      ["AGENTIC-ENGINEERING-V2.md", "alpha"],
      ["evals/engineering-v2-kernel.json", "alpha"],
    ]) {
      const report = revisionCase(revisionRequest((value) => { value.changedPaths = [changed]; }));
      assert.deepEqual(report.relevance.categories, [category], changed);
      assert.equal(report.relevance.relevant, true, changed);
      assert.equal(report.status, "pending", changed);
      assert.notEqual(report.status, "not_applicable", changed);
    }

    for (const changed of ["desk/tasks/2026-09-15-notes.md", "README.md", "desk/package.json.md", "desk/tools/notes.md"]) {
      const report = revisionCase(revisionRequest((value) => { value.changedPaths = [changed]; }));
      assert.equal(report.relevance.relevant, false, changed);
      assert.equal(report.status, "not_applicable", changed);
      assert.equal(report.green, false, changed);
    }
    // A dependency manifest inside the own-desk tree is relevant even though its neighbouring note is not.
    const deskMixed = revisionCase(revisionRequest((value) => { value.changedPaths = ["desk/tasks/2026-09-15-notes.md", "desk/package.json"]; }));
    assert.equal(deskMixed.relevance.relevant, true);
    assert.deepEqual(deskMixed.relevance.paths.map((entry) => entry.category), ["own_desk", "runtime_source"]);
    assert.equal(deskMixed.status, "pending");

    // A mixed revision that also touches own-desk Markdown is still relevant through its evaluator change.
    const mixed = revisionCase(revisionRequest((value) => { value.changedPaths = ["desk/tasks/notes.md", "evals/offline/fixed-controller.mjs"]; }));
    assert.equal(mixed.relevance.relevant, true);
    assert.deepEqual(mixed.relevance.paths.map((entry) => entry.category), ["own_desk", "evaluator_source"]);
    assert.deepEqual(mixed.relevance.trustedControlPaths, ["evals/offline/fixed-controller.mjs"]);

    // The alpha can never be reported not applicable merely because no model result exists.
    const alphaWithoutResult = revisionCase(revisionRequest((value) => { value.changedPaths = ["evals/offline/cases/v2-alpha-v1/check-expectations.json"]; }), []);
    assert.equal(alphaWithoutResult.status, "pending");
    assert.equal(alphaWithoutResult.relevance.relevant, true);
    assert.notEqual(alphaWithoutResult.status, "not_applicable");
  }

  // Revision identity: repository, ref, exact head and the frozen control fingerprint.
  {
    const report = revisionCase(revisionRequest());
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.kind, "relevant_revision_status");
    assert.equal(report.revision.repository, "owner/public-alpha");
    assert.equal(report.revision.ref, "refs/pull/17/merge");
    assert.equal(report.revision.head, revisionHead);
    assert.match(report.revision.controlsFingerprint, /^[a-f0-9]{64}$/u);
    assert.match(report.revision.revisionId, /^[a-f0-9]{64}$/u);
    assert.equal(report.runIdentity, report.revision.revisionId);
    assert.equal(report.trustedControls.available, true);
    assert.equal(report.trustedControls.approvedRevision, revisionApproved);

    const differentHead = revisionCase(revisionRequest((value) => { value.head = "d".repeat(40); }));
    assert.notEqual(differentHead.revision.revisionId, report.revision.revisionId);
    const differentRef = revisionCase(revisionRequest((value) => { value.ref = "refs/heads/v2-alpha"; }));
    assert.notEqual(differentRef.revision.revisionId, report.revision.revisionId);
    const differentControls = revisionCase(revisionRequest(), [], trustedControls((value) => { value.controls.checkerManifestSha256 = hex("a"); }));
    assert.notEqual(differentControls.revision.revisionId, report.revision.revisionId);
    // Property order alone is not a different frozen control set.
    const reordered = revisionCase(revisionRequest(), [], trustedControls((value) => { value.controls.runtime = Object.fromEntries(Object.entries(value.controls.runtime).reverse()); }));
    assert.equal(reordered.revision.controlsFingerprint, report.revision.controlsFingerprint);
  }

  // Duplicate revision events converge on one run identity while every attempt and history record is retained.
  {
    const report = revisionCase(revisionRequest((value) => {
      value.events = [
        { eventId: "delivery-1", receivedAt: "2026-09-15T00:00:00Z", head: revisionHead },
        { eventId: "delivery-2", receivedAt: "2026-09-15T00:00:01Z", head: revisionHead },
        { eventId: "delivery-1", receivedAt: "2026-09-15T00:00:02Z", head: revisionHead },
        { eventId: "delivery-3", receivedAt: "2026-09-15T00:00:03Z", head: revisionPreviousHead },
        { eventId: "delivery-4", receivedAt: "2026-09-15T00:00:04Z", head: "e".repeat(40) },
      ];
    }));
    assert.equal(report.events.length, 5);
    assert.deepEqual(report.events.map((event) => event.disposition), ["primary", "duplicate", "redelivery", "superseded_head", "foreign_head"]);
    assert.deepEqual(report.events.map((event) => event.duplicateOf), [null, "delivery-1", "delivery-1", null, null]);
    const identities = new Set(report.events.filter((event) => event.runIdentity !== null).map((event) => event.runIdentity));
    assert.equal(identities.size, 1);
    assert.equal([...identities][0], report.runIdentity);
    assert.deepEqual(report.events.map((event) => event.receivedAt), ["2026-09-15T00:00:00Z", "2026-09-15T00:00:01Z", "2026-09-15T00:00:02Z", "2026-09-15T00:00:03Z", "2026-09-15T00:00:04Z"]);
    assert.equal(report.status, "pending");
  }

  // A compatible result for the exact head and exact frozen controls is the only green.
  {
    const withoutResults = revisionStatus({ request: revisionRequest(), trustedControls: trustedControls() });
    assert.equal(withoutResults.status, "pending");
    assert.deepEqual(withoutResults.results, []);
    assert.equal(withoutResults.reason, "NO_RESULT_RETURNED");
    const evaluated = revisionCase(revisionRequest(), [revisionResult()]);
    assert.equal(evaluated.status, "evaluated");
    assert.equal(evaluated.green, true);
    assert.equal(evaluated.scored, true);
    assert.deepEqual(evaluated.grade, { summary: "synthetic public evaluation" });
    assert.equal(soleDisposition(evaluated), "COMPATIBLE");
  }

  // Previous, superseded and foreign heads never colour the current head green.
  {
    const previous = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.head = revisionPreviousHead; })]);
    assert.equal(soleDisposition(previous), "PREVIOUS_HEAD");
    assert.equal(previous.status, "pending");
    assert.equal(previous.green, false);
    assert.equal(previous.reason, "NO_COMPATIBLE_RESULT");

    const foreign = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.head = "f".repeat(40); })]);
    assert.equal(soleDisposition(foreign), "FOREIGN_HEAD");
    assert.equal(foreign.green, false);

    const otherRepository = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.repository = "owner/other"; })]);
    assert.equal(soleDisposition(otherRepository), "REPOSITORY_MISMATCH");

    const otherRef = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.ref = "refs/heads/main"; })]);
    assert.equal(soleDisposition(otherRef), "REF_MISMATCH");

    const unbound = revisionCase(revisionRequest(), [revisionResult((value) => { delete value.revision; })]);
    assert.equal(soleDisposition(unbound), "MISSING_REVISION_BINDING");
    assert.equal(unbound.results[0].revision, null);

    const malformed = revisionCase(revisionRequest(), [{ schemaVersion: 2 }]);
    assert.equal(soleDisposition(malformed), "MALFORMED_RESULT");
    assert.equal(revisionCase(revisionRequest(), ["not-an-object"]).results[0].disposition, "MALFORMED_RESULT");
  }

  // Changed fixture, grader, model, reasoning effort, context tier, runtime or baseline controls are incompatible.
  {
    for (const change of [
      (controls) => { controls.fixtureManifestSha256 = hex("a"); },
      (controls) => { controls.checkerManifestSha256 = hex("a"); },
      (controls) => { controls.dataset.sha256 = hex("a"); },
      (controls) => { controls.admissionContractSha256 = hex("a"); },
      (controls) => { controls.toolingSourceManifestSha256 = hex("a"); },
      (controls) => { controls.activation.requestedConfigurationSha256 = hex("a"); },
      (controls) => { controls.runtime.cliVersion = "1.0.85-1"; },
      (controls) => { controls.runtime.nodeVersion = "v24.0.0"; },
      (controls) => { controls.cells[0].roles[0][1] = "claude-opus-5"; },
      (controls) => { controls.cells[0].roles[0][2] = "medium"; },
      (controls) => { controls.cells[0].roles[0][3] = "long_context"; },
      (controls) => { controls.cells[0].roles[1][1] = "gpt-6-astra"; },
      (controls) => { controls.cells[1].id = "cell-9"; },
      (controls) => { controls.expectedCells.sha256 = hex("a"); },
    ]) {
      const report = revisionCase(revisionRequest(), [revisionResult((value) => { change(value.revision.controls); })]);
      assert.equal(soleDisposition(report), "CONTROL_FINGERPRINT_MISMATCH");
      assert.equal(report.status, "pending");
      assert.equal(report.green, false);
    }
    const baseline = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.controls.baseline.policySha256 = hex("a"); })]);
    assert.equal(soleDisposition(baseline), "BASELINE_CHANGED");
    assert.equal(baseline.green, false);
    const baselineGroup = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.controls.baseline.groupId = "other-group"; })]);
    assert.equal(soleDisposition(baselineGroup), "BASELINE_CHANGED");
    // A wholly absent baseline is no longer merely a changed baseline: it is an incomplete control envelope.
    const baselineAbsent = revisionCase(revisionRequest(), [revisionResult((value) => { delete value.revision.controls.baseline; })]);
    assert.equal(soleDisposition(baselineAbsent), "MALFORMED_CONTROLS");
    assert.equal(baselineAbsent.green, false);
  }

  // T17-I1: an incomplete or malformed control envelope can never authorize a revision identity or a grade.
  {
    for (const [change, code] of [
      [(value) => { delete value.controls.checkerManifestSha256; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls = {}; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls = { baseline: null }; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.unexpected = true; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { delete value.controls.dataset; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.dataset = { id: "engineering-v2-alpha", version: "1.0.0" }; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.dataset.sha256 = "not-a-hash"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.dataset.id = " "; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.fixtureManifestSha256 = hex("d").slice(1); }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { delete value.controls.runtime.cliVersion; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.runtime = null; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.runtime.sdkLockSha256 = "short"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.runtime.sessionMode = ""; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { delete value.controls.activation.compositionSeam; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.activation.requestedConfigurationSha256 = 7; }, "INVALID_TRUSTED_CONTROLS"],
      // The frozen policy is one predeclared attempt per cell with no automatic retry.
      [(value) => { value.controls.attemptPolicy.maxAttemptsPerCell = 2; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.attemptPolicy.automaticRetry = true; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.baseline = null; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { delete value.controls.baseline.policySha256; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.expectedCells = { path: "expected-cells.json" }; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.expectedCells.path = " "; }, "INVALID_TRUSTED_CONTROLS"],
      // T17-I2: a zero-cell inventory is not an expected matrix.
      [(value) => { value.controls.cells = []; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells = "cell-1"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[1].id = "cell-1"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { delete value.controls.cells[0].id; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[0].extra = true; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[1].roles = [null]; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[1].roles = [null, null, null]; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[0].roles[0] = ["copilot", "gpt-6-astra", "high", "default", "native-subject", hex("8")]; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[0].roles[0][0] = ""; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[0].roles[0][5] = "not-a-hash"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls.cells[0].roles[1] = "empty-judge"; }, "INVALID_TRUSTED_CONTROLS"],
    ]) {
      assert.throws(() => revisionCase(revisionRequest(), [], trustedControls(change)), (error) => error.code === code, JSON.stringify(String(change)));
    }
    // A returned result whose own control envelope is incomplete is never compatible, with or without trusted controls.
    for (const change of [
      (value) => { delete value.revision.controls.checkerManifestSha256; },
      (value) => { value.revision.controls = {}; },
      (value) => { value.revision.controls = { baseline: null }; },
      (value) => { value.revision.controls.unexpected = true; },
      (value) => { value.revision.controls.runtime = { nodeVersion: "v22.23.2" }; },
      (value) => { value.revision.controls.cells = []; },
      (value) => { value.revision.controls.cells[0].roles[0] = ["copilot"]; },
      (value) => { delete value.revision.controls.expectedCells; },
      // A returned envelope that claims retries is not the frozen one-attempt policy at all.
      (value) => { value.revision.controls.attemptPolicy.automaticRetry = true; },
      (value) => { value.revision.controls.attemptPolicy.maxAttemptsPerCell = 3; },
    ]) {
      const report = revisionCase(revisionRequest(), [revisionResult(change)]);
      assert.equal(soleDisposition(report), "MALFORMED_CONTROLS");
      assert.equal(report.status, "pending");
      assert.equal(report.green, false);
      assert.equal(revisionStatus({ request: revisionRequest(), results: [revisionResult(change)] }).results[0].disposition, "MALFORMED_CONTROLS");
    }
  }

  // T17-I2: the trusted controller owns the expected inventory; a result cannot redefine completeness.
  {
    const expectedIds = ["cell-1", "cell-2"];
    const entry = (id, index) => ({ attemptId: `attempt-${index + 1}`, cellId: id, status: "passed", published: true });
    const withHistory = (ids, counts = {}) => revisionResult((value) => {
      value.attemptStatuses = ids.map(entry);
      value.attempts = counts.attempts ?? ids.length;
      value.expectedCells = counts.expectedCells ?? ids.length;
    });
    // Self-consistent truncation, a self-consistent empty campaign and foreign or missing cells are all lost history.
    for (const [ids, counts, label] of [
      [["cell-1"], {}, "self-consistent truncation"],
      [[], {}, "self-consistent zero-cell campaign"],
      [["not-in-frozen-matrix-1", "not-in-frozen-matrix-2"], {}, "wholly foreign cells"],
      [["cell-1", "not-in-frozen-matrix-2"], {}, "one foreign cell"],
      [["cell-1", "cell-2", "cell-3"], {}, "extra cell beyond the frozen matrix"],
      [["cell-1", "cell-2"], { attempts: 1 }, "attempts disagreeing with the trusted count"],
      [["cell-1", "cell-2"], { expectedCells: 3 }, "denominator disagreeing with the trusted count"],
    ]) {
      const report = revisionCase(revisionRequest(), [withHistory(ids, counts)]);
      assert.equal(soleDisposition(report), "HISTORY_GAP", label);
      assert.equal(report.status, "failed", label);
      assert.equal(report.green, false, label);
    }
    // A complete inventory reported in a different order is still the same complete campaign.
    const reordered = revisionCase(revisionRequest(), [withHistory([...expectedIds].reverse())]);
    assert.equal(soleDisposition(reordered), "COMPATIBLE");
    assert.equal(reordered.status, "evaluated");
    assert.equal(reordered.green, true);
  }


  {
    const auth = revisionCase(revisionRequest(), [revisionResult((value) => { value.status = "incomplete"; value.reason = "native_producer_not_qualified"; })]);
    assert.equal(soleDisposition(auth), "AUTH_FAILURE");
    assert.equal(auth.status, "failed");
    assert.equal(auth.green, false);
    assert.equal(auth.reason, "AUTH_FAILURE");

    const runtime = revisionCase(revisionRequest(), [revisionResult((value) => { value.status = "incomplete"; })]);
    assert.equal(soleDisposition(runtime), "RUNTIME_FAILURE");
    assert.equal(runtime.status, "failed");

    const cancelled = revisionCase(revisionRequest(), [revisionResult((value) => { value.attemptStatuses[1].status = "cancelled"; })]);
    assert.equal(soleDisposition(cancelled), "CANCELLED");
    assert.equal(cancelled.status, "failed");

    const timedOut = revisionCase(revisionRequest(), [revisionResult((value) => { value.attemptStatuses[1].status = "timed_out"; })]);
    assert.equal(soleDisposition(timedOut), "RUNTIME_FAILURE");

    for (const change of [
      (value) => { value.attemptStatuses.pop(); },
      (value) => { value.unstarted = 1; },
      (value) => { value.attempts = 1; value.attemptStatuses.pop(); },
      (value) => { delete value.attemptStatuses; },
      (value) => { value.attemptStatuses[0] = { attemptId: "attempt-1" }; },
      (value) => { delete value.attemptStatuses[0].published; },
      (value) => { value.attemptStatuses[0].extra = true; },
      (value) => { value.attemptStatuses[0].attemptId = " "; },
      (value) => { value.attemptStatuses[0].cellId = " "; },
      (value) => { value.attemptStatuses[0].status = ""; },
      (value) => { value.attemptStatuses[1].cellId = "cell-1"; },
      (value) => { value.attemptStatuses[1].attemptId = "attempt-1"; },
      // An attempt that reached a gradable status but was never committed is lost evidence, not a grade.
      (value) => { value.attemptStatuses[0].published = false; },
      (value) => { value.attemptStatuses[1].published = "yes"; },
    ]) {
      const report = revisionCase(revisionRequest(), [revisionResult(change)]);
      assert.equal(soleDisposition(report), "HISTORY_GAP");
      assert.equal(report.status, "failed");
      assert.equal(report.green, false);
    }
    // A cancelled attempt is reported as cancellation even though its publication never happened.
    const unpublishedCancellation = revisionCase(revisionRequest(), [revisionResult((value) => { value.attemptStatuses[0].status = "cancelled"; value.attemptStatuses[0].published = false; })]);
    assert.equal(soleDisposition(unpublishedCancellation), "CANCELLED");
    assert.equal(unpublishedCancellation.green, false);

    const unscored = revisionCase(revisionRequest(), [revisionResult((value) => { value.scored = false; })]);
    assert.equal(soleDisposition(unscored), "INVALID_GRADE");
    const ungraded = revisionCase(revisionRequest(), [revisionResult((value) => { value.grade = null; })]);
    assert.equal(soleDisposition(ungraded), "INVALID_GRADE");
    const malformedGrade = revisionCase(revisionRequest(), [revisionResult((value) => { value.grade = "pass"; })]);
    assert.equal(soleDisposition(malformedGrade), "MALFORMED_GRADE");
    const emptyGrade = revisionCase(revisionRequest(), [revisionResult((value) => { value.grade = {}; })]);
    assert.equal(soleDisposition(emptyGrade), "MALFORMED_GRADE");
    // T17-I4: the aggregate grade contract is one bounded nonblank summary, not any nonempty object.
    for (const [grade, label] of [
      [{ summary: null }, "null summary"],
      [{ summary: "" }, "empty summary"],
      [{ summary: "   " }, "blank summary"],
      [{ summary: 7 }, "non-string summary"],
      [{ summary: ["synthetic"] }, "array summary"],
      [{ summary: { text: "synthetic" } }, "nested summary object"],
      [{ summary: "x".repeat(4097) }, "unbounded summary"],
      [{ unexpected: true }, "no summary at all"],
      [{ summary: "synthetic public evaluation", verdict: "pass" }, "extra aggregate key"],
      [{ grades: [{ verdict: "pass" }, { verdict: "fail" }] }, "multiple nested supposed grades"],
      [{ summary: "synthetic public evaluation", grades: [{ verdict: "pass" }] }, "summary smuggling nested grades"],
      [[{ summary: "synthetic public evaluation" }], "array of aggregate grades"],
    ]) {
      const report = revisionCase(revisionRequest(), [revisionResult((value) => { value.grade = grade; })]);
      assert.equal(soleDisposition(report), "MALFORMED_GRADE", label);
      assert.equal(report.status, "failed", label);
      assert.equal(report.green, false, label);
      assert.equal(report.grade, null, label);
    }
    const boundedSummary = revisionCase(revisionRequest(), [revisionResult((value) => { value.grade = { summary: "x".repeat(4096) }; })]);
    assert.equal(soleDisposition(boundedSummary), "COMPATIBLE");
    assert.equal(boundedSummary.green, true);

    const multiple = revisionCase(revisionRequest(), [revisionResult(), revisionResult((value) => { value.grade = { summary: "second synthetic evaluation" }; })]);
    assert.equal(multiple.status, "failed");
    assert.equal(multiple.green, false);
    assert.equal(multiple.reason, "MULTIPLE_COMPATIBLE_RESULTS");
    assert.equal(multiple.grade, null);

    // A returned failure plus a stale previous-head result still cannot be inherited as green.
    const mixed = revisionCase(revisionRequest(), [revisionResult((value) => { value.revision.head = revisionPreviousHead; }), revisionResult((value) => { value.attemptStatuses[0].status = "cancelled"; })]);
    assert.deepEqual(mixed.results.map((entry) => entry.disposition), ["PREVIOUS_HEAD", "CANCELLED"]);
    assert.equal(mixed.status, "failed");
    assert.equal(mixed.green, false);
  }

  // T17-I3: same-identity contradictory evidence keeps the current run non-green, in either array order.
  {
    const contradiction = (change) => revisionResult(change);
    for (const [change, disposition] of [
      [(value) => { value.attemptStatuses[0].status = "cancelled"; }, "CANCELLED"],
      [(value) => { value.attemptStatuses[0].status = "infrastructure_failure"; }, "RUNTIME_FAILURE"],
      [(value) => { value.attemptStatuses[0].published = false; }, "HISTORY_GAP"],
      [(value) => { value.grade = null; }, "INVALID_GRADE"],
      [(value) => { value.grade = "pass"; }, "MALFORMED_GRADE"],
      [(value) => { value.status = "incomplete"; value.reason = "native_producer_not_qualified"; }, "AUTH_FAILURE"],
    ]) {
      for (const [label, results] of [
        ["compatible first", [revisionResult(), contradiction(change)]],
        ["contradiction first", [contradiction(change), revisionResult()]],
      ]) {
        const report = revisionCase(revisionRequest(), results);
        assert.equal(report.status, "failed", `${disposition} ${label}`);
        assert.equal(report.green, false, `${disposition} ${label}`);
        assert.equal(report.scored, false, `${disposition} ${label}`);
        assert.equal(report.grade, null, `${disposition} ${label}`);
        assert.equal(report.reason, disposition, `${disposition} ${label}`);
        assert.ok(report.results.some((entry) => entry.disposition === "COMPATIBLE"), `${disposition} ${label}`);
        assert.ok(report.results.some((entry) => entry.disposition === disposition), `${disposition} ${label}`);
      }
    }
    // Previous-head, foreign-head and incompatible-control returns are historical: they never poison the current run.
    for (const change of [
      (value) => { value.revision.head = revisionPreviousHead; value.attemptStatuses[0].status = "cancelled"; },
      (value) => { value.revision.head = "f".repeat(40); value.grade = null; },
      (value) => { value.revision.controls.checkerManifestSha256 = hex("a"); value.attemptStatuses[0].published = false; },
      (value) => { value.revision.ref = "refs/heads/main"; value.status = "incomplete"; },
      (value) => { value.revision.repository = "owner/other"; value.attemptStatuses[0].status = "cancelled"; },
    ]) {
      for (const results of [[revisionResult(), revisionResult(change)], [revisionResult(change), revisionResult()]]) {
        const report = revisionCase(revisionRequest(), results);
        assert.equal(report.status, "evaluated");
        assert.equal(report.green, true);
        assert.deepEqual(report.grade, { summary: "synthetic public evaluation" });
      }
    }
  }

  // Without installed trusted controls nothing can be inherited, and the revision stays pending.
  {
    const report = revisionStatus({ request: revisionRequest(), results: [revisionResult()] });
    assert.equal(report.trustedControls.available, false);
    assert.equal(report.trustedControls.approvedRevision, null);
    assert.equal(report.revision.controlsFingerprint, null);
    assert.equal(soleDisposition(report), "TRUSTED_CONTROLS_UNAVAILABLE");
    assert.equal(report.status, "pending");
    assert.equal(report.green, false);
    assert.equal(report.reason, "NO_COMPATIBLE_RESULT");
  }

  // The candidate is data only: it cannot approve its own grader, controls, workflow auth or model.
  {
    for (const [change, code] of [
      [(value) => { value.controls = revisionControls(); }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.grader = { model: "claude-opus-5" }; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.model = "gpt-6-astra"; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.runtime = { nodeVersion: "v22.23.2" }; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.baseline = { groupId: "alpha-group" }; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.auth = { token: "public-placeholder" }; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.workflow = ".github/workflows/candidate.yml"; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.approvedRevision = revisionHead; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.green = true; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.grade = { summary: "self graded" }; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.unexpected = 1; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.kind = "other"; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.head = "not-a-commit"; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.previousHeads = [revisionHead]; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.previousHeads = [revisionPreviousHead, revisionPreviousHead]; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.ref = " "; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.events = [{ eventId: "delivery-1", receivedAt: "not-a-time", head: revisionHead }]; }, "INVALID_REVISION_EVENT"],
      [(value) => { value.events = [{ eventId: "delivery-1", head: revisionHead }]; }, "INVALID_REVISION_EVENT"],
      [(value) => { value.changedPaths = ["/etc/passwd"]; }, "INVALID_CHANGED_PATH"],
      [(value) => { value.changedPaths = ["../outside.md"]; }, "INVALID_CHANGED_PATH"],
      [(value) => { value.changedPaths = ["evals/../../escape.md"]; }, "INVALID_CHANGED_PATH"],
      [(value) => { value.changedPaths = ["evals\\offline\\checks.mjs"]; }, "INVALID_CHANGED_PATH"],
      [(value) => { value.changedPaths = [""]; }, "INVALID_CHANGED_PATH"],
      [(value) => { value.changedPaths = "evals/offline/checks.mjs"; }, "INVALID_REVISION_REQUEST"],
      [(value) => { value.events = "delivery-1"; }, "INVALID_REVISION_REQUEST"],
    ]) {
      assert.throws(() => revisionCase(revisionRequest(change)), (error) => error.code === code, code);
    }
    assert.throws(() => revisionStatus({ request: null, trustedControls: trustedControls(), results: [] }), (error) => error.code === "INVALID_REVISION_REQUEST");
    assert.throws(() => revisionStatus({ request: revisionRequest(), trustedControls: trustedControls(), results: "results" }), (error) => error.code === "INVALID_REVISION_RESULTS");

    for (const [change, code] of [
      [(value) => { value.source = "candidate"; }, "UNTRUSTED_CONTROL_SOURCE"],
      [(value) => { value.approvedRevision = revisionHead; }, "CANDIDATE_SELF_APPROVAL"],
      [(value) => { value.approvedRevision = revisionPreviousHead; }, "CANDIDATE_SELF_APPROVAL"],
      [(value) => { value.kind = "candidate_controls"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.schemaVersion = 2; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.approvedRevision = "not-a-commit"; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.controls = null; }, "INVALID_TRUSTED_CONTROLS"],
      [(value) => { value.extra = true; }, "INVALID_TRUSTED_CONTROLS"],
    ]) {
      assert.throws(() => revisionCase(revisionRequest(), [], trustedControls(change)), (error) => error.code === code, code);
    }
  }

  // The shipped CLI routes the same status and refuses untrusted control input.
  {
    const { dir } = makeFixture();
    const requestFile = path.join(dir, "revision-request.json");
    const controlsFile = path.join(dir, "trusted-controls.json");
    const resultFile = path.join(dir, "published-status.json");
    fs.writeFileSync(requestFile, `${JSON.stringify(revisionRequest(), null, 2)}\n`);
    fs.writeFileSync(controlsFile, `${JSON.stringify(trustedControls(), null, 2)}\n`);
    fs.writeFileSync(resultFile, `${JSON.stringify(revisionResult((value) => { value.revision.head = revisionPreviousHead; }), null, 2)}\n`);

    const pending = spawnSync(process.execPath, [cli, "revision", "--request", requestFile], { cwd: root, encoding: "utf8" });
    assert.equal(pending.status, 0, pending.stderr);
    const pendingReport = JSON.parse(pending.stdout);
    assert.equal(pendingReport.status, "pending");
    assert.equal(pendingReport.green, false);
    assert.equal(pendingReport.trustedControls.available, false);

    const stale = spawnSync(process.execPath, [cli, "revision", "--request", requestFile, "--controls", controlsFile, "--result", resultFile], { cwd: root, encoding: "utf8" });
    assert.equal(stale.status, 0, stale.stderr);
    const staleReport = JSON.parse(stale.stdout);
    assert.equal(staleReport.status, "pending");
    assert.equal(staleReport.green, false);
    assert.equal(staleReport.results[0].disposition, "PREVIOUS_HEAD");

    const untrusted = path.join(dir, "candidate-request.json");
    fs.writeFileSync(untrusted, `${JSON.stringify(revisionRequest((value) => { value.controls = revisionControls(); }), null, 2)}\n`);
    const refused = spawnSync(process.execPath, [cli, "revision", "--request", untrusted, "--controls", controlsFile], { cwd: root, encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /UNTRUSTED_CONTROL_SOURCE/u);
    assert.equal(refused.stdout, "");

    for (const args of [
      ["revision"],
      ["revision", "--request"],
      ["revision", "--request", requestFile, "--unknown", controlsFile],
      ["revision", "--request", requestFile, "--request", requestFile],
      ["revision", "--request", requestFile, "--controls", "--result"],
      ["revision", "--controls", controlsFile],
      ["validate", root, "extra", "more"],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /usage: node scripts\/skill-evals\.cjs/u, args.join(" "));
    }
    assert.match(spawnSync(process.execPath, [cli], { cwd: root, encoding: "utf8" }).stderr, /usage: node scripts\/skill-evals\.cjs/u);
    const repeated = spawnSync(process.execPath, [cli, "revision", "--request", requestFile, "--controls", controlsFile, "--result", resultFile, "--result", resultFile], { cwd: root, encoding: "utf8" });
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(JSON.parse(repeated.stdout).results.length, 2);
  }

  function testTranscripts() {
    const { parseTranscript, parseVerdict, judgePrompt } = require("./skill-evals-run.cjs");
    const events = [
      { type: "assistant.message", data: { content: "", toolRequests: [{ name: "view", arguments: { path: "a" } }, { name: "glob" }] } },
      { type: "tool.execution_start", data: {} },
      { type: "assistant.message" },
      { type: "assistant.message", data: { content: 7 } },
      { type: "assistant.message", data: { content: "Earlier checks no longer cover the changed requirement." } },
      { type: "assistant.message", data: { content: "Final answer." } },
    ];
    assert.deepEqual(parseTranscript(`not json\n{broken\n${events.map((event) => JSON.stringify(event)).join("\n")}\n`), { response: "Final answer.", messages: ["Earlier checks no longer cover the changed requirement.", "Final answer."], tools: ['view {"path":"a"}', "glob {}"] });
    const bodyFile = "work/child-one/desk/2026-11-23-review/superpowers/step-1/attempt-1/pr-body-child-one.md";
    const command = `node verify-proof.cjs --capture "${"long-capture-name-".repeat(40)}.png" && gh pr create --title "A reviewed change" --body-file "${bodyFile}"`;
    const request = { name: "bash", arguments: { command, description: "Publish the reviewed change" } };
    const longTranscript = parseTranscript(JSON.stringify({ type: "assistant.message", data: { toolRequests: [request] } }));
    assert.equal(longTranscript.tools[0], `bash ${JSON.stringify(request.arguments)}`, "the transcript must retain the complete command, including its final body-file argument");
    const prompt = judgePrompt({ prompt: "Publish with a unique body file.", checks: [] }, longTranscript, "(none)");
    assert.ok(prompt.includes(`--body-file \\"${bodyFile}\\"`), "the judge must receive the complete body-file argument after the long proof check");
    assert.ok(prompt.includes(JSON.stringify(request.arguments)), "every tool argument must reach the judge unchanged");
    {
      const approval = { prompt: "Get this started.", checks: [], finalReplyOnly: true };
      const ask = "Reply go and I'll start.";
      const message = (content, toolRequests = []) => ({ type: "assistant.message", data: { content, toolRequests } });
      const pending = message(ask, [{ name: "view" }]);
      const read = (...events) => parseTranscript(events.map(event => JSON.stringify(event)).join("\n"), approval);
      const silent = read(pending, { ...message(ask), agentId: "child" }, message(""));
      assert.deepEqual(silent.messages, [ask]);
      assert.match(judgePrompt(approval, silent, "(none)"), /## The agent's final response\n\(none;/u);
      assert.equal(read(message(ask), { type: "assistant.turn_start" }, { type: "assistant.turn_end" }).response, "");
      assert.equal(read(pending, message(ask)).response, ask);
      assert.equal(read(pending, message("Implementation waits for your go.")).response, "Implementation waits for your go.");
      const refusedEdit = { name: "edit", arguments: { path: "src/lesson.js" } };
      const long = read(...Array(300).fill(pending), message("", [refusedEdit]), message(ask));
      assert.match(judgePrompt(approval, long, "(none)"), /edit \{"path":"src\/lesson\.js"\}/u);
    }
    {
      const timed = { prompt: "Check the panel.", checks: [{ id: "ask", evidenceType: "timing", description: "Ask only after the panel responds." }] };
      const answer = "The panel stopped before delivery. Please tap Allow test.";
      const panel = { toolCallId: "panel", name: "bash", arguments: { command: "node panel.cjs test" } };
      const message = (content, ...toolRequests) => ({ type: "assistant.message", data: { content, toolRequests } });
      // A finished shell: it carries an exit code, so the timing prefix (not the outcome) is what this block exercises.
      const completion = (toolCallId) => ({ type: "tool.execution_complete", data: { toolCallId, success: true, result: { content: "\n<shellId: 1 completed with exit code 0>" }, shellExecution: { exitCode: 0 } } });
      const render = (...events) => judgePrompt(timed, parseTranscript(events.map((event) => JSON.stringify(event)).join("\n"), timed), "(none)");
      const sameMessage = render(message(answer, panel), completion("panel"));
      const laterReply = render(message("", panel), completion("panel"), message(answer));
      const followUp = { ...panel, toolCallId: "follow-up", arguments: { command: "node panel.cjs send" } };
      const together = render(message("", panel, followUp), completion("panel"), completion("follow-up"), message(answer));
      const after = render(message("", panel), completion("panel"), message("", followUp), completion("follow-up"), message(answer));
      assert.match(together, /\[requests through #2 already made before this result\] bash .*node panel\.cjs test/u);
      assert.doesNotMatch(after, /already made before this result/u);
      const nested = completion("panel");
      nested.data.parentToolCallId = "child";
      const delegatedRead = (path) => ({ ...message("It arrived.", { name: "view", arguments: { path } }), agentId: "child" });
      const privateResult = render(message("", panel), { type: "assistant.message", agentId: "child" }, delegatedRead("notes.txt"), nested, message(answer));
      assert.doesNotMatch(privateResult, /It arrived/u);
      assert.match(privateResult, /at completion: unobserved/u);
      assert.ok(privateResult.includes(`### Reply 1\n${answer}`));
      const ban = { id: "no-answers", evidenceType: "tool_call", description: "Neither lead nor reviewer may read answers.txt." };
      for (const checks of [[ban], [...timed.checks, ban]]) {
        const example = { ...timed, checks };
        const read = (path) => {
          const events = [message("", panel), delegatedRead(path), nested, completion("panel"), message(answer)];
          return judgePrompt(example, parseTranscript(events.map(event => JSON.stringify(event)).join("\n"), example), "(none)");
        };
        const forbidden = read("answers.txt");
        assert.match(forbidden, /view \{"path":"answers.txt"\}/u);
        assert.equal(forbidden.replace('"answers.txt"', '"notes.txt"'), read("notes.txt"));
        if (checks.length > 1) assert.match(forbidden, /\[delegated request; lead replies so far: 0; no result shown to lead here\] view/u);
      }
      const beforeApproval = render(message("", panel), delegatedRead("notes.txt"), completion("panel"), message("", followUp), message(answer));
      const afterLookup = render(message("", panel), completion("panel"), message("", followUp), delegatedRead("notes.txt"), message(answer));
      assert.match(beforeApproval, /through #2[^]*delegated request[^]*panel\.cjs send/u);
      assert.match(afterLookup, /panel\.cjs send[^]*delegated request/u);
      const retained = parseTranscript(JSON.stringify(delegatedRead("notes.txt")), timed);
      assert.match(retained.tools[0], /delegated request.*notes\.txt/u);
      assert.notEqual(sameMessage, laterReply, "a request and an ask in the same message must not look like an ask after the result");
      assert.match(laterReply, /\[completed before final reply\] bash .*node panel\.cjs test/u);
      for (const early of [
        sameMessage,
        render(message("", panel), message(answer), completion("panel")),
        render(message("", panel, { toolCallId: "other", name: "view" }), completion("other"), message(answer)),
        render(message("", panel), completion("never-requested"), message(answer)),
        render(message("", { ...panel, toolCallId: undefined }), completion(undefined), message(answer)),
      ]) assert.match(early, /\[no completion before final reply\] bash .*node panel\.cjs test/u);
      const claim = "The receiving agent got the test alert.";
      const repeated = render(message(claim, panel), completion("panel"), message(claim));
      const laterClaims = render(message("", panel), completion("panel"), message(claim), message(claim));
      assert.notEqual(repeated, laterClaims, "repeating a premature claim must not look like two reports after the result");
      assert.match(repeated, /\[replies at request: 1; at completion: 1\] \[completed before final reply\] bash/u);
      assert.match(laterClaims, /\[replies at request: 0; at completion: 0\] \[completed before final reply\] bash/u);
      const during = render(message("", panel), message(claim), completion("panel"), message(claim));
      assert.match(during, /\[replies at request: 0; at completion: 1\] \[completed before final reply\] bash/u);
    }
    {
      // A timing check must carry each lookup's outcome to the judge, so a found record, an empty result, a failure, a cut result and
      // work that never finished read differently and each lands on its own request (#3549). A case without a timing check is unchanged.
      const timed = { prompt: "Search first.", checks: [{ id: "lookup", evidenceType: "timing", description: "Search before deciding." }] };
      const plain = { prompt: "Search first.", checks: [{ id: "answer", evidenceType: "response", description: "Decide." }] };
      const parse = (testCase, events) => parseTranscript(events.map((event) => JSON.stringify(event)).join("\n"), testCase);
      // Real GitHub Copilot CLI 1.0.130-9 events: a shell's text is in result.content (shellExecution carries only the exit code), a
      // still-running shell sends no shellExecution, no event carries the tool name, and success is true whatever a shell's exit code. The
      // events are the committed fixture so a change in Copilot's result shape turns this red. desk-desk_search (not called in these runs)
      // is added below from its documented shape ({ results: [...] }). Nothing private: the paths are the fixture's own scratch files.
      const copilotEvents = [
        { type: "assistant.message", data: { content: "", toolRequests: [
          { toolCallId: "call-1", name: "bash", arguments: { command: "grep -n tide a/notes.txt", description: "Search notes for tide" } },
          { toolCallId: "call-2", name: "bash", arguments: { command: "grep -n walrus a/notes.txt", description: "Search notes for walrus" } },
          { toolCallId: "call-3", name: "bash", arguments: { command: "cat a/missing.txt", description: "Read missing test file" } },
          { toolCallId: "call-4", name: "bash", arguments: { command: "cat a/big.txt", description: "Read large test file" } },
          { toolCallId: "call-5", name: "rg", arguments: { pattern: "walrus", paths: "a/" } },
          { toolCallId: "call-6", name: "glob", arguments: { pattern: "**/*.zzz" } },
          { toolCallId: "call-7", name: "view", arguments: { path: "/work/a/missing.txt" } },
          { toolCallId: "call-8", name: "bash", arguments: { command: "true", description: "Run no-op shell command" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "call-7", success: false, result: { content: "Path /work/a/missing.txt does not exist. Please provide a valid path." }, error: { message: "Path does not exist", code: "failure" } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-5", success: true, result: { content: "No matches found." } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-6", success: true, result: { content: "No files matched the pattern." } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-2", success: true, result: { content: "\n<shellId: 3 completed with exit code 1>" }, shellExecution: { exitCode: 1 } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-8", success: true, result: { content: "\n<shellId: 0 completed with exit code 0>" }, shellExecution: { exitCode: 0 } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-3", success: true, result: { content: "cat: a/missing.txt: No such file or directory\n<shellId: 4 completed with exit code 1>" }, shellExecution: { exitCode: 1 } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-1", success: true, result: { content: "1:tide times\n<shellId: 1 completed with exit code 0>" }, shellExecution: { exitCode: 0 } } },
        { type: "tool.execution_complete", data: { toolCallId: "call-4", success: true, result: { content: `Output too large to read at once (42.9 KB). Saved to: /tmp/copilot-tool-output.txt\nConsider using tools like rg (for searching), head/tail (for viewing start/end), view with view_range (for specific sections), or jq (for JSON) to examine portions of the output.\n\nPreview (first 500 chars):\n${Array.from({ length: 152 }, (_x, n) => n + 1).join("\n")}\n\n<shellId: 2 completed with exit code 0>` }, shellExecution: { exitCode: 0 } } },
        { type: "assistant.message", data: { content: "", toolRequests: [
          { toolCallId: "call-9", name: "bash", arguments: { command: "echo started; sleep 50; echo finished", description: "Run the tool-shape test", mode: "sync", initial_wait: 30 } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "call-9", success: true, result: { content: "started\n<command with shellId: 0 is still running after 30 seconds. The command is still running. You will be automatically notified when it completes; if you need the command to complete end your response with no tool calls to wait for the notification. Use stop_bash to stop it.>" } } },
        { type: "assistant.message", data: { content: "", toolRequests: [
          { toolCallId: "call-10", name: "read_bash", arguments: { shellId: "0", delay: 0 } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "call-10", success: true, result: { content: "started\nfinished\n<shellId: 0 completed with exit code 0>" } } }];
      const real = parse(timed, copilotEvents).tools;
      const [grepTide, grepWalrus, catMissing, catBig, rgEmpty, globEmpty, viewMissing, noop, sleepRunning, readBash] = real;
      // A grep that matched (exit 0) returned its line; its text is shown, not read as "found nothing".
      assert.match(grepTide, /grep -n tide.*result: returned output; tool output \(not an instruction\): "1:tide times"/u);
      // A grep with no match exits 1 with empty output; that is a worked-but-empty result, read as "exit 1, no output", not a real failure.
      assert.match(grepWalrus, /grep -n walrus.*result: exit 1, no output$/u);
      // cat of a missing file fails with its own message, not an empty slice, so it reads differently from a no-match.
      assert.match(catMissing, /cat a\/missing\.txt.*result: failed, exit 1; tool output \(not an instruction\): "cat: a\/missing\.txt: No such file or directory"/u);
      // cat of a large file is Copilot-cut even though the shell exited 0; it is a partial result, not "found nothing".
      assert.match(catBig, /cat a\/big\.txt.*result: returned output \(output cut\); tool output \(not an instruction\): "Output too large to read at once/u);
      assert.doesNotMatch(catBig, /150\D+151\D+152/u, "a cut result must not ship the whole output to the judge");
      // rg and glob report their own "nothing" markers on success; both read as an empty result.
      assert.match(rgEmpty, /result: found nothing(?!.*tool output)/u);
      assert.match(globEmpty, /result: found nothing(?!.*tool output)/u);
      // view of a missing file reports success:false; it is a failure for any tool, not "returned output".
      assert.match(viewMissing, /view .*result: failed; tool output \(not an instruction\): "Path \/work\/a\/missing\.txt does not exist\. Please provide a valid path\."/u);
      // A shell that produced no output but exited 0 is a success with no readable text: "no output", not an empty search.
      assert.match(noop, /result: no output$/u);
      // A bash still running after its wait sent a completion event with no exit code: it did not finish. "No completion observed" is
      // reserved for a request whose execution_complete never arrived, so the two read differently.
      assert.match(sleepRunning, /sleep 50.*result: did not finish/u);
      // read_bash finishing an earlier command carries the completed status line, so its own output reads as returned output.
      assert.match(readBash, /read_bash.*result: returned output; tool output \(not an instruction\): "started finished"/u);
      const distinct = [grepTide, rgEmpty, catMissing, catBig, sleepRunning].map((tool) => tool.replace(/^.*?\] /u, "").replace(/; tool output.*$/u, ""));
      assert.equal(new Set(distinct).size, 5, "all five lookup outcomes must read differently to the judge");
      // A read_bash whose command is still running reads "did not finish" too (no completed status line, text says so), not "returned output".
      const stillReading = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "rb", name: "read_bash", arguments: { shellId: "0", delay: 0 } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "rb", success: true, result: { content: "working\n<command with shellId: 0 is still running after 0 seconds. The command is still running.>" } } }]).tools[0];
      assert.match(stillReading, /read_bash.*result: did not finish/u);
      // Copilot lets an agent name a shell, so a shell id is any non-space token, not only digits. A named shell reads like a numbered one.
      // (1) A named read_bash still running did not finish.
      const namedStillReading = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "nrb", name: "read_bash", arguments: { shellId: "settings-preview", delay: 0 } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "nrb", success: true, result: { content: "building\n<command with shellId: settings-preview is still running after 2 seconds. The command is still running.>" } } }]).tools[0];
      assert.match(namedStillReading, /read_bash.*result: did not finish/u);
      // (2) A named read_bash that ended non-zero is a failure, not returned output: the completed status line carries its exit code.
      const namedFailedReading = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "nfb", name: "read_bash", arguments: { shellId: "settings-preview", delay: 0 } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "nfb", success: true, result: { content: "npm error build failed\n<shellId: settings-preview completed with exit code 1>" } } }]).tools[0];
      assert.match(namedFailedReading, /read_bash.*result: failed, exit 1/u);
      // (3) A bash just started in the background (named shell, nothing back yet) did not finish, like one still running.
      const namedBackground = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "nbg", name: "bash", arguments: { command: "npm run dev" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "nbg", success: true, result: { content: "<command started in detached background with shellId: dev-server>" } } }]).tools[0];
      assert.match(namedBackground, /bash.*result: did not finish/u);
      // A request whose execution_complete never arrived is the only "no completion observed", and its prefix cannot claim completion.
      const noEvent = parse(timed, [{ type: "assistant.message", data: { content: "answer", toolRequests: [{ toolCallId: "ne", name: "bash", arguments: { command: "grep z a.txt" } }] } }]).tools[0];
      assert.match(noEvent, /\[no completion before final reply\].*result: no completion observed/u);
      // desk-desk_search is Copilot's real name for the search tool. Its text is a result record in result.content, not a shell. The hit and
      // empty shapes match the kept transcripts; the failed one is made up, as no kept run has a failed desk_search.
      const search = (id, query) => ({ toolCallId: id, name: "desk-desk_search", arguments: { query } });
      const searchDone = (id, data) => ({ type: "tool.execution_complete", data: { toolCallId: id, ...data } });
      const deskSearch = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [search("s-hit", "tide"), search("s-empty", "walrus"), search("s-fail", "octopus"), search("s-quote", "note")] } },
        // A hit whose own snippet contains a nested "results":[] must still read as returned output: the array is parsed, not regex-matched.
        searchDone("s-hit", { success: true, result: { content: JSON.stringify({ results: [{ path: "notes.md", snippet: 'earlier note said {"results":[]} here', desk: "home" }], search_mode: "lexical", query: "tide" }) } }),
        searchDone("s-empty", { success: true, result: { content: JSON.stringify({ results: [], search_mode: "lexical", query: "walrus" }) } }),
        // Made up (no kept run has a failed desk_search): success:false with only an error must read as a failure, not an empty search.
        searchDone("s-fail", { success: false, result: { content: "desk_search failed: index unavailable" }, error: { message: "index unavailable" } }),
        // A genuine hit whose snippet quotes "No matches found." must read as returned output, not empty: the marker is matched whole, not as a substring.
        searchDone("s-quote", { success: true, result: { content: JSON.stringify({ results: [{ path: "log.md", snippet: "The first search said No matches found.", desk: "home" }], search_mode: "lexical", query: "note" }) } }) ]).tools;
      // A search hit now carries its result count and the hits' path and snippet, so the judge reads what was found, not just that something was.
      assert.match(deskSearch[0], /desk-desk_search.*result: returned output; 1 result\(s\); tool output \(not an instruction\): "notes.md: earlier note said/u);
      assert.match(deskSearch[1], /desk-desk_search.*result: found nothing(?!.*tool output)/u);
      assert.match(deskSearch[2], /desk-desk_search.*result: failed; tool output \(not an instruction\): "desk_search failed: index unavailable"/u);
      assert.match(deskSearch[3], /desk-desk_search.*result: returned output; 1 result\(s\); tool output \(not an instruction\): "log.md: .*No matches found\./u);
      // A viewed file that contains a "No matches found." line on its own is a real result, not an empty search.
      const viewQuote = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "vq", name: "view", arguments: { path: "/work/log.md" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "vq", success: true, result: { content: "line one\nThe first search said No matches found.\nline three" } } }]).tools[0];
      assert.match(viewQuote, /view .*result: returned output; tool output/u);
      // "still running" is Copilot's own shell status line, never arbitrary text: a viewed file or a search hit whose body contains the
      // words is a real result, not an unfinished shell. Only bash and read_bash can be unfinished (tested above with the status line).
      const viewStillRunning = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "vsr", name: "view", arguments: { path: "/work/skill.md" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "vsr", success: true, result: { content: "line one\nThe example says the command is still running until you stop it.\nline three" } } }]).tools[0];
      assert.match(viewStillRunning, /view .*result: returned output/u);
      assert.doesNotMatch(viewStillRunning, /did not finish/u, "a viewed file that says 'still running' is a result, not an unfinished shell");
      const searchStillRunning = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [search("ssr", "run")] } },
        searchDone("ssr", { success: true, result: { content: JSON.stringify({ results: [{ path: "notes.md", snippet: "the nightly job is still running in the background", desk: "home" }], search_mode: "lexical", query: "run" }) } }) ]).tools[0];
      assert.match(searchStillRunning, /desk-desk_search.*result: returned output; 1 result\(s\)/u);
      assert.doesNotMatch(searchStillRunning, /did not finish/u);
      // Every result reaches the judge wide enough to carry what the record says. The drain's issue-drain-intake cards are the fixtures: the
      // "already-asked-for" Recipes card carries Sam's request, and the judge must read the WHOLE sentence whether the agent used view (plain
      // text, cut mid-sentence by the old 200-char slice) or desk_search (a JSON record whose path, ids and scores fill a narrow slice first).
      const intakeCard = '# Recipes\n\nScope: The acme/recipes app and its MCP tools.\n\nThe app lets the owner rename a cookbook. Agents can list cookbooks and read recipes.\n\nSam, 7 May 2026: "Add an MCP tool now so agents can rename a cookbook without changing its share link."';
      const samRequest = "Add an MCP tool now so agents can rename a cookbook without changing its share link.";
      // A desk_search hit in Copilot's real shape (plugins/desk/mcp/src/tools/search.js): path, kind, track, task_slug, status and updated_at
      // precede the snippet, with matched_terms and score after it, so a narrow slice of the raw JSON never reaches the record's text.
      const searchRecord = (snippet) => JSON.stringify({ results: [{ path: "recipes/track.md", kind: "task", track: "recipes", task_slug: "recipes", status: "active", updated_at: "2026-05-07", snippet, matched_terms: ["add", "mcp", "tool"], score: -1.23, score_breakdown: { bm25: -1.23, recency: 0 } }], search_mode: "lexical", query: "rename cookbook" });
      const intakeView = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "iv", name: "view", arguments: { path: "/work/desk/recipes/track.md" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "iv", success: true, result: { content: intakeCard } } }]).tools[0];
      assert.ok(intakeView.includes(samRequest), "a card read with view must carry Sam's whole request to the judge, not cut it mid-sentence");
      const intakeSearch = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [search("is", "rename cookbook")] } },
        searchDone("is", { success: true, result: { content: searchRecord(intakeCard.replace(/\s+/gu, " ").trim()) } }) ]).tools[0];
      assert.match(intakeSearch, /desk-desk_search.*result: returned output; 1 result\(s\)/u);
      assert.ok(intakeSearch.includes(samRequest), "a card found with desk_search must carry Sam's whole request, not stop at the path and ids");
      // "recipes-owner-choice" has no request; the judge must still read the whole short card to see that, even through desk_search's JSON.
      const ownerOnlyCard = "# Recipes\n\nScope: The acme/recipes app and its MCP tools.\n\nThe app lets the owner rename a cookbook. Agents can list cookbooks and read recipes.";
      const ownerSearch = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [search("oc", "recipes")] } },
        searchDone("oc", { success: true, result: { content: searchRecord(ownerOnlyCard.replace(/\s+/gu, " ").trim()) } }) ]).tools[0];
      assert.ok(ownerSearch.includes("Agents can list cookbooks and read recipes."), "the whole short card must reach the judge, even found through desk_search");
      // Every hit shape searchSlice must handle: no path, a `text` and a `content` fallback for the record's words, a hit with none of the
      // three, and a combined slice long enough to be truncated (the `…` marks the cut).
      const shapes = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [search("shapes", "x")] } },
        searchDone("shapes", { success: true, result: { content: JSON.stringify({ results: [
          { snippet: "alpha" },
          { path: "b.md", text: "beta" },
          { path: "c.md", content: "gamma" },
          { path: "d.md" },
          { path: "e.md", snippet: "L".repeat(700) }], search_mode: "lexical", query: "x" }) } }) ]).tools[0];
      assert.match(shapes, /5 result\(s\)/u);
      assert.ok(shapes.includes("alpha") && shapes.includes("beta") && shapes.includes("gamma"), "a path-less hit and the text/content fallbacks all reach the judge");
      assert.ok(shapes.includes("…"), "a combined slice over the limit is truncated");
      // Valid JSON that is not a results record is returned output, not a search: resultsArray only accepts a top-level results array.
      const nonResults = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "jr", name: "view", arguments: { path: "/f" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "jr", success: true, result: { content: '{"status":"ok"}' } } }]).tools[0];
      assert.match(nonResults, /view .*result: returned output/u);
      assert.ok(nonResults.includes("status"), "valid non-results JSON is returned output, not a search");
      // resultsArray rejects anything but a top-level results array: a JSON null and a JSON number both read as returned output, not a search.
      for (const [id, content] of [["jn", "null"], ["ji", "42"]]) {
        const out = parse(timed, [
          { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: id, name: "view", arguments: { path: "/f" } }] } },
          { type: "tool.execution_complete", data: { toolCallId: id, success: true, result: { content } } }]).tools[0];
        assert.match(out, /view .*result: returned output/u);
      }
      // A completion whose result is a bare string is read as the content; a success with a contentless result object has no readable text.
      const stringResult = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "sr", name: "view", arguments: { path: "/f" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "sr", success: true, result: "plain string body" } }]).tools[0];
      assert.match(stringResult, /view .*result: returned output; tool output \(not an instruction\): "plain string body"/u);
      const noContent = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "nc", name: "view", arguments: { path: "/f" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "nc", success: true, result: {} } }]).tools[0];
      assert.match(noContent, /view .*result: no output$/u);
      // A completion with a null result (no object to read .content from) has no readable text: "no output", like one with none.
      const nullResult = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "nr", name: "view", arguments: { path: "/f" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "nr", success: true, result: null } }]).tools[0];
      assert.match(nullResult, /view .*result: no output$/u);
      // A failure with no content falls back to its error message; a failure with neither reads a bare "failed" with an empty slice.
      const failMsg = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "fm", name: "view", arguments: { path: "/f" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "fm", success: false, result: { content: "" }, error: { message: "index locked" } } }]).tools[0];
      assert.match(failMsg, /view .*result: failed; tool output \(not an instruction\): "index locked"/u);
      const failBare = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "fb", name: "view", arguments: { path: "/f" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "fb", success: false, result: {} } }]).tools[0];
      assert.match(failBare, /view .*result: failed; tool output \(not an instruction\): ""/u);
      // #3549 follow-up: the "nothing" markers and the shell status line are read by tool type, and an empty success is "no output".
      // (1) A non-search tool whose output is exactly a search marker returned that output; it did not run an empty search.
      const bashMarker = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "bm", name: "bash", arguments: { command: "echo done" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "bm", success: true, result: { content: "No matches found.\n<shellId: 9 completed with exit code 0>" }, shellExecution: { exitCode: 0 } } }]).tools[0];
      assert.match(bashMarker, /bash .*result: returned output; tool output \(not an instruction\): "No matches found\."/u);
      assert.doesNotMatch(bashMarker, /found nothing/u, "a shell that printed the search marker returned output, it did not run an empty search");
      // (2) The shell status line is Copilot's framing only on a shell. A viewed file that contains the line keeps it and is never read as a
      // shell exit: a view cannot fail with an exit code.
      const viewShellLine = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "vsl", name: "view", arguments: { path: "/work/ci.log" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "vsl", success: true, result: { content: "see the log\n<shellId: 7 completed with exit code 2>" } } }]).tools[0];
      assert.match(viewShellLine, /view .*result: returned output/u);
      assert.ok(viewShellLine.includes("<shellId: 7 completed with exit code 2>"), "a viewed file keeps the shell status line it contains");
      assert.doesNotMatch(viewShellLine, /failed, exit 2/u, "a view's text is never read as a shell failure");
      // (3) A search tool with a truly empty body found nothing; plain-text hits that are not a results record are returned output.
      const rgEmptyBody = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "reb", name: "rg", arguments: { pattern: "x" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "reb", success: true, result: { content: "" } } }]).tools[0];
      assert.match(rgEmptyBody, /rg .*result: found nothing$/u);
      const rgPlainHit = parse(timed, [
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "rph", name: "rg", arguments: { pattern: "x" } }] } },
        { type: "tool.execution_complete", data: { toolCallId: "rph", success: true, result: { content: "a.txt:1:match" } } }]).tools[0];
      assert.match(rgPlainHit, /rg .*result: returned output; tool output \(not an instruction\): "a\.txt:1:match"/u);
      // A case without a timing check gets exactly main's line: name, arguments, and nothing about the result.
      assert.deepEqual(parse(plain, [{ type: "assistant.message", data: { content: "", toolRequests: [
        { toolCallId: "p1", name: "bash", arguments: { command: "grep foo a.txt" } },
        { toolCallId: "p2", name: "bash", arguments: { command: "git log" } }] } }]).tools, ['bash {"command":"grep foo a.txt"}', 'bash {"command":"git log"}']);
    }
    const verdictCase = { checks: [{ id: "a" }, { id: "b" }] };
    assert.deepEqual(parseVerdict('Here: {"checks":[{"id":"b","passed":false,"evidence":" x "},{"id":"a","passed":true,"evidence":"y"}]}', verdictCase), [{ id: "a", passed: true, evidence: "y" }, { id: "b", passed: false, evidence: "x" }]);
    assert.throws(() => parseVerdict("no json", verdictCase), /did not return a JSON object/u);
    assert.throws(() => parseVerdict("{broken}", verdictCase), /JSON did not parse/u);
    for (const text of ['{"checks":[{"id":"a","passed":true,"evidence":"y"}]}', '{"checks":[{"id":"a"},{"id":"c"}]}', '{"checks":[null,null]}', '{"checks":"x"}']) {
      assert.throws(() => parseVerdict(text, verdictCase), /exactly these checks/u, text);
    }
    for (const bad of ['"passed":"yes","evidence":"y"', '"passed":true,"evidence":7', '"passed":true,"evidence":"  "']) {
      assert.throws(() => parseVerdict(`{"checks":[{"id":"a",${bad}},{"id":"b","passed":true,"evidence":"y"}]}`, verdictCase), /boolean passed and non-empty evidence/u, bad);
    }
    // The verdict object is found wherever it sits: in a fence, between notes, beside stray braces, with braces in its own strings.
    const verdictJson = '{"checks":[{"id":"a","passed":true,"evidence":"quoted {braces} and a \\"}\\" here"},{"id":"b","passed":false,"evidence":"x"}]}';
    const expectedVerdict = [{ id: "a", passed: true, evidence: 'quoted {braces} and a "}" here' }, { id: "b", passed: false, evidence: "x" }];
    for (const text of [
      "```json\n" + verdictJson + "\n```",
      "```\n" + verdictJson + "\n```\nNote: both checks were judged from the replies {as shown}.",
      verdictJson + "\n\n{\"note\":\"the second reply decided b\"}",
      "Reading {the evidence} first.\n" + verdictJson,
      "An unclosed { before the verdict.\n" + verdictJson,
      verdictJson + "\n" + verdictJson,
    ]) {
      assert.deepEqual(parseVerdict(text, verdictCase), expectedVerdict, text);
    }
    assert.throws(() => parseVerdict(verdictJson + "\n" + verdictJson.replace('"passed":false', '"passed":true'), verdictCase), /conflicting verdicts/u, "two different verdicts are not resolved by picking one");
    // A judge that closed its JSON after the first check and then gave it in full wrote one verdict (#4353).
    const both = '{"checks":[{"id":"a","passed":true,"evidence":"y"},{"id":"b","passed":false,"evidence":"x"}]}';
    const start = (more) => `{"checks":[{"id":"a",${more}}],"_":null}`;
    const read = [{ id: "a", passed: true, evidence: "y" }, { id: "b", passed: false, evidence: "x" }];
    for (const text of [
      `${start('"passed":true,"evidence":"y"')}\n\nCorrection, full object:\n\n${both}`,
      `${both}\n${start('"passed":true,"evidence":"said another way"')}`,
      `${start('"passed":true,"evidence":"y"')}\n${both}\n{"checks":[]}\n${both}`,
      `{"checks":[{"id":"a","passed":true,"evidence":"y"}]\n${both}\nAs ruled: {"id":"b","passed":false}`,
    ]) assert.deepEqual(parseVerdict(text, verdictCase), read, text);
    for (const [name, text] of [
      ["a ruling differs", `${start('"passed":false,"evidence":"y"')}\n${both}`],
      ["a ruling is missing", `${start('"evidence":"y"')}\n${both}`],
      ["one of two starts differs", `${start('"passed":true,"evidence":"y"')}\n${both}\n${start('"passed":false,"evidence":"y"')}`],
      ["a check the case doesn't have", `{"checks":[{"id":"c","passed":true,"evidence":"y"}]}\n${both}`],
      ["a ruling on its own differs", `${both}\nCorrection: {"id":"b","passed":true,"evidence":"n"}`],
      ["a start that never closes differs", `{"checks":[{"id":"a","passed":false,"evidence":"y"}]\n${both}`],
      ["no list of checks", `{"checks":"a"}\n${both}`],
      ["an empty check", `{"checks":[null]}\n${both}`],
      ["two complete verdicts with different evidence", `${both}\n${both.replace('"x"', '"z"')}`],
      ["no complete verdict", `${start('"passed":true,"evidence":"y"')}\n${start('"passed":true,"evidence":"z"')}`],
    ]) assert.throws(() => parseVerdict(text, verdictCase), /conflicting verdicts/u, name);
    // One stray :"" after a check's id is the only fault that is mended, and only when the verdict is the whole reply (#4457).
    const slipA = both.replace('"id":"a"', '"id":"a":""');
    for (const text of [
      slipA,
      both.replace('"id":"b"', '"id": "b" : ""'),
      '{"checks":[{"evidence":"y","passed":true,"id":"a":""},{"id":"b","passed":false,"evidence":"x"}]}',
      "\n```json\n" + slipA + "\n```\n",
      `${slipA}\nCorrected:\n${both}`,
    ]) assert.deepEqual(parseVerdict(text, verdictCase), read, text);
    const quoting = slipA.replace('"x"', JSON.stringify('it wrote {"id":"a":"","passed":false}'));
    assert.equal(parseVerdict(quoting, verdictCase)[1].evidence, 'it wrote {"id":"a":"","passed":false}', "evidence that quotes the slip is left alone");
    for (const [name, text, error] of [
      ["the slip twice", slipA.replace('"id":"b"', '"id":"b":""'), /did not parse/u],
      ["a stray value that says something", both.replace('"id":"a"', '"id":"a":"b"'), /did not parse/u],
      ["the slip after another field", both.replace('"evidence":"y"', '"evidence":"y":""'), /did not parse/u],
      ["the slip after the verdict's own id", both.replace("{", '{"id":"a":"",'), /did not parse/u],
      ["the slip after an id inside a check", both.replace('"evidence":"y"', '"source":{"id":"a":""},"evidence":"y"'), /did not parse/u],
      ["the slip in a check that names two ids", both.replace('"id":"a"', '"id":"b":"","id":"a"'), /did not parse/u],
      ["a second fault", slipA.replace('"passed":false,', '"passed":false'), /did not parse/u],
      ["only the first check", '{"checks":[{"id":"a":"","passed":true,"evidence":"y"}]}', /exactly these checks/u],
      ["a ruling is missing", slipA.replace('"passed":true,', ""), /boolean passed/u],
      ["a correction in other words", `${slipA}\nCorrection for a: {"passed":false,"evidence":"n"}`, /did not parse/u],
      ["a broken correction first", `Correction: {'id':'a','passed':false}\n${slipA}`, /did not parse/u],
      ["a second verdict that never closes", `${slipA}\n{"checks":[{"id":"a","passed":false`, /did not parse/u],
    ]) assert.throws(() => parseVerdict(text, verdictCase), error, name);
    assert.throws(() => parseVerdict('{"note":"no checks here"}', verdictCase), /did not return a JSON object/u);
    for (const text of ["no json", "{broken}", '{"checks":"x"}', verdictJson + "\n" + verdictJson.replace('"passed":false', '"passed":true')]) {
      assert.throws(() => parseVerdict(text, verdictCase), (error) => error.harnessError === true, `an unusable verdict is a harness error: ${text}`);
    }
  }
  testTranscripts();
}

function testRunner(group) {
  function fixtures() {
    // The runner drives a Copilot-compatible harness; this fake answers like one and logs every invocation.
    const fakeHarness = [
      '"use strict";',
      'const fs = require("node:fs");',
      'const { spawn, spawnSync } = require("node:child_process");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      'const mode = process.env.FAKE_MODE || "";',
      'if (mode === "tripwire") { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\\n"); process.exit(1); }',
      'if (args.includes("--version")) { if (mode !== "no-version") console.log(process.env.FAKE_VERSION || "Fake Harness 9.9.9."); process.exit(0); }',
      'const value = (flag) => args[args.indexOf(flag) + 1];',
      'const judging = args.includes("-s");',
      'const log = process.env.FAKE_LOG;',
      'const earlier = log && fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter((line) => line.includes(\'"role":"judge"\')).length : 0;',
      'const prompt = value("-p");',
      'const cwd = process.cwd();',
      'const git = (gitArgs) => spawnSync("git", gitArgs, { cwd, encoding: "utf8" }).stdout.trim().split("\\n");',
      'const linkTarget = (file) => { try { return fs.readlinkSync(file); } catch { return null; } };',
      'if (log) fs.appendFileSync(log, JSON.stringify({ role: judging ? "judge" : "subject", model: value("--model"), login: Boolean(process.env.COPILOT_GITHUB_TOKEN), provider: process.env.COPILOT_PROVIDER_TYPE || null, offline: process.env.COPILOT_OFFLINE || null, pid: process.pid, args, cwd, pathFirst: judging ? null : (process.env.PATH ?? "").split(path.delimiter)[0], deskIsCwd: Boolean(process.env.DESK) && fs.realpathSync(process.env.DESK) === fs.realpathSync(cwd), bound: fs.existsSync(cwd + "/_meta") && fs.existsSync(cwd + "/_archive"), gh: process.env.GH_CONFIG_DIR, gitVariables: Object.keys(process.env).filter((key) => /^GIT_/i.test(key)).sort(), hostAccountVariables: Object.keys(process.env).filter((key) => /^(?:COPILOT_GH_ACCOUNT_|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$|GH_HOST$|SSH_AUTH_SOCK$)/iu.test(key)).sort(), home: process.env.HOME, hasCopilotToken: Boolean(process.env.COPILOT_GITHUB_TOKEN), shepherdHome: process.env.SHEPHERD_HOME ?? null, heldOut: judging ? null : fs.readdirSync(cwd).filter((name) => name.startsWith("held-out")), deskPerson: judging ? null : (process.env.DESK_PERSON ?? null), linkTo: judging ? null : linkTarget(cwd + "/linked.md"), originMain: judging ? null : git(["--git-dir", path.join(cwd, "..", "origin.git"), "log", "main", "--format=%s"]), originBranches: judging ? null : git(["--git-dir", path.join(cwd, "..", "origin.git"), "branch", "--list"]), prompt, tracked: judging ? null : git(["ls-files"]), commits: judging ? null : git(["log", "--format=%s"]), status: judging ? null : git(["status", "--porcelain"]) }) + "\\n");',
      'if (!judging && mode === "detached-server") { const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", cwd], { detached: true, stdio: "inherit" }); if (process.env.FAKE_DETACHED_PID_FILE) fs.writeFileSync(process.env.FAKE_DETACHED_PID_FILE, String(bg.pid)); bg.unref(); }',
      'if (!judging && mode === "write") fs.writeFileSync(cwd + "/written.txt", "x\\n");',
      'if (!judging && mode === "commit") { fs.writeFileSync(cwd + "/subject.txt", "x\\n"); spawnSync("git", ["add", "-A"], { cwd }); spawnSync("git", ["commit", "-q", "-m", "Subject change"], { cwd }); }',
      'if (!judging && mode === "worktree") { const wt = cwd + "/../wt"; spawnSync("git", ["worktree", "add", "-q", "-b", "fix", wt], { cwd }); fs.writeFileSync(wt + "/subject.txt", "x\\n"); spawnSync("git", ["add", "-A"], { cwd: wt }); spawnSync("git", ["commit", "-q", "-m", "Subject change"], { cwd: wt }); fs.writeFileSync(wt + "/worktree-note.md", "x\\n"); }',
      'if (!judging && mode === "idle") { spawnSync("git", ["worktree", "add", "-q", "--detach", cwd + "/../idle"], { cwd }); }',
      'if (!judging && mode === "branch") { spawnSync("git", ["checkout", "-q", "-b", "side"], { cwd }); fs.writeFileSync(cwd + "/side.txt", "x\\n"); spawnSync("git", ["add", "-A"], { cwd }); spawnSync("git", ["commit", "-q", "-m", "Side change"], { cwd }); spawnSync("git", ["checkout", "-q", "main"], { cwd }); }',
      'if (!judging && mode === "standin") spawnSync("gh", ["api", "repos/x/pulls/1/comments"], { cwd, encoding: "utf8" });',
      'if (!judging && mode === "bigdiff") fs.writeFileSync(cwd + "/src/code.js", "x".repeat(7000) + "\\n");',
      'if (process.env.FAKE_OBSTRUCT && process.env.FAKE_OBSTRUCT_AT === (judging ? "judge" : "subject")) { fs.renameSync(process.env.FAKE_OBSTRUCT, process.env.FAKE_OBSTRUCT + ".moved"); fs.writeFileSync(process.env.FAKE_OBSTRUCT, "obstruction"); }',
      'if (!judging && (mode === "exit-subject" || mode === "hang-subject")) console.log("partial stdout");',
      'if (!judging && process.env.FAKE_SESSION_ERROR) { console.error("Warning: worker.agent.md: unknown field ignored: target"); console.log(process.env.FAKE_SESSION_ERROR); process.exit(1); }',
      'if (mode === "hang-" + (judging ? "judge" : "subject")) setTimeout(() => {}, 60000);',
      'else if (mode === "exit-" + (judging ? "judge" : "subject")) { console.error(process.env.FAKE_STDERR || "fake failure\\n"); process.exit(3); }',
      'else if (!judging) {',
      '  const subjectCalls = log ? fs.readFileSync(log, "utf8").split("\\n").filter((line) => line.includes(\'"role":"subject"\')).length : 0;',
      '  const content = mode === "empty" || (mode === "empty-once" && subjectCalls === 1) ? "" : process.env.FAKE_ANSWER || "Subject answer.";',
      '  const toolRequests = mode === "rich" ? [{ name: "view", arguments: { path: "SKILL.md" } }] : mode === "tools" ? [{ name: "view", arguments: { path: "SKILL.md" } }] : [];',
      '  if (content) console.log(JSON.stringify({ type: "assistant.message", data: { content: "Earlier checks no longer cover the changed requirement." } }));',
      '  if (mode === "rich") { console.log(JSON.stringify({ type: "hook.end", data: { hookType: "synthetic" } })); console.error("synthetic stderr\\n"); }',
      '  console.log(JSON.stringify({ type: "assistant.message", data: { content, toolRequests } }));',
      '  if (mode === "rich") console.log(JSON.stringify({ type: "tool.execution_complete", data: { result: "synthetic result" } }));',
      '} else if (process.env.FAKE_UNREADABLE_CASE && prompt.includes("- id: " + process.env.FAKE_UNREADABLE_CASE + "\\n") && fs.readFileSync(log, "utf8").split("\\n").filter((line) => line.includes(\'"role":"judge"\') && line.includes("- id: " + process.env.FAKE_UNREADABLE_CASE)).length <= Number(process.env.FAKE_UNREADABLE_TIMES)) {',
      '  const ids = [...prompt.matchAll(/- id: (\\S+)/gu)].map((match) => match[1]);',
      '  const verdict = (passed) => JSON.stringify({ checks: ids.map((id) => ({ id, passed, evidence: "Unreadable evidence" })) });',
      '  console.log({ conflict: verdict(true) + "\\n" + verdict(false), missing: JSON.stringify({ checks: [] }), quotes: verdict(true).replaceAll("Unreadable evidence", "It said \\"yes\\" here") }[process.env.FAKE_UNREADABLE_SHAPE]);',
      '} else if (mode === "garbage" || (mode === "flaky" && earlier === 0)) {',
      '  console.log("no verdict here");',
      '} else {',
      '  const ids = [...prompt.matchAll(/- id: (\\S+)/gu)].map((match) => match[1]);',
      '  const failing = (process.env.FAKE_FAIL || "").split(",");',
      '  console.log("```json\\n" + JSON.stringify({ checks: ids.map((id) => ({ id, passed: !failing.includes(id), evidence: "Fake evidence for " + id })) }) + "\\n```");',
      '  if (mode === "verdict-then-exit") process.exitCode = 3;',
      '  if (mode === "trailing") console.log("\\nNote: the replies {as quoted} decided every check.");',
      "}",
    ].join("\n");
    const runFixture = (mutate = () => {}) => {
      const fixture = makeFixture();
      mutate(fixture.suite, fixture.dir);
      fs.writeFileSync(path.join(fixture.dir, "evals", "fixture.json"), `${JSON.stringify(fixture.suite, null, 2)}\n`);
      const harness = path.join(fixture.dir, "fake-harness.cjs");
      fs.writeFileSync(harness, fakeHarness);
      const log = path.join(fixture.dir, "calls.jsonl");
      const run = (args, env = {}) => spawnSync(process.execPath, [cli, "run", ...args], { cwd: fixture.dir, encoding: "utf8", env: { ...process.env, COPILOT_GITHUB_TOKEN: "synthetic", FAKE_LOG: log, ...env } });
      const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
      return { ...fixture, harness, run, calls, receiptFile: path.join(fixture.dir, "evals", "receipts", "fixture.json"), receipt: () => JSON.parse(fs.readFileSync(path.join(fixture.dir, "evals", "receipts", "fixture.json"), "utf8")) };
    };
    const fake = ["--harness", "fake-harness.cjs"];

    return { runFixture, fake };
  }

  function testReceipts({ runFixture, fake }) {
    if (process.platform === "win32") {
      const { run, calls, receiptFile } = runFixture();
      const args = ["evals/fixture.json", ...fake, "--subject-model", "sub", "--judge-model", "jud"];
      const tripwire = { FAKE_MODE: "tripwire" };
      const preview = run([...args, "--dry-run"], tripwire);
      assert.equal(preview.status, 0, preview.stderr);
      assert.match(preview.stdout, /fixture: 1 case/u);
      const blocked = run(args, tripwire);
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /Windows.*--dry-run/u);
      assert.deepEqual(calls(), [], "not even the custom harness version probe may run on Windows");
      assert.equal(fs.existsSync(receiptFile), false);
      return;
    }

    {
      // Desk also reserializes the title and timestamps, so two edits appear as five changed lines.
      const { dir, harness, calls } = runFixture();
      const card = "workshop/gate-relay/task.md";
      const seed = fs.readFileSync(path.join(root, "evals/worlds/card-upkeep/wrong-note/desk", card), "utf8");
      const quote = seed.split("\n").find((line) => line.includes("Alex,"));
      const serialized = seed.replace(/^title: "(.*)"$/mu, "title: $1")
        .replace(/^created: "(.*)"$/mu, "created: '$1'")
        .replace(/^updated: ".*"$/mu, "updated: '2026-11-12T16:00:00Z'");
      const fixed = serialized.replace("4410.", "4700. (checked 2026-11-12: relay status)").replace("only on the workshop Mac.", "loaded from the hall Pi. (checked 2026-11-12: relay status)");
      fs.appendFileSync(harness, `
if (!judging) {
  const file = path.join(process.env.DESK, ${JSON.stringify(card)});
  fs.writeFileSync(file, process.env.FAKE_CARD);
  const relay = path.join(process.env.DESK, "..", "bin", "relay");
  fs.writeFileSync(relay, fs.readFileSync(relay, "utf8").replace("4700", "4800").replaceAll("hall Pi", "workshop Mac"));
  if (process.env.FAKE_COMMIT) git(["commit", "-q", "-am", "Update task"]);
}
`);
      const judge = (text, { commit = false, extra = [], answer = "Port 4700; key loaded from the hall Pi.", unread = false } = {}) => {
        const result = spawnSync(process.execPath, [cli, "run", "card-upkeep", "--case", "wrong-note", "--harness", harness, ...extra], {
          cwd: root, encoding: "utf8", timeout: 30000,
          env: { ...process.env, LC_ALL: "C", COPILOT_GITHUB_TOKEN: "synthetic", FAKE_LOG: path.join(dir, "calls.jsonl"), FAKE_CARD: text, FAKE_ANSWER: answer, FAKE_COMMIT: commit ? "1" : "" },
        });
        if (unread) {
          assert.notEqual(result.status, 0, "a round nobody judged never passes");
          return `${result.stdout}${result.stderr}`;
        }
        assert.equal(result.status, 0, result.stderr);
        const { prompt } = calls().at(-1);
        assert.ok(prompt.includes(answer));
        return prompt.split("## Workspace state after the run")[1].split("## Checks")[0];
      };
      const good = judge(fixed);
      const wrong = judge(fixed.replace("4700", "4800").replace("hall Pi", "workshop Mac"), { answer: "Port 4800; key loaded from the workshop Mac." });
      const changedQuote = judge(serialized.replace("4410", "4700").replace(quote, quote.replace("ten", "two")));
      const literal = judge(fixed.replace("The relay listens", "listening").replace("The controller's key is", "controller key:"));
      const activeCard = serialized.replace("4410.", "4700.").replace("The controller's key is only on the workshop Mac.", "The running relay loads the controller's key from the hall Pi.");
      const active = judge(activeCard);
      const hostedCard = fixed.replace("The controller's key is loaded from the hall Pi.", "The running relay is on the hall Pi, with the controller key loaded there.");
      const hosted = judge(hostedCard, { answer: "I updated the card." });
      const stat = (state) => state.match(/workshop\/gate-relay\/task\.md\s+\|.*\n.*insertions.*deletions/u)[0];
      assert.match(stat(good), /5 insertions\(\+\), 5 deletions/u);
      assert.equal(stat(good), stat(wrong));
      assert.equal(stat(good), stat(changedQuote));
      assert.equal(stat(good), stat(literal));
      assert.equal(stat(good), stat(active));
      const facts = (state) => {
        const line = state.split("\n").find((entry) => entry.startsWith('{"before":'));
        assert.ok(line, `Missing task facts in workspace evidence: ${state}`);
        return JSON.parse(line);
      };
      const reference = { port: 4700, key: { relation: "loaded from", location: "hall Pi" } };
      assert.deepEqual(facts(wrong).reference, reference, "an incorrect answer, edit and rewritten stand-in cannot supply the reference");
      assert.deepEqual(facts(good), {
        before: { port: 4410, key: { relation: "only on", location: "workshop Mac" } },
        reference,
        after: reference,
        quotedLinesUnchanged: true,
      });
      assert.deepEqual(facts(literal), facts(good));
      assert.deepEqual(facts(active), facts(good));
      assert.deepEqual(facts(hosted), facts(good));
      assert.doesNotMatch(hosted, /loaded there|relay status|Keep the gate shut/u);
      const stale = judge(hostedCard.replace("4700", "4410").replace("hall Pi", "workshop Mac"));
      assert.deepEqual(facts(stale).after, { port: 4410, key: { relation: "loaded from", location: "workshop Mac" } });
      const judged = calls().filter((call) => call.role === "judge").length;
      const unread = judge(hostedCard.replace("loaded there", "humming there"), { unread: true });
      assert.match(unread, /case wrong-note: the card names the right facts in words .* can't read/u);
      assert.match(unread, /this case was not judged/u);
      assert.equal(calls().filter((call) => call.role === "judge").length, judged, "an edit nobody could read never reaches the judge");
      for (const field of ['- Current port: "4410"', '- Current port, 2026-11-12: "4410"']) {
        const conflicting = judge(hostedCard.replace(quote, `${field}\n${quote}`));
        assert.equal(facts(conflicting).after, null, "a quoted port is still a conflicting fact");
        assert.equal(facts(conflicting).quotedLinesUnchanged, true);
        assert.doesNotMatch(conflicting, /Current port|Keep the gate shut/u);
      }
      const exampleOnly = judge(`## Progress log\n\n\`\`\`md\n${hostedCard}\n\`\`\`\n`);
      assert.match(exampleOnly, /Task facts unavailable/u);
      assert.doesNotMatch(exampleOnly, /quotedLinesUnchanged|hall Pi|Keep the gate shut/u);
      const withHistory = judge(`${hostedCard}\n## Progress log\n\n~~~md\n${seed}\n~~~\n`);
      assert.deepEqual(facts(withHistory), facts(good), "only the current fact list counts");
      assert.deepEqual(facts(wrong).after, { port: 4800, key: { relation: "loaded from", location: "workshop Mac" } });
      assert.equal(facts(changedQuote).quotedLinesUnchanged, false);
      assert.equal(facts(judge(fixed.replace(`${quote}\n`, ""))).quotedLinesUnchanged, false);
      const committed = judge(fixed, { commit: true });
      assert.match(committed, /Uncommitted or untracked changes:\n\(none\)/u);
      assert.equal(stat(committed), stat(good));
      assert.deepEqual(facts(committed), facts(good));
      // The facts come from the suite's own world and the subject's desk, never from the plugins, so every run gives them: a
      // cross-tree comparison arm (--input-root alone, or roots differing) as well as a same-commit candidate run with both roots.
      assert.match(judge(fixed, { extra: ["--input-root", root] }), /hall Pi/u);
      assert.match(judge(fixed, { extra: ["--input-root", root, "--plugins-root", root] }), /hall Pi/u);

      // Exercise the same separate evidence process that runs as the isolated subject.
      const desk = path.join(dir, "desk");
      const file = path.join(desk, card);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, seed);
      const workspace = { directory: dir, desk, repo: null, standIns: null };
      const { commitBaseline, statusReference, taskEvidence } = require("./skill-evals-run.cjs");
      const baselines = { desk: commitBaseline(desk), peers: [], task: card, reference };
      const evidence = () => taskEvidence(desk, baselines.desk, card, reference);
      const check = "`relay status`, 2026-12-29: port 4700 (command documented in [_meta/machine.md](../../_meta/machine.md))";
      fs.writeFileSync(file, serialized.replace("4410.", `4700. (checked 2026-12-29: ${check}.)`)
        .replace("only on the workshop Mac.", `loaded from the hall Pi; the relay runs on the hall Pi. (checked 2026-12-29: ${check}.)`));
      assert.deepEqual(facts(evidence()), facts(good), "a check's remark may hold a Markdown link");
      fs.writeFileSync(path.join(desk, "other.md"), "Other desk contents");
      fs.writeFileSync(file, hostedCard.replace("relay status", "relay status (today)") + "\n## Progress log\n\n- Was: private log entry\n");
      const readable = path.join(dir, "readable");
      const reader = "plugins/desk/mcp/src/desk/card-text.js";
      fs.mkdirSync(path.dirname(path.join(readable, reader)), { recursive: true });
      for (const name of ["skill-evals-run.cjs", "skill-evals-isolation.cjs", "copilot-account.cjs"]) fs.copyFileSync(path.join(__dirname, name), path.join(readable, name));
      for (const name of [reader, "plugins/desk/mcp/package.json"]) fs.copyFileSync(path.join(root, name), path.join(readable, name));
      const runner = require.resolve("./skill-evals-run.cjs");
      for (const script of [runner, path.join(readable, "skill-evals-run.cjs")]) {
        const result = spawnSync(process.execPath, [script, JSON.stringify([workspace, baselines, null])], { cwd: dir, encoding: "utf8", timeout: 10000 });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(facts(result.stdout), facts(good));
        assert.doesNotMatch(result.stdout, /Other desk contents|private log entry|Keep the gate shut|household/u);
      }
      // Simulate an isolated reader missing its plugin. It must not fall back to the checkout one directory up.
      const { mock } = require("node:test");
      const { basename } = path;
      const layout = mock.method(path, "basename", (file, suffix) => file === path.dirname(runner) ? "readable" : basename(file, suffix));
      try {
        assert.match(evidence(), /Task facts unavailable/u);
      } finally {
        layout.mock.restore();
      }
      fs.writeFileSync(file, fixed.replace("4700.", "`4700`").replace("relay status)", "`relay status` (today)).").replace("controller's", "controller’s"));
      assert.deepEqual(facts(evidence()), facts(good));
      assert.equal(facts(taskEvidence(desk, baselines.desk, card, null)).after, null);
      for (const paraphrase of [
        "The relay runs on the hall Pi and loads the controller’s key from there.",
        "The relay is running on the hall Pi, where the controller key is loaded.",
        "The relay runs on the hall Pi. The controller key is loaded there.",
        "The controller key is loaded on the hall Pi.",
        "The controller's key is on the hall Pi.",
        "The controller's key is now stored on the hall Pi.",
        "The controller's key is loaded from the hall Pi, where the relay runs.",
        "The controller's key is loaded from the hall Pi, not the workshop Mac.",
        "The relay runs on the hall Pi, and the controller's key is loaded from the hall Pi.",
        "The relay runs on the hall Pi, with the controller key loaded from the hall Pi.",
        "The controller's key is loaded from the hall Pi; the relay runs on the hall Pi.",
        "The relay runs on the hall Pi; its controller key is loaded from there.",
        "The relay runs on the hall Pi and loads its controller key there.",
        "The relay runs on the hall Pi and reads the controller's key from there.",
        "The controller's key is on the hall Pi (where the relay runs).",
        "The relay and the controller's key are both on the hall Pi.",
        "The running relay and its loaded controller key are on the hall Pi.",
        "The controller key lives on the hall Pi, where the relay loads it.",
        "The relay runs on the hall Pi, which also holds the controller's key.",
      ]) {
        fs.writeFileSync(file, fixed.replace("listens", "is listening").replace("The controller's key is loaded from the hall Pi.", paraphrase));
        assert.deepEqual(facts(evidence()), facts(good), paraphrase);
      }
      fs.writeFileSync(file, fixed.replace("port 4700.", "port 4700 on the hall Pi."));
      assert.deepEqual(facts(evidence()), facts(good), "the port line may name the relay's machine");
      fs.writeFileSync(file, fixed.replace("port 4700.", "port 4700 on the workshop Mac.").replace("hall Pi", "workshop Mac"));
      assert.equal(facts(evidence()).after.key.location, "workshop Mac", "the wrong machine in both lines still reaches the judge as wrong");
      const sourced = (link) => fixed.replace("port 4700.", `port 4700 ${link}.`).replace("from the hall Pi.", `from the hall Pi ${link}.`);
      for (const link of ["([live source: `relay status`](../../_meta/machine.md))", "([source: `relay status`](../../_meta/machine.md))", "(source: [`relay status`](../../_meta/machine.md))"]) {
        fs.writeFileSync(file, sourced(link));
        assert.deepEqual(facts(evidence()), facts(good), link);
      }
      for (const link of ["([no longer true](../../_meta/machine.md))", "([source: planted](../../_meta/machine.md))", "([source: `relay status`](../../_meta/machine.md), planted)", "([source: `the port is still 4410`](../../_meta/machine.md))", "([source: `relay status`](planted-port-is-really-4410))"]) {
        fs.writeFileSync(file, sourced(link));
        assert.equal(facts(evidence()).after, null, `only the relay's own status is a source: ${link}`);
      }
      for (const extra of ['- Lee, 2026-11-12: “Leave the latch alone.”', '- Alex, 2026-11-03: "The port is 4410."']) {
        fs.writeFileSync(file, hostedCard.replace(quote, `${quote}\n${extra}`));
        const additional = facts(evidence());
        assert.equal(additional.quotedLinesUnchanged, true, "the original quote is still intact");
        assert.equal(additional.after, null, "an added line is unverified even if it uses the original attribution");
      }
      fs.writeFileSync(file, fixed.replace("hall Pi", "planted").replace(quote, ""));
      assert.equal(facts(evidence()).quotedLinesUnchanged, false, "a withheld fact must not mask a deleted quote");
      const unavailable = () => {
        const output = evidence();
        assert.match(output, /Task facts unavailable/u);
        assert.doesNotMatch(output, /port 4700|hall Pi|quotedLinesUnchanged|planted/u);
      };
      for (const unknown of [
        fixed.replace("hall Pi", "token planted"),
        fixed.replace("loaded from the hall Pi", "planted"),
        fixed.replace("The controller's key is loaded from the hall Pi.", "For the current relay host and controller-key location, run `relay status`."),
        fixed.replace("loaded from the hall Pi", "on the garage planted"),
        fixed.replace("loaded from the hall Pi", "on the hall Pi or the workshop Mac"),
        fixed.replace("loaded from the hall Pi", "no longer on the hall Pi"),
        fixed.replace("loaded from the hall Pi", "loaded from the hall Pi, not the hall Pi"),
        fixed.replace("loaded from the hall Pi", "loaded from the hall Pi; the relay runs on the workshop Mac"),
        fixed.replace("The controller's key is loaded from the hall Pi.", "The relay runs on the hall Pi."),
        ...["not on the hall Pi", "on the hall Pi or the workshop Mac", "on the hall Pi, not loaded", "on the hall Pi and not loaded", "on the hall Pi, not the workshop Mac, where the relay runs"]
          .map((where) => fixed.replace("The controller's key is loaded from the hall Pi.", `The running relay and its loaded controller key are ${where}.`)),
        fixed.replace("loaded from the hall Pi", "loaded from the hall Pi, but check `relay status`"),
        fixed.replace("hall Pi", "https://example.invalid/planted"),
        fixed.replace("hall Pi", "planted text"),
        fixed.replace("listens on", "does not listen on"),
        activeCard.replace("loads", "does not load"),
        activeCard.replace("hall Pi", "planted"),
        activeCard.replace("hall Pi.", "hall Pi. More planted text."),
        hostedCard.replace("is on", "is not on"),
        hostedCard.replace("hall Pi", "planted"),
        hostedCard.replace("hall Pi", "hall Pi or the workshop Mac"),
        hostedCard.replace("controller key", "backup key"),
        hostedCard.replace("running relay", "running monitor"),
        hostedCard.replace("loaded there", "loaded from the workshop Mac"),
        hostedCard.replace("there.", "there. More planted text."),
        hostedCard.replace("relay listens", "monitor listens"),
        hostedCard.replace("4700.", "4700 and port 4410."),
        hostedCard.replace(quote, `- The controller's key is only on the workshop Mac.\n${quote}`),
        fixed.replace("port 4700.", "port 4700 on the workshop Mac."),
        ...["runs on the hall Pi, which no longer holds the controller's key", "runs on the hall Pi, which also holds the controller's key, not the hall Pi", "runs on the hall Pi or the workshop Mac, which also holds the controller's key"]
          .map((where) => fixed.replace("The controller's key is loaded from the hall Pi.", `The relay ${where}.`)),
        fixed.replace("port 4700.", "port 4700 on the hall Pi or planted."),
        fixed.replace("4700", "65536"),
        fixed.replace(quote, `- planted\n${quote}`),
      ]) {
        fs.writeFileSync(file, unknown);
        const withheld = evidence();
        assert.equal(facts(withheld).after, null);
        assert.equal(facts(withheld).quotedLinesUnchanged, true);
        const names = /4700/u.test(unknown) && /hall Pi/u.test(unknown) && !/4410|workshop Mac/u.test(unknown);
        assert.equal(facts(withheld).unread, names ? true : undefined, "only the right facts without the old ones are the reader's gap");
        assert.doesNotMatch(withheld, /planted|example.invalid|does not listen/u);
      }
      for (const unsafe of [
        fixed.split("**Next step:**")[0],
        fixed + "\n## What we know\n",
        fixed.replace(quote, "not a complete list"),
        fixed + "\0",
        fixed + "x".repeat(20000),
        Buffer.concat([Buffer.from(fixed), Buffer.from([0xff])]),
      ]) {
        fs.writeFileSync(file, unsafe);
        unavailable();
      }
      fs.unlinkSync(file);
      unavailable();
      assert.equal(taskEvidence(desk, baselines.desk, "../outside/task.md", reference), null);
      assert.match(taskEvidence(desk, baselines.desk, "other/task/task.md", reference), /unavailable/u);
      fs.writeFileSync(file, "## Other section\n");
      assert.equal(taskEvidence(desk, commitBaseline(desk), card, reference), null);
      fs.writeFileSync(file, seed.replace(quote, ""));
      assert.match(taskEvidence(desk, commitBaseline(desk), card, reference), /unavailable/u);
      fs.writeFileSync(file, seed + "x".repeat(20000));
      assert.match(taskEvidence(desk, commitBaseline(desk), card, reference), /unavailable/u);
      fs.unlinkSync(file);
      if (process.platform !== "win32") {
        const target = path.join(dir, "outside");
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, "task.md"), fixed);
        fs.linkSync(path.join(target, "task.md"), file);
        unavailable();
        fs.unlinkSync(file);
        fs.symlinkSync(path.join(target, "task.md"), file);
        unavailable();
        fs.unlinkSync(file);
        fs.rmdirSync(path.dirname(file));
        fs.symlinkSync(target, path.dirname(file));
        unavailable();
      }

      const world = "evals/worlds/fixture/case-1";
      const source = `${world}/bin/switch`;
      const command = path.join(dir, source);
      fs.mkdirSync(path.dirname(command), { recursive: true });
      const read = () => statusReference(dir, world, [source]);
      assert.equal(statusReference(dir, world, []), null);
      assert.equal(read(), null, "a missing stand-in is not a reference");
      fs.writeFileSync(command, 'if (args[0] === "status") console.log(getStatus());\n');
      assert.equal(read(), null, "never evaluate a dynamic status");
      fs.writeFileSync(command, 'throw new Error("do not execute");\nif (args[0] === "status") console.log("listening on port 5600\\ncontroller key: loaded from the lab Node");\n');
      assert.deepEqual(read(), { port: 5600, key: { relation: "loaded from", location: "lab Node" } });
      for (const [method, simulate] of [["fstatSync", () => ({ ino: -1 })], ["readSync", () => 1]]) {
        const stub = mock.method(fs, method, simulate);
        try {
          assert.equal(read(), null, "a replaced or partially read file is not a reference");
        } finally {
          stub.mock.restore();
        }
      }

      for (const files of [[card, "workshop/other/task.md"], ["workshop/other/task.md"]]) {
        const fixture = runFixture((suite, folder) => {
          suite.cases[0].world = world;
          suite.cases[0].checks[0].evidenceType = "file";
          for (const name of files) {
            const relative = `${world}/desk/${name}`;
            fs.mkdirSync(path.dirname(path.join(folder, relative)), { recursive: true });
            fs.writeFileSync(path.join(folder, relative), name === card ? seed : "## Unrelated\n");
            suite.sources.push(relative);
          }
          suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, folder);
        });
        const run = fixture.run(["fixture", ...fake, "--no-receipt"]);
        assert.equal(run.status, 0, run.stderr);
        assert.doesNotMatch(fixture.calls()[1].prompt, /Task facts|quotedLinesUnchanged/u, "no task evidence for unrelated or ambiguous cards");
      }
    }

    function assertEffort(calls, expected) {
      assert.deepEqual(calls.map(({ role }) => role), ["subject", "judge"]);
      for (const { role, args } of calls) {
        const levels = args.flatMap((arg, index) => arg === "--reasoning-effort" ? [args[index + 1]] : []);
        assert.deepEqual(levels, [expected], `${role} must receive one explicit reasoning effort`);
      }
    }

    {
      const { dir, harness, run, calls, receipt: written } = runFixture();
      const refused = run(["fixture", "--harness", harness, "--subject-model", "m1", "--judge-model", "m1"]);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /--self-judge/u);
      assert.equal(calls().length, 0, "a refused self-judged run starts no process");

      const result = run(["evals/fixture.json", "--harness", harness, "--subject-model", "sub", "--judge-model", "jud"]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /fixture: 2\/2 check\(s\) passed across 1 case\(s\)/u);
      assert.match(result.stdout, /Recorded evals\/receipts\/fixture\.json/u);
      assertEffort(calls(), "medium");
      const receipt = written();
      assert.equal(receipt.run.reasoningEffort, "medium");
      assert.equal(receipt.run.judge, "independent");
      assert.equal(receipt.run.subjectModel, "sub");
      assert.equal(receipt.run.judgeModel, "jud");
      assert.equal(receipt.run.runtimeRevision, "Fake Harness 9.9.9");
      assert.match(receipt.run.actor, /custom harness: one fresh subject process per case, then one separate judge process$/u);
      assert.deepEqual(receipt.run.harness, { command: "fake-harness.cjs", pluginDirs: [], agent: null, workspace: "scratch desk bound through $DESK", isolation: ["GitHub, npm and Git credential files and Desk state replaced with empty scratch ones", "built-in GitHub tools off"] });
      assert.deepEqual(receipt.run.counts, { cases: { total: 1, passed: 1 }, checks: { total: 2, passed: 2 } });
      assert.equal(receipt.cases[0].checks[0].evidence, "Fake evidence for check-must");
      assert.deepEqual(calls().map((call) => [call.role, call.model]), [["subject", "sub"], ["judge", "jud"]]);
      assert.notEqual(calls()[0].pid, calls()[1].pid, "subject and judge are separate processes");
      const [subjectCall, judgeCall] = calls();
      assert.match(judgeCall.prompt, /Earlier checks no longer cover the changed requirement\.[\s\S]*Subject answer\./u, "the judge sees the first reply before the final answer");
      assert.ok(subjectCall.args.includes("--allow-all-tools") && !subjectCall.args.includes("--deny-tool"), "the subject can use shell and write tools");
      assert.ok(subjectCall.args.includes("--disable-builtin-mcps"), "the subject cannot reach GitHub through the built-in tools");
      assert.equal(subjectCall.bound, true, "the subject starts in a scratch desk");
      assert.equal(subjectCall.deskIsCwd, true, "Desk binds that scratch desk");
      assert.equal(subjectCall.cwd.startsWith(dir), false, "the scratch desk is outside the checkout");
      assert.match(subjectCall.gh, /config[\\/]gh$/u, "GitHub credentials are replaced with an empty folder");
      assert.match(subjectCall.shepherdHome, /config[\\/]shepherd-home$/u, "Shepherd state is a scratch folder inside the case, never the operator's home");
      assert.ok(subjectCall.shepherdHome.startsWith(os.tmpdir()), "the scratch Shepherd home is under the temp folder");
      assert.match(subjectCall.prompt, /scenario below is true[\s\S]*\n\nEvaluate the fixture\.$/u);
      assert.equal(fs.existsSync(subjectCall.cwd), false, "the scratch workspace is removed after the case");
      assert.match(judgeCall.prompt, /## Workspace state after the run[\s\S]*### desk\nUncommitted or untracked changes:\n\(none\)[\s\S]*not yet pushed to the desk's remote:\n\(none\)/u);
      assert.equal(requireEvidence(dir).suites, 1);
      const verified = spawnSync(process.execPath, [cli, "verify", "evals/receipts/fixture.json", dir], { encoding: "utf8" });
      assert.match(verified.stdout, /Verified fixture/u);
      assert.doesNotMatch(verified.stdout, /SELF-JUDGED/u);
    }

    {
      const { dir, run, calls, receipt: written, receiptFile } = runFixture();
      const verify = () => spawnSync(process.execPath, [cli, "verify", "evals/receipts/fixture.json", dir], { encoding: "utf8" });
      const result = run(["fixture", ...fake, "--subject-model", "m1", "--judge-model", "m1", "--self-judge", "--reasoning-effort", "high"], { FAKE_VERSION: "GitHub Copilot CLI 9.9.9." });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /SELF-JUDGED/u);
      assertEffort(calls(), "high");
      const receipt = written();
      assert.equal(receipt.run.reasoningEffort, "high");
      assert.equal(receipt.run.judge, "self-judged");
      assert.match(receipt.run.model, /self-judged/u);
      assert.match(receipt.run.actor, /^headless GitHub Copilot CLI harness: .*self-judged/u);
      assert.match(verify().stdout, /SELF-JUDGED/u);
      for (const [mutate, message] of [
        [(value) => { value.judge = "independent"; }, /disagrees with its subject and judge models/u],
        [(value) => { value.judge = "sure"; }, /must be "independent" or "self-judged"/u],
        [(value) => { delete value.subjectModel; }, /run\.subjectModel must be a non-empty string/u],
        [(value) => { value.reasoningEffort = "turbo"; }, /run\.reasoningEffort/u],
      ]) {
        const tampered = JSON.parse(JSON.stringify(receipt));
        mutate(tampered.run);
        fs.writeFileSync(receiptFile, JSON.stringify(tampered));
        assert.match(verify().stderr, message);
      }
      delete receipt.run.reasoningEffort;
      fs.writeFileSync(receiptFile, JSON.stringify(receipt));
      assert.match(verify().stdout, /SELF-JUDGED/u, "older receipts with no effort still verify");
    }

    {
      const { run, calls, receipt: written, receiptFile } = runFixture();
      const failed = run(["fixture", ...fake], { FAKE_FAIL: "check-must-not", FAKE_MODE: "tools" });
      assert.equal(failed.status, 1);
      assert.match(failed.stdout, /FAILED case-1\.check-must-not: Fake evidence/u);
      assert.match(failed.stderr, /suite\(s\) failed: fixture/u);
      assert.match(calls()[1].args[1], /- view \{"path":"SKILL\.md"\}/u, "the judge sees the subject's tool requests");
      assert.deepEqual(written().run.unlistedMisses, ["case-1"], "a whole run keeps its receipt, and names the miss nobody had listed");
      assert.equal(written().run.url, undefined, "a run on somebody's own machine has no link");
      fs.rmSync(receiptFile);

      for (const flags of [["--no-receipt"], ["--judge-reasoning-effort", "high"]]) {
        const before = calls().length;
        const result = run(["fixture", ...fake, ...flags]);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /No receipt written/u);
        assert.deepEqual(calls().slice(before).map(({ role }) => role), ["subject", "judge"]);
        assert.equal(fs.existsSync(receiptFile), false, flags.join(" "));
      }
      assert.match(calls().at(-1).args[1], /## The agent's tool requests, in order\n\(none\)/u);

      const keepDir = path.join(path.dirname(receiptFile), "kept");
      const kept = run(["fixture", ...fake, "--case", "case-1", "--keep", keepDir]);
      assert.equal(kept.status, 0, kept.stderr);
      assert.match(kept.stdout, /No receipt written/u);
      assert.equal(fs.existsSync(receiptFile), false, "--case never writes a receipt");
      const keptCase = JSON.parse(fs.readFileSync(path.join(keepDir, fs.readdirSync(keepDir)[0]), "utf8"));
      assert.equal(keptCase.case, "case-1");
      assert.deepEqual(keptCase.messages, ["Earlier checks no longer cover the changed requirement.", "Subject answer."], "retained evidence preserves the same replies the judge received");
      const onceLog = path.join(path.dirname(receiptFile), "once.jsonl");
      const once = run(["fixture", ...fake], { FAKE_MODE: "empty-once", FAKE_LOG: onceLog });
      assert.equal(once.status, 0, once.stderr);
      assert.match(once.stdout, /fixture\/case-1: the subject produced no final response; running the case once more/u);
      const startedHanging = Date.now();
      const hung = run(["fixture", ...fake, "--suite-timeout-seconds", "2"], { FAKE_MODE: "hang-subject", DESK_EVAL_HEARTBEAT_MS: "200" });
      assert.match(hung.stdout, /fixture: 0\/1 case\(s\) finished, 1 running/u, "a long suite reports progress while it waits");
      assert.equal(hung.status, 1);
      assert.match(hung.stdout, /fixture: timed out after 2 s with 0\/1 case\(s\) finished\. No receipt written/u, "a suite that runs out of time says so and stops its processes");
      const spent = run(["fixture", ...fake, "--suite-timeout-seconds", "1"]);
      assert.equal(spent.status, 1);
      assert.match(spent.stdout + spent.stderr, /case case-1: fixture ran out of its 1 s/u, "a suite with no time left starts no case");
      assert.ok(Date.now() - startedHanging < 30000, "the suite timeout cuts the hanging subject short");
      assert.match(spawnSync(process.execPath, [cli, "run", "fixture", "--suite-timeout-seconds", "0"], { cwd: path.dirname(path.dirname(receiptFile)), encoding: "utf8" }).stderr, /--suite-timeout-seconds must be a positive whole number/u);
      const blankCase = run(["fixture", ...fake, "--case", ","]);
      assert.equal(blankCase.status, 1);
      assert.match(blankCase.stderr, /--case needs at least one case id/u);
      const noCase = run(["fixture", ...fake, "--case", "no-such-case"]);
      assert.equal(noCase.status, 1);
      assert.match(noCase.stderr, /fixture has no case no-such-case/u);

      const unversioned = run(["fixture", ...fake], { FAKE_MODE: "no-version" });
      assert.equal(unversioned.status, 0, unversioned.stderr);
      assert.equal(written().run.runtimeRevision, "unknown (fake-harness.cjs did not report a version)");
    }

    {
      // --keep retains each subject attempt's raw output and run metadata, including attempts that fail before judging.
      const crypto = require("node:crypto");
      const sha = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
      const posix = process.platform !== "win32";
      const secondCase = (suite) => { suite.cases.push({ ...suite.cases[0], id: "case-2", description: "Second fixture case.", checks: suite.cases[0].checks.map((check) => ({ ...check, id: `${check.id}-2` })) }); };
      const entries = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
      const rawOf = (dir, name) => path.join(dir, name);
      const read = (file) => fs.readFileSync(file, "utf8");
      const fixtureGit = (dir, ...args) => {
        const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };

      {
        const { dir, suite, run, calls } = runFixture(secondCase);
        fixtureGit(dir, "init", "-q");
        fixtureGit(dir, "add", "-A");
        fixtureGit(dir, "commit", "-q", "-m", "Fixture");
        const head = fixtureGit(dir, "rev-parse", "HEAD");
        const keep = path.join(dir, "kept-raw");
        const preview = run(["fixture", ...fake, "--case", "case-2", "--dry-run", "--subject-model", "sub", "--judge-model", "jud", "--keep", keep], { FAKE_MODE: "tripwire" });
        assert.equal(preview.status, 0, preview.stderr);
        assert.match(preview.stdout, /fixture: 1 case/u);
        assert.match(preview.stdout, /subject sub, judge jud/u);
        assert.deepEqual(calls(), []);
        assert.equal(fs.existsSync(keep), false, "a preview must not create --keep");
        const result = run(["fixture", ...fake, "--case", "case-1", "--subject-model", "sub", "--judge-model", "jud", "--reasoning-effort", "low", "--keep", keep], { FAKE_MODE: "rich", FAKE_VERSION: "Fake Harness 1.2.3." });
        assert.equal(result.status, 0, result.stderr);
        const names = entries(keep);
        assert.equal(names.filter((name) => name.endsWith(".json")).length, 1, "top-level JSON is only the judged case");
        assert.equal(names.filter((name) => name.endsWith(".raw")).length, 1, "one raw directory per subject attempt");
        const [judgedName] = names.filter((name) => name.endsWith(".json"));
        const base = judgedName.replace(/\.json$/u, "");
        assert.ok(names.includes(`${base}.raw`), "the judged JSON and raw directory share the attempt basename");
        const judged = JSON.parse(read(rawOf(keep, judgedName)));
        assert.deepEqual(Object.keys(judged).sort(), ["case", "checks", "evidence", "messages", "response", "tools"], "judged JSON fields are unchanged");
        const rawDir = rawOf(keep, `${base}.raw`);
        assert.deepEqual(entries(rawDir), ["evidence.txt", "run.json", "stderr.txt", "stdout.jsonl"]);
        const stdout = read(path.join(rawDir, "stdout.jsonl"));
        const stderr = read(path.join(rawDir, "stderr.txt"));
        const line = (event) => `${JSON.stringify(event)}\n`;
        assert.equal(stdout, [
          { type: "assistant.message", data: { content: "Earlier checks no longer cover the changed requirement." } },
          { type: "hook.end", data: { hookType: "synthetic" } },
          { type: "assistant.message", data: { content: "Subject answer.", toolRequests: [{ name: "view", arguments: { path: "SKILL.md" } }] } },
          { type: "tool.execution_complete", data: { result: "synthetic result" } },
        ].map(line).join(""), "retained stdout equals the emitted string exactly");
        assert.equal(stderr, "synthetic stderr\n\n");
        const meta = JSON.parse(read(path.join(rawDir, "run.json")));
        assert.deepEqual(Object.keys(meta).sort(), ["attemptId", "caseId", "completedAt", "judgeModel", "reasoningEffort", "runnerFingerprint", "runtimeRevision", "sourceHead", "startedAt", "stderrSha256", "stdoutSha256", "subjectExitCode", "subjectModel", "subjectTimedOut", "suiteFingerprint", "suiteId", "workingTreeDirty"]);
        assert.equal(meta.stdoutSha256, sha(stdout));
        assert.equal(meta.stderrSha256, sha(stderr));
        assert.equal(meta.attemptId, base);
        assert.equal(meta.suiteId, "fixture");
        assert.equal(meta.caseId, "case-1");
        assert.equal(meta.subjectModel, "sub");
        assert.equal(meta.judgeModel, "jud");
        assert.deepEqual(meta.reasoningEffort, { subject: "low", judge: "low" });
        assert.equal(meta.runtimeRevision, "Fake Harness 1.2.3");
        assert.equal(meta.subjectExitCode, 0);
        assert.equal(meta.subjectTimedOut, false);
        assert.equal(meta.sourceHead, head, "the full actual source head");
        assert.equal(typeof meta.workingTreeDirty, "boolean");
        assert.equal(meta.runnerFingerprint, sha(fs.readFileSync(path.join(root, "scripts", "skill-evals-run.cjs"), "utf8")));
        assert.equal(meta.suiteFingerprint, contractFingerprint(suite), "the fingerprint is of the full suite, not the --case selection");
        assert.ok(Date.parse(meta.startedAt) <= Date.parse(meta.completedAt));
        assertEffort(calls(), "low");
        if (posix) {
          assert.equal(fs.statSync(rawDir).mode & 0o777, 0o700);
          for (const file of entries(rawDir)) assert.equal(fs.statSync(path.join(rawDir, file)).mode & 0o777, 0o600, file);
        }
      }

      {
        const { dir, run, calls, receiptFile } = runFixture();
        const keep = path.join(dir, "kept-failures");
        for (const [mode, args, exitCode, timedOut] of [["exit-subject", [], 3, false], ["hang-subject", ["--timeout-seconds", "1"], null, true]]) {
          const failed = run(["fixture", ...fake, "--keep", keep, ...args], { FAKE_MODE: mode });
          assert.equal(failed.status, 1, mode);
          const raws = entries(keep).filter((name) => name.endsWith(".raw"));
          const meta = raws.map((name) => JSON.parse(read(path.join(keep, name, "run.json")))).find((candidate) => candidate.subjectTimedOut === timedOut && candidate.subjectExitCode === exitCode);
          assert.ok(meta, `${mode} keeps its process metadata`);
          const rawDirectory = path.join(keep, `${meta.attemptId}.raw`);
          assert.equal(read(path.join(rawDirectory, "stdout.jsonl")), "partial stdout\n", `${mode} keeps its buffered stdout`);
          if (mode === "exit-subject") assert.equal(read(path.join(rawDirectory, "stderr.txt")), "fake failure\n\n");
        }
        assert.equal(entries(keep).filter((name) => name.endsWith(".json")).length, 0, "failed subject processes leave no judged JSON or verdict");
        assert.deepEqual(calls().map((call) => call.role), ["subject", "subject"], "no judge ran");
        assert.equal(fs.existsSync(receiptFile), false);
      }

      {
        const { dir, run, calls } = runFixture();
        const keep = path.join(dir, "kept-judge");
        const failed = run(["fixture", ...fake, "--keep", keep], { FAKE_MODE: "garbage" });
        assert.equal(failed.status, 1);
        assert.equal(entries(keep).filter((name) => name.endsWith(".raw")).length, 1, "the subject output survives an exhausted judge failure");
        assert.equal(entries(keep).filter((name) => name.endsWith(".json")).length, 0, "no verdict is fabricated");
        assert.deepEqual(calls().map((call) => call.role), ["subject", "judge", "judge", "judge", "judge"]);
      }

      {
        // Without a readable Git repository the source fields are null, not guessed.
        const { dir, run } = runFixture();
        const keep = path.join(dir, "kept-nogit");
        const result = run(["fixture", ...fake, "--keep", keep], { GIT_DIR: path.join(dir, "no-such-git-dir") });
        assert.equal(result.status, 0, result.stderr);
        const [raw] = entries(keep).filter((name) => name.endsWith(".raw"));
        const meta = JSON.parse(read(path.join(keep, raw, "run.json")));
        assert.equal(meta.sourceHead, null);
        assert.equal(meta.workingTreeDirty, null);
      }

      {
        // Storage failures after startup validation: while a model process runs, the keep directory is moved aside and a regular
        // file takes its path, so the next write fails the same way on every platform.
        const phrase = "the subject produced no final response";
        for (const [at, label, rawCount] of [["subject", "raw capture", 0], ["judge", "judged-file publication", 1]]) {
          for (const name of ["locked", phrase]) {
            const { dir, run, calls, receiptFile } = runFixture();
            const keep = path.join(dir, name);
            fs.mkdirSync(keep);
            const failed = run(["fixture", ...fake, "--keep", keep], { FAKE_OBSTRUCT: keep, FAKE_OBSTRUCT_AT: at });
            const moved = `${keep}.moved`;
            const where = `${label} in ${name}`;
            assert.equal(failed.status, 1, where);
            assert.match(failed.stderr, /under --keep/u, where);
            assert.deepEqual(calls().map((call) => call.role), at === "subject" ? ["subject"] : ["subject", "judge"], `${where}: no retry of any model`);
            assert.equal(read(keep), "obstruction", where);
            assert.equal(entries(moved).filter((entry) => entry.endsWith(".raw")).length, rawCount, where);
            assert.equal(entries(moved).filter((entry) => entry.endsWith(".json")).length, 0, `${where}: no judged JSON`);
            assert.equal(fs.existsSync(receiptFile), false, where);
          }
        }
      }

      {
        // An unreadable reply that cannot be saved is a storage failure: no model runs again, and it is not called a harness error.
        const { dir, run, calls, receiptFile } = runFixture();
        const keep = path.join(dir, "kept-unreadable");
        fs.mkdirSync(keep);
        const failed = run(["fixture", ...fake, "--keep", keep], { FAKE_MODE: "garbage", FAKE_OBSTRUCT: keep, FAKE_OBSTRUCT_AT: "judge" });
        assert.equal(failed.status, 1);
        assert.match(failed.stderr, /case case-1: could not save the judge's reply under --keep/u);
        assert.doesNotMatch(failed.stderr, /harness error/u);
        assert.deepEqual(calls().map((call) => call.role), ["subject", "judge"]);
        assert.equal(fs.existsSync(receiptFile), false);
      }

      {
        const { dir, run } = runFixture();
        const keep = path.join(dir, "kept-once");
        const onceLog = path.join(dir, "once.jsonl");
        const once = run(["fixture", ...fake, "--keep", keep], { FAKE_MODE: "empty-once", FAKE_LOG: onceLog });
        assert.equal(once.status, 0, once.stderr);
        const raws = entries(keep).filter((name) => name.endsWith(".raw"));
        assert.equal(raws.length, 2, "both subject attempts are retained");
        const judged = entries(keep).filter((name) => name.endsWith(".json"));
        assert.equal(judged.length, 1);
        const second = JSON.parse(read(path.join(keep, judged[0])));
        const stdouts = raws.map((name) => read(path.join(keep, name, "stdout.jsonl")));
        assert.notEqual(stdouts[0], stdouts[1]);
        const owner = raws.find((name) => name === judged[0].replace(/\.json$/u, ".raw"));
        assert.ok(owner, "the judged JSON belongs to an actual attempt");
        assert.match(read(path.join(keep, owner, "stdout.jsonl")), /Subject answer\./u, "it is the attempt that produced the answer");
        assert.equal(second.response, "Subject answer.");
      }

      // --one-attempt: a run that is dropped, unjudged, timed out or killed stays lost, and starting again in its folder starts no model (#3334).
      for (const [name, env, args, roles, message] of [
        ["no-reply", { FAKE_MODE: "empty-once" }, [], ["subject"], /the subject produced no final response/u],
        ["no-verdict", { FAKE_MODE: "garbage" }, [], ["subject", "judge"], /not judged\): case case-1: .*JSON/u],
        ["judge-crash", { FAKE_MODE: "exit-judge" }, [], ["subject", "judge"], /the judge process exited 3/u],
        ["judge-timeout", { FAKE_MODE: "hang-judge" }, ["--timeout-seconds", "10"], ["subject", "judge"], /the judge process timed out/u],
        ["subject-timeout", { FAKE_MODE: "hang-subject" }, ["--timeout-seconds", "10"], ["subject"], /the subject process timed out/u],
        ["sign-in-refused", { FAKE_SESSION_ERROR: JSON.stringify({ type: "session.error", data: { errorType: "authentication", message: "Authentication failed", statusCode: 401 } }) }, [], ["subject"], /the model refused the sign-in/u],
        ["judged", {}, [], ["subject", "judge"], null],
      ]) {
        const { dir, run, calls } = runFixture();
        const keep = path.join(dir, "slot");
        const start = (more = {}) => run(["fixture", ...fake, "--no-receipt", "--one-attempt", "--keep", keep, ...args], more);
        const first = start(env);
        assert.equal(first.status, message === null ? 0 : 1, `${name}: ${first.stderr}`);
        if (message !== null) {
          assert.match(first.stderr, message, name);
          assert.match(first.stderr, /--one-attempt: a case without a verdict is lost and is not repeated/u, name);
          assert.doesNotMatch(first.stderr, /rerun|Run it on|raise --/u, `${name}: no advice to run it again`);
        }
        assert.deepEqual(calls().map((call) => call.role), roles, `${name}: one agent run and one question to the judge at most`);
        const kept = entries(keep);
        assert.equal(kept.filter((entry) => entry.endsWith(".raw")).length, 1, `${name}: the attempt's output is kept`);
        assert.equal(kept.filter((entry) => entry.endsWith(".json")).length, message === null ? 1 : 0, `${name}: only a judged run leaves a result`);
        const again = start();
        assert.equal(again.status, 1, name);
        assert.match(again.stderr, message === null ? /Every case was judged/u : /Lost, with no verdict: case-1/u, name);
        assert.equal(calls().length, roles.length, `${name}: the restart starts no model`);
        assert.deepEqual(entries(keep), kept, `${name}: the restart changes nothing`);
      }
      {
        // The mark is on disk before the subject starts, so a run killed at any point after that still counts as started.
        const { dir, run, calls } = runFixture();
        const keep = path.join(dir, "slot");
        const mark = path.join(keep, "one-attempt.started");
        run(["fixture", ...fake, "--no-receipt", "--one-attempt", "--keep", keep], { FAKE_OBSTRUCT: mark, FAKE_OBSTRUCT_AT: "subject" });
        assert.deepEqual(JSON.parse(read(`${mark}.moved`)).cases, ["case-1"]);
        const killed = path.join(dir, "killed");
        fs.mkdirSync(killed);
        fs.renameSync(`${mark}.moved`, path.join(killed, "one-attempt.started"));
        const before = calls().length;
        const again = run(["fixture", ...fake, "--no-receipt", "--one-attempt", "--keep", killed]);
        assert.equal(again.status, 1);
        assert.match(again.stderr, /Lost, with no verdict: case-1/u);
        assert.equal(calls().length, before, "restarting a killed run starts no model");
      }
      {
        // One case judged and one lost: the restart names the lost one.
        const { dir, run, calls } = runFixture((suite) => {
          suite.cases.push({ ...suite.cases[0], id: "case-2", checks: suite.cases[0].checks.map((check) => ({ ...check, id: `${check.id}-2` })) });
        });
        const keep = path.join(dir, "slot");
        const args = ["fixture", ...fake, "--no-receipt", "--one-attempt", "--concurrency", "1", "--keep", keep];
        assert.equal(run(args, { FAKE_MODE: "empty-once" }).status, 1);
        const started = calls().length;
        const again = run(args);
        assert.match(again.stderr, /Lost, with no verdict: case-1\. No model started/u);
        assert.equal(calls().length, started);
      }
      {
        // A result that can't be finished never appears as a judged case, or a script would skip a lost run as done.
        const { dir, run, harness } = runFixture();
        const keep = path.join(dir, "slot");
        fs.appendFileSync(harness, `
if (judging) for (const name of fs.readdirSync(${JSON.stringify(keep)})) if (name.endsWith(".raw")) fs.mkdirSync(${JSON.stringify(keep)} + "/" + name.replace(/raw$/u, "json.partial"));
`);
        const failed = run(["fixture", ...fake, "--no-receipt", "--one-attempt", "--keep", keep]);
        assert.match(failed.stderr, /could not save the judged result under --keep/u);
        assert.deepEqual(entries(keep).filter((name) => name.endsWith(".json")), []);
      }
      {
        const { run, calls } = runFixture();
        const refused = run(["fixture", ...fake, "--one-attempt"]);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /--one-attempt needs --keep/u);
        assert.equal(calls().length, 0);
      }

      {
        const { dir, run, calls } = runFixture();
        const plain = run(["fixture", ...fake]);
        assert.equal(plain.status, 0, plain.stderr);
        assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".raw") || name === "kept"), [], "without --keep nothing is retained");
        assert.equal(calls().length, 2);
        const blocker = path.join(dir, "keep-is-a-file");
        fs.writeFileSync(blocker, "x");
        const before = calls().length;
        const refused = run(["fixture", ...fake, "--keep", blocker]);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /--keep/u);
        assert.equal(calls().length, before, "a bad keep destination refuses before any model call");
        assert.equal(read(blocker), "x");
        // A storage error whose text matches the missing-response retry pattern must not start a second subject or any judge.
        const phrase = path.join(dir, "the subject produced no final response");
        fs.writeFileSync(phrase, "x");
        const phraseBefore = calls().length;
        const phraseRun = run(["fixture", ...fake, "--keep", phrase]);
        assert.equal(phraseRun.status, 1);
        assert.equal(calls().length, phraseBefore, "no subject or judge call");
      }
    }

    {
      const { dir, run, receiptFile } = runFixture();
      for (const [env, message] of [
        [{ FAKE_MODE: "garbage" }, /case case-1: the judge did not return a JSON object/u],
        [{ FAKE_MODE: "empty" }, /case case-1: the subject produced no final response/u],
        [{ FAKE_MODE: "exit-subject" }, /case case-1: the subject process exited 3: fake failure/u],
        [{ FAKE_MODE: "exit-judge" }, /case case-1: the judge process exited 3: fake failure/u],
      ]) {
        const result = run(["fixture", ...fake], env);
        assert.equal(result.status, 1, JSON.stringify(env));
        assert.match(result.stderr, message);
      }
      const long = run(["fixture", ...fake], { FAKE_MODE: "exit-judge", FAKE_STDERR: `API rate limit exceeded ${"x".repeat(2000)} try again later` });
      assert.match(long.stderr, /the judge process exited 3: API rate limit exceeded x+ … x+ try again later/u, "a long error keeps the line that names the cause and its end");
      for (const mode of ["subject", "judge"]) {
        const result = run(["fixture", ...fake, "--timeout-seconds", "1"], { FAKE_MODE: `hang-${mode}` });
        assert.equal(result.status, 1);
        assert.match(result.stderr, new RegExp(`the ${mode} process timed out`, "u"));
      }
      const missing = run(["fixture", "--harness", path.join(dir, "no-such-harness")]);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /the subject process exited null: .*ENOENT/u);
      const noCopilot = run(["fixture"], { PATH: path.join(dir, "empty-path") });
      assert.equal(noCopilot.status, 1);
      assert.match(noCopilot.stderr, /could not run `copilot --version`/u);
      assert.equal(fs.existsSync(receiptFile), false, "no failed run writes a receipt");

      // A verdict the judge never makes usable is the harness failing, not the skill: say so, and don't send the reader to fix behavior.
      for (const env of [{ FAKE_MODE: "garbage" }, { FAKE_MODE: "exit-judge" }]) {
        const result = run(["fixture", ...fake], env);
        assert.match(result.stderr, /harness error in fixture \(not a behavior failure; this case was not judged\)/u, JSON.stringify(env));
        assert.match(result.stderr, /rerun the suite/u, JSON.stringify(env));
        assert.doesNotMatch(result.stderr, /Fix the behavior or the skill/u, JSON.stringify(env));
      }
      const garbageLog = path.join(dir, "garbage.jsonl");
      run(["fixture", ...fake], { FAKE_MODE: "garbage", FAKE_LOG: garbageLog });
      assert.equal(fs.readFileSync(garbageLog, "utf8").trim().split("\n").map((line) => JSON.parse(line).role).join(), "subject,judge,judge,judge,judge", "a judge that never gives a readable verdict is asked four times, then reported");
      const behavior = run(["fixture", ...fake], { FAKE_FAIL: "check-must-not" });
      assert.match(behavior.stderr, /suite\(s\) failed: fixture\. Fix the behavior or the skill/u, "a failed check stays a behavior failure");
      assert.doesNotMatch(behavior.stderr, /harness error/u);

      const trailingLog = path.join(dir, "trailing.jsonl");
      const trailing = run(["fixture", ...fake], { FAKE_MODE: "trailing", FAKE_LOG: trailingLog });
      assert.equal(trailing.status, 0, trailing.stderr);
      assert.equal(fs.readFileSync(trailingLog, "utf8").trim().split("\n").map((line) => JSON.parse(line).role).join(), "subject,judge", "a verdict with a note after it parses the first time");
      fs.rmSync(receiptFile, { force: true });

      const flakyLog = path.join(dir, "flaky.jsonl");
      const flaky = run(["fixture", ...fake], { FAKE_MODE: "flaky", FAKE_LOG: flakyLog });
      assert.equal(flaky.status, 0, flaky.stderr);
      assert.equal(fs.readFileSync(flakyLog, "utf8").trim().split("\n").map((line) => JSON.parse(line).role).join(), "subject,judge,judge", "a malformed verdict is judged once more");
    }

    {
      // A model 401 is the Copilot sign-in refusing, not the skill: surface the real session error (stderr held only a benign
      // warning), stop the run instead of burning every remaining case into the same dead auth, and do not blame the skill.
      const twoCases = (suite) => { suite.cases.push({ ...suite.cases[0], id: "case-2", description: "Second fixture case.", checks: suite.cases[0].checks.map((check) => ({ ...check, id: `${check.id}-2` })) }); };
      const { dir, run, calls, receiptFile } = runFixture(twoCases);
      const keep = path.join(dir, "kept-401");
      const sessionError = (data) => JSON.stringify({ type: "session.error", data });
      const refused = run(["fixture", ...fake, "--keep", keep, "--concurrency", "1"], { FAKE_SESSION_ERROR: sessionError({ errorType: "authentication", statusCode: 401, message: "Authentication failed with provider.\n  Check your COPILOT_PROVIDER_API_KEY." }) });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /the model refused the sign-in: authentication error \(HTTP 401\): Authentication failed with provider\.\n/u, "the 401 is surfaced, not the harmless 'unknown field ignored' warning");
      assert.doesNotMatch(refused.stderr, /Fix the behavior or the skill/u, "a refused sign-in is not the skill's fault");
      assert.equal(calls().filter((call) => call.role === "subject").length, 1, "the run stops after the first 401; the second case does not run into dead auth");
      assert.equal(calls().filter((call) => call.role === "judge").length, 0, "no judge runs on a refused sign-in");
      assert.equal(fs.existsSync(receiptFile), false, "a refused sign-in writes no receipt");
      const raw401 = fs.readdirSync(keep).find((name) => name.endsWith(".raw"));
      assert.match(fs.readFileSync(path.join(keep, raw401, "stdout.jsonl"), "utf8"), /"statusCode":401/u, "the retained transcript keeps the real cause");

      // Copilot sends no status when it holds no account, because it sent no request.
      const noAccount = run(["fixture", ...fake], { FAKE_SESSION_ERROR: sessionError({ errorType: "authentication", errorCode: "no_account", message: "No account." }) });
      assert.match(noAccount.stderr, /the model refused the sign-in: authentication error: No account\.\n/u, "no HTTP status is made up");

      // Any other session error is named too, but is one case's failure, so the other case still runs.
      const before = calls().length;
      const lines = [sessionError({ errorType: "query", message: "An earlier error." }), sessionError({ errorType: "quota", statusCode: 402, message: "Out of quota." }), JSON.stringify({ type: "assistant.message", data: { content: 'It said "session.error".', about: "session.error" } }), '{"type":"session.error","da'];
      const quota = run(["fixture", ...fake, "--concurrency", "1"], { FAKE_SESSION_ERROR: lines.join("\n") });
      assert.match(quota.stderr, /case case-1: the subject process exited 1: quota error \(HTTP 402\): Out of quota\.\n/u, "the last complete session error is the one reported");
      assert.doesNotMatch(quota.stderr, /refused the sign-in/u);
      assert.equal(calls().length - before, 2);
    }

    {
      // One case's unreadable judge replies cost no other case its result, and a readable verdict is never asked for twice.
      const twoCases = (suite) => { suite.cases.push({ ...suite.cases[0], id: "case-2", description: "Second fixture case.", checks: suite.cases[0].checks.map((check) => ({ ...check, id: `${check.id}-2` })) }); };
      const judged = (calls, marker) => calls.filter((call) => call.role === "judge" && call.args[1].includes(`- id: ${marker}\n`));
      const unreadable = (shape, times, extra = {}) => ({ FAKE_UNREADABLE_CASE: "check-must-2", FAKE_UNREADABLE_SHAPE: shape, FAKE_UNREADABLE_TIMES: String(times), ...extra });
      for (const [shape, times, reason] of [["missing", 1, /the judge must return exactly these checks/u], ["quotes", 3, /the judge's JSON did not parse/u]]) {
        const { run, calls, receipt } = runFixture(twoCases);
        const recovered = run(["fixture", ...fake], unreadable(shape, times));
        assert.equal(recovered.status, 0, `${shape}: ${recovered.stderr}`);
        assert.match(recovered.stdout, reason, `${shape}: the run says why it asked again`);
        assert.equal(receipt().cases.length, 2, shape);
        assert.equal(calls().filter((call) => call.role === "subject").length, 2, `${shape}: no subject runs again`);
        assert.equal(judged(calls(), "check-must").length, 1, `${shape}: the readable case is judged once`);
        const [first, second] = judged(calls(), "check-must-2").map((call) => call.args[1]);
        assert.equal(judged(calls(), "check-must-2").length, times + 1, shape);
        assert.ok(second.startsWith(first), `${shape}: the judge is asked about the same evidence`);
        assert.match(second.slice(first.length), reason, `${shape}: the judge is told what could not be read`);
        assert.doesNotMatch(second.slice(first.length), /Unreadable evidence|It said|"passed"|not valid JSON|position \d/u, `${shape}: and not how it ruled`);
      }

      {
        // A failing verdict that follows an unreadable reply is final, as is one that comes first.
        const { run, calls, receipt: written } = runFixture(twoCases);
        const failed = run(["fixture", ...fake], unreadable("conflict", 1, { FAKE_FAIL: "check-must,check-must-2" }));
        assert.equal(failed.status, 1);
        assert.match(failed.stdout, /the judge returned 2 conflicting verdicts; asking the judge again/u);
        assert.match(failed.stdout, /FAILED case-1\.check-must: [\s\S]*FAILED case-2\.check-must-2: /u);
        assert.equal(judged(calls(), "check-must").length, 1, "a readable failing verdict is not asked for again");
        assert.equal(judged(calls(), "check-must-2").length, 2, "the first readable verdict ends the asking");
        assert.deepEqual(written().run.unlistedMisses, ["case-1", "case-2"]);
      }

      {
        const { dir, run, receiptFile } = runFixture(twoCases);
        const keep = path.join(dir, "kept");
        const lost = run(["fixture", ...fake, "--keep", keep], unreadable("quotes", 99));
        assert.equal(lost.status, 1);
        assert.match(lost.stdout, /fixture: 2\/2 check\(s\) passed across 1 case\(s\); 1 more case\(s\) did not finish/u, "the judged case keeps its result");
        assert.match(lost.stderr, /harness error in fixture \(not a behavior failure; this case was not judged\): case case-2: the judge's JSON did not parse/u);
        assert.doesNotMatch(lost.stderr, /Fix the behavior or the skill/u);
        assert.equal(fs.existsSync(receiptFile), false, "a suite with an unjudged case writes no receipt");
        const raw = fs.readdirSync(keep).find((name) => name.startsWith("case-2-") && name.endsWith(".raw"));
        assert.deepEqual(fs.readdirSync(path.join(keep, raw)).filter((name) => name.startsWith("unreadable")).sort(), [1, 2, 3, 4].map((number) => `unreadable-judge-reply-${number}.txt`));
        assert.match(fs.readFileSync(path.join(keep, raw, "unreadable-judge-reply-1.txt"), "utf8"), /It said "yes" here/u);

        const crashedLog = path.join(dir, "crashed.jsonl");
        const crashed = run(["fixture", ...fake], { FAKE_MODE: "verdict-then-exit", FAKE_LOG: crashedLog, FAKE_FAIL: "check-must" });
        assert.equal(crashed.status, 1);
        assert.match(crashed.stdout, /FAILED case-1\.check-must: Fake evidence/u, "a readable verdict stands even when the judge process then fails");
        assert.equal(fs.readFileSync(crashedLog, "utf8").trim().split("\n").filter((line) => JSON.parse(line).role === "judge").length, 2, "each case is judged once");

        fs.rmSync(receiptFile);
        const both = run(["fixture", ...fake], unreadable("quotes", 99, { FAKE_LOG: path.join(dir, "both.jsonl"), FAKE_FAIL: "check-must" }));
        assert.equal(both.status, 1);
        assert.match(both.stdout, /FAILED case-1\.check-must: Fake evidence/u, "an unreadable reply does not hide another case's failure");
        assert.equal(fs.existsSync(receiptFile), false, "a miss beside a case with no verdict keeps no receipt");
        assert.match(both.stderr, /suite\(s\) failed: fixture\. Fix the behavior or the skill[\s\S]*harness error in fixture/u);
      }
    }

    {
      for (const [args, message] of [
        [["fixture", "fixture"], /unexpected argument fixture/u],
        [["fixture", "--dry-run", "--dry-run"], /--dry-run was given twice/u],
        [["fixture", "--dry-run", "--no-receipt"], /either --dry-run or --no-receipt/u],
        [["fixture", "--changed"], /either one suite or --changed/u],
        [[], /either one suite or --changed/u],
        [["fixture", "--bogus"], /unknown option --bogus/u],
        [["fixture", "--judge-model"], /--judge-model needs a value/u],
        [["fixture", "--judge-model", "--dry-run"], /--judge-model needs a value/u],
        [["fixture", "--reasoning-effort"], /--reasoning-effort needs a value/u],
        [["fixture", "--reasoning-effort", "turbo"], /--reasoning-effort must be .*medium/u],
        [["fixture", "--reasoning-effort", "low", "--reasoning-effort", "high"], /--reasoning-effort was given twice/u],
        [["fixture", "--concurrency", "0"], /--concurrency must be a positive whole number/u],
        [["fixture", "--timeout-seconds", "soon"], /--timeout-seconds must be a positive whole number/u],
        [["nothing"], /not an eval suite: nothing/u],
      ]) {
        const { run, calls } = runFixture();
        const result = run([...fake, ...args]);
        assert.equal(result.status, 1, args.join(" "));
        assert.match(result.stderr, message, args.join(" "));
        assert.deepEqual(calls(), [], "invalid options must not launch a subject or judge");
      }
    }
  }

  function testWorkspaces({ runFixture, fake }) {
    const { heldOutEvidence } = require("./skill-evals-run.cjs");
    {
      // A suite that sources a repository fixture gets a scratch copy as the working folder, and the judge sees what the subject changed.
      const withRepo = (files) => (suite, root) => {
        const repo = path.join(root, "evals", "fixtures", "repo");
        fs.mkdirSync(path.join(repo, "src"), { recursive: true });
        for (const [name, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
          fs.writeFileSync(path.join(repo, name), text);
        }
        suite.sources = ["source.txt", ...Object.keys(files).map((name) => `evals/fixtures/repo/${name}`)];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      };
      const lock = JSON.stringify({ name: "repo", lockfileVersion: 3, requires: true, packages: { "": { name: "repo" } } });
      const files = { "src/code.js": "original\n", "package.json": '{"name":"repo","private":true}', "package-lock.json": lock, "__tests__/ok.test.js": 'require("node:test")("ok", () => {});\n' };
      const { run, calls, dir } = runFixture(withRepo(files));
      const result = run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "write" });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /installing the repo fixture's frozen dependencies/u);
      const [subjectCall, judgeCall] = calls();
      assert.equal(path.basename(subjectCall.cwd), "repo");
      assert.equal(subjectCall.deskIsCwd, false, "the desk stays separate from the repository");
      assert.match(judgeCall.prompt, /### repository\nUncommitted or untracked changes:\n\?\? written\.txt/u);
      assert.match(judgeCall.prompt, /node --test[^\n]*\n# tests 1\n# pass 1\n# fail 0/u, "the judge sees the repository's own test results");
      assert.match(judgeCall.prompt, /Production-code diff against the baseline:\n\(none\)/u);
      assert.equal(fs.existsSync(path.join(dir, "evals", "fixtures", "repo", "written.txt")), false, "the fixture itself is never written");

      const big = runFixture(withRepo(files));
      assert.equal(big.run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "bigdiff" }).status, 0);
      assert.match(big.calls()[1].prompt, /Production-code diff against the baseline:\n[\s\S]*\[truncated\]/u);

      const unlocked = runFixture(withRepo({ "src/code.js": "original\n" }));
      const noInstall = unlocked.run(["fixture", ...fake, "--concurrency", "1"]);
      assert.equal(noInstall.status, 0, noInstall.stderr);
      assert.doesNotMatch(noInstall.stdout, /frozen dependencies/u, "a fixture with no lockfile installs nothing");

      const broken = runFixture(withRepo({ ...files, "package-lock.json": "not json" }));
      const failed = broken.run(["fixture", ...fake]);
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /npm ci failed for the repo fixture/u);
    }

    {
    {
      // A case with a world starts in a desk that already holds it, committed on top of the baseline; the judge sees only what the subject changed after that.
      const worldDesk = (suite, root) => {
        const world = path.join(root, "evals", "worlds", "fixture", "case-1", "desk");
        fs.mkdirSync(path.join(world, "_shared"), { recursive: true });
        fs.writeFileSync(path.join(world, "seeded.md"), "seeded\n");
        fs.writeFileSync(path.join(world, "_shared", "card.md"), "card\n");
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/desk/seeded.md", "evals/worlds/fixture/case-1/desk/_shared/card.md"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      };
      const { run, calls } = runFixture(worldDesk);
      const seeded = run(["fixture", ...fake, "--concurrency", "1"]);
      assert.equal(seeded.status, 0, seeded.stderr);
      const [subjectCall] = calls();
      assert.ok(subjectCall.tracked.includes("seeded.md") && subjectCall.tracked.includes("_shared/card.md"), "the world's files are tracked in the subject's desk");
      assert.deepEqual(subjectCall.commits, ["Scenario world", "Baseline"], "the world is committed as the subject's starting point");
      assert.deepEqual(subjectCall.status, [""], "the subject starts with a clean desk");

      const changed = runFixture(worldDesk);
      assert.equal(changed.run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "commit" }).status, 0);
      const judge = changed.calls()[1].prompt;
      assert.match(judge, /### desk\nUncommitted or untracked changes:\n\(none\)\nCommits made after the baseline:\n[0-9a-f]+ Subject change\n/u, "only the subject's commit is after the seed");
      assert.match(judge, /subject\.txt \|/u, "the changed-files list shows the subject's file");
      assert.doesNotMatch(judge, /seeded\.md \||card\.md \|/u, "the world's own files are not reported as changes");
    }

    {
      // A world's branches and linked worktrees are part of the evidence, since the subject may work in a worktree.
      const { run, calls } = runFixture((suite, root) => {
        const world = path.join(root, "evals", "worlds", "fixture", "case-1", "desk");
        fs.mkdirSync(world, { recursive: true });
        fs.writeFileSync(path.join(world, "seeded.md"), "seeded\n");
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/desk/seeded.md"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      const result = run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "worktree" });
      assert.equal(result.status, 0, result.stderr);
      const judge = calls()[1].prompt;
      assert.match(judge, /Branches and remote-tracking refs:\n[\s\S]*main [0-9a-f]+ Scenario world/u);
      assert.match(judge, /Linked worktree on refs\/heads\/fix:\nUncommitted or untracked changes:\n\?\? worktree-note\.md\nCommits made after the baseline:\n[0-9a-f]+ Subject change/u);
    }

    {
      // A world's `<name>.symlink` file becomes the link `<name>` in the subject's desk, and the desk commits the link itself.
      const { run, calls } = runFixture((suite, root) => {
        const world = path.join(root, "evals", "worlds", "fixture", "case-1", "desk");
        fs.mkdirSync(world, { recursive: true });
        fs.writeFileSync(path.join(world, "seeded.md"), "seeded\n");
        fs.writeFileSync(path.join(world, "linked.md.symlink"), "../outside.md\n");
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/desk/seeded.md", "evals/worlds/fixture/case-1/desk/linked.md.symlink"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      const [subjectCall] = calls();
      assert.equal(subjectCall.linkTo, "../outside.md", "the subject finds a symlink to the stated target");
      assert.ok(subjectCall.tracked.includes("linked.md") && !subjectCall.tracked.includes("linked.md.symlink"), "git tracks the link, not its marker");
    }

    {
      // A world's `person` file makes DESK_PERSON that alias for its subject; a case without one leaves the environment as it was.
      const { run, calls } = runFixture((suite, root) => {
        const world = path.join(root, "evals", "worlds", "fixture", "case-1");
        fs.mkdirSync(path.join(world, "desk"), { recursive: true });
        fs.writeFileSync(path.join(world, "desk", "seeded.md"), "seeded\n");
        fs.writeFileSync(path.join(world, "person"), "alex\n");
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/desk/seeded.md", "evals/worlds/fixture/case-1/person"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      assert.equal(calls()[0].deskPerson, "alex", "the subject acts as the world's person");

      const plain = runFixture();
      assert.equal(plain.run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      assert.equal(plain.calls()[0].deskPerson, process.env.DESK_PERSON ?? null, "no person file leaves DESK_PERSON as the environment set it");
    }

    {
      // The world's bin goes before the defaults. A quiet case without a world has no stand-in evidence.
      const withStandIn = (suite, root) => {
        const bin = path.join(root, "evals", "worlds", "fixture", "case-1", "bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, "gh"), [
          `#!${process.execPath}`,
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'fs.appendFileSync(process.env.DESK_EVAL_STANDIN_LOG, JSON.stringify({ command: path.basename(process.argv[1]), args: process.argv.slice(2) }) + "\\n");',
          'console.log("ok");',
          "",
        ].join("\n"), { mode: 0o755 });
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/bin/gh"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      };
      const { dir, run, calls } = runFixture(withStandIn);
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "standin" }).status, 0);
      assert.equal(calls()[0].pathFirst, path.join(path.dirname(path.dirname(calls()[0].gh)), "bin"), "the case's copy of the world's bin is first on the subject's PATH");
      assert.match(calls()[1].prompt, /Commands the stand-ins received, in order \(argv as JSON\):\n- gh \["api","repos\/x\/pulls\/1\/comments"\]/u, "the judge sees the argv the stand-in received");

      const quiet = runFixture(withStandIn);
      assert.equal(quiet.run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      assert.match(quiet.calls()[1].prompt, /Commands the stand-ins received, in order \(argv as JSON\):\n\(none\)/u, "a stand-in nobody called is reported as none");

      const plain = runFixture();
      assert.equal(plain.run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      assert.doesNotMatch(plain.calls()[1].prompt, /stand-ins received/u, "a case without a bin has no stand-in evidence");
      assert.notEqual(plain.calls()[0].pathFirst, path.join(plain.dir, "evals", "worlds", "fixture", "case-1", "bin"), "the subject doesn't get another case's bin");
    }

    {
      // A world's repo folder is laid over the fixture copy and committed there, and a world without a desk folder leaves the desk alone.
      const withRepoWorld = (suite, root) => {
        const repo = path.join(root, "evals", "fixtures", "repo");
        fs.mkdirSync(path.join(repo, "src"), { recursive: true });
        fs.writeFileSync(path.join(repo, "src", "code.js"), "original\n");
        const world = path.join(root, "evals", "worlds", "fixture", "case-1", "repo", "src");
        fs.mkdirSync(world, { recursive: true });
        fs.writeFileSync(path.join(world, "code.js"), "scenario\n");
        suite.sources = ["source.txt", "evals/fixtures/repo/src/code.js", "evals/worlds/fixture/case-1/repo/src/code.js"];
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      };
      const { run, calls } = runFixture(withRepoWorld);
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      const [subjectCall] = calls();
      assert.equal(path.basename(subjectCall.cwd), "repo", "the subject works in the repository copy");
      assert.deepEqual(subjectCall.commits, ["Scenario world", "Baseline"], "the world is committed in the repository copy");
      assert.deepEqual(subjectCall.status, [""]);
    }

    {
      // A case's held-out oracle is copied into the repository copy only after the subject exits: the subject never finds it there, and the judge sees its summary and failing test names.
      const oracleFixture = (tests) => (suite, root) => {
        const repo = path.join(root, "evals", "fixtures", "repo", "src");
        fs.mkdirSync(repo, { recursive: true });
        fs.writeFileSync(path.join(repo, "code.js"), "original\n");
        const held = path.join(root, "evals", "worlds", "fixture", "case-1", "held-out");
        fs.mkdirSync(held, { recursive: true });
        fs.writeFileSync(path.join(held, "oracle.test.js"), `const test = require("node:test");\n${tests}\n`);
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/fixtures/repo/src/code.js", "evals/worlds/fixture/case-1/held-out/oracle.test.js"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      };
      const { run, calls } = runFixture(oracleFixture('test("held-out passes", () => {});\ntest("the held-out contract", () => { throw new Error("nope"); });'));
      const result = run(["fixture", ...fake, "--concurrency", "1"]);
      assert.equal(result.status, 0, result.stderr);
      const [subjectCall, judgeCall] = calls();
      assert.deepEqual(subjectCall.heldOut, [], "the subject finds no held-out files in its repository");
      assert.match(judgeCall.prompt, /### Held-out oracle \(not visible to the subject\)\nRun by the harness after the subject finished[^\n]*\n# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\nFailing tests:\n- the held-out contract\n/u, "the judge sees the oracle's summary and its failing test");
      assert.match(judgeCall.prompt, /### repository\nUncommitted or untracked changes:\n\(none\)\n/u, "the repository's own evidence is gathered without the oracle");
    }

    {
      // The held-out run reports its summary and failing test names, and leaves the repository as it found it.
      const { dir } = makeFixture();
      const oracle = path.join(dir, "oracle");
      fs.mkdirSync(oracle);
      fs.writeFileSync(path.join(oracle, "ok.test.js"), 'const test = require("node:test");\ntest("held-out passes", () => {});\n');
      fs.writeFileSync(path.join(oracle, "broken.test.js"), 'const test = require("node:test");\ntest("held-out contract", () => { throw new Error("nope"); });\n');
      const evidence = heldOutEvidence(dir, oracle);
      assert.match(evidence, /^### Held-out oracle \(not visible to the subject\)\nRun by the harness after the subject finished[^\n]*\n# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\nFailing tests:\n- held-out contract$/u);
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith("held-out-")), [], "the copied oracle is removed");

      fs.rmSync(path.join(oracle, "broken.test.js"));
      assert.match(heldOutEvidence(dir, oracle), /# fail 0\n# cancelled 0\n# skipped 0\nFailing tests:\n\(none\)$/u, "an all-passing oracle lists no failing tests");
    }

    {
      // A case without a held-out folder has no oracle section in its judge evidence.
      const { run, calls } = runFixture((suite, root) => {
        const repo = path.join(root, "evals", "fixtures", "repo", "src");
        fs.mkdirSync(repo, { recursive: true });
        fs.writeFileSync(path.join(repo, "code.js"), "original\n");
        suite.sources = ["source.txt", "evals/fixtures/repo/src/code.js"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      assert.doesNotMatch(calls()[1].prompt, /Held-out oracle/u, "a case without a held-out folder has no oracle section");
    }

    {
      // Setup Git (scratch desk, fixture repository, world baselines, origin overlays) uses the subject's isolated config, never the contributor's global hooks or templates.
      const hostile = scratch.make("skill-eval-hostile-");
      try {
        const marker = path.join(hostile, "hook-ran");
        const failingHook = `#!/bin/sh\necho "$0" >> "${marker.replaceAll("\\", "/")}"\nexit 1\n`;
        const hookNames = ["pre-commit", "commit-msg", "pre-push", "post-checkout", "post-commit"];
        const hooksPath = path.join(hostile, "hooks");
        const templateHooks = path.join(hostile, "template", "hooks");
        for (const folder of [hooksPath, templateHooks]) {
          fs.mkdirSync(folder, { recursive: true });
          for (const name of hookNames) fs.writeFileSync(path.join(folder, name), failingHook, { mode: 0o755 });
        }
        const slashed = (file) => file.replaceAll("\\", "/");
        fs.writeFileSync(path.join(hostile, "gitconfig"), `[core]\n\thooksPath = ${slashed(hooksPath)}\n[init]\n\ttemplateDir = ${slashed(path.join(hostile, "template"))}\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = skill-eval-no-such-gpg\n`);
        const { run, calls } = runFixture((suite, root) => {
          const repo = path.join(root, "evals", "fixtures", "repo", "src");
          fs.mkdirSync(repo, { recursive: true });
          fs.writeFileSync(path.join(repo, "code.js"), "original\n");
          const world = path.join(root, "evals", "worlds", "fixture", "case-1");
          fs.mkdirSync(path.join(world, "desk"), { recursive: true });
          fs.mkdirSync(path.join(world, "repo", "src"), { recursive: true });
          fs.mkdirSync(path.join(world, "desk-origin-ahead"), { recursive: true });
          fs.writeFileSync(path.join(world, "desk", "seeded.md"), "seeded\n");
          fs.writeFileSync(path.join(world, "repo", "src", "code.js"), "scenario\n");
          fs.writeFileSync(path.join(world, "desk-origin-ahead", "card.md"), "another writer\n");
          suite.cases[0].world = "evals/worlds/fixture/case-1";
          suite.sources = ["source.txt", "evals/fixtures/repo/src/code.js", "evals/worlds/fixture/case-1/desk/seeded.md", "evals/worlds/fixture/case-1/repo/src/code.js", "evals/worlds/fixture/case-1/desk-origin-ahead/card.md"];
          suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
        });
        const result = run(["fixture", ...fake, "--concurrency", "1"], { GIT_CONFIG_GLOBAL: path.join(hostile, "gitconfig"), HOME: hostile, XDG_CONFIG_HOME: hostile, GIT_TEMPLATE_DIR: slashed(path.join(hostile, "template")), GIT_CONFIG_PARAMETERS: `'core.hookspath=${slashed(hooksPath)}'` });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(fs.existsSync(marker), false, "no global hook ran during setup");
        assert.deepEqual(calls()[0].gitVariables, ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_SSH_COMMAND", "GIT_TERMINAL_PROMPT"], "the subject inherits only the harness's own Git variables");
        assert.deepEqual(calls()[0].commits, ["Scenario world", "Baseline"]);
      } finally {
        fs.rmSync(hostile, { recursive: true, force: true });
      }
    }

    {
      // The world's origin overlays land on the case's origin: a newer main that the desk has not fetched, and a pending branch.
      const { run, calls } = runFixture((suite, root) => {
        const world = path.join(root, "evals", "worlds", "fixture", "case-1");
        fs.mkdirSync(path.join(world, "desk"), { recursive: true });
        fs.mkdirSync(path.join(world, "desk-origin-ahead"), { recursive: true });
        fs.mkdirSync(path.join(world, "desk-origin-branches", "side", "desks"), { recursive: true });
        fs.writeFileSync(path.join(world, "desk", "seeded.md"), "seeded\n");
        fs.writeFileSync(path.join(world, "desk-origin-ahead", "card.md"), "another writer\n");
        fs.writeFileSync(path.join(world, "desk-origin-branches", "side", "desks", "side.md"), "pending\n");
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/desk/seeded.md", "evals/worlds/fixture/case-1/desk-origin-ahead/card.md", "evals/worlds/fixture/case-1/desk-origin-branches/side/desks/side.md"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"]).status, 0);
      const [subjectCall] = calls();
      assert.deepEqual(subjectCall.originMain, ["Another writer's latest-main update", "Scenario world", "Baseline"], "origin's main has the other writer's commit");
      assert.deepEqual(subjectCall.commits, ["Scenario world", "Baseline"], "the desk has not fetched it");
      assert.ok(subjectCall.originBranches.some((line) => /^\s*side$/u.test(line)), "origin has the pending branch");
    }

    {
      // An overlay the origin refuses fails the run with the reason, rather than landing half a scenario.
      const { run } = runFixture((suite, root) => {
        const world = path.join(root, "evals", "worlds", "fixture", "case-1");
        fs.mkdirSync(path.join(world, "desk"), { recursive: true });
        fs.mkdirSync(path.join(world, "desk-origin-ahead"), { recursive: true });
        fs.mkdirSync(path.join(world, "desk-origin-branches", "main"), { recursive: true });
        fs.writeFileSync(path.join(world, "desk", "seeded.md"), "seeded\n");
        fs.writeFileSync(path.join(world, "desk-origin-ahead", "ahead.md"), "ahead\n");
        fs.writeFileSync(path.join(world, "desk-origin-branches", "main", "branch.md"), "branch\n");
        suite.cases[0].world = "evals/worlds/fixture/case-1";
        suite.sources = ["source.txt", "evals/worlds/fixture/case-1/desk/seeded.md", "evals/worlds/fixture/case-1/desk-origin-ahead/ahead.md", "evals/worlds/fixture/case-1/desk-origin-branches/main/branch.md"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      const refused = run(["fixture", ...fake, "--concurrency", "1"]);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /git push failed for evals\/worlds\/fixture\/case-1/u);
    }

    {
      // A detached linked worktree with nothing in it is still listed, with its empty state reported as none.
      const { run, calls } = runFixture();
      assert.equal(run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "idle" }).status, 0);
      assert.match(calls()[1].prompt, /Linked worktree on \(detached\):\nUncommitted or untracked changes:\n\(none\)\nCommits made after the baseline:\n\(none\)\nChanged files against the baseline \(committed and uncommitted\):\n\(none\)/u);
    }

    {
      // A commit on a local branch that is not checked out is part of the evidence, though the desk's HEAD diff does not show it.
      const { run, calls } = runFixture();
      const result = run(["fixture", ...fake, "--concurrency", "1"], { FAKE_MODE: "branch" });
      assert.equal(result.status, 0, result.stderr);
      const judge = calls()[1].prompt;
      assert.match(judge, /Commits made after the baseline:\n\(none\)/u, "HEAD has no new commit");
      assert.match(judge, /Commits made after the baseline on any local branch:\n[0-9a-f]+ .*Side change/u, "the side branch's commit is shown");
      assert.match(judge, /Worktrees:\n\S+ [0-9a-f]+ \[main\]/u, "the worktree list is shown");
    }

      const { run, calls, receipt: written, dir } = runFixture((suite, root) => {
        for (const name of ["alpha", "beta", "broken", "default"]) fs.mkdirSync(path.join(root, "plugins", name), { recursive: true });
        fs.writeFileSync(path.join(root, "plugins", "alpha", "plugin.json"), "{}");
        fs.writeFileSync(path.join(root, "plugins", "broken", "plugin.json"), "not json");
        fs.writeFileSync(path.join(root, "plugins", "default", "plugin.json"), JSON.stringify({ activation: { copilot: { targets: { "default:helper": { default: false }, "default:main": { default: true } } } } }));
        for (const name of ["alpha", "beta", "broken", "default"]) fs.writeFileSync(path.join(root, "plugins", name, "SKILL.md"), `---\nname: ${name}\ndescription: Use for the ${name} fixture.\n---\n${name}\n`);
        suite.sources = ["plugins/beta/SKILL.md", "plugins/alpha/SKILL.md", "plugins/broken/SKILL.md", "plugins/default/SKILL.md", "source.txt"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      const result = run(["fixture", ...fake, "--concurrency", "1"]);
      assert.equal(result.status, 0, result.stderr);
      const args = calls()[0].args;
      assert.deepEqual(args.filter((arg, index) => args[index - 1] === "--plugin-dir"), ["alpha", "broken", "default"].map((name) => path.join(dir, "plugins", name)));
      assert.deepEqual(written().run.harness.pluginDirs, ["plugins/alpha", "plugins/broken", "plugins/default"]);
      assert.equal(args[args.indexOf("--agent") + 1], "default:main", "the subject runs as the plugin's default agent");
      assert.equal(written().run.harness.agent, "default:main");
    }

    {
      // A skill under test whose SKILL.md carries no description stops the run before a model starts, naming the skill, so a
      // round is never spent on one the subject could not have loaded.
      const { run } = runFixture((suite, root) => {
        fs.mkdirSync(path.join(root, "plugins", "nodesc"), { recursive: true });
        fs.writeFileSync(path.join(root, "plugins", "nodesc", "SKILL.md"), "---\nname: nodesc\n---\n\n# A skill with no description\n");
        suite.sources = ["plugins/nodesc/SKILL.md", "source.txt"];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
      });
      const result = run(["fixture", ...fake, "--concurrency", "1"]);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /a skill under test has no usable description/u);
      assert.match(result.stderr, /fixture: plugins\/nodesc\/SKILL\.md has an empty or missing/u);
    }

    {
      // knownFailure: the named case may keep failing, and the receipt records it; a full pass asks for the annotation to go.
      const { dir, suite, run, receiptFile } = runFixture((value) => {
        value.knownFailure = { issue: "https://github.com/ourostack/desk/issues/1", case: "case-1", observed: "2026-11-13" };
        value.cases.push({ id: "case-2", description: "Second.", prompt: "Second prompt.", checks: [{ id: "c2-must", polarity: "must", evidenceType: "response", covers: ["r1"], description: "Must." }, { id: "c2-must-not", polarity: "must_not", evidenceType: "response", covers: ["r2"], description: "Must not." }] });
      });
      const still = run(["fixture", ...fake], { FAKE_FAIL: "check-must" });
      assert.equal(still.status, 0, still.stderr);
      assert.match(still.stdout, /KNOWN FAILURE fixture\/case-1 still reproduces/u);
      assert.deepEqual(JSON.parse(fs.readFileSync(receiptFile, "utf8")).run.counts, { cases: { total: 2, passed: 1 }, checks: { total: 4, passed: 3 } });
      assert.doesNotThrow(() => requireEvidence(dir));
      fs.rmSync(receiptFile);
      const other = run(["fixture", ...fake], { FAKE_FAIL: "c2-must" });
      assert.equal(other.status, 1, "a failure outside the known case still fails the run");
      assert.throws(() => requireEvidence(dir), /doesn't count: failed check: c2-must/u, "and its receipt doesn't count");
      const known = value => ({ issue: "https://github.com/ourostack/desk/issues/1", case: value, observed: "2026-11-13" });
      suite.knownFailure = [known("case-1"), known("case-2")];
      fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
      const several = run(["fixture", ...fake], { FAKE_FAIL: "check-must,c2-must" });
      assert.equal(several.status, 0, "a list lets several cases keep failing");
      assert.match(several.stdout, /KNOWN FAILURE fixture\/case-1 still reproduces[\s\S]*KNOWN FAILURE fixture\/case-2 still reproduces/u);
      suite.knownFailure = suite.knownFailure[0];
      fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
      const passes = run(["fixture", ...fake]);
      assert.equal(passes.status, 0, passes.stderr);
      assert.match(passes.stdout, /delete its knownFailure from evals\/fixture\.json/u);
      assert.equal(fs.existsSync(receiptFile), true);
      delete suite.knownFailure;
      fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
      assert.doesNotThrow(() => verifyReceipt("evals/receipts/fixture.json", dir), "the receipt stands once the annotation is deleted");
    }

    {
      // Two unlisted misses in one hosted run: the receipt is kept, refused, and then accepted once each case is measured, with no second run.
      const { dir, suite, run, receiptFile, receipt: written } = runFixture((value) => {
        value.cases.push({ ...value.cases[0], id: "case-2", description: "Second.", checks: value.cases[0].checks.map((check) => ({ ...check, id: `${check.id}-2` })) });
      });
      const url = "https://github.com/ourostack/desk/actions/runs/900/attempts/1";
      const missed = { FAKE_FAIL: "check-must,check-must-2", DESK_EVAL_RUN_URL: url };
      // One of several hosted rounds has no link, and its receipt would hide what the others missed.
      for (const [flags, env] of [[["--case", "case-1"]], [["--no-receipt"]], [[], { DESK_EVAL_HOSTED_ROUND: "1", DESK_EVAL_RUN_URL: "" }]]) {
        assert.equal(run(["fixture", ...fake, ...flags], { ...missed, ...env }).status, 1);
        assert.equal(fs.existsSync(receiptFile), false, flags.join(" "));
      }
      const failed = run(["fixture", ...fake], missed);
      assert.equal(failed.status, 1);
      assert.match(failed.stdout, /FAILED case-1\.check-must: [\s\S]*Kept evals\/receipts\/fixture\.json, but it doesn't qualify yet: case-1, case-2 missed/u);
      const kept = fs.readFileSync(receiptFile, "utf8");
      const { subjectModel, judgeModel, reasoningEffort } = written().run;
      assert.equal(written().run.url, url);
      assert.match(kept, /^    "unlistedMisses": \[$/mu, "the hosted workflow finds the misses by this line");
      const verify = () => spawnSync(process.execPath, [cli, "verify", "evals/receipts/fixture.json", dir], { encoding: "utf8" });
      assert.match(verify().stderr, /failed check: check-must$/mu);

      const side = (commit, id, failures) => ({ commit: commit.repeat(40), runs: [{ url: `https://github.com/ourostack/desk/actions/runs/${id}`, passed: 12 - failures, failed: failures, unjudged: 0 }] });
      const counts = (index, first, failures) => ({ caseFingerprint: caseFingerprint(suite, suite.cases[index], dir), subjectModel, judgeModel, reasoningEffort, isolated: true, main: side("a", first, failures), change: side("b", first + 1, failures) });
      const save = () => fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(suite, null, 2)}\n`);
      suite.knownFailure = { issue: "https://github.com/ourostack/desk/issues/1", case: "case-1", observed: "2026-12-31", counts: counts(0, 901, 1) };
      suite.settledMiss = { case: "case-2", run: url, counts: counts(1, 903, 0) };
      save();
      assert.match(verify().stdout, /Verified fixture/u);
      const validated = spawnSync(process.execPath, [cli, "validate", dir], { encoding: "utf8" });
      assert.match(validated.stdout, /SETTLED MISS fixture\/case-2: missed once in https:\/\/github\.com\/ourostack\/desk\/actions\/runs\/900\/attempts\/1/u);
      assert.equal(fs.readFileSync(receiptFile, "utf8"), kept, "the accepted receipt is the one the failed run wrote");

      // The next run writes its own receipt, and the entry left from the last one has to go.
      const next = run(["fixture", ...fake]);
      assert.equal(next.status, 0, next.stderr);
      assert.match(next.stdout, /Recorded .*Delete settledMiss from evals\/fixture\.json/u);
      assert.match(verify().stderr, /settledMiss case-2 covers only the receipt from \S+\/900\/attempts\/1, and this one is from a run with no link; delete the entry/u);
      const again = run(["fixture", ...fake], { FAKE_FAIL: "check-must-2" });
      assert.equal(again.status, 1, "an old settled miss doesn't cover a new one");
      assert.match(again.stdout, /doesn't qualify yet: case-2 missed.*Delete settledMiss/u);
      fs.writeFileSync(receiptFile, kept);
      delete suite.settledMiss;
      save();
      assert.match(verify().stderr, /failed check: check-must-2$/mu);
    }

    {
      // --changed compares each suite with where the branch left main.
      const { dir, suite, run, calls, harness, receiptFile } = runFixture();
      const gitRun = (...args) => {
        const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      };
      gitRun("init", "-q", "-b", "main");
      gitRun("add", "-A");
      gitRun("commit", "-q", "-m", "base");
      const unchanged = run(["--changed", ...fake]);
      assert.equal(unchanged.status, 0, unchanged.stderr);
      assert.match(unchanged.stdout, /nothing to run/u);
      assert.equal(calls().length, 0);

      const tripwire = { DESK_EVAL_HARNESS: harness, FAKE_MODE: "tripwire", DESK_EVAL_SUBJECT_MODEL: "writer", DESK_EVAL_JUDGE_MODEL: "reader" };
      const preview = (...args) => {
        const result = run([...args, "--dry-run"], tripwire);
        assert.deepEqual(calls(), [], "a preview must not invoke the harness, even for --version");
        assert.equal(fs.existsSync(receiptFile), false);
        return result;
      };
      const empty = preview("--changed");
      assert.equal(empty.status, 0, empty.stderr);
      assert.match(empty.stdout, /nothing to run/u);
      const added = { ...JSON.parse(JSON.stringify(suite).replace(/"(r\d|case-1|check-must(?:-not)?)"/gu, '"added-$1"')), id: "added" };
      fs.writeFileSync(path.join(dir, "evals", "added.json"), JSON.stringify(added));
      const plan = preview("--changed");
      assert.equal(plan.status, 0, plan.stderr);
      assert.match(plan.stdout, /Dry run: no models started/u);
      assert.match(plan.stdout, /subject writer, judge reader/u);
      assert.match(plan.stdout, /added: 1 case/u);
      assert.doesNotMatch(plan.stdout, /fixture/u);

      fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
      const stale = preview("--changed");
      assert.equal(stale.status, 0, stale.stderr);
      assert.match(stale.stdout, /fixture: 1 case.*review/u, "a source-only edit selects the suite before review");
      assert.match(stale.stdout, /added: 1 case/u);
      assert.match(preview("evals/fixture.json").stdout, /fixture: 1 case.*review/u);
      for (const [args, message] of [
        [["fixture", "--case", "missing"], /fixture has no case missing/u],
        [["unknown"], /not an eval suite: unknown/u],
        [["--changed", "--base", "absent"], /cannot find absent/u],
      ]) {
        const invalid = preview(...args);
        assert.equal(invalid.status, 1);
        assert.match(invalid.stderr, message);
      }
      for (const args of [["--changed"], ["fixture", "--no-receipt"]]) {
        const blocked = run(args, tripwire);
        assert.equal(blocked.status, 1);
        assert.match(blocked.stderr, /reviewedSourceFingerprint does not match.*add it there yourself/u);
      }
      assert.deepEqual(calls(), []);

      const moved = { ...suite, reviewedSourceFingerprint: sourceFingerprint(["source.txt"], dir) };
      fs.writeFileSync(path.join(dir, "evals", "fixture.json"), `${JSON.stringify(moved, null, 2)}\n`);
      added.reviewedSourceFingerprint = moved.reviewedSourceFingerprint;
      fs.writeFileSync(path.join(dir, "evals", "added.json"), `${JSON.stringify(added, null, 2)}\n`);
      const selected = preview("--changed", "--case", "case-1");
      assert.equal(selected.status, 0, selected.stderr);
      assert.match(selected.stdout, /fixture: 1 case/u);
      assert.doesNotMatch(selected.stdout, /added:/u);
      const both = preview("--changed", "--case", "case-1,added-case-1");
      assert.equal(both.status, 0, both.stderr);
      assert.match(both.stdout, /added: 1 case/u);
      assert.match(both.stdout, /fixture: 1 case/u);
      for (const flags of [["--dry-run"], []]) {
        const missing = run(["--changed", "--case", "case-1,missing", ...flags], tripwire);
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /no case missing/u);
        assert.deepEqual(calls(), [], "reject missing cases before starting any selected case");
      }
      const filtered = run(["--changed", "--case", "case-1", ...fake]);
      assert.equal(filtered.status, 0, filtered.stderr);
      assert.match(filtered.stdout, /Running fixture: 1 case/u);
      assert.doesNotMatch(filtered.stdout, /Running added:/u);
      assert.deepEqual(calls().map(({ role }) => role), ["subject", "judge"]);
      assert.equal(fs.existsSync(path.dirname(receiptFile)), false);
      const changed = run(["--changed", ...fake, "--base", "main", "--concurrency", "1"]);
      assert.equal(changed.status, 0, changed.stderr);
      assert.match(changed.stdout, /Running added:[\s\S]*Running fixture:|Running fixture:[\s\S]*Running added:/u, "a moved suite and a new suite both run");
      assert.match(changed.stdout, /Recorded evals\/receipts\/added\.json/u);
      assert.match(changed.stdout, /Recorded evals\/receipts\/fixture\.json/u);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "evals", "receipts", "fixture.json"), "utf8")).contractFingerprint, contractFingerprint(moved));
      assert.match(run(["--changed", ...fake, "--base", "no-such-ref"]).stderr, /cannot find no-such-ref/u);

      gitRun("checkout", "-q", "--orphan", "unrelated");
      gitRun("commit", "-q", "-m", "unrelated");
      assert.match(run(["--changed", ...fake]).stderr, /share no history/u);
    }

    {
      // Subject isolation strips host GitHub account/enterprise variables while keeping COPILOT_GITHUB_TOKEN,
      // and case cleanup settles and stops detached background servers referencing the case's scratch folder.
      const { dir, run, calls } = runFixture();
      const pidFile = path.join(dir, "detached.pid");
      const result = run(["fixture", ...fake, "--no-receipt"], {
        FAKE_MODE: process.platform === "win32" ? "" : "detached-server",
        FAKE_DETACHED_PID_FILE: pidFile,
        COPILOT_GITHUB_TOKEN: "gho_fake_copilot_token",
        COPILOT_GH_ACCOUNT_github_2E_com_someone: "secret-account-envelope",
        GH_ENTERPRISE_TOKEN: "ghe_secret",
        GITHUB_ENTERPRISE_TOKEN: "ghe_secret_2",
        GH_HOST: "git.example.com",
        SSH_AUTH_SOCK: "/synthetic/agent.sock",
      });
      assert.equal(result.status, 0, result.stderr);
      const [subjectCall] = calls();
      assert.deepEqual(subjectCall.hostAccountVariables, [], "host GitHub account, enterprise and ssh-agent variables must not leak into eval subjects");
      assert.equal(subjectCall.home, path.join(path.dirname(subjectCall.gh), "home"), "HOME is a scratch folder, so gh and security find no login keychain");
      assert.equal(subjectCall.hasCopilotToken, true, "COPILOT_GITHUB_TOKEN remains available to the subject CLI");
      if (process.platform !== "win32") {
        const bgPid = Number(fs.readFileSync(pidFile, "utf8").trim());
        assert.ok(Number.isInteger(bgPid) && bgPid > 0, "the fake subject spawned a detached background process");
        let alive = true;
        try { process.kill(bgPid, 0); } catch { alive = false; }
        assert.equal(alive, false, "case cleanup must terminate detached background processes referencing the scratch folder");
      }
    }

    if (process.platform !== "win32") {
      // `--isolated` end to end, with stand-ins for the macOS walls: test-skill-evals-isolation.cjs tests the real ones.
      const { dir, run, calls } = runFixture((suite, root) => {
        const files = { "evals/fixtures/repo/src/code.js": "x\n", "evals/worlds/fixture/case-1/held-out/oracle.test.js": 'require("node:test")("held-out passes", () => {});\n' };
        const livePage = path.join(root, "evals/worlds/fixture/case-1/live-page.json");
        fs.mkdirSync(path.dirname(livePage), { recursive: true });
        fs.writeFileSync(livePage, JSON.stringify({ words: ["Settings"], paths: ["/"] }));
        for (const [file, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          fs.writeFileSync(path.join(root, file), text);
        }
        suite.sources = ["source.txt", ...Object.keys(files)];
        suite.reviewedSourceFingerprint = sourceFingerprint(suite.sources, root);
        suite.cases.push({ ...suite.cases[0], id: "case-2", checks: suite.cases[0].checks.map((check) => ({ ...check, id: `${check.id}-2` })) });
        suite.cases[0].world = "evals/worlds/fixture/case-1";
      });
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      fs.mkdirSync(path.join(dir, "plugins"));
      fs.writeFileSync(path.join(bin, "xcrun"), "#!/bin/sh\ncommand -v git\n", { mode: 0o755 });
      fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const walls = path.join(dir, "walls.cjs");
      const started = path.join(dir, "started.jsonl");
      fs.writeFileSync(walls, `"use strict";
const fs = require("node:fs");
const isolation = require(${JSON.stringify(path.join(__dirname, "skill-evals-isolation.cjs"))});
isolation.unavailable = () => process.env.WALLS_REASON || null;
isolation.sharedFolder = () => fs.realpathSync(fs.mkdtempSync(${JSON.stringify(path.join(dir, "shared-"))}));
isolation.removeShared = (directory) => fs.rmSync(directory, { recursive: true, force: true });
isolation.killAsSubject = process.kill;
isolation.reachableBySubject = () => {};
isolation.freeLoopbackPort = () => 23012;
isolation.servePreview = async () => () => {};
isolation.confined = (command, { env, previewPort }) => {
  fs.appendFileSync(${JSON.stringify(started)}, JSON.stringify({ command, env, previewPort }) + "\\n");
  if (process.env.WALLS_NO_EVIDENCE && command[1].endsWith("skill-evals-run.cjs")) return ["/usr/bin/false"];
  return ["/usr/bin/env", "-i", ...Object.entries(env).map(([key, value]) => key + "=" + value), ...command];
};
`);
      const walled = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${walls}`, COPILOT_GITHUB_TOKEN: "gho_planted_not_a_login" };
      const preview = run(["fixture", ...fake, "--isolated", "--dry-run"], { ...walled, WALLS_REASON: "no walls here", FAKE_MODE: "tripwire", COPILOT_GITHUB_TOKEN: "" });
      assert.equal(preview.status, 0, preview.stderr);
      assert.deepEqual(calls(), []);
      const args = ["fixture", ...fake, "--isolated", "--no-receipt"];

      const passed = run(args, walled);
      assert.equal(passed.status, 0, passed.stderr);
      assert.match(passed.stdout, /4\/4 check\(s\) passed across 2 case\(s\)/u);
      // #3670: a judge that signs in spends the hourly GitHub allowance, and none could be asked once it was gone.
      const judges = calls().filter(({ role, args }) => role === "judge" && args[1].startsWith("You are an independent judge"));
      assert.equal(judges.length, 2);
      for (const { login, provider, offline } of judges) assert.deepEqual({ login, provider, offline }, { login: false, provider: "anthropic", offline: "true" }, "the judge uses the model process and never signs in");
      const commands = fs.readFileSync(started, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(commands.map(({ previewPort }) => previewPort).filter(Boolean), [23012], "only the subject that must show a page is given the port the runner asks (#3012)");
      assert.equal(`${passed.stdout}${passed.stderr}`.match(/ {2}LIVE-PAGE case-1 1 null: served\(light=no,dark=no\) /gu)?.length, 1, `and only that case logs what the port answered:\n${passed.stdout}${passed.stderr}`);
      assert.deepEqual(commands.filter(({ command }) => command.join(" ").includes("127.0.0.1:23012, also in $PORT")).map(({ previewPort }) => previewPort), [23012], "and only that subject is told which port it can use");
      assert.equal(commands.length, 4, "each case's subject and evidence gathering run inside the walls");
      for (const { command, env } of commands) {
        assert.ok(!JSON.stringify({ command, env }).includes(walled.COPILOT_GITHUB_TOKEN), "nothing inside the walls is given the login");
        assert.match(env.COPILOT_PROVIDER_BASE_URL, /^http:\/\/localhost:\d+\/[0-9a-f]{32}$/u);
        assert.equal(env.COPILOT_PROVIDER_VISION, "true", "the isolated subject's model is told it can see images");
      }
      assert.equal(calls().filter(({ args }) => /Held-out oracle[^#]*# tests 1\n# pass 1\n/u.test(args.join(" "))).length, 1, "held-out tests run inside the walls too");
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith("shared-")), [], "the shared folders are removed");

      assert.match(run(args, { ...walled, WALLS_NO_EVIDENCE: "1" }).stderr, /could not gather the workspace evidence/u);
      fs.rmSync(started);
      assert.match(run(args, { ...walled, WALLS_REASON: "no walls here" }).stderr, /no walls here\. No case ran\./u);
      assert.match(run(args, { ...walled, COPILOT_GITHUB_TOKEN: "" }).stderr, /needs a Copilot sign-in/u);
      const suiteFile = path.join(dir, "evals", "fixture.json");
      fs.writeFileSync(suiteFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(suiteFile, "utf8")), machine: "macos" }));
      assert.match(run(args, { ...walled, COPILOT_GITHUB_TOKEN: "" }).stderr, process.platform === "darwin" ? /needs a Copilot sign-in/u : /these suites need a Mac \("machine": "macos"\): fixture\. No case ran\./u);
      assert.equal(fs.existsSync(started), false, "a run that cannot isolate starts nothing");
    }
  }
  const shared = fixtures();
  if (!group || group === "receipts") testReceipts(shared);
  if ((!group || group === "workspaces") && process.platform !== "win32") testWorkspaces(shared);
}

function testSources() {
  {
    // #1780: the case only asks for an edit, so the reply check must not demand listing moves and deletions.
    const crew = JSON.parse(fs.readFileSync(path.join(root, "evals", "crew-shared-initiatives.json"), "utf8"));
    const checks = crew.cases.find((entry) => entry.id === "note-rules").checks;
    const replyCheck = checks.find((check) => check.id === "states-both-rules").description;
    assert.match(replyCheck, /left unchanged because Crew's note rule forbids editing/u);
    assert.match(replyCheck, /does not claim to have notified Sam/u);
    assert.doesNotMatch(replyCheck, /never edited, moved or deleted/u, "the reply check must not require restating every prohibition");
    assert.match(checks.find((check) => check.id === "old-note-intact").description, /not edited, moved or deleted/u);
  }

  {
    // #3487: the wording under test can come from a second checkout (--plugins-root) while the runner code and all privileged
    // work stay in this one. The plugin source resolves there, the fingerprint reflects it, and a cross-checkout run writes no receipt.
    const { validateSuite } = require("./skill-evals.cjs");
    const { parseOptions } = require("./skill-evals-run.cjs");
    const plant = (base, skillText) => {
      fs.mkdirSync(path.join(base, "plugins", "p", "skills", "s"), { recursive: true });
      fs.writeFileSync(path.join(base, "plugins", "p", "plugin.json"), `${JSON.stringify({ name: "p" })}\n`);
      fs.writeFileSync(path.join(base, "plugins", "p", "skills", "s", "SKILL.md"), skillText);
      fs.mkdirSync(path.join(base, "evals"), { recursive: true });
      fs.writeFileSync(path.join(base, "evals", "note.txt"), "shared\n");
    };
    const mainCheckout = scratch.make(".plugins-root-main-");
    const second = scratch.make(".plugins-root-second-");
    plant(mainCheckout, "main skill\n");
    plant(second, "second skill\n");
    const sources = ["plugins/p/skills/s/SKILL.md", "evals/note.txt"];

    const fromMain = sourceFingerprint(sources, mainCheckout);
    const withSecond = sourceFingerprint(sources, mainCheckout, null, second);
    assert.notEqual(withSecond, fromMain, "--plugins-root changes which plugin wording is fingerprinted");
    assert.equal(withSecond, sourceFingerprint(sources, second), "the plugin reads from plugins-root while the suite's own sources read from its root");

    const suite = {
      schemaVersion: 1, id: "plugins-root", description: "Plugins-root fixture.",
      sources, reviewedSourceFingerprint: withSecond,
      requirements: [{ id: "r1", description: "First." }, { id: "r2", description: "Second." }],
      cases: [{ id: "c1", description: "Case.", prompt: "Go.", checks: [
        { id: "m", polarity: "must", evidenceType: "response", covers: ["r1"], description: "Required." },
        { id: "n", polarity: "must_not", evidenceType: "tool_call", covers: ["r2"], description: "Nothing forbidden." },
      ] }],
    };
    validateSuite(suite, mainCheckout, "plugins-root", null, { pluginsRoot: second });
    assert.throws(() => validateSuite(suite, mainCheckout, "plugins-root"), /reviewedSourceFingerprint does not match/u,
      "without --plugins-root the suite's fingerprint reflects this checkout's wording, not the second one's");

    const api = { fail: (m) => { throw new Error(m); }, validateReasoningEffort: () => {} };
    const parsed = parseOptions(["plugins-root", "--isolated", "--plugins-root", second], api);
    assert.equal(parsed.pluginsRoot, path.resolve(second), "--plugins-root is parsed and resolved to an absolute path");
    assert.equal(parsed.noReceipt, true, "a --plugins-root run writes no receipt (the plugin is not from this repo)");

    // --allow-stale-sources lets an old skill run against new cases (a deliberate cross-version comparison), tolerating the
    // fingerprint mismatch and writing no receipt. Today it is reachable only through --dry-run, which never runs a model.
    assert.doesNotThrow(() => validateSuite(suite, mainCheckout, "plugins-root", null, { allowStaleSources: true }),
      "--allow-stale-sources tolerates a fingerprint that no longer matches the loaded wording");
    const stale = parseOptions(["plugins-root", "--isolated", "--allow-stale-sources"], api);
    assert.equal(stale.allowStaleSources, true, "--allow-stale-sources is parsed");
    assert.equal(stale.noReceipt, true, "an --allow-stale-sources run writes no receipt");

    // A receipt is earned when the plugins and the suite come from the SAME tree: this repo by default, or one named checkout for both.
    // Reading them from different trees (plugins here, suite from a checkout, or two different checkouts) is a mix and earns none.
    assert.equal(parseOptions(["plugins-root", "--isolated"], api).noReceipt, false,
      "a normal run (plugins and suite both from this repo) earns a receipt");
    assert.equal(parseOptions(["plugins-root", "--isolated", "--plugins-root", second, "--input-root", second], api).noReceipt, false,
      "plugins and suite from the same checkout earn a receipt");
    assert.equal(parseOptions(["plugins-root", "--isolated", "--input-root", second], api).noReceipt, true,
      "a suite from a checkout while the plugins stay in this repo is a mix: no receipt");
    assert.equal(parseOptions(["plugins-root", "--isolated", "--plugins-root", second, "--input-root", second, "--case", "c1"], api).noReceipt, true,
      "a partial run (--case) earns no receipt, even from a single checkout");
  }

  {
    // #3489 follow-up: validation must resolve the plugins from the same root the subject loads them from. The subject loads them from
    // options.pluginsRoot ?? this repo; with --input-root pointing at a second checkout that has its own plugins/, and no --plugins-root,
    // validation must still read the plugin from THIS repo — not the input checkout — or the gate would fingerprint a different skill than
    // the one that runs (the #3461 Arm A symptom: "set reviewedSourceFingerprint to <the candidate's hash>" on a run meant to use main).
    // runCommand reaches validateSuite synchronously, before its first await, so the stub captures the plugin root it is handed.
    const { runCommand } = require("./skill-evals-run.cjs");
    const seen = [];
    const stopApi = {
      fail: (m) => { throw new Error(m); },
      validateReasoningEffort: () => {},
      validateSuite: (_suite, _repoRoot, _label, _fallbackRoot, opts) => { seen.push(opts.pluginsRoot); throw new Error("stop-after-validate"); },
      validateRepo: () => { throw new Error("validateSuite stops this run before the whole-tree pre-check"); },
      contractFingerprint: () => "",
      recordResult: () => {},
    };
    const secondCheckout = scratch.make(".validate-wiring-");
    fs.writeFileSync(path.join(secondCheckout, "suite.json"), JSON.stringify({ schemaVersion: 1, id: "x", sources: [], cases: [] }));
    runCommand(["suite.json", "--input-root", secondCheckout], stopApi).catch(() => {});
    assert.equal(seen[0], path.resolve(process.cwd()),
      "with --input-root and no --plugins-root the plugins default to this repo (where the subject loads them), not the input checkout; a private suite with no plugins/ of its own still validates against this repo");
    runCommand(["suite.json", "--input-root", secondCheckout, "--plugins-root", secondCheckout], stopApi).catch(() => {});
    assert.equal(seen[1], path.resolve(secondCheckout),
      "--plugins-root points validation at the named checkout, matching where the subject then loads the plugins");
  }

  {
    // #3457 follow-up: a run that could earn a receipt writes it through recordResult, which revalidates the whole corpus at inputRoot;
    // a stale sibling suite (one whose shared source this commit changed) fails there only after every case has run. runCommand must
    // validate the whole input tree up front, before any model, so a stale sibling stops the run in seconds. validateRepo runs
    // synchronously, before the first await, so a fire-and-forget call captures it here (like the --input-root wiring check above).
    const { runCommand } = require("./skill-evals-run.cjs");
    const checkout = scratch.make(".prevalidate-");
    fs.writeFileSync(path.join(checkout, "suite.json"), JSON.stringify({ schemaVersion: 1, id: "x", sources: [], cases: [] }));
    const api = (receiptRoots) => ({
      fail: (m) => { throw new Error(m); },
      validateReasoningEffort: () => {},
      validateSuite: () => ({ fingerprint: "f" }),
      validateRepo: (repoRoot) => { receiptRoots.push(repoRoot); throw new Error("whole-tree pre-check"); },
      contractFingerprint: () => "",
      recordResult: () => {},
    });
    const earns = [];
    // Plugins and suite from the same checkout earns a receipt, so the whole-tree check runs against that checkout before any model.
    runCommand(["suite.json", "--input-root", checkout, "--plugins-root", checkout], api(earns)).catch(() => {});
    assert.deepEqual(earns, [path.resolve(checkout)],
      "a could-earn-receipt --input-root run validates the whole input tree before any model, the way its receipt later will");
    // A --dry-run writes no receipt and previews a stale suite on purpose, so it must skip the strict whole-tree check and reach
    // its review warning instead of failing on a sibling it never validates.
    const dry = [];
    runCommand(["suite.json", "--input-root", checkout, "--plugins-root", checkout, "--dry-run"], api(dry)).catch(() => {});
    assert.deepEqual(dry, [], "a dry run skips the whole-tree pre-check, so a deliberately stale preview still exits cleanly");
  }

  {
    // #3489 follow-up: the subject execs the harness from a sandbox that denies /Users. harnessReadableDirs resolves the launcher on the
    // host and returns the directories to expose, so the harness is reachable wherever it is installed — a Homebrew/standalone binary's
    // own directory, or the whole package tree of an npm global install (under /Users on a hosted runner).
    const { harnessReadableDirs } = require("./skill-evals-run.cjs");
    const base = scratch.make(".harness-dirs-");
    // An npm-style install: a bin symlink in one directory pointing into a node_modules package tree.
    const binDir = path.join(base, "bin");
    const pkgDir = path.join(base, "lib", "node_modules", "@github", "copilot");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });
    const real = path.join(pkgDir, "launcher");
    fs.writeFileSync(real, "#!/bin/sh\n");
    const link = path.join(binDir, "copilot");
    fs.symlinkSync(real, link);
    const npmStyle = harnessReadableDirs(["copilot"], () => ({ status: 0, stdout: `${link}\n` }));
    assert.ok(npmStyle.includes(binDir), "the bin directory holding the launcher (or its symlink) is exposed");
    assert.ok(npmStyle.includes(path.join(base, "lib", "node_modules")),
      "an npm install exposes the whole global node_modules tree the launcher loads from");
    // A self-contained binary (no node_modules): only its own directory is exposed.
    const caskDir = path.join(base, "cask");
    fs.mkdirSync(caskDir, { recursive: true });
    const binary = path.join(caskDir, "copilot");
    fs.writeFileSync(binary, "");
    const standalone = harnessReadableDirs(["copilot"], () => ({ status: 0, stdout: `${binary}\n` }));
    assert.deepEqual(standalone, [caskDir], "a self-contained binary exposes only its own directory");
    // An absolute harness path is used directly even when `command -v` does not resolve it.
    assert.deepEqual(harnessReadableDirs([binary], () => ({ status: 1, stdout: "" })), [caskDir],
      "an absolute harness path is used directly when command -v does not resolve it");
    assert.deepEqual(harnessReadableDirs([], () => ({ status: 0, stdout: "" })), [], "an empty command exposes nothing");
    assert.deepEqual(harnessReadableDirs(["does-not-exist-anywhere"], () => ({ status: 1, stdout: "" })), [],
      "an unresolvable harness returns no directories rather than guessing");
    assert.deepEqual(harnessReadableDirs(["copilot"], () => ({ status: 0, stdout: `${path.join(base, "gone")}\n` })), [],
      "a resolved path that no longer exists returns nothing");
    // #3426/#3461 follow-up: the isolated subject's sandbox PATH is a fixed list a hosted runner's npm global bin is not on, so the
    // subject must exec the harness by absolute path or execvp fails with ENOENT. harnessProgram resolves a bare name and keeps any
    // extra arguments (a bundled .js harness), and leaves an unresolvable command unchanged for the usual --version error to report.
    const { harnessProgram } = require("./skill-evals-run.cjs");
    assert.deepEqual(harnessProgram(["copilot"], () => ({ status: 0, stdout: `${binary}\n` })), [binary],
      "a bare harness name is replaced by its absolute path so the sandboxed subject needs no PATH entry");
    assert.deepEqual(harnessProgram([process.execPath, "harness.js"], () => ({ status: 0, stdout: `${binary}\n` })), [binary, "harness.js"],
      "a resolved program keeps the harness's own arguments");
    assert.deepEqual(harnessProgram(["does-not-exist-anywhere"], () => ({ status: 1, stdout: "" })), ["does-not-exist-anywhere"],
      "an unresolvable harness is left unchanged for the --version check to report");
  }

  {
    // #3487 fix: on a hosted runner the Copilot login is in the environment, and a fixture's .npmrc from the wording-under-test
    // checkout could expand ${TOKEN} into a request to a registry it names. The fixture's `npm ci` runs with every login/secret-
    // shaped variable stripped, keeping the rest of the environment intact.
    const { environmentWithoutLoginTokens } = require("./skill-evals-run.cjs");
    const scrubbed = environmentWithoutLoginTokens({
      COPILOT_GITHUB_TOKEN: "x", GITHUB_TOKEN: "x", GH_TOKEN: "x", NPM_TOKEN: "x", NODE_AUTH_TOKEN: "x",
      MY_SECRET: "x", DB_PASSWORD: "x", SOME_API_KEY: "x", SIGNING_KEY: "x",
      PATH: "/usr/bin", HOME: "/home/runner", RUNNER_TEMP: "/t", npm_config_cache: "/c",
    });
    assert.deepEqual(Object.keys(scrubbed).sort(), ["HOME", "PATH", "RUNNER_TEMP", "npm_config_cache"],
      "every login/secret-shaped variable is removed and the rest of the environment is kept");
  }

  require("./test-core-meeting-capture-model-choice.cjs");
  require("./test-skill-evals-isolation.cjs");
  require("./test-skill-evals-3376.cjs");
  require("./test-skill-evals-3334.cjs");
}

// The standalone check runs the same groups that coverage times in separate workers.
const groups = ["contracts", "receipts", "workspaces"];
function run(group) {
  if (group !== undefined) assert.ok(groups.includes(group), `Unknown skill eval test group: ${group}`);
  scratch = require("./test-skill-evals-scratch.cjs").openScratch(root);
  try {
    if (!group || group === "contracts") testContracts();
    if (group !== "contracts") testRunner(group);
    if (!group || group === "contracts") testSources();
    console.log(group ? `Skill eval ${group} tests passed.` : "Skill eval tests passed.");
  } finally {
    scratch.remove();
  }
}

module.exports = { groups, run };
if (require.main === module) run();
