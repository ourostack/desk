// The real boot script and the real tool server, each started as its own process in a member's Crew clone, with a
// user-wide DESK pointing at the member's personal desk and no --person: both bind the clone and name the same member,
// and a write lands in the member's own desk. The clone is checked out with core.autocrlf=true, as a Windows member's
// is, so the roster has CRLF line endings. No network: gh's own hosts.yml names the signed-in account. On Windows it sits
// where gh keeps it there, under %APPDATA%\GitHub CLI with no GH_CONFIG_DIR, and `crew.js status` must agree too.

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { VERSION_CACHE_FILE } from "../../../../../plugins/desk/mcp/src/runtime/stale-desk.js"
import { indexPath, isolatedEnv, makeIsolatedHome, pluginRoot } from "../launch/_mcp_handshake.js"
import { openSession } from "../launch/_mcp_session.js"
import { removeTreeSync } from "../_remove_tree.js"

const BOOT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/session-boot.js", import.meta.url))
const CREW = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/crew.js", import.meta.url))
const ROSTER = "# Desks\n\n| alias | identity | path |\n|---|---|---|\n| pat | pat_example | desks/pat |\n| sam | sam_example | desks/sam |\n"

function git(cwd, env, ...args) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
}

async function fixture() {
  const f = await makeIsolatedHome("desk-crew-e2e-")
  // On Windows gh's config is under APPDATA (isolatedEnv sets it), found only by a lookup that ignores the name's case.
  const windows = process.platform === "win32"
  const env = isolatedEnv(f, { DESK: f.desk, ...(windows ? { GH_CONFIG_DIR: undefined, XDG_CONFIG_HOME: undefined } : { GH_CONFIG_DIR: path.join(f.root, "gh") }) })
  const ghDir = windows ? path.join(env.APPDATA, "GitHub CLI") : env.GH_CONFIG_DIR
  // The member's personal desk, named by a user-wide DESK.
  for (const dir of ["_meta", "_archive"]) mkdirSync(path.join(f.desk, dir), { recursive: true })
  // gh signed in as two accounts, one of them the member's; the other is the active one.
  mkdirSync(ghDir, { recursive: true })
  writeFileSync(path.join(ghDir, "hosts.yml"), "github.com:\n    users:\n        pat_example:\n        pat-personal:\n    user: pat-personal\n")
  writeFileSync(path.join(f.home, ".gitconfig"), "[user]\n\tname = Pat\n\temail = pat@example.test\n[core]\n\tautocrlf = true\n[init]\n\tdefaultBranch = main\n")
  // The team workspace: committed with LF, cloned with autocrlf.
  const source = path.join(f.root, "source")
  mkdirSync(path.join(source, "_meta"), { recursive: true })
  mkdirSync(path.join(source, "desks", "pat"), { recursive: true })
  mkdirSync(path.join(source, "desks", "sam"), { recursive: true })
  writeFileSync(path.join(source, "_meta", "desks.md"), ROSTER)
  writeFileSync(path.join(source, "desks", "pat", "AGENTS.md"), "# Pat\n\nPat's own rules.\n")
  writeFileSync(path.join(source, "desks", "sam", "AGENTS.md"), "# Sam\n")
  git(source, env, "init", "-q")
  git(source, env, "add", "-A")
  git(source, env, "commit", "-q", "-m", "team workspace")
  const clone = path.join(f.root, "code", "team")
  git(f.root, env, "clone", "-q", source, clone)
  return { f, env, clone: realpathSync(clone) }
}

