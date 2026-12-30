// The Desk-problem filer never makes a real network call in tests: every
// runner here is an in-memory model (spec.md §7).
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { promises as fs, readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { deskProblemFingerprint, normalizeErrorSignature } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-fingerprint.js"
import { FINGERPRINT_PREFIX } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-template.js"
import { LABEL, MAX_PROBLEMS_PER_DAY, STORE, fileDeskProblem, runFileDeskProblemCli } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-file.js"
import { DROPPED_KEY, KNOWN_KEY, PENDING_KEY, knownHitsSince } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-known.js"
import { factoryStateRoot, readStatus, setConsent } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { osEnv } from "../_os_env.js"
import { mkTempRoot } from "../_temp_roots.js"
import { LAUNCH_STAMP_DIR, MAX_LAUNCH_STAMPS, endLaunch, launchStampKey, pendingLaunchTimes } from "../../../../../plugins/desk/mcp/src/factory/filer-launch.js"
import { shouldLaunchFiler } from "../../../../../plugins/desk/mcp/src/runtime/filer-throttle.js"
import { setPushHold } from "../../../../../plugins/desk/mcp/src/runtime/push-hold.js"
import { removeTree } from "../_remove_tree.js"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/file-desk-problem.js", import.meta.url))

const VERSION = "gh version 2.54.0 (2024-07-31)\n"

// The shared temp roots are removed when the file ends, with retries: on Windows a CLI child that ran with its cwd here can keep the
// folder busy for a moment after it exits, and removing it at once failed with EPERM.
async function scratch(run) {
  const base = await mkTempRoot("desk-problem-file-")
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  return run({ env, base })
}

/** gh's `auth status` text for `accounts` ({ login, active }). */
function authStatus(accounts) {
  const block = ({ login, active }) => `  ✓ Logged in to github.com account ${login} (keyring)\n  - Active account: ${active}\n  - Git operations protocol: https\n`
  return `github.com\n${accounts.map(block).join("\n")}`
}

/**
 * A gh model: `accounts` signed in, `repos[login]` the answer to `GET repos/<store>` for that account's
 * token, `issues` the answer to the desk-problem label search, `create` the answer to issue creation.
 */
function fakeGh({ accounts, repos, tokens = {}, issues = [], comments = [], create = { number: 42, html_url: `https://github.com/${STORE}/issues/42` }, fail = {} } = {}) {
  const calls = []
  const runner = async (args, options = {}) => {
    calls.push({ args, token: options.token, input: options.input })
    if (args[0] === "--version") return { code: 0, stdout: VERSION, stderr: "" }
    if (args[0] === "auth" && args[1] === "status") return { code: 0, stdout: authStatus(accounts), stderr: "" }
    if (args[0] === "auth" && args[1] === "token") {
      const login = args[3]
      const value = Object.hasOwn(tokens, login) ? tokens[login] : `token-${login}`
      return value === "" ? { code: 1, stdout: "", stderr: "no token\n" } : { code: 0, stdout: `${value}\n`, stderr: "" }
    }
    if (args[0] === "api") {
      const method = args[2]
      const route = args[7]
      if (route === `repos/${STORE}`) {
        const login = typeof options.token === "string" ? options.token.replace(/^token-/u, "") : null
        const answer = repos[login]
        if (typeof answer === "number") return { code: 1, stdout: "{}", stderr: `gh: Not Found (HTTP ${answer})\n` }
        return { code: 0, stdout: JSON.stringify(answer ?? {}), stderr: "" }
      }
      if (route.startsWith(`repos/${STORE}/issues?`)) {
        if (fail.list) return fail.list
        return { code: 0, stdout: JSON.stringify(issues), stderr: "" }
      }
      if (/^repos\/ourostack\/desk\/issues\/\d+\/comments(\?|$)/u.test(route)) {
        if (fail.comment) return fail.comment
        if (method === "GET") return { code: 0, stdout: JSON.stringify(comments), stderr: "" }
        const created = { id: 1000 + comments.length, user: { login: String(options.token).replace(/^token-/u, "") }, body: JSON.parse(options.input).body }
        comments.push(created)
        return { code: 0, stdout: JSON.stringify(created), stderr: "" }
      }
      const patched = /^repos\/ourostack\/desk\/issues\/comments\/(\d+)$/u.exec(route)
      if (method === "PATCH" && patched !== null) {
        if (fail.comment) return fail.comment
        const target = comments.find((comment) => comment.id === Number(patched[1]))
        target.body = JSON.parse(options.input).body
        return { code: 0, stdout: JSON.stringify(target), stderr: "" }
      }
      if (method === "POST" && route === `repos/${STORE}/issues`) {
        if (fail.create) return fail.create
        return { code: 0, stdout: JSON.stringify(create), stderr: "" }
      }
    }
    return { code: 1, stdout: "", stderr: "unexpected call\n" }
  }
  return { runner, calls, comments }
}

const PUSH = { full_name: STORE, private: false, allow_forking: true, default_branch: "main", permissions: { push: true, pull: true } }
const FORK_ONLY = { ...PUSH, permissions: { push: false, pull: true } }
const ONE_ACCOUNT = { accounts: [{ login: "contributor", active: true }], repos: { contributor: PUSH } }

const clock = (iso) => () => Date.parse(iso)
const fingerprintOf = (mechanism, rawText) => deskProblemFingerprint(mechanism, normalizeErrorSignature(rawText))

test("a matching fingerprint in an open-or-closed issue returns 'known' and files nothing new, via listIssues({ state: 'all' })", () => scratch(async ({ env }) => {
  const fingerprint = fingerprintOf("desk-sync", "push rejected twice")
  const { runner, calls } = fakeGh({
    ...ONE_ACCOUNT,
    issues: [{
      number: 5,
      html_url: `https://github.com/${STORE}/issues/5`,
      title: "desk sync push rejected",
      body: `closed as wontfix\n\n${FINGERPRINT_PREFIX}${fingerprint} -->`,
      labels: [{ name: LABEL }],
      state: "closed",
      pull_request: null,
    }],
  })
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected twice", runner })
  assert.deepEqual(result, { result: "known", url: `https://github.com/${STORE}/issues/5` })
  assert.equal(calls.some((call) => call.args[2] === "POST" && call.args[7] === `repos/${STORE}/issues`), false, "a known fingerprint files nothing new")
}))

const KNOWN_ISSUES = (fingerprint) => [{
  number: 5, html_url: `https://github.com/${STORE}/issues/5`, title: "t", body: `${FINGERPRINT_PREFIX}${fingerprint} -->`, labels: [{ name: LABEL }], state: "closed", pull_request: null,
}]
const RUNNING = JSON.parse(readFileSync(new URL("../../../../../plugins/desk/plugin.json", import.meta.url), "utf8")).version

test("a 'known' result records the hit with the running Desk version; a second hit makes count 2 and moves last_at", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ ...ONE_ACCOUNT, issues: KNOWN_ISSUES(fingerprintOf("desk-sync", "x")) })
  const first = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner, now: clock("2026-10-01T00:00:00Z") })
  assert.deepEqual(first, { result: "known", url: `https://github.com/${STORE}/issues/5` })
  assert.deepEqual((await readStatus(env))[KNOWN_KEY], { 5: { count: 1, last_at: "2026-10-01T00:00:00.000Z", last_version: RUNNING } })
  await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner, now: clock("2026-10-02T00:00:00Z") })
  assert.deepEqual((await readStatus(env))[KNOWN_KEY][5], { count: 2, last_at: "2026-10-02T00:00:00.000Z", last_version: RUNNING })
}))

