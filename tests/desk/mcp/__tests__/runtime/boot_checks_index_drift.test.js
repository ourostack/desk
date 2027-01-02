// Index tracing on the boot-check registry (spec.md §3): none of the real
// checks is designed to touch the Git index, so a check that stages a path
// mid-run is a genuine anomaly, caught the moment it happens rather than
// surfacing later as an opaque pull failure. Every desk and process here is a
// throwaway fixture; nothing reaches the real HOME or the network.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import { checks, deskHealthCheck, runBootChecks } from "../../../../../plugins/desk/hooks/lib/boot-checks.cjs"
import { removeTree } from "../_remove_tree.js"
const quiet = { launchRepair: async () => {}, launch: async () => {}, record: async () => {} }

function fixture(t) {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-boot-drift-")))
  t.after(() => removeTree(repo))
  const env = {
    // XDG_STATE_HOME is set explicitly, not just inherited from `...process.env`: the
    // filing-storm throttle (fix round, spec.md §1 Part 5) keys its stamp file off this
    // directory, and the isolated test run pins XDG_STATE_HOME process-wide -- leaving it
    // inherited here would make every fixture share one throttle stamp regardless of this
    // repo's own unique HOME, colliding across tests that hit the same reason text.
    ...process.env, HOME: repo, XDG_STATE_HOME: path.join(repo, ".local", "state"), DESK: repo, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "F", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "F", GIT_COMMITTER_EMAIL: "f@example.invalid",
  }
  for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CONFIG_(?:COUNT|KEY_|VALUE_|PARAMETERS|GLOBAL))/u.test(key)) delete env[key]
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env })
  writeFileSync(path.join(repo, "committed.md"), "base\n")
  execFileSync("git", ["-C", repo, "add", "committed.md"], { env })
  execFileSync("git", ["-C", repo, "commit", "-qm", "first"], { env })
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { env })
  return { repo, env, git }
}

// Real staging data with neither wall-clock race: the snapshot's own spawn timeout (the registry's remaining budget)
// can kill a slow Windows `git diff --cached`, and the registry's 300 ms budget can skip the after-snapshot.
function untimedGit(t, env) {
  t.mock.method(performance, "now", () => 0)
  return (command, args) => ({ status: 0, stdout: execFileSync(command, args, { env, encoding: "utf8" }), stderr: "" })
}

test("a check that stages a file mid-run produces a Desk problem: index-drift block, without accusing the check of it", async (t) => {
  t.mock.method(performance, "now", () => 0)
  const { repo, env, git } = fixture(t)
  writeFileSync(path.join(repo, "stray.txt"), "x\n")
  const snapshots = []
  const line = await runBootChecks({
    ...quiet,
    env,
    // Real staging data, without a second wall-clock race; snapshot timeout behavior is tested separately.
    spawnGit: (command, args) => {
      assert.equal(args[1], repo)
      const stdout = execFileSync(command, args, { env, encoding: "utf8" })
      if (args.includes("--cached")) snapshots.push(stdout)
      return { status: 0, stdout, stderr: "" }
    },
    checks: [{ id: "probe", budgetMs: 50, run: async () => { git("add", "stray.txt"); return {} } }],
  })
  assert.equal(snapshots[0], "")
  assert.match(snapshots[1], /\tstray\.txt\n$/)
  assert.equal(snapshots[2], snapshots[1], "the new entry is also staged on recheck")
  assert.match(line, /Desk problem: index-drift — unexpected file staged during probe/)
  assert.match(line, /stray\.txt/)
  assert.match(line, /index changed between two reads of the same HEAD/)
  assert.match(line, /On recheck, same staged entry: 1/)
  assert.doesNotMatch(line, /may have staged/)
  assert.doesNotMatch(line, /staged a file it should never touch/)
  assert.doesNotMatch(line, /unexpectedly staged/)
})

// ── index-drift is migrated onto real filing too (spec.md §1, Part 5) ──────

