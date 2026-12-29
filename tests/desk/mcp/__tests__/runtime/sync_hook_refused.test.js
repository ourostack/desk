// #4217: a pre-push hook on this machine can refuse Desk's saves. Desk says so, keeps the saves and the refusal, and tries again only
// when something the refusal depended on has changed.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { commitFiles, mkCrewFixture, prPublicationServer, readGuardLog } from "./_admission_isolation_helpers.js"
import { bare, commit, git, instantClock, logBacklog, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { deskPushReceipt, readSyncStatus, runPushWorker, runSyncPushCli } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { deliver, deliveryPaths, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { overdueWords } from "../../../../../plugins/desk/mcp/src/runtime/overdue-words.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"

const SECRET = "printed-by-the-hook"

// The hook records each run outside the checkout, so a test can count pushes the way the hook's owner would.
async function hookOn(desk, body) {
  const ran = path.join(await mkTempRoot("desk-hook-runs-"), "ran")
  const write = (next) => writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh\necho ran >> '${ran}'\n${next}\n`, { mode: 0o755 })
  write(body)
  return { write, runs: () => existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").length : 0 }
}

const gitRunsConfiguredHooks = () => {
  const [major, minor] = spawnSync("git", ["--version"], { encoding: "utf8" }).stdout.match(/\d+/gu).map(Number)
  return major > 2 || (major === 2 && minor >= 54)
}

const toolIn = (desk, body) => {
  mkdirSync(path.join(desk, ".tools"), { recursive: true })
  writeFileSync(path.join(desk, ".tools", "check"), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}

const REFUSE = `echo 'fatal: unable to access: Connection timed out ${SECRET}' >&2\nexit 1`

function counting() {
  const seen = { picks: 0, pushes: 0 }
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick")) seen.picks += 1
    if (args.includes("push")) seen.pushes += 1
    return spawnSync(cmd, args, opts)
  }
  return { seen, spawnGit }
}

const work = (desk, options = {}) => runPushWorker({ root: desk, env: process.env, clock: instantClock, fileProblem: () => {}, debounceMs: 0, ...options })
const status = (desk) => readSyncStatus({ root: desk, env: process.env })

const show = async (desk) => {
  const said = []
  const io = { stdout: { write: (text) => said.push(text) }, stderr: { write: (text) => said.push(text) } }
  await runSyncPushCli({ argv: ["--root", desk, "--show-refusal"], env: process.env, io })
  return said.join("")
}

async function upstreamMoves(elsewhere, name) {
  await commit(elsewhere, name, "elsewhere\n", `elsewhere: ${name}`)
  git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
}

test("twenty refused saves are tried by one worker, then left alone until the remote, the saves or the hook change", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  const entries = logBacklog(desk, 20)
  const hook = await hookOn(desk, REFUSE)

  const first = counting()
  assert.equal((await work(desk, { spawnGit: first.spawnGit })).reason, "hook_refused")
  const refused = status(desk)
  assert.equal(refused.reason, "hook_refused")
  assert.equal(JSON.stringify(refused).includes(SECRET), false, "what the hook printed is not kept")
  const runs = hook.runs()

  for (let round = 0; round < 2; round += 1) {
    const later = counting()
    assert.equal((await work(desk, { spawnGit: later.spawnGit })).reason, "hook_refused")
    assert.deepEqual(later.seen, { picks: 0, pushes: 0 })
  }
  assert.equal(hook.runs(), runs)
  assert.equal(undeliveredCommits({ root: desk }).length, 20)
  assert.deepEqual(status(desk).hook_refusal, refused.hook_refusal)
  assert.equal(status(desk).at, refused.at, "a look that pushed nothing does not make the refusal newer")

  await upstreamMoves(elsewhere, "notes/again.md")
  await work(desk)
  assert.ok(hook.runs() > runs, "a changed remote is tried")
  const afterTip = hook.runs()

  await commit(desk, "tasks/one-more.md", "more\n", "one more")
  await work(desk)
  assert.ok(hook.runs() > afterTip, "a new save is tried")
  assert.equal(status(desk).blocked, true)

  hook.write("exit 0")
  assert.equal((await work(desk)).result, "ok")
  assert.equal(status(desk).blocked, false)
  assert.equal(status(desk).hook_refusal, undefined)
  for (const subject of [...entries, "one more"]) assert.ok(subjectsOnOrigin(origin).includes(subject), subject)
})

test("saves that need no replay are refused once too, until an edit nobody saved changes", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const hook = await hookOn(desk, "grep -q repaired notes/shared.md || exit 1\nexit 0")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)

  writeFileSync(path.join(desk, "notes", "shared.md"), "repaired\n")
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a save the hook refused is not published from a copy where the hook, or what it needs, is missing", async () => {
  // The helper is in no commit, so a clean copy of the saves does not have it.
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  mkdirSync(path.join(desk, ".tools"))
  writeFileSync(path.join(desk, ".tools", "check"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await hookOn(desk, "[ -x .tools/check ] || exit 0\nexec .tools/check")
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)

  for (const make of [mkShared, mkDiverged]) {
    const own = await make()
    await commit(own.desk, "tasks/theirs.md", "theirs\n", "theirs")
    const hooks = path.join(own.desk, ".husky", "_")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, ".gitignore"), "*\n")
    writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    chmodSync(path.join(hooks, "pre-push"), 0o755)
    git(own.desk, ["config", "core.hooksPath", ".husky/_"])
    await work(own.desk)
    assert.equal(status(own.desk).reason, "hook_refused", make.name)
    assert.equal(subjectsOnOrigin(own.origin).includes("theirs"), false, make.name)
  }
})

test("a save is held when the hook refused it with a tool the clean copy lacks, and says so (#4247)", async () => {
  for (const [label, ignored] of [["untracked", false], ["ignored", true]]) {
    const { origin, desk } = await mkDiverged()
    if (ignored) writeFileSync(path.join(desk, ".git", "info", "exclude"), ".tools\n")
    mkdirSync(path.join(desk, ".tools"))
    writeFileSync(path.join(desk, ".tools", "check"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const hook = await hookOn(desk, "[ -x .tools/check ] || exit 0\nexec .tools/check")
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused", label)
    assert.equal(subjectsOnOrigin(origin).includes("desk: local change"), false, label)
    assert.match(await show(desk), /refused these saves[^]*depends on one of those files/u, label)
    const runs = hook.runs()
    await work(desk)
    assert.equal(hook.runs(), runs, label)
    writeFileSync(path.join(desk, ".tools", "check"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    assert.equal((await work(desk, { retryRefused: true })).result, "ok", label)
    assert.ok(subjectsOnOrigin(origin).includes("desk: local change"), label)
  }
})

test("an unsaved edit of any kind to a tracked file does not hold back saves that are fine without it", async () => {
  const kinds = {
    changed: [(desk) => writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n"), "grep -q half-written notes/shared.md && exit 1\nexit 0"],
    deleted: [(desk) => rmSync(path.join(desk, "notes", "shared.md")), "[ -e notes/shared.md ] || exit 1\nexit 0"],
    ...(process.platform === "win32" ? {} : {
      linked: [(desk) => { rmSync(path.join(desk, "notes", "shared.md")); symlinkSync("gone.md", path.join(desk, "notes", "shared.md")) }, "[ -L notes/shared.md ] && exit 1\nexit 0"],
    }),
  }
  const both = (desk) => {
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    git(desk, ["add", "notes/shared.md"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "more\n")
  }
  const undone = (desk) => { both(desk); git(desk, ["restore", "--source=HEAD", "--worktree", "notes/shared.md"]) }
  kinds["both staged and not"] = [both, "git diff --cached | grep -q half-written && exit 1\nexit 0"]
  kinds["staged, then put back"] = [undone, "git diff --cached --quiet || exit 1\nexit 0"]
  for (const [kind, [edit, body]] of Object.entries(kinds)) {
    for (const make of [mkShared, mkDiverged]) {
      for (const tool of make === mkDiverged && kind.includes("staged") ? ["none", "refuses"] : ["none"]) {
        const label = `${kind}, ${make.name}, tool ${tool}`
        const { origin, desk } = await make()
        await commit(desk, "tasks/whole.md", "whole\n", "whole")
        if (tool !== "none") toolIn(desk, "exit 1")
        edit(desk)
        const state = () => [git(desk, ["status", "--porcelain"]), git(desk, ["diff", "--cached"]), git(desk, ["diff"])]
        const before = state()
        await hookOn(desk, `if [ -x .tools/check ]; then .tools/check || exit 1; fi\n${body}`)
        await work(desk)
        assert.equal(subjectsOnOrigin(origin).includes("whole"), tool === "none", label)
        if (tool === "none") assert.deepEqual(state(), before, label)
        else assert.equal(status(desk).reason, "hook_refused", label)
      }
    }
  }
})

// It could as well be a tool the hook needs, and Desk can't tell which, so the saves stay and the person is told what decided it.
test("a new file no commit holds that upsets the hook keeps the saves here, and Desk says such a file decided it", async () => {
  for (const [label, stage] of [["untracked", () => {}], ["staged", (desk) => git(desk, ["add", "new.md"])]]) {
    const { origin, desk } = await mkShared()
    await commit(desk, "tasks/whole.md", "whole\n", "whole")
    writeFileSync(path.join(desk, "new.md"), "half-written\n")
    stage(desk)
    await hookOn(desk, "[ ! -e new.md ]")
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused", label)
    assert.equal(subjectsOnOrigin(origin).includes("whole"), false, label)
    assert.match(await show(desk), /no commit holds, untracked or only staged/u, label)
    git(desk, ["rm", "-q", "--cached", "--ignore-unmatch", "new.md"])
    rmSync(path.join(desk, "new.md"))
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("whole"), label)
  }
})

test("a save stays here when Desk can't rebuild the checkout the hook refused it in, or can't reach the remote to ask", async () => {
  for (const [label, stop, reason] of [
    ["unlisted files", () => (args) => args.includes("ls-files") && args.includes("--directory"), "hook_refused"],
    ["remote gone", () => { let pushes = 0; return (args) => args.includes("push") && ++pushes > 1 }, "unreachable"],
  ]) {
    const { origin, desk } = await mkDiverged()
    const stops = stop()
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, "grep -q half-written notes/shared.md && exit 1\nexit 0")
    const spawnGit = (cmd, args, opts) => stops(args)
      ? { status: 128, stdout: "", stderr: "fatal: unable to access 'x': Could not resolve host: x\n" }
      : spawnSync(cmd, args, opts)
    await work(desk, { spawnGit })
    assert.equal(status(desk).reason, reason, label)
    assert.equal(subjectsOnOrigin(origin).includes("desk: local change"), false, label)
    await work(desk, { retryRefused: true })
    assert.ok(subjectsOnOrigin(origin).includes("desk: local change"), label)
  }
})

test("wherever the hook is kept, it decides about the saves as they would land, not about a checkout that is behind", async () => {
  const places = {
    "the repository's own folder": (desk) => path.join(desk, ".git", "hooks"),
    "an ignored folder": (desk) => { git(desk, ["config", "core.hooksPath", ".husky/_"]); return path.join(desk, ".husky", "_") },
    "a folder elsewhere": (desk) => { git(desk, ["config", "core.hooksPath", `${desk}-hooks`]); return `${desk}-hooks` },
    "a tracked folder": (desk) => { git(desk, ["config", "core.hooksPath", ".githooks"]); return path.join(desk, ".githooks") },
    ...(gitRunsConfiguredHooks() ? { "Git's own settings": null } : {}),
  }
  for (const [place, folder] of Object.entries(places)) {
    for (const [body, lands] of [["[ -f notes/remote.md ] || exit 1\nexit 0", true], ["exit 1", false]]) {
      const { origin, desk, elsewhere } = await mkShared()
      const script = `#!/bin/sh\n${body}\n`
      if (folder === null) {
        writeFileSync(`${desk}-hook.sh`, script, { mode: 0o755 })
        git(desk, ["config", "hook.mine.event", "pre-push"])
        git(desk, ["config", "hook.mine.command", `sh '${`${desk}-hook.sh`.replaceAll("\\", "/")}'`])
      } else {
        const dir = folder(desk)
        mkdirSync(dir, { recursive: true })
        if (place === "an ignored folder") writeFileSync(path.join(dir, ".gitignore"), "*\n")
        writeFileSync(path.join(dir, "pre-push"), script, { mode: 0o755 })
        if (place === "a tracked folder") { git(desk, ["add", ".githooks"]); git(desk, ["commit", "-q", "--no-verify", "-m", "hook"]) }
      }
      await upstreamMoves(elsewhere, "notes/remote.md")
      await commit(desk, "tasks/mine.md", "mine\n", "mine")
      await work(desk)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), lands, `${place}: ${body}`)
      if (!lands) assert.equal(status(desk).reason, "hook_refused", place)
    }
  }
})

