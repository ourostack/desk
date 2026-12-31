// task_create — happy path, refusal on duplicate, optional runtime fields,
// name validation (M4-1).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot, readFront, exists } from "./_helpers.js"
import { assertNextFirst, notCommitted } from "./_route_around.js"

function initGit(root) {
  const run = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  run(["init", "-q"])
  run(["config", "user.email", "test@example.com"])
  run(["config", "user.name", "Test"])
}

function gitStatus(root) {
  const result = spawnSync("git", ["-C", root, "status", "--short"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function lastCommitMessage(root) {
  const result = spawnSync("git", ["-C", root, "log", "-1", "--format=%s"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function lastCommitFiles(root) {
  const result = spawnSync("git", ["-C", root, "show", "--stat", "--format=", "--name-only", "HEAD"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.split("\n").filter(Boolean).sort()
}

test("task_create writes a v1 task.md with required + default fields", async () => {
  const root = await mkTempDeskRoot()
  const result = await task_create({
    deskRoot: root,
    input: {
      track: "europe-trip",
      slug: "book-flights",
      title: "Book the Paris flights",
    },
  })

  assert.equal(result.status, "created")
  assert.equal(result.path, path.posix.join("europe-trip", "book-flights", "task.md"))

  const filePath = path.join(root, "europe-trip", "book-flights", "task.md")
  assert.ok(await exists(filePath), "task.md should exist on disk")

  const { data } = await readFront(filePath)
  assert.equal(data.schema_version, 1)
  assert.equal(data.title, "Book the Paris flights")
  assert.equal(data.status, "drafting")
  assert.equal(data.track, "europe-trip")
  assert.ok(data.created, "created should be set")
  assert.equal(data.created, data.updated, "created and updated match at create time")
  assert.match(data.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

test("a focused drafting task returns the complete alignment reply contract", async () => {
  const root = await mkTempDeskRoot()
  const result = await task_create({ deskRoot: root, input: { track: "tools", slug: "folder-report", title: "Folder report", focus: true } })
  assert.match(result.alignment_note, /outcome, assumptions, recommended decisions and completion checks together/u)
  assert.match(result.alignment_note, /not just an output-format question/u)
  assert.match(result.alignment_note, /do not reopen an existing go/u)
  for (const section of ["Outcome:", "Assumptions:", "Recommended decisions:", "Done means:"]) {
    assert.ok(result.alignment_note.includes(section), `the next-reply scaffold must include ${section}`)
  }
  assert.match(result.alignment_note, /usable output, documentation and verification where applicable/u)
  assert.match(result.alignment_note, /routine defaults yourself/u)
  assert.match(result.alignment_note, /normal chat, not question forms/u)
  const { data } = await readFront(path.join(root, "tools", "folder-report", "task.md"))
  assert.equal(data.alignment_note, undefined, "the reply scaffold is not a second persisted agreement")
})

test("parked tasks and already-processing work do not restart alignment", async () => {
  const root = await mkTempDeskRoot()
  const parked = await task_create({ deskRoot: root, input: { track: "tools", slug: "parked-report", title: "Parked report" } })
  const processing = await task_create({ deskRoot: root, input: { track: "tools", slug: "active-report", title: "Active report", focus: true, status: "processing" } })
  assert.equal(parked.alignment_note, undefined)
  assert.equal(processing.alignment_note, undefined)
})

const proposal = {
  outcome: "Inspect local fixture byte usage.",
  assumptions: "Read-only Python standard-library command; no followed links.",
  recommended_decisions: "Use a size-sorted child table and grand total; no remaining human choices.",
  completion_checks: "Runnable command, usage documentation, nested/empty/link/error tests.",
}

test("focused drafting creation returns the actual four-part proposal stored in its card, not an approval", async () => {
  const root = await mkTempDeskRoot()
  const result = await task_create({ deskRoot: root, input: { track: "tools", slug: "byte-inspection", title: "Byte inspection", focus: true, intake_proposal: proposal } })
  assert.deepEqual(result.alignment_packet, { kind: "intake_proposal", boundary: "awaiting_intake", authority: "unknown", task: "tools/byte-inspection", parts: proposal })
  const card = await fs.readFile(path.join(root, "tools/byte-inspection/task.md"), "utf8")
  for (const value of Object.values(proposal)) assert.ok(card.includes(value))
  assert.equal(result.work_context.status, "drafting")
  assert.equal(result.work_context.planning_complete, false)
  assert.doesNotMatch(result.alignment_note, /wait for explicit go/iu)
})

test("supplied scope and execution context cannot be reopened by a proposal or drafting status", async () => {
  const root = await mkTempDeskRoot()
  for (const [slug, extra] of [["direct-implementation", { status: "processing" }], ["approved-draft", { planning_complete: true }], ["parked-proposal", { focus: false }]]) {
    const result = await task_create({ deskRoot: root, input: { track: "tools", slug, title: "Existing authorized scope", focus: true, intake_proposal: proposal, ...extra } })
    assert.equal(result.alignment_packet, undefined)
    assert.equal(result.alignment_note, undefined)
  }
})

test("an incomplete proposal is saved as given, says what is missing, and presents the parts it has", async () => {
  const root = await mkTempDeskRoot()
  let n = 0
  for (const value of [{}, { ...proposal, outcome: "" }, { ...proposal, assumptions: 3 }]) {
    const slug = `partial-proposal-${n += 1}`
    const result = await task_create({ deskRoot: root, input: { track: "tools", slug, title: "Proposal", focus: true, intake_proposal: value } })
    assert.equal(result.status, "created")
    assert.match(result.proposal_note, /^Say .*when you present the proposal/u, JSON.stringify(value))
    assert.equal(result.alignment_packet?.parts.outcome, value.outcome || undefined)
    if (Object.keys(value).length === 0) assert.equal(result.alignment_packet_unavailable, "proposal_not_supplied")
  }
  const extra = await task_create({ deskRoot: root, input: { track: "tools", slug: "extra-part", title: "Proposal", intake_proposal: { ...proposal, risks: "none seen" } } })
  assert.match(extra.proposal_note, /^Add these to the card with `body_append` if they matter.*: risks\.$/u)
  const listed = await task_create({ deskRoot: root, input: { track: "tools", slug: "listed-proposal", title: "Proposal", focus: true, intake_proposal: { ...proposal, assumptions: ["one", "two"] } } })
  assert.deepEqual([listed.proposal_note, listed.alignment_packet.parts.assumptions], [undefined, "- one\n- two"])
  for (const value of [null, []]) {
    await assert.rejects(task_create({ deskRoot: root, input: { track: "tools", slug: "no-proposal", title: "Proposal", intake_proposal: value } }), { code: "task_create_intake_proposal_needs_exactly_four" })
  }
})

test("task_create refuses to overwrite an existing task", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "trip-planning", slug: "book-hotel", title: "first" },
  })
  await assert.rejects(
    () =>
      task_create({
        deskRoot: root,
        input: { track: "trip-planning", slug: "book-hotel", title: "second" },
      }),
    /already exists/,
  )
})

test("task_create starts a task paused without a clear reason, and says what is missing", async () => {
  const root = await mkTempDeskRoot()
  const input = { track: "ops", title: "Publish the guide", status: "paused" }
  for (const [index, [pause_reason, kept]] of [
    [undefined], [{}], [{ operator_words: "  " }], [{ blocker: {} }], [{ blocker: { explanation: "I'll wait" } }],
    [{ operator_words: "Pause this.", blocker: { error: "Permission denied" } }],
    ...[{ operator_words: "we’ll get there eventually" }, { operator_words: "Don't pause, keep going." }, { operator_words: "Can you pause this video?" },
      { operator_words: "Hold off on launching; keep going on the guide" }, { blocker: { url: "not a URL" } }, { blocker: { error: "we'll get there eventually" } },
      { blocker: { error: "No error" } }, { blocker: { error: "Waiting on API" } }, { blocker: { step: "review-copy" } }].map((reason) => [reason, reason]),
  ].entries()) {
    const slug = `publish-guide-${index}`
    const result = await task_create({ deskRoot: root, input: { ...input, slug, pause_reason } })
    assert.equal(result.status, "created")
    assert.match(result.pause_note, /^Keep working unless the person asked to pause this task.*"status":"processing"/u)
    assert.deepEqual(result.pause_reason, kept)
    const { data } = await readFront(path.join(root, "ops", slug, "task.md"))
    assert.equal(data.status, "paused")
    assert.deepEqual(data.pause_reason, kept)
  }
  const working = await task_create({ deskRoot: root, input: { ...input, slug: "keep-going", status: "processing", pause_reason: { operator_words: "Pause." } } })
  assert.match(working.pause_note, /isn't paused, so the reason was not recorded/u)
  assert.equal((await readFront(path.join(root, "ops", "keep-going", "task.md"))).data.pause_reason, undefined)
})

test("task_create accepts optional runtime fields and passes them through", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: {
      track: "infra",
      slug: "reminder-x",
      title: "Reminder",
      status: "paused",
      pause_reason: { operator_words: "Pause this reminder until Friday." },
      category: "reminder",
      cadence: "30m",
      requester: "ari",
      artifacts: ["https://example.com/pr/1"],
      body: "Reminder body",
    },
  })
  const filePath = path.join(root, "infra", "reminder-x", "task.md")
  const { data, content } = await readFront(filePath)
  assert.equal(data.status, "paused")
  assert.deepEqual(data.pause_reason, { operator_words: "Pause this reminder until Friday." })
  assert.equal(data.category, "reminder")
  assert.equal(data.cadence, "30m")
  assert.equal(data.requester, "ari")
  assert.deepEqual(data.artifacts, ["https://example.com/pr/1"])
  assert.match(content, /Reminder body/)
})

test("task_create keeps the initiated_by and origin_note start-task sends (review of #51, S3)", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "infra", slug: "flaky-login-test", title: "T", initiated_by: "agent", origin_note: "spawned from the login investigation" },
  })
  const { data } = await readFront(path.join(root, "infra", "flaky-login-test", "task.md"))
  assert.equal(data.initiated_by, "agent")
  assert.equal(data.origin_note, "spawned from the login investigation")
})

test("task_create rejects missing required fields", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    () => task_create({ deskRoot: root }),
    /track.*required/,
  )
  await assert.rejects(
    () => task_create({ deskRoot: root, input: { slug: "x", title: "y" } }),
    /track.*required/,
  )
  await assert.rejects(
    () => task_create({ deskRoot: root, input: { track: "x", title: "y" } }),
    /slug.*required/,
  )
  await assert.rejects(
    () => task_create({ deskRoot: root, input: { track: "x", slug: "y" } }),
    /title.*required/,
  )
  await assert.rejects(
    () =>
      task_create({
        deskRoot: root,
        input: { track: "x", slug: "y", title: 123 },
      }),
    /title.*required/,
  )
})

