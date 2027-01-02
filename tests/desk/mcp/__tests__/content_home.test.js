import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, realpathSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkTempRoot } from "./_temp_roots.js"
import { task_update } from "../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_save } from "../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { admitContent, assertCleanContentTarget, assertPublishedContentBase, gitSeam } from "../../../../plugins/desk/mcp/src/desk/content-home.js"
import { catchUpBehind, readUndeliveredCommits } from "../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { checkoutDelivery, readSyncStatus, updateSyncStatus } from "../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { lastStartRootKey, resolveDeskStateDir } from "../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { readPendingIsolations, recordedPublication } from "../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { recordToolCommit } from "../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { removeTree } from "./_remove_tree.js"
import { realSpawn, withSpawn } from "./tools/_other_commits.js"
import { interruptCard } from "./tools/_interrupt_card.js"

const POLICY = {
  schema_version: 1,
  mode: "declared-purpose",
  repository: "sample/context",
  context_purposes: ["coordination", "project-plan", "metadata", "source-context", "historical-evidence", "migration-pointer"],
  product_purposes: ["product-contract", "product-tool", "product-run-artifact"],
}
const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing work\n\n**Next step:** Keep the existing owner.\n\n## Historical source\n\nA frozen private execution brief and its original instructions stay here.\n"
const cardPath = "track/existing/task.md"
const digest = (value) => createHash("sha256").update(value).digest("hex")
const git = (root, args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`)
  return result.stdout.trim()
}
async function fixture(t, policy = POLICY) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-content-home-"))
  t.after(() => removeTree(root))
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["config", "user.email", "test@example.com"])
  await fs.mkdir(path.join(root, "track/existing"), { recursive: true })
  await fs.writeFile(path.join(root, cardPath), CARD)
  if (policy !== null) {
    await fs.mkdir(path.join(root, ".desk"))
    await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(policy))
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Published context"])
  git(root, ["remote", "add", "origin", "https://github.com/sample/context.git"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["config", "branch.main.remote", "origin"])
  git(root, ["config", "branch.main.merge", "refs/heads/main"])
  return root
}
const update = (root, input) => task_update({
  deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {},
})
const save = (root, input) => desk_save({ deskRoot: root, input: { message: "Save context", ...input }, schedulePush() {} })
const context = (purpose = "coordination", lifecycle = "current") => ({ purpose, lifecycle })
const product = (purpose = "product-contract") => ({ purpose, lifecycle: "current", product_repository: "sample/product" })
const snapshot = async (root) => ({
  head: git(root, ["rev-parse", "HEAD"]),
  index: git(root, ["ls-files", "--stage"]),
  status: git(root, ["status", "--porcelain"]),
  card: await fs.readFile(path.join(root, cardPath), "utf8"),
})

for (const hook of ["pre-commit", "reference-transaction"]) test(`a published desk finishes the interrupted commit before replacing its next step (${hook})`, { skip: process.platform === "win32" }, async t => {
  const root = await fixture(t)
  const content_home = context()
  await interruptCard(t, root, process.env, { track: "track", slug: "existing", next_step: "Keep this step.", content_home }, null, false, hook)
  assert.match(git(root, ["show", `:${cardPath}`]), /Keep this step/u)
  const before = await snapshot(root)
  await assert.rejects(update(root, { next_step: "Out of date", expected_hash: digest(CARD), content_home }), { code: "revision_conflict" })
  assert.deepEqual(await snapshot(root), before)
  await fs.writeFile(path.join(root, "other"), "A teammate's staged work")
  git(root, ["add", "other"])
  const result = await update(root, { next_step: "Now do this.", content_home })
  assert.equal(result.status, "updated")
  assert.equal(result.recovered_save.commit, git(root, ["rev-parse", "HEAD^"]))
  assert.match(git(root, ["show", `HEAD^:${cardPath}`]), /Keep this step/u)
  assert.match(git(root, ["show", `HEAD:${cardPath}`]), /Now do this/u)
  assert.equal(git(root, ["diff", "--cached", "--name-only"]), "other")
  assert.equal(git(root, ["rev-list", "--count", "origin/main..HEAD"]), "2")
})

for (const [mixed, byHand] of [[true, true], [true, false], [false, true]]) test(`a locked save's path-only retry keeps the declaration for each subject (mixed: ${mixed}, path: ${byHand})`, async t => {
  const root = await fixture(t)
  const lock = path.join(root, ".git", "index.lock")
  await fs.writeFile(lock, `Desk process ${process.pid} is repairing this checkout to ${git(root, ["rev-parse", "HEAD"])}. Its prepared index is index.desk-${process.pid}.\n`)
  await fs.writeFile(path.join(root, "by-hand.md"), "notes\n")
  const refused = await save(root, {
    ...(byHand ? { paths: ["by-hand.md"] } : {}), files: [{ path: "new.md", content: "context\n" }],
    content_home: mixed ? { purpose: "mixed", sections: [...(byHand ? [{ subject: "paths/0", ...context() }] : []), { subject: "files/0/content", ...context("metadata") }] } : context(),
  })
  const retry = refused.commit.route_around.steps.find(step => step.tool === "desk_save")
  await fs.unlink(lock)
  const saved = await save(root, retry.arguments)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.equal(git(root, ["show", "HEAD:new.md"]), "context")
  assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", "by-hand.md"]), byHand ? "by-hand.md" : "")
})

test("a retry retains both declarations for two spellings of one path", async t => {
  const root = await fixture(t)
  const lock = path.join(root, ".git", "index.lock")
  await fs.writeFile(lock, "")
  await fs.writeFile(path.join(root, "note.md"), "notes\n")
  const absolute = path.resolve(root, "note.md").split(path.sep).join("/")
  const refused = await save(root, { paths: [absolute, "./note.md"],
    content_home: { purpose: "mixed", sections: [{ subject: "paths/0", ...context() }, { subject: "paths/1", ...context("metadata") }] } })
  const retry = refused.commit.route_around.steps.find(step => step.tool === "desk_save").arguments
  await fs.unlink(lock)
  assert.deepEqual(retry.content_home.sections.map(section => section.subject), ["paths/0", "paths/1"])
  assert.equal((await save(root, retry)).status, "committed")
})

