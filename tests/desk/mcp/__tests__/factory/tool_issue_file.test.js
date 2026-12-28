// The owned-tool filer never makes a real network call in tests: the runner is an in-memory gh model.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import * as path from "node:path"

import { OWNED_TOOLS, fileToolIssue, toolIssueFingerprint } from "../../../../../plugins/desk/mcp/src/factory/tool-issue-file.js"
import { friction_add } from "../../../../../plugins/desk/mcp/src/tools/friction.js"
import { osEnv } from "../_os_env.js"
import { mkTempRoot } from "../_temp_roots.js"
import { readFriction, mkTempDeskRoot } from "../tools/_helpers.js"

async function scratch(run) {
  const base = await mkTempRoot("tool-issue-file-")
  return run({ env: osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") }) })
}

function fakeGh({ repo, issues = [], found, duplicateOf }) {
  const calls = []
  const runner = async (args, options = {}) => {
    calls.push({ args, input: options.input })
    if (args[0] === "--version") return { code: 0, stdout: "gh version 2.54.0 (2024-07-31)\n", stderr: "" }
    if (args[0] === "auth" && args[1] === "status") return { code: 0, stdout: "github.com\n  ✓ Logged in to github.com account ari (keyring)\n  - Active account: true\n  - Git operations protocol: https\n", stderr: "" }
    if (args[0] === "auth" && args[1] === "token") return { code: 0, stdout: "token-ari\n", stderr: "" }
    if (args[0] === "api") {
      const route = args[7]
      if (route === `repos/${repo}`) return { code: 0, stdout: JSON.stringify({ full_name: repo, private: false, allow_forking: true, default_branch: "main", permissions: { push: true, pull: true } }), stderr: "" }
      if (route === "graphql") return { code: 0, stdout: JSON.stringify({ data: { search: { nodes: duplicateOf ? [{}, { duplicateOf }] : [] } } }), stderr: "" }
      if (duplicateOf && route === `repos/${duplicateOf.repository.nameWithOwner}/issues/${duplicateOf.number}/comments`) return { code: 0, stdout: "{}", stderr: "" }
      if (route.startsWith("search/issues?")) return found === undefined ? { code: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)\n" } : { code: 0, stdout: JSON.stringify(found), stderr: "" }
      if (route.startsWith(`repos/${repo}/issues?`)) return { code: 0, stdout: JSON.stringify(issues), stderr: "" }
      if (args[2] === "POST" && route.startsWith(`repos/${repo}/issues/`) && route.endsWith("/comments")) return { code: 0, stdout: "{}", stderr: "" }
      if (args[2] === "POST" && route === `repos/${repo}/issues`) return { code: 0, stdout: JSON.stringify({ number: 404, html_url: `https://github.com/${repo}/issues/404` }), stderr: "" }
    }
    return { code: 1, stdout: "", stderr: "unexpected call\n" }
  }
  return { runner, calls }
}

const TITLE = "content fetch image refuses Teams channel posts"
const BODY = "`content fetch image` admits chats only; a channel post is refused with unsupported_target."
const created = (calls) => calls.filter((call) => call.args[2] === "POST" && call.args[7] !== "graphql")

test("every tool Ari's agents own routes to its ourostack repo", () => {
  assert.deepEqual(Object.keys(OWNED_TOOLS).sort(), ["desk", "hackamore", "housesitter", "m365crawl", "ouroboros", "shepherd", "superpowers"])
  for (const [tool, repo] of Object.entries(OWNED_TOOLS)) assert.equal(repo, tool === "superpowers" ? "ourostack/desk" : `ourostack/${tool}`)
})

test("a failure of m365crawl becomes a real issue on ourostack/m365crawl, with the fingerprint marker and the evidence", () => scratch(async ({ env }) => {
  const { runner, calls } = fakeGh({ repo: "ourostack/m365crawl" })
  const result = await fileToolIssue(env, { tool: "m365crawl", title: TITLE, body: BODY, runner })
  assert.deepEqual(result, { result: "filed", repo: "ourostack/m365crawl", url: "https://github.com/ourostack/m365crawl/issues/404" })
  const [post] = created(calls)
  assert.equal(post.args[7], "repos/ourostack/m365crawl/issues")
  const sent = JSON.parse(post.input)
  assert.equal(sent.title, TITLE)
  assert.deepEqual(sent.labels, ["bug", "tool-friction"])
  assert.ok(sent.body.startsWith(BODY))
  assert.ok(sent.body.includes(`<!-- desk-tool-issue: ${toolIssueFingerprint("m365crawl", TITLE)} -->`))
}))

test("the same failure again comments on the open issue instead of opening a duplicate; a closed one is filed afresh", () => scratch(async ({ env }) => {
  const marker = `<!-- desk-tool-issue: ${toolIssueFingerprint("shepherd", TITLE)} -->`
  const issue = (state) => ({ number: 7, html_url: "https://github.com/ourostack/shepherd/issues/7", title: "t", body: `x\n${marker}`, labels: [], state, pull_request: null })
  const open = fakeGh({ repo: "ourostack/shepherd", issues: [issue("open")] })
  assert.deepEqual(await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: open.runner }), { result: "known", repo: "ourostack/shepherd", url: "https://github.com/ourostack/shepherd/issues/7" })
  assert.equal(created(open.calls).length, 1)
  assert.equal(created(open.calls)[0].args[7], "repos/ourostack/shepherd/issues/7/comments")
  assert.ok(JSON.parse(created(open.calls)[0].input).body.includes(BODY))
  const closed = fakeGh({ repo: "ourostack/shepherd", issues: [] })
  assert.equal((await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: closed.runner })).result, "filed")
}))

