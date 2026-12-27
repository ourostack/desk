import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { mine, shared, other, statusOf, git, write, save, crew, publishedCrew } from "./_crew_sync_fixtures.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { catchUpBehind, runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { fetchAhead, syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushNote, readSyncStatus, runPushWorker, runSyncPushCli, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { publishedChangesMatch, publishPullRequest } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import { settleSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"

test("the merge relay's squash must match the exact PR at its merge and the fetched tip (#3229)", async () => {
  const { root, peer, onto, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  let reported = onto
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/example/team.git" }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(cmd, "gh")
    const receipt = { number: 1, url: "https://github.example/example/team/pull/1", headRefOid: head, baseRefName: "main", state: "MERGED", mergeCommit: { oid: reported } }
    if (args.includes("list")) return { status: 0, stdout: JSON.stringify([receipt]) }
    if (args.includes("view")) return { status: 0, stdout: JSON.stringify(receipt) }
    assert.ok(args.includes("DELETE"))
    return { status: 0 }
  }
  const verify = () => publishPullRequest({ root, git: runner(spawnGit, root), spawnGit, head, onto,
    upstream: { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" }, policy: { required_checks: ["test"] } })
  assert.throws(verify, /upstream/u)
  reported = merge
  assert.equal(verify().head, git(peer, "rev-parse", "HEAD"))
  save(peer, mine, "Changed by someone else")
  git(peer, "push", "-q")
  assert.throws(verify, /upstream/u)
  assert.equal(catchUpBehind({ root, delivered: git(root, "rev-list", "origin/main..HEAD").split("\n") }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("staged edits, unstaged edits, untracked files and a held publication survive catch-up (#3229)", async () => {
  const { root, env, onto, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const delivered = git(root, "rev-list", "origin/main..HEAD").split("\n")
  updateSyncStatus(root, env, { delivered, partial_delivery: true })
  await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  const held = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(held.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  updateSyncStatus(root, env, { partial_delivery: false, publication: { source_head: head, merge: onto } })
  assert.equal(catchUpBehind({ root, env, delivered }).state, "diverged")
  updateSyncStatus(root, env, { publication: { source_head: head, merge } })
  write(root, shared, "Another writer staged this")
  git(root, "add", "--", shared)
  write(root, shared, "Another writer is editing this")
  write(root, "draft", "Not committed")
  assert.equal(catchUpBehind({ root, env, delivered }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${shared}`), "Another writer staged this")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Another writer is editing this")
  assert.equal(readFileSync(join(root, "draft"), "utf8"), "Not committed")
})

test("a local-only commit and a linked checkout never follow the squash (#3229)", async () => {
  const { root, env } = await crew()
  const linked = join(env.HOME, "linked")
  git(root, "worktree", "add", "-q", "-b", "topic", linked, "HEAD")
  git(linked, "branch", "--set-upstream-to=origin/main")
  const tip = git(linked, "rev-parse", "HEAD")
  assert.equal((await syncWorkspace({ root: linked, env })).nothingToSync, "worktree")
  const local = save(root, "untouched", "Local only")
  assert.equal(catchUpBehind({ root, delivered: git(root, "rev-list", "origin/main..HEAD").split("\n") }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(git(linked, "rev-parse", "HEAD"), tip)
})

test("an equivalent patch with different bytes is not delivery proof (#3229)", async () => {
  const { root, peer, env } = await crew()
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  const local = save(root, mine, "Keep  both spaces\n")
  recordToolCommit(root, env, local)
  save(peer, mine, "Keep both spaces\n")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(git(root, "cherry", "origin/main"), `- ${local}`)
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Keep  both spaces\n")
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("cannot replay an unknown save") })
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(sync.state, "unresolved")
  assert.equal(worker.result, "blocked")
  assert.equal(worker.unpushed, null)
  assert.equal(readSyncStatus({ root, env }).blocked, true)
  assert.equal(readSyncStatus({ root, env }).unpushed, null)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_push_blocked, "publication_unverified")
})

test("an unreadable range, extra parent or truncated path list never authorizes replacing a checkout", async () => {
  const { root, env, onto } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const failures = [
    [args => args.join(" ") === "rev-parse HEAD", "invalid\n"],
    [args => args.includes("refs/remotes/origin/HEAD"), "refs/remotes/origin/other\n"],
    [args => args[0] === "merge-base" && !args.includes("--is-ancestor"), ""],
    [args => args.includes("--parents"), head],
    [args => args.includes("--parents"), `${head} ${onto} ${onto}\n`],
    [args => args.includes("--parents"), `${head} ${head}\n`],
    [args => args.includes("--name-only"), "truncated"],
    [args => args.includes("--name-only"), "invalid\uFFFD\0"],
    [args => args.join(" ") === "rev-parse --verify refs/remotes/origin/main", `${onto}\n`],
  ]
  for (const [match, stdout] of failures) {
    const spawnGit = (cmd, args, opts) => {
      assert.ok(!args.includes("checkout-index") && !args.includes("read-tree") && !args.includes("update-ref"))
      return match(args.slice(2)) ? { status: 0, stdout } : spawnSync(cmd, args, opts)
    }
    assert.notEqual(catchUpBehind({ root, env, spawnGit }).state, "caught_up")
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("only a matching legacy tree or reachable merge permits recovery, even with an empty pending queue", async () => {
  const { root, env, peer, onto } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  const receipt = { head, source_head: head, base: "main" }
  for (const merge of [head, "unreadable"]) {
    updateSyncStatus(root, env, { publication: { ...receipt, merge } })
    assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication: receipt })
  const missingTree = (cmd, args, opts) => args.includes("--format=%T") ? { status: 0, stdout: `${onto}\n` } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit: missingTree }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const withoutDefault = (cmd, args, opts) => args.includes("refs/remotes/origin/HEAD") ? { status: 1, stdout: "" } : spawnSync(cmd, args, opts)
  await runPushWorker({ root, env, spawnGit: withoutDefault, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(readSyncStatus({ root, env }).blocked, false)
})

test("ordinary disjoint Crew saves can still publish after another member advances main", async () => {
  const { root, env, peer } = await crew()
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  const local = save(root, mine, "Ready to publish")
  recordToolCommit(root, env, local)
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  save(peer, shared, "Other member's update")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "ok")
  assert.equal(git(root, "show", `origin/main:${mine}`), "Ready to publish")
  assert.equal(git(root, "show", `origin/main:${shared}`), "Other member's update")
})

test("a branch switch after the index update leaves both branches alone and a stale checkout is not CLI success", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  git(root, "branch", "other", "origin/main")
  const spawnGit = (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (args.includes("read-tree")) {
      assert.equal(git(root, "symbolic-ref", "HEAD"), "refs/heads/main")
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      git(root, "symbolic-ref", "HEAD", "refs/heads/other")
    }
    return answer
  }
  const checkout = catchUpBehind({ root, env, spawnGit })
  assert.equal(checkout.reason, "moved")
  assert.equal(git(root, "rev-parse", "main"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  updateSyncStatus(root, env, { checkout })
  let text = ""
  const io = { stdout: { write: line => { text += line } }, stderr: { write: line => { text += line } } }
  const code = await runSyncPushCli({ argv: ["--root", root], env, io, runWorker: async () => ({ result: "ok" }) })
  assert.equal(code, 1)
  assert.match(text, /checkout changed during sync/u)
  // An older worker can still have left a behind record while another worker finishes.
  updateSyncStatus(root, env, { checkout: { state: "behind", reason: "upstream_changed" } })
  text = ""
  assert.equal(await runSyncPushCli({ argv: ["--root", root], env, io, runWorker: async () => ({ result: "ok" }) }), 1)
  assert.match(text, /published.*changed.*upstream/u)
})

test("an empty, unreadable or fully restored range cannot prove publication (#3274)", async () => {
  const { root, onto, merge } = await crew({ drafts: ["Published"] })
  const head = git(root, "rev-parse", "HEAD")
  const read = runner(spawnSync, root)
  assert.equal(publishedChangesMatch(read, onto, head, merge), true)
  assert.equal(publishedChangesMatch(read, head, head, merge), false)
  const unreadable = (cmd, args, opts) => args.includes("log") ? { status: 1 } : spawnSync(cmd, args, opts)
  assert.equal(publishedChangesMatch(runner(unreadable, root), onto, head, merge), false)
  save(root, mine, "Only here")
  const restored = save(root, mine, "Published")
  assert.equal(publishedChangesMatch(read, head, restored, merge), false)
})

test("an unpublished restoration is visible even when absent from the local net diff (#3229)", async () => {
  const { root, env, onto, merge } = await crew({ changeShared: true })
  const head = save(root, shared, "Cobalt: waiting")
  recordToolCommit(root, env, head)
  assert.equal(git(root, "diff", "--name-only", onto, head), mine)
  const match = publishedChangesMatch(runner(spawnSync, root), onto, head, merge)
  const result = catchUpBehind({ root, env })
  assert.equal(match, false)
  assert.equal(result.state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
})

test("Git pathspec settings cannot hide a changed published card (#3229)", async () => {
  const { root, peer, onto, env } = await crew()
  save(peer, mine, "Different bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const head = git(root, "rev-parse", "HEAD")
  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
    const spawnGit = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env: { ...opts.env, [key]: "1" } })
    assert.equal(publishedChangesMatch(runner(spawnGit, root), onto, head, "origin/main"), false, key)
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "diverged")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a newer fetch during checkout cannot strand the old target in the index (#3229)", async () => {
  const { root, peer, env } = await crew()
  const pinned = git(root, "rev-parse", "origin/main")
  save(peer, shared, "Latest result")
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (!raced && args.includes("update-ref")) {
      raced = true
      git(peer, "push", "-q")
      git(root, "fetch", "-q")
    }
    return spawnSync(cmd, args, opts)
  }
  const sync = await syncWorkspace({ root, env, spawnGit, scheduleDelivery: () => assert.fail("nothing to publish") })
  assert.ok(raced)
  assert.equal(sync.state, "unresolved")
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(git(root, "rev-parse", "HEAD"), pinned)
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Latest result")
})

test("a merged single-save PR with an obsolete pending flag and no remaining save catches up (#3229)", async () => {
  const { root, env, peer } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  assert.equal(git(root, "cherry", "origin/main"), `- ${head}`)
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not republish the save") })
  const publication = { head, source_head: head, base: "main", pending_checks: true }
  updateSyncStatus(root, env, { publication: { ...publication, base: "other" }, unmerged_saves: [] })
  assert.equal((await sync()).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  updateSyncStatus(root, env, { publication })
  const result = await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(result.state, "synced")
  assert.ok(!readSyncStatus({ root, env }).publication?.pending_checks)
})

for (const reason of ["publication_blocked", "auth_failed"]) test(`legacy recovery without a pending flag updates desk_status only for its own block: ${reason} (#3229)`, async () => {
  const { root, env } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  updateSyncStatus(root, env, {
    blocked: true, reason, error: "Earlier block", unpushed: 1, unmerged_saves: [],
    publication: { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" },
  })
  assert.equal((await statusOf(root, env)).blocked, true)
  await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("no new save") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const status = await statusOf(root, env)
  if (reason === "publication_blocked") {
    assert.equal(status.blocked, false)
    assert.equal(status.behind, 0)
    assert.ok(!status.publication)
  } else {
    assert.equal(status.blocked, true)
    assert.equal(status.reason, reason)
    assert.equal(status.unpushed, 1)
  }
})

test("a newer publication block survives a legacy receipt recovery (#3229)", async () => {
  const { root, env } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" }
  const newer = { ...publication, url: "https://github.example/example/team/pull/2" }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) updateSyncStatus(root, env, { publication: newer, error: "Newer block" })
    return spawnSync(cmd, args, opts)
  }
  await syncWorkspace({ root, env, spawnGit, scheduleDelivery: () => assert.fail("no new save") })
  const status = await statusOf(root, env)
  assert.equal(status.blocked, true)
  assert.equal(status.publication.url, newer.url)
  assert.equal(status.error, "Newer block")
})

for (const [drafts, fetched] of [[["Reviewed"], true], [["Draft", "Reviewed"], true], [["Reviewed"], false]]) test(`a newer publication block survives ${drafts.length}-save worker recovery and subsequent sync (fetched: ${fetched}) (#3229)`, async () => {
  const { root, env, onto } = await crew({ drafts })
  if (!fetched) git(root, "update-ref", "refs/remotes/origin/main", onto)
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" }
  const newer = { ...publication, url: "https://github.example/example/team/pull/2" }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication })
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (!raced && args.includes("update-ref")) {
      raced = true
      updateSyncStatus(root, env, { publication: newer, error: "Newer block", unpushed: 3 })
    }
    return spawnSync(cmd, args, opts)
  }
  const run = () => runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const first = await run()
  assert.ok(raced)
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const after = await statusOf(root, env)
  await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("no new save") })
  const next = await run()
  for (const status of [after, await statusOf(root, env)]) {
    assert.equal(status.blocked, true)
    assert.equal(status.publication.url, newer.url)
    assert.equal(status.error, "Newer block")
    assert.equal(status.unpushed, 3)
  }
  assert.equal(first.result, "blocked")
  assert.equal(next.result, "blocked")
})

for (const replacement of ["graft", "content", "mid-view"]) test(`settlement leaves the open PR and its receipt alone with a ${replacement} replacement (#3229)`, async () => {
  const { root, env, onto } = await crew()
  const head = save(root, "desks/red/work/other/task.md", "Only in the open PR")
  const target = git(root, "rev-parse", "origin/main")
  const replaceContent = () => git(root, "replace", target, git(root, "commit-tree", `${head}^{tree}`, "-p", onto, "-m", "Different view"))
  if (replacement === "graft") git(root, "replace", "--graft", target, head)
  if (replacement === "content") replaceContent()
  const receipt = { head, branch: `desk/publish/${head}`, base: "main", url: "https://github.example/example/team/pull/1", local: true, since: "2026-12-01T00:00:00Z" }
  updateSyncStatus(root, env, { unmerged_saves: [receipt] })
  const effects = []
  let viewed = false
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      if (args[1] === "view") {
        if (!viewed && replacement === "mid-view") replaceContent()
        viewed = true
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: onto }) }
      }
      effects.push(args.slice(0, 2))
      return { status: 0, stdout: "[]" }
    }
    if (args.includes("push")) effects.push("push")
    return spawnSync(cmd, args, opts)
  }
  const worker = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const settlement = settleSaves({ root, env, spawnGit })
  assert.deepEqual(effects, [])
  assert.equal(viewed, replacement === "mid-view")
  assert.equal(worker.result, "blocked")
  const [remaining] = readSyncStatus({ root, env }).unmerged_saves
  assert.equal(remaining?.head, head)
  assert.equal(remaining.url, receipt.url)
  assert.deepEqual(settlement.waiting, [receipt.url])
  assert.equal(git(root, "--no-replace-objects", "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
})

test("a replacement graft cannot qualify an unpublished Crew HEAD for fast-forward (#3229)", async () => {
  const { root, env } = await crew()
  const local = save(root, "desks/red/work/other/task.md", "Not published")
  const target = git(root, "rev-parse", "origin/main")
  git(root, "replace", "--graft", target, local)
  git(root, "merge-base", "--is-ancestor", local, target)
  assert.equal(spawnSync("git", ["-C", root, "--no-replace-objects", "merge-base", "--is-ancestor", local, target]).status, 1)
  assert.equal(await fetchAhead({ root, env }), "fetched")
  const prepared = readSyncStatus({ root, env }).ffReady
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("hold the graft") })
  const first = await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(prepared, null)
  assert.equal(first.state, "unresolved")
  // A process from an older installation may have left a false positive in the shared state.
  updateSyncStatus(root, env, { ffReady: { head: local, target } })
  assert.equal((await sync()).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(readFileSync(join(root, "desks/red/work/other/task.md"), "utf8"), "Not published")
  assert.equal(git(root, "--no-replace-objects", "status", "--porcelain"), "")
  const status = await statusOf(root, env)
  assert.equal(status.ahead, 3)
  assert.equal(status.behind, 2)
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
  assert.equal(git(root, "--no-replace-objects", "status", "--porcelain"), "")
})

test("a third save cannot replay a squash over a teammate's later edit (#3229)", async () => {
  const { root, env, peer, merge, remote } = await publishedCrew()
  const prior = git(root, "rev-parse", "HEAD")
  const head = save(root, "desks/red/work/other/task.md", "Third save")
  recordToolCommit(root, env, head)
  const receipt = { head: prior, branch: `desk/publish/${prior}`, base: "main", url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, {
    publication: { ...receipt, source_head: prior, pending_checks: true },
    unmerged_saves: [{ ...receipt, local: true, since: "2026-12-01T00:00:00Z" }],
  })
  const theirs = save(peer, mine, "Newer than both drafts")
  git(peer, "push", "-q")
  const picks = []
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      assert.equal(args[1], "view")
      return { status: 0, stdout: JSON.stringify({ state: "MERGED", baseRefName: "main", headRefOid: prior, mergeCommit: { oid: merge } }) }
    }
    if (args.includes("cherry-pick")) {
      assert.equal(args.at(-1), head, "never replay either draft")
      picks.push(head)
    }
    return spawnSync(cmd, args, opts)
  }
  const worker = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "ok")
  assert.deepEqual(picks, [head])
  assert.equal(remote("rev-parse", "main^"), theirs)
  assert.equal(remote("show", `main:${mine}`), "Newer than both drafts")
  assert.equal(remote("show", `main:${other}`), "Third save")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(git(root, "show", "HEAD:desks/red/work/other/task.md"), "Third save")
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const [race, step] of [["commit", "update-ref"], ["add", "index lock"], ["add", "update-ref"]]) test(`a concurrent git ${race} before ${step} survives following a squash (#3229)`, async () => {
  const { root, env } = await crew()
  let raced = false
  let expected = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => {
    const status = step === "index lock" && args.includes("status") ? spawnSync(cmd, args, opts) : null
    if (!raced && (status || args.includes(step))) {
      raced = true
      if (race === "commit") expected = save(root, "late", "Late commit")
      else {
        write(root, shared, "Late edit")
        git(root, "add", shared)
      }
    }
    return status ?? spawnSync(cmd, args, opts)
  }
  const result = catchUpBehind({ root, env, spawnGit })
  assert.ok(raced)
  assert.equal(result.state, "behind")
  if (race === "commit" || step === "index lock") assert.equal(git(root, "rev-parse", "HEAD"), expected)
  if (race === "commit") {
    assert.equal(git(root, "show", "HEAD:late"), "Late commit")
    assert.equal(git(root, "status", "--porcelain"), "")
  } else assert.equal(git(root, "show", `:${shared}`), "Late edit")
})
