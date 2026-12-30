import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { decide } from "../../../../../plugins/desk/hooks/lib/durable-files.cjs"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const SESSION = "11111111-2222-4333-8444-555555555555"

function invoke(env, payload, raw, hookFile = "hooks/copilot-durable-files.cjs") {
  const result = spawnSync(process.execPath, [path.join(plugin, hookFile)], {
    env, input: raw ?? JSON.stringify(payload), encoding: "utf8", timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

async function machine({ focus }) {
  const home = await mkTempRoot("durable-files-")
  const copilot = path.join(home, ".copilot")
  const claude = path.join(home, ".claude-profile")
  const codex = path.join(home, ".codex")
  const session = path.join(copilot, "session-state", SESSION)
  mkdirSync(path.join(session, "files"), { recursive: true })
  mkdirSync(path.join(session, "checkpoints"), { recursive: true })
  mkdirSync(path.join(session, "research"), { recursive: true })
  mkdirSync(path.join(claude, "plans"), { recursive: true })
  mkdirSync(path.join(claude, "projects", "demo", "memory"), { recursive: true })
  mkdirSync(path.join(codex, "sessions", "s1"), { recursive: true })
  const desk = path.join(home, "desk")
  mkdirSync(path.join(desk, "_meta"), { recursive: true })
  mkdirSync(path.join(desk, "_archive"), { recursive: true })
  mkdirSync(path.join(desk, "tooling", "ship-it"), { recursive: true })
  writeFileSync(path.join(desk, "tooling", "ship-it", "task.md"), "---\nstatus: active\n---\nbody\n")
  const events = focus ? [{ type: "tool.execution_start", data: { toolCallId: "f1", toolName: "desk-task_focus", arguments: { track: "tooling", slug: "ship-it" } } }] : []
  writeFileSync(path.join(session, "events.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
  writeFileSync(path.join(session, "workspace.yaml"), `cwd: ${desk}\n`)
  return {
    env: { ...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: copilot, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex },
    home,
    copilot,
    claude,
    codex,
    desk,
  }
}

const call = (copilot, toolName, file, extraArgs = {}) => ({
  sessionId: SESSION,
  timestamp: 1,
  cwd: "/",
  toolName,
  toolArgs: { path: path.join(copilot, "session-state", SESSION, ...file), ...extraArgs },
})

const sqlCall = (query, description = "Run query") => ({
  sessionId: SESSION,
  timestamp: 1,
  cwd: "/",
  toolName: "sql",
  toolArgs: { description, query },
})

test("hooks.json and copilot-hooks.json register the durable-context hooks for file, patch, image and sql tools", () => {
  const copilot = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8"))
  const claude = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"))
  assert.ok(copilot.hooks.preToolUse.some((h) => h.matcher === "create|edit|apply_patch|sql|[a-z_]*image[a-z_]*" && h.bash.includes("copilot-durable-files.cjs")))
  assert.ok(claude.hooks.PreToolUse.some((g) => g.matcher === "Write|Edit|MultiEdit" && g.hooks.some((h) => h.command.includes("claude-durable-files.cjs"))))
})

test("Mac file hooks warn about a standalone Playwright capture in the proposed source without granting edit permission", async () => {
  const script = `await chromium.launch({args: ["--use-mock-keychain"], env: {HOME: "private-app-home"}})`
  const file = "private-path.mjs"
  const patch = `*** Begin Patch\n*** Add File: ${file}\n+${script}\n*** End Patch\n`
  for (const payload of [
    { toolName: "create", toolArgs: JSON.stringify({ path: file, file_text: script }) },
    { toolName: "edit", toolArgs: { path: file, new_str: script } },
    { toolName: "apply_patch", toolArgs: patch },
    { toolName: "apply_patch", toolArgs: { patch: `*** Begin Patch\n*** Update File: ${file}\n@@\n chromium.launch({\n+  env: {HOME: scratch}\n })\n*** End Patch` } },
    { tool_name: "Write", tool_input: { file_path: "private.py", content: `p.chromium.launch(env={"HOME": scratch})` } },
    { tool_name: "Edit", tool_input: { file_path: file, new_string: script } },
    { tool_name: "MultiEdit", tool_input: { file_path: file, edits: [{ new_string: "" }, { new_string: script }] } },
  ]) {
    const out = await decide(payload, { platform: "darwin" })
    const note = payload.tool_name ? out.hookSpecificOutput : out
    assert.equal(note.permissionDecision, undefined)
    assert.match(note.additionalContext, /Leave HOME as it is.*temporary profile.*temporary HOME only to the app/u)
    assert.doesNotMatch(note.additionalContext, /private|scratch|nothing ran/iu)
    assert.deepEqual(await decide(payload, { platform: "linux" }), {})
    const host = payload.tool_name ? "claude" : "copilot"
    assert.deepEqual(invoke({ ...process.env, DESK_HOOKS_CURRENT: "0" }, payload, undefined, `hooks/${host}-durable-files.cjs`), process.platform === "darwin" ? out : {})
  }
})

test("file hooks ignore documentation, removed launches, separate patch targets and safe browser environments", async () => {
  const script = `chromium.launch({env: {HOME: scratch}})`
  for (const payload of [
    { toolName: "create", toolArgs: { path: "notes.md", file_text: script } },
    { toolName: "edit", toolArgs: { path: "proof.js", old_str: script, new_str: `spawn("app", [], {env: {HOME: scratch}}); chromium.launch()` } },
    { toolName: "apply_patch", toolArgs: `*** Begin Patch\n*** Update File: proof.js\n@@\n ${script}\n+// new comment\n*** End Patch` },
    { toolName: "apply_patch", toolArgs: `*** Begin Patch\n*** Update File: proof.js\n@@\n-${script}\n+chromium.launch()\n*** Add File: notes.md\n+${script}\n*** End Patch` },
    { tool_name: "Write", tool_input: { file_path: "proof.py", content: `p.chromium.launch(env={"HOME": os.environ["HOME"]})` } },
    { tool_name: "Write", tool_input: { file_path: "proof.cjs", content: `const chromium = { launch() {} }; ${script}` } },
  ]) assert.deepEqual(await decide(payload, { platform: "darwin" }), {})
})

test("Mac edits warn for a new risky launch beside or in place of an existing one", async () => {
  const script = `chromium.launch({env: {HOME: scratch}})`
  for (const hunk of [` ${script}\n+${script}`, `-${script}\n+firefox.launch({env: {...process.env, HOME}})`]) {
    const added = { toolName: "apply_patch", toolArgs: `*** Begin Patch\n*** Update File: proof.mjs\n@@\n${hunk}\n*** End Patch` }
    const note = await decide(added, { platform: "darwin" })
    assert.equal(note.permissionDecision, undefined)
    assert.match(note.additionalContext, /Leave HOME as it is/u)
  }
})

/** What each host's edit tools say on a Mac about changing `before` to `after` in a file that holds `source`. */
async function editNotes(source, before, after, { file = "capture.mjs", patch } = {}) {
  const cwd = await mkTempRoot("capture-edit-")
  writeFileSync(path.join(cwd, file), source)
  const lines = (text, mark) => text.split("\n").map((line) => `${mark}${line}`).join("\n")
  const notes = {}
  for (const [name, payload] of Object.entries({
    Edit: { cwd, tool_name: "Edit", tool_input: { file_path: path.join(cwd, file), old_string: before, new_string: after } },
    MultiEdit: { cwd, tool_name: "MultiEdit", tool_input: { file_path: path.join(cwd, file), edits: [{ old_string: before, new_string: after }] } },
    edit: { cwd, toolName: "edit", toolArgs: { path: file, old_str: before, new_str: after } },
    apply_patch: { cwd, toolName: "apply_patch", toolArgs: `*** Begin Patch\n*** Update File: ${file}\n${patch ?? `@@\n${lines(before, "-")}\n${lines(after, "+")}`}\n*** End Patch` },
  })) {
    const out = await decide(payload, { platform: "darwin", homeDir: "/fixture/home" })
    assert.equal((payload.tool_name ? out.hookSpecificOutput : out)?.permissionDecision, undefined, name)
    assert.deepEqual(await decide(payload, { platform: "linux" }), {}, name)
    notes[name] = (payload.tool_name ? out.hookSpecificOutput : out)?.additionalContext ?? ""
  }
  assert.equal(readFileSync(path.join(cwd, file), "utf8"), source, "the hook leaves the file alone")
  return notes
}

const capture = (options, top = "") => `import { chromium } from "playwright"
import { spawn } from "node:child_process"
const home = "./proof/home"
const quoted = /["']/u
${top}
spawn("./app", [], {
  env: { ...process.env, PORT: "0" },
})
const browser = await chromium.launch({
${options}
})
`

test("a one-line Mac edit warns when the file shows it gives a browser another HOME", async () => {
  for (const [source, before, after, options] of [
    [capture("  env: { ...process.env },"), "  env: { ...process.env },", "  env: { ...process.env, HOME: home },"],
    [capture("  headless: true,"), "  headless: true,", "  headless: true,\n  env: { HOME: home },"],
    [capture("  headless: true,").replaceAll("\n", "\r\n"), "  headless: true,", "  env: { HOME: home },"],
    [capture("  headless: true,", "// start"), "// start", "process.env.HOME = home"],
    [capture("  headless: true,", "process.env.HOME = home").replace(/const browser[\s\S]*/u, "// capture"), "// capture", "const browser = await chromium.launch()"],
    ["import os\nbrowser = p.chromium.launch(\n    env={**os.environ},\n)", "    env={**os.environ},", `    env={**os.environ, "HOME": home},`, { file: "capture.py" }],
    [capture("  headless: true,"), "  headless: true,", "  env: { HOME: home },", { patch: "@@ const browser = await chromium.launch({\n-  headless: true,\n+  env: { HOME: home },\n })" }],
  ]) {
    for (const [tool, note] of Object.entries(await editNotes(source, before, after, options))) {
      assert.match(note, /Leave HOME as it is.*temporary HOME only to the app/u, `${tool}: ${after}`)
      assert.doesNotMatch(note, /proof|PORT/u)
    }
  }
})

test("a one-line Mac edit stays quiet when the HOME is the app's, the browser's own or already there", async () => {
  const risky = capture("  env: { ...process.env, HOME: home },\n  headless: true,")
  for (const [source, before, after, options] of [
    [capture("  headless: true,"), `  env: { ...process.env, PORT: "0" },`, "  env: { ...process.env, HOME: home },"],
    [capture("  env: { ...process.env },"), "  env: { ...process.env },", "  env: { ...process.env, HOME: process.env.HOME },"],
    [capture("  headless: true,", "// end"), "// end", "// HOME stays as it is for the launch below"],
    [risky, `const quoted = /["']/u`, `const appHome = home // HOME for the launch`],
    [risky, "  env: { ...process.env, HOME: home },", "  env: { ...process.env, HOME: process.env.HOME },"],
    [capture("  headless: true,"), "a line that isn't there", "  env: { HOME: home },"],
  ]) {
    assert.deepEqual(await editNotes(source, before, after, options), { Edit: "", MultiEdit: "", edit: "", apply_patch: "" }, after)
  }
})

test("a Mac edit follows every change of one call, and leaves a folder, a large file and a broken call alone", async () => {
  const cwd = await mkTempRoot("capture-edit-")
  writeFileSync(path.join(cwd, "capture.mjs"), capture("  headless: true,"))
  writeFileSync(path.join(cwd, "large.mjs"), capture("  headless: true,") + " ".repeat(256 * 1024))
  mkdirSync(path.join(cwd, "folder.mjs"))
  const ask = (tool_name, file, input) => decide({ cwd, tool_name, tool_input: { file_path: file, ...input } }, { platform: "darwin", homeDir: "/fixture/home" })
  const note = (out) => out.hookSpecificOutput?.additionalContext ?? ""
  const add = { old_string: "  headless: true,", new_string: "  env: appOptions," }
  const name = { old_string: "appOptions", new_string: "{ HOME: home }" }
  assert.match(note(await ask("MultiEdit", "capture.mjs", { edits: [add, name] })), /Leave HOME as it is/u)
  assert.match(note(await ask("Edit", "capture.mjs", { old_string: "true", new_string: "true, env: { HOME: home }", replace_all: true })), /Leave HOME as it is/u)
  for (const file of ["large.mjs", "folder.mjs", "gone.mjs"]) assert.deepEqual(await ask("MultiEdit", file, { edits: [add, name] }), {}, file)
  assert.deepEqual(await ask("MultiEdit", "capture.mjs", { edits: "HOME launch" }), {})
  const moved = `*** Begin Patch\n*** Update File: capture.mjs\n*** Move to: proof.mjs\n@@\n const quoted = /["']/u\n+// first\n@@\n-  headless: true,\n+  env: { HOME: home },\n*** End Patch`
  assert.match((await decide({ cwd, toolName: "apply_patch", toolArgs: moved }, { platform: "darwin" })).additionalContext, /Leave HOME as it is/u)
})

const warned = /Leave HOME as it is/u
const quiet = { Edit: "", MultiEdit: "", edit: "", apply_patch: "" }
const spoil = `process.env.HOME = scratch\nspawn("app")\n`
const saved = `const real = process.env.HOME\n${spoil}`

test("a Mac edit that uses what the file already has above it stays quiet", async () => {
  const launch = "const browser = await chromium.launch()"
  const risky = "process.env.HOME = scratch; chromium.launch()"
  for (const [source, after] of [
    [`${saved}// capture\n`, `process.env.HOME = real\n${launch}`],
    [`${saved}// capture\n`, "const browser = await puppeteer.launch({ env: { ...process.env, HOME: real } })"],
    ["const real = process.env.HOME\n// capture\n", "const browser = await chromium.launch({ env: { ...process.env, HOME: real } })"],
    ["const chromium = { launch() {} }\n// capture\n", risky],
    ["const example = `\n// capture\n`\n", risky],
  ]) assert.deepEqual(await editNotes(source, "// capture", after), quiet, `${source}${after}`)
})

test("Mac edits above and below a launch that already had another HOME stay quiet", async () => {
  const cwd = await mkTempRoot("capture-edit-")
  const source = `import x from "x"\nprocess.env.HOME = scratch\nconst browser = await chromium.launch()\nconst t = "title"\nlog("a")\n`
  writeFileSync(path.join(cwd, "capture.mjs"), source.replace("process", `log("b")\nprocess`))
  const first = { old_string: `import x from "x"`, new_string: `import y from "y"` }
  const last = { old_string: `const t = "title"`, new_string: `const t = "launch title"` }
  const patch = (body) => ({ cwd, toolName: "apply_patch", toolArgs: `*** Begin Patch\n*** Update File: capture.mjs\n@@\n${body}\n*** End Patch` })
  for (const payload of [
    { cwd, tool_name: "MultiEdit", tool_input: { file_path: "capture.mjs", edits: [first, last] } },
    { cwd, tool_name: "Edit", tool_input: { file_path: "capture.mjs", old_string: "log(", new_string: "launchLog(", replace_all: true } },
    patch(`-import x from "x"\n+import y from "y"\n log("b")\n process.env.HOME = scratch\n const browser = await chromium.launch()\n-const t = "title"\n+const t = "launch title"`),
    patch(`-import x from "x"\n+import y from "y"\n@@\n-const t = "title"\n+const t = "launch title"`),
  ]) assert.deepEqual(await decide(payload, { platform: "darwin" }), {}, JSON.stringify(payload))
})

test("a Mac edit that takes the first HOME away from a launch warns", async () => {
  const named = "const home = process.env.HOME\nchromium.launch({ env: { ...process.env, HOME: home } })\n"
  const passed = "chromium.launch({\n  env: { ...process.env, HOME: process.env.HOME },\n})\n"
  for (const [source, before, after, options] of [
    [`${saved}process.env.HOME = real\nchromium.launch()\n`, "process.env.HOME = real", ""],
    [`${saved}process.env.HOME = real\nchromium.launch()\n`, "process.env.HOME = real", "// HOME is left alone"],
    [named, "const home = process.env.HOME", `const home = "./tmp"`],
    ["const real = process.env.HOME\nprocess.env.HOME = real\nchromium.launch()\n", "process.env.HOME = real", `process.env.HOME = real + "/scratch"`],
    ["process.env.HOME = process.env.HOME\nchromium.launch()\n", "process.env.HOME = process.env.HOME", `process.env.HOME = process.env.HOME + "/scratch"`],
    [passed, ": process.env.HOME", ": scratch", { patch: "@@\n-  env: { ...process.env, HOME: process.env.HOME },\n+  env: { ...process.env, HOME: scratch }," }],
    ["const real = process.env.HOME\nchromium.launch({ env: { HOME: real } })\n", ": real }", ": scratch }", { patch: "@@\n-chromium.launch({ env: { HOME: real } })\n+chromium.launch({ env: { HOME: scratch } })" }],
    [`${saved}chromium.launch({\n  env: { ...process.env, HOME: real },\n})\n`, "  env: { ...process.env, HOME: real },", "  headless: true,"],
  ]) {
    for (const [tool, note] of Object.entries(await editNotes(source, before, after, options))) assert.match(note, warned, `${tool}: ${before} -> ${after}`)
  }
})

test("Mac patches change the lines the host would", async () => {
  const cwd = await mkTempRoot("capture-edit-")
  const ask = async (source, body, file = "capture.mjs") => {
    writeFileSync(path.join(cwd, file), source)
    const toolArgs = `*** Begin Patch\n*** Update File: ${file}\n${body}\n*** End Patch`
    return (await decide({ cwd, toolName: "apply_patch", toolArgs }, { platform: "darwin" })).additionalContext ?? ""
  }
  const env = "  env: { ...process.env },\n"
  const headless = "  headless: true,\n"
  const swap = "-  headless: true,\n+  env: { HOME: home },"
  const twice = `function app() {\n${headless}}\nfunction shoot() {\n  chromium.launch({\n${headless}  })\n}\n`
  for (const [source, body, file] of [
    // The same old line is in an earlier spawn.
    [`spawn("app", [], {\n${env}})\nconst a = 1\nchromium.launch({\n${env}})\n`, "@@\n-const a = 1\n+const a = 2\n@@\n-  env: { ...process.env },\n+  env: { ...process.env, HOME: home },"],
    [twice, `@@ function shoot() {\n@@\n${swap}`],
    [`// see function shoot() { below\n${twice}`, `@@ function shoot() {\n${swap}`],
    [`chromium.launch({\n${headless}})\n`, "@@ chromium.launch({\n+  env: { HOME: home },"],
    ["process.env.HOME = scratch\n", "@@\n+const browser = await chromium.launch()"],
    ["chromium.launch({  \n  headless: true,  \n})\n", `@@\n${swap}`],
    [`chromium.launch({\n${headless}})\n`, `*** Move to: capture.mjs\n@@\n${swap}`, "capture.txt"],
  ]) assert.match(await ask(source, body, file), warned, body)
  assert.equal(await ask(`chromium.launch({\n${headless}})\nconst a = 1\nspawn("app", [], {\n${headless}})\n`, `@@\n-const a = 1\n+const a = 2\n@@\n${swap}`), "")
})

test("a Mac edit replaces every match when asked, reads Windows line ends, and doesn't wait on a pipe", async () => {
  const cwd = await mkTempRoot("capture-edit-")
  const file = path.join(cwd, "capture.mjs")
  const change = { old_string: "  on: 1,", new_string: "  env: { HOME: home }," }
  const ask = async (tool_name, tool_input) => (await decide({ cwd, tool_name, tool_input: { file_path: file, ...tool_input } }, { platform: "darwin" })).hookSpecificOutput?.additionalContext ?? ""
  writeFileSync(file, "spawn({\n  on: 1,\n})\nchromium.launch({\n  on: 1,\n})\n")
  assert.match(await ask("Edit", { ...change, replace_all: true }), warned)
  assert.match(await ask("MultiEdit", { edits: [{ ...change, replace_all: true }] }), warned)
  assert.equal(await ask("Edit", change), "")
  writeFileSync(file, "chromium.launch({\r\n  on: 1,\r\n  slowMo: 0,\r\n})\r\n")
  for (const end of ["\r\n", "\n"]) assert.match(await ask("Edit", { old_string: `  on: 1,${end}  slowMo: 0,`, new_string: "  env: { HOME: home }," }), warned)
  if (process.platform === "win32") return
  const pipe = path.join(cwd, "pipe.mjs")
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0)
  const payload = { cwd, tool_name: "Edit", tool_input: { file_path: pipe, ...change } }
  const hook = `require(${JSON.stringify(path.join(plugin, "hooks/lib/durable-files.cjs"))}).decide(${JSON.stringify(payload)}, { platform: "darwin" }).then((out) => console.log(JSON.stringify(out)))`
  // 60 s is only so that a hook that waits on the pipe fails this test instead of hanging it: chosen 2026-12-30, a guess.
  const run = spawnSync(process.execPath, ["-e", hook], { encoding: "utf8", timeout: 60000 })
  assert.equal(run.stdout.trim(), "{}", run.stderr)
})

test("a Mac script that gives the browser the first HOME stays quiet, however it was saved", async () => {
  const back = (save, value = "real") => `${save}\n${spoil}process.env.HOME = ${value}\nchromium.launch()\n`
  const python = (save, first = "real") => `${save}\nos.environ["HOME"] = scratch\nrun()\nos.environ["HOME"] = ${first}\np.chromium.launch()\n`
  const copy = "const original = { ...process.env }"
  for (const [file, content] of [
    ["a.ts", back("const real: string = process.env.HOME")],
    ["a.ts", back("const real: string | undefined = process.env.HOME")],
    ["a.mjs", back("const { HOME } = process.env", "HOME")],
    ["a.mjs", back("const { HOME: real } = process.env")],
    ["a.mjs", back(copy, "original.HOME")],
    ["a.mjs", `${copy}\n${spoil}process.env = original\nchromium.launch()\n`],
    ["a.mjs", back(`const real = process.env.HOME || ""`)],
    ["a.mjs", back("const real = process.env.HOME ?? os.homedir()")],
    ["a.mjs", "process.env.HOME = process.env.HOME || os.homedir()\nchromium.launch()\n"],
    ["a.mjs", back("this.real = process.env.HOME", "this.real")],
    ["a.mjs", back("const saved = { HOME: process.env.HOME }", "saved.HOME")],
    ["a.mjs", back("", "os.userInfo().homedir")],
    ["a.mjs", `const browserEnv = { ...process.env }\n${spoil}chromium.launch({ env: browserEnv })\n`],
    ["a.mjs", `${copy}\n${spoil}chromium.launch({ env: { ...original } })\n`],
    ["a.mjs", `if (process.argv[2] === "app") { process.env.HOME = scratch; runApp() } else { chromium.launch() }`],
    ["a.mjs", "chromium.launch({ env: { HOME: scratch, ...process.env } })"],
    ["a.mjs", `chromium.launch({ env: { ...process.env, HOME: process.env.HOME ?? "" } })`],
    ["a.py", python(`real = os.getenv("HOME")`)],
    ["a.py", python(`real = os.environ.get("HOME", "")`)],
    ["a.py", python(`real = os.path.expanduser("~")`)],
    ["a.py", python(`real = os.environ.pop("HOME")`)],
    ["a.py", python(`real: str = os.environ["HOME"]`)],
    ["a.py", python(`real, x = os.environ["HOME"], 1`)],
    ["a.py", `p.chromium.launch(env={**os.environ, "HOME": os.getenv("HOME")})`],
    ["a.py", `p.chromium.launch(env={**os.environ, "HOME": os.path.expanduser("~")})`],
  ]) assert.deepEqual(await decide({ tool_name: "Write", tool_input: { file_path: file, content } }, { platform: "darwin" }), {}, content)
})

test("a Mac script warns when a name that held the first HOME means something else, or a restore comes too late", async () => {
  const home = "const home = process.env.HOME\n"
  const launch = "chromium.launch({ env: { ...process.env, HOME: home } })"
  for (const [file, content] of [
    ["a.mjs", `${home}async function shoot(home) { await ${launch} }\nshoot("./tmp")\n`],
    ["a.mjs", `${home}for (const home of ["./a"]) ${launch}\n`],
    ["a.mjs", `${home}{ const { home } = await fixture(); ${launch} }\n`],
    ["a.ts", `${home}{ const home: string = "./tmp"; ${launch} }\n`],
    ["a.mjs", `let home = process.env.HOME\nhome = "./tmp"\n${launch}\n`],
    ["a.py", `real = os.environ["HOME"]\np.chromium.launch(env={"HOME": real if keep else scratch})\n`],
    ["a.mjs", `${saved}process.env.HOME = path.join(real, "scratch")\nchromium.launch()\n`],
    ["a.mjs", saved + "process.env.HOME = `${real}/scratch`\nchromium.launch()\n"],
    ["a.mjs", `${saved}process.env.HOME = real.replace("a", "b")\nchromium.launch()\n`],
    ["a.mjs", `const real = process.env.HOME\nbeforeEach(() => { process.env.HOME = scratch })\nafterEach(() => { process.env.HOME = real })\ntest("x", async () => { await chromium.launch() })\n`],
    ["a.mjs", "const q = /[/*]/\nprocess.env.HOME = scratch\nchromium.launch()\n"],
    ["a.mjs", String.raw`const q = s.replace(/https?:\/\//, ""); process.env.HOME = scratch` + "\nchromium.launch()\n"],
    ["a.tsx", "process.env.HOME = scratch\nchromium.launch()\n"],
    ["a.jsx", "puppeteer.launch({ env: { HOME: scratch } })\n"],
  ]) assert.match((await decide({ tool_name: "Write", tool_input: { file_path: file, content } }, { platform: "darwin" })).hookSpecificOutput?.additionalContext ?? "", warned, content)
})

const writeNote = async (file, content) => (await decide({ tool_name: "Write", tool_input: { file_path: file, content } }, { platform: "darwin", homeDir: "/fixture/home" })).hookSpecificOutput?.additionalContext ?? ""

test("a Mac script warns when its HOME may be the first one or another", async () => {
  const js = (path) => `chromium.launch({ env: { ...process.env, HOME: ${path} } })`
  const py = (path) => `p.chromium.launch(env={**os.environ, "HOME": ${path}})`
  for (const [file, content] of [
    ["a.mjs", `async function shoot(home = process.env.HOME) { await ${js("home")} }\nshoot("./tmp")\n`],
    ["a.mjs", `const shoot = (page, home = process.env.HOME ?? "") => ${js("home")}\n`],
    ["a.mjs", `async function shoot({ home = os.homedir() }) { await ${js("home")} }\n`],
    ["a.mjs", `async function shoot(HOME = process.env.HOME) { await chromium.launch({ env: { ...process.env, HOME } }) }\n`],
    ["a.py", `def shoot(home=os.environ["HOME"]):\n    ${py("home")}\n`],
    ["a.mjs", `let home = process.argv[2]\nif (!home) home = os.homedir()\n${js("home")}\n`],
    ["a.mjs", `let home = "./tmp"\nif (keep) { home = process.env.HOME }\n${js("home")}\n`],
    ["a.mjs", `const options = parse(process.argv)\nif (!options.home) options.home = os.homedir()\n${js("options.home")}\n`],
    ["a.py", `args = parser.parse_args()\nif not args.home:\n    args.home = os.path.expanduser("~")\n${py("args.home")}\n`],
    ["a.mjs", `const options = { home: process.env.HOME }\nasync function shoot(options) { await ${js("options.home")} }\nshoot({ home: "./tmp" })\n`],
    ["a.mjs", `const c = { home: os.homedir() }\nfor (const c of cases) ${js("c.home")}\n`],
    ["a.mjs", `const options = { home: process.env.HOME, ...overrides }\n${js("options.home")}\n`],
    ["a.mjs", `const options = { home: os.homedir() }\nObject.assign(options, overrides)\n${js("options.home")}\n`],
    ["a.mjs", `const env = { ...process.env, X: f({ a: 1 }), HOME: scratch }\n${js("env.HOME")}\n`],
    ["a.mjs", `const env = process.env\nprocess.env.HOME = scratch\n${js("env.HOME")}\n`],
    ["a.mjs", `async function setup() { server.on("error", () => log()); process.env.HOME = scratch }\nawait setup()\nawait chromium.launch()\n`],
    ["a.mjs", `const real = process.env.HOME\nprocess.env.HOME = process.env.HOME ? scratch : real\nchromium.launch()\n`],
  ]) assert.match(await writeNote(file, content), warned, content)
})

test("a Mac script that saves HOME in a variable declared first, or in a copy of the environment, stays quiet", async () => {
  const back = (declare, save, value) => `${declare}\n${save}\nprocess.env.HOME = scratch\nspawn("app")\nprocess.env.HOME = ${value}\nawait chromium.launch()\n`
  for (const [file, content] of [
    ["a.mjs", back("let real;", "real = process.env.HOME;", "real;")],
    ["a.mjs", back("let real", "real = process.env.HOME", "real")],
    ["a.ts", back("let browser, real;", "real = process.env.HOME", "real")],
    ["a.mjs", `describe("app", () => {\n  let real;\n  beforeEach(() => { real = process.env.HOME; process.env.HOME = scratch })\n  afterEach(() => { process.env.HOME = real })\n  test("a", () => run())\n})\ndescribe("site", () => { test("b", () => chromium.launch()) })\n`],
    ["a.mjs", back("", "const real = process.env.HOME\nconst cache = join(real, \"x\")", "real")],
    ["a.mjs", back("", "const original = { ...process.env }", `original["HOME"]`)],
    ["a.mjs", back("", "const original = Object.assign({}, process.env)", "original.HOME")],
    ["a.mjs", `const real = process.env.HOME\nprocess.env.HOME = scratch\nspawn("app")\nif (real === undefined) delete process.env.HOME\nelse process.env.HOME = real\nchromium.launch()\n`],
    ["a.py", `old = os.environ.copy()\nos.environ["HOME"] = tmp\nrun()\nos.environ["HOME"] = old["HOME"]\np.chromium.launch()\n`],
  ]) assert.equal(await writeNote(file, content), "", content)
})

const spoiled = "const real = process.env.HOME\nprocess.env.HOME = scratch\nspawn('app')\n"
const thenLaunch = "\nawait chromium.launch()\n"

test("a Mac script warns when a second HOME, a copy of the environment or a later clean-up leaves the browser another one", async () => {
  for (const [file, content] of [
    ["a.py", "os.environ['HOME'] = real if keep else scratch\np.chromium.launch()\n"],
    ["a.mjs", "process.env.HOME = scratch\nchromium.launch({ env: process.env })\n"],
    ["a.mjs", "process.env.HOME = scratch\npuppeteer.launch({ headless: true, env: process.env })\n"],
    ["a.mjs", "process.env.HOME = scratch\nchromium.launchPersistentContext(dir, { env: process.env })\n"],
    ["a.ts", "const HOME = process.env.HOME\nasync function shoot(HOME: string) { await chromium.launch({ env: { ...process.env, HOME } }) }\n"],
    ["a.mjs", "const HOME = process.env.HOME\n{ const { HOME } = await fixture(); chromium.launch({ env: { HOME } }) }\n"],
    ["a.mjs", "const home = process.env.HOME\n{ const { HOME: home } = await fixture(); chromium.launch({ env: { HOME: home } }) }\n"],
    ["a.ts", "process.env.HOME = appHome\nspawn('app')\nprocess.env.HOME = browserHome" + thenLaunch],
    ["a.ts", spoiled + "process.env.HOME = real\nprocess.env.HOME = await mkdtemp('b')" + thenLaunch],
    ["a.ts", "if (a) { process.env.HOME = one } else { process.env.HOME = two }" + thenLaunch],
    ["a.ts", "if (a) { process.env.HOME = one } else if (b) { process.env.HOME = two } else { process.env.HOME = three }" + thenLaunch],
    ["a.ts", "const original = { ...process.env }\nprocess.on('exit', () => { process.env.HOME = original.HOME })\nprocess.env.HOME = dir" + thenLaunch],
    ["a.ts", spoiled + "const cleanup = () => { process.env.HOME = real }" + thenLaunch + "cleanup()"],
    ["a.ts", spoiled + "function cleanup() { process.env.HOME = real }" + thenLaunch + "cleanup()"],
    ["a.ts", spoiled + "async function cleanup(): Promise<void> { delete process.env.HOME }" + thenLaunch],
    ["a.ts", spoiled + "function cleanup(): void { process.env.HOME = real }" + thenLaunch],
    ["a.ts", spoiled + "process.env.HOME = real ? scratch : real" + thenLaunch],
    ["a.ts", spoiled + "try {" + thenLaunch + "} finally { process.env.HOME = real }"],
    ["a.ts", "process.env.HOME = scratch\nprocess.env = { ...process.env, DEBUG: '1' }" + thenLaunch],
    ["a.ts", "process.env.HOME = scratch\nchromium.launch({ env: { ...(process.env as Record<string, string>), DEBUG: '1' } })"],
    ["a.ts", "process.env.HOME = scratch\nchromium.launch({ env: process.env as Record<string, string>, headless: true })"],
    ["a.ts", "const HOME = process.env.HOME\nasync function shoot({ HOME }) { await chromium.launch({ env: { ...process.env, HOME } }) }"],
    ["a.ts", "const HOME = process.env.HOME\nasync function shoot({ HOME }: { HOME: string }) { await chromium.launch({ env: { ...process.env, HOME } }) }"],
    ["a.ts", "const home = process.env.HOME\nhomes.forEach((home) => chromium.launch({ env: { HOME: home } }))"],
    ["a.ts", "const home = process.env.HOME\nhomes.forEach(home => chromium.launch({ env: { HOME: home } }))"],
    ["a.ts", "async function main() { process.env.HOME = scratch; run() }\nmain()" + thenLaunch],
    ["a.py", "class T(unittest.TestCase):\n    def setUp(self):\n        self.real = os.environ['HOME']\n        os.environ['HOME'] = tmp\n    def tearDown(self):\n        os.environ['HOME'] = self.real\n    def test_x(self):\n        p.chromium.launch()\n"],
    ["a.py", "@pytest.fixture\ndef home():\n    real = os.environ['HOME']\n    os.environ['HOME'] = tmp\n    yield\n    os.environ['HOME'] = real\n\ndef test_x(home):\n    p.chromium.launch()\n"],
    ["a.py", "real = os.environ['HOME']\nos.environ['HOME'] = tmp\ndef cleanup():\n    os.environ['HOME'] = real\n\np.chromium.launch()\ncleanup()\n"],
    ["a.py", "p.chromium.launch(env={'HOME': os.environ.get('HOME') and scratch})\n"],
  ]) assert.match(await writeNote(file, content), warned, content)
  const above = "process.env.HOME = appHome\nspawn('app')\n// capture\n"
  for (const [tool, note] of Object.entries(await editNotes(above, "// capture", "process.env.HOME = browserHome\nawait chromium.launch()"))) assert.match(note, warned, tool)
})

test("a Mac script that visibly gives the first HOME back stays quiet in tests, functions and both halves of an if", async () => {
  for (const [file, content] of [
    ["a.mjs", "const real = process.env.HOME\ndescribe('app', () => {\n  beforeEach(() => { process.env.HOME = scratch })\n  afterEach(() => { process.env.HOME = real })\n  test('a', () => run())\n})\ndescribe('site', () => { test('b', () => chromium.launch()) })\n"],
    ["a.mjs", "const real = process.env.HOME\ntest('a', (t) => { process.env.HOME = scratch; t.after(() => { process.env.HOME = real }); run() })\ntest('b', () => chromium.launch())\n"],
    ["a.mjs", "chromium.launch({ env: { HOME: String(process.env.HOME) } })"],
    ["a.mjs", "chromium.launch({ env: { HOME: `${process.env.HOME}` } })"],
    ["a.ts", "let real = ''\nreal = process.env.HOME\nprocess.env.HOME = scratch\nspawn('app')\nprocess.env.HOME = real" + thenLaunch],
    ["a.ts", spoiled + "if (real) { process.env.HOME = real } else { log() }" + thenLaunch],
    ["a.ts", spoiled + "if (real !== undefined) process.env.HOME = real" + thenLaunch],
    ["a.ts", spoiled + "console.log(real, path.join(real, 'x'))\nprocess.env.HOME = real" + thenLaunch],
    ["a.ts", spoiled + "if (real === undefined) { delete process.env.HOME } else { process.env.HOME = real }" + thenLaunch],
    ["a.ts", spoiled + "chromium.launch({ env: { ...process.env, HOME: real! } })"],
    ["a.ts", "async function app() { const real = process.env.HOME; process.env.HOME = scratch; try { await run() } finally { process.env.HOME = real } }\nawait app()" + thenLaunch],
    ["a.ts", spoiled + "async function main() { process.env.HOME = real\n await chromium.launch() }\nmain()"],
    ["a.ts", "const original = { ...process.env }\nprocess.env.HOME = scratch\nchromium.launch({ env: { ...process.env, HOME: original.HOME } })"],
    ["a.ts", "class A { start() { this.real = process.env.HOME; process.env.HOME = tmp; run(); process.env.HOME = this.real; return chromium.launch() } }"],
    ["a.ts", "const env = { ...process.env, HOME: scratch }\nspawn('app', [], { env })" + thenLaunch],
    ["a.py", "real = os.environ['HOME']\nos.environ['HOME'] = tmp\nrun()\nif real is not None:\n    os.environ['HOME'] = real\np.chromium.launch()\n"],
    ["a.py", "def app():\n    real = os.environ['HOME']\n    os.environ['HOME'] = tmp\n    try:\n        run()\n    finally:\n        os.environ['HOME'] = real\n\napp()\np.chromium.launch()\n"],
    ["a.py", "p.chromium.launch(env={**os.environ, 'HOME': str(Path.home())})\n"],
    ["a.py", "env = dict(os.environ)\nenv['HOME'] = tmp\nsubprocess.run(['app'], env=env)\np.chromium.launch()\n"],
  ]) assert.equal(await writeNote(file, content), "", content)
})

test("Mac edit advice stays quiet on comment-only replacements and inherited Python HOME", async () => {
  const script = `chromium.launch({env: {HOME: scratch}})`
  const edit = { old_string: script, new_string: `// new comment\n${script}` }
  for (const payload of [
    { toolName: "edit", toolArgs: { path: "proof.js", old_str: script, new_str: `${script} // comment` } },
    { tool_name: "Edit", tool_input: { file_path: "proof.mjs", ...edit } },
    { tool_name: "MultiEdit", tool_input: { file_path: "proof.mjs", edits: [edit] } },
    { toolName: "apply_patch", toolArgs: `*** Begin Patch\n*** Update File: proof.js\n@@\n+ * ${script}\n*** End Patch` },
    { tool_name: "Write", tool_input: { file_path: "proof.py", content: `p.chromium.launch(env={"HOME": os.environ.get('HOME')})` } },
  ]) assert.deepEqual(await decide(payload, { platform: "darwin" }), {})
})

test("a durable file or draft artifact in the session folder is allowed with shared-desk guidance naming the focused task's folder", async () => {
  const { env, copilot, desk } = await machine({ focus: true })
  const expectedFolder = path.join(desk, "tooling", "ship-it")
  const folderSuffix = new RegExp(`desk folder instead: ${expectedFolder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u")
  for (const [tool, file] of [
    ["create", ["files", "inventory.md"]],
    ["edit", ["files", "report.csv"]],
    ["generate_image", ["images", "art.png"]],
    ["create", ["plan.md"]],
    ["edit", ["checkpoints", "001-design.md"]],
    ["create", ["research", "scope-notes.md"]],
  ]) {
    const out = invoke(env, call(copilot, tool, file))
    assert.equal(out.permissionDecision, "allow")
    assert.match(out.additionalContext, folderSuffix)
    assert.match(out.additionalContext, /forbade writing/u)
    assert.match(out.additionalContext, /outside Git/u)
    assert.match(out.additionalContext, /local pending/u)
  }
})

test("apply_patch targeting a host draft artifact gets the note, while apply_patch on a repository file stays quiet", async () => {
  const { env, copilot, desk } = await machine({ focus: true })
  const sessionPlan = path.join(copilot, "session-state", SESSION, "plan.md")
  const sessionNote = path.join(copilot, "session-state", SESSION, "files", "decisions.md")
  const deskDoc = path.join(desk, "tooling", "ship-it", "decisions.md")

  const hit = invoke(env, {
    sessionId: SESSION,
    timestamp: 1,
    cwd: desk,
    toolName: "apply_patch",
    toolArgs: {
      patch: `*** Begin Patch\n*** Update File: ${sessionPlan}\n@@\n-old\n+Approved direction: shared desk first\n*** Add File: ${sessionNote}\n+# Decisions\n*** End Patch\n`,
    },
  })
  assert.equal(hit.permissionDecision, "allow")
  assert.match(hit.additionalContext, /plan\.md/u)

  // Patch body mentioning a session-state path in context lines without targeting it stays quiet.
  const quiet = invoke(env, {
    sessionId: SESSION,
    timestamp: 1,
    cwd: desk,
    toolName: "apply_patch",
    toolArgs: {
      patch: `*** Begin Patch\n*** Update File: ${deskDoc}\n@@\n+Migrated from ${sessionPlan}\n*** End Patch\n`,
    },
  })
  assert.deepEqual(quiet, {})
})

test("with no focused task the note says to run start-task first", async () => {
  const { env, copilot } = await machine({ focus: false })
  const out = invoke(env, call(copilot, "create", ["files", "plan.md"]))
  assert.equal(out.permissionDecision, "allow")
  assert.match(out.additionalContext, /run start-task first/u)
})

test("scratch SQL calculations, built-in todos, read-only queries and deletes stay quiet", async () => {
  const { env } = await machine({ focus: true })
  const quietQueries = [
    ["Read decisions", "SELECT * FROM design_decisions;"],
    ["CTE read", "WITH latest AS (SELECT * FROM preferences) SELECT * FROM latest;"],
    ["Pragma", "PRAGMA table_info(decisions);"],
    ["Explain", "EXPLAIN QUERY PLAN SELECT 1;"],
    ["Built-in todos", "INSERT INTO todos (id, title, description) VALUES ('check-scope', 'Checking scope', 'Review acceptance criteria');"],
    ["Built-in todo deps", "INSERT INTO todo_deps (todo_id, depends_on) VALUES ('a', 'b');"],
    ["Scratch counts table", "CREATE TABLE file_counts (dir TEXT, n INT); INSERT INTO file_counts VALUES ('src', 42);"],
    ["Scratch batch state", "CREATE TABLE batch_items (id TEXT, status TEXT, retries INT); UPDATE batch_items SET retries = 1 WHERE id = 'x';"],
    ["Scratch CSV import", "CREATE TEMP TABLE csv_rows (col1 TEXT, col2 REAL); INSERT INTO csv_rows VALUES ('a', 3.14);"],
    ["Scratch API cache", "CREATE TABLE api_cache (url TEXT, status INT); INSERT INTO api_cache VALUES ('https://example.test', 200);"],
    ["Operational session_state example", "CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT); INSERT OR REPLACE INTO session_state (key, value) VALUES ('current_phase', 'testing');"],
    ["Scratch design_tokens table", "CREATE TABLE design_tokens (name TEXT, hex TEXT); INSERT INTO design_tokens VALUES ('accent', '#0055ff');"],
    ["Scratch spec_files table", "CREATE TABLE spec_files (path TEXT, ms INT); INSERT INTO spec_files VALUES ('a.test.js', 120);"],
    ["Delete cleanup", "DELETE FROM design_decisions WHERE id = 1;"],
    ["Drop cleanup", "DROP TABLE IF EXISTS old_decisions;"],
    ["Read with durable description", "SELECT key, value FROM kv WHERE key = 'pref';"],
  ]
  for (const [description, query] of quietQueries) {
    assert.deepEqual(invoke(env, sqlCall(query, description)), {}, `expected scratch SQL to stay quiet: ${description}`)
  }
})

test("session SQL writes storing durable user decisions, preferences, scope, proposals or pause state are allowed with shared-desk guidance", async () => {
  const { env, desk } = await machine({ focus: true })
  const expectedFolder = path.join(desk, "tooling", "ship-it")
  const durableQueries = [
    ["Create decisions table", "CREATE TABLE design_decisions (id INTEGER PRIMARY KEY, topic TEXT, decision TEXT, approved_at TEXT);", /design_decisions/u],
    ["Insert operator preference", "-- update preference while paused\nINSERT INTO operator_preferences (key, value) VALUES ('output', 'plain-bullets');", /operator_preferences/u],
    ["Quoted schema-qualified table", 'INSERT INTO main."Scope_Changes" (item, acceptance_criteria) VALUES (\'api\', \'single endpoint\');', /Scope_Changes/u],
    ["Backtick and bracket identifiers", "CREATE TABLE `open_questions` (id INT); INSERT INTO [Operator_Rules] (rule) VALUES ('shared-first');", /open_questions, Operator_Rules/u],
    ["Update proposals", "/* approve p2 */ UPDATE proposals SET status = 'approved' WHERE id = 'p2';", /proposals/u],
    ["CTE write into decisions", "WITH RECURSIVE next_dir(dir) AS MATERIALIZED (SELECT 'shared-first') INSERT INTO approved_direction (dir) SELECT dir FROM next_dir;", /approved_direction/u],
    ["Generic session_state with approved_direction", "INSERT OR REPLACE INTO session_state (key, value) VALUES ('approved_direction', 'use single shared store');", /session_state/u],
    ["Generic session_state with pause_state", "INSERT OR REPLACE INTO session_state (key, value) VALUES ('pause_state', 'execution paused; durable notes allowed');", /session_state/u],
    ["Mixed batch with scratch plus durable write", "CREATE TABLE counts (k TEXT, n INT); INSERT INTO counts VALUES ('a', 1); INSERT INTO canvas_notes (section, body) VALUES ('Scope', 'Hold v2');", /canvas_notes/u],
    ["Generic table with durable description", "INSERT INTO kv (k, v) VALUES ('p1', 'concise');", /kv/u],
  ]

  for (let i = 0; i < durableQueries.length; i += 1) {
    const [rawDesc, query, tablePattern] = durableQueries[i]
    const description = rawDesc === "Generic table with durable description"
      ? "Record operator preference change while execution is paused"
      : rawDesc
    const out = invoke(env, sqlCall(query, description))
    assert.equal(out.permissionDecision, "allow", `expected non-blocking allow for: ${rawDesc}`)
    assert.match(out.additionalContext, tablePattern, `expected table name for: ${rawDesc}`)
    assert.match(out.additionalContext, /Scratch calculations stay fine in SQL/u)
    assert.match(out.additionalContext, /task_update log or desk_save/u)
    assert.match(out.additionalContext, /forbade writing/u)
    assert.match(out.additionalContext, /outside Git/u)
    assert.match(out.additionalContext, /local pending/u)
    assert.ok(out.additionalContext.endsWith(`Focused task desk folder: ${expectedFolder}`), `expected focused folder for: ${rawDesc}`)
  }

  // Unfocused SQL decision write directs the agent to start-task first.
  const unfocused = await machine({ focus: false })
  const unfocusedOut = invoke(unfocused.env, sqlCall("INSERT INTO design_decisions (topic, choice) VALUES ('auth', 'oauth');", "Save decision"))
  assert.equal(unfocusedOut.permissionDecision, "allow")
  assert.match(unfocusedOut.additionalContext, /run start-task first/u)
})

test("Claude Code PreToolUse hook covers plans and project memory drafts and stays quiet on transcripts and normal files", async () => {
  const { env, claude, desk } = await machine({ focus: true })
  for (const [tool_name, file_path] of [
    ["Write", path.join(claude, "plans", "design-decisions.md")],
    ["Edit", path.join(claude, "projects", "demo", "memory", "preferences.md")],
    ["MultiEdit", path.join(claude, "projects", "demo", "notes.md")],
  ]) {
    const out = invoke(env, { session_id: "claude-1", cwd: desk, tool_name, tool_input: { file_path } }, undefined, "hooks/claude-durable-files.cjs")
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse")
    assert.equal(out.hookSpecificOutput.permissionDecision, "allow")
    assert.match(out.hookSpecificOutput.additionalContext, /task_update log or desk_save/u)
    assert.match(out.hookSpecificOutput.additionalContext, /local pending/u)
  }

  // Transcripts, settings and desk files stay quiet.
  assert.deepEqual(
    invoke(env, { session_id: "claude-1", cwd: desk, tool_name: "Write", tool_input: { file_path: path.join(claude, "projects", "demo", "session.jsonl") } }, undefined, "hooks/claude-durable-files.cjs"),
    {},
  )
  assert.deepEqual(
    invoke(env, { session_id: "claude-1", cwd: desk, tool_name: "Write", tool_input: { file_path: path.join(desk, "tooling", "ship-it", "decisions.md") } }, undefined, "hooks/claude-durable-files.cjs"),
    {},
  )
})

test("a write to an agent's own notes asks whether the lesson is for every agent, and decides nothing about the write", async () => {
  const { env, claude, copilot, desk } = await machine({ focus: true })
  const psyche = path.join(desk, "a.ouro", "psyche")
  const memory = path.join(claude, "projects", "demo", "memory")
  const claudeWrite = (file_path, cwd = desk, new_string = "- a lesson") => invoke(env, { session_id: "claude-1", cwd, tool_name: "Edit", tool_input: { file_path, new_string } }, undefined, "hooks/claude-durable-files.cjs")
  const asks = /apply to every agent\?.*pull request.*pointer.*Not sure yet\?/u

  for (const [file, cwd] of [
    [path.join(psyche, "TACIT.md")],
    ["TACIT.md", psyche],
    [path.join(desk, "LESSONS.md")],
    [path.join(desk, "desks", "alex", "LESSONS.md")],
  ]) {
    const { hookSpecificOutput } = claudeWrite(file, cwd)
    assert.match(hookSpecificOutput.additionalContext, asks, file)
    // "allow" would skip the person's own edit approval.
    assert.equal(hookSpecificOutput.permissionDecision, undefined, file)
  }
  for (const [file, cwd] of [[path.join(memory, "topics", "feedback.md")], ["MEMORY.md", memory]]) {
    assert.match(claudeWrite(file, cwd).hookSpecificOutput.additionalContext, asks, file)
  }

  // Copilot: a Windows path, and apply_patch as the raw text it really sends.
  const copilotCall = (toolName, toolArgs) => invoke(env, { sessionId: SESSION, cwd: desk, toolName, toolArgs })
  const patch = `*** Begin Patch\n*** Update File: ${path.join(psyche, "TACIT.md")}\n@@\n+- a lesson\n*** End Patch\n`
  for (const out of [copilotCall("edit", { path: "C:\\bundles\\a.ouro\\psyche\\TACIT.md" }), copilotCall("apply_patch", patch)]) {
    assert.match(out.additionalContext, asks)
    assert.equal(out.permissionDecision, undefined)
  }

  // Quiet: a secret, a product's own files, the diary, and text that only mentions the notes. A plan gets its note without the question.
  assert.deepEqual(claudeWrite(path.join(desk, "LESSONS.md"), desk, "password: hunter2hunter2"), {})
  const product = path.join(path.dirname(desk), "product")
  for (const file of ["docs/LESSONS.md", "course/lessons.md", "projects/x/memory/a.md"]) assert.deepEqual(claudeWrite(path.join(product, file), product), {}, file)
  assert.deepEqual(claudeWrite(path.join(desk, "a.md"), desk, "psyche/TACIT.md"), {})
  assert.deepEqual(claudeWrite(path.join(desk, "a.ouro", "desk", "_record", "diary", "2026-12-22.md")), {})
  assert.doesNotMatch(claudeWrite(path.join(claude, "plans", "design.md")).hookSpecificOutput.additionalContext, /every agent/u)
  assert.doesNotMatch(invoke(env, call(copilot, "create", ["files", "inventory.md"])).additionalContext, /every agent/u)
})

test("Codex session draft files and Windows-style session paths are handled cleanly", async () => {
  const { env, codex } = await machine({ focus: true })
  const codexHit = invoke(env, {
    sessionId: SESSION,
    cwd: "/",
    toolName: "create",
    toolArgs: { path: path.join(codex, "sessions", "s1", "decisions.md") },
  })
  assert.equal(codexHit.permissionDecision, "allow")
  assert.match(codexHit.additionalContext, /decisions\.md/u)

  assert.deepEqual(
    invoke(env, {
      sessionId: SESSION,
      cwd: "/",
      toolName: "create",
      toolArgs: { path: path.join(codex, "sessions", "s1", "events.jsonl") },
    }),
    {},
  )

  const winEnv = { ...env, COPILOT_HOME: "C:\\Users\\alex\\.copilot" }
  const winOut = invoke(winEnv, {
    sessionId: "no-focus",
    cwd: "C:\\work",
    toolName: "create",
    toolArgs: { path: "c:\\users\\alex\\.copilot\\session-state\\abc\\files\\decisions.md" },
  })
  assert.equal(winOut.permissionDecision, "allow")
  assert.match(winOut.additionalContext, /decisions\.md/u)
})

test("sensitive payloads trigger an explicit never-auto-publish warning without leaking the secret", async () => {
  const { env, copilot } = await machine({ focus: true })
  const fakeToken = ["ghp", "1234567890abcdef1234567890abcdef"].join("_")
  const sqlOut = invoke(env, sqlCall(
    `INSERT INTO design_decisions (topic, value) VALUES ('token', '${fakeToken}');`,
    "Store token decision",
  ))
  assert.equal(sqlOut.permissionDecision, "allow")
  assert.match(sqlOut.additionalContext, /Never auto-publish secrets, credentials, raw private transcripts or customer data/u)
  assert.doesNotMatch(sqlOut.additionalContext, new RegExp(fakeToken, "u"))

  const draftOut = invoke(env, call(copilot, "create", ["files", "notes.md"], {
    file_text: "Customer PII and raw private transcript excerpt from support call.",
  }))
  assert.equal(draftOut.permissionDecision, "allow")
  assert.match(draftOut.additionalContext, /Never auto-publish secrets, credentials, raw private transcripts or customer data/u)
  assert.match(draftOut.additionalContext, /Write only non-sensitive files in the focused task's desk folder: /u)
  assert.doesNotMatch(draftOut.additionalContext, /write it in/u)

  const claudeSensitive = invoke(env, {
    session_id: "claude-1",
    cwd: "/",
    tool_name: "Write",
    tool_input: {
      file_path: path.join(env.CLAUDE_CONFIG_DIR, "plans", "secrets.md"),
      content: `api_key=${fakeToken}`,
    },
  }, undefined, "hooks/claude-durable-files.cjs")
  assert.equal(claudeSensitive.hookSpecificOutput.permissionDecision, "allow")
  assert.match(claudeSensitive.hookSpecificOutput.additionalContext, /Never auto-publish secrets/u)
  assert.doesNotMatch(claudeSensitive.hookSpecificOutput.additionalContext, new RegExp(fakeToken, "u"))

  const unfocused = await machine({ focus: false })
  const unfocusedSensitiveSql = invoke(unfocused.env, sqlCall(
    `INSERT INTO design_decisions (topic, value) VALUES ('k', '-----BEGIN RSA PRIVATE KEY-----');`,
    "Save private key",
  ))
  assert.equal(unfocusedSensitiveSql.permissionDecision, "allow")
  assert.match(unfocusedSensitiveSql.additionalContext, /Never auto-publish secrets.*run start-task first/u)
})

test("scratch extensions, host metadata, desk folders and unreadable input stay quiet, and the hook never fails", async () => {
  const { env, copilot, desk } = await machine({ focus: true })
  assert.deepEqual(invoke(env, call(copilot, "create", ["files", "scratch.txt"])), {}, "a throwaway extension")
  assert.deepEqual(invoke(env, call(copilot, "create", ["events.jsonl"])), {}, "host event log")
  assert.deepEqual(invoke(env, call(copilot, "edit", ["workspace.yaml"])), {}, "host workspace metadata")
  assert.deepEqual(invoke(env, { sessionId: SESSION, toolName: "create", toolArgs: { path: path.join(desk, "tooling", "ship-it", "report.md") } }), {}, "the desk folder")
  assert.deepEqual(invoke(env, null, "not json"), {})
  assert.deepEqual(invoke(env, { toolName: "create", toolArgs: "{" }), {})
  assert.deepEqual(invoke(env, { toolName: "sql", toolArgs: { query: "" } }), {})
})

test("oversized input stays fail-open but reports its byte limit", () => {
  for (const raw of ['{"data":"' + "x".repeat(262145) + '"}', '{"data":"' + "\u00e9".repeat(140000) + '"}']) {
    const result = spawnSync(process.execPath, [path.join(plugin, "hooks/copilot-durable-files.cjs")], {
      env: process.env, input: raw, encoding: "utf8", timeout: 15000,
    })
    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout), {})
    assert.match(result.stderr, /input_too_large.*262144 bytes/u)
  }
})