test("a new issue is filed and comes back with the closest open ones: GitHub's first five, then more from its own repo up to three", () => scratch(async ({ env }) => {
  const hit = (name, number) => ({ number, html_url: `https://github.com/ourostack/${name}/issues/${number}`, title: `about ${number}`, labels: [], state: "open" })
  const items = [hit("desk", 1), hit("shepherd", 2), hit("desk", 3), hit("desk", 4), hit("desk", 5), hit("desk", 6), hit("shepherd", 7), hit("shepherd", 8), hit("shepherd", 9)]
  const { runner, calls } = fakeGh({ repo: "ourostack/shepherd", found: { items } })
  const result = await fileToolIssue(env, { tool: "shepherd", title: `"Status" (of the watch) OR -x: ${"long ".repeat(40)}`, body: BODY, runner })
  assert.equal(result.result, "filed")
  assert.deepEqual(result.closest.map((issue) => issue.url.split("/").at(-1)), ["1", "2", "3", "4", "5", "7", "8"])
  assert.deepEqual(result.closest[0], { title: "about 1", url: "https://github.com/ourostack/desk/issues/1" })
  const asked = new URLSearchParams(calls.find((call) => call.args[7]?.startsWith("search/issues?")).args[7].split("?")[1])
  assert.equal(asked.get("search_type"), "hybrid")
  assert.match(asked.get("q"), /^Status of the watch x long [long ]+ is:issue is:open org:ourostack$/u)
  assert.ok(asked.get("q").length < 220)
}))

test("a failure whose issue was closed as a duplicate adds to the open issue that covers it, in that issue's repo", () => scratch(async ({ env }) => {
  const covering = (state, nameWithOwner = "ourostack/desk") => ({ number: 9, url: `https://github.com/${nameWithOwner}/issues/9`, state, repository: { nameWithOwner } })
  const open = fakeGh({ repo: "ourostack/shepherd", duplicateOf: covering("OPEN") })
  assert.deepEqual(await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: open.runner }), { result: "known", repo: "ourostack/desk", url: "https://github.com/ourostack/desk/issues/9" })
  assert.deepEqual(created(open.calls).map((call) => call.args[7]), ["repos/ourostack/desk/issues/9/comments"])
  assert.ok(JSON.parse(created(open.calls)[0].input).body.includes(BODY))
  const asked = JSON.parse(open.calls.find((call) => call.args[7] === "graphql").input).variables.q
  assert.equal(asked, `"${toolIssueFingerprint("shepherd", TITLE)}" repo:ourostack/shepherd is:issue is:closed reason:duplicate`)
  for (const duplicateOf of [covering("CLOSED"), covering("OPEN", "someone/else")]) {
    const { runner } = fakeGh({ repo: "ourostack/shepherd", duplicateOf })
    assert.equal((await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner })).result, "filed")
  }
}))

