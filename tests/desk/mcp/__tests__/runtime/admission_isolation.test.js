// Admission-refusal isolation, partial-delivery checkpoints, task attribution,
// truthful `sync-push.js` CLI output, and `desk_status` reporting (#2496).
//
// All fixtures use synthetic repositories, synthetic task cards, and synthetic
// executable local `pre-push` guards (never copying any private consumer data).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import {
  attributeDeskPath,
  blockingEntriesFor,
  formatBlockingSummary,
  hasStructuredAdmissionRefusal,
  owningTasksOf,
  parseAdmissionRefusal,
  summarizePushFailure,
} from "../../../../../plugins/desk/mcp/src/runtime/admission-isolation.js"
import { deliver, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import {
  acquireSyncLock,
  deskPushNote,
  readSyncStatus,
  runPushWorker,
  runSyncPushCli,
  updateSyncStatus,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { syncSummary } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { clearPendingIsolation, readPendingIsolations, recordPendingIsolation, settleSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { publicationRecovery } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"

const SYNC_PUSH_SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
const instantClock = { sleep: () => Promise.resolve() }

function git(root, args, where = ["-C", root]) {
  const result = spawnSync("git", [...where, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

const bare = (origin, args) => git(origin, args, [`--git-dir=${origin}`])

async function write(root, rel, content) {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), content)
}

async function commitFiles(root, files, message) {
  const paths = []
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) {
      git(root, ["rm", "-q", "--", rel])
    } else {
      await write(root, rel, content)
      git(root, ["add", "--", rel])
    }
    paths.push(rel)
  }
  git(root, ["commit", "-q", "-m", message, "--", ...paths])
  return git(root, ["rev-parse", "HEAD"]).trim()
}

async function cloneRepo(origin, label) {
  const root = await mkTempRoot(`desk-iso-${label}-`)
  git(root, ["clone", "-q", origin, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["checkout", "-q", "-B", "main", "origin/main"])
  git(root, ["branch", "-q", "--set-upstream-to", "origin/main"])
  return root
}

/**
 * Installs a synthetic local `pre-push` immutable-tree guard matching the `cit.context-guard.tree/1`
 * contract: reads `<local_ref> <local_sha> <remote_ref> <remote_sha>` from stdin, inspects the
 * immutable candidate commit tree (`git ls-tree` / `git show`), records every tested SHA to `logFile`,
 * and checks synthetic path/glob, content, pinned-allowlist, and optional dynamic/global rules.
 */
async function installLocalTreeGuard(deskRoot, {
  logFile,
  configFile,
  pinnedPath = "_meta/pinned-allowlist.txt",
  format = "multiline",
} = {}) {
  const hookPath = path.join(deskRoot, ".git", "hooks", "pre-push")
  const guardScript = path.join(path.dirname(logFile), "guard-runner.cjs")
  const script = `const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
;(async () => {
let rawStdin = ""
for await (const chunk of process.stdin) rawStdin += chunk
const stdin = rawStdin.trim()
const config = fs.existsSync(${JSON.stringify(configFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, "utf8")) : {}
const lines = stdin ? stdin.split(/\\r?\\n/u).filter(Boolean) : []
for (const line of lines) {
  const [localRef, localSha, remoteRef] = line.split(/\\s+/u)
  if (!localSha || /^0+$/u.test(localSha)) continue
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ localRef, localSha, remoteRef }) + "\\n")
  if (config.crash) {
    process.stderr.write("internal guard error: unexpected crash\\n")
    process.exit(2)
  }
  if (config.allowAll) continue
  const treeFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", localSha], { encoding: "utf8" })
    .split("\\0").filter(Boolean)
  const errors = []
  if (config.requirePinned && !treeFiles.includes(${JSON.stringify(pinnedPath)})) {
    errors.push({ path: ${JSON.stringify(pinnedPath)}, reason: "pinned allowlisted file cannot be removed" })
  }
  const hasHtml = treeFiles.some((f) => f.endsWith(".html"))
  if (config.globalFailWhenNoHtml && !hasHtml) {
    process.stderr.write("cit.context-guard.tree/1\\n")
    process.stderr.write("::error::global-invariant: paired artifact constraint failed\\n")
    process.exit(1)
  }
  for (const file of treeFiles) {
    if (file.endsWith(".html")) {
      errors.push({ path: file, reason: "disallowed HTML artifact in context repository" })
      continue
    }
    if (config.sequentialReveal && hasHtml) continue
    if (file.endsWith(".zip")) {
      errors.push({ path: file, reason: "disallowed archive file in context repository" })
      continue
    }
    const content = execFileSync("git", ["show", localSha + ":" + file], { encoding: "utf8" })
    if (content.includes("FORBIDDEN_CONTENT_MARKER")) {
      errors.push({ path: file, reason: "forbidden synthetic payload marker" })
    }
  }
  if (errors.length > 0) {
    if (config.truncatedPath) {
      const e = errors[0]
      process.stderr.write("publication-guard: admission: " + remoteRef + ": context admission refused ::error::" + e.path.slice(0, -1) + "\\n")
      process.exit(1)
    }
    if (config.unstructuredProse) {
      process.stderr.write("pre-push hook rejected " + errors[0].path + "\\n")
      process.exit(1)
    }
    if (${JSON.stringify(format)} === "singleline") {
      process.stderr.write("publication-guard: admission: " + remoteRef + " " + localSha + ": context admission refused " + errors.map((e) => "::error::" + e.path + ": " + e.reason).join(" ") + "\\n")
    } else {
      process.stderr.write("cit.context-guard.tree/1\\n")
      process.stderr.write("publication-guard: admission: " + remoteRef + ": context admission refused\\n")
      for (const e of errors) process.stderr.write("::error::" + e.path + ": " + e.reason + "\\n")
    }
    process.exit(1)
  }
}
})().catch((err) => { process.stderr.write(String(err) + "\\n"); process.exit(2) })
`
  await fs.writeFile(guardScript, script)
  // Unset NODE_OPTIONS so this test fixture hook does not pay Babel/Istanbul ESM-loader startup cost under coverage shards.
  const posixNode = process.execPath.replace(/\\/gu, "/")
  const posixGuard = guardScript.replace(/\\/gu, "/")
  await fs.writeFile(hookPath, `#!/bin/sh\nNODE_OPTIONS= exec "${posixNode}" "${posixGuard}"\n`, { mode: 0o755 })
}

function readGuardLog(logFile) {
  if (!existsSync(logFile)) return []
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

async function mkCrewFixture({ prPolicy = true, pinned = false, guardFormat = "multiline" } = {}) {
  const origin = await mkTempRoot("desk-iso-origin-")
  bare(origin, ["init", "--bare", "-q", "--initial-branch=main"])
  const seed = await mkTempRoot("desk-iso-seed-")
  git(seed, ["init", "-q", "--initial-branch=main"])
  git(seed, ["config", "user.email", "test@example.com"])
  git(seed, ["config", "user.name", "Test"])
  const seedFiles = {
    "desks/alice/desk-plugin/other-task/task.md": "---\ntitle: Other\nstatus: doing\n---\n\n- seed\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n",
  }
  if (prPolicy) {
    seedFiles[".desk/publication.json"] = JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] })
  }
  if (pinned) {
    seedFiles["_meta/pinned-allowlist.txt"] = "pinned-v1\n"
  }
  await commitFiles(seed, seedFiles, "seed crew workspace")
  git(seed, ["remote", "add", "origin", origin])
  git(seed, ["push", "-q", "-u", "origin", "main"])

  const desk = await cloneRepo(origin, "desk")
  const elsewhere = await cloneRepo(origin, "elsewhere")
  const metaDir = await mkTempRoot("desk-iso-guard-")
  const logFile = path.join(metaDir, "guard.jsonl")
  const configFile = path.join(metaDir, "guard-config.json")
  writeFileSync(configFile, JSON.stringify({ requirePinned: pinned }))
  await installLocalTreeGuard(desk, { logFile, configFile, format: guardFormat })
  return {
    origin, desk, elsewhere, logFile, configFile,
    setGuardConfig: (patch) => {
      const prev = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {}
      writeFileSync(configFile, JSON.stringify({ ...prev, ...patch }))
    },
  }
}

function prPublicationServer(shared) {
  let prNumber = 0
  const prs = new Map()
  const pushes = []
  const merges = []
  let elapsed = 0
  const clock = { now: () => elapsed, sleep: (ms) => { elapsed += ms } }
  const mainOid = () => bare(shared.origin, ["rev-parse", "main"]).trim()
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.com/example/crew-desk.git\n", stderr: "" }
      if (args.includes("push")) {
        const refspec = args.at(-1)
        pushes.push(refspec)
      }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(cmd, "gh")
    if (args[0] === "pr" && args[1] === "list") {
      const branch = args[args.indexOf("--head") + 1]
      const pr = prs.get(branch)
      return { status: 0, stdout: JSON.stringify(pr ? [{ ...pr, baseRefOid: mainOid() }] : []), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      prNumber += 1
      const head = branch.split("/").at(-1)
      const pr = {
        number: prNumber, url: `https://github.com/example/crew-desk/pull/${prNumber}`,
        state: "OPEN", isDraft: false, headRefOid: head, baseRefName: "main", mergeable: "MERGEABLE",
      }
      prs.set(branch, pr)
      return { status: 0, stdout: `${pr.url}\n`, stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      const target = args[2]
      const pr = [...prs.values()].find((p) => String(p.number) === target || p.url === target)
      return { status: 0, stdout: JSON.stringify({ ...pr, baseRefOid: mainOid() }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "close") return { status: 0, stdout: "", stderr: "" }
    if (args[0] === "label") return { status: 0, stdout: "", stderr: "" }
    if (args.some((a) => a.includes("/status?"))) return { status: 0, stdout: JSON.stringify([{ statuses: [] }]), stderr: "" }
    if (args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stdout: JSON.stringify([{ check_runs: [{ id: 101, name: "workspace-policy", status: "completed", conclusion: "success" }] }]), stderr: "" }
    }
    if (args.some((a) => a.includes("/rules/branches/"))) return { status: 0, stdout: JSON.stringify([[]]), stderr: "" }
    if (args.some((a) => /\/branches\/main$/u.test(a))) return { status: 0, stdout: JSON.stringify({ protected: false }), stderr: "" }
    if (args.some((a) => /\/labels$/u.test(a))) return { status: 0, stdout: JSON.stringify([{ name: "merge-when-green" }]), stderr: "" }
    if (args.includes("PUT")) {
      const sha = args[args.indexOf("-f") + 1].replace("sha=", "")
      merges.push(sha)
      bare(shared.origin, ["update-ref", "refs/heads/main", sha])
      for (const pr of prs.values()) if (pr.headRefOid === sha) { pr.state = "MERGED"; pr.mergeCommit = { oid: sha } }
      return { status: 0, stdout: JSON.stringify({ merged: true, sha }), stderr: "" }
    }
    if (args.includes("DELETE")) return { status: 0, stdout: "", stderr: "" }
    assert.fail(`unexpected gh call: ${args.join(" ")}`)
  }
  return { spawnGit, clock, pushes, merges }
}

const cliIo = () => {
  const out = { stdout: "", stderr: "" }
  return { out, io: { stdout: { write: (s) => { out.stdout += s } }, stderr: { write: (s) => { out.stderr += s } } } }
}

// ---------------------------------------------------------------------------
// 1. Unit tests: task attribution & strict refusal parsing boundary.
// ---------------------------------------------------------------------------

test("attributeDeskPath attributes Crew, solo and archived task paths truthfully and leaves non-task paths null", () => {
  assert.deepEqual(attributeDeskPath("desks/alice/tandem-design/headers-model/workbench.html"), {
    path: "desks/alice/tandem-design/headers-model/workbench.html",
    desk: "alice", track: "tandem-design", slug: "headers-model", task: "tandem-design/headers-model", archived: false,
  })
  assert.deepEqual(attributeDeskPath("desks/alice/tandem-design/headers-model/nested/deep.html").task, "tandem-design/headers-model")
  assert.deepEqual(attributeDeskPath("desks/alice/tandem-design/_archive/old-task/workbench.html"), {
    path: "desks/alice/tandem-design/_archive/old-task/workbench.html",
    desk: "alice", track: "tandem-design", slug: "old-task", task: "tandem-design/old-task", archived: true,
  })
  assert.deepEqual(attributeDeskPath("desks/alice/_archive/old-track/old-task/workbench.html").archived, true)
  assert.deepEqual(attributeDeskPath("desks/alice/_meta/config.json"), {
    path: "desks/alice/_meta/config.json", desk: "alice", track: null, slug: null, task: null, archived: false,
  })
  assert.deepEqual(attributeDeskPath("tandem-design/headers-model/workbench.html"), {
    path: "tandem-design/headers-model/workbench.html",
    desk: null, track: "tandem-design", slug: "headers-model", task: "tandem-design/headers-model", archived: false,
  })
  for (const nonTask of ["more.md", "tasks/ship.md", "notes/shared.md", "_shared/team.md", ".desk/publication.json"]) {
    assert.equal(attributeDeskPath(nonTask).task, null, nonTask)
  }
})

test("parseAdmissionRefusal strictly requires local authoritative guard markers and exact changed-path matches", () => {
  const changed = [
    "desks/alice/tandem-design/headers-model/workbench.html",
    "desks/alice/tandem-design/headers-model/task.md",
    "desks/bob/track-b/good-task/bundle.zip",
  ]
  // Authoritative local multiline `cit.context-guard.tree/1` refusal.
  const multi = [
    "cit.context-guard.tree/1",
    "publication-guard: admission: refs/heads/desk/publish/abc: context admission refused",
    "::error::desks/alice/tandem-design/headers-model/workbench.html: HTML not allowed",
    "::error::desks/bob/track-b/good-task/bundle.zip: archive not allowed",
  ].join("\n")
  const parsed = parseAdmissionRefusal(multi, changed)
  assert.equal(parsed.recognized, true)
  assert.equal(parsed.isolatable, true)
  assert.equal(parsed.protocol, "cit.context-guard.tree/1")
  assert.deepEqual(parsed.refusals, [
    { path: "desks/alice/tandem-design/headers-model/workbench.html", reason: "HTML not allowed" },
    { path: "desks/bob/track-b/good-task/bundle.zip", reason: "archive not allowed" },
  ])

  // Single-line `publication-guard: admission:` refusal (issue #2496 shape, untruncated).
  const single = "publication-guard: admission: refs/heads/desk/publish/abc: context admission refused ::error::desks/alice/tandem-design/headers-model/workbench.html: HTML not allowed"
  assert.equal(parseAdmissionRefusal(single, changed).refusals[0].path, "desks/alice/tandem-design/headers-model/workbench.html")

  // Truncated filename (`.htm` instead of `.html`) MUST NOT fuzzy-match `.html` — fails closed.
  const truncated = "publication-guard: admission: refs/heads/desk/publish/abc: context admission refused ::error::desks/alice/tandem-design/headers-model/workbench.htm"
  const truncResult = parseAdmissionRefusal(truncated, changed)
  assert.equal(truncResult.recognized, true)
  assert.equal(truncResult.isolatable, false)
  assert.equal(truncResult.unmatched.length, 1)

  // Remote-prefixed stderr, arbitrary annotations without guard marker, ruleset/auth/network errors MUST NOT be recognized.
  const rejectedInputs = [
    "remote: cit.context-guard.tree/1\nremote: ::error::desks/alice/tandem-design/headers-model/workbench.html: remote hook",
    "remote: ::error::desks/alice/tandem-design/headers-model/workbench.html: arbitrary remote stderr",
    "::error::desks/alice/tandem-design/headers-model/workbench.html: no admission marker",
    "cit.context-guard.tree/1\nremote: error: GH013: Repository rule violations found\n::error::desks/alice/tandem-design/headers-model/workbench.html: rules",
    "cit.context-guard.tree/1\nfatal: Authentication failed\n::error::desks/alice/tandem-design/headers-model/workbench.html: auth",
    "cit.context-guard.tree/1\n! [rejected] main -> main (fetch first)\n::error::desks/alice/tandem-design/headers-model/workbench.html: race",
  ]
  for (const stderr of rejectedInputs) {
    assert.equal(hasStructuredAdmissionRefusal(stderr), false, stderr)
    assert.equal(parseAdmissionRefusal(stderr, changed).isolatable, false, stderr)
  }

  // summarizePushFailure preserves full `.html` path past 200 chars and redacts tokens.
  const longLine = `publication-guard: admission: refs/heads/desk/publish/${"a".repeat(40)} ${"x".repeat(120)}: context admission refused ::error::desks/alice/tandem-design/headers-model/workbench.html: ghp_abcdefghijklmnopqrstuvwxyz0123456789`
  const summarized = summarizePushFailure(longLine)
  assert.match(summarized, /workbench\.html/u)
  assert.doesNotMatch(summarized, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/u)

  // Form A (`::error file=<path>::<reason>`), property unescaping, non-matching file, missing file prop,
  // duplicate path joining multiple reasons, non-string/empty inputs, and >1000 char overflow cap.
  assert.equal(attributeDeskPath("desks/_meta/foo.md").desk, null)
  assert.equal(attributeDeskPath("desks/alice").task, null)
  assert.deepEqual(blockingEntriesFor(null), [])
  assert.deepEqual(blockingEntriesFor({ blocking: [{ path: "desks/alice/tandem-design/_archive/old/a.html" }] }), [
    { path: "desks/alice/tandem-design/_archive/old/a.html", task: "tandem-design/old", desk: "alice", archived: true },
  ])
  assert.deepEqual(blockingEntriesFor({ paths: ["desks/alice/tandem-design/_archive/old/a.html"] }), [
    { path: "desks/alice/tandem-design/_archive/old/a.html", task: "tandem-design/old", desk: "alice", archived: true },
  ])
  assert.deepEqual(blockingEntriesFor({ paths: ["solo-track/solo-task/a.html"] }), [
    { path: "solo-track/solo-task/a.html", task: "solo-track/solo-task" },
  ])

  const formA = [
    "cit.context-guard.tree/1",
    "::error file=desks/alice/tandem-design/headers-model/workbench.html,line=1::rule 1",
    "::error file=desks/alice/tandem-design/headers-model/workbench.html::rule 2",
    "::error file=desks/alice/tandem-design/headers-model/workbench.html::rule 2",
    "::error file=unmatched/file%3A1%2C2%25.html::not changed",
    "::error line=1::no file property",
    "::error::   ",
    "::error::desks/bob/track-b/good-task/bundle.zip",
    "::error::desks/bob/track-b/good-task/bundle.zip: second reason",
  ].join("\n")
  const parsedA = parseAdmissionRefusal(formA, changed)
  assert.equal(parsedA.isolatable, true)
  assert.deepEqual(parsedA.refusals, [
    { path: "desks/alice/tandem-design/headers-model/workbench.html", reason: "rule 1; rule 2" },
    { path: "desks/bob/track-b/good-task/bundle.zip", reason: "second reason" },
  ])
  assert.equal(parsedA.unmatched.length, 2)
  assert.equal(hasStructuredAdmissionRefusal(""), false)
  assert.equal(parseAdmissionRefusal("", changed).recognized, false)
  assert.equal(summarizePushFailure("  \n  "), "")
  assert.equal(summarizePushFailure("cit.context-guard.tree/1\nplain line without error marker"), "cit.context-guard.tree/1")
  const manyLines = [
    "cit.context-guard.tree/1",
    ...Array.from({ length: 16 }, (_, i) => `::error::desks/alice/long-track-name/long-task-name-${i}/workbench-artifact-${i}.html: disallowed html artifact`),
  ].join("\n")
  assert.match(summarizePushFailure(manyLines), /\+\d+ more refusal\(s\)$/u)
  assert.match(formatBlockingSummary([{ path: "desks/alice/track/_archive/t/a.html", task: "track/t", desk: "alice", archived: true }], { includeReason: true }), /\(archived\)/u)
  assert.equal(formatBlockingSummary([{ path: "solo/task/a.html", task: "solo/task" }]), "solo/task/a.html (task solo/task)")
  assert.equal(blockingEntriesFor({ blocking: [{ path: "desks/alice/track/t/a.html", archived: true }] })[0].archived, true)
  assert.deepEqual(blockingEntriesFor({ blocking: [{ path: "solo/task/a.html" }] }), [{ path: "solo/task/a.html", task: "solo/task" }])
  assert.deepEqual(owningTasksOf([{ path: "solo/task/a.html", task: "solo/task" }, { path: "solo/task/b.html", task: "solo/task" }]), ["solo/task"])
})

// ---------------------------------------------------------------------------
// 2. Unrelated allowed changes publish while offending commit stays local.
// ---------------------------------------------------------------------------

for (const prPolicy of [true, false]) {
  test(`unrelated allowed changes publish while refused path stays withheld locally (${prPolicy ? "PR policy" : "direct push"})`, async () => {
    const shared = await mkCrewFixture({ prPolicy })
    const badSha = await commitFiles(shared.desk, {
      "desks/alice/tandem-design/headers-model/workbench.html": "<html>synthetic-v1</html>\n",
    }, "alice: add synthetic html")
    const goodSha = await commitFiles(shared.desk, {
      "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- bob update\n",
    }, "bob: update card")
    const localHeadBefore = git(shared.desk, ["rev-parse", "HEAD"]).trim()

    const server = prPolicy ? prPublicationServer(shared) : null
    const worker = await runPushWorker({
      root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
      ...(server ? { spawnGit: server.spawnGit, publicationClock: server.clock } : {}),
      fileProblem: () => assert.fail("admission refusal is not a Desk defect"),
    })

    assert.equal(worker.result, "blocked")
    assert.equal(worker.reason, prPolicy ? "publication_blocked" : "admission_blocked")
    assert.equal(worker.unpushed, 1)

    // Admissible update landed on origin/main; refused file did not.
    assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /bob update/u)
    const refusedOnOrigin = spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/workbench.html"])
    assert.notEqual(refusedOnOrigin.status, 0, "refused path never reached origin/main")

    // Exact original local commits & local bytes preserved untouched.
    assert.equal(git(shared.desk, ["rev-parse", "HEAD"]).trim(), localHeadBefore)
    assert.equal(readFileSync(path.join(shared.desk, "desks/alice/tandem-design/headers-model/workbench.html"), "utf8"), "<html>synthetic-v1</html>\n")

    // Withheld commit is NEVER marked delivered; allowed commit IS delivered.
    const status = readSyncStatus({ root: shared.desk, env: process.env })
    assert.equal(status.blocked, true)
    assert.equal(status.partial_delivery, true)
    assert.ok(status.delivered.includes(goodSha))
    assert.ok(!status.delivered.includes(badSha))
    assert.deepEqual(status.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
    assert.equal(status.blocking[0].task, "tandem-design/headers-model")
    assert.equal(status.blocking[0].desk, "alice")

    // Authoritative guard actually ran on BOTH the full refused candidate AND the isolated candidate.
    const guardRuns = readGuardLog(shared.logFile)
    assert.ok(guardRuns.length >= 2, `expected authoritative guard to validate both full and isolated candidates; got ${guardRuns.length}`)
    assert.notEqual(guardRuns[0].localSha, guardRuns.at(-1).localSha)
  })
}

// ---------------------------------------------------------------------------
// 3. Mixed commit (offending + allowed in ONE commit), dependent edit, restart
//    idempotence, withheld edit, track move, and rename / deletion repair.
// ---------------------------------------------------------------------------

test("mixed commit publishes allowed files, survives restart/retry, tracks withheld edits and track move, and clears on rename repair", async () => {
  const shared = await mkCrewFixture({ prPolicy: true, guardFormat: "singleline" })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock,
    fileProblem: () => assert.fail("not a Desk defect"),
  })

  // Commit 1: mixed commit with 1 refused file + 3 allowed files.
  const mixedSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>v1</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n",
    "desks/alice/tandem-design/headers-model/notes.md": "notes v1\n",
    "desks/alice/tandem-design/headers-model/log.md": "## entry 1\n",
  }, "alice: mixed commit with workbench + card files")

  // Commit 2: dependent edit on allowed file created in Commit 1.
  const followUpSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n- v2\n",
  }, "alice: update headers task")

  // Commit 3: unrelated allowed card update.
  const unrelatedSha = await commitFiles(shared.desk, {
    "desks/alice/desk-plugin/other-task/task.md": "---\ntitle: Other\nstatus: doing\n---\n\n- seed\n- unrelated\n",
  }, "alice: update other task")

  // Run 1: partial delivery lands all allowed files while withholding workbench.html and keeping mixedSha undelivered.
  const run1 = await runWorker()
  assert.equal(run1.result, "blocked")
  assert.equal(run1.unpushed, 1)
  assert.equal(server.merges.length, 1)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- v2/u)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/notes.md"]), "notes v1\n")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/log.md"]), "## entry 1\n")
  assert.match(bare(shared.origin, ["show", "main:desks/alice/desk-plugin/other-task/task.md"]), /- unrelated/u)
  const st1 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st1.partial_delivery, true)
  assert.ok(!st1.delivered.includes(mixedSha), "mixed commit is NEVER marked delivered")
  assert.ok(st1.delivered.includes(followUpSha) && st1.delivered.includes(unrelatedSha))

  // Run 2 (restart/retry with NO new commits): idempotent — no duplicate PR/merge, no conflict, stays partial+blocked.
  const mergesBeforeRetry = server.merges.length
  const run2 = await runWorker()
  assert.equal(run2.result, "blocked")
  assert.equal(run2.unpushed, 1)
  assert.equal(server.merges.length, mergesBeforeRetry, "retry with no new commits creates no duplicate PR or merge")
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st2.blocked, true)
  assert.equal(st2.partial_delivery, true, "partial_delivery survives retry/restart")
  assert.deepEqual(st2.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])

  // Commit 4: subsequent edit to the withheld file itself (`v1 -> v2`).
  const editRefusedSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>v2-kept-edit</html>\n",
  }, "alice: edit withheld html")
  const run3 = await runWorker()
  assert.equal(run3.result, "blocked")
  assert.equal(run3.unpushed, 2, "both mixedSha and editRefusedSha remain unpushed")
  assert.equal(server.merges.length, mergesBeforeRetry)
  assert.equal(readFileSync(path.join(shared.desk, "desks/alice/tandem-design/headers-model/workbench.html"), "utf8"), "<html>v2-kept-edit</html>\n")

  // Commit 5: track move re-adding the refused prototype at a new track alongside the allowed card files.
  await fs.mkdir(path.join(shared.desk, "desks/alice/moved-track"), { recursive: true })
  git(shared.desk, ["mv", "desks/alice/tandem-design/headers-model", "desks/alice/moved-track/headers-model"])
  git(shared.desk, ["commit", "-q", "-m", "alice: move task to moved-track"])
  const moveSha = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  const run4 = await runWorker()
  assert.equal(run4.result, "blocked")
  assert.equal(server.merges.length, mergesBeforeRetry + 1, "allowed files from the track move published")
  assert.match(bare(shared.origin, ["show", "main:desks/alice/moved-track/headers-model/task.md"]), /- v2/u)
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/task.md"]).status, 0)
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/moved-track/headers-model/workbench.html"]).status, 0)
  const st4 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.deepEqual(st4.paths, ["desks/alice/moved-track/headers-model/workbench.html"])
  assert.equal(st4.blocking[0].task, "moved-track/headers-model")
  assert.ok(!st4.delivered.includes(moveSha) && !st4.delivered.includes(editRefusedSha) && !st4.delivered.includes(mixedSha))

  // Commit 6: rename repair (`.html` -> `.md`) clears quarantine and publishes exact `v2-kept-edit` bytes!
  git(shared.desk, ["mv", "desks/alice/moved-track/headers-model/workbench.html", "desks/alice/moved-track/headers-model/workbench.md"])
  git(shared.desk, ["commit", "-q", "-m", "alice: rename workbench to markdown"])

  const run5 = await runWorker()
  assert.equal(run5.result, "ok", JSON.stringify(run5))
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/moved-track/headers-model/workbench.md"]), "<html>v2-kept-edit</html>\n")
  const st5 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st5.blocked, false)
  assert.equal(st5.partial_delivery, false)
  assert.equal(st5.quarantine, null)
  assert.equal(st5.unpushed, 0)
  assert.deepEqual(undeliveredCommits({ root: shared.desk, delivered: st5.delivered }), [])
})

