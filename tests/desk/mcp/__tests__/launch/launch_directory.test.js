import assert from "node:assert/strict"
import childProcess, { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { awaitBoot, bootKey, bootPaths, defaultTaskBoot, withStartupBoot } from "../../../../../plugins/desk/mcp/src/runtime/startup-boot.js"
import { bootOnce, resolveBootRoot, runBootCli } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { deskStartupDirection, resolveStartupRoot } from "../../../../../plugins/desk/mcp/src/util/startup-direction.js"
import { mkTempRoot } from "../_temp_roots.js"
import { git, makeGitDesk, settled, writeActivation } from "../runtime/_admission_fixtures.js"
import { waitForProcessesGone } from "../runtime/_controller_exit.js"
import { admitInProcess, startInProcess } from "../runtime/_in_process_desk.js"
import { bootstrapPath, indexPath, isolatedEnv } from "./_mcp_handshake.js"
import { openSession } from "./_mcp_session.js"

const preload = fileURLToPath(new URL("./focus_continuity_preload.cjs", import.meta.url))
const task = { track: "ops", slug: "harbor-lights" }

async function openDesk(t, fixture, cwd, { env = {}, entry = bootstrapPath, args = [] } = {}) {
  const log = join(fixture.root, "processes.jsonl")
  const session = await openSession({
    command: process.execPath,
    args: [entry, ...args, "--publication", "deferred"],
    cwd,
    env: isolatedEnv(fixture, {
      DESK: undefined, DESK_NEWEST_RELEASE: "0", DESK_MCP_IDLE_MS: "1200", DESK_MCP_LAUNCH_CWD: join(fixture.home, "stale-proxy"),
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, DESK_TEST_PROCESS_LOG: log, ...env,
    }),
  })
  t.after(async () => {
    const { code } = await session.close()
    // A desk_status that outlives its reply on a slow machine ends the server at its 1.5 s close limit, with this error and exit code 1 (#4320). Any other failed exit fails the test.
    const slowStatus = code === 1 && /(?:^|\n)Error: .*\n(?: +at .*\n)+ +code: 'status_call_not_settled'\n\}\s+Node\.js v\S+\s*$/u.test(session.stderr())
    assert.ok(code === 0 || slowStatus, `exit code ${code}\n${session.stderr()}`)
  })
  const processes = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))
  const idle = async () => {
    const server = processes().findLast(row => row.argv1 === indexPath)
    await waitForProcessesGone([server.pid])
  }
  return { session, idle, processes }
}

const bound = (status) => settled(status) && status.root?.path
const card = (root) => readFileSync(join(root, "ops", "harbor-lights", "task.md"), "utf8")

test("startup preserves absolute host paths and anchors relative ones to the original project", async () => {
  const fixture = await makeGitDesk("desk-host-paths-")
  for (const [supplied, expected] of [[`${fixture.root}/./plugin`, `${fixture.root}/./plugin`], ["../plugin", join(fixture.root, "plugin")]]) {
    const env = isolatedEnv(fixture, { DESK_PLUGIN_ROOT: supplied, DESK_RUNTIME_CACHE_DIR: supplied, CLAUDE_PLUGIN_DATA: supplied })
    const { snapshot } = await admitInProcess({
      argv: ["--root", fixture.desk], env, cwd: fixture.home,
      runtimeInspector: null,
      runtimeImporter: async () => { throw new Error("fixture restore failed") },
    })
    assert.equal(snapshot.diagnostic.runtime.runtime_cache_path, expected)
    assert.equal(env.DESK_PLUGIN_ROOT, expected)
    assert.equal(env.CLAUDE_PLUGIN_DATA, expected)
  }
})

test("after a project disappears, a changed or missing saved destination cannot redirect a write", async (t) => {
  const fixture = await makeGitDesk("desk-lost-binding-")
  const cwd = join(fixture.root, "project")
  mkdirSync(cwd)
  const config = writeActivation(fixture)
  const original = process.env
  t.after(() => { process.env = original })
  process.env = isolatedEnv(fixture, { CLAUDE_PLUGIN_DATA: fixture.root, CLAUDE_PROJECT_DIR: cwd })
  const input = { args: {}, cwd }
  const { launchBinding } = resolveAdmissionInputs(input)
  rmdirSync(cwd)
  const resume = () => resolveAdmissionInputs({ ...input, launchBinding })
  assert.equal(resume().root.root, fixture.desk)
  writeActivation(fixture, { semantic: "unsupported" }, { root: fixture.home })
  assert.equal(resume().rootError.code, "root_unavailable")
  renameSync(config, `${config}.old`)
  assert.equal(resume().rootError.code, "root_unavailable")
})

