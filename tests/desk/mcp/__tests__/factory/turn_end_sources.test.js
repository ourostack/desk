import { test } from "node:test"
import assert from "node:assert/strict"
import { observeShellConditions } from "../../../../../plugins/desk/hooks/lib/turn-end-sources.cjs"
import { judge } from "../../../../../plugins/desk/hooks/lib/turn-end-gate.cjs"

const PR = { html_url: "https://github.com/owner/repo/pull/42", state: "closed", merged: true }
const READ = "gh api repos/owner/repo/pulls/42"

function observed(command, result, copilotSuccess = false) {
  const conditions = []
  observeShellConditions(command.split(" "), typeof result === "string" ? result : JSON.stringify(result),
    (id, source) => conditions.push({ id, source }), copilotSuccess)
  return conditions
}

test("a plain gh api read verifies a wait on an existing PR without claiming it as shipped (#3592)", () => {
  const evidence = { conditions: observed(READ, PR), wakes: ["wake"] }
  const fields = { on: "CI", condition: PR.html_url, wake: "wake", expires: "2026-01-01T02:00:00Z", blocks: "publish" }
  const now = Date.parse("2026-01-01T00:00:00Z")
  const wait = judge({ kind: "waiting", fields }, evidence, now)
  assert.ok(wait.ok, wait.why)
  assert.deepEqual(wait.record.condition, {
    kind: "github_pr", id: "github_pr:owner/repo#42", repo: "owner/repo", number: 42, url: PR.html_url, verified: true, source: "gh api",
  })
  assert.equal(judge({ kind: "done", fields: { shipped: PR.html_url } }, evidence, now).ok, false)
})

test("only a successful Copilot gh api result can end with one exact shell completion line", () => {
  const json = JSON.stringify(PR)
  const trailer = "<shellId: 17 completed with exit code 0>"
  assert.deepEqual(observed(READ, `${json}\r\n${trailer}`, true), [{ id: "github_pr:owner/repo#42", source: "gh api" }])
  for (const suffix of [
    trailer, `\n${trailer}\n${trailer}`, `\nextra\n${trailer}`, `\n${trailer}\nextra`,
    "\n<shellId: x completed with exit code 0>", "\n<shellId: 17 completed with exit code 1>", "\n<shellId: 17 completed with exit code 0",
  ]) assert.deepEqual(observed(READ, json + suffix, true), [], suffix)
  assert.deepEqual(observed(READ, `${json.padEnd(512 * 1024)}\n${trailer}`, true), [])
  assert.deepEqual(observed(READ, `${json}\n${trailer}`), [])
  assert.deepEqual(observed("gh pr view --json url", `{"url":"${PR.html_url}"}\n${trailer}`, true), [])
})

test("a PR creation also verifies a wait before Copilot's shell completion line (#3619)", () => {
  const trailer = "\n<shellId: 1 completed with exit code 0>"
  for (const [source, output] of [["gh pr create", PR.html_url], ["gh ouro-pr", `${PR.html_url}\nouro-pr: opened`]]) {
    assert.deepEqual(observed(source, output + trailer, true), [{ id: "github_pr:owner/repo#42", source }])
    assert.deepEqual(observed(source, output + trailer), [])
    assert.deepEqual(observed(source, output + trailer + trailer, true), [])
    assert.deepEqual(observed(source, `${output}\nextra${trailer}`, true), [])
  }
  assert.deepEqual(observed("gh issue create", `https://github.com/owner/repo/issues/42${trailer}`, true), [])
})

test("only PR creation options, not title or body text, can rule out an observation (#3619)", () => {
  const output = `${PR.html_url}\n<shellId: 1 completed with exit code 0>`
  for (const source of ["gh pr create", "gh ouro-pr"]) {
    for (const args of ["--title --web --body --dry-run", "-t -w -b --help"]) {
      assert.deepEqual(observed(`${source} ${args}`, output, true), [{ id: "github_pr:owner/repo#42", source }])
    }
    for (const flag of ["--dry-run=true", "--web=true", "--help=true", "-w=1", "-h=true"]) {
      assert.deepEqual(observed(`${source} --title=sample ${flag}`, output, true), [], flag)
    }
  }
})

