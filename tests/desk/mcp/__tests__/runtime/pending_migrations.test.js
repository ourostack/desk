import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { resolveBash } from "../../../../../plugins/desk/mcp/src/util/bash.js"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import {
  MIGRATION_BUDGET_MS,
  migrationCommand,
  currentFolder,
  migrationLine,
  parseMigration,
  pendingMigrations,
  readMigrations,
  runBlock,
  runMigrationCli,
  shellQuote,
  startupMigrationLine,
  runnableRoot,
} from "../../../../../plugins/desk/mcp/src/runtime/pending-migrations.js"
import { removeTreeSync } from "../_remove_tree.js"

const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../plugins/desk/mcp")
const deskPluginRoot = path.resolve(mcpRoot, "..")
import { migrationLine as bootMigrationLine } from "../../../../../plugins/desk/hooks/lib/boot-checks.cjs"

function migrationText({ id, safety = "safe", restart = false, agent = null, detect = "exit 0", check = "exit 0", migrate = "exit 0", announce = "Done.", description = "a test migration" }) {
  return [
    "---",
    `id: ${id}`,
    `description: ${description}`,
    ...(safety === null ? [] : [`safety: ${safety}`]),
    `needs_restart: ${restart}`,
    ...(agent === null ? [] : [`agent_work: ${agent}`]),
    "---",
    "",
    "## Detect",
    "",
    "```bash",
    detect,
    "```",
    "",
    "## Safety check",
    "",
    "```bash",
    check,
    "```",
    "",
    "## Migrate",
    "",
    "```bash",
    migrate,
    "```",
    "",
    "## Announce",
    "",
    announce,
    "",
  ].join("\n")
}

async function plugin(migrations) {
  const root = realpathSync(await mkTempRoot("desk-pending-migrations-"))
  mkdirSync(path.join(root, "migrations"))
  mkdirSync(path.join(root, "mcp", "scripts"), { recursive: true })
  writeFileSync(path.join(root, "mcp", "scripts", "migrations.js"), "")
  for (const options of migrations) writeFileSync(path.join(root, "migrations", `${options.id}.md`), migrationText(options))
  return root
}

function io() {
  const out = { stdout: "", stderr: "" }
  return { out, io: { stdout: { write: (text) => { out.stdout += text } }, stderr: { write: (text) => { out.stderr += text } } } }
}

// ── Parsing ──────────────────────────────────────────────────────────────

test("parseMigration reads the frontmatter, the three bash blocks and Announce, and rejects any other shape", () => {
  const parsed = parseMigration(migrationText({ id: "05-x", agent: true, detect: "exit 3", announce: "Line one." }).replace(/\n/gu, "\r\n"), "05-x")
  assert.deepEqual(parsed, {
    id: "05-x",
    description: "a test migration",
    safety: "safe",
    needsRestart: false,
    agentWork: true,
    blocks: { Detect: "exit 3", "Safety check": "exit 0", Migrate: "exit 0", Announce: "Line one." },
  })
  assert.equal(parseMigration("no frontmatter", "05-x"), null)
  assert.equal(parseMigration(migrationText({ id: "05-x" }), "06-y"), null, "the id must match the file name")
  assert.equal(parseMigration(migrationText({ id: "05-x" }).replace("```bash\nexit 0\n```\n\n## Migrate", "exit 0\n\n## Migrate"), "05-x"), null, "a block must be fenced bash")
  assert.equal(parseMigration(migrationText({ id: "05-x" }).replace("## Announce\n\nDone.\n", "## Notes\n\nDone.\n"), "05-x"), null, "Announce is required")
  const bare = parseMigration("---\nid: 05-x\nnot a key line\n---\n" + migrationText({ id: "05-x" }).split("---\n")[2], "05-x")
  assert.equal(bare.description, "")
  assert.equal(bare.safety, "")
  assert.equal(bare.needsRestart, false)
  assert.equal(bare.agentWork, false)
})

test("readMigrations lists well-formed migrations in id order and leaves out everything else", async () => {
  const root = await plugin([{ id: "02-second" }, { id: "01-first" }])
  writeFileSync(path.join(root, "migrations", "README.md"), "not a migration")
  writeFileSync(path.join(root, "migrations", "03-broken.md"), "---\nid: 03-broken\n---\n")
  mkdirSync(path.join(root, "migrations", "04-a-folder.md"))
  assert.deepEqual(readMigrations(root).map((migration) => [migration.id, path.basename(migration.file)]), [["01-first", "01-first.md"], ["02-second", "02-second.md"]])
  assert.deepEqual(readMigrations(path.join(root, "nowhere")), [])
})

test("Desk's own migrations all parse", () => {
  const ids = readMigrations(deskPluginRoot).map((migration) => migration.id)
  assert.ok(ids.includes("02-tidy-desk"))
  assert.equal(readMigrations(deskPluginRoot).find((migration) => migration.id === "02-tidy-desk").agentWork, true)
})

test("Desk's own migration blocks never put a backslash before a double quote or a double quote inside single quotes, which Windows garbles on bash's command line", () => {
  // runBlock runs a block from a file now, but a block an older Desk passes as `-c <block>` is garbled on Windows by either pair, so neither comes back.
  for (const migration of readMigrations(deskPluginRoot)) {
    for (const [name, block] of Object.entries(migration.blocks)) {
      assert.equal(/\\"/u.test(block), false, `${migration.id} ${name}`)
      assert.equal(/'"'/u.test(block), false, `${migration.id} ${name}: a double quote inside single quotes is garbled the same way`)
    }
  }
})

test("the real tidy instructions finish on the selected bash and preserve literal text and expanded commands", async () => {
  const { blocks } = readMigrations(deskPluginRoot).find((migration) => migration.id === "02-tidy-desk")
  const root = await mkTempRoot("desk-tidy-instructions-")
  const report = "track_missing_scope: billing-disputes"
  // Only the report is controlled: execute the shipped instruction block, including its shell expansions.
  const reporter = 'node() { printf \'%s\\n\' "$TIDY_TEST_REPORT"; }\n'
  const pluginRoot = '/fixture/plugin "quoted" $literal `uname` %s\\n'
  const toolsRoot = '/fixture/desk "quoted" $literal `uname` %s\\n'
  for (const person of ["", 'fixture "person" $USER %s']) {
    const result = await runBlock(reporter + blocks.Migrate, {
      env: { ...process.env, DESK_PLUGIN_ROOT: pluginRoot, DESK_TOOLS_ROOT: toolsRoot, DESK_TOOLS_PERSON: person, TIDY_TEST_REPORT: report },
      cwd: root, timeoutMs: 10_000, outputChars: Infinity,
    })
    assert.equal(result.timedOut, false, "the instructions must not block before their reader starts")
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, "")
    assert.ok(result.stdout.startsWith(`${report}\n\nTidy this desk now, as ordinary work in this session.`))
    const flags = ` --root '${toolsRoot}'${person ? ` --person '${person}'` : ""}`
    assert.ok(result.stdout.includes(`run: node '${pluginRoot}/mcp/scripts/tidy-status.js' --defer '<one-line reason>'${flags}\n`))
    assert.ok(result.stdout.includes(`with: node '${pluginRoot}/mcp/scripts/tidy-status.js' --write-record${flags}\n`))
    assert.ok(result.stdout.includes('in the form "<what belongs>; not <what doesn\'t>".'))
    assert.ok(result.stdout.includes("a bare `git add -A`"))
    assert.ok(result.stdout.includes("the trailer `Desk-Tidy: true`"))
    assert.ok(result.stdout.endsWith("a hand git commit skips Desk's checks on them.\n"))
  }
})

test("the real tidy instructions leave a held report alone and print no steps", async () => {
  const { blocks } = readMigrations(deskPluginRoot).find((migration) => migration.id === "02-tidy-desk")
  const root = await mkTempRoot("desk-tidy-held-instructions-")
  const result = await runBlock('node() { printf \'%s\\n\' "I left my desk untidied for now."; return 1; }\n' + blocks.Migrate, {
    env: { ...process.env, DESK_PLUGIN_ROOT: "/fixture/plugin" }, cwd: root, timeoutMs: 10_000, outputChars: Infinity,
  })
  assert.deepEqual(result, { status: 0, stdout: "I left my desk untidied for now.\n", stderr: "", timedOut: false, unavailable: false })
})

test("the tidy commit and its revert both go through desk_save tidy, which adds the Desk-Tidy trailer", () => {
  const text = readMigrations(deskPluginRoot).find((migration) => migration.id === "02-tidy-desk").blocks.Migrate
  const step7 = text.slice(text.indexOf("\n7. Check, record and commit."), text.indexOf("\nThen send the Announce line"))
  const revert = text.slice(text.indexOf("If the human objects"))
  for (const [label, part] of [["step 7", step7], ["the revert", revert]]) {
    assert.ok(part.length > 100, label)
    assert.match(part, /desk_save \(tidy: true/u, label)
  }
  // The quoted instruction argument escapes each backtick; the agent reads `Desk-Tidy: true`.
  assert.match(step7, /desk_save ends it with the trailer \\`Desk-Tidy: true\\`/u)
  assert.equal(text.split("Desk-Tidy: true").length - 1, 1, "the tool adds the trailer, so the text names it once")
})

// ── Running blocks ───────────────────────────────────────────────────────

const noBash = (command, args, options) => spawn("/nonexistent/bash", args, options)

test("runBlock reports the exit, the output, a timeout that kills the whole block, and a missing bash", async () => {
  const ran = await runBlock("echo out; echo err >&2; exit 4", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000 })
  assert.deepEqual(ran, { status: 4, stdout: "out\n", stderr: "err\n", timedOut: false, unavailable: false })
  const root = await mkTempRoot("desk-pending-block-")
  const marker = path.join(root, "grandchild.pid")
  const slow = await runBlock(`sleep 30 & echo $! > ${shellQuote(marker)}; wait`, { env: process.env, cwd: root, timeoutMs: 5_000 })
  assert.equal(slow.timedOut, true)
  assert.equal(slow.status, null)
  assert.equal(slow.unavailable, false)
  const grandchild = Number(execFileSync("cat", [marker], { encoding: "utf8" }).trim())
  await new Promise((resolve) => setTimeout(resolve, 100))
  // Windows has no process groups, so runBlock kills the block itself there (the last assertion below) and a grandchild it started can outlive it. That is a known limit of the product, so the grandchild check runs where groups exist.
  if (process.platform !== "win32") assert.throws(() => process.kill(grandchild, 0), { code: "ESRCH" }, "the block's own children are killed with it")
  const missing = await runBlock("exit 0", { env: process.env, cwd: process.cwd(), timeoutMs: 0.2, spawn: noBash })
  assert.deepEqual(missing, { status: null, stdout: "", stderr: "", timedOut: false, unavailable: true })
  const windows = await runBlock("sleep 5", { env: process.env, cwd: process.cwd(), timeoutMs: 200, platform: "win32", bash: "bash" })
  assert.equal(windows.timedOut, true, "without process groups the block itself is killed")
  // A block that exits between its timer and its close event is not killed twice.
  const gone = await runBlock("sleep 1", { env: process.env, cwd: process.cwd(), timeoutMs: 100, spawn: (command, args, options) => Object.defineProperty(spawn(command, args, options), "pid", { value: 2 ** 22 + 12345 }) })
  assert.equal(gone.timedOut, true)
  const chatty = await runBlock("yes | head -c 100000", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000 })
  assert.ok(chatty.stdout.length < 100_000, "output is kept bounded")
})

