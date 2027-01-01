import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { writeFile } from "node:fs/promises"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { bare, commit, git, mkShared } from "./_sync_delivery.js"

const exec = promisify(execFile)
const tool = new URL("../../../../../plugins/desk/mcp/src/tools/task.js", import.meta.url)
const worker = new URL("../../../../../plugins/desk/mcp/src/runtime/sync-worker.js", import.meta.url)
const card = "track/race/task.md"
const stepRow = (id, state) => `| ${id} | — | — | ${state} | — |`
const stepTable = "| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n"

function actor(root, gate, seat, scenario) {
  return exec(process.execPath, ["--input-type=module", "--eval", `
    import { task_update } from ${JSON.stringify(tool.href)}
    import { runPushWorker, runSyncPushCli } from ${JSON.stringify(worker.href)}
    import { spawnSync } from "node:child_process"
    import { existsSync, writeFileSync } from "node:fs"
    import { join } from "node:path"
    import { setTimeout as sleep } from "node:timers/promises"
    const [root, gate, seat, scenario] = process.argv.slice(1)
    let reply
    if (seat !== "retry") {
      writeFileSync(join(gate, seat + "-ready"), "")
      const deadline = Date.now() + 30_000
      while (!existsSync(join(gate, (seat === "first" ? "second" : "first") + "-ready"))) {
        if (Date.now() > deadline) throw new Error("The other task_update process did not start")
        await sleep(20)
      }
      reply = await task_update({ deskRoot: root, schedulePush() {}, input: {
        track: "track", slug: "race", step: { id: seat, expect: "pending", state: "in progress" },
        body_append: seat + " machine's update.",
      } })
    }
    if (scenario === "conflict" && seat !== "retry") {
      writeFileSync(join(root, "notes.txt"), seat + "\\n")
      const saved = spawnSync("git", ["-C", root, "commit", "-qam", seat], { encoding: "utf8" })
      if (saved.status !== 0) throw new Error(saved.stderr)
    }
    const pushes = []
    let interrupted = 0
    let readConflictStages = false
    const spawnGit = (cmd, args, opts) => {
      const readStages = args.includes("ls-files") && args.includes("-u") && args.at(-1)?.endsWith(${JSON.stringify(card)})
      if (seat === "second" && cmd === "git" && (
        (scenario === "unreadable stages" && readStages) ||
        (scenario === "unreadable blob" && readConflictStages && args.includes("cat-file") && args.includes("blob")) ||
        (scenario === "interrupted merge" && args.includes("merge-file"))
      )) {
        // A genuine spawn timeout, injected only while reading a real cherry-pick conflict.
        const partial = scenario === "interrupted merge"
          ? { stdout: "\\n## Steps\\n\\n" + ${JSON.stringify(stepTable)} }
          : {}
        const answer = spawnSync(process.execPath, ["--eval", "setTimeout(() => {}, 10000)"], { ...opts, timeout: 20 })
        if (answer.error?.code !== "ETIMEDOUT") throw new Error("Expected the Git subprocess timeout fixture to time out")
        interrupted++
        return { ...answer, ...partial }
      }
      const answer = spawnSync(cmd, args, opts)
      readConflictStages ||= readStages && answer.status === 0
      if (cmd === "git" && args.includes("push") && args.at(-1).endsWith(":refs/heads/main"))
        pushes.push({ status: answer.status, stderr: answer.stderr })
      return answer
    }
    let result, output = ""
    const io = { write: text => { output += text } }
    const exit = await runSyncPushCli({
      argv: ["--root", root, "--debounce-ms", "0"], io: { stdout: io, stderr: io }, spawnGit,
      runWorker: async options => {
        result = await runPushWorker({ ...options, spawnGit, clock: { sleep: async () => {} }, retryDelaysMs: [], fileProblem() {} })
        return result
      },
    })
    if (!result) throw new Error(output)
    console.log(JSON.stringify({ reply, result, pushes, interrupted, exit, output }))
  `, root, gate, seat, scenario], { timeout: 90_000, windowsHide: true }).then(
    ({ stdout }) => JSON.parse(stdout),
    error => { throw new Error(`${seat} worker failed:\n${error.stderr || error.message}`) },
  )
}

