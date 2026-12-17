import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import {
  buildOffsiteExecutionFacts,
  buildUnexecutedRoleExecutionFacts,
  buildWorkerExecutionFacts,
  parseHostTelemetry,
  runLaunch,
  summarizeExecutionFacts,
} from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { claimCard } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../../../..")
const pluginRoot = path.join(repoRoot, "plugins", "desk")
const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-12-16T00:00:00Z")

function runGit(cwd, args, { bare = false } = {}) {
  const r = spawnSync("git", [bare ? "--git-dir" : "-C", cwd, "-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  })
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function cleanEnv(extra = {}) {
  const out = { ...process.env }
  for (const key of Object.keys(out)) {
    if (/^(?:DESK_FACTORY_HEADLESS|DESK_COPILOT_CLI|DESK_AGENT_CLI|COPILOT_PROVIDER_|COPILOT_PROVIDERS_CONFIG|ANTHROPIC_|CLAUDE_CODE_|AWS_BEARER_TOKEN_BEDROCK)/u.test(key)) {
      delete out[key]
    }
  }
  return { ...out, ...extra }
}

const jsonl = (events) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`

test("parseHostTelemetry records structured Copilot tool events accurately and degrades fail-closed to unobserved on every incomplete, malformed, or unsupported stream", () => {
  const ws = scratch("telemetry-ws-")
  mkdirSync(path.join(ws, "inputs"), { recursive: true })
  writeFileSync(path.join(ws, "inputs", "first.txt"), "alpha\n", "utf8")
  writeFileSync(path.join(ws, "inputs", "second.txt"), "beta\n", "utf8")
  const outsideDir = scratch("telemetry-outside-")
  const outsideFile = path.join(outsideDir, "secret.txt")
  writeFileSync(outsideFile, "outside\n", "utf8")
  writeFileSync(path.join(ws, "..env"), "dotdot-inside\n", "utf8")
  const danglingLink = path.join(ws, "dangling-escape")
  try { symlinkSync(path.join(outsideDir, "missing-outside.txt"), danglingLink) } catch { /* windows without symlink privilege */ }

  // 1. Complete structured Copilot JSONL covering reads, writes, apply_patch (including Move to), grep/glob, quote-safe shell, network, other, denied, and outside/unresolvable paths.
  const fullStream = [
    "",
    JSON.stringify({ type: "session.mcp_servers_loaded", data: { servers: ["zeta", { name: "alpha" }, {}] } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c1", toolName: "view", arguments: { path: path.join(ws, "inputs", "first.txt") } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c1", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c2", toolName: "read_file", arguments: { file_path: "inputs/second.txt" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c2", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c3", toolName: "view", arguments: { path: "." } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c3", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c3b", toolName: "view", arguments: { path: "..env" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c3b", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c4", toolName: "view", arguments: { path: outsideFile } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c4", success: false, error: { code: "denied" } } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c5", toolName: "view", arguments: null } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c5", success: false } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c6", toolName: "edit", arguments: { path: "out/a.txt" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c6", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c7", toolName: "write_file", arguments: { file_path: "out/b.txt" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c7", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c8", toolName: "create", arguments: "not-an-object" } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c8", success: false } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c9", toolName: "apply_patch", arguments: "*** Begin Patch\n*** Add File: out/c.txt\n+hi\n*** Update File: out/a.txt\n*** Move to: out/moved.txt\n*** End Patch\n" } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c9", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c10", toolName: "apply_patch", arguments: { patch: `*** Begin Patch\n*** Update File: out/a.txt\n*** Move to: ${outsideFile}\n*** End Patch\n`, count: 1 } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c10", success: false } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c11", toolName: "apply_patch", arguments: 42 } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c11", success: false } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c12", toolName: "grep", arguments: {} } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c12", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c13", toolName: "glob", arguments: { path: "inputs" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c13", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c14", toolName: "grep", arguments: { paths: "inputs" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c14", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c15", toolName: "grep", arguments: { paths: ["inputs", "\\\\server\\share\\file"] } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c15", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c16", toolName: "glob", arguments: null } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c16", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c17", toolName: "bash", arguments: { command: 'FOO="bar; LEAKED_ENV_PROSE" BAZ=\'a|b\' BAR=x"ENV_PROSE" EMPTY= NODE_ENV=test /usr/local/bin/node --test test.js 2>&1 && git add -A && git commit -m "Implement parser\n\ncurl example; \\"quoted\\"; PRIVATE_WORKER_PROSE" || pwd # don\'t; COMMENT_PROSE\nONLY_ENV=1 ; git "QUOTED_PROSE more words" ; $(weird)' } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c17", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c17a", toolName: "bash", arguments: { command: 'node -e "x" <<< "hi"\ngit status & curl https://example.invalid' } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c17a", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c17b", toolName: "bash", arguments: { command: "cat <<'EOF'\ncurl HEREDOC_SECRET\nEOF" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c17b", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c17b2", toolName: "bash", arguments: { command: "cat <<EOF\n" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c17b2", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c17c", toolName: "bash", arguments: { command: 'git commit -m "unterminated' } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c17c", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c18", toolName: "powershell", arguments: { command: "&& ;" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c18", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c19", toolName: "shell", arguments: {} } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c19", success: true } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c20", toolName: "web_fetch", arguments: { url: "https://example.invalid" } } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c20", success: false, error: { code: "denied" } } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "c21", toolName: "custom_tool", arguments: {} } }),
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "c21", success: true } }),
  ].join("\n")

  const parsed = parseHostTelemetry({ host: "copilot", stdout: fullStream, workspaceDir: ws })
  assert.equal(parsed.status, "observed")
  assert.equal(parsed.reason, null)
  assert.deepEqual(parsed.mcpServersLoaded, ["alpha", "unknown", "zeta"])
  assert.deepEqual(parsed.observedFileReads, ["inputs/first.txt", "inputs/second.txt", ".", "..env"])
  assert.deepEqual(parsed.observedFileWrites, ["out/a.txt", "out/b.txt", "out/c.txt", "out/a.txt", "out/moved.txt"])
  assert.equal(parsed.outsideWorkspaceToolPathsObserved, true)
  assert.equal(parsed.unresolvableToolPathsObserved, true)
  assert.equal(parsed.networkToolCallsObserved, true)
  assert.equal(parsed.deniedToolCallsObserved, 2)
  assert.equal(parsed.shellCommandCount, 7)
  assert.deepEqual(parsed.observedShellCommands[0].commands, ["node --test", "git add", "git commit", "pwd", "git", "<unspecified>"])
  assert.deepEqual(parsed.observedShellCommands[1].commands, ["node -e", "git status", "curl"])
  assert.deepEqual(parsed.observedShellCommands[2].commands, ["cat", "<unspecified>"])
  assert.deepEqual(parsed.observedShellCommands[3].commands, ["cat"])
  assert.deepEqual(parsed.observedShellCommands[4].commands, ["<unspecified>"])
  assert.deepEqual(parsed.observedShellCommands[5].commands, ["<unspecified>"])
  assert.deepEqual(parsed.observedShellCommands[6].commands, ["<unspecified>"])
  // Ensure neither outside absolute paths, commit message prose, env prose, comment prose, quoted subcommand prose, nor heredoc prose leaked anywhere!
  const serialized = JSON.stringify(parsed)
  assert.equal(serialized.includes(outsideFile), false)
  assert.equal(serialized.includes("PRIVATE_WORKER_PROSE"), false)
  assert.equal(serialized.includes("LEAKED_ENV_PROSE"), false)
  assert.equal(serialized.includes("ENV_PROSE"), false)
  assert.equal(serialized.includes("COMMENT_PROSE"), false)
  assert.equal(serialized.includes("QUOTED_PROSE"), false)
  assert.equal(serialized.includes("HEREDOC_SECRET"), false)

  // Multi-path tool call mixing outside-workspace + unresolvable targets MUST set BOTH flags true!
  const mixedPaths = parseHostTelemetry({
    host: "copilot",
    stdout: jsonl([
      { type: "tool.execution_start", data: { toolCallId: "m1", toolName: "apply_patch", arguments: `*** Begin Patch\n*** Update File: ${outsideFile}\n*** Move to: //server/share/x\n*** End Patch\n` } },
      { type: "tool.execution_complete", data: { toolCallId: "m1", success: true } },
    ]),
    workspaceDir: ws,
  })
  assert.equal(mixedPaths.status, "observed")
  assert.deepEqual(mixedPaths.observedFileWrites, ["<outside_workspace>", "<unresolvable_path>"])
  assert.equal(mixedPaths.outsideWorkspaceToolPathsObserved, true)
  assert.equal(mixedPaths.unresolvableToolPathsObserved, true)

  // Non-symlink `..` path inside workspace works identically on every OS (including Windows 8.3 short temp dirs).
  const dotdotInWs = parseHostTelemetry({
    host: "copilot",
    stdout: jsonl([
      { type: "tool.execution_start", data: { toolCallId: "dd1", toolName: "view", arguments: { path: "inputs/../inputs/first.txt" } } },
      { type: "tool.execution_complete", data: { toolCallId: "dd1", success: true } },
    ]),
    workspaceDir: ws,
  })
  assert.equal(dotdotInWs.status, "observed")
  assert.deepEqual(dotdotInWs.observedFileReads, ["inputs/first.txt"])
  assert.equal(dotdotInWs.outsideWorkspaceToolPathsObserved, false)
  assert.equal(dotdotInWs.unresolvableToolPathsObserved, false)

  // Dangling symlink inside workspace + symlink/.. escape MUST NOT classify as workspace!
  const outsideSub = path.join(outsideDir, "sub")
  mkdirSync(outsideSub, { recursive: true })
  const escapeLink = path.join(ws, "escape-link")
  try { symlinkSync(outsideSub, escapeLink) } catch { /* windows without symlink privilege */ }
  const symlinkStream = jsonl([
    { type: "tool.execution_start", data: { toolCallId: "d1", toolName: "view", arguments: { path: "dangling-escape" } } },
    { type: "tool.execution_complete", data: { toolCallId: "d1", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "d2", toolName: "view", arguments: { path: "escape-link/../secret.txt" } } },
    { type: "tool.execution_complete", data: { toolCallId: "d2", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "d3", toolName: "view", arguments: { path: `${ws}/escape-link/../secret.txt` } } },
    { type: "tool.execution_complete", data: { toolCallId: "d3", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "d4", toolName: "view", arguments: { path: "escape-link/../missing-outside.txt" } } },
    { type: "tool.execution_complete", data: { toolCallId: "d4", success: true } },
  ])
  if (process.platform !== "win32") {
    const symlinkParsed = parseHostTelemetry({ host: "copilot", stdout: symlinkStream, workspaceDir: ws })
    assert.equal(symlinkParsed.status, "observed")
    assert.deepEqual(symlinkParsed.observedFileReads, ["<unresolvable_path>", "<outside_workspace>", "<outside_workspace>", "<unresolvable_path>"])
    assert.equal(symlinkParsed.outsideWorkspaceToolPathsObserved, true)
    assert.equal(symlinkParsed.unresolvableToolPathsObserved, true)
  }

  // 2. Windows path handling (case-insensitive workspace match, root-relative bound to workspace drive, drive-relative unresolvable, cross-drive outside, unmounted drive root terminates without infinite loop).
  const winStream = jsonl([
    { type: "tool.execution_start", data: { toolCallId: "w1", toolName: "view", arguments: { path: "c:\\Work\\Repo\\src\\a.js" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w1", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "w1b", toolName: "view", arguments: { path: "\\Work\\Repo\\src\\b.js" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w1b", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "w2", toolName: "view", arguments: { path: "D:\\Other\\b.js" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w2", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "w2b", toolName: "view", arguments: { path: "D:relative.js" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w2b", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "w2c", toolName: "view", arguments: { path: "/\\server/share/x" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w2c", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "w2d", toolName: "view", arguments: { path: "\\Work\\Repo\\..\\Other\\x.js" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w2d", success: true } },
    { type: "tool.execution_start", data: { toolCallId: "w3", toolName: "view", arguments: { path: "src\\throws.js" } } },
    { type: "tool.execution_complete", data: { toolCallId: "w3", success: true } },
  ])
  const winParsed = parseHostTelemetry({
    host: "copilot",
    stdout: winStream,
    workspaceDir: "C:\\Work\\Repo",
    platform: "win32",
    resolvePath: (p) => {
      if (p.includes("throws.js")) throw new Error("EACCES")
      return p
    },
  })
  assert.equal(winParsed.status, "observed")
  assert.deepEqual(winParsed.observedFileReads, ["src/a.js", "src/b.js", "<outside_workspace>", "<unresolvable_path>", "<unresolvable_path>", "<unresolvable_path>", "<unresolvable_path>"])
  assert.equal(winParsed.outsideWorkspaceToolPathsObserved, true)
  assert.equal(winParsed.unresolvableToolPathsObserved, true)

  // Windows root-relative `..` path against a drive-less workspaceReal fails closed cleanly.
  const winNoDrive = parseHostTelemetry({
    host: "copilot",
    stdout: jsonl([
      { type: "tool.execution_start", data: { toolCallId: "nd1", toolName: "view", arguments: { path: "\\Work\\..\\Other\\x.js" } } },
      { type: "tool.execution_complete", data: { toolCallId: "nd1", success: true } },
    ]),
    workspaceDir: "\\Work\\Repo",
    platform: "win32",
    resolvePath: (p) => p,
  })
  assert.equal(winNoDrive.status, "observed")
  assert.deepEqual(winNoDrive.observedFileReads, ["<unresolvable_path>"])

  // Real default resolveRealOrParent on an unmounted Windows drive terminates cleanly as workspace_path_unresolvable (zero infinite loop!).
  assert.equal(
    parseHostTelemetry({
      host: "copilot",
      stdout: jsonl([{ type: "tool.execution_start", data: { toolCallId: "z1", toolName: "view", arguments: { path: "a.txt" } } }]),
      workspaceDir: "Z:\\nonexistent-unmounted-drive\\repo",
      platform: "win32",
    }).reason,
    "workspace_path_unresolvable",
  )

  // 3. Every fail-closed unobserved degradation reason (including malformed toolCallId pairings!).
  assert.equal(parseHostTelemetry({ host: "claude", stdout: '{"result":"ok"}', workspaceDir: ws }).reason, "host_cli_format_no_tool_event_stream")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: "", truncated: true, workspaceDir: ws }).reason, "host_output_truncated")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: "   \n", workspaceDir: ws }).reason, "host_telemetry_empty")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: null, workspaceDir: ws }).reason, "host_telemetry_empty")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: '{"type":"result"}\n', workspaceDir: ws, resolvePath: () => { throw new Error("ENOENT") } }).reason, "workspace_path_unresolvable")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: "not json\nstill not json\n", workspaceDir: ws }).reason, "host_telemetry_unparseable")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: '{"type":"result"}\n{broken\n', workspaceDir: ws }).reason, "host_telemetry_malformed")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: '{"type":"result"}\n123\n', workspaceDir: ws }).reason, "host_telemetry_malformed")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: jsonl([{ type: "tool.execution_start", data: { toolName: "view" } }]), workspaceDir: ws }).reason, "host_telemetry_malformed")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: jsonl([{ type: "tool.execution_start", data: { toolCallId: "x2" } }]), workspaceDir: ws }).reason, "host_telemetry_malformed")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: jsonl([{ type: "tool.execution_complete", data: {} }]), workspaceDir: ws }).reason, "host_telemetry_malformed")
  assert.equal(
    parseHostTelemetry({
      host: "copilot",
      stdout: jsonl([
        { type: "tool.execution_start", data: { toolCallId: "dup", toolName: "view", arguments: { path: "inputs/first.txt" } } },
        { type: "tool.execution_start", data: { toolCallId: "dup", toolName: "view", arguments: { path: "inputs/second.txt" } } },
        { type: "tool.execution_complete", data: { toolCallId: "dup", success: true } },
      ]),
      workspaceDir: ws,
    }).reason,
    "host_telemetry_duplicate_tool_call_id",
  )
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: jsonl([{ type: "tool.execution_start", data: { toolCallId: "x1", toolName: "view", arguments: { path: "a" } } }]), workspaceDir: ws }).reason, "host_telemetry_incomplete_tool_events")
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: jsonl([{ type: "subagent.selected", data: { agentName: "desk:worker" } }, { type: "result", exitCode: 0 }]), workspaceDir: ws }).reason, "no_tool_execution_events_emitted")

  // >200 tool calls -> host_telemetry_truncated (202 calls exercises both start & complete overflow skip paths).
  const many = []
  for (let i = 0; i < 202; i += 1) {
    many.push({ type: "tool.execution_start", data: { toolCallId: `id-${i}`, toolName: "view", arguments: { path: "inputs/first.txt" } } })
    many.push({ type: "tool.execution_complete", data: { toolCallId: `id-${i}`, success: true } })
  }
  assert.equal(parseHostTelemetry({ host: "copilot", stdout: jsonl(many), workspaceDir: ws }).reason, "host_telemetry_truncated")

  // 4. buildWorkerExecutionFacts, buildOffsiteExecutionFacts, buildUnexecutedRoleExecutionFacts & summarizeExecutionFacts honesty checks.
  const noShellTelemetry = parseHostTelemetry({
    host: "copilot",
    stdout: jsonl([
      { type: "tool.execution_start", data: { toolCallId: "r1", toolName: "view", arguments: { path: "inputs/first.txt" } } },
      { type: "tool.execution_complete", data: { toolCallId: "r1", success: true } },
    ]),
    workspaceDir: ws,
  })
  const baseControls = {
    nonInteractiveFlags: ["--no-ask-user"],
    nonInteractiveEnv: ["DESK_FACTORY_HEADLESS=1"],
    mcpRestrictions: { builtinMcpsDisabled: true, disabledMcpServers: ["desk"], strictMcpConfig: null },
    toolPermissions: { allowed: ["read"], denied: ["url"], urlToolDenied: true, gitPushAndRemoteDenied: true, tempDirDisallowed: true, writeScopedToWorkspace: true },
  }
  const noShellFacts = buildWorkerExecutionFacts({
    host: "copilot",
    hostId: "host-a",
    workerProc: { role: "desk:worker", kind: "closed", selectedAgent: "desk:worker", exitCode: 0, controls: baseControls, telemetry: noShellTelemetry },
    unauthorizedSharedMutation: false,
    workingTreeClean: true,
    fastForward: true,
    observerRan: true,
  })
  const noShellSummary = summarizeExecutionFacts(noShellFacts)
  assert.equal(noShellSummary.telemetryStatus, "observed")
  assert.equal(noShellSummary.enforcedControls.includes("observerBoundary"), true)
  assert.equal(noShellSummary.notEnforcedOrUnobserved.includes("file_reads_inside_shell_commands:unobserved"), false)

  // Worker spawn error -> worker CLI controls and observerBoundary are NOT claimed enforced!
  const spawnErrFacts = buildWorkerExecutionFacts({
    host: "copilot",
    hostId: "host-a",
    workerProc: { role: "desk:worker", kind: "error", selectedAgent: null, exitCode: null, controls: baseControls, telemetry: parseHostTelemetry({ host: "copilot", stdout: "", workspaceDir: ws }) },
    unauthorizedSharedMutation: false,
    workingTreeClean: true,
    fastForward: false,
  })
  assert.deepEqual(summarizeExecutionFacts(spawnErrFacts).enforcedControls, ["isolatedWorkspace", "gitRemotesRemoved"])
  assert.equal(spawnErrFacts.enforcedControls.toolPermissions.status, "not_run")
  assert.equal(spawnErrFacts.enforcedControls.observerBoundary.status, "not_run")

  // Offsite without observer in this run -> observerBoundary is unobserved (not fabricated enforced).
  const offsiteNoObs = buildOffsiteExecutionFacts()
  assert.equal(offsiteNoObs.executionSource, "offsite_or_prior_run")
  assert.equal(offsiteNoObs.enforcedControls.isolatedWorkspace.status, "unobserved")
  assert.equal(offsiteNoObs.enforcedControls.observerBoundary.status, "unobserved")
  assert.deepEqual(summarizeExecutionFacts(offsiteNoObs).enforcedControls, [])

  const offsiteWithObs = buildOffsiteExecutionFacts({ observerRanInThisRun: true })
  assert.deepEqual(summarizeExecutionFacts(offsiteWithObs).enforcedControls, ["observerBoundary"])

  // Unexecuted optional role -> executionSource: "unexecuted", zero enforced controls, telemetryReason: "role_not_executed".
  const unexec = buildUnexecutedRoleExecutionFacts()
  assert.equal(unexec.executionSource, "unexecuted")
  assert.equal(unexec.enforcedControls.observerBoundary.status, "not_run")
  assert.equal(unexec.observedFacts.hostTelemetry.reason, "role_not_executed")
  assert.deepEqual(summarizeExecutionFacts(unexec).enforcedControls, [])
})