test("runBlock runs the block with the bash it is given, which on Windows defaults to the one resolveBash finds, never the WSL relay", async () => {
  const seen = []
  const spy = (command, args, options) => { seen.push(command); return spawn("bash", args, options) }
  await runBlock("exit 0", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: spy, bash: "C:\\Git\\bin\\bash.exe" })
  await runBlock("exit 0", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: spy })
  await runBlock("exit 0", { env: {}, cwd: process.cwd(), timeoutMs: 10_000, spawn: spy })
  assert.deepEqual(seen, ["C:\\Git\\bin\\bash.exe", resolveBash(), resolveBash()])
})

test("runBlock runs the block from a file, never as a command-line argument Windows would garble, and leaves no file behind", async () => {
  const runs = []
  const spy = (command, args, options) => { runs.push({ args, block: readFileSync(args[0], "utf8"), mode: statSync(args[0]).mode & 0o777 }); return spawn("bash", args, options) }
  const block = `q='"'; printf '%s' "say $q\\"hi\\"$q it's done"`
  const ran = await runBlock(block, { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: spy })
  assert.equal(ran.status, 0)
  assert.equal(ran.stdout, `say ""hi"" it's done`)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].args.length, 1, "only the file path reaches bash's command line")
  assert.equal(runs[0].block, block)
  if (process.platform !== "win32") assert.equal(runs[0].mode, 0o600, "the file is private to its owner")
  assert.equal(existsSync(path.dirname(runs[0].args[0])), false, "the block's file is removed once bash exits")
  const failed = await runBlock("exit 0", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: (command, args) => { runs.push({ args }); return spawn(path.join(path.dirname(args[0]), "no-such-bash"), [], {}) } })
  assert.equal(failed.unavailable, true)
  assert.equal(existsSync(path.dirname(runs[1].args[0])), false, "and when bash cannot start")
})

// Test the cleanup callbacks with one native launcher. Git Bash can still be starting sleep.exe when the timeout fires.
// The Windows child.pid test below exercises a real shell and its descendant.
const runWindowsTimeout = ({ spawn: launch = spawn, ...options }) => runBlock("setTimeout(() => {}, 30_000)", {
  env: process.env, cwd: process.cwd(), platform: "win32", bash: process.execPath, ...options,
  // Node's coverage loader rejects a .sh entry point. Pass the fixture's JavaScript directly.
  spawn: (command, [file], opts) => launch(command, ["-e", readFileSync(file, "utf8")], opts),
})
const processAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
// End the process with the real taskkill on Windows. Only the timing of its report is controlled.
const fakeTaskkill = (schedule) => (file, args, options, callback) => {
  const pid = Number(args[1])
  let error = null
  try {
    if (process.platform === "win32") execFileSync(file, args, { windowsHide: true, stdio: "ignore" })
    else process.kill(pid, "SIGKILL")
  } catch (killed) {
    // taskkill fails when the tree is already gone, which is not a refusal.
    if (process.platform !== "win32" || processAlive(pid)) error = killed
  }
  schedule(() => callback(error, "", ""))
  return {}
}

test("a timed-out Windows block whose tree cleanup is confirmed resolves as timed out, with no cleanup note", async () => {
  for (const late of [false, true]) {
    const seen = []
    const order = []
    let child
    const taskkill = fakeTaskkill((report) => {
      const confirm = () => { order.push("report"); report() }
      if (late) child.once("close", () => setImmediate(confirm))
      else process.nextTick(confirm)
    })
    const result = await runWindowsTimeout({
      timeoutMs: 200,
      spawn: (...args) => {
        child = spawn(...args)
        return child.once("close", () => order.push("close"))
      },
      execFile: (file, args, options, callback) => { seen.push(args); return taskkill(file, args, options, callback) },
    })
    assert.deepEqual(result, { status: null, stdout: "", stderr: "", timedOut: true, unavailable: false })
    assert.deepEqual(seen, [["/PID", String(child.pid), "/T", "/F"]])
    assert.deepEqual(order, late ? ["close", "report"] : ["report", "close"])
  }
})

test("a Windows tree cleanup that is slow, refused or cannot start resolves as timed out with an unqualified note, and never rejects", async () => {
  const unqualified = { status: null, stdout: "", stderr: "", timedOut: true, unavailable: false, cleanup: "unqualified" }
  // The budget runs out first; the late result must change nothing.
  const slow = await runWindowsTimeout({ timeoutMs: 50, treeBudgetMs: 100, execFile: fakeTaskkill((report) => setTimeout(report, 300)) })
  assert.deepEqual(slow, unqualified)
  const refused = (file, args, options, callback) => {
    process.nextTick(callback, new Error("Access is denied."), "", "")
    return {}
  }
  assert.deepEqual(await runWindowsTimeout({ timeoutMs: 100, execFile: refused }), unqualified)
  const cannotStart = () => { throw new Error("spawn EINVAL") }
  assert.deepEqual(await runWindowsTimeout({ timeoutMs: 100, execFile: cannotStart }), unqualified)
})

test("a read-only caller stops waiting for a slow Windows tree cleanup after its own wait, well before the cleanup's budget", async () => {
  const started = performance.now()
  const result = await runWindowsTimeout({ timeoutMs: 50, treeBudgetMs: 30_000, treeWaitMs: 100, execFile: fakeTaskkill((report) => setTimeout(report, 2_000)) })
  assert.deepEqual(result, { status: null, stdout: "", stderr: "", timedOut: true, unavailable: false, cleanup: "unqualified" })
  assert.ok(performance.now() - started < 1_000, "the result did not wait for the 2 s cleanup")
})

test("taskkill runs from the Windows folder named by SystemRoot, or from C:\\Windows when that is missing or not absolute", async () => {
  const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
  const files = []
  const recording = (file, args, options, callback) => { files.push(file); process.nextTick(callback, new Error("recorded"), "", ""); return {} }
  // Only the parent looks up taskkill. The child needs the actual Windows folders to start.
  const lookup = { env: { ...process.env }, timeoutMs: 100, execFile: recording }
  try {
    delete process.env.windir
    process.env.SystemRoot = "D:\\Windows"
    await runWindowsTimeout(lookup)
    process.env.SystemRoot = "relative"
    await runWindowsTimeout(lookup)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  assert.deepEqual(files, ["D:\\Windows\\System32\\taskkill.exe", "C:\\Windows\\System32\\taskkill.exe"])
})

test("a block file that cannot be removed after the run does not fail the run", { skip: process.platform === "win32" }, async () => {
  // The block makes its own folder read-only, so removing the file after the run is refused.
  const folders = []
  const spy = (command, args, options) => { folders.push(path.dirname(args[0])); return spawn("bash", args, options) }
  try {
    const run = await runBlock('chmod 500 "$(dirname "$0")"; echo done', { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: spy })
    assert.deepEqual(run, { status: 0, stdout: "done\n", stderr: "", timedOut: false, unavailable: false })
  } finally {
    for (const folder of folders) {
      chmodSync(folder, 0o700)
      removeTreeSync(folder)
    }
  }
})

test("on Windows a block longer than the command-line limit runs intact from its file", { skip: process.platform !== "win32" }, async () => {
  // 40 KB, past the 32 KB limit that a `-c` argument is cut at.
  const payload = "0123456789".repeat(4_000)
  const run = await runBlock(`printf '%s' '${payload}'`, { env: process.env, cwd: process.cwd(), timeoutMs: 20_000, outputChars: Infinity })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, payload)
})

test("on Windows a timed-out block resolves as timed out, and the child process it started is gone afterwards", { skip: process.platform !== "win32", timeout: 60_000 }, async () => {
  const root = await mkTempRoot("desk-pending-tree-")
  const marker = path.join(root, "child.pid")
  // The node process is a child of the block's shell, so only ending the whole tree stops it.
  const block = `node -e "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)" ${shellQuote(marker.replace(/\\/gu, "/"))}`
  const run = await runBlock(block, { env: process.env, cwd: root, timeoutMs: 10_000 })
  assert.deepEqual(run, { status: null, stdout: "", stderr: "", timedOut: true, unavailable: false })
  const pid = Number(readFileSync(marker, "utf8"))
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.fail(`process ${pid} is still running`)
})

const RELAY_ERROR = "<3>WSL (9 - Relay) ERROR: CreateProcessCommon:818: execvpe(/bin/bash) failed: No such file or directory"
const relaySpawn = (stream, text, code = 1) => () => spawn(process.execPath, ["-e", `process.${stream}.write(${JSON.stringify(text)}); process.exit(${code})`], { stdio: ["ignore", "pipe", "pipe"] })

test("runBlock without a usable bash (relay only, bash is null) is unavailable and spawns nothing", async () => {
  const run = await runBlock("exit 0", { env: {}, cwd: process.cwd(), timeoutMs: 1000, bash: null, spawn: () => assert.fail("must not spawn") })
  assert.deepEqual(run, { status: null, stdout: "", stderr: "", timedOut: false, unavailable: true })
})

test("a relay failure on stderr or stdout makes the block unavailable, but only when it failed", async () => {
  for (const [stream, text] of [["stderr", RELAY_ERROR], ["stdout", `Das Windows-Subsystem fuer Linux hat keine Distribution\n${RELAY_ERROR}`]]) {
    const run = await runBlock("x", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: relaySpawn(stream, text) })
    assert.equal(run.unavailable, true, stream)
    assert.equal(run.status, 1)
  }
  const fine = await runBlock("x", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: relaySpawn("stdout", "execvpe(x) failed is just text", 0) })
  assert.equal(fine.unavailable, false)
  const plain = await runBlock("x", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: relaySpawn("stdout", "no", 1) })
  assert.equal(plain.unavailable, false)
})

test("relay detection does not read the localized sentence: only the relay's debug line counts, so a Detect that exits 1 is still 'not needed'", async () => {
  for (const text of ["Windows Subsystem for Linux has no installed distributions.", "Das Windows-Subsystem fuer Linux hat keine installierten Distributionen."]) {
    const run = await runBlock("x", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, spawn: relaySpawn("stdout", text) })
    assert.equal(run.unavailable, false)
  }
})

const RELAYS = ["C:\\Windows\\System32\\bash.exe", "c:\\WINDOWS\\Sysnative\\bash.exe", "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe"]
const viaRelay = (bash, spawnFn) => runBlock("x", { env: process.env, cwd: process.cwd(), timeoutMs: 10_000, bash, spawn: spawnFn })

