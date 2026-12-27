import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { deliver, deliveryPaths, mergeDeskText, protectedArchivePaths, removeWorktree, replay, runner, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { applyStep, readSteps } from "../../../../../plugins/desk/mcp/src/desk/steps.js"
import { parseMarkdownText, serializeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { bare, commit, git, instantClock, mkShared, dirtyOtherWork, intercept, mkDiverged, requireLinear, snapshot, write, card } from "./_sync_delivery.js"

const replayBatch = args => args.includes("diff-tree") && args.at(-1) === "--stdin"

for (const [status, row, expected] of [
  ["done", "done", "done"],
  ["processing", "processing", "cancelled"],
  ["done", "processing", "processing"],
  ["processing", "done", "cancelled"],
]) test(`replay skips a move if a new upstream reader needs its source, but delivers the other archive (${status}, row ${row})`, async () => {
  const { origin, desk, elsewhere } = await mkShared()
  for (const slug of ["source", "ordinary", "feed"]) {
    await write(desk, `reports/${slug}/task.md`, `---\ntitle: ${slug}\nstatus: ${slug === "ordinary" ? status : "done"}\n---\n`)
    await write(desk, `reports/${slug}/payload.txt`, slug)
  }
  const table = `| Slug | State | Doing doc |\n|---|---|---|\n| source | done | [card](source/task.md) |\n| ordinary | ${row} | [card](ordinary/task.md) |\n`
  await write(desk, "reports/track.md", table)
  git(desk, ["add", "reports"])
  git(desk, ["commit", "-qm", "seed tasks"])
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "--ff-only", "-q"])
  for (const slug of ["source", "ordinary", "feed"]) {
    const input = { track: "reports", slug, ...(slug === "feed" ? { file: "payload.txt" } : {}) }
    if (slug === "ordinary" && status === "processing") input.outcome = "cancelled"
    assert.equal((await task_archive({ deskRoot: desk, input, schedulePush() {} })).status, "archived")
  }
  for (const slug of ["source", "feed"]) {
    await commit(elsewhere, `reports/${slug}/task.md`, `---\ntitle: ${slug}\nstatus: done\nlive_readers: [importer]\n---\n`, "declare reader")
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  const noDiff = intercept(args => args.includes("diff-tree") && args.includes("--root"), () => ({ status: 128, stdout: "", stderr: "read failed" }))
  assert.equal(deliver({ root: desk, spawnGit: noDiff }).reason, "replay_failed")
  assert.equal(bare(origin, ["show", "main:reports/source/payload.txt"]), "source")
  const noPaths = intercept(replayBatch, () => ({ status: 128, stdout: "", stderr: "read failed" }))
  const result = deliver({ root: desk, spawnGit: noPaths })
  assert.deepEqual(result.skipped.map(item => item.paths), [["reports/source/task.md"], ["reports/feed/task.md"]])
  const published = bare(origin, ["rev-list", "main"]).trim().split("\n")
  assert.ok(result.skipped.every(item => !published.includes(item.commit)))
  assert.equal(bare(origin, ["show", "main:reports/source/payload.txt"]), "source")
  assert.equal(bare(origin, ["show", "main:reports/feed/payload.txt"]), "feed")
  assert.equal(bare(origin, ["show", "main:reports/_archive/ordinary/payload.txt"]), "ordinary")
  assert.equal(bare(origin, ["show", "main:reports/track.md"]), table.replace("(ordinary/", "(_archive/ordinary/").replace(`ordinary | ${row}`, `ordinary | ${expected}`))
})

test("an archive whose caller was told of the reader is delivered", async () => {
  const { origin, desk } = await mkShared()
  await commit(desk, "reports/source/task.md", "---\ntitle: source\nstatus: done\nlive_readers: [importer]\n---\n", "seed task")
  git(desk, ["push", "-q", "origin", "main"])
  const archived = await task_archive({ deskRoot: desk, input: { track: "reports", slug: "source" }, schedulePush() {} })
  assert.match(archived.live_readers_note, /importer/u)
  assert.deepEqual(deliver({ root: desk }).skipped, [])
  assert.match(bare(origin, ["show", "main:reports/_archive/source/task.md"]), /importer/u)
})

async function mkArchiveWithReader(firstSave) {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(desk, "reports/source/input.txt", "in use\n", "seed input")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await commit(elsewhere, "reports/source/task.md", "---\nlive_readers: [importer]\n---\n", "declare reader")
  git(elsewhere, ["push", "-q", "origin", "main"])
  if (firstSave) await commit(desk, firstSave, "first\n", "first save")
  await fs.mkdir(path.join(desk, "reports/_archive"))
  git(desk, ["mv", "reports/source", "reports/_archive/source"])
  git(desk, ["commit", "-qm", "archive input"])
  const archive = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, "tasks/other.md", "saved\n", "ordinary save")
  return { origin, desk, archive }
}

for (const pinned of [true, false]) test(`a file monitor cannot block replay path checks with ${pinned ? "pinned objects (#3532)" : "an uncertain replacement list (#3533)"}`, async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const pending = undeliveredCommits({ root: desk })
  const tip = bare(origin, ["rev-parse", "main"])
  const reports = []
  let timeouts = 0
  let interrupt = true
  const spawnGit = (cmd, args, opts) => {
    if (!pinned && args.includes("replace")) return { status: 128, stderr: "cannot list replacements" }
    if (interrupt && args.includes("diff-tree") && args.includes(archive)) {
      timeouts++
      return { status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }
    }
    const result = spawnSync(cmd, args, opts)
    if (replayBatch(args)) assert.doesNotMatch(result.stderr, /monitor unavailable/u)
    return result
  }
  const sync = () => runPushWorker({ root: desk, clock: instantClock, spawnGit, fileProblem: ({ reason }) => reports.push(reason) })
  assert.deepEqual(await sync(), { result: "blocked", reason: "replay_failed", unpushed: 2 })
  assert.equal(timeouts, pinned ? 2 : 1)
  assert.equal(reports[0], `replay_failed: Run git diff-tree --root -r <oid> to check the paths for live readers. git diff-tree failed (ETIMEDOUT, signal SIGTERM${pinned ? ", retried once" : ""})`)
  assert.equal(bare(origin, ["rev-parse", "main"]), tip)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)

  // A real monitor emitting a diagnostic makes the listing unusable without a wall-clock wait.
  interrupt = false
  git(desk, ["config", "core.fsmonitor", "echo monitor unavailable >&2; exit 1"])
  assert.deepEqual(await sync(), { result: "blocked", reason: "conflict", unpushed: 1 })
  assert.equal(reports.length, 1)
  assert.deepEqual(undeliveredCommits({ root: desk }), [archive])
  assert.equal(bare(origin, ["show", "main:reports/source/input.txt"]), "in use\n")
  assert.equal(bare(origin, ["show", "main:tasks/other.md"]), "saved\n")
})

test("a transient path lookup failure still protects a live reader and delivers the ordinary save (#3464)", async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const before = await dirtyOtherWork(desk)
  let reads = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("diff-tree") && args.includes("--root") && args.includes(archive) && ++reads === 1) {
      const missing = spawnSync(cmd, args.map(arg => arg === archive ? "0".repeat(archive.length) : arg), opts)
      assert.notEqual(missing.status, 0)
      return missing
    }
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(result.state, "delivered", result.error)
  assert.equal(reads, 2)
  assert.deepEqual(result.skipped, [{ commit: archive, paths: ["reports/source/task.md"] }])
  assert.equal(bare(origin, ["show", "main:reports/source/input.txt"]), "in use\n")
  assert.equal(bare(origin, ["show", "main:tasks/other.md"]), "saved\n")
  assert.deepEqual(undeliveredCommits({ root: desk }), [archive])
  assert.deepEqual(await snapshot(desk), before)
})

test("missing or incomplete archive paths stop replay before a pick or push (#3464)", async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const before = bare(origin, ["rev-parse", "main"])
  const pending = undeliveredCommits({ root: desk })
  for (const [failure, expected] of [
    [{ status: 128, stderr: "fatal: cannot read '/Users/fixture/secret': Permission denied" }, /exited 128.*Permission denied/u],
    [{ status: 0, stdout: "" }, /incomplete/u],
    [{ status: 0, stdout: `${archive}\0reports/source/input.txt` }, /incomplete/u],
    [{ status: 0, stdout: `${archive}\0reports/source/input.txt\0`, error: { code: "ETIMEDOUT" } }, /ETIMEDOUT/u],
    // Even a complete record can name the wrong save or disguise the live input with a noncanonical path.
    [{ status: 0, stdout: "reports/_archive/source/input.txt\0/END\n" }, /incomplete/u],
    [{ status: 0, stdout: `${pending.at(-1)}\0tasks/other.md\0/END\n` }, /incomplete/u],
    [{ status: 0, stdout: `${archive}\0reports/_archive/source/input.txt\0reports/source/../source/input.txt\0/END\n` }, /incomplete/u],
  ]) {
    let reads = 0
    const spawnGit = (cmd, args, opts) => {
      if (args.includes("cherry-pick") || args.includes("push")) assert.fail("cannot deliver from an unknown path list")
      if (args.includes("diff-tree") && args.includes(archive)) { reads++; return failure }
      return spawnSync(cmd, args, opts)
    }
    const result = deliver({ root: desk, spawnGit })
    assert.equal(result.reason, "replay_failed")
    assert.equal(reads, 2)
    assert.match(result.error, expected)
    assert.match(result.error, /git diff-tree.*retried once/u)
    assert.doesNotMatch(result.error, /fixture|secret/u)
  }
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
  assert.deepEqual(undeliveredCommits({ root: desk }), pending)
  assert.equal(git(desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 1)
})

