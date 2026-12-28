import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import * as path from "node:path"
import matter from "gray-matter"
import { gitUpkeepFindings } from "../../../../../plugins/desk/mcp/src/util/git-upkeep.js"

import { callTool, TOOL_IMPLS } from "../../../../../plugins/desk/mcp/src/server.js"
import { TOOL_DESCRIPTIONS, TOOL_NAMES } from "../../../../../plugins/desk/mcp/src/tool-names.js"
import { doctorRuntime, organizationSection, ORGANIZATION_CODES } from "../../../../../plugins/desk/mcp/src/tools/doctor.js"
import { removeTreeSync } from "../_remove_tree.js"
const deskPluginVersion = JSON.parse(readFileSync(new URL("../../../../../plugins/desk/plugin.json", import.meta.url), "utf8")).version

function makeRoot() {
  return mkdtempSync(path.join(tmpdir(), "desk-doctor-"))
}

function writeCard(root, relPath, data, body = "") {
  const filePath = path.join(root, relPath)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, matter.stringify(body, data), "utf8")
}

function parseToolResult(response) {
  assert.equal(response.isError, undefined, response.content?.[0]?.text)
  return JSON.parse(response.content[0].text)
}

test("desk_doctor is registered as the healthy counterpart to diagnostic recovery", () => {
  assert.ok(TOOL_NAMES.includes("desk_doctor"), `registered tools: ${TOOL_NAMES.join(", ")}`)
  assert.equal(typeof TOOL_IMPLS.desk_doctor, "function")
  assert.match(TOOL_DESCRIPTIONS.desk_doctor, /runtime|diagnostic|recover/iu)
})

test("healthy desk_doctor uses the same dependency-free diagnostic vocabulary", async () => {
  const root = makeRoot()
  try {
    const statusContext = {
      runtime: {
        target: {
          id: "darwin-arm64-node-127",
          platform: "darwin",
          arch: "arm64",
          node_abi: "127",
        },
        shipped_targets: [
          {
            id: "darwin-arm64-node-127",
            platform: "darwin",
            arch: "arm64",
            node_abi: "127",
          },
        ],
        paths_checked: ["/plugin/artifacts/runtime-deps/1.3.2/support-matrix.json"],
        runtime_cache_dir: "/cache/desk/runtime",
        support_matrix_path: "/plugin/artifacts/runtime-deps/1.3.2/support-matrix.json",
      },
    }
    const body = parseToolResult(await callTool({
      deskRoot: root,
      name: "desk_doctor",
      input: {},
      statusContext,
    }))

    assert.deepEqual(Object.keys(body).sort(), [
      "factory",
      "legacy_work_ledger",
      "mode",
      "organization",
      "reason",
      "remediation",
      "runtime",
      "status",
      "summary",
    ])
    assert.equal(body.status, "ok")
    assert.equal(body.mode, "healthy")
    assert.equal(body.reason, "ready")
    assert.match(body.summary, /ready|healthy/iu)
    assert.match(body.summary, /Organization/u)
    assert.deepEqual(body.organization, [])
    assert.deepEqual(body.runtime, {
      state: "ready",
      current_target: statusContext.runtime.target,
      shipped_targets: statusContext.runtime.shipped_targets,
      paths_checked: statusContext.runtime.paths_checked,
      runtime_cache_path: statusContext.runtime.runtime_cache_dir,
      support_matrix_path: statusContext.runtime.support_matrix_path,
    })

    assert.deepEqual(body.remediation, [])
  } finally {
    removeTreeSync(root)
  }
})

test("healthy desk_doctor tolerates empty context and prefers normalized runtime fields", () => {
  assert.deepEqual(doctorRuntime().runtime, {
    state: "ready",
    current_target: undefined,
    shipped_targets: [],
    paths_checked: [],
    runtime_cache_path: undefined,
    support_matrix_path: undefined,
  })
  assert.deepEqual(doctorRuntime({
    statusContext: {
      runtime: {
        current_target: "darwin-arm64-node-127",
        target: "ignored-target",
        runtime_cache_path: "/normalized-cache",
        runtime_cache_dir: "/ignored-cache",
        shipped_targets: [],
        paths_checked: [],
        support_matrix_path: "/matrix",
      },
    },
  }).runtime, {
    state: "ready",
    current_target: "darwin-arm64-node-127",
    shipped_targets: [],
    paths_checked: [],
    runtime_cache_path: "/normalized-cache",
    support_matrix_path: "/matrix",
  })
})

