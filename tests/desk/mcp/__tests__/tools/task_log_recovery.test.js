import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { assertPublishedContentBase, gitSeam } from "../../../../../plugins/desk/mcp/src/desk/content-home.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { removeTree } from "../_remove_tree.js"

// The ways one small append to a repository that publishes through checked pull requests used to cost five calls.

const POLICY = {
  schema_version: 1,
  mode: "declared-purpose",
  repository: "sample/context",
  context_purposes: ["coordination"],
  product_purposes: ["product-contract"],
}
const CARD = "---\nschema_version: 1\ntitle: Work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Work\n\n**Next step:** Keep going.\n"
const content_home = { purpose: "coordination", lifecycle: "current" }
const git = (root, args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`)
  return result.stdout.trim()
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-append-recovery-"))
  t.after(async () => {
    gitSeam.spawn = spawnSync
    await removeTree(root)
  })
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["config", "user.email", "test@example.com"])
  await fs.mkdir(path.join(root, "track/work"), { recursive: true })
  await fs.mkdir(path.join(root, ".desk"))
  await fs.writeFile(path.join(root, "track/work/task.md"), CARD)
  await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  await fs.writeFile(path.join(root, "shared.md"), "one\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Published"])
  git(root, ["remote", "add", "origin", "https://github.com/sample/context.git"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["config", "branch.main.remote", "origin"])
  git(root, ["config", "branch.main.merge", "refs/heads/main"])
  return root
}

// The upstream moves ahead by `files` (path to content), as the remote does when other writers' pull requests merge; HEAD stays where it was.
function upstreamMoves(root, files) {
  const base = git(root, ["rev-parse", "HEAD"])
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(root, name), text)
    git(root, ["add", "--", name])
  }
  git(root, ["commit", "-qm", "Merged elsewhere"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["reset", "-q", "--hard", base])
  return git(root, ["rev-parse", "refs/remotes/origin/main"])
}
const call = (root, input, extra = {}) => task_update({ deskRoot: root, input: { track: "track", slug: "work", content_home, ...input }, schedulePush() {}, ...extra })

test("1: a checkout that is only behind its upstream is fast-forwarded and the write goes ahead", async (t) => {
  const root = await fixture(t)
  const tip = upstreamMoves(root, { "incoming.md": "from elsewhere\n" })
  const answer = await call(root, { log: "Ruling: go." })
  assert.equal(answer.status, "logged")
  assert.equal(git(root, ["rev-parse", "HEAD"]), tip)
  assert.equal(await fs.readFile(path.join(root, "incoming.md"), "utf8"), "from elsewhere\n")
  commitWaitingLogs(root)
  assert.equal(git(root, ["rev-parse", "HEAD^"]), tip)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("1: a file another session changed holds the fast-forward, and the write still goes ahead without touching it", async (t) => {
  const root = await fixture(t)
  const tip = upstreamMoves(root, { "shared.md": "two\n" })
  const base = git(root, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(root, "shared.md"), "their edit\n")
  assert.equal((await call(root, { log: "Ruling: go." })).status, "logged")
  assert.equal(git(root, ["rev-parse", "HEAD"]), base)
  assert.notEqual(base, tip)
  assert.equal(await fs.readFile(path.join(root, "shared.md"), "utf8"), "their edit\n")
  assert.deepEqual(catchUpBehind({ root }).state, "behind")
})

test("1: a checkout that holds a commit the upstream does not is left alone by the fast-forward", async (t) => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, "held.md"), "held\n")
  git(root, ["add", "held.md"])
  git(root, ["commit", "-qm", "held"])
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal(catchUpBehind({ root }).state, "diverged")
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

test("2: an upstream the branch names but `@{upstream}` cannot map is still resolved, so the published policy is found", async (t) => {
  const root = await fixture(t)
  git(root, ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"])
  const answer = await call(root, { log: "Ruling: go." })
  assert.equal(answer.status, "logged")
  assert.equal(answer.content_admission.policy_commit, git(root, ["rev-parse", "refs/remotes/origin/main"]))
})

test("2: a Git call cut off by the clock is asked again with more room before the upstream counts as unresolved", async (t) => {
  const root = await fixture(t)
  const seen = []
  let cut = false
  gitSeam.spawn = (command, args, options) => {
    if (args.includes("@{upstream}^{commit}")) {
      seen.push(options.timeout)
      if (!cut) {
        cut = true
        return { status: null, signal: "SIGTERM", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }
      }
    }
    return spawnSync(command, args, options)
  }
  const answer = await call(root, { log: "Ruling: go." })
  assert.equal(answer.status, "logged")
  assert.ok(seen.length >= 2 && seen[1] > seen[0], `the second ask had more room: ${seen}`)
})

test("3: a commit the clock cut off is read back and run once more, not handed back as a failure with route-around steps", async (t) => {
  const root = await fixture(t)
  const timeouts = []
  let cut = false
  const spawnGit = (command, args, options) => {
    if (args[2] === "update-ref") {
      timeouts.push(options.timeout)
      if (!cut) {
        cut = true
        return { status: null, signal: "SIGTERM", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }
      }
    }
    return spawnSync(command, args, options)
  }
  const answer = await call(root, { log: "Ruling: go." }, { spawnGit })
  assert.equal(answer.status, "logged")
  assert.equal(commitWaitingLogs(root, spawnGit), "committed")
  assert.equal(timeouts.length, 2)
  assert.match(git(root, ["log", "-1", "--format=%s"]), /task_update: log track\/work/u)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("5: a call that logs a small entry starts a bounded number of Git processes and waits on no commit or push", async (t) => {
  const root = await fixture(t)
  let processes = 0
  const spawnGit = (command, args, options) => {
    processes += 1
    return spawnSync(command, args, options)
  }
  gitSeam.spawn = (command, args, options) => {
    processes += 1
    return spawnSync(command, args, options)
  }
  const started = Date.now()
  await call(root, { log: "Ruling: go." }, { spawnGit })
  assert.ok(Date.now() - started < 30_000)
  assert.ok(processes <= 8, `${processes} Git processes`)
  assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "1", "nothing was committed inside the call")
})

test("3: a commit that landed and was reported cut off is not made twice, and the worker counts it committed", async (t) => {
  const root = await fixture(t)
  const spawnGit = (command, args, options) => {
    if (args[2] === "update-ref") {
      spawnSync(command, args, options)
      return { status: null, signal: "SIGTERM", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }
    }
    return spawnSync(command, args, options)
  }
  await call(root, { log: "Ruling: go." }, { spawnGit })
  assert.equal(commitWaitingLogs(root, spawnGit), "committed")
  assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "2")
  assert.equal(commitWaitingLogs(root, spawnGit), "empty")
})

test("2: a branch no setting can map to an upstream ref leaves the published policy unresolved, and the write is refused", async (t) => {
  const root = await fixture(t)
  git(root, ["update-ref", "-d", "refs/remotes/origin/main"])
  await assert.rejects(call(root, { log: "Ruling: go." }), /upstream cannot be resolved/u)
  assert.equal(catchUpBehind({ root }).state, "no_upstream")
})

test("2: the same fallback finds the tracking ref when the delivery catches a checkout up", async (t) => {
  const root = await fixture(t)
  git(root, ["config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other"])
  assert.equal(catchUpBehind({ root }).state, "current")
  const tip = upstreamMoves(root, { "incoming.md": "from elsewhere\n" })
  assert.equal(catchUpBehind({ root }).state, "caught_up")
  assert.equal(git(root, ["rev-parse", "HEAD"]), tip)
})

test("a policy found missing upstream is remembered, and one that then appears locally is refused as unpublished", async (t) => {
  const root = await fixture(t)
  git(root, ["rm", "-q", ".desk/content-home.json"])
  git(root, ["commit", "-qm", "Drop the policy"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const plain = await task_update({ deskRoot: root, input: { track: "track", slug: "work", note: "No policy yet." }, schedulePush() {} })
  assert.equal(plain.status, "updated")
  await fs.mkdir(path.join(root, ".desk"), { recursive: true })
  await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  await assert.rejects(call(root, { note: "Now it exists." }), /content_home_policy_unpublished/u)
})

test("a policy file that exists only in the checkout, with the upstream resolvable and holding none, is refused as unpublished on first sight", async (t) => {
  const root = await fixture(t)
  git(root, ["rm", "-q", ".desk/content-home.json"])
  git(root, ["commit", "-qm", "Drop the policy"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  await fs.mkdir(path.join(root, ".desk"), { recursive: true })
  await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  await assert.rejects(call(root, { note: "Now it exists." }), /content_home_policy_unpublished/u)
})

const policySha = (root) => createHash("sha256").update(git(root, ["show", "HEAD:.desk/content-home.json"])).digest("hex")

async function aheadOfBase(t) {
  const root = await fixture(t)
  const base = git(root, ["rev-parse", "HEAD"])
  await fs.writeFile(path.join(root, "held.md"), "Held.\n")
  git(root, ["add", "held.md"])
  git(root, ["commit", "-qm", "Held by hand"])
  return { root, base }
}

test("a commit made by hand is held when the receipt predates policy digests, when HEAD lost the policy, and when the base is unreadable", async (t) => {
  const { root, base } = await aheadOfBase(t)
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: base }, "task_update"), /content_home_unpublished_base/u)
  const sha = policySha(root)
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: "0".repeat(40), policy_sha256: sha }, "task_update"), /content_home_unpublished_base/u)
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: base, policy_sha256: "f".repeat(64) }, "task_update"), /content_home_unpublished_base/u)
  git(root, ["rm", "-q", ".desk/content-home.json"])
  git(root, ["commit", "-qm", "Lose the policy"])
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: base, policy_sha256: sha }, "task_update"), /content_home_unpublished_base/u)
})

test("commits whose bytes a squash merge already put on the base are moved onto the base", async (t) => {
  const { root, base } = await aheadOfBase(t)
  await fs.writeFile(path.join(root, "held.md"), "Held.\nMore.\n")
  git(root, ["commit", "-qam", "Held again"])
  const held = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "--detach", base])
  await fs.writeFile(path.join(root, "held.md"), "Held.\nMore.\n")
  git(root, ["add", "held.md"])
  git(root, ["commit", "-qm", "Squashed"])
  const squashed = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "-B", "main", held])
  await fs.writeFile(path.join(root, "local.md"), "Mine.\n")
  assertPublishedContentBase(root, { policy_commit: squashed, policy_sha256: policySha(root) }, "task_update")
  assert.equal(git(root, ["rev-parse", "HEAD"]), squashed)
  assert.equal(await fs.readFile(path.join(root, "local.md"), "utf8"), "Mine.\n")
})

test("commits that change nothing net are moved onto a base that has moved on", async (t) => {
  const { root, base } = await aheadOfBase(t)
  git(root, ["revert", "--no-edit", "HEAD"])
  const held = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "--detach", base])
  await fs.writeFile(path.join(root, "newer.md"), "Newer.\n")
  git(root, ["add", "newer.md"])
  git(root, ["commit", "-qm", "Newer"])
  const newer = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "-B", "main", held])
  assertPublishedContentBase(root, { policy_commit: newer, policy_sha256: policySha(root) }, "task_update")
  assert.equal(git(root, ["rev-parse", "HEAD"]), newer)
})

test("#4284: an ignored file the base would replace stays, and the checkout is not moved onto that base", async (t) => {
  const { root, base } = await aheadOfBase(t)
  git(root, ["revert", "--no-edit", "HEAD"])
  const held = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "--detach", base])
  await fs.writeFile(path.join(root, "newer.md"), "Newer.\n")
  git(root, ["add", "newer.md"])
  git(root, ["commit", "-qm", "Newer"])
  const newer = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "-B", "main", held])
  await fs.writeFile(path.join(root, ".git/info/exclude"), "/newer.md\n")
  await fs.writeFile(path.join(root, "newer.md"), "Personal.\n")
  assertPublishedContentBase(root, { policy_commit: newer, policy_sha256: policySha(root) }, "task_update")
  assert.equal(git(root, ["rev-parse", "HEAD"]), held)
  assert.equal(await fs.readFile(path.join(root, "newer.md"), "utf8"), "Personal.\n")
})

// Another writer's squash puts HEAD's bytes, and newer ones, on the upstream, which then moves past the base the session was admitted at.
function publishElsewhere(root, files) {
  const held = git(root, ["rev-parse", "HEAD"])
  git(root, ["checkout", "-q", "--detach", "HEAD~1"])
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(root, name), text)
    git(root, ["add", "--", name])
  }
  git(root, ["commit", "-qm", "Squashed elsewhere"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["checkout", "-q", "-B", "main", held])
  return git(root, ["rev-parse", "refs/remotes/origin/main"])
}

test("commits whose bytes the current upstream holds are accepted though the admission base is older, and a differing byte or policy still refuses", async (t) => {
  const { root, base } = await aheadOfBase(t)
  const held = git(root, ["rev-parse", "HEAD"])
  const tip = publishElsewhere(root, { "held.md": "Held.\n", "newer.md": "Newer.\n" })
  assertPublishedContentBase(root, { policy_commit: base, policy_sha256: policySha(root) }, "task_update")
  assert.equal(git(root, ["rev-parse", "HEAD"]), tip)

  git(root, ["checkout", "-q", "-B", "main", held])
  publishElsewhere(root, { "held.md": "Held, then edited.\n" })
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: base, policy_sha256: policySha(root) }, "task_update"), /content_home_unpublished_base/u)

  git(root, ["checkout", "-q", "-B", "main", held])
  publishElsewhere(root, { "held.md": "Held.\n", ".desk/content-home.json": JSON.stringify({ ...POLICY, repository: "sample/other" }) })
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: base, policy_sha256: policySha(root) }, "task_update"), /content_home_unpublished_base/u)
})

test("a commit by hand of versions already published is accepted where it stands, and one that changes nothing is not", async (t) => {
  const { root, base } = await aheadOfBase(t)
  const held = git(root, ["rev-parse", "HEAD"])
  const admission = { policy_commit: base, policy_sha256: policySha(root) }
  const tip = publishElsewhere(root, { "held.md": "Held.\n" })
  writeFileSync(path.join(root, "staged.md"), "About to be saved.\n")
  git(root, ["add", "staged.md"])
  assertPublishedContentBase(root, admission, "desk_save")
  assert.equal(git(root, ["rev-parse", "HEAD"]), held)
  assert.equal(git(root, ["diff", "--cached", "--name-only"]), "staged.md")
  git(root, ["reset", "-q"])
  assertPublishedContentBase(root, admission, "desk_save")
  assert.equal(git(root, ["rev-parse", "HEAD"]), tip)

  writeFileSync(path.join(root, "held.md"), "Held, then more.\n")
  git(root, ["commit", "-qam", "Newer"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["checkout", "-q", "-B", "main", held])
  assertPublishedContentBase(root, admission, "desk_save")
  assert.equal(git(root, ["rev-parse", "HEAD"]), held)
  git(root, ["commit", "-q", "--allow-empty", "-m", "Nothing"])
  assert.throws(() => assertPublishedContentBase(root, admission, "desk_save"), /content_home_unpublished_base/u)
})

test("a base that cannot be read at all is named, and no admission means no check", async (t) => {
  const root = await fixture(t)
  assert.equal(assertPublishedContentBase(root, null, "task_update"), undefined)
  const bare = await fs.mkdtemp(path.join(os.tmpdir(), "desk-no-repo-"))
  t.after(() => removeTree(bare))
  assert.throws(() => assertPublishedContentBase(bare, { policy_commit: "0".repeat(40) }, "task_update"), /content_home_unpublished_base/u)
})

test("2: catching a checkout up smudges Git LFS files instead of leaving their pointers", async (t) => {
  const root = await fixture(t)
  const smudge = path.join(root, ".git", "smudge.cjs")
  writeFileSync(smudge, 'const chunks = []\nprocess.stdin.on("data", (c) => chunks.push(c))\nprocess.stdin.on("end", () => process.stdout.write(process.env.GIT_LFS_SKIP_SMUDGE === "1" ? Buffer.concat(chunks) : "real content\\n"))\n')
  git(root, ["config", "filter.fake.smudge", `node "${smudge.replaceAll("\\", "/")}"`])
  writeFileSync(path.join(root, ".gitattributes"), "*.bin filter=fake\n")
  git(root, ["add", ".gitattributes"])
  git(root, ["commit", "-qm", "Track bin files"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const tip = upstreamMoves(root, { "demo.bin": "pointer\n" })
  assert.equal(catchUpBehind({ root }).state, "caught_up")
  assert.equal(git(root, ["rev-parse", "HEAD"]), tip)
  assert.equal(await fs.readFile(path.join(root, "demo.bin"), "utf8"), "real content\n")
})
