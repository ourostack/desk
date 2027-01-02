import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// Stop the real commit inside its hook. Once Desk is gone, let Git see a refusal and exit.
export async function interruptCard(t, root, env, input, person = null, create = false, hookName = "pre-commit") {
  const hook = join(root, ".git/hooks", hookName)
  const mark = join(root, ".git/waiting")
  const done = join(root, ".git/finished")
  writeFileSync(hook, `#!/usr/bin/env node
const fs = require("node:fs")
if (${hookName === "reference-transaction"} && process.argv[2] !== "committed") process.exit(0)
fs.writeFileSync(".git/waiting", String(process.ppid))
for (let i = 0; i < 900 && fs.existsSync(".git/waiting"); i++)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
fs.writeFileSync(".git/finished", "")
process.exit(1)
`, { mode: 0o755 })
  const module = new URL("../../../../../plugins/desk/mcp/src/tools/task.js", import.meta.url)
  const script = `
    import { task_create, task_update } from ${JSON.stringify(module.href)}
    await ${create ? "task_create" : "task_update"}({ ...${JSON.stringify({ deskRoot: root, input, person })}, schedulePush() {} })
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: ["ignore", "ignore", "pipe"] })
  const exited = once(child, "exit")
  let reason = ""
  child.stderr.on("data", data => { reason += data })
  try {
    for (let i = 0; i < 900 && !existsSync(mark) && child.exitCode === null; i++) await delay(100)
    assert.ok(existsSync(mark), `No ${hookName} hook: ${reason}`)
    const gitPid = Number(readFileSync(mark))
    assert.ok(Number.isInteger(gitPid) && gitPid > 0)
    assert.ok(child.kill("SIGKILL"))
    await exited
    rmSync(mark)
    for (let i = 0; i < 300 && !existsSync(done); i++) await delay(100)
    assert.ok(existsSync(done))
    for (let i = 0; i < 300; i++) {
      try { process.kill(gitPid, 0) } catch (error) {
        if (error.code === "ESRCH") return
        throw error
      }
      await delay(100)
    }
    assert.fail("Git did not exit after its hook finished")
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await exited
    for (const file of [mark, done, hook]) rmSync(file, { force: true })
  }
}
