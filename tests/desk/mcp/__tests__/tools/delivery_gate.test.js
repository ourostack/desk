// The delivery gate: a pull request is delivered when its repo's own delivery rules say so (merge, a label, a ref).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { readFileSync } from "node:fs"
import { promises as fs } from "node:fs"
import { checkDelivery, findPullRequests, prDelivery, makeRunGh, makeRunGhApi, POLICY_PATH } from "../../../../../plugins/desk/mcp/src/tools/delivery-gate.js"
import { readSteps } from "../../../../../plugins/desk/mcp/src/desk/steps.js"
import { task_create, task_update, task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempRoot } from "../_temp_roots.js"
import { gapped, mkTempDeskRoot, readFront } from "./_helpers.js"

const PR = { kind: "pr", ref: "https://github.com/ourostack/desk/pull/200" }
const LABEL_RULE = { paths: ["plugins/desk/**"], delivered_at: { kind: "github_label", name: "released" } }
const MERGE_RULE = { paths: ["**"], delivered_at: { kind: "merge" } }
const POLICY = { schema_version: 1, rules: [LABEL_RULE, MERGE_RULE] }
const MERGED_AT = "2026-10-06T00:00:00Z"

// A fake GitHub: routes by path, records every request.
function fakeGitHub({
  policy = { status: 200, body: JSON.stringify(POLICY) },
  pr = { status: 200, body: { labels: [], merged_at: MERGED_AT, merge_commit_sha: "abc123" } },
  files = [{ status: 200, body: [{ filename: "plugins/desk/mcp/src/x.js" }] }],
  repo = { status: 200, body: { full_name: "ourostack/desk" } },
  policyByRef = null,
} = {}) {
  const calls = []
  const answer = ({ status, body }) => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) })
  const fetchFn = async (url, options) => {
    calls.push({ url, options })
    if (url.includes("/contents/")) {
      if (policyByRef === null) return answer(policy)
      const ref = /[?&]ref=([^&]+)/u.exec(url)
      return answer(policyByRef[ref === null ? "" : decodeURIComponent(ref[1])] ?? { status: 404, body: "" })
    }
    if (url.includes("/files?")) return answer(files[Math.min(Number(/&page=(\d+)/u.exec(url)[1]) - 1, files.length - 1)])
    if (url.endsWith("/repos/ourostack/desk")) return answer(repo)
    return answer(pr)
  }
  return { fetchFn, calls }
}
const ask = (fake, extra = {}) => prDelivery({ repo: "ourostack/desk", number: 200, env: {}, fetchFn: fake.fetchFn, ...extra })
const run = (fake, evidence = PR, env = {}) => checkDelivery({ evidence, env, fetchFn: fake.fetchFn })
const withPolicy = (policy, rest = {}) => fakeGitHub({ policy: { status: 200, body: policy }, ...rest })
const filesOf = (...names) => [{ status: 200, body: names.map((filename) => ({ filename })) }]

test("a pull request that carries the label is delivered", async () => {
  const fake = fakeGitHub({ pr: { status: 200, body: { labels: [{ name: "released" }], merged_at: MERGED_AT } } })
  const answer = await run(fake)
  assert.deepEqual(answer, { status: "delivered", basis: "carries the `released` label" })
  assert.equal(fake.calls[0].url, "https://api.github.com/repos/ourostack/desk/pulls/200")
  assert.equal(fake.calls[1].url, `https://api.github.com/repos/ourostack/desk/contents/${POLICY_PATH}`, "no base branch given: the default branch's rules")
})

test("an unlabeled pull request that changes a ruled path is undelivered, and the gap names it and what the release must carry", async () => {
  const answer = await run(fakeGitHub())
  assert.equal(answer.status, "undelivered")
  assert.equal(answer.gap, "ourostack/desk#200 is merged but not released: ourostack/desk says it is delivered once the pull request carries the `released` label")
  assert.match(answer.fix, /Check the release run/u)
})

test("a pull request that is not merged is never delivered, whatever the rules, and a missing one is noted before the merge-only shortcut", async () => {
  const unmerged = { status: 200, body: { labels: [{ name: "released" }], merged_at: null } }
  assert.equal((await run(fakeGitHub({ pr: unmerged }))).gap, "ourostack/desk#200 isn't merged")
  assert.deepEqual(await ask(withPolicy({ schema_version: 1, rules: [MERGE_RULE] }, { pr: unmerged })), { status: "undelivered", unmet: [{ need: "be merged" }], merged: false, state: "open" })
  const closed = { status: 200, body: { labels: [], merged_at: null, state: "closed" } }
  assert.equal((await ask(fakeGitHub({ pr: closed }))).state, "closed")
  assert.equal((await ask(fakeGitHub({ policy: { status: 404, body: "" }, pr: unmerged }))).status, "undelivered")
  assert.deepEqual(await ask(withPolicy({ schema_version: 1, rules: [MERGE_RULE] }, { pr: { status: 404, body: "" } })), { status: "not_found" })
})

test("the first matching rule wins for each file, and a pull request is delivered when every rule it matched is", async () => {
  // Crew files fall under the merge rule before the catch-all, and a Desk file under the label rule.
  const crewOnly = withPolicy({ schema_version: 1, rules: [LABEL_RULE, { paths: ["plugins/crew/**"], delivered_at: { kind: "merge" } }, { paths: ["**"], delivered_at: { kind: "github_label", name: "never" } }] }, { files: filesOf("plugins/crew/skills/a.md") })
  assert.equal((await ask(crewOnly)).status, "delivered")
  // A catch-all label rule still applies to a file nothing earlier matched.
  const stray = withPolicy({ schema_version: 1, rules: [LABEL_RULE, { paths: ["**"], delivered_at: { kind: "github_label", name: "never" } }] }, { files: filesOf("README.md") })
  assert.equal((await ask(stray)).status, "undelivered")
  const both = await ask(fakeGitHub({ files: filesOf("plugins/desk/changelog.d/x.md", "plugins/crew/a.md", "plugins/desk/b.md") }))
  assert.equal(both.status, "undelivered")
  assert.equal(both.unmet.length, 1, "one rule, however many of its files changed")
})

test("an unlabeled pull request that changes only merge-delivered paths is delivered by its merge", async () => {
  const answer = await ask(fakeGitHub({ files: filesOf("plugins/crew/skills/a.md", "tests/x.js") }))
  assert.deepEqual(answer, { status: "delivered", basis: "its changes deliver at merge" })
  assert.equal((await ask(fakeGitHub({ files: [{ status: 200, body: [] }] }))).status, "delivered")
})