test("a WSL relay chosen by path that fails with no output is unavailable, whatever language it speaks (no distro prints only a localized sentence on stderr)", async () => {
  for (const bash of RELAYS) {
    const run = await viaRelay(bash, relaySpawn("stderr", "Das Windows-Subsystem fuer Linux hat keine installierten Distributionen."))
    assert.equal(run.unavailable, true, bash)
    assert.equal(run.status, 1)
    assert.equal((await viaRelay(bash, relaySpawn("stdout", "", 1))).unavailable, true, `${bash}: silent exit 1`)
    assert.equal((await viaRelay(bash, relaySpawn("stdout", RELAY_ERROR, 1))).unavailable, true, `${bash}: execvpe line`)
  }
})

test("a WSL relay with a working distro still gives a real result: exit 0, or a non-zero exit with real stdout", async () => {
  for (const bash of RELAYS) {
    assert.equal((await viaRelay(bash, relaySpawn("stdout", "", 0))).unavailable, false, `${bash}: exit 0`)
    const real = await viaRelay(bash, relaySpawn("stdout", "held: waiting", 1))
    assert.equal(real.unavailable, false, `${bash}: real stdout`)
    assert.equal(real.stdout, "held: waiting")
  }
})

test("a bash that is not the relay and exits 1 with no output is a real Detect result", async () => {
  assert.equal((await viaRelay("C:\\Program Files\\Git\\bin\\bash.exe", relaySpawn("stdout", "", 1))).unavailable, false)
})

