import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { makeLegacyFixture } from "./helpers/legacy-fixture.mjs";
import { repository, workRoot } from "./helpers/paths.mjs";

const require = createRequire(import.meta.url);
const legacy = require(path.join(repository, "scripts/skill-evals.cjs"));
const base = workRoot("legacy-contract");
let number = 0;
function fixture() {
  const root = path.join(base, String(++number));
  const { suite, receipt } = makeLegacyFixture(root, "validate-ok");
  return { root, suite, receipt, save() {
    fs.writeFileSync(path.join(root, "evals/fixture.json"), JSON.stringify(this.suite));
    fs.writeFileSync(path.join(root, "receipt.json"), JSON.stringify(this.receipt));
  } };
}

test("unchanged legacy source and corpus loading error paths remain synchronous", () => {
  const item = fixture();
  for (const sources of [null, [], [""], ["source.txt", "source.txt"], [path.join(item.root, "source.txt")], ["absent"], [".."]]) assert.throws(() => legacy.sourceFingerprint(sources, item.root));
  fs.mkdirSync(path.join(item.root, "directory"));
  assert.throws(() => legacy.sourceFingerprint(["directory"], item.root));
  fs.writeFileSync(path.join(base, "outside"), "outside");
  fs.symlinkSync(path.join(base, "outside"), path.join(item.root, "link"));
  assert.throws(() => legacy.sourceFingerprint(["link"], item.root), /resolves outside/);
  fs.writeFileSync(path.join(item.root, "evals/fixture.json"), "{");
  assert.throws(() => legacy.validateRepo(item.root), /invalid JSON/);
  for (const mode of ["missing", "file", "empty"]) {
    const root = path.join(base, `no-corpus-${mode}`);
    fs.mkdirSync(root);
    if (mode === "file") fs.writeFileSync(path.join(root, "evals"), "not a directory");
    if (mode === "empty") fs.mkdirSync(path.join(root, "evals"));
    assert.throws(() => legacy.validateRepo(root));
  }
});

test("unchanged legacy suite validation rejects every malformed structural boundary", () => {
  const mutations = [
    x => { x.suite = null; },
    x => { x.suite.schemaVersion = 2; },
    x => { x.suite.id = ""; },
    x => { x.suite.description = ""; },
    x => { x.suite.sources = {}; },
    x => { x.suite.sources = []; },
    x => { x.suite.reviewedSourceFingerprint = "bad"; },
    x => { x.suite.requirements = {}; },
    x => { x.suite.requirements = []; },
    x => { x.suite.cases = {}; },
    x => { x.suite.cases = []; },
    x => { x.suite.requirements = [null]; },
    x => { x.suite.requirements[0].id = ""; },
    x => { x.suite.requirements[0].description = ""; },
    x => { x.suite.requirements.push({ ...x.suite.requirements[0] }); },
    x => { x.suite.cases = [null]; },
    x => { x.suite.cases[0].id = ""; },
    x => { x.suite.cases[0].description = ""; },
    x => { x.suite.cases[0].prompt = ""; },
    x => { x.suite.cases[0].checks = {}; },
    x => { x.suite.cases.push(structuredClone(x.suite.cases[0])); },
    x => { x.suite.cases[0].checks = [null]; },
    ...["id", "polarity", "evidenceType", "description"].map(field => x => { x.suite.cases[0].checks[0][field] = ""; }),
    x => { x.suite.cases[0].checks[0].covers = {}; },
    x => { x.suite.cases[0].checks[0].covers = []; },
    x => { x.suite.cases[0].checks[0].covers = [""]; },
    x => { x.suite.cases[0].checks[0].covers = ["required", "required"]; },
    x => { x.suite.cases[0].checks[0].covers = ["unknown"]; },
    x => { x.suite.cases[0].checks.push({ ...x.suite.cases[0].checks[0] }); },
    x => { x.suite.cases[0].checks.shift(); },
    x => { x.suite.requirements.push({ id: "uncovered", description: "Uncovered requirement." }); },
  ];
  for (const mutate of mutations) {
    const item = fixture();
    mutate(item);
    item.save();
    assert.throws(() => legacy.validateRepo(item.root));
  }
});

