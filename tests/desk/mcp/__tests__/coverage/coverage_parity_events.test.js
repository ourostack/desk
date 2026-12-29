import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { assertCoverageCommandParity } from "../../../../../tools/desk-build/coverage/gate.js"
import { removeTreeSync } from "../_remove_tree.js"

test("another workflow event does not satisfy the required pull-request and push filters", t => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-coverage-events-"))
  t.after(() => removeTreeSync(root))
  const packageJsonPath = path.join(root, "package.json")
  const workflowPath = path.join(root, "workflow.yml")
  writeFileSync(packageJsonPath, JSON.stringify({
    scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
  }))
  writeFileSync(workflowPath, [
    "on:",
    "  pull_request_target:",
    "    paths:",
    "      - scripts/*.cjs",
    "jobs:",
    "  tests:",
    "    steps:",
    "      - run: npm run test:coverage",
  ].join("\n"))

  const result = assertCoverageCommandParity({ packageJsonPath, workflowPath })
  assert.equal(result.ok, false)
  assert.deepEqual(result.issues, [
    "desk MCP CI pull_request.paths must include scripts/*.cjs",
    "desk MCP CI push.paths must include scripts/*.cjs",
  ])
})

test("a pull request with no path filter satisfies the pull-request requirement, and one with a filter must still cover the root scripts", t => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-coverage-events-"))
  t.after(() => removeTreeSync(root))
  const packageJsonPath = path.join(root, "package.json")
  const workflowPath = path.join(root, "workflow.yml")
  writeFileSync(packageJsonPath, JSON.stringify({
    scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
  }))
  const workflow = (pullRequest) => [
    "on:",
    ...pullRequest,
    "  push:",
    "    paths:",
    "      - scripts/*.cjs",
    "jobs:",
    "  tests:",
    "    steps:",
    "      - run: npm run test:coverage",
  ].join("\n")

  writeFileSync(workflowPath, workflow(["  pull_request:"]))
  assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }), { ok: true, issues: [] })

  writeFileSync(workflowPath, workflow(["  pull_request:", "    types: [opened, 'synchronize', reopened, ready_for_review]"]))
  assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }), { ok: true, issues: [] })

  writeFileSync(workflowPath, workflow(["  pull_request:", "    paths:", "      - plugins/**"]))
  assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }).issues, [
    "desk MCP CI pull_request.paths must include scripts/*.cjs",
  ])
})

test("a pull request trigger that can skip a pull request is refused whatever limit it uses", t => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-coverage-events-"))
  t.after(() => removeTreeSync(root))
  const packageJsonPath = path.join(root, "package.json")
  const workflowPath = path.join(root, "workflow.yml")
  writeFileSync(packageJsonPath, JSON.stringify({
    scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
  }))
  for (const limit of [["    branches:", "      - main"], ["    branches-ignore:", "      - x"], ["    types: [opened]"], ["    types: [opened, reopened, ready_for_review]"], ["    paths-ignore:", "      - docs/**"]]) {
    writeFileSync(workflowPath, [
      "on:", "  pull_request:", ...limit,
      "  push:", "    paths:", "      - scripts/*.cjs",
      "jobs:", "  tests:", "    steps:", "      - run: npm run test:coverage",
    ].join("\n"))
    assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }).issues, [
      "desk MCP CI pull_request.paths must include scripts/*.cjs",
    ], limit[0])
  }
})

test("a push filtered only by paths-ignore covers the root scripts unless it ignores them", t => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-coverage-events-"))
  t.after(() => removeTreeSync(root))
  const packageJsonPath = path.join(root, "package.json")
  const workflowPath = path.join(root, "workflow.yml")
  writeFileSync(packageJsonPath, JSON.stringify({
    scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
  }))
  const workflow = (ignored) => [
    "on:",
    "  pull_request:",
    "  push:",
    "    branches:",
    "      - main",
    "    paths-ignore:",
    ...ignored.map((entry) => `      - "${entry}"`),
    "jobs:",
    "  tests:",
    "    steps:",
    "      - run: npm run test:coverage",
  ].join("\n")

  writeFileSync(workflowPath, workflow(["docs/**", "LICENSE"]))
  assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }), { ok: true, issues: [] })

  // An exact entry, a plain dir/** above the scripts, and any other wildcard (even one ending in /**) all count as skipping them.
  for (const ignored of ["scripts/**", "*.cjs", "**/*", "scripts/*.cjs", "**/scripts/**"]) {
    writeFileSync(workflowPath, workflow(["docs/**", ignored]))
    assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }).issues, [
      "desk MCP CI push.paths must include scripts/*.cjs",
    ], `${ignored} may skip the root scripts`)
  }
})

test("a push to main with no path filter at all covers the root scripts", t => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-coverage-events-"))
  t.after(() => removeTreeSync(root))
  const packageJsonPath = path.join(root, "package.json")
  const workflowPath = path.join(root, "workflow.yml")
  writeFileSync(packageJsonPath, JSON.stringify({
    scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
  }))
  writeFileSync(workflowPath, ["on:", "  pull_request:", "  push:", "    branches:", "      - main", "jobs:", "  tests:", "    steps:", "      - run: npm run test:coverage"].join("\n"))
  assert.deepEqual(assertCoverageCommandParity({ packageJsonPath, workflowPath }), { ok: true, issues: [] })
})

test("when another workflow starts the tests for a push to main, its call and its filter are what count", t => {
  const root = mkdtempSync(path.join(tmpdir(), "desk-coverage-events-"))
  t.after(() => removeTreeSync(root))
  const packageJsonPath = path.join(root, "package.json")
  const workflowPath = path.join(root, "tests.yml")
  const pushWorkflowPath = path.join(root, "main.yml")
  writeFileSync(packageJsonPath, JSON.stringify({
    scripts: { "test:coverage": "node ../../../tools/desk-build/scripts/run-coverage.js" },
  }))
  writeFileSync(workflowPath, ["on:", "  pull_request:", "  workflow_call:", "jobs:", "  tests:", "    steps:", "      - run: npm run test:coverage"].join("\n"))
  const issues = (ignored, call) => {
    writeFileSync(pushWorkflowPath, ["on:", "  push:", "    paths-ignore:", `      - "${ignored}"`, "jobs:", "  tests:", `    ${call}`].join("\n"))
    return assertCoverageCommandParity({ packageJsonPath, workflowPath, pushWorkflowPath }).issues
  }

  assert.deepEqual(issues("docs/**", "uses: ./.github/workflows/tests.yml"), [])
  assert.deepEqual(issues("scripts/**", "uses: ./.github/workflows/tests.yml"), ["desk MCP CI push.paths must include scripts/*.cjs"])
  assert.deepEqual(issues("docs/**", "# uses: ./.github/workflows/tests.yml"), ["main.yml must call tests.yml"])
})
