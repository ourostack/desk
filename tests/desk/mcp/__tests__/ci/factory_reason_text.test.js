// The CI check that every reason Desk can emit has display text in the factory store (scripts/check-factory-reason-text.cjs).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { devNull, tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { REASON_TEXT, ATTENTION_REASON_TEXT } from "../../../../../plugins/desk/mcp/src/factory/pipeline/report.js"
import { ATTENTION_REASONS } from "../../../../../plugins/desk/mcp/src/factory/pipeline/attention.js"
import { ENUMS } from "../../../../../plugins/desk/mcp/src/factory/schema.js"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const check = require("../../../../../scripts/check-factory-reason-text.cjs")
const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))

const storeFile = (codes) => `(function () {\n  "use strict";\n  const REASON_TEXT = {\n${codes.map((code) => `    ${code}: "words for ${code}",\n`).join("")}    // a comment\n  };\n  function hasReasonText() {}\n})()\n`
const all = [...new Set([...Object.keys(REASON_TEXT), ...Object.keys(ATTENTION_REASON_TEXT), ...ATTENTION_REASONS, ...ENUMS.unavailableReason])]

test("the reasons the check reads from Desk are the ones Desk's reports carry, and there are some", async () => {
  const codes = await check.deskReasonCodes(repoRoot)
  assert.deepEqual(codes.sort(), [...all].sort())
  assert.ok(codes.includes("no_turn_records"))
})

test("the checked set holds every reason source: the report table, the attention reasons and their text, and the published facts enum", async () => {
  const codes = new Set(await check.deskReasonCodes(repoRoot))
  for (const reason of [...Object.keys(REASON_TEXT), ...Object.keys(ATTENTION_REASON_TEXT), ...ATTENTION_REASONS, ...ENUMS.unavailableReason]) assert.ok(codes.has(reason), `${reason} is checked`)
  for (const reason of ["not_recorded", "desk_public", "host_does_not_record", "host_records_partly"]) assert.ok(codes.has(reason), `${reason} is checked`)
})

test("a store with text for every Desk reason passes", () => {
  assert.deepEqual(check.compareReasons({ deskReasons: all, storeSource: storeFile(all) }), { state: "checked", missing: [] })
})

test("a Desk reason the store has no text for is named", () => {
  const without = all.filter((code) => code !== "no_turn_records")
  assert.deepEqual(check.compareReasons({ deskReasons: all, storeSource: storeFile(without) }), { state: "checked", missing: ["no_turn_records"] })
})

test("a store file with no reason table is unreadable, not a pass", () => {
  assert.deepEqual(check.compareReasons({ deskReasons: all, storeSource: "const OTHER = {}" }), { state: "unreadable" })
  assert.deepEqual(check.compareReasons({ deskReasons: all, storeSource: "const REASON_TEXT = {\n  };" }), { state: "unreadable" })
})

const respond = (body, status = 200) => async () => ({ ok: status === 200, status, text: async () => body })

test("run fails and names the reason when the store lacks it", async () => {
  const result = await check.run({ env: {}, root: repoRoot, fetchImpl: respond(storeFile(all.filter((code) => code !== "no_turn_records"))) })
  assert.equal(result.code, 1)
  assert.equal(result.lines.length, 1)
  assert.match(result.lines[0], /^::error .*`no_turn_records`/u)
  assert.match(result.summary, /FAILED/u)
})

test("run passes only when every reason has text", async () => {
  const result = await check.run({ env: {}, root: repoRoot, fetchImpl: respond(storeFile(all)) })
  assert.equal(result.code, 0)
  assert.match(result.lines[0], /all \d+ Desk reasons have display text/u)
})

const rawUrl = "https://raw.githubusercontent.com/ourostack/factory/main/site/src/format.js"
const contentsUrl = "https://api.github.com/repos/ourostack/factory/contents/site/src/format.js?ref=main"