test("a hooks folder that is missing or isn't a folder holds nothing back", async () => {
  for (const make of [() => {}, (place) => writeFileSync(place, "not a folder\n")]) {
    const { origin, desk } = await mkShared()
    git(desk, ["config", "core.hooksPath", `${desk}-hooks`])
    make(`${desk}-hooks`)
    await commit(desk, "tasks/mine.md", "mine\n", "mine")
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"))
  }
})

test("a refusal is not remembered when Desk could not show the hook the saves as they would land", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "notes/remote.md")
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  await hookOn(desk, "[ -f notes/remote.md ] || exit 1\nexit 0")
  const spawnGit = (cmd, args, opts) => args.includes("config") && args.includes("core.fsmonitor")
    ? { status: 128, stdout: "", stderr: "fatal: No space left on device\n" }
    : spawnSync(cmd, args, opts)
  await work(desk, { spawnGit })
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a repair made while the hook runs is tried, and a file the hook writes each time is not a repair", async () => {
  for (const [label, repair, refuses] of [
    ["the edit", "git checkout -q -- notes/shared.md", "grep -q half-written notes/shared.md || exit 0"],
    ["the hook", "printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/next && chmod +x .git/hooks/next && mv .git/hooks/next .git/hooks/pre-push", ":"],
  ]) {
    const { origin, desk } = await mkShared()
    await commit(desk, "tasks/mine.md", "mine\n", "mine")
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await hookOn(desk, `${refuses}\n${repair}\nexit 1`)
    await work(desk)
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
  }
  const { desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const hook = await hookOn(desk, "echo looked >> hook.log\nexit 1")
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)
  writeFileSync(path.join(desk, "notes", "shared.md"), "another edit\n")
  await work(desk)
  assert.ok(hook.runs() > runs)
})

