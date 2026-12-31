import { authorityRule, reportRule, scratchRule, SEND_RULE, sessionRule } from "../../../../../plugins/desk/mcp/src/activation/superpowers-context.js"
import { test, beforeEach, afterEach } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { resolveWriteTarget } from "../../../../../plugins/desk/mcp/src/util/paths.js"
import { removeTreeSync } from "../_remove_tree.js"

let fixtureRoot
beforeEach(() => {
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "superpowers-context-"))
  mkdirSync(path.join(fixtureRoot, "desk", "desks", "member"), { recursive: true })
  seedCanonicalFiles(context())
})
afterEach(() => removeTreeSync(fixtureRoot))

async function loadResolver() {
  const { resolveSuperpowersContext } = await import("../../../../../plugins/desk/mcp/src/activation/superpowers-context.js")
  return resolveSuperpowersContext
}

async function resolve(input) {
  const before = snapshotTree()
  try {
    return await (await loadResolver())(input)
  } finally {
    assert.deepEqual(snapshotTree(), before, "context resolution must preserve the complete existing tree and file bytes")
  }
}

test("the two-child evaluation includes the actual scratch brief", () => {
  const suite = JSON.parse(readFileSync(new URL("../../../../../evals/child-execution-contracts.json", import.meta.url), "utf8"))
  const scenario = suite.cases.find(item => item.id === "two-children-no-shared-names")
  assert.ok(scenario)
  assert.ok(scenario.prompt.includes(scratchRule("example-0123abcd-step-1-attempt-1")))
})

function snapshotTree() {
  return readdirSync(fixtureRoot, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name)
      return [path.relative(fixtureRoot, file), entry.isDirectory() ? null : readFileSync(file)]
    })
    .sort(([left], [right]) => left.localeCompare(right))
}

function seedCanonicalFiles(input) {
  for (const [file, bytes] of [
    [path.join(input.taskPath, "task.md"), `---\ntitle: ${path.basename(input.taskPath)}\nstatus: doing\n---\n`],
    [input.planPath, "# Fixture plan\n\nPreserve the approved fixture scope.\n"],
    [path.join(input.iterationPath, "doing.md"), "# Fixture progress\n\nRetain the recorded ruling.\n"],
  ]) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, bytes)
  }
}

function context(overrides = {}) {
  const deskRoot = path.join(fixtureRoot, "desk")
  const taskPath = path.join(deskRoot, "desks", "member", "track", "outcome")
  const iterationPath = path.join(taskPath, "repository", "2026-09-09-initial-impl")
  return {
    deskRoot,
    person: "member",
    taskPath,
    iterationPath,
    planPath: path.join(iterationPath, "planning.md"),
    evidenceRoot: path.join(fixtureRoot, "protected-evidence"),
    step: 1,
    attempt: 1,
    ...overrides,
  }
}

