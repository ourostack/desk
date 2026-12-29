// What gets through beside a refused save, and what Desk tells people about the refusal (#4217).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { commitFiles, mkCrewFixture, prPublicationServer, readGuardLog } from "./_admission_isolation_helpers.js"
import { bare, commit, git, logBacklog, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { SECRET, hookOn, REFUSE, counting, work, status, show, upstreamMoves, GUARDED, namingHook, bad, good } from "./_hook_refused.js"
import { git as inCrew, other, publishedCrew, save } from "./_crew_sync_fixtures.js"
import { deskPushNote, deskPushReceipt, readSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { overdueWords } from "../../../../../plugins/desk/mcp/src/runtime/overdue-words.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"

test("an earlier refusal does not stop a busy remote from being reached", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  const entries = logBacklog(desk, 20)
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  hook.write("exit 0")
  let moves = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) {
      const [sha] = args.at(-1).split(":")
      if (Number(git(desk, ["rev-list", "--count", "--no-merges", `${sha}`, "--not", "origin/main"])) > 4) {
        moves += 1
        git(elsewhere, ["pull", "-q", "--rebase", "origin", "main"])
        writeFileSync(path.join(elsewhere, "notes", "busy.md"), `${moves}\n`)
        git(elsewhere, ["add", "notes/busy.md"])
        git(elsewhere, ["commit", "-q", "-m", `busy ${moves}`])
        git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
      }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal((await work(desk, { spawnGit })).result, "ok")
  assert.ok(moves > 0)
  for (const subject of entries) assert.ok(subjectsOnOrigin(origin).includes(subject), subject)
})

test("one save the hook refuses does not hold back the earlier ones, even after a refusal", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  hook.write("read -r _ sha _\ngit show \"$sha:tasks/log.md\" | grep -q 'entry 18' && exit 1\nexit 0")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.ok(subjectsOnOrigin(origin).includes("entry 16"))
  assert.equal(subjectsOnOrigin(origin).includes("entry 18"), false)
})

test("when all the saves were tried together and the remote moved, Desk goes back to smaller batches", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  const hook = await hookOn(desk, "exit 1")
  let pushes = 0
  const spawnGit = (cmd, args, opts) => {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    pushes += 1
    // The first batch is refused from both checkouts. The next push carries every save and loses to another machine's.
    if (pushes === 3) {
      hook.write("exit 0")
      git(elsewhere, ["commit", "-q", "--allow-empty", "-m", "busy"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
    }
    const result = spawnSync(cmd, args, opts)
    if (pushes === 4) assert.ok(Number(git(desk, ["rev-list", "--count", args.at(-1).split(":")[0], "--not", "HEAD~20"])) < 20, "a smaller batch")
    return result
  }
  assert.equal((await work(desk, { spawnGit })).result, "ok")
  assert.ok(pushes > 3)
  assert.ok(subjectsOnOrigin(origin).includes("entry 20"))
})

test("a later save that repairs what the hook refuses in the first batch gets every save through", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 20)
  await hookOn(desk, "read -r _ sha _\ngit show \"$sha:tasks/log.md\" | grep -q 'entry 20' || exit 1")
  assert.equal(deliver({ root: desk }).state, "delivered")
  assert.ok(subjectsOnOrigin(origin).includes("entry 20"))
})