test("the Desk version a problem is recorded under follows DESK_PLUGIN_ROOT, like every other Desk version", () => scratch(async ({ env }) => {
  const other = await mkTempRoot("desk-problem-version-")
  await fs.writeFile(path.join(other, "plugin.json"), JSON.stringify({ version: "9.8.7-alpha.6" }))
  const saved = process.env.DESK_PLUGIN_ROOT
  process.env.DESK_PLUGIN_ROOT = other
  try {
    const { runner } = fakeGh({ ...ONE_ACCOUNT, issues: KNOWN_ISSUES(fingerprintOf("desk-sync", "x")) })
    await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner, now: clock("2026-10-01T00:00:00Z") })
    assert.equal((await readStatus(env))[KNOWN_KEY][5].last_version, "9.8.7-alpha.6")
    await fs.writeFile(path.join(other, "plugin.json"), "not json")
    const filed = fakeGh(ONE_ACCOUNT)
    await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "y", runner: filed.runner })
    assert.match(JSON.stringify(filed.calls), /Desk version: `unknown`/u)
  } finally {
    if (saved === undefined) delete process.env.DESK_PLUGIN_ROOT
    else process.env.DESK_PLUGIN_ROOT = saved
  }
}))

test("a 'filed' result records no known hit", () => scratch(async ({ env }) => {
  const { runner } = fakeGh(ONE_ACCOUNT)
  assert.equal((await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "y", runner })).result, "filed")
  assert.equal((await readStatus(env))[KNOWN_KEY], undefined)
}))

test("a failed status write leaves the 'known' result unchanged and logs one stable code", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ ...ONE_ACCOUNT, issues: KNOWN_ISSUES(fingerprintOf("desk-sync", "x")) })
  const lines = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try {
    const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner, recordKnown: async () => ({ recorded: false, code: "status_write_failed" }) })
    assert.deepEqual(result, { result: "known", url: `https://github.com/${STORE}/issues/5` })
  } finally {
    process.stderr.write = original
  }
  assert.deepEqual(lines, ["desk-problem: Run it again to record this hit: known_hit_not_recorded status_write_failed\n"])
}))

test("a recorder that throws or rejects never changes or breaks the 'known' result", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ ...ONE_ACCOUNT, issues: KNOWN_ISSUES(fingerprintOf("desk-sync", "x")) })
  const lines = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try {
    for (const recordKnown of [async () => { throw new Error("boom") }, () => { throw new Error("boom") }]) {
      assert.deepEqual(await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner, recordKnown }), { result: "known", url: `https://github.com/${STORE}/issues/5` })
    }
  } finally {
    process.stderr.write = original
  }
  assert.deepEqual(lines, Array(2).fill("desk-problem: Run it again to record this hit: known_hit_not_recorded record_failed\n"))
}))

test("a headless factory session records no known hit", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ ...ONE_ACCOUNT, issues: KNOWN_ISSUES(fingerprintOf("desk-sync", "x")) })
  const result = await fileDeskProblem({ ...env, DESK_FACTORY_HEADLESS: "1" }, { mechanism: "desk-sync", rawText: "x", runner })
  assert.equal(result.result, "known")
  assert.equal((await readStatus(env))[KNOWN_KEY], undefined)
}))

// ── recurrence comment: one per account on a known issue, updated in place ──────────────

const RECURRENCE = "<!-- desk-problem-recurrence -->"
const FP = fingerprintOf("desk-sync", "push rejected twice")
const OPEN_ISSUES = KNOWN_ISSUES(FP).map((issue) => ({ ...issue, state: "open" }))
const DAY_ONE = "2026-10-01T00:00:00Z"
const DAY_TWO = "2026-10-02T00:00:00Z"
const writes = (calls) => calls.filter((call) => call.args[2] === "POST" || call.args[2] === "PATCH").length
const hasLine = (body, line) => body.split("\n").includes(line)
const recurrenceText = (lines) => [RECURRENCE, "Desk problem recurrence recorded by one account.", "", ...lines].join("\n")
const hit = (env, runner, now) => fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected twice", runner, now: clock(now) })

/** Runs `run` with the running Desk version read from a temporary `plugin.json` that says `version` (`null`: a file that is not JSON). */
async function atDeskVersion(version, run) {
  const root = await mkTempRoot("desk-problem-recurrence-version-")
  await fs.writeFile(path.join(root, "plugin.json"), version === null ? "not json" : JSON.stringify({ version }))
  const saved = process.env.DESK_PLUGIN_ROOT
  process.env.DESK_PLUGIN_ROOT = root
  try {
    return await run()
  } finally {
    if (saved === undefined) delete process.env.DESK_PLUGIN_ROOT
    else process.env.DESK_PLUGIN_ROOT = saved
  }
}

/** Runs `run` and returns its value with each stderr line it wrote. */
async function withStderr(run) {
  const lines = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try {
    return { value: await run(), lines }
  } finally {
    process.stderr.write = original
  }
}

