import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { deliver, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { runPushWorker, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, logBacklog, dirtyOtherWork, intercept, mkDiverged, requireLinear, snapshot, write } from "./_sync_delivery.js"

test("a fresh worker resumes after the published prefix even if main and the writer both moved (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "remote.md", "elsewhere\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const entries = logBacklog(desk, 33)
  const before = await dirtyOtherWork(desk)
  const local = git(desk, ["rev-parse", "HEAD"])
  const first = deliver({ root: desk })
  const count = first.delivered.length
  assert.ok(count > 0 && count < entries.length, `published ${count} of ${entries.length} before yielding`)
  assert.equal(git(desk, ["rev-parse", "HEAD"]), local)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.slice(0, count).join("\n") + "\n")
  assert.deepEqual(await snapshot(desk), before)

  // The first process ended before writing a receipt. The next push loses its race to another machine.
  await commit(desk, "latest.md", "new save\n", "latest")
  let moved = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick")) assert.ok(!first.delivered.includes(args.at(-1)), "already published")
    if (args.includes("push") && !moved) {
      moved = true
      git(elsewhere, ["pull", "-q", "--ff-only"])
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  assert.equal(outcome.result, "ok")
  assert.ok(moved)
  assert.deepEqual(subjectsOnOrigin(origin).filter(s => s.startsWith("entry ")).reverse(), entries)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.equal(bare(origin, ["show", "main:latest.md"]), "new save\n")
  assert.deepEqual(await snapshot(desk), before)
  t.diagnostic(`Published ${count} of ${entries.length} before interruption. All ${entries.length} entries and the later save reached main once.`)
})

test("a linear batch cannot claim a later reapplication of the same change (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  requireLinear(origin)
  await commit(elsewhere, "remote.md", "upstream\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  logBacklog(desk, 14)
  const file = "notes/shared.md"
  await commit(desk, file, "changed\n", "apply")
  await commit(desk, file, "shared notes\n", "undo")
  await commit(desk, file, "changed\n", "reapply")
  const last = git(desk, ["rev-parse", "HEAD"]).trim()
  const first = deliver({ root: desk })
  assert.equal(first.more, true)
  assert.equal(bare(origin, ["show", `main:${file}`]), "shared notes\n")
  assert.deepEqual(undeliveredCommits({ root: desk }), [last], "even a worker without a receipt must see the reapplication")
  for (const fault of ["bad count", "range failed", "range short", "wrong patch owner", "patch warning", "diff warning", "no match"]) {
    const spawnGit = (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts)
      if (fault === "diff warning" && args.includes("diff-tree")) return { ...result, stderr: "warning: unrelated Git setting\n" }
      if (fault === "no match" && args.includes("--left-only")) return { ...result, stdout: "1\t0\n" }
      if (args.includes("patch-id") && (fault === "wrong patch owner" || fault === "patch warning")) {
        const stdout = fault === "wrong patch owner" ? result.stdout.replace(last, "0".repeat(last.length)) : result.stdout
        return { ...result, stdout, stderr: "warning: unrelated Git setting\n" }
      }
      if (!/^(?:@\{u\}\.\.HEAD|[0-9a-f]{40,64}\.\.[0-9a-f]{40,64})$/u.test(args.at(-1))) return result
      if (args.includes("--count")) return fault === "bad count" ? { ...result, stdout: "unknown\n" } : result
      if (fault === "range failed") return { ...result, status: 128 }
      if (fault === "range short") return { ...result, stdout: result.stdout.replace(`${last}\n`, "") }
      return result
    }
    assert.equal(undeliveredCommits({ root: desk, spawnGit }), null, fault)
    if (fault === "wrong patch owner") assert.match(deliver({ root: desk, spawnGit }).error, /git patch-id.*mismatched commit/u)
    if (fault === "patch warning") assert.match(deliver({ root: desk, spawnGit }).error, /git patch-id.*unrelated Git setting/u)
    if (fault === "diff warning") assert.match(deliver({ root: desk, spawnGit }).error, /git diff-tree.*unrelated Git setting/u)
    if (fault === "no match") assert.match(deliver({ root: desk, spawnGit }).error, /no upstream match for a repeated change/u)
  }
  for (const step of ["diff-tree", "patch-id", "--left-only", "--right-only"]) {
    let cut = false
    const spawnGit = (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts)
      if (!args.includes(step) || (step.endsWith("-only") && !args.includes("--cherry-mark"))) return result
      cut = true
      const stdout = step === "diff-tree" ? result.stdout.slice(0, result.stdout.lastIndexOf(last)) :
        result.stdout.trimEnd().split("\n").slice(0, -1).join("\n") + "\n"
      return { ...result, stdout }
    }
    assert.equal(undeliveredCommits({ root: desk, spawnGit }), null, `${step} lost a whole record`)
    assert.ok(cut)
    const outcome = deliver({ root: desk, spawnGit })
    assert.equal(outcome.reason, "pending_unreadable")
    const command = step.endsWith("-only") ? "rev-list" : step
    assert.ok(outcome.error.startsWith(`git ${command} exited 0:`), outcome.error)
    assert.doesNotMatch(outcome.error, /[0-9a-f]{40}|no stderr/u)
  }
  const inspected = []
  const watch = (cmd, args, opts) => {
    if (args.includes("patch-id")) inspected.push(...opts.input.split("\n").filter(line => /^[0-9a-f]{40,64}$/u.test(line)))
    return spawnSync(cmd, args, opts)
  }
  const flush = () => runPushWorker({ root: desk, clock: instantClock, spawnGit: watch, fileProblem: e => assert.fail(e.reason) })
  assert.deepEqual(await flush(), { result: "ok" })
  t.diagnostic(`Compared ${inspected.length} patch records for ${new Set(inspected).size} distinct saves in the first worker.`)
  assert.equal(inspected.length, new Set(inspected).size, "do not reread the entire published prefix after each fetch")
  assert.deepEqual(await flush(), { result: "ok" })
  const order = subjectsOnOrigin(origin).slice(0, 3).reverse()
  assert.deepEqual(order, ["apply", "undo", "reapply"])
  assert.equal(bare(origin, ["rev-list", "--merges", "main"]), "")
  assert.equal(bare(origin, ["show", `main:${file}`]), "changed\n")
  assert.equal(git(desk, ["show", `HEAD:${file}`]), "changed\n")
  t.diagnostic(`Linear history: ${order.join(", ")}. Both copies contain the final edit.`)
})