test("a search that finds nothing, is refused or answers oddly never holds back the filing", () => scratch(async ({ env }) => {
  for (const [title, found] of [[TITLE, { items: [] }], [TITLE, undefined], [TITLE, []], ["???", { items: [] }]]) {
    const { runner } = fakeGh({ repo: "ourostack/shepherd", found })
    assert.deepEqual(await fileToolIssue(env, { tool: "shepherd", title, body: BODY, runner }), { result: "filed", repo: "ourostack/shepherd", url: "https://github.com/ourostack/shepherd/issues/404" })
  }
}))

test("friction_add shows the closest open issues and asks what is new about this one", async () => {
  const root = await mkTempDeskRoot()
  const closest = [{ title: "close one", url: "https://github.com/ourostack/desk/issues/9" }]
  const fileIssue = async () => ({ result: "filed", repo: "ourostack/m365crawl", url: "https://github.com/ourostack/m365crawl/issues/404", closest })
  const result = await friction_add({ deskRoot: root, input: { about: "system", plugin: "m365crawl", title: TITLE, body: BODY }, fileIssue })
  assert.deepEqual(result.closest_issues, closest)
  assert.match(result.closest_next, /What's new about it\?.*gh issue close https:\/\/github\.com\/ourostack\/m365crawl\/issues\/404 --duplicate-of/u)
})

test("every distinct failure is filed; an unowned tool is refused", () => scratch(async ({ env }) => {
  const { runner, calls } = fakeGh({ repo: "ourostack/hackamore" })
  assert.deepEqual(await fileToolIssue(env, { tool: "someone-elses", title: TITLE, body: BODY, runner }), { result: "not_filed", reason: "unknown_tool" })
  for (let n = 0; n < 8; n += 1) assert.equal((await fileToolIssue(env, { tool: "hackamore", title: `${TITLE} ${"abcdefghij"[n]}`, body: BODY, runner })).result, "filed")
  assert.equal(created(calls).length, 8)
}))

test("friction_add with an owned tool as plugin files the issue, opens no Desk card, and keeps the issue link on the desk", async () => {
  const root = await mkTempDeskRoot()
  const seen = []
  const fileIssue = async (env, options) => { seen.push(options); return { result: "filed", repo: "ourostack/m365crawl", url: "https://github.com/ourostack/m365crawl/issues/404" } }
  const result = await friction_add({ deskRoot: root, input: { about: "system", plugin: "m365crawl", title: TITLE, body: BODY }, fileIssue })
  assert.deepEqual(seen, [{ tool: "m365crawl", title: TITLE, body: BODY }])
  assert.deepEqual(result, { status: "filed", path: result.path, url: "https://github.com/ourostack/m365crawl/issues/404", issue: "filed", issue_url: "https://github.com/ourostack/m365crawl/issues/404", repo: "ourostack/m365crawl" })
  assert.match(await readFriction(root), /Issue for ".*" on ourostack\/m365crawl: filed at https:\/\/github\.com\/ourostack\/m365crawl\/issues\/404/u)
})

test("friction_add keeps the paste-ready text on the desk when the issue could not be filed", async () => {
  const root = await mkTempDeskRoot()
  const fileIssue = async () => ({ result: "not_filed", reason: "no_suitable_account", repo: "ourostack/m365crawl", body: `${TITLE}\n\n${BODY}` })
  await assert.rejects(friction_add({ deskRoot: root, input: { about: "system", plugin: "m365crawl", title: TITLE, body: BODY }, fileIssue }), { code: "friction_add_issue_not_filed" })
  assert.match(await readFriction(root), /not filed \(no_suitable_account\)[\s\S]*admits chats only/u)
})

test("invalid titles and bodies are refused before any account is asked", () => scratch(async ({ env }) => {
  const never = async () => { throw new Error("no gh call expected") }
  const refused = (title, body) => fileToolIssue(env, { tool: "shepherd", title, body, runner: never, now: () => 0 })
  for (const title of [undefined, "  ", "two\nlines", "x".repeat(257)]) assert.deepEqual(await refused(title, BODY), { result: "not_filed", reason: "invalid_title", repo: "ourostack/shepherd" })
  for (const body of [undefined, "  ", "x".repeat(65001)]) assert.deepEqual(await refused(TITLE, body), { result: "not_filed", reason: "invalid_body", repo: "ourostack/shepherd" })
  assert.deepEqual(await fileToolIssue(env, { tool: "someone-elses", title: TITLE, body: BODY }), { result: "not_filed", reason: "unknown_tool" })
}))

test("no signed-in account, or an account with no token, is not filed and comes back paste-ready", () => scratch(async ({ env }) => {
  const signedOut = async (args) => (args[0] === "--version" ? { code: 0, stdout: "gh version 2.54.0 (2024-07-31)\n", stderr: "" } : { code: 1, stdout: "", stderr: "not logged in\n" })
  const none = await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: signedOut })
  assert.deepEqual([none.result, none.reason], ["not_filed", "no_suitable_account"])
  const { runner } = fakeGh({ repo: "ourostack/shepherd" })
  const tokenless = (answer) => {
    let asked = 0
    return async (args, options) => (args[0] === "auth" && args[1] === "token" && (asked += 1) > 1 ? answer : runner(args, options))
  }
  for (const answer of [{ code: 1, stdout: "", stderr: "" }, { code: 0, stdout: undefined, stderr: "" }]) {
    const empty = await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: tokenless(answer) })
    assert.deepEqual([empty.result, empty.reason], ["not_filed", "no_suitable_account"])
    assert.ok(empty.body.includes(BODY))
  }
}))

