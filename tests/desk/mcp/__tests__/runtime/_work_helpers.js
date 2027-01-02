// A made-up desk on a local bare repository, a stand-in `gh` that answers from a JSON file, and `work` run as its own process.
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { after } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { hashOf } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { openRefs } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { killAndWait } from "../_kill_and_wait.js"
import { removeTree } from "../_remove_tree.js"
import { stopWorkers } from "./_work_lifetime.mjs"

export const RUN = fileURLToPath(new URL("../../../../../plugins/desk/mcp/src/runtime/run.mjs", import.meta.url))
// A worker that follows the instruction it gets and reports what it read.
export const readBrief = `
const fs = require("node:fs")
const file = process.argv[1].match(/^read .*whole .*before .*: (.+)$/iu)[1]
const brief = fs.readFileSync(file, "utf8")
`
export const reportBrief = ["node", "-e", `${readBrief} console.log(brief)`, "{brief}"]
const owned = []
const cleanupErrors = []
const lifetime = new URL("./_work_lifetime.mjs", import.meta.url)
after(async () => {
  for (const dir of owned) await removeTree(dir)
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Work fixture cleanup failed")
})

function git(cwd, args, env = {}) {
  const run = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, env: { ...process.env, ...env }, encoding: "utf8", windowsHide: true })
  if (run.status !== 0) throw new Error(run.stderr)
  return run.stdout.trim()
}

export function addGitConfig(env, key, value) {
  const at = Number(env.GIT_CONFIG_COUNT ?? 0)
  env[`GIT_CONFIG_KEY_${at}`] = key
  env[`GIT_CONFIG_VALUE_${at}`] = value
  env.GIT_CONFIG_COUNT = String(at + 1)
}

export function localGarden({ home, env }, repo) {
  const url = "https://github.com/robin/garden.git"
  const local = repo.replaceAll("\\", "/")
  Object.assign(env, { TEMP: home, TMP: home })
  addGitConfig(env, `url.${local}.insteadOf`, url)
  addGitConfig(env, `url.${local}.pushInsteadOf`, url)
  // Check in the worker's refs repository, where conditional settings can change origin.
  const { git } = openRefs(url, env)
  const origin = git(["config", "--get-regexp", "^remote\\.origin\\.(url|pushurl)$"], { extra: { GIT_CONFIG: undefined } })
  assert.ok(origin.stdout.trim() === `remote.origin.url ${url}`, "the issue repository must have only the fixture origin")
  // get-url needs a named remote, not the command-line URL used by openRefs.
  git(["remote", "add", "fixture", url])
  for (const flags of [[], ["--push"]]) {
    const resolved = git(["remote", "get-url", "--all", ...flags, "fixture"]).stdout.trim()
    assert.ok(resolved === local, "the issue repository must be the local fixture")
  }
}

