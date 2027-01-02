import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { removeTreeSync } from "../_remove_tree.js"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect } from "node:util"
import { runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { checkPollDelay, PUBLICATION_SLO_MS, publicationPolicy, publicationRecovery, publishPullRequest, repository } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"

const head = "a".repeat(40)
const onto = "b".repeat(40)
const merged = "c".repeat(40)
const policy = { schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }
const ok = (value) => ({ status: 0, stdout: JSON.stringify(value) })
const success = { name: "workspace-policy", status: "COMPLETED", conclusion: "SUCCESS" }
const ruleset = (...contexts) => [[{ type: "deletion" }, { type: "required_status_checks", parameters: { required_status_checks: contexts.map((context) => ({ context, integration_id: 1 })) } }]]
const protectedBranch = (...contexts) => ({ protected: true, protection: { enabled: true, required_status_checks: { contexts, checks: [] } } })
const run = (name, conclusion) => conclusion === undefined ? { name, status: "IN_PROGRESS" } : { name, status: "COMPLETED", conclusion }

function fixture(options = {}) {
  const calls = []
  let created = false
  let views = 0
  let checkReads = 0
  let statusReads = 0
  const runIds = new Map()
  let elapsed = 0
  const pr = {
    number: 42, url: "https://github.example/example/workspace/pull/42", state: "OPEN", isDraft: false,
    headRefOid: head, baseRefName: "main", baseRefOid: onto, statusCheckRollup: [success],
    ...options.pr,
  }
  let currentPr = pr
  const git = (args) => {
    calls.push(["git", ...args])
    if (args[0] === "remote") return options.remoteResult ?? { status: 0, stdout: options.remote ?? "https://github.example/example/workspace.git" }
    if (args[0] === "ls-remote") return options.lsRemoteResult ?? { status: 1 }
    if (args[0] === "push") return options.pushResult ?? { status: 0 }
    if (args[0] === "fetch") return options.fetchResult ?? { status: 0 }
    if (args[0] === "rev-parse") return { status: 0, stdout: merged }
    if (args[0] === "rev-list") return options.revList?.(args) ?? { status: 0, stdout: "1\n" }
    if (args[0] === "merge-base") return { status: options.ancestryFailure ? 1 : 0 }
    assert.fail(`unexpected git call: ${args.join(" ")}`)
  }
  const spawnGit = (command, args) => {
    assert.equal(command, "gh")
    calls.push(["gh", ...args])
    const operation = args[0] === "api" ? args.includes("DELETE") ? "delete" : args.includes("PUT") ? "merge" : args.some((arg) => arg.includes("/status?")) ? "statuses"
      : args.some((arg) => /\/issues\/\d+\/labels$/u.test(arg)) ? "labels"
      : args.some((arg) => arg.includes("/rules/branches/")) ? "rules" : args.some((arg) => /\/branches\/[^/]+$/u.test(arg)) ? "branch" : "checks" : args[1]
    if (options.fail === operation) return { status: options.timeout ? null : 1, stderr: "made-up-private-credential" }
    if (options.invalidJson === operation) return { status: 0, stdout: "not JSON" }
    if (operation === "rules") {
      assert.ok(args.includes(`repos/example/workspace/rules/branches/${encodeURIComponent(options.pr?.baseRefName ?? "main")}?per_page=100`))
      assert.ok(args.includes("--paginate") && args.includes("--slurp"))
      return ok(options.rules ?? [[]])
    }
    if (operation === "branch") return ok(options.branch ?? { protected: false, protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } })
    if (operation === "list" && args.includes("open")) return ok(options.open ?? [])
    if (operation === "close") return { status: 0, stdout: "" }
    if (operation === "list") return ok(options.list ?? (options.noReadback || !created && options.create ? [] : [pr]))
    if (operation === "create") { created = true; return { status: 0, stdout: pr.url } }
    if (operation === "view") {
      const current = options.views?.[Math.min(views++, options.views.length - 1)] ?? pr
      currentPr = current
      return ok(current)
    }
    if (operation === "checks") {
      assert.ok(args.includes(`repos/example/workspace/commits/${head}/check-runs?filter=latest&per_page=100`))
      assert.ok(args.includes("--paginate"))
      assert.ok(args.includes("--slurp"))
      if (options.checkPages !== undefined) return ok(options.checkPages[Math.min(checkReads++, options.checkPages.length - 1)])
      const runs = (currentPr.statusCheckRollup ?? []).filter((check) => check.name !== undefined).map((check) => {
        if (!runIds.has(check.name)) runIds.set(check.name, runIds.size + 1)
        return { ...check, id: runIds.get(check.name), status: check.status.toLowerCase(), conclusion: check.conclusion?.toLowerCase() ?? null }
      })
      return ok([{ check_runs: runs }])
    }
    if (operation === "statuses") {
      assert.ok(args.includes(`repos/example/workspace/commits/${head}/status?per_page=100`))
      assert.ok(args.includes("--paginate"))
      assert.ok(args.includes("--slurp"))
      if (options.statusPages !== undefined) return ok(options.statusPages[Math.min(statusReads++, options.statusPages.length - 1)])
      const statuses = currentPr.statusCheckRollup?.filter((check) => check.context !== undefined).map((check) => ({ context: check.context, state: check.state.toLowerCase() })) ?? null
      return ok([{ statuses }])
    }
    if (options.earlyMerge === "auto" && operation === "merge" && args.includes("--auto") ||
        options.earlyMerge === "label" && operation === "labels") {
      pr.state = "MERGED"
      pr.mergeCommit = { oid: merged }
      return ok([{ name: "merge-when-green" }])
    }
    if (operation === "delete") return options.deleteFails ? { status: 1, stderr: "nope" } : { status: 0, stdout: "" }
    if (operation === "labels") return ok(options.labels ?? [{ name: "merge-when-green" }])
    if (operation === "merge") return ok(options.mergeResult ?? { merged: true, sha: merged })
    assert.fail(`unexpected gh call: ${args.join(" ")}`)
  }
  const request = {
    git, spawnGit, root: "/made-up/workspace", upstream: { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" },
    head, onto, policy,
    clock: { now: () => elapsed, sleep: (ms) => { elapsed += ms } },
  }
  return { calls, request, pr }
}

test("a pending-list retry cannot turn a published policy into a direct push (#3024)", () => {
  const listings = [".desk/publication.json\n", ""]
  const git = runner((cmd, args) => {
    if (args.includes("ls-tree")) return { status: 0, error: { code: "ETIMEDOUT" }, stdout: listings.shift() }
    assert.ok(args.includes("show"))
    return ok(policy)
  }, "/made-up/workspace")
  assert.deepEqual(publicationPolicy(git, onto), policy)
})

test("published policy is absent, valid, or explicitly refused before delivery", () => {
  assert.equal(publicationPolicy(() => ({ status: 0, stdout: "" }), onto), null)
  assert.throws(() => publicationPolicy(() => ({ status: 1 }), onto), /Could not read the published/u)
  assert.throws(() => publicationPolicy((args) => args[0] === "show" ? { status: 1 } : { status: 0, stdout: ".desk/publication.json" }, onto), /Could not read the published/u)
  for (const value of ["{", "null", '{"schema_version":2}', JSON.stringify({ ...policy, mode: "direct" }),
    JSON.stringify({ ...policy, required_checks: null }), JSON.stringify({ ...policy, required_checks: [] }),
    JSON.stringify({ ...policy, required_checks: [12] }), JSON.stringify({ ...policy, required_checks: [" "] })]) {
    assert.throws(() => publicationPolicy((args) => ({ status: 0, stdout: args[0] === "show" ? value : ".desk/publication.json" }), onto), /Published .* (not valid JSON|must specify)/u)
  }
  assert.deepEqual(publicationPolicy((args) => ({ status: 0, stdout: args[0] === "show" ? JSON.stringify(policy) : ".desk/publication.json" }), onto), policy)
})

for (const state of ["OPEN", "MERGED"]) test(`two workers publishing one commit share its pull request, which the other opened first and left ${state}`, () => {
  const f = fixture({ create: true })
  const base = f.request.spawnGit
  let opened = 0
  let other = null
  f.request.spawnGit = (command, args, options) => {
    if (args[1] !== "create") return base(command, args, options)
    // Both saw no pull request. The other worker gets all the way through before this one asks for its own.
    if (other === null) {
      other = {}
      other = publishPullRequest(f.request)
      f.pr.state = state
    }
    if (opened === 1) return { status: 1, stderr: "a pull request for this branch already exists" }
    opened += 1
    return base(command, args, options)
  }
  const mine = publishPullRequest(f.request)
  assert.equal(opened, 1)
  assert.equal(mine.receipt.url, other.receipt.url)
  assert.equal(mine.head, other.head)
})

test("a pull request GitHub's list misses at first is looked for again, whichever worker opened it", () => {
  for (const refused of [false, true]) {
    const f = fixture()
    const base = f.request.spawnGit
    let lists = 0
    f.request.spawnGit = (command, args, options) => {
      if (args[1] === "list") { lists += 1; return lists < 4 ? { status: 0, stdout: "[]" } : base(command, args, options) }
      if (args[1] === "create" && refused) return { status: 1, stderr: "a pull request for this branch already exists" }
      return base(command, args, options)
    }
    assert.equal(publishPullRequest(f.request).receipt.url, f.pr.url)
    assert.equal(lists, 4)
  }
})

test("a gh quota refusal is reported as a quota wait, auth only when gh says so, and other failures name neither", () => {
  const quota = "Wait until 11:09 (12 min), then rerun: the work account has 464 of 5000 REST calls left, under the floor of 500.\nsecond line"
  for (const [stderr, expected, forbidden] of [
    [quota, /GitHub API quota is low.*464 of 5000 REST calls left/u, /Check gh auth status/u],
    ["gh: To get started with GitHub CLI, please run:  gh auth login", /Check gh auth status/u, /quota/u],
    [undefined, /Run it again: GitHub CLI pr list failed \(exit 1\)/u, /auth|quota/u],
    ["made-up-private-credential", /Run it again: GitHub CLI pr list failed \(exit 1\)/u, /auth|quota/u],
  ]) {
    const f = fixture({ fail: "list" })
    const base = f.request.spawnGit
    f.request.spawnGit = (command, args, options) => {
      const result = base(command, args, options)
      return result.status === 0 ? result : { ...result, stderr }
    }
    assert.throws(() => publishPullRequest(f.request), (error) => {
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, forbidden)
      assert.doesNotMatch(error.message, /second line|made-up-private-credential/u)
      return true
    })
  }
})