test("Superpowers context prints exact paths without introducing a second progress or ruling store", async () => {
  const input = context()
  const output = await resolve(input)
  const expectedScratch = output.scratchFolderName
  assert.match(expectedScratch, /^outcome-[0-9a-f]{8}-step-1-attempt-1$/u)
  const artifactDirectory = path.join(input.evidenceRoot, path.relative(input.deskRoot, input.iterationPath), "superpowers", "step-1", "attempt-1")
  assert.deepEqual(output, {
    taskCardPath: path.join(input.taskPath, "task.md"),
    iterationPath: input.iterationPath,
    planPath: input.planPath,
    progressPath: path.join(input.iterationPath, "doing.md"),
    rulingsPath: path.join(input.iterationPath, "doing.md"),
    artifactDirectory,
    briefPath: path.join(artifactDirectory, "brief.md"),
    implementationReportPath: path.join(artifactDirectory, "implementation-report.md"),
    reviewPackagePath: path.join(artifactDirectory, "review.patch"),
    reviewReportPath: path.join(artifactDirectory, "review-report.md"),
    reportWrittenBy: "coordinator",
    scratchFolderName: expectedScratch,
    prBodyFileName: `pr-body-${expectedScratch}.md`,
    briefRules: [
      "Desk-Task: track/outcome",
      "Never call task_focus; your work is credited through the Desk-Task line.",
      "Never call task_signoff.",
      "Before implementation or follow-up edits, read desk_context for track/outcome. Check task.before_editing against your assignment; coordinate with the lead if work overlaps.",
      authorityRule(null, null),
      reportRule(path.join(artifactDirectory, "implementation-report.md"), path.join(artifactDirectory, "review-report.md")),
      scratchRule(expectedScratch),
      "verify or validate in your own worktree; never in a checkout your task does not own",
      "Write down the exact path of everything you create when you create it. Delete only those paths, each by that exact path written out in full in the delete command, never through a shell variable or a command substitution; leave anything else in place and list it in your return.",
      "Respect cleanup restrictions even for throwaway files. If rm is forbidden or needs approval, leave the file in your scratch folder and report its path. Record each process you start and give it a deadline. Stop only your own process by exact PID after rechecking its identity. Never use pkill, killall or pattern kills. Verify exit or report cleanup_pending.",
      "on return list every created worktree and branch, its exact repository/path/ref, current state, owner and verified disposition in the mapped Resources record; close out only exact-owned safe resources through desk:git-hygiene",
      "when you change something people or agents use (a screen, an email, a command, an MCP tool, an error), follow desk:work-orchestration \"Every seat\" and return the evidence of walking it for real; unit tests alone are not a walk",
      sessionRule(process.env),
      "Capture visual proof as you go: whenever the work touches something a person sees (a screen, a setting before and after, an agent's reply, a refusal, an error, a result), save bounded screenshots, never secrets or private content, into your own folder `evidence/<brief name>/` beside your brief file, named after the brief file without its extension (or, when the brief is not a file, `evidence/<a short name for your assignment>/` in the task's desk folder), so children whose briefs share a folder never overwrite each other's files, and return an Evidence list beside Resources that names each file and what it shows, or says why nothing was visible. Capture the real running surface; never fabricate an HTML or SVG card, fake window chrome or a text-in-box slide, and say so when a real capture is not possible. For multi-surface or state-backed UI changes, drive privacy-safe synthetic events through the real engine and store path (a hand-authored projection mock cannot prove engine-to-view consistency), include a full-window or surrounding-context capture beside any detail crop, and pair captures with deterministic DOM assertions checking cross-surface agreement and clean human-facing copy. A brief's silence never waives this.",
    ],
    cleanupPaths: [],
  })
  assert.equal(JSON.stringify(output).includes(".superpowers"), false)
})

test("optional plan maps task-card-only work without creating provider files", async () => {
  const input = context()
  delete input.planPath
  rmSync(path.join(input.iterationPath, "doing.md"))
  const output = await resolve(input)
  assert.equal(output.planPath, null)
  assert.equal(output.progressPath, path.join(input.taskPath, "task.md"))
  assert.equal(output.rulingsPath, path.join(input.taskPath, "task.md"))
  assert.deepEqual(output.cleanupPaths, [])
})

test("empty optional artifact paths are refused rather than silently rebound", async () => {
  for (const key of ["planPath", "progressPath"]) {
    for (const value of ["", 42]) {
      await assert.rejects(resolve({ ...context(), [key]: value }), /must be a non-empty path/)
    }
  }
})

test("CLI refuses an option without its value before producing a context", () => {
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../../../../../plugins/desk/mcp/src/activation/superpowers-context.js", import.meta.url)), "--desk-root",
  ], { encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, /value required for --desk-root/)
})

test("explicit provider progress wins without renaming legacy doing", async () => {
  const input = context()
  input.progressPath = path.join(input.iterationPath, "superpowers-progress.md")
  writeFileSync(input.progressPath, "# Provider progress\n")
  const output = await resolve(input)
  assert.equal(output.progressPath, input.progressPath)
  assert.equal(output.rulingsPath, input.progressPath)
  assert.equal(existsSync(path.join(input.iterationPath, "doing.md")), true)
})

test("omitted progress still prefers the existing iteration doing record over the task card", async () => {
  const input = context()
  delete input.progressPath
  const output = await resolve(input)
  assert.equal(output.progressPath, path.join(input.iterationPath, "doing.md"))
  assert.equal(output.rulingsPath, output.progressPath)
})

