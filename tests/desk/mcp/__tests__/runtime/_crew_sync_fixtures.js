import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { readSyncStatus, runPushWorker, runSyncPushCli, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

export const mine = "desks/red/work/plan/task.md"
export const shared = "_shared/results.md"
export async function statusOf(root, env) {
  const reply = await callTool({ deskRoot: root, env, person: "red", name: "desk_status", input: { detail: true } })
  assert.ok(!reply.isError, reply.content[0].text)
  return JSON.parse(reply.content[0].text).sync
}

export async function pushCli(root, env, { recover, spawnGit, extra = [] } = {}) {
  let output = ""
  const stream = { write(text) { output += text } }
  const argv = ["--root", root, ...(recover === undefined ? ["--debounce-ms", "0"] : ["--recover-crew", recover])]
  const code = await runSyncPushCli({ argv: [...argv, ...extra], env, spawnGit, io: { stdout: stream, stderr: stream } })
  return { code, output }
}

export function git(root, ...args) {
  return execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trimEnd()
}
export function write(root, file, text) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), text)
}
export function save(root, file, text) {
  write(root, file, text)
  git(root, "add", "--", file)
  git(root, "commit", "-qm", "Save card", "--", file)
  return git(root, "rev-parse", "HEAD")
}

async function buildCrew({ drafts = ["Draft", "Reviewed"], changeShared = false, seed = [], seedLink = false, updateShared = true, record = true }) {
  const home = await mkTempRoot("desk-crew-sync-")
  const root = join(home, "team")
  const peer = join(home, "peer")
  const toolCommits = []
  write(home, ".config/desk/registry-path", "~/registry.md\n")
  write(home, "registry.md", "| desk | local path | repo |\n|---|---|---|\n| studio | ~/here | example/one |\n\n| crew | local path | repo |\n|---|---|---|\n| team | ~/team | example/team |\n")
  write(home, "here/work/plan/task.md", "Local notes")
  write(root, "_meta/desks.md", "| alias | identity |\n|---|---|\n| red | example-red |\n| blue | example-blue |\n")
  write(root, "desks/blue/work/plan/task.md", "Cobalt: hidden from red")
  write(root, shared, "Cobalt: waiting")
  for (const file of seed) write(root, file, file === ".gitattributes" ? "# Original\n" : `Original ${file}`)
  if (seedLink) fs.symlinkSync("../before", join(root, "pointer"))
  git(home, "init", "-q", "--bare", "--initial-branch=main", "origin")
  git(root, "init", "-q", "--initial-branch=main")
  git(root, "add", ".")
  git(root, "commit", "-qm", "Seed")
  git(root, "remote", "add", "origin", join(home, "origin"))
  git(root, "push", "-qu", "origin", "main")
  git(home, "clone", "-q", "origin", peer)
  const onto = git(root, "rev-parse", "HEAD")
  if (changeShared) toolCommits.push(save(root, shared, "A change"))
  for (const text of drafts) {
    const id = save(root, mine, text)
    if (record) toolCommits.push(id)
  }
  git(peer, "fetch", "-q", root, "main")
  git(peer, "merge", "-q", "--squash", "FETCH_HEAD")
  git(peer, "commit", "-qm", "Update Desk cards (#1)")
  const merge = git(peer, "rev-parse", "HEAD")
  if (updateShared) save(peer, shared, "Cobalt: ready")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  return { home, onto, merge, toolCommits }
}

const crewTemplates = new Map()

/**
 * A Crew checkout whose saves a teammate squash-merged, with that teammate's clone and their shared origin.
 * Building one is about thirty Git processes, which dominate a Windows run, so each set of options is built once per test file and every call gets its own copy.
 */