test("a fresh queue needs no history of changed files or second patch walk (#3551)", async () => {
  const { desk } = await mkShared()
  logBacklog(desk, 3)
  const spawnGit = (cmd, args, opts) => {
    assert.ok(!args.includes("--raw") && !args.includes("diff-tree") && !args.includes("patch-id"))
    return spawnSync(cmd, args, opts)
  }
  assert.equal(undeliveredCommits({ root: desk, spawnGit, localOnly: true }).length, 3)
})

test("unrelated edits outside the patch cannot hide or manufacture a reapplication (#3551)", async () => {
  const { desk, elsewhere } = await mkShared()
  const file = "notes/shared.md"
  const body = (first, last) => `${first}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n${last}\n`
  await commit(desk, file, body("a", "x"), "base")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(desk, file, body("b", "x"), "apply")
  await commit(desk, file, body("a", "x"), "undo")
  await commit(desk, file, body("a", "y"), "unrelated context")
  await commit(desk, file, body("b", "y"), "reapply")
  const last = git(desk, ["rev-parse", "HEAD"]).trim()
  // On the other machine the context changed first, so the first application has different blob IDs.
  await commit(elsewhere, file, body("a", "y"), "context first")
  await commit(elsewhere, file, body("b", "y"), "first copy")
  await commit(elsewhere, file, body("a", "y"), "undo copy")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [last])
  await commit(elsewhere, file, body("b", "y"), "second copy")
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  assert.deepEqual(undeliveredCommits({ root: desk }), [])
})

test("a receipt for a second identical hunk never consumes the first, conflicting save (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  const file = "shared.txt"
  const block = value => `one\ntwo\nthree\n${value}\nfour\nfive\nsix\n`
  const body = (first, second) => `${block(first)}separator\n${block(second)}`
  await commit(desk, file, body("old", "old"), "seed")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, file, body("remote", "old"), "edit first on remote")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, file, body("new", "old"), "first location")
  const first = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, file, body("new", "new"), "second location")
  const second = git(desk, ["rev-parse", "HEAD"]).trim()
  logBacklog(desk, 15)
  const original = git(desk, ["rev-parse", "HEAD"])
  const prefix = deliver({ root: desk })
  assert.equal(prefix.more, true)
  assert.deepEqual(prefix.skipped, [{ commit: first, paths: [file] }])
  assert.ok(prefix.delivered.includes(second))
  assert.ok(undeliveredCommits({ root: desk }).includes(first), "even before the receipt, the first location is not proven")
  updateSyncStatus(desk, process.env, { delivered: prefix.delivered })
  const pending = undeliveredCommits({ root: desk, delivered: prefix.delivered })
  const result = await runPushWorker({ root: desk, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ firstPending: pending.includes(first), result, checkoutPreserved: git(desk, ["rev-parse", "HEAD"]) === original }))
  assert.deepEqual(result, { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.deepEqual(pending, [first, original.trim()])
  assert.equal(git(desk, ["rev-parse", "HEAD"]), original)
  assert.equal(git(desk, ["show", `HEAD:${file}`]), body("new", "new"))
  assert.equal(bare(origin, ["show", `main:${file}`]), body("remote", "new"))
  assert.equal(subjectsOnOrigin(origin).filter(s => s === "second location").length, 1)
})

