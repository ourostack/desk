import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot, recordControllers, removeRootsAfterControllers, requireControllers } from "../_temp_roots.js"
import { runHandshake } from "../launch/_mcp_handshake.js"
import { openSession } from "../launch/_mcp_session.js"
import { osEnv } from "../_os_env.js"
import { processAlive, waitForProcessesGone } from "./_controller_exit.js"

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function writeOwner(root, pid, extra = {}, name = "readiness") {
  mkdirSync(path.join(root, "home", name), { recursive: true })
  writeFileSync(path.join(root, "home", name, "owner.json"), JSON.stringify({ owner: { kind: "controller_child", pid, ...extra } }))
}

// A real process that stays alive until told to stop, the stand-in for a readiness controller child.
function startHolder() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  const exited = new Promise((resolve) => child.once("exit", resolve))
  return { child, exited, stop: async () => { child.kill("SIGKILL"); await exited } }
}

// A stub MCP server: answers every request with an empty result, and exits when its input closes.
const stub = "process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{}})+'\\n')}});process.stdin.on('end',()=>process.exit(0))"

// An owner record that cannot be read: a link to a folder, which needs no special right on Windows when it is a junction.
function writeUnreadableOwner(root) {
  const link = path.join(root, "owner.json")
  symlinkSync(root, link, "junction")
  return link
}

test("teardown removes a root only after the controller recorded under it has exited", async () => {
  const root = await mkTempRoot("desk-teardown-wait-")
  const holder = startHolder()
  try {
    writeOwner(root, holder.child.pid)
    const stopLater = pause(300).then(() => holder.stop())
    const aliveAtRemoval = []
    await removeRootsAfterControllers([root], new Set(), { remove: async () => { aliveAtRemoval.push(processAlive(holder.child.pid)) } })
    assert.deepEqual(aliveAtRemoval, [false], "the controller was still running when the root was removed")
    await stopLater
  } finally {
    if (processAlive(holder.child.pid)) await holder.stop()
  }
})

test("teardown waits for a controller whose owner record is already gone, because the PID was recorded while it was alive", async () => {
  const holder = startHolder()
  try {
    const aliveAtRemoval = []
    const stopLater = pause(300).then(() => holder.stop())
    await removeRootsAfterControllers([], new Set([holder.child.pid]), { remove: async () => { aliveAtRemoval.push(processAlive(holder.child.pid)) } })
    assert.equal(processAlive(holder.child.pid), false)
    await stopLater
  } finally {
    if (processAlive(holder.child.pid)) await holder.stop()
  }
})

test("teardown fails with the PID after the deadline, still removes the root, and does not touch the delete retries", async () => {
  const root = await mkTempRoot("desk-teardown-deadline-")
  const holder = startHolder()
  try {
    writeOwner(root, holder.child.pid)
    const removed = []
    await assert.rejects(
      () => removeRootsAfterControllers([root], new Set(), {
        waitForGone: async (pids) => { assert.deepEqual(pids, [holder.child.pid]); throw new Error(`readiness controller process ${pids.join(", ")} is still running 30000 ms after its session ended`) },
        remove: async (target) => { removed.push(target) },
      }),
      new RegExp(`controller process ${holder.child.pid} is still running`),
    )
    assert.deepEqual(removed, [root])
    // The real wait, with a short deadline, names the survivor too.
    const { waitForProcessesGone } = await import("./_controller_exit.js")
    await assert.rejects(() => waitForProcessesGone([holder.child.pid], { timeoutMs: 100 }), new RegExp(`${holder.child.pid} is still running 100 ms`))
  } finally {
    await holder.stop()
  }
})

test("teardown with no controller removes the roots at once", async () => {
  const removed = []
  await removeRootsAfterControllers(["a", "b"], new Set(), { remove: async (root) => { removed.push(root) } })
  assert.deepEqual(removed, ["a", "b"])
})

