// pr-keep-moving tells a PR's author what blocks it, once per head commit, and never nags a PR that is only behind.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", ".github", "scripts")
const { decide, message, alreadySent, main } = await import(pathToFileURL(path.join(scripts, "pr-keep-moving.mjs")).href)
const required = ["CI gate", "Windows suite"]

test("a conflict is reported first, whatever the checks say", () => {
  assert.deepEqual(decide({ mergeable: "CONFLICTING", behind: true, checks: [], required }), { action: "conflict" })
})

test("a red required check alone never nudges a draft", () => {
  const checks = [{ name: "CI gate", conclusion: "FAILURE" }]
  assert.deepEqual(decide({ isDraft: true, mergeable: "MERGEABLE", checks, required }), { action: "none" })
  assert.deepEqual(decide({ isDraft: true, mergeable: "CONFLICTING", checks, required }), { action: "conflict" })
})

test("only a red required check calls for a message; a red optional check or a pending one does not", () => {
  const checks = [{ name: "CI gate", conclusion: "SUCCESS" }, { name: "Black-box tester", conclusion: "FAILURE" }, { name: "Windows suite", conclusion: "" }]
  assert.equal(decide({ mergeable: "MERGEABLE", behind: false, checks, required }).action, "none")
  const red = decide({ mergeable: "MERGEABLE", behind: true, checks: [{ name: "Windows suite", conclusion: "FAILURE" }], required })
  assert.deepEqual(red, { action: "red", red: ["Windows suite"], behind: true })
})

test("the message names the files or checks, says to merge main when behind, and is recognised once sent", () => {
  const conflict = message({ kind: "conflict", sha: "abc1234567", files: ["a.js", "b.js"] })
  assert.match(conflict, /`a\.js`, `b\.js`/su)
  const red = message({ kind: "red", sha: "abc1234567", red: ["Windows suite"], behind: true })
  assert.match(red, /`Windows suite`.*abc123456.*merge main in/su)
  assert.ok(alreadySent([{ body: conflict }], "conflict", "abc1234567"))
  assert.ok(!alreadySent([{ body: conflict }], "conflict", "def"), "a new head commit is told again")
  assert.ok(!alreadySent([{ body: conflict }], "red", "abc1234567"))
})

test("the sweep runs only trusted main code", () => {
  const workflow = readFileSync(path.join(scripts, "..", "workflows", "pr-keep-moving.yml"), "utf8").replaceAll("\r\n", "\n")
  assert.match(workflow, /^  push:\n    branches: \[main\]/mu)
  assert.match(workflow, /github\.event\.workflow_run\.event == 'pull_request' && github\.event\.workflow_run\.conclusion == 'failure'/u)
  assert.match(workflow, /ref: refs\/heads\/main\n\s+fetch-depth: 0\n\s+persist-credentials: false/u)
  assert.doesNotMatch(workflow, /pull_request\.head\.(?:sha|ref)|github\.head_ref|^  pull_request:/mu)
  assert.deepEqual(workflow.match(/run: .+/gu), ["run: node .github/scripts/pr-keep-moving.mjs"])
})

test("a scheduled sweep can find a conflicting push without a pull request event", () => {
  const workflow = readFileSync(path.join(scripts, "..", "workflows", "pr-keep-moving.yml"), "utf8").replaceAll("\r\n", "\n")
  assert.match(workflow, /^  schedule:\n    - cron: "2-59\/5 \* \* \* \*"\n    - cron: "34 \* \* \* \*"$/mu)
  assert.match(workflow, /github\.event_name == 'schedule' \|\|/u)
  assert.doesNotMatch(workflow, /^  pull_request_target:/mu)
})