test("a file that no rule matches is delivered at merge, and glob wildcards behave", async () => {
  const policy = { schema_version: 1, rules: [{ paths: ["docs/*.md", "a?c.txt", "x.y+z/**"], delivered_at: { kind: "github_label", name: "released" } }] }
  const delivered = async (...names) => (await ask(withPolicy(policy, { files: filesOf(...names) }))).status
  assert.equal(await delivered("other/file.js"), "delivered")
  assert.equal(await delivered("docs/a.md"), "undelivered")
  assert.equal(await delivered("docs/deep/a.md"), "delivered", "a single star stays inside one folder")
  assert.equal(await delivered("abc.txt"), "undelivered")
  assert.equal(await delivered("ab/c.txt"), "delivered", "a question mark is one character inside a folder")
  assert.equal(await delivered("x.y+z/a/b.js"), "undelivered", "dots and plus signs are literal and a double star crosses folders")
  assert.equal(await delivered("xay+z/a.js"), "delivered")
})

test("the files are read page by page, up to three pages", async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ filename: `tests/${i}.js` }))
  const fake = fakeGitHub({ files: [{ status: 200, body: full }, { status: 200, body: full }, { status: 200, body: [{ filename: "plugins/desk/late.js" }] }] })
  assert.equal((await ask(fake)).status, "undelivered")
  assert.equal(fake.calls.filter((call) => call.url.includes("/files?")).length, 3)
  const endless = fakeGitHub({ files: [{ status: 200, body: full }] })
  assert.equal((await ask(endless)).status, "not_verified")
  assert.equal(endless.calls.filter((call) => call.url.includes("/files?")).length, 3)
})

test("a recovered read must still prove the merge and every required label", async () => {
  const openReplies = ["{}", '{"labels":[],"merged_at":null}']
  const open = await ask(fakeGitHub(), { ghApi: async () => ({ status: 200, body: openReplies.shift() }) })
  assert.equal(open.status, "undelivered")
  assert.equal(open.merged, false)
  const full = Array.from({ length: 100 }, (_, i) => ({ filename: `tests/${i}.js` }))
  const fake = fakeGitHub({ files: [{ status: 200, body: full }, ...filesOf("plugins/desk/late.js")] })
  let reads = 0
  const fetchFn = async (url, options) => {
    if (url.endsWith("&page=2") && ++reads === 1) return { status: 200, text: async () => "[{}]" }
    return fake.fetchFn(url, options)
  }
  const answer = await ask({ fetchFn })
  assert.equal(answer.status, "undelivered")
  assert.equal(answer.unmet[0].delivered_at.name, "released")
  assert.equal(reads, 2)
})

test("a non-date, contradictory merge field or invalid file count cannot prove delivery", async () => {
  for (const fields of [{ merged_at: "false" }, { merged_at: "2026-02-30T00:00:00Z" }, { merged_at: MERGED_AT, merged: false }, { merged_at: MERGED_AT, changed_files: -1 }]) {
    const fake = fakeGitHub({ pr: { status: 200, body: { labels: [{ name: "released" }], ...fields } } })
    const answer = await ask(fake)
    assert.equal(answer.status, "not_verified")
    assert.equal(fake.calls.length, 2)
  }
})

test("files must account for the reported change count, including a short second page", async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ filename: `tests/${i}.js` }))
  for (const [count, pages] of [[1, [[]]], [102, [full, [{ filename: "tests/100.js" }]]]]) {
    const pr = { status: 200, body: { merged_at: MERGED_AT, labels: [], changed_files: count } }
    const fake = fakeGitHub({ pr, files: pages.map((body) => ({ status: 200, body })) })
    const answer = await ask(fake)
    assert.equal(answer.status, "not_verified")
    assert.equal(fake.calls.filter(({ url }) => url.endsWith(`&page=${pages.length}`)).length, 2)
  }
})

test("a 200 whose text stream fails gets one reread without exposing the error or guessing its size", async () => {
  const broken = { status: 200, text: async () => { throw new Error("private response detail") } }
  const fake = fakeGitHub()
  let reads = 0
  const recovered = await ask({ fetchFn: async (url, options) => ++reads === 1 ? broken : fake.fetchFn(url, options) })
  assert.equal(recovered.status, "undelivered")
  reads = 0
  const failed = await ask({ fetchFn: async () => { reads += 1; return broken } })
  assert.equal(failed.status, "not_verified")
  assert.match(failed.reason, /unreadable.*size unknown/u)
  assert.doesNotMatch(failed.reason, /private|0 bytes/u)
  assert.equal(reads, 2)
})

test("a failed request keeps its HTTP error, even when it follows an unreadable body", async () => {
  for (const status of [401, 403, 429, 502]) {
    const fake = fakeGitHub({ files: [{ status, body: "" }] })
    const answer = await ask(fake)
    assert.equal(answer.status, "not_verified")
    assert.match(answer.reason, new RegExp(`HTTP ${status}`, "u"))
    assert.equal(fake.calls.filter(({ url }) => url.includes("/files?")).length, 1)
  }
  const replies = [{ status: 200, body: "" }, { status: 429, body: "" }]
  const limited = await ask(fakeGitHub(), { ghApi: async () => replies.shift() })
  assert.match(limited.reason, /HTTP 429/u)
})

test("a repo with no policy defaults to merge and says no delivery rule is declared; all-merge rules ask nothing more", async () => {
  const none = await run(fakeGitHub({ policy: { status: 404, body: "" } }))
  assert.equal(none.status, "delivered")
  assert.match(none.basis, /^no delivery rule declared in ourostack\/desk/u)
  const merge = withPolicy({ schema_version: 1, rules: [MERGE_RULE] })
  assert.deepEqual(await ask(merge), { status: "delivered", basis: "every rule delivers at merge" })
  assert.ok(!merge.calls.some((call) => call.url.includes("/files?")))
})

test("the process environment is the default", async () => {
  const fake = fakeGitHub()
  const answer = await prDelivery({ repo: "ourostack/desk", number: 200, fetchFn: fake.fetchFn })
  assert.equal(answer.status, "undelivered")
})

test("a 404 for the rules file is believed only when the repo itself is visible", async () => {
  const hidden = await ask(fakeGitHub({ policy: { status: 404, body: "" }, repo: { status: 404, body: "" } }))
  assert.equal(hidden.status, "not_verified")
  assert.match(hidden.reason, /not visible to GitHub requests from here \(HTTP 404\).*set GH_TOKEN/u)
  const down = await ask({ fetchFn: async (url) => { if (url.includes("/contents/")) return { status: 404, text: async () => "" }; throw new Error("down") } })
  assert.match(down.reason, /unreachable/u)
})

