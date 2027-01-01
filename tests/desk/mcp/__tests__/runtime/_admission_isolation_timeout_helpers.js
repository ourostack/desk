import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { readSyncStatus, runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { bare, commitFiles, git, instantClock, mkCrewFixture } from "./_admission_isolation_helpers.js"

const withheld = "desks/alice/track-a/t1/config.txt"
const eligible = "desks/bob/track-b/good-task/task.md"
const seedSubject = "desk: seed withheld paths for replay"

function failingPreparation({ checkpoint, command, afterReplay, baseRead = false, failure, enabled = () => true }) {
  let seeded = false
  let hits = 0
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      const subject = args[args.indexOf("-m") + 1]
      const matches = command === "ls-tree"
        ? args.includes("ls-tree") && args.at(-1) === withheld &&
          (afterReplay ? seeded : args.includes(baseRead ? checkpoint.base_head : checkpoint.remote_tip))
        : command === "commit-tree"
          ? args.includes("commit-tree") && subject === (afterReplay ? "desk: publish reconciled workspace changes" : seedSubject)
          : args.includes(command) && opts.env.GIT_INDEX_FILE?.includes("desk-isolate-index-") && seeded === afterReplay
      if (matches && enabled()) {
        hits += 1
        const result = failure.status === 0 ? spawnSync(cmd, args, opts) : { stdout: "", stderr: "" }
        return { ...result, ...failure }
      }
      const result = spawnSync(cmd, args, opts)
      if (args.includes("commit-tree") && subject === seedSubject && result.status === 0) seeded = true
      return result
    }
    return spawnSync(cmd, args, opts)
  }
  return { spawnGit, hits: () => hits }
}