test("the bash hint names Git for Windows only on Windows, in both lines", async () => {
  const entry = [{ id: "09-x", state: "bash_unavailable" }]
  assert.match(migrationLine(entry, "/p", "win32"), /\(on Windows, install Git for Windows; the WSL bash\.exe with no distro cannot run Desk's scripts\)/u)
  for (const platform of ["darwin", "linux"]) {
    const line = migrationLine(entry, "/p", platform)
    assert.match(line, /bash could not run \(install bash\)/u)
    assert.doesNotMatch(line, /Git for Windows|WSL/u)
  }
  assert.match(migrationLine(entry, "/p"), process.platform === "win32" ? /Git for Windows/u : /install bash/u, "defaults to the running platform")
  const root = await plugin([{ id: "09-x", detect: "exit 1" }])
  const down = relaySpawn("stderr", RELAY_ERROR)
  const options = { pluginRoot: root, env: process.env, cwd: root, budgetMs: 10_000, spawn: down }
  assert.match(await startupMigrationLine({ ...options, platform: "win32" }), /install Git for Windows/u)
  assert.doesNotMatch(await startupMigrationLine({ ...options, platform: "linux" }), /Git for Windows/u)
})

test("a Detect that could not run is shown at startup by name, never read as not needed (hook path)", async () => {
  const root = await plugin([{ id: "09-x", detect: "exit 1" }])
  const spawnRelay = relaySpawn("stderr", RELAY_ERROR)
  const pending = await pendingMigrations({ pluginRoot: root, env: process.env, cwd: root, budgetMs: 10_000, spawn: spawnRelay })
  assert.deepEqual(pending, [{ id: "09-x", state: "bash_unavailable" }])
  const line = migrationLine(pending, root)
  assert.match(line, /^Desk migrations: 09-x could not be checked at startup because bash could not run/u)
  assert.match(await startupMigrationLine({ pluginRoot: root, env: process.env, cwd: root, budgetMs: 10_000, spawn: spawnRelay }), /09-x could not be checked at startup because bash could not run/u)
})

test("the migrations CLI reports a relay-only Detect as an error, not as nothing to do", async () => {
  const root = await plugin([{ id: "09-x", detect: "exit 1" }])
  const out = { stdout: "", stderr: "" }
  const code = await runMigrationCli({ argv: ["run", "09-x"], env: process.env, io: { stdout: { write: (t) => { out.stdout += t } }, stderr: { write: (t) => { out.stderr += t } } }, pluginRoot: root, cwd: root, spawn: relaySpawn("stderr", RELAY_ERROR) })
  assert.equal(code, 1)
  assert.match(out.stderr, /bash is required/u)
  assert.doesNotMatch(out.stdout, /not needed/u)
})

test("shellQuote keeps a path with spaces and quotes one word", () => {
  assert.equal(shellQuote("/a b/it's"), `'/a b/it'\\''s'`)
  assert.equal(execFileSync("bash", ["-c", `printf %s ${shellQuote("/a b/it's")}`], { encoding: "utf8" }), "/a b/it's")
  assert.equal(migrationCommand("/p", "02-x"), `node '${path.join("/p", "mcp", "scripts", "migrations.js")}' run 02-x`)
  assert.match(migrationCommand("/p", "02-x", { tools: true }), / run 02-x --tools-root <root\.path> --tools-person <write_scope\.person; leave out when none>$/u)
})

test("the recovery command names a runner that is on disk and defines the migration, not a root without one", async () => {
  const home = realpathSync(await mkTempRoot("desk-runner-root-"))
  const env = { HOME: home, XDG_CACHE_HOME: path.join(home, "cache") }
  const copies = path.join(home, "cache", "ouroboros-skills", "desk", "release-copies")
  const copy = (version, { script = true, migration = true, complete = true } = {}) => {
    const dir = path.join(copies, version)
    mkdirSync(path.join(dir, "mcp", "scripts"), { recursive: true })
    mkdirSync(path.join(dir, "migrations"), { recursive: true })
    if (script) {
      writeFileSync(path.join(dir, "mcp", "scripts", "migrations.js"), "")
      writeFileSync(path.join(dir, "mcp", "scripts", "tidy-status.js"), "")
    }
    if (migration) writeFileSync(path.join(dir, "migrations", "02-tidy-desk.md"), "")
    if (complete) writeFileSync(path.join(dir, ".complete.json"), "{}")
    return dir
  }
  const bare = path.join(home, "sessions", "root-1", "desk")
  mkdirSync(path.join(bare, "migrations"), { recursive: true })
  writeFileSync(path.join(bare, "migrations", "02-tidy-desk.md"), "")
  copy("3.2.730", { migration: false })
  copy("3.2.729")
  const newest = copy("3.2.731")
  copy("3.2.732", { complete: false })
  const entry = [{ id: "02-tidy-desk", state: "unchecked" }]
  assert.equal(runnableRoot(bare, "02-tidy-desk", env), newest, "the newest complete copy that has both the script and the migration")
  const own = copy("3.2.740")
  assert.equal(runnableRoot(own, "02-tidy-desk", env), own, "a root that can run the migration keeps its own runner")
  assert.doesNotMatch(migrationLine(entry, bare, "linux", { HOME: home, XDG_CACHE_HOME: path.join(home, "none") }), /node /u)
  assert.equal(runnableRoot("/p", "02-tidy-desk", { HOME: home, XDG_CACHE_HOME: path.join(home, "no-copies"), AGENCY_ENGINE: "unsupported" }), null, "without an Agency-supported engine the cache is not consulted")
  const lone = path.join(home, "lone")
  mkdirSync(path.join(lone, "ouroboros-skills", "desk", "release-copies", "3.2.731"), { recursive: true })
  mkdirSync(path.join(lone, "ouroboros-skills", "desk", "release-copies", "not-a-version"), { recursive: true })
  assert.match(migrationLine(entry, bare, "linux", { HOME: home, XDG_CACHE_HOME: lone }), /is pending: .*new session/u)
})

async function sessionRunnerFixture() {
  const home = realpathSync(await mkTempRoot("desk-lasting-migration-"))
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, "Desk's cache"), AGENCY_ENGINE: "copilot", DESK_ACTIVATION_CONFIG: "", DESK_IDENTITY: "nobody" }
  for (const key of ["DESK", "CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_DATA", "DESK_PERSON"]) delete env[key]
  const session = path.join(home, ".local", "agency", "plugins", "sessions", "agency-plugin-fixture.p123", "root-3", "desk")
  const install = (root) => {
    mkdirSync(path.join(root, "mcp", "scripts"), { recursive: true })
    mkdirSync(path.join(root, "migrations"), { recursive: true })
    fs.copyFileSync(path.join(mcpRoot, "package.json"), path.join(root, "mcp", "package.json"))
    fs.symlinkSync(path.join(mcpRoot, "src"), path.join(root, "mcp", "src"), "junction")
    for (const file of ["migrations.js", "tidy-status.js"]) fs.copyFileSync(path.join(mcpRoot, "scripts", file), path.join(root, "mcp", "scripts", file))
    writeFileSync(path.join(root, "migrations", "02-tidy-desk.md"), migrationText({ id: "02-tidy-desk", detect: "exit 1" }))
    return root
  }
  install(session)
  const copies = path.join(env.XDG_CACHE_HOME, "ouroboros-skills", "desk", "release-copies")
  const shell = (input) => spawnSync(resolveBash(), ["-s"], { input, cwd: home, env, encoding: "utf8", timeout: 30_000 })
  const execute = (line, person, desk = home) => {
    const command = /run `([^`]+)`/u.exec(line)[1]
      .replace("<root.path>", shellQuote(desk))
      .replace(" --tools-person <write_scope.person; leave out when none>", person ? ` --tools-person ${person}` : "")
    return shell(command)
  }
  return { home, env, session, install, copies, execute, shell }
}

test("a migration command still runs after its session plugin folder disappears", async () => {
  const { env, session, install, copies, execute } = await sessionRunnerFixture()
  const lasting = install(path.join(copies, "3.2.731"))
  writeFileSync(path.join(lasting, ".complete.json"), "{}")
  const line = await startupMigrationLine({ pluginRoot: session, cwd: session, env, budgetMs: 0 })
  removeTreeSync(path.resolve(session, "../.."))
  const result = execute(line)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "Migration 02-tidy-desk is not needed; nothing to do.")
  assert.ok(line.includes(migrationCommand(lasting, "02-tidy-desk", { tools: true })))

  const prune = path.join(copies, "prune.cjs")
  writeFileSync(prune, `if (require("node:worker_threads").isMainThread) require("node:fs").renameSync(${JSON.stringify(lasting)}, ${JSON.stringify(`${lasting}-pruned`)})`)
  const options = env.NODE_OPTIONS ?? ""
  env.NODE_OPTIONS = `${options} --require=${JSON.stringify(prune)}`.trim()
  const pruned = execute(line)
  assert.equal(existsSync(lasting), false)
  assert.equal(pruned.status, 1)
  assert.doesNotMatch(pruned.stderr, /MODULE_NOT_FOUND/u)
  assert.match(pruned.stderr, /Retry at the next session start\. 02-tidy-desk remains pending: .*migration_copy_unavailable/u)
  env.NODE_OPTIONS = options
  assert.match(execute(line).stderr, /next session start\. 02-tidy-desk remains pending/u)
})

test("booting from a release copy preserves a real failure but explains a lost runner", async () => {
  const { env, install, copies, execute } = await sessionRunnerFixture()
  const root = install(path.join(copies, "3.2.731"))
  writeFileSync(path.join(root, ".complete.json"), "{}")
  const id = "02-tidy-desk"
  writeFileSync(path.join(root, "migrations", `${id}.md`), migrationText({ id, agent: true, check: 'echo "Stopped for $DESK_TOOLS_PERSON"; exit 1' }))
  const line = migrationLine([{ id, state: "agent_work" }], root, "win32", env)
  assert.match(line, /in Git Bash/u)
  const stopped = execute(line, "tester")
  assert.equal(stopped.status, 1)
  assert.match(stopped.stdout, /Stopped for tester\nMigration 02-tidy-desk cannot run yet/u)
  assert.doesNotMatch(stopped.stderr, /migration_copy_unavailable/u)
  removeTreeSync(path.join(root, "mcp", "scripts", "migrations.js"))
  const gone = execute(line)
  assert.equal(gone.status, 1)
  assert.match(gone.stderr, /next session start\. 02-tidy-desk remains pending/u)
  assert.doesNotMatch(gone.stderr, /MODULE_NOT_FOUND/u)
  assert.doesNotMatch(migrationLine([{ id, state: "restart" }], root, "linux", env), /node /u)
})

test("a cached migration cannot change revisions between detection, rendering and execution", async () => {
  const { env, copies, install, execute } = await sessionRunnerFixture()
  const original = install(path.join(copies, "3.2.731"))
  const other = install(path.join(copies, "3.2.730"))
  writeFileSync(path.join(other, ".complete.json"), "{}")
  const pending = await pendingMigrations({ pluginRoot: original, env, cwd: original, budgetMs: 0 })
  removeTreeSync(original)
  const file = path.join(other, "migrations", "02-tidy-desk.md")
  const text = readFileSync(file, "utf8")
  writeFileSync(file, text.replace(/\n/gu, "\r\n"))
  const line = migrationLine(pending, original, "linux", env)
  assert.equal(execute(line).status, 0)
  writeFileSync(file, migrationText({ id: "02-tidy-desk", migrate: "echo wrong" }))
  assert.doesNotMatch(migrationLine(pending, original, "linux", env), /node /u)
  writeFileSync(path.join(other, "mcp", "scripts", "migrations.js"), 'console.log("wrong runner")')
  const changed = execute(line)
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /remains pending/u)
  assert.equal(changed.stdout, "")
  const captured = io()
  assert.equal(await runMigrationCli({ argv: ["run", "02-tidy-desk"], env: { ...env, DESK_MIGRATION_REVISION: pending[0].revision }, pluginRoot: other, cwd: other, io: captured.io }), 1)
  assert.match(captured.out.stderr, /remains pending/u)
})

test("a cached tidy keeps the work overlay through defer and record and still refuses another desk", async () => {
  const { home, env, session, install, copies, execute, shell } = await sessionRunnerFixture()
  const work = path.join(home, "ms-desk")
  const personal = path.join(home, "desk")
  fs.renameSync((await tidyDesk({ messy: true })).desk, work)
  fs.renameSync((await tidyDesk({ messy: true })).desk, personal)
  for (const desk of [work, personal]) mkdirSync(path.join(desk, "_archive"))
  const overlay = path.join(session, "..", "ms-desk")
  mkdirSync(overlay)
  writeFileSync(path.join(overlay, "plugin.json"), '{"name":"ms-desk"}')
  const cached = install(path.join(copies, "3.2.731"))
  writeFileSync(path.join(cached, ".complete.json"), "{}")
  for (const root of [session, cached]) fs.copyFileSync(path.join(deskPluginRoot, "migrations", "02-tidy-desk.md"), path.join(root, "migrations", "02-tidy-desk.md"))
  const line = await startupMigrationLine({ pluginRoot: session, env, cwd: home, budgetMs: 0 })
  removeTreeSync(path.resolve(session, "../.."))
  const result = execute(line, null, work)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /track_missing_scope: billing-disputes/u)
  assert.match(execute(line, null, personal).stdout, /different desks/u)
  const defer = /run: (.+ --defer [^\n]+)/u.exec(result.stdout)[1].replace("<one-line reason>", "later")
  const record = /with: (.+ --write-record[^\n]+)/u.exec(result.stdout)[1]
  const definition = path.join(cached, "migrations", "02-tidy-desk.md")
  const saved = readFileSync(definition)
  writeFileSync(definition, migrationText({ id: "02-tidy-desk" }))
  for (const followUp of [defer, record]) assert.match(shell(followUp).stderr, /remains pending/u)
  writeFileSync(definition, saved)
  const held = shell(defer)
  assert.equal(held.status, 0, held.stderr)
  assert.match(held.stdout, /tidy is on hold: later/u)
  writeFileSync(path.join(work, "billing-disputes", "track.md"), "---\ntitle: billing-disputes\nscope: billing disputes; not payroll\n---\n")
  execFileSync("git", ["-C", work, "add", "billing-disputes/track.md"])
  const recorded = shell(record)
  assert.equal(recorded.status, 0, recorded.stderr + recorded.stdout)
  assert.ok(existsSync(path.join(work, "_meta", "organization.json")))
  assert.ok(!existsSync(path.join(personal, "_meta", "organization.json")))
  assert.match(execute(line, null, work).stdout, /not needed/u)
  const helper = path.join(cached, "mcp", "scripts", "tidy-status.js")
  writeFileSync(helper, 'import "./missing-module.js"')
  assert.match(execute(line, null, work).stderr, /remains pending/u)
  writeFileSync(helper, 'throw new Error("Detect failed")')
  assert.match(execute(line, null, work).stderr, /remains pending/u)
  writeFileSync(helper, 'if (process.argv.includes("--report")) throw new Error("lost helper")')
  assert.match(execute(line, null, work).stderr, /remains pending/u)
  removeTreeSync(helper)
  const missing = execute(line, null, work)
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /remains pending/u)
  assert.doesNotMatch(missing.stdout, /not needed/u)
  for (const followUp of [defer, record]) {
    const gone = shell(followUp)
    assert.equal(gone.status, 1)
    assert.match(gone.stderr, /next session start\. 02-tidy-desk remains pending/u)
    assert.doesNotMatch(gone.stderr, /MODULE_NOT_FOUND/u)
  }
})

test("the hook uses its own Agency engine unless Agency explicitly selects one", async () => {
  const { home, env, session, install } = await sessionRunnerFixture()
  const cache = path.join(home, ".local", "agency", "plugins", "cache")
  const move = migrationText({ id: "01-move", restart: true })
  writeFileSync(path.join(session, "migrations", "01-move.md"), move)
  const entries = {}
  for (const engine of ["claude", "copilot"]) {
    const root = install(path.join(cache, "entries", engine))
    writeFileSync(path.join(root, "migrations", "01-move.md"), move)
    entries[`${engine}:github:ourostack/desk:plugins/desk@release`] = { dir_name: engine }
  }
  writeFileSync(path.join(cache, "cache_index.json"), JSON.stringify({ entries }))
  delete env.AGENCY_ENGINE
  env.CLAUDE_PROJECT_DIR = home
  env.DESK = home
  const line = () => startupMigrationLine({ host: "claude", pluginRoot: session, env, cwd: home, budgetMs: 0 })
  assert.match(await line(), /entries[\\/]claude[\\/]/u)
  const hook = await bootMigrationLine({ host: "claude", pluginRoot: session, env, budgetMs: 10_000 })
  assert.match(hook, /entries[\\/]claude[\\/].+ run 01-move/u)
  assert.doesNotMatch(hook, /--tools-root/u)
  env.AGENCY_ENGINE = "copilot"
  assert.match(await line(), /entries[\\/]copilot[\\/]/u)
  env.AGENCY_ENGINE = "unsupported"
  assert.doesNotMatch(await line(), /node /u)
})

test("a lasting Agency install has both the runner and this migration", async () => {
  const { home, env, session, install, copies, execute } = await sessionRunnerFixture()
  const cache = path.join(home, ".local", "agency", "plugins", "cache")
  const lasting = install(path.join(cache, "entries", "desk-lasting"))
  const incomplete = install(path.join(cache, "entries", "desk-incomplete"))
  removeTreeSync(path.join(incomplete, "migrations"))
  writeFileSync(path.join(cache, "cache_index.json"), JSON.stringify({ entries: {
    "copilot:github:ourostack/desk:plugins/desk@release": { dir_name: "desk-lasting", fetched_at: 1 },
    "copilot:github:ourostack/desk:plugins/desk@main": { dir_name: "desk-incomplete", fetched_at: 2 },
  } }))
  const partial = install(path.join(copies, "3.2.731"))
  writeFileSync(path.join(partial, ".complete.json"), "{}")
  removeTreeSync(path.join(partial, "mcp", "scripts", "tidy-status.js"))
  assert.equal(runnableRoot(session, "02-tidy-desk", env), lasting)
  assert.equal(runnableRoot(lasting, "02-tidy-desk", env), lasting)
  const line = migrationLine([{ id: "02-tidy-desk", state: "unchecked" }], session, "linux", env)
  removeTreeSync(path.resolve(session, "../.."))
  const result = execute(line)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Migration 02-tidy-desk is not needed; nothing to do/u)
  removeTreeSync(path.join(lasting, "migrations"))
  assert.match(execute(line).stderr, /next session start\. 02-tidy-desk remains pending/u)
})

test("a session migration is not replaced by a different version of the same migration", async () => {
  const { home, env, session, install, copies } = await sessionRunnerFixture()
  const matching = install(path.join(copies, "3.2.730"))
  const different = install(path.join(copies, "3.2.731"))
  for (const root of [matching, different]) writeFileSync(path.join(root, ".complete.json"), "{}")
  writeFileSync(path.join(different, "migrations", "02-tidy-desk.md"), migrationText({ id: "02-tidy-desk", detect: "exit 0" }))
  const entry = [{ id: "02-tidy-desk", state: "unchecked" }]
  const ordinary = install(path.join(home, "installed"))
  removeTreeSync(path.join(ordinary, "mcp", "scripts", "migrations.js"))
  assert.equal(runnableRoot(ordinary, "02-tidy-desk", env), matching)
  assert.equal(runnableRoot(session, "02-tidy-desk", env), matching)
  removeTreeSync(matching)
  assert.equal(runnableRoot(ordinary, "02-tidy-desk", env), null)
  assert.doesNotMatch(migrationLine(entry, ordinary, "linux", env), /node /u)
  assert.equal(runnableRoot(session, "02-tidy-desk", env), null)
  assert.doesNotMatch(migrationLine(entry, session, "linux", env), /node /u)

  const cache = path.join(home, ".local", "agency", "plugins", "cache")
  const cached = install(path.join(cache, "entries", "desk-different"))
  writeFileSync(path.join(cached, "migrations", "02-tidy-desk.md"), migrationText({ id: "02-tidy-desk", detect: "exit 0" }))
  writeFileSync(path.join(cache, "cache_index.json"), JSON.stringify({ entries: {
    "copilot:github:ourostack/desk:plugins/desk@release": { dir_name: "desk-different", fetched_at: 1 },
  } }))
  assert.equal(runnableRoot(session, "02-tidy-desk", env), null)
  const migration = readFileSync(path.join(session, "migrations", "02-tidy-desk.md"), "utf8")
  writeFileSync(path.join(cached, "migrations", "02-tidy-desk.md"), migration.replace(/\n/gu, "\r\n"))
  assert.equal(runnableRoot(session, "02-tidy-desk", env), cached)
  removeTreeSync(path.join(session, "migrations", "02-tidy-desk.md"))
  assert.equal(runnableRoot(session, "02-tidy-desk", env), null)
})

test("an unreadable lasting migration is not offered as a runner", async (t) => {
  const { env, session, install, copies } = await sessionRunnerFixture()
  const lasting = install(path.join(copies, "3.2.731"))
  writeFileSync(path.join(lasting, ".complete.json"), "{}")
  const file = path.join(lasting, "migrations", "02-tidy-desk.md")
  const read = fs.readFileSync
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file) throw new Error("unreadable")
    return read(name, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.equal(runnableRoot(session, "02-tidy-desk", env), null)
})

test("only a session plugin never gives a deferred command that can disappear", async () => {
  const { env, session } = await sessionRunnerFixture()
  assert.equal(runnableRoot(session, "02-tidy-desk", env), null)
  for (const state of ["unchecked", "agent_work", "restart", "run"]) {
    const line = migrationLine([{ id: "02-tidy-desk", state }], session, "linux", env)
    assert.equal(line, "Desk migrations: 02-tidy-desk is pending: no lasting plugin copy with the same migration is available. Update the Desk plugin in this host, then start a new session to check it again.")
    assert.doesNotMatch(line, /node |agency-plugin-/u)
  }
  for (const state of ["held", "ran", "bash_unavailable"]) {
    assert.doesNotMatch(migrationLine([{ id: "02-tidy-desk", state, reason: "busy", announce: "Done." }], session, "linux", env), /no lasting plugin copy/u)
  }
  for (const entry of [{ state: "folder_unusable" }, { state: "run", changeFolder: true }]) {
    const line = migrationLine([{ id: "02-tidy-desk", reason: "the starting folder is missing", ...entry }], session, "linux", env)
    assert.match(line, /^Desk migrations: 02-tidy-desk could not be checked at startup because the starting folder is missing\. Before other work, change to a folder you can open\. 02-tidy-desk is pending:/u)
    assert.doesNotMatch(line, /node /u)
  }
  assert.equal(await bootMigrationLine({ host: "copilot", pluginRoot: session, env, sessionFolder: session, budgetMs: 0 }), "", "the hook still leaves unchecked migrations to boot")
  writeFileSync(path.join(session, "migrations", "02-tidy-desk.md"), migrationText({ id: "02-tidy-desk", agent: true }))
  assert.match(await bootMigrationLine({ host: "copilot", pluginRoot: session, env, sessionFolder: session, budgetMs: 10_000 }), /^Desk migrations: 02-tidy-desk is pending: no lasting plugin copy/u)
})

// ── What the startup hooks find ──────────────────────────────────────────

test("pendingMigrations sorts every fired Detect into what the startup line asks for", async () => {
  const root = await plugin([
    { id: "01-not-needed", detect: "exit 1" },
    { id: "02-tidy", agent: true, detect: '[ -z "${DESK_TOOLS_ROOT:-}" ] && [ -z "${DESK_TOOLS_PERSON:-}" ] && [ -n "$DESK_PLUGIN_ROOT" ]' },
    { id: "03-move", restart: true },
    { id: "04-confirm", safety: "confirm" },
    { id: "05-unset", safety: null },
    { id: "06-unsafe-now", check: "echo 'a merge is in progress'; exit 1" },
    { id: "07-silent-stop", check: "exit 1" },
    { id: "08-broken", migrate: "exit 2" },
    { id: "09-quiet", migrate: "true", announce: "I fixed the thing." },
    { id: "10-reporting", migrate: "echo 'moved 2 files'", announce: "Say if you mind." },
    { id: "11-writes-file", migrate: 'touch "$DESK_PLUGIN_ROOT/ran"' },
    { id: "12-held", agent: true, detect: "echo 'checking'; echo 'held: another session\ttidies'; exit 1" },
    { id: "13-quiet-no", detect: "echo 'not held'; exit 1" },
  ])
  const pending = await pendingMigrations({ pluginRoot: root, env: { ...process.env, DESK_TOOLS_ROOT: "/stale", DESK_TOOLS_PERSON: "stale" }, cwd: root, budgetMs: 30_000 })
  assert.deepEqual(pending, [
    { id: "02-tidy", state: "agent_work" },
    { id: "03-move", state: "restart", description: "a test migration" },
    { id: "04-confirm", state: "run", reason: "its safety is confirm, so it does not run on its own" },
    { id: "05-unset", state: "run", reason: "its safety is not set, so it does not run on its own" },
    { id: "06-unsafe-now", state: "run", reason: "its Safety check stopped it: a merge is in progress" },
    { id: "07-silent-stop", state: "run", reason: "its Safety check stopped it: no reason given" },
    { id: "08-broken", state: "run", reason: "its Migrate failed" },
    { id: "09-quiet", state: "ran", report: "", announce: "I fixed the thing." },
    { id: "10-reporting", state: "ran", report: "moved 2 files", announce: "Say if you mind." },
    { id: "11-writes-file", state: "ran", report: "", announce: "Done." },
    { id: "12-held", state: "held", reason: "another session tidies" },
  ])
  assert.ok(realpathSync(path.join(root, "ran")), "a safe, restart-free migration runs in the hook")
})

test("pendingMigrations keeps to its budget: slow blocks and an exhausted budget are unchecked or left to the agent", async () => {
  const root = await plugin([
    { id: "01-slow-detect", detect: "sleep 5" },
    { id: "02-slow-check", check: "sleep 5" },
    { id: "03-slow-migrate", migrate: "sleep 5" },
  ])
  const slow = await pendingMigrations({ pluginRoot: root, cwd: root, budgetMs: 30_000, blockLimitMs: 1_500 })
  assert.deepEqual(slow, [
    { id: "01-slow-detect", state: "unchecked" },
    { id: "02-slow-check", state: "run", reason: "its Safety check did not finish in time" },
    { id: "03-slow-migrate", state: "run", reason: "its Migrate did not finish in time" },
  ])
  // A clock that moves on at each reading runs the budget out before each later block.
  for (const [steps, expected] of [
    [0, [{ id: "01-a", state: "unchecked" }]],
    [1, [{ id: "01-a", state: "run", reason: "its Safety check did not finish in time" }]],
    [2, [{ id: "01-a", state: "run", reason: "its Migrate did not finish in time" }]],
  ]) {
    const one = await plugin([{ id: "01-a" }])
    let reading = 0
    const now = () => (reading++ < 1 + steps * 2 ? 0 : 10_000)
    assert.deepEqual(await pendingMigrations({ pluginRoot: one, cwd: one, budgetMs: 1_000, now }), expected)
  }
  const missingBash = await plugin([{ id: "01-a" }])
  assert.deepEqual(await pendingMigrations({ pluginRoot: missingBash, cwd: missingBash, spawn: noBash }), [{ id: "01-a", state: "bash_unavailable" }], "a host without bash is named, not skipped")
  assert.equal(MIGRATION_BUDGET_MS, 2_000)
})

test("migrationLine says what to do for each state, with the exact command, and nothing when none is pending", async () => {
  assert.equal(migrationLine([], "/p"), "")
  const root = await plugin(["02-tidy", "03-move", "06-wait", "07-slow"].map((id) => ({ id })))
  const command = `node ${shellQuote(path.join(root, "mcp", "scripts", "migrations.js"))} run`
  const line = migrationLine([
    { id: "02-tidy", state: "agent_work" },
    { id: "02-held", state: "held", reason: "the desk repository is in the middle of a merge" },
    { id: "03-move", state: "restart", description: "Move it" },
    { id: "04-quiet", state: "ran", report: "", announce: "Fixed." },
    { id: "05-loud", state: "ran", report: "moved 2", announce: "Fixed." },
    { id: "06-wait", state: "run", reason: "its Migrate failed" },
    { id: "07-slow", state: "unchecked" },
  ], root)
  assert.equal(line, [
    `Desk migrations: 02-tidy is pending. Do it now, before other work and without asking: call desk_status, then run \`${command} 02-tidy --tools-root <root.path> --tools-person <write_scope.person; leave out when none>\` and do what it prints.`,
    "02-held is on hold because the desk repository is in the middle of a merge. Nothing to do for it now; mention it to the human in one line if it matters to them.",
    `03-move is pending (Move it). Run it now, before other work and without waiting for anyone to answer: run \`${command} 03-move\`. It runs to completion on its own; when it is done, tell the human what it printed and ask them to start a new session — with no human in this session, just say in your own output that a restart is needed and carry on.`,
    "04-quiet ran at startup. Tell the human in one line: Fixed.",
    "05-loud ran at startup. Tell the human in one line: moved 2 Fixed.",
    `06-wait is pending but did not run at startup because its Migrate failed. Before other work, run \`${command} 06-wait\` and follow what it prints.`,
    `07-slow could not be checked in time at startup. Before other work, run \`${command} 07-slow --tools-root <root.path> --tools-person <write_scope.person; leave out when none>\`; it prints that nothing is needed when that is so, and otherwise what to do.`,
  ].join(" "))
})