test("an index-drift block queues the detached filer, never awaiting it, and reports filing in background", async (t) => {
  const { repo, env, git } = fixture(t)
  const launched = []
  writeFileSync(path.join(repo, "stray.txt"), "x\n")
  const line = await runBootChecks({
    ...quiet,
    spawnGit: untimedGit(t, env),
    host: "claude",
    env,
    checks: [{ id: "probe", budgetMs: 50, run: async () => { git("add", "stray.txt"); return {} } }],
    launchRepair: async (command, launchEnv) => { launched.push({ command, launchEnv }) },
  })
  assert.match(line, /Desk problem: index-drift — unexpected file staged during probe/)
  assert.match(line, /file: filing in background/)
  assert.equal(launched.length, 1)
  assert.ok(launched[0].command.some((part) => part.endsWith("file-desk-problem.js")))
  assert.ok(launched[0].command.includes("--mechanism"))
  assert.ok(launched[0].command.includes("index-drift"))
  assert.ok(launched[0].command.includes("--host"))
  assert.ok(launched[0].command.includes("claude"))
  const { command } = launched[0]
  const reason = command[command.indexOf("--reason") + 1]
  assert.match(reason, /1 path.*index changed between two reads of the same HEAD/)
  assert.match(reason, /On recheck, same staged entry: 1/)
  assert.doesNotMatch(reason, /stray|[0-9a-f]{40}/)
})

test("the registry rechecks only newly observed paths against current HEAD, keeping the original warning", async (t) => {
  const { repo, env, git } = fixture(t)
  const runGit = untimedGit(t, env)
  for (const file of ["earlier", "first", "second"]) writeFileSync(path.join(repo, file), "work\n")
  git("add", "earlier")
  const reasons = []
  let finalIndex
  const line = await runBootChecks({
    ...quiet, env, spawnGit: runGit,
    checks: [
      { id: "probe", budgetMs: 50, run() { git("add", "first", "second") } },
      { id: "later", budgetMs: 50, run() {
        git("commit", "-qm", "finish first", "--", "first")
        finalIndex = git("ls-files", "--stage")
        return { line: "finished" }
      } },
    ],
    launchRepair: async (command) => { reasons.push(command[command.indexOf("--reason") + 1]) },
  })
  assert.match(line, /Desk problem: index-drift .*during probe/)
  assert.match(line, /first \(no longer staged\), second \(same staged entry\)/)
  assert.match(line, /git diff --cached.*; finished$/)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /On recheck, no longer staged: 1, same staged entry: 1/)
  assert.doesNotMatch(reasons[0], /earlier|first|second|[0-9a-f]{40}/)
  assert.deepEqual(git("ls-files", "--stage"), finalIndex)
})

test("an overlapping writer can finish or a recheck can fail without losing the observed warning", async (t) => {
  for (const outcome of ["committed", "failed", "truncated"]) {
    const { repo, env, git } = fixture(t)
    writeFileSync(path.join(repo, "private.txt"), "work\n")
    const reasons = []
    let reads = 0
    const line = await runBootChecks({
      ...quiet, env, host: "copilot", sessionFolder: repo, checks: [deskHealthCheck],
      checkBudgets: { "desk-health": 5000 }, totalBudgetMs: 10000,
      spawnGit(command, args) {
        if (args.includes("--cached") && ++reads === 2) git("add", "private.txt")
        if (reads === 3 && outcome === "failed") return { status: 1, stdout: "" }
        if (reads === 3 && outcome === "truncated") return { status: 0, stdout: ":100644" }
        const stdout = execFileSync(command, args, { env, encoding: "utf8" })
        if (reads === 2 && args.includes("--cached") && outcome === "committed") git("commit", "-qm", "done")
        return { status: 0, stdout }
      },
      launchRepair: async (command) => { reasons.push(command[command.indexOf("--reason") + 1]) },
    })
    const evidence = outcome === "committed" ? /On recheck, no longer staged: 1/ : /no usable staged diff before the startup deadline/
    assert.match(line, /Desk problem: index-drift .*during desk-health/)
    assert.match(line, evidence)
    assert.equal(reasons.length, 1)
    assert.match(reasons[0], evidence)
    assert.doesNotMatch(reasons[0], /private|[0-9a-f]{40}/)
    assert.equal(git("diff", "--cached", "--name-only").toString().trim(), outcome === "committed" ? "" : "private.txt")
  }
})