test("a refusal is recorded whatever state the unsaved edits are in", async () => {
  for (const [label, edit] of [
    ["folder is now a file", (desk) => { removeTreeSync(path.join(desk, "tasks", "sub")); writeFileSync(path.join(desk, "tasks", "sub"), "file\n") }],
    ["file is now a folder", (desk) => { rmSync(path.join(desk, "notes", "shared.md")); mkdirSync(path.join(desk, "notes", "shared.md")); writeFileSync(path.join(desk, "notes", "shared.md", "in.md"), "in\n") }],
    ["renamed", (desk) => git(desk, ["mv", "notes/shared.md", "notes/moved.md"])],
  ]) {
    for (const make of [mkShared, mkDiverged]) {
      const { desk } = await make()
      await commit(desk, "tasks/sub/a.md", "a\n", "a")
      edit(desk)
      const hook = await hookOn(desk, "exit 1")
      await work(desk)
      assert.equal(status(desk).reason, "hook_refused", label)
      const runs = hook.runs()
      await work(desk)
      assert.equal(hook.runs(), runs, label)
      assert.match(JSON.stringify(deskPushReceipt({ root: desk, schedulePush: () => "pending", note: "Pushing." })), /--show-refusal/u, label)
    }
  }
})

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

test("a push that is lost to a race is not called the hook's refusal", async () => {
  const { origin, desk, elsewhere } = await mkDiverged()
  await commit(elsewhere, "notes/race.md", "race\n", "elsewhere: race")
  await hookOn(desk, "exit 0")
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("push") && !raced) {
      raced = true
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(result.hook_refusal, undefined)
  assert.ok(subjectsOnOrigin(origin).includes("desk: local change"))
})