for (const boundary of ["commit ID", "archive destination"]) test(`a successful listing cut after the ${boundary} cannot move a live input (#3464)`, async () => {
  const { origin, desk, archive } = await mkArchiveWithReader()
  const before = bare(origin, ["rev-parse", "main"])
  let reads = 0
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("cherry-pick") || args.includes("push")) assert.fail("the source path has not been checked")
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("diff-tree") || !args.includes(archive)) return result
    reads++
    assert.equal(result.status, 0, result.stderr)
    const field = boundary === "commit ID" ? `${archive}\0` : "reports/_archive/source/input.txt\0"
    const [prefix, tail] = result.stdout.split(field)
    assert.ok(tail.includes("reports/source/input.txt\0"))
    return { ...result, stdout: prefix + field }
  }
  const result = deliver({ root: desk, spawnGit })
  assert.equal(reads, 2)
  assert.equal(result.reason, "replay_failed")
  assert.match(result.error, /incomplete/u)
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
})

for (const cut of ["timeout", "whole path"]) test(`a cut-off batch listing falls back to per-commit checks, including an empty save (${cut}, #3464)`, async () => {
  const firstSave = "a".repeat(40)
  const { origin, desk, archive } = await mkArchiveWithReader(firstSave)
  git(desk, ["commit", "-qm", "empty", "--allow-empty"])
  const empty = git(desk, ["rev-parse", "HEAD"]).trim()
  let cutBatch = false
  const spawnGit = (cmd, args, opts) => {
    if (replayBatch(args)) {
      const result = spawnSync(cmd, args, opts)
      assert.equal(result.status, 0, result.stderr)
      const [prefix, tail] = result.stdout.split(`${firstSave}\0`)
      assert.ok(tail.includes("reports/_archive/source/input.txt\0"))
      cutBatch = true
      return { ...result, stdout: `${prefix}${firstSave}\0`, ...(cut === "timeout" ? { error: { code: "ETIMEDOUT" } } : {}) }
    }
    if (args.includes("cherry-pick") && args.includes(archive)) assert.fail("a live reader still needs this input")
    return spawnSync(cmd, args, opts)
  }
  const result = deliver({ root: desk, spawnGit })
  assert.ok(cutBatch)
  assert.deepEqual(result.skipped, [{ commit: archive, paths: ["reports/source/task.md"] }])
  assert.ok(result.delivered.includes(empty))
  assert.equal(bare(origin, ["show", `main:${firstSave}`]), "first\n")
  assert.equal(bare(origin, ["show", "main:reports/source/input.txt"]), "in use\n")
  assert.equal(bare(origin, ["show", "main:tasks/other.md"]), "saved\n")
})

