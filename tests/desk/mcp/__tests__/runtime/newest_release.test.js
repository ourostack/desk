// Desk's tools load the newest release at session start: how the copy is fetched and kept, when the step stands down, and what a cached fallback says.
import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { PassThrough } from "node:stream"
import { gzipSync } from "node:zlib"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import { removeTreeSync } from "../_remove_tree.js"
import { checkStaleDesk } from "../../../../../plugins/desk/mcp/src/runtime/stale-desk.js"
import { ensureNewestRelease, extractRelease, findNewerReleaseScript, healReleaseCopies, newestReleaseLine, tarFiles } from "../../../../../plugins/desk/mcp/src/runtime/newest-release.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { mkTempRoot } from "../_temp_roots.js"
import { mkFakeRealRoot } from "../_fake_real_root.js"
import { idleSearchEngine } from "./_in_process_desk.js"
import { osEnv } from "../_os_env.js"

// A tar with ustar headers; a name over 100 characters goes in a pax header the way git archive writes it, and `prefix` fills the ustar prefix field.
function tarOf(files, { end = true, types = {}, prefixes = {} } = {}) {
  const blocks = []
  const header = (name, size, type, prefix = "") => {
    const block = Buffer.alloc(512)
    block.write(name.slice(0, 100), 0)
    block.write("0000644\0", 100)
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124)
    block.write(type, 156)
    block.write("ustar\0", 257)
    block.write(prefix, 345)
    return block
  }
  const body = (data) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    if (name.length > 100) {
      const rest = ` path=${name}\n`
      let length = rest.length + 1
      while (String(length).length + rest.length !== length) length = String(length).length + rest.length
      const pax = Buffer.from(`${length}${rest}`)
      blocks.push(header("pax", pax.length, "x"), body(pax))
    }
    blocks.push(header(name, data.length, types[name] ?? "0", prefixes[name]), body(data))
  }
  if (end) blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

const top = "ourostack-desk-abc123"
const longDir = `${"deep/".repeat(22)}file.js`
function release(version, extra = {}) {
  return {
    [`${top}/plugins/desk/plugin.json`]: JSON.stringify({ name: "desk", version }),
    [`${top}/plugins/desk/mcp/index.js`]: "// server\n",
    [`${top}/plugins/desk/mcp/src/${longDir}`]: "// long path\n",
    [`${top}/plugins/desk/skills/x/SKILL.md`]: "skill",
    [`${top}/plugins/desk/migrations/02-tidy-desk.md`]: "migration",
    [`${top}/README.md`]: "readme",
    [`${top}/plugins/desk/mcp/../../escape.txt`]: "escape",
    [`${top}/plugins/desk/mcp/c:/drive.txt`]: "drive",
    ...extra,
  }
}

// An Agency session on the release channel, with its caches under one temp root.
async function install(prefix) {
  const base = await mkTempRoot(prefix)
  const pluginRoot = path.join(base, ".local", "agency", "plugins", "sessions", "agency-plugin-x", "desk")
  mkdirSync(pluginRoot, { recursive: true })
  const env = osEnv({ HOME: base, XDG_CACHE_HOME: path.join(base, "cache"), XDG_STATE_HOME: path.join(base, "state"), AGENCY_ENGINE: "copilot", AGENCY_SESSION_ID: "s" })
  return { base, pluginRoot, env, copiesDir: path.join(base, "cache", "ouroboros-skills", "desk", "release-copies") }
}

const bytes = (buffer) => ({ ok: true, status: 200, arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length) })

// A GitHub that serves the release branch's plugin.json and tarball.
function github(version, { tarball = () => gzipSync(tarOf(release(version))), manifest = () => JSON.stringify({ version }) } = {}) {
  const seen = []
  const fetchFn = async (url, { signal } = {}) => {
    seen.push(url)
    if (url.endsWith("plugin.json")) return { ok: true, status: 200, text: async () => manifest() }
    const answer = await tarball(signal)
    return answer.ok === undefined ? bytes(answer) : answer
  }
  return { fetchFn, seen, tarballs: () => seen.filter((url) => !url.endsWith("plugin.json")).length }
}

test("a release tarball extracts the plugin manifest and the server, and the files hooks and skills read, nothing outside them", async () => {
  const dir = path.join(await mkTempRoot("newest-extract-"), "copy")
  mkdirSync(dir)
  const version = extractRelease({ tar: tarOf(release("3.2.117")), dir })
  assert.equal(version, "3.2.117")
  assert.equal(readFileSync(path.join(dir, "mcp", "src", ...Array(22).fill("deep"), "file.js"), "utf8"), "// long path\n", "a pax long name is read")
  assert.equal(readFileSync(path.join(dir, "skills", "x", "SKILL.md"), "utf8"), "skill", "skills are kept for the hooks that read them on demand")
  assert.equal(readFileSync(path.join(dir, "migrations", "02-tidy-desk.md"), "utf8"), "migration", "the migrations the copy's own runner and boot name are kept")
  assert.equal(existsSync(path.join(path.dirname(dir), "escape.txt")), false, "a path that climbs out is never written")
  assert.equal(existsSync(path.join(dir, "README.md")), false)
})

test("the tar reader joins a ustar prefix, skips what is not a regular file and a pax record with no path, and refuses a damaged archive", () => {
  const exact = "n".repeat(100)
  const files = { "a.txt": "a", "dir/": "", "b.txt": "b", "c.txt": "c", [exact]: "e" }
  const names = [...tarFiles(tarOf(files, { prefixes: { "a.txt": "pre/fix" }, types: { "dir/": "5" } }))].map(({ name }) => name)
  assert.deepEqual(names, ["pre/fix/a.txt", "b.txt", "c.txt", exact])
  const noEnd = [...tarFiles(tarOf({ "x.txt": "x" }, { end: false }))].map(({ name }) => name)
  assert.deepEqual(noEnd, ["x.txt"], "an archive with no end marker ends where its data does")
  const odd = [...tarFiles(tarOf({ [`${"p/".repeat(60)}odd.txt`]: "odd" }, {}))]
  assert.equal(odd.length, 1)
  const noPath = tarOf({ pax: "no path here\n" }, { types: { pax: "x" } })
  assert.deepEqual([...tarFiles(noPath)], [])
  const truncated = tarOf({ "a.txt": "a".repeat(2000) }).subarray(0, 1100)
  assert.throws(() => [...tarFiles(truncated)], /the archive is damaged/u)
  const badSize = Buffer.alloc(1024)
  badSize.write("zzzzzzzzzzz\0", 124)
  badSize.write("0", 156)
  assert.throws(() => [...tarFiles(badSize)], /the archive is damaged/u)
})