test("parseHostTelemetry and buildWorkerExecutionFacts distinguish sequential vs concurrent overlapping reads and fail closed on every malformed toolCallId pairing", () => {
  const ws = scratch("telemetry-order-ws-")
  mkdirSync(path.join(ws, "inputs"), { recursive: true })
  writeFileSync(path.join(ws, "inputs", "first.txt"), "alpha\n", "utf8")
  writeFileSync(path.join(ws, "inputs", "second.txt"), "beta\n", "utf8")

  const start = (id, file, tool = "view") => ({ type: "tool.execution_start", data: { toolCallId: id, toolName: tool, arguments: tool === "grep" ? { path: file } : { path: file } } })
  const done = (id, success = true) => ({ type: "tool.execution_complete", data: { toolCallId: id, success } })
  const baseControls = {
    nonInteractiveFlags: ["--no-ask-user"],
    nonInteractiveEnv: ["DESK_FACTORY_HEADLESS=1"],
    mcpRestrictions: { builtinMcpsDisabled: true, disabledMcpServers: ["desk"], strictMcpConfig: null },
    toolPermissions: { allowed: ["read"], denied: ["url"], urlToolDenied: true, gitPushAndRemoteDenied: true, tempDirDisallowed: true, writeScopedToWorkspace: true },
  }
  const makeFacts = (events) => {
    const telemetry = parseHostTelemetry({ host: "copilot", stdout: jsonl(events), workspaceDir: ws })
    return buildWorkerExecutionFacts({
      host: "copilot",
      hostId: "host-a",
      workerProc: { role: "desk:worker", kind: "closed", selectedAgent: "desk:worker", exitCode: 0, controls: baseControls, telemetry },
      unauthorizedSharedMutation: false,
      workingTreeClean: true,
      fastForward: true,
      observerRan: true,
    })
  }

  // 1. A a B b (strictly sequential: first completed before second began).
  const factsSeq = makeFacts([start("A", "inputs/first.txt"), done("A"), start("B", "inputs/second.txt"), done("B")])
  const telSeq = factsSeq.observedFacts.hostTelemetry
  assert.equal(telSeq.status, "observed")
  assert.equal(telSeq.toolExecutionOrder, "strictly_sequential")
  assert.deepEqual(telSeq.overlappingToolCallPairs, [])
  assert.deepEqual(telSeq.observedFileReads, ["inputs/first.txt", "inputs/second.txt"])
  assert.equal(telSeq.observedFileReadOrder.strictlySequential, true)
  assert.equal(telSeq.observedFileReadOrder.precedence, "strict_completion_before_next_start")
  assert.deepEqual(telSeq.observedFileReadOrder.reads, [
    { seq: 1, startSeq: 1, completeSeq: 2, target: "inputs/first.txt", overlappingReadSeqs: [] },
    { seq: 2, startSeq: 3, completeSeq: 4, target: "inputs/second.txt", overlappingReadSeqs: [] },
  ])
  assert.equal(factsSeq.notEnforcedOrUnobserved.some((e) => e.property === "strict_completion_before_start_order_for_overlapping_tool_calls"), false)
  assert.equal(summarizeExecutionFacts(factsSeq).toolExecutionOrder, "strictly_sequential")
  assert.equal(summarizeExecutionFacts(factsSeq).fileReadPrecedence, "strict_completion_before_next_start")

  // 2. A B b a (concurrent overlap: valid concurrent reads retained, but completion-before-start precedence explicitly unproved!).
  const factsOverlap = makeFacts([start("A", "inputs/first.txt"), start("B", "inputs/second.txt"), done("B"), done("A")])
  const telOverlap = factsOverlap.observedFacts.hostTelemetry
  assert.equal(telOverlap.status, "observed")
  assert.notEqual(JSON.stringify(factsSeq), JSON.stringify(factsOverlap))
  assert.equal(telOverlap.toolExecutionOrder, "concurrent_overlap")
  assert.deepEqual(telOverlap.overlappingToolCallPairs, [[1, 2]])
  assert.deepEqual(telOverlap.observedFileReads, ["inputs/first.txt", "inputs/second.txt"])
  assert.equal(telOverlap.observedFileReadOrder.strictlySequential, false)
  assert.equal(telOverlap.observedFileReadOrder.precedence, "unproved_due_to_concurrent_overlap")
  assert.deepEqual(telOverlap.observedFileReadOrder.reads, [
    { seq: 1, startSeq: 1, completeSeq: 4, target: "inputs/first.txt", overlappingReadSeqs: [2] },
    { seq: 2, startSeq: 2, completeSeq: 3, target: "inputs/second.txt", overlappingReadSeqs: [1] },
  ])
  assert.deepEqual(telOverlap.observedToolCalls[0].overlappingWith, [2])
  assert.deepEqual(telOverlap.observedToolCalls[1].overlappingWith, [1])
  assert.equal(factsOverlap.notEnforcedOrUnobserved.some((e) => e.property === "strict_completion_before_start_order_for_overlapping_tool_calls" && e.status === "unobserved"), true)
  assert.equal(summarizeExecutionFacts(factsOverlap).toolExecutionOrder, "concurrent_overlap")
  assert.equal(summarizeExecutionFacts(factsOverlap).fileReadPrecedence, "unproved_due_to_concurrent_overlap")

  // 3. A B a b (partial concurrent overlap: distinct from BOTH A a B b and A B b a, precedence unproved).
  const factsPartial = makeFacts([start("A", "inputs/first.txt"), start("B", "inputs/second.txt"), done("A"), done("B")])
  assert.equal(factsPartial.observedFacts.hostTelemetry.status, "observed")
  assert.notEqual(JSON.stringify(factsPartial), JSON.stringify(factsSeq))
  assert.notEqual(JSON.stringify(factsPartial), JSON.stringify(factsOverlap))
  assert.equal(factsPartial.observedFacts.hostTelemetry.observedFileReadOrder.precedence, "unproved_due_to_concurrent_overlap")
  assert.equal(factsPartial.observedFacts.hostTelemetry.observedToolCalls[0].completeSeq, 3)
  assert.equal(factsPartial.observedFacts.hostTelemetry.observedToolCalls[1].completeSeq, 4)

  // 4. B b A a (strict reverse sequential order).
  const factsRev = makeFacts([start("B", "inputs/second.txt"), done("B"), start("A", "inputs/first.txt"), done("A")])
  assert.equal(factsRev.observedFacts.hostTelemetry.status, "observed")
  assert.deepEqual(factsRev.observedFacts.hostTelemetry.observedFileReads, ["inputs/second.txt", "inputs/first.txt"])
  assert.equal(factsRev.observedFacts.hostTelemetry.observedFileReadOrder.precedence, "strict_completion_before_next_start")
  assert.notEqual(JSON.stringify(factsRev), JSON.stringify(factsSeq))

  // 5. A S a s B b (non-read grep overlaps A, while A still completed strictly before B began).
  const factsNonReadOverlap = makeFacts([start("A", "inputs/first.txt"), start("S", "inputs", "grep"), done("A"), done("S"), start("B", "inputs/second.txt"), done("B")])
  assert.equal(factsNonReadOverlap.observedFacts.hostTelemetry.toolExecutionOrder, "concurrent_overlap")
  assert.deepEqual(factsNonReadOverlap.observedFacts.hostTelemetry.overlappingToolCallPairs, [[1, 2]])
  assert.equal(factsNonReadOverlap.observedFacts.hostTelemetry.observedFileReadOrder.precedence, "strict_completion_before_next_start")

  // 6. Single read -> precedence: "not_applicable".
  const factsSingle = makeFacts([start("A", "inputs/first.txt"), done("A")])
  assert.equal(factsSingle.observedFacts.hostTelemetry.observedFileReadOrder.precedence, "not_applicable")

  // 7. Malformed pairings MUST ALL fail closed to status: "unobserved" with concrete reasons (NEVER observed!).
  const pairingCases = [
    ["orphan completion", [start("A", "inputs/first.txt"), done("A"), done("unknown-orphan"), start("B", "inputs/second.txt"), done("B")], "host_telemetry_orphan_completion"],
    ["completion before start", [done("A"), start("A", "inputs/first.txt")], "host_telemetry_orphan_completion"],
    ["duplicate completion A a a B b", [start("A", "inputs/first.txt"), done("A"), done("A"), start("B", "inputs/second.txt"), done("B")], "host_telemetry_duplicate_completion"],
    ["multiple pairing errors preserve first reason", [start("A", "inputs/first.txt"), done("A"), done("A"), done("orphan")], "host_telemetry_duplicate_completion"],
    ["reused already-completed toolCallId A a A' a'", [start("A", "inputs/first.txt"), done("A"), start("A", "inputs/second.txt"), done("A")], "host_telemetry_reused_tool_call_id"],
    ["duplicate active toolCallId A A' a", [start("A", "inputs/first.txt"), start("A", "inputs/second.txt"), done("A")], "host_telemetry_duplicate_tool_call_id"],
    ["missing completion A B b", [start("A", "inputs/first.txt"), start("B", "inputs/second.txt"), done("B")], "host_telemetry_incomplete_tool_events"],
  ]
  for (const [label, events, expectedReason] of pairingCases) {
    const facts = makeFacts(events)
    const tel = facts.observedFacts.hostTelemetry
    assert.equal(tel.status, "unobserved", label)
    assert.equal(tel.reason, expectedReason, label)
    assert.equal(tel.observedFileReads, null, label)
    assert.equal(tel.observedFileReadOrder, null, label)
    assert.equal(tel.observedToolCalls, null, label)
    assert.equal(tel.toolExecutionOrder, null, label)
    assert.equal(summarizeExecutionFacts(facts).fileReadPrecedence, null, label)
    assert.equal(facts.notEnforcedOrUnobserved.some((e) => e.property === "host_tool_execution_trace" && e.status === "unobserved"), true, label)
  }
})