test("startupMigrationLine never throws, and the boot-check hook helper passes the session's folder", async () => {
  const registryError = await startupMigrationLine({ pluginRoot: undefined })
  assert.match(registryError, /^Desk problem: pending-migrations — the migration registry failed internally\n/u)
  assert.match(registryError, /  file: not filed: filer_unavailable\n/u)
  const root = await plugin([{ id: "01-where", agent: true, detect: '[ "$(cd "$EXPECTED" && pwd)" = "$PWD" ]' }])
  assert.match(await startupMigrationLine({ pluginRoot: root, env: { ...process.env, EXPECTED: root }, cwd: root }), /^Desk migrations: 01-where is pending/u)
  assert.equal(await startupMigrationLine({ pluginRoot: root, env: { ...process.env, EXPECTED: root }, cwd: path.dirname(root) }), "")
})

// ── The migration registry's own failures (spec.md §1, Part 5) ─────────────

test("startupMigrationLine's registry-error block calls the injected fileProblem (never filing inline itself) and reports what it returns", async () => {
  const calls = []
  const line = await startupMigrationLine({
    pluginRoot: undefined, host: "claude",
    fileProblem: async ({ reason, host }) => { calls.push({ reason, host }); return { file: "filing in background" } },
  })
  assert.match(line, /^Desk problem: pending-migrations — the migration registry failed internally\n/u)
  assert.match(line, /  file: filing in background\n/u)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].host, "claude")
  assert.ok(calls[0].reason.length > 0)
})

