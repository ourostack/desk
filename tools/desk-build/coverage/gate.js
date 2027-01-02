import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import * as path from "node:path"

const COVERAGE_SCRIPT = "node ../../../tools/desk-build/scripts/run-coverage.js"
const REQUIRED_WORKFLOW_PATH_FILTER = "scripts/*.cjs"
const REQUIRED_WORKFLOW_EVENTS = ["pull_request", "push"]
// A pull_request trigger with any of these can skip a pull request, so a required check from it could stop reporting.
const EVENT_LIMITS = new Set(["paths", "paths-ignore", "branches", "branches-ignore", "types"])
// The events GitHub uses when `types` is left out. A `types` list on one line that keeps all three still runs on every commit of a pull request.
const DEFAULT_PULL_REQUEST_TYPES = ["opened", "synchronize", "reopened"]
const REQUIRED_ROOT_VALIDATION_SCRIPTS = new Set([
  "scripts/test-desk-docs.cjs",
  "scripts/test-desk-generated-artifacts.cjs",
  "scripts/test-desk-host-manifests.cjs",
])
// The maintained offline evaluation implementation the root gate must exercise: its top-level ESM leaves, the source-pinned vendor TypeScript beneath them, and the root CommonJS scripts that scripts/test-skill-evals.cjs covers. A script missing here is measured without its test when it changes alone.
const OFFLINE_EVALUATION_ROOT = "evals/offline"
const OFFLINE_PINNED_VENDOR_ROOT = "evals/offline/vendor/gauntlet"
const OFFLINE_EVALUATION_BRIDGES = new Set(["scripts/skill-evals.cjs", "scripts/skill-evals-busy.cjs", "scripts/skill-evals-run.cjs", "scripts/skill-evals-overlap.cjs", "scripts/skill-evals-isolation.cjs", "scripts/skill-evals-live-page.cjs", "scripts/skill-evals-scratch.cjs", "scripts/skill-evals-walls-linux.cjs", "scripts/skill-evals-worktree.cjs"])
const DEFAULT_THRESHOLDS = {
  lines: 100,
  branches: 100,
  functions: 100,
  statements: 100,
}

export function evaluateCoverageReport({
  repoRoot,
  reportPath,
  detailPath,
  requiredFiles,
  exclusions = [],
  thresholds = DEFAULT_THRESHOLDS,
}) {
  const issues = []
  const checkedFiles = []
  const excludedFiles = []
  const normalizedRequired = normalizePathList(requiredFiles)

  if (!existsSync(reportPath)) {
    return {
      ok: false,
      issues: [`coverage report is missing: ${reportPath}`],
      checkedFiles,
      excludedFiles,
    }
  }

  const report = JSON.parse(readFileSync(reportPath, "utf8"))
  const reportEntries = normalizeReportEntries(repoRoot, report)
  const exclusionMap = normalizeExclusions(exclusions)
  const detailEntries = detailPath && existsSync(detailPath)
    ? normalizeReportEntries(repoRoot, JSON.parse(readFileSync(detailPath, "utf8")))
    : new Map()

  for (const file of normalizedRequired) {
    const exclusion = exclusionMap.get(file)
    if (exclusion) {
      if (!hasText(exclusion.owner) || !hasText(exclusion.reason)) {
        issues.push(`coverage exclusion for ${file} requires owner and reason`)
      } else {
        excludedFiles.push(file)
      }
      continue
    }

    checkedFiles.push(file)
    const entry = reportEntries.get(file)
    if (!entry) {
      issues.push(`missing coverage for ${file}`)
      continue
    }

    const before = issues.length
    for (const metric of Object.keys(thresholds)) {
      const pct = entry?.[metric]?.pct
      if (typeof pct !== "number" || pct < thresholds[metric]) {
        issues.push(
          `${file} ${metric} coverage ${String(pct)} is below ${thresholds[metric]}`,
        )
      }
    }
    const detail = detailEntries.get(file)
    if (issues.length > before && detail) issues.push(...describeUncovered(file, detail))
  }

  return {
    ok: issues.length === 0,
    issues,
    checkedFiles,
    excludedFiles,
  }
}

// nyc's table shortens a long list of uncovered lines to "...", which can hide the very line a change left untested.
function describeUncovered(file, { statementMap, s, branchMap, b, fnMap, f }) {
  const hits = new Map()
  for (const [id, { start }] of Object.entries(statementMap)) hits.set(start.line, Math.max(hits.get(start.line) ?? 0, s[id]))
  const lines = [...hits.keys()].filter((line) => hits.get(line) === 0)
  const unreached = [
    ...Object.entries(statementMap).filter(([id]) => s[id] === 0).map(([, { start }]) => start.line),
    ...Object.entries(branchMap).flatMap(([id, { loc, locations }]) => locations
      // An `if` without an `else` has no place of its own for the missing arm.
      .map((location) => location.start?.line ?? loc.start.line)
      .filter((_, arm) => b[id][arm] === 0)),
    ...Object.entries(fnMap).filter(([id]) => f[id] === 0).map(([, { decl }]) => decl.start.line),
  ].filter((line) => hits.get(line) !== 0)
  return [
    ...(lines.length ? [`${file} uncovered lines: ${lineRanges(lines)}`] : []),
    ...(unreached.length ? [`${file} statements, branches or functions never reached, on lines that partly ran: ${lineRanges(unreached)}`] : []),
  ]
}