test("recordControllers finds controllers only under owned roots that contain the hint, and requireControllers refuses an empty list", async () => {
  const root = await mkTempRoot("desk-record-controllers-")
  const other = await mkTempRoot("desk-record-controllers-other-")
  const holder = startHolder()
  try {
    assert.throws(() => requireControllers(root), /no readiness controller is recorded under .*never started one/)
    writeOwner(root, holder.child.pid)
    assert.deepEqual(recordControllers(path.join(root, "home")), [holder.child.pid])
    assert.deepEqual(requireControllers(root, "/not/owned"), [holder.child.pid])
    assert.deepEqual(recordControllers(other, undefined, ""), [])
    assert.deepEqual(recordControllers("/not/owned"), [])
    assert.equal(existsSync(root), true)
  } finally {
    await holder.stop()
  }
})

test("a session helper records the controller while the session is alive and again as it closes", async () => {
  const root = await mkTempRoot("desk-session-record-")
  const holder = startHolder()
  try {
    const session = await openSession({ command: process.execPath, args: ["-e", stub], cwd: root, env: { PATH: process.env.PATH, HOME: path.join(root, "home") } })
    assert.deepEqual(session.controllers(), [], "no controller yet, so nothing is recorded")
    writeOwner(root, holder.child.pid)
    await session.close()
    // The record file is gone from the controller's side, as it is when a controller shuts down; the PID was already noted.
    const { code } = await session.close()
    assert.equal(code, 0)
    assert.deepEqual(recordControllers(root), [holder.child.pid])
  } finally {
    await holder.stop()
  }
})

test("a controller is waited for and never signalled, whoever spawned it and whether or not its start time is known", async () => {
  const holder = startHolder()
  try {
    const cases = [
      ["spawned by this test process, start time matches", { parent_pid: process.pid, process_start: "linux:boot:100" }, async () => "linux:boot:100"],
      ["spawned by this test process, no recorded start time", { parent_pid: process.pid }, async () => "linux:boot:100"],
      ["spawned by this test process, current start time unreadable", { parent_pid: process.pid, process_start: "linux:boot:100" }, async () => null],
      ["spawned by someone else", { parent_pid: process.pid + 1 }, async () => null],
    ]
    for (const [label, extra, startOf] of cases) {
      const root = await mkTempRoot("desk-teardown-never-signalled-")
      writeOwner(root, holder.child.pid, extra)
      const waited = []
      await removeRootsAfterControllers([root], undefined, { startOf, waitForGone: async (pids) => { waited.push(pids) }, remove: async () => {} })
      assert.deepEqual(waited, [[holder.child.pid]], `${label}: waited for`)
      assert.equal(processAlive(holder.child.pid), true, `${label}: never signalled, so still running`)
    }
  } finally {
    await holder.stop()
  }
})

test("a controller that outlives the wait fails teardown naming its PID", async () => {
  const root = await mkTempRoot("desk-teardown-unreaped-")
  const holder = startHolder()
  try {
    writeOwner(root, holder.child.pid, { parent_pid: process.pid })
    await assert.rejects(
      () => removeRootsAfterControllers([root], undefined, { waitForGone: (pids) => waitForProcessesGone(pids, { timeoutMs: 200 }), remove: async () => {} }),
      (error) => error.message.includes(String(holder.child.pid)),
    )
    assert.equal(processAlive(holder.child.pid), true, "failing is all teardown does")
  } finally {
    await holder.stop()
  }
})

test("a PID reused by another process after the controller exited is not waited for", async () => {
  const root = await mkTempRoot("desk-teardown-pid-reuse-")
  const holder = startHolder()
  try {
    writeOwner(root, holder.child.pid, { process_start: "linux:boot:100" })
    const waited = []
    const options = { waitForGone: async (pids) => { waited.push(pids) }, remove: async () => {} }
    await removeRootsAfterControllers([root], undefined, { ...options, startOf: async () => "linux:boot:999" })
    await removeRootsAfterControllers([root], undefined, { ...options, startOf: async () => "linux:boot:100" })
    await removeRootsAfterControllers([root], undefined, { ...options, startOf: async () => null })
    assert.deepEqual(waited, [[], [holder.child.pid], [holder.child.pid]], "a different start time means a different process; the same, or an unreadable one, still counts")
  } finally {
    await holder.stop()
  }
})