test("a retry keeps purposes with their files when Git reorders changes and omits an unchanged path", async t => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, "a.md"), "a\n")
  await fs.writeFile(path.join(root, "b.md"), "b\n")
  const spawn = (cmd, args, opts) => {
    const result = realSpawn(cmd, args, opts)
    if (args.includes("--name-status") && args.includes("--cached")) git(root, ["restore", "--staged", "a.md"])
    return result
  }
  const refused = await withSpawn(spawn, () => save(root, {
    paths: ["b.md", cardPath, "a.md"],
    content_home: { purpose: "mixed", sections: ["metadata", "project-plan", "coordination"].map((purpose, i) => ({ subject: `paths/${i}`, ...context(purpose) })) },
  }))
  const retry = refused.commit.route_around.steps.find(step => step.tool === "desk_save").arguments
  const purposes = retry.content_home.sections.map(({ subject, purpose }) => [retry.paths[subject.split("/")[1]], purpose])
  assert.deepEqual(purposes, [["b.md", "metadata"], ["a.md", "coordination"]])
  assert.equal((await save(root, retry)).status, "committed")
})

for (const late of [false, true]) test(`a policy-bound Crew retry never bypasses a dirty shared target (late lock: ${late})`, async t => {
  const root = await fixture(t)
  await fs.mkdir(path.join(root, "_shared"))
  const lock = path.join(root, ".git/index.lock")
  const text = `Desk process ${process.pid} is repairing this checkout to ${git(root, ["rev-parse", "HEAD"])}. Its prepared index is index.desk-${process.pid}.\n`
  const input = { files: [{ path: "_shared/new.md", content: "ours\n" }], message: "save", content_home: context() }
  const call = input => desk_save({ deskRoot: root, person: "pat", input, schedulePush() {} })
  if (!late) await fs.writeFile(lock, text)
  const spawn = (cmd, args, opts) => {
    const result = realSpawn(cmd, args, opts)
    if (late && args.includes("commit-tree")) writeFileSync(lock, text)
    return result
  }
  const answer = await withSpawn(spawn, () => call(input))
  await fs.unlink(lock)
  const retry = answer.commit.route_around.steps.find(step => step.tool === "desk_save")
  if (late) {
    assert.equal(retry, undefined)
    assert.match(answer.commit.reason, /clean target/u)
    assert.equal(await fs.readFile(path.join(root, "_shared/new.md"), "utf8"), "ours\n")
  } else {
    await assert.rejects(fs.access(path.join(root, "_shared/new.md")), { code: "ENOENT" })
    assert.equal((await call(retry.arguments)).status, "committed")
    assert.equal(git(root, ["show", "HEAD:_shared/new.md"]), "ours")
  }
})

test("task_update requires a purpose before changing an opted-in published card", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  await assert.rejects(update(root, { note: "Owner and status only." }), /content_home_required/u)
  assert.deepEqual(await snapshot(root), before)
})

for (const purpose of POLICY.product_purposes) {
  test(`task_update refuses declared current ${purpose} before writing or committing`, async (t) => {
    const root = await fixture(t)
    const before = await snapshot(root)
    await assert.rejects(update(root, {
      body_append: "Implementation ordering, runner entrypoints, or release acceptance.",
      content_home: product(purpose),
    }), /content_home_wrong_repository/u)
    assert.deepEqual(await snapshot(root), before)
  })
}

test("task_update accepts coordination and preserves existing historical text and next step", async (t) => {
  const root = await fixture(t)
  const result = await update(root, { note: "Existing owner continues; product details remain linked upstream.", content_home: context() })
  assert.equal(result.status, "updated")
  const after = await fs.readFile(path.join(root, cardPath), "utf8")
  assert.ok(after.includes("**Next step:** Keep the existing owner."))
  assert.ok(after.includes("A frozen private execution brief and its original instructions stay here."))
  assert.ok(after.includes("Existing owner continues; product details remain linked upstream."))
  assert.equal(result.content_admission.policy_commit, git(root, ["rev-parse", "origin/main"]))
  assert.equal(result.content_admission.subjects.note.sha256, digest("Existing owner continues; product details remain linked upstream."))
})

test("desk_save refuses an entire mixed file batch before writing its accepted first file", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  await assert.rejects(save(root, {
    files: [{ path: "context.md", content: "CIT status." }, { path: "planning.md", content: "Current product implementation contract." }],
    content_home: {
      purpose: "mixed",
      sections: [
        { subject: "files/0/content", ...context() },
        { subject: "files/1/content", ...product() },
      ],
    },
  }), /content_home_wrong_repository/u)
  await assert.rejects(fs.access(path.join(root, "context.md")))
  await assert.rejects(fs.access(path.join(root, "planning.md")))
  assert.deepEqual(await snapshot(root), before)
})

for (const [name, purpose, lifecycle] of [
  ["planning.md", "project-plan", "current"],
  ["source-contract.json", "historical-evidence", "historical"],
  ["private-receipt.log", "source-context", "historical"],
  ["lookbook.md", "source-context", "current"],
]) {
  test(`desk_save preserves ${name} by declared purpose, not extension or embedded recipes`, async (t) => {
    const root = await fixture(t)
    const content = "# Preserved source\n\nputDraft/tx ordering; npm run harness; original relative ./mockup.png.\n"
    const held = "Unique uncommitted evidence must remain byte-identical.\n"
    await fs.writeFile(path.join(root, "held-original.log"), held)
    const result = await save(root, {
      files: [{ path: name, content }],
      content_home: { ...context(purpose, lifecycle), source_reference: "Original private brief; not cleared for public copying." },
    })
    assert.equal(result.status, "committed")
    assert.equal(await fs.readFile(path.join(root, name), "utf8"), content)
    assert.equal(await fs.readFile(path.join(root, "held-original.log"), "utf8"), held)
    assert.equal(git(root, ["show", "--format=", "--name-only", "HEAD"]), name)
  })
}

test("mixed sections must cover the exact new text without a gap or overlap", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  for (const sections of [
    [{ subject: "note", start: 0, end: 3, ...context() }],
    [{ subject: "note", start: 0, end: 4, ...context() }, { subject: "note", start: 3, end: 5, ...context() }],
  ]) {
    await assert.rejects(update(root, { note: "abcde", content_home: { purpose: "mixed", sections } }), /content_home_unresolved/u)
    assert.deepEqual(await snapshot(root), before)
  }
})