test("preview doctor emits only a versioned local snapshot without workspace or personal data", async () => {
  const root = makeRoot()
  try {
    const body = parseToolResult(await callTool({
      deskRoot: root,
      name: "desk_doctor",
      input: { format: "preview", feedback: "private text must not enter diagnostics" },
      person: "private-person",
      statusContext: { runtime: { runtime_cache_path: "/private/cache" }, secret: "private-token" },
    }))
    assert.deepEqual(Object.keys(body).sort(), [
      "architecture", "collection", "desk_version", "node_abi", "node_major",
      "platform", "purpose", "runtime_state", "schema_version",
    ])
    assert.equal(body.schema_version, 1)
    assert.equal(body.purpose, "preview-runtime-diagnostics")
    assert.equal(body.collection, "local-on-demand")
    assert.equal(body.runtime_state, "ready")
    assert.equal(body.desk_version, deskPluginVersion)
    assert.equal(body.platform, process.platform)
    assert.equal(body.architecture, process.arch)
    assert.equal(body.node_major, Number(process.versions.node.split(".")[0]))
    assert.equal(body.node_abi, process.versions.modules)
    assert.doesNotMatch(JSON.stringify(body), /private|desk-doctor-/u)
  } finally {
    removeTreeSync(root)
  }
})

test("doctor rejects a misspelled preview format instead of falling back to identifying output", async () => {
  for (const format of [null, "", "prevew", {}, []]) {
    const response = await callTool({
      deskRoot: "/private/workspace",
      name: "desk_doctor",
      input: { format },
      statusContext: { runtime: { runtime_cache_path: "/private/cache" } },
    })
    assert.equal(response.isError, true)
    assert.match(response.content[0].text, /unsupported diagnostic format/u)
    assert.doesNotMatch(response.content[0].text, /private/u)
  }
  assert.equal(doctorRuntime({ input: { format: "full" } }).mode, "healthy")
})

// ── Organization section (M4-3) ─────────────────────────────────────────

test("desk_doctor reports organization findings for the caller's own desk", async () => {
  const root = makeRoot()
  try {
    writeCard(root, "inbox/track.md", { schema_version: 1, title: "inbox", status: "active" })
    writeCard(root, "inbox/some-real-outcome/task.md", {
      schema_version: 1,
      title: "some-real-outcome",
      status: "processing",
      created: "2026-09-20T00:00:00Z",
      updated: "2026-09-20T00:00:00Z",
      track: "inbox",
    })

    const body = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: {} }))

    assert.ok(Array.isArray(body.organization))
    const codes = body.organization.map((f) => f.code)
    assert.ok(codes.includes("track_catch_all"))
    assert.ok(codes.includes("track_missing_scope"))
    for (const finding of body.organization) {
      assert.equal(typeof finding.code, "string")
      assert.equal(typeof finding.path, "string")
      assert.equal(typeof finding.hint, "string")
    }
    assert.match(body.summary, /Organization/u)
    assert.match(body.summary, /track_catch_all/u)
    const catchAll = body.organization.find((f) => f.code === "track_catch_all")
    assert.match(catchAll.handle, /^track-[0-9a-f]{10}$/u)
    assert.ok(body.summary.includes(`inbox (handle ${catchAll.handle}) — `), "the doctor text shows the handle a rename needs")
    assert.equal(body.organization.find((f) => f.code === "track_missing_scope").handle, undefined)
  } finally {
    removeTreeSync(root)
  }
})

test("desk_doctor's organization section reports clean when there is nothing to tidy", async () => {
  const root = makeRoot()
  try {
    const body = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: {} }))
    assert.deepEqual(body.organization, [])
    assert.match(body.summary, /Organization/u)
    assert.match(body.summary, /clean/u)
  } finally {
    removeTreeSync(root)
  }
})

test("desk_doctor scopes organization findings to the caller's own crew subtree", async (t) => {
  let now = 0
  t.mock.method(Date, "now", () => now)
  for (const calendar of ["2001-02-03T04:05:06Z", "2026-10-20T12:00:00Z", "2099-12-31T23:59:59Z"]) {
    now = Date.parse(calendar)
    const fresh = new Date(now - 24 * 60 * 60 * 1000).toISOString()
    const stale = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString()
    const root = makeRoot()
    try {
      t.diagnostic(`organization scoping calendar=${calendar}`)
      // A peer's messy desk — must never surface in another caller's report.
      writeCard(root, "desks/alice/inbox/track.md", { schema_version: 1, title: "inbox", status: "active" })

      // The caller's own (clean) desk.
      writeCard(root, "desks/bob/billing-disputes/track.md", {
        schema_version: 1,
        title: "billing-disputes",
        status: "active",
        scope: "billing disputes and refund flows; not payroll",
      })
      const taskPath = "desks/bob/billing-disputes/refund-flow-cleanup/task.md"
      const task = {
        schema_version: 1,
        title: "refund-flow-cleanup",
        status: "processing",
        created: fresh,
        updated: fresh,
        track: "billing-disputes",
      }
      writeCard(root, taskPath, task)

      const body = parseToolResult(
        await callTool({ deskRoot: root, name: "desk_doctor", input: {}, person: "bob" }),
      )
      assert.deepEqual(body.organization, [])
      assert.doesNotMatch(JSON.stringify(body), /alice/u)

      // The same caller's genuinely old task must still be reported under the unchanged 30-day rule.
      writeCard(root, taskPath, { ...task, created: stale, updated: stale })
      const aged = parseToolResult(
        await callTool({ deskRoot: root, name: "desk_doctor", input: {}, person: "bob" }),
      )
      assert.deepEqual(aged.organization.map(({ code, path }) => ({ code, path })), [
        { code: "stale_task", path: taskPath },
      ])
      assert.doesNotMatch(JSON.stringify(aged), /alice/u)
      t.diagnostic(`calendar=${calendar}: healthy=${body.organization.length}, stale=${aged.organization.length}, peer absent`)
    } finally {
      removeTreeSync(root)
    }
  }
})

