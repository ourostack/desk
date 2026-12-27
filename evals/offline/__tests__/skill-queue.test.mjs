import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeLegacyFixture } from "./helpers/legacy-fixture.mjs";
import { repository } from "./helpers/paths.mjs";

const cli = join(repository, "scripts/skill-evals.cjs");
const comment = {
  html_url: "https://github.com/example/project/issues/5#issuecomment-123",
  updated_at: "2026-01-01T00:00:00Z",
};

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "eval-order-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  Object.assign(env, { HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { cwd, env, encoding: "utf8" }).trim();
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const read = (input, ...args) => spawnSync(process.execPath, [cli, "queue", ...args], {
    cwd, env, encoding: "utf8", input,
  });
  const queue = (body, ...args) => read(JSON.stringify({ ...comment, body }), ...args);
  git("init", "--template=", "-q", "-b", "main");
  const { suite } = makeLegacyFixture(cwd, "validate-ok");
  write("peer.txt", "original\n");
  const shared = { ...suite, id: "shared", sources: ["source.txt", "peer.txt"] };
  write("evals/shared.json", JSON.stringify(shared).replace(/"(required|ordinary|positive|negative)"/gu, '"shared-$1"'));
  const base = commit();
  git("update-ref", "refs/remotes/origin/main", base);
  return { git, write, commit, queue, read, base, suite };
}

test("the handoff gives order and groups; different files can affect the same suite", (t) => {
  const { git, write, commit, queue, base, suite } = fixture(t);
  git("switch", "-qc", "first");
  write("source.txt", "changed\n");
  const first = commit();
  git("switch", "-qc", "second", "main");
  write("peer.txt", "changed\n");
  const second = commit();
  git("switch", "-qc", "third", "main");
  write("evals/fixture.json", JSON.stringify({ ...suite, description: "Changed contract" }));
  const third = commit();
  write("evals/shared.json", "dirty working copy");
  const before = git("status", "--porcelain");
  const run = queue(`Ready for evals: #81@${second.slice(0, 9)} then #32@${first} + #14@${third}\r\n\r\nEarlier: #2 goes first.`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.source, comment);
  assert.equal(result.base, base);
  assert.deepEqual(result.declaredOrder, [
    [{ change: "#81", head: second, mergeBase: base }],
    [{ change: "#32", head: first, mergeBase: base }, { change: "#14", head: third, mergeBase: base }],
  ]);
  assert.deepEqual(result.bySuite, {
    shared: [
      { group: 1, change: "#81", paths: ["peer.txt"] },
      { group: 2, change: "#32", paths: ["source.txt"] },
    ],
    fixture: [
      { group: 2, change: "#32", paths: ["source.txt"] },
      { group: 2, change: "#14", paths: ["evals/fixture.json"] },
    ],
  });
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("rev-parse", "HEAD"), third);
});

test("an unavailable or contradictory handoff never looks like an empty queue", (t) => {
  const { queue, read, base, commit, write, git } = fixture(t);
  write("unrelated", "unmeasured");
  const head = commit();
  assert.match(execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" }), /skill-evals\.cjs queue/u);
  assert.match(read("", "--help").stdout, /Ready for evals:/u);
  for (const result of [
    read(""), read("{}"), read("{}", "--base"), read("{}", "--wrong", "arg"), read("{}", "--base", ""),
    read(JSON.stringify({ ...comment, html_url: "unidentified" })), read(JSON.stringify({ ...comment, updated_at: "unknown" })), read(JSON.stringify(comment)),
  ]) {
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /issues\/comments\/ID/u);
  }
  git("branch", "abcdef0", head);
  for (const [body, expected] of [
    ["#1 goes first", /Ready for evals:/u],
    ["Ready for evals: none\nReady for evals: none", /Ready for evals:/u],
    ["Ready for evals: #1@main", /commit/u],
    ["Ready for evals: #1@abcdef0", /commit/u],
    [`Ready for evals: #1@${head} then #1@${base}`, /duplicate/u],
    [`Ready for evals: #1@${head} + #2@${head.slice(0, 10)}`, /duplicate/u],
    ["Ready for evals: #1@ffffffffffffffffffffffffffffffffffffffff", /commit/u],
    [`Ready for evals: #1@${base}`, /already/u],
  ]) {
    const result = queue(body, "--base", base);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expected);
  }
  const empty = queue("Ready for evals: none");
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).declaredOrder, []);
  const unrelated = queue(`Ready for evals: #1@${head}`, "--base", base);
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.equal(JSON.parse(unrelated.stdout).declaredOrder.length, 1);
  assert.deepEqual(JSON.parse(unrelated.stdout).bySuite, {});
});