test("after a raw 503 the check reads the current public Git main without depending on Contents access", async (t) => {
  const store = mkdtempSync(path.join(tmpdir(), "desk-factory-main-"))
  t.after(() => removeTreeSync(store))
  // Git's inherited repository and index paths take precedence over the fixture directory.
  const fixtureEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
    HOME: store, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: store,
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file",
  }
  const git = (...args) => execFileSync("git", args, { cwd: store, env: fixtureEnv, encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim()
  git("init", "--quiet", "--template=", "-b", "main")
  git("config", "uploadpack.allowFilter", "true")
  mkdirSync(path.join(store, "site", "src"), { recursive: true })
  const reads = []
  const fetchImpl = async (url, options) => {
    reads.push([url, options.credentials])
    return respond("", url === rawUrl ? 503 : 403)()
  }
  const clones = []
  const exec = (command, args, options) => {
    if (args[0] === "clone") {
      clones.push(options)
      args = args.map(arg => arg === "https://github.com/ourostack/factory.git" ? pathToFileURL(store).href : arg)
    }
    return execFileSync(command, args, { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } })
  }
  for (const [source, code, verdict] of [
    [storeFile(all), 0, new RegExp(`all ${all.length} Desk reasons have display text`, "u")],
    [storeFile(all.filter(reason => reason !== "no_turn_records")), 1, /`no_turn_records`/u],
    ["nothing here", 1, /no `const REASON_TEXT/u],
  ]) {
    writeFileSync(path.join(store, "site", "src", "format.js"), source)
    git("add", "site/src/format.js")
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "Update store")
    const head = git("rev-parse", "HEAD")
    const result = await check.run({ env: {}, fetchImpl, exec, attempts: 2 })
    assert.equal(result.code, code, result.summary)
    assert.match(result.lines.join("\n"), verdict)
    for (const text of [result.lines.join("\n"), result.summary]) {
      assert.match(text, /HTTP 503/u)
      assert.ok(text.includes(`https://github.com/ourostack/factory/blob/${head}/site/src/format.js`), text)
    }
    assert.deepEqual(reads.splice(0), [[rawUrl, "omit"]])
    assert.equal(clones.length, 1)
    const [{ env, cwd, timeout }] = clones.splice(0)
    assert.equal(env.GIT_ALLOW_PROTOCOL, "https")
    assert.equal(env.GIT_TERMINAL_PROMPT, "0")
    assert.equal(env.HOME, cwd)
    assert.ok(timeout > 0 && timeout <= 20_000)
    assert.equal(existsSync(cwd), false)
  }
})

test("a Git refusal or timeout stops the check and reports both reads without private output", async () => {
  for (const [failure, reason] of [
    [{ stderr: "private URL returned error: 403\n", status: 128 }, /Git read failed with HTTP 403/u],
    [{ code: "ETIMEDOUT" }, /Git read timed out/u],
    [{ status: 128, stderr: "private Git diagnostic" }, /Git read failed/u],
  ]) {
    const reads = []
    const fetchImpl = async url => {
      reads.push(url)
      throw new DOMException("private timeout", "TimeoutError")
    }
    const exec = (command, args) => {
      reads.push(args[0])
      throw Object.assign(new Error("private error"), failure)
    }
    const result = await check.run({ env: {}, fetchImpl, exec })
    assert.equal(result.code, 1)
    for (const text of [result.lines.join("\n"), result.summary]) {
      assert.match(text, /NOT CHECKED/u)
      assert.match(text, /raw.*timed out/iu)
      assert.match(text, reason)
      assert.doesNotMatch(text, /private/u)
    }
    assert.deepEqual(reads, [rawUrl, "clone"])
  }
})

test("a refusal or an unreadable or incomplete table ends the check at that source", async () => {
  for (const [reply, failure] of [
    [respond("", 403), /NOT CHECKED.*HTTP 403/u],
    [async () => ({ ok: true, text: async () => { throw new Error("invalid body") } }), /NOT CHECKED.*invalid body/u],
    [respond("nothing here"), /no `const REASON_TEXT/u],
    [respond(storeFile(all.filter((code) => code !== "no_turn_records"))), /`no_turn_records`/u],
  ]) {
    for (const url of [undefined, contentsUrl]) {
      const reads = []
      const fetchImpl = async (target, options) => {
        reads.push([target, options.headers])
        return reply()
      }
      const result = await check.run({ env: { FACTORY_REASON_TEXT_URL: url }, fetchImpl, exec: () => reads.push("git") })
      assert.equal(result.code, 1)
      assert.match(result.lines[0], failure)
      assert.ok(result.lines[0].includes(url ?? rawUrl))
      assert.deepEqual(reads, [[url ?? rawUrl, url ? { Accept: "application/vnd.github.raw+json" } : undefined]])
    }
  }
})

test("an outage uses only the original attempt budget and respects a URL override", async () => {
  const override = "https://example.invalid/format.js"
  for (const url of [override, rawUrl]) {
    const reads = []
    const fetchImpl = async (target) => { reads.push(target); return respond("", 503)() }
    const result = await check.run({ env: { FACTORY_REASON_TEXT_URL: url }, fetchImpl, attempts: 2, exec: () => reads.push("git") })
    assert.equal(result.code, 1)
    assert.match(result.summary, /NOT CHECKED.*HTTP 503/su)
    assert.deepEqual(reads, [url, url])
  }
})

test("an unreachable store fails the step and is reported as NOT CHECKED, never as a pass", async () => {
  let attempts = 0
  const down = async () => { attempts += 1; throw new Error("getaddrinfo ENOTFOUND") }
  const result = await check.run({ env: {}, root: repoRoot, fetchImpl: down, attempts: 2 })
  assert.equal(attempts, 2)
  assert.equal(result.code, 1)
  assert.match(result.lines[0], /^::error .*NOT CHECKED.*ENOTFOUND.*not a pass/u)
  assert.match(result.summary, /NOT CHECKED/u)
  assert.doesNotMatch(result.summary, /checked\n/u)
  const refused = await check.run({ env: {}, root: repoRoot, fetchImpl: respond("", 503), attempts: 1 })
  assert.match(refused.lines[0], /NOT CHECKED.*HTTP 503/u)
})

test("an unreadable store file fails the run", async () => {
  const result = await check.run({ env: {}, root: repoRoot, fetchImpl: respond("nothing here") })
  assert.equal(result.code, 1)
  assert.match(result.summary, /NOT CHECKED/u)
})

test("a local copy of the store file can be named instead of fetching", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "desk-reason-text-"))
  try {
    const file = path.join(dir, "format.js")
    writeFileSync(file, storeFile(all))
    const never = async () => { throw new Error("must not fetch") }
    const result = await check.run({ env: { FACTORY_REASON_TEXT_FILE: file }, root: repoRoot, fetchImpl: never })
    assert.equal(result.code, 0)
  } finally {
    removeTreeSync(dir)
  }
})

// The command line itself, as the workflow runs it: the log lines, the job summary file and the exit code.
function cli(env) {
  const dir = mkdtempSync(path.join(tmpdir(), "desk-reason-text-cli-"))
  const summary = path.join(dir, "summary.md")
  try {
    const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "check-factory-reason-text.cjs")], { encoding: "utf8", env: { ...process.env, FACTORY_REASON_TEXT_URL: "", FACTORY_REASON_TEXT_FILE: "", GITHUB_STEP_SUMMARY: summary, ...env } })
    let written = ""
    try { written = readFileSync(summary, "utf8") } catch { /* no summary written */ }
    return { ...result, written, dir }
  } finally {
    removeTreeSync(dir)
  }
}

function withStoreFile(codes, body) {
  const dir = mkdtempSync(path.join(tmpdir(), "desk-reason-text-file-"))
  try {
    const file = path.join(dir, "format.js")
    writeFileSync(file, codes === null ? "nothing" : storeFile(codes))
    return body(file)
  } finally {
    removeTreeSync(dir)
  }
}

test("the command exits 0 and says so when the store has every reason", () => withStoreFile(all, (file) => {
  const result = cli({ FACTORY_REASON_TEXT_FILE: file })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /all \d+ Desk reasons have display text/u)
  assert.match(result.written, /Factory store reason text: checked/u)
}))

test("the command also works outside a workflow, with no summary file to write", () => withStoreFile(all, (file) => {
  const result = cli({ FACTORY_REASON_TEXT_FILE: file, GITHUB_STEP_SUMMARY: "" })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.written, "")
}))

test("the command exits 1 and names the missing reason", () => withStoreFile(all.filter((code) => code !== "no_turn_records"), (file) => {
  const result = cli({ FACTORY_REASON_TEXT_FILE: file })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /::error .*`no_turn_records`/u)
  assert.match(result.written, /FAILED.*no_turn_records/su)
}))

test("the command exits 1 with a NOT CHECKED error when the store cannot be reached", () => {
  const result = cli({ FACTORY_REASON_TEXT_URL: "http://127.0.0.1:1/format.js" })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /^::error .*NOT CHECKED/u)
  assert.match(result.written, /NOT CHECKED/u)
})

test("the command writes no summary file when the workflow gives none, and fails clearly when its own input is unreadable", () => {
  const result = cli({ FACTORY_REASON_TEXT_FILE: path.join(tmpdir(), "desk-reason-text-no-such-file.js"), GITHUB_STEP_SUMMARY: "" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /::error title=Factory store reason text check failed::/u)
  assert.equal(result.written, "")
})

test("a fetch that throws something that is not an Error is still reported", async () => {
  const result = await check.fetchStoreSource({ url: "http://example.invalid/", fetchImpl: async () => { throw "refused" }, attempts: 1 })
  assert.deepEqual(result, { error: "refused" })
  assert.deepEqual(await check.fetchStoreSource({ url: "http://example.invalid/", fetchImpl: respond("x"), attempts: 0 }), { error: "no attempt was made" })
})