test("startupMigrationLine's registry-error block still renders a reason when the registry throws a non-Error value", async () => {
  const root = await plugin([{ id: "01-where", agent: true, detect: '[ "$(cd "$EXPECTED" && pwd)" = "$PWD" ]' }])
  const line = await startupMigrationLine({ pluginRoot: root, env: { EXPECTED: root }, cwd: root, spawn: () => { throw "not-an-error-object" } })
  assert.match(line, /^Desk problem: pending-migrations — the migration registry failed internally\n/u)
  assert.match(line, /  broke: not-an-error-object\n/u)
})

test("startupMigrationLine's registry-error block stays 'not filed: filer_unavailable' when fileProblem itself throws", async () => {
  const line = await startupMigrationLine({ pluginRoot: undefined, fileProblem: async () => { throw new Error("filer unavailable") } })
  assert.match(line, /  file: not filed: filer_unavailable\n/u)
})

test("migrationLine (the boot-check hook helper) queues the detached filer, never awaiting it, when the migration registry fails internally", async () => {
  // The filing-storm throttle (fix round, spec.md §1 Part 5) keys its stamp file off
  // this call's own state directory, so this test needs a HOME of its own -- an empty
  // `env` here would fall back to the process-wide isolated-test HOME and collide with
  // the next test's identical mechanism+reason.
  const launched = []
  const line = await bootMigrationLine({
    host: "claude", env: { HOME: await mkTempRoot("desk-pending-migrations-filer-") }, pluginRoot: null,
    launchRepair: async (command, env) => { launched.push({ command, env }) },
  })
  assert.match(line, /^Desk problem: pending-migrations — the migration registry failed internally\n/u)
  assert.match(line, /  file: filing in background\n/u)
  assert.equal(launched.length, 1)
  assert.ok(launched[0].command.some((part) => part.endsWith("file-desk-problem.js")))
  assert.ok(launched[0].command.includes("--mechanism"))
  assert.ok(launched[0].command.includes("pending-migrations"))
  assert.ok(launched[0].command.includes("--host"))
  assert.ok(launched[0].command.includes("claude"))
})

test("migrationLine falls back to 'not filed: filer_unavailable' when the launcher itself fails, without throwing", async () => {
  const line = await bootMigrationLine({
    host: "claude", env: { HOME: await mkTempRoot("desk-pending-migrations-filer-") }, pluginRoot: null,
    launchRepair: async () => { throw new Error("spawn failed") },
  })
  assert.match(line, /  file: not filed: filer_unavailable\n/u)
})

test("migrationLine's filer argv carries the fixed 'reason unavailable' placeholder, never the raw reason, when argvSafeReason itself fails to load", async () => {
  // Fix round, spec.md §1 Part 5: a redaction helper that cannot load must
  // never fall back to passing its unredacted input straight through --
  // that would defeat the whole point of narrowing what reaches a spawned
  // process's own argv (`ps`-visible machine-wide). This drives migrationLine
  // down the same "registry failed internally" path as the tests above, but
  // with a `loadArgvSafeReason` that rejects, and checks the launched
  // command's own `--reason` argument rather than the human-facing block.
  const launched = []
  const line = await bootMigrationLine({
    host: "claude", env: { HOME: await mkTempRoot("desk-pending-migrations-filer-") }, pluginRoot: null,
    launchRepair: async (command, env) => { launched.push({ command, env }) },
    loadArgvSafeReason: async () => { throw new Error("argv-safe-reason module missing") },
  })
  assert.match(line, /^Desk problem: pending-migrations — the migration registry failed internally\n/u)
  assert.match(line, /  file: filing in background\n/u)
  assert.equal(launched.length, 1)
  const reasonIndex = launched[0].command.indexOf("--reason")
  assert.ok(reasonIndex >= 0)
  assert.equal(launched[0].command[reasonIndex + 1], "reason unavailable (redactor not loaded)")
})

// ── Index tracing (spec.md §3) ──────────────────────────────────────────────

// Index tracing bounds each Git snapshot to INDEX_TRACE_TIMEOUT_MS and, by
// design, skips the diff when one expires (see the tests below that fake that
// expiry). A test that asserts on drift found by *real* Git must not depend on
// how fast the machine runs Git: on a loaded Windows runner a `git diff
// --cached` that took over a second made the snapshot return null and the
// drift line vanish. These tests are about what the blocks do to the index, not
// about the timeout, so they run real Git through this seam, which drops the
// timeout option and leaves everything else as it is.
function withoutTimeout(inner = spawnSync) {
  return (command, args, options) => {
    const { timeout, ...rest } = options ?? {}
    return inner(command, args, rest)
  }
}
const realGit = withoutTimeout()

test("withoutTimeout hands the command, arguments and every option but timeout to the real spawn", () => {
  const seen = []
  const fake = withoutTimeout((...call) => { seen.push(call); return { status: 0 } })
  assert.deepEqual(fake("git", ["status"], { encoding: "utf8", timeout: 1000, env: { A: "1" } }), { status: 0 })
  assert.deepEqual(fake("git", ["status"]), { status: 0 })
  assert.deepEqual(seen, [["git", ["status"], { encoding: "utf8", env: { A: "1" } }], ["git", ["status"], {}]])
})

function gitInit(root) {
  const env = { ...process.env, GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid" }
  execFileSync("git", ["init", "-q", "-b", "main", root], { env })
  writeFileSync(path.join(root, "committed.md"), "base\n")
  execFileSync("git", ["-C", root, "add", "committed.md"], { env })
  execFileSync("git", ["-C", root, "commit", "-qm", "first"], { env })
}

test("a migration block that stages a file produces a Desk problem: index-drift block in startupMigrationLine's output", async () => {
  const root = await plugin([{ id: "02-tidy-desk", migrate: "touch stray.txt && git add stray.txt" }])
  gitInit(root)
  const line = await startupMigrationLine({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit })
  assert.match(line, /Desk problem: index-drift — unexpected file staged during 02-tidy-desk:migrate/)
  assert.match(line, /stray\.txt/)
  assert.doesNotMatch(line, /staged a file it should never touch/)
})

test("a Safety check block that stages a file is named by its own tag, distinct from Migrate", async () => {
  const root = await plugin([{ id: "01-a", check: "touch sneaky.txt && git add sneaky.txt" }])
  gitInit(root)
  const line = await startupMigrationLine({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit })
  assert.match(line, /Desk problem: index-drift — unexpected file staged during 01-a:safety-check/)
  assert.doesNotMatch(line, /01-a:migrate/)
})

test("several files staged by one block are all named, in the plural", async () => {
  const root = await plugin([{ id: "01-a", migrate: "touch x.txt y.txt && git add x.txt y.txt" }])
  gitInit(root)
  const line = await startupMigrationLine({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit })
  assert.match(line, /Desk problem: index-drift — unexpected files staged during 01-a:migrate/)
  assert.match(line, /x\.txt/)
  assert.match(line, /y\.txt/)
  assert.match(line, /Files appeared in the index while "01-a:migrate" ran/)
})

test("a migration block that changes nothing in the index adds no drift block", async () => {
  const root = await plugin([{ id: "01-a", migrate: "echo fine" }])
  gitInit(root)
  const line = await startupMigrationLine({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit })
  assert.doesNotMatch(line, /Desk problem/)
})

test("a cwd that is not itself a Git repository is never watched for drift", async () => {
  const root = await plugin([{ id: "01-a", migrate: "exit 0" }])
  const line = await startupMigrationLine({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit })
  assert.doesNotMatch(line, /Desk problem/)
})

test("pendingMigrations' own return shape is unchanged: a plain array of { id, state, ... } entries", async () => {
  const root = await plugin([{ id: "01-a", migrate: "touch stray.txt && git add stray.txt" }])
  gitInit(root)
  const drifts = []
  const pending = await pendingMigrations({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit, onIndexDrift: (block) => drifts.push(block) })
  assert.deepEqual(pending, [{ id: "01-a", state: "ran", report: "", announce: "Done." }])
  assert.equal(drifts.length, 1)
  assert.match(drifts[0], /Desk problem: index-drift — unexpected file staged during 01-a:migrate/)
})

test("onIndexDrift defaults to doing nothing, so a caller that omits it is never broken by drift", async () => {
  const root = await plugin([{ id: "01-a", migrate: "touch stray.txt && git add stray.txt" }])
  gitInit(root)
  const pending = await pendingMigrations({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: realGit })
  assert.deepEqual(pending, [{ id: "01-a", state: "ran", report: "", announce: "Done." }])
})

// A before-snapshot that succeeds but whose matching after-snapshot then fails
// or times out must skip the diff too — the asymmetric case findings 1(b)/(c)
// guard against, distinct from the before-fails case above. No real Git is
// needed: `spawnGit` is faked end to end, succeeding on `rev-parse` and on the
// very first `diff` call, then failing every one after it.
function beforeSucceedsAfterFailsSpawnGit() {
  let diffCalls = 0
  return (command, args) => {
    if (args.includes("rev-parse")) return { status: 0, stdout: "true\n", stderr: "" }
    diffCalls += 1
    if (diffCalls === 1) return { status: 0, stdout: "", stderr: "" }
    return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
  }
}

test("pendingMigrations: an after-snapshot that fails once its before-snapshot succeeded is skipped, not treated as no drift", async () => {
  const root = await plugin([{ id: "01-a" }])
  const drifts = []
  const pending = await pendingMigrations({ pluginRoot: root, cwd: root, budgetMs: 30_000, spawnGit: beforeSucceedsAfterFailsSpawnGit(), onIndexDrift: (block) => drifts.push(block) })
  assert.deepEqual(pending, [{ id: "01-a", state: "ran", report: "", announce: "Done." }])
  assert.equal(drifts.length, 0)
})

// ── The real tidy migration, found by the startup hook helper ─────────────

async function tidyDesk({ messy }) {
  const root = realpathSync(await mkTempRoot("desk-pending-tidy-"))
  const desk = path.join(root, "desk")
  const home = path.join(root, "home")
  mkdirSync(home)
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "billing-disputes", "refund-flow-cleanup"), { recursive: true })
  writeFileSync(path.join(desk, "billing-disputes", "track.md"), `---\ntitle: billing-disputes\nstatus: active\n${messy ? "" : "scope: billing disputes; not payroll\n"}---\n`)
  writeFileSync(path.join(desk, "billing-disputes", "refund-flow-cleanup", "task.md"), `---\ntitle: refund-flow-cleanup\nstatus: processing\nupdated: '${new Date().toISOString()}'\n---\n`)
  for (const args of [["init", "-q"], ["config", "user.name", "Fixture Owner"], ["config", "user.email", "fixture@example.invalid"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]]) {
    execFileSync("git", ["-C", desk, ...args])
  }
  const env = { ...process.env, HOME: home, DESK: desk, DESK_IDENTITY: "nobody", DESK_ACTIVATION_CONFIG: "" }
  for (const key of ["CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_DATA", "CLAUDE_CONFIG_DIR", "AGENCY_TOML", "DESK_PERSON"]) delete env[key]
  return { desk, home, env }
}