test("a newer waiting sweep replaces an older one of its kind, and a run with nothing to sweep replaces none", () => {
  const workflow = readFileSync(path.join(scripts, "..", "workflows", "pr-keep-moving.yml"), "utf8").replaceAll("\r\n", "\n")
  // On the job, a replaced run would leave a cancelled check on main's commit, which shows there as a red cross.
  const queue = workflow.match(/^concurrency:\n  group: >-\n    pr-keep-moving-\$\{\{([^}]+)\}\}\n  cancel-in-progress: false\n\n/mu)
  assert.ok(queue, "one queue on the whole workflow, without queue: max, which made conflicts wait 50 minutes")
  assert.equal(workflow.match(/concurrency:/gu).length, 1)
  const sweep = workflow.match(/SWEEP: \$\{\{([^}]+)\}\}/u)
  // These expressions mean the same in JavaScript.
  const evaluate = (expression, github) => new Function("github", `return ${expression}`)({ run_id: 7, ...github })
  const tests = (event, conclusion) => ({ event_name: "workflow_run", event: { workflow_run: { event, conclusion } } })
  for (const [github, kind] of [
    [{ event_name: "push", event: {} }, "conflicts"],
    [{ event_name: "schedule", event: { schedule: "2-59/5 * * * *" } }, "conflicts"],
    [{ event_name: "schedule", event: { schedule: "34 * * * *" } }, "checks"],
    [tests("pull_request", "failure"), "checks"],
  ]) {
    assert.equal(evaluate(queue[1], github), kind)
    assert.equal(evaluate(sweep[1], github), kind, "the queue and the script agree on the kind")
  }
  assert.equal(evaluate(queue[1], tests("pull_request", "success")), 7)
  assert.equal(evaluate(queue[1], tests("push", "failure")), 7)
})

// Two heads change the same files as main. A bare object store gives merge-tree real commits but nothing to check out.
function history(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "pr-keep-moving-"))
  t.after(() => removeTreeSync(cwd))
  const git = (input, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, input, encoding: "utf8" }).trim()
  git("", "init", "--bare", "-q")
  function commit(text, parent, second = text) {
    const blob = git(text, "hash-object", "-w", "--stdin")
    const other = second === text ? blob : git(second, "hash-object", "-w", "--stdin")
    const tree = git(`100644 blob ${blob}\ta.js\n100644 blob ${other}\tb file.js\n`, "mktree")
    return git(text, "commit-tree", tree, ...(parent ? ["-p", parent] : []))
  }
  const base = commit("base")
  const mainSha = commit("main", base)
  git("", "update-ref", "refs/remotes/origin/main", mainSha)
  return { cwd, base, mainSha, first: commit("first", base), next: commit("next", base), commit, git }
}

// `mainTip` is where main is now. GitHub leaves a PR's own baseRefOid at an older commit.
function github(pr) {
  const comments = []
  const gh = (...args) => {
    if (args[1] === "repos/test/project/rules/branches/main") return JSON.stringify(required)
    if (args[1] === "repos/test/project/git/ref/heads/main") return `${pr.mainTip}\n`
    if (args[1] === "graphql") {
      assert.ok(args.includes("--paginate") && args.includes("--slurp") && args.includes("owner=test") && args.includes("name=project"))
      const { statusCheckRollup: checks = [], ...row } = pr
      const state = checks.some((c) => c.conclusion === "FAILURE") ? "FAILURE" : "SUCCESS"
      return JSON.stringify([[], [{ ...row, statusCheckRollup: { state } }]].map((nodes) => ({ data: { repository: { pullRequests: { nodes } } } })))
    }
    if (args[1] === "list" || args[1] === "view") {
      const fields = args[args.indexOf("--json") + 1].split(",")
      const row = Object.fromEntries(fields.map((key) => [key, pr[key]]))
      if (args[1] === "list") return JSON.stringify([row])
      assert.equal(args[2], String(pr.number))
      return JSON.stringify(row)
    }
    if (args[1] === `repos/test/project/issues/${pr.number}/comments`) {
      const pages = [[{ body: "Earlier discussion" }], comments]
      if (!args.includes("--paginate")) return JSON.stringify(pages[0])
      return args.includes("--slurp") ? JSON.stringify(pages) : pages.map((page) => JSON.stringify(page)).join("\n")
    }
    assert.deepEqual(args.slice(0, 3), ["pr", "comment", String(pr.number)])
    comments.push({ body: args[args.indexOf("--body") + 1] })
  }
  return { gh, comments }
}