test("HTTPS, SCP and SSH publication use an exact-head merge and never push upstream", () => {
  for (const remote of ["https://github.example/example/workspace.git", "git@github.example:example/workspace.git", "ssh://git@github.example/example/workspace"]) {
    const f = fixture({ remote, create: true })
    const result = publishPullRequest(f.request)
    assert.equal(result.head, merged)
    assert.equal(result.receipt.merge, merged)
    assert.deepEqual(f.calls.filter((call) => call[1] === "push").map((call) => call.at(-1)), [`${head}:refs/heads/desk/publish/${head}`])
    assert.ok(f.calls.some((call) => call.includes(`sha=${head}`)))
  }
})

test("unreadable commit counts or lists refuse before any push", () => {
  const ids = Array.from({ length: 201 }, (_, i) => i.toString(16).padStart(40, "0"))
  const cases = {
    "count fails": (args) => args.includes("--count") ? { status: 1, stdout: "" } : undefined,
    "count is not a number": (args) => args.includes("--count") ? { status: 0, stdout: "many\n" } : undefined,
    "list fails": (args) => args.includes("--count") ? { status: 0, stdout: "201\n" } : { status: 1, stdout: "" },
    "list is short": (args) => args.includes("--count") ? { status: 0, stdout: "201\n" } : { status: 0, stdout: `${ids.slice(0, 150).join("\n")}\n` },
    "list has junk": (args) => args.includes("--count") ? { status: 0, stdout: "201\n" } : { status: 0, stdout: `${[...ids.slice(0, 200), "nope"].join("\n")}\n` },
  }
  for (const [name, revList] of Object.entries(cases)) {
    const f = fixture({ create: true, revList })
    assert.throws(() => publishPullRequest(f.request), /size is unknown/u, name)
    assert.equal(f.calls.filter((call) => call[1] === "push").length, 0, name)
  }
})