test("a download that is not a Desk release, or is larger than a copy may be, is refused", async () => {
  const dir = path.join(await mkTempRoot("newest-refuse-"), "copy")
  mkdirSync(dir)
  assert.throws(() => extractRelease({ tar: tarOf({ [`${top}/plugins/desk/plugin.json`]: JSON.stringify({ version: "3.2.117" }) }), dir }), /not a Desk release/u)
  assert.throws(() => extractRelease({ tar: tarOf({ [`${top}/plugins/desk/plugin.json`]: JSON.stringify({ version: "latest" }), [`${top}/plugins/desk/mcp/index.js`]: "x" }), dir }), /not a Desk release/u)
  assert.throws(() => extractRelease({ tar: tarOf({ [`${top}/plugins/desk/mcp/big.bin`]: Buffer.alloc(61 * 1024 * 1024) }), dir }), /larger than a copy may be/u)
})

test("an install on the release channel loads the newer release's copy once, keeps only the newest few and cleans up", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-loaded-")
  const gh = github("3.2.117")
  const options = { env, pluginRoot, running: "3.2.116", fetchFn: gh.fetchFn, copiesDir }
  for (const old of ["3.2.100", "3.2.101", "3.2.102"]) {
    mkdirSync(path.join(copiesDir, old), { recursive: true })
    const when = new Date(Date.now() - 1000 * (200 - Number(old.slice(-1))))
    utimesSync(path.join(copiesDir, old), when, when)
  }
  const first = await ensureNewestRelease(options)
  assert.equal(first.state, "loaded")
  assert.equal(first.latest, "3.2.117")
  assert.equal(first.mcpRoot, path.join(copiesDir, "3.2.117", "mcp"))
  assert.equal(readFileSync(path.join(first.mcpRoot, "index.js"), "utf8"), "// server\n")
  assert.equal(existsSync(path.join(copiesDir, "3.2.117", "README.md")), false, "only what the server, hooks and skills read is kept")
  assert.deepEqual(readdirSync(copiesDir).sort(), ["3.2.101", "3.2.102", "3.2.117"].filter((name) => name !== "3.2.101" || true).slice(0, 3).sort(), "the oldest copy is pruned and no staging is left")
  const second = await ensureNewestRelease(options)
  assert.equal(second.state, "loaded")
  assert.equal(gh.tarballs(), 1, "the second start reuses the copy and downloads nothing")
  assert.match(newestReleaseLine(first), /^Desk's tools run 3\.2\.117, the newest release; this session's skill list, skill descriptions, agents and tool descriptions come from the 3\.2\.116 copy/u)
})

test("a serving copy whose version cannot be read is replaced by the newest release, and is never blamed on the channel", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-unreadable-serving-")
  for (const running of [null, undefined, ""]) {
    const result = await ensureNewestRelease({ env, pluginRoot, running, fetchFn: github("3.2.117").fetchFn, copiesDir })
    assert.equal(result.state, "loaded", `running ${JSON.stringify(running)}`)
    assert.equal(result.latest, "3.2.117")
    assert.equal(result.mcpRoot, path.join(copiesDir, "3.2.117", "mcp"))
  }
  const unreadableChannel = await ensureNewestRelease({ env, pluginRoot, running: null, fetchFn: github("banana").fetchFn, copiesDir })
  assert.equal(unreadableChannel.state, "fell_back")
  assert.equal(unreadableChannel.reason, "the release channel's version was not readable")
})

test("the outcome sentence names a serving copy whose version is unreadable without inventing one", () => {
  for (const running of [null, undefined, ""]) {
    const loaded = newestReleaseLine({ state: "loaded", running, latest: "3.2.117" })
    assert.match(loaded, /^Desk's tools run 3\.2\.117, the newest release; .* come from the copy Agency cached, whose version could not be read, and refresh when the Copilot app restarts\.$/u)
    assert.doesNotMatch(loaded, /null|undefined/u)
    const kept = newestReleaseLine({ state: "fell_back", running, latest: "3.2.117", reason: "the download failed (HTTP 503)" })
    assert.equal(kept, "Desk's tools run the cached copy (its version could not be read), though the newest release is 3.2.117: the download failed (HTTP 503). The next session start tries again.")
  }
})

test("a serving plugin manifest that goes absent is recovered on the next call: the real preparation loads the release, the next call serves it and identity reads its version", async () => {
  const { base, pluginRoot: agencyRoot, env: agencyEnv, copiesDir } = await install("newest-serving-absent-")
  const servingDir = path.join(base, "serving")
  mkdirSync(servingDir, { recursive: true })
  writeFileSync(path.join(servingDir, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.116" }))
  const runtimeNamed = (name, copy) => ({
    _deskRuntime: { plugin_root: copy, source_mirror_path: path.join(copy, "mirror", `${name}-hash`), loaded_from_source_mirror: true },
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ served_by: name }) }] }),
    createSearchEngine: () => idleSearchEngine(),
  })
  const gh = github("3.2.117")
  const prepared = []
  const input = new PassThrough()
  const handle = await main({
    argv: ["--root", base], env: osEnv({ HOME: base, DESK_RUNTIME_REFRESH_MINUTES: "0.0001" }), cwd: base, homeDir: base, stateHome: path.join(base, "state"),
    input, output: new PassThrough(), stderr: { write() { return true } },
    admissionKickoffMs: 0, runtimeInspector: null, readinessPolicy: { semantic: "unsupported" },
    offload: async (job) => resolveAdmissionInputs(job.input),
    // A readable serving version is stubbed as current; for the unreadable (null) one the real ensureNewestRelease runs, with only the Agency install, the release channel's network and the copies folder as stand-ins.
    newestRelease: async ({ running, ...rest }) => {
      if (running !== null) return { state: "current", running, latest: running }
      const result = await ensureNewestRelease({ ...rest, running, env: agencyEnv, pluginRoot: agencyRoot, fetchFn: gh.fetchFn, copiesDir })
      prepared.push(result)
      return result
    },
    runtimeImporter: async ({ mcpRoot }) => runtimeNamed(mcpRoot.startsWith(copiesDir) ? "newer" : "older", mcpRoot.startsWith(copiesDir) ? path.resolve(mcpRoot, "..") : servingDir),
  })
  try {
    const status = async () => JSON.parse((await handle.session.callTool({ name: "desk_status", input: { detail: true } })).content[0].text).runtime
    const until = async (read) => {
      for (let tries = 0; tries < 600; tries += 1) {
        const value = await read()
        if (value) return value
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.fail("timed out")
    }
    await until(() => handle.admission.snapshot().state === "ready")
    assert.equal((await status()).plugin.version, "3.2.116")
    removeTreeSync(path.join(servingDir, "plugin.json"))
    const doctorMissing = JSON.parse((await handle.session.callTool({ name: "desk_doctor", input: {} })).content[0].text)
    assert.equal(doctorMissing.runtime.plugin.version, "3.2.116", "doctor keeps the loaded version instead of returning null")
    assert.equal(doctorMissing.runtime.plugin_manifest, "missing")
    const swapped = await until(async () => {
      const runtime = await status()
      return runtime.swapped_at === undefined ? null : runtime
    })
    assert.equal(prepared[0].state, "loaded", "an unreadable serving version is not reported as an unreadable release channel")
    assert.equal(swapped.plugin.version, "3.2.117")
    assert.equal(swapped.from, "3.2.116")
    assert.equal(swapped.plugin_manifest, undefined)
    assert.equal(JSON.parse((await handle.session.callTool({ name: "desk_search", input: { query: "x" } })).content[0].text).served_by, "newer")
  } finally {
    input.end()
    await handle.closed
  }
})