test("mixed metadata and historical source sections are accepted without creating product authority", async (t) => {
  const root = await fixture(t)
  const result = await update(root, {
    body_append: "Status.Original private plan.",
    content_home: {
      purpose: "mixed",
      sections: [
        { subject: "body_append", start: 0, end: 7, ...context("metadata") },
        { subject: "body_append", start: 7, end: 29, ...context("historical-evidence", "historical"), source_reference: "Frozen original" },
      ],
    },
  })
  assert.equal(result.status, "updated")
})

test("an unresolved purpose is surfaced without rewriting historical bytes", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  await assert.rejects(update(root, { note: "Ambiguous material.", content_home: { purpose: "unknown", lifecycle: "current" } }), /content_home_unresolved/u)
  assert.deepEqual(await snapshot(root), before)
})

test("a candidate cannot weaken the published purpose policy", async (t) => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify({ ...POLICY, context_purposes: ["product-contract"] }))
  const before = await snapshot(root)
  await assert.rejects(update(root, { note: "Product authority.", content_home: product() }), /content_home_wrong_repository/u)
  assert.deepEqual(await snapshot(root), before)
})

test("opted-in task_update refuses to adopt a dirty target card", async (t) => {
  const root = await fixture(t)
  await fs.appendFile(path.join(root, cardPath), "\nHeld draft; do not adopt or publish.\n")
  const before = await snapshot(root)
  await assert.rejects(update(root, { note: "Metadata.", content_home: context() }), /content_home_dirty_target/u)
  assert.deepEqual(await snapshot(root), before)
})

test("an unpublished base is refused without replaying its commits or held bytes", async (t) => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, "held.md"), "Unpublished source.\n")
  git(root, ["add", "held.md"])
  git(root, ["commit", "-qm", "Held source"])
  const before = await snapshot(root)
  await assert.rejects(update(root, { note: "Metadata.", content_home: context() }), /content_home_unpublished_base/u)
  assert.deepEqual(await snapshot(root), before)
  assert.equal(await fs.readFile(path.join(root, "held.md"), "utf8"), "Unpublished source.\n")
})

test("malformed published policy fails closed before desk_save writes", async (t) => {
  const root = await fixture(t, { schema_version: 999 })
  const before = await snapshot(root)
  await assert.rejects(save(root, { files: [{ path: "new.md", content: "Context." }], content_home: context() }), /content_home_policy_invalid/u)
  assert.deepEqual(await snapshot(root), before)
  await assert.rejects(fs.access(path.join(root, "new.md")))
})

test("desks without an opted-in policy keep existing mutation behavior", async (t) => {
  const root = await fixture(t, null)
  assert.equal((await update(root, { note: "Ordinary unchanged Desk behavior." })).status, "updated")
})

test("desk_save paths refuses wrong-home bytes without staging the selected draft", async (t) => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, "implementation.md"), "Current source/test ordering and acceptance contract.\n")
  const before = await snapshot(root)
  await assert.rejects(save(root, { paths: ["implementation.md"], content_home: product() }), /content_home_wrong_repository/u)
  assert.deepEqual(await snapshot(root), before)
})

test("desk_save paths binds preserved binary evidence to its actual input bytes", async (t) => {
  const root = await fixture(t)
  const bytes = Buffer.from([0, 255, 13, 10, 128, 42])
  await fs.writeFile(path.join(root, "original.bin"), bytes)
  const result = await save(root, { paths: ["original.bin"], content_home: context("historical-evidence", "historical") })
  assert.equal(result.status, "committed")
  assert.deepEqual(result.content_admission.subjects["paths/0"], { sha256: digest(bytes), bytes: bytes.length })
  assert.deepEqual(await fs.readFile(path.join(root, "original.bin")), bytes)
})

test("a save another session commits after staging keeps the admitted content receipt", async (t) => {
  const root = await fixture(t)
  const before = git(root, ["rev-parse", "HEAD"])
  const content = "Current coordination notes.\n"
  const result = await desk_save({
    deskRoot: root,
    input: { files: [{ path: "context.md", content }], message: "Save context", content_home: context() },
    spawnGit: (cmd, args, opts) => {
      const answer = spawnSync(cmd, args, opts)
      if (args.includes("add") && args.includes("--sparse")) git(root, ["commit", "-qm", "Peer save"])
      return answer
    },
    schedulePush() {},
  })
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(git(root, ["log", "-1", "--format=%s"]), "Peer save")
  assert.equal(result.content_admission.policy_commit, before)
  assert.deepEqual(result.content_admission.subjects["files/0/content"], { sha256: digest(content), bytes: Buffer.byteLength(content) })
})

test("a failed repository query preserves the content admission and supplied file", async (t) => {
  const root = await fixture(t)
  const before = git(root, ["rev-parse", "HEAD"])
  const content = "Context preserved on disk.\n"
  const result = await desk_save({
    deskRoot: root,
    input: { files: [{ path: "context.md", content }], message: "Save context", content_home: context() },
    spawnGit: (cmd, args, opts) => args.includes("--is-inside-work-tree")
      ? { status: 128, stdout: "", stderr: "fatal: bad config" }
      : spawnSync(cmd, args, opts),
    schedulePush: () => assert.fail("a failed save must not push"),
  })
  assert.equal(result.status, "commit_failed")
  assert.match(result.commit.reason, /bad config/u)
  assert.equal(result.content_admission.policy_commit, before)
  assert.deepEqual(result.content_admission.subjects["files/0/content"], { sha256: digest(content), bytes: Buffer.byteLength(content) })
  assert.equal(await fs.readFile(path.join(root, "context.md"), "utf8"), content)
  assert.equal(git(root, ["rev-parse", "HEAD"]), before)
  assert.equal(git(root, ["diff", "--cached", "--name-only"]), "")
})