test("a Crew session keeps the member's card across plugin loss and a release swap", { timeout: 180000 }, async () => {
  const { f, env, clone } = await fixture()
  const plugin = path.join(f.root, "plugins", "sessions", "agency-plugin-test", "desk")
  const copy = (dest) => {
    mkdirSync(path.join(dest, "mcp"), { recursive: true })
    for (const item of ["plugin.json", "mcp/index.js", "mcp/package.json", "mcp/package-lock.json", "mcp/src", "mcp/artifacts"]) {
      cpSync(path.join(pluginRoot, item), path.join(dest, item), { recursive: true })
    }
  }
  copy(plugin)
  const version = JSON.parse(readFileSync(path.join(plugin, "plugin.json"), "utf8")).version
  const task = { track: "ops", slug: "member-card" }
  const turnEnd = { kind: "no_ready_work", checked: "queue" }
  const card = path.join(clone, "desks", "pat", task.track, task.slug, "task.md")
  mkdirSync(path.dirname(card), { recursive: true })
  writeFileSync(card, "---\ntitle: Original member card\nstatus: active\n---\n")
  git(clone, env, "add", "desks/pat/ops/member-card/task.md")
  git(clone, env, "commit", "-q", "-m", "member card")
  const head = git(clone, env, "rev-parse", "HEAD")
  // A pass-through loader makes Node resolve repeat imports on disk instead of satisfying them from its URL cache.
  const offline = path.join(f.root, "offline.mjs")
  writeFileSync(offline, `
    import { register } from "node:module"
    register("data:text/javascript,export async function resolve(specifier, context, next) { return next(specifier, context) }")
    globalThis.fetch = async () => { throw new Error("offline") }
  `)
  const server = await openSession({
    command: process.execPath, args: ["--import", pathToFileURL(offline).href, path.join(plugin, "mcp", "index.js")], cwd: clone,
    env: { ...env, AGENCY_ENGINE: "copilot", DESK_RUNTIME_REFRESH_MINUTES: "0.0001" }, timeoutMs: 60000,
  })
  try {
    const ready = async (when) => server.statusUntil((p) => {
      assert.notEqual(p.write_scope?.mode, "workspace")
      if (!when(p.runtime) || p.state === "admitting") return false
      assert.equal(p.state, "ready", p.admission.summary)
      if (!p.write_scope) return false
      assert.equal(p.root.source, "host-project")
      assert.equal(realpathSync(p.root.path), clone)
      assert.deepEqual(p.write_scope, { mode: "person", person: "pat", relative_path: "desks/pat", source: "crew-roster", identity: "pat_example" })
      return true
    }, { deadlineMs: 60000 })
    const focus = async (input) => {
      const { isError, payload } = await server.call("task_focus", input)
      assert.equal(isError, false, JSON.stringify(payload))
      assert.equal(payload.status, "focused")
      assert.equal(payload.title, "Original member card")
      assert.deepEqual(payload.turn_end, input.turn_end)
    }
    await ready(() => true)
    await focus(task)
    removeTreeSync(plugin)
    await ready(runtime => runtime.plugin_manifest === "missing")
    await focus(task)
    await focus({ ...task, turn_end: turnEnd })

    // Both signed-in accounts now match. This needs the resolver's lazy GitHub import, but a local origin cannot settle the choice.
    const roster = path.join(clone, "_meta", "desks.md")
    writeFileSync(roster, ROSTER.replace("sam_example", "pat-personal"))
    const ambiguous = await server.call("task_focus", { ...task, turn_end: turnEnd })
    assert.equal(ambiguous.payload.code, "crew_member_unknown", JSON.stringify(ambiguous.payload))
    assert.equal(ambiguous.payload.member.problem, "several_accounts")
    writeFileSync(roster, ROSTER)
    await focus(task)

    const release = path.join(f.cache, "ouroboros-skills", "desk", "release-copies", version)
    copy(release)
    writeFileSync(path.join(release, ".complete.json"), JSON.stringify({ version }))
    const after = await ready(runtime => runtime.swapped_at)
    assert.equal(realpathSync(after.runtime.plugin_root), realpathSync(release))
    await focus({ turn_end: turnEnd })
    await focus(task)
    await focus({ ...task, turn_end: turnEnd })
    assert.equal((await server.call("task_focus", { ...task, slug: "absent" })).payload.code, "task_focus_check_the_track_and_slug")

    writeFileSync(roster, ROSTER.replace("pat_example", "former_example"))
    const revoked = await server.statusUntil(p => p.state === "degraded:crew_member_unknown" && p.write_scope)
    assert.equal(revoked.write_scope.mode, "read_only")
    for (const input of [task, { ...task, turn_end: turnEnd }]) {
      const refused = await server.call("task_focus", input)
      assert.equal(refused.isError, true)
      assert.equal(refused.payload.code, "crew_member_unknown")
      assert.match(refused.payload.fix, /desk_status/u)
    }
    assert.equal((await server.call("task_focus", { clear: true })).payload.status, "cleared")
    writeFileSync(roster, ROSTER)
    assert.equal((await server.call("task_focus", { turn_end: turnEnd })).payload.code, "task_focus_turn_end_needs_focus")
    assert.equal(git(clone, env, "rev-parse", "HEAD"), head)
    assert.equal(git(clone, env, "status", "--porcelain", "--untracked-files=all", "--", "desks", "ops"), "")
    assert.equal(existsSync(path.join(f.desk, "ops")), false)
  } finally {
    await server.close()
  }
})