test("a known hit with no recurrence comment creates one for this account, with count 1 and the running version, and no error text", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  assert.deepEqual(await hit(env, gh.runner, DAY_ONE), { result: "known", url: `https://github.com/${STORE}/issues/5` })
  assert.equal(gh.comments.length, 1)
  assert.equal(gh.comments[0].user.login, "contributor")
  const body = gh.comments[0].body
  assert.equal(body.split("\n")[0], RECURRENCE)
  assert.ok(hasLine(body, "- Hits recorded from this account: 1"))
  assert.ok(hasLine(body, `- Highest Desk version seen: ${RUNNING}`))
  assert.ok(hasLine(body, "- Last seen (UTC): 2026-10-01"))
  assert.doesNotMatch(body, /Came back|push rejected|contributor/u)
}))

test("a later day's hit updates the same comment to count 2 with a PATCH, never a second comment", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  await hit(env, gh.runner, DAY_ONE)
  await hit(env, gh.runner, DAY_TWO)
  assert.equal(gh.comments.length, 1)
  assert.equal(gh.calls.filter((call) => call.args[2] === "PATCH").length, 1)
  assert.ok(hasLine(gh.comments[0].body, "- Hits recorded from this account: 2"))
  assert.ok(hasLine(gh.comments[0].body, "- Last seen (UTC): 2026-10-02"))
}))

test("a same-day hit at the same version writes nothing; a higher version that day updates; an older one never lowers the record", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  await atDeskVersion("3.2.100", () => hit(env, gh.runner, DAY_ONE))
  const afterFirst = writes(gh.calls)
  await atDeskVersion("3.2.100", () => hit(env, gh.runner, DAY_ONE))
  assert.equal(writes(gh.calls), afterFirst, "same day and same version writes nothing")
  await atDeskVersion("3.2.101", () => hit(env, gh.runner, DAY_ONE))
  assert.equal(writes(gh.calls), afterFirst + 1, "a higher version the same day updates")
  assert.ok(hasLine(gh.comments[0].body, "- Highest Desk version seen: 3.2.101"))
  await atDeskVersion("3.2.99", () => hit(env, gh.runner, DAY_ONE))
  assert.equal(writes(gh.calls), afterFirst + 1, "an older version the same day writes nothing")
  assert.ok(hasLine(gh.comments[0].body, "- Highest Desk version seen: 3.2.101"))
}))

test("a hit on a closed issue says it came back after its fix, and a further closed hit that day writes nothing", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: KNOWN_ISSUES(FP) })
  await hit(env, gh.runner, DAY_ONE)
  assert.ok(hasLine(gh.comments[0].body, "- Came back after its fix: yes, hit after the issue was closed"))
  const after = writes(gh.calls)
  await hit(env, gh.runner, DAY_ONE)
  assert.equal(writes(gh.calls), after)
}))

test("another account's recurrence comment is never edited: this account gets its own comment", () => scratch(async ({ env }) => {
  const other = {
    id: 7,
    user: { login: "someone-else" },
    body: [RECURRENCE, "Desk problem recurrence recorded by one account.", "", "- Hits recorded from this account: 9", "- Highest Desk version seen: 1.0.0", "- Latest hit host: `claude`", "- Last seen (UTC): 2026-09-30"].join("\n"),
  }
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES, comments: [other, { id: 9, user: null, body: `${RECURRENCE}\nnot anyone's record` }] })
  await hit(env, gh.runner, DAY_ONE)
  assert.equal(gh.comments.length, 3)
  assert.equal(gh.comments[0].body, other.body)
  assert.equal(gh.comments[2].user.login, "contributor")
  assert.ok(hasLine(gh.comments[2].body, "- Hits recorded from this account: 1"))
}))

test("a Desk version that cannot be read neither lowers nor replaces the recorded highest; an 'unknown' recorded highest yields to a readable one", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  await atDeskVersion("3.2.100", () => hit(env, gh.runner, DAY_ONE))
  const afterFirst = writes(gh.calls)
  await atDeskVersion(null, () => withStderr(() => hit(env, gh.runner, DAY_ONE)))
  assert.equal(writes(gh.calls), afterFirst, "an unreadable version the same day writes nothing")
  assert.ok(hasLine(gh.comments[0].body, "- Highest Desk version seen: 3.2.100"))
  const unknownHighest = recurrenceText(["- Hits recorded from this account: 4", "- Highest Desk version seen: unknown", "- Latest hit host: `claude`", "- Last seen (UTC): 2026-09-30"])
  const seeded = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES, comments: [{ id: 3, user: { login: "contributor" }, body: unknownHighest }] })
  await atDeskVersion("3.2.1", () => hit(env, seeded.runner, DAY_ONE))
  assert.ok(hasLine(seeded.comments[0].body, "- Hits recorded from this account: 5"))
  assert.ok(hasLine(seeded.comments[0].body, "- Highest Desk version seen: 3.2.1"))
}))

test("a comment that carries the marker but is not a readable recurrence record is updated in place from count 1", () => scratch(async ({ env }) => {
  const [count, highest, host, date] = ["- Hits recorded from this account: 4", "- Highest Desk version seen: 3.2.100", "- Latest hit host: `claude`", "- Last seen (UTC): 2026-09-30"]
  const damaged = [
    `a stray line\n${RECURRENCE}`,
    recurrenceText([count, count, highest, host, date]),
    recurrenceText([highest, host, date]),
    recurrenceText(["- Hits recorded from this account: 0", highest, host, date]),
    recurrenceText([count, "- Highest Desk version seen: soon", host, date]),
    recurrenceText([count, highest, date]),
    recurrenceText([count, highest, host]),
  ]
  for (const body of damaged) {
    const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES, comments: [{ id: 3, user: { login: "contributor" }, body }] })
    await hit(env, gh.runner, DAY_ONE)
    assert.equal(gh.comments.length, 1)
    assert.ok(hasLine(gh.comments[0].body, "- Hits recorded from this account: 1"), body)
  }
}))