test("a file listing that stops at its page cap with a full last page is not_verified", async () => {
  const full = { status: 200, body: Array.from({ length: 100 }, (_, i) => ({ filename: `tests/${i}.js` })) }
  const answer = await ask(fakeGitHub({ files: [full] }))
  assert.equal(answer.status, "not_verified")
  assert.match(answer.reason, /more than 300 files/u)
})

test("evidence that is not a GitHub pull request is not checked", async () => {
  const never = fakeGitHub()
  assert.equal(await run(never, { kind: "commit", ref: "abc1234" }), null)
  assert.equal(await run(never, { kind: "pr", ref: "https://dev.azure.com/o/p/_git/r/pullrequest/1" }), null)
  assert.equal(never.calls.length, 0)
})

test("a pull request GitHub does not know is a gap", async () => {
  assert.match((await run(fakeGitHub({ pr: { status: 404, body: "" } }))).gap, /doesn't exist on GitHub/u)
  assert.deepEqual(await ask(fakeGitHub({ pr: { status: 404, body: "" } })), { status: "not_found" })
})

test("every way GitHub cannot answer is not_verified, never refused", async () => {
  const reason = async (fake) => {
    const answer = await ask(fake)
    assert.equal(answer.status, "not_verified")
    return answer.reason
  }
  assert.match(await reason(fakeGitHub({ policy: { status: 403, body: "" } })), /delivery rules could not be read.*HTTP 403/u)
  assert.match(await reason(fakeGitHub({ policy: { status: 200, body: "not json" } })), /not a usable delivery policy/u)
  assert.match(await reason(fakeGitHub({ policy: { status: 200, body: { schema_version: 1 } } })), /not a usable/u)
  for (const rule of [null, { paths: [], delivered_at: { kind: "merge" } }, { paths: [1], delivered_at: { kind: "merge" } }, { paths: ["a"] }, { paths: ["a"], delivered_at: { kind: "carrier_pigeon" } }, { paths: ["a"], delivered_at: { kind: "github_label", name: "" } }, { paths: ["a"], delivered_at: { kind: "git_ref", pattern: "refs/tags/v*" } }]) {
    assert.match(await reason(withPolicy({ schema_version: 1, rules: [MERGE_RULE, rule] })), /not a usable/u, JSON.stringify(rule))
  }
  assert.match(await reason(fakeGitHub({ pr: { status: 502, body: "" } })), /ourostack\/desk#200 could not be read.*HTTP 502/u)
  assert.match(await reason(fakeGitHub({ pr: { status: 200, body: "{}" } })), /could not be read/u)
  assert.match(await reason(fakeGitHub({ pr: { status: 200, body: "null" } })), /could not be read/u)
  assert.match(await reason(fakeGitHub({ files: [{ status: 429, body: "" }] })), /files of ourostack\/desk#200 could not be read.*HTTP 429/u)
  assert.match(await reason(fakeGitHub({ files: [{ status: 200, body: "{}" }] })), /files of .* could not be read/u)
  const offline = { fetchFn: async () => { throw new Error("ENOTFOUND") }, calls: [] }
  assert.match(await reason(offline), /unreachable/u)
  const noPr = { fetchFn: async (url) => { if (url.includes("/contents/")) return { status: 200, text: async () => JSON.stringify(POLICY) }; throw new Error("down") } }
  assert.match(await reason(noPr), /pull request ourostack\/desk#200 could not be read.*unreachable/u)
  const noFiles = { fetchFn: async (url) => { if (url.includes("/files?")) throw new Error("down"); return { status: 200, text: async () => (url.includes("/contents/") ? JSON.stringify(POLICY) : JSON.stringify({ labels: [], merged_at: MERGED_AT })) } } }
  assert.match(await reason(noFiles), /files of .*unreachable/u)
})

test("a request that hangs is aborted at the budget and skipped", async () => {
  const hangs = (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
  const result = await checkDelivery({ evidence: PR, env: {}, fetchFn: hangs, budgetMs: 20 })
  assert.match(result.reason, /unreachable/u)
})

test("a token in the environment goes to api.github.com only; none means an anonymous request", async () => {
  const anon = fakeGitHub()
  await run(anon).catch(() => {})
  assert.equal(anon.calls[0].options.headers.Authorization, undefined)
  const withToken = fakeGitHub()
  await run(withToken, PR, { GH_TOKEN: " ", GITHUB_TOKEN: " tok " }).catch(() => {})
  assert.ok(withToken.calls.every((call) => call.url.startsWith("https://api.github.com/") && call.options.headers.Authorization === "Bearer tok"))
})

test("with no token in the environment, the token from gh is used for every request, asked once and kept in memory", async () => {
  const asked = []
  const ghRunner = async (args) => { asked.push(args); return "  from-gh\n" }
  const fake = fakeGitHub()
  await ask(fake, { ghRunner })
  assert.deepEqual(asked, [["auth", "token", "--hostname", "github.com"]])
  assert.ok(fake.calls.every((call) => call.options.headers.Authorization === "Bearer from-gh"))
  const later = fakeGitHub()
  await ask(later, { ghRunner })
  assert.equal(asked.length, 1, "remembered for the process")
  assert.equal(later.calls[0].options.headers.Authorization, "Bearer from-gh")
})

test("a token in the environment means gh is not asked", async () => {
  const ghRunner = async () => assert.fail("gh must not run")
  for (const env of [{ GH_TOKEN: "a" }, { GITHUB_TOKEN: "b" }]) {
    const fake = fakeGitHub()
    await ask(fake, { env, ghRunner })
    assert.equal(fake.calls[0].options.headers.Authorization, `Bearer ${Object.values(env)[0]}`)
  }
})

test("gh absent, signed out, failing or silent leaves the request anonymous", async () => {
  for (const ghRunner of [async () => { throw new Error("ENOENT") }, async () => "\n", async () => ""]) {
    const fake = fakeGitHub()
    await ask(fake, { ghRunner })
    assert.equal(fake.calls[0].options.headers.Authorization, undefined)
  }
})

test("a caller that injects its own fetch and no runner never runs gh", async () => {
  // Every other test here relies on this: a real gh would put the machine's token into a fake GitHub.
  const fake = fakeGitHub()
  await prDelivery({ repo: "ourostack/desk", number: 200, env: {}, fetchFn: fake.fetchFn })
  assert.equal(fake.calls[0].options.headers.Authorization, undefined)
})

test("checkDelivery passes the runner through", async () => {
  const fake = fakeGitHub()
  await checkDelivery({ evidence: PR, env: {}, fetchFn: fake.fetchFn, ghRunner: async () => "viaCheck" })
  assert.equal(fake.calls[0].options.headers.Authorization, "Bearer viaCheck")
})

test("the rules are read from the branch the pull request merged into", async () => {
  const fake = fakeGitHub({ pr: { status: 200, body: { labels: [], merged_at: MERGED_AT, base: { ref: "v2/alpha" } } } })
  await ask(fake)
  assert.equal(fake.calls[1].url, `https://api.github.com/repos/ourostack/desk/contents/${POLICY_PATH}?ref=v2%2Falpha`)
})

test("a pull request GitHub hides is not_verified, and one it shows as missing in a visible repo is not_found", async () => {
  const hidden = await ask(fakeGitHub({ pr: { status: 404, body: "" }, repo: { status: 404, body: "" } }))
  assert.equal(hidden.status, "not_verified")
  assert.match(hidden.reason, /not visible to GitHub requests from here.*set GH_TOKEN/u)
  assert.deepEqual(await ask(fakeGitHub({ pr: { status: 404, body: "" } })), { status: "not_found" })
})

test("a pull request GitHub cannot read (403, 429, 5xx, unreachable) is not_verified", async () => {
  for (const status of [403, 429, 500, 503, 0]) {
    const answer = await ask(fakeGitHub({ pr: { status, body: "" } }))
    assert.equal(answer.status, "not_verified", String(status))
    assert.match(answer.reason, /could not be read from GitHub/u)
  }
})

const MERGED = (ref) => ({ status: 200, body: { labels: [], merged_at: MERGED_AT, base: { ref } } })

test("a base branch without a rules file falls back to the default branch's rules", async () => {
  const fake = fakeGitHub({ pr: MERGED("release/x"), repo: { status: 200, body: { default_branch: "main" } }, policyByRef: { "": { status: 200, body: JSON.stringify(POLICY) } } })
  assert.equal((await ask(fake)).status, "undelivered")
  const urls = fake.calls.map((call) => call.url)
  assert.ok(urls.some((url) => url.endsWith(`/contents/${POLICY_PATH}?ref=release%2Fx`)))
  assert.ok(urls.some((url) => url.endsWith(`/contents/${POLICY_PATH}`)))
})

test("a base branch with its own rules file does not read the default branch's", async () => {
  const merge = { status: 200, body: JSON.stringify({ schema_version: 1, rules: [MERGE_RULE] }) }
  const fake = fakeGitHub({ pr: MERGED("v2-alpha"), policyByRef: { "v2-alpha": merge, "": { status: 200, body: JSON.stringify(POLICY) } } })
  assert.deepEqual(await ask(fake), { status: "delivered", basis: "every rule delivers at merge" })
  assert.ok(!fake.calls.some((call) => call.url.endsWith(`/contents/${POLICY_PATH}`)))
})

test("with no rules on the base branch or the default branch, merge counts as delivery; on the default branch there is no second read", async () => {
  const none = fakeGitHub({ pr: MERGED("release/x"), repo: { status: 200, body: { default_branch: "main" } }, policyByRef: {} })
  assert.match((await ask(none)).basis, /^no delivery rule declared/u)
  assert.equal(none.calls.filter((call) => call.url.includes("/contents/")).length, 2)
  const onDefault = fakeGitHub({ pr: MERGED("main"), repo: { status: 200, body: { default_branch: "main" } }, policyByRef: {} })
  assert.match((await ask(onDefault)).basis, /^no delivery rule declared/u)
  assert.equal(onDefault.calls.filter((call) => call.url.includes("/contents/")).length, 1)
})

test("an unmerged pull request is undelivered before any rules are read, even when the rules are unreadable", async () => {
  const fake = fakeGitHub({ pr: { status: 200, body: { labels: [], merged_at: null, base: { ref: "main" } } }, policy: { status: 500, body: "" } })
  assert.deepEqual(await ask(fake), { status: "undelivered", unmet: [{ need: "be merged" }], merged: false, state: "open" })
  assert.ok(!fake.calls.some((call) => call.url.includes("/contents/")))
})

test("the real gh runner passes its arguments and time limit to execFile, and maps its result and error", async () => {
  const seen = []
  const ok = makeRunGh((file, args, options, done) => { seen.push({ file, args, options }); done(null, Buffer.from("tok\n")) })
  assert.equal(await ok(["auth", "token"]), "tok\n")
  assert.deepEqual(seen[0].file, "gh")
  assert.deepEqual(seen[0].args, ["auth", "token"])
  assert.equal(seen[0].options.timeout, 3000)
  const bad = makeRunGh((file, args, options, done) => done(new Error("ENOENT")))
  await assert.rejects(bad([]), /ENOENT/u)
})

test("concurrent gh lookups share one call", async () => {
  let asks = 0
  const slow = async () => { asks += 1; await new Promise((resolve) => setTimeout(resolve, 10)); return "tok" }
  await Promise.all([ask(fakeGitHub(), { ghRunner: slow }), ask(fakeGitHub(), { ghRunner: slow })])
  assert.equal(asks, 1)
})

test("a failed gh lookup is remembered for 60 seconds, then asked again; a token is kept for the process", async () => {
  let clock = 1000
  const now = () => clock
  let asks = 0
  let answer = null
  const flaky = async () => { asks += 1; if (answer === null) throw new Error("timeout"); return answer }
  await ask(fakeGitHub(), { ghRunner: flaky, now })
  clock += 59000
  await ask(fakeGitHub(), { ghRunner: flaky, now })
  assert.equal(asks, 1, "within 60 seconds the failure is reused")
  clock += 2000
  answer = "late"
  const late = fakeGitHub()
  await ask(late, { ghRunner: flaky, now })
  assert.equal(asks, 2, "after 60 seconds it asks again")
  assert.equal(late.calls[0].options.headers.Authorization, "Bearer late")
  clock += 10 * 60000
  await ask(fakeGitHub(), { ghRunner: flaky, now })
  assert.equal(asks, 2, "a token does not expire")
})

// A GitHub that refuses one token with 401 and answers everything else as the plain fake does.
function refusing(bad) {
  const fake = fakeGitHub()
  const fetchFn = async (url, options) => {
    if (options.headers.Authorization === `Bearer ${bad}`) { fake.calls.push({ url, options }); return { status: 401, text: async () => "" } }
    return fake.fetchFn(url, options)
  }
  return { fetchFn, calls: fake.calls }
}

test("a 401 on a gh token drops it and repeats the request anonymously, for the rest of the call and the next minute", async () => {
  let clock = 0
  const now = () => clock
  let asks = 0
  const ghRunner = async () => { asks += 1; return "revoked" }
  const fake = refusing("revoked")
  const answer = await ask(fake, { ghRunner, now })
  assert.equal(answer.status, "undelivered", "the public answer, not not_verified")
  assert.equal(fake.calls[0].options.headers.Authorization, "Bearer revoked")
  assert.equal(fake.calls[1].options.headers.Authorization, undefined)
  assert.ok(fake.calls.slice(1).every((call) => call.options.headers.Authorization === undefined))
  clock += 1000
  await ask(fakeGitHub(), { ghRunner, now })
  assert.equal(asks, 1, "the refused token is not asked for again at once")
})

test("a 401 on a token from the environment is left alone", async () => {
  const fake = refusing("mine")
  const answer = await ask(fake, { env: { GH_TOKEN: "mine" }, ghRunner: async () => assert.fail("gh must not run") })
  assert.equal(answer.status, "not_verified")
  assert.equal(fake.calls.length, 1)
})

test("a node:test run with no fetch of its own makes no request", async () => {
  assert.equal(await checkDelivery({ evidence: PR, env: { NODE_TEST_CONTEXT: "child" } }), null)
})

test("with no env given the process environment is used", async () => {
  assert.equal(await checkDelivery({ evidence: PR }), null)
})

// ── this repo's own policy ──────────────────────────────────────────────────

test("this repo's delivery policy covers Desk's own path and nothing that ships at merge", async () => {
  const policy = JSON.parse(readFileSync(new URL("../../../../../.desk/delivery.json", import.meta.url), "utf8"))
  const gate = async (...names) => (await ask(withPolicy(policy, { files: filesOf(...names) }))).status
  assert.equal(await gate("plugins/desk/mcp/src/a.js"), "undelivered")
  assert.equal(await gate("plugins/desk/changelog.d/x.md", "plugins/crew/a.md"), "undelivered")
  // Crew, Superpowers and Plain Language bump their own version in the pull request (check-release-integrity.cjs), and Claude Code reads the marketplace from main: a merge delivers them.
  for (const names of [["plugins/crew/skills/a.md"], ["plugins/superpowers/a.md"], ["plugins/plain-language/a.md"], ["tests/desk/a.js", ".github/workflows/x.yml", "README.md"]]) {
    assert.equal(await gate(...names), "delivered", names.join())
  }
})

// ── through the tools ───────────────────────────────────────────────────────

async function deskWithTask(slug) {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug, title: "T" } })
  return root
}

test("task_update finishes on an undelivered PR and says so on the card; the released PR clears the gap and says why", async () => {
  const root = await deskWithTask("gated")
  const file = path.join(root, "t", "gated", "task.md")
  const early = await task_update({ deskRoot: root, input: { track: "t", slug: "gated", frontmatter: { status: "done" }, evidence: PR }, fetchFn: fakeGitHub().fetchFn })
  gapped(early, /ourostack\/desk#200 is merged but not released/u)
  assert.equal(early.delivery_check, undefined)
  assert.match(early.signoff_packet[1], /merged but not released/u, "the person reads it too")
  assert.match((await readFront(file)).data.evidence_gaps[0], /merged but not released/u)
  const released = fakeGitHub({ pr: { status: 200, body: { labels: [{ name: "released" }], merged_at: MERGED_AT } } })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "gated", frontmatter: { status: "done" }, evidence: PR }, fetchFn: released.fetchFn })
  const { data } = await readFront(file)
  assert.deepEqual([data.status, data.evidence_gaps], ["done", undefined])
  assert.equal(result.delivery_check, "delivered: carries the `released` label")
})