test("publication checks a crew task once and distinguishes missing cards from unreadable ones", async () => {
  const root = await mkTempRoot("desk-archive-guard-")
  git(root, ["init", "-q", "--initial-branch=main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  const folder = "nested/desks/member/reports"
  const file = `${folder}/input/task.md`
  await commit(root, file, "---\nlive_readers: [broken\n---\n", "malformed declaration")
  const files = [file, `${folder}/_archive/input/task.md`, `${folder}/input/a`, `${folder}/_archive/input/a`,
    `${folder}/legacy/file`, `${folder}/_archive/legacy/file`, "nested/docs/one.md", "nested/docs/_archive/one.md", "nested/one.md", "nested/_archive/one.md"]
  const read = args => ({ status: 0, stdout: git(root, args) })
  const folders = [`${folder}/input`, `${folder}/_archive/input`]
  for (const run of [read, args => args[0] === "show" ? { status: 1 } : read(args)]) {
    for (const named of [files, folders]) assert.deepEqual(protectedArchivePaths(run, "HEAD", named, "nested/").map(item => item.card), [file])
  }
})

const stepsHead = "## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|"
const stepsCard = (hour, rows) => `---\ntitle: Ship\nstatus: processing\nupdated: 2026-12-21T${hour}:00:00Z\n---\n\n${stepsHead}\n${rows}\n\n## Progress log\n\n- Started.\n`
const stepUnion = root => (b, o, t) => {
  for (const [name, text] of Object.entries({ b, o, t })) writeFileSync(path.join(root, name), text)
  return git(root, ["merge-file", "-p", "--union", "o", "b", "t"])
}

test("#3593: two successful step writes leave one writable row and keep the other edit in the log", async (t) => {
  const base = stepsCard("08", "| build | — | — | pending | — |")
  const root = await mkTempRoot("desk-step-merge-")
  const file = "release/ship/task.md"
  const update = (deskRoot, step) => task_update({
    deskRoot, input: { track: "release", slug: "ship", step },
    spawnGit: () => ({ status: 128, stdout: "", stderr: "not a git repository" }),
  })
  const edit = async (side, hour, evidence) => {
    const desk = path.join(root, side)
    await write(desk, file, base)
    const result = await update(desk, { id: "build", state: "in progress", evidence, expect: "pending" })
    assert.equal(result.status, "updated")
    return (await fs.readFile(path.join(desk, file), "utf8")).replace(/^updated: .*$/mu, `updated: 2026-12-21T${hour}:00:00Z`)
  }
  const early = await edit("early", "09", "First check")
  const late = await edit("late", "10", "Second check")
  const union = stepUnion(root)
  for (const [ours, theirs] of [[early, late], [late, early]]) {
    const merged = mergeDeskText({ base, ours, theirs, oursIsNewer: ours === early, union })
    const table = readSteps(merged)
    assert.deepEqual(table.rows?.map(row => [row.id, row.evidence]), [["build", "Second check"]], table.reason ?? merged)
    assert.match(merged, /## Progress log[\s\S]*First check/u)
    await write(root, file, merged)
    const next = await update(root, { id: "build", expect: "in progress", state: "blocked", reason: "Review needed" })
    assert.equal(next.status, "updated")
    assert.equal(next.step.evidence, "Review needed (was: Second check)")
    t.diagnostic(`The newer edit was ${ours === late ? "ours" : "theirs"}. The log kept First check. Next write: ${next.status}, ${next.step.evidence}.`)
  }
})

test("#3593: the first steps merge by name, and matching changes do not make a log entry", async () => {
  const union = stepUnion(await mkTempRoot("desk-step-add-"))
  const base = "---\ntitle: Ship\n---\n\n## Progress log\n\n- Started.\n"
  const add = evidence => base.replace("## Progress log", `${stepsHead}\n| ship | — | — | pending | ${evidence} |\n\n## Progress log`)
  const ours = add("ready")
  const theirs = add("waiting")
  assert.equal(mergeDeskText({ base, ours, theirs: base, union }), ours)
  assert.equal(mergeDeskText({ base, ours, theirs: base, oursIsNewer: true, union }), ours)
  assert.equal(mergeDeskText({ base, ours, theirs: ours, union }), ours)
  const merged = mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })
  assert.deepEqual(readSteps(merged).rows.map(row => row.evidence), ["ready"])
  assert.match(merged, /## Progress log[\s\S]*waiting/u)
  assert.equal(mergeDeskText({ base, ours, theirs, file: "report.md", union }), union(base, ours, theirs))
  assert.equal(mergeDeskText({ base, ours, theirs, union: () => "lost the table" }), null)
  const duplicateColumn = text => text.replace("| Step |", "| Step | Step |").replace("| ship |", "| ship | boat |")
  assert.equal(mergeDeskText({ base, ours: duplicateColumn(ours), theirs: duplicateColumn(theirs), union }), null)
})

test("#3593: adjacent edits, additions and hand-written columns survive a concurrent step edit", async () => {
  const union = stepUnion(await mkTempRoot("desk-step-columns-"))
  const card = (hour, rows) => stepsCard(hour, rows).replace(stepsHead,
    "## Steps\n\nKeep this note.\n\n| Owner | Evidence | Step | State | Depends on | Repo |\n|---|---|---|---|---|---|")
  const first = "| Ann | — | ui | pending | — | — |"
  const second = "| Ben | — | api | pending | — | — |"
  const base = card("08", `${first}\n${second}`)
  const ours = card("09", `${first.replace("pending", "in progress")}\n${second}\n| Jo | build \\| doc | doc | pending | — | — |`)
  const theirs = card("10", `${first}\n${second.replace("pending", "in progress")}\n| Jo | latest | doc | pending | — | — |\n| Kim | — | test | pending | ui | — |`)
  const merged = mergeDeskText({ base, ours: `${ours}- Older note.\n`, theirs: `${theirs}- Newer note.\n`, union })
  assert.deepEqual(readSteps(merged).rows.map(row => [row.id, row.state]), [["ui", "in progress"], ["api", "in progress"], ["doc", "pending"], ["test", "pending"]])
  assert.match(merged, /Keep this note\.[\s\S]*\| Jo \| latest \| doc/u)
  assert.match(merged, /## Progress log[\s\S]*\| Jo \| build \\\| doc \| doc/u)
  assert.match(merged, /Older note\./u)
  assert.match(merged, /Newer note\./u)
})

test("#3593: a step merge refuses unreadable, ambiguous or cyclic tables and ignores fenced examples", async () => {
  const union = stepUnion(await mkTempRoot("desk-step-invalid-"))
  const first = "| ui | — | — | pending | — |"
  const second = "| api | — | — | pending | — |"
  const base = stepsCard("08", `${first}\n${second}`)
  const ours = base.replace("ui | —", "ui | api")
  for (const theirs of [
    stepsCard("10", `${first}\n${first}`),
    stepsCard("10", second),
    base.replace("api | —", "api | ui"),
    base.replace("State | Evidence", "State | Evidence | Owner"),
    `${base}\n${stepsHead}\n${second}\n`,
  ]) assert.equal(mergeDeskText({ base, ours, theirs, union }), null)
  const fenced = base.replace("## Steps", "```\n## Steps").replace("## Progress", "```\n## Progress")
  const edited = fenced.replace("pending", "in progress")
  const other = fenced.replace("pending", "blocked")
  assert.equal(mergeDeskText({ base: fenced, ours: edited, theirs: other, union }), union(fenced, edited, other))
})

test("#3593: unrelated notes merge around an untouched unreadable table, but two attempts to edit it conflict", async () => {
  const union = stepUnion(await mkTempRoot("desk-step-prose-"))
  const row = "| ui | — | — | pending | — |"
  const base = stepsCard("08", `${row}\n${row}`)
  const ours = `${base}- One note.\n`
  const theirs = `${base}- Another note.\n`
  const merged = mergeDeskText({ base, ours, theirs, union })
  assert.equal(merged, `${ours}- Another note.\n`)
  assert.match(readSteps(merged).reason, /appears twice/u)
  for (const heading of ["## Steps", "## Steps\n\n  ## An indented note"]) {
    const malformed = base.replace("## Steps", heading)
    assert.equal(mergeDeskText({ base: malformed, ours: malformed.replace("pending", "blocked"), theirs: malformed.replace("pending", "in progress"), union }), null)
  }
})

test("#3593: a final unreadable Steps table leaves the next step and trailing prose free to merge", async () => {
  const union = stepUnion(await mkTempRoot("desk-step-tail-"))
  const row = "| ui | — | — | pending | — |"
  const base = stepsCard("08", `${row}\n${row}`).replace("## Progress log\n\n- Started.", "**Next step:** Review.\n\nPrior note.")
  const ours = base.replace("Review.", "Test the change.")
  const theirs = `${base}\nThe reviewer is available.\n`
  assert.equal(mergeDeskText({ base, ours, theirs, union }), `${ours}\nThe reviewer is available.\n`)
  const broken = base.replace("|---|---|---|---|---|", "broken separator")
  assert.equal(mergeDeskText({ base: broken, ours: broken.replace("pending", "blocked"), theirs: broken.replace("pending", "in progress"), union }), null)
  const tail = text => stepsCard("08", `${row}\n${row}\n${text}`).split("\n\n## Progress log")[0] + "\n"
  const editTail = text => mergeDeskText({
    base: tail(text), ours: tail(text.replace("pending", "blocked")), theirs: tail(text.replace("pending", "in progress")), union,
  })
  const missingPipe = "api | — | — | pending | — |"
  assert.equal(editTail(missingPipe), null)
  for (const text of ["Ordinary text | pending", `**Next step:** ${missingPipe}`, `\`\`\`\n${missingPipe}\n\`\`\``]) {
    assert.notEqual(editTail(text), null)
  }
})

test("#3593: a superseded drop cannot leave its automatic block on a dependent", async () => {
  const union = stepUnion(await mkTempRoot("desk-step-drop-"))
  const base = stepsCard("08", "| api | — | — | pending | — |\n| ui | api | — | in progress | Initial proof |")
  const edit = (source, step) => applyStep(source, step, "task_update", []).body
  const earlier = edit(base, { id: "api", state: "dropped", reason: "Out of scope" }).replace("T08:", "T09:")
  const later = edit(base, { id: "api", state: "delivered", evidence: "Shipped" }).replace("T08:", "T10:")
  assert.match(earlier, /depends on api, which was dropped \(was: Initial proof\)/u)
  for (const [ours, theirs] of [[earlier, later], [later, earlier]]) assert.equal(mergeDeskText({ base, ours, theirs, union }), null)
  const independent = edit(earlier, { id: "ui", state: "blocked", reason: "Waiting for feedback" })
  const merged = mergeDeskText({ base, ours: independent, theirs: later, union })
  assert.deepEqual(readSteps(merged).rows.map(row => [row.state, row.evidence]), [
    ["delivered", "Shipped"], ["blocked", "Waiting for feedback (was: Initial proof)"],
  ])
  const dropWins = mergeDeskText({ base, ours: earlier.replace("T09:", "T11:"), theirs: later, union })
  assert.deepEqual(readSteps(dropWins).rows.map(row => row.state), ["dropped", "blocked"])
})

async function divergentStepCards(t, localFiles = {}) {
  const root = await mkTempRoot("desk-step-replay-")
  const file = "release/ship/task.md"
  const log = "release/ship/log.md"
  const identity = { GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.org", GIT_COMMITTER_EMAIL: "test@example.org" }
  const spawnGit = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env: { ...opts.env, ...identity } })
  const run = runner(spawnGit, root)
  const checked = (...args) => {
    const result = run(args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  checked("init", "-q")
  const save = async (hour, evidence, parent) => {
    const card = stepsCard(hour, `| build | — | — | in progress | ${evidence} |`)
    // Both writers saved the same card timestamp. Only the commits distinguish them.
    identity.GIT_COMMITTER_DATE = `2026-12-21T${hour}:00:00Z`
    await write(root, "release/track.md", `---\nscope: ${evidence}\ncustom: [${hour}]\nupdated: 2026-12-21T08:00:00Z\n---\n# Release\n`)
    await write(root, file, card)
    await write(root, "release/other/task.md", card.replace(/^updated: .*\n/mu, ""))
    await write(root, "release/solo/task.md", card)
    await write(root, "release/extra/task.md", card.replace(/^updated: .*\n/mu, ""))
    await write(root, "release/same/task.md", parent ? stepsCard("10", "| build | — | — | pending | Same |") : card)
    checked("add", "--", "release")
    return checked("commit-tree", checked("write-tree"), "-m", evidence, ...(parent ? ["-p", parent] : []))
  }
  await write(root, log, "# Log\n\nKeep me.\n")
  await write(root, "release/other/log.md", "# Other\r\n\r\nNo final newline")
  await write(root, "release/extra/log.md", "# Extra\n")
  const base = await save("08", "Initial")
  const onto = await save("10", "Current", base)
  for (const [name, text] of Object.entries(localFiles)) await write(root, name, text)
  const local = await save("09", "Older proof", base)
  await write(root, log, "Uncommitted log draft\n")
  await write(root, file, "Uncommitted card draft\n")
  const paths = deliveryPaths({ root, env: process.env })
  t.after(() => removeWorktree(run, paths))
  return { root, run, checked, spawnGit, paths, file, log, base, onto, local }
}

function syntheticTips({ root, spawnGit, local, onto }, inspect) {
  const ok = stdout => ({ status: 0, stdout, stderr: "" })
  return (cmd, args, opts) => {
    if (args.includes("symbolic-ref")) return ok("main")
    if (args.includes("branch.main.remote")) return ok("origin")
    if (args.includes("branch.main.merge")) return ok("refs/heads/main")
    if (args.includes("@{u}")) return ok("refs/remotes/origin/main")
    if (args.includes("fetch")) return ok("")
    if (args.includes("update-ref") && !args.some(arg => arg.startsWith("refs/desk/header-edits/"))) return ok("")
    if (args[1] === root && args.includes("rev-parse") && args.at(-1) === "HEAD") return ok(local)
    if (args.includes("rev-parse") && args.at(-1) === "refs/remotes/origin/main") return ok(onto)
    const result = inspect(args, opts)
    if (result) return result
    assert.ok(!args.includes("push"))
    return spawnGit(cmd, args, opts)
  }
}

test("#3593: refusal of a generated step log cannot publish or credit its source card separately", async (t) => {
  const unrelated = "release/readme.md"
  const fixture = await divergentStepCards(t, { [unrelated]: "Independent change\n" })
  const { root, checked, file, log, local } = fixture
  const candidates = []
  const spawnGit = syntheticTips(fixture, args => {
    if (!args.includes("push")) return
    const candidate = args.at(-1).split(":")[0]
    candidates.push(candidate)
    if (checked("show", `${candidate}:${log}`).includes("Older proof")) {
      return { status: 1, stdout: "", stderr: `cit.context-guard.tree/1\n::error::${log}: refused log\n` }
    }
    return { status: 0, stdout: "", stderr: "" }
  })
  const result = deliver({ root, spawnGit })
  assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
  assert.equal(result.delivered.includes(local), false)
  assert.equal(candidates.length, 1, "a second candidate would lose the generated earlier row")
  assert.match(checked("show", `${candidates[0]}:${file}`), /Current/u)
  assert.match(checked("show", `${candidates[0]}:${log}`), /Older proof/u)
  assert.equal(result.quarantine, undefined, "retry must replay the original card edit")

  // Retrying the original save rebuilds both files. An unrelated refusal can still be isolated.
  let accepted
  const retry = deliver({ root, spawnGit: syntheticTips(fixture, args => {
    if (!args.includes("push")) return
    const candidate = args.at(-1).split(":")[0]
    if (checked("ls-tree", candidate, "--", unrelated)) {
      return { status: 1, stdout: "", stderr: `cit.context-guard.tree/1\n::error::${unrelated}: refused note\n` }
    }
    accepted = candidate
    return { status: 0, stdout: "", stderr: "" }
  }) })
  assert.equal(retry.state, "partial", JSON.stringify(retry))
  assert.deepEqual(retry.paths, [unrelated])
  assert.match(checked("show", `${accepted}:${file}`), /Current/u)
  assert.match(checked("show", `${accepted}:${log}`), /Older proof/u)
})

test("#3593: replay appends to the tracked log outside the sparse pick and leaves local drafts alone", async (t) => {
  const { root, run, checked, spawnGit, paths, file, log, onto, local } = await divergentStepCards(t)
  const build = spawnGit => replay({ git: run, spawnGit, paths, onto, commits: [local], prefix: "", unread: [] })
  const result = build(spawnGit)
  assert.deepEqual(result.replayed, [local], JSON.stringify(result))
  const merged = checked("show", `${result.head}:${file}`)
  assert.deepEqual(readSteps(merged).rows?.map(row => row.evidence), ["Current"])
  assert.doesNotMatch(merged, /Older proof/u)
  assert.match(checked("show", `${result.head}:${log}`), /^# Log\n\nKeep me\.\n\n## 2026-12-21 10:00\n\n.*Older proof/u)
  assert.match(checked("show", `${result.head}:release/other/log.md`), /^# Other\r\n\r\nNo final newline\r\n\r\n## /u)
  assert.match(checked("show", `${result.head}:release/solo/task.md`), /## Progress log[\s\S]*Older proof/u)
  assert.equal(await fs.readFile(path.join(root, log), "utf8"), "Uncommitted log draft\n")
  assert.equal(await fs.readFile(path.join(root, file), "utf8"), "Uncommitted card draft\n")
  const logBlob = checked("rev-parse", `${onto}:${log}`)
  const otherBlob = checked("rev-parse", `${onto}:release/other/log.md`)
  const refused = build((cmd, args, opts) => {
    if (args.includes("ls-files")) {
      if (args.at(-1).endsWith(log)) return { status: 0, stdout: `120000 ${logBlob} 0\t${log}\0`, stderr: "" }
      if (args.at(-1).endsWith("extra/log.md")) return { status: 0, stdout: `100644 ${logBlob} 2\trelease/extra/log.md\0`, stderr: "" }
      if (args.at(-1).endsWith("solo/log.md")) return { status: 1, stdout: "", stderr: "read failed" }
    }
    if (args.includes("cat-file") && args.at(-1) === otherBlob) return { status: 0, stdout: "binary\0log", stderr: "" }
    return spawnGit(cmd, args, opts)
  })
  assert.deepEqual(refused.skipped, [{ commit: local, paths: ["release/extra/task.md", "release/other/task.md", file, "release/solo/task.md"] }])
  assert.equal(refused.head, onto)
})

test("#3593: a withheld card merges its step and log together without overwriting an independently held log", async (t) => {
  const fixture = await divergentStepCards(t)
  const { root, checked, file, log, base, onto, local } = fixture
  const solo = "release/solo/task.md"
  const other = "release/other/task.md"
  const otherLog = "release/other/log.md"
  const extra = "release/extra/task.md"
  const same = "release/same/task.md"
  const track = "release/track.md"
  const paths = [file, solo, other, otherLog, extra, same, track].map(path => ({
    path, onto_entry: { mode: "100644", type: "blob", sha: checked("rev-parse", `${base}:${path}`) },
  }))
  // Only the commit objects exist. Supply both tips and stop at the proposed tree, with no remote or checkout move.
  let tree
  const inspect = syntheticTips(fixture, (args, opts) => {
    if (args.includes("hash-object") && opts.input.startsWith("# Extra")) return { status: 1, stdout: "", stderr: "cannot save log" }
    if (args.includes("commit-tree") && args.includes("desk: publish reconciled workspace changes")) {
      tree = args[args.indexOf("commit-tree") + 1]
      return { status: 1, stdout: "", stderr: "stop at tree" }
    }
  })
  const result = deliver({
    root, spawnGit: inspect,
    quarantine: { base_head: local, remote_tip: base, withheld_commits: [local], skipped_commits: [], paths },
  })
  assert.ok(tree, JSON.stringify(result))
  assert.deepEqual(readSteps(checked("show", `${tree}:${file}`)).rows.map(row => row.evidence), ["Current"])
  assert.match(checked("show", `${tree}:${log}`), /Keep me\.[\s\S]*Older proof/u)
  assert.match(checked("show", `${tree}:${solo}`), /## Progress log[\s\S]*Older proof/u)
  const header = checked("show", `${tree}:${track}`)
  assert.match(header, /^scope: Current$/mu)
  assert.match(header, /## Progress log[\s\S]*scope.*Older proof/u)
  assert.equal(checked("show", /git show (refs\/desk\/header-edits\/[a-f0-9]+)/u.exec(header)[1]), checked("show", `${local}:${track}`))
  for (const path of [other, otherLog, extra, "release/extra/log.md", same]) assert.equal(checked("show", `${tree}:${path}`), checked("show", `${onto}:${path}`))
})

test("#3777: an unreadable source date leaves the card pending in replay and quarantine", async (t) => {
  const fixture = await divergentStepCards(t)
  const { root, checked, local, onto, base, run, paths, spawnGit, file } = fixture
  const track = "release/track.md"
  const other = "release/other/task.md"
  const extra = "release/extra/task.md"
  const fails = args => {
    if (!args.includes("log") || !args.includes("--format=%ct")) return
    if (args.includes(onto) && args.at(-1).endsWith(track)) return { status: 128, stderr: "read failed" }
    if (args.includes(onto) && args.at(-1).endsWith(other)) return { status: 0, stdout: "" }
    if (args.includes(local) && args.at(-1).endsWith(extra)) return { status: 0, stdout: "1e12\n" }
  }
  let pathRead
  const build = replay({
    git: run, paths, onto, commits: [local], prefix: "", unread: [],
    spawnGit: (cmd, args, opts) => {
      if (args.includes("log") && args.includes("--format=%ct")) {
        if (args.includes(onto)) pathRead = args.at(-1)
        if (args.includes(local) && pathRead.endsWith(extra)) return { status: 128, stderr: "source missing" }
      }
      return fails(args) ?? spawnGit(cmd, args, opts)
    },
  })
  assert.deepEqual(build.skipped, [{ commit: local, paths: [extra, other, track] }])
  assert.deepEqual(build.replayed, [])
  assert.equal(build.head, onto)

  let tree
  const inspect = syntheticTips(fixture, args => {
    if (args.includes("commit-tree") && args.includes("desk: publish reconciled workspace changes")) {
      tree = args[args.indexOf("commit-tree") + 1]
      return { status: 1, stderr: "stop at tree" }
    }
    return fails(args)
  })
  const held = [track, other, extra, file].map(path => ({
    path, onto_entry: { mode: "100644", type: "blob", sha: checked("rev-parse", `${base}:${path}`) },
  }))
  const result = deliver({ root, spawnGit: inspect,
    quarantine: { base_head: local, remote_tip: base, withheld_commits: [local], skipped_commits: [], paths: held },
  })
  assert.ok(tree, JSON.stringify(result))
  for (const path of [track, other, extra]) assert.equal(checked("show", `${tree}:${path}`), checked("show", `${onto}:${path}`))
  assert.match(checked("show", `${tree}:release/ship/log.md`), /Older proof/u, "distinct card times need no Git tie-break")
})

test("#3777: only a prior save can supply a missing upstream path’s time", async (t) => {
  const { desk, elsewhere } = await mkShared()
  const file = "release/ship/task.md"
  const onto = git(desk, ["rev-parse", "HEAD"]).trim()
  await commit(desk, file, "---\ntitle: Ship\n---\nLocal line\n", "local")
  await commit(elsewhere, file, "---\ntitle: Ship\n---\nRemote line\n", "remote")
  git(desk, ["fetch", "-q", elsewhere, "main"])
  const commits = ["HEAD", "FETCH_HEAD"].map(ref => git(desk, ["rev-parse", ref]).trim())
  const paths = deliveryPaths({ root: desk, env: process.env })
  const run = runner(spawnSync, desk)
  t.after(() => removeWorktree(run, paths))
  const build = spawnGit => replay({ git: run, paths, onto, commits, prefix: "", unread: [], spawnGit })
  const merged = build(spawnSync)
  assert.deepEqual(merged.replayed, commits)
  const text = git(desk, ["show", `${merged.head}:${file}`])
  assert.match(text, /Local line/u)
  assert.match(text, /Remote line/u)
  const bad = build(intercept(args => args.includes("--no-walk=unsorted"), () => ({ status: 0, stdout: "99999999999999999999\n" })))
  assert.deepEqual(bad.skipped, [{ commit: commits[1], paths: [file] }])
})

test("#3777: sync cannot credit a refused track or discard a header it could not retain", async (t) => {
  const fixture = await divergentStepCards(t)
  const { root, checked, local, onto, run, paths, spawnGit } = fixture
  const track = "release/track.md"
  const ref = `refs/desk/header-edits/${checked("rev-parse", `${local}:${track}`)}`
  const build = () => replay({ git: run, spawnGit, paths, onto, commits: [local], prefix: "", unread: [] })
  checked("update-ref", ref, onto)
  assert.deepEqual(build().skipped, [{ commit: local, paths: [track] }])
  assert.equal(checked("rev-parse", ref), onto, "never replace another recovery record")
  checked("update-ref", "-d", ref, onto)
  let pushes = 0
  const result = deliver({ root, spawnGit: syntheticTips(fixture, args => {
    if (!args.includes("push")) return
    pushes++
    return { status: 1, stdout: "", stderr: `cit.context-guard.tree/1\n::error::${track}: refused track\n` }
  }) })
  assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
  assert.equal(pushes, 1)
  assert.equal(result.delivered.includes(local), false)
  assert.deepEqual(build().replayed, [local], "an identical retained blob is safe to reuse")
  assert.equal(checked("show", ref), checked("show", `${local}:${track}`))
})

test("#3777: a default-branch sync keeps both rulings, with only the newer one active", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const track = "release/track.md"
  const task = "release/ship/task.md"
  const log = "release/ship/log.md"
  const save = async (root, hour, scope, title, evidence, metadata) => {
    await write(root, track, `---\nscope: ${scope}\ncustom: ${metadata}\nupdated: 2026-12-21T${hour}:00:00Z\n---\n# Release\n`)
    const step = stepsCard(hour, `| build | — | — | in progress | ${evidence} |`)
    await write(root, task, step.replace("title: Ship", `title: ${title}`))
    git(root, ["add", "release"])
    git(root, ["commit", "-qm", title])
  }
  await write(desk, log, "# Log\n\nPrior entry.\n")
  await save(desk, "08", "old", "Ship", "Initial", "base")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await save(elsewhere, "09", "their ruling", "Check staging", "First check", "earlier metadata")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await save(desk, "10", "mine", "Check production", "Second check", "current metadata")

  requireLinear(origin)
  const sync = () => runPushWorker({ root: desk, clock: instantClock, fileProblem: () => assert.fail("must not file") })
  assert.deepEqual(await sync(), { result: "ok" })
  const read = file => bare(origin, ["show", `main:${file}`])
  const published = [track, task, log].map(read)
  const [trackText, taskText, history] = published
  assert.equal(parseMarkdownText(trackText, track).data.scope, "mine")
  assert.match(trackText, /## Progress log[\s\S]*scope.*their ruling/u)
  assert.doesNotMatch(trackText + history, /earlier metadata/u)
  const ref = /git show (refs\/desk\/header-edits\/[a-f0-9]+)/u.exec(trackText)
  assert.ok(ref)
  assert.match(git(desk, ["show", ref[1]]), /^custom: earlier metadata$/mu)
  assert.equal(bare(origin, ["for-each-ref", "refs/desk/header-edits"]), "")
  assert.equal(parseMarkdownText(taskText, task).data.title, "Check production")
  assert.deepEqual(readSteps(taskText).rows.map(row => row.evidence), ["Second check"])
  assert.match(history, /Prior entry\.[\s\S]*title.*Check staging/u)
  assert.match(history, /Earlier edit to the same step: .*First check/u)
  assert.doesNotMatch(history + trackText, /edit to `updated`|08:00:00|09:00:00/u)
  assert.deepEqual(await sync(), { result: "ok" })
  assert.deepEqual([track, task, log].map(read), published)
  for (const file of [track, task, log]) assert.equal(await fs.readFile(path.join(desk, file), "utf8"), read(file))
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3777: an unrelated last save cannot decide earlier card conflicts in the same replay", async (t) => {
  const { origin, desk, elsewhere } = await mkShared()
  const file = "release/ship/task.md"
  const save = async (root, hour, decision, target = file) => {
    const text = `---\ntitle: ${decision}\nupdated: 2026-12-21T08:00:00Z\n---\n\n**Next step:** Check ${decision}.\n`
    await write(root, target, text)
    git(root, ["add", "--", target])
    const stamp = `2026-12-21T${hour}:00:00Z`
    const result = spawnSync("git", ["-C", root, "commit", "-qm", decision], {
      encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(root, ["log", "-1", "--format=%ct"]).trim(), String(Date.parse(stamp) / 1000))
  }
  await save(desk, "08", "base")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await save(elsewhere, "10", "upstream")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await save(desk, "09", "first")
  await save(desk, "11", "last")
  await save(desk, "12", "independent", "release/other/task.md")
  git(desk, ["fetch", "-q"])
  const onto = git(desk, ["rev-parse", "origin/main"]).trim()
  const commits = undeliveredCommits({ root: desk })
  const paths = deliveryPaths({ root: desk, env: process.env })
  const run = runner(spawnSync, desk)
  t.after(() => removeWorktree(run, paths))
  const noPrior = intercept(args => args.includes("log") && args.includes("--no-walk=unsorted"), () => ({ status: 128, stderr: "unreadable" }))
  const blocked = replay({ git: run, spawnGit: noPrior, paths, onto, commits, prefix: "", unread: [] })
  assert.deepEqual(blocked.skipped, [{ commit: commits[1], paths: [file] }])
  assert.match(git(desk, ["show", `${blocked.head}:${file}`]), /^title: upstream$/mu)
  const result = deliver({ root: desk })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.deepEqual(result.skipped, [])
  const text = bare(origin, ["show", `main:${file}`])
  assert.equal(parseMarkdownText(text, file).data.title, "last", text)
  assert.deepEqual(text.match(/^\*\*Next step:\*\* .*$/gmu), ["**Next step:** Check last."])
  assert.match(text, /Other edit to `title`: `"first"`/u)
  assert.match(text, /Other edit to `title`: `"upstream"`/u)
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), text)
})

test("#3777: a merged alias must still read the value on the side that supplied it", () => {
  const card = (title, scope) => `---\ntitle: &x ${title}\nscope: ${scope}\n---\n# Card\n`
  const base = card("Blue", "Base")
  const older = card("Green", "Green")
  const newer = card("Blue", "*x")
  const union = (_, o) => o
  for (const [ours, theirs] of [[older, newer], [newer, older]]) {
    assert.equal(mergeDeskText({ file: "track.md", base, ours, theirs, oursIsNewer: ours === newer, union }), null)
  }
  const safe = mergeDeskText({ base, ours: newer, theirs: card("Blue", "Green"), oursIsNewer: true, union })
  assert.equal(parseMarkdownText(safe, "task.md").data.scope, "Blue")
  assert.match(safe, /## Progress log[\s\S]*scope.*Green/u)
  const indirect = mergeDeskText({ base: newer, ours: card("Red", "*x"), theirs: card("Blue", "Green"), oursIsNewer: true, union })
  assert.equal(parseMarkdownText(indirect, "task.md").data.scope, "Red")
  assert.match(indirect, /## Progress log[\s\S]*scope.*Green/u)
})

test("#3777: matching card times use the commit order and make no claim about edit order", () => {
  const card = scope => `---\nscope: ${scope}\nupdated: 2026-12-21T10:00:00Z\n---\n# Track\n`
  for (const oursIsNewer of [true, false, undefined]) {
    const text = mergeDeskText({ base: card("base"), ours: card("here"), theirs: card("there"), oursIsNewer, union: (_, o) => o })
    assert.equal(parseMarkdownText(text, "track.md").data.scope, oursIsNewer ? "here" : "there")
    assert.match(text, oursIsNewer ? /## Progress log[\s\S]*there/u : /## Progress log[\s\S]*here/u)
    assert.doesNotMatch(text, /Earlier/u)
  }
})

test("#3777: a private value, including one inside a display field, never becomes a log excerpt", () => {
  const card = value => `---\nscope: ${value}\n---\n# Card\n`
  for (const value of ["ghp_example", "Avoid ghp_example", "[internal]"]) {
    const result = mergeDeskText({
      base: card("old"), ours: card("current"), theirs: card(value), oursIsNewer: true, union: (_, o) => o,
      keepHeader: () => "refs/desk/header-edits/local",
    })
    assert.match(result, /git show refs\/desk\/header-edits\/local/u)
    assert.ok(!result.includes(value))
  }
})

test("#3777: only divergent card values go to history, not formatting, comments or clocks", () => {
  const card = fields => `---\n${fields}---\n# Card\n`
  const base = card("scope: old\ntitle: Same\ncategory: removed\n")
  const early = card("scope: |-\n  first ruling\n  ## Steps\ntitle: 'Same' # private comment\nstatus: paused\n")
  const late = card("title: New\ncategory: work\nstatus: paused\n")
  for (const [ours, theirs] of [[early, late], [late, early]]) {
    const merge = file => mergeDeskText({ file, base, ours, theirs, oursIsNewer: ours === late, union: (_, o) => o })
    const result = merge("task.md")
    assert.deepEqual(parseMarkdownText(result, "task.md").data, { title: "New", category: "work", status: "paused" })
    assert.match(result, /scope.*first ruling\\n## Steps/u)
    assert.match(result, /category.*removed/u)
    assert.doesNotMatch(result, /edit to `(?:title|status)`|private comment|^## Steps$/mu)
    assert.equal(merge("other.md"), late)
  }
})

test("mergeDeskText keeps both bodies' lines and merges frontmatter key by key, the newer side winning a key both changed", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const base = "---\n# kept preface\ntitle: T\nstatus: doing\nowner: ari\ntags:\n  - one\nupdated: 2026-10-28T10:00:00Z\n---\nbody\n"
  const ours = "---\n# kept preface\ntitle: T\nstatus: review\nowner: ari\ntags:\n  - one\n  - two\nupdated: 2026-10-29T09:00:00Z\n---\nbody\nours line\n"
  const theirs = "---\n# new preface\ntitle: T\nstatus: done\ntags:\n  - one\nupdated: 2026-10-29T14:00:00Z\nsignoff: yes\n---\nbody\ntheirs line\n"
  const merged = mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })
  assert.equal(merged, "---\n# new preface\ntitle: T\nstatus: done\ntags:\n  - one\n  - two\nupdated: 2026-10-29T14:00:00Z\nsignoff: yes\n---\nbody\nours line\ntheirs line\n\n## Progress log\n\n- 2026-10-29: Earlier edit to `status`: `\"review\"`\n")

  // Without update times, the caller's commit-time answer decides; the older side's deletion of an untouched key stands.
  const plain = (fields) => `---\n${fields}---\nx\n`
  assert.equal(mergeDeskText({ base: plain("a: 1\nb: 1\n"), ours: plain("a: 2\nb: 1\n"), theirs: plain("a: 3\n"), oursIsNewer: true, union }), "---\na: 2\n---\nx\n")
  assert.equal(mergeDeskText({ base: plain("a: 1\n"), ours: plain("a: 2\n"), theirs: plain("a: 3\n"), oursIsNewer: false, union }), "---\na: 3\n---\nx\n")
  assert.equal(mergeDeskText({ base: plain("a: 1\nupdated: not a date\n"), ours: plain("a: 2\nupdated: not a date\n"), theirs: plain("a: 3\nupdated: not a date\n"), oursIsNewer: true, union }), "---\na: 2\nupdated: not a date\n---\nx\n")
  // A file without frontmatter on every side is one line merge; a header on one side only is left unresolved (it used to be line-unioned into the body).
  assert.equal(mergeDeskText({ base: "a\n", ours: "a\nc\n", theirs: "a\nb\n", oursIsNewer: true, union }), "a\nc\nb\n")
  assert.equal(mergeDeskText({ base: "a\n", ours: "---\nk: v\n---\na\n", theirs: "a\nb\n", oursIsNewer: true, union }), null)
})

// The header of a card is never joined by a line union: a union of two headers repeats every key. A merge that cannot
// be done safely returns null (unresolved), which `resolveConflict` reports as a skipped commit with its bytes intact.
test("mergeDeskText never line-unions a header: unsafe or ambiguous headers stay unresolved, a truly empty base merges additively", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  let unioned = 0
  const counting = (...args) => { unioned += 1; return union(...args) }
  const merge = (base, ours, theirs, extra = {}) => mergeDeskText({ base, ours, theirs, oursIsNewer: true, union: counting, ...extra })
  const card = (fields, body = "x\n") => `---\n${fields}---\n${body}`

  // Plain text, with no header anywhere, is still one line merge (also CRLF text that merely contains a --- rule later).
  assert.equal(merge("a\n", "a\nb\n", "a\nc\n"), "a\nb\nc\n")
  assert.equal(merge("", "a\r\n", "b\r\n"), "a\r\nb\r\n")
  assert.equal(merge("a\n", "a\n---\nk: v\n---\n", "a\nb\n"), "a\n---\nk: v\nb\n")

  // Empty base, both sides headed: identical keys once, one-sided keys kept, body unioned.
  assert.equal(merge("", card("title: T\nstatus: doing\n", "one\n"), card("title: T\nowner: ari\n", "two\n")), card("title: T\nstatus: doing\nowner: ari\n", "one\ntwo\n"))
  // Multiline and flow values are carried whole and never edited; a quoted key is not an identity Desk can bind, so it is unresolved.
  const rich = "note: |\n  title: not a key\n  more\nlist: [a, b]\n"
  assert.equal(merge("", card(rich), card(rich)), card(rich))
  assert.equal(merge("", card(rich.replace(/\n/gu, "\r\n"), "x\r\n"), card(rich.replace(/\n/gu, "\r\n"), "x\r\n")).includes("note: |\r\n"), true)
  assert.equal(merge("", card(`"quoted key": 1\n${rich}`), card(`"quoted key": 1\n${rich}`)), null)
  // The same key with different values on an empty base is not guessed, newer or not.
  unioned = 0
  assert.equal(merge("", card("title: T\nstatus: doing\n"), card("title: T\nstatus: done\n")), null)
  assert.equal(merge("", card("status: doing\n"), card("status: done\n"), { oursIsNewer: false }), null)
  assert.equal(unioned, 0)

  // A nonempty base without a header never becomes an empty base.
  assert.equal(merge("a\n", card("title: T\n"), card("title: T\n")), null)
  // One side headed beside a headerless side is ambiguous, whatever the base.
  assert.equal(merge("a\n", card("k: v\n", "a\n"), "a\nb\n"), null)
  assert.equal(merge("", "a\n", card("k: v\n")), null)
  // An opening fence with no closing one, and an already-repeated key, are corrupt on whichever side they are.
  assert.equal(merge("", "---\ntitle: T\nbody\n", card("title: T\n")), null)
  assert.equal(merge("", card("title: T\n"), "---\ntitle: T\nbody\n"), null)
  assert.equal(merge(card("title: T\n"), card("title: T\ncreated: 1\ncreated: 1\n"), card("title: T\n")), null)
  assert.equal(merge("", card("created: 1\ncreated: 1\n"), card("created: 1\ncreated: 1\n")), null)
  assert.equal(merge(card("title: T\ncreated: 1\ncreated: 1\n"), card("title: T\n"), card("title: T\n")), null)
  assert.equal(unioned, 0, "no header was ever unioned")
})

// A header's keys are matched by what the parser reads, not by spelling, and anything not provably safe stays unresolved.
test("mergeDeskText add/add: quoted, flow and merge-key headers are never joined into repeated or guessed metadata", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const merge = (ours, theirs, extra = {}) => mergeDeskText({ base: "", ours, theirs, oursIsNewer: true, union, ...extra })
  const card = (fields, body = "x\n") => `---\n${fields}---\n${body}`

  // The same key spelled quoted on one side and plain on the other is one key with two values.
  assert.equal(merge(card("\"title\": One\n"), card("title: Two\n")), null)
  assert.equal(merge(card("title: Two\n"), card("\"title\": One\n")), null)
  assert.equal(merge(card("\"title\": One\n"), card("title: One\nowner: ari\n")), null, "an equal value does not make an unsupported spelling supported")
  // A flow mapping is not concatenated with block fields.
  assert.equal(merge(card("{title: One}\n"), card("owner: ari\n")), null)
  assert.equal(merge(card("owner: ari\n"), card("{title: One}\n")), null)
  // A merge key hides a shared key whose values differ.
  assert.equal(merge(card("defaults: &d {status: doing}\n<<: *d\n"), card("status: done\n")), null)
  assert.equal(merge(card("status: done\n"), card("defaults: &d {status: doing}\n<<: *d\n"), { oursIsNewer: false }), null)
  // A shared key whose raw block is identical but whose alias reads a different value is not guessed, in either order or newer choice.
  const aliasOne = card("left: &x One\ntitle: *x\n")
  const aliasTwo = card("right: &x Two\ntitle: *x\n")
  for (const oursIsNewer of [true, false]) {
    assert.equal(merge(aliasOne, aliasTwo, { oursIsNewer }), null)
    assert.equal(merge(aliasTwo, aliasOne, { oursIsNewer }), null)
  }
  // The same alias reading the same value on both sides is safe.
  assert.equal(merge(card("left: &x One\ntitle: *x\n"), card("left: &x One\ntitle: *x\nowner: ari\n")), card("left: &x One\ntitle: *x\nowner: ari\n"))
  // Safe plain keys still merge, comments and multiline values are carried whole.
  const rich = "# note\ntitle: T\nbody: |\n  status: not a key\n"
  assert.equal(merge(card(rich), card("title: T\nowner: ari\n")), card(`${rich}owner: ari\n`))
})

// A three-way header merge works on raw spellings; its result is read back so a quoted and a plain spelling of one key never publish a repeated key.
test("mergeDeskText with a common header never returns a repeated key, whichever side spells it quoted", () => {
  let unioned = 0
  const union = (base, ours, theirs) => { unioned += 1; return `${ours}${theirs}` }
  const card = (fields) => `---\n${fields}---\nx\n`
  const base = card("title: Base\n")
  for (const oursIsNewer of [true, false]) {
    assert.equal(mergeDeskText({ base, ours: card("title: One\n"), theirs: card("\"title\": Two\n"), oursIsNewer, union }), null)
    assert.equal(mergeDeskText({ base, ours: card("\"title\": Two\n"), theirs: card("title: One\n"), oursIsNewer, union }), null)
  }
  assert.equal(mergeDeskText({ base: card("title: &old Base\n"), ours: card("title: One\n"), theirs: card("title: &old Base\nscope: *old\n"), oursIsNewer: true, union }), null)
  assert.equal(unioned, 0, "no body is unioned for an unresolved header")
  // The ordinary common-base policy is unchanged: the newer side wins a key both changed, a key only one changed is taken.
  assert.equal(mergeDeskText({ base: card("a: 1\nb: 1\n"), ours: card("a: 2\nb: 1\n"), theirs: card("a: 3\nb: 4\n"), oursIsNewer: true, union: (b, o) => o }), card("a: 2\nb: 4\n"))
})

test("mergeDeskText leaves a header that is not a plain mapping, or has text before its first key, unresolved", () => {
  const union = (base, ours) => ours
  const merge = (ours, theirs) => mergeDeskText({ base: "", ours, theirs, oursIsNewer: true, union })
  const card = (fields) => `---\n${fields}---\nx\n`
  assert.equal(merge(card("just a scalar\n"), card("just a scalar\n")), null)
  assert.equal(merge(card("- a\n- b\n"), card("- a\n- b\n")), null)
  // A complex key has no `key:` line, so its text before the first key cannot be carried.
  assert.equal(merge(card("? title\n: v\n"), card("? title\n: v\n")), null)
  // Blank lines and comments before the first key are carried, but two different ones are not guessed between.
  assert.equal(merge(card("# note\n\ntitle: T\n"), card("# note\n\ntitle: T\nowner: ari\n")), card("# note\n\ntitle: T\nowner: ari\n"))
  assert.equal(merge(card("# one\ntitle: T\n"), card("# two\nowner: ari\n")), null)
  // Joining the sides moves an alias behind the other side's redefinition of its anchor, so the result would read a different value.
  assert.equal(merge(card("x: &a 1\nz: &a 2\n"), card("x: &a 1\nw: *a\n")), null)
})

test("mergeDeskText only line-unions text with no header on all three inputs, and a byte-order-marked header is never unioned", () => {
  let unioned = 0
  const union = (base, ours, theirs) => { unioned += 1; return `${ours}${theirs}` }
  const merge = (base, ours, theirs) => mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })

  // A headed base with both sides plain (the header was removed on both) is left unresolved.
  assert.equal(merge("---\nk: v\n---\na\n", "a\nb\n", "a\nc\n"), null)
  assert.equal(unioned, 0)
  // A header behind a byte-order mark is recognised as a header, never unioned, and its bytes are never rewritten.
  assert.equal(merge("", "\uFEFF---\ntitle: One\n---\nx\n", "\uFEFF---\ntitle: Two\n---\ny\n"), null)
  assert.equal(merge("", "\uFEFF---\ntitle: One\n---\nx\n", "a\n"), null)
  assert.equal(merge("\uFEFF---\nk: v\n---\na\n", "a\nb\n", "a\nc\n"), null)
  assert.equal(unioned, 0)
  // Ordinary all-plain text, with or without a base, still unions (a byte-order mark before plain text is plain).
  assert.equal(merge("a\n", "a\nb\n", "a\nc\n"), "a\nb\na\nc\n")
  assert.equal(merge("", "\uFEFFa\n", "b\n"), "\uFEFFa\nb\n")
  assert.equal(unioned, 2)
})

// The real replay path: both machines add the same card path (an add/add conflict has an empty base). A line union of the two
// headers used to publish every key twice. This reproduces two copies only; it does not explain a card with 41 copies.
test("an add/add card conflict with differing headers is never published with repeated keys; the commit stays skipped and the remote bytes stay", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const theirs = "---\ntitle: New\nstatus: done\ncreated: 2026-10-29T09:00:00Z\nupdated: 2026-10-29T09:00:00Z\n---\n\n## Progress\n\n- elsewhere\n"
  const ours = "---\ntitle: New\nstatus: doing\ncreated: 2026-10-29T10:00:00Z\nupdated: 2026-10-29T10:00:00Z\n---\n\n## Progress\n\n- desk\n"
  await commit(elsewhere, "tasks/new.md", theirs, "elsewhere: add card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/new.md", ours, "desk: add card")

  const result = deliver({ root: desk })

  const landed = bare(origin, ["show", "main:tasks/new.md"])
  for (const key of ["title", "status", "created", "updated"]) {
    assert.equal(landed.split("\n").filter((line) => line.startsWith(`${key}:`)).length, 1, `${key} is written once:\n${landed}`)
  }
  assert.equal(landed, theirs, "the remote's card is untouched")
  assert.deepEqual(result.delivered, [], JSON.stringify(result))
  assert.deepEqual(result.skipped.map((item) => item.paths), [["tasks/new.md"]])
  assert.equal(git(desk, ["show", "HEAD:tasks/new.md"]), ours, "the desk's own card is untouched")
})

test("an add/add card conflict with identical shared and one-sided keys replays to one header", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/new.md", "---\ntitle: New\nstatus: doing\n---\nremote body\n", "elsewhere: add card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/new.md", "---\ntitle: New\nowner: ari\n---\nlocal body\n", "desk: add card")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  // The newer side's keys come first: the desk's commit is the later one.
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "---\ntitle: New\nowner: ari\nstatus: doing\n---\nremote body\nlocal body\n")
})

test("undeliveredCommits is null without an upstream, and leaves out commits already delivered as a resolved copy", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  const [first, second] = undeliveredCommits({ root: desk })
  assert.deepEqual(undeliveredCommits({ root: desk, delivered: [first] }), [second])
  git(desk, ["branch", "-q", "--unset-upstream"])
  assert.equal(undeliveredCommits({ root: desk }), null)
})

test("deliver refuses a checkout with no branch or upstream, and reports a fetch that fails or times out", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const fetchFails = (answer) => intercept((args) => args.includes("fetch"), answer)
  assert.deepEqual(deliver({ root: desk, spawnGit: fetchFails(() => ({ status: 1, stdout: "", stderr: "\nfatal: refusing for an odd reason\n" })) }),
    { state: "failed", reason: "fetch_failed", error: "fatal: refusing for an odd reason", delivered: [], skipped: [] })
  assert.equal(deliver({ root: desk, spawnGit: fetchFails(() => ({ status: null, stdout: null, stderr: null })) }).reason, "deadline")
  git(desk, ["checkout", "-q", "--detach"])
  assert.equal(deliver({ root: desk }).reason, "no_upstream")
})

test("deliver stops at once when the push fails for an unreachable remote, and reports a worktree it cannot make", async () => {
  const { desk } = await mkDiverged()
  let pushes = 0
  const unreachable = intercept((args) => args.includes("push"), () => {
    pushes += 1
    return { status: 128, stdout: "", stderr: "fatal: unable to access 'https://example.invalid/desk.git/': Could not resolve host: example.invalid\n" }
  })
  assert.equal(deliver({ root: desk, spawnGit: unreachable }).reason, "unreachable")
  assert.equal(pushes, 1)
  const noWorktree = intercept((args) => args.includes("worktree") && args.includes("add"), () => ({ status: 128, stdout: "", stderr: "fatal: no space left on device\n" }))
  assert.deepEqual(deliver({ root: desk, spawnGit: noWorktree }), { state: "failed", reason: "replay_failed", error: "fatal: no space left on device", delivered: [], skipped: [] })
})

test("a worktree Git refuses to add because another worker's is half made is added on the next try, and one it keeps refusing is reported", async () => {
  const half = { status: 128, stdout: "", stderr: "Preparing worktree (detached HEAD 488de6e)\nfatal: failed to read .git/worktrees/other/commondir: No error\n" }
  const refusing = (times) => {
    let adds = 0
    const spawnGit = intercept((args) => args.includes("worktree") && args.includes("add") && (adds += 1) <= times, () => half)
    return { spawnGit, adds: () => adds }
  }
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/other.md", "o\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/b.md", "b\n", "here")
  git(desk, ["fetch", "-q"])
  const always = refusing(Infinity)
  assert.equal(deliver({ root: desk, spawnGit: always.spawnGit }).reason, "replay_failed")
  assert.equal(always.adds(), 5)
  assert.equal(deliver({ root: desk, spawnGit: refusing(2).spawnGit }).state, "delivered")
})

test("a worktree whose folder another worker's prune removed mid-add is added on the next try", async () => {
  // `git worktree prune` deletes `.git/worktrees` once it is empty, between another add making that folder and its own one inside it.
  const pruned = [
    "Preparing worktree (detached HEAD 872d563)\nfatal: could not create directory of '.git/worktrees/x.deliver': No such file or directory\n",
    "Preparing worktree (detached HEAD a541002)\nfatal: could not open '.git/worktrees/x.deliver/locked' for writing: No such file or directory\n",
  ]
  for (const stderr of pruned) {
    const { desk, elsewhere } = await mkShared()
    await commit(elsewhere, "tasks/other.md", "o\n", "elsewhere")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await commit(desk, "tasks/b.md", "b\n", "here")
    let adds = 0
    const spawnGit = intercept((args) => args.includes("worktree") && args.includes("add") && (adds += 1) === 1, () => ({ status: 128, stdout: "", stderr }))
    assert.equal(deliver({ root: desk, spawnGit }).state, "delivered", stderr)
    assert.equal(adds, 2)
  }
})

test("mergeDeskText repeated concurrent status/flow/returns merges never duplicate created, flow, or returns keys (#2464)", () => {
  const union = (_base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const cardOf = (fields, body = "\n# Leadership update deck\n") => serializeMarkdown(fields, body)

  let currentData = {
    schema_version: 1,
    title: "Leadership update deck",
    track: "tex-lt-review",
    status: "validating",
    created: "2026-11-30T16:45:41Z",
    updated: "2026-12-01T10:00:00Z",
    flow: {
      since: "created",
      rev: 1,
      reached: "validating",
      first_validating_at: "2026-12-01T09:00:00Z",
      first_delivered_at: null,
      delivered_at: null,
      deliveries: 0,
    },
    returns: ["2026-12-01T09:30:00Z | validating -> processing | agent_error"],
  }
  let base = cardOf(currentData)

  for (let round = 1; round <= 10; round += 1) {
    const pad = String(round).padStart(2, "0")
    const oursData = {
      ...currentData,
      status: round % 2 === 1 ? "done" : "processing",
      updated: `2026-12-05T11:${pad}:00Z`,
      flow: {
        ...currentData.flow,
        rev: currentData.flow.rev + 1,
        reached: "done",
        first_delivered_at: currentData.flow.first_delivered_at ?? `2026-12-05T11:${pad}:00Z`,
        delivered_at: `2026-12-05T11:${pad}:00Z`,
        deliveries: currentData.flow.deliveries + 1,
      },
      returns: [...currentData.returns, `2026-12-05T11:${pad}:00Z | done -> processing | changed_ask`],
    }
    const theirsData = {
      ...currentData,
      status: "validating",
      updated: `2026-12-05T10:${pad}:00Z`,
      flow: {
        ...currentData.flow,
        rev: currentData.flow.rev + 1,
      },
      returns: [...currentData.returns, `2026-12-05T10:${pad}:00Z | validating -> processing | external`],
    }
    const merged = mergeDeskText({
      base,
      ours: cardOf(oursData, `\n# Body\n- ours round ${round}\n`),
      theirs: cardOf(theirsData, `\n# Body\n- theirs round ${round}\n`),
      oursIsNewer: true,
      union,
    })
    assert.notEqual(merged, null, `round ${round} merged cleanly`)
    const parsed = parseMarkdownText(merged, "task.md")
    assert.equal(parsed.data.created, "2026-11-30T16:45:41Z")
    assert.equal((merged.match(/^created:/gmu) ?? []).length, 1, `round ${round}: single created key`)
    assert.equal((merged.match(/^flow:/gmu) ?? []).length, 1, `round ${round}: single flow key`)
    assert.equal((merged.match(/^returns:/gmu) ?? []).length, 1, `round ${round}: single returns key`)
    currentData = parsed.data
    base = merged
  }

  // Zero-indent block sequence under returns stays unresolved rather than corrupting or duplicating keys.
  const zeroIndent = base.replace(/returns:\n {2}- /u, "returns:\n- ")
  assert.equal(mergeDeskText({ base: zeroIndent, ours: base, theirs: zeroIndent, oursIsNewer: true, union }), null)
})

// A desk can be far larger than the disk it is cloned on has room to copy (#589: a 7 GB desk on a host with 2 GB free).
// The replay worktree holds only the files the replayed commits touch, never a second copy of the whole desk.
test("the replay worktree checks out only the files the replayed commits touch", async () => {
  const { origin, desk, elsewhere } = await mkDiverged({ deskFile: "tasks/mine.md" })
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T14:00:00Z", progress: ["started", "desk progress"] }), "desk: card progress")
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "elsewhere progress"] }), "elsewhere: card progress")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const seen = []
  let pathReads = 0
  const watch = (cmd, args, opts) => {
    if (args.includes("diff-tree") && args.includes("--root")) pathReads++
    if (args.includes("cherry-pick") && !args.includes("--abort")) {
      const tree = args[args.indexOf("-C") + 1]
      seen.push(Object.fromEntries(["notes/shared.md", "notes/remote.md", "tasks/mine.md", "tasks/ship.md"].map((name) => [name, existsSync(path.join(tree, name))])))
    }
    return spawnSync(cmd, args, opts)
  }

  const result = deliver({ root: desk, spawnGit: watch })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(result.delivered.length, 2)
  assert.equal(pathReads, 1, "a complete batch without archives needs no per-commit lookup")
  assert.ok(seen.length >= 2, "the replay ran in its own worktree")
  for (const files of seen) {
    assert.equal(files["notes/shared.md"], false, "a file no replayed commit touches is not checked out")
    assert.equal(files["notes/remote.md"], false, "a file only the remote changed is not checked out")
  }
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["show", "main:notes/shared.md"]), "shared notes\n", "files outside the replay are unchanged on the remote")
  assert.equal(bare(origin, ["show", "main:notes/remote.md"]), "remote\n")
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.match(landed, /^- desk progress$/mu, "a conflict on a touched card still resolves")
  assert.match(landed, /^- elsewhere progress$/mu)
})