test("every exit a hook chooses is a refusal", async () => {
  for (const code of [1, 127, 128, 130, 131, 141, 143, 255]) {
    for (const make of [mkShared, mkDiverged]) {
      const { origin, desk } = await make()
      await commit(desk, "tasks/exits.md", "mine\n", "exits")
      const hook = await hookOn(desk, `exit ${code}`)
      await work(desk)
      assert.equal(status(desk).reason, "hook_refused", `exit ${code}`)
      const runs = hook.runs()
      await work(desk)
      assert.equal(hook.runs(), runs, `exit ${code} is not asked again`)
      assert.equal(subjectsOnOrigin(origin).includes("exits"), false, `exit ${code}`)
    }
  }
})

test("a hook that is ended by a signal, or that Git gave no record of, has refused nothing", async () => {
  // Git records an ended hook as 128 plus the signal and, except for an interrupt, says so itself.
  for (const [label, code, said] of [["terminated", 143, "error: .git/hooks/pre-push died of signal 15\n"], ["no record", null, ""]]) {
    const { desk } = await mkDiverged()
    const spawnGit = (cmd, args, opts) => {
      if (!args.includes("push")) return spawnSync(cmd, args, opts)
      const row = (event) => JSON.stringify({ sid: "one", child_id: 0, ...event })
      if (code !== null) writeFileSync(opts.env.GIT_TRACE2_EVENT, `${row({ event: "child_start", child_class: "hook", hook_name: "pre-push" })}\n${row({ event: "child_exit", code })}\n`)
      return { status: 1, stdout: "", stderr: `${SECRET}\n${said}error: failed to push some refs\n` }
    }
    const result = deliver({ root: desk, spawnGit })
    assert.equal(result.reason, "push_rejected", label)
    if (code !== null) assert.equal(JSON.stringify(result).includes(SECRET), false, label)
    assert.equal(result.hook_refusal, undefined, label)
  }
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

const GUARDED = {
  "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- more\n",
  "desks/alice/track-a/t1/page.html": "<html></html>\n",
}
// Refuses the page by name in the guard's own format, and leaves everything else to `rest`.
const namingHook = (rest) => `while read -r _ sha _ base; do
  if git diff --name-only "$base" "$sha" | grep -q 'page.html$'; then
    echo 'publication-guard: admission: refused' >&2
    echo '::error file=desks/alice/track-a/t1/page.html::no pages here' >&2
    exit 1
  fi
done
${rest}`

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

test("a refusal is remembered when the next step of the same run fails", async () => {
  const { origin, desk } = await mkDiverged()
  const hook = await hookOn(desk, "exit 1")
  let refused = false
  const spawnGit = (cmd, args, opts) => {
    if (refused && args.includes("fetch")) return { status: 128, stdout: "", stderr: "fatal: unable to access 'x': Could not resolve host: x\n" }
    if (args.includes("push")) refused = true
    return spawnSync(cmd, args, opts)
  }
  await work(desk, { spawnGit })
  assert.equal(status(desk).reason, "unreachable")
  const runs = hook.runs()
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(hook.runs(), runs)
  assert.equal(subjectsOnOrigin(origin).includes("desk: local change"), false)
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

test("a sync somebody runs by hand tries a refused push again, and a background one does not", async () => {
  const { desk } = await mkDiverged()
  const hook = await hookOn(desk, `test -f '${path.join(desk, "allowed")}' || exit 1`)
  await work(desk)
  const runs = hook.runs()
  const said = []
  const io = { stdout: { write: (text) => said.push(text) }, stderr: { write: (text) => said.push(text) } }
  const runWorker = (options) => runPushWorker({ ...options, clock: instantClock, fileProblem: () => {} })
  await runSyncPushCli({ argv: ["--root", desk, "--debounce-ms", "0"], env: process.env, runWorker, io })
  assert.equal(hook.runs(), runs)
  assert.match(said.join(""), /pre-push hook refused it/u)
  assert.match(said.join(""), /--show-refusal/u)

  writeFileSync(path.join(desk, "allowed"), "")
  await runSyncPushCli({ argv: ["--root", desk], env: process.env, runWorker, io })
  assert.ok(hook.runs() > runs)
  assert.equal(status(desk).blocked, false)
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

test("a refusal outlives an attempt that never reached the remote", async () => {
  const { origin, desk } = await mkDiverged()
  const hook = await hookOn(desk, "exit 1")
  await work(desk)
  const { hook_refusal: kept } = status(desk)
  const runs = hook.runs()
  git(desk, ["remote", "set-url", "origin", `${origin}-gone`])
  await work(desk)
  assert.notEqual(status(desk).reason, "hook_refused")
  git(desk, ["remote", "set-url", "origin", origin])
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  assert.deepEqual(status(desk).hook_refusal, kept)
  assert.equal(hook.runs(), runs)
})

test("a hooks folder Git cannot name or Desk cannot read never hides a refusal", async () => {
  const { desk } = await mkDiverged()
  await hookOn(desk, "exit 1")
  const spawnGit = (cmd, args, opts) => args.includes("--git-path") && args.includes("hooks") ? { status: 128, stdout: "", stderr: "fatal: boom\n" } : spawnSync(cmd, args, opts)
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.reason, "hook_refused")
  assert.equal(result.hook_refusal, undefined)
})

test("ages under two minutes read as words", () => {
  assert.match(overdueWords({ saved_at: "2026-01-01T00:00:00Z", age_minutes: 0 }), /less than a minute/u)
  assert.match(overdueWords({ saved_at: "2026-01-01T00:00:00Z", age_minutes: 1 }), /1 minute\b/u)
})

test("any of several hooks can refuse, and none of them speaks for the remote", { skip: gitRunsConfiguredHooks() ? false : "this Git runs no hooks from its settings" }, async () => {
  const script = (desk, name, body) => {
    writeFileSync(`${desk}-${name}.sh`, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    git(desk, ["config", `hook.${name}.event`, "pre-push"])
    git(desk, ["config", `hook.${name}.command`, `sh '${`${desk}-${name}.sh`.replaceAll("\\", "/")}'`])
  }
  const TOOL = "[ -x .tools/check ] || exit 0\nexec .tools/check"
  for (const make of [mkShared, mkDiverged]) {
    for (const [label, second] of [
      ["settings and folder", (desk) => hookOn(desk, REFUSE)],
      ["two in the settings", (desk) => script(desk, "b", REFUSE)],
      ["an untracked tool", (desk) => { toolIn(desk, "exit 1"); return hookOn(desk, TOOL) }],
    ]) {
      const { origin, desk } = await make()
      await commit(desk, "tasks/whole.md", "whole\n", "whole")
      script(desk, "a", "exit 0")
      await second(desk)
      await work(desk)
      assert.equal(status(desk).reason, "hook_refused", `${label}, ${make.name}`)
      assert.equal(JSON.stringify(status(desk)).includes(SECRET), false, label)
      assert.equal(subjectsOnOrigin(origin).includes("whole"), false, label)
      const again = counting()
      await work(desk, { spawnGit: again.spawnGit })
      assert.deepEqual(again.seen, { picks: 0, pushes: 0 }, label)
    }
    const { origin, desk } = await make()
    await commit(desk, "tasks/whole.md", "whole\n", "whole")
    script(desk, "a", "exit 0")
    await hookOn(desk, "exit 0")
    writeFileSync(path.join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'closed for maintenance' >&2\nexit 1\n", { mode: 0o755 })
    await work(desk)
    assert.equal(status(desk).reason, "push_rejected", make.name)
    assert.equal(status(desk).hook_refusal, undefined)
    rmSync(path.join(origin, "hooks", "pre-receive"))
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("whole"), make.name)
  }
})

test("a refusal for a second push address is not the hook refusing the saves, which the first may have", async () => {
  const { origin, desk } = await mkShared()
  const second = path.join(await mkTempRoot("desk-second-"), "second.git")
  git(desk, ["init", "-q", "--bare", second])
  git(desk, ["remote", "set-url", "--add", "--push", "origin", origin])
  git(desk, ["remote", "set-url", "--add", "--push", "origin", second])
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  await hookOn(desk, 'case "$2" in *second.git) exit 1;; esac\nexit 0')
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
  assert.equal(status(desk).hook_refusal, undefined)
})

test("an untracked tool decides about the saves whatever else the hook asks for, and in whatever order", async () => {
  const TOOL = "if [ -x .tools/check ]; then .tools/check || exit 1; fi"
  for (const body of [`${TOOL}\n${BEHIND}\nexit 0`, `${BEHIND}\n${TOOL}\nexit 0`]) {
    for (const accepts of [true, false]) {
      const { origin, desk, elsewhere } = await mkShared()
      await upstreamMoves(elsewhere, "notes/remote.md")
      await commit(desk, "tasks/mine.md", "mine\n", "mine")
      toolIn(desk, accepts ? "exit 0" : "exit 1")
      await hookOn(desk, body)
      await work(desk)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), accepts, body)
      if (!accepts) assert.equal(status(desk).reason, "hook_refused", body)
    }
  }
})

test("a remote that refuses what an untracked tool accepts is named, and tried again", async () => {
  for (const accepts of [true, false]) {
    const { origin, desk, elsewhere } = await mkShared()
    await upstreamMoves(elsewhere, "notes/remote.md")
    await commit(desk, "tasks/mine.md", "mine\n", "mine")
    toolIn(desk, accepts ? "exit 0" : "exit 1")
    const hook = await hookOn(desk, "exec .tools/check")
    const closed = path.join(origin, "hooks", "pre-receive")
    writeFileSync(closed, `#!/bin/sh
while read -r old new ref; do
  if [ -n "$(git rev-list --merges "$old..$new")" ]; then echo 'This branch must not contain merge commits.' >&2; exit 1; fi
done
echo 'closed for maintenance' >&2
exit 1
`, { mode: 0o755 })
    await work(desk)
    assert.equal(status(desk).reason, accepts ? "push_rejected" : "hook_refused")
    if (accepts) assert.equal(status(desk).hook_refusal, undefined)
    const runs = hook.runs()
    rmSync(closed)
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), accepts)
    if (!accepts) assert.equal(hook.runs(), runs)
  }
})

test("a hook finds every kind of untracked file where the checkout has it, and Desk removes none of them", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await upstreamMoves(elsewhere, "mixed/remote.md")
  await upstreamMoves(elsewhere, "clash.md")
  if (process.platform !== "win32") {
    symlinkSync("notes", path.join(elsewhere, "linked"))
    git(elsewhere, ["add", "linked"])
    git(elsewhere, ["commit", "-q", "-m", "a link"])
    git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
  }
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const put = (name, text) => { mkdirSync(path.dirname(path.join(desk, name)), { recursive: true }); writeFileSync(path.join(desk, name), text) }
  writeFileSync(path.join(desk, ".git", "info", "exclude"), "node_modules/\nclash.md\n")
  put("node_modules/one/two/deep.js", "deep\n")
  put("mixed/mine.txt", "beside\n")
  put("mixed/sub/inner.txt", "inner\n")
  put("tasks/loose.txt", "loose\n")
  put("clash.md", "my own\n")
  put(".own/.gitignore", "*\n")
  const files = ["node_modules/one/two/deep.js", "mixed/mine.txt", "mixed/sub/inner.txt", "tasks/loose.txt", ".own/.gitignore"]
  if (process.platform !== "win32") {
    put("linked/below.txt", "below\n")
    files.push("linked/below.txt")
    writeFileSync(`${desk}-outside.txt`, "outside\n")
    symlinkSync(path.join("..", `${path.basename(desk)}-outside.txt`), path.join(desk, "shortcut.txt"))
    symlinkSync(path.join("node_modules", "one"), path.join(desk, "shortcut"))
    symlinkSync("gone", path.join(desk, "dangling"))
  }
  const before = files.map((name) => readFileSync(path.join(desk, name), "utf8"))
  const seen = path.join(await mkTempRoot("desk-hook-saw-"), "saw")
  await hookOn(desk, `[ -f mixed/remote.md ] || exit 1
{ cat node_modules/one/two/deep.js mixed/mine.txt mixed/sub/inner.txt tasks/loose.txt clash.md
${process.platform === "win32" ? "" : "cat shortcut.txt shortcut/two/deep.js; [ -e notes/below.txt ] && echo escaped"}
git status --porcelain | grep -e node_modules -e .own
} > '${seen.replaceAll("\\", "/")}'
exit 0`)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
  assert.equal(readFileSync(seen, "utf8"), `deep\nbeside\ninner\nloose\nelsewhere\n${process.platform === "win32" ? "" : "outside\ndeep\n"}`)
  assert.deepEqual(files.map((name) => readFileSync(path.join(desk, name), "utf8")), before)
})

test("a copy an ended worker left behind is removed without the files it linked to", async () => {
  const { desk } = await mkDiverged()
  const kept = path.join(await mkTempRoot("desk-kept-"), "tools")
  mkdirSync(kept)
  writeFileSync(path.join(kept, "check"), "kept\n")
  const ended = spawnSync(process.execPath, ["-e", ""]).pid
  const { tree } = deliveryPaths({ root: desk, env: process.env, pid: ended })
  mkdirSync(path.join(tree, "sub"), { recursive: true })
  symlinkSync(kept, path.join(tree, "sub", "tools"), "junction")
  await work(desk)
  assert.equal(existsSync(tree), false)
  assert.equal(readFileSync(path.join(kept, "check"), "utf8"), "kept\n")
})

test("putting back a file the hook changes each time is a repair, and a newly named log each time is not", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "tasks/mine.md", "mine\n", "mine")
  const allowed = path.join(await mkTempRoot("desk-allowed-"), "allowed")
  const hook = await hookOn(desk, `echo looked >> notes/shared.md\n[ -f '${allowed}' ] || exit 1`)
  await work(desk)
  await work(desk)
  const settled = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), settled)
  writeFileSync(allowed, "")
  git(desk, ["checkout", "-q", "--", "notes/shared.md"])
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))

  const logs = await mkShared()
  await commit(logs.desk, "tasks/mine.md", "mine\n", "mine")
  const logging = await hookOn(logs.desk, "echo looked > log-$$.txt\nexit 1")
  await work(logs.desk)
  await work(logs.desk)
  const runs = logging.runs()
  await work(logs.desk)
  assert.equal(logging.runs(), runs)
})