test("when the serving manifest is gone and the release channel is unreachable, ensureNewestRelease hands off to a surviving verified copy on disk or falls back cleanly", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-offline-surviving-")
  const offline = async () => { throw new Error("network down") }
  // With no copies folder at all, offline falls back cleanly.
  const empty = await ensureNewestRelease({ env, pluginRoot, running: null, fetchFn: offline, copiesDir })
  assert.equal(empty.state, "fell_back")
  assert.match(empty.reason, /could not read the release channel's version/u)

  // With only a damaged copy, offline still falls back cleanly.
  const damaged = path.join(copiesDir, "3.2.120")
  mkdirSync(path.join(damaged, "mcp"), { recursive: true })
  writeFileSync(path.join(damaged, ".complete.json"), JSON.stringify({ version: "3.2.120" }))
  const damagedOnly = await ensureNewestRelease({ env, pluginRoot, running: null, fetchFn: offline, copiesDir })
  assert.equal(damagedOnly.state, "fell_back")

  // With a verified older surviving copy beside the damaged one, offline hands off to the verified copy.
  const surviving = path.join(copiesDir, "3.2.119")
  mkdirSync(path.join(surviving, "mcp"), { recursive: true })
  writeFileSync(path.join(surviving, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.119" }))
  writeFileSync(path.join(surviving, "mcp", "index.js"), "// server\n")
  writeFileSync(path.join(surviving, ".complete.json"), JSON.stringify({ version: "3.2.119" }))
  const recovered = await ensureNewestRelease({ env, pluginRoot, running: null, fetchFn: offline, copiesDir })
  assert.equal(recovered.state, "loaded")
  assert.equal(recovered.latest, "3.2.119")
  assert.equal(recovered.mcpRoot, path.join(surviving, "mcp"))
})

test("a cached release copy whose plugin.json or mcp/index.js is missing, corrupt, mismatched, or unreadable is re-downloaded", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-damaged-copy-")
  const copy = path.join(copiesDir, "3.2.117")
  const seed = ({ manifest, index = "// stale\n" }) => {
    removeTreeSync(copy)
    mkdirSync(path.join(copy, "mcp"), { recursive: true })
    writeFileSync(path.join(copy, ".complete.json"), JSON.stringify({ version: "3.2.117" }))
    if (index !== null) writeFileSync(path.join(copy, "mcp", "index.js"), index)
    if (manifest !== undefined) writeFileSync(path.join(copy, "plugin.json"), manifest)
  }
  const cases = [
    ["absent plugin.json", () => seed({ manifest: undefined })],
    ["malformed plugin.json", () => seed({ manifest: "{truncated" })],
    ["mismatched plugin.json version", () => seed({ manifest: JSON.stringify({ version: "3.2.999" }) })],
    ["absent mcp/index.js", () => seed({ manifest: JSON.stringify({ version: "3.2.117" }), index: null })],
  ]
  if (process.platform !== "win32") {
    cases.push(["dangling symlink plugin.json", () => {
      seed({ manifest: undefined })
      symlinkSync(path.join(copy, "nowhere"), path.join(copy, "plugin.json"))
    }])
    if (process.getuid?.() !== 0) {
      cases.push(["unreadable plugin.json (EACCES)", () => {
        seed({ manifest: JSON.stringify({ version: "3.2.117" }) })
        chmodSync(path.join(copy, "plugin.json"), 0o000)
      }])
    }
  }
  for (const [label, corrupt] of cases) {
    corrupt()
    const gh = github("3.2.117")
    try {
      const result = await ensureNewestRelease({ env, pluginRoot, running: null, fetchFn: gh.fetchFn, copiesDir })
      assert.equal(result.state, "loaded", label)
      assert.equal(result.latest, "3.2.117", label)
      assert.equal(gh.tarballs(), 1, `${label}: re-downloaded instead of reusing damaged copy`)
      assert.equal(JSON.parse(readFileSync(path.join(copy, "plugin.json"), "utf8")).version, "3.2.117", label)
      assert.equal(readFileSync(path.join(copy, "mcp", "index.js"), "utf8"), "// server\n", label)
    } finally {
      try { chmodSync(path.join(copy, "plugin.json"), 0o644) } catch { /* already replaced or absent */ }
    }
  }
})

test("a serving release copy at the latest version recovers automatically when its plugin.json vanishes or its folder is pruned, without looping", async () => {
  const { base, pluginRoot: agencyRoot, env: agencyEnv, copiesDir } = await install("newest-same-version-recover-")
  const copyDir = path.join(copiesDir, "3.2.117")
  mkdirSync(path.join(copyDir, "mcp"), { recursive: true })
  writeFileSync(path.join(copyDir, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.117" }))
  writeFileSync(path.join(copyDir, "mcp", "index.js"), "// initial\n")
  writeFileSync(path.join(copyDir, ".complete.json"), JSON.stringify({ version: "3.2.117" }))
  let generation = 0
  const runtimeNamed = (name, copy) => ({
    _deskRuntime: { plugin_root: copy, source_mirror_path: path.join(copy, "mirror", `${name}-hash`), loaded_from_source_mirror: true },
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ served_by: name }) }] }),
    createSearchEngine: () => idleSearchEngine(),
  })
  const gh = github("3.2.117")
  const input = new PassThrough()
  const handle = await main({
    argv: ["--root", base], env: osEnv({ HOME: base, DESK_RUNTIME_REFRESH_MINUTES: "0.0001" }), cwd: base, homeDir: base, stateHome: path.join(base, "state"),
    input, output: new PassThrough(), stderr: { write() { return true } },
    admissionKickoffMs: 0, runtimeInspector: null, readinessPolicy: { semantic: "unsupported" },
    offload: async (job) => resolveAdmissionInputs(job.input),
    newestRelease: async ({ running, ...rest }) => ensureNewestRelease({ ...rest, running, env: agencyEnv, pluginRoot: agencyRoot, fetchFn: gh.fetchFn, copiesDir }),
    runtimeImporter: async () => {
      generation += 1
      return runtimeNamed(`gen-${generation}`, copyDir)
    },
  })
  try {
    const status = async () => JSON.parse((await handle.session.callTool({ name: "desk_status", input: { detail: true } })).content[0].text).runtime
    const until = async (read) => {
      for (let tries = 0; tries < 600; tries += 1) {
        const value = await read()
        if (value) return value
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.fail("timed out")
    }
    await until(() => handle.admission.snapshot().state === "ready")
    assert.equal((await status()).plugin.version, "3.2.117")
    assert.equal(gh.tarballs(), 0)

    // Case 1: plugin.json disappears while .complete.json stays at the latest version.
    removeTreeSync(path.join(copyDir, "plugin.json"))
    const healed = await until(async () => {
      const runtime = await status()
      return runtime.swapped_at !== undefined && runtime.plugin.version === "3.2.117" ? runtime : null
    })
    assert.equal(gh.tarballs(), 1)
    assert.equal(readFileSync(path.join(copyDir, "mcp", "index.js"), "utf8"), "// server\n")
    assert.equal(JSON.parse((await handle.session.callTool({ name: "desk_search", input: { query: "x" } })).content[0].text).served_by, "gen-2")
    // Subsequent check settles to current instead of looping.
    const settled = await until(async () => {
      const runtime = await status()
      return runtime.refresh?.state === "current" ? runtime : null
    })
    assert.equal(settled.plugin.version, "3.2.117")
    assert.equal(gh.tarballs(), 1)

    // Case 2: the entire serving release-copy folder is pruned mid-session.
    const firstSwapAt = healed.swapped_at
    removeTreeSync(copyDir)
    const recovered = await until(async () => {
      const runtime = await status()
      return runtime.swapped_at !== firstSwapAt && runtime.plugin.version === "3.2.117" ? runtime : null
    })
    assert.equal(recovered.plugin.version, "3.2.117")
    assert.equal(gh.tarballs(), 2)
    assert.equal(JSON.parse((await handle.session.callTool({ name: "desk_search", input: { query: "x" } })).content[0].text).served_by, "gen-3")
  } finally {
    input.end()
    await handle.closed
  }
})

