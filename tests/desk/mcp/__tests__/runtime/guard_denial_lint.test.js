// Every denial or note Desk shows an agent opens with the fix. Hosts cut a denial at about one line (Copilot's UI showed one line of a
// real denial on 2026-10-01, so the agent never saw the fix and spent turns on it), so the first sentence is at most 120
// characters and starts with an imperative verb or the command to run; the reason follows it. This test builds every denial
// the code can produce, from representative inputs and the exported message constants, and applies that rule. A new guard
// message belongs in the tests above: the registry test at the end fails when a file gains or loses a denial site, naming the file.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { assertActionable, firstSentence } from "./_guard_text.js"
import { assertNotRealStateUnderTest as assertNotRealRuntimeState } from "../../../../../plugins/desk/mcp/src/runtime/test-state-guard.js"
import { assertNotRealStateUnderTest as assertNotRealFactoryState } from "../../../../../plugins/desk/mcp/src/factory/test-state-guard.js"
import { hookScript, prePushHookScript } from "../../../../../plugins/desk/mcp/src/desk/card-commit-guard.js"
import { checkDelivery } from "../../../../../plugins/desk/hooks/lib/delivery-stop.cjs"
import { judge } from "../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs"
import { decide as decideGitGuard } from "../../../../../plugins/desk/hooks/lib/git-guard.cjs"
import { decide as decideLaneModel } from "../../../../../plugins/desk/hooks/lib/lane-model.cjs"
import { installSessionTrailerHooks } from "../../../../../plugins/desk/mcp/src/runtime/session-trailer.js"
import { pollRelays } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"
import { scratch, ID, START, END } from "../factory/_session_helpers.js"
import { removeTreeSync } from "../_remove_tree.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))

// ---- the rule itself ----

test("the rule: a first sentence of at most 120 characters that starts with a verb or the command to run", () => {
  assert.equal(firstSentence("Run git status. More."), "Run git status.")
  assert.equal(firstSentence("Run this instead: git status | Format-Table\nMore. Text."), "Run this instead: git status | Format-Table")
  assert.equal(firstSentence("Retry"), "Retry")
  assertActionable(assert, "Use your own worktree: git worktree add --detach x y. Why.")
  assertActionable(assert, "git status is fine. Why.")
  assert.throws(() => assertActionable(assert, "Desk denies this. Use git status."), /imperative verb/u)
  assert.throws(() => assertActionable(assert, `Use ${"x".repeat(120)}. Why.`), /over 120/u)
  assert.throws(() => assertActionable(assert, 5), /is text/u)
})

test("the pre-commit card guard's refusal opens with the fix, naming the staged card", (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "lint-precommit-")))
  t.after(() => removeTreeSync(root))
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "none"), GIT_CONFIG_NOSYSTEM: "1" } })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture")
  mkdirSync(path.join(root, "_meta")); mkdirSync(path.join(root, "_archive")); mkdirSync(path.join(root, "greenhouse", "watering-api"), { recursive: true })
  writeFileSync(path.join(root, "_meta", "x.md"), "x\n")
  writeFileSync(path.join(root, "greenhouse", "watering-api", "task.md"), "---\ntitle: W\nstatus: processing\n---\n\nbody\n")
  const hook = path.join(root, ".git", "hooks", "pre-commit")
  writeFileSync(hook, hookScript())
  chmodSync(hook, 0o755)
  git("add", "-A")
  const result = git("commit", "-qm", "edit")
  assert.notEqual(result.status, 0)
  assertActionable(assert, result.stderr, "pre-commit")
  // The command names the repository root, so it opens the line when it fits and follows it when the root is long.
  assert.match(result.stderr, /git -C "[^"]+" restore --staged "greenhouse\/watering-api\/task\.md"/u)
  assert.match(firstSentence(result.stderr), /^Run (?:git -C .* restore --staged .* and call task_update for it|the command below, then call task_update for the card)/u)
})