const BEHIND = "[ -f notes/remote.md ] || exit 1"
const bad = (desk) => commit(desk, "tasks/mine.md", "BAD\n", "mine")
const good = (desk) => commit(desk, "tasks/mine.md", "mine\n", "mine")
const REFUSE_BAD = "! grep -q BAD tasks/mine.md"
const put = (desk, name, text, mode = 0o755) => {
  mkdirSync(path.dirname(path.join(desk, name)), { recursive: true })
  writeFileSync(path.join(desk, name), text, { mode })
}

test("a hook that depends on the branch, the upstream or the Git folder still holds the save it refused", async () => {
  const TOOL = `#!/bin/sh\n${REFUSE_BAD}\n`
  const tool = (name) => `[ -x ${name} ] || exit 0\nexec ${name}`
  for (const [label, body, prepare] of [
    ["a staged tool", tool(".tools/check"), (desk) => { put(desk, ".tools/check", TOOL); git(desk, ["add", ".tools/check"]) }],
    ["a tool Git was told of", tool(".tools/check"), (desk) => { put(desk, ".tools/check", TOOL); git(desk, ["add", "-N", ".tools/check"]) }],
    ["a tool in the Git folder", tool(".git/tools/check"), (desk) => put(desk, ".git/tools/check", TOOL)],
    ["the branch", `[ "$(git symbolic-ref --short -q HEAD)" = main ] || exit 0\n${REFUSE_BAD}`],
    ["the upstream", `[ -n "$(git diff --name-only '@{u}...HEAD')" ] || exit 0\n${REFUSE_BAD}`],
    ["settings for one branch", REFUSE_BAD, (desk) => {
      renameSync(path.join(desk, ".git", "hooks"), path.join(desk, ".git", "own-hooks"))
      writeFileSync(path.join(desk, ".git", "for-main"), "[core]\n\thooksPath = .git/own-hooks\n")
      git(desk, ["config", "includeIf.onbranch:main.path", "for-main"])
    }],
    ["a submodule", tool("sub/check"), async (desk) => {
      const from = await mkTempRoot("desk-submodule-")
      git(from, ["init", "-q", "-b", "main"])
      git(from, ["config", "user.email", "test@example.com"])
      git(from, ["config", "user.name", "Test"])
      await commit(from, "check", TOOL, "tool")
      chmodSync(path.join(from, "check"), 0o755)
      git(from, ["commit", "-q", "--allow-empty", "-am", "it runs"])
      git(desk, ["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", from, "sub"])
      git(desk, ["commit", "-q", "-m", "a submodule"])
      chmodSync(path.join(desk, "sub", "check"), 0o755)
    }],
  ]) {
    for (const behind of [true, false]) {
      const { origin, desk, elsewhere } = await mkShared()
      if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
      await hookOn(desk, body)
      await prepare?.(desk)
      await bad(desk)
      await work(desk)
      const which = `${label}, ${behind ? "behind" : "not behind"}`
      assert.equal(status(desk).reason, "hook_refused", which)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), false, which)
      const again = counting()
      await work(desk, { spawnGit: again.spawnGit })
      assert.equal(again.seen.pushes, 0, which)
    }
  }
})

