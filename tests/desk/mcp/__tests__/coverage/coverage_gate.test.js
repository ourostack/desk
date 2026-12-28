// Unit 0a: red tests for the coverage gate that protects new Desk MCP work.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const repoRoot = path.resolve(
  fileURLToPath(new URL("../../../../..", import.meta.url)),
)
const mcpRoot = path.join(repoRoot, "plugins", "desk", "mcp")
const toolRoot = path.join(repoRoot, "tools", "desk-build")

async function loadGate() {
  return import("../../../../../tools/desk-build/coverage/gate.js")
}

async function loadRunner() {
  return import("../../../../../tools/desk-build/coverage/runner.js")
}

function makeTempDir() {
  return mkdtempSync(path.join(tmpdir(), "desk-coverage-gate-"))
}

function metrics({ lines = 100, branches = 100, functions = 100, statements = 100 } = {}) {
  return {
    lines: { pct: lines },
    branches: { pct: branches },
    functions: { pct: functions },
    statements: { pct: statements },
  }
}

function writeCoverageSummary(dir, entries) {
  const file = path.join(dir, "coverage-summary.json")
  writeFileSync(
    file,
    JSON.stringify({ total: metrics(), ...entries }, null, 2),
    "utf8",
  )
  return file
}

function writeFixture(dir, name, text) {
  const file = path.join(dir, name)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text, "utf8")
  return file
}

function normalizePaths(paths) {
  return [...paths].map((file) => file.replaceAll(path.sep, "/")).sort()
}

function makeBaselineSpawn({
  mergeBases = {},
  upstream = "",
  currentBranch = "",
  diffs = {},
  unstaged = "scratch/unstaged.js\0",
  staged = "scratch/staged.js\0",
  untracked = "scratch/untracked.js\0",
} = {}) {
  const calls = []
  const spawn = (command, args) => {
    assert.equal(command, "git")
    calls.push(args)
    if (args[0] === "merge-base") {
      const base = mergeBases[args[1]] ?? ""
      return base
        ? { status: 0, stdout: `${base}\n`, stderr: "" }
        : { status: 1, stdout: "", stderr: "missing ref\n" }
    }
    if (args[0] === "rev-parse" && args.includes("@{upstream}")) {
      return upstream
        ? { status: 0, stdout: `${upstream}\n`, stderr: "" }
        : { status: 1, stdout: "", stderr: "no upstream\n" }
    }
    if (args[0] === "rev-parse" && args.at(-1) === "HEAD") {
      return currentBranch
        ? { status: 0, stdout: `${currentBranch}\n`, stderr: "" }
        : { status: 1, stdout: "", stderr: "no current branch\n" }
    }
    if (args[0] === "diff" && args.at(-1)?.endsWith("..HEAD")) {
      return { status: 0, stdout: diffs[args.at(-1)] ?? "", stderr: "" }
    }
    if (args[0] === "diff" && args.includes("--cached")) {
      return { status: 0, stdout: staged, stderr: "" }
    }
    if (args[0] === "diff") return { status: 0, stdout: unstaged, stderr: "" }
    if (args[0] === "ls-files") return { status: 0, stdout: untracked, stderr: "" }
    return { status: 1, stdout: "", stderr: `unexpected git ${args.join(" ")}\n` }
  }
  return { calls, spawn }
}

