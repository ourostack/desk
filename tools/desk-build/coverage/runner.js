import { spawnSync } from "node:child_process"
import { DETECT_CHILD_SOURCE } from "./detect-child.js"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  assertCoverageCommandParity,
  collectCoverageRequiredFiles,
  evaluateCoverageReport,
  isOfflineEvaluationScope,
} from "./gate.js"
import { assignShards, inParts, loadDurations, partOf } from "../../../.github/scripts/suite-shards.mjs"
import { removeWithRetry } from "../../../plugins/desk/mcp/src/util/remove-retry.js"

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const toolRoot = path.resolve(moduleDir, "..")
const defaultRepoRoot = path.resolve(toolRoot, "..", "..")
const defaultMcpRoot = path.join(defaultRepoRoot, "plugins", "desk", "mcp")
// The tests live outside the shipped plugin folder, in tests/desk/mcp, which mirrors plugins/desk/mcp.
const defaultTestRoot = path.join(defaultRepoRoot, "tests", "desk", "mcp", "__tests__")
const offlineTestRoot = "evals/offline/__tests__"
// nyc and the ESM loader hook are dev dependencies of the Desk MCP package, installed in its node_modules.
const require = createRequire(path.join(defaultMcpRoot, "package.json"))

export function runCoverageCommand(options = {}) {
  const env = options.env ?? process.env
  const spawn = options.spawn ?? spawnSync
  const io = options.io ?? {
    stdout: process.stdout,
    stderr: process.stderr,
  }
  if (env.DESK_COVERAGE_RUNNER_CHILD === "1") {
    io.stderr.write("[coverage-gate] refusing nested coverage invocation; no coverage was measured\n")
    return 1
  }

  const request = parseCoverageArguments(options.argv ?? [])
  if (request.error) {
    io.stderr.write(`[coverage-gate] ${request.error}; no coverage was measured\n`)
    return 1
  }

  const paths = options.paths ?? defaultPaths()
  const repoRoot = realpathSync(paths.repoRoot)
  const fsOps = options.fsOps ?? defaultFsOps()
  const config = JSON.parse(fsOps.readText(paths.configPath))
  const changedFiles = collectChangedFiles({ repoRoot, spawn, env })
  const requiredFiles = collectChangedCoverageFiles({ repoRoot, changedFiles })
  const coverageIncludeFiles = filterCoverageIncludeFiles({
    requiredFiles,
    exclusions: config.exclusions,
  })
  const offline = resolveOfflineEvaluationScope({ repoRoot, requiredFiles: coverageIncludeFiles, changedFiles })
  const tmp = fsOps.makeTempDir()

  try {
    let shardIssues = []
    if (request.mode === "shard") {
      return runCoverageShard({
        repoRoot,
        request,
        requiredFiles,
        coverageIncludeFiles,
        offline,
        weights: loadDurations(paths.shardWeightsPath),
        reportDirectory: tmp,
        fsOps,
        spawn,
        env,
        io,
      })
    }
    if (request.mode === "merge") {
      const merged = mergeCoverageShards({
        repoRoot,
        request,
        weights: loadDurations(paths.shardWeightsPath),
        requiredFiles,
        coverageIncludeFiles,
        offline,
        reportDirectory: tmp,
        fsOps,
        spawn,
        env,
      })
      io.stdout.write(merged.stdout ?? "")
      io.stderr.write(merged.stderr ?? "")
      if (!merged.reportProduced) {
        io.stderr.write("[coverage-gate] failed\n")
        for (const issue of merged.issues) io.stderr.write(`- ${issue}\n`)
        return 1
      }
      shardIssues = merged.issues
      if (shardIssues.length) io.stderr.write("[coverage-gate] coverage numbers may be incomplete because a shard failed: a line only its failed tests reach shows as uncovered too. Fix what failed in the shards named below.\n")
    } else {
      const testResult = runInstrumentedTests({
        repoRoot,
        requiredFiles: coverageIncludeFiles,
        offline,
        reportDirectory: tmp,
        fsOps,
        spawn,
        env,
      })
      io.stdout.write(testResult.stdout ?? "")
      io.stderr.write(testResult.stderr ?? "")
      if (testResult.status !== 0) {
        if (testResult.error) io.stderr.write(`[coverage-gate] the instrumented test run could not finish (${testResult.error.code ?? testResult.error.message})\n`)
        return testResult.status ?? 1
      }
    }

    const reportPath = path.join(tmp, "coverage-summary.json")
    const coverage = evaluateCoverageReport({
      repoRoot,
      reportPath,
      detailPath: path.join(tmp, "coverage-final.json"),
      requiredFiles,
      exclusions: config.exclusions,
      thresholds: config.thresholds,
    })
    const parity = assertCoverageCommandParity({
      packageJsonPath: paths.packageJsonPath,
      workflowPath: paths.workflowPath,
      pushWorkflowPath: paths.pushWorkflowPath,
    })
    const issues = [...shardIssues, ...coverage.issues, ...parity.issues]
    if (issues.length) {
      io.stderr.write("[coverage-gate] failed\n")
      for (const issue of issues) io.stderr.write(`- ${issue}\n`)
      return 1
    }

    io.stdout.write(
      `[coverage-gate] passed for ${coverage.checkedFiles.length} changed production file(s)\n`,
    )
    return 0
  } finally {
    fsOps.removeDir(tmp)
  }
}

