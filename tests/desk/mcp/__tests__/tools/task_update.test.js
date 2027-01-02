// task_update — frontmatter merge, body append, preservation of
// schema_version + created, refusal on missing task.

import { test, mock } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { readFileSync } from "node:fs"
import * as os from "node:os"
import { spawn, spawnSync } from "node:child_process"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { taskSignoff } from "../../../../../plugins/desk/mcp/src/tools/task-signoff.js"
import { writeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { factoryStateRoot } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { clean, gapped, mkTempDeskRoot, readFront } from "./_helpers.js"
import { notCommitted } from "./_route_around.js"
import { interruptCard } from "./_interrupt_card.js"
import { removeTree } from "../_remove_tree.js"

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

test("task_update merges frontmatter and refreshes `updated`", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", body: "Hello" },
  })
  const filePath = path.join(root, "t", "book-flights", "task.md")
  const before = await readFront(filePath)

  // Force a small wait so `updated` will differ at second-precision.
  await new Promise((r) => setTimeout(r, 1100))

  const result = await task_update({
    deskRoot: root,
    input: {
      track: "t",
      slug: "book-flights",
      frontmatter: { status: "processing", category: "general" },
    },
  })
  assert.equal(result.status, "updated")

  const after = await readFront(filePath)
  assert.equal(after.data.status, "processing")
  assert.equal(after.data.category, "general")
  assert.equal(after.data.title, "T", "title preserved")
  assert.notEqual(after.data.updated, before.data.updated, "updated bumped")
  assert.equal(after.data.created, before.data.created, "created preserved")
  assert.equal(after.data.schema_version, 1)
})

test("task_update preserves schema_version + created even if caller overrides them", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T" },
  })
  const filePath = path.join(root, "t", "book-flights", "task.md")
  const before = await readFront(filePath)

  await task_update({
    deskRoot: root,
    input: {
      track: "t",
      slug: "book-flights",
      frontmatter: {
        schema_version: 99,
        created: "1900-01-01T00:00:00Z",
        status: "blocked",
      },
    },
  })
  const after = await readFront(filePath)
  assert.equal(after.data.schema_version, 1, "schema_version locked to 1")
  assert.equal(after.data.created, before.data.created, "created locked")
  assert.equal(after.data.status, "blocked")
})

test("task_update adds schema_version to a legacy task without inventing created", async () => {
  const root = await mkTempDeskRoot()
  const filePath = path.join(root, "t", "s", "task.md")
  await writeMarkdown(filePath, { title: "Legacy" }, "Legacy body")

  await task_update({
    deskRoot: root,
    input: { track: "t", slug: "s", frontmatter: { status: "paused" }, pause_reason: { operator_words: "Pause this." } },
  })

  const after = await readFront(filePath)
  assert.equal(after.data.schema_version, 1)
  assert.equal(after.data.created, undefined)
})

test("task_update appends to body with a blank-line separator", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", body: "Original body" },
  })
  await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", body_append: "Second paragraph" },
  })
  const { content } = await readFront(
    path.join(root, "t", "book-flights", "task.md"),
  )
  assert.match(content, /Original body/)
  assert.match(content, /Second paragraph/)
  assert.ok(
    content.indexOf("Original body") < content.indexOf("Second paragraph"),
    "appended content follows existing body",
  )
})

test("a failed ordinary card write leaves the previous card whole", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "s", title: "T", body: "Original body" } })
  const file = await fs.realpath(path.join(root, "t", "s", "task.md"))
  const before = await fs.readFile(file, "utf8")
  const writeFile = fs.writeFile
  fs.writeFile = async (target, data, ...options) => {
    if (target === file || String(target).startsWith(`${file}.`)) {
      await writeFile(target, String(data).slice(0, 10), ...options)
      throw new Error("interrupted write")
    }
    return writeFile(target, data, ...options)
  }
  try {
    await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "New note" } }), /interrupted write/u)
  } finally {
    fs.writeFile = writeFile
  }
  assert.equal(await fs.readFile(file, "utf8"), before)
})

test("a killed ordinary card writer leaves the previous card whole", { timeout: 90000 }, async (t) => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "s", title: "T", body: "Original body" } })
  const file = await fs.realpath(path.join(root, "t", "s", "task.md"))
  const before = await fs.readFile(file, "utf8")
  const taskModule = new URL("../../../../../plugins/desk/mcp/src/tools/task.js", import.meta.url).href
  const script = `
    import { promises as fs } from "node:fs"
    import { task_update } from ${JSON.stringify(taskModule)}
    const file = ${JSON.stringify(file)}
    const write = fs.writeFile
    fs.writeFile = async (target, data, ...options) => {
      if (target === file || String(target).startsWith(file + ".")) {
        await write(target, String(data).slice(0, 10), ...options)
        process.stdout.write("writing\\n")
        await new Promise(() => setInterval(() => {}, 1000))
      }
      return write(target, data, ...options)
    }
    await task_update({ deskRoot: ${JSON.stringify(root)}, input: { track: "t", slug: "s", note: "New note" } })
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => child.kill("SIGKILL"))
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve)
    child.once("error", reject)
    child.once("exit", () => reject(new Error(`writer exited before the interruption: ${stderr}`)))
  })
  const exited = new Promise((resolve) => child.once("exit", resolve))
  child.kill("SIGKILL")
  await exited
  assert.equal(await fs.readFile(file, "utf8"), before)
})

test("retrying an interrupted create commits the card once under its original name", { skip: process.platform === "win32" }, async t => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const input = { track: "t", slug: "s", title: "Original", body: "Only once" }
  await interruptCard(t, root, process.env, input, null, true)
  const result = await task_create({ deskRoot: root, input, schedulePush() {} })
  assert.equal(result.status, "already_there")
  assert.equal(result.recovered_save.commit, spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim())
  assert.deepEqual(lastCommitFiles(root), ["t/s/task.md"])
  assert.equal(gitStatus(root), "")
})

for (const hookName of ["pre-commit", "post-commit"]) test(`a dead Desk cannot recover a card while its original ${hookName} hook still runs`, { timeout: 90000 }, async t => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "s", title: "T" }, schedulePush() {} })
  const file = path.join(root, "t/s/task.md")
  const git = (...args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 10000 })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  await interruptCard(t, root, process.env, { track: "t", slug: "s", note: "Interrupted note" }, null, false, hookName, async () => {
    const head = git("rev-parse", "HEAD")
    const index = git("ls-files", "-s")
    const bytes = readFileSync(file)
    await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "Too early" }, schedulePush() {} }),
      { code: "task_update_interrupted_save_unresolved" })
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.equal(git("ls-files", "-s"), index)
    assert.deepEqual(readFileSync(file), bytes)
  })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "Next note" }, schedulePush() {} })
  assert.equal(result.status, "updated")
  assert.match(git("show", `${result.recovered_save.commit}:t/s/task.md`), /Interrupted note/u)
  assert.match(await fs.readFile(file, "utf8"), /Next note/u)
})

for (const point of ["after atomic replacement", "after staging", "after an intervening edit", "after an index edit", "before the track row", "before the card rename"]) {
  test(
    point.endsWith("edit")
      ? `task_update leaves the interrupted save untouched ${point}`
      : `task_update recovers its exact card save killed ${point}`,
    { timeout: 90000 },
    async (t) => {
      const root = await mkTempDeskRoot()
      initGit(root)
      await task_create({ deskRoot: root, input: { track: "t", slug: "s", title: "T", body: "Original body" }, schedulePush: () => {} })
      const file = await fs.realpath(path.join(root, "t", "s", "task.md"))
      const row = point === "before the track row"
      if (row) {
        await fs.writeFile(path.join(root, "t/track.md"), "## Tasks\n\n| Slug | State |\n|---|---|\n| s | drafting |\n")
        assert.equal(spawnSync("git", ["-C", root, "add", "t/track.md"]).status, 0)
        assert.equal(spawnSync("git", ["-C", root, "commit", "-qm", "Add track"]).status, 0)
      }
      const taskModule = new URL("../../../../../plugins/desk/mcp/src/tools/task.js", import.meta.url).href
      const script = point === "after staging"
        ? `
          import { spawnSync } from "node:child_process"
          import { task_update } from ${JSON.stringify(taskModule)}
          const spawnGit = (command, args, options) => {
            if (command === "git" && args.includes("commit")) {
              process.stdout.write("staged\\n")
              for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
            }
            return spawnSync(command, args, options)
          }
          spawnGit.real = spawnSync
          await task_update({ deskRoot: ${JSON.stringify(root)}, input: { track: "t", slug: "s", note: "Interrupted note" }, spawnGit })
        `
        : `
          import { promises as fs } from "node:fs"
          import { task_update } from ${JSON.stringify(taskModule)}
          const file = ${JSON.stringify(file)}
          const rename = fs.rename
          fs.rename = async (from, to) => {
            if (${row} && to.endsWith("track.md") || ${point === "before the card rename"} && to === file) {
              process.stdout.write("renaming\\n")
              await new Promise(() => setInterval(() => {}, 1000))
            }
            const result = await rename(from, to)
            if (to === file && !${row}) {
              process.stdout.write("written\\n")
              await new Promise(() => setInterval(() => {}, 1000))
            }
            return result
          }
          await task_update({ deskRoot: ${JSON.stringify(root)}, input: { track: "t", slug: "s", note: "Interrupted note", ...(${row} && { status: "processing" }) } })
        `
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] })
      t.after(() => child.kill("SIGKILL"))
      let stderr = ""
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
      await new Promise((resolve, reject) => {
        child.stdout.once("data", resolve)
        child.once("error", reject)
        child.once("exit", () => reject(new Error(`writer exited before ${point}: ${stderr}`)))
      })
      if (point === "after staging") {
        const before = await fs.readFile(file, "utf8")
        await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "While writer runs" }, schedulePush: () => {} }), { code: "task_update_interrupted_save_unresolved" })
        assert.equal(await fs.readFile(file, "utf8"), before)
        assert.equal(gitStatus(root), "M  t/s/task.md\n")
      }
      const exited = new Promise((resolve) => child.once("exit", resolve))
      child.kill("SIGKILL")
      await exited

      if (point === "after an index edit") {
        const written = await fs.readFile(file)
        await fs.appendFile(file, "\nOnly in the index\n")
        const git = (...args) => {
          const run = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
          assert.equal(run.status, 0, run.stderr)
          return run.stdout
        }
        git("add", "t/s/task.md")
        await fs.writeFile(file, written)
        const index = git("ls-files", "-s")
        const head = git("rev-parse", "HEAD")
        await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "Next note" }, schedulePush() {} }), /staged and working versions/u)
        assert.equal(git("ls-files", "-s"), index)
        assert.equal(git("rev-parse", "HEAD"), head)
        assert.deepEqual(await fs.readFile(file), written)
        return
      }
      if (point === "after an intervening edit") {
        await fs.appendFile(file, "\nOther edit\n")
        const edited = await fs.readFile(file, "utf8")
        await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "Next note" }, schedulePush: () => {} }))
        assert.equal(await fs.readFile(file, "utf8"), edited)
        assert.equal(gitStatus(root), " M t/s/task.md\n")
        const head = spawnSync("git", ["-C", root, "show", "HEAD:t/s/task.md"], { encoding: "utf8" })
        assert.equal(head.status, 0, head.stderr)
        assert.doesNotMatch(head.stdout, /Interrupted note|Other edit|Next note/u)
        return
      }

      const result = await task_update({ deskRoot: root, input: { track: "t", slug: "s", note: "Next note" }, schedulePush: () => {} })
      assert.equal(result.status, "updated")
      if (point === "before the card rename") {
        const kept = spawnSync("git", ["-C", root, "show", result.recovered_save.kept], { encoding: "utf8" })
        assert.equal(kept.status, 0, kept.stderr)
        assert.match(kept.stdout, /Interrupted note/u)
        assert.doesNotMatch(await fs.readFile(file, "utf8"), /Interrupted note/u)
        assert.equal(gitStatus(root), "")
        return
      }
      if (row) assert.match(await fs.readFile(path.join(root, "t/track.md"), "utf8"), /\| s \| processing \|/u)
      assert.equal(result.recovered_save.commit, spawnSync("git", ["-C", root, "rev-parse", "HEAD^"], { encoding: "utf8" }).stdout.trim())
      const recovered = spawnSync("git", ["-C", root, "show", "HEAD^:t/s/task.md"], { encoding: "utf8" })
      assert.equal(recovered.status, 0, recovered.stderr)
      assert.match(recovered.stdout, /Interrupted note/u)
      assert.doesNotMatch(recovered.stdout, /Next note/u)
      const latest = spawnSync("git", ["-C", root, "show", "HEAD:t/s/task.md"], { encoding: "utf8" })
      assert.equal(latest.status, 0, latest.stderr)
      assert.match(latest.stdout, /Interrupted note/u)
      assert.match(latest.stdout, /Next note/u)
      assert.equal(gitStatus(root), "")
    },
  )
}

test("task_update appends without a separator to empty or blank-line-terminated bodies", async () => {
  const root = await mkTempDeskRoot()
  const emptyPath = path.join(root, "t", "empty", "task.md")
  const terminatedPath = path.join(root, "t", "terminated", "task.md")
  await fs.mkdir(path.dirname(emptyPath), { recursive: true })
  await fs.mkdir(path.dirname(terminatedPath), { recursive: true })
  await fs.writeFile(emptyPath, "---\ntitle: Empty\n---\n", "utf8")
  await fs.writeFile(
    terminatedPath,
    "---\ntitle: Terminated\n---\nBody\n\n",
    "utf8",
  )

  await task_update({
    deskRoot: root,
    input: { track: "t", slug: "empty", body_append: "First" },
  })
  await task_update({
    deskRoot: root,
    input: { track: "t", slug: "terminated", body_append: "Next" },
  })

  assert.match((await readFront(emptyPath)).content, /^\n?First/)
  assert.match((await readFront(terminatedPath)).content, /Body\n\nNext/)
})

test("task_update ignores an empty body append", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", body: "Original" },
  })

  await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", body_append: "" },
  })

  assert.match(
    (await readFront(path.join(root, "t", "book-flights", "task.md"))).content,
    /Original/,
  )
})

test("task_update refuses to update a missing task", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    () =>
      task_update({
        deskRoot: root,
        input: { track: "nope", slug: "nada", frontmatter: { status: "paused" } },
      }),
    /does not exist/,
  )
})

test("task_update requires both task identifiers", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    task_update({ deskRoot: root }),
    /track.*slug.*required/,
  )
  await assert.rejects(
    task_update({
      deskRoot: root,
      input: { slug: "s", frontmatter: { status: "x" } },
    }),
    /track.*slug.*required/,
  )
  await assert.rejects(
    task_update({
      deskRoot: root,
      input: { track: "t", frontmatter: { status: "x" } },
    }),
    /track.*slug.*required/,
  )
})

// ── Evidence for `done`: what is missing is noted, and the move goes ahead (the invented-completion finding) ──────────────

test("task_update finishes a bare move to `done`, and the answer, the card and the packet say no evidence was given", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", frontmatter: { status: "done" } } })
  gapped(result, /^no evidence was given\. .*Example: /u)
  assert.match(result.done_gaps_note, /call task_update again with `status: "done"` and `evidence`/u)
  assert.match(result.done_gaps_note, /"status":"processing","return_reason":"<reason>"\}, or to `validating`/u)
  assert.equal(result.archive_due, undefined, "a card with gaps has one next step")
  assert.equal(result.signoff_packet[1], "Delivered: no evidence was given")
  const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.deepEqual([data.status, data.evidence, data.evidence_gaps], ["done", undefined, ["no evidence was given"]])
  // Evidence given later fills the gap, without counting a second delivery.
  const shown = await task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", status: "done", evidence: PR_EVIDENCE } })
  clean(shown)
  assert.equal(shown.signoff_packet[1], `Delivered: ${PR_EVIDENCE.ref}`, "the packet is shown again with the evidence it now has")
  const filled = (await readFront(path.join(root, "t", "book-flights", "task.md"))).data
  assert.deepEqual([filled.evidence.ref, filled.evidence_gaps, filled.flow.deliveries], [PR_EVIDENCE.ref, undefined, 1])
})

test("task_update records evidence of a kind it doesn't know and says a person has to check it; a blank ref counts as none", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })
  const finish = (evidence) => task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", frontmatter: { status: "done" }, evidence } })
  gapped(await finish({ kind: "vibes", ref: "trust me" }), /Desk can't check this reference, so a person has to/u)
  const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.deepEqual([data.evidence.kind, data.evidence.ref], ["vibes", "trust me"])
  gapped(await finish({ kind: "pr", ref: "   " }), /no evidence was given/u)
})

for (const evidence of [
  { kind: "pr", ref: "https://github.com/example-org/example-repo/pull/42" },
  { kind: "commit", ref: "a1b2c3d on origin/main" },
  { kind: "ci_run", ref: "https://ci.example.invalid/runs/9001" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "https://example.invalid/confirmation/abc" },
]) {
  test(`task_update accepts a move to \`done\` with ${evidence.kind} evidence, and records it on the card`, async () => {
    const root = await mkTempDeskRoot()
    await task_create({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
    })

    const result = await task_update({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", frontmatter: { status: "done" }, evidence },
    })
    assert.equal(result.status, "updated")

    const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
    assert.equal(data.status, "done")
    assert.equal(data.evidence.kind, evidence.kind)
    assert.equal(data.evidence.ref, evidence.ref)
    assert.equal(data.evidence.recorded_at, data.updated)
  })
}