test("opted-in task status changes cannot adopt a staged track-card draft", async (t) => {
  const root = await fixture(t)
  const track = "# Track\n\n| Slug | State | Repos | Tracker link | Doing doc |\n|---|---|---|---|---|\n| existing | processing | | | |\n"
  await fs.writeFile(path.join(root, "track/track.md"), track)
  git(root, ["add", "track/track.md"])
  git(root, ["commit", "-qm", "Published track"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const held = `${track}\nHeld product contract; not this update's payload.\n`
  await fs.writeFile(path.join(root, "track/track.md"), held)
  git(root, ["add", "track/track.md"])
  const before = await snapshot(root)
  await assert.rejects(update(root, { status: "paused", pause_reason: { operator_words: "Pause this task." }, content_home: context() }), /content_home_dirty_target/u)
  assert.deepEqual(await snapshot(root), before)
  assert.equal(await fs.readFile(path.join(root, "track/track.md"), "utf8"), held)
})

test("desk_save files cannot overwrite a held target while accepting new context", async (t) => {
  const root = await fixture(t)
  const held = "Unique held original.\n"
  await fs.writeFile(path.join(root, "held-original.md"), held)
  const before = await snapshot(root)
  await assert.rejects(save(root, {
    files: [{ path: "held-original.md", content: "Replacement context.\n" }],
    content_home: context(),
  }), /content_home_dirty_target/u)
  assert.deepEqual(await snapshot(root), before)
  assert.equal(await fs.readFile(path.join(root, "held-original.md"), "utf8"), held)
})

test("misspelled section declarations refuse instead of silently classifying a whole payload", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  await assert.rejects(update(root, {
    note: "Mixed source whose section declaration is misspelled.",
    content_home: { ...context(), section: [{ purpose: "product-contract" }] },
  }), /content_home_unresolved/u)
  assert.deepEqual(await snapshot(root), before)
})

test("published policy receipt hashes the exact published bytes, not reserialized JSON", async (t) => {
  const root = await fixture(t)
  const raw = `${JSON.stringify(POLICY, null, 2)}\n`
  await fs.writeFile(path.join(root, ".desk/content-home.json"), raw)
  git(root, ["add", ".desk/content-home.json"])
  git(root, ["commit", "-qm", "Published readable policy"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const result = await update(root, { note: "Metadata.", content_home: context() })
  assert.equal(result.content_admission.policy_sha256, digest(raw))
})

test("desk_save refuses pathspec expansion before unclassified matching files can be staged", async (t) => {
  const root = await fixture(t)
  await fs.mkdir(path.join(root, "docs"))
  await fs.writeFile(path.join(root, "docs/actual.md"), "Current product implementation contract.\n")
  const before = await snapshot(root)
  await assert.rejects(save(root, {
    paths: ["docs/*.md"],
    content_home: { purpose: "mixed", sections: [{ subject: "paths/0", start: 0, end: 0, ...context() }] },
  }), /content_home_unresolved/u)
  assert.deepEqual(await snapshot(root), before)
})

for (const tool of ["task_update", "desk_save"]) {
  test(`${tool} cannot miss a repository-root policy when bound to a nested desk`, async (t) => {
    const root = await fixture(t)
    const nested = path.join(root, "member")
    await fs.mkdir(path.join(nested, "track/existing"), { recursive: true })
    await fs.writeFile(path.join(nested, cardPath), CARD)
    git(root, ["add", "member"])
    git(root, ["commit", "-qm", "Published nested desk"])
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
    const before = await snapshot(root)
    const nestedBefore = await fs.readFile(path.join(nested, cardPath), "utf8")
    const mutate = tool === "task_update"
      ? () => update(nested, { note: "No declaration." })
      : () => save(nested, { files: [{ path: "context.md", content: "No declaration." }] })
    await assert.rejects(mutate(), /content_home_required/u)
    assert.deepEqual(await snapshot(root), before)
    assert.equal(await fs.readFile(path.join(nested, cardPath), "utf8"), nestedBefore)
    await assert.rejects(fs.access(path.join(nested, "context.md")))
  })
}

test("archived resource metadata keeps its frozen frontmatter and accepts the declaration field", async (t) => {
  const root = await fixture(t)
  const original = `${CARD}\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| branch:sample/product#work | task track/existing | none | retain | original | |\n`
  await fs.writeFile(path.join(root, cardPath), original)
  await fs.mkdir(path.join(root, "track/_archive"), { recursive: true })
  git(root, ["add", cardPath])
  git(root, ["mv", "track/existing", "track/_archive/existing"])
  git(root, ["commit", "-qm", "Published archived source"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const result = await update(root, {
    resource: { identity: "branch:sample/product#work", disposition: "retained-with-trigger", details: "Keep original; owner unchanged." },
    content_home: context("metadata"),
  })
  assert.equal(result.status, "updated")
  assert.equal(result.content_admission.policy_commit, git(root, ["rev-parse", "origin/main"]))
  const after = await fs.readFile(path.join(root, "track/_archive/existing/task.md"), "utf8")
  assert.equal(after.slice(0, after.indexOf("\n# Existing")), original.slice(0, original.indexOf("\n# Existing")))
  assert.ok(after.includes("retained-with-trigger: Keep original; owner unchanged."))
})

test("opted-in tidy preserves frozen card bytes and unrelated staged source", async (t) => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, "held-original.json"), "Unique private evidence; not cleared for public copying.\n")
  git(root, ["add", "held-original.json"])
  const held = git(root, ["ls-files", "--stage", "--", "held-original.json"])
  git(root, ["mv", "track/existing", "track/renamed"])
  const result = await save(root, {
    paths: [cardPath, "track/renamed/task.md"],
    tidy: true,
    content_home: context("historical-evidence", "historical"),
  })
  assert.equal(result.status, "committed")
  assert.equal(result.content_admission.subjects["paths/0"].bytes, 0)
  assert.equal(result.content_admission.subjects["paths/1"].sha256, digest(CARD))
  assert.equal(git(root, ["show", "HEAD:track/renamed/task.md"]), CARD.trim())
  assert.equal(git(root, ["ls-files", "--stage", "--", "held-original.json"]), held)
  assert.equal(git(root, ["status", "--porcelain", "--", "held-original.json"]), "A  held-original.json")
  assert.deepEqual(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").sort(), [cardPath, "track/renamed/task.md"].sort())
})

test("policy discovery preserves legacy non-Git desks but refuses an unpublished local policy", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-content-home-unpublished-"))
  t.after(() => removeTree(root))
  const request = { deskRoot: root, tool: "desk_save", subjects: [] }
  assert.equal(admitContent(request), null)
  assertPublishedContentBase(root, null, "desk_save")
  assertCleanContentTarget(root, "original.md", null, "desk_save")
  await fs.mkdir(path.join(root, ".desk"))
  await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  assert.throws(() => admitContent(request), /content_home_policy_unpublished/u)
  assert.throws(() => assertPublishedContentBase(root, { policy_commit: "missing" }, "desk_save"), /content_home_unpublished_base/u)
  assert.throws(() => assertCleanContentTarget(root, "original.md", {}, "desk_save"), /content_home_dirty_target/u)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, ".desk/content-home.json"), "utf8")), POLICY)
})