test("desk_doctor's organization section truncates a code past the first five paths", async () => {
  const root = makeRoot()
  try {
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(path.join(root, `stray-${i}.txt`), "loose\n", "utf8")
    }
    const body = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: {} }))
    assert.equal(findByCode(body.organization, "loose_file").length, 6)
    assert.match(body.summary, /loose_file: 6/u)
    assert.match(body.summary, /\.\.\. and 1 more/u)
  } finally {
    removeTreeSync(root)
  }
})

// ~/ms-desk, 2026-10-12: nine stale `_cache/` entries made desk_doctor fail with "Cannot read properties of undefined (reading 'push')",
// because the section's list of codes did not hold `stale_quarantine`.
test("desk_doctor reports a stale quarantine entry instead of failing on it", async () => {
  const root = makeRoot()
  try {
    const stale = path.join(root, "_cache", "stray-2026-07-01")
    mkdirSync(stale, { recursive: true })
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(stale, old, old)
    const body = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: {} }))
    assert.deepEqual(body.organization.map((f) => f.code), ["stale_quarantine"])
    assert.match(body.summary, /^ {2}stale_quarantine: 1\n {4}_cache\/stray-2026-07-01 — stale quarantine: review and delete$/mu)
  } finally {
    removeTreeSync(root)
  }
})

test("the organization section lists every code the organization checks can return, and still prints one it does not know", () => {
  const source = readFileSync(new URL("../../../../../plugins/desk/mcp/src/desk/organization.js", import.meta.url), "utf8")
  const returned = [...new Set([...source.matchAll(/\bcode: "([a-z_]+)"|\breturn "((?:name|track)_[a-z_]+)"/gu)].map((match) => match[1] ?? match[2]))].sort()
  assert.ok(["stale_quarantine", "loose_file", "name_shape", "track_person_name"].every((code) => returned.includes(code)), "the scan reads the finding codes")
  assert.deepEqual(returned.filter((code) => !ORGANIZATION_CODES.includes(code)), [], "a code the checks return is missing from desk_doctor's list")
  const section = organizationSection([
    { code: "a_code_added_later", path: "somewhere", hint: "look" },
    { code: "loose_file", path: "notes.md", hint: "file it" },
  ])
  assert.equal(section, "Organization\n  loose_file: 1\n    notes.md — file it\n  a_code_added_later: 1\n    somewhere — look")
})

function findByCode(findings, code) {
  return findings.filter((f) => f.code === code)
}

test("desk_doctor treats a blank deskRoot the same as no deskRoot at all", async () => {
  // An empty state home keeps this exact summary independent of the machine's own retired-ledger partitions.
  const body = doctorRuntime({ input: {}, deskRoot: "   ", env: { HOME: tmpdir(), XDG_STATE_HOME: path.join(tmpdir(), "desk-doctor-no-state-" + process.pid) } })
  assert.deepEqual(body.organization, [])
  assert.equal(body.summary, "Desk MCP runtime dependencies are ready.")
})

test("preview desk_doctor never runs organization checks or leaks workspace data", async () => {
  const root = makeRoot()
  try {
    writeCard(root, "inbox/track.md", { schema_version: 1, title: "inbox", status: "active" })
    const body = parseToolResult(await callTool({
      deskRoot: root,
      name: "desk_doctor",
      input: { format: "preview" },
    }))
    assert.equal(body.organization, undefined)
    assert.doesNotMatch(JSON.stringify(body), /inbox/u)
  } finally {
    removeTreeSync(root)
  }
})