// ── Per-kind ref-shape checks (network-free, 2026-09-29 review of #106) ────
//
// `assertDoneEvidence` checks each kind's `ref` against its own shape --
// commit and non_code each accept two distinct shapes, and every kind
// refuses a ref that doesn't look like a reference at all. The loop above
// only exercises one accepted shape per kind; these two loops round that
// out to full branch coverage of `DONE_EVIDENCE_REF_CHECKS`.

for (const evidence of [
  { kind: "commit", ref: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2", label: "a full 40-character sha with no repo/branch suffix" },
  { kind: "commit", ref: "https://github.com/example-org/example-repo/commit/a1b2c3d", label: "a commit URL rather than a bare sha" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "reports/2026-09-29-confirmation.md", label: "a desk-relative path to a file that exists in the desk" },
]) {
  test(`task_update accepts ${evidence.kind} evidence in its other checkable shape (${evidence.label})`, async () => {
    const root = await mkTempDeskRoot()
    await task_create({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
    })
    if (evidence.kind === "non_code") {
      const proofPath = path.join(root, evidence.ref)
      await fs.mkdir(path.dirname(proofPath), { recursive: true })
      await fs.writeFile(proofPath, "confirmation\n")
    }

    const result = await task_update({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", frontmatter: { status: "done" }, evidence: { kind: evidence.kind, ref: evidence.ref, ...(evidence.screenshot ? { screenshot: evidence.screenshot } : {}) } },
    })
    assert.equal(result.status, "updated")

    const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
    assert.equal(data.evidence.kind, evidence.kind)
    assert.equal(data.evidence.ref, evidence.ref)
  })
}

for (const evidence of [
  { kind: "pr", ref: "https://github.com/example-org/example-repo/issues/42", why: "an issue URL, not a pull request URL" },
  { kind: "pr", ref: "example-org/example-repo#42", why: "a shorthand reference with no URL at all" },
  { kind: "commit", ref: "abc12", why: "5 hex characters -- shorter than the 7-character minimum" },
  { kind: "commit", ref: "not-hex-at-all", why: "not a hex string" },
  { kind: "ci_run", ref: "http://ci.example.invalid/runs/9001", why: "http, not https" },
  { kind: "ci_run", ref: "ci.example.invalid/runs/9001", why: "no scheme at all" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "the confirmation email ari sent", why: "free text with a space, not a link or path" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "/etc/confirmation.txt", why: "an absolute path, machine-specific" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "~/confirmation.txt", why: "a tilde path, machine-specific" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "ftp://files.example.invalid/confirmation.txt", why: "a non-https URL scheme" },
  { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "C:\\Users\\ari\\confirmation.txt", why: "a Windows drive-letter path" },
]) {
  test(`task_update notes ${evidence.kind} evidence whose ref is ${evidence.why}, naming the expected shape`, async () => {
    const root = await mkTempDeskRoot()
    await task_create({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
    })

    const result = await task_update({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", frontmatter: { status: "done" }, evidence: { kind: evidence.kind, ref: evidence.ref } },
    })
    gapped(result, new RegExp(`Desk can't check this reference, so a person has to\\. For ${evidence.kind}, give `))
  })
}

// ── non_code containment + existence check (2026-09-29 controller check of
// a363c057) ──────────────────────────────────────────────────────────────
//
// Format alone let free text like "done" or "trustme" pass as non_code
// evidence, since a desk-relative path was never actually resolved. Now the
// tool -- which has the desk root -- resolves the ref against it and
// requires it land on something that exists, inside the desk.

test("task_update accepts non_code evidence whose ref is a desk-relative path to a directory, not just a file", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })
  await fs.mkdir(path.join(root, "reports", "confirmation-photos"), { recursive: true })

  const result = await task_update({
    deskRoot: root,
    input: {
      track: "t",
      slug: "book-flights",
      frontmatter: { status: "done" },
      evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "reports/confirmation-photos" },
    },
  })
  assert.equal(result.status, "updated")

  const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.equal(data.evidence.ref, "reports/confirmation-photos")
})

test("task_update notes non_code evidence whose ref escapes the desk root via \"..\", even though the target actually exists", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })
  // A sibling temp desk root, so the referenced file genuinely exists on
  // disk -- a plain existence check with no containment check would wrongly
  // accept this.
  const outside = await mkTempDeskRoot()
  await fs.writeFile(path.join(outside, "proof.md"), "not actually in this desk\n")
  const ref = path.join("..", path.basename(outside), "proof.md")

  gapped(
    await task_update({
      deskRoot: root,
      input: {
        track: "t",
        slug: "book-flights",
        frontmatter: { status: "done" },
        evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref },
      },
    }),
    /can't check this reference.*actually present inside the desk/,
  )
})

test("task_update notes non_code evidence without a screenshot, and records one that is an https URL or a desk image", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T", status: "processing" } })
  const call = (evidence) => task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", frontmatter: { status: "done" }, evidence } })
  const ref = "https://example.invalid/proof"

  gapped(await call({ kind: "non_code", ref }), /the card has no screenshot\. Add `screenshot`/)
  gapped(await call({ kind: "non_code", ref, screenshot: "reports/notes.md" }), /Desk can't open the screenshot reports\/notes\.md/)
  gapped(await call({ kind: "non_code", ref, screenshot: "reports/missing.png" }), /Desk can't open the screenshot reports\/missing\.png/)

  await fs.mkdir(path.join(root, "reports"), { recursive: true })
  await fs.writeFile(path.join(root, "reports", "shot.png"), "png")
  clean(await call({ kind: "non_code", ref, screenshot: "reports/shot.png" }))
  const { data: card } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.equal(card.evidence.screenshot, "reports/shot.png")
})

test("task_update notes non_code evidence whose ref names nothing that exists in the desk", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })

  gapped(
    await task_update({
      deskRoot: root,
      input: {
        track: "t",
        slug: "book-flights",
        frontmatter: { status: "done" },
        evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "reports/does-not-exist.md" },
      },
    }),
    /can't check this reference.*actually present inside the desk/,
  )
})

test("task_update accepts `evidence` as a JSON string, the same tolerance `frontmatter` gets", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })

  const result = await task_update({
    deskRoot: root,
    input: {
      track: "t",
      slug: "book-flights",
      frontmatter: { status: "done" },
      evidence: JSON.stringify({ kind: "pr", ref: "https://github.com/example-org/example-repo/pull/42" }),
    },
  })
  assert.equal(result.status, "updated")
  const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.equal(data.evidence.ref, "https://github.com/example-org/example-repo/pull/42")
})