test("pruning tolerates a copy it cannot read", async (t) => {
  if (process.platform === "win32") return t.skip("a dangling link needs privileges on Windows")
  const { pluginRoot, env, copiesDir } = await install("newest-prune-")
  mkdirSync(copiesDir, { recursive: true })
  symlinkSync(path.join(copiesDir, "nowhere"), path.join(copiesDir, "3.2.50"))
  const result = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117").fetchFn, copiesDir })
  assert.equal(result.state, "loaded", "the copy is complete even though pruning could not finish")
})

test("without a copies folder named, the cache folder from the environment, or the home folder, is used", async () => {
  const { pluginRoot, env, base } = await install("newest-default-dir-")
  const viaXdg = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117").fetchFn, homeDir: base })
  assert.equal(viaXdg.mcpRoot, path.join(base, "cache", "ouroboros-skills", "desk", "release-copies", "3.2.117", "mcp"))
  const { XDG_CACHE_HOME: _x, HOME: _h, ...bare } = env
  const viaHome = await ensureNewestRelease({ env: bare, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117").fetchFn, homeDir: base })
  assert.equal(viaHome.mcpRoot, path.join(base, ".cache", "ouroboros-skills", "desk", "release-copies", "3.2.117", "mcp"))
  const viaEnvHome = await ensureNewestRelease({ env: { ...bare, HOME: base }, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117").fetchFn })
  assert.equal(viaEnvHome.state, "loaded")
})

test("nothing is fetched when the running copy is the newest, or when this is not Agency's release channel", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-current-")
  const gh = github("3.2.116")
  assert.deepEqual(await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: gh.fetchFn, copiesDir }), { state: "current", running: "3.2.116", latest: "3.2.116" })
  assert.equal(gh.tarballs(), 0)
  const others = [
    [osEnv({ HOME: env.HOME }), path.join(env.HOME, "plugin"), "not an Agency install on the release channel"],
    [{ ...env, DESK_NEWEST_RELEASE: "0" }, pluginRoot, "DESK_NEWEST_RELEASE=0"],
    [{ ...env, DESK_FACTORY_HEADLESS: "1" }, pluginRoot, "a headless evaluator"],
  ]
  for (const [otherEnv, root, reason] of others) {
    assert.deepEqual(await ensureNewestRelease({ env: otherEnv, pluginRoot: root, running: "3.2.100", fetchFn: github("3.2.117").fetchFn, copiesDir }), { state: "not_applicable", reason })
  }
  assert.deepEqual(await ensureNewestRelease({ env, pluginRoot, running: "3.2.100", copiesDir }), { state: "not_applicable", reason: "a test run" })
  assert.equal((await ensureNewestRelease({ env: { ...env, DESK_FACTORY_HEADLESS: "0" }, pluginRoot, running: "3.2.116", fetchFn: gh.fetchFn, copiesDir })).state, "current")
})

test("a download that outlasts the budget, fails, or is not a release falls back to the cached copy and says which version that is", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-slow-")
  const hangs = github("3.2.117", {
    tarball: (signal) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })),
  })
  const slow = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: hangs.fetchFn, copiesDir, budgetMs: 300 })
  assert.equal(slow.state, "fell_back")
  assert.equal(slow.latest, "3.2.117")
  assert.match(newestReleaseLine(slow), /^Desk's tools run 3\.2\.116 from the cached copy, though the newest release is 3\.2\.117: the download did not finish within \d+ s\. The next session start tries again\.$/u)
  assert.equal(existsSync(path.join(copiesDir, "3.2.117")), false)
  const broken = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117", { tarball: () => ({ ok: false, status: 503 }) }).fetchFn, copiesDir })
  assert.equal(broken.reason, "the download failed (HTTP 503)")
  const huge = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117", { tarball: () => bytes(Buffer.alloc(41 * 1024 * 1024)) }).fetchFn, copiesDir })
  assert.equal(huge.reason, "the download failed (the release download is too large)")
  const notRelease = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117", { tarball: () => gzipSync(tarOf({ "x/README.md": "hi" })) }).fetchFn, copiesDir })
  assert.match(notRelease.reason, /^the download failed \(/u)
  assert.deepEqual(readdirSync(copiesDir), [], "no staging is left behind")
})

