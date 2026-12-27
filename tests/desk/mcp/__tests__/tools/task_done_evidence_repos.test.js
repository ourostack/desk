// A task whose card names code repos is finished with code evidence from those repos: a PR URL in one of them, or a pushed commit that
// resolves in a recorded clone. Anything else (a desk commit, `ci_run`, `non_code`) still finishes it, and the card and the answer say
// what is missing (boot acceptance round 6: an agent that could not open its PR recorded a desk commit as `commit` evidence).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_create, task_update, task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { codeEvidenceGap, recordedRepos } from "../../../../../plugins/desk/mcp/src/tools/done-evidence.js"
import { mkTempRoot } from "../_temp_roots.js"
import { clean, gapped, mkTempDeskRoot, readFront } from "./_helpers.js"

function git(dir, ...args) {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

function identity(dir) {
  git(dir, "config", "user.email", "test@example.com")
  git(dir, "config", "user.name", "Test")
}

// A clone whose origin looks like github.com/<slug> and whose `main` is pushed (so a remote-tracking branch holds it).
async function makeClone(slug, { upstream } = {}) {
  const base = await mkTempRoot("desk-done-repo-")
  const bare = path.join(base, "remote.git")
  const clone = path.join(base, "clone")
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare])
  spawnSync("git", ["clone", "-q", bare, clone])
  identity(clone)
  git(clone, "checkout", "-q", "-b", "main")
  await fs.writeFile(path.join(clone, "a.txt"), "a\n")
  git(clone, "add", ".")
  git(clone, "commit", "-q", "-m", "first")
  git(clone, "push", "-q", "origin", "main")
  const pushed = git(clone, "rev-parse", "HEAD")
  git(clone, "remote", "set-url", "origin", `https://github.com/${slug}.git`)
  if (upstream) git(clone, "remote", "add", "upstream", `git@github.com:${upstream}.git`)
  await fs.writeFile(path.join(clone, "b.txt"), "b\n")
  git(clone, "add", ".")
  git(clone, "commit", "-q", "-m", "second, not pushed")
  return { clone, pushed, unpushed: git(clone, "rev-parse", "HEAD") }
}

async function codeTask(repos, root) {
  root ??= await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T", status: "processing", repos } })
  return root
}

const done = (root, evidence, extra = {}) =>
  task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", frontmatter: { status: "done" }, evidence, ...extra } })

test("a card with repos accepts a PR URL in one of them and records it", async () => {
  const { clone } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  const ref = "https://github.com/acme/widgets/pull/7"
  clean(await done(root, { kind: "pr", ref }))
  const { data } = await readFront(path.join(root, "t", "ship-it", "task.md"))
  assert.equal(data.evidence.ref, ref)
})

test("a PR in a repo the card does not list finishes the task, and the answer names the task's repos", async () => {
  const { clone } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  gapped(await done(root, { kind: "pr", ref: "https://github.com/anthropics/claude-code/pull/1" }), /pull request isn't in one of this task's repos: acme\/widgets \(.*clone\)\. .*add it to `repos`/)
  const { data } = await readFront(path.join(root, "t", "ship-it", "task.md"))
  assert.equal(data.status, "done")
  assert.match(data.evidence_gaps.join("; "), /pull request isn't in one of this task's repos/)
})

test("a PR is accepted on the upstream a fork-route clone also records, and on the fork itself", async () => {
  const { clone } = await makeClone("me/widgets", { upstream: "acme/widgets" })
  const root = await codeTask([{ name: "widgets", local_path: clone, mode: "local" }])
  clean(await done(root, { kind: "pr", ref: "https://github.com/acme/widgets/pull/9" }))
  const second = await codeTask([{ name: "widgets", local_path: clone, mode: "local" }])
  clean(await done(second, { kind: "pr", ref: "https://github.com/me/widgets/pull/9/files" }))
})