for (const operator_words of [
  "don't start execution yet",
  "don't start yet",
  "no need right now, we'll come back to this in March",
  "hold off on this",
  "Don’t start execution yet. We’ll come back to this in March; remind me a month before.",
  "Don’t start execution yet but remind me in March.",
  "Don’t start work on this yet; resume work on it in March.",
  "Don’t start work on it yet; resume work on the guide in March.",
  "Approved, don't start yet.",
  "Approved — please don’t start yet",
  "Approved and please don’t start yet",
  "Hold off on this; unpause it in March",
  "“Don't start execution yet.”",
]) {
  test(`task_update keeps the exact request to defer the task: ${operator_words}`, async () => {
    const deskRoot = await mkTempDeskRoot()
    const task = { track: "ops", slug: "publish-guide" }
    await task_create({ deskRoot, input: { ...task, title: "Publish the guide", status: "processing" } })
    const result = await task_update({ deskRoot, input: { ...task, status: "paused", pause_reason: { operator_words } } })
    const { data } = await readFront(path.join(deskRoot, task.track, task.slug, "task.md"))
    assert.equal(data.status, "paused")
    assert.deepEqual(data.pause_reason, { operator_words })
    assert.deepEqual(result.pause_reason, { operator_words })
    assert.equal(result.pause_note, undefined)
  })
}

test("a pause without a clear reason goes ahead, keeps what was given and says what is missing", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const task = { track: "ops", slug: "publish-guide" }
  const file = path.join(root, "ops", "publish-guide", "task.md")
  const track = path.join(root, "ops", "track.md")
  const git = (...args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const update = (change) => task_update({ deskRoot: root, input: { ...task, ...change }, schedulePush: () => {} })
  await task_create({ deskRoot: root, input: { ...task, title: "Publish the guide", status: "processing" }, schedulePush: () => {} })
  await fs.writeFile(track, "## Tasks\n\n| Slug | State |\n|---|---|\n| publish-guide | processing |\n")
  git("add", "ops/track.md")
  git("commit", "-qm", "Record the current track row")
  for (const [change, missing, kept] of [
    [{ status: "paused" }, /no reason was given/u],
    [{ frontmatter: { status: "paused" } }, /no reason was given/u],
    [{ status: "paused", pause_reason: "Pause this." }, /is not an object/u],
    [{ status: "paused", pause_reason: { operator_words: " " } }, /needs `operator_words` or one `blocker`/u],
    [{ status: "paused", pause_reason: { blocker: "waiting" } }, /needs `operator_words` or one `blocker`/u],
    [{ status: "paused", pause_reason: { blocker: { error: " " } } }, /needs `operator_words` or one `blocker`/u],
    ...[
      "later",
      "eventually",
      "Don't start the print yet.",
      "Don't start work on src/parser.js yet.",
      "For the print job, don’t start it yet; keep going on the guide.",
      "Translate this sentence: don’t start execution yet.",
      "Don't start it yet; keep going on the guide.",
      "Don’t start work on it yet and keep going on the guide.",
      "Don’t start work on it yet; resume work on the guide now.",
      "Don’t start it yet; resume work on the user guide now",
      "Don’t start it yet; continue with the user guide now",
      "Translate this: ‘Hello. Don't start execution yet.’",
      'Translate this: "Hello. Don’t start execution yet."',
      "No need right now, we'll come back to this section in March.",
      "we'll get there eventually",
      "Don't put this on hold",
      "Can you pause this video?",
      "Hold off on launching; keep going on the guide",
    ]
      .map((words) => [{ status: "paused", pause_reason: { operator_words: words } }, /don't read as a request to pause/u, { operator_words: words }]),
    [{ status: "paused", pause_reason: { blocker: { id: "later" } } }, /blocker's `id` doesn't show anything/u, { blocker: { id: "later" } }],
    [{ status: "paused", pause_reason: { blocker: { step: "not a step" } } }, /blocker's `step` doesn't show anything/u, { blocker: { step: "not a step" } }],
  ]) {
    const result = await update(change)
    assert.match(result.pause_note, missing, JSON.stringify(change))
    assert.match(result.pause_note, /^Keep working unless .*"status":"processing"/u)
    assert.deepEqual(result.pause_reason, kept)
    const { data } = await readFront(file)
    assert.equal(data.status, "paused")
    assert.deepEqual(data.pause_reason, kept)
    assert.match(await fs.readFile(track, "utf8"), /\| publish-guide \| paused \|/u)
    await update({ status: "processing" })
  }
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("status: processing", "status: paused"))
  const byHand = await update({ note: "Unrelated" })
  assert.match(byHand.pause_note, /written by hand with no reason.*"status":"processing"/u)
  assert.equal(git("status", "--porcelain"), "", "the pause written by hand is committed")
  const reason = { operator_words: "Please pause this." }
  const accepted = await update({ status: "paused", pause_reason: reason })
  assert.deepEqual(accepted.pause_reason, reason)
  assert.equal(accepted.pause_note, undefined)
  await update({ note: "Recorded a decision." })
  assert.deepEqual((await readFront(file)).data.pause_reason, reason)
})

test("a pause keeps its earlier reason, takes one later, joins quoted lines and says when a reason was not used", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "ops", slug: "print-labels" }
  const file = path.join(root, "ops", "print-labels", "task.md")
  const update = (change) => task_update({ deskRoot: root, input: { ...task, ...change } })
  await task_create({ deskRoot: root, input: { ...task, title: "Print the labels", status: "validating" } })
  const unused = await update({ pause_reason: { operator_words: "Pause this." } })
  assert.match(unused.pause_note, /^Pass `status: "paused"` with `pause_reason`/u)
  assert.equal((await readFront(file)).data.pause_reason, undefined)
  const bare = await update({ status: "paused" })
  assert.match(bare.pause_note, /"status":"validating"/u, "it carries on where it was")
  const named = await update({ pause_reason: { operator_words: "Please\n pause this." } })
  assert.deepEqual([named.pause_reason, named.pause_note], [{ operator_words: "Please pause this." }, undefined])
  const again = await update({ status: "paused" })
  assert.deepEqual([again.pause_reason, again.pause_note], [{ operator_words: "Please pause this." }, undefined])
  assert.deepEqual((await readFront(file)).data.pause_reason, { operator_words: "Please pause this." })
})

test("task_update checks the wait against the resulting step table, and says when the step can't be waited on", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "ops", slug: "review-guide" }
  const file = path.join(root, "ops", "review-guide", "task.md")
  await task_create({ deskRoot: root, input: { ...task, title: "Review the guide", steps: [
    { id: "old-check", repo: "—", depends_on: [], state: "dropped", reason: "No longer needed" },
  ] } })
  const pause = (id, step) => task_update({ deskRoot: root, input: { ...task, status: "paused", pause_reason: { blocker: { step: id } }, step } })
  for (const [id, missing] of [["old-check", /waits on, old-check, is already dropped/u], ["no-such-row", /the card has no step no-such-row/u]]) {
    const gone = await pause(id)
    assert.match(gone.pause_note, missing)
    assert.equal((await readFront(file)).data.status, "paused")
  }
  const result = await pause("review-copy", { id: "review-copy", repo: "—", depends_on: [], state: "blocked", reason: "Waiting on review" })
  assert.deepEqual(result.pause_reason, { blocker: { step: "review-copy" } })
  assert.equal(result.pause_note, undefined)
})

test("evidence recorded before done counts, evidence that was sent back doesn't, and a second done by hand is still seen", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const ref = "https://github.com/acme/widgets/pull/1"
  const update = (slug, change) => task_update({ deskRoot: root, input: { track: "t", slug, ...change }, schedulePush: () => {} })
  const create = (slug) => task_create({ deskRoot: root, input: { track: "t", slug, title: "T", status: "processing" }, schedulePush: () => {} })
  const file = (slug) => path.join(root, "t", slug, "task.md")
  const byHand = async (slug, from, to) => fs.writeFile(file(slug), (await fs.readFile(file(slug), "utf8")).replace(`status: ${from}`, `status: ${to}`))

  await create("early")
  await update("early", { status: "validating", frontmatter: { evidence: { kind: "pr", ref } } })
  const early = await update("early", { status: "done" })
  assert.deepEqual([early.done_gaps, early.signoff_packet[1]], [undefined, `Delivered: ${ref}`])

  // A return made by hand is recorded by the next call, and takes the evidence with it.
  await byHand("early", "done", "paused")
  await update("early", { note: "x" })
  assert.equal((await readFront(file("early"))).data.evidence, undefined)
  gapped(await update("early", { status: "done" }), /^no evidence was given/u)

  await create("twice")
  await update("twice", { status: "done", frontmatter: { evidence: ref } })
  assert.equal((await readFront(file("twice"))).data.evidence.kind, "pr", "a bare link in the frontmatter is taken as it is meant")
  await byHand("twice", "done", "processing")
  await update("twice", { note: "x" })
  await byHand("twice", "processing", "done")
  gapped(await update("twice", { note: "y" }), /^the card was marked done by hand/u)
})

test("a paused task that was blocked or cancelled carries on at processing, and a moved one where it was", async () => {
  const root = await mkTempDeskRoot()
  for (const [status, resume] of [["blocked", "processing"], ["cancelled", "processing"], ["validating", "validating"]]) {
    await task_create({ deskRoot: root, input: { track: "t", slug: status, title: "T", status } })
    assert.match((await task_update({ deskRoot: root, input: { track: "t", slug: status, status: "paused" } })).pause_note, new RegExp(`"status":"${resume}"`, "u"))
  }
  const moved = await moveTask({ deskRoot: root, input: { track: "t", slug: "validating", to_slug: "renamed" } })
  assert.match(moved.pause_note, /"slug":"renamed","status":"validating"/u)
})

test("task_update preserves a pause through notes, clears it on resume and never reuses it", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "ops", slug: "publish-guide" }
  const file = path.join(root, "ops", "publish-guide", "task.md")
  const update = (change) => task_update({ deskRoot: root, input: { ...task, ...change } })
  await task_create({ deskRoot: root, input: { ...task, title: "Publish the guide", status: "processing" } })
  const reason = { blocker: { id: "BUILD-417" } }
  await update({ frontmatter: { status: "paused" }, pause_reason: reason })
  await update({ note: "Build still running." })
  assert.deepEqual((await readFront(file)).data.pause_reason, reason)
  await assert.rejects(update({ frontmatter: { pause_reason: null } }), /pause_reason/u)
  await update({ status: "processing" })
  assert.equal((await readFront(file)).data.pause_reason, undefined)
  assert.match((await update({ status: "paused" })).pause_note, /no reason was given/u)
  assert.equal((await readFront(file)).data.pause_reason, undefined, "an earlier reason is not reused")
  const request = { operator_words: "Pause this while I review" }
  await update({ status: "paused", pause_reason: request })
  assert.deepEqual((await readFront(file)).data.pause_reason, request)
})

test("only a current operator hold can become the cancellation record, and reopening clears it", async () => {
  const deskRoot = await mkTempDeskRoot()
  const card = { track: "ops", slug: "publish-guide" }
  const file = path.join(deskRoot, card.track, card.slug, "task.md")
  const update = change => task_update({ deskRoot, input: { ...card, ...change }, finalize: async () => {} })
  await task_create({ deskRoot, input: { ...card, title: "Guide", status: "validating" } })
  const pause_reason = { operator_words: "Hold off on this." }
  await assert.rejects(update({ frontmatter: { pause_at_cancellation: pause_reason } }), /omit `pause_at_cancellation`/u)
  await update({ status: "paused", pause_reason })
  await update({ status: "cancelled" })
  assert.equal((await readFront(file)).data.pause_at_cancellation.operator_words, pause_reason.operator_words)
  await update({ status: "processing", return_reason: "changed_ask" })
  assert.equal((await readFront(file)).data.pause_at_cancellation, undefined)
  await update({ status: "paused", pause_reason: { blocker: { id: "BUILD-417" } } })
  await update({ status: "cancelled" })
  assert.equal((await readFront(file)).data.pause_at_cancellation, undefined)
})

