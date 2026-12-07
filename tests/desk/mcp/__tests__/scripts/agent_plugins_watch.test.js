import { strict as assert } from "node:assert"
import { test } from "node:test"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const require = createRequire(import.meta.url)
const scriptPath = path.join(repoRoot, "scripts", "check-agent-plugins-1-1.cjs")
const watch = require(scriptPath)

const fixtures = []
test.after(() => { for (const dir of fixtures) removeTreeSync(dir) })

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  fixtures.push(dir)
  return dir
}

function fixtureRepo(schema) {
  const root = tempDir("ap-watch-")
  mkdirSync(path.join(root, "plugins/desk"), { recursive: true })
  writeFileSync(path.join(root, "plugins/desk/plugin.json"), JSON.stringify({ name: "desk", ...(schema === undefined ? {} : { $schema: schema }) }))
  return root
}

const reply = (code, body = "") => ({ ok: code >= 200 && code < 300, status: code, text: async () => body, json: async () => body })

function fakeFetch({ status = "Working Draft", tags = [], schemaCode = 404, specCode = 200, specBody, tagCode = 200, tagBody, calls = [] } = {}) {
  return async (url, init) => {
    calls.push({ url, init })
    if (url === watch.SPEC_URL) return reply(specCode, specBody ?? `# Agent Plugins 1.1.0\n\n**Status: ${status}**\n`)
    if (url.includes("/git/matching-refs/tags/")) {
      const tag = url.split("/tags/")[1]
      const refs = tags.filter((name) => name.startsWith(tag)).map((name) => ({ ref: `refs/tags/${name}` }))
      return reply(tagCode, tagBody ?? refs)
    }
    if (url === watch.SCHEMA_URL) return reply(schemaCode)
    throw new Error(`unexpected ${url}`)
  }
}

function fakeGh(existing = []) {
  const calls = []
  const gh = (args) => {
    calls.push(args)
    if (args[1] === "list") return JSON.stringify(existing)
    return "https://github.com/ourostack/desk/issues/9999\n"
  }
  return { gh, calls }
}

async function runMain({ repo = fixtureRepo(), fetchImpl = fakeFetch(), existing = [], env = {} } = {}) {
  const { gh, calls } = fakeGh(existing)
  let out = ""
  let err = ""
  const code = await watch.main({ repoRoot: repo, fetchImpl, gh, env, stdout: { write: (t) => { out += t } }, stderr: { write: (t) => { err += t } } })
  return { code, out, err, calls, created: calls.filter((c) => c[1] === "create") }
}

const byId = (signals) => Object.fromEntries(signals.map((signal) => [signal.id, signal]))

test("parseStatus reads the bold status line", () => {
  assert.equal(watch.parseStatus("x\n**Status: Working Draft**\n"), "Working Draft")
  assert.equal(watch.parseStatus("no status"), null)
})

test("isDisarmed only when plugins/desk/plugin.json declares a 1.1.0 $schema", () => {
  assert.equal(watch.isDisarmed(), false, "the checked-in repo is armed today")
  assert.equal(watch.isDisarmed({ repoRoot }), false)
  assert.equal(watch.isDisarmed({ repoRoot: fixtureRepo() }), false)
  assert.equal(watch.isDisarmed({ repoRoot: fixtureRepo(110) }), false)
  assert.equal(watch.isDisarmed({ repoRoot: fixtureRepo("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") }), false)
  assert.equal(watch.isDisarmed({ repoRoot: fixtureRepo("https://agent-plugins.org/schemas/1.1.0/plugin.schema.json") }), true)
})

test("detectSignals reads every signal, and uses the global fetch and no token by default", async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = fakeFetch({ calls })
  try {
    const signals = byId(await watch.detectSignals())
    assert.equal(signals["spec-status"].fired, false)
    assert.match(signals["spec-status"].detail, /"Working Draft"/u)
    assert.equal(signals["release-tag"].fired, false)
    assert.match(signals["release-tag"].detail, /no v1\.1\.0 or 1\.1\.0 tag/u)
    assert.equal(signals["schema-url"].fired, false)
    assert.match(signals["schema-url"].detail, /returns 404/u)
  } finally {
    globalThis.fetch = original
  }
  const tagCall = calls.find((call) => call.url.includes("matching-refs"))
  assert.equal(tagCall.init.headers.Authorization, undefined)

  const withToken = []
  await watch.detectSignals({ fetchImpl: fakeFetch({ calls: withToken }), token: "t0k" })
  assert.equal(withToken.find((call) => call.url.includes("matching-refs")).init.headers.Authorization, "Bearer t0k")
})