test("a long history with a merge lands in batches of at most 200 commits and ends at the same head and tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "batches-"))
  try {
    const run = (cwd, ...args) => execFileSync("git", cwd.endsWith(".git") ? ["--git-dir", cwd, ...args] : args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" } }).trim()
    const bare = join(dir, "remote.git"), work = join(dir, "work")
    run(dir, "init", "--bare", "-b", "main", bare)
    run(dir, "init", "-b", "main", work)
    run(work, "remote", "add", "origin", bare)
    const empty = execFileSync("git", ["mktree"], { cwd: work, input: "", encoding: "utf8" }).trim()
    const commit = (tree, ...parents) => run(work, "commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", "c")
    const base = commit(empty)
    run(work, "push", "-q", "origin", `${base}:refs/heads/main`)
    run(work, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main")
    // One fast-import stream builds the 450-commit chain and the side commit forked at the 101st.
    const stamp = "committer t <t@e.x> 0 +0000\ndata 1\nc\n"
    let stream = ""
    for (let i = 0; i < 450; i++) stream += `commit refs/heads/chain\n${i === 100 ? "mark :1\n" : ""}${stamp}${i === 0 ? `from ${base}\n` : ""}\n`
    stream += `commit refs/heads/side\n${stamp}from :1\n\n`
    execFileSync("git", ["fast-import", "--quiet"], { cwd: work, input: stream })
    const tip = run(work, "rev-parse", "refs/heads/chain"), side = run(work, "rev-parse", "refs/heads/side")
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: work, input: "x", encoding: "utf8" }).trim()
    const tree = execFileSync("git", ["mktree"], { cwd: work, input: `100644 blob ${blob}\tf\n`, encoding: "utf8" }).trim()
    const finalHead = commit(tree, tip, side)
    const total = Number(run(work, "rev-list", "--count", `${base}..${finalHead}`))
    assert.ok(total > 400)
    const prs = new Map()
    const mergedHeads = []
    const aheadAtMerge = []
    const git = (args) => {
      if (args[0] === "remote" && args[1] === "get-url") return { status: 0, stdout: "https://github.example/example/workspace.git" }
      return spawnSync("git", args, { cwd: work, encoding: "utf8" })
    }
    const ok2 = (value) => ({ status: 0, stdout: JSON.stringify(value) })
    const spawnGit = (command, args) => {
      assert.equal(command, "gh")
      const mainOid = () => run(bare, "rev-parse", "refs/heads/main")
      if (args[0] === "pr" && args[1] === "list") { const pr = prs.get(args[args.indexOf("--head") + 1]); return ok2(pr ? [{ ...pr, baseRefOid: mainOid() }] : []) }
      if (args[0] === "pr" && args[1] === "create") {
        const branch = args[args.indexOf("--head") + 1]
        prs.set(branch, { number: prs.size + 1, url: `https://github.example/example/workspace/pull/${prs.size + 1}`, state: "OPEN", isDraft: false, headRefOid: branch.split("/").at(-1), baseRefName: "main", mergeable: "MERGEABLE" })
        return { status: 0, stdout: "" }
      }
      if (args[0] === "pr" && args[1] === "view") { const pr = [...prs.values()].find((p) => String(p.number) === args[2]); return ok2({ ...pr, baseRefOid: mainOid() }) }
      if (args[0] === "label") return { status: 0, stdout: "" }
      if (args.some((arg) => arg.includes("/status?"))) return ok2([{ statuses: [] }])
      if (args.some((arg) => arg.includes("/check-runs?"))) return ok2([{ check_runs: [{ id: 1, name: "workspace-policy", status: "completed", conclusion: "success" }] }])
      if (args.some((arg) => arg.includes("/rules/branches/"))) return ok2([[]])
      if (args.some((arg) => /\/branches\/main$/u.test(arg))) return ok2({ protected: false })
      if (args.some((arg) => /\/labels$/u.test(arg))) return ok2([{ name: "merge-when-green" }])
      if (args.includes("PUT")) {
        const sha = args[args.indexOf("-f") + 1].replace("sha=", "")
        const [pr] = [...prs.values()].filter((p) => p.headRefOid === sha)
        aheadAtMerge.push(Number(run(work, "rev-list", "--count", `${mainOid()}..${sha}`)))
        const treeOf = run(bare, "rev-parse", `${sha}^{tree}`)
        const merge = run(bare, "commit-tree", treeOf, "-p", mainOid(), "-p", sha, "-m", "merge")
        run(bare, "update-ref", "refs/heads/main", merge)
        pr.state = "MERGED"
        pr.mergeCommit = { oid: merge }
        mergedHeads.push(sha)
        return ok2({ merged: true, sha: merge })
      }
      if (args.includes("DELETE")) return { status: 0, stdout: "" }
      assert.fail(`unexpected gh call: ${args.join(" ")}`)
    }
    const request = {
      git, spawnGit, root: work, head: finalHead, onto: base, policy,
      upstream: { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" },
      clock: { now: () => 0, sleep: () => {} },
    }
    const result = publishPullRequest(request)
    assert.equal(mergedHeads.length, 3)
    assert.equal(mergedHeads.at(-1), finalHead)
    assert.ok(mergedHeads.every((sha) => sha === finalHead || sha !== base))
    assert.equal(result.head, run(bare, "rev-parse", "refs/heads/main"))
    assert.equal(run(bare, "rev-parse", "refs/heads/main^{tree}"), run(work, "rev-parse", `${finalHead}^{tree}`))
    run(work, "merge-base", "--is-ancestor", finalHead, result.head)
    assert.ok(Number(run(work, "rev-list", "--count", "--merges", `${base}..${result.head}`)) >= 4)
    // each pull request was at most 200 commits ahead of the main it merged onto, measured just before its merge
    assert.equal(aheadAtMerge.length, 3)
    assert.ok(aheadAtMerge.every((count) => count <= 200 && count > 0), String(aheadAtMerge))
  } finally {
    removeTreeSync(dir)
  }
})

test("remote, branch, JSON, lookup, creation and merge failures refuse without credential echoes", () => {
  const cases = [
    [{ remoteResult: { status: 1 } }, /Git's read of the publication remote's address was cut off/u],
    [{ remote: "file:///example/workspace" }, /publication remote to a GitHub/u],
    [{ remote: "https://github.example/ambiguous" }, /unambiguous/u],
    [{ remote: "git@bad!host:example/workspace" }, /unambiguous/u],
    [{ pushResult: { status: 1 } }, /^Push \S*:refs\/heads\/desk\/publish\/[0-9a-f]{40}\S* to \S+ yourself to read its admission diagnostic: the contribution branch push was refused by its hook or remote twice/u],
    [{ list: {} }, /unambiguous publication PR/u],
    [{ list: [{}, {}] }, /unambiguous publication PR/u],
    [{ create: true, noReadback: true }, /could not be read back/u],
    [{ fail: "list" }, /CLI pr list failed.*exit 1/u],
    [{ fail: "create", create: true }, /CLI pr create failed/u],
    [{ fail: "view", timeout: true }, /CLI pr view failed.*timeout/u],
    [{ invalidJson: "list" }, /invalid publication JSON/u],
    [{ fail: "merge" }, /CLI api --hostname failed/u],
    [{ fail: "checks" }, /CLI api --hostname failed/u],
    [{ invalidJson: "checks" }, /invalid publication JSON/u],
    [{ fail: "statuses" }, /CLI api --hostname failed/u],
    [{ invalidJson: "statuses" }, /invalid publication JSON/u],
    [{ mergeResult: { merged: false, sha: merged } }, /refused the exact-head merge/u],
    [{ mergeResult: { merged: true, sha: null } }, /refused the exact-head merge/u],
    [{ fetchResult: { status: 1 } }, /could not be fetched/u],
    [{ ancestryFailure: true }, /not reachable/u],
  ]
  for (const [options, expected] of cases) {
    const f = fixture(options)
    assert.throws(() => publishPullRequest(f.request), (error) => {
      assert.match(error.message, expected)
      assert.doesNotMatch(error.message, /made-up-private-credential/u)
      return true
    })
  }
})

