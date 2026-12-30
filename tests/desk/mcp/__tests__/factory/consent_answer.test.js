// The operator's factory answer recorded through the tool (`desk_doctor`'s `factory_consent`): the account is resolved by Desk,
// the file written is the one `factory.js consent` writes, and a recorded decision is never overwritten. Accounts and tokens here are synthetic.

import { test } from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"

import { answerFactoryConsent } from "../../../../../plugins/desk/mcp/src/factory/consent-answer.js"
import { runConsentCommand } from "../../../../../plugins/desk/mcp/scripts/factory.js"
import { setConsent } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { factoryStatus } from "../../../../../plugins/desk/mcp/src/tools/factory-context.js"
import { STORE, json, scratch } from "./_session_helpers.js"

const PUBLIC_PUSH = { visibility: "public", private: false, allow_forking: true, permissions: { push: true } }

// A gh model with `login` signed in and able to push to the store.
function fakeGh(login) {
  const calls = []
  const runner = async (args, { token } = {}) => {
    calls.push(args)
    if (args[0] === "--version") return { code: 0, stdout: "gh version 2.54.0 (2024-07-31)\n", stderr: "" }
    if (args[0] === "auth" && args[1] === "status") return { code: 0, stdout: `github.com\n  ✓ Logged in to github.com account ${login} (keyring)\n  - Active account: true\n`, stderr: "" }
    if (args[0] === "auth" && args[1] === "token") return { code: 0, stdout: `token-${login}\n`, stderr: "" }
    if (args[0] === "api") return token === `token-${login}` ? { code: 0, stdout: JSON.stringify(PUBLIC_PUSH), stderr: "" } : { code: 1, stdout: "{}", stderr: "gh: Not Found (HTTP 404)\n" }
    return { code: 1, stdout: "", stderr: "unexpected call\n" }
  }
  return { runner, calls }
}

const declared = (desk) => json(path.join(desk, "_meta", "factory.json"), { schema_version: 1, store: STORE })

test("yes records the account Desk finds, in the consent file factory.js writes", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const result = await answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner: fakeGh("example-user").runner })
  assert.deepEqual(result, { status: "recorded", store: STORE, contribute: true, account: "example-user" })
  const status = factoryStatus({ env, deskRoot: desk, signoff: false })
  assert.equal(status.consent, "yes")
  const again = await runConsentCommand({ store: STORE, contribute: "yes", account: "example-user" }, { env })
  assert.equal(again.account, "example-user", "the CLI reads and writes the same store")
}))

test("no records a decision without asking GitHub", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const gh = fakeGh("example-user")
  assert.deepEqual(await answerFactoryConsent({ env, deskRoot: desk, answer: "no", runner: gh.runner }), { status: "recorded", store: STORE, contribute: false })
  assert.equal(gh.calls.length, 0)
  assert.equal(factoryStatus({ env, deskRoot: desk, signoff: false }).consent, "no")
}))

test("only an explicit logout warrants sign-in advice when checking consent", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const logout = "You are not logged into any GitHub hosts. To log in, run: gh auth login"
  const check = status => answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner: async () => status })
  for (const [status, reason] of [
    [{ code: 1, stderr: "The token in default is invalid." }, "account_unverified"],
    [{ code: 0, stdout: "The token in default is invalid." }, "account_unverified"],
    [{ code: 0, stdout: "github.com\n" }, "no_account_found"],
    [{ code: null, timedOut: true, stderr: logout }, "deadline"],
    [{ code: null, timedOut: true, stdout: "Logged in to github.com account example-user (keyring)" }, "deadline"],
    [{ code: 1, stderr: `HTTP 429: rate limit exceeded\n${logout}` }, "rate_limited"],
    [{ code: 1, stderr: `HTTP 401\n${logout}` }, "account_unverified"],
    [{ code: 1, stderr: "connection reset" }, "offline"],
  ]) {
    const result = await check(status)
    assert.equal(result.status, "not_recorded")
    assert.equal(result.result, reason)
    assert.match(result.fix, /access .*unknown/iu)
    assert.doesNotMatch(JSON.stringify(result), /gh auth login|sign in|no signed-in|revoked/iu)
  }
  const explicit = await check({ code: 1, stderr: logout })
  assert.equal(explicit.status, "not_recorded")
  assert.match(explicit.fix, /gh auth login/u)
  assert.equal(factoryStatus({ env, deskRoot: desk, signoff: false }).consent, "undecided")
}))