test("gh api binds a single REST resource to its web URL and a job to its parent run", () => {
  const run = "https://github.com/Owner/Repo/actions/runs/77"
  const api = "https://api.github.com/repos/owner/repo"
  const cases = [
    [`${READ} --method=GET`, { ...PR, number: 42, id: 1234, url: `${api}/pulls/42`, base: { repo: { full_name: "Owner/Repo" } }, head: { repo: { full_name: "fork/Repo" } } }, ["github_pr:owner/repo#42"]],
    ["gh api -X GET /repos/Owner/Repo/issues/42", { html_url: "https://github.com/owner/repo/issues/42", number: 42, id: 1234, body: PR.html_url }, ["github_issue:owner/repo#42"]],
    [`gh api --hostname github.com ${api}/actions/runs/77`, { html_url: run, id: 77, repository: { full_name: "owner/repo" } }, ["github_run:owner/repo#77"]],
    ["gh api --method GET repos/owner/repo/actions/jobs/88", { html_url: `${run}/job/88`, id: 88, run_id: 77, run_url: `${api}/actions/runs/77` }, ["github_run:owner/repo#77/88", "github_run:owner/repo#77"]],
  ]
  for (const [command, payload, ids] of cases) assert.deepEqual(observed(command, payload).map(x => x.id), ids, command)
})

test("gh api ignores writes, body options, filters, wrappers and ambiguous requests", () => {
  for (const flags of [
    "-X POST", "--method=PATCH", "-XDELETE", "--method GET -X GET", "--method",
    "-f state=open", "-Fnumber=42", "--field=number=42", "--raw-field state=closed", "--input -", "-X GET --input=file",
    "--jq .body", "-q.body", "--template={{.title}}", "-t {{.body}}", "--paginate",
    "--hostname=example.com", "--hostname github.com --hostname example.com", "-H Host:example.com", "repos/owner/repo/pulls/43",
  ]) assert.deepEqual(observed(`${READ} ${flags}`, PR), [], flags)
  for (const command of [
    `env ${READ}`, `${READ} | cat`, `${READ} && true`, "gh api graphql", "gh api repos/owner/repo/pulls",
    `${READ}/comments`, `${READ}?number=42`, "gh api https://example.com/repos/owner/repo/pulls/42",
  ]) assert.deepEqual(observed(command, PR), [], command)
})

test("gh api rejects malformed results and identities that disagree with the request", () => {
  for (const result of [
    PR.html_url, "{", [PR], { body: PR.html_url }, { nested: PR }, { url: PR.html_url },
    { ...PR, number: 43 }, { ...PR, number: null }, { ...PR, url: "https://api.github.com/repos/other/repo/pulls/42" },
    { ...PR, issue_url: "https://api.github.com/repos/owner/repo/issues/43" }, { ...PR, base: { repo: { name: "other" } } },
    { ...PR, base: { repo: { full_name: "owner/different" } } }, { html_url: `${PR.html_url}#fragment` },
    { html_url: "https://github.com/other/repo/pull/42" }, { html_url: "https://github.com/owner/repo/issues/42" },
    { html_url: "https://github.com/owner/repo/pull/43" }, { html_url: "https://example.com/owner/repo/pull/42" },
  ]) assert.deepEqual(observed(READ, result), [], JSON.stringify(result))
  const run = "https://github.com/owner/repo/actions/runs/77"
  for (const [endpoint, result] of [
    ["issues/42", { html_url: "https://github.com/owner/repo/issues/42", repository_url: "https://api.github.com/repos/owner/other" }],
    ["actions/runs/77", { html_url: run, id: 78 }],
    ["actions/runs/77", { html_url: run, repository: { full_name: "other/repo" } }],
    ["actions/runs/77", { html_url: run, repository: { owner: { login: "other" } } }],
    ["actions/runs/77", { html_url: `${run}/job/88` }],
    ["actions/jobs/88", { html_url: `${run}/job/88`, id: 89 }],
    ["actions/jobs/88", { html_url: `${run}/job/88`, job_id: 89 }],
    ["actions/jobs/88", { html_url: `${run}/job/88`, run_id: 78 }],
    ["actions/jobs/88", { html_url: `${run}/job/88`, run_url: "https://api.github.com/repos/owner/repo/actions/runs/78" }],
    ["pulls/0", { html_url: "https://github.com/owner/repo/pull/0" }],
    ["pulls/9007199254740993", { html_url: "https://github.com/owner/repo/pull/9007199254740993" }],
  ]) assert.deepEqual(observed(`gh api repos/owner/repo/${endpoint}`, result), [], JSON.stringify(result))
})