test("malformed publication remote addresses are refused without sign-in details", () => {
  const folder = "../example/workspace.git"
  const f = fixture({ remote: folder })
  assert.throws(() => publishPullRequest(f.request), (error) => {
    assert.equal(error.code, "pr_publication_give_the_repository_a_github")
    assert.equal(error.beforePush, true)
    assert.ok(error.message.includes(folder))
    assert.match(error.message, /GitHub HTTPS or SSH address/u)
    return true
  })
  assert.ok(!f.calls.some((call) => call.includes("push")))

  for (const address of ["C:\\repos\\workspace.git", "C:/repos/workspace", "file:///srv/workspace.git", "/srv/workspace.git"]) {
    assert.throws(() => repository(address), (error) => error.message.includes(`GitHub HTTPS or SSH address: PR publication cannot use remote address ${JSON.stringify(address)}`))
  }

  const credentials = ["person", "secret"].join(":")
  for (const address of [`https://${credentials}@bad host/example/workspace`, `http://${credentials}@github.example/example/workspace`, `file://${credentials}@host/workspace`]) {
    assert.throws(() => repository(address), (error) => {
      assert.match(error.message, /publication remote.*GitHub HTTPS or SSH address.*git remote -v/u)
      assert.doesNotMatch(inspect(error), /person|secret/u)
      return true
    })
  }
  for (const remote of ["https://github.example/example/workspace.git", "ssh://git@github.example/example/workspace.git", "git@github.example:example/workspace.git"]) {
    assert.equal(repository(remote).full, "github.example/example/workspace")
  }
})

test("human changes, base drift, absent checks and every failure state refuse automatic merge", () => {
  const changes = [
    { headRefOid: onto }, { baseRefName: "another" }, { isDraft: true }, { state: "CLOSED" },
    { baseRefOid: head }, { statusCheckRollup: null },
    ...["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].map((state) => ({
      statusCheckRollup: [{ context: "workspace-policy", state }],
    })),
    { statusCheckRollup: [] },
    { statusCheckRollup: [{ name: "workspace-policy", status: "IN_PROGRESS" }] },
    { statusCheckRollup: [{ ...success, conclusion: "SKIPPED" }] },
  ]
  for (const pr of changes) {
    const f = fixture({ pr })
    assert.throws(() => publishPullRequest(f.request), (error) => {
      assert.match(error.message, /Fix: gh pr checks/u)
      assert.equal(error.publication.head, head)
      return true
    })
    assert.ok(!f.calls.some((call) => call.includes("PUT")))
  }
})

test("already-merged PRs still require actual upstream proof and return the recorded merge identity", () => {
  for (const mergeCommit of [{ oid: merged }, undefined]) {
    const f = fixture({ pr: { state: "MERGED", mergeCommit } })
    assert.equal(publishPullRequest(f.request).receipt.merge, merged)
    assert.ok(!f.calls.some((call) => call.includes("PUT")))
  }
})

test("a missing upstream tip or a timed-out ancestry check leaves the PR branch intact", () => {
  for (const command of ["rev-parse", "merge-base"]) {
    const { request, calls } = fixture({ pr: { state: "MERGED", mergeCommit: { oid: merged } } })
    const run = request.git
    request.git = args => args[0] === command ? { status: 0, stdout: "", error: { code: "ETIMEDOUT" } } : run(args)
    assert.throws(() => publishPullRequest(request), /Check the pull request.*upstream/u)
    assert.ok(!calls.some(call => call.includes("DELETE")))
  }
})

test("context checks, optional skipped/neutral checks and an observed pending gated check are qualified", () => {
  const optional = [{ context: "optional", state: "NEUTRAL" }, { name: "skipped", status: "COMPLETED", conclusion: "SKIPPED" }]
  const initial = { ...fixture().pr, statusCheckRollup: [{ context: "workspace-policy", state: "SUCCESS" }, ...optional, { context: "later", state: "PENDING" }] }
  const ready = { ...initial, statusCheckRollup: [{ context: "workspace-policy", state: "SUCCESS" }, ...optional, { context: "later", state: "SUCCESS" }] }
  const server = fixture({ pr: initial, views: [initial, ready], rules: ruleset("later") })
  assert.equal(publishPullRequest(server.request).receipt.merge, merged)
})

test("disappearing observed gated checks cannot authorize a merge, including checks seen in the initial lookup", () => {
  const pending = { context: "later", state: "PENDING" }
  const initial = { ...fixture().pr, statusCheckRollup: [success, pending] }
  const missing = { ...initial, statusCheckRollup: [success] }
  for (const views of [[initial, missing], [missing]]) {
    const f = fixture({ pr: initial, views, rules: ruleset("later") })
    assert.throws(() => publishPullRequest(f.request), /still missing or pending: later/u)
    assert.ok(!f.calls.some((call) => call.includes("PUT")))
  }
})

test("a required check no one ever reported names the commit and the writer-side run it needs", () => {
  const f = fixture({ pr: { ...fixture().pr, statusCheckRollup: [] }, statusPages: [[{ statuses: [] }]], checkPages: [[{ check_runs: [] }]] })
  assert.throws(() => publishPullRequest(f.request), (error) => {
    assert.match(error.message, /still missing or pending: workspace-policy\. Never reported on a{40}: workspace-policy\./u)
    assert.match(error.message, new RegExp(`run it on branch desk/publish/${head}`, "u"))
    return true
  })
  assert.ok(!f.calls.some((call) => call.includes("PUT")))
  const pending = fixture({ pr: { ...fixture().pr, statusCheckRollup: [{ name: "workspace-policy", status: "IN_PROGRESS" }] } })
  assert.throws(() => publishPullRequest(pending.request), (error) => /still missing or pending: workspace-policy\. Fix:/u.test(error.message) && !/Never reported/u.test(error.message))
})

test("observed gated job identities stay pending when another job with the same name succeeds", () => {
  const pending = { name: "same-name", detailsUrl: "https://github.example/jobs/1", status: "IN_PROGRESS" }
  const replacement = { ...pending, detailsUrl: "https://github.example/jobs/2", status: "COMPLETED", conclusion: "SUCCESS" }
  const initial = { ...fixture().pr, statusCheckRollup: [success, pending] }
  const requiredRun = { id: 99, name: "workspace-policy", status: "completed", conclusion: "success" }
  const f = fixture({
    pr: initial, views: [{ ...initial, statusCheckRollup: [success, replacement] }],
    rules: ruleset("same-name"),
    checkPages: [[{ check_runs: [requiredRun, { id: 1, name: pending.name, status: "in_progress", conclusion: null }] }], [{ check_runs: [requiredRun, { id: 2, name: replacement.name, status: "completed", conclusion: "success" }] }]],
  })
  assert.throws(() => publishPullRequest(f.request), /still missing or pending: same-name/u)
  assert.ok(!f.calls.some((call) => call.includes("PUT")))
})