test("doctor with reindex re-reads the desk into the session's search engine", async (t) => {
  const root = makeRoot()
  let engine
  t.after(async () => {
    await engine?.close()
    removeTreeSync(root)
  })
  assert.equal((await doctorRuntime({ deskRoot: root, input: { reindex: true } })).code, "search_starting")

  const { createSearchEngine } = await import("../../../../../plugins/desk/mcp/src/search/engine.js")
  mkdirSync(path.join(root, "track/work"), { recursive: true })
  const file = path.join(root, "track/work/task.md")
  writeFileSync(file, "before", "utf8")
  engine = createSearchEngine({ deskRoot: root, semantic: "unsupported", watch: () => ({ close() {} }) })
  assert.equal((await engine.lexical({ query: "before" })).results.length, 1)
  writeFileSync(file, "after", "utf8")
  const result = await doctorRuntime({ deskRoot: root, statusContext: { search: engine }, input: { reindex: true } })
  assert.equal(result.action, "reindexed")
  assert.equal((await engine.lexical({ query: "after" })).results.length, 1)
})

test("desk_doctor reports repeated-key task cards in diagnostics and repairs them when asked", async (t) => {
  const root = makeRoot()
  t.after(() => removeTreeSync(root))
  const dir = path.join(root, "track-a", "repeated-card")
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "task.md")
  writeFileSync(file, "---\ntitle: Repeated\nstatus: processing\ncreated: '2026-11-30T10:00:00Z'\ncreated: '2026-11-30T10:00:00Z'\nupdated: '2026-11-30T11:00:00Z'\ntrack: track-a\n---\n\nBody.\n", "utf8")

  const diag = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: {} }))
  assert.match(diag.summary, /Card frontmatter/u)
  assert.match(diag.summary, /repair_card_frontmatter/u)
  assert.equal(diag.remediation.length, 1)
  assert.match(diag.remediation[0], /track-a\/repeated-card\/task\.md/u)

  const fixed = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: { repair: "repair_card_frontmatter" } }))
  assert.equal(fixed.status, "ok")
  assert.equal(fixed.repaired.length, 1)
  assert.equal(matter(readFileSync(file, "utf8"), {}).data.title, "Repeated")

  const after = parseToolResult(await callTool({ deskRoot: root, name: "desk_doctor", input: {} }))
  assert.deepEqual(after.remediation, [])
})

test("#4057: desk_doctor says when a desk's Git upkeep has stopped and how to restart it", async (t) => {
  const root = makeRoot()
  t.after(() => removeTreeSync(root))
  const ago = (days) => new Date(Date.now() - days * 24 * 60 * 60_000)
  const git = (args, committed = 0) => {
    const result = spawnSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "maintenance.auto=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: ago(committed).toISOString() } })
    assert.equal(result.status, 0, result.stderr)
  }
  const doctor = () => doctorRuntime({ deskRoot: root, input: {} })
  const daysAgo = (file, days) => {
    utimesSync(path.join(root, ".git", file), ago(days), ago(days))
  }
  git(["init", "-q"])
  git(["commit", "-q", "--allow-empty", "-m", "first"], 21)
  git(["commit-graph", "write", "--reachable", "--split"])
  const chain = "objects/info/commit-graphs/commit-graph-chain"
  const lock = "objects/maintenance.lock"

  writeFileSync(path.join(root, ".git", lock), "")
  assert.equal((await doctor()).git_upkeep, undefined, "a running upkeep and a fresh graph")
  daysAgo(chain, 20)
  git(["switch", "-q", "-c", "other"])
  assert.equal((await doctor()).git_upkeep, undefined, "a desk with no newer commits needs no newer graph")

  git(["commit", "-q", "--allow-empty", "-m", "second"], 14.5)
  daysAgo(lock, 4000)
  const report = await doctor()
  assert.deepEqual(report.git_upkeep.map(({ code }) => code), ["git_maintenance_lock_dead", "git_commit_graph_old"])
  assert.match(report.summary, /5 days behind/u)
  assert.match(report.remediation.join(" "), /maintenance\.lock\.old, then run git -C .* commit-graph write --reachable --split/u)

  renameSync(path.join(root, ".git", lock), path.join(root, ".git", `${lock}.old`))
  git(["commit-graph", "write", "--reachable", "--split"])
  assert.equal((await doctor()).git_upkeep, undefined)
  daysAgo(chain, 20)
  git(["symbolic-ref", "HEAD", "refs/heads/empty"])
  assert.equal((await doctor()).git_upkeep, undefined, "no newest commit to compare with")
})

test("#4057: a Git folder that can't be read gives no upkeep findings instead of stopping desk_doctor", { skip: process.platform === "win32" }, (t) => {
  const root = makeRoot()
  t.after(() => removeTreeSync(root))
  symlinkSync(".git", path.join(root, ".git"))
  assert.deepEqual(gitUpkeepFindings(root), [])
})
