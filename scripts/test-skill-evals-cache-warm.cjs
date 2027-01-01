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

  const gone = path.join(workdir, "exits.cjs");
  fs.writeFileSync(gone, "");
  const exitStarted = Date.now();
  warmCopilotCache([process.execPath, gone], path.join(workdir, "empty-cache"));
  assert.ok(Date.now() - exitStarted < 30_000, "warming must stop once the CLI has exited, not wait out its limit for a runtime that can't come");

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
          id: `${id}-${name}-${polarity}`, polarity, evidenceType: "response", covers: [id], description: `No fault in ${name}.`,
        })),
      })),
    };
    fs.writeFileSync(path.join(root, "evals", `${id}.json`), JSON.stringify(suite));
  }
  const fake = path.join(root, "copilot.cjs");
  const launcher = path.join(root, "copilot");
  assert.ok(!root.includes(path.delimiter), "the fake launcher needs its own PATH entry");
  fs.writeFileSync(launcher, "#!/usr/bin/env node\nrequire('./copilot.cjs');\n", { mode: 0o755 });
  fs.accessSync(launcher, fs.constants.X_OK);
  fs.writeFileSync(fake, String.raw`
    const fs = require("node:fs"), path = require("node:path");
    const env = process.env, args = process.argv;
    const mode = fs.readFileSync(path.join(__dirname, "mode"), "utf8");
    const record = data => fs.appendFileSync(path.join(__dirname, mode + ".jsonl"), JSON.stringify(data) + "\n");
    const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const cache = env.COPILOT_PKG_CACHE_HOME || env.COPILOT_CACHE_HOME || path.join(env.HOME, "Library", "Caches", "copilot");
    const arch = path.join(cache, "pkg", "test");
    const runtime = path.join(arch, "1.0.0");
    const sample = () => record({ role: "disk", copies: fs.readdirSync(arch, { withFileTypes: true }).filter(entry => entry.isDirectory()).length });
    function unpack() {
      if (mode === "normal") pause(1500);
      const pending = path.join(arch, ".extracting-" + process.pid);
      fs.mkdirSync(pending, { recursive: true });
      fs.writeFileSync(path.join(pending, "index.js"), "");
      sample();
      if (mode === "warm-failure") { console.error("fixture extraction failed"); process.exit(3); }
      if (mode === "warm-timeout") pause(10000);
      fs.writeFileSync(path.join(pending, ".extraction-complete"), "");
      pause(1000);
      try {
        fs.renameSync(pending, runtime);
      } catch (error) {
        if (!fs.existsSync(runtime)) throw error;
        fs.rmSync(pending, { recursive: true });
      }
      sample();
      if (mode === "vanishing") fs.mkdirSync(path.join(arch, ".extracting-stale"), { recursive: true });
    }
    if (env.COPILOT_SEA_EXTRACT_ONLY === "1") {
      if (!args.includes("--version") || args.includes("-p") || env.COPILOT_OFFLINE !== "true" || env.COPILOT_GITHUB_TOKEN) throw new Error("unsafe extraction");
      record({ role: "extract", cache, home: env.HOME });
      if (mode === "branded-wrapper") { console.error("wrapper does not support extraction"); process.exit(3); }
      if (mode !== "no-package") unpack();
    } else if (args.includes("--version")) {
      record({ role: "version" });
      console.log(mode === "custom" ? "Custom Harness 1" : "GitHub Copilot CLI 1.0.0");
    } else if (args.includes("-s")) {
      record({ role: "judge", cache: env.COPILOT_PKG_CACHE_HOME });
      const ids = [...args[args.indexOf("-p") + 1].matchAll(/- id: (\S+)/gu)];
      console.log(JSON.stringify({ checks: ids.map(([, id]) => ({ id, evidence: "Answer.", passed: true })) }));
    } else {
      const id = args[args.indexOf("-p") + 1].split("\n").at(-1);
      const suite = fs.realpathSync(path.dirname(path.dirname(env.DESK)));
      const cold = !fs.existsSync(runtime);
      record({ role: "subject", id, suite, runtime, cold, home: env.HOME, profile: env.COPILOT_HOME, cache: env.COPILOT_CACHE_HOME, xdg: env.XDG_CACHE_HOME, state: env.XDG_STATE_HOME, gh: env.GH_CONFIG_DIR, events: env.COPILOT_EVENTS_LOG_DIRECTORY, log: env.COPILOT_PROCESS_LOG_FILE });
      if (cold && !env.CUSTOM && !env.NO_PACKAGE) unpack();
      if (env.FAIL && id.endsWith("-retry")) { console.error("fixture subject failed"); process.exit(3); }
      if (!cold || (process.platform === "darwin" && !env.NO_PACKAGE && !env.CUSTOM && !env.FAIL)) {
        const entry = path.join(runtime, "index.js");
        fs.accessSync(entry, fs.constants.R_OK);
        try {
          fs.closeSync(fs.openSync(entry, "r+"));
          record({ role: "writable", id });
        } catch (error) {
          if (!["EPERM", "EACCES", "EROFS"].includes(error.code)) throw error;
        }
      }
      // Hold the first wave of subjects open together until the retry case counts the live runtimes.
      const waitFor = ready => {
        const deadline = Date.now() + (env.NO_PACKAGE ? 2000 : 25000);
        while (!ready()) {
          if (Date.now() > deadline) { console.error("subjects did not overlap"); process.exit(9); }
          pause(10);
        }
      };
      const seen = path.join(suite, "seen");
      fs.mkdirSync(seen, { recursive: true });
      fs.writeFileSync(path.join(seen, id), "");
      const counted = path.join(suite, "counted");
      if (!env.FAIL && mode !== "vanishing" && !fs.existsSync(counted)) {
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
  // Reproduce cleanup between a recursive listing and the runner's first stat of a transient staging directory.
  const vanish = path.join(root, "vanish.cjs");
  fs.writeFileSync(vanish, String.raw`
    const fs = require("node:fs"), path = require("node:path");
    const readdir = fs.readdirSync;
    fs.readdirSync = function (directory, options) {
      const entries = readdir(directory, options);
      const staging = path.join("pkg", "test", ".extracting-stale");
      if (options?.recursive && entries.includes(staging)) fs.rmdirSync(path.join(directory, staging));
      return entries;
    };
  `);
  const run = (name, extra) => {
    const log = path.join(root, `${name}.jsonl`);
    fs.writeFileSync(path.join(root, "mode"), name);
    const env = { PATH: [root, path.dirname(process.execPath), process.env.PATH].join(path.delimiter), HOME: root, TMPDIR: scratch, COPILOT_GITHUB_TOKEN: "synthetic", ...extra };
    const target = name === "normal" ? ["--changed", "--base", "HEAD"] : ["alpha"];
    const warmFailure = name === "warm-failure" || name === "warm-timeout";
    const args = [path.join(__dirname, "skill-evals.cjs"), "run", ...target, "--concurrency", "6", "--timeout-seconds", "30", "--suite-timeout-seconds", name === "warm-timeout" ? "3" : "75"];
    if (extra.CUSTOM) args.push("--harness", fake);
    if (name === "vanishing") args.unshift("--require", vanish);
    const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 120000 });
    assert.equal(result.status, extra.FAIL || warmFailure ? 1 : 0, result.error?.message ?? result.stderr);
    if (extra.FAIL) assert.match(result.stderr, /fixture subject failed/u);
    if (warmFailure) {
      assert.match(result.stderr, name === "warm-failure" ? /exited 3: fixture extraction failed/u : /extraction timed out/u);
      assert.doesNotMatch(result.stderr, /Fix the behavior|the skill|knownFailure/iu);
      assert.match(result.stderr, /harness error in alpha/u);
      assert.match(result.stderr, /temporary folder/u);
      assert.match(result.stderr, /No receipt written; rerun the suite/u);
      assert.equal(fs.existsSync(path.join(root, "evals", "receipts", "alpha.json")), false);
    }
    assert.deepEqual(fs.readdirSync(scratch), [], "the runner cleans up the suite cache and all cases");
    return fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  };
  const protectedCache = process.platform === "darwin" || (process.platform !== "win32" && process.getuid() !== 0);
  if (protectedCache) {
    for (const mode of ["warm-failure", "warm-timeout"]) {
      assert.deepEqual(run(mode, {}).filter(call => call.role !== "disk").map(call => call.role), ["version", "extract"], "a setup error starts no subjects or judges");
    }
  }
  const host = path.join(root, "host");
  for (const mode of ["branded-wrapper", "custom"]) {
    const custom = run(mode, { CUSTOM: "1", COPILOT_CACHE_HOME: host });
    assert.equal(custom.filter(call => call.role === "extract").length, 0);
    assert.equal(custom.filter(call => call.role === "subject" && call.cache === host).length, 4, "a custom harness keeps its cache settings regardless of its banner");
  }
  const noPackage = run("no-package", { NO_PACKAGE: "1" });
  const independent = noPackage.filter(call => call.role === "subject");
  assert.equal(independent.length, 4, "Copilot subjects overlap even when the launcher publishes no package");
  assert.equal(new Set(independent.map(call => call.runtime)).size, 4, "unpublished caches stay private");
  const calls = run("normal", {});
  const counts = calls.filter(call => call.role === "count");
  const subjects = calls.filter(call => call.role === "subject");
  assert.equal(subjects.length, 8, "three subjects and one retry per suite");
  if (protectedCache) {
    const peak = Math.max(...calls.filter(call => call.role === "disk").map(call => call.copies));
    assert.equal(peak, 1, "slow startup must never leave multiple staging or published copies");
    assert.deepEqual(counts.map(call => call.copies), [1, 1], "one live runtime per suite");
    assert.equal(calls.filter(call => call.role === "extract").length, 2, "one bounded offline extraction per suite");
    assert.equal(subjects.filter(call => call.cold).length, 0, "no subject has to unpack the runtime");
    assert.deepEqual(calls.filter(call => call.role === "writable"), [], "peers cannot modify the published package");
    assert.equal(new Set(subjects.map(call => call.runtime)).size, 2);
    for (const call of subjects) assert.ok(call.runtime.startsWith(call.suite + path.sep));
    const vanishing = run("vanishing", {});
    assert.equal(vanishing.filter(call => call.role === "judge").length, 3, "cleaning unrelated staging entries cannot reject a peer");
    assert.equal(vanishing.filter(call => call.role === "subject" && call.cold).length, 0, "staging cleanup cannot force a second unpack");
  } else {
    assert.equal(new Set(subjects.map(call => call.runtime)).size, subjects.length, "never share writable packages");
  }
  assert.equal(calls.filter(call => call.role === "version").length, 1);
  assert.equal(calls.filter(call => call.role === "judge").length, 6);
  const failed = run("failure", { FAIL: "1", COPILOT_PKG_CACHE_HOME: host, COPILOT_CACHE_HOME: host, COPILOT_HOME: host, XDG_CACHE_HOME: host, COPILOT_EVENTS_LOG_DIRECTORY: host, COPILOT_PROCESS_LOG_FILE: host });
  assert.ok(!fs.existsSync(host), "no subject unpacks into the caller's cache");
  for (const call of failed.filter(call => call.role === "subject")) {
    assert.notEqual(call.events, host);
    assert.notEqual(call.log, host);
  }
  const judges = failed.filter(call => call.role === "judge");
  assert.equal(judges.length, 2, "other cases still finish after a subject fails");
  for (const call of judges) assert.equal(call.cache, host);
  for (const group of [subjects, failed.filter(call => call.role === "subject")]) {
    for (const key of ["home", "profile", "cache", "xdg", "state", "gh"]) {
      assert.equal(new Set(group.map(call => call[key])).size, group.length, `each attempt keeps its own ${key}`);
    }
  }
  console.log(`subject cache: ${counts.map(call => call.copies).join(", ")} live runtime(s) across two suites; retries, read-only sharing or private fallback, and cleanup: ok`);
}