test("an observed gated context can disappear temporarily and then complete before merging", () => {
  const pending = { context: "later", targetUrl: "https://github.example/status/1", state: "PENDING" }
  const initial = { ...fixture().pr, statusCheckRollup: [success, pending] }
  const missing = { ...initial, statusCheckRollup: [success] }
  const ready = { ...initial, statusCheckRollup: [success, { ...pending, state: "SUCCESS" }] }
  const f = fixture({ views: [initial, missing, ready], rules: ruleset("later") })
  assert.equal(publishPullRequest(f.request).receipt.merge, merged)
  assert.equal(f.calls.filter((call) => call[2] === "view").length, 3)
})

test("gated contexts sharing a target URL keep independent observed identities", () => {
  const pending = { context: "later", targetUrl: "https://github.example/status", state: "PENDING" }
  const required = { context: "workspace-policy", targetUrl: pending.targetUrl, state: "SUCCESS" }
  const initial = { ...fixture().pr, statusCheckRollup: [pending, required] }
  const f = fixture({ pr: initial, views: [{ ...initial, statusCheckRollup: [required] }], rules: ruleset("later") })
  assert.throws(() => publishPullRequest(f.request), /still missing or pending: later/u)
  assert.ok(!f.calls.some((call) => call.includes("PUT")))
})

test("status contexts can complete when their results URL appears or changes", () => {
  for (const before of [null, "https://github.example/status/started"]) {
    const pending = { context: "later", targetUrl: before, state: "PENDING" }
    const initial = { ...fixture().pr, statusCheckRollup: [success, pending] }
    const ready = { ...initial, statusCheckRollup: [success, { ...pending, targetUrl: "https://github.example/status/completed", state: "SUCCESS" }] }
    const f = fixture({ views: [initial, ready], rules: ruleset("later") })
    assert.equal(publishPullRequest(f.request).receipt.merge, merged)
  }
})

test("the same check run can complete when its results URL appears or changes", () => {
  for (const before of [null, "https://github.example/jobs/started"]) {
    const pending = { name: "later", detailsUrl: before, status: "IN_PROGRESS" }
    const initial = { ...fixture().pr, statusCheckRollup: [success, pending] }
    const ready = { ...initial, statusCheckRollup: [success, { ...pending, detailsUrl: "https://github.example/jobs/completed", status: "COMPLETED", conclusion: "SUCCESS" }] }
    const f = fixture({ views: [initial, ready], rules: ruleset("later") })
    assert.equal(publishPullRequest(f.request).receipt.merge, merged)
  }
})

test("check-run pagination is complete and malformed immutable identities fail closed", () => {
  const pages = [{ check_runs: [{ id: 1, name: "workspace-policy", status: "completed", conclusion: "success" }] }, { check_runs: [{ id: 2, name: "optional", status: "completed", conclusion: "success" }] }]
  assert.equal(publishPullRequest(fixture({ checkPages: [pages] }).request).receipt.merge, merged)
  for (const invalid of [null, {}, [], [null], [{ check_runs: null }],
    ...[null, { name: "job" }, { id: 0, name: "job" }, { id: 1 }, { id: 1, name: " " }, { id: 1, name: "job" }, { id: 1, name: "job", status: "completed", conclusion: null }].map((run) => [{ check_runs: [run] }])]) {
    const f = fixture({ checkPages: [invalid] })
    assert.throws(() => publishPullRequest(f.request), /GitHub did not return.*check/u)
    assert.ok(!f.calls.some((call) => call.includes("PUT")))
  }
})

test("status-context pagination is complete and malformed status states fail closed", () => {
  const pages = [{ statuses: [{ context: "workspace-policy", state: "success" }] }, { statuses: [{ context: "optional", state: "success" }] }]
  assert.equal(publishPullRequest(fixture({ statusPages: [pages], checkPages: [[{ check_runs: [] }]] }).request).receipt.merge, merged)
  for (const invalid of [null, {}, [], [null], [{ statuses: null }],
    ...[null, {}, { context: " " }, { context: "job", state: null }].map((status) => [{ statuses: [status] }])]) {
    const f = fixture({ statusPages: [invalid] })
    assert.throws(() => publishPullRequest(f.request), /GitHub did not return.*check/u)
    assert.ok(!f.calls.some((call) => call.includes("PUT")))
  }
})

test("recovery commands preserve simple and metacharacter paths in POSIX shells and PowerShell", () => {
  for (const platform of ["linux", "win32"]) {
    const special = platform === "win32" ? "C:\\Desk Space\\O'Brien\\$DeskReviewMissing\\`literal`" : "/Desk Space/O'Brien/$DeskReviewMissing/`literal`"
    for (const root of ["/made-up/workspace", special]) {
      const command = publicationRecovery(root, platform)
      const args = platform === "win32"
        ? ["-NoProfile", "-NonInteractive", "-Command", `function node { ConvertTo-Json -Compress -InputObject @($args) }; ${command}`]
        : ["-c", `node() { printf '%s\\0' "$@"; }; ${command}`]
      // A cold PowerShell start on a loaded runner can take tens of seconds (#573, #798).
      const result = spawnSync(platform === "win32" ? "pwsh" : "bash", args, { encoding: "utf8", timeout: 60_000 })
      assert.equal(result.status, 0, JSON.stringify({ error: result.error?.code ?? null, signal: result.signal, stderr: result.stderr }))
      const actual = platform === "win32" ? JSON.parse(result.stdout) : result.stdout.split("\0").slice(0, -1)
      assert.equal(actual.length, 3)
      assert.equal(actual[1], "--root")
      assert.equal(actual[2], root)
      assert.match(actual[0], /sync-push\.js$/u)
    }
  }
})

test("a pending check polls every 5-10 s inside the 60 s SLO then backs off to 30 s, at most 16 times in 300 s (#2683)", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 9].map(checkPollDelay), [5000, 5000, 10_000, 10_000, 10_000, 10_000, 10_000, 30_000, 30_000])
  const f = fixture({ pr: { statusCheckRollup: [{ name: "workspace-policy", status: "IN_PROGRESS" }] } })
  const sleeps = []
  const { sleep } = f.request.clock
  f.request.clock.sleep = (ms) => { sleeps.push(ms); sleep(ms) }
  assert.throws(() => publishPullRequest(f.request), (error) => {
    assert.match(error.message, /still missing or pending: workspace-policy/u)
    assert.equal(error.publication.duration_ms, 300_000)
    assert.equal(error.publication.check_wait_ms, 300_000)
    assert.equal(error.publication.slo_ms, PUBLICATION_SLO_MS)
    assert.equal(error.publication.slo_exceeded, true)
    assert.deepEqual(error.publication.slow_checks, ["workspace-policy"])
    return true
  })
  assert.equal(sleeps[0], 5000)
  assert.equal(sleeps.reduce((sum, ms) => sum + ms, 0), 300_000)
  const reads = (operation) => f.calls.filter((call) => call[1] === operation || call.some((arg) => arg.includes(operation))).length
  assert.equal(reads("view"), 16)
  assert.equal(reads("/check-runs?"), 17)
  assert.equal(reads("/status?"), 17)
})