test("a different blob on the same path and an unmerged entry are not mistaken for the original staging", async (t) => {
  const { repo, env, git } = fixture(t)
  const runGit = untimedGit(t, env)
  const file = path.join(repo, "committed.md")
  git("switch", "-qc", "other")
  writeFileSync(file, "other\n")
  git("commit", "-qam", "other")
  git("switch", "-q", "main")
  writeFileSync(file, "mine\n")
  git("commit", "-qam", "mine")
  const reasons = []
  const line = await runBootChecks({
    ...quiet, env, spawnGit: runGit,
    checks: [
      { id: "probe", budgetMs: 50, run() {
        assert.throws(() => git("merge", "other"))
        writeFileSync(path.join(repo, "named"), "one\n")
        git("add", "named")
      } },
      { id: "later", budgetMs: 50, run() {
        writeFileSync(path.join(repo, "named"), "two\n")
        git("add", "named")
      } },
    ],
    launchRepair: async (command) => { reasons.push(command[command.indexOf("--reason") + 1]) },
  })
  assert.match(line, /committed\.md \(unmerged\), named \(different staged entry\)/)
  assert.match(reasons[0], /different staged entry: 1, unmerged: 1/)
  assert.doesNotMatch(reasons[0], /named|committed\.md|[0-9a-f]{40}/)
  assert.equal(git("show", ":named").toString(), "two\n")
  assert.ok(git("ls-files", "-u").length)
})

test("a clean fast-forward between the HEAD and diff reads neither invents nor hides staging", async (t) => {
  for (const scenario of ["empty", "prior", "clean"]) {
    const { repo, env, git } = fixture(t)
    const file = path.join(repo, "committed.md")
    git("switch", "-qc", "ahead")
    writeFileSync(file, "incoming\n")
    git("commit", "-qam", "next")
    git("switch", "-q", "main")
    if (scenario === "prior") {
      writeFileSync(path.join(repo, "prior"), "already staged\n")
      git("add", "prior")
    }
    const run = untimedGit(t, env)
    let reads = 0
    const advanceAt = scenario === "clean" ? 2 : 1
    const line = await runBootChecks({
      ...quiet, env, spawnGit(command, args) {
        if (args.includes("--cached") && ++reads === advanceAt) git("merge", "-q", "--ff-only", "ahead")
        return run(command, args)
      },
      checks: [{ id: "probe", budgetMs: 50, run() {
        if (advanceAt === 1) {
          writeFileSync(file, "manual\n")
          git("add", "committed.md")
        }
      } }],
    })
    if (advanceAt === 1) {
      assert.match(line, /could not compare HEAD/)
      assert.doesNotMatch(line, /prior|index changed between/)
      if (scenario === "prior") assert.equal(git("show", ":prior").toString(), "already staged\n")
      assert.equal(git("show", ":committed.md").toString(), "manual\n")
    } else assert.equal(line, "")
  }
})

test("a large staged baseline still reports just the one new path", async (t) => {
  const { repo, env, git } = fixture(t)
  const blob = git("rev-parse", ":committed.md").toString().trim()
  const input = Array.from({ length: 11000 }, (_, n) => `100644 ${blob}\tnote-${n}.md\n`).join("")
  execFileSync("git", ["-C", repo, "update-index", "--index-info"], { env, input })
  writeFileSync(path.join(repo, "additional"), "new\n")
  t.mock.method(performance, "now", () => 0)
  const line = await runBootChecks({
    ...quiet, env,
    spawnGit(command, args, options) {
      return { status: 0, stdout: execFileSync(command, args, { ...options, env, timeout: 30000 }) }
    },
    checks: [{ id: "probe", budgetMs: 50, run() { git("add", "additional") } }],
  })
  assert.match(line, /1 path appeared in the staged diff: additional/)
  assert.doesNotMatch(line, /note-/)
  assert.equal(git("diff", "--cached", "--name-only").toString().trim().split("\n").length, 11001)
})

test("an index-drift block still renders, with 'not filed', when the launcher itself fails to start", async (t) => {
  const { repo, env, git } = fixture(t)
  writeFileSync(path.join(repo, "stray.txt"), "x\n")
  const line = await runBootChecks({
    ...quiet,
    spawnGit: untimedGit(t, env),
    env,
    checks: [{ id: "probe", budgetMs: 50, run: async () => { git("add", "stray.txt"); return {} } }],
    launchRepair: async () => { throw new Error("spawn unavailable") },
  })
  assert.match(line, /Desk problem: index-drift — unexpected file staged during probe/)
  assert.match(line, /file: filing in background/)
})

test("a check with no index change adds no index-drift block, and the usual line still comes through", async (t) => {
  const { env } = fixture(t)
  const line = await runBootChecks({ ...quiet, env, spawnGit: untimedGit(t, env), checks: [{ id: "quiet-check", budgetMs: 50, run: async () => ({ line: "fine" }) }] })
  assert.equal(line, "Desk boot pre-checks: fine")
  assert.doesNotMatch(line, /Desk problem/)
})

