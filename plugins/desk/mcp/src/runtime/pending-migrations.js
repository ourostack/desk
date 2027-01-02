// Desk's own session-start migrations, checked by the startup hooks instead
// of left to the agent's diligence.
//
// Ruling (2026-09-27, M4-7-F2): a normal session skipped the one-time tidy
// (`02-tidy-desk`) because running it depended on the agent choosing to follow
// a skill step. The startup hooks therefore run every Detect block in Desk's
// own `migrations/` folder themselves and put one `Desk migrations:` line in
// the startup context when anything is pending:
//
// - A migration with `agent_work: true` (the tidy) is work the agent does
//   with the Desk tools. The line names it and gives the exact command that
//   prints the work, and it returns at every session start until Detect stops
//   firing.
// - A Detect that does not fire but prints `held: <reason>` names a migration
//   that is pending but cannot make progress now (the tidy while another
//   session holds its claim, or after it stopped for a reason that has not
//   changed). The line gives that reason in one sentence and asks for
//   nothing.
// - A `safety: safe` migration with `needs_restart: false` and no agent work
//   runs right in the hook (Safety check, then Migrate), and the line gives
//   the agent its announcement to relay.
// - A migration with `needs_restart: true` changes what this session has
//   already loaded, and the hook cannot restart the session, so the line
//   tells the agent to run it, relay the announcement and ask for a restart.
// - A migration whose safety is not `safe`, or whose Safety check or Migrate
//   fails or runs out of time in the hook, gets the command too, so the agent
//   runs it and sees why.
//
// With nothing pending the hooks add nothing. Other plugins' migrations stay
// with `desk:session-start-migrations`, which walks every plugin root.
//
// `scripts/migrations.js run <id>` is the one command the lines name: it runs
// one migration the way `desk:session-start-migrations` describes (Detect,
// Safety check, Migrate, Announce). Everything here keeps to what Node 16 has
// and imports nothing outside Node's built-ins, because the hooks run in
// whatever Node the host puts first on PATH.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { execFile as execFileChild, spawn as spawnChild, spawnSync } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"
import { diffStagedPaths, formatDeskProblem, formatIndexDriftProblem, snapshotStagedPaths } from "./index-drift.js"
import { isWslRelay, resolveBash } from "../util/bash.js"
import { isGitRepository } from "../util/git-stage.js"
import { folderProblem } from "../util/folder-problem.js"
import { OVERLAY_HOME_FALLBACK, resolveActivationConfigPath, resolveDeskRootWithSource } from "../util/paths.js"
import { windowsTaskkill } from "./spawn-git-async.js"
import { axCli } from "./ax-cli.js"
import { agencyCache, isAgencySession } from "./desk-channel.js"

// All Detect blocks together, plus any Safety check and Migrate the hook runs,
// get this long. The Copilot hook has 5 s in all and the registry's boot
// checks take up to 300 ms of that.
export const MIGRATION_BUDGET_MS = 2_000
const OUTPUT_MAX_CHARS = 1_200
const BASH_SECTIONS = ["Detect", "Safety check", "Migrate"]

const oneLine = (value) => String(value).replace(/[\x00-\x1f\x7f]+/gu, " ").trim()