test("coverage gate reports a missing coverage report as a hard failure", async () => {
  const { evaluateCoverageReport } = await loadGate()
  const tmp = makeTempDir()
  try {
    const result = evaluateCoverageReport({
      repoRoot,
      reportPath: path.join(tmp, "missing-coverage-summary.json"),
      requiredFiles: ["plugins/desk/mcp/src/activation/schema.js"],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })

    assert.equal(result.ok, false)
    assert.match(result.issues.join("\n"), /coverage report.*missing/i)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage gate requires 100% coverage for new MCP entrypoints, source, MCP scripts, and root scripts", async () => {
  const { evaluateCoverageReport } = await loadGate()
  const tmp = makeTempDir()
  try {
    const coveredEntrypoint = "plugins/desk/mcp/index.js"
    const coveredSource = "plugins/desk/mcp/src/activation/schema.js"
    const uncoveredSource = "plugins/desk/mcp/src/activation/validate.js"
    const coveredMcpScript = "plugins/desk/mcp/scripts/activation-support-matrix.js"
    const uncoveredRootScript = "scripts/validate-desk-activation.cjs"
    const reportPath = writeCoverageSummary(tmp, {
      [path.join(repoRoot, coveredEntrypoint)]: metrics(),
      [path.join(repoRoot, coveredSource)]: metrics(),
      [path.join(repoRoot, uncoveredSource)]: metrics({ lines: 99.99 }),
      [path.join(repoRoot, coveredMcpScript)]: metrics(),
      [path.join(repoRoot, uncoveredRootScript)]: metrics({ branches: 50 }),
    })

    const result = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [
        coveredEntrypoint,
        coveredSource,
        uncoveredSource,
        coveredMcpScript,
        uncoveredRootScript,
      ],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })

    assert.equal(result.ok, false)
    assert.deepEqual(result.checkedFiles.sort(), [
      coveredEntrypoint,
      coveredMcpScript,
      coveredSource,
      uncoveredRootScript,
      uncoveredSource,
    ].sort())
    assert.match(result.issues.join("\n"), /activation\/validate\.js.*lines.*99\.99/i)
    assert.match(result.issues.join("\n"), /validate-desk-activation\.cjs.*branches.*50/i)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage gate fails when a required new file is absent from the report", async () => {
  const { evaluateCoverageReport } = await loadGate()
  const tmp = makeTempDir()
  try {
    const reportPath = writeCoverageSummary(tmp, {
      [path.join(repoRoot, "plugins/desk/mcp/src/activation/schema.js")]: metrics(),
    })

    const result = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [
        "plugins/desk/mcp/src/activation/schema.js",
        "plugins/desk/mcp/src/activation/validate.js",
      ],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })

    assert.equal(result.ok, false)
    assert.match(result.issues.join("\n"), /missing coverage.*activation\/validate\.js/i)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage gate accepts relative report keys and flags missing metric blocks", async () => {
  const { evaluateCoverageReport } = await loadGate()
  const tmp = makeTempDir()
  try {
    const relativeFile = "plugins/desk/mcp/src/activation/schema.js"
    const missingMetricFile = "plugins/desk/mcp/src/activation/validate.js"
    const reportPath = writeCoverageSummary(tmp, {
      [relativeFile]: metrics(),
      [missingMetricFile]: {
        lines: { pct: 100 },
        branches: { pct: 100 },
        functions: { pct: 100 },
      },
    })

    const result = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [relativeFile, missingMetricFile],
    })

    assert.equal(result.ok, false)
    assert.match(result.issues.join("\n"), /validate\.js.*statements.*undefined/i)
    assert.deepEqual(result.checkedFiles, [relativeFile, missingMetricFile].sort())
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage exclusions require an explicit owner and reason", async () => {
  const { evaluateCoverageReport } = await loadGate()
  const tmp = makeTempDir()
  try {
    const generatedFile = "plugins/desk/mcp/src/activation/generated-support-matrix.js"
    const reportPath = writeCoverageSummary(tmp, {})

    const allowed = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [generatedFile],
      exclusions: [
        {
          path: generatedFile,
          owner: "Unit 0 coverage gate",
          reason: "generated fixture intentionally verified by freshness tests",
        },
      ],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })
    assert.equal(allowed.ok, true)
    assert.deepEqual(allowed.excludedFiles, [generatedFile])

    const undocumented = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [generatedFile],
      exclusions: [{ path: generatedFile }],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })
    assert.equal(undocumented.ok, false)
    assert.match(undocumented.issues.join("\n"), /exclusion.*owner.*reason/i)

    const missingReason = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [generatedFile],
      exclusions: [{ path: generatedFile, owner: "Unit 0 coverage gate" }],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })
    assert.equal(missingReason.ok, false)
    assert.match(missingReason.issues.join("\n"), /exclusion.*owner.*reason/i)

    const blankOwner = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [generatedFile],
      exclusions: [{ path: generatedFile, owner: " ", reason: "blank owner fixture" }],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })
    assert.equal(blankOwner.ok, false)
    assert.match(blankOwner.issues.join("\n"), /exclusion.*owner.*reason/i)

    const missingPathExclusion = evaluateCoverageReport({
      repoRoot,
      reportPath,
      requiredFiles: [generatedFile],
      exclusions: [{ owner: "Unit 0 coverage gate", reason: "missing path fixture" }],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
    })
    assert.equal(missingPathExclusion.ok, false)
    assert.match(missingPathExclusion.issues.join("\n"), /missing coverage/i)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage command parity rejects CI/local drift", async () => {
  const { assertCoverageCommandParity } = await loadGate()
  const tmp = makeTempDir()
  try {
    const packageJsonPath = writeFixture(
      tmp,
      "package.json",
      JSON.stringify({
        scripts: {
          "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js",
        },
      }, null, 2),
    )
    const goodWorkflowPath = writeFixture(
      tmp,
      "good.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "  push:",
        "    branches:",
        "      - main",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - name: Run Desk MCP coverage",
        "        run: |",
        "          echo preparing coverage gate",
        "          npm run test:coverage",
      ].join("\n"),
    )
    const badWorkflowPath = writeFixture(
      tmp,
      "bad.yml",
      [
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - name: Run Desk MCP tests",
        "        run: npm test",
      ].join("\n"),
    )

    const good = assertCoverageCommandParity({ packageJsonPath, workflowPath: goodWorkflowPath })
    assert.equal(good.ok, true)

    const quotedAndCommentedWorkflowPath = writeFixture(
      tmp,
      "quoted-and-commented.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - plugins/desk/mcp/**",
        "      - scripts/*.cjs # root validation scripts must trigger coverage",
        "      - .github/workflows/desk-mcp-tests.yml",
        "  push:",
        "    paths:",
        "      - plugins/desk/mcp/**",
        "      - 'scripts/*.cjs'",
        "      - .github/workflows/desk-mcp-tests.yml",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - run: npm run test:coverage",
      ].join("\n"),
    )
    const quotedAndCommented = assertCoverageCommandParity({
      packageJsonPath,
      workflowPath: quotedAndCommentedWorkflowPath,
    })
    assert.equal(quotedAndCommented.ok, true)

    const bad = assertCoverageCommandParity({ packageJsonPath, workflowPath: badWorkflowPath })
    assert.equal(bad.ok, false)
    assert.match(bad.issues.join("\n"), /test:coverage/i)
    assert.match(bad.issues.join("\n"), /npm test/i)

    const badPackageJsonPath = writeFixture(
      tmp,
      "bad-package.json",
      JSON.stringify({
        scripts: {
          "test:coverage": "npm test",
        },
      }, null, 2),
    )
    const badPackage = assertCoverageCommandParity({
      packageJsonPath: badPackageJsonPath,
      workflowPath: goodWorkflowPath,
    })
    assert.equal(badPackage.ok, false)
    assert.match(badPackage.issues.join("\n"), /node \.\.\/\.\.\/\.\.\/tools\/desk-build\/scripts\/run-coverage\.js/i)

    const missingRootScriptPathFilter = writeFixture(
      tmp,
      "missing-root-scripts.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - name: Run Desk MCP coverage",
        "        run: npm run test:coverage",
      ].join("\n"),
    )
    const badPathFilter = assertCoverageCommandParity({
      packageJsonPath,
      workflowPath: missingRootScriptPathFilter,
    })
    assert.equal(badPathFilter.ok, false)
    assert.match(badPathFilter.issues.join("\n"), /scripts\/\*\.cjs/i)

    const falsePositiveMention = writeFixture(
      tmp,
      "false-positive-mention.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "  push:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - name: Mention root script glob",
        "        run: echo 'scripts/*.cjs belongs in path filters'",
        "      - name: Run Desk MCP coverage",
        "        run: npm run test:coverage",
      ].join("\n"),
    )
    const falsePositive = assertCoverageCommandParity({
      packageJsonPath,
      workflowPath: falsePositiveMention,
    })
    assert.equal(falsePositive.ok, false)
    assert.match(falsePositive.issues.join("\n"), /pull_request.*scripts\/\*\.cjs/i)
    assert.match(falsePositive.issues.join("\n"), /push.*scripts\/\*\.cjs/i)

    const oneEventOnly = writeFixture(
      tmp,
      "one-event-only.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "  push:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - name: Run Desk MCP coverage",
        "        run: npm run test:coverage",
      ].join("\n"),
    )
    const partialPathFilter = assertCoverageCommandParity({
      packageJsonPath,
      workflowPath: oneEventOnly,
    })
    assert.equal(partialPathFilter.ok, false)
    assert.doesNotMatch(partialPathFilter.issues.join("\n"), /pull_request.*scripts\/\*\.cjs/i)
    assert.match(partialPathFilter.issues.join("\n"), /push.*scripts\/\*\.cjs/i)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage runner discovers changed files from git state and falls back from origin/main to main", async () => {
  const { collectChangedFiles, collectChangedCoverageFiles, changedSinceMergeBase } = await loadRunner()
  const tmp = makeTempDir()
  try {
    const fixtureRoot = path.join(tmp, "repo")
    const included = [
      "plugins/desk/mcp/index.js",
      "plugins/desk/mcp/src/coverage/gate.js",
      "plugins/desk/mcp/src/coverage/runner.js",
      "plugins/desk/mcp/scripts/run-coverage.js",
      "scripts/test-desk-docs.cjs",
      "scripts/test-desk-generated-artifacts.cjs",
      "scripts/validate-desk-activation.cjs",
    ]
    for (const file of included) writeFixture(fixtureRoot, file, "export {}\n")

    const spawn = (_cmd, args) => {
      const key = args.join(" ")
      if (key === "merge-base origin/main HEAD") {
        return { status: 1, stdout: "", stderr: "no origin/main" }
      }
      if (key === "merge-base main HEAD") {
        return { status: 0, stdout: "base-main\n", stderr: "" }
      }
      if (key === "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") {
        return { status: 1, stdout: "", stderr: "no upstream\n" }
      }
      if (key === "diff --name-only --no-renames --diff-filter=AMDT -z base-main..HEAD") {
        return {
          status: 0,
          stdout: [
            "plugins/desk/mcp/index.js",
            "plugins/desk/mcp/src/coverage/gate.js",
            "scripts/test-desk-docs.cjs",
            "scripts/test-desk-generated-artifacts.cjs",
            "scripts/validate-desk-activation.cjs",
          ].join("\0"),
          stderr: "",
        }
      }
      if (key === "diff --name-only --no-renames --diff-filter=AMDT -z") {
        return { status: 0, stdout: "plugins/desk/mcp/src/coverage/runner.js\0", stderr: "" }
      }
      if (key === "diff --cached --name-only --no-renames --diff-filter=AMDT -z") {
        return { status: 0, stdout: "plugins/desk/mcp/scripts/run-coverage.js\0", stderr: "" }
      }
      if (key === "ls-files --others --exclude-standard -z") {
        return { status: 0, stdout: "tests/desk/mcp/__tests__/coverage/coverage_gate.test.js\0", stderr: "" }
      }
      throw new Error(`unexpected git args: ${key}`)
    }

    assert.deepEqual(
      normalizePaths(changedSinceMergeBase({ repoRoot: fixtureRoot, spawn, env: {} })),
      [
        "plugins/desk/mcp/index.js",
        "plugins/desk/mcp/src/coverage/gate.js",
        "scripts/test-desk-docs.cjs",
        "scripts/test-desk-generated-artifacts.cjs",
        "scripts/validate-desk-activation.cjs",
      ],
    )
    assert.deepEqual(
      normalizePaths(collectChangedFiles({ repoRoot: fixtureRoot, spawn, env: {} })),
      [
        "plugins/desk/mcp/index.js",
        "plugins/desk/mcp/scripts/run-coverage.js",
        "plugins/desk/mcp/src/coverage/gate.js",
        "plugins/desk/mcp/src/coverage/runner.js",
        "scripts/test-desk-docs.cjs",
        "scripts/test-desk-generated-artifacts.cjs",
        "scripts/validate-desk-activation.cjs",
        "tests/desk/mcp/__tests__/coverage/coverage_gate.test.js",
      ],
    )
    assert.deepEqual(
      normalizePaths(collectChangedCoverageFiles({ repoRoot: fixtureRoot, spawn, env: {} })),
      included.sort(),
    )
  } finally {
    removeTreeSync(tmp)
  }
})