test("deletion repair clears quarantine cleanly when all allowed changes already landed", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>temp</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- saved\n",
  }, "mixed add")
  assert.equal((await runWorker()).result, "blocked")
  const mergesAfterPartial = server.merges.length

  // Delete the offending path locally.
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": null,
  }, "remove offending html")

  const cleared = await runWorker()
  assert.equal(cleared.result, "ok", JSON.stringify(cleared))
  assert.equal(server.merges.length, mergesAfterPartial, "no redundant PR needed when origin already matches repaired tree")
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.blocked, false)
  assert.equal(status.partial_delivery, false)
  assert.equal(status.quarantine, null)
  assert.equal(status.unpushed, 0)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- saved/u)
})

// ---------------------------------------------------------------------------
// 4. Multiple refused paths, pinned-file deletion restored to onto, sequential
//    revalidation exposure, and unseparable global refusal (fail closed).
// ---------------------------------------------------------------------------

test("multiple refused paths and deleted pinned allowlisted file are isolated iteratively and revalidated against unchanged guard", async () => {
  const shared = await mkCrewFixture({ prPolicy: true, pinned: true })
  // Guard reveals `.zip` / forbidden content ONLY AFTER `.html` is stripped (testing iterative revalidation).
  shared.setGuardConfig({ requirePinned: true, sequentialReveal: true })
  const server = prPublicationServer(shared)

  await commitFiles(shared.desk, {
    "_meta/pinned-allowlist.txt": null,
    "desks/alice/track-a/task-1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/task-2/payload.zip": "fake-zip\n",
    "desks/alice/track-a/task-3/secret.md": "contains FORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- survives\n",
  }, "mixed commit with pinned delete + multiple refused files + allowed update")

  const worker = await runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  assert.equal(worker.result, "blocked")
  assert.equal(server.merges.length, 1)
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- survives/u)
  assert.equal(bare(shared.origin, ["show", "main:_meta/pinned-allowlist.txt"]), "pinned-v1\n", "deleted pinned allowlisted file was restored to onto's exact bytes")
  for (const withheld of [
    "desks/alice/track-a/task-1/workbench.html",
    "desks/alice/track-a/task-2/payload.zip",
    "desks/alice/track-a/task-3/secret.md",
  ]) {
    assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", `main:${withheld}`]).status, 0, `${withheld} must stay off origin`)
  }
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.partial_delivery, true)
  assert.deepEqual([...status.paths].sort(), [
    "_meta/pinned-allowlist.txt",
    "desks/alice/track-a/task-1/workbench.html",
    "desks/alice/track-a/task-2/payload.zip",
    "desks/alice/track-a/task-3/secret.md",
  ])
  // Guard ran at least 3 times: full (html+pinned), round 1 (zip+secret revealed), round 2 (clean isolated candidate).
  assert.ok(readGuardLog(shared.logFile).length >= 3)

  // With 0 new commits, if policy relaxes to allow `.zip` while still refusing `.html`, retry delivers `.zip` cleanly!
  const relaxed = await mkCrewFixture({ prPolicy: false })
  await commitFiles(relaxed.desk, {
    "desks/alice/track-a/task-1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/task-2/payload.zip": "fake-zip\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "two refused + one allowed")
  assert.equal((await runPushWorker({ root: relaxed.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Replace guard with one that only refuses `.html` (allowing `.zip` now) and retry with 0 new commits.
  const relaxGuard = path.join(path.dirname(relaxed.logFile), "relax-guard.cjs")
  await fs.writeFile(relaxGuard, `const { execFileSync } = require("node:child_process")
;(async () => {
let raw = ""
for await (const chunk of process.stdin) raw += chunk
for (const line of raw.trim().split(/\\r?\\n/u).filter(Boolean)) {
  const [, sha] = line.split(/\\s+/u)
  const bad = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", sha], { encoding: "utf8" }).split("\\0").filter((f) => f.endsWith(".html"))
  if (bad.length > 0) {
    process.stderr.write("cit.context-guard.tree/1\\n::error::" + bad[0] + ": disallowed html\\n")
    process.exit(1)
  }
}
})().catch((err) => { process.stderr.write(String(err) + "\\n"); process.exit(2) })
`)
  await fs.writeFile(path.join(relaxed.desk, ".git", "hooks", "pre-push"), `#!/bin/sh\nNODE_OPTIONS= exec "${process.execPath.replace(/\\/gu, "/")}" "${relaxGuard.replace(/\\/gu, "/")}"\n`, { mode: 0o755 })
  assert.equal((await runPushWorker({ root: relaxed.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.equal(bare(relaxed.origin, ["show", "main:desks/alice/track-a/task-2/payload.zip"]), "fake-zip\n")
  assert.deepEqual(readSyncStatus({ root: relaxed.desk, env: process.env }).paths, ["desks/alice/track-a/task-1/workbench.html"])
})

test("unseparable refusal exposed on revalidation, guard crash, truncated path, and unstructured prose all fail closed", async () => {
  for (const mode of ["globalFailWhenNoHtml", "crash", "truncatedPath", "unstructuredProse"]) {
    const shared = await mkCrewFixture({ prPolicy: true })
    shared.setGuardConfig({ [mode]: true })
    const server = prPublicationServer(shared)
    const originBefore = bare(shared.origin, ["rev-parse", "main"]).trim()

    await commitFiles(shared.desk, {
      "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
      "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- must-not-bypass\n",
    }, `test fail closed: ${mode}`)

    const worker = await runPushWorker({
      root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
      spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
    })

    assert.equal(worker.result, "blocked", mode)
    assert.equal(server.merges.length, 0, `${mode}: nothing published on unseparable/unknown guard failure`)
    assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), originBefore, mode)
    const status = readSyncStatus({ root: shared.desk, env: process.env })
    assert.equal(status.blocked, true, mode)
    assert.equal(status.partial_delivery, false, mode)
  }
})

// ---------------------------------------------------------------------------
// 5. Concurrency: upstream changes on delivered allowed path AND on quarantined
//    path never get clobbered; mid-push local commits are not dropped.
// ---------------------------------------------------------------------------

test("concurrent upstream edits to delivered allowed files and quarantined files are never clobbered", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  // Seed a tracked file that will later be modified locally to disallowed content.
  await commitFiles(shared.elsewhere, {
    "desks/alice/tandem-design/headers-model/config.txt": "allowed-v0\n",
  }, "seed config.txt")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  // Mixed local commit modifies config.txt to forbidden content + adds allowed task.md.
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n",
  }, "mixed commit modifying config.txt")
  assert.equal((await runWorker()).result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.txt"]), "allowed-v0\n")

  // Meanwhile another writer advances BOTH task.md (already delivered!) AND config.txt (quarantined!) on origin/main.
  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.elsewhere, {
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n- remote-v2\n",
    "desks/alice/tandem-design/headers-model/config.txt": "allowed-remote-v2\n",
  }, "elsewhere: advance both files")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])

  // Even if the guard now allows everything, our local quarantined edit MUST NOT silently overwrite remote's `allowed-remote-v2`!
  shared.setGuardConfig({ allowAll: true })
  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- bob-v2\n",
  }, "bob: new update")

  const run2 = await runWorker()
  assert.equal(run2.result, "blocked")
  assert.equal(run2.reason, "conflict")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.txt"]), "allowed-remote-v2\n", "remote edit to quarantined path is preserved")
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- remote-v2/u, "remote edit to previously delivered allowed path is preserved")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- bob-v2/u, "unrelated update still landed")
})

test("a local commit arriving mid-push during partial delivery is also delivered in the same worker run", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- first\n",
  }, "first mixed commit")

  let injected = false
  const spawnGit = (cmd, args, opts) => {
    const res = spawnSync(cmd, args, opts)
    if (!injected && cmd === "git" && args.includes("push") && res.status === 0) {
      injected = true
      writeFileSync(path.join(shared.desk, "desks/bob/track-b/good-task/task.md"), "---\ntitle: Good\nstatus: doing\n---\n\n- arrived-mid-push\n")
      git(shared.desk, ["add", "--", "desks/bob/track-b/good-task/task.md"])
      git(shared.desk, ["commit", "-q", "-m", "mid-push commit", "--", "desks/bob/track-b/good-task/task.md"])
    }
    return res
  }

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(injected, true)
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- arrived-mid-push/u)
  assert.equal(worker.unpushed, 1, "only the mixed commit stays unpushed")
})

// ---------------------------------------------------------------------------
// 6. Truthful `sync-push.js` CLI output (never silent), `desk_status` full +
//    compact, write replies (`deskPushNote`), and boot `syncSummary`.
// ---------------------------------------------------------------------------

test("sync-push.js reports what it actually did on ok, busy, skipped, test_isolation_refused and partial/full blocked", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- delivered-via-cli\n",
  }, "mixed commit for cli proof")

  // 1. Real subprocess run of `sync-push.js`: partial delivery + blocked exits 1 and names path + owning task.
  const partialProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(partialProc.status, 1, `stderr: ${partialProc.stderr}`)
  assert.match(partialProc.stderr, /partially delivered/iu)
  assert.match(partialProc.stderr, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(partialProc.stderr, /tandem-design\/headers-model/u)
  assert.match(partialProc.stderr, /desk alice/u)

  // 2. While another worker holds the sync lock (`busy`), `sync-push.js` prints holder PID + last recorded block (never silent!).
  const lock = await acquireSyncLock({ root: shared.desk, env: process.env })
  assert.ok(lock && !lock.refused)
  try {
    const busyProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
      encoding: "utf8", env: process.env,
    })
    assert.equal(busyProc.status, 0)
    assert.match(busyProc.stdout, /sync-push\.js: busy:/u)
    assert.match(busyProc.stdout, new RegExp(`pid ${process.pid}`, "u"))
    assert.match(busyProc.stdout, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
    assert.match(busyProc.stdout, /tandem-design\/headers-model/u)
  } finally {
    lock.release()
  }

  // 3. `skipped` (no remote) prints why it skipped (never silent!).
  const plain = await mkTempRoot("desk-iso-plain-")
  const skippedProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", plain, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(skippedProc.status, 0)
  assert.match(skippedProc.stdout, /sync-push\.js: skipped:.*no remote or upstream/iu)

  // 4. Delete offending file -> `ok` prints reconciled/cleared (never silent!), then second `ok` prints nothing to push.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "repair by delete")
  const okProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(okProc.status, 0, okProc.stderr)
  assert.match(okProc.stdout, /sync-push\.js: ok:/u)

  const idleProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(idleProc.status, 0)
  assert.match(idleProc.stdout, /sync-push\.js: ok: nothing to push/u)

  // 5. `upstream_gone` and `test_isolation_refused` through `runSyncPushCli` also print truthful lines.
  for (const [outcome, pattern] of [
    [{ result: "skipped", reason: "upstream_gone" }, /sync-push\.js: skipped: upstream branch disappeared/u],
    [{ result: "test_isolation_refused" }, /sync-push\.js: skipped: test isolation guard refused/u],
  ]) {
    const { out, io } = cliIo()
    assert.equal(await runSyncPushCli({ argv: ["--root", "/made-up/workspace"], env: {}, io, runWorker: async () => outcome }), 0)
    assert.match(out.stdout, pattern)
  }
})