test("a new checkout under the same name is not the desk the host opened", async () => {
  const fixture = await makeGitDesk("desk-replaced-checkout-")
  const input = { args: {}, cwd: fixture.desk, env: isolatedEnv(fixture, { DESK: undefined }) }
  const { launchBinding } = resolveAdmissionInputs(input)
  renameSync(fixture.desk, join(fixture.root, "old"))
  git(fixture.root, "clone", fixture.origin, fixture.desk)
  assert.equal(resolveAdmissionInputs({ ...input, launchBinding }).rootError.code, "root_unavailable")
})

test("a fresh child cannot downgrade a lost saved association even when the project still exists", async (t) => {
  const fixture = await makeGitDesk("desk-lost-association-")
  const config = writeActivation(fixture)
  const env = isolatedEnv(fixture, { CLAUDE_PLUGIN_DATA: fixture.root, DESK: fixture.home, DESK_NEWEST_RELEASE: "0" })
  const { launchBinding } = resolveAdmissionInputs({ cwd: fixture.root, env, args: {} })
  renameSync(config, `${config}.old`)
  const session = await startInProcess({
    argv: [], cwd: fixture.home,
    env: { ...env, DESK_MCP_LAUNCH_CWD: fixture.root, DESK_MCP_LAUNCH_BINDING: launchBinding, DESK_FOCUS_HANDOFF_TOKEN: "test" },
    handoffChannel: Object.assign(new EventEmitter(), { send(_message, done) { done() } }),
  })
  t.after(() => session.close())
  const status = await session.statusUntil(settled)
  assert.equal(status.state, "degraded:root_unavailable")
  assert.equal(status.root.path, fixture.desk)
})

async function ownerDesk() {
  const fixture = await makeGitDesk("desk-owner-idle-")
  const work = join(fixture.home, "ms-desk")
  const personal = join(fixture.home, "desk")
  const project = join(fixture.root, "project")
  renameSync(fixture.desk, work)
  git(fixture.root, "clone", fixture.origin, personal)
  writeFileSync(join(work, "_meta", "desk.json"), JSON.stringify({ repo_owners: ["team"] }))
  git(work, "add", "_meta/desk.json")
  git(work, "commit", "-m", "Associate team projects")
  git(work, "config", "user.name", "Desk Test")
  git(work, "config", "user.email", "desk-test@example.invalid")
  mkdirSync(project)
  git(project, "init")
  git(project, "remote", "add", "origin", "https://example.invalid/team/project.git")
  return { fixture, work, personal, project }
}

function removeProject(fixture, project) {
  renameSync(join(project, ".git"), join(fixture.root, "old-project.git"))
  rmdirSync(project)
}

test("a session bound by repository owner reports a malformed saved binding that appears before boot", async () => {
  const { fixture, project, work } = await ownerDesk()
  const env = isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_DATA: fixture.root })
  const { root, launchBinding } = resolveAdmissionInputs({ args: {}, cwd: fixture.home, homeDir: fixture.home, env })
  assert.equal(root.root, work)
  writeFileSync(join(fixture.root, "desk.activation.json"), "{")
  const boot = resolveBootRoot({ env, launch: { cwd: fixture.home, launchBinding } })
  assert.deepEqual([boot.status, boot.reason], ["degraded", "ACTIVATION_CONFIG_INVALID"])
})

test("the same session keeps the repository owner's desk across repeated rechecks until it is unavailable", async () => {
  const { fixture, work, project } = await ownerDesk()
  const input = { args: {}, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: project }) }
  const { launchBinding } = resolveAdmissionInputs(input)
  const resume = () => resolveAdmissionInputs({ ...input, launchBinding })
  removeProject(fixture, project)
  assert.equal(resume().root.root, work)
  mkdirSync(project)
  assert.equal(resume().root.source, "repo_owner_desk")
  renameSync(join(work, "_meta"), join(work, "old-meta"))
  assert.equal(resume().rootError.code, "root_unavailable")
  const refused = resolveBootRoot({ ...input, launch: { cwd: project, launchBinding } })
  assert.equal(refused.status, "degraded")
  assert.equal(refused.path, work)
})

// Permission bits don't stop root, and Windows ignores them.
const canLock = process.platform !== "win32" && process.getuid() !== 0