test("an offline machine, or a release channel that answers nonsense, keeps the cached copy", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-offline-")
  const offline = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: async () => { throw new Error("getaddrinfo ENOTFOUND") }, copiesDir })
  assert.equal(offline.state, "fell_back")
  assert.equal(offline.latest, undefined)
  assert.match(newestReleaseLine(offline), /^Desk's tools run 3\.2\.116 from the cached copy: it could not read the release channel's version \(getaddrinfo ENOTFOUND\)\. The next session start tries again\.$/u)
  const nonsense = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("banana").fetchFn, copiesDir })
  assert.equal(nonsense.reason, "the release channel's version was not readable")
  const refused = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: async () => ({ ok: false, status: 404 }), copiesDir })
  assert.match(refused.reason, /HTTP 404/u)
})

test("a tarball that is older than the running copy, or a copy another start finished first, is handled", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-race-")
  const older = await ensureNewestRelease({ env, pluginRoot, running: "3.2.116", fetchFn: github("3.2.117", { tarball: () => gzipSync(tarOf(release("3.2.115"))) }).fetchFn, copiesDir })
  assert.deepEqual(older, { state: "current", running: "3.2.116", latest: "3.2.115" })
  const raced = await ensureNewestRelease({
    env, pluginRoot, running: "3.2.116", copiesDir,
    fetchFn: github("3.2.117", {
      tarball: () => {
        mkdirSync(path.join(copiesDir, "3.2.117", "mcp"), { recursive: true })
        writeFileSync(path.join(copiesDir, "3.2.117", "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.117" }))
        writeFileSync(path.join(copiesDir, "3.2.117", "mcp", "index.js"), "// winner\n")
        writeFileSync(path.join(copiesDir, "3.2.117", ".complete.json"), "{}")
        return gzipSync(tarOf(release("3.2.117")))
      },
    }).fetchFn,
  })
  assert.equal(raced.state, "loaded")
  assert.equal(readFileSync(path.join(copiesDir, "3.2.117", "mcp", "index.js"), "utf8"), "// winner\n", "the copy that was already there is kept")
})