/** The most test output the gate collects from the instrumented suite. */
export const COVERAGE_OUTPUT_MAX_BYTES = 256 * 1024 * 1024

export function collectChangedCoverageFiles(options) {
  const changed = new Set(options.changedFiles ?? collectChangedFiles(options))
  return collectCoverageRequiredFiles({ repoRoot: options.repoRoot })
    .filter((file) => changed.has(file))
}

export function filterCoverageIncludeFiles({ requiredFiles, exclusions = [] }) {
  const excludedPaths = new Set(
    exclusions
      .map((exclusion) => normalizePath(exclusion.path ?? ""))
      .filter(Boolean),
  )
  return requiredFiles.filter((file) => !excludedPaths.has(normalizePath(file)))
}

// A move must select tests at the old path (a removed helper can break them) and measure production at the new path.
const diffPathArgs = ["--name-only", "--no-renames", "--diff-filter=AMDT", "-z"]

export function collectChangedFiles({ repoRoot, spawn = spawnSync, env = process.env }) {
  return unique([
    ...changedSinceMergeBase({ repoRoot, spawn, env }),
    ...gitPaths({ repoRoot, spawn, args: ["diff", ...diffPathArgs] }),
    ...gitPaths({ repoRoot, spawn, args: ["diff", "--cached", ...diffPathArgs] }),
    ...gitPaths({ repoRoot, spawn, args: ["ls-files", "--others", "--exclude-standard", "-z"] }),
  ].map(normalizePath))
}

export function changedSinceMergeBase({ repoRoot, spawn = spawnSync, env = process.env }) {
  const base = resolveCoverageBase({ repoRoot, spawn, env })
  return gitPaths({ repoRoot, spawn, args: ["diff", ...diffPathArgs, `${base}..HEAD`] })
}

export function resolveCoverageBase({ repoRoot, spawn = spawnSync, env = process.env }) {
  for (const candidate of coverageBaseCandidates({ repoRoot, spawn, env })) {
    const base = gitText({ repoRoot, spawn, args: ["merge-base", candidate, "HEAD"] })
    if (base) return base
  }
  throw new Error("coverage baseline could not be resolved safely")
}

