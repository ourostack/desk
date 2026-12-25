"use strict";

// The isolated runner copies a Copilot runtime into a subject-readable cache so the sandboxed subject, which may not write there,
// reads it instead of unpacking it. The Copilot CLI unpacks that runtime only on a real invocation, not on `--version`, so warming
// with `--version` leaves the cache empty and every isolated subject then fails. warmCopilotCache must warm with a real run and
// wait until the runtime has fully extracted. This test fakes a CLI with that same quirk and fails if warming stops unpacking.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { warmCopilotCache } = require("./skill-evals-run.cjs");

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
} finally {
  fs.rmSync(workdir, { recursive: true, force: true });
}
