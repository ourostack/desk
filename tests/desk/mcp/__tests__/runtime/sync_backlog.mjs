// Wall-clock reproduction for #3551. Run with node --test tests/desk/mcp/__tests__/runtime/sync_backlog.mjs.
// Pace real picks so even a fast host cannot finish the whole replay between two upstream writes.
import "../_isolated_env.mjs"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const period = 15_000
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim()

// Never print Git output: even these local remotes include the host's filesystem paths.
const summaries = new Set([
  "[rejected] (fetch first)", "[rejected] (non-fast-forward)",
  "[remote rejected] (failed to update ref)", "[remote rejected] (incorrect old value provided)",
  "[remote rejected] (pre-receive hook declined)", "[remote rejected] (hook declined)",
])

function pushDiagnostic(args, result, attempt) {
  const porcelain = args.includes("--porcelain")
  const rows = (result.stdout ?? "").split(/\r?\n/u).filter(Boolean)
  const [, refspec, report] = (rows.find(line => line.startsWith("!\t")) ?? "").split("\t")
  const plain = /^ ! (\[.*?\]) +(\S+) -> main (\(.*?\))\r?$/mu.exec(result.stderr ?? "")
  const summary = porcelain ? report : plain && `${plain[1]} ${plain[3]}`
  const candidate = args.at(-1).split(":")[0]
  const lock = /cannot lock ref 'refs\/heads\/main': is at ([0-9a-f]+) but expected ([0-9a-f]+)/u.exec(result.stderr ?? "")
  return {
    attempt, status: result.status, error: !!result.error, signal: !!result.signal,
    porcelain, complete: porcelain ? rows.length === 3 && rows[0].startsWith("To ") && rows[2] === "Done" : !!plain,
    intendedRef: porcelain ? refspec === args.at(-1) : plain?.[2] === candidate,
    summary: summaries.has(summary) ? summary : summary ? "other" : "none",
    refMoved: !!lock, winnerIsCandidate: !!lock && lock[1] === candidate,
  }
}

async function push(root) {
  const timer = new Int32Array(new SharedArrayBuffer(4))
  const attempts = []
  const rejections = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) attempts.push({ picks: 0 })
    if (args.includes("cherry-pick") && args.includes("--allow-empty-message")) {
      const attempt = attempts.at(-1)
      attempt.first ??= args.at(-1).slice(0, 10)
      attempt.picks++
      Atomics.wait(timer, 0, 0, 80)
    }
    const result = spawnSync(cmd, args, opts)
    if (args.includes("--cherry-pick") && /^[0-9a-f]{40,64}\.\.\./u.test(args.at(-1))) {
      attempts.at(-1).listed = result.status === 0 ? result.stdout.split("\n").filter(Boolean).length : null
    }
    if (args.includes("push")) {
      attempts.at(-1).push = result.status
      if (result.status !== 0 || result.error || result.signal) {
        rejections.push(pushDiagnostic(args, result, attempts.length))
        if (rejections.length > 6) rejections.shift()
      }
    }
    return result
  }
  const outcome = await runPushWorker({
    root, debounceMs: 0, spawnGit, retryDelaysMs: [], findNewerScript: () => null,
    fileProblem: problem => assert.fail(problem.reason),
  })
  console.log(JSON.stringify({ pid: process.pid, desk: path.basename(root), attempts, rejections, outcome }))
}

function start(root) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--worker", root], {
    stdio: ["ignore", "pipe", "pipe"], timeout: 180_000, windowsHide: true,
  })
  const out = []
  let stderrBytes = 0
  let launchFailed = false
  child.stdout.on("data", data => out.push(data))
  child.stderr.on("data", data => { stderrBytes += data.length })
  return new Promise(resolve => {
    child.on("error", () => { launchFailed = true })
    child.on("close", (code, signal) => {
      const output = code === 0 ? Buffer.concat(out).toString().trim() : JSON.stringify({ launchFailed, stderrBytes })
      resolve({ pid: child.pid, code, signal, stderrBytes, output })
    })
  })
}