test("a comment write that throws a plain error is reported as record_failed, and the result stays 'known'", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  const runner = async (args, options) => {
    if (args[0] === "api" && /\/comments(\?|$)/u.test(String(args[7]))) throw new Error("socket hung up")
    return gh.runner(args, options)
  }
  const { value, lines } = await withStderr(() => hit(env, runner, DAY_ONE))
  assert.deepEqual(value, { result: "known", url: `https://github.com/${STORE}/issues/5` })
  assert.deepEqual(lines, ["desk-problem: Run it again to add the recurrence comment: recurrence_comment_failed record_failed\n"])
}))

test("a recurrence comment that would start after the filing deadline is skipped with a stable code, and the result stays 'known'", () => scratch(async ({ env }) => {
  let time = Date.parse(DAY_ONE)
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  const runner = async (args, options) => {
    // The dedup listing takes longer than the whole deadline.
    if (args[0] === "api" && String(args[7]).startsWith(`repos/${STORE}/issues?`)) time += 60000
    return gh.runner(args, options)
  }
  const { value, lines } = await withStderr(() => fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected twice", runner, now: () => time, deadlineMs: 30000 }))
  assert.deepEqual(value, { result: "known", url: `https://github.com/${STORE}/issues/5` })
  assert.deepEqual(lines, ["desk-problem: Run it again to add the recurrence comment: recurrence_comment_failed deadline\n"])
  assert.equal(gh.comments.length, 0)
}))

test("a failing comment call still returns 'known', keeps the local count, and logs one stable code", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES, fail: { comment: { code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)\n" } } })
  const { value, lines } = await withStderr(() => hit(env, gh.runner, DAY_ONE))
  assert.deepEqual(value, { result: "known", url: `https://github.com/${STORE}/issues/5` })
  assert.deepEqual(lines, ["desk-problem: Run it again to add the recurrence comment: recurrence_comment_failed http_403\n"])
  assert.equal((await readStatus(env))[KNOWN_KEY][5].count, 1)
}))

test("a headless factory session writes no recurrence comment and logs nothing", () => scratch(async ({ env }) => {
  const gh = fakeGh({ ...ONE_ACCOUNT, issues: OPEN_ISSUES })
  const { value, lines } = await withStderr(() => fileDeskProblem({ ...env, DESK_FACTORY_HEADLESS: "1" }, { mechanism: "desk-sync", rawText: "push rejected twice", runner: gh.runner }))
  assert.equal(value.result, "known")
  assert.equal(gh.calls.some((call) => String(call.args[7]).includes("/comments")), false)
  assert.deepEqual(lines, [])
}))

test("no existing fingerprint match files a new issue labeled desk-problem and bug", () => scratch(async ({ env }) => {
  const { runner, calls } = fakeGh(ONE_ACCOUNT)
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "conflict in clippy/notes.md", fixAttempt: "retried once", host: "claude", runner })
  assert.deepEqual(result, { result: "filed", url: `https://github.com/${STORE}/issues/42` })
  const created = calls.find((call) => call.args[2] === "POST")
  const sent = JSON.parse(created.input)
  assert.deepEqual(sent.labels, [LABEL, "bug"])
  assert.doesNotMatch(sent.body, /clippy\/notes/u)
  const filed = (await readStatus(env)).desk_problem_filed
  assert.equal(filed[STORE].length, 1)
}))

test("filing records the timestamp under desk_problem_filed, and five filings in 24h holds the sixth as held_cap", () => scratch(async ({ env }) => {
  const now = clock("2026-09-28T10:00:00Z")
  for (let i = 0; i < MAX_PROBLEMS_PER_DAY; i += 1) {
    // A distinct rawText each time gives a distinct fingerprint, so each is genuinely new rather than "known".
    const { runner } = fakeGh(ONE_ACCOUNT)
    const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: `distinct failure number ${i}`, runner, now })
    assert.equal(result.result, "filed")
  }
  assert.equal((await readStatus(env)).desk_problem_filed[STORE].length, MAX_PROBLEMS_PER_DAY)
  const { runner: sixthRunner } = fakeGh(ONE_ACCOUNT)
  const sixth = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: `distinct failure number ${MAX_PROBLEMS_PER_DAY}`, runner: sixthRunner, now })
  assert.deepEqual(sixth, { result: "held_cap" })
}))

test("a managed-account-only signed-in user yields not_filed: no_suitable_account with a prefilled body attached", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ accounts: [{ login: "work_corp", active: true }], repos: { work_corp: FORK_ONLY } })
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "no_suitable_account")
  assert.match(result.body, /desk sync/u)
  assert.match(result.body, /desk-problem-fingerprint/u)
}))

test("no signed-in account at all yields not_filed: no_suitable_account, never a thrown error", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ accounts: [], repos: {} })
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "no_suitable_account")
  assert.match(result.body, /desk-problem-fingerprint/u)
}))

test("the desk's own recorded consent account is preferred over chooseAccount's own default pick, when it too can deliver", () => scratch(async ({ env }) => {
  await setConsent(env, { store: STORE, contribute: true, account: "second-account" })
  const { runner, calls } = fakeGh({
    accounts: [{ login: "first-account", active: true }, { login: "second-account", active: false }],
    repos: { "first-account": PUSH, "second-account": PUSH },
  })
  await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  const created = calls.find((call) => call.args[2] === "POST")
  assert.equal(created.token, "token-second-account")
}))

test("when the recorded consent account cannot itself deliver, chooseAccount's own pick is used instead", () => scratch(async ({ env }) => {
  await setConsent(env, { store: STORE, contribute: true, account: "managed_account" })
  const { runner, calls } = fakeGh({
    accounts: [{ login: "managed_account", active: false }, { login: "personal", active: true }],
    repos: { managed_account: FORK_ONLY, personal: PUSH },
  })
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  assert.equal(result.result, "filed")
  const created = calls.find((call) => call.args[2] === "POST")
  assert.equal(created.token, "token-personal")
}))

test("a token fetch that succeeds while choosing the account but fails moments later is not_filed: no_suitable_account, never thrown", () => scratch(async ({ env }) => {
  const { runner: base } = fakeGh(ONE_ACCOUNT)
  let authTokenCalls = 0
  const runner = async (args, options) => {
    if (args[0] === "auth" && args[1] === "token") {
      authTokenCalls += 1
      // chooseAccount's own permission check spends the first call; the filer's own token fetch, moments later, is the second.
      if (authTokenCalls > 1) return { code: 1, stdout: "", stderr: "token expired\n" }
    }
    return base(args, options)
  }
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "no_suitable_account")
}))