test("a session keeps the repository owner's desk while its project folder can't be opened", { skip: !canLock }, async (t) => {
  const { fixture, work, project } = await ownerDesk()
  const inner = join(project, "src")
  mkdirSync(inner)
  t.after(() => chmodSync(project, 0o700))
  for (const opened of [project, inner]) {
    const input = { args: {}, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: opened }) }
    const { launchBinding } = resolveAdmissionInputs(input)
    chmodSync(project, 0)
    const resumed = resolveAdmissionInputs({ ...input, launchBinding })
    assert.equal(resumed.rootError, undefined)
    assert.equal(resumed.root.root, work)
    assert.equal(resumed.root.source, "repo_owner_desk")
    assert.equal(resumed.root.cwd_mismatch, undefined)
    const boot = resolveBootRoot({ ...input, launch: { cwd: opened, launchBinding } })
    assert.deepEqual([boot.status, boot.path], ["ready", work])
    chmodSync(project, 0o700)
    assert.equal(resolveAdmissionInputs({ ...input, launchBinding }).root.root, work)
  }
})

test("a session that starts in a folder it can't open says which desk it uses unchecked, and never takes an outer repository's desk", { skip: !canLock }, async (t) => {
  const { fixture, work, personal, project } = await ownerDesk()
  const inner = join(project, "vendor")
  mkdirSync(inner)
  chmodSync(inner, 0)
  t.after(() => chmodSync(inner, 0o700))
  const input = (env) => ({ args: {}, cwd: fixture.home, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: inner, ...env }) })
  const start = (env, args = {}) => resolveAdmissionInputs({ ...input(env), args })
  const { root } = start()
  assert.equal(root.root, personal)
  assert.equal(root.cwd_mismatch.kind, "project_unopenable")
  assert.ok(root.cwd_mismatch.warning.includes(`cannot be opened (${inner})`))
  const named = start({ DESK: work }).root
  assert.equal(named.root, work)
  assert.equal(named.cwd_mismatch.bound_source, "env:DESK")
  assert.equal(start({}, { root: work }).root.cwd_mismatch, undefined)
  chmodSync(inner, 0o100)
  assert.equal(start().root.root, work, "a folder that can be entered but not listed still shows its owner")

  // With no desk to fall back on this is not a first run: another desk may exist, and only the project could have named it.
  chmodSync(inner, 0)
  renameSync(personal, join(fixture.root, "old-desk"))
  const { rootError } = start()
  assert.equal(rootError.code, "project_unopenable")
  assert.ok(rootError.message.includes(inner))
  const boot = resolveBootRoot(input())
  assert.deepEqual([boot.status, boot.reason, boot.path], ["degraded", "project_unopenable", null])
  const { instructions } = await bootOnce({ env: input().env, cwd: fixture.home, homeDir: fixture.home })
  assert.ok(instructions[0].includes(rootError.message))
  assert.doesNotMatch(instructions[0], /Never use a different desk/u, "naming a desk is the way on here")
  const line = deskStartupDirection(resolveStartupRoot({ env: input().env, homeDir: fixture.home, hostProjectRoot: inner }))
  assert.ok(line.startsWith(`Desk startup: no desk is bound. ${rootError.message}`))
  const session = await startInProcess({ argv: [], cwd: fixture.home, homeDir: fixture.home, env: { ...input().env, DESK_NEWEST_RELEASE: "0" } })
  t.after(() => session.close())
  const status = await session.statusUntil(settled)
  assert.equal(status.state, "degraded:root_unavailable")
  assert.ok(JSON.stringify(status).includes("Allow access to the project folder"))
})

// Deny rules work on Windows too, where permission bits don't.
const everyone = "*S-1-1-0"
function lock(t, target, { file = false } = {}) {
  const windows = process.platform === "win32"
  const icacls = (...args) => {
    const run = spawnSync("icacls", [target, ...args], { encoding: "utf8", windowsHide: true })
    assert.equal(run.status, 0, run.stdout + run.stderr)
  }
  let locked = true
  const unlock = () => {
    if (!locked) return
    locked = false
    if (windows) icacls("/remove:d", everyone)
    else chmodSync(target, file ? 0o600 : 0o700)
  }
  if (windows) icacls("/deny", `${everyone}:${file ? "" : "(OI)(CI)"}(RX)`)
  else chmodSync(target, 0)
  t.after(unlock)
  return unlock
}
const canLockGit = process.platform === "win32" || process.getuid() !== 0

function linkedWorktree(fixture, project) {
  git(project, "-c", "user.name=Desk Test", "-c", "user.email=desk-test@example.invalid", "commit", "--allow-empty", "-m", "Start")
  const linked = join(fixture.root, "linked")
  git(project, "worktree", "add", linked)
  return linked
}