test("task_update closes a task offline and says the delivery was not verified", async () => {
  const root = await deskWithTask("offline")
  const offline = { fetchFn: async () => { throw new Error("down") } }
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "offline", frontmatter: { status: "done" }, evidence: PR }, fetchFn: offline.fetchFn })
  assert.equal((await readFront(path.join(root, "t", "offline", "task.md"))).data.status, "done")
  assert.match(result.delivery_check, /^not verified: .*unreachable.*confirm it is delivered/u)
})

test("task_update on a repo with no rules says so", async () => {
  const root = await deskWithTask("norules")
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "norules", frontmatter: { status: "done" }, evidence: PR }, fetchFn: fakeGitHub({ policy: { status: 404, body: "" } }).fetchFn })
  assert.match(result.delivery_check, /^delivered: no delivery rule declared in ourostack\/desk/u)
})

test("task_archive finishes an undelivered PR's task and says it isn't released", async () => {
  const root = await deskWithTask("archived")
  gapped(await task_archive({ deskRoot: root, input: { track: "t", slug: "archived", evidence: PR }, fetchFn: fakeGitHub().fetchFn }), /is merged but not released/u)
})

test("findPullRequests finds every distinct GitHub pull request URL inside some text", () => {
  assert.deepEqual(findPullRequests("blocked on https://github.com/o/r/pull/12/files and https://github.com/o/r/pull/13 (was: https://github.com/o/r/pull/12)"), [
    { repo: "o/r", number: 12, url: "https://github.com/o/r/pull/12" },
    { repo: "o/r", number: 13, url: "https://github.com/o/r/pull/13" },
  ])
  assert.deepEqual(findPullRequests("https://dev.azure.com/o/p/_git/r/pullrequest/3"), [])
  assert.deepEqual(findPullRequests("waits on infra"), [])
})