// ── M4-1: name validation ────────────────────────────────────────────────

test("task_create accepts well-formed outcome names", async () => {
  const root = await mkTempDeskRoot()
  for (const slug of ["factory-slice-1", "oauth-login-p0-fix"]) {
    const result = await task_create({
      deskRoot: root,
      input: { track: "engineering", slug, title: "Title" },
    })
    assert.equal(result.status, "created")
  }
})

test("task_create takes a name it would word differently and says why", async () => {
  const root = await mkTempDeskRoot()
  for (const [slug, why] of [["hello-please-do-a-deep-dive", /starts like a request/u], ["one-two-three-four-five-six-seven", /longer than six words/u]]) {
    const result = await task_create({ deskRoot: root, input: { track: "engineering", slug, title: "Title" } })
    assert.equal(result.status, "created", slug)
    assert.match(result.name_note, /^Use task_update `to_slug` if a clearer name would help/u)
    assert.match(result.name_note, why)
    assert.equal(result.name_note.includes(slug), false, "the note doesn't quote the name")
  }
})

test("task_create shows a name that looks like a secret once, without echoing it, then takes the same call", async () => {
  const root = await mkTempDeskRoot()
  const create = (slug) => task_create({ deskRoot: root, input: { track: "engineering", slug, title: "Title" } })
  for (const [slug, secret] of [["deploy-a1b2c3d4e5f6a7b8c9d0", "a1b2c3d4e5f6a7b8c9d0"], ["fix-pwd-reset", "pwd-reset"]]) {
    await assert.rejects(create(slug), (err) => {
      assert.equal(err.code, "name_looks_like_a_secret")
      assert.equal(err.message.includes(secret), false)
      return true
    })
    assert.equal(await exists(path.join(root, "engineering", slug)), false, "nothing was written the first time")
    assert.equal((await create(slug)).status, "created")
  }
})