test("the pre-commit card guard puts the command in the first sentence only when the whole sentence stays within the 120-character rule", () => {
  // The sentence is "Run <command> and call task_update for it." (33 characters around the command), so the command may be at most 87 long.
  const limit = Number(/\$\{#unstage\}" -le (\d+)/u.exec(hookScript())?.[1])
  assert.ok(limit + "Run  and call task_update for it.".length <= 120, `a command of ${limit} characters makes a first sentence of ${limit + 33}`)
})

test("the pre-commit and pre-push done-evidence refusals open with an actionable fix within 120 characters", (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "lint-done-evidence-")))
  t.after(() => removeTreeSync(root))
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "none"), GIT_CONFIG_NOSYSTEM: "1" } })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture")
  mkdirSync(path.join(root, "_meta")); mkdirSync(path.join(root, "_archive")); mkdirSync(path.join(root, "greenhouse", "watering-api"), { recursive: true })
  writeFileSync(path.join(root, "_meta", "x.md"), "x\n")
  writeFileSync(path.join(root, "greenhouse", "watering-api", "task.md"), "---\ntitle: W\nstatus: done\n---\n\nbody\n")
  const preCommit = path.join(root, ".git", "hooks", "pre-commit")
  const prePush = path.join(root, ".git", "hooks", "pre-push")
  writeFileSync(preCommit, hookScript()); chmodSync(preCommit, 0o755)
  writeFileSync(prePush, prePushHookScript()); chmodSync(prePush, 0o755)
  git("add", "-A")
  const commitRes = git("commit", "-qm", "done without evidence")
  assert.notEqual(commitRes.status, 0)
  assertActionable(assert, commitRes.stderr, "pre-commit done-evidence")
  assert.equal(git("commit", "-qm", "done without evidence", "--no-verify").status, 0)
  const sha = git("rev-parse", "HEAD").stdout.trim()
  const pushRes = spawnSync("sh", [prePush, "origin", path.join(root, "remote.git")], {
    cwd: root,
    input: `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "none"), GIT_CONFIG_NOSYSTEM: "1" },
  })
  assert.notEqual(pushRes.status, 0)
  assertActionable(assert, pushRes.stderr, "pre-push done-evidence")
})

test("the test-isolation refusals open with the fix", () => {
  for (const guard of [assertNotRealRuntimeState, assertNotRealFactoryState]) {
    assert.throws(() => guard("/home/someone/.local/state/ouroboros-skills/desk", { env: { NODE_TEST_CONTEXT: "child" }, platform: "linux" }), (error) => (assertActionable(assert, error.message, "test state"), true))
  }
})

// ---- the registry: a new denial must be added to this file ----

test("the bounded existing stop-hook correction opens with its actionable fix", () => scratch(async ctx => {
  const log = path.join(ctx.env.COPILOT_HOME, "session-state", ID, "events.jsonl")
  const payload = { sessionId: ID, cwd: ctx.desk, transcriptPath: log, timestamp: Date.parse(END), stopReason: "end_turn", stop_hook_active: false }
  const packet = ["Asked: A useful artifact", "Delivered: 1234567890abcdef1234567890abcdef12345678", "Accept or send back?"]
  mkdirSync(path.dirname(log), { recursive: true })
  writeFileSync(log, [
    { type: "session.start", timestamp: START, data: { sessionId: ID, context: { cwd: ctx.desk } } },
    { type: "user.message", timestamp: START, data: { content: "Go.", interactionId: "human" } },
    { type: "tool.execution_start", timestamp: START, data: { toolCallId: "done", toolName: "desk-task_update", arguments: { track: "one", slug: "artifact", status: "done" } } },
    { type: "tool.execution_complete", timestamp: END, data: { toolCallId: "done", success: true, interactionId: "human", result: { content: JSON.stringify({ status: "updated", signoff: "delivered_unsigned", signoff_packet: packet }) } } },
    { id: "reply", type: "assistant.message", timestamp: END, data: { interactionId: "human", content: "Finished.", toolRequests: [] } },
    { id: "end", parentId: "reply", type: "assistant.turn_end", timestamp: END, data: {} },
    { parentId: "end", type: "hook.start", timestamp: END, data: { hookType: "agentStop", input: payload } },
  ].map(x => JSON.stringify(x)).join("\n") + "\n")
  const result = await checkDelivery({ host: "copilot", payload, env: ctx.env })
  assert.equal(result.output.decision, "block")
  assertActionable(assert, result.output.reason, "delivery reply correction")
}))

test("the turn-end gate's correction opens with the fix", () => scratch(async ctx => {
  const { checkTurnEnd } = await import("../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs")
  const payload = { sessionId: ID, cwd: ctx.desk, timestamp: Date.parse(END), transcriptPath: path.join(ctx.env.COPILOT_HOME, "session-state", ID, "events.jsonl"), stopReason: "end_turn" }
  mkdirSync(path.dirname(payload.transcriptPath), { recursive: true })
  writeFileSync(payload.transcriptPath, [
    { type: "session.start", timestamp: START, data: { sessionId: ID, context: { cwd: ctx.desk } } },
    { type: "user.message", timestamp: START, data: { content: "Go.", interactionId: "human" } },
    { type: "tool.execution_start", timestamp: START, data: { toolCallId: "f", toolName: "desk-task_focus", arguments: { track: "t", slug: "s" } } },
    { type: "tool.execution_complete", timestamp: START, data: { toolCallId: "f", success: true, interactionId: "human", result: { content: JSON.stringify({ status: "focused", track: "t", slug: "s", task_status: "processing" }) } } },
    { type: "assistant.message", timestamp: END, data: { interactionId: "human", content: "Working.", toolRequests: [] } },
  ].map(x => JSON.stringify(x)).join("\n") + "\n")
  const result = await checkTurnEnd({ host: "copilot", payload, env: ctx.env })
  assert.equal(result.output.decision, "block")
  assertActionable(assert, result.output.reason, "turn-end gate correction")
  assert.equal(judge(null, { tools: [], wakes: [] }, 0).ok, false)
}))

test("the git guard's associative-array note opens with the fix", () => {
  const out = decideGitGuard({ tool_name: "Bash", tool_input: { command: "declare -A seen; seen[x]=1" } }, { host: "claude", phase: "pre" })
  assert.equal((out.hookSpecificOutput ?? out).permissionDecision, undefined)
  assertActionable(assert, out.hookSpecificOutput.additionalContext, "git guard associative array")
})

test("macOS shell guard opens each Keychain prompt note with the safe alternative", () => {
  for (const command of [`HOME=./scratch node -e 'chromium.launch()'`, `python3 -c 'import Security; Security.SecItemAdd(item, None)'`]) {
    const out = decideGitGuard({ toolName: "bash", toolArgs: { command } }, { platform: "darwin" })
    assert.equal((out.hookSpecificOutput ?? out).permissionDecision, undefined)
    assertActionable(assert, out.additionalContext, "macOS Keychain prompt")
  }
})

test("the git guard's fast CI-watcher note opens with the fix", () => {
  const out = decideGitGuard({ toolName: "bash", toolArgs: { command: "gh run watch 123" } }, { host: "copilot", phase: "pre" })
  assert.equal((out.hookSpecificOutput ?? out).permissionDecision, undefined)
  assertActionable(assert, out.additionalContext, "git guard CI watcher interval")
})

test("the git guard's credential-file note opens with the fix", () => {
  const out = decideGitGuard({ toolName: "bash", toolArgs: { command: "cat ~/.npmrc" } }, { host: "copilot", phase: "pre" })
  assert.equal((out.hookSpecificOutput ?? out).permissionDecision, undefined)
  assertActionable(assert, out.additionalContext, "git guard credential file")
})

test("the git guard's open-PR, rebase-queue, protected-branch, and unknown-status force-push notes open with the fix", () => {
  const headOid = "abcdef0123456789abcdef0123456789abcdef01"
  const spawnGit = (args) => {
    const joined = args.join(" ")
    if (joined.includes("symbolic-ref")) return { status: 0, stdout: "fix-5810\n", stderr: "" }
    if (joined.includes("remote get-url")) return { status: 0, stdout: "https://github.com/ourostack/ouro-ui.git\n", stderr: "" }
    return { status: 1, stdout: "", stderr: "" }
  }
  const rebaseGraphql = {
    data: {
      viewer: { login: "arimendelow" },
      repository: {
        defaultBranchRef: { name: "main" },
        pullRequest: {
          number: 5810,
          state: "OPEN",
          url: "https://github.com/ourostack/ouro-ui/pull/5810",
          baseRefName: "main",
          headRefName: "fix-5810",
          headRefOid: headOid,
          isMergeQueueEnabled: true,
          mergeQueue: { configuration: { mergeMethod: "REBASE" } },
          author: { login: "arimendelow" },
          commits: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [{ commit: { oid: headOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } }],
          },
        },
      },
    },
  }

  // Non-rebase open PR -> opens with normal push / replacement PR fix.
  const openPr = decideGitGuard(
    { toolName: "bash", toolArgs: { command: "git push --force-with-lease origin fix-5810" }, cwd: process.cwd() },
    {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGit,
      spawnGh: (args) => (
        args[0] === "api" && args[1] === "graphql"
          ? { status: 0, stdout: JSON.stringify({ data: { viewer: { login: "arimendelow" }, repository: { defaultBranchRef: { name: "main" }, pullRequest: { number: 5810, state: "OPEN", baseRefName: "main", headRefName: "fix-5810", headRefOid: headOid, isMergeQueueEnabled: true, mergeQueue: { configuration: { mergeMethod: "SQUASH" } }, author: { login: "arimendelow" }, commits: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [] } } } } }), stderr: "" }
          : { status: 0, stdout: JSON.stringify([{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "fix-5810" }]), stderr: "" }
      ),
    },
  )
  assert.equal((openPr.hookSpecificOutput ?? openPr).permissionDecision, undefined)
  assertActionable(assert, openPr.additionalContext, "git guard non-rebase open PR force push")
  assert.match(openPr.additionalContext, /replacement PR/u)

  // Rebase merge queue + single-writer open PR + unleased push (short branch) -> opens with exact leased command <= 120 chars.
  const rebaseShort = decideGitGuard(
    { toolName: "bash", toolArgs: { command: "git push --force origin fix-5810" }, cwd: process.cwd() },
    {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGit,
      spawnGh: (args) => (
        args[0] === "api" && args[1] === "graphql"
          ? { status: 0, stdout: JSON.stringify(rebaseGraphql), stderr: "" }
          : { status: 0, stdout: JSON.stringify([{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "fix-5810" }]), stderr: "" }
      ),
    },
  )
  assert.equal((rebaseShort.hookSpecificOutput ?? rebaseShort).permissionDecision, undefined)
  assertActionable(assert, rebaseShort.additionalContext, "git guard rebase queue short branch")
  assert.match(rebaseShort.additionalContext, new RegExp(`--force-with-lease=fix-5810:${headOid}`, "u"))

  // Rebase merge queue + single-writer open PR + unleased push (long branch) -> still opens within 120 chars.
  const longBranch = "arimendelow/very-long-branch-name-that-would-overflow-one-hundred-twenty-characters-easily"
  const rebaseLong = decideGitGuard(
    { toolName: "bash", toolArgs: { command: `git push --force origin ${longBranch}` }, cwd: process.cwd() },
    {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGit,
      spawnGh: (args) => (
        args[0] === "api" && args[1] === "graphql"
          ? { status: 0, stdout: JSON.stringify({ ...rebaseGraphql, data: { ...rebaseGraphql.data, repository: { ...rebaseGraphql.data.repository, pullRequest: { ...rebaseGraphql.data.repository.pullRequest, headRefName: longBranch } } } }), stderr: "" }
          : { status: 0, stdout: JSON.stringify([{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: longBranch }]), stderr: "" }
      ),
    },
  )
  assert.equal((rebaseLong.hookSpecificOutput ?? rebaseLong).permissionDecision, undefined)
  assertActionable(assert, rebaseLong.additionalContext, "git guard rebase queue long branch")

  // Protected default branch (`main`).
  const protectedMain = decideGitGuard(
    { toolName: "bash", toolArgs: { command: `git push --force-with-lease=main:${headOid} origin main` }, cwd: process.cwd() },
    { host: "copilot", phase: "pre", env: {}, spawnGit, spawnGh: () => ({ status: 0, stdout: "[]", stderr: "" }) },
  )
  assert.equal((protectedMain.hookSpecificOutput ?? protectedMain).permissionDecision, undefined)
  assertActionable(assert, protectedMain.additionalContext, "git guard protected branch")

  // Unknown PR status.
  const unknownPr = decideGitGuard(
    { tool_name: "Bash", tool_input: { command: "git push --force origin fix-5810" }, cwd: process.cwd() },
    {
      host: "claude",
      phase: "pre",
      env: {},
      spawnGit,
      spawnGh: () => ({ status: 1, stdout: "", stderr: "network unreachable" }),
    },
  )
  assert.equal((unknownPr.hookSpecificOutput ?? unknownPr).permissionDecision, undefined)
  assertActionable(assert, unknownPr.hookSpecificOutput.additionalContext, "git guard unknown PR force push")
  assert.match(unknownPr.hookSpecificOutput.additionalContext, /replacement PR/u)
})

test("the pre-push open-PR force-push refusal opens with the fix", (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "lint-prepush-")))
  t.after(() => removeTreeSync(root))
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "none"), GIT_CONFIG_NOSYSTEM: "1" } })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture")
  writeFileSync(path.join(root, "a.txt"), "1\n")
  git("add", "a.txt")
  git("commit", "-qm", "first")
  const firstSha = git("rev-parse", "HEAD").stdout.trim()
  writeFileSync(path.join(root, "a.txt"), "2\n")
  git("add", "a.txt")
  git("commit", "-qm", "second")
  const secondSha = git("rev-parse", "HEAD").stdout.trim()
  assert.equal(installSessionTrailerHooks(root).state, "ok")
  const prePush = path.join(root, ".git", "hooks", "pre-push")
  const res = spawnSync("sh", [prePush, "origin", path.join(root, "local-bare.git")], {
    cwd: root,
    input: `refs/heads/fix-5810 ${firstSha} refs/heads/fix-5810 ${secondSha}\n`,
    encoding: "utf8",
    env: { ...process.env, COPILOT_AGENT_SESSION_ID: "lint-sess" },
  })
  assert.notEqual(res.status, 0)
  assertActionable(assert, res.stderr, "pre-push open-PR guard")
  assert.match(res.stderr, /git rm --cached/u)
})

test("a successor note opens with the fix when usage is missing or differs from the requested model", () => scratch(async ctx => {
  const request = { toolName: "create_session", toolArgs: { kickoff: { prompt: `Succeeds: ${ID}`, model: "different" } } }
  const check = () => {
    const result = decideLaneModel(request, { env: ctx.env })
    assert.equal(result.permissionDecision, undefined)
    assertActionable(assert, result.additionalContext, "successor setup")
  }
  check()
  const dir = path.join(ctx.env.COPILOT_HOME, "session-state", ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "events.jsonl"), [
    { type: "session.start", data: { sessionId: ID, contextTier: "long_context" } },
    { type: "session.usage_record", data: { usage: { model: "long-model-name-that-could-push-the-instruction-off-the-first-line", reasoningEffort: "high" } } },
  ].map(event => JSON.stringify(event)).join("\n"))
  check()
}))

test("a shared merge relay opens both unconfirmed outcomes with the action to take before resuming", () => scratch(async ({ base }) => {
  const config = path.join(base, "relays.json")
  writeFileSync(config, JSON.stringify({ relays: [{ name: "queue", type: "merge-when-green", repo: "example/sample", requiredChecks: ["build"] }] }))
  const now = Date.parse(START)
  for (const finalPending of [false, true]) {
    const connect = async () => ({ login: "writer", quota: () => null, calls: () => ({ total: 0 }) })
    const mergeJournalOf = () => ({ read: async () => ({
      schema: "desk.merge-queue/1", retryAt: now + 60_000, pulls: { 7: { pending: true, finalPending } },
    }) })
    const { errors } = await pollRelays({ paths: { config, state: path.join(base, `state-${finalPending}.json`) }, drainFiles: {}, now, connect, mergeJournalOf })
    assert.equal(errors[0].code, "relays_merge_unconfirmed")
    assertActionable(assert, errors[0].error)
    assert.match(firstSentence(errors[0].error), /journal/u)
    assert.match(errors[0].error, /unconfirmed for #7/u)
    assert.equal(errors[0].error.includes("after the merge"), finalPending)
  }
}))

test("every file under plugins/desk that emits a denial is accounted for in this test", () => {
  const sites = /[^.\w]unresolved\(|decision: "block"|permissionDecision: "deny"|permissionDecisionReason: |unstage="git -C|echo "Desk refused this commit|new Error\(\s*`Resolve state/gmu
  // Files that build a denial's own text, with how many sites each has. A new guard adds its messages to the tests above
  // and its count here; a count that moves fails, so a message cannot be added or removed unnoticed.
  const expected = {
    "hooks/lib/delivery-stop.cjs": 1,
    "hooks/lib/git-guard.cjs": 4,
    "hooks/lib/turn-end-gate.cjs": 1,
    "mcp/src/runtime/test-state-guard.js": 1, "mcp/src/factory/test-state-guard.js": 1,
    "mcp/src/desk/card-commit-guard.js": 3,
    // Each unresolved(...) call reports one of the two unconfirmed relay outcomes above.
    "mcp/src/runtime/relays.js": 15,
    // Its `unresolved` is a sync outcome, not a denial.
    "mcp/src/runtime/session-sync.js": 4,
  }
  // Comment lines do not emit anything.
  const code = (file) => readFileSync(path.join(plugin, file), "utf8").split("\n").filter((line) => !/^\s*(?:\/\/|\*|\/\*)/u.test(line)).join("\n")
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : files(full)
    return /\.(?:js|cjs|mjs)$/u.test(entry.name) ? [full] : []
  })
  const found = {}
  for (const file of files(plugin)) {
    const relative = path.relative(plugin, file).split(path.sep).join("/")
    const count = [...code(relative).matchAll(sites)].length
    if (count > 0) found[relative] = count
  }
  assert.deepEqual(found, expected, "a file gained or lost a denial site: add its message to guard_denial_lint.test.js and update this table")
})
