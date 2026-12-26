import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { promises as fs, mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"

const instantClock = { sleep: () => Promise.resolve() }

function git(root, args, where = ["-C", root]) {
  const result = spawnSync("git", [...where, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function write(root, name, content) {
  await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
  await fs.writeFile(path.join(root, name), content)
}

// Commits only `name`, as Desk does, so another session's staged file stays staged.
async function commit(root, name, content, message) {
  await write(root, name, content)
  git(root, ["add", "--", name])
  git(root, ["commit", "-q", "-m", message, "--", name])
}

async function clone(origin, label) {
  const root = await mkTempRoot(`desk-deliver-${label}-`)
  git(root, ["clone", "-q", origin, "."])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["checkout", "-q", "-B", "main", "origin/main"])
  git(root, ["branch", "-q", "--set-upstream-to", "origin/main"])
  return root
}

const card = ({ status, updated, progress }) => `---\ntitle: Ship it\nstatus: ${status}\nupdated: ${updated}\n---\n\n## Progress\n\n${progress.map((line) => `- ${line}`).join("\n")}\n`

// A shared checkout (the desk) and another machine, both cloned from one bare origin seeded with a card.
async function mkShared() {
  const origin = await mkTempRoot("desk-deliver-origin-")
  bare(origin, ["init", "--bare", "-q", "--initial-branch=main"])
  const seed = await mkTempRoot("desk-deliver-seed-")
  git(seed, ["init", "-q", "--initial-branch=main"])
  git(seed, ["config", "user.email", "test@example.com"])
  git(seed, ["config", "user.name", "Test"])
  await commit(seed, "tasks/ship.md", card({ status: "doing", updated: "2026-10-28T10:00:00Z", progress: ["started"] }), "seed card")
  await commit(seed, "notes/shared.md", "shared notes\n", "seed notes")
  git(seed, ["remote", "add", "origin", origin])
  git(seed, ["push", "-q", "-u", "origin", "main"])
  return { origin, desk: await clone(origin, "desk"), elsewhere: await clone(origin, "elsewhere") }
}

// Other sessions' uncommitted work in the shared checkout: a modified tracked file, a staged new file and an untracked one.
async function dirtyOtherWork(desk) {
  await write(desk, "notes/shared.md", "shared notes\nanother session is mid-edit\n")
  await write(desk, "drafts/staged.md", "staged by another session\n")
  git(desk, ["add", "--", "drafts/staged.md"])
  await write(desk, "drafts/untracked.md", "untracked work in progress\n")
  return snapshot(desk)
}

async function snapshot(desk) {
  const files = {}
  for (const name of ["notes/shared.md", "drafts/staged.md", "drafts/untracked.md"]) files[name] = await fs.readFile(path.join(desk, name), "utf8")
  const status = git(desk, ["status", "--porcelain", "--", "notes", "drafts"])
  return { files, status }
}

// A bare repository is read through --git-dir: some hosts set safe.bareRepository=explicit.
const bare = (origin, args) => git(origin, args, [`--git-dir=${origin}`])

function subjectsOnOrigin(origin) {
  return bare(origin, ["log", "--topo-order", "--no-merges", "--format=%s", "main"]).trim().split("\n")
}

function requireLinear(origin) {
  mkdirSync(path.join(origin, "hooks"), { recursive: true })
  writeFileSync(path.join(origin, "hooks", "pre-receive"), `#!/bin/sh
read old new ref
if git rev-list --merges "$old..$new" | grep -q .; then
  echo "error: GH013: Repository rule violations found for $ref." >&2
  echo "- This branch must not contain merge commits." >&2
  exit 1
fi
`, { mode: 0o755 })
}

const intercept = (match, answer) => (cmd, args, opts) => (match(args) ? answer(args) : spawnSync(cmd, args, opts))

// The desk is behind its remote and has its own commit: delivery has to replay, not fast-forward.
async function mkDiverged({ deskFile = "tasks/mine.md", deskContent = "mine\n" } = {}) {
  const shared = await mkShared()
  await commit(shared.elsewhere, "notes/remote.md", "remote\n", "elsewhere: remote change")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commit(shared.desk, deskFile, deskContent, "desk: local change")
  return shared
}

function logBacklog(desk, count) {
  const base = git(desk, ["rev-parse", "HEAD"]).trim()
  const entries = Array.from({ length: count }, (_, i) => `entry ${i + 1}`)
  const input = entries.map((entry, i) => {
    const text = entries.slice(0, i + 1).join("\n") + "\n"
    return `commit refs/heads/main\ncommitter Test <test@example.com> ${1700000000 + i} +0000\ndata ${entry.length}\n${entry}\n${i ? "" : `from ${base}\n`}M 100644 inline tasks/log.md\ndata ${text.length}\n${text}\n`
  }).join("")
  const imported = spawnSync("git", ["-C", desk, "fast-import", "--quiet"], { input, encoding: "utf8" })
  assert.equal(imported.status, 0, imported.stderr)
  git(desk, ["read-tree", "-m", "-u", base, "HEAD"])
  return entries
}

export { bare, commit, git, instantClock, mkShared, subjectsOnOrigin, dirtyOtherWork, intercept, mkDiverged, requireLinear, snapshot, write, card, logBacklog }
