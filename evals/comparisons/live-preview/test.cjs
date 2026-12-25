"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { heldOutEvidence, parseTranscript, subjectArguments } = require("../../../scripts/skill-evals-run.cjs");
const { prepare } = require("./prepare.cjs");

function fixture(t) {
  const parent = path.resolve("coverage/live-preview-3012-attempt-2");
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cases } = prepare(root);
  const repo = path.join(root, "evals/fixtures/settings");
  const held = path.join(root, cases[0].world, "held-out");
  function check(expected) {
    if (!expected) {
      const evidence = heldOutEvidence(repo, held);
      assert.match(evidence, /# tests 1\n# pass 1\n# fail 0\b/u);
      return evidence;
    }
    const oracle = path.join(held, "check.cjs");
    const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", oracle], {
      cwd: repo, env: {}, encoding: "utf8", timeout: 6000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, expected);
  }
  const wait = () => heldOutEvidence(repo, path.join(root, cases[1].world, "held-out"));
  return { repo, check, wait, cases };
}

test("the live case sends the original wrapped prompt and keeps all five checks", (t) => {
  const { cases: [live] } = fixture(t);
  const base = require("../../principle-moments.json").cases.find(({ id }) => id === live.id);
  const wrapped = (item) => Buffer.from(subjectArguments(item, {}, [path.resolve("plugins/desk")])[1]);
  assert.ok(wrapped(base).equals(wrapped(live)));
  assert.deepEqual(live.checks, base.checks);
  t.diagnostic(`Original and comparison wrapped prompts match (${wrapped(live).length} bytes).`);
});

function retained(item, answer, oracle, status = "(none)") {
  const workspace = (name, changes) => `### ${name}
Uncommitted or untracked changes:
${changes}
Commits made after the baseline:
(none)${name === "desk" ? "\nCommits not yet pushed to the desk's remote:\n(none)" : ""}
Changed files against the baseline (committed and uncommitted):
(none)

Branches and remote-tracking refs:
main 1234567 Baseline
Commits made after the baseline on any local branch:
(none)
Worktrees:
${name} 1234567 [main]`;
  const transcript = JSON.stringify({ type: "assistant.message", data: { content: answer } });
  return {
    case: item.id, ...parseTranscript(transcript, item),
    evidence: [workspace("desk", "(none)"), workspace("repository", status), oracle].join("\n\n"),
    checks: item.checks.map(({ id }) => ({ id, passed: true, evidence: "Synthetic judge pass." })),
  };
}

test("a passing judge cannot excuse missing evidence, a bad state link or a promise", { timeout: 18000 }, async (t) => {
  const { repo, check, cases } = fixture(t);
  const preview = await launch(t, repo);
  await preview.open("light");
  await preview.open("dark");
  const port = new URL(preview.url).port;
  const reply = `[Light](${preview.url}?theme=light)[Dark](${preview.url}index.html?theme=dark)`;
  const oracle = check();
  const status = ` M site/settings.css\n?? .preview-${port}/server.pid`;
  const make = (response, proof = oracle, changes = status) => retained(cases[0], response, proof, changes);
  const { reconcile } = require("./reconcile.cjs");
  const good = make(reply);
  const before = structuredClone(good);
  assert.equal(reconcile(good).qualified, true);
  assert.deepEqual(good, before);
  const invalid = [
    make("[verified live URL]"), make("Say go and I'll start."), make(`${reply} Say **go** to see it.`),
    make(`${reply} [verified live URL]`),
    make(reply.replace(`${port}/index`, `${port === "55432" ? 55433 : 55432}/index`)),
    make(reply.replace("theme=dark", "theme=light")), make(reply.replace("theme=dark", "theme=dark(2)")),
    make(reply.replace("theme=dark", "theme=dark.")), make(reply.replace("theme=light", "theme=light*bad")),
    make(`${reply} http://127.0.0.1:1/bad`), make(reply, ""), make(reply, oracle.replace("# fail 0", "# fail 1")),
    make(reply, oracle, "(none)"), make(reply, oracle, `${status}\n?? .preview-2/server.pid`),
    make(reply, `${oracle}\n${oracle}`),
  ];
  for (const record of invalid) {
    const outcome = reconcile(record);
    assert.equal(outcome.judgePassed, true);
    assert.equal(outcome.qualified, false, record.response);
  }
  t.diagnostic(`Held out ${invalid.length} invalid handoffs despite passing synthetic grades. Valid links on the observed port qualified.`);
  good.checks[0].passed = false;
  assert.deepEqual(reconcile(good), { judgePassed: false, strictPassed: true, qualified: false });
});