/** `'value'` for a POSIX shell, so a path with spaces or quotes stays one word. */
export function shellQuote(value) {
  return `'${String(value).replace(/'/gu, `'\\''`)}'`
}

/**
 * parseMigration(text, id) -> { id, description, safety, needsRestart, agentWork, blocks } | null
 *
 * `blocks` holds the three bash blocks and the Announce text. A file that does
 * not have that shape is not a migration Desk can run, so it is left out.
 */
export function parseMigration(text, id) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(String(text).replace(/\r\n/gu, "\n"))
  if (!match) return null
  const frontmatter = {}
  for (const line of match[1].split("\n")) {
    const index = line.indexOf(":")
    if (index > 0) frontmatter[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  const blocks = {}
  const parts = match[2].split(/^## (.+)$/mu)
  for (let index = 1; index < parts.length; index += 2) {
    const heading = parts[index].trim()
    const body = parts[index + 1].trim()
    if (BASH_SECTIONS.includes(heading)) {
      const fence = /^```bash\n([\s\S]*?)\n```$/u.exec(body)
      if (fence) blocks[heading] = fence[1]
    } else if (heading === "Announce") {
      blocks.Announce = body
    }
  }
  if (frontmatter.id !== id || [...BASH_SECTIONS, "Announce"].some((section) => typeof blocks[section] !== "string")) return null
  return {
    id,
    description: frontmatter.description ?? "",
    safety: frontmatter.safety ?? "",
    needsRestart: frontmatter.needs_restart === "true",
    agentWork: frontmatter.agent_work === "true",
    blocks,
  }
}

/** Desk's own migrations under `pluginRoot`, in id order. An unreadable folder has none. */
export function readMigrations(pluginRoot) {
  const dir = path.join(pluginRoot, "migrations")
  let names
  try {
    names = readdirSync(dir).filter((name) => /^\d{2,}-[a-z0-9-]+\.md$/u.test(name)).sort()
  } catch {
    return []
  }
  const migrations = []
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const text = readFileSync(file, "utf8")
      const migration = parseMigration(text, name.slice(0, -3))
      if (migration !== null) migrations.push({ ...migration, file, revision: migrationRevision(text) })
    } catch {
      // An unreadable file cannot supply migration blocks.
    }
  }
  return migrations
}

/**
 * runBlock(block, { env, cwd, timeoutMs, outputChars, spawn, platform }) -> Promise<{ status, stdout, stderr, timedOut, unavailable }>
 *
 * Runs one bash block (with the bash `resolveBash` finds in Desk's own environment, not the block's `env`, which a caller may have narrowed) without blocking the event loop, so the hooks' boot
 * checks run alongside it. `unavailable` means bash could not run the block at
 * all: no usable bash on the host (`bash` is `null`: on Windows only the WSL relay
 * exists), bash failed to start, or the WSL relay answered with its own error
 * instead of running the block (a distro-less relay exits 1, which a Detect would
 * otherwise read as "not needed"). When the block could not start because of `cwd`, `unavailable` comes with `folderProblem`
 * (see `folderProblem`): Node reports a missing folder with the same ENOENT as a missing bash, and installing bash would not help. `timedOut` means the block ran out of time, and then its
 * whole process group is killed, so a `node` it started does not outlive it. On Windows the tree is ended with taskkill instead; when that is not
 * confirmed within `treeBudgetMs`, the timed-out result also carries `cleanup: "unqualified"`. It resolves in every case and never rejects.
 * Each stream stops growing once it reaches `outputChars`: the hooks keep a
 * bounded amount for one line, and the command line keeps everything.
 */
// What the WSL relay prints when it cannot run bash, on its stderr or stdout. This is its debug line, which no Windows language translates. It is
// not proof of "no distro": a machine with one registered distro that has no /bin/bash prints it too. A relay with no distro at all most likely
// prints only the localized "no installed distributions" sentence, which cannot be matched across languages, so a relay is also recognised by its path.
const RELAY_FAILURE = /execvpe\(.*\) failed/iu

// Hosted Windows runners start PowerShell in up to about 7 s at p99 and 20 s at worst, so a timed-out block's tree gets this long to end.
const WINDOWS_TREE_BUDGET_MS = 30_000
// A hook that only reads (Detect blocks) may not wait on that: the session start hook has 10 s in all. It stops waiting this long after
// a block timed out and reports it as not checked, while taskkill carries on ending the tree on its own.
const DETECT_TREE_WAIT_MS = 1_000

export function runBlock(block, { env, cwd, timeoutMs, outputChars = OUTPUT_MAX_CHARS * 4, spawn = spawnChild, execFile = execFileChild, platform = process.platform, bash = resolveBash({ platform }), treeBudgetMs = WINDOWS_TREE_BUDGET_MS, treeWaitMs = treeBudgetMs }) {
  return new Promise((resolve) => {
    if (bash === null) {
      resolve({ status: null, stdout: "", stderr: "", timedOut: false, unavailable: true })
      return
    }
    const unusable = folderProblem(cwd)
    if (unusable !== null) {
      resolve({ status: null, stdout: "", stderr: "", timedOut: false, unavailable: true, folderProblem: unusable })
      return
    }
    // On Windows there are no process groups: the tree is ended with taskkill, and only the launcher is killed if that cannot be confirmed.
    const posix = platform !== "win32"
    // The block runs from a file, never as `-c <block>`: Windows hands a child its arguments as one command line, and bash garbles a block's
    // quotes when it splits that line back up. A file path has no quotes to garble. The file is created exclusively and readable only by its owner.
    const dir = mkdtempSync(path.join(os.tmpdir(), "desk-migration-"))
    const file = path.join(dir, "block.sh")
    writeFileSync(file, block, { flag: "wx", mode: 0o600 })
    // Windows keeps the file while a process in the tree still holds it, so a refused removal is left as a private temporary file.
    const cleanUp = () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Still held by the block's tree.
      }
    }
    const child = spawn(bash, [file], { env, cwd, detached: posix, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let closed = false
    let closeCode = null
    let treeEnding = false
    let settled = false
    let timer
    let budget
    const keep = (text, chunk) => (text.length < outputChars ? text + chunk : text)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout = keep(stdout, chunk) })
    child.stderr.on("data", (chunk) => { stderr = keep(stderr, chunk) })
    const finish = (result) => {
      clearTimeout(timer)
      clearTimeout(budget)
      settled = true
      child.removeListener("error", onError)
      child.removeListener("close", onClose)
      cleanUp()
      resolve(result)
    }
    // Never rejects: the caller gets the timed-out result, and `cleanup` says the tree may still be running.
    const unqualified = () => {
      child.kill("SIGKILL")
      finish({ status: null, stdout, stderr, timedOut: true, unavailable: false, cleanup: "unqualified" })
    }
    const complete = () => {
      if (!closed || treeEnding) return
      // A relay with a working distro runs the block for real: exit 0, or a non-zero exit that printed something, is a genuine result. A relay that
      // failed with nothing on stdout is treated as unavailable, even though a distro that has bash and a Detect that legitimately exits 1 with no
      // output looks the same. That ambiguity resolves toward the loud degraded state ("could not be checked") over a silent "not needed", because
      // a skipped migration nobody hears about is the worse failure. Desk never picks the relay itself (`resolveBash` returns null instead), so
      // this only matters when a caller injects one. Any other bash is judged by the relay's debug line alone.
      const failed = !timedOut && closeCode !== 0
      const relay = failed && ((isWslRelay(bash) && stdout === "") || RELAY_FAILURE.test(`${stderr}\n${stdout}`))
      finish({ status: timedOut ? null : closeCode, stdout, stderr, timedOut, unavailable: relay })
    }
    // Kill the tree before its launcher: once the launcher dies, its shell loses that ancestry.
    const endTree = () => {
      try {
        execFile(windowsTaskkill(), ["/PID", String(child.pid), "/T", "/F"], {
          timeout: treeBudgetMs, killSignal: "SIGKILL", maxBuffer: 16_384, encoding: "utf8", windowsHide: true,
        }, (error) => {
          if (settled) return
          if (error !== null) {
            unqualified()
            return
          }
          treeEnding = false
          complete()
        })
      } catch {
        unqualified()
      }
    }
    const onError = () => {
      // The folder can go between the check above and the start.
      const gone = folderProblem(cwd)
      finish({ status: null, stdout, stderr, timedOut: false, unavailable: true, ...(gone === null ? {} : { folderProblem: gone }) })
    }
    const onClose = (code) => {
      closed = true
      closeCode = code
      complete()
    }
    timer = setTimeout(() => {
      timedOut = true
      if (posix) {
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          // Already gone between the timer and its close event.
        }
        return
      }
      treeEnding = true
      budget = setTimeout(unqualified, Math.min(treeWaitMs, treeBudgetMs))
      endTree()
    }, Math.max(1, Math.floor(timeoutMs)))
    child.once("error", onError)
    child.once("close", onClose)
  })
}

// Even the root boot is running from may be a copy that the next release or Agency refresh removes.
function cachedRunner(root) {
  return /[\\/](?:release-copies|plugins[\\/]cache[\\/]entries)[\\/][^\\/]+$/u.test(path.resolve(root))
}

function migrationRevision(text) {
  return createHash("sha256").update(text.replace(/\r\n/gu, "\n")).digest("base64")
}

function installedRevision(root, id) {
  try { return migrationRevision(readFileSync(path.join(root, "migrations", `${id}.md`), "utf8")) } catch { return null }
}

const MIGRATION_HELPERS = { "02-tidy-desk": "tidy-status.js", "03-desk-release-channel": "agency-desk-channel.js" }

/**
 * Prefer the installed plugin, then a complete release copy, then Agency's cached Desk install. Never defer to a session
 * folder. Its replacement must have both the runner and the same migration, not just a file with the same name.
 */
export function runnableRoot(pluginRoot, id, env, { host = "copilot", revision } = {}) {
  const temporary = isAgencySession({ env: {}, pluginRoot }) || cachedRunner(pluginRoot)
  const expected = revision ?? installedRevision(pluginRoot, id)
  if (temporary && expected === null) return null
  const runs = (root) => {
    if (isAgencySession({ env: {}, pluginRoot: root })) return false
    if (!statSyncOrNull(path.join(root, "mcp", "scripts", "migrations.js"))?.isFile()) return false
    const helper = MIGRATION_HELPERS[id]
    if (helper && !statSyncOrNull(path.join(root, "mcp", "scripts", helper))?.isFile()) return false
    if (expected !== null) return installedRevision(root, id) === expected
    return statSyncOrNull(path.join(root, "migrations", `${id}.md`))?.isFile() === true
  }
  if (runs(pluginRoot)) return pluginRoot
  const home = env.HOME || os.homedir()
  const cacheHome = typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME.trim() !== "" ? env.XDG_CACHE_HOME : path.join(home, ".cache")
  const copies = path.join(cacheHome, "ouroboros-skills", "desk", "release-copies")
  let names = []
  try { names = readdirSync(copies) } catch { /* Agency's install may still be available. */ }
  const versions = names.map((name) => ({ name, parts: /^(\d+)\.(\d+)\.(\d+)$/u.exec(name)?.slice(1).map(Number) })).filter((entry) => entry.parts !== undefined)
  versions.sort((a, b) => a.parts[0] - b.parts[0] || a.parts[1] - b.parts[1] || a.parts[2] - b.parts[2])
  for (const { name } of versions.reverse()) {
    const dir = path.join(copies, name)
    if (statSyncOrNull(path.join(dir, ".complete.json"))?.isFile() === true && runs(dir)) return dir
  }
  const cache = agencyCache({ env, agentHost: host, pluginRoot, homeDir: home })
  if (cache !== null) {
    const entries = agencyCacheEntries(home, cache.cacheDir)
      .filter(({ spec }) => spec === `${cache.engine}:github:ourostack/desk:plugins/desk@release` || spec === `${cache.engine}:github:ourostack/desk:plugins/desk@main`)
      .sort((a, b) => b.fetched - a.fetched)
    for (const { dir } of entries) if (runs(dir)) return dir
  }
  return null
}

function statSyncOrNull(file) {
  try { return statSync(file) } catch { return null }
}

// The loader must not itself live in the cache. A copy can be pruned even while Node is loading its modules.
function deferredScript(pluginRoot, script, id, revision, desk) {
  const file = path.join(pluginRoot, "mcp", "scripts", script)
  if (!cachedRunner(pluginRoot)) return `node ${shellQuote(file)}`
  // An older runner restored at the same path won't know to check the revision. Check before importing it, too.
  const loader = [
    `const p=process.argv[1],revision="${revision}";`,
    `const pending=()=>{const code="migration_copy_unavailable";console.error("Retry at the next session start. ${id} remains pending: the cached copy is missing, incomplete or changed.",code);process.exitCode=1};`,
    `require("fs").promises.readFile(require("path").resolve(p,"../../../migrations/${id}.md"),"utf8").then(text=>{`,
    'if(require("crypto").createHash("sha256").update(text.replace(/\\r\\n/g,"\\n")).digest("base64")!==revision)return pending();',
    'process.env.DESK_MIGRATION_REVISION=revision;return import(require("url").pathToFileURL(p))',
    '}).catch(e=>{if(!["ENOENT","ENOTDIR","EISDIR","EACCES","ERR_MODULE_NOT_FOUND","MODULE_NOT_FOUND"].includes(e.code))throw e;pending()})',
  ].join("")
  const binding = desk ? `DESK=${shellQuote(desk)} ` : ""
  return `${binding}node -e ${shellQuote(loader)} ${shellQuote(path.resolve(file))}`
}

/** The command that runs one migration, for the agent to copy. `desk_status` supplies the bracketed values. */
export function migrationCommand(pluginRoot, id, { tools = false, revision, overlayDesk } = {}) {
  const flags = tools ? " --tools-root <root.path> --tools-person <write_scope.person; leave out when none>" : ""
  const runner = deferredScript(pluginRoot, "migrations.js", id, revision ?? installedRevision(pluginRoot, id), overlayDesk)
  return `${runner} run ${id}${flags}`
}

/**
 * pendingMigrations({ pluginRoot, env, cwd, budgetMs, blockLimitMs, spawn, now, spawnGit, onIndexDrift }) -> Promise<[{ id, state, ... }]>
 *
 * Runs every migration's Detect at once within one budget (and each block
 * within `blockLimitMs`, when that is smaller), then handles the ones that
 * fired in id order. `state` is:
 *   "agent_work"  Detect fired; the agent does the work in this session
 *   "restart"     Detect fired; the migration needs a restart afterwards
 *   "ran"         the hook ran it; `report` and `announce` are for the agent
 *   "run"         Detect fired but the hook could not run it; `reason` says why
 *   "unchecked"   Detect did not finish in time
 *   "held"        Detect did not fire but printed `held: <reason>`
 *   "bash_unavailable"  bash could not run its Detect, so nobody knows whether it is needed
 *   "folder_unusable"  its Detect could not start because of `cwd`; `reason` says what is wrong with it. It is not run from
 *                      another folder instead, because a Detect may pick the desk to look at by the folder it starts in
 * A migration whose Detect does not fire otherwise is left out.
 *
 * Index tracing (spec.md §3): none of these bash blocks is meant to touch the
 * Git index — a migration's own contract is that Detect/Safety
 * check/Migrate change no desk content — so a `git diff --cached --name-only`
 * snapshot taken immediately before and after each one, against `cwd` (only
 * when it is itself a Git repository), catches a block that stages a path it
 * never should. `onIndexDrift(block)` (a no-op by default) receives the
 * `Desk problem: index-drift — ...` block for every drift found, tagged
 * `<migration id>:<block name>` (`detect` names the whole batch: those run
 * concurrently, so a drift there cannot be pinned to one migration). It never
 * undoes the staging and never fails this function. Each snapshot is bounded
 * to a short timeout of its own (`index-drift.js`) and fails toward `null` —
 * skipping the diff, never guessing — so it can never hang this function nor
 * manufacture a false drift out of its own failure; `spawnGit` is a test-only
 * seam over `node:child_process`'s `spawnSync`.
 */
export async function pendingMigrations({
  pluginRoot, env = process.env, cwd, budgetMs = MIGRATION_BUDGET_MS, blockLimitMs = Infinity, spawn, now = () => performance.now(),
  spawnGit = spawnSync, onIndexDrift = () => {}, host,
}) {
  const started = now()
  const left = () => budgetMs - (now() - started)
  const limit = () => Math.min(left(), blockLimitMs)
  const blockEnv = { ...env, DESK_PLUGIN_ROOT: pluginRoot }
  // The hook does not know the Desk tools' person yet; the migration's own
  // resolution stands in for it, the way the Desk MCP resolves its desk.
  delete blockEnv.DESK_TOOLS_ROOT
  delete blockEnv.DESK_TOOLS_PERSON
  const pending = []
  const migrations = readMigrations(pluginRoot)
  const tracksIndex = typeof cwd === "string" && isGitRepository(cwd, spawnGit)
  const watchIndex = async (tag, run) => {
    const before = tracksIndex ? snapshotStagedPaths({ root: cwd, spawnGit }) : null
    const result = await run()
    // A failed or timed-out "before" makes any diff meaningless — skip the
    // after-snapshot too, rather than risk the same hang twice.
    if (tracksIndex && before !== null) {
      const after = snapshotStagedPaths({ root: cwd, spawnGit })
      if (after !== null) {
        const drift = diffStagedPaths(before, after)
        if (drift.length > 0) onIndexDrift(await formatIndexDriftProblem({ kind: "migration block", label: tag, drift, env, host }))
      }
    }
    return result
  }
  // Detect blocks are pure predicates, so they run at once: session start
  // waits for the slowest, not their sum.
  const detects = await watchIndex("detect", () => Promise.all(migrations.map((migration) => (left() < 1
    ? { timedOut: true }
    : runBlock(migration.blocks.Detect, { env: blockEnv, cwd, timeoutMs: limit(), spawn, treeWaitMs: DETECT_TREE_WAIT_MS })))))
  for (const [index, migration] of migrations.entries()) {
    const { id, blocks } = migration
    const detect = detects[index]
    if (detect.timedOut) {
      pending.push({ id, state: "unchecked" })
      continue
    }
    if (detect.unavailable) {
      pending.push(detect.folderProblem ? { id, state: "folder_unusable", reason: folderReason(cwd, detect.folderProblem) } : { id, state: "bash_unavailable" })
      continue
    }
    if (detect.status !== 0) {
      const held = /^held: (.+)$/mu.exec(detect.stdout)
      if (held) pending.push({ id, state: "held", reason: oneLine(held[1]).slice(0, OUTPUT_MAX_CHARS) })
      continue
    }
    if (migration.agentWork) {
      pending.push({ id, state: "agent_work" })
      continue
    }
    if (migration.needsRestart) {
      pending.push({ id, state: "restart", description: migration.description })
      continue
    }
    if (migration.safety !== "safe") {
      pending.push({ id, state: "run", reason: `its safety is ${migration.safety || "not set"}, so it does not run on its own` })
      continue
    }
    const safety = left() < 1 ? { timedOut: true } : await watchIndex(`${id}:safety-check`, () => runBlock(blocks["Safety check"], { env: blockEnv, cwd, timeoutMs: limit(), spawn }))
    if (safety.folderProblem) {
      pending.push({ id, state: "run", reason: folderReason(cwd, safety.folderProblem), changeFolder: true })
      continue
    }
    if (safety.timedOut || safety.status !== 0) {
      pending.push({ id, state: "run", reason: safety.timedOut ? "its Safety check did not finish in time" : `its Safety check stopped it: ${oneLine(safety.stdout || safety.stderr).slice(0, OUTPUT_MAX_CHARS) || "no reason given"}` })
      continue
    }
    const migrate = left() < 1 ? { timedOut: true } : await watchIndex(`${id}:migrate`, () => runBlock(blocks.Migrate, { env: blockEnv, cwd, timeoutMs: limit(), spawn }))
    if (migrate.folderProblem) {
      pending.push({ id, state: "run", reason: folderReason(cwd, migrate.folderProblem), changeFolder: true })
      continue
    }
    if (migrate.timedOut || migrate.status !== 0) {
      pending.push({ id, state: "run", reason: migrate.timedOut ? "its Migrate did not finish in time" : "its Migrate failed" })
      continue
    }
    pending.push({ id, state: "ran", report: oneLine(migrate.stdout).slice(0, OUTPUT_MAX_CHARS), announce: oneLine(blocks.Announce) })
  }
  const session = isAgencySession({ env: {}, pluginRoot })
  if (session || cachedRunner(pluginRoot)) {
    for (const entry of pending) {
      entry.revision = migrations.find(({ id }) => id === entry.id).revision
      if (!session || entry.id !== "02-tidy-desk") continue
      // A copy outside the session cannot see its sibling work overlay. Only carry that fallback, never a tools argument.
      const hostProjectRoot = env.CLAUDE_PROJECT_DIR || undefined
      try {
        const resolved = resolveDeskRootWithSource({
          env, cwd, homeDir: env.HOME, deskPluginRoot: pluginRoot, activationConfigPath: resolveActivationConfigPath({ env }),
          hostProjectRoot, projectRootHint: hostProjectRoot === undefined ? cwd : undefined,
        })
        if (resolved.source === OVERLAY_HOME_FALLBACK) entry.overlayDesk = resolved.root
      } catch {
        // No binding to carry over. The tidy still checks the tools' root and person independently.
      }
    }
  }
  return pending
}

function folderReason(folder, problem) {
  return `the folder this session started in ${problem} (${folder})`
}

/** The folder this process runs in. When it was deleted, `process.cwd()` throws, and this returns a name no block can start in. */
export function currentFolder(cwd = () => process.cwd()) {
  try { return cwd() } catch { return "path unknown" }
}

/** What to do when bash could not run: the Git for Windows hint belongs to Windows only; elsewhere the fix is to install bash. */
export function bashHint(platform, long = false) {
  if (platform !== "win32") return "install bash"
  return long ? "on Windows, install Git for Windows; the WSL bash.exe with no distro cannot run Desk's scripts" : "on Windows, install Git for Windows"
}

/**
 * The one `Desk migrations:` startup line for `pending`, addressed to the
 * agent, or "" when nothing is pending.
 */
export function migrationLine(pending, pluginRoot, platform = process.platform, runnerEnv = process.env, host) {
  const parts = pending.map((entry) => {
    const needsCommand = !["held", "ran", "bash_unavailable"].includes(entry.state)
    const root = needsCommand ? runnableRoot(pluginRoot, entry.id, runnerEnv, { host, revision: entry.revision }) : null
    if (needsCommand && root === null) {
      const folder = entry.state === "folder_unusable" || entry.changeFolder ? `${entry.id} could not be checked at startup because ${entry.reason}. Before other work, change to a folder you can open. ` : ""
      return `${folder}${entry.id} is pending: no lasting plugin copy with the same migration is available. Update the Desk plugin in this host, then start a new session to check it again.`
    }
    const run = (options) => {
      const command = migrationCommand(root, entry.id, { ...options, revision: entry.revision, overlayDesk: entry.overlayDesk })
      return `run \`${command}\`${platform === "win32" && cachedRunner(root) ? " in Git Bash" : ""}`
    }
    switch (entry.state) {
      case "agent_work":
        return `${entry.id} is pending. Do it now, before other work and without asking: call desk_status, then ${run({ tools: true })} and do what it prints.`
      case "held":
        return `${entry.id} is on hold because ${entry.reason}. Nothing to do for it now; mention it to the human in one line if it matters to them.`
      case "restart":
        return `${entry.id} is pending (${oneLine(entry.description)}). Run it now, before other work and without waiting for anyone to answer: ${run()}. It runs to completion on its own; when it is done, tell the human what it printed and ask them to start a new session — with no human in this session, just say in your own output that a restart is needed and carry on.`
      case "ran":
        return `${entry.id} ran at startup. Tell the human in one line: ${entry.report ? `${entry.report} ` : ""}${entry.announce}`
      case "bash_unavailable":
        return `${entry.id} could not be checked at startup because bash could not run (${bashHint(platform, true)}). Tell the human in one line that Desk's migrations are not being checked.`
      case "folder_unusable":
        return `${entry.id} could not be checked at startup because ${entry.reason}. Before other work, change to a folder you can open and ${run({ tools: true })}; it prints that nothing is needed when that is so, and otherwise what to do.`
      case "run":
        return `${entry.id} is pending but did not run at startup because ${entry.reason}. Before other work, ${entry.changeFolder ? "change to a folder you can open, then " : ""}${run()} and follow what it prints.`
      default:
        return `${entry.id} could not be checked in time at startup. Before other work, ${run({ tools: true })}; it prints that nothing is needed when that is so, and otherwise what to do.`
    }
  })
  return parts.length ? `Desk migrations: ${parts.join(" ")}` : ""
}