test("the sweep waits until a red draft is ready to name the failing check and advise merging main", () => {
  const pr = { number: 16, state: "OPEN", baseRefName: "main", isDraft: true, isCrossRepository: false, headRefOid: "abc1234567",
    mergeable: "MERGEABLE", mergeStateStatus: "BEHIND", statusCheckRollup: [{ name: "Windows suite", conclusion: "FAILURE" }] }
  const { gh, comments } = github(pr)
  const run = () => main([], { gh, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "checks" } })
  run()
  assert.equal(comments.length, 0)
  pr.isDraft = false
  run()
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /`Windows suite`.*merge main in/su)
})

test("a run cancelled by marking the draft ready is not reported while the new run is going, and the new run's own failure is", () => {
  const row = (run, name, conclusion, workflowName = "desk MCP tests") => ({ name, conclusion, workflowName, detailsUrl: `https://github.com/test/project/actions/runs/${run}/job/1` })
  const pr = { number: 18, state: "OPEN", baseRefName: "main", isDraft: false, isCrossRepository: false, headRefOid: "abc1234567", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED",
    statusCheckRollup: [row(20, "Quick checks", ""), row(9, "CI gate", "FAILURE"), row(5, "Validate skills", "SUCCESS", "Validate skills")] }
  const { gh, comments } = github(pr)
  const run = () => main([], { gh, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "checks" } })
  run()
  assert.equal(comments.length, 0)
  pr.statusCheckRollup.push(row(20, "CI gate", "FAILURE"))
  run()
  assert.equal(comments.length, 1)
})

test("the main sweep names both files once per conflicting draft head, even while GitHub is undecided", (t) => {
  const { cwd, first, next, base, mainSha } = history(t)
  const pr = { number: 17, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: true, isCrossRepository: false, headRefOid: first, mergeable: "CONFLICTING" }
  const { gh, comments } = github(pr)
  const run = () => main([], { gh, cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "conflicts" } })
  run()
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /`a\.js`, `b file\.js`/u)
  pr.mergeable = "UNKNOWN"
  run()
  assert.equal(comments.length, 1)
  pr.headRefOid = next
  run()
  assert.equal(comments.length, 2)
  assert.ok(alreadySent(comments, "conflict", next))
  pr.headRefOid = base
  run()
  assert.equal(comments.length, 2, "UNKNOWN is not itself a conflict")
})

test("a missing head cannot suppress other notices or claim a false conflict", (t) => {
  const { cwd, mainSha } = history(t)
  const missing = { number: 19, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: true, isCrossRepository: false, headRefOid: "0".repeat(40), mergeable: "UNKNOWN" }
  const red = { ...missing, number: 20, isDraft: false, mergeable: "MERGEABLE", statusCheckRollup: [{ name: "CI gate", conclusion: "FAILURE" }] }
  const { gh, comments } = github(red)
  const sweep = (...args) => {
    if (args[1] === "list") return JSON.stringify([missing, red])
    if (args[1] !== "graphql") return gh(...args)
    const nodes = [{ ...missing, isDraft: false }, red].map((pr) => ({ ...pr, statusCheckRollup: { state: "FAILURE" } }))
    return JSON.stringify([{ data: { repository: { pullRequests: { nodes } } } }])
  }
  assert.throws(() => main([], { gh: sweep, cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "conflicts" } }), /#19/u)
  assert.equal(comments.length, 0)
  assert.throws(() => main([], { gh: sweep, cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "checks" } }), /#19/u)
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /`CI gate`/u)
})