test("missing upstream cannot make a tracked or local policy disappear", async (t) => {
  const root = await fixture(t)
  git(root, ["config", "--unset", "branch.main.remote"])
  await fs.unlink(path.join(root, ".desk/content-home.json"))
  const before = await snapshot(root)
  assert.throws(() => admitContent({ deskRoot: root, tool: "task_update", subjects: [] }), /content_home_policy_unpublished/u)
  assert.deepEqual(await snapshot(root), before)
})

test("an unconfigured branch with no origin/HEAD names the missing default branch, not a configured upstream", async (t) => {
  const root = await fixture(t)
  git(root, ["checkout", "-q", "-b", "app-worktree-branch"])
  git(root, ["update-ref", "-d", "refs/remotes/origin/HEAD"])
  const before = await snapshot(root)
  assert.throws(() => admitContent({ deskRoot: root, tool: "task_update", subjects: [] }), (error) => {
    assert.match(error.message, /content_home_policy_unpublished/u)
    assert.match(error.message, /origin\/HEAD/u)
    assert.doesNotMatch(error.message, /restore the configured upstream/u)
    return true
  })
  assert.deepEqual(await snapshot(root), before)
})

test("a branch with no upstream reads the policy from the remote's default branch", async (t) => {
  const root = await fixture(t)
  git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
  git(root, ["checkout", "-q", "-b", "app-worktree-branch"])
  const result = await update(root, { note: "Context.", content_home: context() })
  assert.ok(result.content_admission)
})

test("unpublished opt-in and declarations without published policy refuse before writing", async (t) => {
  const root = await fixture(t, null)
  await assert.rejects(update(root, { note: "Context.", content_home: context() }), /content_home_policy_unpublished/u)
  await fs.mkdir(path.join(root, ".desk"))
  await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  const before = await snapshot(root)
  await assert.rejects(update(root, { note: "Context.", content_home: context() }), /content_home_policy_unpublished/u)
  assert.deepEqual(await snapshot(root), before)
})

test("a policy with unreadable published tree or blob refuses instead of falling back", async (t) => {
  for (const object of ["HEAD^{tree}", "HEAD:.desk/content-home.json"]) {
    const root = await fixture(t)
    const oid = git(root, ["rev-parse", object])
    await fs.unlink(path.join(root, ".git/objects", oid.slice(0, 2), oid.slice(2)))
    assert.throws(() => admitContent({ deskRoot: root, tool: "task_update", declaration: context(), subjects: [] }), /content_home_policy_invalid/u)
    assert.equal(await fs.readFile(path.join(root, cardPath), "utf8"), CARD)
  }
})

test("malformed JSON and every invalid policy field refuse before mutation", async (t) => {
  const root = await fixture(t)
  const invalid = [
    "not-json", "null", JSON.stringify([]),
    ...[
      { schema_version: 2 }, { mode: "other" }, { repository: null }, { repository: "not-a-repository" },
      { context_purposes: null }, { context_purposes: [] }, { context_purposes: [null] },
      { context_purposes: [" "] }, { context_purposes: ["mixed"] }, { context_purposes: ["unknown"] },
      { product_purposes: [] }, { product_purposes: ["coordination"] },
    ].map((patch) => JSON.stringify({ ...POLICY, ...patch })),
  ]
  for (const bytes of invalid) {
    await fs.writeFile(path.join(root, ".desk/content-home.json"), bytes)
    git(root, ["add", ".desk/content-home.json"])
    git(root, ["commit", "-qm", "Published invalid policy fixture"])
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
    const before = await snapshot(root)
    await assert.rejects(update(root, { note: "Context.", content_home: context() }), /content_home_policy_invalid/u)
    assert.deepEqual(await snapshot(root), before)
  }
})

test("invalid declarations, historical product leases, and missing canonical owners refuse without mutation", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  for (const declaration of [
    null, [], "coordination", {},
    { purpose: "coordination", lifecycle: "unknown" },
    { ...context(), sections: [] },
    { purpose: "product-contract", lifecycle: "historical", product_repository: "sample/product" },
    { purpose: "product-contract", lifecycle: "current" },
    { purpose: "product-contract", lifecycle: "current", product_repository: "invalid" },
  ]) {
    await assert.rejects(update(root, { note: "Unresolved source.", content_home: declaration }), /content_home_unresolved/u)
    assert.deepEqual(await snapshot(root), before)
  }
})

test("current product authority is accepted only in its declared owning repository", async (t) => {
  const root = await fixture(t)
  const result = await update(root, { note: "Owned product contract.", content_home: { ...product(), product_repository: "SAMPLE/CONTEXT" } })
  assert.equal(result.status, "updated")
  assert.equal(result.content_admission.subjects.note.sha256, digest("Owned product contract."))
})

test("malformed mixed declarations and incomplete subject coverage preserve the complete card", async (t) => {
  const root = await fixture(t)
  const before = await snapshot(root)
  const section = { subject: "note", ...context() }
  for (const sections of [
    undefined, [], {}, [null], [[]], [{ ...section, subject: "absent" }],
    [{ ...section, misspelled: true }],
    [{ ...section, start: 0, end: 0 }],
    [{ ...section, start: -1, end: 5 }],
    [{ ...section, start: 0.5, end: 5 }],
    [{ ...section, start: 0, end: "5" }],
    [{ ...section, start: 0, end: -1 }],
    [{ ...section, start: 0, end: 6 }],
    [section, section],
  ]) {
    await assert.rejects(update(root, { note: "abcde", content_home: { purpose: "mixed", sections } }), /content_home_unresolved/u)
    assert.deepEqual(await snapshot(root), before)
  }
  await assert.rejects(update(root, {
    note: "abcde", body_append: "Unclassified subject.",
    content_home: { purpose: "mixed", sections: [section] },
  }), /content_home_unresolved/u)
  assert.deepEqual(await snapshot(root), before)
})