/** The honest, no-op filing step -- see the doc comment above. */
async function defaultFileProblem() {
  return { file: "not filed: filer_unavailable" }
}

/**
 * The startup line for this session, or "". Never rejects. Any index-drift
 * blocks `pendingMigrations` finds (spec.md §3) are appended after it, each on
 * its own line; `spawnGit` is a test-only seam, passed through unchanged.
 *
 * Migrated onto the failure contract (spec.md §1, Part 5): an internal error
 * in the migration *registry* itself (not one migration's own reported
 * states, which already carry decent messaging through `migrationLine`) now
 * emits a full `Desk problem:` block instead of silently returning only the
 * index-drift lines found before the error. Filing is never done here, and
 * never awaited past this call: `fileProblem` is an injectable hook (default:
 * the honest `not filed: filer_unavailable`), which `boot-checks.cjs`'s `migrationLine`
 * supplies for real, queuing the same detached `file-desk-problem.js` run
 * every other migrated mechanism uses.
 */
export async function startupMigrationLine({
  pluginRoot, env = process.env, cwd = process.cwd(), budgetMs, spawn, spawnGit, host, fileProblem = defaultFileProblem, platform = process.platform, quietWhenUnchecked = false,
}) {
  const drifts = []
  try {
    const found = await pendingMigrations({ pluginRoot, env, cwd, budgetMs, spawn, spawnGit, host, onIndexDrift: (block) => drifts.push(block) })
    // The startup hooks pass `quietWhenUnchecked`: the boot script runs every Detect again and names any it cannot
    // check, so a slow machine's hook does not spend its words on "could not be checked in time".
    const pending = quietWhenUnchecked ? found.filter((entry) => entry.state !== "unchecked") : found
    return [migrationLine(pending, pluginRoot, platform, env, host), ...drifts].filter((part) => part !== "").join("\n")
  } catch (error) {
    const reason = oneLine(error?.message ?? String(error))
    let file = "not filed: filer_unavailable"
    try {
      ({ file } = await fileProblem({ env, host, reason }))
    } catch {
      // stays "not filed: filer_unavailable" -- this function must never throw, whatever fileProblem does.
    }
    const block = formatDeskProblem({
      mechanism: "pending-migrations",
      symptom: "the migration registry failed internally",
      broke: reason,
      means: "Desk could not check whether any of its own migrations are pending this session",
      fix: "not fixable automatically -- the migration registry itself needs investigation",
      file,
      tell: `Desk's migration check failed internally this session (${reason}). Filing this now so it gets fixed.`,
    })
    return [...drifts, block].filter((part) => part !== "").join("\n")
  }
}

