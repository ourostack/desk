import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

const install = process.cwd()
const version = JSON.parse(readFileSync(join(install, "plugins/desk/plugin.json"))).version
const load = (file) => import(pathToFileURL(join(install, file)).href)
const row = (kind, values) => console.log(JSON.stringify({ kind, version, ...values }))
const git = (root, args, extra = {}) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", ...extra })
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

if (process.argv.includes("--admission")) {
  const { makeGitDesk, startDesk } = await load("tests/desk/mcp/__tests__/runtime/_admission_fixtures.js")
  const preload = join(install, "tests/desk/mcp/__tests__/launch/stalled_start_preload.cjs")
  const fixture = await makeGitDesk("independent-admission-")
  const file = join(fixture.root, "slow")
  const session = await startDesk(fixture, {
    entry: "bootstrap", args: ["--root", fixture.desk],
    env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, DESK_TEST_STALLED_START: file, DESK_TEST_SLOW_START: "190000", DESK_MCP_IDLE_MS: "180000" },
  })
  const call = { track: "ops", slug: "harbor-lights", log: "Synthetic ferry departed late" }
  try {
    const first = await session.call("task_update", call, { timeout: 60000 })
    row("admission-first", { code: first.payload.code, phase: first.payload.phase, restarting: first.payload.restarting })
    assert.equal(first.payload.code, "admitting")
    await delay(215000)
    const next = await session.call("task_update", call, { timeout: 60000 })
    const log = readFileSync(join(fixture.desk, "ops/harbor-lights/log.md"), "utf8")
    const count = log.split(call.log).length - 1
    const servers = readFileSync(`${file}.servers`, "utf8").trim().split("\n").length
    row("admission-after-quiet", { delayMs: 215000, status: next.payload.status, code: next.payload.code, count, servers })
    if (version === "3.2.1649") {
      assert.equal(next.payload.status, "logged")
      assert.equal(count, 1)
      assert.equal(servers, 1)
    }
  } finally {
    await session.close()
  }
}