test("a token response with no stdout field at all is treated as no token, never thrown", () => scratch(async ({ env }) => {
  const { runner: base } = fakeGh(ONE_ACCOUNT)
  let authTokenCalls = 0
  const runner = async (args, options) => {
    if (args[0] === "auth" && args[1] === "token") {
      authTokenCalls += 1
      if (authTokenCalls > 1) return { code: 0 }
    }
    return base(args, options)
  }
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "no_suitable_account")
}))

test("a listIssues failure is reported as not_filed with that reason, never thrown", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ ...ONE_ACCOUNT, fail: { list: { code: 1, stdout: "", stderr: "gh: Internal Server Error (HTTP 500)\n" } } })
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "http_500")
}))

test("every attempt that may have lost a recurrence counts a drop, so the verify step reads not_recorded, never a measured no hit", () => scratch(async ({ env }) => {
  const dropped = async () => (await readStatus(env))[DROPPED_KEY]?.count ?? 0
  const known = KNOWN_ISSUES(fingerprintOf("desk-sync", "x"))
  // Filed new, recorded known, held at the cap and a headless session lose nothing.
  assert.equal((await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "y", runner: fakeGh(ONE_ACCOUNT).runner })).result, "filed")
  assert.equal((await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: fakeGh({ ...ONE_ACCOUNT, issues: known }).runner })).result, "known")
  assert.equal((await fileDeskProblem({ ...env, DESK_FACTORY_HEADLESS: "1" }, { mechanism: "desk-sync", rawText: "z", runner: fakeGh({ accounts: [], repos: {} }).runner })).result, "not_filed")
  assert.equal(await dropped(), 0)
  // No suitable account, a failed listing and a known hit whose write failed each count one.
  assert.equal((await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: fakeGh({ accounts: [], repos: {} }).runner })).reason, "no_suitable_account")
  assert.equal(await dropped(), 1)
  assert.equal((await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: fakeGh({ ...ONE_ACCOUNT, fail: { list: { code: 1, stdout: "", stderr: "gh: Internal Server Error (HTTP 500)\n" } } }).runner })).reason, "http_500")
  assert.equal(await dropped(), 2)
  const original = process.stderr.write
  process.stderr.write = () => true
  try {
    assert.deepEqual(await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: fakeGh({ ...ONE_ACCOUNT, issues: known }).runner, recordKnown: async () => ({ recorded: false, code: "status_write_failed" }) }), { result: "known", url: `https://github.com/${STORE}/issues/5` })
  } finally {
    process.stderr.write = original
  }
  assert.equal(await dropped(), 3)
  const status = await readStatus(env)
  assert.deepEqual(knownHitsSince(status, 5, "0.0.1", { since: status.desk_problem_known_since }).state, "measured", "the issue whose hit was recorded still answers")
  assert.deepEqual(knownHitsSince(status, 6, "0.0.1", { since: status.desk_problem_known_since }), { state: "unavailable", reason: "not_recorded" })
}))

test("a drop that cannot be recorded either leaves one stable code, and a thrown failure still counts its drop", () => scratch(async ({ env }) => {
  const lines = []
  const original = process.stderr.write
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true }
  try {
    const none = fakeGh({ accounts: [], repos: {} }).runner
    await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: none, recordLost: async () => ({ recorded: false, code: "status_write_failed" }) })
    await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: none, recordLost: () => { throw new Error("boom") } })
    await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner: none, recordLost: async () => ({ recorded: false, code: "headless_session" }) })
  } finally {
    process.stderr.write = original
  }
  assert.deepEqual(lines, ["desk-problem: Run it again to record this hit: lost_hit_not_recorded status_write_failed\n", "desk-problem: Run it again to record this hit: lost_hit_not_recorded record_failed\n"])
  const { runner: base } = fakeGh(ONE_ACCOUNT)
  const runner = async (args, options) => {
    if (args[0] === "api" && String(args[7]).startsWith(`repos/${STORE}/issues`)) throw new Error("boom")
    return base(args, options)
  }
  await assert.rejects(fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner }), /boom/u)
  assert.equal((await readStatus(env))[DROPPED_KEY].count, 1)
}))

test("an unexpected failure with no gh-shaped code (a bug, not a gh error) is rethrown rather than swallowed as not_filed", () => scratch(async ({ env }) => {
  const { runner: base } = fakeGh(ONE_ACCOUNT)
  const runner = async (args, options) => {
    if (args[0] === "api" && String(args[7]).startsWith(`repos/${STORE}/issues`)) throw new Error("boom")
    return base(args, options)
  }
  await assert.rejects(fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner }), /boom/u)
}))

test("a token is never printed as a bare call argument, whichever account files", () => scratch(async ({ env }) => {
  const { runner, calls } = fakeGh(ONE_ACCOUNT)
  await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner })
  for (const call of calls) assert.ok(!call.args.some((arg) => typeof arg === "string" && arg.startsWith("token-")))
}))

test("the real gh runner is used when none is injected, and a missing gh binary is reported as not_filed, never thrown", () => scratch(async ({ env }) => {
  const result = await fileDeskProblem({ ...env, PATH: "" }, { mechanism: "desk-sync", rawText: "push rejected" })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "no_suitable_account")
}))

test("fileDeskProblem never throws when called with no options at all, and makes no real network call", () => scratch(async ({ env }) => {
  const result = await fileDeskProblem({ ...env, PATH: "" })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "no_suitable_account")
}))

// ── deadlineMs (ruling 3): the whole attempt is bounded, not just the account lookup ──────────────

test("a runner that never resolves still returns not_filed: deadline within the given bound, rather than hanging", () => scratch(async ({ env }) => {
  const hang = () => new Promise(() => {})
  const startedAt = Date.now()
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner: hang, deadlineMs: 20 })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "deadline")
  assert.match(result.body, /desk-problem-fingerprint/u)
  // The 20 ms bound is the attempt's own; the allowance covers the work around it (on Windows each protected write starts PowerShell).
  assert.ok(Date.now() - startedAt < 15000, "must resolve near its own bound, never hang")
}))