test("a bare repo name matches a GitHub PR on any owner's repo of that name, but a full name pins the owner", async () => {
  const root = await codeTask([{ name: "widgets", local_path: "", mode: "remote" }])
  clean(await done(root, { kind: "pr", ref: "https://github.com/anyone/widgets/pull/1" }))
  const pinned = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  gapped(await done(pinned, { kind: "pr", ref: "https://github.com/other/widgets/pull/1" }), /isn't in one of this task's repos: acme\/widgets \(no local clone recorded\)/)
})

test("an Azure DevOps pull request matches by repo name, from the recorded name or a clone's remote", async () => {
  const root = await codeTask([{ name: "OrderService", local_path: "", mode: "remote" }])
  const ado = "https://dev.azure.com/org/proj/_git/OrderService/pullrequest/12"
  clean(await done(root, { kind: "pr", ref: ado }))
  const { clone } = await makeClone("acme/other")
  git(clone, "remote", "set-url", "origin", "https://dev.azure.com/org/proj/_git/Billing")
  const viaRemote = await codeTask([{ name: "x", local_path: clone, mode: "local" }])
  clean(await done(viaRemote, { kind: "pr", ref: "https://dev.azure.com/org/proj/_git/Billing/pullrequest/3" }))
  const wrong = await codeTask([{ name: "OrderService", local_path: "", mode: "remote" }])
  gapped(await done(wrong, { kind: "pr", ref: "https://dev.azure.com/org/proj/_git/Other/pullrequest/3" }), /isn't in one of this task's repos/)
})

test("a PR URL with no repo segment names no repo of the task's", async () => {
  const root = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  gapped(await done(root, { kind: "pr", ref: "https://github.com/pull/5" }), /isn't in one of this task's repos/)
})

