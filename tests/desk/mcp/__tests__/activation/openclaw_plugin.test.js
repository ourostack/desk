// OpenClaw single-base plugin contract and end-to-end functional tests.
//
// Proves that plugins/desk and plugins/crew share one canonical skills tree and
// Desk MCP implementation across Copilot/Agency, Claude Code, and OpenClaw with
// zero duplicated skills or tool code, and execute real workspace operations on
// any standard Git repository without GitHub-specific assumptions.

import { strict as assert } from "node:assert"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import crewOpenClawPlugin, { CREW_SKILLS_DIR, createCrewOpenClawPlugin } from "../../../../../plugins/crew/openclaw.mjs"
import deskOpenClawPlugin, {
  DESK_SKILLS_DIR,
  OPENCLAW_DESK_TOOLS,
  READ_ONLY_TOOLS,
  createDeskOpenClawPlugin,
} from "../../../../../plugins/desk/openclaw.mjs"
import { TOOL_NAMES } from "../../../../../plugins/desk/mcp/src/tool-names.js"
import { removeTreeSync } from "../_remove_tree.js"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))

function readJson(...segments) {
  return JSON.parse(readFileSync(path.join(repoRoot, ...segments), "utf8"))
}

function listSkillNames(skillsDir) {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(skillsDir, entry.name, "SKILL.md")))
    .map((entry) => entry.name)
    .sort()
}

function createMockOpenClawApi({ pluginConfig, config } = {}) {
  const registered = new Map()
  const logs = []
  return {
    pluginConfig,
    config,
    logger: {
      debug: (msg) => logs.push(["debug", msg]),
      info: (msg) => logs.push(["info", msg]),
      warn: (msg) => logs.push(["warn", msg]),
    },
    registerTool(factory, options = {}) {
      const name = options.name ?? (typeof factory === "object" ? factory.name : null)
      assert.ok(typeof name === "string" && name.length > 0, "registerTool must provide a tool name")
      assert.ok(!registered.has(name), `duplicate tool registration: ${name}`)
      registered.set(name, { factory, options })
    },
    registered,
    logs,
    resolveTool(name, context = {}) {
      const entry = registered.get(name)
      if (!entry) return null
      return typeof entry.factory === "function" ? entry.factory(context) : entry.factory
    },
  }
}

function initStandardGitDesk(t, { crew = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "desk-openclaw-git-"))
  t.after(() => removeTreeSync(root))
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "OpenClaw Test",
        GIT_AUTHOR_EMAIL: "openclaw-test@example.invalid",
        GIT_COMMITTER_NAME: "OpenClaw Test",
        GIT_COMMITTER_EMAIL: "openclaw-test@example.invalid",
      },
    })
  git("init", "-q", "-b", "main")
  git("config", "user.name", "OpenClaw Test")
  git("config", "user.email", "openclaw-test@example.invalid")
  mkdirSync(path.join(root, "_meta"), { recursive: true })
  writeFileSync(path.join(root, "AGENTS.md"), "# Workspace\n")
  if (crew) {
    mkdirSync(path.join(root, "desks", "alex", "_inbox"), { recursive: true })
    mkdirSync(path.join(root, "desks", "sam", "_inbox"), { recursive: true })
    writeFileSync(
      path.join(root, "_meta", "desks.md"),
      "# Desks\n\n| Member | Alias | GitHub |\n|---|---|---|\n| Alex | alex | alex-dev |\n| Sam | sam | sam-dev |\n",
    )
    writeFileSync(path.join(root, "desks", "alex", "AGENTS.md"), "# Alex\n")
    writeFileSync(path.join(root, "desks", "sam", "AGENTS.md"), "# Sam\n")
  }
  git("add", "-A")
  git("commit", "-q", "-m", "initial workspace")
  return { root, git }
}