test("desk_status (full and compact), deskPushNote, and boot syncSummary name blocking paths, owning tasks, and partial delivery", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed commit for status proof")
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  // Full desk_status payload
  const full = await desk_status({ deskRoot: shared.desk, env: process.env })
  assert.equal(full.sync.blocked, true)
  assert.equal(full.sync.partial_delivery, true)
  assert.deepEqual(full.sync.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.equal(full.sync.blocking.length, 1)
  assert.equal(full.sync.blocking[0].path, "desks/alice/tandem-design/headers-model/workbench.html")
  assert.equal(full.sync.blocking[0].task, "tandem-design/headers-model")
  assert.equal(full.sync.blocking[0].desk, "alice")
  assert.match(full.sync.blocking[0].reason, /HTML/u)

  // Compact desk_status payload (default MCP response)
  const compact = compactStatus({ ...full, state: "ready", admission: { summary: "ok", blockers: [] } })
  assert.match(compact.sync, /push partially delivered, blocked/u)
  assert.match(compact.sync, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(compact.sync, /task tandem-design\/headers-model, desk alice/u)
  assert.match(compact.notes[0], /partially delivered and blocked/u)
  assert.match(compact.notes[0], /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.equal(compact.sync_blocking[0].task, "tandem-design/headers-model")

  // Write-tool reply note (`deskPushNote`)
  const pushNote = deskPushNote({ root: shared.desk, env: process.env, note: "pushing" })
  assert.equal(pushNote.desk_partial_delivery, true)
  assert.equal(pushNote.desk_blocking[0].task, "tandem-design/headers-model")
  assert.match(pushNote.desk_note, /partially delivered/u)
  assert.match(pushNote.desk_note, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(pushNote.desk_note, /tandem-design\/headers-model/u)

  // Session boot sync summary (`syncWorkspace` + `syncSummary`)
  const bootSync = await syncWorkspace({ root: shared.desk, env: process.env, scheduleDelivery() {} })
  assert.equal(bootSync.unpushed.blocking[0].task, "tandem-design/headers-model")
  const summary = syncSummary({ sync: bootSync })
  assert.match(summary, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(summary, /task tandem-design\/headers-model, desk alice/u)
})

test("remote pre-receive stderr carrying ::error:: is never mistaken for a local authoritative guard refusal", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  // Remove the local pre-push hook and install an arbitrary remote pre-receive hook on bare origin instead.
  await fs.rm(path.join(shared.desk, ".git", "hooks", "pre-push"), { force: true })
  const preReceive = path.join(shared.origin, "hooks", "pre-receive")
  await fs.mkdir(path.dirname(preReceive), { recursive: true })
  await fs.writeFile(preReceive, [
    "#!/bin/sh",
    "echo 'cit.context-guard.tree/1' >&2",
    "echo '::error::desks/alice/tandem-design/headers-model/workbench.html: remote hook' >&2",
    "exit 1",
  ].join("\n") + "\n", { mode: 0o755 })

  const originBefore = bare(shared.origin, ["rev-parse", "main"]).trim()
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- must-not-isolate\n",
  }, "mixed commit against remote-only hook")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, retryDelaysMs: [], debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), originBefore, "remote stderr must never trigger local isolation")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).partial_delivery, false)
})

test("bounded isolation round limit stops cleanly without unbounded push loops", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  // Replace guard with one that reveals only 1 bad file per invocation across 7 bad files (exceeding MAX_ISOLATION_ROUNDS = 5).
  const hookPath = path.join(shared.desk, ".git", "hooks", "pre-push")
  const roundScript = path.join(path.dirname(shared.logFile), "round-cap-guard.cjs")
  await fs.writeFile(roundScript, `const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
;(async () => {
let raw = ""
for await (const chunk of process.stdin) raw += chunk
for (const line of raw.trim().split(/\\r?\\n/u).filter(Boolean)) {
  const [, sha] = line.split(/\\s+/u)
  fs.appendFileSync(${JSON.stringify(shared.logFile)}, sha + "\\n")
  const bad = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", sha], { encoding: "utf8" })
    .split("\\0").filter((f) => f.endsWith(".html")).sort()
  if (bad.length > 0) {
    process.stderr.write("cit.context-guard.tree/1\\n::error::" + bad[0] + ": disallowed html\\n")
    process.exit(1)
  }
}
})().catch((err) => { process.stderr.write(String(err) + "\\n"); process.exit(2) })
`)
  await fs.writeFile(hookPath, `#!/bin/sh\nNODE_OPTIONS= exec "${process.execPath.replace(/\\/gu, "/")}" "${roundScript.replace(/\\/gu, "/")}"\n`, { mode: 0o755 })

  const files = { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bounded\n" }
  for (let i = 1; i <= 7; i += 1) files[`desks/alice/track-a/task-${i}/w${i}.html`] = `<html>${i}</html>\n`
  const originBefore = bare(shared.origin, ["rev-parse", "main"]).trim()
  await commitFiles(shared.desk, files, "7 bad html files + 1 good")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), originBefore, "fails closed at round cap without publishing")
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.match(status.error, /isolation round limit/u)
  assert.equal(status.partial_delivery, false)
  // Initial push + at most 5 isolation attempts (plus direct pushFromCandidate at most 2x each -> tightly bounded).
  const calls = readFileSync(shared.logFile, "utf8").trim().split("\n").filter(Boolean).length
  assert.ok(calls <= 12, `expected tightly bounded guard invocations, got ${calls}`)
})

test("concurrent remote conflict on one quarantined path is preserved while another refused path is isolated", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed config")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  // Run 1 quarantines BOTH config.txt (content) and workbench.html (extension) while delivering task.md.
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed commit with two refused paths")
  assert.equal((await runWorker()).result, "blocked")

  // Remote edits config.txt while local adds an unrelated allowed update.
  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "remote-v2\n" }, "elsewhere edits config")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob-v3\n" }, "bob update")

  const run2 = await runWorker()
  assert.equal(run2.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "remote-v2\n")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- bob-v3/u)
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.ok(st2.paths.includes("desks/alice/track-a/t1/workbench.html"))
  assert.ok(st2.paths.includes("desks/alice/track-a/t1/config.txt"), "remote-conflicted path stays tracked in paths and quarantine")
  assert.ok(st2.quarantine.paths.some((entry) => entry.path === "desks/alice/track-a/t1/config.txt"))
})

// ---------------------------------------------------------------------------
// 7. Fault-injection, race, requalification, and CLI/status edge branches.
// ---------------------------------------------------------------------------

test("isolation handles PR requalification, post-push PR check failures, direct-push races, and git faults safely", async () => {
  // 1. Direct-push race on the isolated commit retries from outer loop and succeeds.
  const raced = await mkCrewFixture({ prPolicy: false })
  await commitFiles(raced.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- race-ok\n",
  }, "mixed for direct race")
  let directRaceOnce = true
  let pushCount = 0
  const raceSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) {
      pushCount += 1
      if (pushCount === 2 && directRaceOnce) {
        directRaceOnce = false
        return { status: 1, stdout: "", stderr: " ! [rejected] main -> main (fetch first)\n" }
      }
    }
    return spawnSync(cmd, args, opts)
  }
  const racedOut = deliver({ root: raced.desk, env: process.env, spawnGit: raceSpawn })
  assert.equal(racedOut.state, "partial")
  assert.match(bare(raced.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- race-ok/u)

  // Direct-push non-retryable failure (e.g. unreachable) during isolation fails closed immediately.
  const unreach = await mkCrewFixture({ prPolicy: false })
  await commitFiles(unreach.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- unreach\n",
  }, "mixed for unreachable")
  let unreachPushes = 0
  const unreachSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push") && ++unreachPushes === 2) {
      return { status: 128, stdout: "", stderr: "fatal: Could not resolve host: example.invalid\n" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(deliver({ root: unreach.desk, env: process.env, spawnGit: unreachSpawn }).reason, "unreachable")

  // 2. PR base drift during isolated candidate checks requalifies on new base and closes abandoned PR;
  //    exhausting REQUALIFY_ATTEMPTS and failing post-push PR check both fail closed cleanly.
  const req = await mkCrewFixture({ prPolicy: true })
  await commitFiles(req.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- req-ok\n",
  }, "mixed for requalify")
  const baseServer = prPublicationServer(req)
  let movedOnce = false
  const requalifySpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !movedOnce) {
      movedOnce = true
      writeFileSync(path.join(req.elsewhere, "desks/bob/track-b/good-task/other.md"), "moved\n")
      git(req.elsewhere, ["add", "--", "desks/bob/track-b/good-task/other.md"])
      git(req.elsewhere, ["commit", "-q", "-m", "advance main"])
      git(req.elsewhere, ["push", "-q", "origin", "main"])
    }
    return baseServer.spawnGit(cmd, args, opts)
  }
  const reqOut = deliver({ root: req.desk, env: process.env, spawnGit: requalifySpawn, publicationClock: baseServer.clock })
  assert.equal(reqOut.state, "partial")
  assert.equal(bare(req.origin, ["show", "main:desks/bob/track-b/good-task/other.md"]), "moved\n")

  // Exhausting requalify on isolated PR fails closed.
  const exhaust = await mkCrewFixture({ prPolicy: true })
  await commitFiles(exhaust.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- exhaust\n",
  }, "mixed for exhaust")
  const exServer = prPublicationServer(exhaust)
  let bump = 0
  const alwaysMove = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
      bump += 1
      writeFileSync(path.join(exhaust.elsewhere, `bump-${bump}.md`), `${bump}\n`)
      git(exhaust.elsewhere, ["add", "--", `bump-${bump}.md`])
      git(exhaust.elsewhere, ["commit", "-q", "-m", `bump ${bump}`])
      git(exhaust.elsewhere, ["push", "-q", "origin", "main"])
    }
    return exServer.spawnGit(cmd, args, opts)
  }
  const exOut = deliver({ root: exhaust.desk, env: process.env, spawnGit: alwaysMove, publicationClock: exServer.clock })
  assert.equal(exOut.state, "failed")
  assert.equal(exOut.reason, "publication_blocked")

  // Post-push PR check failure on isolated candidate preserves PR receipt and blocking paths.
  const checkFail = await mkCrewFixture({ prPolicy: true })
  await commitFiles(checkFail.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- check-fail\n",
  }, "mixed for check fail")
  const cfServer = prPublicationServer(checkFail)
  const failCheckSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stdout: JSON.stringify([{ check_runs: [{ id: 1, name: "workspace-policy", status: "completed", conclusion: "failure" }] }]), stderr: "" }
    }
    return cfServer.spawnGit(cmd, args, opts)
  }
  const cfOut = deliver({ root: checkFail.desk, env: process.env, spawnGit: failCheckSpawn, publicationClock: cfServer.clock })
  assert.equal(cfOut.state, "failed")
  assert.equal(cfOut.reason, "publication_blocked")
  assert.deepEqual(cfOut.paths, ["desks/alice/track-a/t1/workbench.html"])
  assert.ok(cfOut.publication?.url)

  // 3. Git fault-injection during isolation & quarantine checkpoint operations all fail closed cleanly.
  const faults = await mkCrewFixture({ prPolicy: false })
  await commitFiles(faults.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- faults\n",
  }, "mixed for faults")
  const fail = (pred) => (cmd, args, opts) => (cmd === "git" && pred(args) ? { status: 128, stdout: "", stderr: "fatal: injected" } : spawnSync(cmd, args, opts))
  // diff-tree fails -> fails closed (no isolation).
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("diff-tree")) }).state, "failed")
  // ls-tree -z fails while reading expectedEntries -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("ls-tree") && a.includes("-z")) }).state, "failed")
  // ls-tree -z fails ONLY when reading ontoEntry inside buildIsolatedCommit (after expectedEntries reads 2 paths).
  let lsCalls = 0
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("ls-tree") && a.includes("-z") && ++lsCalls === 3) }).state, "failed")
  // read-tree fails in buildTreeWithOverrides -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("read-tree")) }).state, "failed")
  // update-index fails -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("update-index")) }).state, "failed")
  // write-tree fails -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("write-tree")) }).state, "failed")
  // commit-tree fails -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("commit-tree")) }).state, "failed")
  // second diff-tree --no-renames (verification inside buildIsolatedCommit) fails -> fails closed.
  let dtCalls = 0
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("diff-tree") && a.includes("--no-renames") && ++dtCalls === 2) }).state, "failed")

  // Partition fault-injection: `git log --follow` failing marks all candidate commits withheld (never wrongly delivered);
  // per-commit `diff-tree --root` failing also keeps that commit withheld.
  const part1 = await mkCrewFixture({ prPolicy: false })
  const pBad = await commitFiles(part1.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "bad")
  const pGood = await commitFiles(part1.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n" }, "good")
  const logFail = deliver({ root: part1.desk, env: process.env, spawnGit: fail((a) => a.includes("--follow")) })
  assert.equal(logFail.state, "partial")
  assert.deepEqual(logFail.delivered, [], "unreadable --follow marks zero commits delivered")
  assert.ok(logFail.quarantine.withheld_commits.includes(pBad) && logFail.quarantine.withheld_commits.includes(pGood))

  const part2 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(part2.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "bad")
  await commitFiles(part2.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n" }, "good")
  // Failing aggregate `diff-tree --name-status` or batched `log --name-status` (rename/coupling inspection) fails closed without publishing.
  assert.equal(deliver({ root: part2.desk, env: process.env, spawnGit: fail((a) => a.includes("diff-tree") && a.includes("--name-status")) }).state, "failed")
  assert.equal(deliver({ root: part2.desk, env: process.env, spawnGit: fail((a) => a.includes("--no-walk=unsorted") && a.includes("--name-status")) }).state, "failed")
  // Failing batched `log --name-only` (commit partitioning) keeps commits withheld rather than marking them delivered.
  const rootDiffFail = deliver({ root: part2.desk, env: process.env, spawnGit: fail((a) => a.includes("--no-walk=unsorted") && a.includes("--name-only")) })
  assert.equal(rootDiffFail.state, "partial")
  assert.deepEqual(rootDiffFail.delivered, [])

  // 4. Active quarantine checkpoint fault branches + invalid checkpoint fallback + pure remote-conflict deletion.
  const qf = await mkCrewFixture({ prPolicy: false })
  await commitFiles(qf.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed config")
  git(qf.elsewhere, ["push", "-q", "origin", "main"])
  git(qf.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(qf.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed")
  const q1 = deliver({ root: qf.desk, env: process.env })
  assert.equal(q1.state, "partial")

  // Invalid quarantine shapes fall back cleanly to normal delivery path.
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: { base_head: "bad", remote_tip: "bad", paths: [], withheld_commits: [] } }).state, "failed")
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: { base_head: q1.quarantine.base_head, remote_tip: q1.quarantine.remote_tip, paths: [], withheld_commits: [] } }).state, "failed")

  // Faults while seeding quarantine replay.
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("ls-tree") && a.includes("-z")) }).reason, "replay_failed")
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("read-tree")) }).reason, "replay_failed")
  let ctCalls = 0
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("commit-tree") && ++ctCalls === 1) }).reason, "replay_failed")
  ctCalls = 0
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("commit-tree") && ++ctCalls === 2) }).reason, "replay_failed")
  // Replay error inside quarantine path (when new commits exist).
  await commitFiles(qf.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- next\n" }, "next")
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("worktree") && a.includes("add")) }).reason, "replay_failed")

  // Remote edits config.txt with NO new local changes beyond base_head -> replayedTree === ontoTree with remoteQuarantineConflicts -> conflict!
  git(qf.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(qf.elsewhere, { "desks/alice/track-a/t1/config.txt": "remote-v2\n" }, "remote edit")
  git(qf.elsewhere, ["push", "-q", "origin", "main"])
  const q1Head = q1.quarantine.base_head
  git(qf.desk, ["reset", "--hard", "-q", q1Head])
  const remoteOnlyConflict = deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine })
  assert.equal(remoteOnlyConflict.state, "failed")
  assert.equal(remoteOnlyConflict.reason, "conflict")
  assert.deepEqual(remoteOnlyConflict.paths, ["desks/alice/track-a/t1/config.txt"])

  // Direct-push unisolatable admission refusal (truncated path with policy === null) + root-level refused file with archived task path.
  const directTrunc = await mkCrewFixture({ prPolicy: false })
  directTrunc.setGuardConfig({ truncatedPath: true })
  await commitFiles(directTrunc.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "bad")
  const dtOut = deliver({ root: directTrunc.desk, env: process.env })
  assert.equal(dtOut.state, "failed")
  assert.equal(dtOut.reason, "admission_blocked")
  assert.match(dtOut.error, /Inspect the admission guard refusal/u)

  const rootRefused = await mkCrewFixture({ prPolicy: false })
  await commitFiles(rootRefused.desk, { "root-bad.html": "<html>bad</html>\n", "desks/alice/track-a/_archive/old/a.html": "<html>arch</html>\n" }, "root + archived bad")
  const rrOut = deliver({ root: rootRefused.desk, env: process.env })
  assert.equal(rrOut.state, "failed")
  assert.equal(rrOut.blocking.some((b) => b.path === "root-bad.html" && b.task === null), true)
  assert.equal(rrOut.blocking.some((b) => b.archived === true), true)

  const rootOnly = await mkCrewFixture({ prPolicy: false })
  await fs.writeFile(path.join(rootOnly.desk, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'cit.context-guard.tree/1' >&2\necho '::error::root-bad.html' >&2\nexit 1\n", { mode: 0o755 })
  await commitFiles(rootOnly.desk, { "root-bad.html": "<html>bad</html>\n" }, "root only")
  assert.match(deliver({ root: rootOnly.desk, env: process.env }).error, /Resolve the blocking path\(s\), then run/u)

  // Post-push PR lookup failure on isolated candidate (before PR exists -> publication: null) + direct-push remoteQuarantineConflicts with skipped conflict commit.
  const ghFail = await mkCrewFixture({ prPolicy: true })
  await commitFiles(ghFail.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- gh-fail\n",
  }, "mixed for gh fail")
  const gfServer = prPublicationServer(ghFail)
  const failGhSpawn = (cmd, args, opts) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "error" } : gfServer.spawnGit(cmd, args, opts))
  const gfOut = deliver({ root: ghFail.desk, env: process.env, spawnGit: failGhSpawn, publicationClock: gfServer.clock })
  assert.equal(gfOut.state, "failed")
  assert.equal(gfOut.publication, null)

  // Quarantine checkpoint with a conflicting skipped commit on direct push + remoteQuarantineConflict.
  const qSkip = await mkCrewFixture({ prPolicy: false })
  await commitFiles(qSkip.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n", "state.json": "{\"v\":0}\n" }, "seed")
  git(qSkip.elsewhere, ["push", "-q", "origin", "main"])
  git(qSkip.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(qSkip.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed")
  const qs1 = deliver({ root: qSkip.desk, env: process.env })
  assert.equal(qs1.state, "partial")
  git(qSkip.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(qSkip.elsewhere, { "desks/alice/track-a/t1/config.txt": "remote-v2\n", "state.json": "{\"v\":2}\n" }, "remote conflict")
  git(qSkip.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(qSkip.desk, { "state.json": "{\"v\":1}\n" }, "local json conflict")
  await commitFiles(qSkip.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- qskip\n" }, "bob ok")
  qSkip.setGuardConfig({ allowAll: true })
  const qs2 = deliver({ root: qSkip.desk, env: process.env, quarantine: qs1.quarantine })
  assert.equal(qs2.state, "partial")
  assert.equal(qs2.quarantine.skipped_commits.length, 1)
  // Run again with that skipped_commit in quarantine to exercise priorSkipped filter.
  const qs3 = deliver({ root: qSkip.desk, env: process.env, quarantine: qs2.quarantine })
  assert.equal(qs3.state, "failed")

  // Quarantine deletion repair alongside a skipped merge conflict + active quarantine when initial PR check fails + isolated partial with skipped merge conflict.
  const qBoth = await mkCrewFixture({ prPolicy: true })
  await commitFiles(qBoth.elsewhere, { "state.json": "{\"v\":0}\n" }, "seed json")
  git(qBoth.elsewhere, ["push", "-q", "origin", "main"])
  git(qBoth.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(qBoth.elsewhere, { "state.json": "{\"v\":2}\n" }, "elsewhere json")
  git(qBoth.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(qBoth.desk, { "state.json": "{\"v\":1}\n" }, "local json conflict")
  await commitFiles(qBoth.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- with-skip\n",
  }, "mixed alongside json conflict")
  const qbServer = prPublicationServer(qBoth)
  const qb1 = deliver({ root: qBoth.desk, env: process.env, spawnGit: qbServer.spawnGit, publicationClock: qbServer.clock })
  assert.equal(qb1.state, "partial")
  assert.equal(qb1.quarantine.skipped_commits.length, 1)

  // With active quarantine, if initial PR fails post-push (guard allows, gh fails), quarantine is preserved.
  qBoth.setGuardConfig({ allowAll: true })
  const qbFailGh = deliver({
    root: qBoth.desk, env: process.env, quarantine: qb1.quarantine,
    spawnGit: (cmd, args, opts) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "error" } : qbServer.spawnGit(cmd, args, opts)),
    publicationClock: qbServer.clock,
  })
  assert.equal(qbFailGh.state, "failed")
  assert.deepEqual(qbFailGh.quarantine, qb1.quarantine)

  // Deletion repair while skipped conflict commit still exists keeps checkout behind (`skipped_commits`).
  qBoth.setGuardConfig({ allowAll: false })
  await commitFiles(qBoth.desk, { "desks/alice/track-a/t1/workbench.html": null }, "delete bad html")
  const qb2 = deliver({ root: qBoth.desk, env: process.env, quarantine: qb1.quarantine, spawnGit: qbServer.spawnGit, publicationClock: qbServer.clock })
  assert.equal(qb2.state, "delivered")
  assert.deepEqual(qb2.checkout, { state: "behind", reason: "skipped_commits" })
})

test("sync-push.js feature-branch skip, busy non-partial/plain status, delivered-ok line, and compact root-level paths", async () => {
  // Feature branch with origin/HEAD -> `deliveryIsPublication` skip reason.
  const shared = await mkCrewFixture({ prPolicy: false })
  git(shared.desk, ["remote", "set-head", "origin", "main"])
  git(shared.desk, ["checkout", "-q", "-b", "feature-work"])
  const { out: featOut, io: featIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk, "--debounce-ms", "0"], env: process.env, io: featIo }), 0)
  assert.match(featOut.stdout, /sync-push\.js: skipped: this checkout is on a feature branch/u)

  // Switch back to main, commit clean change, and verify `ok: delivered 1 local commit(s)` line.
  git(shared.desk, ["checkout", "-q", "main"])
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- clean-ok\n" }, "clean ok")
  const { out: okOut, io: okIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk, "--debounce-ms", "0"], env: process.env, io: okIo }), 0)
  assert.match(okOut.stdout, /sync-push\.js: ok: delivered 1 local commit\(s\)/u)

  // Busy without partial delivery and without blocking paths + busy with missing reason + skipped with real repo + reconciled ok + blocked partial without delivered_paths_count.
  updateSyncStatus(shared.desk, process.env, { blocked: true, reason: "auth_failed", paths: [], blocking: [], partial_delivery: false, unpushed: null })
  const { out: busyPlain, io: busyIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk], env: process.env, io: busyIo, runWorker: async () => ({ result: "busy" }) }), 0)
  assert.match(busyPlain.stdout, /Last recorded state: blocked \(auth_failed\)/u)

  updateSyncStatus(shared.desk, process.env, { blocked: true, reason: null, paths: [], blocking: [], partial_delivery: false, unpushed: null })
  const { out: busyUnknown, io: buIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk], env: process.env, io: buIo, runWorker: async () => ({ result: "busy" }) }), 0)
  assert.match(busyUnknown.stdout, /Last recorded state: blocked \(unknown\)/u)

  const { out: skipReal, io: srIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk], env: process.env, io: srIo, runWorker: async () => ({ result: "skipped" }) }), 0)
  assert.match(skipReal.stdout, /no push target is configured/u)

  const { out: reconciledOut, io: recIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", shared.desk], env: process.env, io: recIo,
    runWorker: async () => { updateSyncStatus(shared.desk, process.env, { blocked: false }); return { result: "ok" } },
  }), 0)
  assert.match(reconciledOut.stdout, /earlier block cleared/u)

  updateSyncStatus(shared.desk, process.env, {
    blocked: true, reason: "publication_blocked",
    paths: ["desks/alice/track-a/t1/workbench.html"],
    blocking: [{ path: "desks/alice/track-a/t1/workbench.html", task: "track-a/t1", desk: "alice", reason: "disallowed" }],
    partial_delivery: true, last_delivered_paths_count: 0, error: "PR check workspace-policy failed", unpushed: null,
  })
  const { out: partialFallback, io: pfIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk], env: process.env, io: pfIo, runWorker: async () => ({ result: "blocked", reason: "publication_blocked", unpushed: null }) }), 1)
  assert.match(partialFallback.stderr, /partially delivered admissible changes/u)
  assert.match(partialFallback.stderr, /Blocking: desks\/alice\/track-a\/t1\/workbench\.html/u)

  // Compact desk_status with root-level `paths` (non-task file) and `deskPushNote` with publication_blocked + partial_delivery.
  const compactRoot = compactStatus({
    status: "ok", state: "ready", root: { path: "/d", source: "host-project", valid: true },
    runtime: { plugin: { version: "1.0.0" } }, search: { state: "ready", message: "Search is ready." },
    write_scope: { mode: "workspace", person: null }, admission: { summary: "ok", blockers: [] },
    sync: { blocked: true, reason: "conflict", paths: ["state.json"], unpushed: 1 },
  })
  assert.match(compactRoot.sync, /blocking: state\.json$/u)
  assert.deepEqual(compactRoot.sync_blocking, [{ path: "state.json", task: null }])

  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pub-note\n" }, "pub note")
  const pubNote = deskPushNote({ root: shared.desk, env: process.env, note: "pushing" })
  assert.match(pubNote.desk_note, /admissible changes were partially delivered/u)
})