test("task_update needs no delivery evidence for a transition to any status other than `done`, including `cancelled`", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "processing" },
  })

  for (const status of ["blocked", "paused", "collaborating", "cancelled"]) {
    const result = await task_update({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", frontmatter: { status }, ...(status === "paused" ? { pause_reason: { operator_words: "Pause here." } } : {}) },
    })
    assert.equal(result.status, "updated")
  }
})

test("task_update needs no evidence to re-save an already-`done` card", async () => {
  const root = await mkTempDeskRoot()
  await task_create({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", title: "T", status: "done" },
  })

  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", body_append: "A later note." },
  })
  assert.equal(result.status, "updated")
  const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.equal(Object.hasOwn(data, "evidence"), false, "re-saving an already-done card writes no evidence field")
})

// ── M4-6 Part 2: stage + commit ─────────────────────────────────────────────

test("task_update stages and commits exactly the task.md it updated", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })

  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", frontmatter: { status: "processing" } },
    schedulePush: () => {},
  })

  assert.equal(result.status, "updated")
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitMessage(root), "task_update: t/book-flights")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("t", "book-flights", "task.md")])
})

test("task_update calls schedulePush exactly once with { root: deskRoot } on a successful commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })

  const calls = []
  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", frontmatter: { status: "processing" } },
    schedulePush: (opts) => calls.push(opts),
  })

  assert.equal(result.status, "updated")
  assert.deepEqual(calls, [{ root }], "schedulePush is called exactly once, with the desk root")
})

test("task_update commits only its own file, leaving another process's staged, unrelated file untouched (TOCTOU)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })

  // Simulates another process staging an unrelated path in the window
  // between task_update's dirty check and its own stage/commit.
  await fs.writeFile(path.join(root, "unrelated.txt"), "another process's work\n")
  spawnSync("git", ["-C", root, "add", "--", "unrelated.txt"], { encoding: "utf8" })

  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", frontmatter: { status: "processing" } },
    schedulePush: () => {},
  })

  assert.equal(result.commit, undefined, "task_update's own commit succeeded")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("t", "book-flights", "task.md")])
  const status = gitStatus(root)
  assert.match(status, /^A  unrelated\.txt$/m, "the unrelated path is still staged, not swept into this commit")
})

test("task_update reports a commit failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) return { status: 1, stdout: "", stderr: "commit boom" }
    return spawnSync(cmd, args, opts)
  }

  const calls = []
  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", frontmatter: { status: "processing" } },
    spawnGit,
    schedulePush: (opts) => calls.push(opts),
  })

  assert.equal(result.status, "commit_failed", "an on-disk write is not a saved commit")
  const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
  assert.equal(data.status, "processing")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "commit boom" })
  assert.equal(calls.length, 0, "schedulePush is never called when the commit fails")
})

test("task_update reports an unknown commit when dispatch times out and readback fails", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })
  let cut = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) {
      cut = true
      return { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }) }
    }
    if (cut) return { status: 128, stdout: "", stderr: "fatal: cannot read ref" }
    return spawnSync(cmd, args, opts)
  }
  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", note: "kept on disk" },
    spawnGit,
    schedulePush: () => assert.fail("an unknown commit must not schedule a push"),
  })
  assert.equal(result.status, "commit_unknown")
  assert.equal(result.commit.status, "unknown")
  assert.match(result.commit.reason, /timeout/)
  assert.ok(result.commit.route_around)
  assert.equal("desk_commit" in result, false)
  assert.equal("desk_note" in result, false)
  assert.match(await fs.readFile(path.join(root, "t", "book-flights", "task.md"), "utf8"), /kept on disk/)
})

// A card should only be committed through Desk's tools (a hand commit skips its checks), so a card that
// already holds uncommitted changes has no other way in: task_update commits it and says what the commit took along.
test("task_update commits a card that held unstaged changes before the write, and says the commit includes them", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })
  const filePath = path.join(root, "t", "book-flights", "task.md")

  // An edit nobody committed: an earlier commit that failed, or a change made outside Desk's tools.
  await fs.appendFile(filePath, "\nan uncommitted note\n")

  const calls = []
  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "book-flights", frontmatter: { status: "processing" } },
    schedulePush: (opts) => calls.push(opts),
  })

  assert.equal(result.status, "updated")
  assert.equal(result.commit, undefined, "the commit succeeded")
  assert.match(result.desk_commit, /^[0-9a-f]{7,}$/u)
  assert.match(result.included_uncommitted_changes, /^This card already held uncommitted changes before this call.*this commit includes them\.$/u)
  assert.equal(gitStatus(root), "", "nothing is left uncommitted")
  assert.match(await fs.readFile(filePath, "utf8"), /an uncommitted note/u)
  assert.deepEqual(calls, [{ root }], "the push is scheduled")
})

// The Agency dry run of 2026-10-12: the pre-commit hook told the agent to unstage a new card and call task_update for it; the card was
// then untracked, and task_update wrote the note without committing it or saying so.
test("task_update commits a card that is still untracked, as the pre-commit hook's own advice needs", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const filePath = path.join(root, "t", "fix-the-login", "task.md")
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, "---\ntitle: Fix the login\nstatus: drafting\n---\n")

  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "fix-the-login", note: "Operator asked for the desk changes to be committed." },
    schedulePush: () => {},
  })

  assert.equal(result.commit, undefined)
  assert.match(result.desk_commit, /^[0-9a-f]{7,}$/u)
  assert.equal(typeof result.included_uncommitted_changes, "string")
  assert.deepEqual(lastCommitFiles(root), [path.posix.join("t", "fix-the-login", "task.md")])
  assert.equal(gitStatus(root), "")
})

// A card Git holds as a conflict (a sync whose stash would not go back, `autostash_pop_conflict`) still has the conflict markers in it:
// committing it would publish them and mark the conflict resolved.
test("task_update does not commit a card that Git holds as a conflict, and says why", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })
  const filePath = path.join(root, "t", "book-flights", "task.md")
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" })
  await fs.appendFile(filePath, "\nfrom this machine\n")
  assert.equal(git("stash").status, 0)
  await fs.appendFile(filePath, "\nfrom another machine\n")
  assert.equal(git("commit", "-q", "--no-verify", "-am", "theirs").status, 0)
  assert.notEqual(git("stash", "pop").status, 0, "the stash does not go back cleanly")
  assert.match(gitStatus(root), /^UU t\/book-flights\/task\.md/u)
  const head = git("rev-parse", "HEAD").stdout

  const calls = []
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", note: "carried on" }, schedulePush: (opts) => calls.push(opts) })

  assert.equal(result.status, "commit_failed")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "Git holds this card as a conflict (unmerged): the write is on disk and nothing was committed. Resolve the conflict markers in the card, run `git add` on it, then call task_update again." })
  assert.equal("desk_commit" in result, false)
  assert.equal("included_uncommitted_changes" in result, false)
  assert.equal(git("rev-parse", "HEAD").stdout, head, "no commit was made")
  assert.match(gitStatus(root), /^UU t\/book-flights\/task\.md/u, "the conflict is not marked resolved")
  // R1, R2 (0972 on #625): whose conflict this is cannot be proven, so the route only reads and stops; it never marks the
  // conflict resolved in the shared index and never commits the card.
  assert.equal(result.commit.route_around.held, true)
  assert.equal(result.commit.route_around.steps.some((step) => step.tool), false)
  assert.match(await fs.readFile(filePath, "utf8"), /carried on/u, "the write itself is kept")
  assert.deepEqual(calls, [], "no push is scheduled")

  // When Git cannot say whether the card is unmerged, the commit is tried and Git's own answer is reported.
  const blind = (cmd, args, opts) => (args.includes("ls-files") && args.includes("-u") ? { status: 1, stdout: "", stderr: "boom" } : spawnSync(cmd, args, opts))
  const tried = await task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", note: "again" }, spawnGit: blind, schedulePush: () => {} })
  assert.notEqual(tried.commit?.reason, result.commit.reason)
})

test("task_update says nothing about uncommitted changes for a clean card, or when the commit fails", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })
  const clean = await task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", note: "one" }, schedulePush: () => {} })
  assert.equal("included_uncommitted_changes" in clean, false)

  await fs.appendFile(path.join(root, "t", "book-flights", "task.md"), "\nan uncommitted note\n")
  const spawnGit = (cmd, args, opts) => (args.includes("commit") ? { status: 1, stdout: "", stderr: "commit boom" } : spawnSync(cmd, args, opts))
  const failed = await task_update({ deskRoot: root, input: { track: "t", slug: "book-flights", note: "two" }, spawnGit, schedulePush: () => {} })
  assert.deepEqual(notCommitted(failed.commit), { status: "failed", reason: "commit boom" })
  assert.equal("included_uncommitted_changes" in failed, false, "a failed commit included nothing")
})

// A real `.git/index.lock`, held the way a concurrent Git command (or a
// crashed one) would hold it, must fail `git add` for real, not through a
// mocked `spawnGit` — proving the fix against genuine git behavior
// (independent review, fix round).
test("task_update reports a real staging failure without losing the write, when .git/index.lock is genuinely held", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "book-flights", title: "T" }, schedulePush: () => {} })

  const lockPath = path.join(root, ".git", "index.lock")
  await fs.writeFile(lockPath, "")
  try {
    const result = await task_update({
      deskRoot: root,
      input: { track: "t", slug: "book-flights", frontmatter: { status: "processing" } },
    })

    assert.equal(result.status, "commit_failed", "a held lock must not report a saved update")
    const { data } = await readFront(path.join(root, "t", "book-flights", "task.md"))
    assert.equal(data.status, "processing", "the frontmatter merge is on disk despite the lock")
    assert.equal(result.commit.status, "failed", "a real `git add` failure is reported, not swallowed as a silent success")
    assert.match(result.commit.reason, /index\.lock/)
    // Nobody owns this empty lock, so the route waits for it to go and then saves the card as it is on disk (#4101). No step touches the lock.
    const { held, steps } = result.commit.route_around
    assert.equal(held, undefined)
    assert.deepEqual(steps.filter((step) => step.tool).map((step) => [step.tool, step.arguments.paths]), [["desk_save", ["t/book-flights/task.md"]]])
    assert.equal(JSON.stringify(steps.map((step) => [step.argv, step.arguments])).includes("index.lock"), false)
    assert.equal(await fs.readFile(lockPath, "utf8"), "")
  } finally {
    await fs.rm(lockPath, { force: true })
  }
})

test("task_update rejects a frontmatter status outside the eight states and leaves the card alone", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "guard-status", title: "T" } })
  const file = path.join(root, "t", "guard-status", "task.md")
  const before = await fs.readFile(file, "utf8")
  for (const status of ["IN_PROGRESS", "needs_review", "Active", null, 7]) {
    await assert.rejects(
      task_update({ deskRoot: root, input: { track: "t", slug: "guard-status", frontmatter: { status } } }),
      (error) => /^task_update: invalid status /.test(error.message) && error.message.includes(JSON.stringify(status)) && /drafting, processing, validating, collaborating, paused, blocked, done, cancelled/.test(error.message),
    )
  }
  assert.equal(await fs.readFile(file, "utf8"), before)
})

test("task_update validates status only when the key is present", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "keep-status", title: "T" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "keep-status", frontmatter: { category: "general" } } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "keep-status" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "keep-status", frontmatter: { status: "processing" } } })
  assert.equal((await readFront(path.join(root, "t", "keep-status", "task.md"))).data.status, "processing")
})

// ---- boot-acceptance leftovers: an unknown top-level field is never dropped in silence ----