test("changes grouped with a new suite can share its sources before it lands", (t) => {
  const { git, write, commit, queue, suite } = fixture(t);
  git("switch", "-qc", "product");
  write("new.txt", "changed\n");
  const product = commit();
  git("switch", "-qc", "contract", "main");
  write("evals/new.json", JSON.stringify({ ...suite, id: "new", sources: ["new.txt"] }));
  const contract = commit();
  const run = queue(`Ready for evals: #4@${product} + #5@${contract}`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).bySuite.new, [
    { group: 1, change: "#4", paths: ["new.txt"] },
    { group: 1, change: "#5", paths: ["evals/new.json"] },
  ]);
  const later = queue(`Ready for evals: #5@${contract} then #4@${product}`);
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(JSON.parse(later.stdout).bySuite.new, [
    { group: 1, change: "#5", paths: ["evals/new.json"] },
    { group: 2, change: "#4", paths: ["new.txt"] },
  ]);

  const merge = (a, b) => git("commit-tree", `${a}^{tree}`, "-p", a, "-p", b, "-m", "merge");
  const ambiguous = queue(`Ready for evals: #5@${merge(product, contract)}`, "--base", merge(contract, product));
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /multiple merge bases/u);
});

test("a local origin/main cannot shadow the default or silently select an ambiguous explicit base", (t) => {
  const { git, write, commit, queue, base } = fixture(t);
  write("source.txt", "candidate\n");
  const head = commit();
  git("branch", "origin/main", head);
  git("config", "core.warnAmbiguousRefs", "false");
  const body = `Ready for evals: #1@${head}`;
  const result = queue(body);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).base, base);
  const ambiguous = queue(body, "--base", "origin/main");
  assert.notEqual(ambiguous.status, 0);
  assert.equal(ambiguous.stdout, "");
  assert.match(ambiguous.stderr, /ambiguous.*origin\/main/iu);
  const named = queue(body, "--base", "refs/remotes/origin/main");
  assert.equal(named.status, 0, named.stderr);
  assert.equal(JSON.parse(named.stdout).base, base);
});

test("an impossible edit date cannot identify an empty handoff", (t) => {
  const { read } = fixture(t);
  const result = read(JSON.stringify({ ...comment, body: "Ready for evals: none", updated_at: "2026-02-30T10:00:00Z" }));
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /comment.*UTC/iu);
});

test("a changed base contributes new owners, not unrelated main edits; annotations alone do not change a contract", (t) => {
  const { git, write, commit, queue, base, suite } = fixture(t);
  git("switch", "-qc", "candidate");
  write("new.txt", "candidate only\n");
  write("evals/fixture.json", JSON.stringify({ ...suite, knownFailure: { issue: "https://github.com/example/project/issues/6", case: "ordinary", observed: "2026-02-01" } }));
  git("rm", "-q", "evals/shared.json");
  const head = commit();
  git("switch", "-q", "main");
  write("source.txt", "only changed on main\n");
  write("evals/new.json", JSON.stringify({ ...suite, id: "new", sources: ["new.txt"] }));
  const moved = commit();
  const run = queue(`Ready for evals: #4@${head}`, "--base", moved);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.declaredOrder[0][0].mergeBase, base);
  assert.deepEqual(result.bySuite, {
    new: [{ group: 1, change: "#4", paths: ["new.txt"] }],
    shared: [{ group: 1, change: "#4", paths: ["evals/shared.json"] }],
  });
});

test("invalid or missing suite maps are unavailable, never a clean report", (t) => {
  const { git, write, commit, queue } = fixture(t);
  write("evals/two names.json", "{}");
  const invalid = queue(`Ready for evals: #1@${commit()}`);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /filenames/u);
  git("rm", "-q", "evals/two names.json");
  for (const data of ["{", "{}", '{"id":"shared","sources":["hidden"]}', '{"id":"bad"}', '{"id":"bad","sources":[]}', '{"id":"bad","sources":["../escape"]}']) {
    write("evals/fixture.json", data);
    const run = queue(`Ready for evals: #1@${commit()}`);
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /evals\/.*\.json/u);
  }
  git("rm", "-q", "evals/shared.json", "evals/fixture.json");
  const missing = queue(`Ready for evals: #1@${commit()}`);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no suite declarations/u);
});