// Cherry-pick follows renames, so a conflict can land on a path no replayed commit touched. It still resolves.
test("a conflict that lands on a path the remote renamed, outside the replayed paths, still resolves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\nremote line\n", "elsewhere edits notes")
  git(elsewhere, ["mv", "notes/shared.md", "notes/moved.md"])
  git(elsewhere, ["commit", "-q", "-m", "elsewhere renames notes"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "notes/shared.md", "shared notes\ndesk line\n", "desk edits notes")

  const outcome = deliver({ root: desk })

  assert.deepEqual(outcome.skipped, [], JSON.stringify(outcome))
  assert.equal(outcome.delivered.length, 1)
  const landed = bare(origin, ["show", "main:notes/moved.md"])
  assert.match(landed, /^remote line$/mu)
  assert.match(landed, /^desk line$/mu)
})

// The touched-path list is read from the repository's top, whatever `diff.relative` says, and a wrong list never stops a conflict resolving.
test("in a desk below the repository top with diff.relative set, a conflicting card still resolves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "desks/ari/tasks/card.md", "remote\n", "elsewhere card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "desks/ari/tasks/card.md", "local\n", "desk card")
  git(desk, ["config", "diff.relative", "true"])

  const outcome = deliver({ root: path.join(desk, "desks", "ari") })

  assert.deepEqual(outcome.skipped, [], JSON.stringify(outcome))
  assert.equal(bare(origin, ["show", "main:desks/ari/tasks/card.md"]), "remote\nlocal\n")
})