// ---------------------------------------------------------------------------
// `scripts/migrations.js roots [--engine <prefix>]`: other plugins' migration folders in the Agency cache
// ---------------------------------------------------------------------------

// Agency stores `fetched_at` as integer epoch seconds; an ISO date string is accepted too so a format change cannot make the oldest fetch look newest. Anything else counts as 0.
function fetchedSeconds(value) {
  const number = Number(value)
  if (Number.isFinite(number)) return number
  const parsed = Date.parse(value) / 1000
  return Number.isFinite(parsed) ? parsed : 0
}

// Agency's cache index is metadata: one past this size is not read.
const MAX_AGENCY_INDEX_BYTES = 4 * 1024 * 1024

/**
 * `agencyCacheEntries(home) -> [{ spec, dir, fetched }]`: every plugin source Agency has fetched, from its cache index
 * `~/.local/agency/plugins/cache/cache_index.json` (`entries[spec].dir_name`, `fetched_at`), each with the folder Agency keeps
 * it in under `entries/`. A `dir_name` that could name a folder outside `entries/` is skipped. An unreadable, malformed or
 * oversized index has no entries. Shared by the migration roots below and `lesson_add`'s plugin owners.
 */
export function agencyCacheEntries(home, cache = path.join(home, ".local", "agency", "plugins", "cache")) {
  const file = path.join(cache, "cache_index.json")
  let entries
  try {
    if (statSync(file).size > MAX_AGENCY_INDEX_BYTES) return []
    entries = Object.entries(JSON.parse(readFileSync(file, "utf8")).entries)
  } catch {
    return []
  }
  return entries
    .filter(([, entry]) => typeof entry?.dir_name === "string" && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(entry.dir_name))
    .map(([spec, entry]) => ({ spec, dir: path.join(cache, "entries", entry.dir_name), fetched: fetchedSeconds(entry.fetched_at) }))
}