test("findPullRequests ignores citations, not other links to the same PR", () => {
  const url = "https://github.com/o/r/pull/12"
  const citation = `${url}#issuecomment-345`
  assert.deepEqual(findPullRequests(`${citation} [review](${url}#pullrequestreview-45) ${url}/files?w=1#discussion_r67`), [])
  assert.deepEqual(findPullRequests(`${url}/files,${citation}`), [{ repo: "o/r", number: 12, url }])
  assert.deepEqual(findPullRequests(`![proof](edit.png) [${url}](${citation} "comment")`), [])
  for (const link of [url, `${url}/files#diff-123`, `${url}/commits`]) {
    assert.deepEqual(findPullRequests(`[${url}](${citation}) ${link} ${citation}`), [{ repo: "o/r", number: 12, url }])
  }
})

test("a card another session changes during the delivery check keeps both changes when the PR closes it", async () => {
  const root = await deskWithTask("raced")
  const file = path.join(root, "t", "raced", "task.md")
  const released = fakeGitHub({ pr: { status: 200, body: { labels: [{ name: "released" }], merged_at: MERGED_AT } } })
  let touched = false
  const meanwhile = async (address, options) => {
    if (!touched) {
      touched = true
      await fs.writeFile(file, `${(await fs.readFile(file, "utf8")).replace(/\n$/u, "")}\n\nAnother session was here.\n`.replace("status: drafting", "status: drafting\nowner: ari"))
    }
    return released.fetchFn(address, options)
  }
  await task_update({ deskRoot: root, input: { track: "t", slug: "raced", frontmatter: { status: "done" }, evidence: PR }, fetchFn: meanwhile })
  const card = await readFront(file)
  assert.equal(card.data.status, "done")
  assert.equal(card.data.owner, "ari")
  assert.match(card.content, /Another session was here\./u)
})