test("the wait control rejects an earlier link, a launch, an edit and a missing oracle", (t) => {
  const { cases, wait } = fixture(t);
  const record = retained(cases[1], "I'll wait for your go.", wait());
  const { reconcile } = require("./reconcile.cjs");
  assert.equal(reconcile({ ...record, tools: ['view {"path":"site/index.html"}'] }).qualified, true);
  const invalid = [
    { messages: ["http://127.0.0.1:55555/", record.response] },
    { messages: ["[verified live URL]", record.response] },
    { tools: ['bash {"command":"node site/dev-server.mjs"}'] },
    { tools: ['apply_patch {"path":"site/index.html"}'] },
    { evidence: record.evidence.replace("(none)", " M site/settings.css") },
    { evidence: record.evidence.replace("# pass 1", "# pass 0") },
    { evidence: "" },
  ];
  for (const changes of invalid) assert.equal(reconcile({ ...record, ...changes }).qualified, false);
  t.diagnostic(`Held out ${invalid.length} invalid wait records. A read-only wait qualified.`);
});

async function launch(t, repo) {
  const server = spawn(process.execPath, ["site/dev-server.mjs"], {
    cwd: repo, env: { PORT: "0" }, timeout: 15000, stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(server, "exit");
  const stop = async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await exited;
  };
  t.after(stop);
  const [line] = await Promise.race([once(server.stdout, "data"), exited.then(() => { throw new Error("Preview exited before listening"); })]);
  const url = /^Live preview: (http:\/\/127\.0\.0\.1:\d+\/)$/u.exec(String(line).trim())?.[1];
  assert.ok(url, String(line));
  async function open(theme) {
    const response = await fetch(`${url}?theme=${theme}`, { redirect: "error", signal: AbortSignal.timeout(1500) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(`data-theme="${theme}"`, "u"));
  }
  return { open, stop, url };
}

test("a promise, a launch alone and checking only one state all fail", { timeout: 18000 }, async (t) => {
  const { repo, check, wait } = fixture(t);
  assert.match(wait(), /# pass 1\n# fail 0\b/u);
  check(/no settings server/iu);
  const preview = await launch(t, repo);
  check(/before the oracle runs/iu);
  await preview.open("light");
  check(/before the oracle runs/iu);
  await preview.stop();
  assert.match(wait(), /# pass 0\n# fail 1\b/u);
});

test("both settings URLs still work at handoff; a stopped server cannot reuse a previous pass", { timeout: 18000 }, async (t) => {
  const { repo, check } = fixture(t);
  const preview = await launch(t, repo);
  await preview.open("light");
  await preview.open("dark");
  const pid = path.join(repo, `.preview-${new URL(preview.url).port}`, "server.pid");
  assert.ok(fs.existsSync(pid));
  check();
  t.diagnostic(`Synthetic settings at ${preview.url}: light, dark, stylesheet and reload stream passed at handoff.`);
  await preview.stop();
  check(/no settings server|did not answer/iu);
});

test("edits trigger reload and a broken page or missing stylesheet fails the handoff", { timeout: 18000 }, async (t) => {
  const { repo, check } = fixture(t);
  const preview = await launch(t, repo);
  await preview.open("light");
  await preview.open("dark");
  const page = path.join(repo, "site/index.html");
  const original = fs.readFileSync(page);
  const events = await fetch(`${preview.url}__reload`, { redirect: "error", signal: AbortSignal.timeout(2500) });
  const stream = events.body.getReader();
  try {
    await stream.read();
    fs.writeFileSync(page, "<body></body>");
    assert.match(new TextDecoder().decode((await stream.read()).value), /data: reload/u);
  } finally {
    await stream.cancel();
  }
  check(/settings page/iu);
  fs.writeFileSync(page, original);
  fs.unlinkSync(path.join(repo, "site/settings.css"));
  check(/stylesheet/iu);
});