// ---------------------------------------------------------------------------
// 8. Review-wave regressions (C1–C4, I1–I3, M1–M4): verified red-on-46a175e,
//    green-on-fix.
// ---------------------------------------------------------------------------

test("C1: rename into refused path and rename from pinned source preserve rename-pair atomicity without origin data loss", async () => {
  // Probe C1a: tracked `notes.md` renamed to refused `workbench.html` alongside unrelated allowed change.
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.elsewhere, {
    "desks/alice/tandem-design/headers-model/notes.md": "valuable tracked notes\n",
  }, "seed tracked notes.md")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  git(shared.desk, ["mv", "desks/alice/tandem-design/headers-model/notes.md", "desks/alice/tandem-design/headers-model/workbench.html"])
  git(shared.desk, ["commit", "-q", "-m", "alice: rename notes.md to workbench.html"])
  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- unrelated-allowed\n",
  }, "bob: unrelated update")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  // Unrelated allowed change landed, AND origin did NOT lose `notes.md`!
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- unrelated-allowed/u)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/notes.md"]), "valuable tracked notes\n", "origin must keep rename source notes.md intact")
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/workbench.html"]).status, 0)

  // Repair by renaming `workbench.html` -> `notes-v2.md` cleanly moves `notes.md` -> `notes-v2.md` on origin.
  git(shared.desk, ["mv", "desks/alice/tandem-design/headers-model/workbench.html", "desks/alice/tandem-design/headers-model/notes-v2.md"])
  git(shared.desk, ["commit", "-q", "-m", "alice: repair rename to markdown"])
  const repaired = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(repaired.result, "ok", JSON.stringify(repaired))
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/notes-v2.md"]), "valuable tracked notes\n")
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/notes.md"]).status, 0)

  // Probe C1b: renaming a pinned allowlisted file to an allowed path must not duplicate it on origin.
  const pinned = await mkCrewFixture({ prPolicy: false, pinned: true })
  git(pinned.desk, ["mv", "_meta/pinned-allowlist.txt", "_meta/moved-allowlist.txt"])
  git(pinned.desk, ["commit", "-q", "-m", "move pinned file"])
  await commitFiles(pinned.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob-ok\n",
  }, "bob: ok")
  const pWorker = await runPushWorker({ root: pinned.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(pWorker.result, "blocked")
  assert.equal(bare(pinned.origin, ["show", "main:_meta/pinned-allowlist.txt"]), "pinned-v1\n")
  assert.notEqual(spawnSync("git", [`--git-dir=${pinned.origin}`, "cat-file", "-e", "main:_meta/moved-allowlist.txt"]).status, 0, "destination of refused pinned rename must not be duplicated on origin")

  // Probe C1c: tracked source deleted and destination completely rewritten (0% similarity — below git -M threshold)
  // in the same commit as a refused destination MUST still preserve the tracked source on origin.
  const rewritten = await mkCrewFixture({ prPolicy: false })
  await commitFiles(rewritten.elsewhere, {
    "desks/alice/tandem-design/headers-model/spec.md": "original short spec text alpha beta gamma\n",
  }, "seed spec.md")
  git(rewritten.elsewhere, ["push", "-q", "origin", "main"])
  git(rewritten.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(rewritten.desk, {
    "desks/alice/tandem-design/headers-model/spec.md": null,
    "desks/alice/tandem-design/headers-model/workbench.html": "<html><body>completely different markup 0123456789 xyzzy quux</body></html>\n",
  }, "alice: replace spec.md with rewritten workbench.html")
  await commitFiles(rewritten.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- c1c-unrelated\n",
  }, "bob: unrelated")
  const rwWorker = await runPushWorker({ root: rewritten.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(rwWorker.result, "blocked")
  assert.match(bare(rewritten.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- c1c-unrelated/u)
  assert.equal(bare(rewritten.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), "original short spec text alpha beta gamma\n", "0%-similarity rewritten move must not delete tracked source on origin")
})

test("C2: pending isolated PR settled or relay-merged later promotes its quarantine checkpoint without replaying mixed v1", async () => {
  // Probe C2a: isolated PR times out pending checks, then settleSaves merges it on the retry round.
  const shared = await mkCrewFixture({ prPolicy: true })
  let checksPending = true
  let sleepCalls = 0
  const baseServer = prPublicationServer(shared)
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0,
        stdout: JSON.stringify([{
          check_runs: [{ id: 101, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }],
        }]),
        stderr: "",
      }
    }
    return baseServer.spawnGit(cmd, args, opts)
  }

  // Mixed commit 1 adds refused workbench.html + allowed config.json v1; commit 2 updates config.json to v2.
  const mixedSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":1}\n",
  }, "mixed v1")
  const v2Sha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":2}\n",
  }, "update config.json to v2")

  // Flip `checksPending = false` ONLY after Run 1 actually timed out and recorded `publication.pending_checks === true`.
  const run1 = await runPushWorker({
    root: shared.desk, env: process.env,
    clock: {
      sleep: () => {
        sleepCalls += 1
        if (readSyncStatus({ root: shared.desk, env: process.env })?.publication?.pending_checks === true) checksPending = false
        return Promise.resolve()
      },
    },
    retryDelaysMs: [], debounceMs: 0, spawnGit, publicationClock: baseServer.clock, fileProblem() {},
  })
  assert.ok(baseServer.clock.now() >= 300_000, "expected Run 1 to hit the pending-checks timeout before settlement")
  assert.equal(checksPending, false, "expected retry after pending_checks timeout")
  assert.equal(run1.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.json"]), "{\"version\":2}\n")
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.blocked, true)
  assert.equal(status.partial_delivery, true, "partial_delivery must survive async PR settlement")
  assert.deepEqual(status.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.equal(status.blocking[0].task, "tandem-design/headers-model")
  assert.ok(status.delivered.includes(v2Sha) && !status.delivered.includes(mixedSha))
  assert.notEqual(status.reason, "conflict", "must not replay mixed v1 into a false conflict on config.json")

  // Probe C2b: isolated PR is merged externally by a merge-when-green relay between runs.
  const relay = await mkCrewFixture({ prPolicy: true })
  const relayServer = prPublicationServer(relay)
  let relayPending = true
  const relaySpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0,
        stdout: JSON.stringify([{
          check_runs: [{ id: 202, name: "workspace-policy", status: relayPending ? "in_progress" : "completed", conclusion: relayPending ? null : "success" }],
        }]),
        stderr: "",
      }
    }
    return relayServer.spawnGit(cmd, args, opts)
  }
  const rMixed = await commitFiles(relay.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":1}\n",
  }, "relay mixed v1")
  const rV2 = await commitFiles(relay.desk, {
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":2}\n",
  }, "relay config v2")
  // Single deliver() call times out waiting on checks after opening the isolated PR.
  const pendingOut = deliver({ root: relay.desk, env: process.env, spawnGit: relaySpawn, publicationClock: relayServer.clock })
  assert.equal(pendingOut.state, "failed")
  assert.equal(pendingOut.publication?.pending_checks, true)
  // Simulate external GitHub merge-when-green relay merging that exact PR head onto origin/main.
  bare(relay.origin, ["update-ref", "refs/heads/main", pendingOut.publication.head])
  relayPending = false

  const afterRelay = await runPushWorker({
    root: relay.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: relaySpawn, publicationClock: relayServer.clock, fileProblem() {},
  })
  assert.equal(afterRelay.result, "blocked")
  assert.notEqual(afterRelay.reason, "conflict", "external relay merge must promote pending isolation receipt instead of conflicting")
  const relayStatus = readSyncStatus({ root: relay.desk, env: process.env })
  assert.equal(relayStatus.partial_delivery, true)
  assert.deepEqual(relayStatus.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.ok(relayStatus.delivered.includes(rV2) && !relayStatus.delivered.includes(rMixed))

  // Probe C2c: isolated PR conflicts with upstream; settleSaves rebases it onto newest main (carrying pending_isolations forward),
  // merges the rebased PR, and deliver() promotes the quarantine cleanly. Also verifies non-ancestor base_head is ignored safely.
  const rebased = await mkCrewFixture({ prPolicy: true })
  const rebasedServer = prPublicationServer(rebased)
  let rebasedPending = true
  let conflictPrHead = null
  const rebasedSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args.includes("state,mergeable,baseRefOid,headRefOid") && conflictPrHead !== null) {
      const res = rebasedServer.spawnGit(cmd, args, opts)
      const data = JSON.parse(res.stdout)
      if (data.headRefOid === conflictPrHead) return { ...res, stdout: JSON.stringify({ ...data, mergeable: "CONFLICTING" }) }
      return res
    }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0,
        stdout: JSON.stringify([{
          check_runs: [{ id: 303, name: "workspace-policy", status: rebasedPending ? "in_progress" : "completed", conclusion: rebasedPending ? null : "success" }],
        }]),
        stderr: "",
      }
    }
    return rebasedServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(rebased.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- local-v1\n",
  }, "rebased mixed")
  const pendingRebase = deliver({ root: rebased.desk, env: process.env, spawnGit: rebasedSpawn, publicationClock: rebasedServer.clock })
  assert.equal(pendingRebase.publication?.pending_checks, true)
  conflictPrHead = pendingRebase.publication.head
  // Advance upstream with an unrelated file so settleSaves rebases the conflicting PR cleanly.
  await commitFiles(rebased.elsewhere, { "desks/bob/track-b/good-task/extra.md": "extra\n" }, "elsewhere extra")
  git(rebased.elsewhere, ["push", "-q", "origin", "main"])
  rebasedPending = false
  const afterRebase = await runPushWorker({
    root: rebased.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: rebasedSpawn, publicationClock: rebasedServer.clock, fileProblem() {},
  })
  assert.equal(afterRebase.result, "blocked")
  assert.equal(readSyncStatus({ root: rebased.desk, env: process.env }).partial_delivery, true)
  assert.match(bare(rebased.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- local-v1/u)

  // Stale pending isolation whose `base_head` is no longer an ancestor of HEAD is skipped without promoting.
  updateSyncStatus(rebased.desk, process.env, {
    quarantine: null,
    pending_isolations: [{
      candidate: bare(rebased.origin, ["rev-parse", "main"]).trim(),
      base_head: "f".repeat(40),
      delivered: [], delivered_paths: [], paths: [], blocking: [],
      quarantine_paths: [{ path: "desks/alice/tandem-design/headers-model/workbench.html", onto_entry: null }],
      withheld_commits: [], skipped_commits: [],
    }],
  })
  assert.equal(deliver({ root: rebased.desk, env: process.env, spawnGit: rebasedSpawn, publicationClock: rebasedServer.clock }).state, "failed")

  // Post-push gh failure after promoting a pending isolation still preserves `promoted` and `quarantine`.
  const promoFail = await mkCrewFixture({ prPolicy: true })
  const pfServer = prPublicationServer(promoFail)
  let pfPending = true
  let pfFailGh = false
  const pfSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && pfFailGh) return { status: 1, stdout: "", stderr: "error" }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stdout: JSON.stringify([{ check_runs: [{ id: 404, name: "workspace-policy", status: pfPending ? "in_progress" : "completed", conclusion: pfPending ? null : "success" }] }]), stderr: "" }
    }
    return pfServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(promoFail.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pf\n",
  }, "pf mixed")
  const pf1 = deliver({ root: promoFail.desk, env: process.env, spawnGit: pfSpawn, publicationClock: pfServer.clock })
  bare(promoFail.origin, ["update-ref", "refs/heads/main", pf1.publication.head])
  promoFail.setGuardConfig({ allowAll: true })
  pfPending = false
  pfFailGh = true
  const pf2 = deliver({ root: promoFail.desk, env: process.env, spawnGit: pfSpawn, publicationClock: pfServer.clock })
  assert.equal(pf2.state, "failed")
  assert.ok(pf2.promoted && pf2.quarantine)
  clearPendingIsolation({ root: await mkTempRoot("desk-iso-empty-pending-"), env: process.env, candidate: "a".repeat(40) })
})

