// Which pushes count as the pre-push hook's refusal (#4217).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, mkDiverged, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { SECRET, hookOn, gitRunsConfiguredHooks, toolIn, REFUSE, counting, work, status, good, upstreamMoves } from "./_hook_refused.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"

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
  // Git's own exits and a signal's are the ones a hook's could be taken for; each is asked in the checkout, and two of them in the copy too.
  for (const code of [1, 127, 128, 130, 131, 141, 143, 255]) {
    for (const make of [1, 130].includes(code) ? [mkShared, mkDiverged] : [mkShared]) {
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

test("a hook that refuses once and then accepts doesn't hold the saves for the next worker", async () => {
  for (const behind of [true, false]) {
    const { origin, desk, elsewhere } = await mkShared()
    if (behind) await upstreamMoves(elsewhere, "notes/remote.md")
    await good(desk)
    const once = path.join(await mkTempRoot("desk-once-"), "ran")
    await hookOn(desk, `[ -f '${once}' ] && exit 0\ntouch '${once}'\nexit 1`)
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), behind ? "behind" : "not behind")
  }
})