test("the production clock waits once for a pending check before exact-head publication", () => {
  const pending = { ...fixture().pr, statusCheckRollup: [] }
  const ready = { ...pending, statusCheckRollup: [success] }
  const f = fixture({ views: [pending, ready] })
  delete f.request.clock
  assert.equal(publishPullRequest(f.request).receipt.merge, merged)
})

test("non-required checks (such as CodeQL) do not block once declared required_checks and branch rules pass (#2683)", () => {
  const citPolicy = { schema_version: 1, mode: "pull-request", required_checks: ["no-tandem-source", "cit-check"] }
  const requiredGreen = [run("no-tandem-source", "SUCCESS"), { context: "cit-check", state: "SUCCESS" }]
  const codeqlPending = [
    { name: "Analyze (actions)", status: "QUEUED" },
    run("Analyze (javascript-typescript)"),
    run("Analyze (python)"),
  ]
  const pending = fixture({ pr: { statusCheckRollup: [...requiredGreen, ...codeqlPending] } })
  pending.request.policy = citPolicy
  const mergedPending = publishPullRequest(pending.request)
  assert.equal(mergedPending.receipt.merge, merged)
  assert.equal(mergedPending.receipt.labelled, true)
  assert.equal(mergedPending.receipt.slo_exceeded, undefined)
  assert.equal(pending.calls.filter((call) => call[2] === "view").length, 1)

  const codeqlFailing = fixture({ pr: { statusCheckRollup: [...requiredGreen, run("Analyze (python)", "FAILURE")] } })
  codeqlFailing.request.policy = citPolicy
  assert.equal(publishPullRequest(codeqlFailing.request).receipt.merge, merged)

  // Branch ruleset / protection checks are still strictly enforced alongside declared required_checks.
  const ruledPending = fixture({ rules: ruleset("ci-gate"), pr: { statusCheckRollup: [...requiredGreen, ...codeqlPending, run("ci-gate")] } })
  ruledPending.request.policy = citPolicy
  assert.throws(() => publishPullRequest(ruledPending.request), /still missing or pending: ci-gate/u)
  assert.ok(!ruledPending.calls.some((call) => call.includes("PUT")))

  const ruledFailing = fixture({ rules: ruleset("ci-gate"), pr: { statusCheckRollup: [...requiredGreen, run("ci-gate", "FAILURE")] } })
  ruledFailing.request.policy = citPolicy
  assert.throws(() => publishPullRequest(ruledFailing.request), /PR check ci-gate failed \(FAILURE\)/u)
  assert.ok(!ruledFailing.calls.some((call) => call.includes("PUT")))
})

test("when neither policy nor branch rules declare any check, every reported check gates publication as a fail-closed fallback (#2683)", () => {
  const emptyPolicy = { schema_version: 1, mode: "pull-request", required_checks: [] }
  const pending = fixture({ pr: { statusCheckRollup: [run("repository-validation")] } })
  pending.request.policy = emptyPolicy
  assert.throws(() => publishPullRequest(pending.request), /still missing or pending: repository-validation/u)
  assert.ok(!pending.calls.some((call) => call.includes("PUT")))

  const failing = fixture({ pr: { statusCheckRollup: [{ context: "repository-validation", state: "FAILURE" }] } })
  failing.request.policy = emptyPolicy
  assert.throws(() => publishPullRequest(failing.request), /PR check repository-validation failed \(FAILURE\)/u)
  assert.ok(!failing.calls.some((call) => call.includes("PUT")))
})

test("publication measures duration_ms and check_wait_ms and flags >60s SLO breaches with slow check names (#2683)", () => {
  // A 36 s required check is caught at the 40 s poll, staying within the 60 s SLO.
  let nowFast = 0
  const fastPending = { ...fixture().pr, statusCheckRollup: [run("workspace-policy")] }
  const fastReady = { ...fastPending, statusCheckRollup: [success] }
  const fast = fixture({ pr: fastPending })
  fast.request.clock = { now: () => nowFast, sleep: (ms) => { nowFast += ms } }
  const fastBase = fast.request.spawnGit
  fast.request.spawnGit = (cmd, args, opts) => {
    if (args[0] === "pr" && args[1] === "view") return ok(nowFast >= 36_000 ? fastReady : fastPending)
    if (args[0] === "api" && args.some((arg) => arg.includes("/check-runs?"))) {
      return ok([{ check_runs: [{ id: 1, name: "workspace-policy", status: nowFast >= 36_000 ? "completed" : "in_progress", conclusion: nowFast >= 36_000 ? "success" : null }] }])
    }
    return fastBase(cmd, args, opts)
  }
  const fastResult = publishPullRequest(fast.request)
  assert.equal(fastResult.receipt.duration_ms, 40_000)
  assert.equal(fastResult.receipt.check_wait_ms, 40_000)
  assert.equal(fastResult.receipt.slo_exceeded, undefined)

  // A 70 s required check breaches the 60 s SLO and names the slow required check.
  let nowSlow = 0
  const slow = fixture({ pr: fastPending })
  slow.request.clock = { now: () => nowSlow, sleep: (ms) => { nowSlow += ms } }
  const slowBase = slow.request.spawnGit
  slow.request.spawnGit = (cmd, args, opts) => {
    if (args[0] === "pr" && args[1] === "view") return ok(nowSlow >= 70_000 ? fastReady : fastPending)
    if (args[0] === "api" && args.some((arg) => arg.includes("/check-runs?"))) {
      return ok([{ check_runs: [{ id: 1, name: "workspace-policy", status: nowSlow >= 70_000 ? "completed" : "in_progress", conclusion: nowSlow >= 70_000 ? "success" : null }] }])
    }
    return slowBase(cmd, args, opts)
  }
  const slowResult = publishPullRequest(slow.request)
  assert.equal(slowResult.receipt.duration_ms, 90_000)
  assert.equal(slowResult.receipt.check_wait_ms, 90_000)
  assert.equal(slowResult.receipt.slo_ms, PUBLICATION_SLO_MS)
  assert.equal(slowResult.receipt.slo_exceeded, true)
  assert.deepEqual(slowResult.receipt.slow_checks, ["workspace-policy"])

  // A slow push/merge with 0 check wait still flags slo_exceeded without fabricating slow_checks.
  let nowPush = 0
  const slowPush = fixture({ create: true })
  const baseGit = slowPush.request.git
  slowPush.request.git = (args) => {
    if (args[0] === "push") nowPush += 65_000
    return baseGit(args)
  }
  slowPush.request.clock = { now: () => nowPush, sleep: (ms) => { nowPush += ms } }
  const slowPushResult = publishPullRequest(slowPush.request)
  assert.equal(slowPushResult.receipt.duration_ms, 65_000)
  assert.equal(slowPushResult.receipt.check_wait_ms, 0)
  assert.equal(slowPushResult.receipt.slo_exceeded, true)
  assert.equal(slowPushResult.receipt.slow_checks, undefined)
})