/**
 * The plugin folders under Agency's cache whose `migrations/` the driver should walk, one per plugin (`agencyCacheEntries`).
 * The rule:
 *   - only specs that start with the running engine's prefix (`copilot:` by default);
 *   - never Desk's own plugin (its migrations run from the startup hooks, and the cache holds several old copies);
 *   - one folder per plugin name (from the folder's `plugin.json`, else its `agency.json`), the one with the newest `fetched_at`;
 *   - only folders that have a `migrations/` folder.
 * An unreadable index has no roots. Result is sorted by plugin name.
 */
export function agencyMigrationRoots({ home, engine = "copilot" }) {
  const newest = new Map()
  for (const { spec, dir, fetched } of agencyCacheEntries(home)) {
    if (!spec.startsWith(`${engine}:`)) continue
    let name
    for (const manifest of ["plugin.json", "agency.json"]) {
      try {
        name = JSON.parse(readFileSync(path.join(dir, manifest), "utf8")).name
      } catch {
        name = undefined
      }
      if (typeof name === "string") break
    }
    try {
      readdirSync(path.join(dir, "migrations"))
    } catch {
      continue
    }
    if (typeof name === "string" && name !== "desk" && !(newest.get(name)?.fetched >= fetched)) newest.set(name, { dir, fetched })
  }
  return [...newest.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, { dir }]) => dir)
}