test("a sparse replay still delivers when the touched paths cannot be read, and reports a worktree it cannot populate", async () => {
  const { origin, desk } = await mkDiverged()
  const noPaths = intercept(replayBatch, () => ({ status: 128, stdout: "", stderr: "fatal: bad object\n" }))
  const outcome = deliver({ root: desk, spawnGit: noPaths })
  assert.equal(outcome.state, "delivered", JSON.stringify(outcome))
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")

  const second = await mkDiverged()
  const noPatternFile = intercept((args) => args.includes("--git-path"), () => ({ status: 128, stdout: "", stderr: "fatal: not a git repository\n" }))
  assert.deepEqual(deliver({ root: second.desk, spawnGit: noPatternFile }), { state: "failed", reason: "replay_failed", error: "Check the replay worktree's sparse-checkout setup: could not locate the replay worktree's sparse-checkout file", delivered: [], skipped: [] })
  const noReadTree = intercept((args) => args.includes("read-tree"), () => ({ status: 128, stdout: "", stderr: "fatal: no space left on device\n" }))
  assert.deepEqual(deliver({ root: second.desk, spawnGit: noReadTree }), { state: "failed", reason: "replay_failed", error: "fatal: no space left on device", delivered: [], skipped: [] })
})

test("a lone commit Desk cannot merge is left local, nothing is pushed, and the checkout stays where it is", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "state.json", "{\"b\":1}\n", "elsewhere state")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "state.json", "{\"a\":1}\n", "desk state")
  const before = bare(origin, ["rev-parse", "main"])
  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(outcome.delivered, [])
  assert.deepEqual(outcome.skipped.map((skip) => skip.paths), [["state.json"]])
  assert.deepEqual(outcome.checkout, { state: "behind", reason: "skipped_commits" })
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
})