test("publication never arms an external merge before its policy checks pass", () => {
  for (const earlyMerge of ["auto", "label"]) {
    for (const checks of [[], [run("workspace-policy")], [run("workspace-policy", "FAILURE")]]) {
      for (const rules of [[[]], ruleset("server-check")]) {
        const f = fixture({ earlyMerge, rules, pr: { statusCheckRollup: [...checks, run("server-check", "SUCCESS")] } })
        assert.throws(() => publishPullRequest(f.request), /still missing or pending|PR check .* failed/u)
        assert.equal(f.pr.state, "OPEN")
        assert.ok(!f.calls.some((call) => call.includes("--auto") || call.includes("--add-label") || call.includes("labels[]=merge-when-green") || call.includes("PUT")))
      }
    }
    const ruledFail = fixture({ earlyMerge, rules: ruleset("server-check"), pr: { statusCheckRollup: [success, run("server-check", "FAILURE")] } })
    assert.throws(() => publishPullRequest(ruledFail.request), /PR check server-check failed \(FAILURE\)/u)
    assert.equal(ruledFail.pr.state, "OPEN")
    assert.ok(!ruledFail.calls.some((call) => call.includes("--auto") || call.includes("--add-label") || call.includes("labels[]=merge-when-green") || call.includes("PUT")))
  }
})

test("successful policy checks authorize one exact-head merge without gh auto-merge", () => {
  const pending = { ...fixture().pr, statusCheckRollup: [run("workspace-policy")] }
  const ready = { ...pending, statusCheckRollup: [success] }
  const f = fixture({ views: [pending, ready] })
  const recorded = []
  f.request.track = { record: (receipt) => recorded.push({ ...receipt }), clear: () => {} }
  assert.equal(publishPullRequest(f.request).receipt.merge, merged)
  assert.equal(recorded.length > 0, true)
  assert.equal(recorded[0].labelled, undefined, "pending receipt is recorded without arming a relay")
  assert.ok(!f.calls.some((call) => call.includes("--auto")))
  const merges = f.calls.filter((call) => call.includes("PUT"))
  assert.equal(merges.length, 1)
  assert.ok(merges[0].includes(`sha=${head}`))
})

test("a qualified relay merge is verified when the concurrent exact-head merge is refused", () => {
  for (const options of [{ fail: "merge" }, { mergeResult: { merged: false } }]) {
    const f = fixture({ earlyMerge: "label", ...options })
    const cleared = []
    f.request.track = { record: () => {}, clear: (receipt) => cleared.push(receipt) }
    assert.equal(publishPullRequest(f.request).receipt.merge, merged)
    assert.equal(cleared.length, 1)
    assert.ok(f.calls.some((call) => call[0] === "git" && call[1] === "merge-base"))
  }
})

test("a qualified save arms the relay through REST even when GraphQL PR edits are refused", () => {
  for (const options of [{ fail: "edit", create: true }, { fail: "edit" }, { fail: "create" }]) {
    const f = fixture(options)
    const result = publishPullRequest(f.request)
    assert.equal(result.receipt.labelled, true)
    const labels = f.calls.filter((call) => call.includes("repos/example/workspace/issues/42/labels"))
    assert.equal(labels.length, 1)
    assert.ok(labels[0].includes("POST") && labels[0].includes("--hostname") && labels[0].includes("github.example"))
    assert.ok(labels[0].includes("labels[]=merge-when-green"))
    assert.ok(!f.calls.some((call) => call[1] === "pr" && call[2] === "edit"))
  }
})

test("a missing relay label and refused exact-head merge report both failed delivery paths", () => {
  const f = fixture({ labels: [], fail: "merge" })
  assert.throws(() => publishPullRequest(f.request), (error) => {
    assert.equal(error.publication.labelled, false)
    assert.match(error.message, /merge relay label.*not confirmed/u)
    assert.match(error.message, /CLI api --hostname failed/u)
    return true
  })
  assert.equal(f.pr.state, "OPEN")
})

test("a refused label request does not hide a successful exact-head merge", () => {
  const f = fixture({ fail: "labels" })
  const result = publishPullRequest(f.request)
  assert.equal(result.receipt.merge, merged)
  assert.equal(result.receipt.labelled, false)
  assert.match(result.receipt.label_error, /CLI api --hostname failed/u)
})

test("a check the base branch's rules or protection require blocks the merge until it is reported", () => {
  for (const options of [{ rules: ruleset("ci-gate") }, { branch: protectedBranch("ci-gate") }]) {
    const f = fixture(options)
    assert.throws(() => publishPullRequest(f.request), /still missing or pending: ci-gate/u)
    assert.ok(!f.calls.some((call) => call.includes("PUT")))
  }
})

test("every reported check passing, with branch-required checks present, merges the exact head", () => {
  const checks = [success, run("ci-gate", "SUCCESS"), run("path-filtered", "SKIPPED"), { context: "legacy-required", state: "SUCCESS" }, run("extra", "SUCCESS")]
  const later = fixture({ pr: { statusCheckRollup: [success] }, views: [{ ...fixture().pr, statusCheckRollup: [success] }, { ...fixture().pr, statusCheckRollup: checks }],
    rules: ruleset("ci-gate", "path-filtered"), branch: protectedBranch("legacy-required") })
  assert.equal(publishPullRequest(later.request).receipt.merge, merged)
  assert.ok(later.calls.some((call) => call.includes(`sha=${head}`)))
  const slashed = fixture({ pr: { baseRefName: "release/2026", statusCheckRollup: checks }, rules: ruleset("ci-gate") })
  slashed.request.upstream = { ...slashed.request.upstream, merge: "refs/heads/release/2026" }
  assert.equal(publishPullRequest(slashed.request).receipt.merge, merged)
  assert.ok(slashed.calls.some((call) => call.includes("repos/example/workspace/branches/release%2F2026")))
})

test("an unreadable or malformed branch-rules read refuses clearly and never merges", () => {
  const cases = [
    { fail: "rules" }, { fail: "branch" }, { invalidJson: "rules" }, { fail: "rules", timeout: true },
    { rules: {} }, { rules: [{}] }, { rules: [[null]] }, { rules: [[{ type: "required_status_checks" }]] },
    { rules: [[{ type: "required_status_checks", parameters: { required_status_checks: [{ context: " " }] } }]] },
    { branch: {} }, { branch: { protected: true, protection: { required_status_checks: { contexts: "ci-gate" } } } },
    { branch: protectedBranch(null) }, { branch: { protected: true } }, { branch: { protected: true, protection: { enabled: false } } },
  ]
  for (const options of cases) {
    const f = fixture(options)
    assert.throws(() => publishPullRequest(f.request), (error) => {
      assert.match(error.message, /Could not read the checks github\.example\/example\/workspace requires on main .*will not be merged.*Fix: gh pr checks/u)
      assert.doesNotMatch(error.message, /made-up-private-credential/u)
      return true
    })
    assert.ok(!f.calls.some((call) => call.includes("PUT")), JSON.stringify(options))
  }
})