test("non_code and ci_run evidence leave a gap on a task that names code repos, and the answer says what to supply", async () => {
  const { clone } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  await fs.writeFile(path.join(root, "t", "proof.md"), "proof\n")
  gapped(await done(root, { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/proof.md" }), /names code repos .* and this evidence shows no code\. Give the pull request or pushed commit/)
  gapped(await done(root, { kind: "ci_run", ref: "https://ci.example.invalid/1" }), /names code repos .* and this evidence shows no code\. Give the pull request or pushed commit/)
})

test("a commit made in the desk is no evidence for a card with repos, even though it is pushed-looking and real", async () => {
  const { clone } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  git(root, "init", "-q")
  identity(root)
  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "card edit only")
  const deskSha = git(root, "rev-parse", "HEAD")
  gapped(await done(root, { kind: "commit", ref: deskSha }), /isn't in any of this task's clones/)
})

test("a repo whose recorded clone is the desk itself never vouches for a commit", async () => {
  const root = await mkTempDeskRoot()
  git(root, "init", "-q")
  identity(root)
  await codeTask([{ name: "acme/desk", local_path: root, mode: "local" }], root)
  git(root, "add", ".")
  git(root, "commit", "-q", "--allow-empty", "-m", "x")
  gapped(await done(root, { kind: "commit", ref: git(root, "rev-parse", "HEAD") }), /isn't in any of this task's clones/)
})

test("a commit in a recorded clone that no remote-tracking branch contains is noted as not pushed", async () => {
  const { clone, unpushed } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  gapped(await done(root, { kind: "commit", ref: unpushed }), new RegExp(`commit ${unpushed.slice(0, 9)} is in acme/widgets .* and isn\'t pushed, so nobody else can see it\\. Push the branch, or give the pull request`))
})

// A clone with no remote at all (never pushed anywhere, nowhere to push), before any work is committed in it.
async function makeLocalOnlyRepo() {
  const dir = await mkTempRoot("desk-done-local-")
  const clone = path.join(dir, "clone")
  await fs.mkdir(clone)
  git(clone, "init", "-q", "-b", "main")
  identity(clone)
  return clone
}

async function commitWork(clone, name = "a") {
  await fs.writeFile(path.join(clone, `${name}.txt`), `${name}\n`)
  git(clone, "add", ".")
  git(clone, "commit", "-q", "-m", "work")
  return git(clone, "rev-parse", "HEAD")
}

// A commit that exists in it is the finished work, but only a commit made after the card was created: the rule compares
// the commit's whole-second time with the card's `created`, so the work is committed after `codeTask`, never before it.
test("a commit in a recorded clone that has no remote configured at all is valid done evidence", async () => {
  const clone = await makeLocalOnlyRepo()
  const root = await codeTask([{ name: "greenhouse", local_path: clone, mode: "local" }])
  const sha = await commitWork(clone)
  clean(await done(root, { kind: "commit", ref: sha }))
  const { data } = await readFront(path.join(root, "t", "ship-it", "task.md"))
  assert.equal(data.evidence.ref, sha)
})

test("a local-only clone still has to contain the commit, and one with a remote still needs it pushed", async () => {
  const clone = await makeLocalOnlyRepo()
  await commitWork(clone)
  const root = await codeTask([{ name: "greenhouse", local_path: clone, mode: "local" }])
  gapped(await done(root, { kind: "commit", ref: "a1b2c3d4" }), /isn't in any of this task's clones/)
  git(clone, "remote", "add", "origin", "https://github.com/acme/widgets.git")
  await fs.writeFile(path.join(clone, "b.txt"), "b\n")
  git(clone, "add", ".")
  git(clone, "commit", "-q", "-m", "more")
  gapped(await done(root, { kind: "commit", ref: git(clone, "rev-parse", "HEAD") }), /isn't pushed/)
})

test("a remote-less lookalike does not count when git cannot list the remotes", () => {
  const repos = [{ name: "w", localPath: "/c", mode: "local" }]
  const spawnGit = (cmd, args) => (args.includes("cat-file") ? { status: 0, stdout: "" } : args.includes("for-each-ref") ? { status: 0, stdout: "" } : { status: 1, stdout: "" })
  assert.match(codeEvidenceGap({ evidence: { kind: "commit", ref: "a1b2c3d4" }, repos, deskRoot: "/d", spawnGit }).gap, /isn't pushed/)
})

test("a commit is looked up in every recorded clone: found in a later one, and noted as unpushed when two clones both hold it unpushed", async () => {
  const { clone, pushed, unpushed } = await makeClone("acme/widgets")
  const second = await makeClone("acme/other")
  const both = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }, { name: "acme/widgets-copy", local_path: clone, mode: "local" }])
  gapped(await done(both, { kind: "commit", ref: unpushed }), /isn't pushed/)
  const root = await codeTask([{ name: "acme/other", local_path: second.clone, mode: "local" }, { name: "acme/widgets", local_path: clone, mode: "local" }])
  clean(await done(root, { kind: "commit", ref: pushed }))
})

test("a pushed commit in a recorded clone is accepted as a bare sha, with a branch suffix, and as a commit URL", async () => {
  const { clone, pushed } = await makeClone("acme/widgets")
  for (const ref of [pushed, `${pushed.slice(0, 9)} on origin/main`, `https://github.com/acme/widgets/commit/${pushed}`]) {
    const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
    clean(await done(root, { kind: "commit", ref }), ref)
  }
})

test("a commit URL in another repo is noted before any git lookup", async () => {
  const { clone, pushed } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  gapped(await done(root, { kind: "commit", ref: `https://github.com/someone/else/commit/${pushed}` }), /isn't in one of this task's repos/)
  gapped(await done(root, { kind: "commit", ref: `https://github.com/commit/${pushed}` }), /isn't in one of this task's repos/)
})

test("commit evidence with no recorded local clone says to supply a PR URL or record the clone", async () => {
  const root = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  gapped(await done(root, { kind: "commit", ref: "a1b2c3d4" }), /none of this task's repos records a local clone\. Give the pull request instead/)
})

test("a tilde local_path resolves against the call's HOME", async () => {
  const { clone, pushed } = await makeClone("acme/widgets")
  const home = path.dirname(clone)
  const root = await codeTask([{ name: "acme/widgets", local_path: "~/clone", mode: "local" }])
  const result = await task_update({
    deskRoot: root, env: { HOME: home },
    input: { track: "t", slug: "ship-it", frontmatter: { status: "done" }, evidence: { kind: "commit", ref: pushed } },
  })
  assert.equal(result.status, "updated")
})

test("a recorded clone that does not exist on disk resolves nothing", async () => {
  const root = await codeTask([{ name: "acme/widgets", local_path: path.join(root0(), "absent"), mode: "local" }])
  gapped(await done(root, { kind: "commit", ref: "a1b2c3d4" }), /isn't in any of this task's clones/)
})
function root0() { return path.join("/", "definitely-not-here") }

test("dropping the card's repos goes ahead and stays on the card, and a reason that is missing is a gap until it is given", async () => {
  const root = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  const update = (frontmatter, extra = {}) => task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", frontmatter, ...extra } })
  const proof = { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "https://example.invalid/x" }
  const dropped = await update({ status: "done", repos: [] }, { evidence: proof })
  gapped(dropped, /^the card's code repos were removed with no reason given\. Call task_update with `repos_removed_reason`\.$/u)
  assert.match(dropped.repos_note, /"repos_removed_reason":"<reason>"/u)
  const { data } = await readFront(path.join(root, "t", "ship-it", "task.md"))
  assert.deepEqual([data.status, data.repos, data.repos_removed.map((entry) => [entry.name, entry.reason])], ["done", [], [["acme/widgets", "no reason given"]]])
  assert.deepEqual(data.evidence_gaps, ["the card's code repos were removed with no reason given"])
  gapped(await update({ status: "done" }, { evidence: proof }), /removed with no reason given/u)
  await update({}, { repos_removed_reason: "docs only" })
  const filled = (await readFront(path.join(root, "t", "ship-it", "task.md"))).data
  assert.deepEqual([filled.repos_removed.map((entry) => entry.reason), filled.evidence_gaps], [["docs only"], undefined])
  // Another gap stays when the reason is filled in.
  const other = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  const second = { deskRoot: other, input: { track: "t", slug: "ship-it" } }
  gapped(await task_update({ ...second, input: { ...second.input, status: "done", frontmatter: { repos: [] } } }), /no reason given.*no evidence was given/su)
  await task_update({ ...second, input: { ...second.input, repos_removed_reason: "docs only" } })
  assert.deepEqual((await readFront(path.join(other, "t", "ship-it", "task.md"))).data.evidence_gaps, ["no evidence was given"])
  // Replacing the repos, adding to them and leaving them alone record nothing.
  const kept = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  const change = (frontmatter) => task_update({ deskRoot: kept, input: { track: "t", slug: "ship-it", frontmatter } })
  await change({ repos: [{ name: "acme/other", local_path: "", mode: "remote" }] })
  await change({ title: "renamed" })
  assert.equal((await readFront(path.join(kept, "t", "ship-it", "task.md"))).data.repos_removed, undefined)
})

test("a card whose repos are plain names counts as having repos", async () => {
  const root = await codeTask(["widgets"])
  await fs.writeFile(path.join(root, "t", "proof.md"), "proof\n")
  gapped(await done(root, { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/proof.md" }), /names code repos \(widgets \(no local clone recorded\)\) and this evidence shows no code/)
  clean(await done(root, { kind: "pr", ref: "https://github.com/acme/widgets/pull/4" }))
})

test("a GitHub PR URL must have exactly owner/repo/pull/N, so a repo name smuggled into a path or another host does not match", async () => {
  const { clone } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  const bad = [
    "https://github.com/evil/x/issues/https://github.com/acme/widgets/pull/5",
    "https://github.com/evil/x/pull/1/https://github.com/acme/widgets/pull/5",
    "https://evil.example/a/widgets/pull/1",
    "https://evil.example/acme/widgets/pull/1",
    "https://github.com/acme/widgets/issues/5",
    "https://github.com/acme/widgets/pull/x",
    "https://github.com/acme/pull/5",
  ]
  for (const ref of bad) gapped(await done(root, { kind: "pr", ref }), /isn't in one of this task's repos|can't check this reference/, ref)
  for (const ref of ["https://github.com/acme/widgets/pull/5", "https://www.github.com/Acme/Widgets/pull/5/files", "https://github.com/acme/widgets/pull/5#issuecomment-1", "https://github.com/acme/widgets/pull/5?diff=split"]) {
    const fresh = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
    clean(await done(fresh, { kind: "pr", ref }), ref)
  }
})

test("a non-GitHub PR URL needs an Azure DevOps shape or a host a recorded clone has a remote on", async () => {
  const { clone } = await makeClone("acme/widgets")
  git(clone, "remote", "set-url", "origin", "https://ghe.corp.example/acme/widgets.git")
  const root = await codeTask([{ name: "widgets", local_path: clone, mode: "local" }])
  clean(await done(root, { kind: "pr", ref: "https://ghe.corp.example/acme/widgets/pull/3" }))
  const other = await codeTask([{ name: "widgets", local_path: clone, mode: "local" }])
  gapped(await done(other, { kind: "pr", ref: "https://evil.example/acme/widgets/pull/3" }), /isn't in one of this task's repos/)
  const ado = await codeTask([{ name: "widgets", local_path: "", mode: "remote" }])
  gapped(await done(ado, { kind: "pr", ref: "https://evil.example/org/proj/_git/widgets/pullrequest/3" }), /isn't in one of this task's repos/)
  gapped(await done(ado, { kind: "pr", ref: "https://dev.azure.com/org/proj/widgets/pullrequest/3" }), /isn't in one of this task's repos/)
  for (const ref of ["https://org.visualstudio.com/proj/_git/widgets/pullrequest/3", "https://dev.azure.com/org/_git/widgets/pullrequest/3?x=1"]) {
    const fresh = await codeTask([{ name: "widgets", local_path: "", mode: "remote" }])
    clean(await done(fresh, { kind: "pr", ref }), ref)
  }
})

test("a commit URL is held to the same exact shapes", async () => {
  const { clone, pushed } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  gapped(await done(root, { kind: "commit", ref: `https://github.com/evil/x/issues/https://github.com/acme/widgets/commit/${pushed}` }), /isn't in one of this task's repos/)
  gapped(await done(root, { kind: "commit", ref: `https://evil.example/a/widgets/commit/${pushed}` }), /isn't in one of this task's repos/)
  const ado = await codeTask([{ name: "widgets", local_path: clone, mode: "local" }])
  clean(await done(ado, { kind: "commit", ref: `https://dev.azure.com/o/p/_git/widgets/commit/${pushed}` }))
})

test("commit gaps say to fetch in the recorded clone first", async () => {
  const { clone, unpushed } = await makeClone("acme/widgets")
  const root = await codeTask([{ name: "acme/widgets", local_path: clone, mode: "local" }])
  gapped(await done(root, { kind: "commit", ref: unpushed }), /isn't pushed.*fetch/s)
  gapped(await done(root, { kind: "commit", ref: "a1b2c3d4" }), /isn't in any of this task's clones.*fetch/s)
})

test("a relative local_path resolves against the desk root, not the process's working directory", async () => {
  const { clone, pushed } = await makeClone("acme/widgets")
  const root = await mkTempDeskRoot()
  await fs.symlink(clone, path.join(root, "clone-link"))
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T", status: "processing", repos: [{ name: "acme/widgets", local_path: "clone-link", mode: "local" }] } })
  clean(await done(root, { kind: "commit", ref: pushed }))
})

test("a call that adds repos while finishing the task is checked against them too", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T", status: "processing" } })
  gapped(await task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", frontmatter: { status: "done", repos: [{ name: "acme/widgets", local_path: "", mode: "remote" }] }, evidence: { kind: "ci_run", ref: "https://ci.example.invalid/1" } } }), /names code repos .* and this evidence shows no code\. Give the pull request or pushed commit/)
})

test("task_archive applies the same rule when it bumps a card with repos to done", async () => {
  const root = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  gapped(await task_archive({ deskRoot: root, input: { track: "t", slug: "ship-it", evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "https://example.invalid/x" } } }), /names code repos .* and this evidence shows no code\. Give the pull request or pushed commit/)
  const good = await codeTask([{ name: "acme/widgets", local_path: "", mode: "remote" }])
  const ok = await task_archive({ deskRoot: good, input: { track: "t", slug: "ship-it", evidence: { kind: "pr", ref: "https://github.com/acme/widgets/pull/2" } } })
  assert.equal(ok.status, "archived")
})

test("a card with no repos is unchanged, but a non_code ref may not be the task card itself", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T", status: "processing" } })
  gapped(await done(root, { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/ship-it/task.md" }), /the evidence is the task card itself/)
  gapped(await done(root, { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/../t/ship-it/task.md" }), /the evidence is the task card itself/)
  await fs.writeFile(path.join(root, "t", "ship-it", "outcome.md"), "the outcome\n")
  clean(await done(root, { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/ship-it/outcome.md" }))
})

test("task_archive also notes the card itself as non_code proof", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T", status: "processing" } })
  gapped(await task_archive({ deskRoot: root, input: { track: "t", slug: "ship-it", evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/ship-it/task.md" } } }), /the evidence is the task card itself/)
})

test("recordedRepos reads only usable entries and treats anything else as no repos", () => {
  assert.deepEqual(recordedRepos("acme/widgets"), [])
  assert.deepEqual(recordedRepos(undefined), [])
  assert.deepEqual(recordedRepos([null, 3, { name: "  " }, { local_path: "x" }, "  "]), [])
  assert.deepEqual(recordedRepos([" foo "]), [{ name: "foo", localPath: "", mode: undefined, url: false }])
  assert.deepEqual(recordedRepos([{ name: " a/b ", local_path: " ~/b ", mode: "local" }, { name: "c" }]), [
    { name: "a/b", localPath: "~/b", mode: "local", url: false },
    { name: "c", localPath: "", mode: undefined, url: false },
  ])
})

test("codeEvidenceGap finds none without repos, and survives odd git results and remotes", () => {
  assert.equal(codeEvidenceGap({ evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "x" }, repos: [], deskRoot: "/d" }), null)
  const repos = [{ name: "acme/widgets", localPath: "/c", mode: "local" }]
  const elsewhere = (config) => codeEvidenceGap({ evidence: { kind: "pr", ref: "https://github.com/other/x/pull/1" }, repos, deskRoot: "/d", spawnGit: (cmd, args) => (args.includes("config") ? config : undefined) }).gap
  // No result at all, a nonzero status and a non-string stdout all read as "git said nothing".
  for (const config of [undefined, { status: 1, stdout: "" }, { status: 0, stdout: null }]) assert.match(elsewhere(config), /isn't in one of this task's repos/)
  // A key with no URL, a non-URL remote and a host-only URL are skipped or read without a path.
  assert.match(elsewhere({ status: 0, stdout: "remote.a.url\nremote.b.url /srv/git/x.git\nremote.c.url https://github.com\nremote.d.url https://dev.azure.com\n" }), /isn't in one of this task's repos/)
})

test("resolveLocalPath expands ~, resolves a relative path against the desk root, and falls back to the working directory", async () => {
  const { resolveLocalPath } = await import("../../../../../plugins/desk/mcp/src/util/paths.js")
  // The answers are host paths: on Windows `/desk` is read against the current drive, so the expectations are built the same way.
  assert.equal(resolveLocalPath("a/b", { homeDir: "/h", deskRoot: "/desk" }), path.resolve("/desk", "a/b"))
  assert.equal(resolveLocalPath("~/a", { homeDir: "/h", deskRoot: "/desk" }), path.resolve("/h", "a"))
  assert.equal(resolveLocalPath("/abs", { homeDir: "/h", deskRoot: "/desk" }), path.resolve("/abs"))
  assert.equal(resolveLocalPath("a"), path.resolve("a"))
})

test("removing every repo is recorded on the card with its reason, or that none was given", async () => {
  const repos = [{ name: "acme/widgets", local_path: "", mode: "remote" }, { name: "acme/other", local_path: "", mode: "remote" }]
  const update = (root, input) => task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", ...input } })
  const card = async (root) => (await readFront(path.join(root, "t", "ship-it", "task.md"))).data
  for (const reason of [undefined, "   ", 7]) {
    const root = await codeTask(repos)
    assert.equal((await update(root, { frontmatter: { repos: [] }, ...(reason === undefined ? {} : { repos_removed_reason: reason }) })).status, "updated")
    assert.deepEqual((await card(root)).repos_removed.map((entry) => entry.reason), ["no reason given", "no reason given"])
  }
  const root = await codeTask(repos)
  assert.equal((await update(root, { frontmatter: { repos: [] }, repos_removed_reason: " the work was docs only " })).status, "updated")
  const data = await card(root)
  assert.deepEqual(data.repos_removed.map((entry) => [entry.name, entry.reason]), [["acme/widgets", "the work was docs only"], ["acme/other", "the work was docs only"]])
  assert.match(data.repos_removed[0].at, /^\d{4}-\d{2}-\d{2}T/)
  // With no repos left, non_code evidence holds up, except the card itself.
  gapped(await update(root, { frontmatter: { status: "done" }, evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/ship-it/task.md" } }), /the evidence is the task card itself/)
  await fs.writeFile(path.join(root, "t", "outcome.md"), "outcome\n")
  clean(await update(root, { frontmatter: { status: "done" }, evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "t/outcome.md" } }))
  assert.equal((await card(root)).evidence_gaps, undefined, "evidence that holds up clears the gaps")
})

test("a reason for removing repos also covers an earlier removal that had none", async () => {
  const root = await mkTempDeskRoot()
  const repos = [{ name: "a/one", mode: "remote", local_path: "" }]
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T", repos } })
  const update = (change) => task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", ...change } })
  await update({ frontmatter: { repos: [] } })
  await update({ frontmatter: { repos } })
  const done = await update({ status: "done", frontmatter: { repos: [] }, repos_removed_reason: "docs only", evidence: { kind: "non_code", ref: "https://example.com/doc", screenshot: "https://example.com/doc.png" } })
  assert.equal(done.done_gaps, undefined)
  assert.deepEqual((await readFront(path.join(root, "t", "ship-it", "task.md"))).data.repos_removed.map((entry) => entry.reason), ["docs only", "docs only"])
})

test("an earlier repos_removed list is kept when a later removal appends to it", async () => {
  const root = await codeTask([{ name: "a/one", local_path: "", mode: "remote" }])
  const update = (input) => task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", ...input } })
  await update({ frontmatter: { repos: [] }, repos_removed_reason: "first" })
  await update({ frontmatter: { repos: [{ name: "a/two" }] } })
  await update({ frontmatter: { repos: [] }, repos_removed_reason: "second" })
  const { data } = await readFront(path.join(root, "t", "ship-it", "task.md"))
  assert.deepEqual(data.repos_removed.map((entry) => [entry.name, entry.reason]), [["a/one", "first"], ["a/two", "second"]])
})

test("ssh remotes with a login and a port match the same host in an https PR URL, and legacy visualstudio.com DefaultCollection URLs match", async () => {
  const { clone } = await makeClone("acme/widgets")
  git(clone, "remote", "set-url", "origin", "ssh://git@ghe.corp.example:2222/acme/widgets.git")
  const root = await codeTask([{ name: "widgets", local_path: clone, mode: "local" }])
  clean(await done(root, { kind: "pr", ref: "https://ghe.corp.example:8443/acme/widgets/pull/3" }))
  const ado = await codeTask([{ name: "widgets", local_path: "", mode: "remote" }])
  clean(await done(ado, { kind: "pr", ref: "https://org.visualstudio.com/DefaultCollection/proj/_git/widgets/pullrequest/3" }))
  const bare = await codeTask([{ name: "widgets", local_path: "", mode: "remote" }])
  clean(await done(bare, { kind: "pr", ref: "https://org.visualstudio.com/DefaultCollection/_git/widgets/pullrequest/3" }))
})