test("a desk that publishes by pull request pushes a refused branch once, and says it was the hook", async () => {
  const fixture = await mkCrewFixture({ prPolicy: true })
  const { desk } = fixture
  await commitFiles(desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- more\n" }, "more")
  const hook = await hookOn(desk, REFUSE)
  const server = prPublicationServer(fixture)
  const options = { spawnGit: server.spawnGit, publicationClock: server.clock }
  assert.equal((await work(desk, options)).reason, "hook_refused")
  assert.equal(server.pushes.length, 1)
  await work(desk, options)
  assert.equal(server.pushes.length, 1)
  const said = JSON.stringify([deskPushReceipt({ root: desk, schedulePush: () => "pending", note: "Pushing." }), compactStatus(await desk_status({ deskRoot: desk })), status(desk)])
  assert.match(said, /pre-push hook refused it/u)
  assert.match(said, /--show-refusal/u)
  assert.equal(said.includes(SECRET), false)

  hook.write("exit 0")
  assert.equal((await work(desk, { ...options, retryRefused: true })).result, "ok")
})

test("an admission refusal Desk cannot separate is told again, not tried again", async () => {
  const good = "---\ntitle: Good\nstatus: doing\n---\n\n- more\n"
  for (const [label, prPolicy, files, config, named] of [
    ["every path refused", false, { "desks/alice/track-a/t1/page.html": "<html></html>\n" }, {}, "page.html"],
    ["no path named", false, { "desks/bob/track-b/good-task/task.md": good }, { globalFailWhenNoHtml: true }, ""],
    ["no path named, by pull request", true, { "desks/bob/track-b/good-task/task.md": good }, { globalFailWhenNoHtml: true }, ""],
  ]) {
    const fixture = await mkCrewFixture({ prPolicy })
    const { desk } = fixture
    fixture.setGuardConfig(config)
    await commitFiles(desk, files, "refused")
    const server = prPolicy ? prPublicationServer(fixture) : null
    const options = server ? { spawnGit: server.spawnGit, publicationClock: server.clock } : {}
    await work(desk, options)
    const first = status(desk)
    const looks = readGuardLog(fixture.logFile).length
    assert.equal(first.blocked, true, label)
    await work(desk, options)
    assert.equal(readGuardLog(fixture.logFile).length, looks, label)
    const { reason, paths, blocking, error, at } = status(desk)
    assert.deepEqual({ reason, paths, blocking, error, at }, { reason: first.reason, paths: first.paths, blocking: first.blocking, error: first.error, at: first.at }, label)
    assert.ok(JSON.stringify(paths).includes(named), label)
  }
})

test("the remote's refusal is tried again, even after this machine's hook refused something in the same run", async () => {
  const fixture = await mkCrewFixture({ prPolicy: false })
  const { origin, desk } = fixture
  await commitFiles(desk, GUARDED, "good and refused")
  await hookOn(desk, namingHook("exit 0"))
  const closed = path.join(origin, "hooks", "pre-receive")
  mkdirSync(path.dirname(closed), { recursive: true })
  writeFileSync(closed, "#!/bin/sh\necho 'closed for maintenance' >&2\nexit 1\n", { mode: 0o755 })
  await work(desk)
  assert.equal(status(desk).blocked, true)
  rmSync(closed)
  await work(desk)
  assert.match(bare(origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- more/u)
  assert.equal(bare(origin, ["ls-tree", "-r", "--name-only", "main"]).includes("page.html"), false)
})

test("what the hook says after naming a path is not repeated, and the reply promises only what Desk does", async () => {
  const { desk } = await mkCrewFixture({ prPolicy: false })
  await commitFiles(desk, GUARDED, "good and refused")
  const hook = await hookOn(desk, namingHook(`echo '${SECRET}' >&2\nexit 1`))
  await work(desk)
  const said = JSON.stringify([deskPushReceipt({ root: desk, schedulePush: () => "pending", note: "Pushing." }), compactStatus(await desk_status({ deskRoot: desk })), status(desk)])
  assert.equal(said.includes(SECRET), false)
  assert.match(said, /page\.html/u)
  assert.match(said, /no pages here/u)
  assert.equal(/Desk retries (?:with every write|on the next write)/u.test(said), false)
  assert.match(said, /may not notice another repair/u)
  const runs = hook.runs()
  writeFileSync(path.join(desk, "scratch.txt"), "nothing to do with it\n")
  await work(desk)
  assert.equal(hook.runs(), runs, "a file the hook did not name is not a repair")
})

test("--show-refusal shows what the hook says about the refused saves and publishes nothing", async () => {
  for (const make of [mkShared, mkDiverged]) {
    const { origin, desk } = await make()
    await commit(desk, "tasks/bad.md", "bad\n", "bad")
    const hook = await hookOn(desk, "read -r _ sha _ || exit 0\ngit show \"$sha:tasks/bad.md\" | grep -q bad || exit 0\necho 'tasks/bad.md says bad' >&2\nexit 1")
    await work(desk)
    const before = bare(origin, ["for-each-ref"])
    const refused = await show(desk)
    assert.match(refused, /the pre-push hook refused these saves[^]*tasks\/bad\.md says bad/u, make.name)
    assert.match(refused, /Nothing was published/u)
    hook.write("exit 0")
    assert.match(await show(desk), /accepts these saves now/u)
    assert.equal(bare(origin, ["for-each-ref"]), before)
  }
  const { origin, desk } = await mkDiverged()
  git(desk, ["remote", "set-url", "origin", `${origin}-gone`])
  assert.match(await show(desk), /not the hook's refusal/u)
  git(desk, ["branch", "--unset-upstream"])
  assert.match(await show(desk), /no upstream/u)
})

test("the record Git makes of a push is removed", async () => {
  const { desk } = await mkDiverged()
  await hookOn(desk, "exit 1")
  let trace
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push")) trace = opts.env.GIT_TRACE2_EVENT
    return spawnSync(cmd, args, opts)
  }
  assert.equal(deliver({ root: desk, spawnGit }).reason, "hook_refused")
  assert.match(trace, /\.trace$/u)
  assert.equal(existsSync(trace), false)
})

test("when another worker publishes everything midway, the rest is neither replayed nor pushed", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  logBacklog(desk, 12)
  const { seen, spawnGit: counted } = counting()
  let published = false
  const spawnGit = (cmd, args, opts) => {
    const result = counted(cmd, args, opts)
    if (!published && args.includes("cherry-pick")) {
      published = true
      git(elsewhere, ["fetch", "-q", desk, "main"])
      git(elsewhere, ["merge", "-q", "--no-edit", "FETCH_HEAD"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
      git(desk, ["fetch", "-q", "origin"])
    }
    return result
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(published, true)
  assert.equal(result.state, "nothing", JSON.stringify(result))
  assert.equal(seen.pushes, 0)
  assert.ok(seen.picks < 12, `${seen.picks} steps`)
  assert.equal(bare(origin, ["show", "main:tasks/log.md"]).trim().split("\n").length, 12)
})

test("a refused save is named with its age and the way out, by the save and by desk_status", async () => {
  const { desk } = await mkDiverged()
  await hookOn(desk, REFUSE)
  await work(desk)

  const reply = deskPushReceipt({ root: desk, schedulePush: () => "pending", note: "Pushing." })
  const full = await desk_status({ deskRoot: desk })
  const spoken = compactStatus(full)
  for (const text of [JSON.stringify(reply), JSON.stringify(spoken)]) {
    assert.match(text, /pre-push hook refused it/u)
    assert.match(text, /less than a minute|1 minute/u)
    assert.match(text, /--show-refusal/u)
    assert.match(text, /without skipping the hook/u)
    assert.equal(text.includes(SECRET), false)
  }
  assert.equal(/retries with every write/u.test(JSON.stringify(reply)), false)
  assert.equal(full.sync.reason, "hook_refused")
})

test("a hooks folder or unsaved edits Git cannot name never hide a refusal", async () => {
  for (const [label, fails] of [
    ["the hooks folder", (args) => args.includes("--git-path") && args.includes("hooks")],
    ["the edits", (args) => args.includes("--untracked-files=all")],
  ]) {
    const { desk } = await mkDiverged()
    await hookOn(desk, "exit 1")
    const spawnGit = (cmd, args, opts) => fails(args) ? { status: 128, stdout: "", stderr: "fatal: boom\n" } : spawnSync(cmd, args, opts)
    const result = deliver({ root: desk, spawnGit })
    assert.equal(result.reason, "hook_refused", label)
    assert.equal(result.hook_refusal, undefined, label)
  }
})

test("a Crew save the hook refuses is told with the way out, and still is when the remote then can't be reached", async () => {
  const { root, env, local, work: publish } = await publishedCrew()
  await hookOn(root, "exit 1")
  local(other, "Waiting")
  assert.equal((await publish()).reason, "hook_refused")
  assert.match(deskPushNote({ root, env, note: "queued" }).desk_note, /1 Crew save is waiting.*pre-push hook refused.*--show-refusal/u)
  inCrew(root, "remote", "set-url", "origin", `${root}-gone`)
  assert.notEqual((await publish()).reason, "hook_refused")
  assert.match(deskPushNote({ root, env, note: "queued" }).desk_note, /1 Crew save is waiting.*may not notice another repair/u)
})

test("words like a hook's from the remote don't make a Crew save the hook's refusal", async () => {
  const { root, env, peer, local, remote, work: publish } = await publishedCrew()
  save(peer, "notes.txt", "Peer")
  inCrew(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  local(other, "Waiting")
  const result = await publish((cmd, args, opts) => args.includes("push") ? { status: 1, stdout: "", stderr: "refused by hook\n" } : spawnSync(cmd, args, opts))
  assert.equal(result.result, "blocked", JSON.stringify(result))
  assert.notEqual(result.reason, "hook_refused")
  assert.equal(readSyncStatus({ root, env }).hook_refusal, undefined)
  assert.equal(remote("rev-parse", "main"), before)
})

test("ages under two minutes read as words", () => {
  assert.match(overdueWords({ saved_at: "2026-01-01T00:00:00Z", age_minutes: 0 }), /less than a minute/u)
  assert.match(overdueWords({ saved_at: "2026-01-01T00:00:00Z", age_minutes: 1 }), /1 minute\b/u)
})