test("a deadline that is already spent by the time the account is chosen is also reported as not_filed: deadline", () => scratch(async ({ env }) => {
  const { runner } = fakeGh(ONE_ACCOUNT)
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner, deadlineMs: 0 })
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "deadline")
}))

test("a new problem whose duplicate search outlasts the deadline is not filed, and no gh call starts after it", () => scratch(async ({ env }) => {
  const gh = fakeGh({ accounts: [{ login: "alice", active: true }], repos: { alice: { private: false, permissions: { push: true } } } })
  let time = 1_000_000
  let callsAtDeadline
  const runner = async (args, options) => {
    const answer = await gh.runner(args, options)
    if (callsAtDeadline === undefined && String(args[7]).startsWith(`repos/${STORE}/issues?`)) {
      time += 60_000
      callsAtDeadline = gh.calls.length
    }
    return answer
  }
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected twice", runner, now: () => time, deadlineMs: 30_000 })
  assert.equal(result.result, "not_filed")
  assert.ok(callsAtDeadline > 0, "the duplicate search ran")
  assert.equal(gh.calls.length, callsAtDeadline)
}))

test("a deadline spent entirely by a successful account selection is caught by fileDeskProblem's own post-selection check, not just chooseAccount's", () => scratch(async ({ env }) => {
  // chooseAccount can spend a whole deadline choosing an account and still succeed (its own internal
  // races only stop it when time runs out *during* a gh call, never merely because none is left over
  // afterward). fileDeskProblem's own `if (remaining() <= 0)` right after selection exists for exactly
  // that gap. The fake clock is told who is reading it, not how many reads came before: every read reports time 0, except the
  // one `fileDeskProblem` makes through its own `remaining()` right after selection succeeds, which finds the deadline spent.
  // `remaining()` is also read once before selection, to size its budget, so that read is the first and is within time. The
  // test asserts it reached the second, so a read added anywhere else cannot make it stop testing this check.
  let remainingReads = 0
  const now = () => {
    const caller = (new Error().stack.split("\n")[2] ?? "").trim()
    if (!caller.startsWith("at remaining ")) return 0
    remainingReads += 1
    return remainingReads === 1 ? 0 : 1_000
  }
  const { runner } = fakeGh(ONE_ACCOUNT)
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner, now, deadlineMs: 10 })
  assert.equal(remainingReads, 2, "the check right after account selection is the one that found the deadline spent")
  assert.equal(result.result, "not_filed")
  assert.equal(result.reason, "deadline")
  assert.match(result.body, /desk-problem-fingerprint/u)
}))

// GitHub as a busy computer reaches it: each call moves the clock on by `seconds`, or by its own limit when that ends it first.
function slowGitHub(gh, seconds) {
  let time = Date.parse("2026-12-01T00:00:00Z")
  const start = time
  return {
    now: () => time,
    elapsed: () => time - start,
    runner: async (args, options = {}) => {
      const limit = options.timeoutMs ?? Infinity
      time += Math.min(limit, seconds * 1000)
      return limit < seconds * 1000 ? { code: null, stdout: "", stderr: "", timedOut: true } : gh.runner(args, options)
    },
  }
}

test("a report whose GitHub calls take over 60 seconds in all is filed once", () => scratch(async ({ env }) => {
  const gh = fakeGh(ONE_ACCOUNT)
  const slow = slowGitHub(gh, 10)
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner: slow.runner, now: slow.now })
  assert.equal(result.result, "filed", JSON.stringify(result))
  assert.ok(slow.elapsed() >= 60_000, String(slow.elapsed()))
  assert.equal(gh.calls.filter(({ args }) => args[2] === "POST" && args[7] === `repos/${STORE}/issues`).length, 1)
}))

test("a report whose GitHub calls are all slow still ends at five minutes", () => scratch(async ({ env }) => {
  const slow = slowGitHub(fakeGh(ONE_ACCOUNT), 45)
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner: slow.runner, now: slow.now })
  assert.deepEqual([result.result, slow.elapsed()], ["not_filed", 5 * 60_000])
}))

test("a report that hangs after its account is chosen is stopped at five minutes and counted as lost once", () => scratch(async ({ env }) => {
  const gh = fakeGh(ONE_ACCOUNT)
  const start = Date.parse("2026-12-01T00:00:00Z")
  let time = start
  const runner = async (args, options = {}) => {
    if (!String(args[7]).startsWith(`repos/${STORE}/issues?`)) return gh.runner(args, options)
    time += options.timeoutMs
    return { code: null, stdout: "", stderr: "", timedOut: true }
  }
  const result = await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "push rejected", runner, now: () => time })
  assert.deepEqual([result.result, result.reason, time - start], ["not_filed", "timeout", 5 * 60_000])
  assert.equal((await readStatus(env))[DROPPED_KEY].count, 1)
}))

// ── two sessions that meet the same new problem at once ─────────────────────────────────────────────

test("an issue that is filed but cannot be counted toward the day is still reported as filed", () => scratch(async ({ env }) => {
  const gh = fakeGh(ONE_ACCOUNT)
  const status = path.join(await factoryStateRoot(env), "status.json")
  const runner = async (args, options) => {
    const answer = await gh.runner(args, options)
    // From the moment the issue exists, the status can no longer be written.
    if (args[0] === "api" && args[2] === "POST") {
      await fs.rm(status, { force: true })
      await fs.mkdir(status)
    }
    return answer
  }
  const { value, lines } = await withStderr(() => fileDeskProblem(env, { mechanism: "desk-sync", rawText: "a new failure", runner, end: async () => {} }))
  assert.deepEqual(value, { result: "filed", url: `https://github.com/${STORE}/issues/42` })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^desk-problem: Check that Desk can write its status file, code="filing_not_counted" cause=\w+\n$/u)
}))

