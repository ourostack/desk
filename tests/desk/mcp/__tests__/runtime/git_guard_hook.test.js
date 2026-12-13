import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { decide, FORCE_PUSH_FIRST_SENTENCE, ASSOC_ARRAY_DENIAL } from "../../../../../plugins/desk/hooks/lib/git-guard.cjs"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const hookScript = path.join(plugin, "hooks", "git-guard.cjs")

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
}

function runGit(cwd, args, extraEnv = {}) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...gitEnv, GIT_CONFIG_GLOBAL: path.join(cwd, "..", "no-global"), ...extraEnv },
    windowsHide: true,
  })
}

function okGit(cwd, args, extraEnv = {}) {
  const res = runGit(cwd, args, extraEnv)
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim()
}

function invokeHook(args, payload, { env = process.env, raw } = {}) {
  const res = spawnSync(process.execPath, [hookScript, ...args], {
    env,
    input: raw ?? JSON.stringify(payload),
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  })
  assert.equal(res.status, 0, res.stderr)
  return { out: JSON.parse(res.stdout), stderr: res.stderr }
}

function tryCreateSymlink(target, linkPath) {
  try {
    symlinkSync(target, linkPath)
    return true
  } catch (error) {
    // Windows without Developer Mode / symlink privilege returns EPERM; caller falls back to Git index mode 120000.
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) return false
    throw error
  }
}

async function initRepo({ remoteUrl = "https://github.com/ourostack/ouro-ui.git", branch = "fix-5810" } = {}) {
  const root = await mkTempRoot("git-guard-")
  const dir = path.join(root, "repo")
  mkdirSync(dir)
  okGit(dir, ["init", "-q", "-b", branch])
  okGit(dir, ["config", "user.email", "fixture@example.invalid"])
  okGit(dir, ["config", "user.name", "Fixture"])
  okGit(dir, ["remote", "add", "origin", remoteUrl])
  writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n")
  writeFileSync(path.join(dir, "README.md"), "hello\n")
  okGit(dir, ["add", ".gitignore", "README.md"])
  okGit(dir, ["commit", "-qm", "initial"])
  return { root, dir }
}

const copilotCall = (command, cwd, toolName = "bash") => ({
  sessionId: "sess-1",
  timestamp: 1,
  cwd,
  toolName,
  toolArgs: { command },
})

const claudeCall = (command, cwd, toolName = "Bash") => ({
  session_id: "sess-1",
  cwd,
  tool_name: toolName,
  tool_input: { command },
})

function fakeGh({ prs = [], exitCode = 0, stdout, stderr = "" } = {}) {
  const calls = []
  const spawnGh = (args) => {
    calls.push(args)
    return {
      status: exitCode,
      stdout: stdout !== undefined ? stdout : JSON.stringify(prs),
      stderr,
    }
  }
  return { spawnGh, calls }
}

test("hooks.json and copilot-hooks.json register git-guard.cjs for PreToolUse and PostToolUse on shell tools", () => {
  const claude = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"))
  const copilot = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8"))
  assert.ok(claude.hooks.PreToolUse.some((g) => g.matcher === "Bash|PowerShell" && g.hooks.some((h) => h.command.includes("git-guard.cjs\" claude pre"))))
  assert.ok(claude.hooks.PostToolUse.some((g) => g.matcher === "Bash|PowerShell" && g.hooks.some((h) => h.command.includes("git-guard.cjs\" claude post"))))
  assert.ok(copilot.hooks.preToolUse.some((h) => h.matcher === "bash|powershell|Bash|PowerShell" && h.bash.includes("git-guard.cjs\" copilot pre")))
  assert.ok(copilot.hooks.postToolUse.some((h) => h.matcher === "bash|powershell|Bash|PowerShell" && h.bash.includes("git-guard.cjs\" copilot post")))
})