test("mixed receipts bind exact UTF-8 and binary bytes, including an empty preserved original", async (t) => {
  const root = await fixture(t)
  const receipt = admitContent({
    deskRoot: root, tool: "desk_save",
    declaration: {
      purpose: "mixed", sections: [
        { subject: "unicode", ...context("source-context", "historical") },
        { subject: "binary", start: 0, end: 2, ...context("historical-evidence", "historical") },
        { subject: "empty", start: 0, end: 0, ...context("historical-evidence", "historical") },
      ],
    },
    subjects: [
      { id: "unicode", content: "\u00e9" },
      { id: "binary", content: Buffer.from([0, 255]) },
      { id: "empty", content: "" },
    ],
  })
  assert.deepEqual(receipt.subjects, {
    unicode: { sha256: digest(Buffer.from([195, 169])), bytes: 2 },
    binary: { sha256: digest(Buffer.from([0, 255])), bytes: 2 },
    empty: { sha256: digest(""), bytes: 0 },
  })
})

test("desk_save classifies a supplied file once when it is also named in paths", async (t) => {
  const root = await fixture(t)
  const result = await save(root, {
    files: [{ path: "context.md", content: "Project context." }], paths: ["context.md"], content_home: context(),
  })
  assert.equal(result.status, "committed")
  assert.deepEqual(Object.keys(result.content_admission.subjects), ["files/0/content"])
  assert.equal(await fs.readFile(path.join(root, "context.md"), "utf8"), "Project context.")
})

test("desk_save refuses directories and paths through outside junctions before staging", async (t) => {
  const root = await fixture(t)
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "desk-content-home-outside-"))
  t.after(() => removeTree(outside))
  await fs.writeFile(path.join(outside, "original.log"), "Unique external evidence.")
  await fs.mkdir(path.join(root, "directory"))
  await fs.symlink(outside, path.join(root, "escape"), "junction")
  const before = await snapshot(root)
  for (const selected of ["directory", "escape/original.log"]) {
    await assert.rejects(save(root, { paths: [selected], content_home: context("historical-evidence", "historical") }), /content_home_unresolved/u)
    assert.deepEqual(await snapshot(root), before)
  }
  assert.equal(await fs.readFile(path.join(outside, "original.log"), "utf8"), "Unique external evidence.")
})

test("desk_save hashes the preserved link itself, not the target's bytes", { skip: process.platform === "win32" && "File symlinks require Windows developer privileges; directory-junction refusal is tested separately" }, async (t) => {
  const root = await fixture(t)
  await fs.writeFile(path.join(root, "original.log"), "Unique original evidence.")
  await fs.symlink("original.log", path.join(root, "original-link"))
  const result = await save(root, { paths: ["original-link"], content_home: context("historical-evidence", "historical") })
  assert.equal(result.status, "committed")
  assert.deepEqual(result.content_admission.subjects["paths/0"], { sha256: digest("original.log"), bytes: 12 })
  assert.equal(await fs.readlink(path.join(root, "original-link")), "original.log")
  assert.equal(git(root, ["show", "HEAD:original-link"]), "original.log")
})

test("desk_save paths receipt carries the real bytes and hash of a non-empty Markdown file", async (t) => {
  const root = await fixture(t)
  const body = "# Plan\n\n" + "Real content line.\n".repeat(300)
  await fs.mkdir(path.join(root, "docs"))
  await fs.writeFile(path.join(root, "docs/plan.md"), body)
  const result = await save(root, { paths: ["docs/plan.md"], content_home: context() })
  assert.equal(result.status, "committed")
  assert.deepEqual(result.content_admission.subjects["paths/0"], { sha256: digest(body), bytes: Buffer.byteLength(body) })
  assert.equal(git(root, ["show", "HEAD:docs/plan.md"]), body.trim())
})

test("task_update with only a log defaults content_home to coordination and current", async (t) => {
  const root = await fixture(t)
  const logged = await update(root, { log: "Recorded progress." })
  assert.ok(logged.log !== undefined || logged.status !== undefined)
  assert.match(await fs.readFile(path.join(root, "track/existing/log.md"), "utf8"), /Recorded progress\./u)
  await assert.rejects(update(root, { note: "Not just a log.", log: "x" }), /content_home_required/u)
})