test("C3: transient offline/auth/deadline failure after partial delivery preserves partial_delivery, paths, blocking, and delivered count", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed commit")
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  const afterPartial = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(afterPartial.partial_delivery, true)
  assert.equal(afterPartial.last_delivered_paths_count, 1)

  // Transient offline failure on the next worker run must NOT wipe partial_delivery, paths, blocking, or last_delivered_paths_count.
  const offline = (cmd, args, opts) => (cmd === "git" && args.includes("fetch")
    ? { status: 128, stdout: "", stderr: "fatal: Could not resolve host: example.invalid\n" }
    : spawnSync(cmd, args, opts))
  const run2 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, retryDelaysMs: [], debounceMs: 0, spawnGit: offline, fileProblem() {} })
  assert.equal(run2.result, "blocked")
  assert.equal(run2.reason, "unreachable")
  const afterOffline = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(afterOffline.partial_delivery, true, "partial_delivery must not be wiped by transient offline failure")
  assert.deepEqual(afterOffline.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.equal(afterOffline.blocking[0].task, "tandem-design/headers-model")
  assert.equal(afterOffline.last_delivered_paths_count, 1, "last_delivered_paths_count must be preserved across retry")

  // Legacy partial status lacking numeric count fields still preserves partial_delivery safely with 0 fallback.
  updateSyncStatus(shared.desk, process.env, { last_delivered_count: undefined, last_delivered_paths_count: undefined })
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, retryDelaysMs: [], debounceMs: 0, spawnGit: offline, fileProblem() {} })).reason, "unreachable")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).partial_delivery, true)

  // Side B: explicit `quarantine: null` after verified clearance (deletion repair) alongside an unrelated merge conflict
  // MUST NOT resurrect the legitimately cleared quarantine checkpoint, partial_delivery, or old blocking path.
  const clearSide = await mkCrewFixture({ prPolicy: false })
  await commitFiles(clearSide.elsewhere, { "state.json": "{\"v\":0}\n" }, "seed json")
  git(clearSide.elsewhere, ["push", "-q", "origin", "main"])
  git(clearSide.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(clearSide.elsewhere, { "state.json": "{\"v\":2}\n" }, "elsewhere json")
  git(clearSide.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(clearSide.desk, { "state.json": "{\"v\":1}\n" }, "local json conflict")
  await commitFiles(clearSide.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed alongside conflict")
  assert.equal((await runPushWorker({ root: clearSide.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.equal(readSyncStatus({ root: clearSide.desk, env: process.env }).partial_delivery, true)

  // Now delete the offending workbench.html locally: quarantine clears explicitly (`quarantine: null`), only state.json conflict stays blocked.
  await commitFiles(clearSide.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "delete bad html")
  const clearedRun = await runPushWorker({ root: clearSide.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(clearedRun.result, "blocked")
  assert.equal(clearedRun.reason, "conflict")
  const clearedStatus = readSyncStatus({ root: clearSide.desk, env: process.env })
  assert.equal(clearedStatus.quarantine, null, "explicitly cleared quarantine must stay null")
  assert.equal(clearedStatus.partial_delivery, false, "partial_delivery must clear once quarantine is verified cleared")
  assert.deepEqual(clearedStatus.paths, ["state.json"])
  assert.deepEqual(clearedStatus.blocking, [])
})

test("C4: remote edit to quarantined path clears cleanly when local repair matches upstream exactly or merges cleanly", async () => {
  // Probe C4a: exact local repair matching upstream clears quarantine cleanly.
  const exact = await mkCrewFixture({ prPolicy: false })
  await commitFiles(exact.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed config")
  git(exact.elsewhere, ["push", "-q", "origin", "main"])
  git(exact.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(exact.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed")
  assert.equal((await runPushWorker({ root: exact.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(exact.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(exact.elsewhere, { "desks/alice/track-a/t1/config.txt": "v2-clean\n" }, "elsewhere v2")
  git(exact.elsewhere, ["push", "-q", "origin", "main"])

  // Locally repair config.txt to the exact upstream bytes (`v2-clean\n`).
  await commitFiles(exact.desk, { "desks/alice/track-a/t1/config.txt": "v2-clean\n" }, "local repair matches upstream")
  const exactRes = await runPushWorker({ root: exact.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(exactRes.result, "ok", `exact repair matching upstream must clear quarantine: ${JSON.stringify(exactRes)}`)
  assert.equal(readSyncStatus({ root: exact.desk, env: process.env }).blocked, false)
  assert.equal(readSyncStatus({ root: exact.desk, env: process.env }).quarantine, null)

  // Probe C4b: clean `.md` merge on a quarantined path clears quarantine once merged and landed.
  const md = await mkCrewFixture({ prPolicy: false })
  await commitFiles(md.elsewhere, { "desks/alice/track-a/t1/notes.md": "line 0\n" }, "seed notes")
  git(md.elsewhere, ["push", "-q", "origin", "main"])
  git(md.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(md.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed md")
  assert.equal((await runPushWorker({ root: md.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(md.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(md.elsewhere, { "desks/alice/track-a/t1/notes.md": "line 0\nfrom-remote\n" }, "elsewhere notes")
  git(md.elsewhere, ["push", "-q", "origin", "main"])

  // Locally replace forbidden marker with admissible line.
  await commitFiles(md.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nfrom-local-repaired\n" }, "repair notes.md")
  const mdRes = await runPushWorker({ root: md.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(mdRes.result, "ok", `clean .md merge must clear quarantine: ${JSON.stringify(mdRes)}`)
  const mergedMd = bare(md.origin, ["show", "main:desks/alice/track-a/t1/notes.md"])
  assert.match(mergedMd, /from-remote/u)
  assert.match(mergedMd, /from-local-repaired/u)
  assert.equal(readSyncStatus({ root: md.desk, env: process.env }).blocked, false)
  assert.equal(readSyncStatus({ root: md.desk, env: process.env }).quarantine, null)
})

function addEmptyCommits(root, count) {
  const base = git(root, ["rev-parse", "HEAD"]).trim()
  let stream = ""
  for (let i = 1; i <= count; i += 1) {
    stream += `commit refs/heads/main\ncommitter Test <test@example.com> ${1700000000 + i} +0000\ndata 4\nstep\n${i === 1 ? `from ${base}\n` : ""}\n`
  }
  const imported = spawnSync("git", ["-C", root, "fast-import", "--quiet"], { input: stream, encoding: "utf8" })
  assert.equal(imported.status, 0, imported.stderr)
  git(root, ["reset", "--hard", "-q", "HEAD"])
}

test("I1: >200 commit batch refused on batch 200 when commits 201..205 already repaired the refused file publishes cleanly", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  // Build 205 commits: commit #1 adds workbench.html + allowed file, commits #2..#204 are empty steps, commit #205 deletes workbench.html!
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>temp-in-batch-1</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- from-205-batch\n",
  }, "commit 1 adds html + task")
  addEmptyCommits(shared.desk, 203)
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": null,
  }, "commit 205 deletes html")

  const worker = await runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })
  assert.equal(worker.result, "ok", `repaired >200 batch must publish cleanly: ${JSON.stringify(worker)}`)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- from-205-batch/u)
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/workbench.html"]).status, 0)
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).blocked, false)

  // I1b: >200 batch where commit 1 adds ONLY workbench.html and commit 205 deletes it (net tree === ontoTree) reconciles cleanly.
  const cancel = await mkCrewFixture({ prPolicy: true })
  const cServer = prPublicationServer(cancel)
  await commitFiles(cancel.desk, { "desks/alice/tandem-design/headers-model/workbench.html": "<html>tmp</html>\n" }, "commit 1 bad")
  addEmptyCommits(cancel.desk, 203)
  await commitFiles(cancel.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "commit 205 delete")
  assert.equal((await runPushWorker({ root: cancel.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit: cServer.spawnGit, publicationClock: cServer.clock, fileProblem() {} })).result, "ok")

  // I1c: >200 batch where commit 204 deleted file 1 from batch 200, while commit 203 introduced a DIFFERENT refused file (bundle.zip) + allowed card:
  // also checks commit-tree failure on the repaired collapsed commit.
  const secondBad = await mkCrewFixture({ prPolicy: true })
  const sbServer = prPublicationServer(secondBad)
  await commitFiles(secondBad.desk, { "desks/alice/tandem-design/headers-model/workbench.html": "<html>tmp</html>\n" }, "commit 1 html")
  addEmptyCommits(secondBad.desk, 201)
  await commitFiles(secondBad.desk, {
    "desks/alice/track-a/t2/bundle.zip": "fake-zip\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- i1c-ok\n",
  }, "commit 203 zip + good")
  await commitFiles(secondBad.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "commit 204 rm html")
  addEmptyCommits(secondBad.desk, 1)
  // Fault on commit-tree -> replay_failed.
  assert.equal(deliver({
    root: secondBad.desk, env: process.env, publicationClock: sbServer.clock,
    spawnGit: (cmd, args, opts) => (cmd === "git" && args.includes("commit-tree") ? { status: 128, stdout: "", stderr: "fail" } : sbServer.spawnGit(cmd, args, opts)),
  }).reason, "replay_failed")
  // Normal run: repaired commit refused on bundle.zip -> isolates bundle.zip and lands i1c-ok!
  const sbWorker = await runPushWorker({ root: secondBad.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit: sbServer.spawnGit, publicationClock: sbServer.clock, fileProblem() {} })
  assert.equal(sbWorker.result, "blocked")
  assert.match(bare(secondBad.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- i1c-ok/u)
  assert.deepEqual(readSyncStatus({ root: secondBad.desk, env: process.env }).paths, ["desks/alice/track-a/t2/bundle.zip"])

  // I1d: post-push gh error on repaired >200 collapsed commit fails closed as publication_blocked.
  const ghErr205 = await mkCrewFixture({ prPolicy: true })
  const geServer = prPublicationServer(ghErr205)
  await commitFiles(ghErr205.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>tmp</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ge\n",
  }, "commit 1")
  addEmptyCommits(ghErr205.desk, 203)
  await commitFiles(ghErr205.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "commit 205 rm")
  const geOut = deliver({
    root: ghErr205.desk, env: process.env, publicationClock: geServer.clock,
    spawnGit: (cmd, args, opts) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "err" } : geServer.spawnGit(cmd, args, opts)),
  })
  assert.equal(geOut.state, "failed")
  assert.equal(geOut.reason, "publication_blocked")
})

test("I2: direct push with conflict/diverg/timed-out text in refused path still triggers strict local admission isolation", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/conflict-model/divergent-timed-out/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- i2-ok\n",
  }, "mixed commit with conflict/diverg/timed-out in path")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(worker.reason, "admission_blocked")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- i2-ok/u)
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.partial_delivery, true)
  assert.deepEqual(status.paths, ["desks/alice/conflict-model/divergent-timed-out/workbench.html"])
})

test("I3: direct-push sequential reveal never leaks a registered .deliver worktree", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  shared.setGuardConfig({ sequentialReveal: true })
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/t2/bundle.zip": "fake-zip\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- i3-ok\n",
  }, "fast-forward direct push with sequential reveal")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- i3-ok/u)
  const worktrees = git(shared.desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu) ?? []
  assert.equal(worktrees.length, 1, `expected no leaked .deliver worktree, got ${worktrees.length}`)
})

test("M1/M2/M3/M4: boot partial wording, annotation colons/backslashes, non-nested CLI fix + conflict-path retention, and lock-release handover race", async () => {
  // M2: colon inside Form A title property and backslashes inside Form B path.
  const changed = ["desks/alice/tandem-design/headers-model/workbench.html"]
  const colonTitle = "cit.context-guard.tree/1\n::error file=desks/alice/tandem-design/headers-model/workbench.html,title=Guard: refused::disallowed HTML"
  assert.equal(parseAdmissionRefusal(colonTitle, changed).refusals[0]?.path, changed[0])
  const backslashB = "cit.context-guard.tree/1\n::error::desks\\alice\\tandem-design\\headers-model\\workbench.html: disallowed HTML"
  assert.equal(parseAdmissionRefusal(backslashB, changed).refusals[0]?.path, changed[0])

  // M1: boot withDelivery preserves partial_delivery and says partially delivered (not failed).
  const m1 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(m1.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- m1-ok\n",
  }, "m1 mixed")
  assert.equal((await runPushWorker({ root: m1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  const bootSync = await syncWorkspace({ root: m1.desk, env: process.env, scheduleDelivery() {} })
  assert.equal(bootSync.unpushed.partial_delivery, true)
  const bootText = syncSummary({ sync: bootSync })
  assert.match(bootText, /partially delivered/u)
  assert.doesNotMatch(bootText, /last push failed because/u)

  // M3a: sync-push.js stderr does not nest duplicate `sync-push.js --root` fix commands.
  const { out: cliOut, io: cliOutIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", m1.desk], env: process.env, io: cliOutIo,
    runWorker: async () => ({ result: "blocked", reason: "admission_blocked", unpushed: 1 }),
  }), 1)
  const fixMatches = cliOut.stderr.match(/sync-push\.js['"]? --root /gu) ?? []
  assert.equal(fixMatches.length, 1, `expected one non-nested recovery command, got ${fixMatches.length}:\n${cliOut.stderr}`)

  // M3b: empty isolation (no allowed paths left) alongside a skipped merge conflict keeps BOTH paths.
  const m3 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(m3.elsewhere, { "state.json": "{\"v\":0}\n" }, "seed state")
  git(m3.elsewhere, ["push", "-q", "origin", "main"])
  git(m3.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(m3.elsewhere, { "state.json": "{\"v\":2}\n" }, "elsewhere state")
  git(m3.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(m3.desk, { "state.json": "{\"v\":1}\n" }, "local state conflict")
  await commitFiles(m3.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "only refused html")
  const m3Out = deliver({ root: m3.desk, env: process.env })
  assert.equal(m3Out.state, "failed")
  assert.ok(m3Out.paths.includes("desks/alice/track-a/t1/workbench.html"))
  assert.ok(m3Out.paths.includes("state.json"), `empty isolation must retain skipped conflict path state.json: ${JSON.stringify(m3Out.paths)}`)
  assert.equal(m3Out.skipped.length, 1)

  // M4: commit arriving right after partial delivery's headNow check (before lock release) is picked up in pushRounds instead of stranded.
  const m4 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(m4.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- first\n",
  }, "m4 mixed")
  let injectedAfterHeadCheck = false
  const lateCommitSpawn = (cmd, args, opts) => {
    const res = spawnSync(cmd, args, opts)
    // `recordBlocked` runs `undeliveredCommits` (`--cherry-pick`) AFTER `deliverUntilDone`'s `headNow` check and BEFORE `lock.release()`.
    if (!injectedAfterHeadCheck && cmd === "git" && args.includes("--cherry-pick") && readSyncStatus({ root: m4.desk, env: process.env })?.quarantine != null) {
      injectedAfterHeadCheck = true
      writeFileSync(path.join(m4.desk, "desks/bob/track-b/good-task/task.md"), "---\ntitle: Good\nstatus: doing\n---\n\n- arrived-before-unlock\n")
      git(m4.desk, ["add", "--", "desks/bob/track-b/good-task/task.md"])
      git(m4.desk, ["commit", "-q", "-m", "late commit before unlock", "--", "desks/bob/track-b/good-task/task.md"])
    }
    return res
  }
  const m4Worker = await runPushWorker({ root: m4.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit: lateCommitSpawn, fileProblem() {} })
  assert.equal(m4Worker.result, "blocked")
  assert.equal(injectedAfterHeadCheck, true)
  assert.match(bare(m4.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- arrived-before-unlock/u, "commit arriving before lock release must not be stranded")
})

// ---------------------------------------------------------------------------
// 10. Wave-2 review regressions (C1 cross-round, C2-1/C2-2 receipt lifecycle,
//     C4-A/C4-B silent data loss, I1 in-place batch repair, M3 Windows / I2).
// ---------------------------------------------------------------------------

test("Wave2 C1: cross-round 0%-similarity rewritten move and rewritten pinned move stay atomic across Run 2", async () => {
  // Probe 1a: 0%-similarity spec.md -> workbench.html move followed by Run 2 unrelated allowed commit.
  const shared = await mkCrewFixture({ prPolicy: false })
  const seedSpec = "original short spec text alpha beta gamma\n"
  await commitFiles(shared.elsewhere, { "desks/alice/tandem-design/headers-model/spec.md": seedSpec }, "seed spec")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/spec.md": null,
    "desks/alice/tandem-design/headers-model/workbench.html": "<html><body>completely different markup 0123456789 xyzzy quux</body></html>\n",
  }, "0%-similarity rewritten move into refused html")
  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- run1\n",
  }, "bob run1")

  const r1 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r1.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), seedSpec, "Run 1 must keep spec.md on origin")

  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- run1\n- run2\n",
  }, "bob run2")
  const r2 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r2.result, "blocked")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- run2/u)
  assert.equal(
    spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/spec.md"]).status,
    0,
    "Run 2 must NOT delete spec.md on origin while workbench.html stays withheld",
  )
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), seedSpec)
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.ok(st2.paths.includes("desks/alice/tandem-design/headers-model/workbench.html"))
  assert.ok(st2.paths.includes("desks/alice/tandem-design/headers-model/spec.md"), `Run 2 status.paths must still include spec.md: ${JSON.stringify(st2.paths)}`)

  // Probe 1b: 0%-similarity rewritten pinned move followed by Run 2 unrelated allowed commit must not duplicate destination on origin.
  const pinned = await mkCrewFixture({ prPolicy: false, pinned: true })
  await commitFiles(pinned.desk, {
    "_meta/pinned-allowlist.txt": null,
    "_meta/rewritten-allowlist.txt": "totally rewritten destination bytes 999888777 xyz\n",
  }, "0%-similarity rewritten pinned move")
  await commitFiles(pinned.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pin-run1\n",
  }, "bob pin run1")
  assert.equal((await runPushWorker({ root: pinned.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.notEqual(spawnSync("git", [`--git-dir=${pinned.origin}`, "cat-file", "-e", "main:_meta/rewritten-allowlist.txt"]).status, 0)

  await commitFiles(pinned.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pin-run1\n- pin-run2\n",
  }, "bob pin run2")
  assert.equal((await runPushWorker({ root: pinned.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.match(bare(pinned.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- pin-run2/u)
  assert.equal(bare(pinned.origin, ["show", "main:_meta/pinned-allowlist.txt"]), "pinned-v1\n")
  assert.notEqual(
    spawnSync("git", [`--git-dir=${pinned.origin}`, "cat-file", "-e", "main:_meta/rewritten-allowlist.txt"]).status,
    0,
    "Run 2 must NOT duplicate rewritten pinned destination on origin",
  )
})

test("Wave2 C2-1: second async isolated PR promotes while activeQuarantine is non-null without replaying intermediate commits", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = false
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{
          check_runs: [{
            id: 201, name: "workspace-policy",
            status: checksPending ? "in_progress" : "completed",
            conclusion: checksPending ? null : "success",
          }],
        }]),
      }
    }
    return server.spawnGit(cmd, args, opts)
  }

  // Run 1: mixed C1 publishes config.json=v1 synchronously -> activeQuarantine Q1 (base_head=C1).
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"v\":1}\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  const w1 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w1.result, "blocked")
  const st1 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st1.quarantine?.base_head, c1)

  // C2 + C3 advance config.json -> v2 -> v3.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":2}\n" }, "c2 v2")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":3}\n" }, "c3 v3")
  const c3 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Run 2 with pending checks: opens PR #2 (I2 squashing C2+C3) while quarantine stays Q1.
  checksPending = true
  const r2 = deliver({ root: shared.desk, env: process.env, delivered: st1.delivered, quarantine: st1.quarantine, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r2.state, "failed")
  assert.equal(r2.publication?.pending_checks, true)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 1)

  // Run 3 with green checks: settleSaves merges PR #2 onto origin/main, then deliver promotes I2 past Q1.
  checksPending = false
  const w3 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w3.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.json"]), "{\"v\":3}\n")
  const st3 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.notEqual(st3.reason, "conflict", `must not falsely conflict on config.json: ${JSON.stringify(st3)}`)
  assert.deepEqual(st3.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.ok(st3.delivered.includes(c2), "c2 must be marked delivered")
  assert.ok(st3.delivered.includes(c3), "c3 must be marked delivered")
  assert.ok(!st3.delivered.includes(c1), "c1 must remain withheld")
  assert.equal(st3.unpushed, 1)
  assert.equal(st3.quarantine?.base_head, c3)
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [])
})

test("Wave2 C2-2: pending isolation receipt survives deliver requalify/early-failure and is retired atomically on durable status or clean quarantine clear", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = true
  let movedMainOnPr2 = false
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{
          check_runs: [{
            id: 301, name: "workspace-policy",
            status: checksPending ? "in_progress" : "completed",
            conclusion: checksPending ? null : "success",
          }],
        }]),
      }
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "2" && !movedMainOnPr2) {
      movedMainOnPr2 = true
      git(shared.elsewhere, ["pull", "-q", "--ff-only"])
      writeFileSync(path.join(shared.elsewhere, "elsewhere-bump.md"), "bump\n")
      git(shared.elsewhere, ["add", "--", "elsewhere-bump.md"])
      git(shared.elsewhere, ["commit", "-q", "-m", "elsewhere bump"])
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    return server.spawnGit(cmd, args, opts)
  }

  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"v\":1}\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":2}\n" }, "c2 v2")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Run 1: PR #1 opens and times out pending_checks -> pending_isolations = [I1], quarantine = null.
  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  assert.equal(r1.publication?.pending_checks, true)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 1)

  // External relay merges PR #1 onto origin/main.
  bare(shared.origin, ["update-ref", "refs/heads/main", r1.publication.head])

  // C3 adds bob's update; Run 2 triggers requalify on PR #2 during Attempt 1 and retries on Attempt 2.
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob-new\n" }, "c3 bob")
  const c3 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  checksPending = false

  const r2 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(movedMainOnPr2, true, "test must trigger requalify on PR #2")
  assert.equal(r2.state, "partial", `requalify retry must preserve promoted receipt and stay partial: ${JSON.stringify(r2)}`)
  assert.equal(r2.skipped.length, 0)
  assert.deepEqual(r2.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.ok(r2.delivered.includes(c2), "c2 must be delivered")
  assert.ok(r2.delivered.includes(c3), "c3 must be delivered")
  assert.ok(!r2.delivered.includes(c1), "c1 must remain withheld")
  assert.notEqual(r2.quarantine, null)
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- bob-new/u)

  // Probe 8C: repairing workbench.html and clearing quarantine via runPushWorker prunes any stale pending_isolations.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "repair delete html")
  const clearRes = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(clearRes.result, "ok")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, null)
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [], "clean quarantine clear must prune stale pending_isolations")
})

