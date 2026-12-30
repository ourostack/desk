import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const command = JSON.parse(readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8")).hooks.SessionStart[0].hooks[0]
const skip = process.platform === "win32" ? "Windows uses the foreground hook" : false

for (const shell of ["sh", "bash"]) {
  for (const openInput of [false, true]) {
    test(`${shell}: Claude startup returns while Node is delayed, with input ${openInput ? "open" : "closed"}`, { skip }, async (t) => {
      const home = mkdtempSync(path.join(tmpdir(), "session-handoff-"))
      t.diagnostic(`Disposable fixture: ${home}`)
      const bin = path.join(home, "bin")
      mkdirSync(bin)
      const phase = path.join(home, "phase")
      const node = path.join(bin, "node")
      writeFileSync(node, '#!/bin/sh\necho node-started > "$HOME/phase"\nsleep 24\necho node-finished > "$HOME/phase"\n')
      chmodSync(node, 0o755)
      const started = Date.now()
      const child = spawn(shell, ["-c", command.command], {
        cwd: home,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          CLAUDE_PLUGIN_ROOT: plugin,
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      t.diagnostic(`Owned shell PID ${child.pid}; deadline 28 seconds`)
      let firstOutputMs = null
      let exitMs = null
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", chunk => {
        firstOutputMs ??= Date.now() - started
        stdout += chunk
      })
      child.stderr.on("data", chunk => { stderr += chunk })
      child.on("exit", () => { exitMs = Date.now() - started })
      const deadline = setTimeout(() => child.kill(), 28_000)
      child.stdin.on("error", () => {})
      child.stdin.write('{"session_id":"synthetic-handoff","source":"startup"}')
      if (!openInput) child.stdin.end()
      const code = await new Promise(resolve => child.on("close", resolve))
      clearTimeout(deadline)
      child.stdin.end()
      const closedMs = Date.now() - started
      t.diagnostic(JSON.stringify({ shell, openInput, firstOutputMs, exitMs, closedMs, code, phase: existsSync(phase) ? readFileSync(phase, "utf8").trim() : "before-node" }))
      // The fixture's only background work ends after its controlled delay, even when the host-facing shell returned sooner.
      await new Promise(resolve => setTimeout(resolve, Math.max(0, 25_000 - (Date.now() - started))))
      await removeTree(home)
      assert.equal(code, 0, stderr)
      assert.ok(closedMs < command.timeout * 1000, `host waited ${closedMs} ms: ${stderr}`)
      const context = JSON.parse(stdout).hookSpecificOutput.additionalContext
      assert.match(context, /Read .*skills\/using-desk\/SKILL\.md before anything else/u)
      assert.match(context, /Call desk_status/u)
    })
  }
}
