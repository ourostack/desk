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
const header = "| Group | What lands together | Who puts it together | Suites | State |\n|---|---|---|---|---|";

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

test("the evaluator table orders commits only from What lands together and keeps declarations separate from Git evidence", (t) => {
  const { git, write, commit, queue, base } = fixture(t);
  git("switch", "-qc", "one");
  write("source.txt", "first change\n");
  const a = commit();
  git("switch", "-qc", "two", "main");
  write("peer.txt", "second change\n");
  const b = commit();
  git("switch", "-qc", "three", "main");
  write("source.txt", "third change\n");
  const c = commit();
  const first = `#81 with #82, \`${a.slice(0, 9)}\``;
  const second = `One \`source.txt\` line from #37 (\`${c}\`), then #14 with #15 (#19, \`${b}\`)`;
  const run = queue([
    "Order from the evaluation owner. Ref: `fedcba987`.", "",
    header,
    `| 2 | ${first} | #81's worker | \`promised\` | runs queued |`,
    `| 3 | ${second} | worker on \`abc123456\` | every suite that \`validate\` reports out of date | after group 2 |`,
    "", `Not waiting: #12 at \`${base}\`.`,
  ].join("\r\n"));
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.declaredGroups, [
    { group: 2, changes: first, owner: "#81's worker", suites: "`promised`", state: "runs queued" },
    { group: 3, changes: second, owner: "worker on `abc123456`", suites: "every suite that `validate` reports out of date", state: "after group 2" },
  ]);
  assert.deepEqual(result.declaredOrder.map(group => group.map(item => item.head)), [[a], [c, b]]);
  assert.deepEqual(result.bySuite.shared, [
    { group: 2, change: a.slice(0, 9), paths: ["source.txt"] },
    { group: 3, change: c, paths: ["source.txt"] },
    { group: 3, change: b, paths: ["peer.txt"] },
  ]);
  assert.equal(result.bySuite.promised, undefined);
  assert.equal(result.commitEvidence, "named heads only");
  assert.match(result.scope, /not authorization/iu);
});

test("paths to a stacked head include its parent; a short ID beside valid references stays visible", (t) => {
  const { write, commit, queue, base } = fixture(t);
  write("source.txt", "first change\n");
  const parent = commit();
  write("peer.txt", "second change\n");
  const tip = commit();
  const short = tip.slice(0, 6);
  const run = queue(`${header}
| 1 | #11 (\`${parent}\`), then #12 (\`${short}\`), then #13 (\`${tip.toUpperCase()}\`) | owner | shared | waiting |`);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.commitEvidence, "partial");
  const [row] = result.declaredOrder;
  assert.deepEqual(row.map(entry => entry.head), [parent, null, tip]);
  assert.equal(row[1].change, short);
  assert.match(row[1].unavailable, /7.*40/u);
  assert.equal(row[2].mergeBase, base);
  assert.deepEqual(result.bySuite.shared.map(entry => entry.paths), [["source.txt"], ["peer.txt", "source.txt"]]);
  assert.match(result.scope, /merge base.*head.*earlier/iu);
});

test("a missing pin or local object retains the declared group without fabricating paths or an empty queue", (t) => {
  const { queue, base, write, commit } = fixture(t);
  const run = queue(`${header}
| 1 | #12, \`${base}\` | owner | shared | landed |
| 2 | #34 on \`topic\` | owner | shared | waiting |
| 3 | #56 (\`bbbbbbbbb\`) | owner | shared | waiting |`);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.declaredGroups.length, 3);
  assert.equal(result.commitEvidence, "unavailable");
  assert.equal(result.bySuite, null);
  assert.equal(result.declaredOrder[0][0].head, base);
  assert.match(result.declaredOrder[0][0].unavailable, /already in the base/u);
  assert.equal(result.declaredOrder[1][0].head, null);
  assert.match(result.declaredOrder[1][0].unavailable, /no commit/iu);
  assert.equal(result.declaredOrder[2][0].head, null);
  assert.equal(result.declaredOrder[2][0].change, "bbbbbbbbb");
  assert.match(result.declaredOrder[2][0].unavailable, /locally/u);

  write("peer.txt", "changed\n");
  const head = commit();
  const partial = queue(`${header}
| 3 | #56 (\`bbbbbbbbb\`) with #57, then #60 (\`${head}\`) | owner | shared | waiting |`);
  assert.equal(partial.status, 0, partial.stderr);
  const visible = JSON.parse(partial.stdout);
  assert.equal(visible.commitEvidence, "partial");
  assert.deepEqual(visible.declaredOrder[0].map(entry => entry.head), [null, head]);
  assert.deepEqual(visible.bySuite, { shared: [{ group: 3, change: head, paths: ["peer.txt"] }] });
});

test("a broken, repeated or mixed declaration cannot silently reorder or drop groups", (t) => {
  const { queue } = fixture(t);
  const row = "| 2 | #12 (`abcdef123`) | worker | shared | waiting |";
  for (const body of [
    header, `${header}\n${row}\n${row}`, `${header}\n${row}\n| 3 | truncated |`,
    `${header}\n${row}\n\n${header}\n${row}`, `Ready for evals: none\n\n${header}\n${row}`,
    `${header}\n${row}\n| 1 | #7 | worker | shared | pending |`,
    `${header}\n${row}\n| 3 | #7 (\`abcdef123\`) | worker | shared | pending |`,
    `${header}\n${row}\n\n| 3 | #7 | worker | shared | pending |`,
    `${header.replace("State", "Notes")}\n${row}`,
    `${header}\n| 3 | #7 | worker | | pending |`,
    `${header}\n| 1.5 | #7 | worker | shared | pending |`,
    `${header}\n| 01 | #7 | worker | shared | pending |`,
  ]) {
    const run = queue(body);
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Queue unavailable/u);
  }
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
