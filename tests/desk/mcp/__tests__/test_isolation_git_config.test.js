// The test preload fails a run that changes the Git configuration of the checkout it runs in. Proven against a temporary repository standing in for that checkout.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { mkTempRoot } from "./_temp_roots.js"
import { GUARDED_CHECKOUT, isScrubbedHostEnvKey } from "./_isolated_env.mjs"

const preload = fileURLToPath(new URL("./_isolated_env.mjs", import.meta.url))

async function repository(prefix) {
  const root = await mkTempRoot(prefix)
  execFileSync("git", ["init", "-q", root])
  return root
}

test("test processes never inherit system Git line-ending policy", async () => {
  const root = await mkTempRoot("desk-system-git-config-")
  const systemConfig = path.join(root, "system.gitconfig")
  writeFileSync(systemConfig, "[core]\n\tautocrlf = true\n\tsafecrlf = true\n")
  const env = { ...process.env, GIT_CONFIG_SYSTEM: systemConfig }
  delete env.GIT_CONFIG_NOSYSTEM
  const result = spawnSync(process.execPath, [
    "--import", pathToFileURL(preload).href,
    "-e", 'const r = require("node:child_process").spawnSync("git", ["config", "--get", "core.safecrlf"], { encoding: "utf8" }); process.stdout.write(JSON.stringify({ status: r.status, stdout: r.stdout }));',
  ], { cwd: root, env, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { status: 1, stdout: "" })
})

// A process that preloads the guard, standing in for the checkout at `guarded`, and runs `git config` with `args` in `target`.
function runWithGuard({ guarded, target, args, underRunner = false }) {
  const env = { ...process.env, [GUARDED_CHECKOUT]: guarded }
  delete env.NODE_TEST_CONTEXT
  if (underRunner) env.NODE_TEST_CONTEXT = "child-v8"
  const script = args ? `require("node:child_process").execFileSync("git", ${JSON.stringify(["-C", target, "config", ...args])})` : ""
  return spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "-e", script], { env, encoding: "utf8" })
}

test("a test run that writes the checkout's Git configuration fails and names what changed", async () => {
  const checkout = await repository("desk-guarded-checkout-")
  const result = runWithGuard({ guarded: checkout, target: checkout, args: ["--local", "desk.example", "true"] })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /test isolation: the Git configuration of the checkout .* changed while this test run ran/u)
  assert.match(result.stderr, /added: local desk\.example=true/u)
})