if (process.argv.includes("--moves")) {
  const { renameTrack, moveTaskWith } = await load("plugins/desk/mcp/src/tools/move.js")
  const { task_update } = await load("plugins/desk/mcp/src/tools/task.js")
  const card = "---\nschema_version: 1\ntitle: Job\nstatus: doing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Job\n"
  const track = "---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n\n## Tasks\n\n| Slug | State |\n|---|---|\n| `job` | doing |\n"
  for (const operation of ["track", "task"]) for (const kind of ["draft", "commit"]) {
    const root = mkdtempSync(join(process.env.RUNNER_TEMP, `move-${operation}-${kind}-`))
    const files = { "from/track.md": track, "from/job/task.md": card, "from/job/log.md": "# Log\n\nseed\n", "to/track.md": track.replace("| `job` | doing |\n", "") }
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(root, file, ".."), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    git(root, ["init", "-q", "-b", "main"])
    git(root, ["add", "."])
    git(root, ["commit", "-qm", "Synthetic seed"])
    let raced = false
    const source = "from/job/log.md"
    const destination = operation === "track" ? "renamed/job/log.md" : "to/moved/log.md"
    const spawnGit = (command, args, options) => {
      const subcommand = args[args.indexOf("-C") + 2]
      if (!raced && (subcommand === "mv" || (subcommand === "add" && args.includes("-A")))) {
        raced = true
        if (kind === "draft") appendFileSync(join(root, source), "\nDRAFT\n")
        else {
          const env = { ...process.env, GIT_INDEX_FILE: join(root, ".git", "other-index") }
          const blob = git(root, ["hash-object", "-w", "--stdin"], { input: `${files[source]}\nTHEIRS\n` })
          git(root, ["read-tree", "HEAD"], { env })
          git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${source}`], { env })
          git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "Synthetic competing commit"])])
        }
      }
      return spawnSync(command, args, options)
    }
    let answer
    try {
      const context = { deskRoot: root, schedulePush() {}, spawnGit }
      answer = operation === "track"
        ? await renameTrack({ ...context, input: { track: "from", to: "renamed" } })
        : await moveTaskWith(task_update, { ...context, input: { track: "from", slug: "job", to_track: "to", to_slug: "moved" } })
    } catch (error) {
      if (error.code !== "move_commit_or_finish_that_work") throw error
      answer = { refused: true, code: error.code, message: error.message }
    }
    assert.ok(raced, "the competing write must run after the initial check")
    const current = existsSync(join(root, destination)) ? destination : source
    const disk = readFileSync(join(root, current), "utf8")
    const committed = git(root, ["show", `HEAD:${current}`])
    row("move", { operation, race: kind, answer, current, disk, committed, status: git(root, ["status", "--porcelain"]) })
    if (version === "3.2.1649") {
      if (kind === "draft") {
        assert.match(disk, /DRAFT/)
        assert.doesNotMatch(committed, /DRAFT/)
      } else {
        assert.equal(answer.refused, true)
        assert.equal(current, source)
        assert.match(committed, /THEIRS/)
      }
    }
  }
}

if (process.argv.includes("--lanes")) {
  const { listLaneProcesses, steadyProcesses } = await load("plugins/desk/mcp/src/runtime/lanes.js")
  const agentRows = "10 1 501 8 claude\n99 1 501 8 node drains.js\n"
  const workerRow = "51 1 501 8 node server.js\n"
  const both = { ok: true, stdout: "10\n99\n51\n" }
  const idle = { ok: true, stdout: "10\n99\n" }
  const files = "p10\nfcwd\nn/synthetic/lane\n"
  const macList = ({ before = both, after = both, table = agentRows + workerRow, lsof = files, gone = [] } = {}, previous) => {
    const probes = [before, after]
    return listLaneProcesses({ platform: "darwin", uid: 501, self: 99, previous, gone: (pid) => gone.includes(pid), run: async (file, args) => {
      if (file === "pgrep") return probes.shift()
      if (file === "lsof") return { ok: true, stdout: lsof }
      if (args.includes("-p")) return after.ok ? { ok: true, stdout: gone.includes(51) ? "" : "51\n" } : after
      return { ok: true, stdout: table }
    } })
  }
  for (const [name, reads] of [
    ["follow-up-failed", [{ after: { ok: false, stdout: "" } }, { after: { ok: false, stdout: "" } }]],
    ["failed-and-missing", [{ table: agentRows, after: { ok: false, stdout: "" } }, { table: agentRows, after: { ok: false, stdout: "" } }]],
    ["confirmed-exit", [{ after: idle, gone: [51] }, { before: idle, after: idle, table: agentRows, gone: [51] }]],
    ["missing-ps", [{ table: agentRows, lsof: `${files}p51\nfcwd\nn/synthetic/lane\n` }, {}]],
    ["combined-omission", [{ lsof: `${files}p51\nfcwd\nn/synthetic/lane\n` }, { before: idle, table: agentRows, after: idle }]],
  ]) {
    let result
    try {
      result = await steadyProcesses((previous) => macList(reads.shift(), previous), async () => {})
    } catch (error) {
      if (!/process list|ps left out|no lane was judged|pgrep|lane process/.test(error.message)) throw error
      result = { refused: true, message: error.message }
    }
    row("mac-lanes", { name, result })
    if (version === "3.2.1649") {
      if (name === "confirmed-exit") assert.deepEqual(result.unreadable, [])
      else if (name === "follow-up-failed") assert.deepEqual(result.unreadable, [{ pid: 51, command: "node server.js" }])
      else assert.equal(result.refused, true)
    }
  }
  for (const [state, threads] of [["Z (zombie)", 1], ["Z (zombie)", 2], ["S (sleeping)", 1]]) {
    const result = await listLaneProcesses({
      platform: "linux", uid: 501, self: 99,
      run: async () => ({ ok: true, stdout: agentRows + workerRow }),
      readDir: async (dir) => dir === "/proc" ? ["10", "51", "99"] : [],
      readLink: async (file) => {
        if (file === "/proc/51/cwd") throw Object.assign(new Error("EACCES"), { code: "EACCES" })
        return "/synthetic/lane"
      },
      readText: async () => `Name:\tworker\nState:\t${state}\nPid:\t51\nThreads:\t${threads}\n`,
    })
    row("linux-lanes", { state, threads, result })
    if (version === "3.2.1649") {
      assert.deepEqual(result.unreadable.map((p) => p.pid), state.startsWith("Z") && threads === 1 ? [] : [51])
    }
  }
}