function lineRanges(lines) {
  const ranges = []
  for (const line of [...new Set(lines)].sort((left, right) => left - right)) {
    const last = ranges.at(-1)
    if (last?.[1] === line - 1) last[1] = line
    else ranges.push([line, line])
  }
  return ranges.map(([first, last]) => first === last ? `${first}` : `${first}-${last}`).join(", ")
}

// `pushWorkflowPath` names the workflow a push to main starts when it is a separate one that calls `workflowPath`; its push filter then decides.
export function assertCoverageCommandParity({ packageJsonPath, workflowPath, pushWorkflowPath }) {
  const issues = []
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"))
  const script = packageJson.scripts?.["test:coverage"]
  if (script !== COVERAGE_SCRIPT) {
    issues.push(`package.json test:coverage must be ${COVERAGE_SCRIPT}; got ${script}`)
  }

  const workflow = readFileSync(workflowPath, "utf8")
  if (!workflow.includes("npm run test:coverage")) {
    issues.push("desk MCP CI must run npm run test:coverage")
  }
  if (/run:\s*npm test\b/.test(workflow)) {
    issues.push("desk MCP CI still runs npm test instead of npm run test:coverage")
  }
  const own = extractWorkflowPathFilters(workflow)
  let push = own
  if (pushWorkflowPath) {
    const caller = readFileSync(pushWorkflowPath, "utf8")
    push = extractWorkflowPathFilters(caller)
    const call = `uses: ./.github/workflows/${path.basename(workflowPath)}`
    if (!caller.split("\n").some((line) => stripYamlComment(line).trim() === call)) {
      issues.push(`${path.basename(pushWorkflowPath)} must call ${path.basename(workflowPath)}`)
    }
  }
  for (const eventName of REQUIRED_WORKFLOW_EVENTS) {
    const { filters: pathFilters, ignores, declared, limited } = eventName === "push" ? push : own
    const eventPaths = pathFilters.get(eventName) ?? []
    // A pull request with no path filter runs on every change, which covers the root scripts. Main requires the workflow's
    // "CI gate" job, and a filter that skipped the workflow would leave that required check missing.
    const runsOnEveryPullRequest = eventName === "pull_request" && declared.has(eventName) && !limited.has(eventName)
    // A push with only paths-ignore runs on every change it does not ignore.
    const pushIgnoresOnly = eventName === "push" && declared.has(eventName) && !pathFilters.has(eventName)
      && !(ignores.get(eventName) ?? []).some((ignored) => pathFilterCovers(ignored, REQUIRED_WORKFLOW_PATH_FILTER))
    if (!runsOnEveryPullRequest && !pushIgnoresOnly && !eventPaths.includes(REQUIRED_WORKFLOW_PATH_FILTER)) {
      issues.push(
        `desk MCP CI ${eventName}.paths must include ${REQUIRED_WORKFLOW_PATH_FILTER}`,
      )
    }
  }

  return {
    ok: issues.length === 0,
    issues,
  }
}

export function collectCoverageRequiredFiles({ repoRoot }) {
  const offlineRoot = path.join(repoRoot, ...OFFLINE_EVALUATION_ROOT.split("/"))
  return normalizePathList([
    ...collectFiles(path.join(repoRoot, "plugins", "desk", "mcp"), ".js")
      .filter((file) => isDirectChild(file, path.join(repoRoot, "plugins", "desk", "mcp")))
      .filter(isProductionJs),
    // The CommonJS bootstrap every host launches (bootstrap.cjs) is production code too.
    ...collectFiles(path.join(repoRoot, "plugins", "desk", "mcp"), ".cjs")
      .filter((file) => isDirectChild(file, path.join(repoRoot, "plugins", "desk", "mcp")))
      .filter(isProductionCjs),
    ...collectFiles(path.join(repoRoot, "plugins", "desk", "mcp", "src"), ".js")
      .filter(isProductionJs),
    ...collectFiles(path.join(repoRoot, "plugins", "desk", "mcp", "scripts"), ".js")
      .filter(isProductionJs),
    // The Desk build tools run only in CI, from outside the shipped plugin, and keep the same bar.
    ...collectFiles(path.join(repoRoot, "tools", "desk-build"), ".js")
      .filter(isProductionJs),
    ...collectFiles(path.join(repoRoot, "scripts"), ".cjs")
      .filter(isProductionCjs),
    ...collectFiles(offlineRoot, ".mjs")
      .filter((file) => isDirectChild(file, offlineRoot))
      .filter(isProductionSource),
    ...collectFiles(path.join(repoRoot, ...OFFLINE_PINNED_VENDOR_ROOT.split("/")), ".ts")
      .filter(isProductionSource),
  ].map((file) => normalizeRelative(repoRoot, file)))
}