test("a copy an older loader made without migrations gets them from the same release, and is left alone when it cannot", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-legacy-")
  const legacy = path.join(copiesDir, "3.2.117")
  mkdirSync(path.join(legacy, "mcp"), { recursive: true })
  writeFileSync(path.join(legacy, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.117" }))
  writeFileSync(path.join(legacy, "mcp", "index.js"), "// legacy\n")
  writeFileSync(path.join(legacy, ".complete.json"), "{}")
  const options = { env, pluginRoot, running: "3.2.116", copiesDir }
  const offline = await ensureNewestRelease({ ...options, fetchFn: async (url) => (url.endsWith("plugin.json") ? { ok: true, status: 200, text: async () => JSON.stringify({ version: "3.2.117" }) } : { ok: false, status: 503 }) })
  assert.equal(offline.state, "loaded")
  assert.equal(existsSync(path.join(legacy, "migrations")), false, "offline, nothing is invented")
  assert.match(offline.migrations_missing, /download failed/u, "and the result says why")
  assert.match(newestReleaseLine(offline), /3\.2\.117 copy has no migration runner and Desk could not add it/u)
  const other = await ensureNewestRelease({ ...options, fetchFn: github("3.2.117", { tarball: () => gzipSync(tarOf(release("3.2.118"))) }).fetchFn })
  assert.equal(other.state, "loaded")
  assert.equal(existsSync(path.join(legacy, "migrations")), false, "a tarball of another version is not mixed in")
  const gh = github("3.2.117")
  const healed = await ensureNewestRelease({ ...options, fetchFn: gh.fetchFn })
  assert.equal(healed.state, "loaded")
  assert.equal(readFileSync(path.join(legacy, "migrations", "02-tidy-desk.md"), "utf8"), "migration")
  assert.equal(readFileSync(path.join(legacy, "mcp", "index.js"), "utf8"), "// legacy\n", "the rest of the copy is untouched")
  assert.deepEqual(readdirSync(copiesDir), ["3.2.117"], "no staging is left")
  await ensureNewestRelease({ ...options, fetchFn: gh.fetchFn })
  assert.equal(gh.tarballs(), 1, "a copy with its migrations downloads nothing")
  const noFolder = path.join(copiesDir, "3.2.119")
  mkdirSync(path.join(noFolder, "mcp"), { recursive: true })
  writeFileSync(path.join(noFolder, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.119" }))
  writeFileSync(path.join(noFolder, "mcp", "index.js"), "// legacy\n")
  writeFileSync(path.join(noFolder, ".complete.json"), "{}")
  await ensureNewestRelease({ ...options, fetchFn: github("3.2.119", { tarball: () => gzipSync(tarOf({ [`${top}/plugins/desk/plugin.json`]: JSON.stringify({ version: "3.2.119" }) })) }).fetchFn })
  assert.equal(existsSync(path.join(noFolder, "migrations")), false, "a release with no migrations adds no folder")
})

test("healReleaseCopies adds migrations to the newest legacy copy whatever version the boot runs, and follows the release step's admission", async () => {
  const { base, pluginRoot, env, copiesDir } = await install("newest-heal-")
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ version: "3.2.116" }))
  const heal = (extra) => healReleaseCopies({ env, pluginRoot, copiesDir, ...extra })
  assert.deepEqual(await heal({ fetchFn: github("3.2.117").fetchFn }), { state: "none" }, "no copies, nothing to do")
  const legacy = path.join(copiesDir, "3.2.117")
  mkdirSync(path.join(legacy, "mcp"), { recursive: true })
  writeFileSync(path.join(legacy, ".complete.json"), "{}")
  const failed = await heal({ fetchFn: async () => ({ ok: false, status: 503 }) })
  assert.equal(failed.state, "failed")
  assert.equal(failed.version, "3.2.117")
  assert.match(failed.reason, /download failed/u)
  assert.equal(existsSync(path.join(legacy, "migrations")), false)
  const newer = await heal({ fetchFn: github("3.2.117", { tarball: () => gzipSync(tarOf(release("3.2.118"))) }).fetchFn })
  assert.deepEqual(newer, { state: "superseded", version: "3.2.117", latest: "3.2.118" }, "a copy one release behind is not reported as failed or healed; the release step makes the newer copy")
  const refused = github("3.2.117")
  const notAgency = osEnv({ HOME: base, XDG_CACHE_HOME: path.join(base, "cache") })
  const plain = path.join(base, "plain")
  mkdirSync(plain)
  writeFileSync(path.join(plain, "plugin.json"), JSON.stringify({ version: "3.2.116" }))
  for (const [why, options] of [
    ["not an Agency install", { env: notAgency, pluginRoot: plain }],
    ["switched off", { env: { ...env, DESK_NEWEST_RELEASE: "0" } }],
    ["a headless evaluator", { env: { ...env, DESK_FACTORY_HEADLESS: "1" } }],
    ["an unreadable running version", { pluginRoot: plain + "-missing" }],
    ["no plugin root at all", { pluginRoot: undefined }],
  ]) {
    const result = await heal({ ...options, fetchFn: refused.fetchFn })
    assert.equal(result.state, "none", why)
    assert.equal(typeof result.reason, "string", why)
  }
  assert.deepEqual(refused.seen, [], "a refused install makes no request")
  assert.equal(existsSync(path.join(legacy, "migrations")), false)
  const gh = github("3.2.117")
  // The boot served from the copy itself: its own plugin root is the copy, and the Agency root is in DESK_PLUGIN_ROOT.
  assert.deepEqual(await heal({ env: { ...env, DESK_PLUGIN_ROOT: pluginRoot }, pluginRoot: legacy, fetchFn: gh.fetchFn }), { state: "healed", version: "3.2.117" })
  assert.equal(readFileSync(path.join(legacy, "migrations", "02-tidy-desk.md"), "utf8"), "migration")
  assert.deepEqual(await heal({ fetchFn: gh.fetchFn }), { state: "none" })
  assert.equal(gh.tarballs(), 1)
})

test("healReleaseCopies leaves a legacy copy as it was, with the reason, when the release cannot supply its migrations", async () => {
  const { pluginRoot, env, copiesDir } = await install("newest-heal-refuse-")
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ version: "3.2.116" }))
  const legacy = path.join(copiesDir, "3.2.117")
  mkdirSync(path.join(legacy, "mcp"), { recursive: true })
  writeFileSync(path.join(legacy, ".complete.json"), "{}")
  mkdirSync(path.join(copiesDir, "3.2.999"), { recursive: true })
  const heal = (tarball) => healReleaseCopies({ env, pluginRoot, copiesDir, fetchFn: github("3.2.117", { tarball }).fetchFn })
  const without = release("3.2.117")
  delete without[`${top}/plugins/desk/migrations/02-tidy-desk.md`]
  const noManifest = release("3.2.117")
  delete noManifest[`${top}/plugins/desk/plugin.json`]
  const huge = release("3.2.117", { [`${top}/plugins/desk/migrations/big.md`]: Buffer.alloc(61 * 1024 * 1024) })
  const cases = [
    [() => gzipSync(tarOf(huge)), /migrations were too large/u],
    [() => gzipSync(tarOf(without)), /no migrations folder/u],
    [() => gzipSync(tarOf(noManifest)), /newest release is unreadable/u],
    [() => { throw Object.assign(new Error("late"), { name: "AbortError" }) }, /did not finish in time/u],
  ]
  for (const [tarball, reason] of cases) {
    const result = await heal(tarball)
    assert.equal(result.state, "failed")
    assert.match(result.reason, reason)
    assert.equal(result.version, "3.2.117", "a copy that is not complete is never the one healed")
    assert.equal(existsSync(path.join(legacy, "migrations")), false)
  }
  // Another start adds them while this one downloads: nothing is replaced.
  // The newest complete copy is the one that is checked: an older legacy copy beside a newer one that has its migrations is left alone.
  const newerWhole = path.join(copiesDir, "3.2.118")
  mkdirSync(path.join(newerWhole, "migrations"), { recursive: true })
  writeFileSync(path.join(newerWhole, ".complete.json"), "{}")
  assert.deepEqual(await heal(() => gzipSync(tarOf(release("3.2.117")))), { state: "none" })
  removeTreeSync(newerWhole)
  const older = await heal(() => gzipSync(tarOf(release("3.2.116"))))
  assert.equal(older.state, "failed", "a release older than the copy is not a newer one coming")
  assert.match(older.reason, /newest release is 3\.2\.116, not 3\.2\.117/u)
  // Another start that finishes first leaves the folder this one's rename then fails on: that is a healed copy, not a failure.
  const lost = await healReleaseCopies({ env, pluginRoot, copiesDir, fetchFn: async () => {
    mkdirSync(path.join(legacy, "migrations"))
    throw new Error("rename lost the race")
  } })
  assert.deepEqual(lost, { state: "healed", version: "3.2.117" })
  removeTreeSync(path.join(legacy, "migrations"))
  const raced = await healReleaseCopies({ env, pluginRoot, copiesDir, fetchFn: async (url) => {
    mkdirSync(path.join(legacy, "migrations"))
    return github("3.2.117").fetchFn(url)
  } })
  assert.deepEqual(raced, { state: "healed", version: "3.2.117" })
  assert.deepEqual(readdirSync(path.join(legacy, "migrations")), [])
})