test("the five-minute sweep reads no checks, finds a conflict past the hundredth open PR, and ignores forks", (t) => {
  const { cwd, first, mainSha } = history(t)
  const pr = { number: 18, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: true, isCrossRepository: false, headRefOid: first, mergeable: "UNKNOWN" }
  const clean = Array.from({ length: 150 }, (_, i) => ({ ...pr, number: 100 + i, isDraft: false, mergeable: "MERGEABLE" }))
  const { gh, comments } = github(pr)
  const run = () => main([], { cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "conflicts" }, gh: (...args) => {
    assert.ok(!args.some((arg) => /rules\/branches|statusCheckRollup/u.test(arg)))
    return args[1] === "list" ? JSON.stringify([...clean, ...JSON.parse(gh(...args))].slice(0, Number(args[args.indexOf("-L") + 1]))) : gh(...args)
  } })
  pr.isCrossRepository = true
  run()
  assert.equal(comments.length, 0)
  pr.isCrossRepository = false
  run()
  run()
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /`a\.js`, `b file\.js`/u)
})

test("a correction or change of eligibility while reading comments cancels the pending notice", (t) => {
  const { cwd, first, base, mainSha } = history(t)
  for (const change of [{ headRefOid: base }, { state: "CLOSED" }, { baseRefName: "other" }, { isCrossRepository: true }, { mergeable: "MERGEABLE" }]) {
    const pr = { number: 21, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: true, isCrossRepository: false, headRefOid: first, mergeable: "UNKNOWN" }
    const { gh, comments } = github(pr)
    const race = (...args) => {
      const response = gh(...args)
      if (args[1].endsWith("/comments")) Object.assign(pr, change)
      return response
    }
    main([], { gh: race, cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "conflicts" } })
    assert.equal(comments.length, 0, JSON.stringify(change))
  }
})

test("a clean Git merge while GitHub says UNKNOWN still reports required failures on a non-draft sweep", (t) => {
  const { cwd, base, mainSha } = history(t)
  const pr = { number: 22, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: false, isCrossRepository: false, headRefOid: base,
    mergeable: "UNKNOWN", statusCheckRollup: [{ name: "CI gate", conclusion: "FAILURE" }] }
  const { gh, comments } = github(pr)
  const env = { GITHUB_REPOSITORY: "test/project", SWEEP: "checks" }
  main([], { gh, cwd, env: { ...env, SWEEP: "conflicts" } })
  assert.equal(comments.length, 0, "the five-minute sweep only checks for conflicts")
  main([], { gh, cwd, env })
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /`CI gate`/u)
})

test("the checks sweep never asks for every PR's checks at once, and reads none for a PR already told", (t) => {
  const { cwd, first, mainSha } = history(t)
  const pr = { number: 26, state: "OPEN", baseRefName: "main", mainTip: mainSha, isDraft: false, isCrossRepository: false, headRefOid: first,
    mergeable: "MERGEABLE", mergeStateStatus: "BEHIND", statusCheckRollup: [{ name: "CI gate", conclusion: "FAILURE" }] }
  const { gh, comments } = github(pr)
  const calls = []
  const run = () => main([], { cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "checks" }, gh: (...args) => (calls.push(args[1]), gh(...args)) })
  run()
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /`CI gate`.+merge main in/u)
  assert.ok(!calls.includes("list"))
  calls.length = 0
  run()
  assert.ok(!calls.includes("view"))
  assert.equal(comments.length, 1)
})