export function isOfflineEvaluationScope(file) {
  const normalized = normalizePath(file)
  return normalized.startsWith(`${OFFLINE_EVALUATION_ROOT}/`) || OFFLINE_EVALUATION_BRIDGES.has(normalized)
}

function normalizePathList(files) {
  return [...new Set(files.map((file) => normalizePath(file)))].sort()
}

function normalizeReportEntries(repoRoot, report) {
  const entries = new Map()
  for (const [rawFile, metrics] of Object.entries(report)) {
    if (rawFile === "total") continue
    const file = path.isAbsolute(rawFile)
      ? normalizeRelative(repoRoot, rawFile)
      : normalizePath(rawFile)
    entries.set(file, metrics)
  }
  return entries
}

function normalizeExclusions(exclusions) {
  const out = new Map()
  for (const exclusion of exclusions) {
    out.set(normalizePath(exclusion.path ?? ""), exclusion)
  }
  return out
}

// True when a workflow path filter entry may match the path or glob `target`: the same entry, a `dir/**` entry above it, or any
// other wildcard entry, which is treated as matching so an ignore list can never skip a required path by accident.
function pathFilterCovers(filter, target) {
  if (filter === target) return true
  if (filter.endsWith("/**") && !/[*?[\]!]/u.test(filter.slice(0, -3))) return target.startsWith(filter.slice(0, -2))
  return /[*?[\]!]/u.test(filter)
}

function extractWorkflowPathFilters(workflow) {
  const filters = new Map()
  const ignores = new Map()
  const declared = new Set()
  const limited = new Set()
  const stack = []
  for (const line of workflow.split("\n")) {
    const clean = stripYamlComment(line)
    if (!clean.trim()) continue
    const indent = clean.match(/^ */)[0].length
    const trimmed = clean.trim()

    if (trimmed.startsWith("- ")) {
      const keys = stack.map((entry) => entry.key)
      if ((keys.at(-1) === "paths" || keys.at(-1) === "paths-ignore") && keys.at(-3) === "on") {
        const eventName = keys.at(-2)
        if (REQUIRED_WORKFLOW_EVENTS.includes(eventName)) {
          const target = keys.at(-1) === "paths" ? filters : ignores
          const existing = target.get(eventName) ?? []
          existing.push(unquoteYamlScalar(trimmed.slice(2).trim()))
          target.set(eventName, existing)
        }
      }
      continue
    }

    const keyMatch = trimmed.match(/^(['"]?)([A-Za-z0-9_-]+)\1:\s*(?:.*)?$/)
    if (!keyMatch) continue
    while (stack.length && stack.at(-1).indent >= indent) stack.pop()
    stack.push({ indent, key: keyMatch[2] })
    if (stack.length === 2 && stack[0].key === "on") declared.add(keyMatch[2])
    if (stack.length === 3 && stack[0].key === "on" && EVENT_LIMITS.has(keyMatch[2]) && !keepsDefaultTypes(trimmed)) limited.add(stack[1].key)
  }
  return { filters, ignores, declared, limited }
}

function keepsDefaultTypes(line) {
  const types = line.match(/^types:\s*\[(.*)\]$/u)?.[1].split(",").map((type) => unquoteYamlScalar(type.trim()))
  return types !== undefined && DEFAULT_PULL_REQUEST_TYPES.every((type) => types.includes(type))
}

function collectFiles(dir, extension) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir)) {
    const file = path.join(dir, entry)
    const stat = statSync(file)
    if (stat.isDirectory()) {
      out.push(...collectFiles(file, extension))
    } else if (stat.isFile() && file.endsWith(extension)) {
      out.push(file)
    }
  }
  return out
}

function isProductionJs(file) {
  const normalized = normalizePath(file)
  return (
    !normalized.includes("/__tests__/") &&
    !normalized.endsWith(".test.js") &&
    !path.basename(normalized).startsWith("test-")
  )
}

function isProductionCjs(file) {
  const normalized = normalizePath(file)
  return isRequiredRootValidationScript(normalized) ||
    !path.basename(normalized).startsWith("test-")
}

function isProductionSource(file) {
  const normalized = normalizePath(file)
  const basename = path.basename(normalized)
  return (
    !normalized.includes("/__tests__/") &&
    !/\.test\.[cm]?[jt]s$/.test(basename) &&
    !basename.startsWith("test-")
  )
}

function isRequiredRootValidationScript(normalizedPath) {
  return [...REQUIRED_ROOT_VALIDATION_SCRIPTS].some((script) =>
    normalizedPath === script || normalizedPath.endsWith(`/${script}`),
  )
}

function isDirectChild(file, dir) {
  return path.dirname(file) === dir
}

function normalizeRelative(root, file) {
  return normalizePath(path.relative(root, file))
}

function normalizePath(file) {
  return file.replaceAll(path.sep, "/")
}

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0
}

function stripYamlComment(line) {
  let quote = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if ((char === "\"" || char === "'") && line[index - 1] !== "\\") {
      quote = quote === char ? null : quote ?? char
    }
    if (char === "#" && !quote) return line.slice(0, index)
  }
  return line
}

function unquoteYamlScalar(value) {
  if (
    (value.startsWith("\"") && value.endsWith("\"")) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  return value
}