test("an include the checkout picks up counts as a change, the includeIf key itself does not", async () => {
  const checkout = await repository("desk-guarded-include-")
  const gitDir = execFileSync("git", ["-C", checkout, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim()
  const marker = path.join(gitDir, "desk-example.config")
  execFileSync("git", ["config", "--file", marker, "desk.example", "true"])
  const applied = runWithGuard({ guarded: checkout, target: checkout, args: ["--local", `includeIf.gitdir:${gitDir}.path`, marker] })
  assert.equal(applied.status, 1, applied.stderr)
  assert.match(applied.stderr, /desk\.example=true/u)
  const other = await repository("desk-guarded-other-")
  const unrelated = runWithGuard({ guarded: checkout, target: checkout, args: ["--local", "includeIf.gitdir:/elsewhere/.git.path", path.join(other, "none.config")] })
  assert.equal(unrelated.status, 0, unrelated.stderr)
})

test("writes to temporary repositories and runs that write nothing pass", async () => {
  const checkout = await repository("desk-guarded-clean-")
  const scratch = await repository("desk-guarded-scratch-")
  assert.equal(runWithGuard({ guarded: checkout, target: scratch, args: ["--local", "desk.example", "true"] }).status, 0)
  const quiet = runWithGuard({ guarded: checkout })
  assert.equal(quiet.status, 0, quiet.stderr)
  assert.equal(quiet.stderr, "")
})

test("under the test runner a file's process names itself and leaves failing the run to the runner", async () => {
  const checkout = await repository("desk-guarded-runner-")
  const result = runWithGuard({ guarded: checkout, target: checkout, args: ["--local", "desk.example", "true"], underRunner: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /test isolation: the Git configuration of the checkout .* changed while/u)
})

test("isScrubbedHostEnvKey matches credentials and Git config case-insensitively on Windows and preserves runtime vars", () => {
  for (const key of [
    "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN",
    "GH_HOST", "GH_CONFIG_DIR", "GIT_ASKPASS", "COPILOT_GH_ACCOUNT_github_2E_com_example",
    "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  ]) {
    assert.equal(isScrubbedHostEnvKey(key, "linux"), true, `linux should scrub ${key}`)
    assert.equal(isScrubbedHostEnvKey(key.toLowerCase(), "win32"), true, `win32 should scrub ${key.toLowerCase()}`)
  }
  assert.equal(isScrubbedHostEnvKey("github_token", "linux"), false, "POSIX env names are case-sensitive")
  for (const keep of ["PATH", "CI", "GITHUB_ACTIONS", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "DESK_TEST_RUN_DIR"]) {
    assert.equal(isScrubbedHostEnvKey(keep, "linux"), false, `linux should keep ${keep}`)
    assert.equal(isScrubbedHostEnvKey(keep, "win32"), false, `win32 should keep ${keep}`)
  }
})

test("preload scrubs inherited host tokens and Git-config vars in process and nested children while allowing post-preload injections (#2503)", async () => {
  const root = await repository("desk-scrub-host-env-")
  const globalConfig = path.join(root, "host-global.gitconfig")
  writeFileSync(globalConfig, "[commit]\n\tgpgsign = true\n")
  const poisoned = {
    ...process.env,
    GITHUB_TOKEN: "synthetic_github_token",
    GH_TOKEN: "synthetic_gh_token",
    GH_ENTERPRISE_TOKEN: "synthetic_ghe_token",
    GITHUB_ENTERPRISE_TOKEN: "synthetic_github_ghe_token",
    COPILOT_GITHUB_TOKEN: "synthetic_copilot_token",
    GH_HOST: "synthetic.ghe.example",
    GH_CONFIG_DIR: path.join(root, "host-gh"),
    GIT_ASKPASS: path.join(root, "host-askpass"),
    COPILOT_GH_ACCOUNT_github_2E_com_synthetic: "synthetic_account_token",
    GIT_CONFIG: globalConfig,
    GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "init.defaultBranch",
    GIT_CONFIG_VALUE_0: "main",
    GIT_CONFIG_KEY_1: "commit.gpgsign",
    GIT_CONFIG_VALUE_1: "true",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_SYSTEM: globalConfig,
    DESK_TEST_KEEP_SYNTHETIC: "kept",
  }
  const probeScript = `
    const { spawnSync } = require("node:child_process");
    const keys = [
      "GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "COPILOT_GITHUB_TOKEN",
      "GH_HOST", "GH_CONFIG_DIR", "GIT_ASKPASS", "COPILOT_GH_ACCOUNT_github_2E_com_synthetic",
      "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
      "GIT_CONFIG_KEY_1", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
    ];
    const read = (env) => Object.fromEntries(keys.map((k) => [k, env[k] ?? null]));
    const self = read(process.env);
    const nested = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { encoding: "utf8" });
    if (nested.status !== 0) throw new Error(nested.stderr);
    const nestedEnv = JSON.parse(nested.stdout);
    const gpg = spawnSync("git", ["-C", process.cwd(), "config", "--type=bool", "--get", "commit.gpgSign"], { encoding: "utf8" });
    process.env.GITHUB_TOKEN = "synthetic_post_preload";
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "commit.gpgsign";
    process.env.GIT_CONFIG_VALUE_0 = "true";
    const injectedChild = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify({ token: process.env.GITHUB_TOKEN, count: process.env.GIT_CONFIG_COUNT }))"], { encoding: "utf8" });
    if (injectedChild.status !== 0) throw new Error(injectedChild.stderr);
    const injectedGpg = spawnSync("git", ["-C", process.cwd(), "config", "--type=bool", "--get", "commit.gpgSign"], { encoding: "utf8" });
    process.stdout.write(JSON.stringify({
      self,
      nested: read(nestedEnv),
      nosystem: process.env.GIT_CONFIG_NOSYSTEM,
      kept: process.env.DESK_TEST_KEEP_SYNTHETIC,
      gpgStatus: gpg.status,
      injected: JSON.parse(injectedChild.stdout),
      injectedGpg: { status: injectedGpg.status, stdout: injectedGpg.stdout.trim() },
    }));
  `
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "-e", probeScript], {
    cwd: root, env: poisoned, encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  for (const [key, value] of Object.entries(report.self)) assert.equal(value, null, `preloaded process leaked ${key}`)
  for (const [key, value] of Object.entries(report.nested)) assert.equal(value, null, `nested child leaked ${key}`)
  assert.equal(report.nosystem, "1")
  assert.equal(report.kept, "kept")
  assert.equal(report.gpgStatus, 1)
  assert.deepEqual(report.injected, { token: "synthetic_post_preload", count: "1" })
  assert.deepEqual(report.injectedGpg, { status: 0, stdout: "true" })
})