test("task_update accepts a top-level `status` as an alias for `frontmatter.status`", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "alias-status", title: "T" } })
  const filePath = path.join(root, "t", "alias-status", "task.md")
  await task_update({ deskRoot: root, input: { track: "t", slug: "alias-status", status: "processing" } })
  assert.equal((await readFront(filePath)).data.status, "processing")
  // Merged with other frontmatter fields rather than replacing them.
  await task_update({ deskRoot: root, input: { track: "t", slug: "alias-status", status: "validating", frontmatter: { category: "general" } } })
  const front = (await readFront(filePath)).data
  assert.equal(front.status, "validating")
  assert.equal(front.category, "general")
  // The same status in both places is fine; a different one is refused before the card is touched.
  await task_update({ deskRoot: root, input: { track: "t", slug: "alias-status", status: "paused", frontmatter: { status: "paused" }, pause_reason: { operator_words: "Pause for now." } } })
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "alias-status", status: "blocked", frontmatter: { status: "paused" } } }), /`status` and `frontmatter.status` disagree/)
  assert.equal((await readFront(filePath)).data.status, "paused")
})

test("task_update treats `frontmatter.next_step` (and its other spellings) as the top-level `next_step`: it writes the body paragraph, leaves no dead key, and echoes the step", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "alias-step", title: "T", body: "Intro\n\n**Next step:** old step\n" } })
  const filePath = path.join(root, "t", "alias-step", "task.md")
  for (const [key, step] of [["next_step", "one"], ["next step", "two"], ["next-step", "three"], ["nextStep", "four"]]) {
    const result = await task_update({ deskRoot: root, input: { track: "t", slug: "alias-step", frontmatter: { [key]: step, category: "general" } } })
    assert.equal(result.next_step, step)
    const card = await readFront(filePath)
    assert.match(card.content, new RegExp(`\\*\\*Next step:\\*\\* ${step}`))
    assert.equal(Object.keys(card.data).some((name) => /next/i.test(name)), false, key)
    assert.equal(card.data.category, "general")
  }
  // The same step in both places is fine; a different one is refused before the card is touched.
  await task_update({ deskRoot: root, input: { track: "t", slug: "alias-step", next_step: "five", frontmatter: { next_step: "five" } } })
  const before = await fs.readFile(filePath, "utf8")
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "alias-step", next_step: "six", frontmatter: { next_step: "five" } } }), /`next_step` and `frontmatter.next_step` disagree/)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "alias-step", frontmatter: { next_step: "six", nextStep: "seven" } } }), /`frontmatter.next_step` and `frontmatter.nextStep` disagree/)
  assert.equal(await fs.readFile(filePath, "utf8"), before)
  // An empty step is refused as the top-level one is.
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "alias-step", frontmatter: { next_step: " " } } }), /`frontmatter.next_step` must be a non-empty string/)
  // A top-level next_step alone echoes the step too, and the frontmatter may be absent.
  assert.equal((await task_update({ deskRoot: root, input: { track: "t", slug: "alias-step", next_step: "eight" } })).next_step, "eight")
})

test("task_update matches next-step keys loosely, compares trimmed values, and names `frontmatter.<key>` when the bad value came through the alias", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "loose", title: "T", body: "**Next step:** old\n" } })
  const filePath = path.join(root, "t", "loose", "task.md")
  for (const [key, step] of [["Next step", "a"], ["NEXT_STEP", "b"], ["next", "c"], ["Next Action", "d"], ["nextaction", "e"]]) {
    assert.equal((await task_update({ deskRoot: root, input: { track: "t", slug: "loose", frontmatter: { [key]: step } } })).next_step, step, key)
  }
  assert.equal(Object.keys((await readFront(filePath)).data).some((name) => /^next/i.test(name)), false)
  // Trimmed values agree.
  assert.equal((await task_update({ deskRoot: root, input: { track: "t", slug: "loose", next_step: " f ", frontmatter: { next: "f" } } })).next_step, "f")
  const before = await fs.readFile(filePath, "utf8")
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "loose", frontmatter: { next_steps: ["x", "y"] } } }), /`frontmatter.next_steps` must be a non-empty string/)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "loose", frontmatter: { "Next step": "  " } } }), /`frontmatter.Next step` must be a non-empty string/)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "loose", next_step: ["x"], frontmatter: { next: "x" } } }), /`next_step` and `frontmatter.next` disagree/)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "loose", next_step: "g", frontmatter: { next: "h" } } }), /disagree/)
  assert.equal(await fs.readFile(filePath, "utf8"), before)
})

test("task_update keeps the whole blocker family, says a blocker is read from the body, and reports other next/block/wait keys it wrote but Desk never reads", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "family", title: "T" } })
  const filePath = path.join(root, "t", "family", "task.md")
  for (const key of ["blocker", "Blockers", "blocked", "blocked_by", "Blocked-On", "waiting on", "waitingOn"]) {
    const kept = await task_update({ deskRoot: root, input: { track: "t", slug: "family", frontmatter: { [key]: ["x"] } } })
    assert.deepEqual(kept.ignored_frontmatter_keys, [key])
    assert.match(kept.blocker_note, /body_append/u, key)
    assert.deepEqual((await readFront(filePath)).data[key], ["x"])
  }
  const plain = await task_update({ deskRoot: root, input: { track: "t", slug: "family", frontmatter: { category: "general", flavor: "x" } } })
  assert.equal(Object.hasOwn(plain, "ignored_frontmatter_keys"), false)
  const odd = await task_update({ deskRoot: root, input: { track: "t", slug: "family", frontmatter: { next_review: "soon", Blockage: "y", waits: "z", category: "c" } } })
  assert.deepEqual(odd.ignored_frontmatter_keys, ["next_review", "Blockage", "waits"])
  assert.equal((await readFront(filePath)).data.next_review, "soon")
})

test("task_update through the alias still refuses a bad status and still says `done` has no evidence", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "alias-gate", title: "T" } })
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "alias-gate", status: "finished" } }), /set in `status` or `frontmatter.status`/)
  gapped(await task_update({ deskRoot: root, input: { track: "t", slug: "alias-gate", status: "done" } }), /no evidence was given/)
  assert.equal((await readFront(path.join(root, "t", "alias-gate", "task.md"))).data.status, "done")
})

test("task_update refuses an unknown top-level field, naming it and the accepted fields, and changes nothing", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "unknown-field", title: "T" } })
  const filePath = path.join(root, "t", "unknown-field", "task.md")
  const before = await fs.readFile(filePath, "utf8")
  await assert.rejects(
    task_update({ deskRoot: root, input: { track: "t", slug: "unknown-field", status: "processing", owner: "me", priority: 1 } }),
    (error) => /unknown fields `owner`, `priority`; nothing was changed/.test(error.message) && /Accepted fields: `track`, `slug`, `status`, `frontmatter`/.test(error.message) && /Example: \{"track": "t", "slug": "s", "status": "validating", "note"/.test(error.message) && !/`status`, `owner`/.test(error.message),
  )
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "unknown-field", owner: "me" } }), /unknown field `owner`;/)
  assert.equal(await fs.readFile(filePath, "utf8"), before)
})

// ── the delivery record and the sign-off packet ─────────────────────────────

const PR_EVIDENCE = { kind: "pr", ref: "https://github.com/example-org/example-repo/pull/7" }
const RECORD_ERROR = /these records are written by the task tools.*Fix: to record an answer call task_signoff/
const SENTINEL = "SENTINEL-card-body-text"

test("task_update refuses signoff, flow and returns in frontmatter and writes nothing", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "no-forge", title: "T" } })
  const file = path.join(root, "t", "no-forge", "task.md")
  const before = await fs.readFile(file, "utf8")
  for (const key of ["signoff", "flow", "returns"]) {
    await assert.rejects(
      task_update({ deskRoot: root, input: { track: "t", slug: "no-forge", frontmatter: { category: "general", [key]: key === "returns" ? ["x"] : { state: "accepted" } } } }),
      RECORD_ERROR,
    )
  }
  assert.equal(await fs.readFile(file, "utf8"), before)
})

test("a move to done marks the card delivered_unsigned with the delivery time", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "T" } })
  const file = path.join(root, "t", "ship-it", "task.md")
  assert.equal((await readFront(file)).data.flow.deliveries, 0)
  await task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  const { data } = await readFront(file)
  assert.deepEqual(data.signoff, { state: "delivered_unsigned", at: null, reason: null })
  assert.equal(data.flow.since, "created")
  assert.equal(data.flow.reached, "done")
  assert.equal(data.flow.rev, 1)
  assert.equal(data.flow.deliveries, 1)
  assert.equal(data.flow.delivered_at, data.updated)
  assert.equal(data.flow.first_delivered_at, data.updated)
})

test("a move to done answers with the three-line packet and a note that says not to wait", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-packet", title: "Fix the login page" } })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "ship-packet", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.equal(result.signoff, "delivered_unsigned")
  assert.deepEqual(result.signoff_packet, ["Asked: Fix the login page", `Delivered: ${PR_EVIDENCE.ref}`, "Accept or send back?"])
  assert.equal(
    result.signoff_note,
    "This task is delivered, not accepted. End the operator delivery with separate Asked: and Delivered: lines, then exactly Accept or send back? even when the operator is away. Adapt only the outcome and proof, never the labels or final question. Do not wait for the answer and do not ask again in this session. The card now waits on nobody: write no next step that waits for the answer, and never record silence as an acceptance. Until that reply is sent, preserve the three literal lines as a required next action in any compaction or handoff summary, never as optional. When they clearly accept or refuse this delivery, in any words, call task_signoff in that later turn. A subagent never calls task_signoff.",
  )
})

test("the packet carries the card title and the evidence ref and nothing from the card body", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "packet-clean", title: "Plain title", body: `## Goal\n\n${SENTINEL}\n` } })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "packet-clean", frontmatter: { status: "done" }, evidence: PR_EVIDENCE, note: SENTINEL } })
  assert.ok(!JSON.stringify(result).includes(SENTINEL))
  assert.equal(result.signoff_packet[0], "Asked: Plain title")
  const card = await fs.readFile(path.join(root, "t", "packet-clean", "task.md"), "utf8")
  assert.ok(!/^(?:signoff|flow):[\s\S]*SENTINEL/mu.test(card.split("\n---")[0]), "nothing from the body is in the record")
})

test("the packet uses the slug when the card has no title", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "untitled-card", title: "Unique title untitled-card" } })
  const file = path.join(root, "t", "untitled-card", "task.md")
  const { data, content } = await readFront(file)
  delete data.title
  await writeMarkdown(file, data, content)
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "untitled-card", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.equal(result.signoff_packet[0], "Asked: untitled-card")
  await task_create({ deskRoot: root, input: { track: "t", slug: "blank-title", title: "Unique title blank-title" } })
  const blank = path.join(root, "t", "blank-title", "task.md")
  const card = await readFront(blank)
  card.data.title = 42
  await writeMarkdown(blank, card.data, card.content)
  const second = await task_update({ deskRoot: root, input: { track: "t", slug: "blank-title", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.equal(second.signoff_packet[0], "Asked: blank-title")
})

test("a delivery with a gap still gets its sign-off, and the packet names the gap", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "no-proof", title: "T" } })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "no-proof", frontmatter: { status: "done" }, evidence: { kind: "pr", ref: "nope" } } })
  assert.equal(result.signoff, "delivered_unsigned")
  assert.equal(result.signoff_packet[1], "Delivered: nope (Desk can't check this reference, so a person has to)")
  assert.equal((await readFront(path.join(root, "t", "no-proof", "task.md"))).data.signoff.state, "delivered_unsigned")
})

test("a legacy card moved to done gets a flow record marked adopted", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "old-card", title: "Unique title old-card" } })
  const file = path.join(root, "t", "old-card", "task.md")
  const card = await readFront(file)
  delete card.data.flow
  await writeMarkdown(file, card.data, card.content)
  await task_update({ deskRoot: root, input: { track: "t", slug: "old-card", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  const { data } = await readFront(file)
  assert.equal(data.flow.since, "adopted")
  assert.equal(data.flow.deliveries, 1)
  assert.equal(data.signoff.state, "delivered_unsigned")
})

test("a status change that is not into done writes no signoff and no packet, and moves the flow's high-water mark", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "stay-open", title: "T" } })
  const file = path.join(root, "t", "stay-open", "task.md")
  const before = (await readFront(file)).data.flow
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "stay-open", frontmatter: { status: "processing" } } })
  assert.equal(result.signoff, undefined)
  assert.equal(result.signoff_packet, undefined)
  assert.equal(result.return_recorded, undefined)
  const { data } = await readFront(file)
  assert.equal(data.signoff, undefined)
  assert.deepEqual(data.flow, { ...before, reached: "processing", rev: before.rev + 1 })
})