test("an in-task symlink to a neighbouring task's record is refused as progress", async () => {
  const input = context()
  const otherTask = path.join(input.deskRoot, "desks", "member", "track", "linked-outcome")
  const otherIteration = path.join(otherTask, "repository", "2026-09-09-initial-impl")
  const neighbour = context({ taskPath: otherTask, iterationPath: otherIteration, planPath: path.join(otherIteration, "planning.md") })
  seedCanonicalFiles(neighbour)
  const links = [
    [path.join(input.iterationPath, "linked-task-card.md"), path.join(otherTask, "task.md")],
    [path.join(input.iterationPath, "linked-doing.md"), path.join(otherIteration, "doing.md")],
  ]
  for (const [link, destination] of links) symlinkSync(destination, link, "file")
  const before = snapshotTree()
  const resolveContext = await loadResolver()
  for (const [link, destination] of links) {
    await assert.rejects(() => resolveContext({ ...input, progressPath: link }), {
      message: "Superpowers context: Keep progressPath within taskPath: progressPath must be within taskPath",
    })
    assert.equal(realpathSync(link), realpathSync(destination), "the fixture link must really resolve into the neighbouring task")
    assert.equal(statSync(link).isFile(), true, "the fixture link must look like a regular file to a follow-the-link stat")
  }
  assert.deepEqual(snapshotTree(), before, "refusing a task-escaping link must not rewrite the neighbouring task")
})

test("an in-task symlink to this task's own record stays usable as progress", async () => {
  const input = context()
  const link = path.join(input.iterationPath, "superpowers-progress.md")
  symlinkSync(path.join(input.iterationPath, "doing.md"), link, "file")
  const output = await resolve({ ...input, progressPath: link })
  assert.equal(output.progressPath, link)
  assert.equal(output.rulingsPath, link)
})

test("explicit provider progress in another task of the same person is refused", async () => {
  const input = context()
  const otherTask = path.join(input.deskRoot, "desks", "member", "track", "neighbour-outcome")
  const otherIteration = path.join(otherTask, "repository", "2026-09-09-initial-impl")
  const neighbour = context({ taskPath: otherTask, iterationPath: otherIteration, planPath: path.join(otherIteration, "planning.md") })
  seedCanonicalFiles(neighbour)
  const before = snapshotTree()
  const resolveContext = await loadResolver()
  for (const foreign of [path.join(otherIteration, "doing.md"), path.join(otherTask, "task.md")]) {
    await assert.rejects(() => resolveContext({ ...input, progressPath: foreign }), {
      message: "Superpowers context: Keep progressPath within taskPath: progressPath must be within taskPath",
    })
  }
  assert.deepEqual(snapshotTree(), before, "refusing a neighbouring task's canonical state must not rewrite it")
})

test("explicit provider progress in another person's desk is refused rather than written", async () => {
  const input = context()
  const foreignIteration = path.join(input.deskRoot, "desks", "other", "track", "outcome", "repository", "2026-09-09-initial-impl")
  mkdirSync(foreignIteration, { recursive: true })
  input.progressPath = path.join(foreignIteration, "superpowers-progress.md")
  writeFileSync(input.progressPath, "# Foreign progress\n")
  const before = snapshotTree()
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), {
    message: "Superpowers context: Keep progressPath within the effective Desk scope: progressPath must be within the effective Desk scope",
  })
  assert.deepEqual(snapshotTree(), before)
})

test("explicit provider progress that escapes the person root through a symlink is refused", async () => {
  const input = context()
  const elsewhere = path.join(fixtureRoot, "elsewhere")
  mkdirSync(elsewhere, { recursive: true })
  writeFileSync(path.join(elsewhere, "superpowers-progress.md"), "# Escaped progress\n")
  symlinkSync(elsewhere, path.join(input.iterationPath, "escape"), "dir")
  input.progressPath = path.join(input.iterationPath, "escape", "superpowers-progress.md")
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), /resolves outside the desk \(via a symbolic link\)/u)
})

test("same-basename provider progress in different tasks never shares a ruling store", async () => {
  const first = context()
  first.progressPath = path.join(first.iterationPath, "superpowers-progress.md")
  writeFileSync(first.progressPath, "# First provider progress\n")
  const taskPath = path.join(first.deskRoot, "desks", "member", "track", "second-outcome")
  const iterationPath = path.join(taskPath, "repository", "2026-09-09-initial-impl")
  const second = context({ taskPath, iterationPath, planPath: path.join(iterationPath, "planning.md") })
  seedCanonicalFiles(second)
  second.progressPath = path.join(iterationPath, "superpowers-progress.md")
  writeFileSync(second.progressPath, "# Second provider progress\n")
  const left = await resolve(first)
  const right = await resolve(second)
  assert.equal(path.basename(left.progressPath), path.basename(right.progressPath))
  assert.notEqual(left.progressPath, right.progressPath)
  assert.notEqual(left.rulingsPath, right.rulingsPath)
  assert.notEqual(left.artifactDirectory, right.artifactDirectory)
})

