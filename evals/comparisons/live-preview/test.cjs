"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { heldOutEvidence } = require("../../../scripts/skill-evals-run.cjs");
const { prepare } = require("./prepare.cjs");

function fixture(t) {
  const parent = path.resolve("coverage/live-preview-3012-attempt-1");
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
      return;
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
  return { repo, check, wait };
}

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
  check(/before handoff/iu);
  await preview.open("light");
  check(/before handoff/iu);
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