test("a peer publishing between the list and count leaves only the remaining save pending (#3684)", async () => {
  const { desk } = await mkShared()
  logBacklog(desk, 2)
  const last = git(desk, ["rev-parse", "HEAD"]).trim()
  let published = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!published && args.includes("--cherry-pick")) {
      git(desk, ["push", "-q", "origin", "HEAD^:refs/heads/main"])
      published = true
    }
    return result
  }
  assert.deepEqual(undeliveredCommits({ root: desk, spawnGit }), [last])
})

test("two pending saves against a persistent count of one stay local with an unknown count (#3684)", async () => {
  const { desk, origin } = await mkShared()
  logBacklog(desk, 2)
  const before = bare(origin, ["rev-parse", "main"])
  let counts = 0
  const spawnGit = intercept(args => args.includes("rev-list") && args.includes("--count"), () => {
    counts++
    return { status: 0, stdout: "1\n", stderr: "" }
  })
  const reports = []
  const result = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: report => reports.push(report) })
  assert.deepEqual(result, { result: "blocked", reason: "pending_unreadable", unpushed: null })
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.equal(counts, 2)
  assert.equal(readSyncStatus({ root: desk, env: process.env }).unpushed, null)
  assert.match(reports[0].reason, /pending commit list.*local count/u)
})

test("an entire missing pending row cannot authorize checkout or publication (#3551)", async () => {
  const { origin, desk } = await mkDiverged()
  const local = git(desk, ["rev-parse", "HEAD"])
  const remote = bare(origin, ["rev-parse", "main"])
  const cut = intercept(args => args.includes("--cherry-pick"), () => ({ status: 0, stdout: "", stderr: "" }))
  const outcome = deliver({ root: desk, spawnGit: cut })
  assert.equal(outcome.reason, "pending_unreadable", JSON.stringify(outcome))
  assert.equal(git(desk, ["rev-parse", "HEAD"]), local)
  assert.equal(bare(origin, ["rev-parse", "main"]), remote)
  let reads = 0
  const unreadable = intercept(args => args.includes("--cherry-pick"), () => ({ status: ++reads === 1 ? 0 : 128, stdout: "", stderr: "" }))
  assert.equal(undeliveredCommits({ root: desk, spawnGit: unreadable }), null)
  assert.equal(reads, 2, "a failed second read of a moving ref is not an empty queue")
})