test("a desk whose settings name its own folder is copied, never written to", async () => {
  for (const where of ["--local", "--worktree"]) {
    const { origin, desk, elsewhere } = await mkShared()
    await upstreamMoves(elsewhere, "notes/remote.md")
    await hookOn(desk, BEHIND)
    git(desk, ["config", "extensions.worktreeConfig", "true"])
    git(desk, ["config", where, "core.worktree", desk])
    await good(desk)
    writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), where)
    assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "half-written\n", where)
  }
})

test("a file Desk can't read or name twice neither holds good saves nor hides a tool", { skip: process.platform === "win32" }, async () => {
  for (const [label, prepare] of [
    ["an unreadable folder", (desk) => { put(desk, "locked/in.txt", "in\n"); chmodSync(path.join(desk, "locked"), 0o000) }],
    ["a looping link", (desk) => symlinkSync("loop", path.join(desk, "loop"))],
    ["a pipe", (desk) => spawnSync("mkfifo", [path.join(desk, "pipe")])],
  ]) {
    const { origin, desk, elsewhere } = await mkShared()
    await upstreamMoves(elsewhere, "notes/remote.md")
    await hookOn(desk, BEHIND)
    await good(desk)
    prepare(desk)
    try { await work(desk) } finally { if (existsSync(path.join(desk, "locked"))) chmodSync(path.join(desk, "locked"), 0o755) }
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
  }
  const { origin, desk } = await mkShared()
  await bad(desk)
  put(desk, "locked/check", `#!/bin/sh\n${REFUSE_BAD}\n`)
  chmodSync(path.join(desk, "locked"), 0o311)
  await hookOn(desk, "[ -x locked/check ] || exit 0\nexec sh -c '! grep -q BAD tasks/mine.md'")
  try { await work(desk) } finally { chmodSync(path.join(desk, "locked"), 0o755) }
  assert.equal(status(desk).reason, "hook_refused")
  assert.equal(subjectsOnOrigin(origin).includes("mine"), false)
})