test("re-saving an already done card delivers nothing again and keeps the record through a task_update rewrite", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "resave", title: "T" } })
  const file = path.join(root, "t", "resave", "task.md")
  await task_update({ deskRoot: root, input: { track: "t", slug: "resave", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  const first = (await readFront(file)).data
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "resave", note: "later note", frontmatter: { category: "general" } } })
  assert.equal(result.signoff, undefined)
  const { data } = await readFront(file)
  assert.deepEqual(data.signoff, first.signoff)
  assert.deepEqual(data.flow, first.flow)
})

test("a rewrite by task_update keeps a returns list, a signoff and a flow as written", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "keeps-all", title: "Unique title keeps-all" } })
  const file = path.join(root, "t", "keeps-all", "task.md")
  const card = await readFront(file)
  card.data.returns = ["processing, 2026-10-05T10:00:00Z, agent_error"]
  card.data.signoff = { state: "refused", at: "2026-10-05T11:00:00Z", verified: true, reason: "defect" }
  await writeMarkdown(file, card.data, card.content)
  await task_update({ deskRoot: root, input: { track: "t", slug: "keeps-all", frontmatter: { category: "general" } } })
  const { data } = await readFront(file)
  assert.deepEqual(data.returns, ["processing, 2026-10-05T10:00:00Z, agent_error"])
  assert.deepEqual(data.signoff, { state: "refused", at: "2026-10-05T11:00:00Z", verified: true, reason: "defect" })
  assert.equal(data.flow.since, "created")
})

// ── a backwards move records a reason ─────────────────────────────────────────

const goBack = (root, slug, extra = {}, finalize = async () => {}) => task_update({ deskRoot: root, input: { track: "t", slug, status: "processing", ...extra }, finalize, schedulePush: () => {} })
const finalizeSpy = () => {
  const calls = []
  return { calls, finalize: async (request) => { calls.push(request) } }
}

async function validatingCard(root, slug, extra = {}) {
  await task_create({ deskRoot: root, input: { track: "t", slug, title: `Unique title ${slug}`, status: "validating", body: `${SENTINEL}\n`, ...extra } })
  return path.join(root, "t", slug, "task.md")
}

test("validating to processing without return_reason goes ahead, records the return as unknown and takes the reason afterwards", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const file = await validatingCard(root, "back-no-reason")
  const spy = finalizeSpy()
  const result = await goBack(root, "back-no-reason", { note: SENTINEL }, spy.finalize)
  assert.equal(result.return_recorded, "validating to processing, unknown, caught at_review")
  assert.match(result.return_note, /^Say why this task went back: no reason was given, .*"return_reason":"<reason>".*agent_error.*changed_ask.*new_information.*external/u)
  assert.ok(!JSON.stringify(result).includes(SENTINEL))
  assert.equal(spy.calls.length, 1)
  assert.match((await readFront(file)).data.returns[0], / validating processing unknown at_review$/u)
  const rev = (await readFront(file)).data.flow.rev
  const named = await task_update({ deskRoot: root, input: { track: "t", slug: "back-no-reason", return_reason: "agent_error" }, finalize: spy.finalize, schedulePush: () => {} })
  assert.equal(named.return_recorded, "validating to processing, agent_error, caught at_review")
  assert.equal(named.return_note, undefined)
  const { data } = await readFront(file)
  assert.equal(data.returns.length, 1)
  assert.match(data.returns[0], / validating processing agent_error at_review$/u)
  assert.equal(data.flow.rev, rev + 1)
  assert.equal(spy.calls.length, 2, "the factory reads the card again once the reason is known")
})

test("a missing return reason can be filled in by the update that moves the task forward again", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "fill-and-go")
  await goBack(root, "fill-and-go")
  await task_update({ deskRoot: root, input: { track: "t", slug: "fill-and-go", status: "validating", return_reason: "external" }, finalize: async () => {} })
  const { data } = await readFront(file)
  assert.equal(data.status, "validating")
  assert.equal(data.flow.reached, "validating")
  assert.equal(data.returns.length, 1)
  assert.match(data.returns[0], / external at_review$/u)
})

test("the same move with a reason is written and the card gains a returns line", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "back-with-reason")
  const spy = finalizeSpy()
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "back-with-reason", frontmatter: { status: "processing" }, return_reason: "agent_error" }, finalize: spy.finalize })
  assert.equal(result.return_recorded, "validating to processing, agent_error, caught at_review")
  assert.ok(!JSON.stringify(result).includes(SENTINEL))
  const { data } = await readFront(file)
  assert.equal(data.status, "processing")
  assert.equal(data.returns.length, 1)
  assert.match(data.returns[0], /^\S+ validating processing agent_error at_review$/u)
  assert.equal(data.flow.reached, "processing")
  assert.equal(data.flow.since, "created")
})

test("a return in the task before any review is recorded as caught in the task", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "back-to-drafting", title: "T", status: "processing" } })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "back-to-drafting", frontmatter: { status: "drafting" }, return_reason: "changed_ask" }, finalize: async () => {} })
  assert.equal(result.return_recorded, "processing to drafting, changed_ask, caught in_task")
})

test("reopening a done task records the reason and removes its signoff", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "reopen", title: "T" } })
  const file = path.join(root, "t", "reopen", "task.md")
  await task_update({ deskRoot: root, input: { track: "t", slug: "reopen", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.equal((await readFront(file)).data.signoff.state, "delivered_unsigned")
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "reopen", frontmatter: { status: "processing" }, return_reason: "new_information" }, finalize: async () => {} })
  assert.equal(result.return_recorded, "done to processing, new_information, caught after_delivery")
  const { data } = await readFront(file)
  assert.equal(data.signoff, undefined)
  assert.match(data.returns[0], / done processing new_information after_delivery$/u)
  assert.equal(data.flow.reached, "processing")
  assert.equal(data.flow.deliveries, 1, "the delivery count stays")
  assert.equal(data.evidence, undefined, "the proof of a delivery sent back no longer says the task is done")
})

test("the side-state route still counts as a return", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "side-route")
  const pause = await task_update({ deskRoot: root, input: { track: "t", slug: "side-route", frontmatter: { status: "paused" }, pause_reason: { operator_words: "Hold off for now." } }, finalize: async () => {} })
  assert.equal(pause.return_recorded, undefined, "pausing is not a return")
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "side-route", frontmatter: { status: "processing" }, return_reason: "external" }, finalize: async () => {} })
  assert.equal(result.return_recorded, "paused to processing, external, caught at_review")
  const again = await task_update({ deskRoot: root, input: { track: "t", slug: "side-route", frontmatter: { status: "paused" }, pause_reason: { operator_words: "Pause this again." } }, finalize: async () => {} })
  assert.equal(again.return_recorded, undefined)
  const second = await task_update({ deskRoot: root, input: { track: "t", slug: "side-route", frontmatter: { status: "processing" } }, finalize: async () => {} })
  assert.equal(second.return_recorded, undefined, "a return is recorded once: the mark was reset to processing")
  assert.equal((await readFront(file)).data.returns.length, 1)
})

test("the top-level status field is a return too", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "alias-return")
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "alias-return", status: "processing", return_reason: "agent_error" }, finalize: async () => {} })
  assert.equal(result.return_recorded, "validating to processing, agent_error, caught at_review")
  const { data } = await readFront(file)
  assert.equal(data.status, "processing")
  assert.match(data.returns[0], /^\S+ validating processing agent_error at_review$/u)
})

test("a return_reason on a forward move or an unchanged status is left out, and the answer says so", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "no-spray", title: "T" } })
  const file = path.join(root, "t", "no-spray", "task.md")
  const spy = finalizeSpy()
  for (const change of [{ note: "x", return_reason: "agent_error" }, { status: "processing", return_reason: "agent_error" }, { status: "validating", return_reason: "bogus" }]) {
    const result = await task_update({ deskRoot: root, input: { track: "t", slug: "no-spray", ...change }, finalize: spy.finalize })
    assert.match(result.return_note, /^Leave out `return_reason` unless a task goes back/u)
    assert.equal(result.return_recorded, undefined)
  }
  const { data } = await readFront(file)
  assert.equal(data.status, "validating")
  assert.equal(data.returns, undefined)
  assert.equal(spy.calls.length, 0)
})

test("an unlisted return_reason records the return as unknown and names the four values", async () => {
  const root = await mkTempDeskRoot()
  for (const [index, bad] of ["oops", 7, ""].entries()) {
    const file = await validatingCard(root, `bad-reason-${index}`)
    const result = await goBack(root, `bad-reason-${index}`, { return_reason: bad })
    assert.match(result.return_note, /the reason given isn't a listed one.*agent_error.*changed_ask.*new_information.*external/u)
    assert.match((await readFront(file)).data.returns[0], / unknown at_review$/u)
  }
})

test("a pre-existing card with no flow record moving backwards records the return", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "old-validating")
  const card = await readFront(file)
  delete card.data.flow
  await writeMarkdown(file, card.data, card.content)
  await task_update({ deskRoot: root, input: { track: "t", slug: "old-validating", frontmatter: { status: "processing" }, return_reason: "agent_error" }, finalize: async () => {} })
  const { data } = await readFront(file)
  assert.equal(data.flow.since, "adopted")
  assert.equal(data.returns.length, 1)
})

test("a card with an unreadable status moves forward without a record error", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "no-status", title: "Unique title no-status" } })
  const file = path.join(root, "t", "no-status", "task.md")
  const card = await readFront(file)
  delete card.data.status
  await writeMarkdown(file, card.data, card.content)
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "no-status", frontmatter: { status: "processing" } }, finalize: async () => {} })
  assert.equal(result.return_recorded, undefined)
  assert.equal((await readFront(file)).data.flow.reached, "processing")
})

test("a return asks the factory to re-derive the job's sessions", async () => {
  const root = await mkTempDeskRoot()
  await validatingCard(root, "re-derive")
  const spy = finalizeSpy()
  await task_update({ deskRoot: root, input: { track: "t", slug: "re-derive", frontmatter: { status: "processing" }, return_reason: "agent_error" }, finalize: spy.finalize })
  assert.equal(spy.calls.length, 1)
  assert.match(spy.calls[0].identity.job, /^[0-9a-f]+$/u)
  assert.equal(spy.calls[0].identity.track, "t")
  assert.equal(spy.calls[0].identity.slug, "re-derive")
  await task_update({ deskRoot: root, input: { track: "t", slug: "re-derive", note: "plain note" }, finalize: spy.finalize })
  await task_update({ deskRoot: root, input: { track: "t", slug: "re-derive", frontmatter: { status: "validating" } }, finalize: spy.finalize })
  assert.equal(spy.calls.length, 1, "only a recorded return asks")
})

test("done to cancelled is a return and asks the factory once, through the terminal sync", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "done-to-cancelled", title: "T" } })
  await task_update({ deskRoot: root, input: { track: "t", slug: "done-to-cancelled", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  const spy = finalizeSpy()
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "done-to-cancelled", frontmatter: { status: "cancelled" }, return_reason: "changed_ask" }, finalize: spy.finalize })
  assert.equal(result.return_recorded, "done to cancelled, changed_ask, caught after_delivery")
  assert.equal(spy.calls.length, 0, "the terminal sync already requested it")
})

test("a move into validating sets the first review point once", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "first-review", title: "T" } })
  const file = path.join(root, "t", "first-review", "task.md")
  assert.equal((await readFront(file)).data.flow.first_validating_at, null)
  await task_update({ deskRoot: root, input: { track: "t", slug: "first-review", frontmatter: { status: "validating" } } })
  const first = (await readFront(file)).data.flow
  assert.equal(first.reached, "validating")
  assert.equal(typeof first.first_validating_at, "string")
  await task_update({ deskRoot: root, input: { track: "t", slug: "first-review", frontmatter: { status: "processing" }, return_reason: "agent_error" }, finalize: async () => {} })
  await task_update({ deskRoot: root, input: { track: "t", slug: "first-review", frontmatter: { status: "validating" } } })
  assert.equal((await readFront(file)).data.flow.first_validating_at, first.first_validating_at, "the first review point stays")
})