test("boot and tool server in a Crew clone, with a user-wide DESK and no --person, bind the clone and the same member", { timeout: 180000 }, async () => {
  const { f, env, clone } = await fixture()
  if (process.platform === "win32") assert.match(readFileSync(path.join(clone, "_meta", "desks.md"), "utf8"), /\r\n/u, "checked out with CRLF")

  // The standalone CLI has no NODE_TEST_CONTEXT, so its usual test guard cannot suppress the release lookup.
  const bootEnv = { ...env, DESK_BOOT_VERSION_CHECK: "0" }
  const boot = JSON.parse(execFileSync(process.execPath, [BOOT, "--json"], { cwd: clone, env: bootEnv, encoding: "utf8", windowsHide: true, timeout: 120000 }))
  assert.equal(existsSync(path.join(resolveDeskStateDir({ env }), VERSION_CACHE_FILE)), false, "the offline Crew boot must not check the latest Desk version")
  assert.deepEqual({ path: realpathSync(boot.root.path), source: boot.root.source }, { path: clone, source: "host-project" })
  assert.deepEqual(boot.person, { alias: "pat", source: "crew-roster", identity: "pat_example", write_path: "desks/pat", problem: null })

  const crew = JSON.parse(execFileSync(process.execPath, [CREW, "status", "--repo", clone, "--identity", "pat_example"], { cwd: clone, env, encoding: "utf8", windowsHide: true, timeout: 120000 }))
  assert.deepEqual({ ready: crew.session.ready, person: crew.session.person, source: crew.session.person_source, root: realpathSync(crew.session.root) },
    { ready: true, person: boot.person.alias, source: boot.person.source, root: clone })

  const server = await openSession({ command: process.execPath, args: [indexPath], cwd: clone, env, timeoutMs: 60000 })
  try {
    const status = await server.statusUntil((payload) => payload.state !== "admitting" && payload.write_scope !== undefined, { deadlineMs: 120000 })
    assert.equal(status.state, "ready", JSON.stringify(status))
    assert.deepEqual({ root: realpathSync(status.root.path), source: status.root.source }, { root: clone, source: boot.root.source })
    assert.deepEqual(status.write_scope, { mode: "person", person: boot.person.alias, relative_path: boot.person.write_path, source: boot.person.source, identity: boot.person.identity })
    const created = await server.call("task_create", { track: "ops", slug: "first-task", title: "First task" })
    assert.equal(created.isError, false, JSON.stringify(created.payload))
    assert.equal(created.payload.path, "desks/pat/ops/first-task/task.md")
    assert.equal(existsSync(path.join(clone, "desks", "pat", "ops", "first-task", "task.md")), true)
    assert.equal(existsSync(path.join(f.desk, "ops")), false, "nothing written to the personal desk")
  } finally {
    await server.close()
  }
})
