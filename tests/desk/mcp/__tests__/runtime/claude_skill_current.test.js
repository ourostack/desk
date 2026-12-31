import { test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { hookEntries, runHook } from "../../../../blackbox/lib/hooks.mjs"
import { setNote } from "../../../../../plugins/desk/hooks/lib/turn-end-note.cjs"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const oldText = "Pick the blue ticket."
const newText = "Pick the rose ticket."
const load = (skill = "desk:queue") => ({ tool_name: "Skill", tool_input: { skill }, tool_response: { success: true, commandName: skill } })

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// Run the commands Claude registered from the session's copy, even after another version is installed.
async function profile(folder = "profile") {
  const home = await mkTempRoot("desk-claude-skills-")
  const config = path.join(home, folder)
  const cache = path.join(config, "plugins", "cache", "ourostack", "desk")
  const registry = path.join(config, "plugins", "installed_plugins.json")
  const env = {
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config,
    XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state"),
    DESK_AUTO_BOOT: "0", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }
  function install(version, text, dir = path.join(cache, version)) {
    cpSync(path.join(plugin, "hooks"), path.join(dir, "hooks"), { recursive: true })
    for (const file of ["package.json", "src/factory/headless-flag.cjs", "src/runtime/given-once.cjs", "src/runtime/last-start.js", "src/runtime/test-state-guard.js", "src/util/rename-retry.js"]) {
      cpSync(path.join(plugin, "mcp", file), path.join(dir, "mcp", file))
    }
    write(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "desk", version }))
    write(path.join(dir, "skills", "using-desk", "SKILL.md"), "Foundation")
    write(path.join(dir, "skills", "queue", "SKILL.md"), text)
    write(path.join(dir, "skills", "unused", "SKILL.md"), `Unused at ${version}`)
    write(registry, JSON.stringify({ version: 2, plugins: { "desk@ourostack": [{ scope: "user", version, installPath: dir }] } }))
    return dir
  }
  const original = install("1.0.0", oldText)
  // `ran` collects how long each hook took. Text checks don't time: a Windows runner can stall any one start for seconds (#4030).
  async function event(root, name, fields = {}, extraEnv = {}, ran = []) {
    const manifestPath = path.join(root, "hooks", "hooks.json")
    const payload = { hook_event_name: name, session_id: "invented", cwd: home, ...fields }
    const contexts = []
    for (const entry of hookEntries({ host: "claude", pluginRoot: root, manifestPath, event: name })) {
      if (entry.matcher && !new RegExp(entry.matcher, "u").test(fields.tool_name ?? fields.source)) continue
      const result = await runHook({ ...entry, timeoutMs: 60_000 }, { cwd: home, payload, env: { ...env, CLAUDE_PLUGIN_ROOT: root, ...extraEnv } })
      assert.equal(result.code, 0, result.stderr)
      ran.push({ ms: result.ms, limitMs: entry.timeoutMs, command: entry.command })
      if (!result.stdout.trim()) continue
      const output = JSON.parse(result.stdout)
      assert.deepEqual(Object.keys(output), ["hookSpecificOutput"])
      assert.deepEqual(Object.keys(output.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"])
      assert.equal(output.hookSpecificOutput.hookEventName, name)
      contexts.push(output.hookSpecificOutput.additionalContext)
    }
    return contexts.join("\n")
  }
  return { home, original, registry, env, install, event }
}

test("a Skill call in an older Claude session receives the installed Desk text and its location", async () => {
  const { original, install, event } = await profile()
  const latest = install("1.0.1", newText)
  const answer = await event(original, "PostToolUse", load())
  assert.ok(answer.includes(newText), answer)
  assert.ok(answer.includes(path.join(latest, "skills", "queue", "SKILL.md")))
  assert.ok(!answer.includes(oldText))
  assert.equal(await event(original, "UserPromptSubmit"), "")
})

test("every hook these sessions run fits the limit Claude gives it", async () => {
  const { original, install, event } = await profile()
  install("1.0.1", newText)
  const ran = []
  for (let run = 0; run < 3; run += 1) {
    await event(original, "PostToolUse", load(), {}, ran)
    await event(original, "SessionStart", { source: "resume" }, {}, ran)
    await event(original, "UserPromptSubmit", {}, {}, ran)
  }
  // A hook that is too slow is slow every time, so its fastest run tells it apart from a stalled machine.
  const fastest = new Map()
  for (const hook of ran) if (!(fastest.get(hook.command)?.ms <= hook.ms)) fastest.set(hook.command, hook)
  assert.equal(ran.length, fastest.size * 3)
  assert.deepEqual([...fastest.values()].filter(({ ms, limitMs }) => ms > limitMs), [])
})

for (const source of ["resume", "compact", "running"]) {
  test(`Claude ${source}: the next turn can read the changed instruction once, only for a loaded skill`, async () => {
    const { original, install, event } = await profile()
    assert.equal(await event(original, "PostToolUse", load()), "")
    install("1.0.1", oldText)
    assert.equal(await event(original, "UserPromptSubmit"), "", "only the unused skill changed")
    const latest = install("1.0.2", newText)
    const root = source === "resume" ? latest : original
    const notice = source === "running" ? await event(root, "UserPromptSubmit") : await event(root, "SessionStart", { source })
    assert.match(notice, /desk:queue/u)
    assert.doesNotMatch(notice, /unused/u)
    const file = /^desk:queue: (.+)$/mu.exec(notice)?.[1]
    assert.equal(file, path.join(latest, "skills", "queue", "SKILL.md"))
    assert.equal(readFileSync(file, "utf8"), newText)
    assert.equal(await event(root, "UserPromptSubmit"), "")
    install("1.0.3", newText)
    assert.equal(await event(root, "UserPromptSubmit"), "", "a new version with identical text stays quiet")
    install("1.0.4", oldText)
    assert.match(await event(root, "UserPromptSubmit"), /desk:queue/u, "reverting the instruction is another change")
    assert.equal(await event(root, "UserPromptSubmit"), "")
  })
}

test("making the default Claude profile explicit preserves loaded skills across resume", async () => {
  const { original, env, install, event } = await profile(".claude")
  const config = env.CLAUDE_CONFIG_DIR
  delete env.CLAUDE_CONFIG_DIR
  assert.equal(await event(original, "PostToolUse", load()), "")
  const latest = install("1.0.1", newText)
  const notice = await event(latest, "SessionStart", { source: "resume" }, { CLAUDE_CONFIG_DIR: config })
  assert.match(notice, /desk:queue/u)
  assert.equal(await event(latest, "UserPromptSubmit"), "")
})

test("a confirmed rollback changes instructions once, but a missing registry is not a rollback", async () => {
  const { original, registry, install, event } = await profile()
  assert.equal(await event(original, "PostToolUse", load()), "")
  const newer = install("1.0.2", newText)
  assert.match(await event(original, "UserPromptSubmit"), /desk:queue/u)
  write(registry, "{")
  assert.equal(await event(original, "UserPromptSubmit"), "")
  const earlier = install("1.0.1", "Pick the green ticket.")
  const notice = await event(original, "UserPromptSubmit")
  assert.ok(notice.includes(path.join(earlier, "skills", "queue", "SKILL.md")), notice)
  assert.equal(await event(original, "UserPromptSubmit"), "")
  assert.ok((await event(newer, "PostToolUse", load())).includes("Pick the green ticket."))
  const saved = readFileSync(registry)
  write(registry, "{")
  assert.equal(await event(newer, "UserPromptSubmit"), "", "the session copy is not a confirmed upgrade")
  write(registry, saved)
  assert.equal(await event(newer, "UserPromptSubmit"), "", "registry recovery does not repeat the rollback")
  install("1.0.0", oldText)
  assert.match(await event(original, "UserPromptSubmit"), /desk:queue/u)
  assert.equal(await event(original, "UserPromptSubmit"), "")
})

test("each restored context gets a pointer if Claude can replay stale text, and continuing prompts stay quiet", async () => {
  const { original, install, event } = await profile()
  const latest = install("1.0.1", newText)
  assert.ok((await event(original, "PostToolUse", load())).includes(newText))
  for (const source of ["compact", "resume", "resume"]) {
    const notice = await event(original, "SessionStart", { source })
    assert.ok(notice.includes(path.join(latest, "skills", "queue", "SKILL.md")), notice)
    assert.equal(await event(original, "UserPromptSubmit"), "")
  }
  assert.equal(await event(latest, "PostToolUse", load()), "")
  assert.doesNotMatch(await event(latest, "SessionStart", { source: "compact" }), /desk:queue/u)
})

test("only a successful Desk load in this session counts, and clear forgets it", async () => {
  const { original, install, event } = await profile()
  for (const fields of [
    load("other:queue"), load("queue"), load("desk:../queue"), { ...load(), tool_response: { success: false } },
    { ...load(), tool_response: { is_error: true } }, { ...load(), tool_response: "Failed to load" },
    { ...load(), agent_id: "another-agent" }, { ...load(), session_id: "another-session" },
  ]) assert.equal(await event(original, "PostToolUse", fields), "")
  for (const flag of ["DESK_FACTORY_HEADLESS", "DESK_READ_ONLY_CHILD"]) {
    assert.equal(await event(original, "PostToolUse", load(), { [flag]: "1" }), "")
  }
  const latest = install("1.0.1", newText)
  assert.doesNotMatch(await event(latest, "SessionStart", { source: "resume" }), /desk:queue/u)
  assert.equal(await event(original, "UserPromptSubmit", { prompt: "desk:queue" }), "")
  assert.match(await event(original, "UserPromptSubmit", { session_id: "another-session" }), /desk:queue/u)
  assert.equal(await event(latest, "PostToolUse", load()), "")
  await event(latest, "SessionStart", { source: "clear" })
  install("1.0.2", oldText)
  assert.equal(await event(latest, "UserPromptSubmit"), "")
})

test("a marketplace session ignores uninstalled cache entries, other profiles and arbitrary install paths", async () => {
  const { home, original, install, event, registry } = await profile()
  const local = install("1.0.1", newText, path.join(home, "checkout"))
  install("1.0.2", newText)
  write(registry, JSON.stringify({ plugins: { "desk@ourostack": [{ scope: "user", version: "1.0.1", installPath: local }] } }))
  assert.equal(await event(original, "PostToolUse", load()), "")
  assert.equal(await event(local, "PostToolUse", load()), "")
  install("1.0.3", newText)
  assert.equal(await event(original, "UserPromptSubmit", {}, { CLAUDE_CONFIG_DIR: path.join(home, "other") }), "")
  assert.match(await event(original, "UserPromptSubmit"), /desk:queue/u)
})

async function agencyProfile() {
  const { home, env, install, event } = await profile()
  const plugins = path.join(home, "agency", "plugins")
  const root = install("1.0.0", oldText, path.join(plugins, "sessions", "agency-plugin-abc.p1", "root-0", "desk"))
  const cache = path.join(plugins, "cache")
  const index = path.join(cache, "cache_index.json")
  const spec = "claude:github:ourostack/desk:plugins/desk@release"
  const entries = {}
  const cached = (name, version, text) => install(version, text, path.join(cache, "entries", name))
  const download = (version, text) => install(version, text, path.join(env.XDG_CACHE_HOME, "ouroboros-skills", "desk", "release-copies", version))
  function select(name, fetched_at) {
    entries[spec] = { spec, dir_name: name, fetched_at }
    write(index, JSON.stringify({ entries }))
  }
  return { root, event, index, spec, entries, cached, download, select }
}

test("Claude under Agency follows its own release entry and complete Desk copies without delegating the load", async () => {
  const { root, event, index, spec, entries, cached, download, select } = await agencyProfile()
  function other(source, name, version, text) {
    cached(name, version, text)
    entries[source] = { spec: source, dir_name: name }
  }
  cached("release", "1.0.1", newText)
  other(spec.replace("claude:", "copilot:"), "copilot", "1.0.2", "Wrong host")
  other(spec.replace("ourostack", "elsewhere"), "other", "1.0.3", "Wrong source")
  other(spec.replace("release", "a".repeat(40)), "pinned", "1.0.4", "Pinned")
  select("release")
  const copy = download("1.0.5", "Pick the purple ticket.")
  assert.ok((await event(root, "PostToolUse", load())).includes(newText))
  assert.equal(await event(root, "UserPromptSubmit"), "")
  write(index, "{}")
  assert.equal(await event(root, "UserPromptSubmit"), "", "an absent index entry cannot establish a rollback")
  const earlier = cached("rollback", "1.0.0", oldText)
  select("rollback")
  const rollback = await event(root, "UserPromptSubmit")
  assert.ok(rollback.includes(path.join(earlier, "skills", "queue", "SKILL.md")), rollback)
  assert.equal(await event(root, "UserPromptSubmit"), "")
  select("release")
  assert.match(await event(root, "UserPromptSubmit"), /desk:queue/u)
  write(path.join(copy, ".complete.json"), "{}")
  assert.ok((await event(root, "UserPromptSubmit")).includes(path.join(copy, "skills", "queue", "SKILL.md")))
  cached("latest", "1.0.6", newText)
  select("latest")
  assert.match(await event(root, "UserPromptSubmit"), /desk:queue/u)
  write(index, "{}")
  assert.equal(await event(root, "UserPromptSubmit"), "", "a leftover release copy cannot confirm a downgrade")
  select("latest")
  assert.equal(await event(root, "UserPromptSubmit"), "")
})

for (const action of ["running", "resume", "compact", "load"]) {
  test(`Agency ${action}: a complete older download cannot override an explicit rollback`, async () => {
    const { root, event, index, cached, download, select } = await agencyProfile()
    const rollback = cached("rollback", "1.0.0", oldText)
    cached("latest", "1.0.6", newText)
    const copy = download("1.0.5", "Pick the purple ticket.")
    write(path.join(copy, ".complete.json"), "{}")
    select("latest")
    assert.ok((await event(root, "PostToolUse", load())).includes(newText))
    select("rollback")
    if (action === "load") {
      assert.equal(await event(root, "PostToolUse", { ...load(), session_id: "fresh" }), "", "the original text is current again")
      assert.equal(await event(root, "PostToolUse", load()), "")
    } else {
      const notice = action === "running" ? await event(root, "UserPromptSubmit") : await event(root, "SessionStart", { source: action })
      assert.ok(notice.includes(path.join(rollback, "skills", "queue", "SKILL.md")), notice)
      assert.ok(!notice.includes(path.join(copy, "skills", "queue", "SKILL.md")))
    }
    assert.equal(await event(root, "UserPromptSubmit"), "")
    renameSync(index, `${index}.saved`)
    if (action === "load") {
      assert.equal(await event(root, "PostToolUse", { ...load(), session_id: "new-without-index" }), "")
      assert.equal(await event(root, "PostToolUse", load()), "")
    } else if (action === "running") {
      assert.equal(await event(root, "UserPromptSubmit"), "")
    } else {
      assert.doesNotMatch(await event(root, "SessionStart", { source: action }), /desk:queue/u)
    }
    renameSync(`${index}.saved`, index)
    assert.equal(await event(root, "UserPromptSubmit"), "", "restoring the same selection cannot repeat the rollback")
    select("latest")
    assert.match(await event(root, "UserPromptSubmit"), /desk:queue/u)
  })
}

test("a newer Desk download can advance a dated Agency entry, but a later fetch of that entry wins", async () => {
  const { root, event, index, cached, download, select } = await agencyProfile()
  const release = cached("release", "1.0.1", "Pick the green ticket.")
  const copy = download("1.0.2", newText)
  write(path.join(copy, ".complete.json"), JSON.stringify({ version: "1.0.2", fetched_at: "2026-01-01T00:00:10.000Z" }))
  const epoch = Date.parse("2026-01-01T00:00:00Z") / 1000
  select("release", epoch + 5)
  assert.ok((await event(root, "PostToolUse", load())).includes(newText))
  select("release", epoch + 15)
  assert.ok((await event(root, "UserPromptSubmit")).includes(path.join(release, "skills", "queue", "SKILL.md")))
  assert.ok((await event(root, "PostToolUse", load())).includes("Pick the green ticket."))
  assert.equal(await event(root, "UserPromptSubmit"), "")
  write(index, "{}")
  assert.equal(await event(root, "UserPromptSubmit"), "")
  const newer = download("1.0.3", "Pick the amber ticket.")
  write(path.join(newer, ".complete.json"), JSON.stringify({ version: "1.0.3", fetched_at: "2026-01-01T00:00:20.000Z" }))
  assert.ok((await event(root, "UserPromptSubmit")).includes(path.join(newer, "skills", "queue", "SKILL.md")))
  select("release", epoch + 15)
  assert.equal(await event(root, "UserPromptSubmit"), "")
})

test("parallel loads keep both skills and a pending turn-end note reaches the same prompt", async () => {
  const { original, env, install, event } = await profile()
  await Promise.all(["desk:queue", "desk:unused"].map(skill => event(original, "PostToolUse", load(skill))))
  setNote(env, "invented", "The ticket is open.")
  install("1.0.1", newText)
  const notice = await event(original, "UserPromptSubmit")
  assert.match(notice, /desk:queue/u)
  assert.match(notice, /desk:unused/u)
  assert.match(notice, /The ticket is open/u)
  assert.equal(await event(original, "UserPromptSubmit"), "")
})

test("a long skill still gives Claude a readable path when session state cannot be written", async () => {
  const { home, original, install, event } = await profile()
  const text = newText.repeat(1000)
  const latest = install("1.0.1", text)
  const blocked = path.join(home, "not-a-directory")
  write(blocked, "occupied")
  const answer = await event(original, "PostToolUse", load(), { XDG_STATE_HOME: blocked })
  assert.ok(answer.length < 2000)
  const file = path.join(latest, "skills", "queue", "SKILL.md")
  assert.ok(answer.includes(file))
  assert.equal(readFileSync(file, "utf8"), text)
})