// ── repository-scoped `gh api` routing & wrapper resolution ─────────────────

test("makeRunGhApi invokes repository-scoped gh api with untouched env, prepends local wrapper when executable, and classifies errors without retrying denials", async () => {
  const seen = []
  const run = (reply) => makeRunGhApi((file, args, options, done) => { seen.push({ file, args, options }); reply(done) })

  // 200 success with no HOME leaves env untouched.
  const ok = await run((done) => done(null, '{"ok":true}', ""))("/repos/acme-work/widget/pulls/42", "application/vnd.github+json", { env: { GH_TOKEN: "ambient-tok", GH_HOST: "github.com" }, budgetMs: 4321, platform: "linux" })
  assert.deepEqual(ok, { ok: true, status: 200, body: '{"ok":true}' })
  assert.equal(seen[0].file, "gh")
  assert.deepEqual(seen[0].args, ["api", "--hostname", "github.com", "/repos/acme-work/widget/pulls/42", "-H", "Accept: application/vnd.github+json"])
  assert.equal(seen[0].options.timeout, 4321)
  assert.equal(seen[0].options.maxBuffer, 4 * 1024 * 1024)
  assert.equal(seen[0].options.env.GH_TOKEN, "ambient-tok", "host token is never stripped")
  assert.equal(seen[0].options.env.GH_HOST, "github.com", "host settings are never stripped")

  // ENOENT requests one fallback to direct fetch.
  assert.deepEqual(
    await run((done) => done(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }), "", ""))("/repos/a/b", "application/vnd.github+json", { env: {}, budgetMs: 1000, platform: "linux" }),
    { fallback: "enoent" },
  )

  // HTTP statuses in stderr map cleanly to their exact status code.
  for (const code of [401, 403, 404, 429, 502]) {
    assert.deepEqual(
      await run((done) => done(new Error("exit 1"), "", `gh: Error (HTTP ${code})\n`))("/repos/a/b", "application/vnd.github+json", { env: {}, budgetMs: 1000, platform: "linux" }),
      { ok: false, status: code, body: "" },
    )
  }

  // Signed-out gh reports unauthenticated fallback.
  const unauth = await run((done) => done(new Error("exit 1"), "", "To get started with GitHub CLI, please run:  gh auth login\n"))("/repos/a/b", "application/vnd.github+json", { env: {}, budgetMs: 1000, platform: "linux" })
  assert.equal(unauth.fallback, "unauthenticated")
  assert.match(unauth.detail, /GitHub CLI/u)

  // Quota hold / non-HTTP refusal preserves concise first line and redacts authorization_request URLs.
  const quota = await run((done) => done(new Error("exit 3"), "", "gh quota: on hold https://github.com/login?authorization_request=secret123 until 04:00Z\nsecond line"))("/repos/a/b", "application/vnd.github+json", { env: {}, budgetMs: 1000, platform: "linux" })
  assert.deepEqual(quota, { ok: false, status: 0, body: "", detail: "gh quota: on hold <redacted> until 04:00Z" })

  // Empty stderr falls back to error.message, then generic detail.
  const fromMsg = await run((done) => done(new Error("timed out"), "", undefined))("/repos/a/b", "application/vnd.github+json", { env: {}, budgetMs: 1000, platform: "linux" })
  assert.deepEqual(fromMsg, { ok: false, status: 0, body: "", detail: "timed out" })
  const bare = await run((done) => done(new Error(""), "", ""))("/repos/a/b", "application/vnd.github+json", { env: {}, budgetMs: 1000, platform: "linux" })
  assert.deepEqual(bare, { ok: false, status: 0, body: "", detail: "gh api failed" })

  assert.equal(typeof makeRunGh(), "function")
  // Windows wrapper discovery checks gh.exe and gh.com (ignoring directories), reads USERPROFILE, deduplicates Path case-insensitively, and creates Path if absent.
  const winHome = await mkTempRoot("desk-gh-win-")
  const winBin = path.join(winHome, ".local", "bin")
  await fs.mkdir(path.join(winBin, "gh.exe"), { recursive: true })
  const winEmpty = []
  await makeRunGhApi((file, args, options, done) => { winEmpty.push(options.env); done(null, "{}", "") })("/repos/a/b", "application/vnd.github+json", { env: { USERPROFILE: winHome, Path: "C:\\Bundled" }, budgetMs: 1000, platform: "win32" })
  assert.equal(winEmpty[0].Path, "C:\\Bundled", "directory gh.exe and absent gh.com leave Path alone")

  await fs.writeFile(path.join(winBin, "gh.com"), "stub")
  const winHit = []
  await makeRunGhApi((file, args, options, done) => { winHit.push(options.env); done(null, "{}", "") })("/repos/a/b", "application/vnd.github+json", { env: { USERPROFILE: winHome, path: `C:\\Bundled;${winBin.toUpperCase()}\\;`, GH_TOKEN: "keep-me" }, budgetMs: 1000, platform: "win32" })
  assert.equal(winHit[0].path, `${winBin};C:\\Bundled`)
  assert.equal(winHit[0].GH_TOKEN, "keep-me")

  const winNoPath = []
  await makeRunGhApi((file, args, options, done) => { winNoPath.push(options.env); done(null, "{}", "") })("/repos/a/b", "application/vnd.github+json", { env: { USERPROFILE: winHome }, budgetMs: 1000, platform: "win32" })
  assert.equal(winNoPath[0].Path, winBin)

  // POSIX non-file or non-executable .local/bin/gh does not alter PATH.
  const posixHome = await mkTempRoot("desk-gh-posix-")
  const posixBin = path.join(posixHome, ".local", "bin")
  await fs.mkdir(path.join(posixBin, "gh"), { recursive: true })
  const dirSeen = []
  await makeRunGhApi((file, args, options, done) => { dirSeen.push(options.env); done(null, "{}", "") })("/repos/a/b", "application/vnd.github+json", { env: { HOME: posixHome, PATH: "/usr/bin" }, budgetMs: 1000, platform: "linux" })
  assert.equal(dirSeen[0].PATH, "/usr/bin", "a directory named gh is ignored")

  await fs.rmdir(path.join(posixBin, "gh"))
  await fs.writeFile(path.join(posixBin, "gh"), "#!/bin/sh\n")
  if (process.platform !== "win32") {
    await fs.chmod(path.join(posixBin, "gh"), 0o644)
    const noExec = []
    await makeRunGhApi((file, args, options, done) => { noExec.push(options.env); done(null, "{}", "") })("/repos/a/b", "application/vnd.github+json", { env: { HOME: posixHome, PATH: "/usr/bin" }, budgetMs: 1000, platform: "linux" })
    assert.equal(noExec[0].PATH, "/usr/bin", "non-executable gh is ignored")

    await fs.chmod(path.join(posixBin, "gh"), 0o755)
    const okExec = []
    await makeRunGhApi((file, args, options, done) => { okExec.push(options.env); done(null, "{}", "") })("/repos/a/b", "application/vnd.github+json", { env: { HOME: posixHome, PATH: `/usr/bin:${posixBin}/` }, budgetMs: 1000, platform: "linux" })
    assert.equal(okExec[0].PATH, `${posixBin}:/usr/bin`)
  }
})