test("Wave2 C4-A: multi-section task.md preserves C1 decision on non-repairing C2 and merges all four sections on repairing C2", async () => {
  const seedTask = [
    "---",
    "title: Headers",
    "status: doing",
    "---",
    "",
    "## Plan",
    "- step 1",
    "- step 2",
    "- step 3",
    "- step 4",
    "## Notes",
    "- note 1",
    "- note 2",
    "- note 3",
    "- note 4",
    "## Log",
    "- log 1",
    "",
  ].join("\n")

  // Subcase (i): non-repairing C2 touching only ## Notes must NOT erase C1's critical decision or clear quarantine.
  const sub1 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(sub1.elsewhere, { "desks/alice/track-a/t1/task.md": seedTask }, "seed 12-line task")
  git(sub1.elsewhere, ["push", "-q", "origin", "main"])
  git(sub1.desk, ["pull", "-q", "--ff-only"])

  const c1Task = seedTask.replace("- step 1\n- step 2\n", "- FORBIDDEN_CONTENT_MARKER\n- critical-decision-from-C1\n")
  await commitFiles(sub1.desk, {
    "desks/alice/track-a/t1/task.md": c1Task,
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob1\n",
  }, "c1 mixed task.md")
  assert.equal((await runPushWorker({ root: sub1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(sub1.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(sub1.elsewhere, {
    "desks/alice/track-a/t1/task.md": seedTask.replace("- log 1\n", "- log 1\n- teammate-log\n"),
  }, "upstream log append")
  git(sub1.elsewhere, ["push", "-q", "origin", "main"])

  const c2Task = c1Task.replace("- note 2\n", "- note 2\n- alice-middle-note\n")
  await commitFiles(sub1.desk, { "desks/alice/track-a/t1/task.md": c2Task }, "c2 middle note only")
  const r1 = await runPushWorker({ root: sub1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r1.result, "blocked", "non-repairing C2 on ## Notes must stay blocked and never silently drop C1")
  assert.notEqual(readSyncStatus({ root: sub1.desk, env: process.env }).quarantine, null)
  const localSub1 = readFileSync(path.join(sub1.desk, "desks/alice/track-a/t1/task.md"), "utf8")
  assert.match(localSub1, /critical-decision-from-C1/u, "local checkout must preserve C1 critical decision")
  assert.match(localSub1, /FORBIDDEN_CONTENT_MARKER/u, "local checkout must preserve exact C1 bytes")
  assert.match(localSub1, /alice-middle-note/u, "local checkout must preserve C2 note")

  // Subcase (ii): repairing C3 replacing FORBIDDEN_CONTENT_MARKER with - repaired-step merges all four lines safely.
  const c3Task = c2Task.replace("- FORBIDDEN_CONTENT_MARKER\n", "- repaired-step\n")
  await commitFiles(sub1.desk, { "desks/alice/track-a/t1/task.md": c3Task }, "c3 repair plan")
  const r2 = await runPushWorker({ root: sub1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r2.result, "ok", `repairing C3 must merge cleanly and clear quarantine: ${JSON.stringify(r2)}`)
  assert.equal(readSyncStatus({ root: sub1.desk, env: process.env }).quarantine, null)
  for (const text of [
    bare(sub1.origin, ["show", "main:desks/alice/track-a/t1/task.md"]),
    readFileSync(path.join(sub1.desk, "desks/alice/track-a/t1/task.md"), "utf8"),
  ]) {
    assert.match(text, /critical-decision-from-C1/u)
    assert.match(text, /repaired-step/u)
    assert.match(text, /alice-middle-note/u)
    assert.match(text, /teammate-log/u)
  }
})

test("Wave2 C4-B: non-mergeable 12-line config.txt stays blocked on non-overlapping C2 without losing C1 locally or remotely", async () => {
  const seedCfg = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join("\n") + "\n"
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": seedCfg }, "seed 12-line config")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  const c1Cfg = seedCfg.replace("L1\nL2\n", "FORBIDDEN_CONTENT_MARKER\nlocal-C1-L2\n")
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/config.txt": c1Cfg,
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- allowed\n",
  }, "c1 mixed config.txt")
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": seedCfg.replace("L12\n", "remote-L12\n") }, "upstream L12")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])

  const c2Cfg = c1Cfg.replace("L6\n", "local-C2-L6\n")
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": c2Cfg }, "c2 L6 edit")
  const res = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(res.result, "blocked", "non-mergeable config.txt must remain blocked on upstream conflict")
  assert.notEqual(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, null)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), /remote-L12/u)
  assert.doesNotMatch(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), /local-C2-L6/u)
  const localCfg = readFileSync(path.join(shared.desk, "desks/alice/track-a/t1/config.txt"), "utf8")
  assert.match(localCfg, /FORBIDDEN_CONTENT_MARKER/u)
  assert.match(localCfg, /local-C1-L2/u)
  assert.match(localCfg, /local-C2-L6/u)
})

test("Wave2 I1: >200 commit batch with in-place repair of refused config.txt qualifies final tree and publishes cleanly", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed v0")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "commit 1 forbidden")
  addEmptyCommits(shared.desk, 203)
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "commit 205 in-place repair")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: server.spawnGit, fileProblem() {} })
  assert.equal(worker.result, "ok", `in-place repaired >200 batch must publish cleanly: ${JSON.stringify(worker)}`)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).blocked, false)

  // Subcase: >200 batch repairs config.txt in place while leaving workbench.html refused -> config.txt publishes while workbench.html stays quarantined.
  const partial205 = await mkCrewFixture({ prPolicy: true })
  const p205Server = prPublicationServer(partial205)
  await commitFiles(partial205.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
  }, "commit 1 two refused files")
  addEmptyCommits(partial205.desk, 203)
  await commitFiles(partial205.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "commit 205 repair config only")
  const p205Res = await runPushWorker({ root: partial205.desk, env: process.env, clock: instantClock, publicationClock: p205Server.clock, debounceMs: 0, spawnGit: p205Server.spawnGit, fileProblem() {} })
  assert.equal(p205Res.result, "blocked")
  assert.equal(bare(partial205.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.deepEqual(readSyncStatus({ root: partial205.desk, env: process.env }).paths, ["desks/alice/track-a/t1/workbench.html"])
})

test("Wave2 M3/I2: sync-push.js CLI strips Windows and POSIX recovery prefixes cleanly without mangled paths, and timed-out second push is not treated as structured refusal", async () => {
  // M3 Windows drive colon (`C:\...`) and POSIX colon (`/tmp/a:b/desk`) in stored status.error.
  const winRoot = "C:\\Users\\alice\\desk"
  const winFixture = await mkCrewFixture({ prPolicy: false })
  updateSyncStatus(winFixture.desk, process.env, {
    blocked: true,
    reason: "admission_blocked",
    partial_delivery: true,
    last_delivered_paths_count: 1,
    paths: ["desks/alice/tandem-design/headers-model/workbench.html"],
    blocking: [{ path: "desks/alice/tandem-design/headers-model/workbench.html", task: "tandem-design/headers-model", desk: "alice", reason: "HTML not allowed" }],
    error: `Resolve the blocking path(s) in tandem-design/headers-model (desk alice), then run ${publicationRecovery(winRoot, "win32")}: Desk published 1 admissible path(s), while withheld refused path(s) remain only on this local checkout: desks/alice/tandem-design/headers-model/workbench.html (task tandem-design/headers-model, desk alice): HTML not allowed`,
  })
  const { out: winOut, io: winIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", winFixture.desk], env: process.env, io: winIo,
    runWorker: async () => ({ result: "blocked", reason: "admission_blocked", unpushed: 1 }),
  }), 1)
  assert.doesNotMatch(winOut.stderr, /\\Users\\alice\\desk/u, `Windows recovery path must not leak mangled into stderr:\n${winOut.stderr}`)
  assert.equal((winOut.stderr.match(/sync-push\.js/gu) ?? []).length, 2, `expected only CLI name + single Fix command:\n${winOut.stderr}`)

  // POSIX path containing a colon.
  const colonRoot = "/tmp/team:desk/work"
  updateSyncStatus(winFixture.desk, process.env, {
    error: `Resolve the blocking path(s) in tandem-design/headers-model (desk alice), then run ${publicationRecovery(colonRoot, "linux")}: Desk published 1 admissible path(s), while withheld refused path(s) remain only on this local checkout: desks/alice/tandem-design/headers-model/workbench.html`,
  })
  const { out: posixOut, io: posixIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", winFixture.desk], env: process.env, io: posixIo,
    runWorker: async () => ({ result: "blocked", reason: "admission_blocked", unpushed: 1 }),
  }), 1)
  assert.doesNotMatch(posixOut.stderr, /team:desk/u, `POSIX colon recovery path must not leak mangled into stderr:\n${posixOut.stderr}`)

  // I2 tiny hardening: timed-out second push (`status === null`) inside pushFromCandidate must classify as deadline, not admission_blocked.
  const timedOut = await mkCrewFixture({ prPolicy: false })
  await commitFiles(timedOut.elsewhere, { "elsewhere-only.md": "remote\n" }, "elsewhere")
  git(timedOut.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(timedOut.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "local html")
  let pushCall = 0
  const timeoutSecondPush = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) {
      pushCall += 1
      if (pushCall === 1) return { status: 1, stdout: "", stderr: "pre-push hook refused without structured marker" }
      return { status: null, stdout: "", stderr: "cit.context-guard.tree/1\n::error::desks/alice/track-a/t1/workbench.html: timed out while checking" }
    }
    return spawnSync(cmd, args, opts)
  }
  const toRes = deliver({ root: timedOut.desk, env: process.env, spawnGit: timeoutSecondPush })
  assert.equal(toRes.state, "failed")
  assert.equal(toRes.reason, "deadline", `timed-out second push must report deadline, not admission_blocked: ${JSON.stringify(toRes)}`)
})