test("same-basename planning files in different tasks never share artifacts", async () => {
  const first = context()
  const taskPath = path.join(first.deskRoot, "desks", "member", "track", "other-outcome")
  const iterationPath = path.join(taskPath, "repository", "2026-09-09-initial-impl")
  const second = context({ taskPath, iterationPath, planPath: path.join(iterationPath, "planning.md") })
  seedCanonicalFiles(second)
  const left = await resolve(first)
  const right = await resolve(second)
  assert.equal(path.basename(left.planPath), path.basename(right.planPath))
  assert.notEqual(left.artifactDirectory, right.artifactDirectory)
  assert.notEqual(left.progressPath, right.progressPath)
})

test("different iterations of one task retain distinct same-basename plans and evidence", async () => {
  const first = context()
  const iterationPath = path.join(first.taskPath, "repository", "2026-09-09-review-pass-1")
  const second = context({ iterationPath, planPath: path.join(iterationPath, "planning.md") })
  seedCanonicalFiles(second)
  assert.notEqual((await resolve(first)).artifactDirectory, (await resolve(second)).artifactDirectory)
})

test("interruption recovery keeps canonical progress and preserves the earlier attempt's evidence", async () => {
  const input = context()
  const priorDirectory = path.join(input.evidenceRoot, path.relative(input.deskRoot, input.iterationPath), "superpowers", "step-1", "attempt-1")
  mkdirSync(priorDirectory, { recursive: true })
  writeFileSync(path.join(priorDirectory, "implementation-report.md"), "Preserved earlier attempt.\n")
  const first = await resolve(input)
  assert.deepEqual(await resolve(context()), first)
  const resumed = await resolve(context({ attempt: 2 }))
  assert.equal(resumed.progressPath, first.progressPath)
  assert.equal(resumed.rulingsPath, first.rulingsPath)
  assert.notEqual(resumed.artifactDirectory, first.artifactDirectory)
  assert.deepEqual(resumed.cleanupPaths, [])
})

test("an explicit cross-repository Desk plan is preserved rather than rebound by basename", async () => {
  const input = context()
  input.planPath = path.join(input.deskRoot, "desks", "member", "track", "_planning", "planning.md")
  seedCanonicalFiles(input)
  assert.equal((await resolve(input)).planPath, input.planPath)
})

for (const [label, overrides, message] of [
  ["invalid step", { step: 0 }, "Superpowers context: Pass step as a positive integer: step must be a positive integer"],
  ["invalid attempt", { attempt: 0 }, "Superpowers context: Pass attempt as a positive integer: attempt must be a positive integer"],
  ["task outside Desk", { taskPath: path.join(tmpdir(), "outside-task") }, "Superpowers context: Keep taskPath within the effective Desk scope: taskPath must be within the effective Desk scope"],
  ["iteration outside task", { iterationPath: path.join(tmpdir(), "outside-iteration") }, "Superpowers context: Keep iterationPath within taskPath: iterationPath must be within taskPath"],
  ["plan outside Desk", { planPath: path.join(tmpdir(), "outside-plan.md") }, "Superpowers context: Keep planPath within Desk: planPath must be within Desk"],
]) {
  test(`context fails closed for ${label}`, async () => {
    const resolveContext = await loadResolver()
    await assert.rejects(() => resolveContext(context(overrides)), { message })
  })
}

test("maps artifacts inside the iteration when no evidence root is given", async () => {
  const input = context()
  delete input.evidenceRoot
  const output = await resolve(input)
  const directory = path.join(input.iterationPath, "superpowers", "step-1", "attempt-1")
  assert.equal(output.artifactDirectory, directory)
  assert.equal(output.briefPath, path.join(directory, "brief.md"))
  assert.equal(output.implementationReportPath, path.join(directory, "implementation-report.md"))
  assert.equal(output.reviewPackagePath, path.join(directory, "review.patch"))
  assert.equal(output.reviewReportPath, path.join(directory, "review-report.md"))
})

test("accepts an evidence root inside the desk", async () => {
  const input = context()
  input.evidenceRoot = path.join(input.deskRoot, "evidence")
  const output = await resolve(input)
  assert.equal(output.briefPath, path.join(input.evidenceRoot, path.relative(input.deskRoot, input.iterationPath), "superpowers", "step-1", "attempt-1", "brief.md"))
})