function initFixtureGit(cwd) {
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git("init", "-q")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "T")
  git("config", "commit.gpgsign", "false")
  return git
}

test("the merge checkout's first parent excludes changes made only on the base branch", async t => {
  const { changedSinceMergeBase } = await loadRunner()
  const root = makeTempDir()
  t.after(() => removeTreeSync(root))
  const git = initFixtureGit(root)
  git("commit", "--allow-empty", "-qm", "common base")
  const oldBase = git("rev-parse", "HEAD")
  git("checkout", "-qb", "candidate")
  writeFixture(root, "scripts/candidate.cjs", "module.exports = true\n")
  git("add", ".")
  git("commit", "-qm", "candidate change")
  git("checkout", "-qb", "updated-base", oldBase)
  writeFixture(root, "scripts/base-only.cjs", "module.exports = true\n")
  git("add", ".")
  git("commit", "-qm", "base change")
  git("merge", "--no-ff", "-qm", "merge candidate", "candidate")
  assert.deepEqual(changedSinceMergeBase({ repoRoot: root, env: { DESK_COVERAGE_BASE_REF: oldBase } }), ["scripts/base-only.cjs", "scripts/candidate.cjs"])
  assert.deepEqual(changedSinceMergeBase({ repoRoot: root, env: { DESK_COVERAGE_BASE_REF: "HEAD^1" } }), ["scripts/candidate.cjs"])
})

test("offline paths survive Git quoting, embedded newlines and type-only changes", async t => {
  const { changedSinceMergeBase, collectChangedFiles } = await loadRunner()
  const root = makeTempDir()
  t.after(() => removeTreeSync(root))
  const git = initFixtureGit(root)
  const helper = "evals/offline/__tests__/helpers/link.mjs"
  const names = ["evals/offline/__tests__/caf\u00e9.test.mjs"]
  if (process.platform !== "win32") names.push("evals/offline/__tests__/helpers/two\nlines.mjs")
  writeFixture(root, helper, "target.mjs")
  git("add", "-A")
  git("commit", "-qm", "base")
  const options = { repoRoot: root, env: { DESK_COVERAGE_BASE_REF: git("rev-parse", "HEAD") } }
  // Build the commit in the index so no host needs to create a symlink or a filename containing a newline.
  const blob = git("rev-parse", `HEAD:${helper}`)
  git("update-index", "--cacheinfo", `120000,${blob},${helper}`)
  for (const name of names) git("update-index", "--add", "--cacheinfo", `100644,${blob},${name}`)
  git("commit", "-qm", "change helper type and add offline paths")
  assert.deepEqual(changedSinceMergeBase(options), [...names, helper].sort())
  const untracked = "evals/offline/__tests__/helpers/caf\u00e9.mjs"
  writeFixture(root, untracked, "")
  assert.deepEqual(normalizePaths(collectChangedFiles(options)), [...names, helper, untracked].sort())
})