test("the return answer and the card line carry codes only, never text from the card", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "codes-only")
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "codes-only", frontmatter: { status: "processing" }, return_reason: "agent_error", note: SENTINEL }, finalize: async () => {} })
  const raw = await fs.readFile(file, "utf8")
  const frontmatterOnly = raw.split("\n---")[0]
  assert.ok(!frontmatterOnly.includes(SENTINEL))
  assert.ok(!JSON.stringify(result).includes(SENTINEL))
  assert.ok(!JSON.stringify(result).includes(root), "no absolute path in the answer")
})

test("a title with a newline gives a packet of three one-line strings, cut to 120 characters", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "two-line-title", title: "First line\nSecond line that must not split the packet" } })
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "two-line-title", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.deepEqual(result.signoff_packet, ["Asked: First line", `Delivered: ${PR_EVIDENCE.ref}`, "Accept or send back?"])
  assert.ok(result.signoff_packet.every((line) => !line.includes("\n")))
  await task_create({ deskRoot: root, input: { track: "t", slug: "long-title", title: `${"x".repeat(150)}\nmore` } })
  const long = await task_update({ deskRoot: root, input: { track: "t", slug: "long-title", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.equal(long.signoff_packet[0], `Asked: ${"x".repeat(120)}`)
  await task_create({ deskRoot: root, input: { track: "t", slug: "blank-first-line", title: "\n  Real title" } })
  const blankFirst = await task_update({ deskRoot: root, input: { track: "t", slug: "blank-first-line", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
  assert.equal(blankFirst.signoff_packet[0], "Asked: Real title")
})

test("a commit that fails after a delivery leaves the status and the record written together", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await task_create({ deskRoot: root, input: { track: "t", slug: "commit-fails", title: "T" }, schedulePush: () => {} })
  const spawnGit = (cmd, args, opts) => (args.includes("commit") ? { status: 1, stdout: "", stderr: "commit boom" } : spawnSync(cmd, args, opts))
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "commit-fails", frontmatter: { status: "done" }, evidence: PR_EVIDENCE }, spawnGit, schedulePush: () => {} })
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "commit boom" })
  assert.equal(result.signoff, "delivered_unsigned")
  const { data } = await readFront(path.join(root, "t", "commit-fails", "task.md"))
  assert.equal(data.status, "done")
  assert.equal(data.signoff.state, "delivered_unsigned")
  assert.equal(data.flow.deliveries, 1)
})

test("every side state and back records one return after review", async () => {
  const root = await mkTempDeskRoot()
  for (const side of ["collaborating", "blocked", "cancelled"]) {
    const file = await validatingCard(root, `side-${side}`)
    await task_update({ deskRoot: root, input: { track: "t", slug: `side-${side}`, frontmatter: { status: side } }, finalize: async () => {} })
    const result = await task_update({ deskRoot: root, input: { track: "t", slug: `side-${side}`, frontmatter: { status: "processing" }, return_reason: "external" }, finalize: async () => {} })
    assert.equal(result.return_recorded, `${side} to processing, external, caught at_review`)
    assert.equal((await readFront(file)).data.returns.length, 1)
  }
})

test("a recorded return raises rev by one", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "rev-rises")
  const before = (await readFront(file)).data.flow.rev
  await task_update({ deskRoot: root, input: { track: "t", slug: "rev-rises", frontmatter: { status: "processing" }, return_reason: "agent_error" }, finalize: async () => {} })
  assert.equal((await readFront(file)).data.flow.rev, before + 1)
})

test("a card with an unreadable status is judged from the furthest status it reached", async () => {
  const root = await mkTempDeskRoot()
  const file = await validatingCard(root, "damaged-status")
  const card = await readFront(file)
  card.data.status = "weird"
  await writeMarkdown(file, card.data, card.content)
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "damaged-status", frontmatter: { status: "drafting" } }, finalize: async () => {} })
  assert.equal(result.return_recorded, "validating to drafting, unknown, caught at_review")
})

test("returns_damaged is a record key and cannot be set through frontmatter", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "no-damage", title: "T" } })
  await assert.rejects(task_update({ deskRoot: root, input: { track: "t", slug: "no-damage", frontmatter: { returns_damaged: 3 } } }), RECORD_ERROR)
})

test("a card with an unreadable status and no flow record is read as moving from drafting", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "damaged-no-flow", title: "Unique title damaged-no-flow" } })
  const file = path.join(root, "t", "damaged-no-flow", "task.md")
  const card = await readFront(file)
  card.data.status = "weird"
  delete card.data.flow
  await writeMarkdown(file, card.data, card.content)
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "damaged-no-flow", frontmatter: { status: "drafting" } }, finalize: async () => {} })
  assert.equal(result.return_recorded, undefined)
})

// The job identity cannot be resolved: the desk's real path fails to resolve inside the job lookup only, with the factory state present so both requests run.
async function withUnresolvableJob(run) {
  const root = await mkTempDeskRoot()
  const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), "desk-task-job-null-"))
  const env = { ...process.env, XDG_STATE_HOME: stateHome }
  try {
    await factoryStateRoot(env)
    const real = fs.realpath
    const failing = mock.method(fs, "realpath", async (target, ...rest) => {
      if (target === root && new Error().stack.includes("taskJob")) throw new Error("SENTINEL-realpath-failure")
      return real(target, ...rest)
    })
    try {
      return await run({ root, env })
    } finally {
      failing.mock.restore()
    }
  } finally {
    await removeTree(stateHome)
  }
}

test("a delivery whose job identity cannot be resolved still succeeds, and both requests log their own deferred message", async (t) => {
  await withUnresolvableJob(async ({ root, env }) => {
    await task_create({ deskRoot: root, input: { track: "t", slug: "no-job", title: "Unique title no-job" } })
    const messages = []
    t.mock.method(console, "error", (message) => messages.push(message))
    const result = await task_update({ deskRoot: root, env, input: { track: "t", slug: "no-job", frontmatter: { status: "done" }, evidence: PR_EVIDENCE } })
    assert.equal(result.status, "updated")
    assert.deepEqual(messages, ["desk_factory: finalize_request_deferred", "desk_factory: evaluation_request_deferred"])
    assert.ok(!messages.join("\n").includes("SENTINEL"))
  })
})

test("a return whose job identity cannot be resolved hands the finalize request no identity, and the return is still recorded", async () => {
  await withUnresolvableJob(async ({ root, env }) => {
    await task_create({ deskRoot: root, input: { track: "t", slug: "no-job-return", title: "Unique title no-job-return", status: "validating" } })
    const spy = finalizeSpy()
    const result = await task_update({ deskRoot: root, env, input: { track: "t", slug: "no-job-return", frontmatter: { status: "processing" }, return_reason: "agent_error" }, finalize: spy.finalize })
    assert.equal(result.return_recorded, "validating to processing, agent_error, caught at_review")
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0].identity, null)
  })
})

// ── #2680: the done-evidence check compares against committed (HEAD) status ─────

test("task_update validates and writes evidence when working tree already has uncommitted status: done (#2680)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const trackFile = path.join(root, "t", "track.md")
  await fs.mkdir(path.join(root, "t"), { recursive: true })
  await fs.writeFile(trackFile, "---\nschema_version: 1\ntitle: T\n---\n\n| Slug | State | Doing doc |\n|---|---|---|\n| `heartbeat-card` | processing | [task](heartbeat-card/task.md) |\n", "utf8")
  spawnSync("git", ["-C", root, "add", "t/track.md"], { encoding: "utf8" })
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed track"], { encoding: "utf8" })
  await task_create({ deskRoot: root, input: { track: "t", slug: "heartbeat-card", title: "Heartbeat card", status: "processing" }, schedulePush: () => {} })
  const filePath = path.join(root, "t", "heartbeat-card", "task.md")

  // Simulate heartbeat script editing task.md directly to status: done without evidence (uncommitted).
  await fs.writeFile(filePath, (await fs.readFile(filePath, "utf8")).replace(/^status: processing$/mu, "status: done"), "utf8")

  // Valid evidence runs the done check, writes evidence/flow/signoff, updates track.md, and commits.
  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "heartbeat-card", status: "done", evidence: PR_EVIDENCE },
    schedulePush: () => {},
  })
  assert.equal(result.status, "updated")
  assert.equal(result.signoff, "delivered_unsigned")
  assert.match(result.included_uncommitted_changes, /this commit includes them/u)
  const { data } = await readFront(filePath)
  assert.equal(data.status, "done")
  assert.equal(data.evidence.kind, "pr")
  assert.equal(data.evidence.ref, PR_EVIDENCE.ref)
  assert.equal(data.flow.reached, "done")
  assert.equal(data.flow.deliveries, 1)
  assert.equal(data.signoff.state, "delivered_unsigned")
  assert.match(await fs.readFile(trackFile, "utf8"), /\| `heartbeat-card` \| done \|/u)
  assert.equal(gitStatus(root), "")
})

test("a card marked done by hand is checked against its committed card: unmerged and out-of-repo PRs, unfinished steps and missing evidence are gaps (#2680)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const cardOf = (slug) => path.join(root, "t", slug, "task.md")
  const byHand = async (slug, extra = {}) => {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status: "processing", ...extra }, schedulePush: () => {} })
    await fs.writeFile(cardOf(slug), (await fs.readFile(cardOf(slug), "utf8")).replace(/^status: processing$/mu, "status: done"), "utf8")
  }
  const finish = (slug, input, extra = {}) => task_update({ deskRoot: root, input: { track: "t", slug, status: "done", ...input }, schedulePush: () => {}, ...extra })

  await byHand("unmerged")
  gapped(await finish("unmerged", { evidence: PR_EVIDENCE }, { fetchFn: async () => ({ status: 200, text: async () => JSON.stringify({ merged_at: null, state: "open", labels: [] }) }) }), /isn't merged/)

  await byHand("bare")
  const bare = await finish("bare", {})
  gapped(bare, /no evidence was given/)
  assert.equal(bare.signoff, "delivered_unsigned")

  await byHand("unfinished-steps", { repos: ["widgets"], steps: [{ id: "step-1", depends_on: [], repo: "widgets" }] })
  gapped(await finish("unfinished-steps", { evidence: { kind: "steps" } }), /1 step isn't delivered or dropped/)

  // The repos the last commit names still count after an uncommitted edit strips them, and repeated entries are listed once.
  await byHand("repo-scoped", { repos: ["plain-repo", { name: "acme/widgets" }] })
  const card = await readFront(cardOf("repo-scoped"))
  delete card.data.repos
  await writeMarkdown(cardOf("repo-scoped"), card.data, card.content)
  gapped(await finish("repo-scoped", { evidence: { kind: "pr", ref: "https://github.com/other/unrelated/pull/9" } }), /isn't in one of this task's repos: plain-repo \(no local clone recorded\), acme\/widgets \(no local clone recorded\)\. /u)
  clean(await finish("repo-scoped", { frontmatter: { repos: ["plain-repo", { name: "acme/widgets" }] }, evidence: { kind: "pr", ref: "https://github.com/acme/widgets/pull/12" } }))
  assert.equal((await readFront(cardOf("repo-scoped"))).data.evidence.ref, "https://github.com/acme/widgets/pull/12")
})