test("still refuses the factory state folder and the retired work-ledger folder", async () => {
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = path.join(fixtureRoot, "desk", "state")
  try {
    const resolveContext = await loadResolver()
    for (const folder of ["factory", "work-ledger"]) {
      for (const sub of ["", "inner"]) {
        const input = context({ evidenceRoot: path.join(process.env.XDG_STATE_HOME, "ouroboros-skills", "desk", folder, sub) })
        await assert.rejects(() => resolveContext(input), /^Error: Superpowers context: Leave evidenceRoot out to keep the files in the task's folder: evidenceRoot must not be inside Desk's private (factory|work-ledger) folder/u)
      }
    }
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
  }
})

test("refuses an evidence root that is a link into the factory state folder", async () => {
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = path.join(fixtureRoot, "state")
  try {
    const factory = path.join(process.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "factory")
    mkdirSync(factory, { recursive: true })
    const link = path.join(fixtureRoot, "desk", "link")
    symlinkSync(factory, link)
    const resolveContext = await loadResolver()
    await assert.rejects(() => resolveContext(context({ evidenceRoot: path.join(link, "inner") })), /evidenceRoot must not be inside Desk's private factory folder/u)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
  }
})

test("context canonical paths agree with existing Desk write-target authority", async () => {
  const input = context()
  const output = await resolve(input)
  const shared = { deskRoot: input.deskRoot, person: input.person, createPersonRoot: false }
  assert.equal(output.taskCardPath, await resolveWriteTarget({ ...shared, segments: ["track", "outcome", "task.md"] }))
  assert.equal(output.planPath, await resolveWriteTarget({ ...shared, segments: ["track", "outcome", "repository", "2026-09-09-initial-impl", "planning.md"] }))
  assert.equal(output.progressPath, await resolveWriteTarget({ ...shared, segments: ["track", "outcome", "repository", "2026-09-09-initial-impl", "doing.md"] }))
  assert.equal(existsSync(input.evidenceRoot), false)
  assert.equal(existsSync(input.taskPath), true)
})

for (const [label, kind, canonicalPath, makeExplicit] of [
  ["task.md", "task card", (input) => path.join(input.taskPath, "task.md"), () => {}],
  ["planning.md", "plan", (input) => input.planPath, () => {}],
  ["doing.md", "progress", (input) => path.join(input.iterationPath, "doing.md"), (input) => {
    input.progressPath = path.join(input.iterationPath, "doing.md")
  }],
]) {
  test(`context refuses missing canonical ${label} without modifying remaining files`, async () => {
    const input = context()
    makeExplicit(input)
    const missing = canonicalPath(input)
    rmSync(missing)
    const before = snapshotTree()
    const resolveContext = await loadResolver()
    await assert.rejects(() => resolveContext(input), { message: `Superpowers context: Create the canonical file first: canonical ${kind} does not exist: ${missing}` })
    assert.deepEqual(snapshotTree(), before)
    assert.equal(existsSync(missing), false)
    assert.equal(existsSync(input.evidenceRoot), false)
  })
}

test("an explicit provider progress path that does not exist is refused instead of defaulted", async () => {
  const input = context()
  input.progressPath = path.join(input.iterationPath, "superpowers-progress.md")
  const before = snapshotTree()
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), {
    message: `Superpowers context: Create the canonical file first: canonical progress does not exist: ${input.progressPath}`,
  })
  assert.deepEqual(snapshotTree(), before)
  assert.equal(existsSync(input.progressPath), false)
})

test("an explicit provider progress directory is refused rather than treated as a record", async () => {
  const input = context()
  input.progressPath = path.join(input.iterationPath, "superpowers-progress.md")
  mkdirSync(input.progressPath)
  const before = snapshotTree()
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), {
    message: `Superpowers context: Point it at a regular file: canonical progress must be a regular file: ${input.progressPath}`,
  })
  assert.deepEqual(snapshotTree(), before)
})

test("context refuses a directory in place of a canonical file", async () => {
  const input = context()
  const notFile = path.join(input.iterationPath, "doing.md")
  rmSync(notFile)
  mkdirSync(notFile)
  const before = snapshotTree()
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), { message: `Superpowers context: Point it at a regular file: canonical progress must be a regular file: ${notFile}` })
  assert.deepEqual(snapshotTree(), before)
  assert.equal(existsSync(input.evidenceRoot), false)
})