export async function crew(options = {}) {
  const key = JSON.stringify(options)
  if (!crewTemplates.has(key)) crewTemplates.set(key, buildCrew(options))
  const { home: template, onto, merge, toolCommits } = await crewTemplates.get(key)
  const home = await mkTempRoot("desk-crew-sync-")
  await fs.promises.cp(template, home, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  const root = join(home, "team")
  const peer = join(home, "peer")
  const env = { ...process.env, HOME: home, DESK_IDENTITY: "example-red" }
  for (const checkout of [root, peer]) {
    const config = join(checkout, ".git", "config")
    const text = readFileSync(config, "utf8").replace(/^(\s*url = ).*$/mu, (_, name) => `${name}${JSON.stringify(join(home, "origin"))}`)
    assert.ok(!text.includes(basename(template)), `the copy's Git config still names the template, so a test could change it: ${config}`)
    writeFileSync(config, text)
  }
  // The copied files have new inodes and creation times, which the index would read as possible edits.
  git(root, "update-index", "-q", "--refresh")
  for (const id of toolCommits) recordToolCommit(root, env, id)
  const read = async (name, input, identity = env.DESK_IDENTITY) => {
    const reply = await callTool({ deskRoot: join(home, "here"), env: { ...env, DESK_IDENTITY: identity }, name, input })
    assert.ok(!reply.isError, reply.content[0].text)
    assert.doesNotMatch(reply.content[0].text, /hidden from red/u)
    return JSON.parse(reply.content[0].text)
  }
  return { root, peer, env, read, onto, merge }
}

export async function mixedSquash(seed = []) {
  const fixture = await crew({ drafts: ["Reviewed"], record: false, seed })
  const { root, env, peer } = fixture
  const head = save(root, shared, "Cobalt: old decision")
  recordToolCommit(root, env, head)
  const merge = save(peer, shared, "Cobalt: decision from another machine")
  const target = save(peer, mine, "Newer decision")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const publication = { head, source_head: head, merge, base: "main" }
  updateSyncStatus(root, env, { publication })
  return { ...fixture, head, target, publication, recover: `${head}:${target}`, ref: `refs/desk/crew-recovery/${head}` }
}

export const other = "desks/red/work/other/task.md"
export const heldFile = "desks/red/work/held/task.md"

export async function publishedCrew(options) {
  const fixture = await crew({ seed: [heldFile], ...options })
  const { root, env, merge } = fixture
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", merge, url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, { publication })
  const work = spawnGit => runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const local = (file, text) => {
    const id = save(root, file, text)
    recordToolCommit(root, env, id)
    return id
  }
  const remote = (...args) => git(root, `--git-dir=${join(env.HOME, "origin")}`, ...args)
  return { ...fixture, publication, work, local, remote }
}

export async function protectedCrew() {
  const fixture = await publishedCrew()
  const { root, env, peer, remote } = fixture
  save(peer, ".desk/publication.json", JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["policy"] }))
  save(peer, mine, "Teammate")
  git(peer, "push", "-q")
  write(root, heldFile, "In progress")
  let receipt
  let pushes = 0
  const staged = []
  const calls = []
  const merge = (method = "--squash") => {
    git(peer, "fetch", "-q", "origin", `desk/publish/${receipt.headRefOid}`)
    git(peer, "merge", method, "--no-commit", "-q", "FETCH_HEAD")
    git(peer, "commit", "-qm", "Merge publication")
    git(peer, "push", "-q")
    receipt = { ...receipt, state: "MERGED", isDraft: false, mergeCommit: { oid: remote("rev-parse", "main") } }
  }
  const picks = []
  const standIn = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/example/team.git" }
      if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
      if (!args.includes("push")) return spawnSync(cmd, args, opts)
      assert.match(args.at(-1), /^([0-9a-f]+):refs\/heads\/desk\/publish\/\1$/u)
      staged.push(readSyncStatus({ root, env }).crew_delivery?.candidate)
      const pushed = spawnSync(cmd, args, opts)
      const candidate = args.at(-1).split(":")[0]
      if (candidate === receipt?.headRefOid) return pushed
      pushes++
      receipt = { number: pushes, state: "OPEN", isDraft: true, headRefOid: candidate, baseRefName: "main", baseRefOid: remote("rev-parse", "main"),
        url: `https://github.example/example/team/pull/${pushes + 1}` }
      if (pushes > 1) merge()
      return pushed
    }
    assert.equal(cmd, "gh")
    calls.push(args.slice(0, 4))
    if (args.includes("list")) return { status: 0, stdout: JSON.stringify(args.includes("--head") ? [receipt] : []) }
    if (args.includes("view")) return { status: 0, stdout: JSON.stringify(receipt) }
    const ok = body => ({ status: 0, stdout: JSON.stringify(body) })
    if (args.some(arg => arg.includes("/rules/branches/"))) return ok([[]])
    if (args.some(arg => arg.endsWith("/branches/main"))) return ok({ protected: true, protection: { required_status_checks: { contexts: ["policy"] } } })
    if (args.some(arg => arg.includes("/status?"))) return ok([{ statuses: [{ context: "policy", state: "success" }] }])
    if (args.some(arg => arg.includes("/check-runs?"))) return ok([{ check_runs: [] }])
    if (args.includes("PUT")) {
      assert.ok(args.includes(`sha=${receipt.headRefOid}`))
      merge("--no-ff")
      return ok({ merged: true, sha: receipt.mergeCommit.oid })
    }
    if (args[0] === "label" || args.includes("POST") || args.includes("close")) return ok([])
    assert.ok(args.includes("DELETE"))
    return { status: 0 }
  }
  return { ...fixture, standIn, merge, picks, staged, calls, get receipt() { return receipt }, get pushes() { return pushes } }
}