test("task_update carrying only a note commits a done written by hand and says so, and restoring the committed status needs no return_reason (#2680)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const byHand = async (slug) => {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status: "processing" }, schedulePush: () => {} })
    const filePath = path.join(root, "t", slug, "task.md")
    await fs.writeFile(
      filePath,
      (await fs.readFile(filePath, "utf8")).replace(/^status: processing$/mu, "status: done\nevidence:\n  kind: pr\n  ref: https://github.com/bogus/fake/pull/1"),
      "utf8",
    )
    return filePath
  }
  const swept = await byHand("swept-done")
  const noted = await task_update({ deskRoot: root, input: { track: "t", slug: "swept-done", note: "follow-up note" }, schedulePush: () => {} })
  gapped(noted, /^the card was marked done by hand; the last commit has it at `?processing`?\. This update committed it as done\. If it isn't, set the status it is really at\.$/u)
  assert.deepEqual([(await readFront(swept)).data.status, (await readFront(swept)).data.evidence.ref], ["done", "https://github.com/bogus/fake/pull/1"])
  assert.equal(gitStatus(root), "")

  // Setting it back to the committed status succeeds without a return_reason and drops the evidence written by hand.
  const stray = await byHand("stray-done")
  const reverted = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "stray-done", status: "processing", note: "reverted stray heartbeat edit" },
    schedulePush: () => {},
  })
  assert.equal(reverted.status, "updated")
  const after = await readFront(stray)
  assert.equal(after.data.status, "processing")
  assert.equal(after.data.evidence, undefined)
})

test("evidence for work that was sent back is not used again when the task is finished", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "t", slug: "sent-back" }
  const update = (input) => task_update({ deskRoot: root, input: { ...task, ...input }, schedulePush: () => {} })
  await task_create({ deskRoot: root, input: { ...task, title: "T", status: "processing" } })
  clean(await update({ status: "done", evidence: PR_EVIDENCE }))
  await taskSignoff({ deskRoot: root, input: { ...task, outcome: "refused", reason: "defect", return_reason: "agent_error" }, schedulePush: () => {} })
  const { data } = await readFront(path.join(root, "t", "sent-back", "task.md"))
  assert.deepEqual([data.status, data.evidence, data.evidence_gaps], ["processing", undefined, undefined])
  gapped(await update({ status: "done" }), /no evidence was given/u)
  // A card an older Desk sent back still holds the proof it was sent back with.
  await update({ status: "validating", frontmatter: { evidence: { ...PR_EVIDENCE, recorded_at: "2026-01-01T00:00:00.000Z" } }, return_reason: "agent_error" })
  gapped(await update({ status: "done" }), /no evidence was given/u)
  // Evidence recorded since the return is new proof, so it counts.
  await update({ status: "validating", frontmatter: { evidence: PR_EVIDENCE }, return_reason: "agent_error" })
  clean(await update({ status: "done" }))
})

test("evidence with no kind is one a person checks, a blank link is none, and an accepted card's evidence can still be replaced", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "t", slug: "loose-proof" }
  const file = path.join(root, "t", "loose-proof", "task.md")
  const update = (input) => task_update({ deskRoot: root, input: { ...task, ...input }, schedulePush: () => {} })
  await task_create({ deskRoot: root, input: { ...task, title: "T", status: "processing" } })
  gapped(await update({ status: "done", evidence: " " }), /^no evidence was given/u)
  gapped(await update({ status: "done", evidence: { ref: "the shelf holds" } }), /a person has to/u)
  assert.equal((await readFront(file)).data.evidence.kind, "other")
  await taskSignoff({ deskRoot: root, input: { ...task, outcome: "accepted" }, schedulePush: () => {} })
  const replaced = await update({ status: "done", evidence: PR_EVIDENCE })
  assert.equal(replaced.signoff_packet, undefined, "an accepted delivery is not shown again")
  const { data } = await readFront(file)
  assert.deepEqual([data.evidence.ref, data.signoff.state], [PR_EVIDENCE.ref, "accepted"])
})

test("an accepted done card ahead of its last commit keeps its acceptance, and is not taken for a hand edit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const task = { track: "t", slug: "ahead" }
  const file = path.join(root, "t", "ahead", "task.md")
  const update = (input) => task_update({ deskRoot: root, input: { ...task, ...input }, schedulePush: () => {} })
  await task_create({ deskRoot: root, input: { ...task, title: "T", status: "processing" }, schedulePush: () => {} })
  const before = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim()
  clean(await update({ status: "done", evidence: PR_EVIDENCE }))
  await taskSignoff({ deskRoot: root, input: { ...task, outcome: "accepted" }, schedulePush: () => {} })
  spawnSync("git", ["-C", root, "reset", "-q", "--soft", before])
  const result = await update({ note: "Told the team." })
  assert.equal(result.done_gaps, undefined)
  const { data } = await readFront(file)
  assert.deepEqual([data.status, data.signoff.state, data.evidence.ref], ["done", "accepted", PR_EVIDENCE.ref])
})

test("better evidence on a done card is checked before the card is read again, so an edit made meanwhile is kept", async () => {
  const root = await mkTempDeskRoot()
  const task = { track: "t", slug: "better-proof" }
  const file = path.join(root, "t", "better-proof", "task.md")
  await task_create({ deskRoot: root, input: { ...task, title: "T", status: "processing" } })
  await task_update({ deskRoot: root, input: { ...task, status: "done" } })
  const meanwhile = async () => {
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("title: T", "title: Renamed meanwhile"))
    return { status: 200, text: async () => JSON.stringify({ merged: true, merged_at: "2026-01-01T00:00:00Z", state: "closed", labels: [] }) }
  }
  await task_update({ deskRoot: root, input: { ...task, evidence: PR_EVIDENCE }, fetchFn: meanwhile })
  const { data } = await readFront(file)
  assert.deepEqual([data.title, data.evidence.ref], ["Renamed meanwhile", PR_EVIDENCE.ref])
})

test("a bare reference is read as a pull request when it is one, and otherwise as something a person checks", async () => {
  const root = await mkTempDeskRoot()
  for (const [slug, evidence, kind] of [["a-link", PR_EVIDENCE.ref, "pr"], ["some-words", "Ari said yes on the phone", "other"]]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: "T", status: "processing" } })
    assert.equal((await task_update({ deskRoot: root, input: { track: "t", slug, status: "done", evidence } })).status, "updated")
    const { data } = await readFront(path.join(root, "t", slug, "task.md"))
    assert.deepEqual([data.evidence.kind, data.evidence.ref], [kind, evidence])
  }
})

test("task_update allows note-only updates on a card already committed as legacy status: done at HEAD (#2680)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const filePath = path.join(root, "t", "legacy-done", "task.md")
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, "---\nschema_version: 1\ntitle: Legacy\nstatus: done\n---\n\nBody\n", "utf8")
  spawnSync("git", ["-C", root, "add", "--", "t/legacy-done/task.md"], { encoding: "utf8" })
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed legacy done"], { encoding: "utf8" })

  const result = await task_update({
    deskRoot: root,
    input: { track: "t", slug: "legacy-done", note: "post-close note" },
    schedulePush: () => {},
  })
  assert.equal(result.status, "updated")
  const { data, content } = await readFront(filePath)
  assert.equal(data.status, "done")
  assert.equal(data.evidence, undefined)
  assert.match(content, /post-close note/)
})

test("task_update notes an uncommitted status: done on an unborn HEAD, untracked cards, missing committed status, and unreadable HEAD reads (#2680)", async () => {
  // 1. Unborn HEAD + untracked status: done card.
  const unborn = await mkTempDeskRoot()
  initGit(unborn)
  const unbornFile = path.join(unborn, "t", "brand-new", "task.md")
  await fs.mkdir(path.dirname(unbornFile), { recursive: true })
  await fs.writeFile(unbornFile, "---\nschema_version: 1\ntitle: New\nstatus: done\n---\n\nBody\n", "utf8")
  gapped(
    await task_update({ deskRoot: unborn, input: { track: "t", slug: "brand-new", note: "note" }, schedulePush: () => {} }),
    /marked done by hand; it was never committed before/u,
  )
  const unbornOk = await task_update({
    deskRoot: unborn,
    input: { track: "t", slug: "brand-new", status: "done", evidence: PR_EVIDENCE },
    schedulePush: () => {},
  })
  assert.equal(unbornOk.status, "updated")
  assert.equal((await readFront(unbornFile)).data.evidence.ref, PR_EVIDENCE.ref)

  // 2. Non-unborn HEAD + untracked status: done card.
  const untrackedFile = path.join(unborn, "t", "second-new", "task.md")
  await fs.mkdir(path.dirname(untrackedFile), { recursive: true })
  await fs.writeFile(untrackedFile, "---\nschema_version: 1\ntitle: Second\nstatus: done\n---\n\nBody\n", "utf8")
  gapped(
    await task_update({ deskRoot: unborn, input: { track: "t", slug: "second-new", note: "note" }, schedulePush: () => {} }),
    /marked done by hand; it was never committed before/u,
  )

  // 3. Committed card missing a status field, edited on disk to status: done.
  const noStatusFile = path.join(unborn, "t", "no-status-head", "task.md")
  await fs.mkdir(path.dirname(noStatusFile), { recursive: true })
  await fs.writeFile(noStatusFile, "---\nschema_version: 1\ntitle: Missing status\n---\n\nBody\n", "utf8")
  spawnSync("git", ["-C", unborn, "add", "--", "t/no-status-head/task.md"], { encoding: "utf8" })
  spawnSync("git", ["-C", unborn, "commit", "-q", "-m", "seed no-status"], { encoding: "utf8" })
  await fs.writeFile(noStatusFile, "---\nschema_version: 1\ntitle: Missing status\nstatus: done\n---\n\nBody\n", "utf8")
  gapped(
    await task_update({ deskRoot: unborn, input: { track: "t", slug: "no-status-head", note: "note" }, schedulePush: () => {} }),
    /the last commit gives it no status/u,
  )

  // 4. Corrupt YAML in committed HEAD is said to be unreadable.
  const corruptFile = path.join(unborn, "t", "corrupt-head", "task.md")
  await fs.mkdir(path.dirname(corruptFile), { recursive: true })
  await fs.writeFile(corruptFile, "---\ntitle: [unclosed\n---\n\nBody\n", "utf8")
  spawnSync("git", ["-C", unborn, "add", "--", "t/corrupt-head/task.md"], { encoding: "utf8" })
  spawnSync("git", ["-C", unborn, "commit", "-q", "-m", "seed corrupt"], { encoding: "utf8" })
  await fs.writeFile(corruptFile, "---\nschema_version: 1\ntitle: Fixed\nstatus: done\n---\n\nBody\n", "utf8")
  gapped(
    await task_update({ deskRoot: unborn, input: { track: "t", slug: "corrupt-head", note: "note", frontmatter: { live_readers: [] } }, schedulePush: () => {} }),
    /Desk couldn't read its last commit/u,
  )

  // 5. A card Desk itself moved to done is never called hand-marked because Git can't be read (rev-parse HEAD error, --show-toplevel, ls-tree, non-blob entry, cat-file).
  const doneCard = path.join(unborn, "t", "brand-new", "task.md")
  const intercept = (predicate, fake) => (cmd, args, opts) => (predicate(args) ? fake : spawnSync(cmd, args, opts))
  for (const [label, fn] of [
    ["head fail", intercept((a) => a.includes("HEAD"), { status: 128, stdout: "", stderr: "boom" })],
    ["toplevel fail", intercept((a) => a.includes("--show-toplevel"), { status: 128, stdout: "", stderr: "boom" })],
    ["prefix fail", intercept((a) => a.includes("--show-prefix"), { status: 128, stdout: "", stderr: "boom" })],
    ["ls-tree fail", intercept((a) => a.includes("ls-tree"), { status: 128, stdout: "", stderr: "boom" })],
    ["non-blob entry", intercept((a) => a.includes("ls-tree"), { status: 0, stdout: `160000 commit ${"a".repeat(40)}\tt/brand-new/task.md\0`, stderr: "" })],
    ["cat-file fail", intercept((a) => a.includes("cat-file"), { status: 128, stdout: "", stderr: "boom" })],
  ]) {
    const result = await task_update({ deskRoot: unborn, input: { track: "t", slug: "brand-new", note: "note", frontmatter: { live_readers: [] } }, spawnGit: fn, schedulePush: () => {} })
    assert.equal(result.status, "updated", label)
    assert.equal(result.done_gaps, undefined, label)
  }
  // Confirm card itself stayed valid and committed.
  assert.equal((await readFront(doneCard)).data.status, "done")
})