test("a pull request carrying the marker is not the issue", () => scratch(async ({ env }) => {
  const marker = `<!-- desk-tool-issue: ${toolIssueFingerprint("shepherd", TITLE)} -->`
  const issues = [{ number: 8, html_url: "https://github.com/ourostack/shepherd/issues/8", title: "t", body: marker, labels: [], state: "open", pull_request: {} }]
  const { runner, calls } = fakeGh({ repo: "ourostack/shepherd", issues })
  assert.equal((await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner })).result, "filed")
  assert.equal(created(calls).length, 1)
}))

test("an issue that cannot be checked for a duplicate, or not closed as one, is still filed", () => scratch(async ({ env }) => {
  const marker = `<!-- desk-tool-issue: ${toolIssueFingerprint("shepherd", TITLE)} -->`
  const older = { number: 7, html_url: "https://github.com/ourostack/shepherd/issues/7", title: "t", body: marker, labels: [], state: "open", pull_request: null }
  const issues = []
  const { runner } = fakeGh({ repo: "ourostack/shepherd", issues })
  const racing = async (args, options) => {
    const answer = await runner(args, options)
    if (args[2] === "POST") issues.push(older)
    return answer
  }
  assert.equal((await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: racing })).url, "https://github.com/ourostack/shepherd/issues/404")
}))

test("a refused create comes back as its code with paste-ready text; an unexpected error still throws", () => scratch(async ({ env }) => {
  const { runner } = fakeGh({ repo: "ourostack/shepherd" })
  const refusing = async (args, options) => (args[2] === "POST" ? { code: 1, stdout: "", stderr: "HTTP 403: forbidden\n" } : runner(args, options))
  const refused = await fileToolIssue(env, { tool: "shepherd", title: TITLE, body: BODY, runner: refusing })
  assert.equal(refused.result, "not_filed")
  assert.equal(typeof refused.reason, "string")
  assert.ok(refused.body.includes(BODY))
  const broken = async (args, options) => { if (args[2] === "POST") throw new Error("boom"); return runner(args, options) }
  await assert.rejects(fileToolIssue(env, { tool: "shepherd", title: `${TITLE} two`, body: BODY, runner: broken }), /boom/u)
}))

test("friction_add names the reason, repo and text of a filing result however much of it is missing", async () => {
  const root = await mkTempDeskRoot()
  const run = (filed) => friction_add({ deskRoot: root, input: { about: "system", plugin: "m365crawl", title: TITLE, body: BODY }, fileIssue: async () => filed })
  await assert.rejects(run({ result: "no_suitable_account" }), /issue on m365crawl was not filed \(no_suitable_account\)/u)
  assert.match(await readFriction(root), /on m365crawl: not filed \(no_suitable_account\)[\s\S]*admits chats only/u)
  assert.equal((await run({ result: "known", repo: "ourostack/m365crawl", url: "https://github.com/ourostack/m365crawl/issues/1" })).issue, "known")
})