test("in a Crew workspace only the desk's own folder is merged automatically; binary and shared files stay real conflicts", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  for (const [file, remote, local] of [["desks/ari/tasks/card.md", "remote\n", "local\n"], ["_shared/team.md", "remote\n", "local\n"], ["desks/ari/blob.md", "remote\0\n", "local\0\n"]]) {
    await commit(elsewhere, file, remote, `elsewhere ${file}`)
    await commit(desk, file, local, `desk ${file}`)
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  const outcome = deliver({ root: path.join(desk, "desks", "ari") })
  assert.deepEqual(outcome.skipped.map((skip) => skip.paths), [["_shared/team.md"], ["desks/ari/blob.md"]])
  assert.equal(bare(origin, ["show", "main:desks/ari/tasks/card.md"]), "remote\nlocal\n")
})

test("a card one side deleted and the other changed keeps the changed copy, and two new copies of a log keep both", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  git(elsewhere, ["rm", "-q", "tasks/ship.md"])
  git(elsewhere, ["commit", "-q", "-m", "elsewhere removes the card"])
  await commit(elsewhere, "log.jsonl", "{\"from\":\"b\"}\n", "elsewhere log")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "finished"] }), "desk finishes the card")
  await commit(desk, "log.jsonl", "{\"from\":\"a\"}\n", "desk log")
  const outcome = deliver({ root: desk })
  assert.deepEqual(outcome.skipped, [])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /^- finished$/mu)
  assert.equal(bare(origin, ["show", "main:log.jsonl"]), "{\"from\":\"b\"}\n{\"from\":\"a\"}\n")
  assert.equal(outcome.checkout.state, "caught_up")
})

test("a commit with nothing left to deliver is counted delivered, and one Git will not commit is left local", async () => {
  const { desk } = await mkDiverged()
  git(desk, ["commit", "-q", "--allow-empty", "-m", "desk: empty"])
  const delivered = deliver({ root: desk })
  assert.equal(delivered.delivered.length, 2)
  assert.deepEqual(delivered.skipped, [])

  const again = await mkShared()
  await commit(again.elsewhere, "notes/shared.md", "remote\n", "elsewhere notes")
  git(again.elsewhere, ["push", "-q", "origin", "main"])
  await commit(again.desk, "notes/shared.md", "local\n", "desk notes")
  const refuse = intercept((args) => args.includes("--continue"), () => ({ status: 1, stdout: "", stderr: "error: could not commit\n" }))
  assert.deepEqual(deliver({ root: again.desk, spawnGit: refuse }).skipped.map((skip) => skip.paths), [[]])
})