test("detectSignals turns unreadable or failing signals into errors, not 'still a draft'", async () => {
  let signals = byId(await watch.detectSignals({ fetchImpl: fakeFetch({ specCode: 500, tagCode: 403, schemaCode: 503 }) }))
  assert.match(signals["spec-status"].error, /returned HTTP 500/u)
  assert.match(signals["release-tag"].error, /returned HTTP 403/u)
  assert.match(signals["schema-url"].error, /returned HTTP 503/u)
  for (const signal of Object.values(signals)) assert.equal(signal.fired, false)

  signals = byId(await watch.detectSignals({ fetchImpl: fakeFetch({ specBody: "# no status here" }) }))
  assert.match(signals["spec-status"].error, /has no "\*\*Status: \.\.\.\*\*" line/u)

  signals = byId(await watch.detectSignals({ fetchImpl: fakeFetch({ tagBody: { message: "not a list" } }) }))
  assert.equal(signals["release-tag"].fired, false)
  assert.ok(signals["release-tag"].detail)

  signals = byId(await watch.detectSignals({ fetchImpl: async () => { throw new Error("offline") } }))
  for (const signal of Object.values(signals)) assert.equal(signal.error, "offline")
  signals = byId(await watch.detectSignals({ fetchImpl: async () => { throw "plain string" } })) // eslint-disable-line no-throw-literal
  for (const signal of Object.values(signals)) assert.equal(signal.error, "plain string")
})

test("main stays quiet while 1.1.0 is a working draft, including for a tag-prefixed pre-release", async () => {
  let result = await runMain()
  assert.equal(result.code, 0)
  assert.match(result.out, /still a working draft/u)
  assert.equal(result.calls.length, 0)
  result = await runMain({ fetchImpl: fakeFetch({ tags: ["v1.1.0-rc1"] }) })
  assert.equal(result.code, 0)
  assert.equal(result.created.length, 0)
})

test("each signal alone opens the labeled issue with the adoption checklist", async () => {
  for (const [options, evidence] of [
    [{ status: "Published" }, /status is "Published"/u],
    [{ status: "Release Candidate" }, /Release Candidate/u],
    [{ tags: ["v1.1.0"] }, /tag v1\.1\.0 exists/u],
    [{ tags: ["1.1.0"] }, /tag 1\.1\.0 exists/u],
    [{ schemaCode: 200 }, /returns HTTP 200/u],
  ]) {
    const result = await runMain({ fetchImpl: fakeFetch(options) })
    assert.equal(result.code, 0)
    assert.equal(result.created.length, 1)
    assert.match(result.out, /Opened https:\/\/github\.com\/ourostack\/desk\/issues\/9999\./u)
    const args = result.created[0]
    assert.equal(args[args.indexOf("--repo") + 1], "ourostack/desk")
    assert.equal(args[args.indexOf("--title") + 1], "Adopt Agent Plugins 1.1.0 (published)")
    assert.equal(args[args.indexOf("--label") + 1], "enhancement")
    const body = args[args.indexOf("--body") + 1]
    assert.match(body, evidence)
    for (const needle of ["1.1.0/plugin.schema.json", "sessionEnd", "UserPromptSubmit", "extensions[\"com.github.copilot\"]", "${PLUGIN_ROOT}", "openclaw.mjs", "agency.json"]) {
      assert.ok(body.includes(needle), `issue body mentions ${needle}`)
    }
  }
})

test("an existing issue with the title, open or closed, stops a second one", async () => {
  for (const state of ["OPEN", "CLOSED"]) {
    const result = await runMain({ fetchImpl: fakeFetch({ status: "Published" }), existing: [{ number: 7, title: watch.ISSUE_TITLE, state, url: "u" }] })
    assert.equal(result.code, 0)
    assert.equal(result.created.length, 0)
    assert.match(result.out, new RegExp(`Issue #7 \\(${state}\\) already tracks`, "u"))
  }
  const result = await runMain({ fetchImpl: fakeFetch({ status: "Published" }), existing: [{ number: 8, title: "Something else", state: "OPEN", url: "u" }] })
  assert.equal(result.created.length, 1)
})