test("unchanged legacy corpus prevents all four forms of cross-suite identity reuse", () => {
  for (const duplicate of ["suite", "requirement", "case", "check"]) {
    const item = fixture();
    const second = structuredClone(item.suite);
    if (duplicate !== "suite") second.id = "second-suite";
    if (["case", "check"].includes(duplicate)) {
      second.requirements[0].id = "second-requirement";
      for (const check of second.cases[0].checks) check.covers = ["second-requirement"];
    }
    if (duplicate === "check") second.cases[0].id = "second-case";
    fs.writeFileSync(path.join(item.root, "evals/second.json"), JSON.stringify(second));
    assert.throws(() => legacy.validateRepo(item.root), new RegExp(`duplicate ${duplicate}`));
  }
});

test("unchanged legacy receipt validation retains malformed run, timestamp, case and check failures", () => {
  const mutations = [
    x => { x.receipt = null; },
    x => { x.receipt.schemaVersion = 2; },
    ...["suiteId", "sourceFingerprint", "contractFingerprint"].map(field => x => { x.receipt[field] = ""; }),
    ...["actor", "model", "runtimeRevision"].map(field => x => { x.receipt.run[field] = ""; }),
    x => { x.receipt.run.startedAt = null; },
    x => { x.receipt.run.startedAt = "not a timestamp"; },
    x => { x.receipt.run.startedAt = "2026-13-01T00:00:00Z"; },
    x => { x.receipt.run.completedAt = "2025-01-01T00:00:00Z"; },
    x => { x.receipt.cases = [null]; },
    x => { x.receipt.cases[0].id = ""; },
    x => { x.receipt.cases[0].checks = {}; },
    x => { x.receipt.cases.push(structuredClone(x.receipt.cases[0])); },
    x => { x.receipt.cases[0].id = "extra"; },
    x => { x.receipt.cases = []; },
    x => { x.receipt.cases[0].checks = [null]; },
    x => { x.receipt.cases[0].checks[0].id = ""; },
    x => { x.receipt.cases[0].checks[0].passed = "true"; },
    x => { x.receipt.cases[0].checks[0].evidence = ""; },
    x => { x.receipt.cases[0].checks[0].id = "extra"; },
    x => { x.receipt.cases[0].checks.push({ ...x.receipt.cases[0].checks[0] }); },
  ];
  for (const mutate of mutations) {
    const item = fixture();
    mutate(item);
    item.save();
    assert.throws(() => legacy.verifyReceipt("receipt.json", item.root));
  }
  const valid = fixture();
  valid.receipt.run.startedAt = "2026-01-01T00:00:00.5Z";
  valid.receipt.run.completedAt = "2026-01-01T00:00:00.500Z";
  valid.save();
  assert.equal(legacy.verifyReceipt("receipt.json", valid.root).suiteId, "fixture");
});

test("unchanged legacy library verification uses the caller's working directory when omitted", () => {
  const item = fixture();
  const original = process.cwd();
  try {
    process.chdir(item.root);
    assert.equal(legacy.verifyReceipt("receipt.json").suiteId, "fixture");
  } finally { process.chdir(original); }
});

function measuredFixture() {
  const item = fixture();
  const run = (id, passed, failed, unjudged) => ({ url: `https://github.com/ourostack/desk/actions/runs/${id}`, passed, failed, unjudged });
  item.suite.knownFailure = {
    issue: "https://github.com/owner/repo/issues/1", case: "ordinary", observed: "2026-12-27",
    counts: {
      caseFingerprint: legacy.caseFingerprint(item.suite, item.suite.cases[0], item.root),
      subjectModel: "writer", judgeModel: "reader", reasoningEffort: "medium", isolated: true,
      main: { commit: "a".repeat(40), runs: [run(101, 7, 4, 1), run(102, 0, 1, 0)] },
      change: { commit: "b".repeat(40), runs: [run(103, 12, 0, 0)] },
    },
  };
  return item;
}

test("linked counts keep a listed case through either verdict without changing the receipt fingerprint", () => {
  const item = measuredFixture();
  const verify = () => legacy.verifyReceipt("receipt.json", item.root);
  for (const change of [item.suite.knownFailure.counts.change, null]) {
    item.suite.knownFailure.counts.change = change;
    for (const passed of [true, false]) {
      item.receipt.cases[0].checks[0].passed = passed;
      item.save();
      assert.equal(verify().excused, passed ? 0 : 1);
    }
  }
  item.receipt.cases[0].checks[0].passed = null;
  item.save();
  assert.throws(verify, /boolean passed/);
  item.receipt.cases[0].checks.shift();
  item.save();
  assert.throws(verify, /missing check/);
  item.receipt.cases = [];
  item.save();
  assert.throws(verify, /missing result case/);
});