test("ghApi handles ENOENT and unauthenticated fallbacks safely without retrying denials or stripping env tokens", async () => {
  // ENOENT falls back once to direct fetch (using env.GH_TOKEN when set) and does not re-call ghApi on later reads.
  let apiCalls = 0
  const enoentApi = async () => { apiCalls += 1; return { fallback: "enoent" } }
  const fake = fakeGitHub({ policy: { status: 404, body: "" } })
  const viaEnv = await prDelivery({ repo: "ourostack/desk", number: 200, env: { GH_TOKEN: "tok-fallback" }, fetchFn: fake.fetchFn, ghApi: enoentApi })
  assert.equal(viaEnv.status, "delivered")
  assert.equal(apiCalls, 1)
  assert.ok(fake.calls.every((call) => call.options.headers.Authorization === "Bearer tok-fallback"))

  // Unauthenticated gh with no env token falls back once to anonymous fetch for a public repo.
  let unauthCalls = 0
  const unauthApi = async () => { unauthCalls += 1; return { fallback: "unauthenticated", detail: "not logged into any GitHub hosts" } }
  const pub = fakeGitHub({ policy: { status: 404, body: "" } })
  const viaAnon = await prDelivery({ repo: "ourostack/desk", number: 200, env: {}, fetchFn: pub.fetchFn, ghApi: unauthApi })
  assert.equal(viaAnon.status, "delivered")
  assert.equal(unauthCalls, 1)
  assert.ok(pub.calls.every((call) => call.options.headers.Authorization === undefined))

  // Unauthenticated gh when an explicit env token WAS set never strips or bypasses the token: returns not_verified.
  const neverFetch = async () => assert.fail("must not fall back anonymously when env token is set")
  const refused = await prDelivery({ repo: "ourostack/desk", number: 200, env: { GH_TOKEN: "host-tok" }, fetchFn: neverFetch, ghApi: unauthApi })
  assert.equal(refused.status, "not_verified")
  assert.match(refused.reason, /not logged into any GitHub hosts/u)

  // Explicit 403, 401, and quota refusal stay not_verified in exactly 1 call (zero retries, zero fetch fallback).
  for (const [reply, pattern] of [
    [{ ok: false, status: 403, body: "" }, /HTTP 403/u],
    [{ ok: false, status: 401, body: "" }, /HTTP 401/u],
    [{ ok: false, status: 0, body: "", detail: "gh quota: on hold until 04:00Z" }, /gh quota: on hold until 04:00Z/u],
  ]) {
    let count = 0
    const res = await prDelivery({ repo: "acme-work/secret", number: 42, env: { GH_TOKEN: "host-tok" }, fetchFn: neverFetch, ghApi: async () => { count += 1; return reply } })
    assert.equal(res.status, "not_verified")
    assert.match(res.reason, pattern)
    assert.equal(count, 1, "strict single-route check: zero retries after denial or refusal")
  }

  // Hidden repo (404 on PR and 404 on /repos/<repo>) stays not_verified in exactly 2 calls.
  const hiddenRoutes = []
  const hidden = await prDelivery({
    repo: "acme-work/secret",
    number: 42,
    env: { GH_TOKEN: "host-tok" },
    fetchFn: neverFetch,
    ghApi: async (route) => { hiddenRoutes.push(route); return { ok: false, status: 404, body: "" } },
  })
  assert.equal(hidden.status, "not_verified")
  assert.deepEqual(hiddenRoutes, ["/repos/acme-work/secret/pulls/42", "/repos/acme-work/secret"])

  // Visible repo (200) with missing PR (404) returns not_found.
  const missing = await prDelivery({
    repo: "acme-work/widget",
    number: 999,
    env: { GH_TOKEN: "host-tok" },
    fetchFn: neverFetch,
    ghApi: async (route) => (route === "/repos/acme-work/widget" ? { ok: true, status: 200, body: '{"default_branch":"main"}' } : { ok: false, status: 404, body: "" }),
  })
  assert.deepEqual(missing, { status: "not_found" })
})