test("Wave2 edges: C4 revert/delete/mode/binary/corrupt/faults and C2 promoted early-failure/stale-receipt/rebase-rollback", async () => {
  // C4 local revert (L === O) clears cleanly while preserving upstream's edit.
  const rev = await mkCrewFixture({ prPolicy: false })
  await commitFiles(rev.elsewhere, { "desks/alice/track-a/t1/config.txt": "base\n" }, "seed")
  git(rev.elsewhere, ["push", "-q", "origin", "main"])
  git(rev.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(rev.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- rev-ok\n",
  }, "c1")
  assert.equal((await runPushWorker({ root: rev.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  git(rev.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(rev.elsewhere, { "desks/alice/track-a/t1/config.txt": "upstream-v2\n" }, "upstream v2")
  git(rev.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(rev.desk, { "desks/alice/track-a/t1/config.txt": "base\n" }, "revert to base")
  assert.equal((await runPushWorker({ root: rev.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "ok")
  assert.equal(bare(rev.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "upstream-v2\n")

  // C4 delete/modify on .md, binary NUL in .md, mode mismatch on .md, corrupt frontmatter on add/add .md, and git faults all stay conflict/fail-closed.
  const delMd = await mkCrewFixture({ prPolicy: false })
  await commitFiles(delMd.elsewhere, { "desks/alice/track-a/t1/notes.md": "v0\n" }, "seed md")
  git(delMd.elsewhere, ["push", "-q", "origin", "main"])
  git(delMd.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(delMd.desk, {
    "desks/alice/track-a/t1/notes.md": "v0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- del-ok\n",
  }, "c1 md")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  git(delMd.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(delMd.elsewhere, { "desks/alice/track-a/t1/notes.md": "v0\nremote-keep\n" }, "remote edit")
  git(delMd.elsewhere, ["push", "-q", "origin", "main"])
  const qDel = readSyncStatus({ root: delMd.desk, env: process.env }).quarantine
  // Git faults during post-replay reconciliation: ls-tree, cat-file, hash-object, write-tree.
  for (const [label, matchArgs, targetHit, expectReason] of [
    ["ls-tree-replayed", (a) => a.includes("ls-tree") && a.includes("desks/alice/track-a/t1/notes.md"), 3, "replay_failed"],
    ["cat-file", (a) => a.includes("cat-file") && a.includes("blob"), 1, "conflict"],
    ["hash-object", (a) => a.includes("hash-object"), 1, "conflict"],
    ["write-tree-reconcile", (a) => a.includes("write-tree"), 2, "replay_failed"],
  ]) {
    let seen = 0
    const res = deliver({
      root: delMd.desk, env: process.env, quarantine: qDel,
      spawnGit: (cmd, args, opts) => {
        if (cmd === "git" && matchArgs(args)) {
          seen += 1
          if (seen === targetHit) return { status: 1, stdout: "", stderr: "injected fault" }
        }
        return spawnSync(cmd, args, opts)
      },
    })
    assert.ok(seen >= targetHit, `${label} must actually trigger the injected fault (seen=${seen})`)
    assert.equal(res.state, "failed", `${label} must fail safely`)
    assert.equal(res.reason, expectReason, `${label} reason mismatch: ${JSON.stringify(res)}`)
  }
  // Delete locally -> modify/delete must remain conflict.
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": null }, "delete md")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.match(bare(delMd.origin, ["show", "main:desks/alice/track-a/t1/notes.md"]), /remote-keep/u)
  // Binary NUL byte in .md -> must remain conflict.
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": "v0\n\0binary\n" }, "nul md")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Corrupt frontmatter on .md -> mergeDeskText returns null -> must remain conflict.
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": "---\nunterminated\n" }, "corrupt fm")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Mode mismatch (100755 vs 100644) on .md -> must remain conflict (also covers ontoBase mode mismatch when restored).
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": "v0\nclean-exec\n" }, "clean md")
  git(delMd.desk, ["update-index", "--chmod=+x", "desks/alice/track-a/t1/notes.md"])
  git(delMd.desk, ["commit", "-q", "-m", "chmod +x md"])
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Executable mode on both remote and local while ontoBase was 100644 -> ontoBase mode mismatch stays conflict.
  git(delMd.elsewhere, ["update-index", "--chmod=+x", "desks/alice/track-a/t1/notes.md"])
  git(delMd.elsewhere, ["commit", "-q", "-m", "remote chmod +x"])
  git(delMd.elsewhere, ["push", "-q", "origin", "main"])
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  // Add/add .md (`ontoBase === null`) with non-conflicting content merges cleanly once repaired.
  const addMd = await mkCrewFixture({ prPolicy: false })
  await commitFiles(addMd.desk, {
    "desks/alice/track-a/t1/fresh.md": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- add-ok\n",
  }, "c1 add fresh")
  assert.equal((await runPushWorker({ root: addMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  git(addMd.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(addMd.elsewhere, { "desks/alice/track-a/t1/fresh.md": "remote-added\n" }, "remote add fresh")
  git(addMd.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(addMd.desk, { "desks/alice/track-a/t1/fresh.md": "local-repaired\n" }, "local repair fresh")
  assert.equal((await runPushWorker({ root: addMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "ok")
  const mergedAdd = bare(addMd.origin, ["show", "main:desks/alice/track-a/t1/fresh.md"])
  assert.match(mergedAdd, /remote-added/u)
  assert.match(mergedAdd, /local-repaired/u)

  // C1 + C2 + C4 combined: async promotion of coupled 0%-similarity move preserves couplings, stale pending receipts are ignored,
  // promoted early failure preserves paths/blocking & retires atomically, and rebaseSave rolls back tentative receipt when PR creation fails.
  const comb = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(comb)
  await commitFiles(comb.elsewhere, { "desks/alice/tandem-design/headers-model/spec.md": "original spec bytes alpha beta\n" }, "seed spec")
  git(comb.elsewhere, ["push", "-q", "origin", "main"])
  git(comb.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(comb.desk, {
    "desks/alice/tandem-design/headers-model/spec.md": null,
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>completely different 123456789</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n",
  }, "c1 coupled move + bob")
  let checksPending = true
  let failPush = false
  let failView = false
  const combSpawn = (cmd, args, opts) => {
    if (cmd === "git" && failPush && args.includes("push")) return { status: 1, stdout: "", stderr: "push deterministically refused before PR" }
    if (cmd === "gh" && failView && args[0] === "pr" && args[1] === "list") return { status: 1, stdout: "", stderr: "api unavailable" }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{ check_runs: [{ id: 401, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]),
      }
    }
    return server.spawnGit(cmd, args, opts)
  }
  const r1 = deliver({ root: comb.desk, env: process.env, publicationClock: server.clock, spawnGit: combSpawn })
  assert.equal(r1.state, "failed")
  assert.equal(r1.publication?.pending_checks, true)
  const [p1] = readPendingIsolations({ root: comb.desk, env: process.env })
  assert.ok(p1.couplings.length > 0, "pending receipt must persist couplings")

  // rebaseSave rollback on confirmed nonpublication (`pushRefused: true`) on a conflicting pending PR: tentative rebased receipt is removed, p1 remains.
  await commitFiles(comb.elsewhere, { "desks/bob/track-b/good-task/elsewhere-note.md": "bump\n" }, "bump main")
  git(comb.elsewhere, ["push", "-q", "origin", "main"])
  failPush = true
  const conflictingSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
      const orig = server.spawnGit(cmd, args, opts)
      const data = JSON.parse(orig.stdout)
      return { status: 0, stdout: JSON.stringify({ ...data, mergeable: "CONFLICTING" }), stderr: "" }
    }
    return combSpawn(cmd, args, opts)
  }
  settleSaves({ root: comb.desk, env: process.env, spawnGit: conflictingSpawn, clock: server.clock })
  assert.deepEqual(readPendingIsolations({ root: comb.desk, env: process.env }).map((e) => e.candidate), [p1.candidate])
  failPush = false

  // Merge PR #1 via relay, add a second receipt with a non-ancestor base_head (ignored by promotePendingIsolation), then fail PR list on Run 2 (early failure after promotion).
  bare(comb.origin, ["update-ref", "refs/heads/main", p1.candidate])
  const olderCommit = bare(comb.origin, ["rev-parse", "main~1"]).trim()
  recordPendingIsolation({ root: comb.desk, env: process.env, entry: { ...p1, candidate: olderCommit, base_head: "0".repeat(40) } })
  // Commit Bob run2 so Run 2 promotes p1 and then hits a transient gh failure (early failure after promotion!).
  await commitFiles(comb.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n- comb2\n" }, "bob comb2")
  checksPending = false
  failView = true
  const wEarly = await runPushWorker({ root: comb.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: combSpawn, fileProblem() {} })
  assert.equal(wEarly.result, "blocked")
  const stEarly = readSyncStatus({ root: comb.desk, env: process.env })
  assert.equal(stEarly.partial_delivery, true, "promoted early failure must persist partial_delivery")
  assert.ok(stEarly.paths.includes("desks/alice/tandem-design/headers-model/workbench.html"), "promoted early failure must retain paths")
  assert.ok(stEarly.paths.includes("desks/alice/tandem-design/headers-model/spec.md"), "promoted early failure must retain coupled spec.md")
  assert.ok(stEarly.quarantine?.couplings?.length > 0, "async promotion must preserve couplings")
  assert.ok(!readPendingIsolations({ root: comb.desk, env: process.env }).some((e) => e.candidate === p1.candidate), "promoted receipt must be retired atomically once durable status writes")
  assert.ok(readPendingIsolations({ root: comb.desk, env: process.env }).some((e) => e.candidate === olderCommit), "unknown non-ancestor receipt must not be blanket-wiped")

  // Re-record stale p1 (already ancestor of activeQuarantine.remote_tip) AND an older-base_head receipt; both must be ignored when activeQuarantine !== null.
  failView = false
  recordPendingIsolation({ root: comb.desk, env: process.env, entry: p1 })
  recordPendingIsolation({ root: comb.desk, env: process.env, entry: { ...p1, candidate: olderCommit, base_head: olderCommit } })
  // Also upstream-edit spec.md while coupled quarantine is active, then run Bob comb2 -> partial delivery with remote conflict preserves couplings!
  git(comb.elsewhere, ["fetch", "-q", "origin"])
  git(comb.elsewhere, ["reset", "--hard", "-q", "origin/main"])
  await commitFiles(comb.elsewhere, { "desks/alice/tandem-design/headers-model/spec.md": "upstream edited spec\n" }, "upstream edit spec")
  git(comb.elsewhere, ["push", "-q", "origin", "main"])
  const wComb2 = await runPushWorker({ root: comb.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: combSpawn, fileProblem() {} })
  assert.equal(wComb2.result, "blocked")
  assert.match(bare(comb.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- comb2/u)
  assert.equal(bare(comb.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), "upstream edited spec\n")
  // Repeated remote-conflict partial round must deduplicate couplings by `from\0to` (no linear growth across rounds).
  const couplingsBeforeRepeat = readSyncStatus({ root: comb.desk, env: process.env }).quarantine?.couplings ?? []
  await commitFiles(comb.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n- comb2\n- comb2b\n" }, "bob comb2b")
  assert.equal((await runPushWorker({ root: comb.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: combSpawn, fileProblem() {} })).result, "blocked")
  const couplingsAfterRepeat = readSyncStatus({ root: comb.desk, env: process.env }).quarantine?.couplings ?? []
  assert.equal(couplingsAfterRepeat.length, couplingsBeforeRepeat.length, `repeated remote-conflict partial rounds must not grow couplings: ${JSON.stringify(couplingsAfterRepeat)}`)

  // Repair workbench.html + add bob comb3 while spec.md still has a remote conflict -> initial.ok partial delivery preserves couplings and retires promoted candidate.
  await commitFiles(comb.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": null,
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n- comb2\n- comb3\n",
  }, "repair html + bob comb3 while spec.md conflicts")
  const stBeforeComb3 = readSyncStatus({ root: comb.desk, env: process.env })
  recordPendingIsolation({
    root: comb.desk, env: process.env,
    entry: {
      candidate: stBeforeComb3.quarantine.remote_tip,
      onto: olderCommit,
      base_head: stBeforeComb3.quarantine.base_head,
      delivered: [],
      delivered_paths: ["desks/bob/track-b/good-task/task.md"],
      paths: stBeforeComb3.paths,
      blocking: stBeforeComb3.blocking,
      quarantine_paths: stBeforeComb3.quarantine.paths,
      withheld_commits: stBeforeComb3.quarantine.withheld_commits,
      skipped_commits: [],
      couplings: stBeforeComb3.quarantine.couplings,
    },
  })
  // Pass quarantine=null so deliver promotes the receipt and then lands comb3 via initial.ok with remoteQuarantineConflicts on spec.md.
  const rComb3 = deliver({ root: comb.desk, env: process.env, delivered: stBeforeComb3.delivered, quarantine: null, publicationClock: server.clock, spawnGit: combSpawn })
  assert.equal(rComb3.state, "partial")
  assert.equal(rComb3.reason, "conflict")
  assert.deepEqual(rComb3.paths, ["desks/alice/tandem-design/headers-model/spec.md"])
  assert.ok(rComb3.retire_pending.includes(stBeforeComb3.quarantine.remote_tip))
})

// ---------------------------------------------------------------------------
// 11. Wave-4 structural-invariant regressions (A transitive coupling graph,
//     B ancestry-maximal / incomparable fail-closed / selective retirement,
//     C unified synthetic publisher / uncertain readback / strict cap,
//     D atomic partial attribution across internal continue rounds).
// ---------------------------------------------------------------------------

test("Wave4 A: multi-hop transitive move (spec -> oldHTML -> movedHTML) preserves spec on same-push and cross-round, retains couplings on conflict-partial, and guards empty inspectCommits", async () => {
  // Subcase A1: same-push 2-hop move `spec.md -> old/workbench.html -> moved-track/workbench.html` (`old/workbench.html` absent from final diff).
  const samePush = await mkCrewFixture({ prPolicy: false })
  const seedSpec = "original spec bytes alpha beta gamma delta\n"
  await commitFiles(samePush.elsewhere, { "desks/alice/track-a/t1/spec.md": seedSpec }, "seed spec")
  git(samePush.elsewhere, ["push", "-q", "origin", "main"])
  git(samePush.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(samePush.desk, {
    "desks/alice/track-a/t1/spec.md": null,
    "desks/alice/track-a/t1/workbench.html": "<html><body>completely different markup 0123456789 xyzzy</body></html>\n",
  }, "c1 rewritten move spec -> old html")
  mkdirSync(path.join(samePush.desk, "desks/alice/moved-track/t1"), { recursive: true })
  git(samePush.desk, ["mv", "desks/alice/track-a/t1/workbench.html", "desks/alice/moved-track/t1/workbench.html"])
  git(samePush.desk, ["commit", "-q", "-m", "c2 move html to moved-track"])
  await commitFiles(samePush.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- same-push-bob\n",
  }, "c3 bob allowed")

  const rSame = await runPushWorker({ root: samePush.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(rSame.result, "blocked")
  assert.match(bare(samePush.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- same-push-bob/u)
  assert.equal(
    spawnSync("git", [`--git-dir=${samePush.origin}`, "cat-file", "-e", "main:desks/alice/track-a/t1/spec.md"]).status,
    0,
    "same-push 2-hop move must NOT delete spec.md on origin",
  )
  assert.equal(bare(samePush.origin, ["show", "main:desks/alice/track-a/t1/spec.md"]), seedSpec)
  const stSame = readSyncStatus({ root: samePush.desk, env: process.env })
  assert.ok(stSame.paths.includes("desks/alice/moved-track/t1/workbench.html"))
  assert.ok(stSame.paths.includes("desks/alice/track-a/t1/spec.md"))
  assert.ok(
    stSame.quarantine?.couplings?.some((c) => c.from === "desks/alice/moved-track/t1/workbench.html" && c.to === "desks/alice/track-a/t1/spec.md"),
    `persisted coupling must connect refused seed -> spec.md directly: ${JSON.stringify(stSame.quarantine?.couplings)}`,
  )

  // Subcase A2: cross-round 2-hop move (Run 1 quarantines old/workbench.html + spec.md; Run 2 moves old/workbench.html -> moved-track/workbench.html + Bob).
  const crossRound = await mkCrewFixture({ prPolicy: false })
  await commitFiles(crossRound.elsewhere, { "desks/alice/track-a/t1/spec.md": seedSpec }, "seed spec")
  git(crossRound.elsewhere, ["push", "-q", "origin", "main"])
  git(crossRound.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(crossRound.desk, {
    "desks/alice/track-a/t1/spec.md": null,
    "desks/alice/track-a/t1/workbench.html": "<html><body>completely different markup 0123456789 xyzzy</body></html>\n",
  }, "c1 rewritten move")
  await commitFiles(crossRound.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cr1\n" }, "bob1")
  assert.equal((await runPushWorker({ root: crossRound.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.equal(bare(crossRound.origin, ["show", "main:desks/alice/track-a/t1/spec.md"]), seedSpec)

  mkdirSync(path.join(crossRound.desk, "desks/alice/moved-track/t1"), { recursive: true })
  git(crossRound.desk, ["mv", "desks/alice/track-a/t1/workbench.html", "desks/alice/moved-track/t1/workbench.html"])
  git(crossRound.desk, ["commit", "-q", "-m", "c2 move html across tracks"])
  await commitFiles(crossRound.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cr1\n- cr2\n" }, "bob2")
  assert.equal((await runPushWorker({ root: crossRound.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.match(bare(crossRound.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- cr2/u)
  assert.equal(
    spawnSync("git", [`--git-dir=${crossRound.origin}`, "cat-file", "-e", "main:desks/alice/track-a/t1/spec.md"]).status,
    0,
    "cross-round 2-hop move must NOT delete spec.md on origin",
  )

  // Subcase A3: conflict-partial return on initial.ok preserves couplings, and empty inspectCommits never runs git log --stdin on HEAD.
  git(crossRound.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(crossRound.elsewhere, { "desks/alice/track-a/t1/spec.md": "upstream edited spec\n" }, "upstream spec edit")
  git(crossRound.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(crossRound.desk, {
    "desks/alice/moved-track/t1/workbench.html": null,
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cr1\n- cr2\n- cr3\n",
  }, "delete html + bob3 while spec conflicts")
  const stBeforeConflictPartial = readSyncStatus({ root: crossRound.desk, env: process.env })
  const conflictPartialOut = deliver({ root: crossRound.desk, env: process.env, delivered: stBeforeConflictPartial.delivered, quarantine: stBeforeConflictPartial.quarantine })
  assert.equal(conflictPartialOut.state, "partial")
  assert.equal(conflictPartialOut.reason, "conflict")
  assert.ok(conflictPartialOut.quarantine.couplings?.length > 0, `initial.ok conflict-partial must retain couplings: ${JSON.stringify(conflictPartialOut.quarantine)}`)

  // Empty inspectCommits guard: checkpoint with withheld_commits=[] and no newCommits must not run `git log --stdin` on HEAD.
  const emptyLog = await mkCrewFixture({ prPolicy: false })
  await commitFiles(emptyLog.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- e1\n",
  }, "e1")
  assert.equal((await runPushWorker({ root: emptyLog.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  const qEmpty = { ...readSyncStatus({ root: emptyLog.desk, env: process.env }).quarantine, withheld_commits: [] }
  let emptyStdinLogCalls = 0
  const emptyRes = deliver({
    root: emptyLog.desk, env: process.env, quarantine: qEmpty,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("log") && args.includes("--stdin")) emptyStdinLogCalls += 1
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(emptyRes.state, "failed")
  assert.equal(emptyStdinLogCalls, 0, "empty inspectCommits must not invoke git log --stdin")
})

test("Wave4 B1: ancestry-maximal promotion prefers I2(base=C4) over appended older I1_rebased(base=C2) and retires both without replaying C3/C4", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = true
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{
          check_runs: [{
            id: 501, name: "workspace-policy",
            status: checksPending ? "in_progress" : "completed",
            conclusion: checksPending ? null : "success",
          }],
        }]),
      }
    }
    return server.spawnGit(cmd, args, opts)
  }

  // C1 mixed html + config v1; C2 config v2.
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"v\":1}\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":2}\n" }, "c2 v2")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Open pending PR #1 (I1, base=C2, v2).
  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  const [p1] = readPendingIsolations({ root: shared.desk, env: process.env })

  // C3 config v3; C4 config v4.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":3}\n" }, "c3 v3")
  const c3 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":4}\n" }, "c4 v4")
  const c4 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Open pending PR #2 (I2, base=C4, v4) — appended after I1.
  const r2 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r2.state, "failed")
  const pending2 = readPendingIsolations({ root: shared.desk, env: process.env })
  const p2 = pending2.find((e) => e.base_head === c4)
  assert.ok(p2 !== undefined)

  // Merge I1 (v2) onto origin/main first, then merge I2 (v4) via merge commit so BOTH I1 and I2 are ancestors of origin/main,
  // AND re-append older I1_rebased (base=C2) AFTER I2 in pending_isolations (simulating rebaseSave appending older PR at tail)!
  bare(shared.origin, ["update-ref", "refs/heads/main", p1.candidate])
  git(shared.elsewhere, ["fetch", "-q", "origin"])
  git(shared.elsewhere, ["reset", "--hard", "-q", "origin/main"])
  git(shared.elsewhere, ["fetch", "-q", "origin", `refs/heads/desk/publish/${p2.candidate}`])
  // Merge p2 with -X theirs so origin/main has v4 and BOTH p1.candidate and p2.candidate are ancestors of origin/main!
  git(shared.elsewhere, ["merge", "-q", "--no-ff", "-X", "theirs", "-m", "merge I2 over I1", "FETCH_HEAD"])
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  // Now place p1 AFTER p2 in pending_isolations!
  clearPendingIsolation({ root: shared.desk, env: process.env, candidate: p1.candidate })
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: p1 })
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }).map((e) => e.base_head), [c4, c2])

  checksPending = false
  const w = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.json"]), "{\"v\":4}\n")
  const st = readSyncStatus({ root: shared.desk, env: process.env })
  assert.notEqual(st.reason, "conflict", `must promote maximal I2(C4) instead of tail I1(C2): ${JSON.stringify(st)}`)
  assert.equal(st.quarantine?.base_head, c4, "must promote C4, not C2")
  assert.ok(st.delivered.includes(c2) && st.delivered.includes(c3) && st.delivered.includes(c4))
  assert.ok(!st.delivered.includes(c1))
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [], "both chosen I2 and subsumed I1 must retire atomically")
})

test("Wave4 B2: incomparable merged maximal receipts fail closed retaining all receipts; semantic duplicates collapse safely; newer unmerged receipt survives older clear", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- b2-1\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  let checksPending = true
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 502, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]) }
    }
    return server.spawnGit(cmd, args, opts)
  }
  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  const [p1] = readPendingIsolations({ root: shared.desk, env: process.env })

  // Create a second merged commit on origin that is incomparable with p1.candidate (same base_head=c1, different candidate commit) with DIFFERENT semantic quarantine_paths!
  bare(shared.origin, ["update-ref", "refs/heads/main", p1.candidate])
  git(shared.elsewhere, ["fetch", "-q", "origin"])
  git(shared.elsewhere, ["reset", "--hard", "-q", "origin/main"])
  await commitFiles(shared.elsewhere, { "elsewhere-peer.md": "peer\n" }, "peer commit")
  const peerCommit = git(shared.elsewhere, ["rev-parse", "HEAD"]).trim()
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["fetch", "-q", "origin"])
  // Peer receipt has same base_head=c1 but DIFFERENT semantic quarantine_paths (incomparable candidate & non-equivalent semantic state!).
  // Use two incomparable sibling commits built on the original base so neither candidate is an ancestor of the other!
  const origBase = bare(shared.origin, ["rev-parse", `${p1.candidate}~1`]).trim()
  const treeB = git(shared.desk, ["rev-parse", `${peerCommit}^{tree}`]).trim()
  const candB = git(shared.desk, ["commit-tree", treeB, "-p", origBase, "-m", "incomparable candidate B"]).trim()
  git(shared.desk, ["push", "-q", "--no-verify", "origin", `${candB}:refs/heads/desk/publish/${candB}`])
  git(shared.elsewhere, ["fetch", "-q", "origin", `refs/heads/desk/publish/${candB}`])
  git(shared.elsewhere, ["merge", "-q", "--no-ff", "-X", "ours", "-m", "merge incomparable candB", "FETCH_HEAD"])
  git(shared.elsewhere, ["push", "-q", "origin", "main"])

  const pIncomp = {
    ...p1,
    candidate: candB,
    quarantine_paths: [{ ...p1.quarantine_paths[0], onto_entry: { mode: "100644", type: "blob", sha: "f".repeat(40) } }],
  }
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: pIncomp })

  // Subcase 1: >=2 genuinely incomparable maximal classes MUST fail closed with publication_blocked naming both SHAs and leave receipts unchanged across retries!
  checksPending = false
  const amb1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(amb1.state, "failed", `incomparable merged maxima must fail closed: ${JSON.stringify(amb1)}`)
  assert.equal(amb1.reason, "publication_blocked")
  assert.ok(amb1.error.includes(p1.candidate.slice(0, 12)) && amb1.error.includes(candB.slice(0, 12)), `error must name ambiguous SHAs: ${amb1.error}`)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 2, "must leave all receipts unchanged on ambiguity")
  const amb2 = deliver({ root: shared.desk, env: process.env, quarantine: { base_head: c1, remote_tip: origBase, paths: p1.quarantine_paths, withheld_commits: [c1], skipped_commits: [] }, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(amb2.state, "failed")
  assert.notEqual(amb2.quarantine, null)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 2, "retry must remain deterministic without flip-flop")

  // Subcase 1b: same base_head where a newer merged candidate descends from an older merged candidate (strict candidate ancestry subsumption).
  const childCand = git(shared.desk, ["commit-tree", treeB, "-p", candB, "-m", "descendant candidate of candB"]).trim()
  git(shared.desk, ["push", "-q", "--no-verify", "origin", `${childCand}:refs/heads/desk/publish/${childCand}`])
  git(shared.elsewhere, ["fetch", "-q", "origin", `refs/heads/desk/publish/${childCand}`])
  git(shared.elsewhere, ["merge", "-q", "--no-ff", "-X", "ours", "-m", "merge childCand", "FETCH_HEAD"])
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  clearPendingIsolation({ root: shared.desk, env: process.env, candidate: p1.candidate })
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...pIncomp, candidate: childCand } })
  const subCandRes = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(subCandRes.quarantine?.remote_tip, childCand, "descendant candidate must strictly subsume ancestor candidate on same base_head")
  assert.ok(subCandRes.retire_pending.includes(candB) && subCandRes.retire_pending.includes(childCand))
  clearPendingIsolation({ root: shared.desk, env: process.env, candidate: childCand })
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: p1 })

  // Subcase 2: semantic duplicate (same base_head + identical quarantine_paths incl. onto_entry, withheld, delivered, skipped, couplings) collapses safely!
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...p1, candidate: candB } })
  // Also add a newer UNMERGED receipt (candidate not ancestor of onto) -> must survive older quarantine clear!
  const unmergedCand = git(shared.desk, ["commit-tree", treeB, "-p", origBase, "-m", "unmerged future candidate"]).trim()
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...p1, candidate: unmergedCand, base_head: c1 } })

  // Repair workbench.html and run worker: semantic duplicates [p1, candB] collapse & retire cleanly, while unmergedCand SURVIVES quarantine clear!
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "repair html")
  const cleared = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(cleared.result, "ok", `semantic duplicates must collapse and allow clean clear: ${JSON.stringify(cleared)}`)
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, null)
  assert.deepEqual(
    readPendingIsolations({ root: shared.desk, env: process.env }).map((e) => e.candidate),
    [unmergedCand],
    "newer/unmerged receipt must NEVER be wiped by blanket pending_isolations: [] on quarantine clear",
  )
})

test("Wave4 C1: >200 in-place repairedCommit PR timeout records full receipt and promotes cleanly on async merge without replaying forbidden C1; activeQuarantine collapsed repair PR does the same", async () => {
  // Part 1: >200 in-place repair collapsed PR times out pending_checks, then merges asynchronously via settleSaves.
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = true
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 601, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]) }
    }
    return server.spawnGit(cmd, args, opts)
  }
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed v0")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "c1 forbidden")
  addEmptyCommits(shared.desk, 203)
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "c205 repair")

  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  assert.equal(r1.publication?.pending_checks, true)
  const pending205 = readPendingIsolations({ root: shared.desk, env: process.env })
  assert.equal(pending205.length, 1, "repairedCommit must persist a pending full receipt before PR publication")
  assert.deepEqual(pending205[0].quarantine_paths, [])

  // Now checks go green; runPushWorker settles PR onto origin/main, then deliver promotes full receipt without replaying C1!
  checksPending = false
  const w2 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w2.result, "ok", `async merged >200 repairedCommit must promote cleanly without replaying C1: ${JSON.stringify(w2)}`)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.equal(readFileSync(path.join(shared.desk, "desks/alice/track-a/t1/config.txt"), "utf8"), "clean-v2\n")
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st2.blocked, false)
  assert.equal(st2.quarantine, null)
  assert.equal(st2.partial_delivery, false)
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [])

  // Part 2: activeQuarantine collapsed full-repair PR times out pending_checks, then merges asynchronously.
  const qRepair = await mkCrewFixture({ prPolicy: true })
  const qrServer = prPublicationServer(qRepair)
  let qrPending = false
  const qrSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 602, name: "workspace-policy", status: qrPending ? "in_progress" : "completed", conclusion: qrPending ? null : "success" }] }]) }
    }
    return qrServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(qRepair.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- qr1\n",
  }, "c1 mixed md")
  assert.equal((await runPushWorker({ root: qRepair.desk, env: process.env, clock: instantClock, publicationClock: qrServer.clock, debounceMs: 0, spawnGit: qrSpawn, fileProblem() {} })).result, "blocked")
  await commitFiles(qRepair.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nrepaired-line\n" }, "c2 repair md")
  qrPending = true
  const stQr1 = readSyncStatus({ root: qRepair.desk, env: process.env })
  const qrTimeout = deliver({ root: qRepair.desk, env: process.env, delivered: stQr1.delivered, quarantine: stQr1.quarantine, publicationClock: qrServer.clock, spawnGit: qrSpawn })
  assert.equal(qrTimeout.state, "failed")
  assert.equal(qrTimeout.publication?.pending_checks, true)
  assert.equal(readPendingIsolations({ root: qRepair.desk, env: process.env }).length, 1, "activeQuarantine collapsed repair PR must persist a pending full receipt")

  qrPending = false
  const qrDone = await runPushWorker({ root: qRepair.desk, env: process.env, clock: instantClock, publicationClock: qrServer.clock, debounceMs: 0, spawnGit: qrSpawn, fileProblem() {} })
  assert.equal(qrDone.result, "ok")
  assert.equal(bare(qRepair.origin, ["show", "main:desks/alice/track-a/t1/notes.md"]), "line 0\nrepaired-line\n")
  assert.equal(readSyncStatus({ root: qRepair.desk, env: process.env }).quarantine, null)
  assert.deepEqual(readPendingIsolations({ root: qRepair.desk, env: process.env }), [])
})