test("task_create refuses a name that cannot be a folder", async () => {
  const root = await mkTempDeskRoot()
  for (const slug of ["fix login", "fix|login", ".fix", "fix-"]) {
    await assert.rejects(task_create({ deskRoot: root, input: { track: "engineering", slug, title: "Title" } }), { code: "name_cannot_be_a_folder" }, slug)
  }
})

test("reading (updating) an existing badly named task still works — only creation validates", async () => {
  const root = await mkTempDeskRoot()
  const { writeMarkdown } = await import("../../../../../plugins/desk/mcp/src/util/fm.js")
  const { task_update } = await import("../../../../../plugins/desk/mcp/src/tools/task.js")
  const filePath = path.join(root, "engineering", "hi-do-the-thing", "task.md")
  await writeMarkdown(
    filePath,
    { schema_version: 1, title: "Old", status: "drafting", track: "engineering" },
    "",
  )

  const result = await task_update({
    deskRoot: root,
    input: { track: "engineering", slug: "hi-do-the-thing", frontmatter: { status: "processing" } },
  })
  assert.equal(result.status, "updated")
  const { data } = await readFront(filePath)
  assert.equal(data.status, "processing")
})

// ── M4-6 Part 2: stage + commit ─────────────────────────────────────────────

test("task_create stages and commits exactly the task.md it wrote", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const result = await task_create({
    deskRoot: root,
    input: { track: "europe-trip", slug: "book-flights", title: "Book the Paris flights" },
    schedulePush: () => {},
  })
  assert.equal(result.status, "created")
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitMessage(root), "task_create: europe-trip/book-flights")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("europe-trip", "book-flights", "task.md")])
})

