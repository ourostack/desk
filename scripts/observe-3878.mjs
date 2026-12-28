#!/usr/bin/env node
// Disposable, synthetic release observation for issue #3878; not a product test.
import { spawnSync } from "node:child_process"
import { closeSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const commits = {
  "3.2.1589": "568e7139ec31f457f1552c2b7025078eea2d93df",
  "3.2.1590": "eda08df75bd505a39ec89cf3ce273260f305bd9c",
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, ...options })
  if (result.status !== 0 || result.error) throw new Error(`${command} failed (${result.status}): ${result.stderr || result.error}`)
  return result.stdout.trim()
}

if (process.argv[2] !== "--release") {
  const scratch = mkdtempSync(path.join(tmpdir(), "desk-observe-3878-"))
  try {
    for (const [version, commit] of Object.entries(commits)) {
      const release = path.join(scratch, version)
      const home = path.join(release, "home")
      const checkout = path.join(release, "plugin")
      mkdirSync(home, { recursive: true })
      mkdirSync(checkout, { recursive: true })
      const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_NOSYSTEM: "1", npm_config_cache: path.join(home, ".npm") }
      for (const name of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) if (process.env[name]) env[name] = process.env[name]
      run("git", ["init", "-q", checkout], { env })
      const remote = run("git", ["-C", repo, "remote", "get-url", "origin"])
      run("git", ["-C", checkout, "fetch", "--no-tags", "--depth=1", remote, commit], { env })
      run("git", ["-C", checkout, "checkout", "-q", "--detach", "FETCH_HEAD"], { env })
      run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: path.join(checkout, "plugins/desk/mcp"), env })
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--release", version, checkout, release], { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
      process.stdout.write(result.stdout || "")
      process.stderr.write(result.stderr || "")
      if (result.status !== 0 || result.error) throw new Error(`release probe failed: ${result.status} ${result.error || ""}`)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
} else {
  const [, , , version, checkout, release] = process.argv
  const plugin = path.join(checkout, "plugins/desk")
  const actual = JSON.parse(readFileSync(path.join(plugin, "plugin.json"), "utf8")).version
  if (actual !== version) throw new Error(`Expected ${version}, got ${actual}`)
  const mcp = path.join(plugin, "mcp")
  const smokeRoot = path.join(release, "smoke")
  mkdirSync(smokeRoot, { recursive: true })
  const handshake = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "observer", version: "1" } } }) + "\n"
  const boot = run(process.execPath, [path.join(mcp, "bootstrap.cjs")], { input: handshake, env: { ...process.env, DESK: smokeRoot, DESK_MCP_IDLE_MS: "0" }, timeout: 30000 })
  const serverVersion = JSON.parse(boot.split("\n")[0]).result.serverInfo.version
  if (serverVersion !== version) throw new Error(`Unexpected server version ${serverVersion}`)
  console.log(JSON.stringify({ version, bootstrap: serverVersion }))
  const { task_create, task_archive } = await import(pathToFileURL(path.join(mcp, "src/tools/task.js")).href)
  const src = "t/mode-proof"
  const dst = "t/_archive/mode-proof"
  const git = (root, ...args) => run("git", ["-C", root, ...args])
  const write = (root, file, text) => {
    const target = path.join(root, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  async function fixture(name, track = false) {
    const root = path.join(release, "scenarios", name)
    mkdirSync(root, { recursive: true })
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.name", "Synthetic observer")
    git(root, "config", "user.email", "observer@example.invalid")
    if (track) {
      write(root, "t/track.md", "---\nschema_version: 1\ntitle: T\n---\n\n- [Mode proof](mode-proof/task.md)\n")
      git(root, "add", "--", "t/track.md")
    }
    const created = await task_create({ deskRoot: root, input: { track: "t", slug: "mode-proof", title: "Mode proof", status: "done" }, schedulePush: () => {} })
    if (created.status !== "created") throw new Error(JSON.stringify(created))
    write(root, `${src}/log.md`, "Synthetic log.\n")
    git(root, "add", "--", `${src}/log.md`)
    git(root, "commit", "-qm", "Synthetic log")
    return root
  }
  async function archive(root, spawnGit) {
    return task_archive({ deskRoot: root, input: { track: "t", slug: "mode-proof" }, schedulePush: () => {}, ...(spawnGit ? { spawnGit } : {}) })
  }
  function locker(root, retain, after) {
    let injected = false
    let held = false
    const lock = path.join(root, ".git/index.lock")
    return {
      spawnGit(command, args, options) {
        if (injected || !args.includes("update-index") || !args.includes("--index-info")) return spawnSync(command, args, options)
        injected = true
        const fd = openSync(lock, "wx")
        const answer = spawnSync(command, args, options)
        closeSync(fd)
        if (retain) held = true
        else unlinkSync(lock)
        if (!answer.stderr?.includes("index.lock")) throw new Error("Git did not refuse the lock")
        if (after) after()
        return answer
      },
      release() { if (held) { unlinkSync(lock); held = false } },
      wasInjected() { return injected },
    }
  }
  function check(root, result) {
    const step = result.route_around?.steps?.[0]
    if (!Array.isArray(step?.argv)) throw new Error(`No check argv: ${JSON.stringify(result)}`)
    const [command, ...args] = step.argv
    const readback = spawnSync(command, args, { encoding: "utf8", timeout: 30000 })
    return { exit: readback.status, answer: readback.stdout.trim(), step: result.route_around.steps[1] }
  }
  for (let i = 1; i <= 3; i++) {
    const root = await fixture(`brief-${i}`)
    const lock = locker(root, false)
    const result = await archive(root, lock.spawnGit)
    if (!lock.wasInjected()) throw new Error("Brief lock was not exercised")
    console.log(JSON.stringify({ version, scenario: "brief-lock", attempt: i, status: result.status, head: git(root, "log", "-1", "--format=%s") }))
  }
  {
    const root = await fixture("brief-staged-draft")
    const lock = locker(root, false, () => {
      write(root, "draft.md", "Synthetic staged draft.\n")
      git(root, "add", "--", "draft.md")
    })
    const result = await archive(root, lock.spawnGit)
    if (!lock.wasInjected()) throw new Error("Brief lock was not exercised")
    console.log(JSON.stringify({ version, scenario: "brief-lock-staged-draft", status: result.status, staged: git(root, "diff", "--cached", "--name-status"), head: git(root, "log", "-1", "--format=%s") }))
  }
  for (const scenario of ["log", "batch", "staged", "different"]) {
    const root = await fixture(`long-${scenario}`)
    const lock = locker(root, true)
    const started = Date.now()
    let result
    try { result = await archive(root, lock.spawnGit) } finally { lock.release() }
    const durationMs = Date.now() - started
    if (!lock.wasInjected() || result.status !== "archive_pending") throw new Error(`No pending archive: ${JSON.stringify(result)}`)
    write(root, "other/one.md", "Unrelated one.\n")
    git(root, "add", "--", "other/one.md")
    git(root, "commit", "-qm", "Unrelated one")
    if (scenario === "different") write(root, `${dst}/log.md`, "Different synthetic log.\n")
    git(root, "add", "--", `${dst}/log.md`)
    if (scenario !== "staged") {
      if (scenario === "batch") {
        write(root, "other/log.md", "Other synthetic log.\n")
        git(root, "add", "--", "other/log.md")
      }
      git(root, "commit", "-qm", scenario === "batch" ? "Two card logs" : "Archived log")
      write(root, "other/two.md", "Unrelated two.\n")
      git(root, "add", "--", "other/two.md")
      git(root, "commit", "-qm", "Unrelated two")
    }
    const checked = check(root, result)
    let recovery = null
    if (checked.exit === 3 && checked.step?.tool === "task_archive") recovery = (await archive(root)).status
    console.log(JSON.stringify({ version, scenario: `long-lock-${scenario}`, durationMs, status: result.status, check: checked.exit, answer: checked.answer, recovery, worktree: git(root, "status", "--porcelain", "-uall") }))
  }
  {
    const root = await fixture("track-edit", true)
    const lock = locker(root, false, () => {
      writeFileSync(path.join(root, "t/track.md"), readFileSync(path.join(root, "t/track.md"), "utf8") + "\nAnother synthetic writer.\n")
      git(root, "add", "--", "t/track.md")
      git(root, "commit", "-qm", "Concurrent track edit")
    })
    const result = await archive(root, lock.spawnGit)
    if (!lock.wasInjected()) throw new Error("Track-edit lock was not exercised")
    const checked = check(root, result)
    console.log(JSON.stringify({ version, scenario: "concurrent-track-edit", status: result.status, check: checked.exit, answer: checked.answer, editInHead: git(root, "show", "HEAD:t/track.md").includes("Another synthetic writer."), editOnDisk: readFileSync(path.join(root, "t/track.md"), "utf8").includes("Another synthetic writer.") }))
  }
}