for (const scenario of ["standard", "conflict", "unreadable stages", "unreadable blob", "interrupted merge"]) test(`two clones publish simultaneous task updates: ${scenario} (#4657)`, { timeout: 180_000 }, async () => {
  const { desk, elsewhere, origin } = await mkShared()
  await commit(desk, card, `---\ntitle: Shared work\nstatus: processing\n---\n\nKeep the original context.\n\n## Steps\n\n${stepTable}${stepRow("first", "pending")}\n${stepRow("second", "pending")}\n`, "seed steps")
  await commit(desk, "notes.txt", "common\n", "seed notes")
  git(desk, ["push", "-q"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  const gate = await mkTempRoot("desk-4657-push-gate-")
  // Both Git clients must have seen the old tip. Publish from the first clone, observe the remote,
  // then let the second client hit Git's real old-value rejection rather than fabricating a push result.
  for (const [root, seat] of [[desk, "first"], [elsewhere, "second"]]) {
    const hook = path.join(root, ".git", "hooks", "pre-push")
    await writeFile(hook, `#!/bin/sh
cd '${gate.replaceAll("\\", "/").replaceAll("'", "'\\''")}' || exit 1
test ! -f ${seat}-advertised || exit 0
touch ${seat}-advertised
for n in $(seq 1 400); do
  test ! -f ${seat === "first" ? "second-advertised" : "release-second"} || exit 0
  sleep .1
done
echo "push barrier timed out" >&2
exit 1
`, { mode: 0o755 })
  }
  const first = actor(desk, gate, "first", scenario)
  const second = actor(elsewhere, gate, "second", scenario)
  // Handle failures before either result is awaited; the original promises still expose their full stacks.
  const finished = Promise.allSettled([first, second])
  const show = () => bare(origin, ["show", `main:${card}`])
  try {
    const { reply, result, pushes, exit } = await first
    assert.equal(reply.step?.state, "in progress")
    assert.deepEqual(result, { result: "ok" })
    assert.equal(exit, 0)
    assert.equal(pushes[0]?.status, 0)
    assert.ok(show().includes(stepRow("first", "in progress")))
    assert.ok(show().includes(stepRow("second", "pending")))
  } finally {
    await writeFile(path.join(gate, "release-second"), "")
    await finished
  }
  const { reply, result, pushes, interrupted, exit, output } = await second
  assert.equal(reply.step?.state, "in progress")
  assert.notEqual(pushes[0]?.status, 0)
  assert.match(pushes[0]?.stderr ?? "", /cannot lock ref .* is at .* but expected /u)
  if (scenario === "conflict") {
    assert.equal(result.result, "blocked")
    assert.equal(result.reason, "conflict")
    assert.match(output, /notes\.txt/u)
    assert.equal(bare(origin, ["show", "main:notes.txt"]).trim(), "first")
    assert.equal(git(elsewhere, ["show", "HEAD:notes.txt"]).trim(), "second")
  } else {
    if (scenario !== "standard") {
      assert.ok(interrupted > 0)
      assert.deepEqual(result, { result: "blocked", reason: "replay_failed", unpushed: 1 })
      const command = { "unreadable stages": "ls-files -u", "unreadable blob": "cat-file blob", "interrupted merge": "merge-file --union" }[scenario]
      assert.match(output, new RegExp(`git ${command}[^\\n]*ETIMEDOUT`, "u"))
      assert.ok(show().includes(stepRow("second", "pending")))
      assert.ok(git(elsewhere, ["show", `HEAD:${card}`]).includes(stepRow("second", "in progress")))
      assert.deepEqual((await actor(elsewhere, gate, "retry", scenario)).result, { result: "ok" })
    } else assert.deepEqual(result, { result: "ok" })
  }
  if (scenario !== "standard") {
    assert.notEqual(exit, 0)
    assert.match(output, /sync-push\.js.* --root /u)
  }
  const published = show()
  for (const seat of ["first", "second"]) {
    assert.ok(published.includes(stepRow(seat, "in progress")))
    assert.ok(published.includes(`${seat} machine's update.`))
  }
  assert.ok(published.includes("Keep the original context."))
  const settled = bare(origin, ["rev-parse", "main"])
  const retry = await actor(elsewhere, gate, "retry", scenario)
  assert.equal(retry.result.result, scenario === "conflict" ? "blocked" : "ok")
  assert.deepEqual(retry.pushes, [])
  assert.equal(bare(origin, ["rev-parse", "main"]), settled)
})