test("a pending tidy puts the tidy instruction in the startup context; a tidy desk gets no line", async () => {
  const pending = await tidyDesk({ messy: true })
  for (const host of ["claude", "copilot"]) {
    const env = host === "claude" ? { ...pending.env, CLAUDE_PROJECT_DIR: pending.home } : pending.env
    const line = await bootMigrationLine({ host, env, sessionFolder: pending.home, budgetMs: 60_000 })
    assert.match(line, /^Desk migrations: 02-tidy-desk is pending\. Do it now, before other work and without asking/u, host)
    assert.ok(line.includes(`node '${path.join(deskPluginRoot, "mcp", "scripts", "migrations.js")}' run 02-tidy-desk --tools-root <root.path>`), host)
    assert.ok(line.length < 400, `${host}: the line stays short (${line.length})`)
    assert.doesNotMatch(line, /01-move-to-ourostack-desk/u)
  }
  const tidy = await tidyDesk({ messy: false })
  assert.equal(await bootMigrationLine({ host: "claude", env: tidy.env, budgetMs: 60_000 }), "")
  assert.equal(await bootMigrationLine({ host: "copilot", env: tidy.env, sessionFolder: tidy.home, budgetMs: 60_000 }), "")
  assert.equal(await bootMigrationLine({ host: "copilot", env: tidy.env, budgetMs: 60_000 }), "", "no session folder: the process folder stands in")
})

// ── `scripts/migrations.js run <id>` ─────────────────────────────────────