async function nestedWithHeldCommit(t) {
  const root = await fixture(t)
  const nested = path.join(root, "member")
  await fs.mkdir(path.join(nested, "track/existing"), { recursive: true })
  await fs.writeFile(path.join(nested, cardPath), CARD)
  git(root, ["add", "member"])
  git(root, ["commit", "-qm", "Published nested desk"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  // Simulate a prior commit recorded as delivered on the repo root's sync status (not in tool-commits).
  await fs.writeFile(path.join(root, "other.md"), "already delivered via publish PR\n")
  git(root, ["add", "other.md"])
  git(root, ["commit", "-qm", "Prior delivered commit"])
  return { root, nested, prior: git(root, ["rev-parse", "HEAD"]) }
}

test("a nested desk write sees delivered commits recorded on the repository root sync status (#2332)", async (t) => {
  const { root, nested, prior } = await nestedWithHeldCommit(t)
  // Before the repo root records it as delivered, the nested desk refuses the unrecorded commit.
  await assert.rejects(update(nested, { note: "Refused before delivered record.", content_home: context() }), /content_home_unpublished_base/u)
  updateSyncStatus(root, process.env, { delivered: [prior] })
  const result = await update(nested, { note: "Follow-up while prior commit awaits catch-up.", content_home: context() })
  assert.equal(result.status, "updated")
})

test("a symlinked parent exposes delivery only to the same checkout's nested desk (#3657)", async (t) => {
  const { root, nested, prior } = await nestedWithHeldCommit(t)
  const base = await mkTempRoot("desk-content-alias-")
  const parent = path.join(base, "repos")
  const link = path.join(base, "link")
  await fs.cp(root, path.join(parent, "copy"), { recursive: true })
  await fs.symlink(parent, link, "junction")
  const copy = path.join(link, "copy")
  const member = path.join(copy, "member")
  const write = (desk) => update(desk, { note: "Follow-up through a link.", content_home: context() })
  await assert.rejects(write(member), /content_home_unpublished_base/u)
  updateSyncStatus(copy, process.env, { delivered: [prior] })
  // The same commit in a different checkout is still unpublished, even when reached through this one.
  await assert.rejects(write(nested), /content_home_unpublished_base/u)
  const other = path.join(copy, "other-member")
  await fs.symlink(nested, other, "junction")
  await assert.rejects(write(other), /content_home_unpublished_base/u)
  assert.equal((await write(member)).status, "updated")
  assert.match(git(copy, ["show", `HEAD:member/${cardPath}`]), /Follow-up through a link\./u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), prior)
})

test("a failed Git root lookup cannot supply delivery evidence for a nested write", async (t) => {
  const { root, nested, prior } = await nestedWithHeldCommit(t)
  updateSyncStatus(root, process.env, { delivered: [prior] })
  t.mock.method(gitSeam, "spawn", (command, args, options) => args.includes("--show-toplevel")
    ? { status: 1, stdout: `${root}\n`, stderr: "incomplete read" }
    : spawnSync(command, args, options))
  await assert.rejects(update(nested, { note: "No verified root.", content_home: context() }), /content_home_unpublished_base/u)
})

for (const [source, record] of [
  ["delivery", (dir, sha) => updateSyncStatus(dir, process.env, { delivered: [sha] })],
  ["tool provenance", (dir, sha) => recordToolCommit(dir, process.env, sha)],
]) {
  test(`retargeting a parent link cannot transfer ${source} to another checkout at the same commit`, async (t) => {
    const { root, prior } = await nestedWithHeldCommit(t)
    const base = await mkTempRoot("desk-content-retarget-")
    const link = path.join(base, "current")
    const checkout = path.join(link, "desk")
    for (const name of ["first", "second"]) await fs.cp(root, path.join(base, name, "desk"), { recursive: true })
    await fs.symlink(path.join(base, "first"), link, "junction")
    record(checkout, prior)
    admitContent({ deskRoot: path.join(checkout, "member"), tool: "task_update", declaration: context(), subjects: [] })
    await fs.rename(link, path.join(base, "previous"))
    await fs.symlink(path.join(base, "second"), link, "junction")
    const write = (dir) => update(path.join(dir, "member"), { note: "After retargeting.", content_home: context() })
    await assert.rejects(write(checkout), /content_home_unpublished_base/u)
    assert.equal(git(checkout, ["rev-parse", "HEAD"]), prior)
    assert.equal((await write(path.join(base, "first/desk"))).status, "updated")
    if (source === "delivery") {
      assert.deepEqual(readSyncStatus({ root: checkout, env: process.env }).delivered, [])
      const parent = git(checkout, ["rev-parse", "HEAD^"])
      const merged = updateSyncStatus(checkout, process.env, current => ({ delivered: [...current.delivered, parent] }))
      assert.deepEqual(merged.delivered, [parent])
    }
  })
}

test("a literal backslash in a POSIX checkout name cannot borrow a neighbour's delivery", { skip: process.platform === "win32" }, async (t) => {
  const { root, prior } = await nestedWithHeldCommit(t)
  const base = await mkTempRoot("desk-content-backslash-")
  const literal = path.join(base, "a\\b")
  const neighbour = path.join(base, "a", "b")
  await fs.cp(root, literal, { recursive: true })
  await fs.cp(root, neighbour, { recursive: true })
  const other = path.join(neighbour, "other")
  await fs.symlink(path.join(literal, "member"), other, "dir")
  updateSyncStatus(neighbour, process.env, { delivered: [prior] })
  await assert.rejects(update(other, { note: "Wrong checkout.", content_home: context() }), /content_home_unpublished_base/u)
  assert.equal(git(literal, ["rev-parse", "HEAD"]), prior)
})

test("malformed delivery lists do not qualify an unpublished base", async (t) => {
  const { root, nested, prior } = await nestedWithHeldCommit(t)
  for (const delivered of [{}, prior, [null]]) {
    updateSyncStatus(root, process.env, { delivered })
    await assert.rejects(update(nested, { note: "No delivery proof.", content_home: context() }), /content_home_unpublished_base/u)
  }
})

async function legacyStatus(root, record) {
  const dir = path.join(resolveDeskStateDir({ env: process.env }), "sync")
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `${lastStartRootKey(root)}.status.json`)
  await fs.writeFile(file, JSON.stringify(record))
  return file
}

test("replacing an old link with a physical checkout cannot revive unbound delivery", async (t) => {
  const { root, prior } = await nestedWithHeldCommit(t)
  const base = await mkTempRoot("desk-content-upgrade-")
  const alias = path.join(base, "desk")
  await fs.symlink(root, alias, "junction")
  const file = await legacyStatus(alias, { delivered: [prior] })
  await fs.rename(alias, path.join(base, "previous"))
  await fs.cp(root, alias, { recursive: true })
  const write = () => update(path.join(alias, "member"), { note: "After upgrade.", content_home: context() })
  await assert.rejects(write(), /content_home_unpublished_base/u)
  updateSyncStatus(alias, process.env, { fetchedAt: 1 })
  const parent = git(alias, ["rev-parse", "HEAD^"])
  const earlier = git(alias, ["rev-parse", "HEAD^^"])
  for (const id of [parent, earlier]) {
    updateSyncStatus(alias, process.env, current => ({ delivered: [...current.delivered, id] }))
  }
  assert.deepEqual(readSyncStatus({ root: alias, env: process.env }).delivered, [prior, parent, earlier])
  assert.deepEqual(checkoutDelivery(alias, process.env), [parent, earlier])
  await assert.rejects(write(), /content_home_unpublished_base/u)
  // An older worker updates just the list and leaves the newer fields in place.
  const status = JSON.parse(await fs.readFile(file, "utf8"))
  await fs.writeFile(file, JSON.stringify({ ...status, delivered: [prior] }))
  await assert.rejects(write(), /content_home_unpublished_base/u)
  updateSyncStatus(alias, process.env, { delivered: [prior] })
  assert.equal((await write()).status, "updated")
})