test("a move reports both paths but measures only the new file, committed, staged or unstaged", async () => {
  const { collectChangedFiles, collectChangedCoverageFiles } = await loadRunner()
  const tmp = makeTempDir()
  try {
    const git = initFixtureGit(tmp)
    // Enough shared content that Git's rename detection pairs each move with its source.
    const body = Array.from({ length: 40 }, (_, line) => `export const value${line} = ${line}\n`).join("")
    const names = ["committed", "staged", "unstaged"]
    const oldDir = "evals/offline/__tests__/helpers"
    const newDir = "plugins/desk/mcp/src"
    for (const name of names) writeFixture(tmp, `${oldDir}/${name}.js`, body)
    git("add", "-A")
    git("commit", "-q", "-m", "base")
    const base = git("rev-parse", "HEAD")
    mkdirSync(path.join(tmp, newDir), { recursive: true })
    git("mv", `${oldDir}/committed.js`, `${newDir}/committed.js`)
    git("commit", "-q", "-m", "move")
    git("mv", `${oldDir}/staged.js`, `${newDir}/staged.js`)
    // An unstaged move shows as a deletion plus an untracked file, so it is the ls-files call that reports it.
    writeFileSync(path.join(tmp, newDir, "unstaged.js"), body)
    rmSync(path.join(tmp, oldDir, "unstaged.js"))

    const options = { repoRoot: tmp, env: { DESK_COVERAGE_BASE_REF: base } }
    const destinations = names.map((name) => `${newDir}/${name}.js`)
    assert.deepEqual(normalizePaths(collectChangedFiles(options)), [...names.map((name) => `${oldDir}/${name}.js`), ...destinations])
    assert.deepEqual(collectChangedCoverageFiles(options), destinations)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage runner uses DESK_COVERAGE_BASE_REF before PR, upstream and main baselines", async () => {
  const { collectChangedFiles } = await loadRunner()
  const { calls, spawn } = makeBaselineSpawn({
    mergeBases: {
      "event-base": "base-event",
      "origin/release-candidate": "base-pr",
      "origin/v2-alpha": "base-upstream",
      "origin/main": "base-main",
    },
    upstream: "origin/v2-alpha",
    diffs: {
      "base-event..HEAD": "plugins/desk/mcp/src/coverage/runner.js\0",
    },
  })

  assert.deepEqual(
    normalizePaths(collectChangedFiles({
      repoRoot,
      spawn,
      env: {
        DESK_COVERAGE_BASE_REF: "event-base",
        GITHUB_BASE_REF: "release-candidate",
      },
    })),
    [
      "plugins/desk/mcp/src/coverage/runner.js",
      "scratch/staged.js",
      "scratch/unstaged.js",
      "scratch/untracked.js",
    ],
  )
  assert.deepEqual(
    calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["event-base"],
  )
})

test("coverage runner uses GITHUB_BASE_REF origin form before local PR base", async () => {
  const { collectChangedFiles } = await loadRunner()
  const { calls, spawn } = makeBaselineSpawn({
    mergeBases: {
      "origin/release-candidate": "base-pr-origin",
      "release-candidate": "base-pr-local",
      "origin/v2-alpha": "base-upstream",
      "origin/main": "base-main",
    },
    upstream: "origin/v2-alpha",
    diffs: {
      "base-pr-origin..HEAD": "plugins/desk/mcp/src/readiness/controller-client.js\0",
    },
  })

  assert.ok(collectChangedFiles({
    repoRoot,
    spawn,
    env: { GITHUB_BASE_REF: "release-candidate" },
  }).includes("plugins/desk/mcp/src/readiness/controller-client.js"))
  assert.deepEqual(
    calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["origin/release-candidate"],
  )
})

test("coverage runner falls back from unresolved PR origin ref to local PR base", async () => {
  const { collectChangedFiles } = await loadRunner()
  const { calls, spawn } = makeBaselineSpawn({
    mergeBases: {
      "release-candidate": "base-pr-local",
      "origin/v2-alpha": "base-upstream",
      "origin/main": "base-main",
    },
    upstream: "origin/v2-alpha",
    diffs: {
      "base-pr-local..HEAD": "plugins/desk/mcp/src/tools/status.js\0",
    },
  })

  assert.ok(collectChangedFiles({
    repoRoot,
    spawn,
    env: { GITHUB_BASE_REF: "release-candidate" },
  }).includes("plugins/desk/mcp/src/tools/status.js"))
  assert.deepEqual(
    calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["origin/release-candidate", "release-candidate"],
  )
})

test("coverage runner uses configured local upstream before main fallbacks", async () => {
  const { collectChangedFiles } = await loadRunner()
  const { calls, spawn } = makeBaselineSpawn({
    mergeBases: {
      "origin/v2-alpha": "base-upstream",
      "origin/main": "base-main",
    },
    upstream: "origin/v2-alpha",
    diffs: {
      "base-upstream..HEAD": "plugins/desk/mcp/src/tools/search.js\0",
    },
  })

  assert.ok(collectChangedFiles({ repoRoot, spawn, env: {} }).includes(
    "plugins/desk/mcp/src/tools/search.js",
  ))
  assert.deepEqual(
    calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["origin/v2-alpha"],
  )
})

test("coverage runner rejects a pushed feature branch self-upstream as a committed baseline", async () => {
  const { collectChangedFiles } = await loadRunner()
  const { calls, spawn } = makeBaselineSpawn({
    mergeBases: {
      "origin/user/example": "head-sha",
      "origin/main": "base-main",
    },
    currentBranch: "user/example",
    upstream: "origin/user/example",
    diffs: {
      "base-main..HEAD": "plugins/desk/mcp/src/coverage/runner.js\0",
    },
    unstaged: "",
    staged: "",
    untracked: "",
  })

  assert.deepEqual(
    normalizePaths(collectChangedFiles({ repoRoot, spawn, env: {} })),
    ["plugins/desk/mcp/src/coverage/runner.js"],
  )
  assert.deepEqual(
    calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["origin/main"],
  )
})

test("coverage runner falls back to origin/main and then main", async () => {
  const { collectChangedFiles } = await loadRunner()
  const originMain = makeBaselineSpawn({
    mergeBases: {
      "origin/main": "base-origin-main",
      "main": "base-main",
    },
    diffs: {
      "base-origin-main..HEAD": "plugins/desk/mcp/src/server.js\0",
    },
  })
  assert.ok(collectChangedFiles({
    repoRoot,
    spawn: originMain.spawn,
    env: {},
  }).includes("plugins/desk/mcp/src/server.js"))
  assert.deepEqual(
    originMain.calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["origin/main"],
  )

  const localMain = makeBaselineSpawn({
    mergeBases: {
      "main": "base-main",
    },
    diffs: {
      "base-main..HEAD": "plugins/desk/mcp/src/package-metadata.js\0",
    },
  })
  assert.ok(collectChangedFiles({
    repoRoot,
    spawn: localMain.spawn,
    env: {},
  }).includes("plugins/desk/mcp/src/package-metadata.js"))
  assert.deepEqual(
    localMain.calls.filter((args) => args[0] === "merge-base").map((args) => args[1]),
    ["origin/main", "main"],
  )
})

test("coverage runner fails safely when no baseline candidate resolves", async () => {
  const { changedSinceMergeBase, resolveCoverageBase } = await loadRunner()
  const spawn = () => ({ status: 1, stdout: "", stderr: "missing ref" })
  assert.throws(
    () => changedSinceMergeBase({ repoRoot, spawn }),
    /coverage baseline could not be resolved safely/u,
  )
  assert.throws(
    () => resolveCoverageBase({ repoRoot, spawn }),
    /coverage baseline could not be resolved safely/u,
  )
  assert.throws(
    () => resolveCoverageBase({ repoRoot, spawn, env: {} }),
    /coverage baseline could not be resolved safely/u,
  )
})

test("a failed Git path query cannot turn into an empty coverage selection", async () => {
  const { collectChangedFiles } = await loadRunner()
  for (const [fails, failure, expected] of [
    [args => args.includes("base..HEAD"), { status: 128 }, /git diff .*base\.\.HEAD.*128/u],
    [args => args[0] === "diff" && !args.includes("--cached") && !args.includes("base..HEAD"), { status: 128 }, /git diff .*128/u],
    [args => args.includes("--cached"), { status: null, signal: "SIGTERM" }, /git diff --cached .*SIGTERM/u],
    [args => args[0] === "ls-files", { status: 0, error: new Error("ENOBUFS") }, /git ls-files .*ENOBUFS/u],
    [args => args[0] === "ls-files", { status: null, error: { code: "ENOENT" } }, /git ls-files .*ENOENT/u],
  ]) {
    const spawn = (_command, args) => {
      if (args[0] === "rev-parse") return { status: 128, stdout: "" }
      if (args[0] === "merge-base") return { status: 0, stdout: "base\n" }
      return fails(args) ? { stdout: "", ...failure } : { status: 0, stdout: "" }
    }
    assert.throws(() => collectChangedFiles({ repoRoot, spawn, env: {} }), expected)
  }
})

test("coverage runner default adapters use the current process environment", async () => {
  const { collectChangedCoverageFiles, collectChangedFiles, resolveCoverageBase } = await loadRunner()
  assert.match(resolveCoverageBase({ repoRoot }), /^[0-9a-f]{40}$/u)
  assert.ok(Array.isArray(collectChangedFiles({ repoRoot })))
  assert.ok(Array.isArray(collectChangedCoverageFiles({ repoRoot })))
})

test("coverage discovery's default Git adapters read a real uncommitted source fixture", async t => {
  const { collectChangedFiles, collectChangedCoverageFiles, changedSinceMergeBase } = await loadRunner()
  const tmp = makeTempDir()
  t.after(() => removeTreeSync(tmp))
  const fixtureRoot = path.join(tmp, "repo")
  const initialized = spawnSync("git", ["init", "--quiet", fixtureRoot], { encoding: "utf8" })
  assert.equal(initialized.status, 0, initialized.stderr)
  const file = "plugins/desk/mcp/src/changed.js"
  writeFixture(fixtureRoot, file, "export const changed = false\n")
  assert.equal(spawnSync("git", ["add", file], { cwd: fixtureRoot, encoding: "utf8" }).status, 0)
  const committed = spawnSync("git", [
    "-c",
    "user.name=Coverage Gate Test",
    "-c",
    "user.email=coverage-gate@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "fixture baseline",
  ], { cwd: fixtureRoot, encoding: "utf8" })
  assert.equal(committed.status, 0, committed.stderr)
  writeFixture(fixtureRoot, file, "export const changed = true\n")
  assert.deepEqual(collectChangedFiles({
    repoRoot: fixtureRoot,
    env: { ...process.env, DESK_COVERAGE_BASE_REF: "HEAD" },
  }), [file])
  assert.deepEqual(collectChangedCoverageFiles({
    repoRoot: fixtureRoot,
    env: { ...process.env, DESK_COVERAGE_BASE_REF: "HEAD" },
  }), [file])
  assert.deepEqual(changedSinceMergeBase({
    repoRoot: fixtureRoot,
    env: { ...process.env, DESK_COVERAGE_BASE_REF: "HEAD" },
  }), [])
})

test("coverage runner preserves the environment and recursion marker at the producer boundary", async () => {
  const { runCoverageCommand } = await loadRunner()
  let captured = null
  const spawn = (cmd, args, options) => {
    if (cmd !== process.execPath) {
      if (args[0] === "merge-base") return { status: 0, stdout: "base-sha\n", stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    }
    captured = { cmd, args, options }
    const directory = path.dirname(args[args.indexOf("--nycrc-path") + 1])
    writeCoverageSummary(directory, {})
    return { status: 0, stdout: "ok", stderr: "" }
  }

  const result = runCoverageCommand({
    spawn,
    env: { CUSTOM_ENV: "1", DESK_COVERAGE_BASE_REF: "origin/main" },
  })

  assert.equal(result, 0)
  assert.equal(captured.cmd, process.execPath)
  assert.equal(captured.options.cwd, mcpRoot)
  assert.equal(captured.options.env.CUSTOM_ENV, "1")
  assert.equal(captured.options.env.DESK_COVERAGE_RUNNER_CHILD, "1")
  // The whole suite's output is larger than spawnSync's 1 MiB default buffer.
  assert.equal(captured.options.maxBuffer, 256 * 1024 * 1024)
  assert.ok(captured.options.maxBuffer > 1024 * 1024)
})

test("coverage runner names a test run that could not finish, such as output over its buffer", async () => {
  const { runCoverageCommand } = await loadRunner()
  const git = (cmd, args) => (args[0] === "merge-base" ? { status: 0, stdout: "base-sha\n", stderr: "" } : { status: 0, stdout: "", stderr: "" })
  for (const [error, expected] of [[{ code: "ENOBUFS" }, /could not finish \(ENOBUFS\)/u], [{ message: "spawn failed" }, /could not finish \(spawn failed\)/u]]) {
    let stderr = ""
    const result = runCoverageCommand({
      spawn: (cmd, args, options) => (cmd === process.execPath ? { status: null, stdout: "partial", stderr: "", error } : git(cmd, args, options)),
      env: { DESK_COVERAGE_BASE_REF: "origin/main" },
      io: { stdout: { write() {} }, stderr: { write: (text) => { stderr += text } } },
    })
    assert.equal(result, 1)
    assert.match(stderr, expected)
  }
  let quiet = ""
  const failed = runCoverageCommand({
    spawn: (cmd, args, options) => (cmd === process.execPath ? { status: 3, stdout: "", stderr: "" } : git(cmd, args, options)),
    env: { DESK_COVERAGE_BASE_REF: "origin/main" },
    io: { stdout: { write() {} }, stderr: { write: (text) => { quiet += text } } },
  })
  assert.equal(failed, 3)
  assert.equal(quiet, "", "an ordinary failing run adds nothing of its own")
})

test("coverage runner include filter removes exclusions without mutating required files", async () => {
  const { filterCoverageIncludeFiles } = await loadRunner()
  const requiredFiles = [
    "plugins/desk/mcp/src/coverage/gate.js",
    "scripts/audit-work-suite-runtime.cjs",
  ]

  assert.deepEqual(filterCoverageIncludeFiles({ requiredFiles }), requiredFiles)
  assert.deepEqual(
    filterCoverageIncludeFiles({
      requiredFiles,
      exclusions: [
        { path: "scripts/audit-work-suite-runtime.cjs" },
        { owner: "missing path fixture", reason: "ignored by include filtering" },
      ],
    }),
    ["plugins/desk/mcp/src/coverage/gate.js"],
  )
  assert.deepEqual(requiredFiles, [
    "plugins/desk/mcp/src/coverage/gate.js",
    "scripts/audit-work-suite-runtime.cjs",
  ])
})

test("coverage runner filters documented exclusions before maintained instrumentation", async () => {
  const { runCoverageCommand } = await loadRunner()
  const tmp = makeTempDir()
  try {
    const fixtureRoot = path.join(tmp, "repo")
    const configPath = writeFixture(
      fixtureRoot,
      "plugins/desk/mcp/config/coverage-gate.json",
      JSON.stringify({
        thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
        exclusions: [
          {
            path: "scripts/audit-work-suite-runtime.cjs",
            owner: "Work Suite runtime audit",
            reason: "covered by the root work-suite runtime audit test harness",
          },
        ],
      }),
    )
    const packageJsonPath = writeFixture(
      fixtureRoot,
      "plugins/desk/mcp/package.json",
      JSON.stringify({ scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" } }),
    )
    const workflowPath = writeFixture(
      fixtureRoot,
      ".github/workflows/desk-mcp-tests.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "  push:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - run: npm run test:coverage",
      ].join("\n"),
    )
    writeFixture(fixtureRoot, "plugins/desk/mcp/src/coverage/gate.js", "export {}\n")
    writeFixture(fixtureRoot, "scripts/audit-work-suite-runtime.cjs", "module.exports = {}\n")

    let producerConfig = null
    const spawn = (cmd, args) => {
      const key = args.join(" ")
      if (cmd === process.execPath) {
        const producerConfigPath = args[args.indexOf("--nycrc-path") + 1]
        producerConfig = JSON.parse(readFileSync(producerConfigPath, "utf8"))
        writeCoverageSummary(path.dirname(producerConfigPath), {
          "plugins/desk/mcp/src/coverage/gate.js": metrics(),
        })
        return {
          status: 0,
          stdout: "test output",
          stderr: "",
        }
      }
      if (key === "merge-base origin/main HEAD") return { status: 0, stdout: "base\n", stderr: "" }
      if (key === "diff --name-only --no-renames --diff-filter=AMDT -z base..HEAD") {
        return {
          status: 0,
          stdout: [
            "plugins/desk/mcp/src/coverage/gate.js",
            "scripts/audit-work-suite-runtime.cjs",
          ].join("\0"),
          stderr: "",
        }
      }
      return { status: 0, stdout: "", stderr: "" }
    }
    const writes = { stdout: "", stderr: "" }
    const fsOps = {
      makeTempDir: () => path.join(tmp, `run-${Date.now()}-${Math.random()}`),
      removeDir: (dir) => removeTreeSync(dir),
      readText: (file) => readFileSync(file, "utf8"),
      writeText: (file, text) => writeFixture(path.dirname(file), path.basename(file), text),
    }
    const result = runCoverageCommand({
      paths: {
        repoRoot: fixtureRoot,
        mcpRoot: path.join(fixtureRoot, "plugins/desk/mcp"),
        configPath,
        packageJsonPath,
        workflowPath,
      },
      spawn,
      fsOps,
      io: {
        stdout: { write: (text) => { writes.stdout += text } },
        stderr: { write: (text) => { writes.stderr += text } },
      },
      env: {},
    })

    assert.equal(result, 0)
    assert.deepEqual(producerConfig.include, ["plugins/desk/mcp/src/coverage/gate.js"])
    assert.match(writes.stdout, /passed for 1 changed production file/)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage runner returns child status, coverage failures, and success codes", async () => {
  const { runCoverageCommand } = await loadRunner()
  const tmp = makeTempDir()
  try {
    const fixtureRoot = path.join(tmp, "repo")
    const configPath = writeFixture(
      fixtureRoot,
      "plugins/desk/mcp/config/coverage-gate.json",
      JSON.stringify({
        thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
        exclusions: [],
      }),
    )
    const packageJsonPath = writeFixture(
      fixtureRoot,
      "plugins/desk/mcp/package.json",
      JSON.stringify({ scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" } }),
    )
    const workflowPath = writeFixture(
      fixtureRoot,
      ".github/workflows/desk-mcp-tests.yml",
      [
        "on:",
        "  pull_request:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "  push:",
        "    paths:",
        "      - \"plugins/desk/mcp/**\"",
        "      - \"scripts/*.cjs\"",
        "      - \".github/workflows/desk-mcp-tests.yml\"",
        "jobs:",
        "  desk-mcp-tests:",
        "    steps:",
        "      - run: npm run test:coverage",
      ].join("\n"),
    )
    writeFixture(fixtureRoot, "plugins/desk/mcp/src/coverage/gate.js", "export {}\n")

    const makeSpawn = (reportEntries, testStatus = 0) => (cmd, args) => {
      const key = args.join(" ")
      if (cmd === process.execPath) {
        if (reportEntries !== undefined) {
          writeCoverageSummary(path.dirname(args[args.indexOf("--nycrc-path") + 1]), reportEntries)
        }
        return { status: testStatus, stdout: "test output", stderr: "" }
      }
      if (key === "merge-base origin/main HEAD") return { status: 0, stdout: "base\n", stderr: "" }
      if (key === "diff --name-only --no-renames --diff-filter=AMDT -z base..HEAD") {
        return { status: 0, stdout: "plugins/desk/mcp/src/coverage/gate.js\0", stderr: "" }
      }
      return { status: 0, stdout: "", stderr: "" }
    }
    const makeIo = () => {
      const writes = { stdout: "", stderr: "" }
      return {
        writes,
        io: {
          stdout: { write: (text) => { writes.stdout += text } },
          stderr: { write: (text) => { writes.stderr += text } },
        },
      }
    }
    const fsOps = {
      makeTempDir: () => path.join(tmp, `run-${Date.now()}-${Math.random()}`),
      removeDir: (dir) => removeTreeSync(dir),
      readText: (file) => readFileSync(file, "utf8"),
      writeText: (file, text) => writeFixture(path.dirname(file), path.basename(file), text),
    }
    const paths = {
      repoRoot: fixtureRoot,
      mcpRoot: path.join(fixtureRoot, "plugins/desk/mcp"),
      configPath,
      packageJsonPath,
      workflowPath,
    }

    const spawnMissingChildStatus = (cmd, args) => {
      if (cmd === process.execPath) return {}
      return makeSpawn(undefined, 0)(cmd, args)
    }
    assert.equal(
      runCoverageCommand({
        paths,
        spawn: spawnMissingChildStatus,
        fsOps,
        io: makeIo().io,
        env: {},
      }),
      1,
    )

    const failingChild = runCoverageCommand({
      paths,
      spawn: makeSpawn(undefined, 7),
      fsOps,
      io: makeIo().io,
      env: {},
    })
    assert.equal(failingChild, 7)

    const missingCoverageReport = runCoverageCommand({
      paths,
      spawn: (cmd, args) => {
        if (cmd === process.execPath) return { status: 0 }
        return makeSpawn(undefined, 0)(cmd, args)
      },
      fsOps,
      io: makeIo().io,
      env: {},
    })
    assert.equal(missingCoverageReport, 1)

    const badCoverageIo = makeIo()
    const badCoverage = runCoverageCommand({
      paths,
      spawn: makeSpawn({
        "plugins/desk/mcp/src/coverage/gate.js": metrics({ lines: 90 }),
      }),
      fsOps,
      io: badCoverageIo.io,
      env: {},
    })
    assert.equal(badCoverage, 1)
    assert.match(badCoverageIo.writes.stderr, /coverage-gate.*failed/i)
    assert.match(badCoverageIo.writes.stderr, /gate\.js lines coverage 90/i)

    const successIo = makeIo()
    const success = runCoverageCommand({
      paths,
      spawn: makeSpawn({
        "plugins/desk/mcp/src/coverage/gate.js": metrics(),
      }),
      fsOps,
      io: successIo.io,
      env: {},
    })
    assert.equal(success, 0)
    assert.match(successIo.writes.stdout, /passed for 1 changed production file/)
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage runner default wiring uses repo paths, temp files, and stdio", async () => {
  const { runCoverageCommand } = await loadRunner()
  const spawn = (cmd, args) => {
    const key = args.join(" ")
    if (cmd === process.execPath) {
      writeCoverageSummary(path.dirname(args[args.indexOf("--nycrc-path") + 1]), {
        "plugins/desk/mcp/scripts/run-coverage.js": metrics(),
        "plugins/desk/mcp/src/coverage/runner.js": metrics(),
      })
      return {
        status: 0,
        stdout: "test output",
        stderr: "",
      }
    }
    if (key === "merge-base origin/main HEAD") return { status: 0, stdout: "base\n", stderr: "" }
    if (key === "diff --name-only --no-renames --diff-filter=AMDT -z base..HEAD") {
      return {
        status: 0,
        stdout: [
          "plugins/desk/mcp/scripts/run-coverage.js",
          "plugins/desk/mcp/src/coverage/runner.js",
        ].join("\0"),
        stderr: "",
      }
    }
    return { status: 0, stdout: "", stderr: "" }
  }

  assert.equal(runCoverageCommand({ spawn, env: {} }), 0)
})

test("coverage runner and entrypoint refuse recursive execution without claiming a pass", async t => {
  const { runCoverageCommand } = await loadRunner()
  const diagnostics = []
  t.mock.method(process.stderr, "write", text => {
    diagnostics.push(text)
    return true
  })
  assert.equal(
    runCoverageCommand({ env: { DESK_COVERAGE_RUNNER_CHILD: "1" } }),
    1,
  )

  const previous = process.env.DESK_COVERAGE_RUNNER_CHILD
  const previousExitCode = process.exitCode
  process.env.DESK_COVERAGE_RUNNER_CHILD = "1"
  try {
    assert.equal(runCoverageCommand(), 1)
    await import(`${pathToFileURL(path.join(toolRoot, "scripts", "run-coverage.js")).href}?child-refusal=${Date.now()}`)
    assert.equal(process.exitCode, 1)
    assert.equal(diagnostics.length, 3)
    assert.ok(diagnostics.every(text => text.includes("no coverage was measured")))
  } finally {
    if (previous == null) delete process.env.DESK_COVERAGE_RUNNER_CHILD
    else process.env.DESK_COVERAGE_RUNNER_CHILD = previous
    process.exitCode = previousExitCode
  }
})

test("coverage required-file discovery includes production targets and excludes tests", async () => {
  const { collectCoverageRequiredFiles } = await loadGate()
  const tmp = makeTempDir()
  try {
    const fixtureRoot = path.join(tmp, "repo")
    const included = [
      "plugins/desk/mcp/bootstrap.cjs",
      "plugins/desk/mcp/src/activation/schema.js",
      "plugins/desk/mcp/src/activation/validate.js",
      "plugins/desk/mcp/scripts/activation-support-matrix.js",
      "scripts/test-desk-docs.cjs",
      "scripts/test-desk-generated-artifacts.cjs",
      "scripts/test-desk-host-manifests.cjs",
      "scripts/validate-desk-activation.cjs",
    ]
    const excluded = [
      "tests/desk/mcp/__tests__/coverage/coverage_gate.test.js",
      "plugins/desk/mcp/src/activation/validate.test.js",
      "plugins/desk/mcp/scripts/activation-support-matrix.test.js",
      "plugins/desk/mcp/scripts/test-helper.js",
      "plugins/desk/mcp/test-bootstrap.cjs",
      "tests/desk/mcp/__tests__/fixture.cjs",
      "scripts/test-desk-activation.cjs",
      "scripts/test-desk-generated-artifacts.test.cjs",
      "scripts/test-desk-host-manifests.test.cjs",
      "scripts/test-work-suite-runtime-audit.cjs",
    ]

    for (const file of [...included, ...excluded]) {
      writeFixture(fixtureRoot, file, "export {}\n")
    }
    writeFixture(fixtureRoot, "plugins/desk/mcp/src/activation/README.md", "docs\n")

    assert.equal(typeof collectCoverageRequiredFiles, "function")
    assert.deepEqual(
      normalizePaths(collectCoverageRequiredFiles({ repoRoot: fixtureRoot })),
      included.sort(),
    )

    assert.deepEqual(
      collectCoverageRequiredFiles({ repoRoot: path.join(tmp, "empty-repo") }),
      [],
    )
  } finally {
    removeTreeSync(tmp)
  }
})

test("a change to any skill-evals script alone selects the eval tests that cover it", async () => {
  const { isOfflineEvaluationScope } = await loadGate()
  const scripts = readdirSync(path.join(repoRoot, "scripts")).filter((file) => /^skill-evals.*\.cjs$/u.test(file))
  assert.ok(scripts.length >= 3, "the eval scripts must be found")
  assert.deepEqual(scripts.filter((file) => !isOfflineEvaluationScope(`scripts/${file}`)), [])
})

test("coverage required-file discovery admits the offline evaluation implementation the root CI must exercise", async () => {
  const { collectCoverageRequiredFiles } = await loadGate()
  const tmp = makeTempDir()
  try {
    const fixtureRoot = path.join(tmp, "repo")
    // The maintained offline selection is evals/offline/*.mjs plus the pinned gauntlet TypeScript, alongside the changed scripts/skill-evals.cjs bridge that routes to it.
    const included = [
      "evals/offline/admission.mjs",
      "evals/offline/cli.mjs",
      "evals/offline/vendor/gauntlet/src/agent/validators.ts",
      "evals/offline/vendor/gauntlet/src/types.ts",
      "scripts/skill-evals.cjs",
    ]
    // Offline tests and their helpers are not production, a nested .mjs is outside the top-level selection, and TypeScript outside the pinned vendor tree is not part of the qualified set.
    const excluded = [
      "evals/offline/__tests__/admission.test.mjs",
      "evals/offline/__tests__/coverage.mjs",
      "evals/offline/__tests__/helpers/paths.mjs",
      "evals/offline/vendor/gauntlet/src/context/helper.mjs",
      "evals/offline/vendor/other/types.ts",
    ]

    for (const file of [...included, ...excluded]) {
      writeFixture(fixtureRoot, file, "export {}\n")
    }
    writeFixture(fixtureRoot, "evals/offline/cases/v2-alpha-v1/dataset.json", "{}\n")

    assert.deepEqual(
      normalizePaths(collectCoverageRequiredFiles({ repoRoot: fixtureRoot })),
      included.sort(),
    )
  } finally {
    removeTreeSync(tmp)
  }
})

test("coverage runner exists and delegates to the coverage gate", () => {
  const runnerPath = path.join(toolRoot, "scripts", "run-coverage.js")
  const runnerModulePath = path.join(toolRoot, "coverage", "runner.js")

  assert.ok(
    existsSync(runnerPath),
    "tools/desk-build/scripts/run-coverage.js must exist as the non-recursive local coverage entrypoint",
  )

  const runner = readFileSync(runnerPath, "utf8")
  const runnerModule = readFileSync(runnerModulePath, "utf8")
  assert.match(
    runner,
    /from\s+["'][^"']*coverage\/runner\.js["']/,
    "coverage runner script must delegate to the tested runner module",
  )
  assert.match(
    runnerModule,
    /(?:from\s+["'][^"']*\.\/gate\.js["']|import\([^)]*\.\/gate\.js[^)]*\))/,
    "coverage runner module must import the coverage gate module",
  )
  assert.match(
    runnerModule,
    /\bcollectCoverageRequiredFiles\s*\(/,
    "coverage runner module must discover required files through the gate",
  )
  assert.match(
    runnerModule,
    /\bevaluateCoverageReport\s*\(/,
    "coverage runner module must evaluate the generated coverage report through the gate",
  )
  assert.match(
    runnerModule,
    /\bassertCoverageCommandParity\s*\(/,
    "coverage runner module must keep local and CI coverage commands in parity through the gate",
  )
  assert.doesNotMatch(
    runner,
    /\bnpm\s+(?:run\s+)?test:coverage\b/,
    "coverage runner must not recursively invoke npm run test:coverage",
  )
})

test("Desk MCP package exposes the local test:coverage command contract", () => {
  const packageJson = JSON.parse(
    readFileSync(path.join(mcpRoot, "package.json"), "utf8"),
  )

  assert.equal(
    packageJson.scripts?.["test:coverage"],
    "node ../../../tools/desk-build/scripts/run-coverage.js",
  )
})

test("Desk MCP CI uses the same local coverage command", async () => {
  const { assertCoverageCommandParity } = await loadGate()
  const workflow = readFileSync(
    path.join(repoRoot, ".github", "workflows", "desk-mcp-tests.yml"),
    "utf8",
  )

  assert.match(workflow, /npm run test:coverage/)
  // A push to main runs on every change but the docs no test reads, so the root scripts are covered (assertCoverageCommandParity).
  assert.deepEqual(
    assertCoverageCommandParity({
      packageJsonPath: path.join(repoRoot, "plugins", "desk", "mcp", "package.json"),
      workflowPath: path.join(repoRoot, ".github", "workflows", "desk-mcp-tests.yml"),
      pushWorkflowPath: path.join(repoRoot, ".github", "workflows", "main-tests.yml"),
    }).issues,
    [],
  )
  assert.doesNotMatch(workflow, /run:\s*npm test\b/)
})

test("a failing file names every uncovered line, however many there are", async (t) => {
  const { evaluateCoverageReport } = await loadGate()
  const root = makeTempDir()
  t.after(() => removeTreeSync(root))
  const file = "scripts/changed.cjs"
  const at = (line) => ({ start: { line, column: 0 }, end: { line, column: 9 } })
  // Odd lines run and even ones don't, so nothing collapses into a range until the last three.
  const uncovered = [...Array.from({ length: 60 }, (_, i) => 2 * i + 2), 121, 122]
  const statements = Array.from({ length: 122 }, (_, i) => i + 1)
  const detailPath = writeFixture(root, "coverage-final.json", JSON.stringify({
    [path.join(root, file)]: {
      // Line 13 also holds a `catch` that never ran, after a `try` that did.
      statementMap: { ...Object.fromEntries(statements.map((line) => [line, at(line)])), catch: at(13) },
      s: { ...Object.fromEntries(statements.map((line) => [line, uncovered.includes(line) ? 0 : 1])), catch: 0 },
      branchMap: { 0: { loc: at(5), locations: [at(5), { start: {}, end: {} }] }, 1: { loc: at(7), locations: [at(7), at(8)] } },
      b: { 0: [1, 0], 1: [1, 0] },
      fnMap: { 0: { decl: at(9) }, 1: { decl: at(11) } },
      f: { 0: 0, 1: 3 },
    },
  }))
  const evaluate = (pct) => evaluateCoverageReport({
    repoRoot: root,
    reportPath: writeCoverageSummary(root, { [path.join(root, file)]: metrics({ lines: pct }) }),
    detailPath,
    requiredFiles: [file],
  }).issues
  assert.deepEqual(evaluate(50), [
    `${file} lines coverage 50 is below 100`,
    `${file} uncovered lines: ${uncovered.slice(0, 59).join(", ")}, 120-122`,
    `${file} statements, branches or functions never reached, on lines that partly ran: 5, 9, 13`,
  ])
  assert.deepEqual(evaluate(100), [])
})
