// The desk, linked worktree and fake pull requests that desk_worktree.test.js and desk_worktree_archive.test.js share.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import childProcess, { execFileSync } from "node:child_process"
import fsSync, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { removeTree } from "../_remove_tree.js"
import { sessionClosed } from "./_session_closed.js"

export const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
export const branch = "repairs/cards"
export const url = "https://github.example/sample/desk/pull/17"
export const task = { track: "track", slug: "existing" }
export const card = "track/existing/task.md"

export function fixture(t, companions = false) {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "desk-lane-")))
  const primary = join(homeDir, "personal-desk")
  const origin = join(homeDir, "origin.git")
  const lane = join(homeDir, "lane")
  const cwd = join(lane, "track", "existing")
  const env = { HOME: homeDir, XDG_STATE_HOME: process.env.XDG_STATE_HOME, DESK_REGISTRY: join(homeDir, "registry.md") }
  writeFileSync(env.DESK_REGISTRY, `| Desk | Local path | Repo |\n|---|---|---|\n| Solo | ${primary} | sample/desk |\n`)
  git(homeDir, "init", "-q", "--bare", "-b", "main", origin)
  git(homeDir, "init", "-q", "-b", "main", primary)
  git(primary, "config", "user.name", "Fixture")
  git(primary, "config", "user.email", "fixture@example.test")
  for (const dir of ["_meta", "_archive", "track/existing", "other"]) mkdirSync(join(primary, dir), { recursive: true })
  writeFileSync(join(primary, "_meta/desk.json"), "{}")
  writeFileSync(join(primary, "_archive/old"), "old\n")
  writeFileSync(join(primary, "other/work"), "other writer\n")
  writeFileSync(join(primary, card), "---\nschema_version: 1\ntitle: Existing\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing\n")
  if (companions) {
    writeFileSync(join(primary, ".gitattributes"), "*.txt text eol=crlf\n")
    writeFileSync(join(primary, "track/existing/notes.txt"), "original\r\n")
    if (process.platform !== "win32") fsSync.symlinkSync("notes.txt", join(primary, "track/existing/reference"))
  }
  writeFileSync(join(primary, "track/track.md"), "# Track\n\n## Tasks\n\n| Slug | State | Doing doc |\n|---|---|---|\n| `existing` | processing | [card](existing/task.md) |\n")
  git(primary, "add", ".")
  git(primary, "commit", "-qm", "Seed")
  git(primary, "remote", "add", "origin", "https://github.example/sample/desk.git")
  git(primary, "config", `url.${origin}.insteadOf`, "https://github.example/sample/desk.git")
  git(primary, "commit", "--allow-empty", "-qm", "Remote work")
  git(primary, "push", "-qu", "origin", "main")
  git(primary, "remote", "set-head", "origin", "main")
  const base = git(origin, "rev-parse", "main")
  git(primary, "worktree", "add", "-qb", branch, lane, "origin/main")
  git(lane, "sparse-checkout", "set", "--no-cone", "/track/existing/", "/track/track.md")
  if (companions) git(lane, "sparse-checkout", "add", "/track/_archive/existing/", "/.gitattributes")
  git(primary, "commit", "--amend", "--allow-empty", "-qm", "Diverged local work")
  git(primary, "mv", "other/work", "_archive/work")
  writeFileSync(join(primary, "other-draft"), "draft\n")
  const snapshot = () => [git(primary, "rev-parse", "HEAD"), readFileSync(join(primary, ".git/index")), ...[card, "track/track.md", "_archive/work", "other-draft"].map(file => readFileSync(join(primary, file)))]
  const before = snapshot()
  const provider = { creates: 0, pushes: [], remoteChecks: 0 }
  const spawn = childProcess.spawnSync
  t.mock.method(childProcess, "spawnSync", (command, args, opts) => {
    if (command === "git" && args.includes("get-url")) return { status: 0, stdout: provider.remote ?? "https://github.example/sample/desk.git\n" }
    if (command === "git" && args.includes("ls-remote")) provider.onCheck?.(++provider.remoteChecks)
    if (command === "git" && provider.unreadablePaths && args.includes("log") && args.includes("-m")) return { status: 1, stdout: "" }
    if (command === "git" && args.includes("commit-tree") && provider.onCommit) {
      const made = spawn(command, args, opts)
      provider.onCommit(made.stdout.trim())
      return made
    }
    if (command === "git" && args.includes("ls-files") && args.at(-1) === "track/existing/log.md") provider.onLogRead?.()
    if (command === "git" && args.includes("update-ref")) provider.onUpdateRef?.()
    if (command === "git" && args.includes("push")) {
      provider.pushes.push(args.at(-1))
      provider.onPush?.(args.at(-1).split(":")[0])
      if (provider.refusePush) return { status: null, stdout: "", stderr: "" }
    }
    if (command !== "gh") return spawn(command, args, opts)
    if (args[0] === "pr" && args[1] === "create") {
      provider.creates++
      provider.head = args[args.indexOf("--head") + 1]
      provider.base = args[args.indexOf("--base") + 1]
      if (provider.lost) return { status: null, stdout: "", stderr: "" }
      return { status: 0, stdout: url }
    }
    if (args[0] === "pr" && ["list", "view"].includes(args[1])) {
      provider.onRead?.()
      if (provider.unreadablePulls) return { status: 1, stdout: "", stderr: "unavailable" }
      if (provider.inconclusive) return { status: 0, stdout: "[]" }
      const prs = provider.creates ? [{
        url, number: 17, state: "OPEN", baseRefName: provider.base, headRefName: provider.head, headRefOid: provider.deletedHead ?? git(origin, "rev-parse", provider.head),
        isCrossRepository: false, isDraft: false, ...provider.override,
      }] : []
      if (args[1] === "view") {
        assert.equal(args[2], "17")
        return { status: 0, stdout: JSON.stringify(prs[0]) }
      }
      if (provider.history && args.includes("all")) prs.push({ ...prs[0], state: "CLOSED", number: 16, url: url.replace("17", "16"), ...provider.history })
      return { status: 0, stdout: JSON.stringify(prs) }
    }
    return { status: 1, stdout: "", stderr: "" }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    assert.deepEqual(snapshot(), before)
    assert.equal(git(origin, "rev-parse", "main"), provider.main ?? base)
    assert.equal(existsSync(join(lane, ".state")), false, "search must not dirty the worktree")
    assert.equal(existsSync(join(primary, ".git/hooks/pre-commit")), false, "search must not change the shared hooks")
    assert.equal(existsSync(join(lane, "other")), false)
    assert.equal(existsSync(join(lane, "_meta")), false)
  })
  t.after(() => removeTree(homeDir))
  const args = { person: null }
  const options = { cwd, homeDir, env, args }
  const resolve = () => resolveAdmissionInputs(options)
  const call = async (name, input) => {
    const session = createDeskSession({
      args, env, deskStateDir: join(homeDir, "state"), readinessStateHome: join(homeDir, "readiness"),
      resolveInputs: async () => resolve(),
      loadRuntime: async () => ({ runtimeServer: { ...server, callTool: opts => server.callTool({ ...opts, env }) }, runtimeStatus: { state: "ready" } }),
    })
    try {
      await session.admission.refresh({ force: true })
      return JSON.parse((await session.callTool({ name, input })).content[0].text)
    } finally {
      await sessionClosed({ session })
    }
  }
  return { primary, lane, origin, options, provider, call, base, resolve }
}