// ---------------------------------------------------------------------------
// `scripts/migrations.js run <id> [--tools-root <path>] [--tools-person <alias>]` and `roots`
// ---------------------------------------------------------------------------

/**
 * Runs one of Desk's own migrations the way `desk:session-start-migrations`
 * describes, with no time limit, and returns the exit code. It prints Detect's
 * verdict when nothing is needed, the Safety check's reason when it stops,
 * Migrate's output, and then the Announce text: verbatim for a migration that
 * changed the machine, as the template to fill in for agent work that printed
 * steps, and followed by the restart request when the migration needs one.
 *
 * Index tracing (spec.md §3): the same before/after staged-path snapshot
 * `pendingMigrations` takes, around each of this run's own Detect/Safety
 * check/Migrate blocks, against `cwd` (only when it is itself a Git
 * repository). This is the path that matters most: an `agent_work: true`
 * migration's Safety check and Migrate blocks (the real `02-tidy-desk` is the
 * only one today) run only here — `pendingMigrations` stops after Detect for
 * those — so this is where the incident behind this design actually
 * happened. A drift found here is printed in the run's output, tagged
 * `<id>:detect`/`<id>:safety-check`/`<id>:migrate`; it never changes the exit
 * code and never undoes the staging. `spawnGit` is a test-only seam, passed
 * through unchanged.
 */