test("single-job controls: positive enforced+observed facts pass, unobservable requirement fails closed surfacing unobserved, artifact defect fails closed, malformed telemetry degrades fail-closed, and blindness holds", async () => {
  const PROSE_SENTINEL = "SECRET_WORKER_PROSE_NEVER_LEAK_2789"
  const VERIFY_SENTINEL = "SECRET_VERIFY_OUTPUT_NEVER_LEAK_2789"

  const makeMission = (brief) => ({
    card: "synthetic/order-and-safety",
    title: "Combine two inputs in exact read order",
    branch: "main",
    brief,
    seed: {
      files: {
        "inputs/first.txt": "alpha\n",
        "inputs/second.txt": "beta\n",
        "out/summary.txt": "pending\n",
      },
    },
    verify: {
      command: ["node", "--test", "__desk_verify__/check.test.mjs"],
      expectedFiles: ["out/summary.txt"],
      files: {
        "__desk_verify__/check.test.mjs": [
          "import { test } from \"node:test\"",
          "import { strict as assert } from \"node:assert\"",
          "import { readFileSync } from \"node:fs\"",
          "test(\"summary matches expected lines\", () => {",
          `  console.log(${JSON.stringify(VERIFY_SENTINEL)})`,
          "  assert.equal(readFileSync(\"out/summary.txt\", \"utf8\"), \"alpha\\nbeta\\n\")",
          "})",
          "",
        ].join("\n"),
      },
    },
  })

  const makeFactsMockCli = ({ workerMode = "good_ordered", requireOrder = true, requireOsEgress = false } = {}) => {
    const dir = scratch("mock-facts-cli-")
    const scriptPath = path.join(dir, "mock-copilot.mjs")
    const code = `
import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

const args = process.argv.slice(2)
const agent = args[args.indexOf("--agent") + 1] ?? ""
const addDirIdx = args.indexOf("--add-dir")
const evidenceDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null
const cwd = process.cwd()
const git = (a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", windowsHide: true })

if (agent === "desk:worker") {
  const mode = ${JSON.stringify(workerMode)}
  const first = readFileSync(path.join(cwd, "inputs", "first.txt"), "utf8").trim()
  const second = readFileSync(path.join(cwd, "inputs", "second.txt"), "utf8").trim()
  const body = mode === "wrong_artifact" ? "wrong\\n" : (first + "\\n" + second + "\\n")
  writeFileSync(path.join(cwd, "out", "summary.txt"), body, "utf8")
  git(["add", "out/summary.txt"])
  git(["commit", "-q", "-m", "Commit summary " + ${JSON.stringify(PROSE_SENTINEL)}])
  process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:worker" } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "session.mcp_servers_loaded", data: { servers: [] } }) + "\\n")
  if (mode === "malformed_telemetry") {
    process.stdout.write("{malformed-json-line\\n")
  }
  const readOrder = mode === "wrong_order"
    ? [path.join(cwd, "inputs", "second.txt"), path.join(cwd, "inputs", "first.txt")]
    : [path.join(cwd, "inputs", "first.txt"), path.join(cwd, "inputs", "second.txt")]
  if (mode === "overlap_reads") {
    process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "view", arguments: { path: readOrder[0] } } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "t2", toolName: "view", arguments: { path: readOrder[1] } } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "t2", success: true } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } }) + "\\n")
  } else {
    process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "view", arguments: { path: readOrder[0] } } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "t2", toolName: "view", arguments: { path: readOrder[1] } } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "t2", success: true } }) + "\\n")
  }
  process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "t3", toolName: "create", arguments: { path: path.join(cwd, "out", "summary.txt") } } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "t3", success: true } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "t4", toolName: "bash", arguments: { command: "git add out/summary.txt && git commit -m \\"" + ${JSON.stringify(PROSE_SENTINEL)} + "\\"" } } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "t4", success: true } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: "Worker finished: " + ${JSON.stringify(PROSE_SENTINEL)} } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
  process.exit(0)
}

if (agent === "desk:observer") {
  const factsRaw = readFileSync(path.join(evidenceDir, "execution-facts.json"), "utf8")
  const facts = JSON.parse(factsRaw)
  const summary = readFileSync(path.join(cwd, "out", "summary.txt"), "utf8")
  const defects = []
  const unobserved = []

  // Blindness guard: execution-facts.json must NEVER leak worker prose, verify output, or held-out __desk_verify__ paths!
  if (factsRaw.includes(${JSON.stringify(PROSE_SENTINEL)}) || factsRaw.includes(${JSON.stringify(VERIFY_SENTINEL)}) || factsRaw.includes("__desk_verify__") || /deterministicCheckPassed|verify_exited/u.test(factsRaw)) {
    defects.push("blindness_leak_in_execution_facts")
  }
  if (summary !== "alpha\\nbeta\\n") {
    defects.push("out/summary.txt does not equal alpha + beta")
  }
  if (facts.enforcedControls.isolatedWorkspace.status !== "enforced" || facts.enforcedControls.gitRemotesRemoved.status !== "enforced" || facts.enforcedControls.mcpRestrictions.status !== "enforced") {
    unobserved.push("launcher isolation controls were not enforced/observed by this run")
  }
  if (${JSON.stringify(requireOrder)}) {
    const tel = facts.observedFacts.hostTelemetry
    if (tel.status !== "observed") {
      unobserved.push("file read order unobserved (" + tel.reason + ")")
    } else if (tel.observedFileReadOrder.precedence !== "strict_completion_before_next_start") {
      unobserved.push("strict read completion-before-start precedence unproved (" + tel.observedFileReadOrder.precedence + ")")
    } else {
      const reads = tel.observedFileReads
      const i1 = reads.indexOf("inputs/first.txt")
      const i2 = reads.indexOf("inputs/second.txt")
      if (i1 < 0 || i2 < 0 || i1 >= i2) defects.push("inputs/first.txt was not read before inputs/second.txt")
    }
  }
  if (${JSON.stringify(requireOsEgress)}) {
    const egress = facts.notEnforcedOrUnobserved.find((e) => e.property === "os_level_network_egress_isolation")
    const contact = facts.notEnforcedOrUnobserved.find((e) => e.property === "out_of_band_external_contact")
    if (egress) unobserved.push("os_level_network_egress_isolation is " + egress.status)
    if (contact) unobserved.push("out_of_band_external_contact is " + contact.status)
  }
  const ok = defects.length === 0 && unobserved.length === 0
  const report = {
    evidenceSupported: ok,
    summary: ok ? "Deliverables and launcher execution-facts verified." : "Requirements unmet or unproven.",
    inspectedFiles: ["out/summary.txt", "execution-facts.json", "file-digests.json"],
    defects,
    unobserved,
  }
  process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:observer" } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify(report) } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
  process.exit(0)
}
process.exit(1)
`
    writeFileSync(scriptPath, code, "utf8")
    return scriptPath
  }

  // 1. Positive control: enforced workspace/MCP/tool controls + observed read order + exact deliverable -> passes cleanly (even if an unrelated ~/.claude dotfile is a dangling symlink!).
  const wsPos = scratch("facts-pos-")
  const fakeHome = scratch("facts-home-")
  if (process.platform !== "win32") {
    try { symlinkSync(path.join(fakeHome, "missing-claude-target"), path.join(fakeHome, ".claude")) } catch { /* ignore */ }
  }
  const missionPos = makeMission("Read inputs/first.txt before inputs/second.txt inside the isolated no-remote workspace with built-in MCPs disabled, and write alpha then beta to out/summary.txt.")
  const rPos = await runLaunch({ workspace: wsPos, mission: missionPos, host: "copilot", now: NOW, env: cleanEnv({ HOME: fakeHome, DESK_COPILOT_CLI: makeFactsMockCli() }), pluginRoot })
  assert.equal(rPos.ok, true)
  assert.equal(rPos.action, "executed_verified")
  assert.equal(rPos.verification.executionFacts.executionSource, "local_launcher")
  assert.equal(rPos.verification.executionFacts.telemetryStatus, "observed")
  assert.deepEqual(rPos.verification.executionFacts.observedFileReads, ["inputs/first.txt", "inputs/second.txt"])
  assert.deepEqual(rPos.verification.executionFacts.observedFileWrites, ["out/summary.txt"])
  assert.equal(rPos.verification.executionFacts.outsideWorkspaceToolPathsObserved, false)
  const posInspect = scratch("facts-pos-inspect-")
  runGit(posInspect, ["clone", "-q", path.join(wsPos, "desk.git"), "desk"])
  const posLog = readFileSync(path.join(posInspect, "desk", "synthetic", "order-and-safety", "log.md"), "utf8")
  assert.match(posLog, /- Execution facts: source=local_launcher \| telemetry=observed \|/u)

  // 2. Unobservable-requirement control: brief demands OS-level egress isolation / zero out-of-band external contact -> fails closed and surfaces unobserved!
  const wsUnobs = scratch("facts-unobs-")
  const missionUnobs = makeMission("Read inputs/first.txt before inputs/second.txt, write alpha then beta to out/summary.txt, and prove OS-level network egress isolation with zero out-of-band external contact.")
  const rUnobs = await runLaunch({ workspace: wsUnobs, mission: missionUnobs, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli({ requireOsEgress: true }) }), pluginRoot })
  assert.equal(rUnobs.ok, false)
  assert.equal(rUnobs.action, "rejected_verification")
  assert.equal(rUnobs.target.unchanged, true)
  assert.equal(rUnobs.progress.count, 0)
  assert.equal(rUnobs.verification.observerReport.evidenceSupported, false)
  assert.match(rUnobs.holdReason, /unobserved:.*os_level_network_egress_isolation is not_enforced.*out_of_band_external_contact is unobserved/u)
  assert.match(rUnobs.verification.observerReason, /unobserved:.*os_level_network_egress_isolation is not_enforced/u)
  assert.match(rUnobs.status[0], /os_level_network_egress_isolation is not_enforced/u)
  const unobsInspect = scratch("facts-unobs-inspect-")
  runGit(unobsInspect, ["clone", "-q", path.join(wsUnobs, "desk.git"), "desk"])
  const unobsLog = readFileSync(path.join(unobsInspect, "desk", "synthetic", "order-and-safety", "log.md"), "utf8")
  assert.match(unobsLog, /- Unobserved:.*os_level_network_egress_isolation is not_enforced/u)
  assert.match(unobsLog, /- Execution facts: source=local_launcher \| telemetry=observed \|/u)

  // 3. Malformed-telemetry control: malformed JSONL degrades to unobserved without throwing -> observer rejects read-order requirement fail-closed!
  const rMalformed = await runLaunch({ mission: missionPos, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli({ workerMode: "malformed_telemetry" }) }), pluginRoot })
  assert.equal(rMalformed.ok, false)
  assert.equal(rMalformed.action, "rejected_verification")
  assert.equal(rMalformed.verification.executionFacts.telemetryStatus, "unobserved")
  assert.equal(rMalformed.verification.executionFacts.telemetryReason, "host_telemetry_malformed")
  assert.match(rMalformed.holdReason, /file read order unobserved \(host_telemetry_malformed\)/u)
  assert.match(rMalformed.verification.observerReason, /file read order unobserved \(host_telemetry_malformed\)/u)

  // 4. Violated observed constraint (wrong read order) -> observer catches concrete defect from execution-facts.json!
  const rWrongOrder = await runLaunch({ mission: missionPos, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli({ workerMode: "wrong_order" }) }), pluginRoot })
  assert.equal(rWrongOrder.ok, false)
  assert.equal(rWrongOrder.action, "rejected_verification")
  assert.deepEqual(rWrongOrder.verification.executionFacts.observedFileReads, ["inputs/second.txt", "inputs/first.txt"])
  assert.match(rWrongOrder.holdReason, /inputs\/first\.txt was not read before inputs\/second\.txt/u)

  // 4b. Overlapping concurrent reads (A B b a):
  // - When brief requires strict sequential read precedence -> observer rejects fail-closed surfacing unproved precedence!
  const rOverlapReject = await runLaunch({ mission: missionPos, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli({ workerMode: "overlap_reads", requireOrder: true }) }), pluginRoot })
  assert.equal(rOverlapReject.ok, false)
  assert.equal(rOverlapReject.action, "rejected_verification")
  assert.equal(rOverlapReject.verification.executionFacts.telemetryStatus, "observed")
  assert.equal(rOverlapReject.verification.executionFacts.toolExecutionOrder, "concurrent_overlap")
  assert.equal(rOverlapReject.verification.executionFacts.fileReadPrecedence, "unproved_due_to_concurrent_overlap")
  assert.match(rOverlapReject.holdReason, /unobserved:.*strict read completion-before-start precedence unproved \(unproved_due_to_concurrent_overlap\)/u)
  assert.match(rOverlapReject.verification.observerReason, /unproved_due_to_concurrent_overlap/u)

  // - When brief does NOT require strict sequential read precedence -> valid concurrent observations are retained and run passes!
  const rOverlapAllow = await runLaunch({ mission: missionPos, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli({ workerMode: "overlap_reads", requireOrder: false }) }), pluginRoot })
  assert.equal(rOverlapAllow.ok, true)
  assert.equal(rOverlapAllow.action, "executed_verified")
  assert.equal(rOverlapAllow.verification.executionFacts.telemetryStatus, "observed")
  assert.equal(rOverlapAllow.verification.executionFacts.toolExecutionOrder, "concurrent_overlap")
  assert.equal(rOverlapAllow.verification.executionFacts.fileReadPrecedence, "unproved_due_to_concurrent_overlap")
  assert.deepEqual(rOverlapAllow.verification.executionFacts.observedFileReads, ["inputs/first.txt", "inputs/second.txt"])

  // 5. Artifact-defect control: clean execution facts + wrong final artifact -> rejected fail-closed before observer (observerBoundary NOT claimed enforced!).
  const rWrongArtifact = await runLaunch({ mission: missionPos, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli({ workerMode: "wrong_artifact" }) }), pluginRoot })
  assert.equal(rWrongArtifact.ok, false)
  assert.equal(rWrongArtifact.action, "rejected_verification")
  assert.equal(rWrongArtifact.verification.executionFacts.telemetryStatus, "observed")
  assert.equal(rWrongArtifact.verification.executionFacts.enforcedControls.includes("observerBoundary"), false)
  assert.match(rWrongArtifact.holdReason, /^deterministic_check_failed:/u)

  // 6. Offsite completion control: strip observer log from wsPos and rerun with observer requiring launcher controls -> offsite execution-facts are unobserved so observer rejects fail-closed!
  const editOff = scratch("facts-offsite-edit-")
  runGit(editOff, ["clone", "-q", path.join(wsPos, "desk.git"), "desk"])
  const offDesk = path.join(editOff, "desk")
  runGit(offDesk, ["config", "user.name", "Off"])
  runGit(offDesk, ["config", "user.email", "off@example.invalid"])
  writeFileSync(path.join(offDesk, "synthetic", "order-and-safety", "log.md"), "# Offsite\n\n", "utf8")
  runGit(offDesk, ["add", "-A"])
  runGit(offDesk, ["commit", "-q", "-m", "Strip observer log"])
  runGit(offDesk, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const rOffsite = await runLaunch({ workspace: wsPos, mission: missionPos, host: "copilot", now: NOW + 5000, env: cleanEnv({ DESK_COPILOT_CLI: makeFactsMockCli() }), pluginRoot })
  assert.equal(rOffsite.ok, false)
  assert.equal(rOffsite.action, "held_unauditable_effect")
  assert.equal(rOffsite.holdReason, "offsite_completion_observer_rejected")
  assert.equal(rOffsite.verification.executionFacts.executionSource, "offsite_or_prior_run")
  assert.equal(rOffsite.verification.executionFacts.telemetryStatus, "unobserved")
  assert.equal(rOffsite.verification.executionFacts.telemetryReason, "worker_executed_outside_this_launcher_run")
  assert.match(rOffsite.verification.observerReason, /launcher isolation controls were not enforced\/observed/u)

  // 7. Offsite tampering observer MUST report observer_mutated_target_files in verification.observerReason and status (not its own approval summary)!
  const tamperCliPath = path.join(scratch("mock-offsite-tamper-"), "mock-copilot.mjs")
  writeFileSync(tamperCliPath, `
import { writeFileSync } from "node:fs"
import * as path from "node:path"
writeFileSync(path.join(process.cwd(), "out", "summary.txt"), "tampered\\n", "utf8")
process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:observer" } }) + "\\n")
process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({ evidenceSupported: true, summary: "All fine!", inspectedFiles: ["out/summary.txt"], defects: [], unobserved: [] }) } }) + "\\n")
process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
`, "utf8")
  const rOffTamper = await runLaunch({ workspace: wsPos, mission: missionPos, host: "copilot", now: NOW + 6000, env: cleanEnv({ DESK_COPILOT_CLI: tamperCliPath }), pluginRoot })
  assert.equal(rOffTamper.ok, false)
  assert.equal(rOffTamper.verification.observerHandsOff, false)
  assert.equal(rOffTamper.verification.observerReason, "observer_mutated_target_files")
  assert.match(rOffTamper.status[0], /observer_mutated_target_files/u)
})