test("an empty save alongside a published copy cannot hide a later save (#3551)", async () => {
  const { desk, elsewhere } = await mkShared()
  for (const root of [desk, elsewhere]) {
    git(root, ["commit", "--allow-empty", "-qm", root === desk ? "local empty" : "remote empty"])
    await commit(root, "copied.md", "same\n", root === desk ? "local copy" : "remote copy")
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  git(desk, ["fetch", "-q", "origin"])
  await commit(desk, "later.md", "still local\n", "later")
  assert.deepEqual(undeliveredCommits({ root: desk }), [git(desk, ["rev-parse", "HEAD"]).trim()])
  // The count still agrees if the sole pending row names an upstream commit instead of the local save.
  const other = git(desk, ["rev-parse", "@{u}"])
  const wrongRow = intercept(args => args.includes("--cherry-pick"), () => ({ status: 0, stdout: other, stderr: "" }))
  const outcome = deliver({ root: desk, spawnGit: wrongRow })
  assert.equal(outcome.reason, "pending_unreadable")
  assert.match(outcome.error, /pending commits are missing from the local list/u)
})

test("a refused prefix is checked again with the repair in the final save (#3551)", async () => {
  const { origin, desk } = await mkDiverged({ deskFile: "state.txt", deskContent: "incomplete\n" })
  const entries = logBacklog(desk, 15)
  await commit(desk, "state.txt", "complete\n", "repair")
  const checked = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) {
      const candidate = args.at(-1).split(":")[0]
      const state = git(desk, ["show", `${candidate}:state.txt`]).trim()
      checked.push(state)
      if (state !== "complete") return { status: 1, stdout: "", stderr: "cit.context-guard.tree/1\n::error::state.txt: incomplete\n" }
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = deliver({ root: desk, spawnGit })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(checked, ["incomplete", "complete"])
  assert.equal(bare(origin, ["show", "main:state.txt"]), "complete\n")
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
})

test("a prefix with nothing left to apply cannot replace the unpublished tail (#3551)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(desk, "same.md", "already there\n", "already present")
  await commit(desk, "later.md", "still local\n", "later")
  const tip = git(desk, ["rev-parse", "HEAD"])
  await write(elsewhere, "same.md", "already there\n")
  await write(elsewhere, "extra.md", "upstream\n")
  git(elsewhere, ["add", "same.md", "extra.md"])
  git(elsewhere, ["commit", "-qm", "two files together"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push") && ++pushes <= 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const prefix = deliver({ root: desk, spawnGit })
  assert.equal(prefix.more, true)
  assert.deepEqual(prefix.delivered, [git(desk, ["rev-parse", "HEAD^"]).trim()])
  assert.equal(git(desk, ["rev-parse", "HEAD"]), tip)
  assert.equal(bare(origin, ["ls-tree", "main", "later.md"]), "")
  assert.equal(deliver({ root: desk, delivered: prefix.delivered }).state, "delivered")
  assert.equal(bare(origin, ["show", "main:later.md"]), "still local\n")
})

test("a fully held window yields to a fresh fetch and is not replayed on each lost push (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  for (let i = 0; i < 3; i++) {
    await commit(elsewhere, `held-${i}.txt`, "remote\n", `remote ${i}`)
    await commit(desk, `held-${i}.txt`, "local\n", `held ${i}`)
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  logBacklog(desk, 2)
  const windows = []
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) windows.push([])
    if (args.includes("--allow-empty-message")) windows.at(-1).push(args.at(-1))
    if (args.includes("push") && ++pushes <= 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  t.diagnostic(JSON.stringify({ picksPerFetch: windows.map(w => w.length), pushes, outcome }))
  assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 3 })
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), "entry 1\nentry 2\n")
  assert.ok(windows.slice(2).every(w => w.length <= 1), "one pick per fresh base after the second rejection")
  const after = windows.slice(2).flat()
  assert.equal(new Set(after).size, after.length, "do not retry a whole held prefix before later pushes")
})

test("a peer publishing the last clean save leaves the held window blocked (#3551)", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "held.txt", "upstream\n", "remote")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "held.txt", "local\n", "unresolved")
  await commit(desk, "clean.md", "ready\n", "local clean")
  let fetches = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch") && ++fetches === 4) {
      writeFileSync(path.join(elsewhere, "clean.md"), "ready\n")
      git(elsewhere, ["add", "clean.md"])
      git(elsewhere, ["commit", "-qm", "peer clean"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    if (args.includes("push")) {
      assert.ok(fetches <= 2, "no retry once only the conflict is left")
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, retryDelaysMs: [], fileProblem: e => assert.fail(e.reason) })
  assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.deepEqual(readSyncStatus({ root: desk, env: process.env }).paths, ["held.txt"])
  assert.equal(bare(origin, ["show", "main:clean.md"]), "ready\n")
  assert.equal(git(desk, ["show", "HEAD:held.txt"]), "local\n")
})

test("after two lost races a held save does not force the entire backlog into the next push (#3551)", async t => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "held.txt", "upstream\n", "remote")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "held.txt", "local\n", "unresolved")
  const entries = logBacklog(desk, 5)
  const published = []
  const attempts = []
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("fetch")) attempts.push(0)
    if (args.includes("--allow-empty-message")) attempts[attempts.length - 1]++
    if (args.includes("push") && attempts.length <= 2) {
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "advance"])
      git(elsewhere, ["push", "-q", "origin", "main"])
    }
    const result = spawnSync(cmd, args, opts)
    if (args.includes("push") && result.status === 0) published.push(bare(origin, ["show", "main:tasks/log.md"]).trim().split("\n").length)
    return result
  }
  const outcome = await runPushWorker({ root: desk, spawnGit, clock: instantClock, fileProblem: e => assert.fail(e.reason) })
  assert.deepEqual(outcome, { result: "blocked", reason: "conflict", unpushed: 1 })
  t.diagnostic(JSON.stringify({ attempts, published }))
  assert.equal(published[0], 1)
  assert.deepEqual(attempts.slice(2, 4), [1, 1], "one held save, a fresh fetch, then one independent save")
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]), entries.join("\n") + "\n")
  assert.equal(bare(origin, ["show", "main:held.txt"]), "upstream\n")
  assert.equal(git(desk, ["show", "HEAD:held.txt"]), "local\n")
})