test("task_create calls schedulePush exactly once with { root: deskRoot } on a successful commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const calls = []
  const result = await task_create({
    deskRoot: root,
    input: { track: "europe-trip", slug: "book-flights", title: "Book the Paris flights" },
    schedulePush: (opts) => calls.push(opts),
  })
  assert.equal(result.status, "created")
  assert.deepEqual(calls, [{ root }], "schedulePush is called exactly once, with the desk root")
})

test("task_create commits only its own file, leaving another process's staged, unrelated file untouched (TOCTOU)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)

  // Simulates another process staging an unrelated path in the window
  // between task_create's write and its own stage/commit.
  await fs.writeFile(path.join(root, "unrelated.txt"), "another process's work\n")
  spawnSync("git", ["-C", root, "add", "--", "unrelated.txt"], { encoding: "utf8" })

  const result = await task_create({
    deskRoot: root,
    input: { track: "europe-trip", slug: "book-flights", title: "Book the Paris flights" },
    schedulePush: () => {},
  })

  assert.equal(result.commit, undefined, "task_create's own commit succeeded")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("europe-trip", "book-flights", "task.md")])
  const status = gitStatus(root)
  assert.match(status, /^A  unrelated\.txt$/m, "the unrelated path is still staged, not swept into this commit")
})

test("task_create reports a commit failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) return { status: 1, stdout: "", stderr: "commit boom" }
    return spawnSync(cmd, args, opts)
  }
  const calls = []
  const result = await task_create({
    deskRoot: root,
    input: { track: "europe-trip", slug: "book-flights", title: "Book the Paris flights" },
    spawnGit,
    schedulePush: (opts) => calls.push(opts),
  })
  assert.equal(result.status, "created", "the write itself is never lost to a commit failure")
  assert.ok(await exists(path.join(root, "europe-trip", "book-flights", "task.md")))
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "commit boom" })
  assertNextFirst(result)
  assert.equal(calls.length, 0, "schedulePush is never called when the commit fails")
})