test("the run command walks one migration the way the migrations skill describes", async () => {
  const root = await plugin([
    { id: "01-not-needed", detect: "exit 1" },
    { id: "02-confirm", safety: "confirm" },
    { id: "03-unset", safety: null },
    { id: "04-blocked", check: "echo 'git is required'; echo 'and more' >&2; exit 1" },
    { id: "05-broken", migrate: "echo halfway; echo boom >&2; exit 3" },
    { id: "06-steps", agent: true, migrate: 'printf "root=%s person=%s\\nstep 1\\n" "${DESK_TOOLS_ROOT:-none}" "${DESK_TOOLS_PERSON:-none}"', announce: "I tidied <counts>." },
    { id: "07-wait", agent: true, migrate: "echo 'I left my desk untidied for now.'", announce: "I tidied <counts>." },
    { id: "08-fixed", migrate: "echo 'changed one file'", announce: "All set." },
    { id: "09-restart", restart: true, announce: "Moved." },
    // Steps longer than the hooks' output bound still reach the agent whole.
    { id: "11-held", agent: true, detect: "echo 'held: another session is on it'; exit 1" },
    { id: "10-long", agent: true, migrate: 'for i in $(seq 1 400); do echo "finding $i: a long report line that fills the output"; done; echo "Steps, in order:"; echo "7. Record."', announce: "Tidied." },
  ])
  const run = async (argv, env = process.env) => {
    const captured = io()
    const code = await runMigrationCli({ argv, env: { ...env, DESK_TOOLS_ROOT: "/stale", DESK_TOOLS_PERSON: "stale" }, io: captured.io, pluginRoot: root, cwd: root })
    return { code, ...captured.out }
  }
  assert.deepEqual(await run(["run", "01-not-needed"]), { code: 0, stdout: "Migration 01-not-needed is not needed; nothing to do.\n", stderr: "" })
  assert.deepEqual(await run(["run", "02-confirm"]), { code: 0, stdout: "Migration 02-confirm has safety: confirm, which is not implemented; skipping it.\n", stderr: "" })
  assert.deepEqual(await run(["run", "03-unset"]), { code: 0, stdout: "Migration 03-unset has safety: (none), which is not implemented; skipping it.\n", stderr: "" })
  assert.deepEqual(await run(["run", "04-blocked"]), { code: 1, stdout: "git is required\nand more\nMigration 04-blocked cannot run yet; resolve the reason above first.\n", stderr: "" })
  assert.deepEqual(await run(["run", "05-broken"]), { code: 1, stdout: "halfway\nboom\nMigration 05-broken failed mid-run; manual intervention needed.\n", stderr: "" })
  assert.deepEqual(await run(["run", "06-steps"]), { code: 0, stdout: "root=none person=none\nstep 1\n\nAnnounce line, filled in with this run's own counts and commit link:\nI tidied <counts>.\n", stderr: "" })
  assert.equal((await run(["run", "06-steps", "--tools-root", "/desk", "--tools-person", "bob"])).stdout.split("\n")[0], "root=/desk person=bob")
  assert.deepEqual(await run(["run", "07-wait"]), { code: 0, stdout: "I left my desk untidied for now.\n", stderr: "" })
  assert.deepEqual(await run(["run", "08-fixed"]), { code: 0, stdout: "changed one file\nAll set.\n", stderr: "" })
  assert.deepEqual(await run(["run", "09-restart"]), { code: 0, stdout: "Moved.\nPlease start a new session so my preamble loads against the migrated paths.\n", stderr: "" })
  assert.deepEqual(await run(["run", "11-held"]), { code: 0, stdout: "Migration 11-held is on hold because another session is on it; nothing to do now.\n", stderr: "" })
  const long = await run(["run", "10-long"])
  assert.ok(long.stdout.length > 20_000, String(long.stdout.length))
  assert.match(long.stdout, /\nfinding 400: [^\n]*\nSteps, in order:\n7\. Record\.\n\nAnnounce line, filled in with this run's own counts and commit link:\nTidied\.\n$/u)

  for (const argv of [[], ["list"], ["run"], ["run", "08-fixed", "--force"], ["run", "08-fixed", "--tools-root"], ["run", "99-none"]]) {
    const failed = await run(argv)
    assert.deepEqual([failed.code, failed.stdout], [2, ""], argv.join(" "))
    assert.match(failed.stderr, /^migrations: [^\n]+\. Fix: [^\n]+\.\n$/u, argv.join(" "))
  }
  assert.match((await run(["run", "99-none"])).stderr, /^migrations: 99-none: Desk has no migration 99-none\./u)

  const captured = io()
  const code = await runMigrationCli({ argv: ["run", "08-fixed"], io: captured.io, pluginRoot: root, cwd: root, spawn: noBash })
  assert.deepEqual({ code, ...captured.out }, { code: 1, stdout: "", stderr: "migrations: bash: bash is required to run Desk's migrations. Fix: install bash, then run migrations run 08-fixed.\n" })
})

// ── A session folder that was deleted (#3770) ─────────────────────────────

/** Runs blocks for real, and deletes `folder` just before the block numbered `at` (from 1) starts. */
function deletingSpawn(folder, at) {
  let started = 0
  return (command, args, options) => {
    if (++started === at) removeTreeSync(folder)
    return spawn(command, args, options)
  }
}

test("a deleted session folder is named as missing, never as a missing bash", async () => {
  const root = await plugin([{ id: "01-a" }])
  const folder = path.join(root, "deleted project")
  const gone = await runBlock("exit 0", { env: process.env, cwd: folder, timeoutMs: 10_000 })
  assert.deepEqual(gone, { status: null, stdout: "", stderr: "", timedOut: false, unavailable: true, folderProblem: "is missing" })
  assert.equal((await runBlock("exit 0", { env: process.env, timeoutMs: 10_000, spawn: noBash })).folderProblem, undefined, "no folder was named, so none is missing")

  const options = { pluginRoot: root, env: process.env, cwd: folder, budgetMs: 30_000 }
  const pending = await pendingMigrations(options)
  assert.deepEqual(pending, [{ id: "01-a", state: "folder_unusable", reason: `the folder this session started in is missing (${folder})` }])
  const line = await startupMigrationLine(options)
  assert.ok(line.startsWith(`Desk migrations: 01-a could not be checked at startup because the folder this session started in is missing (${folder}). Before other work, change to a folder you can open and run \`node `), line)
  assert.match(line, / run 01-a --tools-root <root\.path> --tools-person <[^>]+>`; it prints that nothing is needed/u)
  assert.doesNotMatch(line, /bash/iu)
})

test("a session folder deleted between two blocks is named as the reason the migration did not run", async () => {
  for (const at of [2, 3]) {
    const root = await plugin([{ id: "01-a" }])
    const folder = await mkTempRoot("desk-pending-folder-")
    const pending = await pendingMigrations({ pluginRoot: root, cwd: folder, budgetMs: 30_000, spawn: deletingSpawn(folder, at) })
    assert.deepEqual(pending, [{ id: "01-a", state: "run", reason: `the folder this session started in is missing (${folder})`, changeFolder: true }], `block ${at}`)
    assert.match(migrationLine(pending, root), /Before other work, change to a folder you can open, then run `node [^`]+ run 01-a` and follow/u)
  }
})

test("the migrations CLI names a deleted folder at every block and says to run it from one that exists", async () => {
  for (const at of [1, 2, 3]) {
    const root = await plugin([{ id: "01-a" }])
    const folder = await mkTempRoot("desk-pending-folder-")
    const out = { stdout: "", stderr: "" }
    const io = { stdout: { write: (text) => { out.stdout += text } }, stderr: { write: (text) => { out.stderr += text } } }
    const code = await runMigrationCli({ argv: ["run", "01-a"], io, pluginRoot: root, cwd: folder, spawn: deletingSpawn(folder, at) })
    assert.equal(code, 1, `block ${at}`)
    assert.ok(out.stderr.includes(`${folder}: the folder this command ran in is missing`), out.stderr)
    assert.match(out.stderr, /Fix: change to a folder you can open, then run migrations run 01-a again with the same flags/u)
    assert.doesNotMatch(out.stderr, /bash/iu)
  }
})

test("a session folder that was replaced by a file, or that Desk may not open, is named for what it is", async () => {
  const root = await plugin([{ id: "01-a" }])
  const file = path.join(root, "now a file")
  writeFileSync(file, "")
  assert.match(await startupMigrationLine({ pluginRoot: root, cwd: file, budgetMs: 30_000 }), /the folder this session started in is not a folder any more \(/u)
  // Windows has no execute permission to take away, and root may open any folder.
  if (process.platform === "win32" || process.getuid() === 0) return
  const locked = path.join(root, "locked")
  mkdirSync(locked)
  chmodSync(locked, 0o000)
  try {
    const line = await startupMigrationLine({ pluginRoot: root, cwd: locked, budgetMs: 30_000 })
    assert.match(line, /the folder this session started in cannot be opened \(/u)
    assert.doesNotMatch(line, /bash/iu)
  } finally {
    chmodSync(locked, 0o700)
  }
})

test("currentFolder returns a name no block can start in when the folder was deleted, instead of throwing", () => {
  assert.equal(currentFolder(), process.cwd())
  assert.equal(currentFolder(() => { throw new Error("uv_cwd") }), "path unknown")
})

test("scripts/migrations.js run from a deleted folder says so instead of crashing", { skip: process.platform === "win32" }, async () => {
  // Inside its own folder: looking up a deleted current folder is slow when the folder above it holds very many.
  const folder = path.join(await mkTempRoot("desk-pending-folder-"), "project")
  mkdirSync(folder)
  const script = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/migrations.js", import.meta.url))
  // The coverage run's preload crashes in a deleted folder before the script starts. It puts itself back into the environment of
  // every process Node starts, so NODE_OPTIONS is cleared inside bash.
  const run = spawnSync("bash", ["-c", 'cd "$1" && rmdir "$1" && NODE_OPTIONS= "$2" "$3" run 02-tidy-desk', "bash", folder, process.execPath, script], { encoding: "utf8" })
  assert.equal(run.status, 1, run.stderr)
  assert.match(run.stderr, /the folder this command ran in is missing/u)
  assert.doesNotMatch(run.stderr, /uv_cwd/u)
})

// ── Index tracing on `runMigrationCli` (spec.md §3) ─────────────────────────
//
// The real incident this Part exists for happened here: `02-tidy-desk` is
// `agent_work: true`, and `pendingMigrations` never runs its Safety check or
// Migrate block itself (it stops after Detect for an agent-work migration) —
// those blocks only ever run through this function. This is the path that
// matters most.

test("runMigrationCli catches a block that stages a file and prints a Desk problem: index-drift block, without changing the exit code", async () => {
  const root = await plugin([{ id: "01-a", migrate: "echo changed && touch stray.txt && git add stray.txt" }])
  gitInit(root)
  const captured = io()
  const code = await runMigrationCli({ argv: ["run", "01-a"], io: captured.io, pluginRoot: root, cwd: root, spawnGit: realGit })
  assert.equal(code, 0)
  assert.match(captured.out.stdout, /Desk problem: index-drift — unexpected file staged during 01-a:migrate/)
  assert.match(captured.out.stdout, /stray\.txt/)
  assert.match(captured.out.stdout, /changed/)
  assert.match(captured.out.stdout, /Done\./)
  assert.doesNotMatch(captured.out.stdout, /staged a file it should never touch/)
})

test("runMigrationCli names every file when a block stages several, in the plural, tagged by block", async () => {
  const root = await plugin([{ id: "01-a", check: "touch a.txt b.txt && git add a.txt b.txt" }])
  gitInit(root)
  const captured = io()
  const code = await runMigrationCli({ argv: ["run", "01-a"], io: captured.io, pluginRoot: root, cwd: root, spawnGit: realGit })
  assert.equal(code, 0)
  assert.match(captured.out.stdout, /Desk problem: index-drift — unexpected files staged during 01-a:safety-check/)
  assert.doesNotMatch(captured.out.stdout, /01-a:migrate/)
  assert.match(captured.out.stdout, /a\.txt/)
  assert.match(captured.out.stdout, /b\.txt/)
  assert.match(captured.out.stdout, /Files appeared in the index while "01-a:safety-check" ran/)
})

test("runMigrationCli: an after-snapshot that fails once its before-snapshot succeeded is skipped, not treated as no drift", async () => {
  const root = await plugin([{ id: "01-a" }])
  const captured = io()
  const code = await runMigrationCli({ argv: ["run", "01-a"], io: captured.io, pluginRoot: root, cwd: root, spawnGit: beforeSucceedsAfterFailsSpawnGit() })
  assert.equal(code, 0)
  assert.doesNotMatch(captured.out.stdout, /Desk problem/)
})

test("runMigrationCli tracks the index only when cwd is itself a Git repository", async () => {
  const root = await plugin([{ id: "01-a", migrate: "touch stray.txt && git init -q . && git add stray.txt" }])
  const captured = io()
  const code = await runMigrationCli({ argv: ["run", "01-a"], io: captured.io, pluginRoot: root, cwd: root, spawnGit: realGit })
  assert.equal(code, 0)
  assert.doesNotMatch(captured.out.stdout, /Desk problem/)
})

test("scripts/migrations.js runs Desk's own tidy migration and prints its steps and announcement", async () => {
  const pending = await tidyDesk({ messy: true })
  const script = path.join(mcpRoot, "scripts", "migrations.js")
  const result = spawnSync(process.execPath, [script, "run", "02-tidy-desk", "--tools-root", pending.desk], { env: pending.env, cwd: pending.home, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`^Desk tools: ${pending.desk.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\n`, "u"))
  assert.match(result.stdout, /track_missing_scope: billing-disputes/u)
  assert.match(result.stdout, /Tidy this desk now, as ordinary work in this session\./u)
  assert.match(result.stdout, /\nAnnounce line, filled in with this run's own counts and commit link:\nI tidied up my desk a bit: /u)
  assert.ok(result.stdout.includes(`--write-record --root '${pending.desk}'`))
  const unbound = io()
  assert.equal(await runMigrationCli({ argv: ["run", "02-tidy-desk"], env: pending.env, pluginRoot: deskPluginRoot, cwd: pending.home, io: unbound.io }), 0)
  assert.match(unbound.out.stdout, /tidy-status\.js' --write-record\n/u)
  const tidy = await tidyDesk({ messy: false })
  const nothing = spawnSync(process.execPath, [script, "run", "02-tidy-desk", "--tools-root", tidy.desk], { env: tidy.env, cwd: tidy.home, encoding: "utf8" })
  assert.deepEqual([nothing.status, nothing.stdout], [0, "Migration 02-tidy-desk is not needed; nothing to do.\n"])
})

// ── The real 01-move-to-ourostack-desk migration, against a temp CLAUDE_CONFIG_DIR ──
//
// Regression coverage for the migration script's shell logic, not a test of
// the wording fix above: it never calls migrationLine, so it would pass
// unchanged on the old wording too. It exists because, during the
// eng-workflow-v2 fresh-setup dry run (finding 3), a real `claude` CLI run by
// hand against fixtures built the same way was directly observed to complete
// this exact migration's Migrate block in one shot; the friction was never
// the shell logic, only the startup text's wording (fixed above, in
// migrationLine's assertion). This test locks the shell logic down against
// regressions with a fake `claude` that understands only the handful of
// `plugin`/`plugin marketplace` subcommands the Migrate block calls, backed
// by JSON files under a temp `CLAUDE_CONFIG_DIR` — no network, no real Claude
// Code install, nothing outside the fixture's own temp folders.

function hasCommand(name) {
  return spawnSync("bash", ["-c", `command -v ${name}`]).status === 0
}

function readCfgJson(cfg, ...segments) {
  try {
    return JSON.parse(readFileSync(path.join(cfg, ...segments), "utf8"))
  } catch {
    return null
  }
}

async function oldChannelFixture() {
  const cfg = realpathSync(await mkTempRoot("desk-channel-migration-cfg-"))
  const bin = realpathSync(await mkTempRoot("desk-channel-migration-bin-"))
  const fakeCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/runtime/fake-claude-plugin-cli.mjs")
  const wrapper = path.join(bin, "claude")
  writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCli)} "$@"\n`)
  chmodSync(wrapper, 0o755)

  // The state a machine still on the frozen ouroboros-skills v2-alpha channel
  // is in: the old marketplace pinned to that ref, and desk/superpowers/
  // plain-language all installed from it, each carrying an existing desk
  // binding the migration is supposed to carry over untouched.
  mkdirSync(path.join(cfg, "plugins"), { recursive: true })
  writeFileSync(path.join(cfg, "plugins", "known_marketplaces.json"), `${JSON.stringify({ "ouroboros-skills": { source: { source: "github", repo: "ourostack/ouroboros-skills", ref: "v2-alpha" } } }, null, 2)}\n`)
  writeFileSync(path.join(cfg, "fake-plugin-state.json"), `${JSON.stringify([
    { id: "desk@ouroboros-skills", scope: "user", enabled: true, installPath: "", projectPath: "" },
    { id: "superpowers@ouroboros-skills", scope: "user", enabled: true, installPath: "", projectPath: "" },
    { id: "plain-language@ouroboros-skills", scope: "user", enabled: true, installPath: "", projectPath: "" },
  ], null, 2)}\n`)
  const binding = { schema_version: 1, desk: { root: "/home/operator/desk" } }
  mkdirSync(path.join(cfg, "plugins", "data", "desk-ouroboros-skills"), { recursive: true })
  writeFileSync(path.join(cfg, "plugins", "data", "desk-ouroboros-skills", "desk.activation.json"), `${JSON.stringify(binding)}\n`)

  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AGENCY_TOML: path.join(cfg, "agency.toml") }
  return { cfg, bin, env, binding }
}

test("scripts/migrations.js runs the real channel migration against a temp CLAUDE_CONFIG_DIR fixture, swapping the enabled plugin exactly once", { skip: ["jq", "git", "gh", "bash"].some((name) => !hasCommand(name)) && "jq, git, gh and bash are required" }, async () => {
  const fixture = await oldChannelFixture()
  const script = path.join(mcpRoot, "scripts", "migrations.js")

  const first = spawnSync(process.execPath, [script, "run", "01-move-to-ourostack-desk"], { env: fixture.env, cwd: fixture.cfg, encoding: "utf8" })
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.match(first.stdout, /Desk moved to ourostack\/desk\./u)
  assert.match(first.stdout, /Please start a new session so my preamble loads against the migrated paths\.\n$/u)

  // The enabled plugin actually swapped: nothing is left on ouroboros-skills,
  // and desk, superpowers and plain-language all now run from ourostack.
  const ids = readCfgJson(fixture.cfg, "fake-plugin-state.json").map((entry) => entry.id).sort()
  assert.deepEqual(ids, ["desk@ourostack", "plain-language@ourostack", "superpowers@ourostack"])

  // The old marketplace is gone; the new one is declared with automatic updates on.
  const markets = readCfgJson(fixture.cfg, "plugins", "known_marketplaces.json")
  assert.equal(markets["ouroboros-skills"], undefined)
  assert.equal(markets.ourostack.source.repo, "ourostack/desk")
  assert.equal(readCfgJson(fixture.cfg, "settings.json").extraKnownMarketplaces.ourostack.autoUpdate, true)

  // The desk binding carried over to the new install's data directory, unchanged.
  assert.deepEqual(readCfgJson(fixture.cfg, "plugins", "data", "desk-ourostack", "desk.activation.json"), fixture.binding)

  // Idempotent against a re-invocation once it has already converged: the next
  // session's own run of this same command (the only thing the frozen channel
  // ever has to trigger it with) finds nothing left to do.
  const second = spawnSync(process.execPath, [script, "run", "01-move-to-ourostack-desk"], { env: fixture.env, cwd: fixture.cfg, encoding: "utf8" })
  assert.deepEqual([second.status, second.stdout], [0, "Migration 01-move-to-ourostack-desk is not needed; nothing to do.\n"])
})