test("real synthetic ~/.local/bin/gh wrapper routes repository-scoped gh api ahead of bundled gh without touching GH_TOKEN, including task_update and task_archive", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX shell wrapper fixture; Windows path resolution is verified above")
  const base = await mkTempRoot("desk-gh-wrapper-")
  const home = path.join(base, "home")
  const localBin = path.join(home, ".local", "bin")
  const bundledBin = path.join(base, "bundled")
  const logFile = path.join(base, "calls.jsonl")
  const stateFile = path.join(base, "state.json")
  await fs.mkdir(localBin, { recursive: true })
  await fs.mkdir(bundledBin, { recursive: true })

  // A dummy bundled `gh` earlier on PATH that always fails if reached.
  const bundledGh = path.join(bundledBin, "gh")
  await fs.writeFile(bundledGh, "#!/bin/sh\necho 'bundled gh must not run when operator wrapper exists' >&2\nexit 99\n")
  await fs.chmod(bundledGh, 0o755)

  // A synthetic maintained operator wrapper in ~/.local/bin/gh backed by Node.
  const helper = path.join(base, "wrapper.mjs")
  await fs.writeFile(helper, [
    'import { appendFileSync, readFileSync } from "node:fs"',
    `const logFile = ${JSON.stringify(logFile)}`,
    `const stateFile = ${JSON.stringify(stateFile)}`,
    'const args = process.argv.slice(2)',
    'appendFileSync(logFile, JSON.stringify({ args, ghToken: process.env.GH_TOKEN ?? null, ghHost: process.env.GH_HOST ?? null }) + "\\n")',
    'const state = JSON.parse(readFileSync(stateFile, "utf8"))',
    'const route = args[3] ?? ""',
    'const reply = state[route] ?? { status: 404, stderr: "gh: Not Found (HTTP 404)" }',
    'if (reply.status === 200) { process.stdout.write(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)); process.exit(0) }',
    'process.stderr.write((reply.stderr ?? `gh: Error (HTTP ${reply.status})`) + "\\n")',
    'process.exit(reply.exit ?? 1)',
    "",
  ].join("\n"))
  const localGh = path.join(localBin, "gh")
  await fs.writeFile(localGh, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} "$@"\n`)
  await fs.chmod(localGh, 0o755)

  const env = { HOME: home, PATH: `${bundledBin}:${process.env.PATH ?? ""}`, GH_TOKEN: "ambient-host-token", GH_HOST: "github.com" }
  const readLog = async () => (await fs.readFile(logFile, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const setState = async (routes) => {
    await fs.writeFile(stateFile, JSON.stringify(routes))
    await fs.writeFile(logFile, "")
  }
  const ghApi = makeRunGhApi()

  // 1. Cross-account private PR with no .desk/delivery.json transitions task_update step from in progress -> delivered.
  await setState({
    "/repos/acme-work/widget/pulls/42": { status: 200, body: { merged_at: "2026-10-06T00:00:00Z", labels: [], base: { ref: "main" } } },
    "/repos/acme-work/widget": { status: 200, body: { full_name: "acme-work/widget", default_branch: "main" } },
  })
  const prUrl = "https://github.com/acme-work/widget/pull/42"
  const root = await mkTempDeskRoot()
  const body = `## Outcome\n\nShip widget.\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| ship | — | widget | in progress | — |\n`
  await task_create({ deskRoot: root, input: { track: "t", slug: "routed-step", title: "Routed step", body, repos: [{ name: "widget" }] } })
  const stepResult = await task_update({ deskRoot: root, input: { track: "t", slug: "routed-step", step: { id: "ship", evidence: prUrl } }, env, ghApi })
  assert.deepEqual(stepResult.steps_refreshed, ["ship: in progress -> delivered"])
  const rows = readSteps((await fs.readFile(path.join(root, "t", "routed-step", "task.md"), "utf8")).replace(/^---[\s\S]*?\n---\n/u, "")).rows
  assert.equal(rows[0].state, "delivered")
  const calls1 = await readLog()
  assert.ok(calls1.length === 3 && calls1.every((c) => c.ghToken === "ambient-host-token" && c.ghHost === "github.com"), "wrapper ran with ambient GH_TOKEN and GH_HOST untouched")
  assert.ok(calls1.every((c) => c.args[0] === "api"), "zero gh auth token calls")

  // 2. Done evidence without ## Steps closes cleanly through the same wrapper.
  const doneRoot = await deskWithTask("routed-done")
  const doneResult = await task_update({ deskRoot: doneRoot, input: { track: "t", slug: "routed-done", frontmatter: { status: "done" }, evidence: { kind: "pr", ref: prUrl } }, env, ghApi })
  assert.match(doneResult.delivery_check, /^delivered: no delivery rule declared in acme-work\/widget/u)

  // 3. Repo with .desk/delivery.json label rule: unlabeled -> undelivered (a gap), labeled -> delivered.
  const labelPolicy = JSON.stringify({ schema_version: 1, rules: [{ paths: ["src/**"], delivered_at: { kind: "github_label", name: "released" } }] })
  await setState({
    "/repos/acme-work/widget/pulls/42": { status: 200, body: { merged_at: "2026-10-06T00:00:00Z", labels: [], base: { ref: "main" } } },
    [`/repos/acme-work/widget/contents/${POLICY_PATH}?ref=main`]: { status: 200, body: labelPolicy },
    "/repos/acme-work/widget/pulls/42/files?per_page=100&page=1": { status: 200, body: [{ filename: "src/app.js" }] },
  })
  const archiveRoot = await deskWithTask("routed-archive")
  gapped(await task_archive({ deskRoot: archiveRoot, input: { track: "t", slug: "routed-archive", evidence: { kind: "pr", ref: prUrl } }, env, ghApi }), /is merged but not released/u)
  await setState({
    "/repos/acme-work/widget/pulls/42": { status: 200, body: { merged_at: "2026-10-06T00:00:00Z", labels: [{ name: "released" }], base: { ref: "main" } } },
    [`/repos/acme-work/widget/contents/${POLICY_PATH}?ref=main`]: { status: 200, body: labelPolicy },
    "/repos/acme-work/widget/pulls/42/files?per_page=100&page=1": { status: 200, body: [{ filename: "src/app.js" }] },
  })
  assert.deepEqual(await prDelivery({ repo: "acme-work/widget", number: 42, env, ghApi }), { status: "delivered", basis: "carries the `released` label" })

  // 4. Actual 404 denial keeps step in progress as not_verified with strictly 2 calls (PR + repo), zero retries.
  await setState({})
  const deniedRoot = await mkTempDeskRoot()
  await task_create({ deskRoot: deniedRoot, input: { track: "t", slug: "denied-step", title: "Denied step", body, repos: [{ name: "widget" }] } })
  const deniedResult = await task_update({ deskRoot: deniedRoot, input: { track: "t", slug: "denied-step", step: { id: "ship", evidence: prUrl } }, env, ghApi })
  assert.equal(deniedResult.steps_refreshed, undefined)
  assert.match(deniedResult.steps_notes[0], /^step ship: not verified \(acme-work\/widget is not visible.*HTTP 404/u)
  const deniedCalls = await readLog()
  assert.deepEqual(deniedCalls.map((c) => c.args[3]), ["/repos/acme-work/widget/pulls/42", "/repos/acme-work/widget"])
})