test("task_create reports a staging failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add")) return { status: 1, stdout: "", stderr: "add boom" }
    return spawnSync(cmd, args, opts)
  }
  const result = await task_create({
    deskRoot: root,
    input: { track: "europe-trip", slug: "book-flights", title: "Book the Paris flights" },
    spawnGit,
  })
  assert.equal(result.status, "created", "the write itself is never lost to a staging failure")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "add boom" }, "a stage failure is reported, not swallowed as a silent success")
  assert.ok(await exists(path.join(root, "europe-trip", "book-flights", "task.md")))
})

test("task_create skips staging and committing silently on a non-Git desk", async () => {
  const root = await mkTempDeskRoot()
  const calls = []
  const result = await task_create({
    deskRoot: root,
    input: { track: "europe-trip", slug: "book-flights", title: "Book the Paris flights" },
    schedulePush: (opts) => calls.push(opts),
  })
  assert.equal(result.status, "created")
  assert.equal(result.commit, undefined)
  assert.equal(calls.length, 0, "schedulePush is never called on a non-Git desk")
})

test("task_create rejects a status outside the eight lifecycle states and names them", async () => {
  const root = await mkTempDeskRoot()
  for (const status of ["active", "Processing", "in-progress", "", 3]) {
    await assert.rejects(
      task_create({ deskRoot: root, input: { track: "t", slug: "bad-status-task", title: "T", status } }),
      (error) => /^desk: task_create: status: invalid status /.test(error.message) && error.message.includes(JSON.stringify(status)) && /drafting, processing, validating, collaborating, paused, blocked, done, cancelled/.test(error.message),
    )
  }
  assert.equal(await exists(path.join(root, "t", "bad-status-task", "task.md")), false)
})

test("task_create accepts each lifecycle state and defaults to drafting", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "default-status", title: "T" } })
  assert.equal((await readFront(path.join(root, "t", "default-status", "task.md"))).data.status, "drafting")
  await task_create({ deskRoot: root, input: { track: "t", slug: "null-status", title: "T", status: null } })
  assert.equal((await readFront(path.join(root, "t", "null-status", "task.md"))).data.status, "drafting")
  await task_create({ deskRoot: root, input: { track: "t", slug: "paused-status", title: "T", status: "paused", pause_reason: { blocker: { error: "Permission denied" } } } })
  assert.equal((await readFront(path.join(root, "t", "paused-status", "task.md"))).data.status, "paused")
})

// ── the outcome record ──────────────────────────────────────────────────────

test("task_create refuses signoff, flow and returns in frontmatter-like input and writes nothing", async () => {
  const root = await mkTempDeskRoot()
  for (const [key, value] of [["signoff", { state: "accepted" }], ["flow", { rev: 9 }], ["returns", ["x"]]]) {
    await assert.rejects(
      task_create({ deskRoot: root, input: { track: "t", slug: `refuse-${key}`, title: "T", [key]: value } }),
      /these records are written by the task tools.*Fix: to record an answer call task_signoff/,
    )
    assert.equal(await exists(path.join(root, "t", `refuse-${key}`, "task.md")), false)
  }
})

test("task_create refuses signoff in frontmatter", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    task_create({ deskRoot: root, input: { track: "t", slug: "forged-signoff", title: "T", frontmatter: { signoff: { state: "accepted", verified: true } } } }),
    /these records are written by the task tools.*Fix: to record an answer call task_signoff/,
  )
  assert.equal(await exists(path.join(root, "t", "forged-signoff", "task.md")), false)
})

test("task_create starts the flow record as created", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "fresh-flow", title: "T" } })
  const { data } = await readFront(path.join(root, "t", "fresh-flow", "task.md"))
  assert.deepEqual(data.flow, {
    since: "created",
    rev: 0,
    reached: "drafting",
    first_validating_at: null,
    first_delivered_at: null,
    delivered_at: null,
    deliveries: 0,
  })
  assert.equal(data.signoff, undefined)
  assert.equal(data.returns, undefined)
})

