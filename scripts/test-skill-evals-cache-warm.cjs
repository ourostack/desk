"use strict";

// The isolated runner copies a Copilot runtime into a subject-readable cache so the sandboxed subject, which may not write there,
// reads it instead of unpacking it. The Copilot CLI unpacks that runtime only on a real invocation, not on `--version`, so warming
// with `--version` leaves the cache empty and every isolated subject then fails. warmCopilotCache must warm with a real run and
// wait until the runtime has fully extracted. This test fakes a CLI with that same quirk and fails if warming stops unpacking.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { commitBaseline, warmCopilotCache } = require("./skill-evals-run.cjs");
const { sourceFingerprint } = require("./skill-evals.cjs");

const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-warm-"));
try {
  // A fake CLI that mirrors the real one: it unpacks `pkg/<arch>/<version>` (briefly via an `.extracting-*` temp, then renamed)
  // ONLY on a real `-p` run, and prints a version without unpacking on `--version`. After unpacking it hangs, as the CLI does while
  // it waits on the model, so warming must also stop the process it started.
  const fake = path.join(workdir, "fake-copilot.cjs");
  fs.writeFileSync(
    fake,
    [
      "const fs = require('node:fs'); const path = require('node:path');",
      "const cache = process.env.COPILOT_CACHE_HOME;",
      "if (process.argv.includes('--version')) { process.stdout.write('1.0.0\\n'); process.exit(0); }",
      "const arch = path.join(cache, 'pkg', 'darwin-arm64');",
      "fs.mkdirSync(path.join(arch, '.extracting-1.0.0-tmp'), { recursive: true });",
      "setTimeout(() => { fs.renameSync(path.join(arch, '.extracting-1.0.0-tmp'), path.join(arch, '1.0.0')); setInterval(() => {}, 1 << 30); }, 300);",
    ].join("\n"),
  );

  const cache = path.join(workdir, "copilot-cache");
  const started = Date.now();
  warmCopilotCache([process.execPath, fake], cache);
  const elapsed = Date.now() - started;

  const extracted = path.join(cache, "pkg", "darwin-arm64", "1.0.0");
  assert.ok(fs.existsSync(extracted), "warming must leave a fully extracted runtime in the cache (empty here means it warmed with --version)");
  const leftover = fs.readdirSync(path.join(cache, "pkg", "darwin-arm64")).filter((name) => name.startsWith(".extracting"));
  assert.deepEqual(leftover, [], "warming must wait until no `.extracting-*` temp remains");
  assert.ok(elapsed < 60_000, "warming must return promptly after the runtime extracts, not hang on the model");

  console.log("cache-warm: ok");
  testSubjectCache(path.join(workdir, "subjects"));
} finally {
  fs.rmSync(workdir, { recursive: true, force: true });
}