test("an unreadable delivery pointer cannot revive a physical record cleared through an alias", async (t) => {
  const { root, nested, prior } = await nestedWithHeldCommit(t)
  const physical = await fs.realpath(root)
  const alias = path.join(await mkTempRoot("desk-content-clear-"), "alias")
  await fs.symlink(physical, alias, "junction")
  updateSyncStatus(physical, process.env, { delivered: [prior] })
  assert.deepEqual(checkoutDelivery(physical, process.env), [prior])
  updateSyncStatus(alias, process.env, { delivered: [] })
  assert.deepEqual(checkoutDelivery(physical, process.env), [])
  const pointer = path.join(resolveDeskStateDir({ env: process.env }), "sync", `${lastStartRootKey(physical)}.delivery.json`)
  for (const damaged of ["{", "{}", '{"owner":"not a key"}']) {
    await fs.writeFile(pointer, damaged)
    await assert.rejects(update(nested, { note: "Stale confirmation.", content_home: context() }), /content_home_unpublished_base/u)
  }
})

function failResolution(t, alias) {
  const resolve = realpathSync.native
  return t.mock.method(realpathSync, "native", (dir, ...args) => {
    if (dir === alias) throw Object.assign(new Error("unreadable root"), { code: "EACCES" })
    return resolve(dir, ...args)
  })
}

test("an unreadable physical root cannot use a delivery record under the link name", async (t) => {
  const { root, prior } = await nestedWithHeldCommit(t)
  const alias = path.join(await mkTempRoot("desk-content-unresolved-"), "desk")
  await fs.symlink(root, alias, "junction")
  await legacyStatus(alias, { delivered: [prior] })
  const mock = failResolution(t, alias)
  const write = () => update(alias, { note: "No identity.", content_home: context() })
  await assert.rejects(write(), /content_home_unpublished_base/u)
  updateSyncStatus(alias, process.env, { delivered: [prior] })
  mock.mock.restore()
  await assert.rejects(write(), /content_home_unpublished_base/u)
})

async function checkTransientResolution(t, legacy) {
  const { root, prior } = await nestedWithHeldCommit(t)
  const base = await mkTempRoot("desk-content-transient-")
  const alias = path.join(base, "desk")
  const other = path.join(base, "other")
  await fs.cp(root, other, { recursive: true })
  await fs.symlink(root, alias, "junction")
  const options = { root: alias, env: process.env }
  const pending = [{ candidate: prior }]
  const status = { delivered: [prior], pending_isolations: pending }
  if (legacy) await legacyStatus(alias, status)
  else updateSyncStatus(alias, process.env, status)
  assert.deepEqual(readSyncStatus(options).delivered, [prior])
  await fs.rename(alias, path.join(base, "previous"))
  await fs.symlink(other, alias, "junction")
  const mock = failResolution(t, alias)
  const checkHeld = () => {
    const { delivered } = readSyncStatus(options)
    const spawnGit = (command, args, opts) => {
      assert.ok(!args.includes("read-tree") && !args.includes("update-ref"), `unexpected checkout move: ${args.join(" ")}`)
      return spawnSync(command, args, opts)
    }
    assert.deepEqual(readUndeliveredCommits({ root: alias, delivered, spawnGit }).commits, [prior])
    assert.equal(catchUpBehind({ ...options, delivered, spawnGit }).state, "diverged")
    assert.deepEqual(delivered, [])
    assert.deepEqual(readPendingIsolations(options), pending)
  }
  checkHeld()
  const parent = git(other, ["rev-parse", "HEAD^"])
  const merged = updateSyncStatus(alias, process.env, current => {
    assert.deepEqual(current.delivered, [])
    return { delivered: [...current.delivered, parent], fetchedAt: 42 }
  })
  assert.deepEqual(merged.delivered, [])
  checkHeld()
  mock.mock.restore()
  if (legacy) {
    await fs.rename(alias, path.join(base, "second"))
    await fs.rename(path.join(base, "previous"), alias)
    assert.deepEqual(readSyncStatus(options).delivered, [prior])
    assert.deepEqual(readPendingIsolations(options), pending)
    assert.deepEqual(checkoutDelivery(root, process.env), [])
  } else {
    checkHeld()
    assert.deepEqual(checkoutDelivery(root, process.env), [prior])
  }
  assert.equal(readSyncStatus(options).fetchedAt, 42)
  assert.equal(git(other, ["rev-parse", "HEAD"]), prior)
}

test("a transient lookup failure cannot let catch-up move a retargeted checkout or lose the original delivery", t => checkTransientResolution(t, false))
test("a transient lookup failure hides legacy delivery IDs from catch-up without erasing them", t => checkTransientResolution(t, true))

test("an upgrade keeps isolation and checkout recovery records under the original alias", async (t) => {
  const { root, prior } = await nestedWithHeldCommit(t)
  const alias = path.join(await mkTempRoot("desk-content-recovery-"), "desk")
  await fs.symlink(root, alias, "junction")
  const pending = { candidate: prior }
  const recovery = { head: prior, branch: `desk/publish/${prior}` }
  const file = await legacyStatus(alias, { pending_isolations: [pending], checkout_recoveries: { [prior]: recovery }, delivered: [prior] })
  const head = git(root, ["rev-parse", "HEAD^"])
  const linked = { kind: "linked", head, branch: "work", checkout: { branch: "work" }, parent: head, baseHead: head }
  for (const suffix of ["ready", "checkout"]) await fs.writeFile(`${file}.${head}.${suffix}`, JSON.stringify(linked))
  const options = { root: alias, env: process.env }
  updateSyncStatus(alias, process.env, { delivered: [head] })
  assert.deepEqual(readPendingIsolations(options), [pending])
  assert.deepEqual(recordedPublication({ ...options, head: prior }), recovery)
  for (const pending of [true, false]) assert.deepEqual(recordedPublication({ ...options, head, pending }), linked)
  await assert.rejects(update(path.join(alias, "member"), { note: "Only the parent was delivered.", content_home: context() }), /content_home_unpublished_base/u)
})