test("a repository denial and a rejected token give different consent findings, neither asks for a login", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const gh = fakeGh("example-user")
  for (const [http, reason] of [[404, "store_not_visible"], [401, "token_refused"]]) {
    const runner = (args, options) => args[0] === "api" ? { code: 1, stderr: `gh: request failed (HTTP ${http})` } : gh.runner(args, options)
    const result = await answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner })
    assert.equal(result.status, "not_recorded")
    assert.equal(result.accounts[0].reason, reason)
    assert.doesNotMatch(result.fix, /gh auth login|sign in|revoked/iu)
    if (http === 401) assert.match(result.fix, /refused.*token.*HTTP 401/iu)
    else assert.equal(result.result, "no_account_can_deliver")
  }
  assert.equal(factoryStatus({ env, deskRoot: desk, signoff: false }).consent, "undecided")
}))

test("an interrupted consent check preserves a prior refusal and leaves the account decision open", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const gh = fakeGh("first")
  const runner = (args, options) => {
    if (args[1] === "status") return { code: 0, stdout: "Logged in to github.com account first\nLogged in to github.com account second\n" }
    if (args[0] === "api") return { code: 1, stderr: "gh: Bad credentials (HTTP 401)" }
    if (args[3] === "second") return { code: null, timedOut: true }
    return gh.runner(args, options)
  }
  const result = await answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner })
  assert.equal(result.status, "not_recorded")
  assert.match(result.fix, /refused the token for first \(HTTP 401\).*access .*unknown/iu)
  assert.doesNotMatch(result.fix, /gh auth login|no signed-in|revoked/iu)
  assert.equal(factoryStatus({ env, deskRoot: desk, signoff: false }).consent, "undecided")
}))

test("a failed login is not a request to sign in when checking consent", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const runner = async () => ({ code: 1, stderr: "github.com\n  Failed to log in to github.com account alex-example\n  The token in default is invalid." })
  const result = await answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner })
  assert.equal(result.result, "account_unverified")
  assert.doesNotMatch(result.fix, /gh auth login|no signed-in/u)
  assert.equal(factoryStatus({ env, deskRoot: desk, signoff: false }).consent, "undecided")
}))

test("a yes with gh missing records nothing", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  const result = await answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner: async () => ({ code: 127, spawnError: "ENOENT", stdout: "", stderr: "" }) })
  assert.deepEqual([result.status, result.result, result.accounts], ["not_recorded", "gh_missing", undefined])
  assert.equal(factoryStatus({ env, deskRoot: desk, signoff: false }).consent, "undecided")
  const real = await answerFactoryConsent({ env: { ...env, PATH: path.join(desk, "no-such-bin"), Path: path.join(desk, "no-such-bin") }, deskRoot: desk, answer: "yes" })
  assert.equal(real.result, "gh_missing", "with no runner, Desk asks the real gh")
}))

test("a recorded decision is never overwritten, and no store means nothing to answer", () => scratch(async ({ desk, env }) => {
  await declared(desk)
  await setConsent(env, { store: STORE, contribute: false })
  const refused = await answerFactoryConsent({ env, deskRoot: desk, answer: "yes", runner: fakeGh("example-user").runner })
  assert.deepEqual([refused.status, refused.code, refused.consent], ["refused", "factory_already_decided", "no"])
  assert.equal((await answerFactoryConsent({ env, deskRoot: null, answer: "no" })).code, "factory_no_store")
  assert.equal((await answerFactoryConsent({ env, deskRoot: desk, answer: "maybe" })).code, "factory_consent_not_yes_or_no")
  assert.equal((await answerFactoryConsent({ env, deskRoot: desk })).code, "factory_consent_not_yes_or_no", "no answer is not a yes")
}))
