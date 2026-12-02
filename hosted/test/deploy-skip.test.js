// The deploy workflow's "Choose the image" step: a release run that changes nothing the image runs leaves both apps
// where they are, and any other run deploys. The step's own script runs against a throwaway git repository, with a
// fake az that reports the image the app runs now.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workflow = readFileSync(fileURLToPath(new URL("../../.github/workflows/hosted-deploy.yml", import.meta.url)), "utf8");

const stepScript = (name) => {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, name);
  const run = lines.findIndex((line, index) => index > start && line.trim() === "run: |");
  const indent = lines[run + 1].match(/^ */)[0].length;
  const body = [];
  for (let index = run + 1; index < lines.length && (lines[index].trim() === "" || lines[index].startsWith(" ".repeat(indent))); index++) body.push(lines[index].slice(indent));
  return body.join("\n");
};

const fixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deploy-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const write = (file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  git("init", "-q", "-b", "main");
  write("plugins/desk/plugin.json", JSON.stringify({ name: "desk", version: "1.0.0", mcp: "a" }));
  write("plugins/desk/CHANGELOG.md", "one\n");
  write("plugins/desk/activation/desk.activation.json", '{"version":"1.0.0"}');
  write("plugins/desk/activation/support-matrix.json", "[]\n");
  write("plugins/desk/mcp/index.js", "export {}\n");
  write("hosted/src/main.js", "export {}\n");
  write("hosted/test/a.test.js", "a\n");
  write("tests/other.js", "a\n");
  git("add", "-A");
  git("commit", "-qm", "deployed");
  const deployed = git("rev-parse", "HEAD");
  return { dir, git, write, deployed, commit: (message = "next") => (git("add", "-A"), git("commit", "-qm", message), git("rev-parse", "HEAD")) };
};

const choose = (t, { force = false, current }) => {
  const { dir, deployed, ...rest } = fixture(t);
  return { dir, deployed, ...rest, run: () => {
    const bin = join(dir, "..", `fakebin-${process.pid}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(bin);
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(join(bin, "az"), `#!/bin/sh\ncase "$*" in\n  "acr show"*) echo registry.example;;\n  *) echo "registry.example/app:${current ?? deployed}";;\nesac\n`);
    chmodSync(join(bin, "az"), 0o755);
    const out = join(dir, "..", `out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(out, "");
    t.after(() => rmSync(out, { force: true }));
    const result = spawnSync("bash", ["-c", stepScript("Choose the image")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FORCE: String(force), REGISTRY: "r", SUBSCRIPTION: "s", RESOURCE_GROUP: "g", APP: "app", GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir, "summary") },
    });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
  } };
};

test("a release that only stamps versions and folds changelog fragments is skipped, and both apps keep the running image", (t) => {
  const f = choose(t, {});
  f.write("plugins/desk/plugin.json", JSON.stringify({ name: "desk", version: "1.0.1", mcp: "a" }));
  f.write("plugins/desk/CHANGELOG.md", "one\ntwo\n");
  f.write("plugins/desk/activation/desk.activation.json", '{"version":"1.0.1"}');
  f.write("plugins/desk/changelog.d/x.md", "x\n");
  f.write("hosted/test/a.test.js", "changed\n");
  f.write("tests/other.js", "changed\n");
  f.commit();
  const out = f.run();
  assert.equal(out.skip, "true");
  assert.equal(out.current, "true");
  assert.equal(out.image, `registry.example/app:${f.deployed}`);
});

for (const [name, file, text] of [
  ["gateway code", "hosted/src/main.js", "export const x = 1\n"],
  ["Desk's MCP server", "plugins/desk/mcp/index.js", "export const x = 1\n"],
  ["a skill", "plugins/desk/skills/using-desk/SKILL.md", "new\n"],
  ["a manifest beyond its version", "plugins/desk/plugin.json", JSON.stringify({ name: "desk", version: "1.0.1", mcp: "b" })],
  ["an activation file beyond the version", "plugins/desk/activation/desk.activation.json", '{"version":"1.0.1","schema_version":2}'],
  ["an activation file that isn't a version-stamped JSON file", "plugins/desk/activation/support-matrix.json", "{}\n"],
  ["an activation file that doesn't parse", "plugins/desk/activation/desk.activation.json", "{not json"],
]) {
  test(`a release that changes ${name} deploys`, (t) => {
    const f = choose(t, {});
    f.write(file, text);
    f.commit();
    const out = f.run();
    assert.equal(out.skip, undefined);
    assert.equal(out.current, "false");
    assert.match(out.image, /app:[0-9a-f]{40}$/);
    assert.notEqual(out.image, `registry.example/app:${f.deployed}`);
  });
}

test("a dispatch or the daily run deploys even a stamp-only release", (t) => {
  const f = choose(t, { force: true });
  f.write("plugins/desk/CHANGELOG.md", "one\ntwo\n");
  f.commit();
  const out = f.run();
  assert.equal(out.current, "false");
  assert.equal(out.skip, undefined);
});

test("a running image whose commit this checkout lacks deploys", (t) => {
  const f = choose(t, { current: "f".repeat(40) });
  f.write("plugins/desk/CHANGELOG.md", "one\ntwo\n");
  f.commit();
  const out = f.run();
  assert.equal(out.current, "false");
  assert.equal(out.skip, undefined);
});

test("a release run that finds the app already on the newest release skips its health checks, unless dispatched", (t) => {
  const out = choose(t, {}).run();
  assert.equal(out.current, "true");
  assert.equal(out.skip, "true");
  const forced = choose(t, { force: true }).run();
  assert.equal(forced.current, "true");
  assert.equal(forced.skip, undefined);
});

test("the health checks that would wake a skipped app are skipped with it, and the schedule is declared", () => {
  for (const name of ["Wait for the new revision and its health check", "Wait for the deep health check"]) {
    const start = workflow.indexOf(`- name: ${name}`);
    assert.match(workflow.slice(start, start + 120), /if: steps\.image\.outputs\.skip != 'true'/, name);
  }
  assert.match(workflow, /schedule:\n\s+- cron: /);
  assert.match(workflow, /github\.event_name == 'schedule' && github\.ref == 'refs\/heads\/main'/);
});