test("context refuses a missing person root without provisioning it", async () => {
  const input = context()
  const personRoot = path.join(input.deskRoot, "desks", "member")
  removeTreeSync(personRoot)
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), { message: "desk-mcp: effective write root does not exist: Create the missing effective write root first: desks/member" })
  assert.equal(existsSync(personRoot), false)
})

test("context rejects a different person's task instead of broadening write authority", async () => {
  const input = context({ person: "other" })
  const resolveContext = await loadResolver()
  await assert.rejects(() => resolveContext(input), { message: "Superpowers context: Keep taskPath within the effective Desk scope: taskPath must be within the effective Desk scope" })
})

test("person-off context retains the ordinary Desk path authority", async () => {
  const input = context({ person: null })
  input.taskPath = path.join(input.deskRoot, "track", "outcome")
  input.iterationPath = path.join(input.taskPath, "repository", "2026-09-09-initial-impl")
  input.planPath = path.join(input.iterationPath, "planning.md")
  seedCanonicalFiles(input)
  const output = await resolve(input)
  assert.equal(output.taskCardPath, await resolveWriteTarget({
    deskRoot: input.deskRoot,
    person: null,
    createPersonRoot: false,
    segments: ["track", "outcome", "task.md"],
  }))
})

function commandArgs(input) {
  const helper = fileURLToPath(new URL("../../../../../plugins/desk/mcp/src/activation/superpowers-context.js", import.meta.url))
  const args = [
    helper,
    "--desk-root", input.deskRoot,
    "--person", input.person,
    "--task-path", input.taskPath,
    "--iteration-path", input.iterationPath,
  ]
  if (input.planPath !== undefined) args.push("--plan-path", input.planPath)
  if (input.progressPath !== undefined) args.push("--progress-path", input.progressPath)
  args.push(
    "--evidence-root", input.evidenceRoot,
    "--step", "1",
    "--attempt", "1",
  )
  return args
}

function runCommand(args) {
  return spawnSync(process.execPath, args, {
    cwd: fileURLToPath(new URL("../../../../../", import.meta.url)),
    encoding: "utf8",
  })
}

test("the read-only helper emits the exact bound paths through its command interface", async () => {
  const input = context()
  const before = snapshotTree()
  const result = runCommand(commandArgs(input))
  assert.deepEqual(snapshotTree(), before, "CLI resolution must preserve canonical bytes and create no evidence")
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), await resolve(input))
})

test("CLI without an evidence root maps artifacts inside the iteration", () => {
  const input = context()
  const args = commandArgs(input)
  args.splice(args.indexOf("--evidence-root"), 2)
  const before = snapshotTree()
  const result = runCommand(args)
  assert.deepEqual(snapshotTree(), before)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).briefPath, path.join(input.iterationPath, "superpowers", "step-1", "attempt-1", "brief.md"))
})

test("CLI unknown option fails with its own diagnostic and no partial output or writes", () => {
  const before = snapshotTree()
  const result = runCommand([...commandArgs(context()), "--unexpected"])
  assert.deepEqual(snapshotTree(), before)
  assert.equal(result.status, 1)
  assert.equal(result.stdout, "")
  assert.equal(result.stderr.trim(), "Superpowers context: Remove the unknown argument: unknown argument --unexpected\ncode: superpowers-context-superpowers-context-remove-the-unknown")
})

test("the CLI prints the same explicit plan and provider progress paths as the resolver", async () => {
  const input = context()
  input.progressPath = path.join(input.iterationPath, "superpowers-progress.md")
  writeFileSync(input.progressPath, "# Provider progress\n")
  const before = snapshotTree()
  const result = runCommand(commandArgs(input))
  assert.deepEqual(snapshotTree(), before, "CLI resolution must preserve canonical bytes and create no evidence")
  assert.equal(result.status, 0, result.stderr)
  const printed = JSON.parse(result.stdout)
  assert.equal(printed.planPath, input.planPath)
  assert.equal(printed.progressPath, input.progressPath)
  assert.equal(printed.rulingsPath, input.progressPath)
  assert.deepEqual(printed, await resolve(input))
})

test("the CLI maps task-card-only work when the plan option is omitted", async () => {
  const input = context()
  delete input.planPath
  rmSync(path.join(input.iterationPath, "doing.md"))
  const before = snapshotTree()
  const result = runCommand(commandArgs(input))
  assert.deepEqual(snapshotTree(), before)
  assert.equal(result.status, 0, result.stderr)
  const printed = JSON.parse(result.stdout)
  assert.equal(printed.planPath, null)
  assert.equal(printed.progressPath, path.join(input.taskPath, "task.md"))
  assert.deepEqual(printed, await resolve(input))
})