test("a mixed list never asks to clear the measured case because a legacy case passed", () => {
  const item = measuredFixture();
  const other = structuredClone(item.suite.cases[0]);
  other.id = "other";
  for (const check of other.checks) check.id += "-other";
  item.suite.cases.push(other);
  item.receipt.contractFingerprint = legacy.contractFingerprint(item.suite);
  item.receipt.cases.push({ id: other.id, checks: other.checks.map(({ id }) => ({ id, passed: true, evidence: "Pass." })) });
  const known = item.suite.knownFailure;
  const verify = () => legacy.verifyReceipt("receipt.json", item.root);
  item.receipt.cases[1].checks[0].passed = false;
  item.save();
  assert.throws(verify, /failed check: positive-other/);
  item.suite.knownFailure = [known, { issue: known.issue, case: "other", observed: known.observed }];
  item.save();
  assert.equal(verify().excused, 1);
  item.receipt.cases[1].checks[0].passed = true;
  item.save();
  assert.throws(verify, error => {
    assert.match(error.message, /without counts: other/);
    assert.doesNotMatch(error.message, /ordinary/);
    return true;
  });
});

test("legacy entries still need a miss and cannot substitute for missing verdicts", () => {
  const item = measuredFixture();
  const verify = () => legacy.verifyReceipt("receipt.json", item.root);
  const known = item.suite.knownFailure;
  item.suite.knownFailure = { issue: known.issue, case: known.case, observed: known.observed };
  item.save();
  assert.throws(verify, /still records a knownFailure/);
  item.receipt.cases[0].checks[0].passed = false;
  item.save();
  assert.equal(verify().excused, 1);
  item.receipt.cases[0].checks.pop();
  item.save();
  assert.throws(verify, /missing check/);
});

test("a case measurement binds the loaded world and shared fixture, including undeclared fixture files", () => {
  const item = measuredFixture();
  const scenario = item.suite.cases[0];
  scenario.world = "evals/worlds/fixture/ordinary";
  const world = `${scenario.world}/desk/note.txt`;
  const fixtureFile = "evals/fixtures/widget/src/data.txt";
  item.suite.sources.push(world, fixtureFile);
  for (const name of [world, fixtureFile]) {
    fs.mkdirSync(path.dirname(path.join(item.root, name)), { recursive: true });
    fs.writeFileSync(path.join(item.root, name), "first");
  }
  const refresh = () => {
    item.suite.reviewedSourceFingerprint = legacy.sourceFingerprint(item.suite.sources, item.root);
    item.save();
  };
  const fingerprint = () => legacy.caseFingerprint(item.suite, scenario, item.root);
  const original = process.cwd();
  try {
    process.chdir(item.root);
    item.suite.knownFailure.counts.caseFingerprint = legacy.caseFingerprint(item.suite, scenario);
  } finally { process.chdir(original); }
  refresh();
  assert.equal(legacy.validateRepo(item.root).cases, 1);
  const excluded = path.join(item.root, "evals/fixtures/widget/node_modules/package");
  fs.mkdirSync(excluded, { recursive: true });
  fs.writeFileSync(path.join(excluded, "generated.txt"), "not copied");
  assert.equal(fingerprint(), item.suite.knownFailure.counts.caseFingerprint);
  for (const name of [world, fixtureFile, "evals/fixtures/widget/src/extra.txt"]) {
    fs.writeFileSync(path.join(item.root, name), "changed");
    refresh();
    assert.throws(() => legacy.validateRepo(item.root), /caseFingerprint/);
    item.suite.knownFailure.counts.caseFingerprint = fingerprint();
  }
  fs.symlinkSync(path.join(item.root, world), path.join(item.root, "evals/fixtures/widget/link"));
  assert.throws(fingerprint, /regular file/);
  assert.throws(() => legacy.caseFingerprint(item.suite, { ...scenario, world: ".." }, item.root), /outside repository/);
  fs.symlinkSync(base, path.join(item.root, "outside"), "dir");
  assert.throws(() => legacy.caseFingerprint(item.suite, { ...scenario, world: "outside" }, item.root), /outside repository/);
});