test("a sweep outlasts a short GitHub failure, but never repeats a comment that may have been posted", (t) => {
  const { cwd, first, mainSha } = history(t)
  const pr = { number: 27, state: "OPEN", baseRefName: "main", mainTip: mainSha, isDraft: false, isCrossRepository: false, headRefOid: first,
    mergeable: "MERGEABLE", statusCheckRollup: [{ name: "CI gate", conclusion: "FAILURE" }] }
  const { gh, comments } = github(pr)
  const sweep = (call, failures, message) => {
    const seen = { calls: 0, pauses: 0 }
    const flaky = (...args) => {
      if (args[1] === call && (seen.calls += 1) <= failures) throw Object.assign(new Error("Command failed: gh"), { stderr: message })
      return gh(...args)
    }
    let error
    try {
      main([], { cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "checks" }, gh: flaky, pause: () => { seen.pauses += 1 } })
    } catch (caught) { error = caught.stderr }
    return { ...seen, error }
  }
  const gateway = "HTTP 504: 504 Gateway Timeout"
  assert.deepEqual(sweep("comment", 1, gateway), { calls: 1, pauses: 0, error: gateway })
  assert.deepEqual(sweep("graphql", 1, "HTTP 401: Bad credentials"), { calls: 1, pauses: 0, error: "HTTP 401: Bad credentials" })
  assert.deepEqual(sweep("graphql", 3, gateway), { calls: 3, pauses: 2, error: gateway })
  assert.equal(comments.length, 0)
  assert.deepEqual(sweep("graphql", 2, "unexpected end of JSON input"), { calls: 3, pauses: 2, error: undefined })
  assert.equal(comments.length, 1)
})

test("when main advances during pagination, only the sweep using the new main consumes the head marker", (t) => {
  const { cwd, first, mainSha, commit, git } = history(t)
  const newer = commit("updated main", mainSha, "first")
  const pr = { number: 23, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: true, isCrossRepository: false, headRefOid: first, mergeable: "CONFLICTING" }
  const { gh, comments } = github(pr)
  const env = { GITHUB_REPOSITORY: "test/project", SWEEP: "conflicts" }
  const race = (...args) => {
    const response = gh(...args)
    if (args[1].endsWith("/comments")) pr.mainTip = newer
    return response
  }
  main([], { gh: race, cwd, env: env })
  assert.equal(comments.length, 0, "same base name, different commit during pagination")
  main([], { gh, cwd, env })
  assert.equal(comments.length, 0, "GitHub already knew about the new base before the scan, but the checkout did not")
  git("", "update-ref", "refs/remotes/origin/main", newer)
  main([], { gh, cwd, env })
  assert.equal(comments.length, 1)
  assert.ok(alreadySent(comments, "conflict", first))
  assert.match(comments[0].body, /`a\.js`/u)
  assert.doesNotMatch(comments[0].body, /b file\.js/u)
})

test("the two sweeps can run at once: a red PR that conflicts gets only the conflict notice, from the conflict sweep", (t) => {
  const { cwd, first, mainSha } = history(t)
  const pr = { number: 24, state: "OPEN", baseRefName: "main", baseRefOid: "an older main", mainTip: mainSha, isDraft: false, isCrossRepository: false, headRefOid: first,
    mergeable: "CONFLICTING", statusCheckRollup: [{ name: "CI gate", conclusion: "FAILURE" }] }
  const { gh, comments } = github(pr)
  const sweep = (SWEEP) => main([], { gh, cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP } })
  sweep("checks")
  assert.equal(comments.length, 0)
  sweep("conflicts")
  assert.equal(comments.length, 1)
  assert.match(comments[0].body, /conflicts with main/u)
  assert.throws(() => sweep(undefined), /SWEEP/u)
})

test("a PR into another branch is never told it conflicts with main", (t) => {
  const { cwd, first, mainSha } = history(t)
  const pr = { number: 25, state: "OPEN", baseRefName: "other", mainTip: mainSha, isDraft: false, isCrossRepository: false, headRefOid: first, mergeable: "CONFLICTING" }
  const { gh, comments } = github(pr)
  main([], { gh, cwd, env: { GITHUB_REPOSITORY: "test/project", SWEEP: "conflicts" } })
  assert.equal(comments.length, 0)
})