function testSubjectCache(root) {
  const scratch = path.join(root, "scratch");
  fs.mkdirSync(scratch, { recursive: true });
  fs.writeFileSync(path.join(root, "source.txt"), "fixture");
  commitBaseline(root);
  fs.mkdirSync(path.join(root, "evals"));
  for (const id of ["alpha", "beta"]) {
    const suite = {
      schemaVersion: 1, id, description: id, sources: ["source.txt"],
      reviewedSourceFingerprint: sourceFingerprint(["source.txt"], root),
      requirements: [{ id, description: id }],
      cases: ["retry", "peer", "last"].map((name) => ({
        id: `${id}-${name}`, description: name, prompt: `${id}-${name}`,
        checks: ["must", "must_not"].map((polarity) => ({
          id: `${id}-${name}-${polarity}`, polarity, evidenceType: "response", covers: [id], description: name,
        })),
      })),
    };
    fs.writeFileSync(path.join(root, "evals", `${id}.json`), JSON.stringify(suite));
  }
  const fake = path.join(root, "copilot.cjs");
  fs.writeFileSync(fake, String.raw`
    const fs = require("node:fs"), path = require("node:path");
    const env = process.env, args = process.argv;
    const record = data => fs.appendFileSync(env.LOG, JSON.stringify(data) + "\n");
    if (args.includes("--version")) {
      record({ role: "version" });
      console.log(env.CUSTOM ? "Custom Harness 1" : "GitHub Copilot CLI 1.0.0");
    } else if (args.includes("-s")) {
      record({ role: "judge", cache: env.COPILOT_PKG_CACHE_HOME });
      const ids = [...args[args.indexOf("-p") + 1].matchAll(/- id: (\S+)/gu)];
      console.log(JSON.stringify({ checks: ids.map(([, id]) => ({ id, evidence: "Answer.", passed: true })) }));
    } else {
      const id = args[args.indexOf("-p") + 1].split("\n").at(-1);
      const suite = path.dirname(path.dirname(env.DESK));
      const cache = env.COPILOT_PKG_CACHE_HOME || env.COPILOT_CACHE_HOME || path.join(env.HOME, "Library", "Caches", "copilot");
      const runtime = path.join(cache, "pkg", "test", "1.0.0");
      const cold = !fs.existsSync(runtime);
      record({ role: "subject", id, suite, runtime, cold, home: env.HOME, profile: env.COPILOT_HOME, cache: env.COPILOT_CACHE_HOME, xdg: env.XDG_CACHE_HOME, state: env.XDG_STATE_HOME, gh: env.GH_CONFIG_DIR });
      const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      if (cold && !env.CUSTOM) {
        const pending = path.join(path.dirname(runtime), ".extracting-" + process.pid);
        fs.mkdirSync(pending, { recursive: true });
        fs.writeFileSync(path.join(pending, "index.js"), "");
        if (env.FAIL && id.endsWith("-retry")) { console.error("fixture extraction failed"); process.exit(3); }
        pause(200);
        fs.renameSync(pending, runtime);
      }
      // Hold the first wave of subjects open together until the retry case counts the live runtimes.
      const waitFor = ready => {
        const deadline = Date.now() + 25000;
        while (!ready()) {
          if (Date.now() > deadline) throw new Error("subjects did not overlap");
          pause(10);
        }
      };
      const seen = path.join(suite, "seen");
      fs.mkdirSync(seen, { recursive: true });
      fs.writeFileSync(path.join(seen, id), "");
      const counted = path.join(suite, "counted");
      if (!env.FAIL && !fs.existsSync(counted)) {
        if (id.endsWith("-retry")) {
          waitFor(() => fs.readdirSync(seen).length === 3);
          const copies = fs.readdirSync(suite, { recursive: true, withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name === "1.0.0").length;
          record({ role: "count", suite, copies });
          fs.writeFileSync(counted, "");
          process.exit(0);
        }
        waitFor(() => fs.existsSync(counted));
      }
      console.log(JSON.stringify({ type: "assistant.message", data: { content: "Answer." } }));
    }
  `);
  const run = (name, extra) => {
    const log = path.join(root, `${name}.jsonl`);
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: scratch, LOG: log, COPILOT_GITHUB_TOKEN: "synthetic", ...extra };
    const target = name === "normal" ? ["--changed", "--base", "HEAD"] : ["alpha"];
    const args = [path.join(__dirname, "skill-evals.cjs"), "run", ...target, "--harness", fake, "--concurrency", "6", "--timeout-seconds", "30", "--suite-timeout-seconds", "75"];
    const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 120000 });
    assert.equal(result.status, extra.FAIL ? 1 : 0, result.error?.message ?? result.stderr);
    if (extra.FAIL) assert.match(result.stderr, /fixture extraction failed/u);
    assert.deepEqual(fs.readdirSync(scratch), [], "the runner cleans up the suite cache and all cases");
    return fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  };
  const calls = run("normal", {});
  const counts = calls.filter(call => call.role === "count");
  assert.deepEqual(counts.map(call => call.copies), [1, 1], "one live runtime per suite");
  const subjects = calls.filter(call => call.role === "subject");
  assert.equal(subjects.length, 8, "three subjects and one retry per suite");
  assert.equal(subjects.filter(call => call.cold).length, 2, "concurrent cold starts unpack only once per suite");
  assert.equal(new Set(subjects.map(call => call.runtime)).size, 2);
  for (const call of subjects) assert.ok(call.runtime.startsWith(call.suite + path.sep));
  assert.equal(calls.filter(call => call.role === "version").length, 1);
  assert.equal(calls.filter(call => call.role === "judge").length, 6);
  const host = path.join(root, "host");
  const failed = run("failure", { FAIL: "1", COPILOT_PKG_CACHE_HOME: host, COPILOT_CACHE_HOME: host, COPILOT_HOME: host, XDG_CACHE_HOME: host });
  assert.ok(!fs.existsSync(host), "no subject unpacks into the caller's cache");
  const judges = failed.filter(call => call.role === "judge");
  assert.equal(judges.length, 2, "other cases can still start after an extraction fails");
  for (const call of judges) assert.equal(call.cache, host);
  for (const group of [subjects, failed.filter(call => call.role === "subject")]) {
    for (const key of ["home", "profile", "cache", "xdg", "state", "gh"]) {
      assert.equal(new Set(group.map(call => call[key])).size, group.length, `each attempt keeps its own ${key}`);
    }
  }
  const custom = run("custom", { CUSTOM: "1", COPILOT_CACHE_HOME: host });
  assert.equal(custom.filter(call => call.role === "subject" && call.cache === host).length, 4, "a custom harness can run concurrently without publishing a package");
  console.log("subject cache: one runtime in each of two concurrent suites, including retries; cleanup on success and failure");
}