test("a case measurement expires when a stand-in loses execute permission without changing bytes", { skip: process.platform === "win32" }, () => {
  const item = measuredFixture();
  const scenario = item.suite.cases[0];
  scenario.world = "evals/worlds/fixture/ordinary";
  const source = `${scenario.world}/bin/gh`;
  const command = path.join(item.root, source);
  fs.mkdirSync(path.dirname(command), { recursive: true });
  fs.writeFileSync(command, "inert stand-in");
  fs.chmodSync(command, 0o755);
  item.suite.sources.push(source);
  item.suite.reviewedSourceFingerprint = legacy.sourceFingerprint(item.suite.sources, item.root);
  item.suite.knownFailure.counts.caseFingerprint = legacy.caseFingerprint(item.suite, scenario, item.root);
  item.save();

  fs.chmodSync(command, 0o555);
  assert.equal(legacy.validateRepo(item.root).cases, 1);
  fs.chmodSync(command, 0o444);
  assert.throws(() => legacy.validateRepo(item.root), /caseFingerprint/);
});

test("a case with an executable stand-in has the same fingerprint on Windows as elsewhere", (t) => {
  const scenario = { ...measuredFixture().suite.cases[0], world: "evals/worlds/fixture/windows" };
  const suite = { id: "fixture", sources: [] };
  const print = (platform, executable) => {
    const { root } = fixture();
    const source = `${scenario.world}/bin/gh`;
    fs.mkdirSync(path.join(root, scenario.world, "bin"), { recursive: true });
    fs.writeFileSync(path.join(root, source), "inert stand-in");
    const git = (...args) => assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
    git("init", "-q");
    git("add", "--", source);
    git("update-index", `--chmod=${executable ? "+x" : "-x"}`, source);
    // Leave the permission on disk wrong for Windows, which must not read it.
    fs.chmodSync(path.join(root, source), executable === (platform === "Linux") ? 0o755 : 0o644);
    const system = t.mock.method(os, "type", () => platform);
    try { return legacy.caseFingerprint(suite, scenario, root); }
    finally { system.mock.restore(); }
  };
  assert.notEqual(print("Windows_NT", true), print("Windows_NT", false));
  if (process.platform === "win32") return t.diagnostic("Only another platform can compare its own permissions.");
  assert.equal(print("Windows_NT", true), print("Linux", true));
  assert.equal(print("Windows_NT", false), print("Linux", false));
});

test("only comparable completed rounds count, and main must have a measured miss", () => {
  for (const [mutate, message] of [
    [c => { c.main.runs[0].passed = 6; c.main.runs[0].unjudged = 20; }, /main.*12 judged/],
    [c => { c.main.runs = [{ ...c.main.runs[0], passed: 12, failed: 0, unjudged: 2 }]; }, /main.*miss/],
    [c => { c.change.runs[0].passed = 11; c.change.runs[0].unjudged = 1; }, /change.*12 judged/],
    [c => { delete c.change; }, /counts/],
    [c => { c.change = null; c.changeCommit = "b".repeat(40); }, /counts/],
    [c => { c.change = null; c.main.runs[0].failed = 0; c.main.runs[1].failed = 0; c.main.runs[0].passed = 12; }, /main.*miss/],
    [c => { c.change.commit = c.main.commit; }, /different commits/],
    [c => { c.change.runs[0].url = "https://github.com/other/project/actions/runs/103"; }, /run URL/],
    [c => { c.change = {}; }, /change.*commit/],
    [c => { c.main.commit = "abc"; }, /main.*commit/],
    [c => { c.main = null; }, /main.*commit/],
    [c => { c.change.runs = "unknown"; }, /change.*runs/],
    [c => { c.main.runs = []; }, /main.*runs/],
    [c => { c.main.runs[0].url = "https://github.com/owner/repo/issues/123"; }, /run URL/],
    [c => { c.change.runs[0].url = null; }, /run URL/],
    [c => { c.main.runs[0].url = "https://github.com/owner/../actions/runs/101"; }, /run URL/],
    [c => { c.change.runs[0].url = c.main.runs[0].url; }, /duplicate run/],
    [c => { c.main.runs[1].url = c.main.runs[0].url; }, /duplicate run/],
    [c => { c.change.runs[0].passed = "12"; }, /integer/],
    [c => { c.main.runs[0].failed = -1; }, /integer/],
    [c => { c.main.runs[1].unjudged = 0.5; }, /integer/],
    [c => { c.main.runs[0].passed = Number.MAX_SAFE_INTEGER; }, /integer/],
    [c => { delete c.main.runs[1].unjudged; }, /run URL/],
    [c => { c.change.runs[0].subjectModel = "different"; }, /run URL/],
    [c => { c.change.isolated = false; }, /change.*commit/],
    [c => { c.judgeModel = ""; }, /counts/],
    [c => { c.subjectModel = null; }, /counts/],
    [c => { c.isolated = "false"; }, /counts/],
    [c => { c.reasoningEffort = "unknown"; }, /reasoningEffort/],
    [c => { c.caseFingerprint = "0".repeat(64); }, /caseFingerprint/],
    [(_, item) => { item.suite.cases[0].checks[0].description = "A different check."; }, /caseFingerprint.*delete counts and keep the rest/],
    [(_, item) => { item.suite.cases[0].prompt = "A different task."; }, /caseFingerprint/],
    [(_, item) => { item.suite.knownFailure.counts = null; }, /counts/],
  ]) {
    const item = measuredFixture();
    mutate(item.suite.knownFailure.counts, item);
    item.save();
    assert.throws(() => legacy.validateRepo(item.root), message, String(mutate));
  }
});