test("desk and crew openclaw.plugin.json manifests stay in lockstep with plugin.json and canonical skills", () => {
  for (const name of ["desk", "crew"]) {
    const pluginDir = path.join(repoRoot, "plugins", name)
    const canonical = readJson("plugins", name, "plugin.json")
    const openclaw = readJson("plugins", name, "openclaw.plugin.json")

    assert.equal(openclaw.id, name)
    assert.equal(openclaw.version, canonical.version, `${name}: openclaw.plugin.json version must match plugin.json`)
    assert.equal(openclaw.description, canonical.description, `${name}: openclaw.plugin.json description must match plugin.json`)
    assert.equal(openclaw.entry, "openclaw.mjs")
    assert.ok(existsSync(path.join(pluginDir, openclaw.entry)), `${name}: declared entry file must exist`)

    const pkg = readJson("plugins", name, "package.json")
    assert.equal(pkg.private, true, `${name}: package.json must stay private`)
    assert.deepEqual(
      pkg.openclaw?.extensions,
      [`./${openclaw.entry}`],
      `${name}: package.json must declare openclaw.extensions so OpenClaw loads the native plugin entrypoint`,
    )
    assert.equal(pkg.type, undefined, `${name}: package.json must not override module type for sibling scripts`)
    assert.equal(pkg.version, undefined, `${name}: package.json must not duplicate the manifest version`)
    assert.deepEqual(openclaw.skills, ["skills"], `${name}: must point straight to canonical ./skills`)
    assert.equal(openclaw.configSchema?.type, "object")
    assert.equal(openclaw.configSchema?.additionalProperties, false)

    const skills = listSkillNames(path.join(pluginDir, "skills"))
    assert.ok(skills.length > 0, `${name}: canonical skills directory must contain SKILL.md entries`)
  }

  const deskManifest = readJson("plugins", "desk", "openclaw.plugin.json")
  assert.deepEqual(deskManifest.contracts?.tools, TOOL_NAMES, "desk openclaw.plugin.json contracts.tools must match TOOL_NAMES")
  assert.deepEqual(OPENCLAW_DESK_TOOLS, TOOL_NAMES)
})

test("crew OpenClaw plugin registers cleanly and exposes the canonical Crew skills directory", () => {
  const api = createMockOpenClawApi()
  const plugin = createCrewOpenClawPlugin()
  assert.equal(crewOpenClawPlugin.id, "crew")
  assert.equal(plugin.skillsDir, CREW_SKILLS_DIR)
  assert.equal(plugin.skillsDir, path.join(repoRoot, "plugins", "crew", "skills"))
  const skills = listSkillNames(plugin.skillsDir)
  assert.ok(skills.includes("shared-desk-conventions"))
  assert.ok(skills.includes("shared-initiative"))
  assert.ok(skills.includes("join-crew"))
  assert.ok(skills.includes("start-crew"))
  plugin.register(api)
  assert.equal(api.registered.size, 0)
})

