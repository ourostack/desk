import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { runPushWorker, readSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, logBacklog } from "./_sync_delivery.js"

for (const race of ["prefix", "all", "conflict", "unrelated", "switched", "unverified ancestry"]) test(`the last rejected push is checked against the original branch: ${race} (#3551)`, async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const entries = logBacklog(desk, 5)
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  if (race === "conflict") await commit(desk, "held.txt", "local\n", "held")
  await commit(elsewhere, "held.txt", "upstream\n", "advance")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const pushes = []
  const spawnGit = (cmd, args, opts) => {
    if (race === "unverified ancestry" && pushes.length === 3 && args.includes("--is-ancestor")) return { status: 128, stdout: "", stderr: "unreadable" }
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    if (pushes.length < 3) {
      if (pushes.length === 2 && race !== "unrelated") {
        git(elsewhere, ["fetch", "-q", desk, "main"])
        const peer = race === "prefix" ? `${tip}~3` : tip
        git(elsewhere, ["merge", "-q", "--no-ff", "-m", "peer publication", peer])
      } else git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "unrelated"])
      git(elsewhere, ["push", "-q", "origin", "main"])
      if (race === "switched" && pushes.length === 2) git(desk, ["checkout", "-q", "-b", "other"])
    }
    const result = spawnSync(cmd, args, opts)
    pushes.push(result.status)
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ race, pushes, outcome }))
  // The first successful retry still uses the one-save window. A new round sends the last two.
  assert.deepEqual(pushes, race === "prefix" ? [1, 1, 1, 0, 0] : [1, 1, 1])
  if (race === "unrelated") {
    assert.deepEqual(outcome, { result: "blocked", reason: "push_rejected", unpushed: 5 })
    return
  }
  if (race === "unverified ancestry") {
    assert.equal(outcome.reason, "push_rejected")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    return
  }
  if (race === "switched") {
    assert.notEqual(outcome.result, "ok")
    assert.equal(git(desk, ["branch", "--show-current"]).trim(), "other")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    return
  }
  if (race === "conflict") {
    assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 1 })
    assert.equal(git(desk, ["show", "HEAD:held.txt"]), "local\n")
  } else {
    assert.deepEqual(outcome, { result: "ok" })
    assert.equal(readSyncStatus({ root: desk, env: process.env }).blocked, false)
  }
  assert.equal(bare(origin, ["show", "main:held.txt"]), "upstream\n")
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
})

for (const peer of ["merge", "equivalent", "equivalent twice", "equivalent then stalled"]) test(`a smaller queue before the last rejection restarts only the remaining saves: ${peer} (#3551)`, async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const entries = logBacklog(desk, 6)
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(elsewhere, "other.md", "elsewhere\n", "advance")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const attempts = []
  let pushes = 0
  let prefixProof
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) attempts.push({ picks: 0 })
    if (args.includes("--allow-empty-message")) attempts.at(-1).picks++
    if (args.includes("push") && ++pushes <= (peer === "equivalent then stalled" ? 6 : 3)) {
      if (pushes === 2) {
        git(elsewhere, ["fetch", "-q", desk, "main"])
        if (peer === "merge") git(elsewhere, ["merge", "-q", "--no-ff", "-m", "peer prefix", `${tip}~2`])
        else {
          // A sibling based its linear replay on another writer's commit. Neither the
          // original IDs nor this worker's rejected candidate occur in that history.
          git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "different base"])
          git(elsewhere, ["cherry-pick", `${tip}~6..${tip}~2`])
        }
        const history = new Set(git(elsewhere, ["rev-list", "HEAD"]).trim().split("\n"))
        prefixProof = { original: history.has(git(desk, ["rev-parse", `${tip}~2`]).trim()), candidate: history.has(args.at(-1).split(":")[0]) }
      } else if (pushes === 3 && peer === "equivalent twice") {
        git(elsewhere, ["cherry-pick", `${tip}~2..${tip}`])
      } else git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "unrelated move"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    const result = spawnSync(cmd, args, opts)
    if (args.includes("--cherry-pick") && /^[0-9a-f]{40,64}\.\.\./u.test(args.at(-1))) {
      attempts.at(-1).listed = result.stdout.split("\n").filter(Boolean).length
    }
    if (args.includes("push")) attempts.at(-1).push = result.status
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ peer, prefixProof, attempts, outcome }))
  assert.deepEqual(prefixProof, { original: peer === "merge", candidate: false })
  assert.deepEqual(attempts.slice(0, 3).map(a => a.listed), [6, 6, 2])
  assert.deepEqual(attempts.slice(0, 3).map(a => a.push), [1, 1, 1])
  if (peer === "equivalent then stalled") {
    assert.deepEqual(outcome, { result: "blocked", reason: "push_rejected", unpushed: 2 })
    assert.equal(pushes, 5, "only three unsuccessful pushes after the reduction")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), tip)
    assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.slice(0, 4).join("\n") + "\n")
  } else {
    assert.deepEqual(outcome, { result: "ok" })
    if (peer === "equivalent twice") {
      assert.equal(pushes, 3)
      assert.equal(attempts[3].listed, 0)
    }
    assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
    assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  }
})