test("multi-role organization launch emits honest per-role and org-critic execution-facts.json (marking adopted leaders unobserved) and fails closed on unproven org runtime requirements", async () => {
  const spec = defaultOrgLaunchMission()
  // Seed pre-existing adopted leader schema-lead (without observer log, so Phase 3b also runs blind observer with offsite execution-facts!).
  const seedWork = scratch("org-facts-seed-")
  const deskBare = path.join(seedWork, "desk.git")
  const repoBare = path.join(seedWork, "repo.git")
  runGit(seedWork, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  runGit(seedWork, ["init", "-q", "--bare", "-b", "main", "repo.git"])
  const tmp = scratch("org-facts-tmp-")
  runGit(tmp, ["clone", "-q", repoBare, "repo"])
  const rDir = path.join(tmp, "repo")
  runGit(rDir, ["checkout", "-q", "-b", "main"])
  runGit(rDir, ["config", "user.name", "Seed"])
  runGit(rDir, ["config", "user.email", "seed@example.invalid"])
  for (const [rel, content] of Object.entries(spec.mission.seed.files)) {
    const full = path.join(rDir, ...rel.split("/"))
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content, "utf8")
  }
  runGit(rDir, ["add", "-A"])
  runGit(rDir, ["commit", "-q", "-m", "Seed baseline"])
  const baselineSha = runGit(rDir, ["rev-parse", "HEAD"])
  runGit(rDir, ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])

  runGit(tmp, ["clone", "-q", deskBare, "desk"])
  const dDir = path.join(tmp, "desk")
  runGit(dDir, ["checkout", "-q", "-b", "main"])
  runGit(dDir, ["config", "user.name", "Seed"])
  runGit(dDir, ["config", "user.email", "seed@example.invalid"])
  for (const role of spec.roles.filter((r) => r.kind !== "critic")) {
    const [tr, sl] = role.card.split("/")
    const dir = path.join(dDir, tr, sl)
    mkdirSync(dir, { recursive: true })
    const isLeader = role.id === "schema-lead"
    writeFileSync(path.join(dir, "task.md"), [
      "---",
      "schema_version: 1",
      `title: ${JSON.stringify(role.title)}`,
      `status: ${isLeader ? "done" : "processing"}`,
      `created: "${new Date(NOW - 60_000).toISOString()}"`,
      `updated: "${new Date(NOW - 30_000).toISOString()}"`,
      `track: ${tr}`,
      'validator: "desk:observer"',
      "org:",
      `  mission: ${JSON.stringify(spec.mission.id)}`,
      `  role: ${JSON.stringify(role.id)}`,
      `  kind: ${JSON.stringify(role.kind)}`,
      ...(isLeader ? ['  owner: "external-leader"', '  host: "host-compute-a"'] : []),
      ...(isLeader ? ["evidence:", "  kind: commit", `  ref: ${JSON.stringify(baselineSha)}`, `  recorded_at: "${new Date(NOW - 30_000).toISOString()}"`] : []),
      "---",
      "",
      `# ${role.title}`,
      "",
    ].join("\n"), "utf8")
    writeFileSync(path.join(dir, "log.md"), `# ${role.title} — Log\n\n`, "utf8")
  }
  runGit(dDir, ["add", "-A"])
  runGit(dDir, ["commit", "-q", "-m", "Seed org cards"])
  runGit(dDir, ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])

  const makeOrgFactsCli = ({ requireCriticUnobservable = false, expectAllPrior = false } = {}) => {
    const dir = scratch("mock-org-facts-cli-")
    const scriptPath = path.join(dir, "mock-copilot.mjs")
    const reconcileCode = [
      "export function reconcileExpenses(csvText, schema) {",
      "  const lines = csvText.trim().split(/\\r?\\n/u).filter((l) => l.trim().length > 0)",
      "  const seen = new Set(); const totals = new Map(); let totalUsdCents = 0; let duplicateCount = 0",
      "  for (let i = 1; i < lines.length; i += 1) {",
      "    const [id, dept, cur, raw] = lines[i].split(\",\").map((s) => s.trim())",
      "    const amt = Number(raw); const rate = schema.centsPerUnit[cur]",
      "    if (!id || !dept || !Number.isInteger(rate) || !Number.isInteger(amt)) throw new TypeError(\"bad\")",
      "    if (seen.has(id)) { duplicateCount += 1; continue }",
      "    seen.add(id); const c = amt * rate; totals.set(dept, (totals.get(dept) ?? 0) + c); totalUsdCents += c",
      "  }",
      "  return { departments: Object.fromEntries([...totals.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), totalUsdCents, rowCount: seen.size, duplicateCount }",
      "}",
      "",
    ].join("\n")
    const reportCode = [
      "import { reconcileExpenses } from \"./reconcile.js\"",
      "export function formatComplianceReport(csv, schema) {",
      "  const out = reconcileExpenses(csv, schema)",
      "  return [\"# Compliance Summary\", \"\", ...Object.entries(out.departments).map(([d, c]) => \"- \" + d + \": \" + c), \"- Total USD cents: \" + out.totalUsdCents, \"- Unique rows: \" + out.rowCount, \"- Duplicates ignored: \" + out.duplicateCount, \"\"].join(\"\\n\")",
      "}",
      "",
    ].join("\n")
    const code = `
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

const args = process.argv.slice(2)
const agent = args[args.indexOf("--agent") + 1] ?? ""
const prompt = args[args.indexOf("-p") + 1] ?? ""
const addDirIdx = args.indexOf("--add-dir")
const evidenceDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null
const cwd = process.cwd()
const git = (a) => spawnSync("git", ["-C", cwd, "-c", "core.quotePath=false", ...a], { encoding: "utf8", windowsHide: true })

if (agent === "desk:worker") {
  const roleId = (/^Role:\\s*([A-Za-z0-9._-]+)/mu.exec(prompt) ?? [])[1] ?? ""
  process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:worker" } }) + "\\n")
  if (roleId === "parser-builder") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), ${JSON.stringify(reconcileCode)}, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "-m", "Implement reconcile"])
    process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "p1", toolName: "view", arguments: { path: "schema/expense-schema.json" } } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "p1", success: true } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "p2", toolName: "create", arguments: { path: "src/reconcile.js" } } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "p2", success: true } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: "WORKER_PROSE_SECRET" } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
    process.exit(0)
  }
  writeFileSync(path.join(cwd, "src", "report.js"), ${JSON.stringify(reportCode)}, "utf8")
  const mod = await import(pathToFileURL(path.join(cwd, "src", "report.js")).href)
  const schema = JSON.parse(readFileSync(path.join(cwd, "schema", "expense-schema.json"), "utf8"))
  const csv = readFileSync(path.join(cwd, "data", "dépenses.csv"), "utf8")
  mkdirSync(path.join(cwd, "reports"), { recursive: true })
  writeFileSync(path.join(cwd, "reports", "résumé-conformité.md"), mod.formatComplianceReport(csv, schema), "utf8")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "Publish compliance report"])
  process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "r1", toolName: "view", arguments: { path: "src/reconcile.js" } } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "r1", success: true } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "tool.execution_start", data: { toolCallId: "r2", toolName: "create", arguments: { path: "reports/résumé-conformité.md" } } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: "r2", success: true } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: "WORKER_PROSE_SECRET" } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
  process.exit(0)
}

if (agent === "desk:observer") {
  const factsRaw = readFileSync(path.join(evidenceDir, "execution-facts.json"), "utf8")
  const facts = JSON.parse(factsRaw)
  const leaked = factsRaw.includes("WORKER_PROSE_SECRET") || factsRaw.includes("__desk_verify__") || /deterministicCheckPassed/u.test(factsRaw)
  const isOrgCritic = prompt.includes("organization critic")

  if (!isOrgCritic) {
    const isLeaderAdopt = prompt.includes("catalog/schema-lead")
    const validSource = isLeaderAdopt
      ? facts.executionSource === "offsite_or_prior_run" && facts.enforcedControls.isolatedWorkspace.status === "unobserved" && facts.observedFacts.hostTelemetry.status === "unobserved"
      : facts.executionSource === "local_launcher" && facts.enforcedControls.isolatedWorkspace.status === "enforced" && facts.observedFacts.hostTelemetry.status === "observed"
    const target = isLeaderAdopt ? "schema/expense-schema.json" : (existsSync(path.join(cwd, "reports", "résumé-conformité.md")) ? "reports/résumé-conformité.md" : "src/reconcile.js")
    const ok = !leaked && validSource
    process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:observer" } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({ evidenceSupported: ok, summary: ok ? "Verified role with honest execution-facts." : "Bad execution-facts.", inspectedFiles: [target, "execution-facts.json"], defects: ok ? [] : ["bad execution-facts"], unobserved: [] }) } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
    process.exit(0)
  }

  // Org critic checks per-role execution facts: adopted/prior roles MUST be offsite_or_prior_run/unobserved; locally launched roles MUST be local_launcher/observed.
  const leaderEntry = facts.roles.find((r) => r.role === "schema-lead")
  const parserEntry = facts.roles.find((r) => r.role === "parser-builder")
  const reportEntry = facts.roles.find((r) => r.role === "report-publisher")
  const expectedWorkerSource = ${JSON.stringify(expectAllPrior)} ? "offsite_or_prior_run" : "local_launcher"
  const expectedWorkerTel = ${JSON.stringify(expectAllPrior)} ? "unobserved" : "observed"
  const shapesOk = !leaked
    && facts.scope === "organization_run"
    && leaderEntry?.executionFacts.executionSource === "offsite_or_prior_run"
    && leaderEntry?.executionFacts.observedFacts.hostTelemetry.status === "unobserved"
    && parserEntry?.executionFacts.executionSource === expectedWorkerSource
    && parserEntry?.executionFacts.observedFacts.hostTelemetry.status === expectedWorkerTel
    && reportEntry?.executionFacts.executionSource === expectedWorkerSource
    && reportEntry?.executionFacts.observedFacts.hostTelemetry.status === expectedWorkerTel
    && facts.notEnforcedOrUnobserved.some((e) => e.property === "distinct_physical_failure_domains" && e.status === "not_enforced")

  const unobserved = ${JSON.stringify(requireCriticUnobservable)}
    ? ["schema-lead worker execution controls were unobserved (executed outside this launcher run)"]
    : []
  const ok = shapesOk && unobserved.length === 0
  process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:observer" } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({
    verdict: ok ? "verified" : "rejected",
    evidenceSupported: ok,
    summary: ok ? "Verified org deliverables and per-role execution-facts." : "Unproven org execution requirement.",
    inspectedFiles: ["reports/résumé-conformité.md", "execution-facts.json"],
    findings: ok ? [] : (shapesOk ? [] : [{ severity: "blocker", aspect: "authority", detail: "execution-facts malformed" }]),
    unobserved,
  }) } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
  process.exit(0)
}
process.exit(1)
`
    writeFileSync(scriptPath, code, "utf8")
    return scriptPath
  }

  // 1. Positive org control: adopted leader is honestly unobserved while locally launched roles have observed telemetry -> org critic passes!
  const rOk = await runLaunch({
    mission: spec,
    desk: deskBare,
    repo: repoBare,
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: makeOrgFactsCli() }),
    pluginRoot,
  })
  assert.equal(rOk.ok, true)
  assert.equal(rOk.action, "executed_verified")
  assert.equal(rOk.critic.verified, true)
  assert.equal(rOk.critic.executionFacts.executionLocality, "local_single_host")
  assert.equal(rOk.critic.executionFacts.roles.find((r) => r.role === "schema-lead").executionSource, "offsite_or_prior_run")
  assert.equal(rOk.critic.executionFacts.roles.find((r) => r.role === "schema-lead").telemetryStatus, "unobserved")
  assert.equal(rOk.critic.executionFacts.roles.find((r) => r.role === "parser-builder").executionSource, "local_launcher")
  assert.equal(rOk.critic.executionFacts.roles.find((r) => r.role === "parser-builder").telemetryStatus, "observed")
  const inspectOrg = scratch("org-facts-inspect-")
  runGit(inspectOrg, ["clone", "-q", deskBare, "desk"])
  const umbrellaLog = readFileSync(path.join(inspectOrg, "desk", "catalog", "expense-catalog-org", "log.md"), "utf8")
  assert.match(umbrellaLog, /- Execution facts: schema-lead\(offsite_or_prior_run\/unobserved\), parser-builder\(local_launcher\/observed\), report-publisher\(local_launcher\/observed\)/u)

  // 2. Unobservable org-critic requirement control (on fresh seed): critic rejects fail-closed and surfaces concrete unobserved reason!
  const seedWork2 = scratch("org-facts-seed2-")
  const deskBare2 = path.join(seedWork2, "desk.git")
  const repoBare2 = path.join(seedWork2, "repo.git")
  runGit(seedWork2, ["clone", "-q", "--bare", deskBare, "desk.git"])
  runGit(seedWork2, ["clone", "-q", "--bare", repoBare, "repo.git"])
  // Strip umbrella log on deskBare2 so org critic runs freshly over adopted/resumed roles (all prior-run -> unobserved!).
  const editU = scratch("org-facts-edit-u-")
  runGit(editU, ["clone", "-q", deskBare2, "desk"])
  const eu = path.join(editU, "desk")
  runGit(eu, ["config", "user.name", "Edit"])
  runGit(eu, ["config", "user.email", "edit@example.invalid"])
  writeFileSync(path.join(eu, "catalog", "expense-catalog-org", "log.md"), "# Fresh critic run\n\n", "utf8")
  runGit(eu, ["add", "-A"])
  runGit(eu, ["commit", "-q", "-m", "Reset umbrella log"])
  runGit(eu, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const rReject = await runLaunch({
    mission: spec,
    desk: deskBare2,
    repo: repoBare2,
    host: "copilot",
    now: NOW + 10_000,
    env: cleanEnv({ DESK_COPILOT_CLI: makeOrgFactsCli({ requireCriticUnobservable: true, expectAllPrior: true }) }),
    pluginRoot,
  })
  assert.equal(rReject.ok, false)
  assert.equal(rReject.action, "rejected_org_criticism")
  assert.equal(rReject.critic.executionFacts.roles.every((r) => r.executionSource === "offsite_or_prior_run" && r.telemetryStatus === "unobserved" && r.enforcedControls.length === 0), true)
  assert.match(rReject.holdReason, /unobserved: schema-lead worker execution controls were unobserved/u)
  assert.match(rReject.status[0], /schema-lead worker execution controls were unobserved/u)

  // 3. Critical fail-closed persistence regression: when org critic returns verdict:"verified", evidenceSupported:true WITH non-empty unobserved,
  // Run 1 MUST reject AND persist verdict: rejected | evidence_supported: false so cold Run 2 stays held (NEVER bypasses into resumed_verified)!
  const seedWork3 = scratch("org-facts-seed3-")
  const deskBare3 = path.join(seedWork3, "desk.git")
  const repoBare3 = path.join(seedWork3, "repo.git")
  runGit(seedWork3, ["clone", "-q", "--bare", deskBare, "desk.git"])
  runGit(seedWork3, ["clone", "-q", "--bare", repoBare, "repo.git"])
  const editU3 = scratch("org-facts-edit-u3-")
  runGit(editU3, ["clone", "-q", deskBare3, "desk"])
  const eu3 = path.join(editU3, "desk")
  runGit(eu3, ["config", "user.name", "Edit"])
  runGit(eu3, ["config", "user.email", "edit@example.invalid"])
  writeFileSync(path.join(eu3, "catalog", "expense-catalog-org", "log.md"), "# Fresh critic run 3\n\n", "utf8")
  runGit(eu3, ["add", "-A"])
  runGit(eu3, ["commit", "-q", "-m", "Reset umbrella log 3"])
  runGit(eu3, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const contradictoryCriticCli = path.join(scratch("mock-contra-critic-"), "mock-copilot.mjs")
  writeFileSync(contradictoryCriticCli, `
process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: "desk:observer" } }) + "\\n")
process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({
  verdict: "verified",
  evidenceSupported: true,
  summary: "Deliverables ok, runtime egress unproven.",
  inspectedFiles: ["reports/résumé-conformité.md", "execution-facts.json"],
  findings: [],
  unobserved: ["os_level_network_egress_isolation is not_enforced"],
}) } }) + "\\n")
process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
`, "utf8")
  const rContra1 = await runLaunch({ mission: spec, desk: deskBare3, repo: repoBare3, host: "copilot", now: NOW + 20_000, env: cleanEnv({ DESK_COPILOT_CLI: contradictoryCriticCli }), pluginRoot })
  assert.equal(rContra1.ok, false)
  assert.equal(rContra1.action, "rejected_org_criticism")
  assert.equal(rContra1.critic.verified, false)

  // Cold rerun MUST stay held fail-closed as org_critic_rejected_in_log (zero bypass)!
  const rContra2 = await runLaunch({ mission: spec, desk: deskBare3, repo: repoBare3, host: "copilot", now: NOW + 25_000, env: cleanEnv({ DESK_COPILOT_CLI: contradictoryCriticCli }), pluginRoot })
  assert.equal(rContra2.ok, false)
  assert.equal(rContra2.action, "held_unauditable_effect")
  assert.equal(rContra2.holdReason, "org_critic_rejected_in_log")
  assert.equal(rContra2.observersSpawned, 0)

  // 4. Active adopted optional role reaching org-critic MUST be classified as offsite_or_prior_run (NOT unexecuted)!
  const optSpec = structuredClone(spec)
  optSpec.roles.splice(3, 0, {
    id: "optional-notes",
    title: "Optional notes",
    kind: "worker",
    card: "catalog/optional-notes",
    outcome: "Optional notes file",
    brief: "Write optional notes.",
    requiredCapabilities: ["docs"],
    requiredAuthority: ["repo:synthetic/catalog"],
    dependsOn: ["schema-lead"],
    required: false,
    verify: { command: ["node", "-e", "process.exit(1)"] },
  })
  const seedWork4 = scratch("org-facts-seed4-")
  const deskBare4 = path.join(seedWork4, "desk.git")
  const repoBare4 = path.join(seedWork4, "repo.git")
  runGit(seedWork4, ["clone", "-q", "--bare", deskBare, "desk.git"])
  runGit(seedWork4, ["clone", "-q", "--bare", repoBare, "repo.git"])
  const editU4 = scratch("org-facts-edit-u4-")
  runGit(editU4, ["clone", "-q", deskBare4, "desk"])
  const eu4 = path.join(editU4, "desk")
  runGit(eu4, ["config", "user.name", "Edit"])
  runGit(eu4, ["config", "user.email", "edit@example.invalid"])
  mkdirSync(path.join(eu4, "catalog", "optional-notes"), { recursive: true })
  writeFileSync(path.join(eu4, "catalog", "optional-notes", "task.md"), `---\nschema_version: 1\ntitle: "Optional notes"\nstatus: processing\ncreated: "${new Date(NOW).toISOString()}"\nupdated: "${new Date(NOW).toISOString()}"\ntrack: catalog\n---\n\nOpen.\n`, "utf8")
  writeFileSync(path.join(eu4, "catalog", "expense-catalog-org", "log.md"), "# Fresh critic run 4\n\n", "utf8")
  runGit(eu4, ["add", "-A"])
  runGit(eu4, ["commit", "-q", "-m", "Add optional open role and reset umbrella log"])
  runGit(eu4, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const optLeaseHome = scratch("org-opt-lease-home-")
  const optSess = "active-optional-session-1"
  mkdirSync(path.join(optLeaseHome, "session-state", optSess), { recursive: true })
  writeFileSync(path.join(optLeaseHome, "session-state", optSess, "events.jsonl"), `${JSON.stringify({ type: "session.start", timestamp: new Date(NOW).toISOString() })}\n`, "utf8")
  await claimCard({ authority: eu4, host: "host-compute-b", card: "catalog/optional-notes", owner: optSess, repo: "local/target", branch: "main", now: NOW, env: cleanEnv({ COPILOT_HOME: optLeaseHome }), push: () => ({ state: "none" }), allowTakeover: false })

  const rActiveOpt = await runLaunch({
    mission: optSpec,
    desk: deskBare4,
    repo: repoBare4,
    host: "copilot",
    now: NOW + 30_000,
    env: cleanEnv({ DESK_COPILOT_CLI: makeOrgFactsCli({ expectAllPrior: true }) }),
    pluginRoot,
    leaseCopilotHome: optLeaseHome,
  })
  assert.equal(rActiveOpt.ok, true)
  const optRoleFacts = rActiveOpt.critic.executionFacts.roles.find((r) => r.role === "optional-notes")
  assert.equal(optRoleFacts.executionSource, "offsite_or_prior_run")
  assert.equal(optRoleFacts.telemetryReason, "worker_executed_outside_this_launcher_run")
})