// Move the ref without touching the fixture's index. A cached diff now shows
// committed.md even when its index entry is byte-for-byte unchanged.
async function movedHead(t, { stage, failComparison = false } = {}) {
  const { repo, env, git } = fixture(t)
  writeFileSync(path.join(repo, "committed.md"), "second\n")
  git("commit", "-qam", "second")
  const earlier = git("rev-parse", "HEAD^").toString().trim()
  writeFileSync(path.join(repo, "already staged.txt"), "not new\n")
  git("add", "already staged.txt")
  const staged = () => git("ls-files", "--stage").toString()
  const original = staged()
  const runGit = untimedGit(t, env)
  const reasons = []
  let observed
  const line = await runBootChecks({
    ...quiet, env,
    spawnGit: (command, args) => {
      if (failComparison && args.includes("diff") && !args.includes("--cached")) return { status: 1, stdout: "" }
      return runGit(command, args)
    },
    checks: [{ id: "desk-health", budgetMs: 50, run: async () => {
      git("update-ref", "HEAD", earlier)
      if (stage) {
        writeFileSync(path.join(repo, stage), "third\n")
        git("add", "--", stage)
      }
      observed = staged()
      return { line: "fine" }
    } }],
    launchRepair: async (command) => { reasons.push(command[command.indexOf("--reason") + 1]) },
  })
  assert.equal(observed === original, !stage)
  assert.equal(staged(), observed)
  assert.match(line, /Desk problem: index-drift .*HEAD moved during desk-health/)
  assert.match(line, /git diff --cached/)
  assert.match(line, /; fine$/)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /HEAD moved/)
  assert.doesNotMatch(`${line} ${reasons[0]}`, /committed|note|already staged|[0-9a-f]{40}/)
  return { line, reason: reasons[0] }
}

test("HEAD movement alone still warns but does not report a file staged during the check", async (t) => {
  const { line, reason } = await movedHead(t)
  assert.match(line, /index entries matched the earlier HEAD/)
  assert.doesNotMatch(line, /file staged|may have staged/)
  assert.match(reason, /1 path.*index entries matched the earlier HEAD/)
  assert.match(reason, /On recheck, same staged entry: 1/)
})

test("new staging remains visible alongside a HEAD-only difference", async (t) => {
  const { line, reason } = await movedHead(t, { stage: "note.txt" })
  assert.match(line, /index changed on 1 of 2 paths/)
  assert.match(reason, /index changed on 1 of 2 paths/)
})

test("new staging on the very path changed by HEAD is not explained away", async (t) => {
  const { reason } = await movedHead(t, { stage: "committed.md" })
  assert.match(reason, /1 path.*index also changed/)
})

test("a failed comparison keeps the observed warning without guessing whether the index changed", async (t) => {
  const { line, reason } = await movedHead(t, { failComparison: true })
  assert.match(line, /could not compare/)
  assert.match(reason, /could not compare/)
})

test("a commit with a matching index is quiet, and a failed after-snapshot cannot invent a warning", async (t) => {
  const { repo, env, git } = fixture(t)
  const runGit = untimedGit(t, env)
  for (const fail of [false, true]) {
    let committed = false
    const line = await runBootChecks({
      ...quiet, env,
      spawnGit: (command, args) => {
        if (fail && committed && args.includes("--cached")) return { status: 1, stdout: "" }
        return runGit(command, args)
      },
      checks: [{ id: "probe", budgetMs: 50, run: async () => {
        writeFileSync(path.join(repo, "committed.md"), `new ${fail}\n`)
        git("commit", "-qam", "advance")
        committed = true
        return { line: "fine" }
      } }],
    })
    assert.ok(committed)
    assert.equal(line, "Desk boot pre-checks: fine")
  }
})

test("when HEAD is unreadable, a real new difference still warns without asserting a write", async (t) => {
  const { repo, env, git } = fixture(t)
  const runGit = untimedGit(t, env)
  const line = await runBootChecks({
    ...quiet, env,
    spawnGit: (command, args) => args.includes("rev-parse") ? { status: 1, stdout: "" } : runGit(command, args),
    checks: [{ id: "probe", budgetMs: 50, run: async () => {
      writeFileSync(path.join(repo, "stray.txt"), "new\n")
      git("add", "stray.txt")
      return {}
    } }],
  })
  assert.match(line, /Desk problem: index-drift .*staged differences appeared during probe/)
  assert.match(line, /could not compare HEAD/)
  assert.doesNotMatch(line, /HEAD moved|file staged|may have staged/)
})