test("Wave4 C2: uncertain post-push readback failure without error.publication retains pending receipt in BOTH deliver and rebaseSave so later relay merge promotes it", async () => {
  // Subcase 1: deliver() pushes branch, `gh pr create` succeeds remotely, readback `gh pr list` returns empty (throws WITHOUT error.publication!).
  const dFix = await mkCrewFixture({ prPolicy: true })
  const dServer = prPublicationServer(dFix)
  let hideReadback = true
  let createdHead = null
  const dSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      createdHead = branch.split("/").at(-1)
      return dServer.spawnGit(cmd, args, opts)
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list" && hideReadback) {
      return { status: 0, stdout: "[]", stderr: "" }
    }
    return dServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(dFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- unc1\n",
  }, "c1 mixed")
  const dOut = deliver({ root: dFix.desk, env: process.env, publicationClock: dServer.clock, spawnGit: dSpawn })
  assert.equal(dOut.state, "failed")
  assert.equal(dOut.publication, null, "readback failure throws without error.publication")
  assert.ok(createdHead !== null)
  assert.deepEqual(
    readPendingIsolations({ root: dFix.desk, env: process.env }).map((e) => e.candidate),
    [createdHead],
    "deliver must RETAIN pending receipt on uncertain readback failure without error.publication",
  )
  // Later external relay merges that created PR onto origin/main -> next run promotes it cleanly!
  bare(dFix.origin, ["update-ref", "refs/heads/main", createdHead])
  hideReadback = false
  const dPromo = await runPushWorker({ root: dFix.desk, env: process.env, clock: instantClock, publicationClock: dServer.clock, debounceMs: 0, spawnGit: dSpawn, fileProblem() {} })
  assert.equal(dPromo.result, "blocked")
  assert.equal(readSyncStatus({ root: dFix.desk, env: process.env }).partial_delivery, true)
  assert.deepEqual(readPendingIsolations({ root: dFix.desk, env: process.env }), [])

  // Subcase 2: rebaseSave() pushes rebased branch, `gh pr create` succeeds remotely, readback returns empty (NO error.publication) -> MUST retain rebased receipt!
  const rFix = await mkCrewFixture({ prPolicy: true })
  const rServer = prPublicationServer(rFix)
  let rChecksPending = true
  let rHideReadback = false
  let rebasedHead = null
  const rSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      rebasedHead = branch.split("/").at(-1)
      return rServer.spawnGit(cmd, args, opts)
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list" && rHideReadback) {
      return { status: 0, stdout: "[]", stderr: "" }
    }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 603, name: "workspace-policy", status: rChecksPending ? "in_progress" : "completed", conclusion: rChecksPending ? null : "success" }] }]) }
    }
    return rServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(rFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- r-unc1\n",
  }, "c1 mixed")
  assert.equal(deliver({ root: rFix.desk, env: process.env, publicationClock: rServer.clock, spawnGit: rSpawn }).state, "failed")
  const [origReceipt] = readPendingIsolations({ root: rFix.desk, env: process.env })
  await commitFiles(rFix.elsewhere, { "elsewhere-bump.md": "bump\n" }, "bump")
  git(rFix.elsewhere, ["push", "-q", "origin", "main"])
  rHideReadback = true
  settleSaves({
    root: rFix.desk, env: process.env, clock: rServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        const orig = rServer.spawnGit(cmd, args, opts)
        return { status: 0, stdout: JSON.stringify({ ...JSON.parse(orig.stdout), mergeable: "CONFLICTING" }), stderr: "" }
      }
      return rSpawn(cmd, args, opts)
    },
  })
  assert.ok(rebasedHead !== null && rebasedHead !== origReceipt.candidate)
  assert.ok(
    readPendingIsolations({ root: rFix.desk, env: process.env }).some((e) => e.candidate === rebasedHead),
    "rebaseSave must RETAIN rebased receipt on uncertain readback failure without error.publication",
  )
  // Later relay merges rebasedHead -> next run promotes it cleanly!
  bare(rFix.origin, ["update-ref", "refs/heads/main", rebasedHead])
  rHideReadback = false
  rChecksPending = false
  const rPromo = await runPushWorker({ root: rFix.desk, env: process.env, clock: instantClock, publicationClock: rServer.clock, debounceMs: 0, spawnGit: rSpawn, fileProblem() {} })
  assert.equal(rPromo.result, "blocked")
  assert.equal(readSyncStatus({ root: rFix.desk, env: process.env }).quarantine?.remote_tip, rebasedHead)
})

test("Wave4 C3-full: full-clear promotion followed by newer-commit offline failure persists quarantine:null, saves delivered, keeps partial_delivery:false, and retains unrelated unmerged receipt", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = false
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 604, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]) }
    }
    return server.spawnGit(cmd, args, opts)
  }
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- f1\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })).result, "blocked")
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nclean-repaired\n" }, "c2 repair")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  checksPending = true
  const st1 = readSyncStatus({ root: shared.desk, env: process.env })
  const tOut = deliver({ root: shared.desk, env: process.env, delivered: st1.delivered, quarantine: st1.quarantine, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(tOut.state, "failed")
  const [fullReceipt] = readPendingIsolations({ root: shared.desk, env: process.env })

  // External relay merges fullReceipt onto origin/main; add an unrelated unmerged receipt; then commit c3 and fail offline on push!
  bare(shared.origin, ["update-ref", "refs/heads/main", fullReceipt.candidate])
  const unrelatedCand = "e".repeat(40)
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...fullReceipt, candidate: unrelatedCand } })
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- f1\n- f2-offline\n" }, "c3 newer commit")

  const offlinePushSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) return { status: 128, stdout: "", stderr: "fatal: Could not resolve host: github.com" }
    if (cmd === "gh") return { status: 1, stdout: "", stderr: "network unreachable" }
    return dynSpawn(cmd, args, opts)
  }
  const wOff = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, retryDelaysMs: [], spawnGit: offlinePushSpawn, fileProblem() {} })
  assert.equal(wOff.result, "blocked")
  const stOff = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(stOff.quarantine, null, "full-clear promotion followed by offline failure must persist explicit quarantine: null (not resurrect old Q)")
  assert.equal(stOff.partial_delivery, false, "full-clear promotion must NOT set partial_delivery: true")
  assert.ok(stOff.delivered.includes(c1) && stOff.delivered.includes(c2), `promoted full-clear commits must be saved in delivered: ${JSON.stringify(stOff.delivered)}`)
  assert.deepEqual(
    readPendingIsolations({ root: shared.desk, env: process.env }).map((e) => e.candidate),
    [unrelatedCand],
    "unrelated unmerged receipt must be retained while fullReceipt is retired",
  )
})

test("Wave4 C-cap & D: MAX_PENDING_ISOLATIONS full fails closed before pushing without evicting receipts in BOTH deliver and rebaseSave; mid-push partial continue followed by offline round preserves paths and blocking", async () => {
  // Part 1: Cap full in deliver() and rebaseSave() — never evict unresolved receipts and never push a new candidate!
  const capFix = await mkCrewFixture({ prPolicy: true })
  const capServer = prPublicationServer(capFix)
  const capBase = git(capFix.desk, ["rev-parse", "HEAD"]).trim()
  const seededCandidates = []
  for (let i = 1; i <= 8; i += 1) {
    const cand = `${String(i).padStart(40, "a")}`
    seededCandidates.push(cand)
    recordPendingIsolation({
      root: capFix.desk, env: process.env,
      entry: {
        candidate: cand, onto: capBase, base_head: capBase,
        delivered: [], delivered_paths: [], paths: ["x"], blocking: [],
        quarantine_paths: [{ path: "x", onto_entry: null }], withheld_commits: [], skipped_commits: [],
      },
    })
  }
  assert.equal(readPendingIsolations({ root: capFix.desk, env: process.env }).length, 8)
  await commitFiles(capFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cap-bob\n",
  }, "c1 mixed under full cap")
  const pushesBefore = capServer.pushes.length
  const capRes = deliver({ root: capFix.desk, env: process.env, publicationClock: capServer.clock, spawnGit: capServer.spawnGit })
  assert.equal(capRes.state, "failed")
  assert.equal(capRes.reason, "publication_blocked")
  assert.match(capRes.error, /8\/8/u)
  // Initial push was refused by guard (1 push); isolated candidate push MUST NOT have been attempted (still 1 push)!
  assert.equal(capServer.pushes.length, pushesBefore + 1, "must fail closed BEFORE pushing new isolated candidate when cap is full")
  assert.deepEqual(
    readPendingIsolations({ root: capFix.desk, env: process.env }).map((e) => e.candidate),
    seededCandidates,
    "all 8 existing unresolved receipts must remain intact without eviction",
  )

  // Cap full in rebaseSave(): seed an unmerged save whose head matches seededCandidates[0], trigger conflict rebase -> must NOT push or evict!
  const capHead = git(capFix.desk, ["commit-tree", git(capFix.desk, ["rev-parse", "HEAD^{tree}"]).trim(), "-p", capBase, "-m", "save head"]).trim()
  // Replace slot 0 with capHead (count stays 8/8!).
  clearPendingIsolation({ root: capFix.desk, env: process.env, candidate: seededCandidates[0] })
  recordPendingIsolation({
    root: capFix.desk, env: process.env,
    entry: {
      candidate: capHead, onto: capBase, base_head: capBase,
      delivered: [], delivered_paths: [], paths: ["x"], blocking: [],
      quarantine_paths: [{ path: "x", onto_entry: null }], withheld_commits: [], skipped_commits: [],
    },
  })
  updateSyncStatus(capFix.desk, process.env, {
    unmerged_saves: [{ url: "https://github.com/example/crew-desk/pull/99", head: capHead, branch: `desk/publish/${capHead}`, base: "main", since: new Date().toISOString() }],
  })
  await commitFiles(capFix.elsewhere, { "elsewhere-cap.md": "bump\n" }, "bump")
  git(capFix.elsewhere, ["push", "-q", "origin", "main"])
  const pushesBeforeRebase = capServer.pushes.length
  const settleCap = settleSaves({
    root: capFix.desk, env: process.env, clock: capServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", baseRefOid: capBase, headRefOid: capHead }), stderr: "" }
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" }
      return capServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(settleCap.rebased.length, 0)
  assert.match(settleCap.errors.join("; "), /8\/8 unresolved publication receipt/u)
  assert.equal(capServer.pushes.length, pushesBeforeRebase, "rebaseSave must NOT push when pending_isolations cap is full")
  assert.equal(readPendingIsolations({ root: capFix.desk, env: process.env }).length, 8)
  assert.ok(readPendingIsolations({ root: capFix.desk, env: process.env }).some((e) => e.candidate === capHead), "existing receipt must not be evicted by rebaseSave cap check")

  // rebaseSave write_failed diagnostic must say could not persist receipt (NOT 0/8 cap).
  const rebaseBlocker = path.join(path.dirname(capFix.desk), "rebase-not-a-dir")
  writeFileSync(rebaseBlocker, "file")
  let armedRebaseWf = false
  let postPruneReads = 0
  const flipRebaseEnv = { ...process.env }
  Object.defineProperty(flipRebaseEnv, "XDG_STATE_HOME", {
    enumerable: true,
    get() {
      if (!armedRebaseWf) return process.env.XDG_STATE_HOME
      postPruneReads += 1
      return postPruneReads > 2 ? rebaseBlocker : process.env.XDG_STATE_HOME
    },
  })
  const settleWf = settleSaves({
    root: capFix.desk, env: flipRebaseEnv, clock: capServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("prune")) armedRebaseWf = true
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", baseRefOid: capBase, headRefOid: capHead }), stderr: "" }
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" }
      return capServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(settleWf.rebased.length, 0)
  assert.match(settleWf.errors.join("; "), /could not persist the publication receipt before pushing/u)
  assert.doesNotMatch(settleWf.errors.join("; "), /0\/8/u)

  // Part 2 (Invariant D): mid-push commit triggers internal deliverUntilDone `continue`, then Round 1 fails offline -> paths and blocking MUST survive!
  const dFix = await mkCrewFixture({ prPolicy: false })
  await commitFiles(dFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- d-round0\n",
  }, "c1 mixed")
  let midPushInjected = false
  let fetchCount = 0
  const midPushOfflineSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("fetch")) {
      fetchCount += 1
      if (fetchCount >= 2) return { status: 128, stdout: "", stderr: "fatal: Could not resolve host: github.com" }
    }
    const res = spawnSync(cmd, args, opts)
    // Right after Round 0's isolated direct push succeeds, inject a local commit so deliverUntilDone hits `continue` into Round 1!
    if (!midPushInjected && cmd === "git" && args.includes("push") && res.status === 0) {
      midPushInjected = true
      writeFileSync(path.join(dFix.desk, "desks/bob/track-b/good-task/task.md"), "---\ntitle: Good\nstatus: doing\n---\n\n- d-round0\n- d-round1\n")
      git(dFix.desk, ["add", "--", "desks/bob/track-b/good-task/task.md"])
      git(dFix.desk, ["commit", "-q", "-m", "mid-push commit before round 1 offline", "--", "desks/bob/track-b/good-task/task.md"])
    }
    return res
  }
  const dWorker = await runPushWorker({ root: dFix.desk, env: process.env, clock: instantClock, debounceMs: 0, retryDelaysMs: [], spawnGit: midPushOfflineSpawn, fileProblem() {} })
  assert.equal(dWorker.result, "blocked")
  assert.equal(midPushInjected, true)
  const stD = readSyncStatus({ root: dFix.desk, env: process.env })
  assert.equal(stD.partial_delivery, true, "partial_delivery must survive mid-push continue -> offline round")
  assert.notEqual(stD.quarantine, null)
  assert.deepEqual(stD.paths, ["desks/alice/tandem-design/headers-model/workbench.html"], `paths must survive mid-push continue -> offline round: ${JSON.stringify(stD.paths)}`)
  assert.equal(stD.blocking.length, 1, `blocking must survive mid-push continue -> offline round: ${JSON.stringify(stD.blocking)}`)
  assert.equal(stD.blocking[0].task, "tandem-design/headers-model")
  assert.ok(stD.last_delivered_paths_count >= 1)

  // Part 3: write_failed (unwritable DESK_STATE_DIR), beforePush rollback, repairedCommit/collapsed requalify, and pending.length === 0 selective retirement.
  const wfFix = await mkCrewFixture({ prPolicy: true })
  const wfServer = prPublicationServer(wfFix)
  const blockerFile = path.join(path.dirname(wfFix.desk), "not-a-dir")
  writeFileSync(blockerFile, "file")
  const badStateEnv = { ...process.env, XDG_STATE_HOME: blockerFile }
  await commitFiles(wfFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- wf1\n",
  }, "c1 wf")
  const wfOut = deliver({ root: wfFix.desk, env: badStateEnv, publicationClock: wfServer.clock, spawnGit: wfServer.spawnGit })
  assert.equal(wfOut.state, "failed")
  assert.equal(wfOut.reason, "publication_blocked")
  assert.match(wfOut.error, /could not persist the publication receipt/u)

  // beforePush: true (invalid remote URL) clears tentative receipt cleanly.
  const bpOut = deliver({
    root: wfFix.desk, env: process.env, publicationClock: wfServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("get-url") && wfServer.pushes.length > 0) return { status: 0, stdout: "ftp://invalid/repo.git\n", stderr: "" }
      return wfServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(bpOut.state, "failed")
  assert.deepEqual(readPendingIsolations({ root: wfFix.desk, env: process.env }), [], "beforePush failure must clear tentative receipt")

  // repairedCommit requalify on >200 batch + collapsedSynthetic requalify on activeQuarantine repair.
  const req205 = await mkCrewFixture({ prPolicy: true })
  const reqServer = prPublicationServer(req205)
  await commitFiles(req205.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed")
  git(req205.elsewhere, ["push", "-q", "origin", "main"])
  git(req205.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(req205.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "c1")
  addEmptyCommits(req205.desk, 203)
  await commitFiles(req205.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "c205")
  let bumped205 = false
  const req205Spawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !bumped205) {
      bumped205 = true
      writeFileSync(path.join(req205.elsewhere, "bump-205.md"), "bump\n")
      git(req205.elsewhere, ["add", "--", "bump-205.md"])
      git(req205.elsewhere, ["commit", "-q", "-m", "bump 205"])
      git(req205.elsewhere, ["push", "-q", "origin", "main"])
    }
    return reqServer.spawnGit(cmd, args, opts)
  }
  const req205Out = await runPushWorker({ root: req205.desk, env: process.env, clock: instantClock, publicationClock: reqServer.clock, debounceMs: 0, spawnGit: req205Spawn, fileProblem() {} })
  assert.equal(req205Out.result, "ok")
  assert.equal(bumped205, true)
  assert.deepEqual(readPendingIsolations({ root: req205.desk, env: process.env }), [])

  // collapsedSynthetic requalify + pending.length === 0 selective retirement (retires confirmed-merged receipt while keeping unmerged receipt).
  const reqCol = await mkCrewFixture({ prPolicy: true })
  const colServer = prPublicationServer(reqCol)
  await commitFiles(reqCol.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- col1\n",
  }, "c1")
  assert.equal((await runPushWorker({ root: reqCol.desk, env: process.env, clock: instantClock, publicationClock: colServer.clock, debounceMs: 0, spawnGit: colServer.spawnGit, fileProblem() {} })).result, "blocked")
  await commitFiles(reqCol.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nclean-col\n" }, "c2 repair")
  let bumpedCol = false
  const colReqSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !bumpedCol) {
      bumpedCol = true
      git(reqCol.elsewhere, ["pull", "-q", "--ff-only"])
      writeFileSync(path.join(reqCol.elsewhere, "bump-col.md"), "bump\n")
      git(reqCol.elsewhere, ["add", "--", "bump-col.md"])
      git(reqCol.elsewhere, ["commit", "-q", "-m", "bump col"])
      git(reqCol.elsewhere, ["push", "-q", "origin", "main"])
    }
    return colServer.spawnGit(cmd, args, opts)
  }
  const colDone = await runPushWorker({ root: reqCol.desk, env: process.env, clock: instantClock, publicationClock: colServer.clock, debounceMs: 0, spawnGit: colReqSpawn, fileProblem() {} })
  assert.equal(colDone.result, "ok")
  assert.equal(bumpedCol, true)
  // Now pending.length === 0: record one confirmed-merged receipt (HEAD) and one unmerged receipt -> runPushWorker retires ONLY the confirmed-merged one!
  const syncedHead = git(reqCol.desk, ["rev-parse", "HEAD"]).trim()
  const unmergedOnly = "d".repeat(40)
  recordPendingIsolation({
    root: reqCol.desk, env: process.env,
    entry: { candidate: syncedHead, onto: syncedHead, base_head: syncedHead, delivered: [], delivered_paths: [], paths: [], blocking: [], quarantine_paths: [], withheld_commits: [], skipped_commits: [] },
  })
  recordPendingIsolation({
    root: reqCol.desk, env: process.env,
    entry: { candidate: unmergedOnly, onto: syncedHead, base_head: syncedHead, delivered: [], delivered_paths: [], paths: [], blocking: [], quarantine_paths: [], withheld_commits: [], skipped_commits: [] },
  })
  const zeroRes = await runPushWorker({ root: reqCol.desk, env: process.env, clock: instantClock, publicationClock: colServer.clock, debounceMs: 0, spawnGit: colServer.spawnGit, fileProblem() {} })
  assert.equal(zeroRes.result, "ok")
  assert.deepEqual(readPendingIsolations({ root: reqCol.desk, env: process.env }).map((e) => e.candidate), [unmergedOnly])
})