test("a session keeps its desk while only the project's .git can't be opened", { skip: !canLockGit }, async (t) => {
  const { fixture, work, project } = await ownerDesk()
  const inner = join(project, "src")
  mkdirSync(inner)
  const linked = linkedWorktree(fixture, project)
  for (const [opened, desk, source, locked] of [
    [project, work, "repo_owner_desk", project],
    [inner, work, "repo_owner_desk", project],
    [linked, work, "repo_owner_desk", project],
    [work, work, "host-project", work],
  ]) {
    const input = { args: {}, cwd: fixture.home, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: opened }) }
    const { launchBinding } = resolveAdmissionInputs(input)
    const unlock = lock(t, join(locked, ".git"))
    const resumed = resolveAdmissionInputs({ ...input, launchBinding })
    assert.equal(resumed.rootError, undefined)
    assert.deepEqual([resumed.root.root, resumed.root.source, resumed.root.cwd_mismatch], [desk, source, undefined])
    const boot = resolveBootRoot({ ...input, launch: { cwd: fixture.home, launchBinding } })
    assert.deepEqual([boot.status, boot.path], ["ready", desk])
    unlock()
    assert.equal(resolveAdmissionInputs({ ...input, launchBinding }).root.root, desk)
  }
})

for (const name of ["config", "HEAD"]) {
  test(`an unreadable .git/${name} warns a new session or stops it, and keeps a running session on its desk`, { skip: !canLockGit }, async (t) => {
    const { fixture, work, personal, project } = await ownerDesk()
    const input = { args: {}, cwd: fixture.home, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: project }) }
    const running = resolveAdmissionInputs(input)
    const target = join(project, ".git", name)
    const unlock = lock(t, target, { file: true })
    const { root, launchBinding } = resolveAdmissionInputs(input)
    assert.equal(root.root, personal)
    assert.equal(root.cwd_mismatch?.kind, "project_unopenable")
    assert.ok(root.cwd_mismatch.warning.includes(target))
    assert.ok(root.cwd_mismatch.warning.includes(`reads and writes target ${personal}`))
    const resumed = resolveAdmissionInputs({ ...input, launchBinding: running.launchBinding }).root
    assert.deepEqual([resumed.root, resumed.cwd_mismatch], [work, undefined])
    renameSync(personal, join(fixture.root, "old-desk"))
    const { rootError } = resolveAdmissionInputs(input)
    assert.equal(rootError.code, "project_unopenable")
    assert.ok(rootError.message.includes(target))
    unlock()
    assert.equal(resolveAdmissionInputs({ ...input, launchBinding }).root.root, work)
  })
}

test("a running session keeps its desk if access changes during Git's owner lookup", { skip: !canLockGit }, async (t) => {
  const { fixture, work, personal, project } = await ownerDesk()
  const input = { args: {}, cwd: fixture.home, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: project }) }
  const { launchBinding } = resolveAdmissionInputs(input)
  const spawn = childProcess.spawnSync
  const deny = () => lock(t, join(project, ".git", "config"), { file: true })
  for (const fallback of [true, false]) {
    if (!fallback) renameSync(personal, join(fixture.root, "old-desk"))
    for (const when of ["before", "during", "after"]) {
      let unlock
      const lookup = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
        if (command !== "git" || !args.includes(project) || unlock) return spawn(command, args, options)
        if (when !== "after") unlock = deny()
        const result = spawn(command, args, options)
        if (when === "after") unlock = deny()
        if (when === "during") unlock()
        return result
      })
      syncBuiltinESMExports()
      try {
        const resumed = resolveAdmissionInputs({ ...input, launchBinding })
        assert.ok(unlock)
        assert.equal(resumed.root?.root, work, when)
        assert.equal(resolveAdmissionInputs({ ...input, launchBinding: resumed.launchBinding }).root.root, work, when)
        unlock()
        unlock = undefined
        const boot = resolveBootRoot({ ...input, launch: { cwd: input.cwd, launchBinding } })
        assert.deepEqual([boot.status, boot.path], ["ready", work], when)
      } finally {
        lookup.mock.restore()
        syncBuiltinESMExports()
        unlock?.()
      }
    }
  }
})