function coverageBaseCandidates({ repoRoot, spawn, env }) {
  const candidates = []
  pushIfSet(candidates, env.DESK_COVERAGE_BASE_REF)
  const pullRequestBase = cleanText(env.GITHUB_BASE_REF)
  if (pullRequestBase) {
    pushIfSet(candidates, `origin/${pullRequestBase}`)
    pushIfSet(candidates, pullRequestBase)
  }
  const localUpstream = gitText({
    repoRoot,
    spawn,
    args: ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
  })
  const currentBranch = localUpstream
    ? gitText({ repoRoot, spawn, args: ["rev-parse", "--abbrev-ref", "HEAD"] })
    : ""
  if (!isSelfUpstream(localUpstream, currentBranch)) pushIfSet(candidates, localUpstream)
  pushIfSet(candidates, "origin/main")
  pushIfSet(candidates, "main")
  return unique(candidates)
}

/** Parse the coverage command's arguments: none for one whole-suite run, `--shard <index>/<total> --output <dir>` for one shard of the suite, or `--merge <dir>` to admit the combined shards. */
export function parseCoverageArguments(argv) {
  if (!argv.length) return { mode: "full" }
  const [flag, value, ...rest] = argv
  if (flag === "--shard") {
    const match = /^(\d+)\/(\d+)$/u.exec(value ?? "")
    const index = match ? Number(match[1]) : 0
    const total = match ? Number(match[2]) : 0
    if (index < 1 || index > total) return { error: `--shard needs <index>/<total> with 1 <= index <= total; got ${value}` }
    if (rest.length !== 2 || rest[0] !== "--output" || !rest[1]) return { error: "--shard needs --output <dir> and nothing else" }
    return { mode: "shard", index, total, output: rest[1] }
  }
  if (flag === "--merge" && value && !rest.length) return { mode: "merge", input: value }
  return { error: `unrecognized arguments: ${argv.join(" ")}` }
}

/**
 * The test files one whole-suite run executes, as sorted repository-relative paths: every `tests/desk/mcp/__tests__/**\/*.test.js`, plus the offline evaluation tests and CLI contract when the offline scope is selected.
 * It follows the whole-suite glob's rules: dot entries and node_modules are never entered.
 */
export function collectCoverageTestFiles({ repoRoot, offline }) {
  const testRoot = path.join(repoRoot, "tests", "desk", "mcp", "__tests__")
  const files = walkTestFiles(testRoot).filter((file) => file.endsWith(".test.js"))
  if (offline.selected) {
    const offlineTests = path.join(repoRoot, offlineTestRoot)
    if (existsSync(offlineTests)) {
      for (const entry of readdirSync(offlineTests)) {
        if (entry.endsWith(".test.mjs")) files.push(path.join(offlineTests, entry))
      }
    }
    // The standalone script runs all groups. In shards each group gets its own timing and worker.
    const contracts = path.join(offlineTests, "skill-evals")
    if (existsSync(contracts)) {
      for (const entry of readdirSync(contracts)) {
        if (entry.endsWith(".cjs")) files.push(path.join(contracts, entry))
      }
    }
  }
  return files.map((file) => normalizePath(path.relative(repoRoot, file))).sort()
}

function walkTestFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTestFiles(file))
    else out.push(file)
  }
  return out
}

/** The manifest schema each shard writes next to its raw coverage. */
export const COVERAGE_SHARD_SCHEMA_VERSION = 1