test("a tool that looks for the repository around itself finds the saves as they would land", async () => {
  const tool = `const path = require("node:path"), fs = require("node:fs"), top = path.join(__dirname, "../..")
const read = (name) => { try { return fs.readFileSync(path.join(top, name), "utf8") } catch { return "" } }
process.exit(read("notes/shared.md").includes("half-written") || read("tasks/mine.md").includes("BAD") || !read(process.argv[2]) ? 1 : 0)\n`
  for (const [behind, save, lands] of [[true, good, true], [false, good, true], [true, bad, false]]) {
    const { origin, desk, elsewhere } = await mkShared()
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    else writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
    put(desk, "node_modules/chk/index.js", tool)
    writeFileSync(path.join(desk, ".git", "info", "exclude"), "node_modules/\n")
    await hookOn(desk, `[ -f node_modules/chk/index.js ] || exit 0\nexec node node_modules/chk ${behind ? "notes/remote.md" : "notes/shared.md"}`)
    await save(desk)
    await work(desk)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), lands)
  }
})

test("what a hook prints does not decide whether it is asked about the saves as they would land", async () => {
  for (const words of ["Connection timed out", "CONFLICT: diverged", "[rejected] x"]) {
    for (const [behind, save, lands] of [[true, good, true], [false, good, true], [false, bad, false]]) {
      const { origin, desk, elsewhere } = await mkShared()
      if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
      else writeFileSync(path.join(desk, "notes", "shared.md"), "half-written\n")
      await hookOn(desk, `echo '${words}' >&2\n${behind ? BEHIND : "! grep -q half-written notes/shared.md || exit 1"}\n${REFUSE_BAD}`)
      await save(desk)
      await work(desk)
      assert.equal(subjectsOnOrigin(origin).includes("mine"), lands, words)
      if (!lands) assert.equal(status(desk).reason, "hook_refused", words)
    }
  }
})