function concurrentFilings(env, secondLookup, timeoutMs = 5_000) {
  const issues = []
  const comments = []
  const firstStep = Promise.withResolvers()
  const bothCreated = Promise.withResolvers()
  let lookups = 0
  const waitFor = async (gate, step) => {
    const timer = setTimeout(() => gate.reject(new Error(`Timed out waiting for ${step}`)), timeoutMs)
    try { await gate.promise } finally { clearTimeout(timer) }
  }
  const fingerprint = fingerprintOf("desk-sync", "concurrent failure")
  const runner = async (args, options = {}) => {
    if (args[0] === "--version") return { code: 0, stdout: VERSION, stderr: "" }
    if (args[0] === "auth" && args[1] === "status") return { code: 0, stdout: authStatus(ONE_ACCOUNT.accounts), stderr: "" }
    if (args[0] === "auth" && args[1] === "token") return { code: 0, stdout: "token-contributor\n", stderr: "" }
    if (args[0] === "api") {
      const method = args[2]
      const route = args[7]
      if (route === `repos/${STORE}`) return { code: 0, stdout: JSON.stringify(PUSH), stderr: "" }
      if (route.startsWith(`repos/${STORE}/issues?`)) {
        if (++lookups === 2) {
          if (secondLookup === "before") firstStep.resolve()
          else await waitFor(firstStep, "the first issue creation")
        }
        // Keep both initial reads on the empty snapshot. Only the post-create checks see the two issues.
        return { code: 0, stdout: JSON.stringify(issues.length < 2 ? [] : issues), stderr: "" }
      }
      if (method === "POST" && /\/comments$/u.test(route)) comments.push([route, JSON.parse(options.input).body])
      if (/\/comments(\?|$)/u.test(route)) return { code: 0, stdout: method === "GET" ? "[]" : "{\"id\":1}", stderr: "" }
      if (method === "POST" && route === `repos/${STORE}/issues`) {
        if (secondLookup === "before") await waitFor(firstStep, "the second issue lookup")
        const number = issues.length + 1
        const html_url = `https://github.com/${STORE}/issues/${number}`
        issues.push({ number, html_url, title: "t", body: `${FINGERPRINT_PREFIX}${fingerprint} -->`, labels: [{ name: LABEL }], state: "open", pull_request: null })
        if (number === 1) {
          if (secondLookup === "after") firstStep.resolve()
          await waitFor(bothCreated, "the second issue creation")
        } else bothCreated.resolve()
        return { code: 0, stdout: JSON.stringify({ number, html_url }), stderr: "" }
      }
      if (method === "PATCH") {
        Object.assign(issues.find(({ number }) => route.endsWith(`/${number}`)), JSON.parse(options.input))
        return { code: 0, stdout: "{}", stderr: "" }
      }
    }
    return { code: 1, stdout: "", stderr: "unexpected call\n" }
  }
  const file = () => fileDeskProblem(env, { mechanism: "desk-sync", rawText: "concurrent failure", runner })
  return { file, issues, comments }
}

for (const order of ["before", "after"]) {
  test(`two filings close the newer issue as a duplicate when the second lookup arrives ${order} the first create`, () => scratch(async ({ env }) => {
    const { file, issues, comments } = concurrentFilings(env, order)
    const [a, b] = await Promise.all([file(), file()])
    assert.deepEqual([a.result, b.result].sort(), ["filed", "known"])
    assert.equal(a.url, b.url, "both answer with the issue that stays")
    assert.equal(a.url, `https://github.com/${STORE}/issues/1`)
    assert.deepEqual(issues.map(({ state, state_reason }) => [state, state_reason]), [["open", undefined], ["closed", "duplicate"]])
    assert.deepEqual(comments, [[`repos/${STORE}/issues/2/comments`, "Duplicate of #1"]])
    assert.equal((await readStatus(env)).desk_problem_filed[STORE].length, 1, "the closed duplicate does not count toward the day's cap")
  }))
}

test("a missing second filing fails the fixture and clears the pending attempt", () => scratch(async ({ env }) => {
  const { file } = concurrentFilings(env, "after", 0)
  await assert.rejects(file(), /waiting for the second issue creation/u)
  assert.deepEqual((await readStatus(env))[PENDING_KEY], {})
}))

// ── runFileDeskProblemCli: the detached filer's whole CLI surface, unit-tested directly ───────────

test("runFileDeskProblemCli requires --mechanism, and refuses an argument that isn't a --flag, as one usage line on stderr", () => scratch(async ({ env }) => {
  for (const argv of [[], ["oops"]]) {
    let err = ""
    const code = await runFileDeskProblemCli({ argv, env, io: { stdout: { write() {} }, stderr: { write: (line) => { err += line } } } })
    assert.equal(code, 2)
    assert.match(err, /^file-desk-problem: .*\. Fix: .*\.\n$/u)
  }
}))

test("runFileDeskProblemCli resolves 0 and never throws once --mechanism is given, whether or not the optional flags are, and even when nothing can file", () => scratch(async ({ env }) => {
  const withAll = await runFileDeskProblemCli({
    argv: ["--mechanism", "desk-sync", "--reason", "push rejected", "--host", "claude", "--fix-attempt", "retry"],
    env: { ...env, PATH: "" },
  })
  assert.equal(withAll, 0)
  const mechanismOnly = await runFileDeskProblemCli({ argv: ["--mechanism", "desk-sync"], env: { ...env, PATH: "" } })
  assert.equal(mechanismOnly, 0)
}))

test("a session that holds Desk's pushes files nothing even when the filer was already started, and its launch stays pending", () => scratch(async ({ env }) => {
  const held = { ...env, PATH: "", COPILOT_AGENT_SESSION_ID: "held" }
  assert.equal(shouldLaunchFiler({ env: held, mechanism: "desk-sync", signature: "push rejected" }), true)
  setPushHold(held, true)
  const file = () => runFileDeskProblemCli({ argv: ["--mechanism", "desk-sync", "--reason", "push rejected"], env: held })
  assert.equal(await file(), 0)
  assert.equal(pendingLaunchTimes(held).length, 1)
  setPushHold(held, false)
  await file()
  assert.equal(pendingLaunchTimes(held).length, 0)
}))

// ── scripts/file-desk-problem.js: the one-line CLI entry point itself, run for real as a subprocess
//    (the coverage runner instruments child node processes through the parent's own environment,
//    the same pattern scripts/tidy-status.js's own test uses) ──────────────────────────────────────