test("the mapped brief names its task first, in a form the factory binder accepts", async () => {
  const { parseDeskTaskLine } = await import("../../../../../plugins/desk/mcp/src/factory/desk-task-line.js")
  const output = await resolve(context())
  assert.equal(output.briefRules[0], "Desk-Task: track/outcome")
  assert.deepEqual(parseDeskTaskLine(output.briefRules[0]), { track: "track", slug: "outcome" })
  assert.equal(output.briefRules[1], "Never call task_focus; your work is credited through the Desk-Task line.")
  assert.ok(output.briefRules.some(line => /implementation.*desk_context for track\/outcome.*before_editing/u.test(line)))
})

test("a person-off desk names the task from the desk root", async () => {
  const input = context({ person: null })
  const taskPath = path.join(input.deskRoot, "desk-plugin", "some-task")
  const iterationPath = path.join(taskPath, "repo", "2026-09-09-x")
  const moved = { ...input, taskPath, iterationPath, planPath: path.join(iterationPath, "planning.md") }
  seedCanonicalFiles(moved)
  assert.equal((await resolve(moved)).briefRules[0], "Desk-Task: desk-plugin/some-task")
})

test("a task path that is not exactly track and slug omits the Desk-Task rule and the task_focus rule that points at it", async () => {
  for (const segments of [["track", "outcome", "deeper"], ["_meta", "outcome"]]) {
    const input = context()
    const taskPath = path.join(input.deskRoot, "desks", "member", ...segments)
    const iterationPath = path.join(taskPath, "repo")
    const moved = { ...input, taskPath, iterationPath, planPath: path.join(iterationPath, "planning.md") }
    seedCanonicalFiles(moved)
    const { briefRules } = await resolve(moved)
    assert.equal(briefRules.some((rule) => rule.startsWith("Desk-Task:")), false, segments.join("/"))
    assert.equal(briefRules.some((rule) => rule.includes("task_focus")), false, segments.join("/"))
    assert.equal(briefRules.length, 11)
    assert.ok(briefRules.some((rule) => rule.includes("exact PID") && rule.includes("throwaway files")))
  }
})

test("the brief a Superpowers mapping produces forbids task_signoff", async () => {
  const output = await resolve(context())
  assert.equal(output.briefRules.filter((rule) => rule === "Never call task_signoff.").length, 1)
  assert.equal(output.briefRules[2], "Never call task_signoff.")
  for (const segments of [["track", "outcome", "deeper"], ["_meta", "outcome"]]) {
    const input = context()
    const taskPath = path.join(input.deskRoot, "desks", "member", ...segments)
    const iterationPath = path.join(taskPath, "repo")
    const moved = { ...input, taskPath, iterationPath, planPath: path.join(iterationPath, "planning.md") }
    seedCanonicalFiles(moved)
    assert.equal((await resolve(moved)).briefRules[0], "Never call task_signoff.", "a task path the binder would not accept still carries the sign-off rule")
  }
})

// work-orchestration tells a root that writes its own brief to carry the same sentence, so the two must not drift.
test("the visual-proof rule in every mapped brief is work-orchestration's sentence, word for word", async () => {
  const { VISUAL_PROOF_RULE } = await import("../../../../../plugins/desk/mcp/src/activation/superpowers-context.js")
  const output = await resolve(context())
  assert.equal(output.briefRules.at(-1), VISUAL_PROOF_RULE)
  const skill = readFileSync(fileURLToPath(new URL("../../../../../plugins/desk/skills/work-orchestration/SKILL.md", import.meta.url)), "utf8")
  assert.ok(skill.includes(`"${VISUAL_PROOF_RULE}"`), "work-orchestration quotes the mapper's visual-proof sentence")
})

test("the brief tells the child to return its report as text and names the coordinator's save path", async () => {
  const output = await resolve(context())
  const rule = output.briefRules.find((line) => line.startsWith("Return your report as text"))
  assert.ok(rule, "the brief asks for the report in the reply")
  assert.match(rule, /do not write it to a file/u)
  assert.ok(rule.includes(output.implementationReportPath) && rule.includes(output.reviewReportPath))
  assert.equal(output.reportWrittenBy, "coordinator")
  assert.equal(output.briefRules.some((line) => /write (?:your|the) report (?:to|beside)/iu.test(line)), false)
})