test("asking the hook again leaves the person's stash, branches and staged edits alone", async () => {
  for (const behind of [true, false]) {
    const { desk, elsewhere } = await mkShared()
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    await good(desk)
    writeFileSync(path.join(desk, "notes", "shared.md"), "older\n")
    git(desk, ["stash", "-q"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "being written\n")
    const seen = () => [["stash", "list"], ["status", "--porcelain"], ["for-each-ref", "refs/heads"]].map((args) => git(desk, args))
    const before = seen()
    await hookOn(desk, "git stash -q --keep-index\ngit stash pop -q\ngit branch -f made-by-the-hook\ngit branch -D made-by-the-hook\nexit 1")
    await work(desk)
    assert.equal(status(desk).reason, "hook_refused")
    assert.deepEqual(seen(), before)
    assert.equal(readFileSync(path.join(desk, "notes", "shared.md"), "utf8"), "being written\n")
  }
})

test("a hook that can't start has refused, and is tried again once it is repaired", { skip: process.platform === "win32" }, async () => {
  const { origin, desk } = await mkShared()
  await good(desk)
  const hook = path.join(desk, ".git", "hooks", "pre-push")
  writeFileSync(hook, "#!/no/such/interp\n", { mode: 0o755 })
  await work(desk)
  assert.equal(status(desk).reason, "hook_refused")
  const again = counting()
  await work(desk, { spawnGit: again.spawnGit })
  assert.equal(again.seen.pushes, 0)
  writeFileSync(hook, "#!/bin/sh\nexit 0\n")
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})

test("a repair to an untracked file the hook also writes is tried", async () => {
  const { origin, desk } = await mkShared()
  await good(desk)
  writeFileSync(path.join(desk, "report.txt"), "BROKEN\n")
  const hook = await hookOn(desk, "echo looked >> report.txt\n! grep -q BROKEN report.txt")
  await work(desk)
  await work(desk)
  const runs = hook.runs()
  await work(desk)
  assert.equal(hook.runs(), runs)
  writeFileSync(path.join(desk, "report.txt"), "fine\n")
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
})