test("scripts/file-desk-problem.js runs the real CLI end to end, filing nothing when it cannot reach gh", () => scratch(async ({ env, base }) => {
  const childEnv = { ...process.env, HOME: env.HOME, XDG_STATE_HOME: env.XDG_STATE_HOME, PATH: "" }
  const result = spawnSync(process.execPath, [SCRIPT, "--mechanism", "desk-sync", "--reason", "subprocess failure", "--host", "claude"], { env: childEnv, encoding: "utf8", cwd: base })
  assert.equal(result.status, 0, result.stderr)
}))

test("scripts/file-desk-problem.js exits non-zero on a usage error (no --mechanism)", () => scratch(async ({ env, base }) => {
  const childEnv = { ...process.env, HOME: env.HOME, XDG_STATE_HOME: env.XDG_STATE_HOME, PATH: "" }
  const result = spawnSync(process.execPath, [SCRIPT], { env: childEnv, encoding: "utf8", cwd: base })
  assert.notEqual(result.status, 0)
}))

test("review finding 11: the filer records its attempt before the network step and clears it once the outcome is recorded, a throw included", () => scratch(async ({ env }) => {
  const seen = []
  const { runner: base } = fakeGh({ accounts: [], repos: {} })
  const runner = async (args, options) => {
    seen.push(Object.keys((await readStatus(env))[PENDING_KEY] ?? {}).length)
    return base(args, options)
  }
  await fileDeskProblem(env, { mechanism: "desk-sync", rawText: "x", runner })
  assert.ok(seen.length > 0 && seen.every((count) => count === 1), "pending while the filer works")
  assert.deepEqual((await readStatus(env))[PENDING_KEY], {})
  // An attempt that throws (here, reading its own options) is still cleared, and counted as a drop.
  const throwing = { rawText: "x", runner, get mechanism() { throw new Error("boom") } }
  await assert.rejects(fileDeskProblem(env, throwing), /boom/u)
  assert.deepEqual((await readStatus(env))[PENDING_KEY], {})
}))

// ── Fix round 2, finding 11: a filer that never starts ─────────────────────────────────────────────

test("finding 11: a launch whose filer never starts stays pending and reads as a drop; the filer clears it once it records an outcome", () => scratch(async ({ env }) => {
  const armed = { last_flush: {}, desk_problem_known_since: "2026-09-01T00:00:00.000Z" }
  const since = "2026-09-29T00:00:00.000Z"
  assert.deepEqual(pendingLaunchTimes(env), [], "no stamps folder is no launch")
  assert.equal(shouldLaunchFiler({ env, mechanism: "desk-sync", signature: "push rejected", now: () => Date.parse("2026-10-01T00:00:00.000Z") }), true)
  // The spawn failed: nothing ever ran the filer. Verification must not read a measured "no hit".
  const launches = pendingLaunchTimes(env)
  assert.deepEqual(launches, [Date.parse("2026-10-01T00:00:00.000Z")])
  assert.deepEqual(knownHitsSince(armed, 123, "3.2.0", { since, launches }), { state: "unavailable", reason: "not_recorded" })
  assert.deepEqual(knownHitsSince(armed, 123, "3.2.0", { since: "2026-10-02T00:00:00.000Z", launches }), { state: "measured", hit: false }, "a launch before the window is not in it")
  // The filer runs (it cannot file here) and records its outcome: the stamp is no longer pending, and the throttle keeps its time.
  assert.equal(await runFileDeskProblemCli({ argv: ["--mechanism", "desk-sync", "--reason", "push rejected"], env: { ...env, PATH: "" } }), 0)
  assert.deepEqual(pendingLaunchTimes(env), [])
  assert.equal(shouldLaunchFiler({ env, mechanism: "desk-sync", signature: "push rejected", now: () => Date.parse("2026-10-01T00:10:00.000Z") }), false)
  // A launcher with no reason passes `unknown` to the filer and an empty signature to the throttle: both are cleared.
  assert.equal(shouldLaunchFiler({ env, mechanism: "index-drift", signature: "" }), true)
  assert.equal(pendingLaunchTimes(env).length, 1)
  endLaunch(env, { mechanism: "index-drift", signature: "unknown" })
  assert.deepEqual(pendingLaunchTimes(env), [])
}))

test("finding 11: a stamp that cannot be read is a pending launch as of its time, and a stamps folder that cannot be listed or is too full reads as a launch now", { skip: process.getuid?.() === 0 || process.platform === "win32" }, () => scratch(async ({ env }) => {
  const dir = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", LAUNCH_STAMP_DIR)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "broken.json"), "{ not json")
  await fs.mkdir(path.join(dir, "folder.json"))
  await fs.writeFile(path.join(dir, "old.json"), JSON.stringify({ at: 5 }))
  await fs.writeFile(path.join(dir, "notes.txt"), "ignored")
  await fs.writeFile(path.join(dir, "big.json"), " ".repeat(2048))
  await fs.writeFile(path.join(dir, "timeless.json"), JSON.stringify({ pending: true }))
  const times = pendingLaunchTimes(env)
  assert.equal(times.length, 4)
  assert.ok(times.every((at) => Number.isFinite(at) && at > 1e12), "an unreadable stamp counts from its modification time")
  // A stamp written before launches were marked pending is not pending; clearing a stamp that is not pending, or absent, changes nothing.
  endLaunch(env, { mechanism: "never", signature: "launched" })
  const done = path.join(dir, `${launchStampKey("done", "x")}.json`)
  await fs.writeFile(done, JSON.stringify({ at: 7, pending: false }))
  endLaunch(env, { mechanism: "done", signature: "x" })
  assert.deepEqual(JSON.parse(await fs.readFile(done, "utf8")), { at: 7, pending: false })
  for (const name of ["broken.json", "big.json", "timeless.json"]) await fs.rm(path.join(dir, name))
  await removeTree(path.join(dir, "folder.json"))
  assert.deepEqual(pendingLaunchTimes(env), [])
  for (let index = 0; index < MAX_LAUNCH_STAMPS + 1; index += 1) await fs.writeFile(path.join(dir, `${index}.json`), "{}")
  assert.deepEqual(pendingLaunchTimes(env, { now: () => 42 }), [42])
  await removeTree(dir)
  await fs.writeFile(dir, "not a folder")
  assert.deepEqual(pendingLaunchTimes(env, { now: () => 43 }), [43])
}))