test("a remote `get-url` cannot name is read through `ls-remote --get-url` before publication gives up", () => {
  const f = fixture({ create: true, remoteResult: { status: null }, lsRemoteResult: { status: 0, stdout: "https://github.example/example/workspace.git\n" } })
  const result = publishPullRequest(f.request)
  assert.equal(result.receipt.merge, merged)
  assert.ok(f.calls.some((call) => call[0] === "git" && call[1] === "ls-remote"))
})

test("a head or base that was never read publishes nothing and names no command with an empty branch", () => {
  for (const bad of [{ head: "" }, { head: undefined }, { onto: "" }, { head: "not-a-commit" }]) {
    const f = fixture({ create: true })
    assert.throws(() => publishPullRequest({ ...f.request, ...bad }), (error) => {
      assert.match(error.message, /no readable commit to publish, so nothing was pushed/u)
      assert.doesNotMatch(error.message, /refs\/heads|git push/u)
      return true
    })
    assert.deepEqual(f.calls, [], "no Git or GitHub call was made")
  }
})

test("a branch push that is refused once is repeated once, and a second refusal names a command with the real commit and branch", () => {
  const pushes = []
  const f = fixture({ create: true })
  const git = f.request.git
  const refusing = (args, timeout) => {
    if (args[0] === "push") {
      pushes.push(args.at(-1))
      return { status: 1, stderr: "remote: hook declined\nsecond line" }
    }
    return git(args, timeout)
  }
  assert.throws(() => publishPullRequest({ ...f.request, git: refusing }), (error) => {
    assert.match(error.message, new RegExp(`^Push '?${head}:refs/heads/desk/publish/${head}'? to '?origin'? yourself`, "u"))
    assert.match(error.message, /\(remote: hook declined\)/u)
    assert.doesNotMatch(error.message, /publish\/['"]?(\s|$)/u)
    return true
  })
  assert.equal(pushes.length, 2)
})

test("a branch push cut off once and then accepted publishes", () => {
  let cut = true
  const f = fixture({ create: true })
  const git = f.request.git
  const request = { ...f.request, git: (args, timeout) => (args[0] === "push" && cut ? ((cut = false), { status: null }) : git(args, timeout)) }
  assert.equal(publishPullRequest(request).receipt.merge, merged)
})

test("a branch push cut off twice says it was cut off and shows no remote line", () => {
  const f = fixture({ create: true })
  const git = f.request.git
  assert.throws(() => publishPullRequest({ ...f.request, git: (args, timeout) => (args[0] === "push" ? { status: null } : git(args, timeout)) }), (error) => {
    assert.match(error.message, /the contribution branch push was cut off twice, the second time at its 330 s limit; a pre-push hook still running at the limit is the likely cause, and the upstream branch was not pushed\.$/u)
    return true
  })
})

test("a branch push cut off twice that reached the remote publishes", () => {
  const f = fixture({ create: true })
  const git = f.request.git
  const request = { ...f.request, git: (args, timeout) => {
    if (args[0] === "push") return { status: null }
    return args[0] === "ls-remote" && args.includes("--refs") ? { status: 0, stdout: `${head}\t${args.at(-1)}\n` } : git(args, timeout)
  } }
  assert.equal(publishPullRequest(request).receipt.merge, merged)
})

test("publishing a candidate does not enumerate or close other publication PRs by branch prefix", () => {
  const open = [
    { number: 7, headRefName: `desk/publish/${"d".repeat(40)}` },
    { number: 8, headRefName: "feature/x" },
    { number: 42, headRefName: `desk/publish/${head}` },
  ]
  const f = fixture({ create: true, open })
  publishPullRequest(f.request)
  const closed = f.calls.filter((call) => call[2] === "close").map((call) => call[3])
  assert.deepEqual(closed, [])
  assert.ok(!f.calls.some((call) => call[1] === "pr" && call[2] === "list" && !call.includes("--head")))
})

test("a push that needs longer than the first limit but less than the repeat limit succeeds on the repeat", () => {
  const f = fixture({ create: true })
  const git = f.request.git
  const limits = []
  const slow = (args, timeout) => {
    if (args[0] !== "push") return git(args, timeout)
    limits.push(timeout)
    return 150_000 > timeout ? { status: null } : { status: 0 }
  }
  assert.equal(publishPullRequest({ ...f.request, git: slow }).receipt.merge, merged)
  assert.deepEqual(limits, [60_000, 330_000])
})

test("the publish branch is deleted once its PR is merged, and a failed delete does not fail the publication", () => {
  for (const deleteFails of [false, true]) {
    const f = fixture({ create: true, deleteFails })
    assert.equal(publishPullRequest(f.request).receipt.merge, merged)
    const deletes = f.calls.filter((call) => call.includes("DELETE"))
    assert.equal(deletes.length, 1)
    assert.ok(deletes[0].includes(`repos/example/workspace/git/refs/heads/desk/publish/${head}`))
  }
})

test("a required status not yet reported while another check is still running says so instead of claiming Actions will not supply it (#2407)", () => {
  const citPolicy = { schema_version: 1, mode: "pull-request", required_checks: ["no-tandem-source", "cit-check"] }
  const f = fixture({
    pr: { statusCheckRollup: [{ name: "no-tandem-source", status: "IN_PROGRESS" }] },
    statusPages: [[{ statuses: [] }]],
  })
  f.request.policy = citPolicy
  assert.throws(() => publishPullRequest(f.request), (error) => {
    assert.equal(error.publication.pending_checks, true)
    assert.match(error.message, /Not yet reported on a{40}: cit-check \(other checks are still running on this commit and may report them when they finish\)/u)
    assert.doesNotMatch(error.message, /Never reported|GitHub Actions will not supply|writer's machine/u)
    return true
  })
  assert.ok(!f.calls.some((call) => call.includes("labels[]=merge-when-green") || call.includes("PUT")))
})

test("a merge refusal that reveals a conflicting or DIRTY PR marks the error for requalification (#2412)", () => {
  for (const state of [{ mergeable: "CONFLICTING" }, { mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" }]) {
    const initial = { ...fixture().pr, mergeable: "MERGEABLE" }
    const conflicted = { ...initial, ...state }
    const f = fixture({ pr: initial, views: [initial, conflicted], fail: "merge" })
    assert.throws(() => publishPullRequest(f.request), (error) => {
      assert.equal(error.requalify, true)
      assert.equal(error.publication.labelled, true)
      return true
    })
  }
})

test("a pull request with mergeStateStatus DIRTY triggers requalify even when mergeable is UNKNOWN (#2134)", () => {
  const f = fixture({ pr: { mergeable: "UNKNOWN", mergeStateStatus: "DIRTY" } })
  assert.throws(() => publishPullRequest(f.request), (error) => {
    assert.equal(error.requalify, true)
    assert.match(error.message, /conflicts with or is behind main/u)
    return true
  })
  assert.ok(!f.calls.some((call) => call.includes("PUT")))
})
