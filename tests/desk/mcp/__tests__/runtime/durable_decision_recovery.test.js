// Cross-session recovery proof for #2666:
// A synthetic design discussion where a preference changes while execution is paused and durable notes are allowed.
// Session 1 touches session SQL, receives non-blocking surface guidance, and records the latest approved direction,
// open proposals, and pause state on the shared desk. Local-pending responses (`desk_pushed: false` / `commit: "queued"`)
// remain distinct from verified publication on `origin/main`, and a fresh Session 2 with no prior conversation, SQLite
// table or local canvas recovers all three once published. Explicit no-write leaves the desk unchanged, and sensitive
// payloads are kept outside Git with only a non-sensitive summary and pointer published.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { mkTempRoot } from "../_temp_roots.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const SESSION_1 = "aaaaaaaa-1111-4222-8333-444444444444"

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function invokeHook(env, payload) {
  const result = spawnSync(process.execPath, [path.join(plugin, "hooks/copilot-durable-files.cjs")], {
    env,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

async function setupSharedDesk() {
  const root = await mkTempRoot("durable-recovery-")
  const origin = path.join(root, "origin.git")
  const desk1 = path.join(root, "session1-desk")
  const desk2 = path.join(root, "session2-desk")
  const home1 = path.join(root, "home1")
  const copilot1 = path.join(home1, ".copilot")
  const state1 = path.join(home1, ".local", "state")

  mkdirSync(origin, { recursive: true })
  mkdirSync(path.join(desk1, "_meta"), { recursive: true })
  mkdirSync(path.join(desk1, "_archive"), { recursive: true })
  mkdirSync(path.join(copilot1, "session-state", SESSION_1, "files"), { recursive: true })
  mkdirSync(state1, { recursive: true })

  git(origin, ["init", "-q", "--bare", "-b", "main"])
  git(desk1, ["init", "-q", "-b", "main"])
  git(desk1, ["config", "user.name", "Synthetic Operator"])
  git(desk1, ["config", "user.email", "synthetic@example.invalid"])
  writeFileSync(path.join(desk1, "_meta", "tracks.md"), "# Tracks\n")
  writeFileSync(path.join(desk1, "AGENTS.md"), "# Synthetic Desk\n")
  git(desk1, ["add", "."])
  git(desk1, ["commit", "-qm", "Initialize synthetic desk"])
  git(desk1, ["remote", "add", "origin", origin])
  git(desk1, ["push", "-q", "-u", "origin", "main"])

  const env1 = { ...process.env, HOME: home1, USERPROFILE: home1, COPILOT_HOME: copilot1, XDG_STATE_HOME: state1 }
  return { root, origin, desk1, desk2, copilot1, env1 }
}

test("paused preference change: local pending stays distinct from published main, and a fresh session recovers latest direction, proposals and pause", async () => {
  const { origin, desk1, desk2, copilot1, env1 } = await setupSharedDesk()

  // Session 1 opens and focuses a design task, then execution is paused while durable notes remain allowed.
  const created = await task_create({
    deskRoot: desk1,
    env: env1,
    schedulePush() {},
    input: {
      track: "design",
      slug: "digest-format",
      title: "Digest delivery format",
      status: "processing",
      focus: true,
      body: "## Scope\nInitial direction: send daily HTML digest emails.\n\n**Next step:** Confirm format preference before building.\n",
    },
  })
  assert.equal(created.status, "created")
  assert.equal(git(desk1, ["rev-list", "--count", "origin/main..HEAD"]), "1", "task_create commit stays local until pushed")

  writeFileSync(
    path.join(copilot1, "session-state", SESSION_1, "events.jsonl"),
    JSON.stringify({
      type: "tool.execution_start",
      data: { toolCallId: "f1", toolName: "desk-task_focus", arguments: { track: "design", slug: "digest-format" } },
    }) + "\n",
  )
  writeFileSync(path.join(copilot1, "session-state", SESSION_1, "workspace.yaml"), `cwd: ${desk1}\n`)

  // During the paused discussion, a scratch SQL calculation stays silent, while a durable-decision SQL write gets surface guidance.
  const scratchOut = invokeHook(env1, {
    sessionId: SESSION_1,
    cwd: desk1,
    toolName: "sql",
    toolArgs: {
      description: "Count draft sections",
      query: "CREATE TABLE section_counts (section TEXT, words INT); INSERT INTO section_counts VALUES ('intro', 120);",
    },
  })
  assert.deepEqual(scratchOut, {})

  const decisionSqlOut = invokeHook(env1, {
    sessionId: SESSION_1,
    cwd: desk1,
    toolName: "sql",
    toolArgs: {
      description: "Track updated operator preference and pause state",
      query: "CREATE TABLE design_decisions (topic TEXT, value TEXT); INSERT INTO design_decisions VALUES ('approved_direction', 'weekly plain-text digest');",
    },
  })
  assert.equal(decisionSqlOut.permissionDecision, "allow")
  assert.match(decisionSqlOut.additionalContext, /task_update log or desk_save/u)
  assert.match(decisionSqlOut.additionalContext, /local pending/u)

  // Session 1 records the changed preference, latest approved direction, open proposals, and paused execution state on the shared desk.
  const updated = await task_update({
    deskRoot: desk1,
    env: env1,
    schedulePush() {},
    input: {
      track: "design",
      slug: "digest-format",
      status: "paused",
      pause_reason: { operator_words: { quote: "Pause execution while we discuss the format. Keep recording decisions.", timestamp: "2026-04-15T09:12:00Z" } },
      next_step: "Wait for operator go on Proposal A vs B before implementing.",
      body_append: [
        "## Approved direction",
        "Changed preference (supersedes daily HTML): weekly plain-text digest with inline action links.",
        "",
        "## Open proposals",
        "- Proposal A: bundle Monday summary with Friday carry-over.",
        "- Proposal B: add an opt-in urgent-only alert channel.",
        "",
        "## Pause state",
        "Execution paused while format options stay in discussion; durable notes are allowed.",
      ].join("\n"),
      log: "Preference changed while execution is paused (notes allowed): weekly plain-text digest supersedes daily HTML; Proposal A and Proposal B remain open.",
    },
  })
  assert.equal(updated.status, "updated")
  assert.equal(updated.desk_pushed, false, "card commit is local pending before push")
  assert.equal(updated.log.commit, "queued", "log entry reports queued commit before settlement")

  const saved = await desk_save({
    deskRoot: desk1,
    env: env1,
    schedulePush() {},
    input: {
      message: "Record paused design proposals",
      files: [{
        path: "design/digest-format/handoffs/decisions.md",
        content: [
          "# Digest format decisions",
          "",
          "- Latest approved direction: weekly plain-text digest with inline action links (replaces daily HTML).",
          "- Open proposals: Proposal A (Monday/Friday bundle), Proposal B (urgent-only channel).",
          "- Pause state: execution paused; durable notes allowed.",
        ].join("\n") + "\n",
      }],
    },
  })
  assert.equal(saved.status, "committed")
  assert.equal(saved.desk_pushed, false, "desk_save commit is local pending until pushed to origin/main")

  // Before pushing, a fresh isolated Session 2 cloning origin/main does NOT see the local-pending changes.
  git(path.dirname(desk2), ["clone", "-q", origin, desk2])
  const unpushedFocus = await taskFocus({ deskRoot: desk2, input: { track: "design", slug: "digest-format" } }).catch((err) => err)
  assert.ok(unpushedFocus instanceof Error, "fresh session cannot recover unpushed local-pending commits from origin/main")

  // Commit queued log and publish to origin/main (verified publication boundary).
  assert.equal(commitWaitingLogs(desk1), "committed")
  git(desk1, ["push", "-q", "origin", "main"])
  const publishedHead = git(desk1, ["rev-parse", "HEAD"])
  const remoteHead = git(origin, ["rev-parse", "refs/heads/main"])
  assert.equal(remoteHead, publishedHead, "origin/main matches verified published commit")

  // Fresh Session 2 pulls origin/main with NO prior conversation, NO host SQLite DB and NO local canvas.
  git(desk2, ["pull", "-q", "--ff-only", "origin", "main"])
  const recovered = await taskFocus({ deskRoot: desk2, input: { track: "design", slug: "digest-format" } })
  assert.equal(recovered.status, "focused")
  assert.equal(recovered.task_status, "paused")
  assert.match(recovered.log.latest, /weekly plain-text digest supersedes daily HTML/u)
  assert.match(recovered.log.latest, /Proposal A and Proposal B/u)

  const recoveredCard = readFileSync(path.join(desk2, "design", "digest-format", "task.md"), "utf8")
  assert.match(recoveredCard, /status: paused/u)
  assert.match(recoveredCard, /weekly plain-text digest with inline action links/u)
  assert.match(recoveredCard, /Proposal A:/u)
  assert.match(recoveredCard, /Proposal B:/u)
  assert.match(recoveredCard, /Execution paused/u)

  const recoveredHandoff = readFileSync(path.join(desk2, "design", "digest-format", "handoffs", "decisions.md"), "utf8")
  assert.match(recoveredHandoff, /Latest approved direction: weekly plain-text digest/u)
  assert.match(recoveredHandoff, /Pause state: execution paused/u)
})

test("explicit no-write leaves the shared desk unchanged and sensitive content never enters published Git commits", async () => {
  const { origin, desk1, copilot1, env1 } = await setupSharedDesk()
  const headBefore = git(desk1, ["rev-parse", "HEAD"])

  // Under explicit no-write, firing the hook on a local SQL or draft call never mutates the desk or origin.
  const noWriteSql = invokeHook(env1, {
    sessionId: SESSION_1,
    cwd: desk1,
    toolName: "sql",
    toolArgs: {
      description: "Analyze scope under no-write",
      query: "CREATE TABLE scope_decisions (topic TEXT, choice TEXT);",
    },
  })
  assert.equal(noWriteSql.permissionDecision, "allow")
  assert.match(noWriteSql.additionalContext, /Skip desk writes if the operator explicitly forbade writing/u)
  assert.equal(git(desk1, ["rev-parse", "HEAD"]), headBefore)
  assert.equal(git(desk1, ["status", "--porcelain"]), "")
  assert.equal(git(origin, ["rev-parse", "refs/heads/main"]), headBefore)

  // Sensitive payload: hook warns never to auto-publish sensitive values; when durable notes are allowed,
  // only a non-sensitive summary and external pointer are recorded and pushed.
  const fakeSecret = "sk-synthetic9999888877776666"
  const sensitiveDraft = invokeHook(env1, {
    sessionId: SESSION_1,
    cwd: desk1,
    toolName: "create",
    toolArgs: {
      path: path.join(copilot1, "session-state", SESSION_1, "files", "customer-notes.md"),
      file_text: `Customer data record and api_key=${fakeSecret}`,
    },
  })
  assert.equal(sensitiveDraft.permissionDecision, "allow")
  assert.match(sensitiveDraft.additionalContext, /Never auto-publish secrets, credentials, raw private transcripts or customer data/u)
  assert.doesNotMatch(sensitiveDraft.additionalContext, new RegExp(fakeSecret, "u"))

  await task_create({
    deskRoot: desk1,
    env: env1,
    schedulePush() {},
    input: {
      track: "design",
      slug: "vendor-review",
      title: "Vendor integration review",
      status: "paused",
      pause_reason: { operator_words: { quote: "Hold off until the vendor replies.", timestamp: "2026-04-15T09:12:00Z" } },
      body: "Non-sensitive summary: approved webhook retry cap of 3. Raw transcript and credentials remain in vault://synthetic-private/vendor-review.\n",
    },
  })
  git(desk1, ["push", "-q", "origin", "main"])

  const allPublished = git(origin, ["show", "main:design/vendor-review/task.md"])
  assert.match(allPublished, /vault:\/\/synthetic-private\/vendor-review/u)
  assert.doesNotMatch(allPublished, new RegExp(fakeSecret, "u"))
})