// Answers searches from `issues` and `pulls`, a query by number from `refs`, and a comparison from `compare`.
const GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs")
const world = JSON.parse(readFileSync(${JSON.stringify("@WORLD@")}, "utf8"))
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify("@WORLD@.log")}, args.join(" ").slice(0, 60).replaceAll("\\n", " ") + (args.at(-1).startsWith("q=") ? args.at(-1) : "") + "\\n")
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
if (world.slow) pause(world.slow)
// Answers once the test has removed this file, and logs that it waits for that.
if (world.held && existsSync(world.held)) {
  appendFileSync(${JSON.stringify("@WORLD@.log")}, "held: " + args.at(-1).replaceAll("\\n", " ") + "\\n")
  while (existsSync(world.held)) pause(50)
}
const query = args.find((arg) => arg.startsWith("query=")) ?? ""
if (world.down) { console.error("no network"); process.exit(1) }
if (query.includes("search(")) {
  if ((world.noIssues && args.at(-1).includes("is:issue")) || (world.noPulls && args.at(-1).includes("is:pr"))) { console.error("502"); process.exit(1) }
  const until = / created:<=(\\S+)/.exec(args.at(-1))?.[1] ?? "9"
  const nodes = (args.at(-1).includes("is:pr") ? world.pulls : world.issues).filter((node) => node.createdAt <= until).sort((one, other) => other.createdAt.localeCompare(one.createdAt)).map(({ body, ...node }) => (/on (?:PullRequest|Issue)\\{[^{]* body /.test(query) ? { body, ...node } : node))
  // The list of issues has only what it asks for. One without a date of its own has just changed.
  const listed = ({ number, createdAt, updatedAt = new Date().toISOString(), repository, closedByPullRequestsReferences }) => ({ id: repository.nameWithOwner + "#" + number, number, createdAt, updatedAt, repository, closedByPullRequestsReferences })
  console.log(JSON.stringify([{ data: { search: { issueCount: nodes.length + (world.missing ?? 0), pageInfo: { hasNextPage: false, endCursor: null }, nodes: nodes.slice(0, world.most ?? 1000).map(args.at(-1).includes("is:pr") ? (node) => node : listed) } } }]))
} else if (query.includes("nodes(ids:") && query.includes("... on PullRequest{")) {
  if (world.refused) { console.log(JSON.stringify({ message: world.refused })); process.exit(1) }
  const ids = args.filter((arg) => arg.startsWith("ids[]=")).map((arg) => arg.slice(6))
  appendFileSync(${JSON.stringify("@WORLD@.log")}, "asked again: " + ids.join(" ") + "\\n")
  const times = readFileSync(${JSON.stringify("@WORLD@.log")}, "utf8").split("\\n").filter((line) => line.startsWith("asked again: "))
  // What \`decided\` has of one is the answer from the \`after\`th time on.
  console.log(JSON.stringify({ data: { nodes: ids.map((id) => {
    const { after = 1, ...found } = world.decided?.[id] ?? { after: Infinity }
    return { id, ...(times.filter((line) => line.split(" ").includes(id)).length >= after && found) }
  }) } }))
} else if (query.includes("nodes(ids:")) {
  if (world.refused) { console.log(JSON.stringify({ message: world.refused })); process.exit(1) }
  const ids = args.filter((arg) => arg.startsWith("ids[]=")).map((arg) => arg.slice(6))
  appendFileSync(${JSON.stringify("@WORLD@.log")}, "read in full: " + ids.join(" ") + "\\n")
  const found = ids.map((id) => world.issues.find((issue) => issue.repository.nameWithOwner + "#" + issue.number === id))
  const last = ({ nodes }) => ({ nodes: nodes.slice(-30), pageInfo: { hasPreviousPage: nodes.length > 30, startCursor: String(Math.max(0, nodes.length - 30)) } })
  const errors = ids.filter((id) => world.unread?.[id]).map((id) => ({ type: world.unread[id], message: "no " + id }))
  // GitHub names no errors when there were none.
  console.log(JSON.stringify({ errors: errors.length > 0 ? errors : undefined, data: { nodes: found.map((issue, index) => issue && !world.unread?.[ids[index]] ? { updatedAt: new Date().toISOString(), ...issue, comments: last(issue.comments), id: ids[index], closedByPullRequestsReferences: undefined } : null) } }))
  if (errors.length > 0) process.exit(1)
} else if (query.includes("contexts(") && !query.includes("$id")) {
  const data = {}
  for (const [, alias, id, number] of query.matchAll(/(a\\d+):node\\(id:"([^"]+)"\\)\\{[^]*?isRequired\\(pullRequestNumber:(\\d+)\\)/g)) {
    const checks = world.checks?.[id]
    if (!checks || !id.endsWith("#" + number)) { console.error("cannot read checks for " + id); process.exit(1) }
    data[alias] = { contexts: { pageInfo: { hasNextPage: checks.length > 100 }, nodes: checks.slice(0, 100) } }
  }
  console.log(JSON.stringify({ data }))
} else if (query.includes("comments(last:100,before:")) {
  if (world.noMore === "offline") { console.error("502"); process.exit(1) }
  const data = {}
  for (const [, alias, id, cursor] of query.matchAll(/(a\\d+):node\\(id:"([^"]+)"\\).*?comments\\(last:100,before:"(\\d+)"/g)) {
    if (world.noMore) { data[alias] = null; continue }
    const nodes = world.issues.find((issue) => issue.repository.nameWithOwner + "#" + issue.number === id).comments.nodes
    const start = Math.max(0, Number(cursor) - 100)
    data[alias] = { comments: { nodes: nodes.slice(start, Number(cursor)), pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) } } }
  }
  console.log(JSON.stringify({ data }))
} else if ((query.includes("... on PullRequest{") || query.includes("... on Issue{")) && query.includes("after:$endCursor")) {
  const id = args.find((arg) => arg.startsWith("id=")).slice(3)
  const field = ["reviewThreads", "latestOpinionatedReviews", "comments"].find((name) => query.includes(name + "(first:100,"))
  const rows = world.reviews?.[id]?.[field]
  if (!rows) { console.error("cannot read " + field); process.exit(1) }
  const pages = []
  for (let i = 0; i < rows.length; i += 100) {
    pages.push({ data: { node: { [field]: { nodes: rows.slice(i, i + 100) } } } })
    if (!args.includes("--paginate")) break
  }
  console.log(JSON.stringify(pages))
} else if (query.includes("contexts(")) {
  const id = args.find((arg) => arg.startsWith("id=")).slice(3)
  const number = args.find((arg) => arg.startsWith("number=")).slice(7)
  const checks = world.checks?.[id]
  if (!checks || !id.endsWith("#" + number) || !["CheckRun", "StatusContext"].every((type) => query.split("... on " + type + "{")[1]?.split("}")[0].includes("isRequired(pullRequestNumber:$number)"))) {
    console.error("cannot read checks for " + id); process.exit(1)
  }
  const pages = []
  for (let i = 0; i < checks.length; i += 100) {
    pages.push({ data: { node: { contexts: { nodes: checks.slice(i, i + 100) } } } })
    if (!args.includes("--paginate") || !query.includes("after:$endCursor")) break
  }
  console.log(JSON.stringify(pages))
} else if (query.includes("associatedPullRequests(")) {
  if (world.noBranches === "offline") { console.error("502"); process.exit(1) }
  if (world.noBranches === "refused") { console.log(JSON.stringify({ message: "rate limit exceeded" })); process.exit(1) }
  const data = {}
  const errors = []
  for (const [, alias, owner, name, ref, head] of query.matchAll(/(a\\d+):repository\\(owner:"([^"]+)",name:"([^"]+)"\\).*?ref\\(qualifiedName:"refs\\/heads\\/([^"]+)"\\).*?defaultBranchRef\\{compare\\(headRef:"refs\\/heads\\/([^"]+)"/g)) {
    const key = owner + "/" + name + "#" + ref
    const branch = world.branches[key]
    if (ref !== head || !query.includes("states:[OPEN]")) throw Error("expected open pull requests and comparison for the same branch")
    data[alias] = { ref: branch ? { associatedPullRequests: { totalCount: branch.open ?? 0 }, ...(query.includes("target{oid ") && { target: { oid: branch.oid ?? "a".repeat(40), committedDate: branch.date } }) } : null, defaultBranchRef: { compare: branch ? { aheadBy: branch.ahead } : null } }
    if (!branch) errors.push({ type: "NOT_FOUND", path: [alias, "defaultBranchRef", "compare"] })
    if (branch?.unread) errors.push({ type: "FORBIDDEN", path: [alias, "ref"], message: "Cannot read " + key })
  }
  console.log(JSON.stringify({ data, ...(errors.length && { errors }) }))
  if (errors.length) process.exitCode = 1
} else if (query.includes("object(") || query.includes("comments(last:30)") && !query.includes("releases(")) {
  if (world.noClaims) { console.error("502"); process.exit(1) }
  const data = {}
  const errors = []
  for (const [, alias, owner, name, number] of query.matchAll(/(a\\d+):repository\\(owner:"([^"]+)",name:"([^"]+)"\\)\\{(?:object\\(expression:"refs\\/ouro-claims\\/|issueOrPullRequest\\(number:)(\\d+)/g)) {
    const ref = owner + "/" + name + "#" + number
    if (world.unsure?.includes(ref)) errors.push({ type: "FORBIDDEN", path: [alias] })
    else {
      const item = world.refs[ref]
      if (query.includes("issueOrPullRequest(") && !item) errors.push({ type: "NOT_FOUND", path: [alias, "issueOrPullRequest"] })
      const comments = item?.comments?.nodes ?? []
      const at = Math.max(0, comments.length - 30)
      data[alias] = {
        object: query.includes("object(") ? world.claims?.[ref] ?? null : null,
        issueOrPullRequest: query.includes("issueOrPullRequest(") && item ? { id: ref, __typename: item.__typename, comments: { nodes: comments.slice(at), pageInfo: { hasPreviousPage: at > 0, startCursor: String(at) } } } : null,
      }
    }
  }
  console.log(JSON.stringify({ data, ...(errors.length && { errors }) }))
  if (errors.length) { console.error("gh: " + errors[0].type); process.exitCode = 1 }
} else if (query) {
  if (world.noRefs) { console.error("502"); process.exit(1) }
  const data = {}
  const errors = []
  for (const [, alias, owner, name, number] of query.matchAll(/(a\\d+):repository\\(owner:"([^"]+)",name:"([^"]+)"\\)\\{issueOrPullRequest\\(number:(\\d+)\\)/g)) {
    if (world.unsure?.includes(owner + "/" + name + "#" + number)) errors.push({ type: "FORBIDDEN", path: [alias] })
    else if (!world.refs[owner + "/" + name + "#" + number]) errors.push({ type: "NOT_FOUND", path: [alias, "issueOrPullRequest"] })
    const item = world.refs[owner + "/" + name + "#" + number] ?? null
    if (item?.__typename === "Issue") {
      for (const [, key, after] of query.matchAll(/(labels|comments|closedByPullRequestsReferences)\\(first:100(?:,includeClosedPrs:false)?(?:,after:"(\\d+)")?\\)\\{pageInfo/g)) {
        if (after && world.noMore) { console.error("502"); process.exit(1) }
        const nodes = item[key].nodes, start = Number(after ?? 0), end = start + 100
        item[key] = { nodes: nodes.slice(start, end), pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) } }
      }
    }
    data[alias] = { issueOrPullRequest: item, releases: { nodes: world.releases ?? [] } }
  }
  console.log(JSON.stringify({ data, ...(errors.length > 0 && { errors }) }))
  if (errors.length > 0) { console.error("gh: " + errors[0].type); process.exitCode = 1 }
} else if (args[1].includes("/actions/workflows/")) {
  const { pathname, searchParams } = new URL(args[1], "https://api.github.com/")
  const listed = world.workflows?.[[pathname, searchParams.get("event"), searchParams.get("branch")].join(" ")]
  if (!listed) { console.error("502"); process.exit(1) }
  const end = searchParams.get("created")?.split("..")[1]
  const runs = listed.filter((run) => !end || run.created_at <= end).slice(0, 1000)
  const size = Number(searchParams.get("per_page") ?? 30)
  const pages = []
  for (let i = 0; i < runs.length || i === 0; i += size) {
    pages.push({ total_count: runs.length + (world.missingRuns ?? 0), workflow_runs: runs.slice(i, i + size) })
    if (!args.includes("--paginate")) break
  }
  console.log(JSON.stringify(args.includes("--slurp") ? pages : pages[0]))
} else if (args[1].includes("/actions/runs/")) {
  const status = world.runs?.[args[1].split("/").at(-1)]
  if (status === "broken") { console.error("502"); process.exit(1) }
  if (!status) { console.error("gh: Not Found (HTTP 404)"); process.exit(1) }
  console.log(JSON.stringify(typeof status === "string" ? { status } : status))
} else if (args[1].endsWith("/pulls")) {
  const numbers = world.pullsOf?.[args[1]]
  if (!numbers) { console.error("gh: No commit found (HTTP 422)"); process.exit(1) }
  console.log(JSON.stringify(numbers.map((number) => ({ number }))))
} else if (world.noCompare) { console.error("502"); process.exit(1) } else console.log(JSON.stringify({ status: world.compare }))
`

export const pull = (ref, extra = {}) => {
  const [nameWithOwner, number] = ref.split("#")
  return { __typename: "PullRequest", id: ref, number: Number(number), title: `Pull ${number}`, state: "OPEN", url: `https://github.com/${nameWithOwner}/pull/${number}`, createdAt: "2026-12-01T00:00:00Z", headRefName: "topic", headRefOid: "a".repeat(40), isDraft: false, mergeable: "MERGEABLE", repository: { nameWithOwner }, labels: { nodes: [] }, queued: { nodes: [] }, autoMergeRequest: null, mergeQueueEntry: null, mergeCommit: null, reviewThreads: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] }, closingIssuesReferences: { nodes: [] }, ...extra }
}
export const redPull = (ref, state = "FAILURE", extra = {}) => pull(ref, { autoMergeRequest: { enabledAt: "x" }, commits: { nodes: [{ commit: { statusCheckRollup: { state, id: ref } } }] }, ...extra })
export const issue = (ref, { labels = [], comments = [], pulls = [], ...extra } = {}) => {
  const [nameWithOwner, number] = ref.split("#")
  return { __typename: "Issue", number: Number(number), title: `Issue ${number}`, state: "OPEN", url: `https://github.com/${nameWithOwner}/issues/${number}`, createdAt: "2026-12-01T00:00:00Z", repository: { nameWithOwner }, assignees: { totalCount: 0 }, labels: { nodes: labels.map((name) => ({ name })) }, comments: { nodes: comments.map((body) => (typeof body === "string" ? { body } : body)) }, closedByPullRequestsReferences: { nodes: pulls }, ...extra }
}

/** A card's text. `steps` are `[id, state, evidence, depends, repo]`. */
export const card = (slug, { status = "processing", steps, next, asked = "", outcome = "", created = "2026-12-01T00:00:00Z", by = "agent" } = {}) => `---
schema_version: 1
title: ${slug}
status: ${status}
track: garden
created: ${created}
initiated_by: ${by}
updated: 2026-12-01T00:00:00Z
---

${next ? `**Next step:** ${next}\n` : ""}
## Outcome

${outcome || "It works."}

## Asked for

${asked}

${steps ? `## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${steps.map(([id, state, evidence, depends = "—", repo = "o/r"]) => `| ${id} | ${depends} | ${repo} | ${state} | ${evidence} |`).join("\n")}\n` : ""}`

export const SOON = { debounceSeconds: 0.1, settleSeconds: 0.3, roomRetrySeconds: 0.3, heartbeatSeconds: 0.6, staleSeconds: 4, retrySeconds: 1.5, retryMaxSeconds: 6, githubSeconds: 0.5, undecidedSeconds: 0.2 }

export function world(state = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "work-"))
  owned.push(dir)
  const children = []
  let watch
  const processes = path.join(dir, "processes")
  function watched(env) {
    if (!watch) {
      mkdirSync(processes)
      const child = spawn(process.execPath, [fileURLToPath(lifetime), processes], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "inherit"] })
      watch = { child, exited: once(child, "exit") }
    }
    return { ...env, DESK_TEST_WORK_PROCESSES: processes, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${lifetime}` }
  }
  after(async () => {
    try {
      if (watch) {
        watch.child.stdin.end()
        const [code, signal] = await watch.exited
        if (existsSync(processes)) await stopWorkers(processes)
        assert.equal(code, 0, `Test worker cleanup failed: ${signal ?? code}`)
      }
    } catch (error) {
      // Throwing here skips the remaining worlds' hooks, leaving their pipes open.
      cleanupErrors.push(error)
    } finally {
      await Promise.all(children.map((child) => killAndWait(child)))
    }
  })
  const desk = path.join(dir, "desk.git")
  const bare = (...args) => git(dir, ["--git-dir", desk, ...args], { GIT_CONFIG: undefined })
  git(dir, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  bare("config", "uploadpack.allowFilter", "true")
  bare("config", "uploadpack.allowAnySHA1InWant", "true")
  git(dir, ["clone", "-q", "desk.git", "seed"])
  const seed = path.join(dir, "seed")
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  const file = path.join(dir, "github.json")
  writeFileSync(path.join(bin, "gh"), GH.replaceAll("@WORLD@", file))
  chmodSync(path.join(bin, "gh"), 0o755)
  const github = (next) => writeFileSync(file, JSON.stringify({ issues: [], pulls: [], refs: {}, ...next }))
  github(state)
  /** Publishes cards, `{ slug: text | null }`. A key with a slash is any other file. `at` is when, if not now. */
  const publish = (cards, at) => {
    for (const [slug, text] of Object.entries(cards)) {
      const file = slug.includes("/") ? slug : `garden/${slug}/task.md`
      mkdirSync(path.dirname(path.join(seed, file)), { recursive: true })
      if (text === null) git(seed, ["rm", "-q", file])
      else writeFileSync(path.join(seed, file), text)
    }
    git(seed, ["add", "-A"])
    git(seed, ["commit", "-q", "-m", "cards"], at && { GIT_COMMITTER_DATE: at })
    git(seed, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  }
  /** One machine: `work(...)` runs a command to its end, `start(...)` gives the running process and what it printed so far. */
  const host = (name, extra = {}) => {
    const home = path.join(dir, name)
    mkdirSync(home, { recursive: true })
    const config = path.join(home, "work.json")
    const values = { host: name, desks: [{ name: "home", repo: desk, branch: "main" }], agent: ["node", "-e", "0"], ...SOON, ...extra }
    writeFileSync(config, JSON.stringify(values))
    const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, "state"), TMPDIR: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
    const argv = ([command, ...args]) => {
      const cut = args.indexOf("--")
      const at = cut < 0 ? args.length : cut
      return [RUN, "work", command, ...args.slice(0, at), "--config", config, ...args.slice(at)]
    }
    const work = (...args) => spawnSync(process.execPath, argv(args), { cwd: home, env: args[0] === "ready" ? env : watched(env), encoding: "utf8", timeout: 60_000 })
    const start = (...args) => {
      const more = typeof args.at(-1) === "object" ? args.pop() : {}
      const child = spawn(process.execPath, argv(args), { cwd: home, env: watched({ ...env, ...more }), stdio: ["ignore", "pipe", "pipe"] })
      children.push(child)
      const seen = { child, text: "", ended: new Promise((resolve) => child.on("close", (code) => resolve(code))) }
      for (const from of [child.stdout, child.stderr]) from.on("data", (data) => { seen.text += data })
      return seen
    }
    const ready = () => {
      const run = work("ready", "--json")
      const said = run.stdout.startsWith("{") && JSON.parse(run.stdout)
      // It ends with 1 when it couldn't read everything.
      if (!said?.ready || run.status !== (said.problems ? 1 : 0)) throw new Error(run.stderr + run.stdout)
      return said
    }
    return { home, config, env, work, start, ready }
  }
  const refs = () => bare("for-each-ref", "--format=%(refname)", "refs/seats/")
  /** Shows that `host` has `seat` since now, as its worker would; returns what takes it away again. */
  const sit = (seat, host, more = {}) => {
    const ref = `refs/seats/${hashOf(seat)}`
    const tree = bare("hash-object", "-w", "-t", "tree", "/dev/null")
    bare("update-ref", ref, bare("commit-tree", tree, "-m", JSON.stringify({ seat, host, session: "x", pid: 1, startedAt: new Date().toISOString(), ...more })))
    return () => bare("update-ref", "-d", ref)
  }
  return { dir, bin, sit, git: bare, asked: () => read(`${file}.log`), github, publish, host, refs, desk }
}

/** How many times slower than usual this machine starts a process now: the work tests are mostly that. A quick one needs about 50 ms. */
async function slowness() {
  const begun = Date.now()
  await once(spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true }), "close")
  return Math.min(20, Math.max(1, (Date.now() - begun) / 50))
}

/**
 * Waits for `what`, and gives up once `say` has told nothing new for `ms`, or for as much longer as the machine is slower than usual.
 * What keeps saying something and never gets there ends after six times that.
 */
export async function until(what, { ms = 20_000, say = () => "" } = {}) {
  const begun = Date.now()
  let [said, news, patience] = [say(), begun, ms]
  const over = () => Date.now() >= Math.min(news + patience, begun + 6 * patience)
  for (; ; await sleep(50)) {
    const got = await what()
    if (got) return got
    const now = say()
    if (now !== said) [said, news] = [now, Date.now()]
    if (!over()) continue
    patience = Math.max(patience, ms * await slowness())
    if (over()) throw new Error(`it never happened: ${what}\n${say()}`)
  }
}
export const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "")