test("refuses every force-push spelling on an open PR branch and names git rm --cached plus new commit and normal push", async () => {
  const { dir } = await initRepo()
  okGit(dir, ["remote", "add", "upstream", "git@github.com:ourostack/ouro-ui.git"])
  const openPr = [{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "fix-5810" }]

  const spellings = [
    "git push --force",
    "git push -f",
    "git push -uf origin HEAD",
    "git push -fu origin fix-5810",
    "git push -fv origin HEAD:fix-5810",
    "git push --force-with-lease",
    "git push --force-with-lease=fix-5810 origin fix-5810",
    "git push --force-with-lease=fix-5810:0123456789abcdef origin fix-5810",
    "git push --force-if-includes origin fix-5810",
    "git push --mirror origin",
    "git push origin +fix-5810",
    "git push origin +HEAD",
    "git push origin +HEAD:fix-5810",
    "git push origin +HEAD:refs/heads/fix-5810",
    "git push origin -- +HEAD:fix-5810",
    "git push --repo=https://github.com/ourostack/ouro-ui.git +HEAD:fix-5810",
    "git push --force git@github.com:ourostack/ouro-ui.git fix-5810",
    "git push --force upstream HEAD:fix-5810",
    `git -C "${dir}" -c core.autocrlf=false push --force-with-lease origin fix-5810`,
    `git --git-dir="${path.join(dir, ".git")}" --work-tree="${dir}" push -f`,
    `git -c alias.fp="push --force" fp origin fix-5810`,
    `cd "${dir}" && git push --force-with-lease`,
    `FOO=1 env BAR=2 git push -f origin fix-5810`,
    `bash -c 'git push --force origin fix-5810'`,
    `(git push --force-with-lease origin fix-5810)`,
    `echo $(git push -f origin fix-5810)`,
    `git status && git push --force origin fix-5810`,
  ]

  for (const command of spellings) {
    const { spawnGh, calls } = fakeGh({ prs: openPr })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.equal(out.permissionDecision, "deny", `must deny: ${command}`)
    assert.ok(out.permissionDecisionReason.startsWith(FORCE_PUSH_FIRST_SENTENCE), `must open with fix: ${command}`)
    assert.match(out.permissionDecisionReason, /git rm --cached/u, `must name git rm --cached: ${command}`)
    assert.match(out.permissionDecisionReason, /#5810/u, `must name open PR: ${command}`)
    assert.equal(calls.length, 1, `must query gh once for: ${command}`)
    assert.ok(calls[0].includes("ourostack/ouro-ui"), `must resolve repo for: ${command}`)
    assert.ok(calls[0].includes("fix-5810"), `must resolve branch for: ${command}`)
  }

  // Claude Code wire format and PowerShell tool spelling.
  const { spawnGh } = fakeGh({ prs: openPr })
  const claudeOut = decide(claudeCall(`Set-Location "${dir}"; & git push --force-with-lease origin fix-5810`, path.dirname(dir), "PowerShell"), {
    host: "claude", phase: "pre", env: {}, spawnGh,
  })
  assert.equal(claudeOut.hookSpecificOutput.hookEventName, "PreToolUse")
  assert.equal(claudeOut.hookSpecificOutput.permissionDecision, "deny")
  assert.match(claudeOut.hookSpecificOutput.permissionDecisionReason, /git rm --cached/u)

  const pwshWrapper = decide(copilotCall(`pwsh -Command "git push -f origin fix-5810"`, dir, "powershell"), {
    host: "copilot", phase: "pre", env: {}, spawnGh,
  })
  assert.equal(pwshWrapper.permissionDecision, "deny")
})

test("treats unavailable PR lookup and unresolved targets conservatively as unknown and refuses", async () => {
  const { dir } = await initRepo()

  // gh returns non-zero exit code.
  const errOut = decide(copilotCall("git push --force origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ exitCode: 1, stdout: "", stderr: "not logged in" }).spawnGh,
  })
  assert.equal(errOut.permissionDecision, "deny")
  assert.match(errOut.permissionDecisionReason, /open-PR status is unknown/u)
  assert.match(errOut.permissionDecisionReason, /git rm --cached/u)

  // gh returns invalid JSON.
  const badJson = decide(copilotCall("git push --force-with-lease origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ exitCode: 0, stdout: "<html>502</html>" }).spawnGh,
  })
  assert.equal(badJson.permissionDecision, "deny")
  assert.match(badJson.permissionDecisionReason, /invalid JSON/u)

  // Dynamic shell variable in branch or cd target -> unknown -> refused without assuming no PR.
  for (const command of [
    'git push --force origin "$BRANCH"',
    'cd "$REPO_DIR" && git push -f',
    'git push --force "$REMOTE" fix-5810',
    "git push origin +fix-5810:",
  ]) {
    const { spawnGh, calls } = fakeGh({ prs: [] })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.equal(out.permissionDecision, "deny", `must fail closed on unknown: ${command}`)
    assert.equal(calls.length, 0)
  }

  // Non-GitHub / local remote cannot be queried for PRs -> unknown -> refused.
  const localRepo = await initRepo({ remoteUrl: path.join(path.dirname(dir), "local-bare.git") })
  const localOut = decide(copilotCall("git push --force origin fix-5810", localRepo.dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: [] }).spawnGh,
  })
  assert.equal(localOut.permissionDecision, "deny")
  assert.match(localOut.permissionDecisionReason, /open-PR status is unknown/u)

  // Detached HEAD without explicit destination branch -> unknown -> refused.
  const headSha = okGit(dir, ["rev-parse", "HEAD"])
  okGit(dir, ["checkout", "-q", "--detach", headSha])
  const detachedOut = decide(copilotCall("git push --force origin HEAD", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: [] }).spawnGh,
  })
  assert.equal(detachedOut.permissionDecision, "deny")
})