function advance(origin, tick) {
  // Race the pushers with a real, conditional ref update. Never overwrite a winning push.
  for (let i = 0; i < 10; i++) {
    const parent = git(origin, "rev-parse", "main")
    const next = git(origin, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", `upstream ${tick}`)
    const result = spawnSync("git", ["update-ref", "refs/heads/main", next, parent], { cwd: origin, timeout: 10_000 })
    if (result.status === 0) return
    if (git(origin, "rev-parse", "main") === parent) assert.fail(result.stderr.toString())
  }
  assert.fail("upstream writer did not advance main")
}

function seed(root, name, start, saves) {
  const base = git(root, "rev-parse", "HEAD")
  let stream = ""
  let log = ""
  for (let i = 1; i <= saves; i++) {
    const entry = `${name} ${i}`
    log += `${entry}\n`
    stream += `commit refs/heads/main\ncommitter Test <test@example.com> ${start + i * 10} +0000\ndata ${entry.length}\n${entry}\n`
    if (i === 1) stream += `from ${base}\n`
    stream += `M 100644 inline tasks/${name}/log.md\ndata ${log.length}\n${log}\n`
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: root, input: stream, timeout: 15_000 })
  git(root, "read-tree", "-m", "-u", base, "HEAD")
}

if (process.argv[2] === "--worker") {
  await push(process.argv[3])
} else {
  const { test } = await import("node:test")
  const { mkTempRoot } = await import("../_temp_roots.js")
  const cases = [
    { label: "tiny: unequal pushers on two checkouts", pushers: [2, 1], saves: 2 },
    { label: "one busy checkout", pushers: [2], saves: 208 },
    { label: "two busy checkouts", pushers: [2, 2], saves: 208 },
    { label: "two busy checkouts with unequal pushers", pushers: [2, 1], saves: 208 },
  ]
  for (const { label, pushers, saves } of cases) test(`${label}: each save reaches main once`, { timeout: 220_000 }, async t => {
    const dir = await mkTempRoot("busy-")
    const origin = path.join(dir, "origin.git")
    git(dir, "init", "--bare", "-q", "-b", "main", origin)
    const desks = pushers.map((_, i) => `desk-${i}`)
    const identity = root => {
      git(root, "config", "user.name", "Test")
      git(root, "config", "user.email", "test@example.com")
    }
    identity(origin)
    const savedAt = Math.floor(Date.now() / 1000) - 3600
    for (const name of desks) {
      const root = path.join(dir, name)
      git(dir, "clone", "-q", origin, name)
      identity(root)
      if (name === desks[0]) {
        git(root, "commit", "--allow-empty", "-qm", "seed")
        git(root, "push", "-qu", "origin", "main")
      }
      seed(root, name, savedAt, saves)
    }
    const began = Date.now()
    const samples = []
    let tick = 0
    let error
    const sample = () => {
      const history = git(origin, "log", "--no-merges", "--format=%s", "main").split("\n")
      const seen = new Set(history)
      const progress = desks.map(name => {
        const expected = Array.from({ length: saves }, (_, i) => `${name} ${i + 1}`)
        const first = expected.findIndex(entry => !seen.has(entry))
        const missing = expected.filter(entry => !seen.has(entry)).length
        const duplicates = history.filter(s => s.startsWith(`${name} `)).length - (saves - missing)
        const oldestSeconds = first < 0 ? null : Math.floor(Date.now() / 1000) - savedAt - (first + 1) * 10
        return { published: saves - missing, missing, duplicates, oldestSeconds }
      })
      samples.push({ ms: Date.now() - began, progress })
    }
    advance(origin, tick++)
    sample()
    const interval = setInterval(() => {
      try { advance(origin, tick++); sample() } catch (cause) { error = cause; clearInterval(interval) }
    }, period)
    const workers = await Promise.all(desks.flatMap((name, i) => Array.from({ length: pushers[i] }, () => start(path.join(dir, name)))))
    clearInterval(interval)
    sample()
    t.diagnostic(JSON.stringify({ samples, workers }))
    if (error) throw error
    if (saves > 2) assert.ok(tick >= 2)
    const history = git(origin, "log", "--no-merges", "--format=%s", "main").split("\n")
    assert.equal(history.filter(s => s.startsWith("upstream ")).length, tick)
    for (const [index, name] of desks.entries()) {
      const counts = samples.map(s => s.progress[index].published)
      const expected = Array.from({ length: saves }, (_, i) => `${name} ${i + 1}`)
      if (saves > 2) assert.ok(counts.some(n => n > 0 && n < saves), `${name} made no partial progress: ${counts}`)
      assert.ok(samples.every(s => s.progress[index].duplicates === 0))
      assert.deepEqual(counts, [...counts].sort((a, b) => a - b))
      assert.deepEqual(history.filter(s => s.startsWith(`${name} `)).reverse(), expected)
      assert.deepEqual(git(origin, "show", `main:tasks/${name}/log.md`).split("\n"), expected)
    }
    for (const worker of workers) {
      assert.equal(worker.code, 0, worker.output)
      assert.equal(worker.stderrBytes, 0, "unexpected worker diagnostics")
      assert.equal(JSON.parse(worker.output).outcome.result, "ok")
    }
  })
}