test("task_create records the furthest state a new card starts at, and drafting for a state outside the four", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "starts-processing", title: "T", status: "processing" } })
  assert.equal((await readFront(path.join(root, "t", "starts-processing", "task.md"))).data.flow.reached, "processing")
  await task_create({ deskRoot: root, input: { track: "t", slug: "starts-paused", title: "T", status: "paused", pause_reason: { operator_words: "Hold off for now." } } })
  assert.equal((await readFront(path.join(root, "t", "starts-paused", "task.md"))).data.flow.reached, "drafting")
})

test("a card created already done is delivered_unsigned and says there is no proof to show", async () => {
  const root = await mkTempDeskRoot()
  const result = await task_create({ deskRoot: root, input: { track: "t", slug: "born-done", title: "T", status: "done" } })
  const { data } = await readFront(path.join(root, "t", "born-done", "task.md"))
  assert.equal(data.signoff.state, "delivered_unsigned")
  assert.equal(data.flow.since, "created")
  assert.equal(data.flow.deliveries, 1)
  assert.equal(data.flow.delivered_at, data.created)
  assert.equal(result.signoff, "delivered_unsigned")
  assert.equal(result.signoff_packet, undefined)
  assert.deepEqual(data.evidence_gaps, ["no evidence was given"])
  assert.match(result.done_gaps[0], /^no evidence was given\./u)
  assert.match(result.done_gaps_note, /call task_update again with `status: "done"` and `evidence`/u)
})

test("a card created at validating or done has its first review point set, and drafting has none", async () => {
  const root = await mkTempDeskRoot()
  for (const status of ["validating", "done"]) {
    await task_create({ deskRoot: root, input: { track: "t", slug: `born-${status}`, title: "T", status } })
    const { data } = await readFront(path.join(root, "t", `born-${status}`, "task.md"))
    assert.equal(data.flow.since, "created")
    assert.equal(data.flow.first_validating_at, data.created, status)
    assert.equal(data.flow.reached, status)
  }
  await task_create({ deskRoot: root, input: { track: "t", slug: "born-drafting", title: "T" } })
  assert.equal((await readFront(path.join(root, "t", "born-drafting", "task.md"))).data.flow.first_validating_at, null)
})

test("task_create refuses a slug that sits in the archive, names the fix and writes nothing; a slug that exists nowhere still creates", async () => {
  const root = await mkTempDeskRoot()
  const archived = path.join(root, "t", "_archive", "old-job")
  await fs.mkdir(archived, { recursive: true })
  await fs.writeFile(path.join(archived, "task.md"), "---\ntitle: Old\nstatus: done\n---\n", "utf8")
  await assert.rejects(
    task_create({ deskRoot: root, input: { track: "t", slug: "old-job", title: "Again" } }),
    (error) => error.message === 'task_create: Use task_update (unarchive: true) to bring it back if it is the same work, or choose another slug if it isn\'t: t/old-job already exists in the archive. To bring it back, call task_update {"track":"t","slug":"old-job","unarchive":true,"status":"processing","return_reason":"agent_error"} with a `log` of what they said now; `return_reason` is "changed_ask" if they now want something different.',
  )
  assert.equal(await exists(path.join(root, "t", "old-job")), false)
  const made = await task_create({ deskRoot: root, input: { track: "t", slug: "brand-new", title: "New" } })
  assert.equal(made.status, "created")
})

test("task_create takes steps in any order, and names a dependency that isn't there", async () => {
  const root = await mkTempDeskRoot()
  const create = (slug, steps) => task_create({ deskRoot: root, input: { track: "t", slug, title: "T", steps } })
  await create("any-order", [{ id: "a", depends_on: ["b"] }, { id: "b" }])
  assert.match(await fs.readFile(path.join(root, "t", "any-order", "task.md"), "utf8"), /\| b \| — .*\n\| a \| b /u)
  await assert.rejects(create("circle", [{ id: "a", depends_on: ["b"] }, { id: "b", depends_on: ["a"] }, { id: "c" }]), { code: "task_create_steps_in_a_circle", message: /: a, b wait on each other/u })
  await assert.rejects(create("itself", [{ id: "a", depends_on: ["a"] }]), /in a circle: a -> a/u)
  await create("none", [])
  await create("spaced", [{ id: "a", depends_on: ["b "] }, { id: " b" }])
})