test("a session that starts where only the .git can't be opened says which desk it uses unchecked, or stops without one", { skip: !canLockGit }, async (t) => {
  const { fixture, work, personal, project } = await ownerDesk()
  // Git walks past a .git it can't open, so the repository around this one would answer for it.
  const nested = join(project, "vendor")
  mkdirSync(nested)
  git(nested, "init")
  const linked = linkedWorktree(fixture, project)
  const input = (opened) => ({ args: {}, cwd: fixture.home, homeDir: fixture.home, env: isolatedEnv(fixture, { DESK: undefined, CLAUDE_PROJECT_DIR: opened }) })
  for (const [opened, target, file] of [
    [project, join(project, ".git")],
    [nested, join(nested, ".git")],
    [nested, join(nested, ".git", "HEAD"), true],
    [linked, join(linked, ".git"), true],
    [linked, join(project, ".git", "config"), true],
    [linked, join(git(linked, "rev-parse", "--absolute-git-dir"), "HEAD"), true],
  ]) {
    const unlock = lock(t, target, { file })
    const { root, launchBinding } = resolveAdmissionInputs(input(opened))
    assert.equal(root.root, personal)
    assert.equal(root.cwd_mismatch.kind, "project_unopenable")
    assert.ok(root.cwd_mismatch.warning.includes(`The project's .git cannot be opened (${target})`), root.cwd_mismatch.warning)
    assert.equal(resolveAdmissionInputs({ ...input(opened), launchBinding }).root.cwd_mismatch.kind, "project_unopenable", "the warning stays while the .git is locked")
    unlock()
    if (opened !== nested) assert.equal(resolveAdmissionInputs({ ...input(opened), launchBinding }).root.root, work, "access restored, the project's own desk is found")
  }

  const plain = join(fixture.root, "plain")
  mkdirSync(plain)
  const withoutGit = resolveAdmissionInputs(input(plain)).root
  assert.deepEqual([withoutGit.root, withoutGit.cwd_mismatch], [personal, undefined])
  // The last one is a submodule copied into a linked worktree, whose own .git is a file. Nothing there is locked.
  for (const text of ["not a pointer", "gitdir: ../gone", `gitdir: ${join(linked, ".git", "modules", "sub")}`]) {
    writeFileSync(join(plain, ".git"), text)
    assert.equal(resolveAdmissionInputs(input(plain)).root.cwd_mismatch, undefined, text)
  }

  lock(t, join(project, ".git"))
  renameSync(personal, join(fixture.root, "old-desk"))
  const session = await startInProcess({ argv: [], cwd: fixture.home, homeDir: fixture.home, env: { ...input(project).env, DESK_NEWEST_RELEASE: "0" } })
  t.after(() => session.close())
  const status = await session.statusUntil(settled)
  assert.equal(status.state, "degraded:root_unavailable")
  assert.ok(JSON.stringify(status).includes("Allow access to the project's .git"))
})

// "running" alone can't tell a boot that hung from one that never got a process, so a timeout shows both files and processes.
function bootProcesses(paths) {
  const record = readFileSync(paths.start, "utf8")
  const { pid } = JSON.parse(record)
  const rows = `${spawnSync("ps", ["-axo", "pid,ppid,stat,etime,command"], { encoding: "utf8" }).stdout ?? ""}`.split("\n")
  return [`start record: ${record}`, ...rows.filter(row => row.trim().split(/\s+/u).slice(0, 2).includes(String(pid)))].join("\n")
}