test("when the wait and a removal both fail, both errors are thrown, the wait's first", async () => {
  const waitFailure = new Error("controller 7 is still running")
  const removeFailure = new Error("EPERM: desk-index.sqlite")
  await assert.rejects(
    () => removeRootsAfterControllers(["a"], undefined, { waitForGone: async () => { throw waitFailure }, remove: async () => { throw removeFailure } }),
    (error) => error instanceof AggregateError && error.errors[0] === waitFailure && error.errors[1] === removeFailure && /controller 7 is still running; and EPERM/.test(error.message),
  )
  await assert.rejects(() => removeRootsAfterControllers(["a"], undefined, { waitForGone: async () => {}, remove: async () => { throw removeFailure } }), removeFailure)
})

test("a session helper returns the exit code with the stderr that arrives after the exit (#4320)", async () => {
  const root = await mkTempRoot("desk-session-late-stderr-")
  // The server answers once this child is running; the child writes only when the server's exit closes its input. Detached, because Windows ends an ordinary child with its parent.
  const late = "process.stdin.on('end',()=>process.stderr.write('the last line')).resume();process.stdout.write('ready')"
  const stub = `const child=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(late)}],{detached:true,windowsHide:true,stdio:['pipe','pipe','inherit']});child.stdout.once('data',()=>{process.stdin.setEncoding('utf8');let b='';process.stdin.on('data',c=>{b+=c;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const m=JSON.parse(l);if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{}})+'\\n')}});process.stdin.on('end',()=>process.exit(1))})`
  const session = await openSession({ command: process.execPath, args: ["-e", stub], cwd: root, env: osEnv({ HOME: path.join(root, "home") }), timeoutMs: 60000 })
  const { code } = await session.close()
  assert.equal(code, 1)
  assert.equal(session.stderr(), "the last line")
})

test("closing a session ends its process even when its controllers cannot be read, then reports why (#4787)", async () => {
  const root = await mkTempRoot("desk-session-unreadable-")
  const session = await openSession({ command: process.execPath, args: ["-e", stub], cwd: root, env: osEnv({ HOME: path.join(root, "home") }), timeoutMs: 60000 })
  const link = writeUnreadableOwner(root)
  try {
    await assert.rejects(() => session.close(), /EISDIR|EPERM|EACCES/)
    assert.equal(session.child.exitCode, 0, "the process was left running, which keeps the test file from ending")
  } finally {
    unlinkSync(link)
    await session.close()
  }
})

test("a handshake whose controllers cannot be read is rejected, with its process ended (#4787)", async () => {
  const root = await mkTempRoot("desk-handshake-unreadable-")
  const link = writeUnreadableOwner(root)
  try {
    await assert.rejects(() => runHandshake({ command: process.execPath, args: ["-e", stub], cwd: root, env: osEnv({ HOME: path.join(root, "home") }), timeoutMs: 60000 }), /EISDIR|EPERM|EACCES/)
  } finally {
    unlinkSync(link)
  }
})

test("a session whose handshake fails leaves no process behind (#4787)", async () => {
  const root = await mkTempRoot("desk-session-no-answer-")
  const ended = path.join(root, "ended")
  const silent = `process.stdin.resume().on('end',()=>{require('fs').writeFileSync(${JSON.stringify(ended)},'');process.exit(0)})`
  await assert.rejects(() => openSession({ command: process.execPath, args: ["-e", silent], cwd: root, env: osEnv({ HOME: path.join(root, "home") }), timeoutMs: 200 }), /no answer to initialize/)
  assert.equal(existsSync(ended), true, "the process was still running when openSession gave up")
})