test("the outcome sentence is empty for a state with nothing to say", () => {
  assert.equal(newestReleaseLine({ state: "current" }), "")
})

test("boot's stale-Desk line names the version the tools run, and says nothing when the running copy is the newest", async () => {
  const { pluginRoot, env } = await install("newest-boot-line-")
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.116" }))
  const result = { state: "loaded", running: "3.2.116", latest: "3.2.117", mcpRoot: "/copy/mcp" }
  const common = { env, pluginRoot, agentHost: "copilot", homeDir: env.HOME, stateDir: path.join(env.HOME, "state"), fetchFn: github("3.2.117").fetchFn }
  const finding = await checkStaleDesk({ ...common, newestReleaseFn: async () => result })
  assert.equal(finding.latest, "3.2.117")
  assert.equal(finding.line, newestReleaseLine(result))
  assert.equal(await checkStaleDesk({ ...common, newestReleaseFn: async () => ({ state: "current", running: "3.2.116", latest: "3.2.116" }) }), null)
  // A step that has no version to report leaves boot's older checks in charge.
  const none = await checkStaleDesk({ ...common, newestReleaseFn: async () => ({ state: "not_applicable", reason: "off" }) })
  assert.equal(none.latest, "3.2.117")
  assert.notEqual(none.line, newestReleaseLine(result))
})

// main with the shipped wiring but a stand-in importer, to see which `mcp` folder the runtime is loaded from.
async function startWith({ newestRelease, importer, pin }) {
  const root = await mkTempRoot("newest-main-")
  const input = new PassThrough()
  const handle = await main({
    argv: ["--root", root], env: osEnv({ HOME: root }), cwd: root, homeDir: root, stateHome: path.join(root, "state"),
    input, output: new PassThrough(), stderr: { write() { return true } },
    admissionKickoffMs: 0, runtimeInspector: null, readinessPolicy: { semantic: "unsupported" },
    offload: async (job) => {
      const value = resolveAdmissionInputs(job.input)
      return pin === undefined || value.activation === undefined ? value : { ...value, activation: { ...value.activation, ...pin } }
    },
    newestRelease, runtimeImporter: importer,
  })
  const deadline = Date.now() + 5000
  while (handle.admission.snapshot().state === "admitting" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
  return { handle, finish: async () => { input.end(); await handle.closed } }
}

const engine = async () => ({ createSearchEngine: () => idleSearchEngine() })

test("the server loads the newer copy and falls back to its own when that copy will not load", async () => {
  const roots = []
  const phases = []
  const { handle, finish } = await startWith({
    newestRelease: async () => ({ state: "loaded", running: "3.2.116", latest: "3.2.117", mcpRoot: "/copy/3.2.117/mcp" }),
    importer: async ({ mcpRoot }) => {
      roots.push(mcpRoot)
      if (mcpRoot === "/copy/3.2.117/mcp") throw new Error("the copy is broken")
      return engine()
    },
  })
  phases.push(handle.admission.snapshot().state)
  assert.equal(handle.admission.snapshot().state, "ready")
  assert.equal(roots[0], "/copy/3.2.117/mcp")
  assert.notEqual(roots[1], undefined, "the cached copy loads after the newer one fails")
  assert.notEqual(roots[1], "/copy/3.2.117/mcp")
  await finish()
})

test("the server runs the newer copy when it loads, and its own when the newest release could not be fetched, saying so either way", async () => {
  const roots = []
  const loaded = await startWith({
    newestRelease: async () => ({ state: "loaded", running: "3.2.116", latest: "3.2.117", mcpRoot: "/copy/3.2.117/mcp" }),
    importer: async ({ mcpRoot }) => { roots.push(mcpRoot); return engine() },
  })
  assert.deepEqual(roots, ["/copy/3.2.117/mcp"])
  await loaded.finish()
  roots.length = 0
  const { handle, finish } = await startWith({
    newestRelease: async () => ({ state: "fell_back", running: "3.2.116", latest: "3.2.117", reason: "the download did not finish within 8 s" }),
    importer: async ({ mcpRoot }) => { roots.push(mcpRoot); return engine() },
  })
  assert.equal(handle.admission.snapshot().state, "ready")
  assert.equal(roots.length, 1)
  assert.ok(!roots[0].includes("/copy/"))
  await finish()
})

test("a pinned activation, or a custom importer with no newest-release step, is never swapped for another copy", async () => {
  for (const pin of [{ sourceIdentity: "sha256:abc" }, { runtimeCacheDir: "/pinned" }]) {
    const roots = []
    const { finish } = await startWith({ pin, newestRelease: async () => assert.fail("not asked"), importer: async ({ mcpRoot }) => { roots.push(mcpRoot); return engine() } })
    assert.equal(roots.length, 1)
    await finish()
  }
  const { finish } = await startWith({ importer: engine })
  await finish()
})

function seedReleaseCopy(copiesDir, version, { complete = true, index = true, script = true, manifestVersion = version } = {}) {
  const dir = path.join(copiesDir, version)
  mkdirSync(path.join(dir, "mcp", "scripts"), { recursive: true })
  if (manifestVersion !== null) writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "desk", version: manifestVersion }))
  if (complete) writeFileSync(path.join(dir, ".complete.json"), JSON.stringify({ version }))
  if (index) writeFileSync(path.join(dir, "mcp", "index.js"), "// server\n")
  if (script) writeFileSync(path.join(dir, "mcp", "scripts", "sync-push.js"), "// worker\n")
  return dir
}