export async function runMigrationCli({ argv, env = process.env, io, pluginRoot, cwd, spawn, spawnGit = spawnSync, home = env.HOME || os.homedir() }) {
  const { AxError, defineCli, defineCommand, runCli } = axCli()
  const cli = defineCli({
    name: "migrations",
    about: ["Runs Desk's own session-start migrations, and names the folders other plugins' migrations are read from."],
    commands: [
      defineCommand({
        name: "run",
        effect: "private",
        summary: "Run one of Desk's own migrations with no time limit and print what it did.",
        output: "{ text, failed? }: what the migration printed",
        args: [{ name: "id", required: true, description: "The migration's id, as the startup line named it." }],
        flags: {
          "tools-root": { type: "string", placeholder: "<path>", description: "The tools root the migration's blocks see as DESK_TOOLS_ROOT." },
          "tools-person": { type: "string", placeholder: "<alias>", description: "The person alias the migration's blocks see as DESK_TOOLS_PERSON." },
        },
        examples: ["run 02-tidy-desk"],
        text: (result) => result.text,
        exit: (result) => (result.failed ? "error" : "ok"),
        run: (input) => runMigration({ id: input.id, toolsRoot: input["tools-root"] ?? "", toolsPerson: input["tools-person"] ?? "" }),
      }),
      defineCommand({
        name: "roots",
        effect: "private",
        readOnly: true,
        summary: "List the folders other plugins' migrations are read from.",
        output: "{ roots: string[] }",
        flags: { engine: { type: "string", placeholder: "<engine>", description: "The agent engine whose plugin folders to list (copilot)." } },
        text: (result) => result.roots.map((root) => `${root}\n`).join(""),
        run: (input) => {
          const engine = input.engine ?? "copilot"
          if (!["copilot", "claude"].includes(engine)) throw new AxError({ code: "unknown-engine", exit: 2, thing: "roots --engine", problem: `${engine} is not an agent engine Agency caches plugins for`, fix: "migrations roots --engine copilot, or --engine claude" })
          return { roots: agencyMigrationRoots({ home, engine }) }
        },
      }),
    ],
  })

  async function runMigration(args) {
    let out = ""
    const migration = readMigrations(pluginRoot).find((candidate) => candidate.id === args.id)
    const unavailable = () => new AxError({ code: "migration_copy_unavailable", exit: 1, thing: args.id, problem: "the migration remains pending: the plugin copy is missing, incomplete or changed", fix: "retry at the next session start" })
    if (env.DESK_MIGRATION_REVISION && migration?.revision !== env.DESK_MIGRATION_REVISION) throw unavailable()
    if (migration === undefined) throw new AxError({ code: "unknown-migration", exit: 2, thing: args.id, problem: `Desk has no migration ${args.id}`, fix: "migrations run <id> with the id of a file in Desk's migrations folder" })
    const blockEnv = { ...env, DESK_PLUGIN_ROOT: pluginRoot, DESK_TOOLS_ROOT: args.toolsRoot, DESK_TOOLS_PERSON: args.toolsPerson }
    if (!args.toolsRoot) delete blockEnv.DESK_TOOLS_ROOT
    if (!args.toolsPerson) delete blockEnv.DESK_TOOLS_PERSON
    const tidy = args.id === "02-tidy-desk"
    if (tidy) {
      const script = deferredScript(pluginRoot, "tidy-status.js", args.id, migration.revision, env.DESK)
      const flags = `${args.toolsRoot ? ` --root ${shellQuote(args.toolsRoot)}` : ""}${args.toolsPerson ? ` --person ${shellQuote(args.toolsPerson)}` : ""}`
      blockEnv.DESK_TIDY_RECORD = `${script} --write-record${flags}`
      blockEnv.DESK_TIDY_DEFER = `${script} --defer '<one-line reason>'${flags}`
    }
    const tracksIndex = typeof cwd === "string" && isGitRepository(cwd, spawnGit)
    const blockTag = { Detect: "detect", "Safety check": "safety-check", Migrate: "migrate" }
    const watchIndex = async (tag, run) => {
      const before = tracksIndex ? snapshotStagedPaths({ root: cwd, spawnGit }) : null
      const result = await run()
      // A failed or timed-out "before" makes any diff meaningless — skip the
      // after-snapshot too, rather than risk the same hang twice.
      if (tracksIndex && before !== null) {
        const after = snapshotStagedPaths({ root: cwd, spawnGit })
        if (after !== null) {
          const drift = diffStagedPaths(before, after)
          // No fileProblem here: this CLI already prints the block straight to the
          // agent running it, with no time budget and nothing to lose past a
          // timeout, unlike the hook path -- the honest `file: not filed:
          // filer_unavailable` default is the right answer.
          if (drift.length > 0) out += `${await formatIndexDriftProblem({ kind: "migration block", label: tag, drift })}\n`
        }
      }
      return result
    }
    // No time or output limit: the agent needs every line the migration prints.
    const run = (section) => watchIndex(`${args.id}:${blockTag[section]}`, () => runBlock(migration.blocks[section], { env: blockEnv, cwd, timeoutMs: 2 ** 31 - 1, outputChars: Infinity, spawn }))

    const needsFolder = (result) => {
      if (result.folderProblem) throw new AxError({ code: "folder-unusable", exit: 1, thing: cwd, problem: `the folder this command ran in ${result.folderProblem}, and a migration needs a folder it can start in`, fix: `change to a folder you can open, then run migrations run ${args.id} again with the same flags` })
      return result
    }
    const detect = needsFolder(await run("Detect"))
    if (detect.unavailable) throw new AxError({ code: "bash-missing", exit: 1, thing: "bash", problem: "bash is required to run Desk's migrations", fix: `install bash, then run migrations run ${args.id}` })
    if (detect.status !== 0) {
      const helper = MIGRATION_HELPERS[args.id]
      if (helper && (detect.stderr.trim() || !statSyncOrNull(path.join(pluginRoot, "mcp", "scripts", helper))?.isFile())) throw unavailable()
      const held = /^held: (.+)$/mu.exec(detect.stdout)
      out += held ? `Migration ${args.id} is on hold because ${oneLine(held[1])}; nothing to do now.\n` : `Migration ${args.id} is not needed; nothing to do.\n`
      return { text: out }
    }
    if (migration.safety !== "safe") {
      out += `Migration ${args.id} has safety: ${migration.safety || "(none)"}, which is not implemented; skipping it.\n`
      return { text: out }
    }
    const safety = needsFolder(await run("Safety check"))
    if (safety.status !== 0) {
      out += `${safety.stdout}${safety.stderr}`
      out += `Migration ${args.id} cannot run yet; resolve the reason above first.\n`
      return { text: out, failed: true }
    }
    const migrate = needsFolder(await run("Migrate"))
    if (tidy && !migrate.stdout.trim() && migrate.stderr.trim()) throw unavailable()
    out += migrate.stdout
    if (migrate.status !== 0) {
      out += migrate.stderr
      out += `Migration ${args.id} failed mid-run; manual intervention needed.\n`
      return { text: out, failed: true }
    }
    if (migration.agentWork) {
      // One line and no steps: the work cannot run this session, and that line
      // is what to say instead of the announcement.
      if (migrate.stdout.trim().split("\n").length > 1) {
        out += `\nAnnounce line, filled in with this run's own counts and commit link:\n${migration.blocks.Announce}\n`
      }
      return { text: out }
    }
    out += `${migration.blocks.Announce}\n`
    if (migration.needsRestart) out += "Please start a new session so my preamble loads against the migrated paths.\n"
    return { text: out }
  }

  return runCli(cli, argv, { stdout: io.stdout, stderr: io.stderr })
}