// One hosted run in which two cases missed and neither was listed, as the runner keeps it.
const keptRun = "https://github.com/ourostack/desk/actions/runs/100/attempts/1";
function keptFixture() {
  const item = measuredFixture();
  const other = structuredClone(item.suite.cases[0]);
  other.id = "other";
  for (const check of other.checks) check.id += "-other";
  item.suite.cases.push(other);
  const known = item.suite.knownFailure;
  delete item.suite.knownFailure;
  item.receipt.contractFingerprint = legacy.contractFingerprint(item.suite);
  item.receipt.cases.push({ id: other.id, checks: other.checks.map(({ id }) => ({ id, passed: true, evidence: "Pass." })) });
  for (const { checks } of item.receipt.cases) checks[0].passed = false;
  Object.assign(item.receipt.run, { subjectModel: "writer", judgeModel: "reader", reasoningEffort: "medium", url: keptRun, unlistedMisses: ["ordinary", "other"] });
  const counts = structuredClone(known.counts);
  counts.caseFingerprint = legacy.caseFingerprint(item.suite, other, item.root);
  const settled = { case: "other", run: keptRun, counts };
  const verify = () => { item.save(); return legacy.verifyReceipt("receipt.json", item.root); };
  return Object.assign(item, { known, settled, verify });
}