test("with no bound desk, index tracing never runs and never touches Git", async () => {
  const line = await runBootChecks({
    ...quiet,
    env: { HOME: "/nonexistent-desk-drift-home" },
    checks: [{ id: "probe", budgetMs: 50, run: async () => ({}) }],
  })
  assert.equal(line, "")
})

test("a bound desk that resolves but is not itself a Git repository is never watched for drift", async (t) => {
  const notGit = realpathSync(mkdtempSync(path.join(tmpdir(), "desk-boot-drift-not-git-")))
  t.after(() => removeTree(notGit))
  const line = await runBootChecks({
    ...quiet,
    env: { HOME: notGit, DESK: notGit },
    checks: [{ id: "probe", budgetMs: 50, run: async () => ({}) }],
  })
  assert.equal(line, "")
})

test("a check that stages several files mid-run names every one of them, in the plural", async (t) => {
  const { repo, env, git } = fixture(t)
  writeFileSync(path.join(repo, "stray-a.txt"), "a\n")
  writeFileSync(path.join(repo, "stray-b.txt"), "b\n")
  const line = await runBootChecks({
    ...quiet,
    spawnGit: untimedGit(t, env),
    env,
    checks: [{ id: "probe", budgetMs: 50, run: async () => { git("add", "stray-a.txt", "stray-b.txt"); return {} } }],
  })
  assert.match(line, /Desk problem: index-drift — unexpected files staged during probe/)
  assert.match(line, /stray-a\.txt/)
  assert.match(line, /stray-b\.txt/)
  assert.match(line, /2 paths appeared in the staged diff/)
})

test("the five real boot checks produce zero false-positive drift blocks against a synthetic bound desk", async (t) => {
  const { env } = fixture(t)
  const line = await runBootChecks({ ...quiet, host: "claude", env, checks, checkBudgets: Object.fromEntries(checks.map((c) => [c.id, 2000])), totalBudgetMs: 10000 })
  assert.doesNotMatch(line, /Desk problem: index-drift/)
})

// Snapshots share the whole-start deadline, but not a check's own work allowance.

test("a git call that reports a timeout mid-snapshot never drops the check's line, and adds no drift block", async (t) => {
  const { env } = fixture(t)
  const timedOutSpawnGit = (command, args) => (args.includes("rev-parse")
    ? { status: 0, stdout: "true\n", stderr: "" }
    : { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) })
  const line = await runBootChecks({
    ...quiet,
    env,
    spawnGit: timedOutSpawnGit,
    checks: [{ id: "quiet-check", budgetMs: 20, run: async () => ({ line: "fine" }) }],
  })
  assert.equal(line, "Desk boot pre-checks: fine")
})

test("a before-snapshot that fails skips the after-snapshot entirely — it never turns its own failure into a false-positive drift", async (t) => {
  const { env } = fixture(t)
  let diffCalls = 0
  const spawnGit = (command, args) => {
    if (args.includes("rev-parse")) return { status: 0, stdout: "true\n", stderr: "" }
    diffCalls += 1
    return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
  }
  const line = await runBootChecks({ ...quiet, env, spawnGit, checks: [{ id: "probe", budgetMs: 50, run: async () => ({ line: "fine" }) }] })
  assert.equal(diffCalls, 1, "only the before-snapshot is attempted; the after-snapshot is skipped")
  assert.equal(line, "Desk boot pre-checks: fine")
  assert.doesNotMatch(line, /Desk problem/)
})

test("snapshots longer than a check allowance preserve its line when they fit the whole-start deadline", async (t) => {
  const { env } = fixture(t)
  let now = 0
  t.mock.method(performance, "now", () => now)
  const calls = []
  const slowSpawnGit = (command, args, options) => {
    calls.push({ now, timeout: options.timeout, head: args.includes("rev-parse") })
    if (args.includes("rev-parse")) {
      now += 20
      return { status: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" }
    }
    now += 100
    return { status: 0, stdout: "", stderr: "" }
  }
  const line = await runBootChecks({
    ...quiet,
    env,
    spawnGit: slowSpawnGit,
    checks: [{ id: "quiet-check", budgetMs: 20, run: async () => ({ line: "fine" }) }],
  })
  assert.equal(line, "Desk boot pre-checks: fine")
  assert.equal(now, 260)
  for (const call of calls) {
    assert.ok(call.timeout > 0 && call.timeout <= 300 - call.now)
    if (call.head) assert.ok(call.timeout < 300 - call.now, "the HEAD read must leave time for the snapshot")
  }
})