test("allows normal non-force pushes, confirmed no-open-PR force pushes, and exact operator-scoped allowances only", async () => {
  const { dir } = await initRepo()
  const openPr = [{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "fix-5810" }]

  // Non-force pushes and non-git strings must pass with zero gh calls.
  for (const command of [
    "git push -u origin HEAD",
    "git push origin fix-5810",
    "git push -o force origin fix-5810",
    "git push -oforce origin fix-5810",
    "git push -f --no-force origin fix-5810",
    "git push --force-with-lease --no-force-with-lease origin fix-5810",
    "git push --force origin refs/tags/v1.0.0",
    'echo "git push --force origin fix-5810"',
    'git commit -m "block git push --force-with-lease"',
    'gh issue comment 2465 -b "refuse git push -f"',
  ]) {
    const { spawnGh, calls } = fakeGh({ prs: openPr })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.deepEqual(out, {}, `must allow: ${command}`)
    assert.equal(calls.length, 0, `must not call gh for: ${command}`)
  }

  // Confirmed zero open PRs -> allowed.
  const confirmedNone = decide(copilotCall("git push --force-with-lease origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: [] }).spawnGh,
  })
  assert.deepEqual(confirmedNone, {})

  // Exact operator-scoped allowance on process env -> allowed.
  const exactAllow = decide(copilotCall("git push --force-with-lease origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810" }, spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  assert.deepEqual(exactAllow, {})

  // Exact PR-numbered allowance -> allowed only when the open PR matches that exact PR number.
  const prMatch = decide(copilotCall("git push --force origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810#5810" }, spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  assert.deepEqual(prMatch, {})

  const prMismatch = decide(copilotCall("git push --force origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810#9999" }, spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  assert.equal(prMismatch.permissionDecision, "deny")

  // Wildcards, blanket booleans, wrong repo/branch, and inline shell env self-grants are all rejected.
  for (const [envVal, cmd] of [
    ["1", "git push --force origin fix-5810"],
    ["true", "git push --force origin fix-5810"],
    ["ourostack/ouro-ui:*", "git push --force origin fix-5810"],
    ["ourostack/ouro-ui:other-branch", "git push --force origin fix-5810"],
    ["ourostack/desk:fix-5810", "git push --force origin fix-5810"],
    ["", 'DESK_ALLOW_OPEN_PR_FORCE_PUSH="ourostack/ouro-ui:fix-5810" git push --force origin fix-5810'],
  ]) {
    const out = decide(copilotCall(cmd, dir), {
      host: "copilot", phase: "pre", env: envVal ? { DESK_ALLOW_OPEN_PR_FORCE_PUSH: envVal } : {}, spawnGh: fakeGh({ prs: openPr }).spawnGh,
    })
    assert.equal(out.permissionDecision, "deny", `must reject allowance ${envVal} for ${cmd}`)
  }

  // Multi-branch force push: branch 1 allowed, branch 2 has an open PR -> denied.
  const multiOut = decide(copilotCall("git push --force origin safe-branch fix-5810", dir), {
    host: "copilot",
    phase: "pre",
    env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:safe-branch" },
    spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  assert.equal(multiOut.permissionDecision, "deny")

  // GHE remote resolution and GHE-scoped allowance.
  const gheRepo = await initRepo({ remoteUrl: "https://tenant.ghe.com/corp/app.git", branch: "feat" })
  const { spawnGh: gheGh, calls: gheCalls } = fakeGh({ prs: [{ number: 12, headRefName: "feat" }] })
  const gheDeny = decide(copilotCall("git push -f origin feat", gheRepo.dir), { host: "copilot", phase: "pre", env: {}, spawnGh: gheGh })
  assert.equal(gheDeny.permissionDecision, "deny")
  assert.ok(gheCalls[0].includes("tenant.ghe.com/corp/app"))

  const gheAllow = decide(copilotCall("git push -f origin feat", gheRepo.dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "tenant.ghe.com/corp/app:feat" }, spawnGh: gheGh,
  })
  assert.deepEqual(gheAllow, {})
})

test("git add -A warns on symlinks and node_modules (including scoped forms) without unstaging or deleting another writer's work", async () => {
  const { dir } = await initRepo()

  // Another writer already staged a symlink (mode 120000) in other/ BEFORE our command.
  const blobSha = okGit(dir, ["hash-object", "-w", "--stdin"], {}) || okGit(dir, ["rev-parse", "HEAD:README.md"])
  okGit(dir, ["update-index", "--add", "--cacheinfo", `120000,${blobSha},other/existing-link`])
  mkdirSync(path.join(dir, "other"), { recursive: true })
  writeFileSync(path.join(dir, "other", "unrelated.txt"), "writer-b\n")
  okGit(dir, ["add", "other/unrelated.txt"])

  // Clean working tree (only normal file added in sub/): must NOT warn about other/existing-link already staged.
  mkdirSync(path.join(dir, "sub"), { recursive: true })
  writeFileSync(path.join(dir, "sub", "clean.txt"), "clean\n")
  assert.deepEqual(decide(copilotCall("git add -A", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})
  assert.deepEqual(decide(copilotCall("git add -A -- sub", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})

  // Introduce an unignored node_modules file (by removing .gitignore rule) and a symlink (when OS supports symlinks).
  writeFileSync(path.join(dir, ".gitignore"), "")
  mkdirSync(path.join(dir, "sub", "node_modules", "pkg"), { recursive: true })
  writeFileSync(path.join(dir, "sub", "node_modules", "pkg", "index.js"), "module.exports = 1\n")

  const madeSymlink = tryCreateSymlink(path.join("..", "README.md"), path.join(dir, "sub", "stray-link"))

  // Unscoped `git add -A`, `--all`, bundled `-Av`, and scoped `git add -A -- sub` all warn without blocking.
  for (const command of [
    "git add -A",
    "git add --all",
    "git add -Av",
    "git add -A -- sub",
    "git add --all sub",
    `git -C "${path.join(dir, "sub")}" add -A -- .`,
  ]) {
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: gitEnv })
    assert.equal(out.permissionDecision, "allow", `must warn without denying: ${command}`)
    assert.match(out.additionalContext, /node_modules path/u, `must flag node_modules for: ${command}`)
    assert.match(out.additionalContext, /Nothing was unstaged or deleted/u)
    if (madeSymlink) {
      assert.match(out.additionalContext, /symlink mode 120000/u, `must flag symlink for: ${command}`)
    }
  }

  // Scoped `git add -A -- other` does NOT touch sub/ and must NOT warn.
  assert.deepEqual(decide(copilotCall("git add -A -- other", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})

  // Dry-run `git add -n -A` does not stage anything -> no warning.
  assert.deepEqual(decide(copilotCall("git add -n -A", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})

  // Verify another writer's pre-staged symlink and file are completely untouched in index and working tree!
  const stagedRaw = okGit(dir, ["diff", "--cached", "--raw"])
  assert.match(stagedRaw, /120000 .*other\/existing-link/u, "another writer's staged symlink must stay staged")
  assert.match(stagedRaw, /other\/unrelated\.txt/u, "another writer's staged file must stay staged")
  assert.equal(existsSync(path.join(dir, "other", "unrelated.txt")), true)

  // Deleting a tracked node_modules file with `git add -A` must NOT trigger a staging warning.
  okGit(dir, ["add", "sub/node_modules/pkg/index.js"])
  okGit(dir, ["commit", "-qm", "track stray"])
  unlinkSync(path.join(dir, "sub", "node_modules", "pkg", "index.js"))
  if (madeSymlink) unlinkSync(path.join(dir, "sub", "stray-link"))
  assert.deepEqual(decide(copilotCall("git add -A -- sub", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})
})

test("PostToolUse warns when a compound command creates and stages a mode 120000 symlink or node_modules path", async () => {
  const { dir } = await initRepo()
  const blobSha = okGit(dir, ["rev-parse", "HEAD:README.md"])
  // Simulate compound command having created and staged a 120000 symlink named `node_modules` into the index.
  okGit(dir, ["update-index", "--add", "--cacheinfo", `120000,${blobSha},node_modules`])

  // Standalone `git add -A` is handled by PreToolUse so PostToolUse stays quiet (no duplicate warning).
  assert.deepEqual(decide(copilotCall("git add -A", dir), { host: "copilot", phase: "post", env: gitEnv }), {})

  // Compound `ln -s ... && git add -A` warns in PostToolUse from the real index mode 120000 + node_modules path!
  const postCopilot = decide(copilotCall("ln -s ../x node_modules && git add -A", dir), { host: "copilot", phase: "post", env: gitEnv })
  assert.match(postCopilot.additionalContext, /symlink mode 120000/u)
  assert.match(postCopilot.additionalContext, /node_modules path/u)

  const postClaude = decide(claudeCall("ln -s ../x node_modules && git add -A", dir), { host: "claude", phase: "post", env: gitEnv })
  assert.equal(postClaude.hookSpecificOutput.hookEventName, "PostToolUse")
  assert.match(postClaude.hookSpecificOutput.additionalContext, /symlink mode 120000/u)

  // Failed tool call in PostToolUse stays silent.
  assert.deepEqual(
    decide({ ...copilotCall("ln -s ../x node_modules && git add -A", dir), toolResult: { resultType: "failure" } }, { host: "copilot", phase: "post", env: gitEnv }),
    {},
  )

  // Compound `ln -s ... && git add -A && git commit` still warns by inspecting HEAD when staged diff was just committed.
  okGit(dir, ["commit", "-qm", "stray link"])
  const postCommit = decide(copilotCall("ln -s ../x node_modules && git add -A && git commit -m stray", dir), { host: "copilot", phase: "post", env: gitEnv })
  assert.match(postCommit.additionalContext, /symlink mode 120000/u)
  assert.match(postCommit.additionalContext, /node_modules path/u)
})

test("git-guard.cjs CLI entry handles Copilot and Claude payloads end-to-end and fails open on malformed or oversized input", async () => {
  const { dir } = await initRepo({ remoteUrl: path.join("local-unresolved.git") })
  const env = { ...gitEnv }
  delete env.DESK_ALLOW_OPEN_PR_FORCE_PUSH

  // End-to-end deny via real hook subprocess (unknown local remote).
  const denied = invokeHook(["copilot", "pre"], copilotCall("git push --force origin fix-5810", dir), { env })
  assert.equal(denied.out.permissionDecision, "deny")
  assert.match(denied.out.permissionDecisionReason, /git rm --cached/u)

  // End-to-end Claude format deny via real hook subprocess.
  const claudeDenied = invokeHook(["claude", "pre"], claudeCall("git push --force-with-lease origin fix-5810", dir), { env })
  assert.equal(claudeDenied.out.hookSpecificOutput.permissionDecision, "deny")

  // End-to-end allow for non-force push and non-shell tools.
  assert.deepEqual(invokeHook(["copilot", "pre"], copilotCall("git push -u origin HEAD", dir), { env }).out, {})
  assert.deepEqual(invokeHook(["copilot", "pre"], { toolName: "view", toolArgs: { path: dir } }, { env }).out, {})

  // End-to-end live subprocess fake `gh` on Unix.
  if (process.platform !== "win32") {
    const ghRepo = await initRepo({ remoteUrl: "https://github.com/ourostack/ouro-ui.git", branch: "fix-5810" })
    const fakeBin = path.join(ghRepo.root, "bin")
    mkdirSync(fakeBin)
    writeFileSync(path.join(fakeBin, "gh"), '#!/bin/sh\nprintf \'[{"number":5810,"url":"https://github.com/ourostack/ouro-ui/pull/5810","headRefName":"fix-5810"}]\\n\'\n')
    chmodSync(path.join(fakeBin, "gh"), 0o755)
    const liveEnv = { ...env, PATH: `${fakeBin}:${env.PATH ?? ""}` }
    const liveDeny = invokeHook(["copilot", "pre"], copilotCall("git push --force-with-lease origin fix-5810", ghRepo.dir), { env: liveEnv })
    assert.equal(liveDeny.out.permissionDecision, "deny")
    assert.match(liveDeny.out.permissionDecisionReason, /#5810/u)

    const liveAllow = invokeHook(["copilot", "pre"], copilotCall("git push --force-with-lease origin fix-5810", ghRepo.dir), {
      env: { ...liveEnv, DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810" },
    })
    assert.deepEqual(liveAllow.out, {})
  }

  // Malformed JSON and oversized stdin stay fail-open and report input_too_large.
  assert.deepEqual(invokeHook(["copilot", "pre"], null, { env, raw: "not json" }).out, {})
  const oversized = invokeHook(["copilot", "pre"], null, { env, raw: '{"data":"' + "x".repeat(262145) + '"}' })
  assert.deepEqual(oversized.out, {})
  assert.match(oversized.stderr, /input_too_large.*262144 bytes/u)
})

test("refuses bash associative arrays in Claude Code pre-tool calls only, since its parser stalls on them", () => {
  const claude = (command, opts = {}) => decide({ tool_name: opts.tool ?? "Bash", tool_input: { command } }, { host: "claude", phase: opts.phase ?? "pre" })
  for (const command of [
    "declare -A seen",
    "while true; do declare -A prev; sleep 90; done",
    "f() { local -A m; m[k]=1; }",
    "declare -gA cache=()",
    "typeset -A x",
    "for p in 1 2; do\n  declare -A s\ndone",
  ]) {
    const out = claude(command)
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", command)
    assert.equal(out.hookSpecificOutput.permissionDecisionReason, ASSOC_ARRAY_DENIAL)
  }
  for (const command of ["declare -a list", "declare -r X=1", "local -i n=0", "echo declared -A", "ls -A", "grep -A 3 foo file"]) {
    assert.deepEqual(claude(command), {}, command)
  }
  assert.deepEqual(claude("declare -A seen", { phase: "post" }), {})
  assert.deepEqual(claude("declare -A seen", { tool: "PowerShell" }), {})
  assert.deepEqual(decide({ toolName: "bash", toolArgs: { command: "declare -A seen" } }, { host: "copilot", phase: "pre" }), {})
})