export function preparationTimeoutTest(afterReplay) {
  return async () => {
    const shared = await mkCrewFixture({ prPolicy: false })
    await commitFiles(shared.elsewhere, { [withheld]: "original\n" }, "seed withheld file")
    git(shared.elsewhere, ["push", "-q", "origin", "main"])
    git(shared.desk, ["pull", "-q", "--ff-only"])
    await commitFiles(shared.desk, {
      [withheld]: "FORBIDDEN_CONTENT_MARKER\n",
      [eligible]: "---\ntitle: Good\nstatus: doing\n---\n\n- first eligible save\n",
    }, "mixed save")
    const initial = await runPushWorker({ root: shared.desk, env: process.env, debounceMs: 0, clock: instantClock, fileProblem() {} })
    assert.equal(initial.result, "blocked")
    let checkpoint = readSyncStatus({ root: shared.desk, env: process.env }).quarantine
    if (afterReplay) {
      git(shared.elsewhere, ["pull", "-q", "--ff-only"])
      await commitFiles(shared.elsewhere, { [withheld]: "remote edit\n" }, "remote edit to withheld file")
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    const stages = [
      { command: "ls-tree", step: afterReplay ? "inspecting replayed withheld paths" : "inspecting withheld paths against upstream" },
      ...(!afterReplay ? [{ command: "ls-tree", baseRead: true, step: "inspecting withheld paths against upstream" }] : []),
      ...["read-tree", "update-index", "write-tree"].map(command => ({
        command, step: afterReplay ? "building reconciled publication tree" : "preparing withheld paths for replay",
      })),
      { command: "commit-tree", step: afterReplay ? "building reconciled publication commit" : "committing withheld replay base" },
    ]
    for (const stage of stages) {
      await commitFiles(shared.desk, {
        [eligible]: `---\ntitle: Good\nstatus: doing\n---\n\n- eligible ${stage.command}${stage.baseRead ? " base" : ""}\n`,
      }, `eligible save for ${stage.command}${stage.baseRead ? " base" : ""}`)
      const before = bare(shared.origin, ["rev-parse", "main"]).trim()
      for (const failure of [
        { status: null, error: { code: "ETIMEDOUT" } },
        { status: 0, error: { code: "ETIMEDOUT" } },
        { status: 128 },
        { status: null, signal: "SIGTERM" },
      ]) {
        const injected = failingPreparation({ checkpoint, ...stage, afterReplay, failure })
        const outcome = deliver({ root: shared.desk, env: process.env, quarantine: checkpoint, spawnGit: injected.spawnGit })
        assert.ok(injected.hits() > 0, `must reach ${stage.command}: ${stage.step}`)
        assert.equal(outcome.state, "failed")
        assert.equal(outcome.reason, failure.error ? "deadline" : "replay_failed", JSON.stringify(outcome))
        assert.deepEqual(outcome.quarantine, checkpoint)
        assert.deepEqual(outcome.delivered, [])
        if (failure.error) {
          assert.ok(outcome.error.includes(`git ${stage.command} timed out while ${stage.step}`), outcome.error)
          assert.doesNotMatch(outcome.error, /user\.name|user\.email/u)
        } else {
          assert.ok(outcome.error.endsWith(stage.step), outcome.error)
          assert.match(outcome.error, stage.command === "commit-tree" ? /Check git user\.name and user\.email/u : /Check the repository state/u)
        }
        assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), before, "failed preparation must not publish")
      }
      let retry = false
      const injected = failingPreparation({
        checkpoint, ...stage, afterReplay, failure: { status: null, error: { code: "ETIMEDOUT" } }, enabled: () => !retry,
      })
      const problems = []
      const worker = await runPushWorker({
        root: shared.desk, env: process.env, debounceMs: 0, retryDelaysMs: [0], retryRefused: true, spawnGit: injected.spawnGit,
        fileProblem: problem => problems.push(problem),
        clock: {
          sleep: async () => {
            const status = readSyncStatus({ root: shared.desk, env: process.env })
            if (status?.reason !== "deadline") return
            assert.ok(status.error.includes(`git ${stage.command} timed out while ${stage.step}`), status.error)
            assert.deepEqual(status.quarantine, checkpoint)
            assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), before)
            retry = true
          },
        },
      })
      assert.ok(retry, `worker must automatically retry ${stage.command}`)
      assert.ok(injected.hits() >= (stage.command === "commit-tree" ? 2 : 1))
      assert.equal(worker.result, "blocked", "only the refused save should remain blocked")
      assert.deepEqual(problems, [], "a timeout is not a Desk defect")
      assert.equal(bare(shared.origin, ["rev-list", "--count", `${before}..main`]).trim(), "1", "eligible save must publish exactly once")
      assert.equal(bare(shared.origin, ["show", `main:${eligible}`]), readFileSync(path.join(shared.desk, eligible), "utf8"))
      assert.equal(bare(shared.origin, ["show", `main:${withheld}`]), afterReplay ? "remote edit\n" : "original\n")
      assert.equal(readFileSync(path.join(shared.desk, withheld), "utf8"), "FORBIDDEN_CONTENT_MARKER\n")
      checkpoint = readSyncStatus({ root: shared.desk, env: process.env }).quarantine
      assert.ok(checkpoint)
    }
    if (!afterReplay) {
      await commitFiles(shared.desk, { [eligible]: "---\ntitle: Good\nstatus: doing\n---\n\n- final eligible save\n" }, "final eligible save")
      const before = bare(shared.origin, ["rev-parse", "main"]).trim()
      const exhausted = failingPreparation({
        checkpoint, command: "commit-tree", afterReplay, failure: { status: null, error: { code: "ETIMEDOUT" } },
      })
      const outcome = await runPushWorker({
        root: shared.desk, env: process.env, debounceMs: 0, retryDelaysMs: [], retryRefused: true,
        spawnGit: exhausted.spawnGit, clock: instantClock, fileProblem() {},
      })
      assert.equal(outcome.reason, "deadline", "exhausted retries must retain a retryable timeout")
      assert.deepEqual(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, checkpoint)
      assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), before)
      let first = true
      const recovered = failingPreparation({
        checkpoint, command: "commit-tree", afterReplay, failure: { status: null, error: { code: "ETIMEDOUT" } },
        enabled: () => {
          const fail = first
          first = false
          return fail
        },
      })
      const delivered = deliver({ root: shared.desk, env: process.env, quarantine: checkpoint, spawnGit: recovered.spawnGit })
      assert.equal(delivered.state, "partial", "commit-tree's own successful retry must not become a deadline")
      assert.equal(recovered.hits(), 1)
      assert.equal(bare(shared.origin, ["rev-list", "--count", `${before}..main`]).trim(), "1")
      assert.equal(bare(shared.origin, ["show", `main:${eligible}`]), readFileSync(path.join(shared.desk, eligible), "utf8"))
    }
  }
}