test("a kept receipt passes once each of its misses is measured, by either kind of entry, and not before", () => {
  const { suite, known, settled, verify, receipt, root } = keptFixture();
  assert.throws(verify, /failed check: positive$/);
  assert.throws(() => legacy.recordReceipt("evals/fixture.json", "receipt.json", root), /failed check: positive$/, "only the runner keeps a miss");
  assert.equal(fs.existsSync(path.join(root, "evals/receipts/fixture.json")), false);
  fs.copyFileSync(path.join(root, "receipt.json"), path.join(root, "evals/receipts/fixture.json"));
  fs.rmSync(path.join(root, "evals/receipts/_baseline.json"));
  assert.throws(() => legacy.requireEvidence(root), error => {
    assert.match(error.message, /receipt doesn't count: failed check: positive\..*without running the suite again/);
    assert.doesNotMatch(error.message, /run --changed/, "nobody is sent to run the suite again over a miss");
    return true;
  });
  suite.knownFailure = known;
  assert.throws(verify, /failed check: positive-other$/);
  suite.settledMiss = [settled];
  assert.equal(verify().excused, 2);
  assert.equal(legacy.contractFingerprint(suite), receipt.contractFingerprint, "an entry leaves the receipt current");
  settled.counts.main.runs = [{ ...settled.counts.main.runs[0], passed: 12, failed: 0 }];
  assert.equal(verify().excused, 2, "main never has to have missed a settled case");
  suite.knownFailure = undefined;
  assert.throws(verify, /failed check: positive$/, "a settled miss covers its own case alone");
});

test("a miss that wasn't listed before its run needs counts from the same models, not a bare listing", () => {
  const { suite, known, settled, verify, receipt } = keptFixture();
  suite.settledMiss = settled;
  suite.knownFailure = { issue: known.issue, case: known.case, observed: known.observed };
  assert.throws(verify, /positive\. Case ordinary wasn't listed when it missed/);
  suite.knownFailure = known;
  for (const counts of [known.counts, settled.counts]) for (const field of ["subjectModel", "judgeModel", "reasoningEffort"]) {
    const measured = counts[field];
    counts[field] = "high";
    assert.throws(verify, /wasn't listed when it missed/, field);
    counts[field] = measured;
  }
  assert.equal(verify().excused, 2);
  const { change } = known.counts;
  known.counts.change = null;
  assert.throws(verify, /needs counts for main and the change/, "main alone says nothing about the change that missed");
  known.counts.change = change;
  // Fixture run 103 is the change's. Rounds from before a miss can't settle it.
  for (const id of [103, 104]) {
    receipt.run.url = settled.run = keptRun.replace("/100/", `/${id}/`);
    assert.throws(verify, /change measured after this run/);
  }
  receipt.run.url = settled.run = keptRun.replace("/100/", "/102/");
  assert.equal(verify().excused, 2, "main may have been measured before");
  delete suite.settledMiss;
  receipt.cases[1].checks[0].passed = true;
  delete receipt.run.url;
  assert.equal(verify().excused, 1, "a local run has no link, and a knownFailure with counts settles its miss");
  receipt.run.unlistedMisses = "ordinary";
  assert.throws(verify, /unlistedMisses/);
});

test("a settled miss never outlives the receipt of the run it names", () => {
  const { suite, known, settled, verify, receipt, root } = keptFixture();
  Object.assign(suite, { knownFailure: known, settledMiss: settled });
  for (const url of ["https://github.com/ourostack/desk/actions/runs/99/attempts/1", keptRun.replace(/1$/, "2"), undefined]) {
    receipt.run.url = url;
    for (const passed of [false, true]) {
      receipt.cases[1].checks[0].passed = passed;
      assert.throws(verify, /settledMiss other covers only the receipt from .*100\/attempts\/1.*delete the entry/, `${url} ${passed}`);
    }
  }
  receipt.run.url = keptRun;
  assert.throws(verify, /settledMiss names case other, which didn't miss/);
  // A suite whose contract is grandfathered needs no receipt, but an entry left on it still does.
  const contracts = { grandfathered: { fixture: receipt.contractFingerprint } };
  fs.writeFileSync(path.join(root, "evals/receipts/_baseline.json"), JSON.stringify(contracts));
  assert.throws(() => legacy.requireEvidence(root), /fixture\.json is missing/);
  delete suite.settledMiss;
  assert.equal(verify().excused, 1);
  assert.equal(legacy.requireEvidence(root).suites, 1);
});

test("a settled miss needs whole counts with no miss on the change's side", () => {
  for (const [mutate, message] of [
    [x => { x.settled.counts.change.runs[0] = { ...x.settled.counts.change.runs[0], passed: 11, failed: 1 }; }, /change must show no miss/],
    [x => { x.settled.counts.change.runs[0].passed = 11; }, /change.*12 judged/],
    [x => { x.settled.counts.main.runs = [{ ...x.settled.counts.main.runs[0], passed: 11, failed: 0 }]; }, /main.*12 judged/],
    [x => { x.settled.counts.change = null; }, /change needs a full commit/],
    [x => { x.settled.counts.caseFingerprint = "0".repeat(64); }, /caseFingerprint.*delete the entry/],
    [x => { delete x.settled.counts; }, /settledMiss needs/],
    [x => { delete x.settled.run; }, /settledMiss needs/],
    [x => { x.settled.run = "https://github.com/ourostack/desk/actions/runs/100"; }, /settledMiss needs/],
    [x => { x.settled.run = "https://github.com/other/project/actions/runs/100/attempts/1"; }, /settledMiss needs/],
    [x => { x.settled.case = "absent"; }, /unknown case: absent/],
    [x => { x.settled.case = "ordinary"; }, /ordinary is listed twice/],
    [x => { x.suite.settledMiss = [x.settled, x.settled]; }, /other is listed twice/],
  ]) {
    const item = keptFixture();
    Object.assign(item.suite, { knownFailure: item.known, settledMiss: item.settled });
    mutate(item);
    assert.throws(item.verify, message, String(mutate));
  }
});

test("a missing verdict is never a miss that counts can settle", () => {
  const { suite, known, settled, verify, receipt } = keptFixture();
  Object.assign(suite, { knownFailure: known, settledMiss: settled });
  const [check] = receipt.cases[1].checks.splice(0, 1);
  assert.throws(verify, /missing check: other\.positive-other/);
  receipt.cases[1].checks.unshift({ ...check, passed: null });
  assert.throws(verify, /boolean passed/);
  receipt.cases.pop();
  assert.throws(verify, /missing result case: other/);
});
