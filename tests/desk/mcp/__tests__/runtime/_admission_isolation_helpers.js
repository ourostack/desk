// Shared synthetic fixtures for admission-isolation tests (#2496, #2506).
// Never copies any private consumer data.

import { strict as assert } from "node:assert"
import { promises as fs, existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"

export const SYNC_PUSH_SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/sync-push.js", import.meta.url))
export const instantClock = { sleep: () => Promise.resolve() }

export function git(root, args, where = ["-C", root]) {
  const result = spawnSync("git", [...where, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

export const bare = (origin, args) => git(origin, args, [`--git-dir=${origin}`])

async function write(root, rel, content) {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), content)
}

export async function commitFiles(root, files, message) {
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
  const treeEntries = execFileSync("git", ["ls-tree", "-r", "-z", localSha], { encoding: "utf8" })
    .split("\\0").filter(Boolean).map((entry) => {
      const tab = entry.indexOf("\\t")
      const [mode, type, oid] = entry.slice(0, tab).split(" ")
      return { mode, type, oid, file: entry.slice(tab + 1) }
    })
  const errors = []
  if (config.requirePinned && !treeEntries.some((entry) => entry.file === ${JSON.stringify(pinnedPath)})) {
    errors.push({ path: ${JSON.stringify(pinnedPath)}, reason: "pinned allowlisted file cannot be removed" })
  }
  const hasHtml = treeEntries.some((entry) => entry.file.endsWith(".html"))
  if (config.globalFailWhenNoHtml && !hasHtml) {
    process.stderr.write("cit.context-guard.tree/1\\n")
    process.stderr.write("::error::global-invariant: paired artifact constraint failed\\n")
    process.exit(1)
  }
  const contentEntries = treeEntries.filter((entry) =>
    entry.type === "blob" && !entry.file.endsWith(".html") && !(config.sequentialReveal && hasHtml) && !entry.file.endsWith(".zip")
  )
  const forbiddenOids = new Set()
  if (contentEntries.length > 0) {
    const uniqueOids = [...new Set(contentEntries.map((entry) => entry.oid))]
    const raw = execFileSync("git", ["cat-file", "--batch"], { input: uniqueOids.join("\\n") + "\\n" })
    let offset = 0
    for (const oid of uniqueOids) {
      const nl = raw.indexOf(0x0a, offset)
      if (nl < 0) break
      const header = raw.subarray(offset, nl).toString("utf8").trim().split(" ")
      offset = nl + 1
      if (header[1] === "missing") continue
      const size = Number(header[2])
      const content = raw.subarray(offset, offset + size).toString("utf8")
      offset += size + 1
      if (content.includes("FORBIDDEN_CONTENT_MARKER")) forbiddenOids.add(oid)
    }
  }
  for (const entry of treeEntries) {
    if (entry.file.endsWith(".html")) {
      if (!config.allowHtml) errors.push({ path: entry.file, reason: "disallowed HTML artifact in context repository" })
      continue
    }
    if (config.sequentialReveal && hasHtml) continue
    if (entry.file.endsWith(".zip")) {
      errors.push({ path: entry.file, reason: "disallowed archive file in context repository" })
      continue
    }
    if (forbiddenOids.has(entry.oid)) {
      errors.push({ path: entry.file, reason: "forbidden synthetic payload marker" })
    }
  }
  if (errors.length > 0) {
    if (config.genericRefusal) {
      process.stderr.write("pre-push hook rejected the proposed changes\\n")
      process.exit(1)
    }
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

export function readGuardLog(logFile) {
  if (!existsSync(logFile)) return []
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

export async function mkCrewFixture({ prPolicy = true, pinned = false, guardFormat = "multiline", crew = false } = {}) {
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
  if (crew) seedFiles["_meta/crew.json"] = "{}\n"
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

export function prPublicationServer(shared, { squash = false } = {}) {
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
      if (squash && pr?.state === "OPEN") {
        const merge = bare(shared.origin, [
          "-c", "user.name=Relay", "-c", "user.email=relay@example.com",
          "commit-tree", `${pr.headRefOid}^{tree}`, "-p", mainOid(), "-m", `Squash pull request ${pr.number}`,
        ]).trim()
        bare(shared.origin, ["update-ref", "refs/heads/main", merge])
        pr.state = "MERGED"
        pr.mergeCommit = { oid: merge }
        merges.push(merge)
      }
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

export const cliIo = () => {
  const out = { stdout: "", stderr: "" }
  return { out, io: { stdout: { write: (s) => { out.stdout += s } }, stderr: { write: (s) => { out.stderr += s } } } }
}

// ---------------------------------------------------------------------------

export function addEmptyCommits(root, count) {
  const base = git(root, ["rev-parse", "HEAD"]).trim()
  let stream = ""
  for (let i = 1; i <= count; i += 1) {
    stream += `commit refs/heads/main\ncommitter Test <test@example.com> ${1700000000 + i} +0000\ndata 4\nstep\n${i === 1 ? `from ${base}\n` : ""}\n`
  }
  const imported = spawnSync("git", ["-C", root, "fast-import", "--quiet"], { input: stream, encoding: "utf8" })
  assert.equal(imported.status, 0, imported.stderr)
  git(root, ["reset", "--hard", "-q", "HEAD"])
}