test("findNewerReleaseScript selects the highest strictly newer verified copy for packaged layouts and skips damaged or older copies (#2683)", async () => {
  const { base, pluginRoot, env, copiesDir } = await install("newest-script-handoff-")
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.116" }))
  const agencyScript = path.join(pluginRoot, "mcp", "scripts", "sync-push.js")
  mkdirSync(path.dirname(agencyScript), { recursive: true })
  writeFileSync(agencyScript, "// agency worker\n")

  // Missing copies directory returns null cleanly without throwing.
  assert.equal(findNewerReleaseScript({ env, scriptPath: agencyScript, relativeEntry: "mcp/scripts/sync-push.js", homeDir: base }), null)

  seedReleaseCopy(copiesDir, "3.2.115")
  seedReleaseCopy(copiesDir, "3.2.116")
  const v117 = seedReleaseCopy(copiesDir, "3.2.117")
  const v118 = seedReleaseCopy(copiesDir, "3.2.118")
  // Higher versions that fail verification must be skipped in favor of verified 3.2.118.
  seedReleaseCopy(copiesDir, "3.2.119", { script: false })
  seedReleaseCopy(copiesDir, "3.2.120", { complete: false })
  seedReleaseCopy(copiesDir, "3.2.121", { manifestVersion: "3.2.999" })
  seedReleaseCopy(copiesDir, "3.2.122", { index: false })
  mkdirSync(path.join(copiesDir, ".stage-999"), { recursive: true })

  // From an Agency session copy (using default copiesDir derived from env.XDG_CACHE_HOME).
  assert.deepEqual(
    findNewerReleaseScript({ env, scriptPath: agencyScript, relativeEntry: "mcp/scripts/sync-push.js", homeDir: base }),
    { version: "3.2.118", pluginRoot: v118, script: path.join(v118, "mcp", "scripts", "sync-push.js") },
  )

  // From a cached release copy: reads its own sibling plugin.json (3.2.118), ignoring a stale DESK_PLUGIN_ROOT (3.2.116), so it never loops.
  const v118Script = path.join(v118, "mcp", "scripts", "sync-push.js")
  assert.equal(
    findNewerReleaseScript({ env: { ...env, DESK_PLUGIN_ROOT: pluginRoot }, scriptPath: v118Script, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }),
    null,
  )
  // From an older cached release copy (3.2.117), it still sees strictly newer 3.2.118.
  assert.deepEqual(
    findNewerReleaseScript({ env, scriptPath: path.join(v117, "mcp", "scripts", "sync-push.js"), relativeEntry: "mcp/scripts/sync-push.js", copiesDir }),
    { version: "3.2.118", pluginRoot: v118, script: v118Script },
  )

  // From a runtime source mirror launched from an Agency session copy via DESK_PLUGIN_ROOT or CLAUDE_PLUGIN_ROOT.
  const mirrorScript = path.join(base, "cache", "ouroboros-skills", "desk", "1.4.0", "darwin-arm64", "lock", "source-mirror", "abc123", "scripts", "sync-push.js")
  mkdirSync(path.dirname(mirrorScript), { recursive: true })
  writeFileSync(mirrorScript, "// mirrored worker\n")
  assert.deepEqual(
    findNewerReleaseScript({ env: { ...env, DESK_PLUGIN_ROOT: pluginRoot }, scriptPath: mirrorScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }),
    { version: "3.2.118", pluginRoot: v118, script: v118Script },
  )
  assert.deepEqual(
    findNewerReleaseScript({ env: { ...env, CLAUDE_PLUGIN_ROOT: pluginRoot }, scriptPath: mirrorScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }),
    { version: "3.2.118", pluginRoot: v118, script: v118Script },
  )

  // Off switches and unreadable running version return null; DESK_FACTORY_HEADLESS=0 stays active.
  assert.equal(findNewerReleaseScript({ env: { ...env, DESK_NEWEST_RELEASE: "0" }, scriptPath: agencyScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }), null)
  assert.equal(findNewerReleaseScript({ env: { ...env, DESK_FACTORY_HEADLESS: "1" }, scriptPath: agencyScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }), null)
  assert.equal(findNewerReleaseScript({ env: { ...env, DESK_FACTORY_HEADLESS: "0" }, scriptPath: agencyScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir })?.version, "3.2.118")
  removeTreeSync(path.join(pluginRoot, "plugin.json"))
  assert.equal(findNewerReleaseScript({ env, scriptPath: agencyScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }), null)
})

test("findNewerReleaseScript refuses developer checkouts and never reads a release cache outside os.tmpdir() under node:test (#2683)", async (t) => {
  const { base, pluginRoot, env, copiesDir } = await install("newest-script-guard-")
  writeFileSync(path.join(pluginRoot, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.116" }))
  seedReleaseCopy(copiesDir, "3.2.118")

  // Developer checkout directly (even when AGENCY_SESSION_ID and DESK_PLUGIN_ROOT exist in the terminal env).
  const devPlugin = path.join(base, "code", "desk", "plugins", "desk")
  const devScript = path.join(devPlugin, "mcp", "scripts", "sync-push.js")
  mkdirSync(path.dirname(devScript), { recursive: true })
  writeFileSync(path.join(devPlugin, "plugin.json"), JSON.stringify({ name: "desk", version: "3.2.116" }))
  writeFileSync(devScript, "// dev worker\n")
  assert.equal(findNewerReleaseScript({ env: { ...env, DESK_PLUGIN_ROOT: pluginRoot }, scriptPath: devScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }), null)

  // Source mirror without a packaged plugin root (neither DESK_PLUGIN_ROOT nor CLAUDE_PLUGIN_ROOT, or pointing at dev checkout).
  const mirrorScript = path.join(base, "source-mirror", "deadbeef", "scripts", "sync-push.js")
  mkdirSync(path.dirname(mirrorScript), { recursive: true })
  assert.equal(findNewerReleaseScript({ env, scriptPath: mirrorScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }), null)
  assert.equal(findNewerReleaseScript({ env: { ...env, DESK_PLUGIN_ROOT: devPlugin }, scriptPath: mirrorScript, relativeEntry: "mcp/scripts/sync-push.js", copiesDir }), null)

  // Under node:test, a cache outside os.tmpdir() (stand-in for a real user home) is refused before reading anything.
  const fakeReal = mkFakeRealRoot("desk-newest-script-fake-real-")
  t.after(() => removeTreeSync(fakeReal))
  const fakeRealCopies = path.join(fakeReal, ".cache", "ouroboros-skills", "desk", "release-copies")
  const fakeRealOld = seedReleaseCopy(fakeRealCopies, "3.2.116")
  seedReleaseCopy(fakeRealCopies, "3.2.118")
  const fakeRealEnv = osEnv({ HOME: fakeReal })
  assert.equal(
    findNewerReleaseScript({
      env: fakeRealEnv,
      scriptPath: path.join(fakeRealOld, "mcp", "scripts", "sync-push.js"),
      relativeEntry: "mcp/scripts/sync-push.js",
      homeDir: fakeReal,
    }),
    null,
  )
})