for (const replacement of [false, true]) {
  test(`the first reply and named-task boot agree with the idle server after project ${replacement ? "replacement" : "deletion"}`, async (t) => {
    const { fixture, work, project } = await ownerDesk()
    const options = { DESK_READ_ONLY_CHILD: "1", DESK_BOOT_VERSION_CHECK: "0", CLAUDE_PROJECT_DIR: project, USER: "desk-test" }
    const env = isolatedEnv(fixture, { ...options, DESK: undefined, DESK_NEWEST_RELEASE: "0" })
    const { session, idle, processes } = await openDesk(t, fixture, project, { env: options })
    // Leave the first tool reply for the next child, so that child delivers the real session boot.
    const deadline = Date.now() + 30000
    while (!session.stderr().includes("state: ready")) {
      assert.ok(Date.now() < deadline, session.stderr())
      await session.request("ping")
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    await idle()
    removeProject(fixture, project)
    if (replacement) git(fixture.root, "clone", fixture.origin, project)
    const ask = () => session.request("tools/call", { name: "desk_status", arguments: { detail: true } })
    const first = await ask()
    const paths = bootPaths({ key: bootKey({ folder: project }), stateDir: fixture.stateDir })
    const { boot, reason } = await awaitBoot({ paths, waitMs: 30000 })
    assert.ok(boot, `${reason}\n${bootProcesses(paths)}`)
    const replies = [...first.result.content, ...(await ask()).result.content]
    assert.ok(replies.some(item => item.text.includes(boot.text.trimEnd())), "the host received the boot")
    const status = await session.statusUntil(bound)
    assert.equal(status.root.path, work)
    const child = processes().find(row => row.bootContext)
    await waitForProcessesGone([child.pid])
    const launch = JSON.parse(child.bootContext)
    const named = await defaultTaskBoot({ env, cwd: project, launch, ...task })
    const expected = `desk ${status.root.path} (bound by ${status.root.source})`
    const observed = [boot.text, named].map(text => text.split(" | ").find(part => part.startsWith("desk ")))
    assert.deepEqual(observed, [expected, expected])
    const result = await bootOnce({ env, launch, taskOnly: true, taskQuery: "ops/harbor-lights" })
    assert.equal(result.host.cwd, project)
    assert.equal(result.root.path, work)
  })
}

test("a newer runtime's named boot rechecks the saved binding without passing its context to other processes", async () => {
  const fixture = await makeGitDesk("desk-boot-binding-")
  const cwd = fixture.root
  const env = isolatedEnv(fixture, { DESK: fixture.home, USER: "desk-test" })
  const args = { activationConfig: relative(cwd, writeActivation(fixture)) }
  const { launchBinding } = resolveAdmissionInputs({ args, env, cwd })
  const launch = { cwd, args, launchBinding }
  let child
  await defaultTaskBoot({
    env, cwd, launch, ...task, script: "served.js",
    exec: (_file, [, ...argv], options, done) => {
      child = { argv, env: options.env }
      done(null, "started")
    },
  })
  const output = []
  const code = await runBootCli({ ...child, argv: [...child.argv, "--json"], io: { stdout: { write: text => output.push(text) } } })
  assert.equal(code, 0)
  const result = JSON.parse(output.join(""))
  assert.equal(result.root.path, fixture.desk)
  assert.equal(result.host.cwd, cwd)
  assert.equal(child.env.DESK_MCP_BOOT_CONTEXT, undefined)
  writeActivation(fixture, { semantic: "unsupported" }, { root: fixture.home })
  assert.equal(resolveBootRoot({ env, launch }).status, "degraded")
})

for (const mode of ["removed", "empty", "other desk", "bound desk unavailable", "detached HEAD"]) {
  test(`an idle session keeps the repository owner's desk after project cleanup: ${mode}`, async (t) => {
    const { fixture, work, personal, project } = await ownerDesk()
    const { session, idle } = await openDesk(t, fixture, project)
    const status = await session.statusUntil(bound)
    assert.equal(status.state, "ready")
    assert.equal(status.root.path, work)
    assert.equal(status.root.source, "repo_owner_desk")
    await idle()
    removeProject(fixture, project)
    if (mode === "empty") mkdirSync(project)
    if (mode === "other desk") git(fixture.root, "clone", fixture.origin, project)
    if (mode === "bound desk unavailable") renameSync(work, join(fixture.root, "previous-desk"))
    if (mode === "detached HEAD") git(work, "switch", "--detach")
    const before = card(personal)
    const result = await session.call("task_update", { ...task, note: "Final handoff." })
    assert.equal(card(personal), before)
    if (mode === "other desk") assert.equal(card(project), before)
    if (mode === "bound desk unavailable" || mode === "detached HEAD") {
      assert.equal(result.isError, true)
      assert.equal(result.payload.code, mode === "detached HEAD" ? "write_branch_detached" : "root_unavailable")
      assert.equal(card(mode === "detached HEAD" ? work : join(fixture.root, "previous-desk")), before)
    } else {
      assert.equal(result.payload.status, "updated", JSON.stringify(result.payload))
      assert.match(card(work), /Final handoff\./u)
    }
  })
}

test("a relative Claude binding outranks DESK and a replacement project, and its policy is checked again", async (t) => {
  const fixture = await makeGitDesk("desk-relative-claude-")
  writeActivation(fixture)
  const cwd = join(fixture.root, "project")
  mkdirSync(cwd)
  const { session, idle } = await openDesk(t, fixture, cwd, { env: { DESK: fixture.home, CLAUDE_PLUGIN_DATA: "..", CLAUDE_PROJECT_DIR: cwd, DESK_AUTO_BOOT: "0" } })
  const status = await session.statusUntil(bound)
  assert.equal(status.root.source, "activation-config")
  assert.equal(status.root.path, fixture.desk)
  await idle()
  rmdirSync(cwd)
  git(fixture.root, "clone", fixture.origin, cwd)
  writeActivation(fixture, { semantic: "unsupported", write_authority: "person" })
  const answer = await session.call("task_update", { ...task, note: "Do not write." })
  assert.equal(answer.isError, true)
  assert.equal(answer.payload.code, "authority_invalid")
  assert.doesNotMatch(card(fixture.desk) + card(cwd), /Do not write/u)
})

test("a Node selected from a relative PATH runs after the proxy releases its launch folder", { skip: process.platform === "win32" }, async (t) => {
  const fixture = await makeGitDesk("desk-relative-node-")
  const bin = join(fixture.root, "tools", "bin")
  mkdirSync(bin, { recursive: true })
  const marker = join(fixture.root, "node-started")
  const executable = join(bin, "node")
  writeFileSync(executable, `#!/bin/sh\nif [ "$1" = "-e" ]; then echo "v99.0.0 999"; exit 0; fi\necho launched > ${JSON.stringify(marker)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`)
  chmodSync(executable, 0o755)
  const { session } = await openDesk(t, fixture, fixture.root, { env: { PATH: "tools/bin:/usr/bin:/bin", DESK: fixture.desk } })
  // The proxy answers the handshake before it starts a server, so a call is what shows the server ran.
  await session.call("desk_status")
  assert.equal(existsSync(marker), true, session.stderr())
})

test("the first reply and both task route checks keep the original launch folder", async () => {
  const cwd = await mkTempRoot("desk-launch-route-")
  const folders = []
  const call = withStartupBoot({
    cwd, stateDir: cwd, env: { COPILOT_AGENT_SESSION_ID: "test" }, allowInTest: true,
    callTool: async () => ({ content: [] }),
    start: ({ folder }) => folders.push(folder),
  })
  await call({ name: "desk_status" })
  await defaultTaskBoot({
    env: {}, cwd, ...task, script: "served.js",
    exec: (_file, _args, options, done) => { folders.push(options.cwd); done(new Error("script gone")) },
    bootFn: ({ cwd }) => { folders.push(cwd); return null },
    waitMs: 20,
  })
  assert.deepEqual(folders, [cwd, cwd, cwd])
})

test("a proxy child keeps the saved binding ahead of the launch folder and respects read-only mode", async (t) => {
  const fixture = await makeGitDesk("desk-proxy-binding-")
  const env = isolatedEnv(fixture, {
    DESK_NEWEST_RELEASE: "0",
    DESK_MCP_LAUNCH_CWD: fixture.desk,
    DESK_RUNTIME_CACHE_DIR: "../runtime-cache",
    DESK_FOCUS_HANDOFF_TOKEN: "test",
  })
  const session = await startInProcess({
    argv: ["--activation-config", relative(fixture.desk, writeActivation(fixture)), "--degraded", "identity_unavailable"],
    cwd: fixture.root,
    env,
    handoffChannel: Object.assign(new EventEmitter(), { send(_message, done) { done() } }),
  })
  t.after(() => session.close())
  const status = await session.statusUntil(settled)
  assert.equal(status.state, "degraded:identity_unavailable", JSON.stringify(status))
  assert.equal(status.root.path, fixture.desk)
  assert.equal(status.root.source, "activation-config")
  const result = await session.call("task_update", { ...task, status: "cancelled" })
  assert.equal(result.isError, true)
  assert.equal(result.payload.code, "identity_unavailable")
  assert.match(readFileSync(join(fixture.desk, "ops", "harbor-lights", "task.md"), "utf8"), /^status: active$/mu)
})

test("a server whose input has just closed still answers the idle proxy's question for its focus (#4115)", async () => {
  const fixture = await makeGitDesk("desk-late-question-")
  const sent = []
  const channel = Object.assign(new EventEmitter(), { send(message, done) { sent.push(message); done?.() } })
  const session = await startInProcess({
    argv: [], cwd: fixture.desk,
    env: isolatedEnv(fixture, { DESK: fixture.desk, DESK_NEWEST_RELEASE: "0", DESK_FOCUS_HANDOFF_TOKEN: "test" }),
    handoffChannel: channel,
  })
  const closing = session.close()
  // Ticks run before the event loop turns: the server sees its input end, and the question already waiting comes next.
  for (let tick = 0; tick < 100; tick += 1) await new Promise((resolve) => process.nextTick(resolve))
  channel.emit("message", { desk: "focus-handoff", v: 1, token: "test", op: "snapshot", id: 7 })
  await closing
  assert.equal(sent.find((message) => message.op === "snapshot-result")?.id, 7)
})

test("a server that can't record its task_updates says so and leaves the idle proxy unable to call one not saved (#4405)", async (t) => {
  const fixture = await makeGitDesk("desk-no-late-saves-")
  const stateHome = join(fixture.root, "state")
  mkdirSync(stateHome)
  writeFileSync(join(stateHome, "late-saves"), "a file where the folder goes")
  const sent = []
  const stderr = []
  const session = await startInProcess({
    argv: [], cwd: fixture.desk, stateHome,
    env: isolatedEnv(fixture, { DESK: fixture.desk, DESK_NEWEST_RELEASE: "0", DESK_MCP_LAUNCH_CWD: fixture.desk, DESK_FOCUS_HANDOFF_TOKEN: "test", DESK_MCP_ANSWERS: "1" }),
    stderr: { write: (text) => { stderr.push(String(text)); return true } },
    handoffChannel: Object.assign(new EventEmitter(), { send(message, done) { sent.push(message); done?.() } }),
  })
  t.after(() => session.close())
  await session.statusUntil(settled)
  assert.equal(sent.some((message) => message.op === "updates"), false)
  assert.match(stderr.join(""), /could not use .*late-saves, so what a late task_update saved is remembered only while this server runs/u)
})

test("a server stuck in its first step asks the idle proxy for a new one, after the longer limit a second replacement gets (#4199)", async (t) => {
  const fixture = await makeGitDesk("desk-stalled-start-")
  const sent = []
  const step = Promise.withResolvers()
  const calls = [["a-call", Date.now() + 60 * 60_000]]
  const session = await startInProcess({
    argv: [], cwd: fixture.desk,
    env: isolatedEnv(fixture, { DESK: fixture.desk, DESK_NEWEST_RELEASE: "0", DESK_MCP_LAUNCH_CWD: fixture.desk, DESK_FOCUS_HANDOFF_TOKEN: "test", DESK_MCP_STALLS: "1", DESK_MCP_OWED: JSON.stringify({ start: 0, calls }) }),
    offload: () => step.promise,
    handoffChannel: Object.assign(new EventEmitter(), { send(message, done) { sent.push(message); done() } }),
  })
  t.after(() => { step.reject(new Error("the test is over")); return session.close() })
  const asked = () => sent.filter((message) => message.op === "stalled")
  await session.statusUntil((status) => status.phase_since || status.admission?.phase_since)
  const now = Date.now
  let ahead = 19 * 60_000
  t.mock.method(Date, "now", () => now() + ahead)
  await session.call("desk_status")
  assert.deepEqual(asked(), [])
  ahead = 21 * 60_000
  await session.call("desk_status")
  const [{ owed, ...request }, ...more] = asked()
  assert.deepEqual([request, more, owed.calls], [{ desk: "focus-handoff", v: 1, token: "test", op: "stalled" }, [], calls], "the call the last server owed goes to the next one too")
  assert.ok(owed.start > Date.now(), "the new server is kept for the start somebody was told about")
})

for (const entry of [indexPath, bootstrapPath]) {
  const idle = entry === bootstrapPath
  test(`${idle ? "the idle proxy" : "the running server"} closes a task after the launch folder is removed`, async (t) => {
    const fixture = await makeGitDesk("desk-launch-folder-")
    git(fixture.desk, "config", "user.name", "Desk Test")
    git(fixture.desk, "config", "user.email", "desk-test@example.invalid")
    const cwd = join(fixture.root, "project")
    mkdirSync(cwd)
    const { session, idle: waitForIdle, processes } = await openDesk(t, fixture, cwd, { entry, args: ["--root", "../desk", "--activation-config", writeActivation(fixture)] })
    const status = await session.statusUntil(bound)
    assert.equal(status.state, "ready", JSON.stringify(status))
    assert.equal(status.root.path, fixture.desk)
    assert.equal(status.root.source, "explicit-root")
    if (idle) await waitForIdle()
    rmdirSync(cwd)
    const update = await session.call("task_update", { ...task, status: "cancelled", note: "The ferry no longer runs." })
    assert.equal(update.isError, false, JSON.stringify(update.payload))
    assert.equal(update.payload.status, "updated", JSON.stringify(update.payload))
    const archived = await session.call("task_archive", task)
    if (process.platform === "win32") {
      const server = processes().findLast(row => row.argv1 === indexPath)
      assert.equal(server.architecture, process.env.PROCESSOR_ARCHITECTURE, "the archiving server must inherit the host's processor architecture")
    }
    assert.equal(archived.isError, false, JSON.stringify(archived.payload))
    assert.equal(archived.payload.status, "archived", JSON.stringify(archived.payload))
    assert.equal(existsSync(join(fixture.desk, "ops", "harbor-lights", "task.md")), false)
    const card = readFileSync(join(fixture.desk, "ops", "_archive", "harbor-lights", "task.md"), "utf8")
    assert.match(card, /^status: cancelled$/mu)
    assert.match(card, /The ferry no longer runs\./u)
  })
}