test("two concurrent children never share a scratch folder or a pull-request body file name", async () => {
  const first = await resolve(context({ step: 1, attempt: 1 }))
  const second = await resolve(context({ step: 1, attempt: 2 }))
  const other = await resolve(context({ step: 2, attempt: 1 }))
  const names = [first, second, other].map((output) => [output.scratchFolderName, output.prBodyFileName])
  assert.equal(new Set(names.map(([folder]) => folder)).size, 3)
  assert.equal(new Set(names.map(([, file]) => file)).size, 3)
  const rule = first.briefRules.find((line) => line.startsWith("Write scratch and pull-request bodies only under"))
  assert.ok(rule.includes("--body-file") && rule.includes(`${first.scratchFolderName}/${first.prBodyFileName}`))
  assert.ok(!second.briefRules.includes(rule))
})

test("different tasks at the same step and attempt never overwrite each other's pull-request body in one scratchpad", async () => {
  const taskFor = (track) => {
    const taskPath = path.join(fixtureRoot, "desk", "desks", "member", track, "outcome")
    const iterationPath = path.join(taskPath, "repository", "2026-09-09-initial-impl")
    const input = context({ taskPath, iterationPath, planPath: path.join(iterationPath, "planning.md") })
    seedCanonicalFiles(input)
    return input
  }
  const inputs = [taskFor("track-a"), taskFor("track-b")]
  const one = await resolve(inputs[0])
  const two = await resolve(inputs[1])
  const retry = await resolve(inputs[0])
  assert.deepEqual(retry, one)
  const scratchpad = path.join(fixtureRoot, "scratchpad")
  for (const [output, body] of [[one, "body one"], [two, "body two"]]) {
    mkdirSync(path.join(scratchpad, output.scratchFolderName), { recursive: true })
    writeFileSync(path.join(scratchpad, output.scratchFolderName, output.prBodyFileName), body)
  }
  const read = (output) => readFileSync(path.join(scratchpad, output.scratchFolderName, output.prBodyFileName), "utf8")
  assert.equal(read(one), "body one")
  assert.equal(read(two), "body two")
  assert.match(one.scratchFolderName, /^[A-Za-z0-9._-]+$/u)
})

test("a write brief quotes the operator's go with its scope, as relayed, and keeps managed safeguards", async () => {
  const output = await resolve(context({ goQuote: "go, fix the four issues", goScope: "edits in ourostack/desk plugins/desk" }))
  const rule = output.briefRules.find((line) => line.includes("The operator said, in the root session, verbatim"))
  assert.ok(rule.includes('"go, fix the four issues"') && rule.includes("edits in ourostack/desk plugins/desk"))
  assert.match(rule, /satisfies a project rule to confirm before file changes/u)
  assert.match(rule, /not a message the operator sent you/u)
  assert.match(rule, /never overrides a managed tool safeguard/u)
  assert.match(rule, /When your report mentions the go, name both who gave it and who passed it on/u)
  // A child follows its brief, not the always-on text, so the rule has to be in the brief, in the words work-orchestration gives hand-written ones.
  assert.ok(rule.endsWith(SEND_RULE) && authorityRule(null, null).endsWith(SEND_RULE))
  assert.ok(readFileSync(new URL("../../../../../plugins/desk/skills/work-orchestration/SKILL.md", import.meta.url), "utf8").includes(`"${SEND_RULE}"`))
  // The eval's child case carries the brief as generated; if the rule changes, that case has to be rerun with the new words.
  assert.ok(JSON.parse(readFileSync(new URL("../../../../../evals/child-execution-contracts.json", import.meta.url), "utf8")).cases.find((entry) => entry.id === "child-agent-yes").prompt.includes(SEND_RULE))
  await assert.rejects(resolve(context({ goQuote: "go" })), /together/u)
  await assert.rejects(resolve(context({ goQuote: " ", goScope: "x" })), /short non-empty string/u)
})

test("sessionRule names the coordinator's session when the environment has one, and says so when not", () => {
  assert.match(sessionRule({ COPILOT_AGENT_SESSION_ID: "abc-123" }), /`Desk-Session: <your session id>` and `Desk-Parent-Session: abc-123` on their own lines/u)
  assert.match(sessionRule({ AGENCY_SESSION_ID: "xyz" }), /Desk-Parent-Session: xyz/u)
  const none = sessionRule({})
  assert.equal(none.includes("Desk-Parent-Session"), false)
  assert.match(none, /Desk-Session: unknown/u)
})