test("main disarms once Desk declares 1.1.0, but not for 1.0.0", async () => {
  let result = await runMain({ repo: fixtureRepo("https://agent-plugins.org/schemas/1.1.0/plugin.schema.json"), fetchImpl: fakeFetch({ status: "Published" }) })
  assert.equal(result.code, 0)
  assert.match(result.out, /disarmed/u)
  assert.equal(result.calls.length, 0)
  result = await runMain({ repo: fixtureRepo("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"), fetchImpl: fakeFetch({ status: "Published" }) })
  assert.equal(result.created.length, 1)
})

test("main fails loudly when no signal fired and some could not be read; a fired signal still wins", async () => {
  let result = await runMain({ fetchImpl: fakeFetch({ specCode: 500 }) })
  assert.equal(result.code, 1)
  assert.match(result.err, /^spec-status: .*returned HTTP 500$/mu)
  assert.match(result.out, /cannot say 1\.1\.0 is still a working draft/u)
  result = await runMain({ fetchImpl: fakeFetch({ specCode: 500, schemaCode: 200 }) })
  assert.equal(result.code, 0)
  assert.equal(result.created.length, 1)
})

test("main uses the Actions repository and token, and writes the step summary", async () => {
  const calls = []
  const summaryFile = path.join(tempDir("ap-summary-"), "summary.md")
  const result = await runMain({
    fetchImpl: fakeFetch({ status: "Published", calls }),
    env: { GITHUB_REPOSITORY: "example/fork", GH_TOKEN: "gh-token", GITHUB_STEP_SUMMARY: summaryFile },
  })
  assert.equal(result.code, 0)
  assert.equal(result.created[0][result.created[0].indexOf("--repo") + 1], "example/fork")
  assert.equal(calls.find((call) => call.url.includes("matching-refs")).init.headers.Authorization, "Bearer gh-token")
  assert.match(readFileSync(summaryFile, "utf8"), /## Agent Plugins 1\.1\.0 watch\n- spec-status: FIRED/u)

  const preferred = []
  await runMain({ fetchImpl: fakeFetch({ calls: preferred }), env: { GITHUB_TOKEN: "actions-token", GH_TOKEN: "gh-token" } })
  assert.equal(preferred.find((call) => call.url.includes("matching-refs")).init.headers.Authorization, "Bearer actions-token")
})

test("ghCli returns gh's output and reports a failed or missing gh", () => {
  const seen = []
  const spawn = (result) => (command, args, options) => { seen.push({ command, args, options }); return result }
  assert.equal(watch.ghCli(["issue", "list"], spawn({ status: 0, stdout: "[]", stderr: "" })), "[]")
  assert.deepEqual(seen[0], { command: "gh", args: ["issue", "list"], options: { encoding: "utf8" } })
  assert.throws(() => watch.ghCli(["issue", "create", "--x"], spawn({ status: 1, stdout: "", stderr: " no auth \n" })), /^Error: gh issue create failed: no auth$/u)
  assert.throws(() => watch.ghCli(["issue", "list"], spawn({ status: null, error: new Error("spawn gh ENOENT") })), /gh issue list could not run: spawn gh ENOENT/u)
})

function writeFetchStub(status) {
  const stub = path.join(tempDir("ap-stub-"), "fetch-stub.cjs")
  writeFileSync(stub, `"use strict";
globalThis.fetch = async (url) => {
  const reply = (code, body = "") => ({ ok: code >= 200 && code < 300, status: code, text: async () => body, json: async () => body });
  if (url.endsWith("/spec/1.1.0.md")) return reply(200, "**Status: ${status}**\\n");
  if (url.includes("/git/matching-refs/tags/")) return reply(200, []);
  return reply(404);
};
`)
  return stub
}

function runCli(status, env = {}) {
  const cleanEnv = { ...process.env }
  for (const key of ["GITHUB_STEP_SUMMARY", "GITHUB_REPOSITORY", "GITHUB_TOKEN", "GH_TOKEN"]) delete cleanEnv[key]
  return spawnSync(process.execPath, ["--require", writeFetchStub(status), scriptPath], { cwd: repoRoot, encoding: "utf8", env: { ...cleanEnv, ...env } })
}

test("the CLI exits 0 while 1.1.0 is a working draft", () => {
  const result = runCli("Working Draft")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /1\.1\.0 is still a working draft; no issue opened\./u)
})

test("the CLI exits 1 with the reason when opening the issue fails", () => {
  // An empty PATH means gh cannot be found, so the issue step throws after a signal fires.
  const result = runCli("Published", { PATH: tempDir("ap-empty-path-") })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /gh issue list could not run/u)
})