test("desk OpenClaw plugin registers every canonical tool and runs real CRUD, lessons, save, and search on a standard Git repo", async (t) => {
  const { root, git } = initStandardGitDesk(t)
  const api = createMockOpenClawApi({ pluginConfig: { workspaceDir: root } })
  const plugin = createDeskOpenClawPlugin({ env: { ...process.env, DESK_ROOT: root } })

  assert.equal(deskOpenClawPlugin.id, "desk")
  assert.equal(plugin.skillsDir, DESK_SKILLS_DIR)
  assert.equal(plugin.skillsDir, path.join(repoRoot, "plugins", "desk", "skills"))

  plugin.register(api)
  assert.deepEqual([...api.registered.keys()], TOOL_NAMES)

  const runTool = async (name, params, context = { workspaceDir: root }) => {
    const tool = api.resolveTool(name, context)
    assert.ok(tool, `expected tool ${name} to resolve`)
    assert.equal(tool.name, name)
    assert.equal(typeof tool.description, "string")
    assert.equal(tool.parameters?.type, "object")
    return tool.execute(`call-${name}`, params)
  }

  const statusRes = await runTool("desk_status", {})
  assert.notEqual(statusRes.isError, true, statusRes.content?.[0]?.text)
  assert.equal(statusRes.details?.sync, "no remote configured")

  const skillListRes = await runTool("desk_skill", {})
  assert.notEqual(skillListRes.isError, true)
  assert.equal(skillListRes.details?.status, "listed")
  assert.ok(skillListRes.details.skills.some((s) => s.name === "using-desk"))

  const trackRes = await runTool("track_create", {
    slug: "openclaw-ops",
    title: "OpenClaw Operations",
    scope: "Operational workflows for OpenClaw integration; not unrelated tooling",
  })
  assert.notEqual(trackRes.isError, true, trackRes.content?.[0]?.text)
  assert.ok(existsSync(path.join(root, "openclaw-ops", "track.md")))

  const taskRes = await runTool("task_create", {
    track: "openclaw-ops",
    slug: "verify-single-base",
    title: "Verify single-base OpenClaw runtime",
  })
  assert.notEqual(taskRes.isError, true, taskRes.content?.[0]?.text)
  assert.ok(existsSync(path.join(root, "openclaw-ops", "verify-single-base", "task.md")))

  const updateRes = await runTool("task_update", {
    track: "openclaw-ops",
    slug: "verify-single-base",
    status: "processing",
    note: "Verified OpenClaw tool registration against standard Git repository",
  })
  assert.notEqual(updateRes.isError, true, updateRes.content?.[0]?.text)
  assert.match(
    readFileSync(path.join(root, "openclaw-ops", "verify-single-base", "task.md"), "utf8"),
    /Verified OpenClaw tool registration against standard Git repository/u,
  )

  const lessonRes = await runTool("lesson_add", {
    scope: "personal",
    topic: "openclaw-single-base",
    body: "Reuse the canonical plugin skills and handlers across every supported agent host.",
  })
  assert.notEqual(lessonRes.isError, true, lessonRes.content?.[0]?.text)
  assert.ok(existsSync(path.join(root, "LESSONS.md")))
  assert.match(readFileSync(path.join(root, "LESSONS.md"), "utf8"), /openclaw-single-base/u)

  const saveRes = await runTool("desk_save", {
    files: [
      {
        path: "openclaw-ops/verify-single-base/design-note.md",
        content: "# Single-base design\n\nOne skills directory and one tool runtime for every host.\n",
      },
    ],
    message: "Add OpenClaw single-base design note",
  })
  assert.notEqual(saveRes.isError, true, saveRes.content?.[0]?.text)
  assert.ok(existsSync(path.join(root, "openclaw-ops", "verify-single-base", "design-note.md")))

  const searchRes = await runTool("desk_search", { query: "single-base" })
  assert.notEqual(searchRes.isError, true, searchRes.content?.[0]?.text)
  assert.ok(Array.isArray(searchRes.details?.results) && searchRes.details.results.length > 0)

  const recallRes = await runTool("desk_recall", { topic: "OpenClaw tool registration" })
  assert.notEqual(recallRes.isError, true, recallRes.content?.[0]?.text)
  assert.ok(Array.isArray(recallRes.details?.results) && recallRes.details.results.length > 0)

  // Non-Crew desk cleanly refuses `note` through the canonical tool handler.
  const noteRefusal = await runTool("note", { to: "sam", subject: "Check", body: "Hello" })
  assert.equal(noteRefusal.isError, true)
  assert.equal(noteRefusal.details?.code, "note_use_a_crew_shared_workspace")

  // Verify real Git commits landed in the standard local repository.
  const commits = git("log", "--oneline").trim().split("\n")
  assert.ok(commits.length >= 2, `expected real Git commits beyond initial workspace, got:\n${commits.join("\n")}`)
  const trackedWorkspaceFiles = git("ls-files", "openclaw-ops", "LESSONS.md").trim().split("\n").filter(Boolean)
  assert.ok(trackedWorkspaceFiles.length >= 1, "expected at least one Desk-created file to be committed to Git")
})

test("desk OpenClaw plugin honors readOnly config and Crew note acknowledgement on a local Crew workspace", async (t) => {
  const { root, git } = initStandardGitDesk(t, { crew: true })
  const inboxNote = "2026-12-01-alex-sync-1234.md"
  writeFileSync(
    path.join(root, "desks", "sam", "_inbox", inboxNote),
    "---\nfrom: alex\nto: sam\ndate: 2026-12-01T10:00:00Z\nsubject: Sync check\nstatus: open\n---\n\nReady to align on the shared layout.\n",
  )
  git("add", "-A")
  git("commit", "-q", "-m", "seed inbox note")

  const readOnlyApi = createMockOpenClawApi({ pluginConfig: { workspaceDir: root, readOnly: true } })
  const plugin = createDeskOpenClawPlugin({ env: { ...process.env, DESK_ROOT: root } })
  plugin.register(readOnlyApi)

  for (const name of TOOL_NAMES) {
    const resolved = readOnlyApi.resolveTool(name, { workspaceDir: root })
    if (READ_ONLY_TOOLS.has(name)) {
      assert.ok(resolved, `read-only tool ${name} must remain available under readOnly: true`)
    } else {
      assert.equal(resolved, null, `mutating tool ${name} must be omitted under readOnly: true`)
    }
  }

  const rwApi = createMockOpenClawApi({ pluginConfig: { workspaceDir: root, person: "sam" } })
  plugin.register(rwApi)
  const noteTool = rwApi.resolveTool("note", { workspaceDir: root, person: "sam" })
  assert.ok(noteTool)
  const ackRes = await noteTool.execute("call-note-ack", { ack: inboxNote })
  assert.notEqual(ackRes.isError, true, ackRes.content?.[0]?.text)
  assert.equal(ackRes.details?.status, "acknowledged")
})
