import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readFileSync, mkdirSync, writeFileSync, openSync, closeSync } from "node:fs"
import { join, dirname } from "node:path"
import { pathToFileURL } from "node:url"
import { git, mkShared } from "./_sync_delivery.js"
import { mkTempRoot } from "../_temp_roots.js"

for (const host of ["claude", "copilot"]) {
  const plugin = process.env[`INSTALLED_${host.toUpperCase()}`]
  const version = JSON.parse(readFileSync(join(plugin, "plugin.json"))).version
  const load = (name) => import(pathToFileURL(join(plugin, "mcp/src", name)).href)
  const { task_create, task_update } = await load("tools/task.js")
  const { desk_status } = await load("tools/status.js")
  const { awaitBoot, bootPaths, bootKey, withStartupBoot } = await load("runtime/startup-boot.js")
  const { resolveDeskStateDir } = await load("runtime/last-start.js")
  test(`${host}: observe the returning copy through its registered hook`, async () => {
    const { desk, elsewhere } = await mkShared()
    const home = await mkTempRoot("independent-boot-")
    const env = {
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: join(home, "state"),
      XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
      DESK: desk, PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: desk, DESK_BOOT_VERSION_CHECK: "0",
    }
    const step = async () => (await desk_status({ deskRoot: desk, env })).active_tasks.tracks.find((t) => t.track === "ops").tasks[0].next_step
    const task = { track: "ops", slug: "ship" }
    const writer = { deskRoot: elsewhere, schedulePush() {} }
    await task_create({ ...writer, input: { ...task, title: "Ship", body: "**Next step:** prepare the parcel\n" } })
    git(elsewhere, ["push", "origin", "main"])
    git(desk, ["pull", "--ff-only"])
    for (const folder of ["_meta", "_archive"]) mkdirSync(join(desk, folder), { recursive: true })
    await task_update({ ...writer, input: { ...task, next_step: "collect the receipt" } })
    git(elsewhere, ["push", "origin", "main"])
    const saved = git(elsewhere, ["rev-parse", "HEAD"])
    const before = await step()
    assert.equal(before, "prepare the parcel")
    const copilot = host === "copilot"
    const hooks = JSON.parse(readFileSync(join(plugin, "hooks", copilot ? "copilot-hooks.json" : "hooks.json"), "utf8")).hooks
    const command = copilot ? hooks.sessionStart[0].bash : hooks.SessionStart[0].hooks[0].command
    const id = "11111111-1111-4111-8111-111111111111"
    const input = JSON.stringify(copilot ? { cwd: desk, sessionId: id, source: "new" } : { cwd: desk, session_id: id, source: "startup", hook_event_name: "SessionStart" })
    const inputFile = join(home, "event.json")
    writeFileSync(inputFile, input)
    const fd = openSync(inputFile, "r")
    let child
    try {
      child = spawnSync(copilot ? "bash" : "sh", ["-c", command], { cwd: desk, env, stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 30000 })
    } finally {
      closeSync(fd)
    }
    const key = bootKey(copilot ? { sessionId: id } : { folder: desk })
    const stateDir = resolveDeskStateDir({ env })
    const { boot, reason } = await awaitBoot({ paths: bootPaths({ stateDir, key }), waitMs: 30000 })
    const serve = withStartupBoot({ callTool: async () => ({ content: [] }), env: copilot ? { ...env, COPILOT_AGENT_SESSION_ID: id } : env, cwd: desk, stateDir, allowInTest: true })
    const reply = await serve({ name: "desk_status", input: {} })
    const after = await step()
    console.log(JSON.stringify({
      host, version, node: process.version, before, after, hookStatus: child.status, hookSignal: child.signal,
      hookOutput: child.stdout, hookError: child.stderr, bootText: boot?.text, reason, reply,
      matchesWriter: git(desk, ["rev-parse", "HEAD"]) === saved,
    }))
    if (version === "3.2.1649") {
      assert.equal(child.status, 0)
      assert.ok(boot, reason)
      assert.match(boot.text, /collect the receipt/)
      assert.equal(after, "collect the receipt")
      assert.equal(git(desk, ["rev-parse", "HEAD"]), saved)
      assert.match([child.stdout, ...reply.content.map((c) => c.text)].join("\n"), /collect the receipt/)
    }
  })
}