function runCoverageShard({ repoRoot, request, requiredFiles, coverageIncludeFiles, offline, weights, reportDirectory, fsOps, spawn, env, io }) {
  const output = path.resolve(request.output)
  if (existsSync(output) && readdirSync(output).length) {
    io.stderr.write(`[coverage-gate] shard output ${output} already has content; no coverage was measured\n`)
    return 1
  }
  mkdirSync(output, { recursive: true })
  const { files: testFiles } = assignShards(inParts(collectCoverageTestFiles({ repoRoot, offline }), weights), request.total, weights)[request.index - 1]
  const rawDirectory = path.join(output, "raw")
  const started = Date.now()
  let status = 0
  if (testFiles.length) {
    const result = runInstrumentedTests({
      repoRoot,
      requiredFiles: coverageIncludeFiles,
      offline,
      reportDirectory,
      rawDirectory,
      testFiles: [...new Set(testFiles.map((name) => path.join(repoRoot, partOf(name).file)))],
      fileParts: filePartsOf(testFiles, repoRoot),
      timingsPath: path.join(output, "timings.json"),
      fsOps,
      spawn,
      env,
    })
    io.stdout.write(result.stdout ?? "")
    io.stderr.write(result.stderr ?? "")
    if (result.error) io.stderr.write(`[coverage-gate] the instrumented test run could not finish (${result.error.code ?? result.error.message})\n`)
    status = result.status ?? 1
  }
  // Process bookkeeping is not coverage; only the per-process coverage files travel to the merge. Retried rather
  // than a single attempt: nyc/istanbul's own per-process coverage writers (including any instrumented child a test
  // spawned and has already awaited to exit) can still be flushing a file into this same directory in the instant
  // after the instrumented run above reports done, which races Node's own recursive rmdir -- it lists entries, then
  // rmdir's the now-believed-empty directory, and a file that lands in that window fails it with ENOTEMPTY (seen on
  // CI, not locally: ourostack/desk PR #101, runs 36557284368 and prior, shard 2; recurred after the retry, PR #104,
  // run 36612760345, shard 8). This is still bookkeeping, not coverage, so exhausting the retry must not fail an
  // otherwise-passing shard: name the leftover file(s) in one warning line -- they identify which process was still
  // writing -- and continue. The shard's own status (the instrumented run's own pass/fail) is unaffected either way.
  const processInfoDirectory = path.join(rawDirectory, "processinfo")
  try {
    fsOps.removeDirRetrying(processInfoDirectory)
  } catch (error) {
    const leftover = listLeftoverFiles(fsOps, processInfoDirectory)
    io.stderr.write(`[coverage-gate] could not remove ${processInfoDirectory} after the retry (${error.code ?? error.message}); it is process bookkeeping, not coverage, so the shard continues; leftover file(s): ${leftover.length ? leftover.join(", ") : "(none listed; the directory itself could not be read)"}\n`)
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10
  writeFileSync(path.join(output, "shard.json"), `${JSON.stringify({
    schema_version: COVERAGE_SHARD_SCHEMA_VERSION,
    index: request.index,
    total: request.total,
    status,
    seconds,
    required_files: requiredFiles,
    test_files: testFiles,
  }, null, 2)}\n`)
  io.stdout.write(`[coverage-gate] shard ${request.index}/${request.total} ran ${testFiles.length} test file(s) in ${seconds} s with status ${status}; the merge step owns admission\n`)
  return status
}

// For each file this shard runs only some parts of: which ones, for file-part.mjs.
function filePartsOf(names, repoRoot) {
  const fileParts = {}
  for (const { file, part, of } of names.map(partOf)) {
    if (of > 1) (fileParts[path.join(repoRoot, file)] ??= { parts: [], of }).parts.push(part)
  }
  return Object.keys(fileParts).length ? fileParts : undefined
}

// Best-effort naming for the warning above: the directory a failed removal left behind may itself be unreadable
// (gone between the failed retry and this listing, or a permissions edge), in which case there is nothing more to
// name and the warning says so instead of throwing a second error out of a cleanup path.
function listLeftoverFiles(fsOps, directory) {
  try {
    return fsOps.listDir(directory)
  } catch {
    return []
  }
}

/** CI retains each shard attempt under `desk-coverage-shard-<index>-attempt-<n>` (and `-retry` when the primary upload failed after reserving the name), so reruns and upload retries keep earlier evidence intact; the bare `desk-coverage-shard-<index>` is the older layout, treated as attempt 0. Indexes and attempts carry no leading zeros, so one shard upload has exactly one possible name and two directories can never claim the same one. */
const SHARD_DIRECTORY_PATTERN = /^desk-coverage-shard-([1-9]\d*)(?:-attempt-([1-9]\d*)(-retry)?)?$/u

/**
 * Per shard, the newest attempt directory is the one merged (with `-retry` ranked after the primary upload of the same attempt); older attempts stay as retained evidence and are never combined with it, and are not read, so a damaged old one cannot block a healthy newer recovery. The newest must hold a readable manifest: a newer attempt that left only diagnostics fails the merge instead of falling back to older evidence. The directory's own name and path are authoritative; a manifest that disagrees about its shard is refused.
 */
function selectNewestShardAttempts(input) {
  const issues = []
  const candidates = []
  for (const entry of existsSync(input) ? readdirSync(input, { withFileTypes: true }) : []) {
    if (!entry.isDirectory()) continue
    const match = SHARD_DIRECTORY_PATTERN.exec(entry.name)
    if (!match) {
      if (existsSync(path.join(input, entry.name, "shard.json"))) issues.push(`coverage shard directory ${entry.name} is not named desk-coverage-shard-<index>[-attempt-<n>[-retry]]`)
      continue
    }
    // BigInt keeps long numeric attempts exact; the canonical pattern makes each (index, attempt, retry) one name.
    candidates.push({ index: match[1], attempt: BigInt(match[2] ?? 0), retry: match[3] ? 1 : 0, name: entry.name, directory: path.join(input, entry.name) })
  }
  // Ascending by (attempt, retry), so the last write per shard is its newest whatever order the directory listing came in.
  candidates.sort((left, right) => Number(left.attempt > right.attempt) - Number(left.attempt < right.attempt) || left.retry - right.retry)
  const newest = new Map()
  for (const candidate of candidates) newest.set(candidate.index, candidate)
  const manifests = []
  for (const [index, { name, directory }] of newest) {
    const manifestPath = path.join(directory, "shard.json")
    if (!existsSync(manifestPath)) {
      issues.push(`coverage shard directory ${name} has no shard.json`)
      continue
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    if (String(manifest.index) !== index) {
      issues.push(`coverage shard directory ${name} holds a manifest for shard ${manifest.index}`)
      continue
    }
    manifests.push({ ...manifest, name, directory })
  }
  return { issues, manifests: manifests.sort((left, right) => left.index - right.index) }
}

/**
 * Report a complete split's raw coverage even when a shard failed; only a fully passing split can pass the gate.
 */
function mergeCoverageShards({ repoRoot, request, weights, requiredFiles, coverageIncludeFiles, offline, reportDirectory, fsOps, spawn, env }) {
  const input = path.resolve(request.input)
  const { manifests, issues: selectionIssues } = selectNewestShardAttempts(input)
  if (selectionIssues.length) return { issues: selectionIssues }
  if (!manifests.length) return { issues: [`no coverage shard manifests under ${input}`] }
  const total = manifests[0].total
  const indexes = manifests.map((manifest) => manifest.index)
  const expectedIndexes = Array.from({ length: total }, (_, offset) => offset + 1)
  if (manifests.some((manifest) => manifest.schema_version !== COVERAGE_SHARD_SCHEMA_VERSION || manifest.total !== total) ||
    JSON.stringify(indexes) !== JSON.stringify(expectedIndexes)) {
    return { issues: [`coverage shards must be exactly 1..${total} of one split; found ${manifests.map((manifest) => `${manifest.index}/${manifest.total}`).join(", ")}`] }
  }
  const issues = []
  const shardIssues = []
  for (const manifest of manifests) {
    if (!Array.isArray(manifest.test_files)) issues.push(`coverage shard ${manifest.index}/${manifest.total} does not list its test files`)
    if (manifest.status !== 0) shardIssues.push(`coverage shard ${manifest.index}/${manifest.total} finished with status ${manifest.status}`)
    if (JSON.stringify(manifest.required_files) !== JSON.stringify(requiredFiles)) {
      issues.push(`coverage shard ${manifest.index}/${manifest.total} measured a different changed-file set than this merge`)
    }
  }
  const expectedTests = inParts(collectCoverageTestFiles({ repoRoot, offline }), weights)
  const ranTests = manifests.flatMap((manifest) => manifest.test_files ?? [])
  const counts = new Map()
  for (const file of ranTests) counts.set(file, (counts.get(file) ?? 0) + 1)
  const duplicated = [...counts].filter(([, count]) => count > 1).map(([file]) => file)
  const missing = expectedTests.filter((file) => !counts.has(file))
  const unexpected = [...counts.keys()].filter((file) => !expectedTests.includes(file))
  if (duplicated.length) issues.push(`test files ran in more than one shard: ${duplicated.join(", ")}`)
  if (missing.length) issues.push(`test files no shard ran: ${missing.join(", ")}`)
  if (unexpected.length) issues.push(`shards ran test files this checkout does not have: ${unexpected.join(", ")}`)
  if (issues.length) return { issues: [...shardIssues, ...issues] }

  const rawDirectory = path.join(reportDirectory, "raw")
  mkdirSync(rawDirectory, { recursive: true })
  for (const manifest of manifests) {
    const shardRaw = path.join(manifest.directory, "raw")
    if (!existsSync(shardRaw)) continue
    for (const entry of readdirSync(shardRaw)) {
      if (entry.endsWith(".json")) copyFileSync(path.join(shardRaw, entry), path.join(rawDirectory, `shard-${manifest.index}-${entry}`))
    }
  }
  const configPath = writeProducerConfig({ repoRoot, requiredFiles: coverageIncludeFiles, offline, reportDirectory, rawDirectory, fsOps })
  const report = spawn(process.execPath, [require.resolve("nyc/bin/nyc.js"), "report", "--cwd", repoRoot, "--nycrc-path", configPath], {
    cwd: defaultMcpRoot,
    encoding: "utf8",
    maxBuffer: COVERAGE_OUTPUT_MAX_BYTES,
    env: { ...env, DESK_COVERAGE_RUNNER_CHILD: "1" },
  })
  const shardLines = manifests.map((manifest) => `[coverage-gate] shard ${manifest.index}/${manifest.total}: ${manifest.test_files.length} test file(s) in ${manifest.seconds} s\n`).join("")
  if (report.status !== 0) {
    shardIssues.push(`the combined coverage report could not be produced (${report.error?.code ?? report.error?.message ?? `status ${report.status}`})`)
  }
  return { issues: shardIssues, reportProduced: report.status === 0, stdout: `${shardLines}${report.stdout ?? ""}`, stderr: report.stderr ?? "" }
}

function writeProducerConfig({ repoRoot, requiredFiles, offline, reportDirectory, rawDirectory, silent = false, fsOps }) {
  const configPath = path.join(reportDirectory, "nyc.json")
  fsOps.writeText(configPath, JSON.stringify({
    cwd: repoRoot,
    all: true,
    // nyc takes this to every process it loads itself into, including one a test starts with its own NODE_OPTIONS.
    require: [path.join(moduleDir, "loader-thread.cjs")],
    include: requiredFiles,
    exclude: requiredFiles.length ? [
      "tests/desk/mcp/__tests__/**",
      "plugins/desk/mcp/node_modules/**",
      ...(offline.selected ? [`${offlineTestRoot}/**`] : []),
    ] : ["**"],
    // The maintained offline selection is only parsed and measured when its own extensions are admitted; without them nyc silently reports no entry at all for those production leaves.
    extension: [".js", ".cjs", ...(offline.selected ? [".mjs", ".ts"] : [])],
    ...(offline.requiresTypeScript ? { parserPlugins: ["typescript"] } : {}),
    reporter: ["json-summary", "json", "text"],
    reportDir: reportDirectory,
    tempDir: rawDirectory,
    // Every process a test starts loads the changed .cjs files too; the first one instruments each file and the rest read that copy (loader.js does the same for ES modules).
    cache: true,
    cacheDir: reportDirectory,
    checkCoverage: false,
    // A shard only records raw coverage; the merge step reports the combined result once.
    ...(silent ? { silent: true } : {}),
  }))
  return configPath
}

function runInstrumentedTests({
  repoRoot,
  requiredFiles,
  offline,
  reportDirectory,
  rawDirectory = path.join(reportDirectory, "raw"),
  testFiles,
  fileParts,
  timingsPath,
  fsOps,
  spawn,
  env,
}) {
  const configPath = writeProducerConfig({ repoRoot, requiredFiles, offline, reportDirectory, rawDirectory, silent: Boolean(testFiles), fsOps })
  const loader = new URL("./loader.js", import.meta.url).href
  // Migration Detect children stay uninstrumented (see detect-child.js); the registration inlines the one shared predicate.
  const registration = `import { register } from "node:module"; const isMigrationDetectChild = ${DETECT_CHILD_SOURCE}; if (!isMigrationDetectChild(process.argv, process.env)) register(${JSON.stringify(loader)});`
  // The repository's own offline registration helper is a superset of this registration: it installs the same maintained hook and additionally gives the source-pinned TypeScript leaves a module format that hook will instrument.
  const registrationUrl = offline.registrationPath
    ? pathToFileURL(offline.registrationPath).href
    : `data:text/javascript,${encodeURIComponent(registration)}`
  const args = [
    require.resolve("nyc/bin/nyc.js"),
    "--cwd", repoRoot,
    "--nycrc-path", configPath,
    process.execPath,
    "--import", registrationUrl,
    // The global test setup: a temporary HOME and XDG folders for every test process, and a guard against writes under the real home.
    "--import", pathToFileURL(path.join(defaultTestRoot, "_isolated_env.mjs")).href,
    ...(fileParts ? ["--import", new URL("./file-part.mjs", import.meta.url).href] : []),
    "--test",
    // Instrumented fixture children must not compete with other test files for their unchanged startup deadlines.
    "--test-concurrency=1",
    // A shard keeps the TAP output and also records each file's duration for rebalancing the shards.
    ...(timingsPath ? [
      "--test-reporter=tap", "--test-reporter-destination=stdout",
      // A URL, because Node imports a reporter by specifier and rejects a Windows drive path (`D:\...`) as an unsupported URL scheme.
      `--test-reporter=${pathToFileURL(path.join(defaultTestRoot, "_file_timing_reporter.mjs")).href}`, "--test-reporter-destination=stdout",
    ] : []),
    // A shard names its own files; the whole suite is the glob plus, as separate path arguments that run as separate test workers, the offline suite and the CLI contract with their own hooks.
    ...(testFiles ?? [path.join(repoRoot, "tests/desk/mcp/__tests__/**/*.test.js"), ...offline.testTargets]),
  ]
  return spawn(process.execPath, args, {
    cwd: defaultMcpRoot,
    encoding: "utf8",
    // The whole suite's TAP output passed spawnSync's 1 MiB default once the suite grew; a truncated child is killed and fails the gate with no message.
    maxBuffer: COVERAGE_OUTPUT_MAX_BYTES,
    env: {
      ...envWithoutDriverMarker(env),
      // Ordinary Node descendants do not inherit the parent's execArgv.
      NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${registrationUrl}`.trim(),
      NODE_PATH: [path.join(defaultMcpRoot, "node_modules"), env.NODE_PATH].filter(Boolean).join(path.delimiter),
      DESK_COVERAGE_RUNNER_CHILD: "1",
      // The reporter owns this file; a second destination stream would truncate or retain an old inode.
      DESK_COVERAGE_TIMINGS_PATH: timingsPath ?? "",
      ...(fileParts ? { DESK_TEST_FILE_PARTS: JSON.stringify(fileParts) } : {}),
    },
  })
}

// Only the migration driver may set DESK_PLUGIN_ROOT for a child; an exported value here would exempt the tests' own direct runs from instrumentation.
function envWithoutDriverMarker(env) {
  const { DESK_PLUGIN_ROOT: _removed, ...rest } = env
  return rest
}

function resolveOfflineEvaluationScope({ repoRoot, requiredFiles, changedFiles }) {
  const required = requiredFiles.filter(isOfflineEvaluationScope)
  if (!required.length && !changedFiles.some((file) => file.startsWith(`${offlineTestRoot}/`))) {
    return { selected: false, requiresTypeScript: false, registrationPath: null, testTargets: [] }
  }
  const testDirectory = path.join(repoRoot, offlineTestRoot)
  const hasOfflineTests = existsSync(testDirectory) &&
    readdirSync(testDirectory).some((entry) => entry.endsWith(".test.mjs"))
  const contractTest = path.join(repoRoot, "scripts", "test-skill-evals.cjs")
  const registrationPath = path.join(testDirectory, "helpers", "register-coverage.mjs")
  return {
    selected: true,
    requiresTypeScript: required.some((file) => file.endsWith(".ts")),
    registrationPath: existsSync(registrationPath) ? registrationPath : null,
    // A required production leaf whose tests are absent stays measured and fails the gate; an unmatched selection argument would end the run before any measurement instead.
    testTargets: [
      ...(hasOfflineTests ? [path.join(testDirectory, "*.test.mjs")] : []),
      ...(existsSync(contractTest) ? [contractTest] : []),
    ],
  }
}

function defaultPaths() {
  return {
    repoRoot: defaultRepoRoot,
    mcpRoot: defaultMcpRoot,
    configPath: path.join(toolRoot, "config", "coverage-gate.json"),
    shardWeightsPath: path.join(toolRoot, "config", "coverage-shards.json"),
    packageJsonPath: path.join(defaultMcpRoot, "package.json"),
    workflowPath: path.join(defaultRepoRoot, ".github", "workflows", "desk-mcp-tests.yml"),
    pushWorkflowPath: path.join(defaultRepoRoot, ".github", "workflows", "main-tests.yml"),
  }
}

function defaultFsOps() {
  return {
    makeTempDir: () => mkdtempSync(path.join(tmpdir(), "desk-mcp-coverage-")),
    // Retried, because a detached process that outlives its test can still be writing here.
    removeDir: (dir) => removeWithRetry(dir, { recursive: true, force: true }),
    readText: (file) => readFileSync(file, "utf8"),
    writeText: (file, text) => writeFileSync(file, text, "utf8"),
    // A separate hook from `removeDir` (no retry/force options there) so a test can make exactly this removal --
    // and only this one -- fail, the way a real ENOTEMPTY from a still-writing process does.
    // Not rmSync's own retry options: Node 24.18 waits `i * retryDelay / 1000` whole seconds on POSIX (0 for 200 ms) and does not retry a Windows access-denied.
    removeDirRetrying: (dir) => removeWithRetry(dir, { recursive: true, force: true }),
    listDir: (dir) => readdirSync(dir),
  }
}

function gitText({ repoRoot, spawn, args }) {
  const result = spawn("git", args, { cwd: repoRoot, encoding: "utf8" })
  return result.status === 0 ? result.stdout.trim() : ""
}

function gitPaths({ repoRoot, spawn, args }) {
  const result = spawn("git", args, { cwd: repoRoot, encoding: "utf8" })
  if (result.error || result.status !== 0) {
    const reason = result.error?.code ?? result.error?.message ?? result.signal ?? `exit ${result.status}`
    throw new Error(`git ${args.join(" ")} failed (${reason}); coverage cannot determine which files changed`)
  }
  return result.stdout.split("\0").filter(Boolean)
}

function normalizePath(file) {
  return file.replaceAll(path.sep, "/")
}

function pushIfSet(values, value) {
  const text = cleanText(value)
  if (text) values.push(text)
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : ""
}

function isSelfUpstream(upstream, currentBranch) {
  const cleanUpstream = cleanText(upstream).replace(/^refs\/remotes\//u, "")
  const cleanBranch = cleanText(currentBranch)
  return cleanBranch.length > 0 &&
    cleanBranch !== "HEAD" &&
    (cleanUpstream === cleanBranch || cleanUpstream.endsWith(`/${cleanBranch}`))
}

function unique(values) {
  return [...new Set(values)]
}
