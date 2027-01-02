// The desk's own pre-commit hook (round 12): a hand commit that changes a live task card goes ahead with a note.
// These tests run the real hook through real `git commit` calls in throwaway repositories.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import {
  CHAINED_NAME,
  HOOK_MARKER,
  PRE_PUSH_CHAINED_NAME,
  RECOVERY_POINTER_NAME,
  TOOL_COMMIT_ENV,
  cardCounterpartPath,
  cardDoneEvidenceState,
  hookScript,
  installCardGuard,
  isCardPath,
  isLiveCardPath,
  prePushHookScript,
  uninstallCardGuard,
} from "../../../../../plugins/desk/mcp/src/desk/card-commit-guard.js"
import { installSessionTrailerHooks } from "../../../../../plugins/desk/mcp/src/runtime/session-trailer.js"
import { commitPaths } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { removeWithRetry } from "../../../../../plugins/desk/mcp/src/util/remove-retry.js"
import { writeHookAtomic } from "../../../../../plugins/desk/mcp/src/util/write-hook.js"
import { removeTreeSync } from "../_remove_tree.js"

const CARD = "---\ntitle: x\nstatus: processing\n---\n\nbody\n"

function sh(cwd, args, env = {}) {
  const base = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }
  delete base[TOOL_COMMIT_ENV]
  return spawnSync("git", args, { cwd, encoding: "utf8", env: { ...base, ...env } })
}

function makeDesk({ withMarkers = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "card-guard-")))
  assert.equal(sh(root, ["init", "-q", "-b", "main"]).status, 0)
  // Desk's own commit path (commitPaths) runs git with the process environment, so the identity lives in the repository.
  assert.equal(sh(root, ["config", "user.name", "t"]).status, 0)
  assert.equal(sh(root, ["config", "user.email", "t@example.com"]).status, 0)
  if (withMarkers) {
    mkdirSync(path.join(root, "_meta"), { recursive: true })
    mkdirSync(path.join(root, "_archive"), { recursive: true })
    writeFileSync(path.join(root, "_meta", "keep.md"), "x\n")
  }
  mkdirSync(path.join(root, "greenhouse", "watering-api"), { recursive: true })
  writeFileSync(path.join(root, "greenhouse", "watering-api", "task.md"), CARD)
  writeFileSync(path.join(root, "README.md"), "hi\n")
  assert.equal(sh(root, ["add", "-A"]).status, 0)
  quiet(sh(root, ["commit", "-q", "-m", "seed", "--no-verify"]))
  return root
}

const cardPath = (root) => path.join(root, "greenhouse", "watering-api", "task.md")

function commitAll(root, message = "edit", env = {}) {
  assert.equal(sh(root, ["add", "-A"]).status, 0)
  return sh(root, ["commit", "-q", "-m", message], env)
}

/** The commit or push goes ahead, and its output carries the note. */
function noted(result, label) {
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /task_update/, label)
  return result.stderr
}

/** It goes ahead with nothing said. */
function quiet(result, label) {
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /task_update/, label)
}

const undo = (root) => assert.equal(sh(root, ["reset", "-q", "--hard", "HEAD~1"]).status, 0)

test("isLiveCardPath: track/slug/task.md and the same under desks/<alias>, not archives, loose or hidden folders", () => {
  assert.equal(isLiveCardPath("greenhouse/watering-api/task.md"), true)
  assert.equal(isLiveCardPath("Greenhouse\\Watering-API\\TASK.md"), true)
  assert.equal(isLiveCardPath("./greenhouse/watering-api/task.md"), true)
  assert.equal(isLiveCardPath("desks/ari/greenhouse/watering-api/task.md"), true)
  assert.equal(isLiveCardPath("greenhouse/_archive/watering-api/task.md"), false)
  assert.equal(isLiveCardPath("_meta/x/task.md"), false)
  assert.equal(isLiveCardPath(".state/x/task.md"), false)
  assert.equal(isLiveCardPath("desks/ari/task.md"), false)
  assert.equal(isLiveCardPath("greenhouse/watering-api/notes.md"), false)
  assert.equal(isLiveCardPath("greenhouse/watering-api/repo/task.md"), false)
  assert.equal(isLiveCardPath("task.md"), false)
})

test("the hook script carries the marker, the env name, the task_update and ToolSearch hint, and git-stage uses the same variable name", () => {
  const text = hookScript()
  assert.ok(text.startsWith("#!/bin/sh\n"))
  assert.ok(text.includes(HOOK_MARKER))
  assert.ok(text.includes(`$${TOOL_COMMIT_ENV}`))
  assert.match(text, /task_update/)
  assert.match(text, /ToolSearch/)
  assert.equal(TOOL_COMMIT_ENV, "DESK_TOOL_COMMIT")
  const stage = readFileSync(new URL("../../../../../plugins/desk/mcp/src/util/git-stage.js", import.meta.url), "utf8")
  assert.ok(stage.includes(`"${TOOL_COMMIT_ENV}"`))
})

test("install writes an executable hook once and is idempotent", () => {
  const root = makeDesk()
  try {
    const first = installCardGuard(root)
    assert.equal(first.state, "installed")
    assert.equal(first.path, path.join(root, ".git", "hooks", "pre-commit"))
    if (process.platform !== "win32") assert.equal(statSync(first.path).mode & 0o111, 0o111)
    assert.equal(readFileSync(first.path, "utf8"), hookScript())
    const second = installCardGuard(root)
    assert.deepEqual(second, { state: "current", path: first.path })
    chmodSync(first.path, 0o644)
    assert.equal(installCardGuard(root).state, "current")
    if (process.platform !== "win32") assert.equal(statSync(first.path).mode & 0o111, 0o111, "an installed hook that lost its execute bit gets it back")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("an older Desk hook is rewritten in place", () => {
  const root = makeDesk()
  try {
    const file = path.join(root, ".git", "hooks", "pre-commit")
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `#!/bin/sh\n${HOOK_MARKER} v0\nexit 0\n`)
    const result = installCardGuard(root)
    assert.equal(result.state, "updated")
    assert.equal(readFileSync(file, "utf8"), hookScript())
    assert.equal(existsSync(path.join(root, ".git", "hooks", CHAINED_NAME)), false)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a hook already running when another session reinstalls it finishes its own text (#3708)", { skip: process.platform === "win32" }, async () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    const started = path.join(root, "started")
    // An older Desk pre-commit hook and pre-push hook that pause partway; the shell has read only up to the pause.
    // bash (macOS sh) reads a script one command at a time; dash (Linux sh) buffers small scripts whole and would hide the bug.
    const old = (name) => `#!/bin/sh\n${HOOK_MARKER} v0\n: > "${started}.${name}"\nsleep 1\necho "${name} finished"\nexit 0\n`
    for (const name of ["pre-commit", "pre-push"]) {
      writeFileSync(path.join(hooks, name), old(name))
      chmodSync(path.join(hooks, name), 0o755)
    }
    const run = (name) =>
      new Promise((resolve) => {
        const child = spawn("bash", [path.join(hooks, name)], { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: 10000 })
        let out = ""
        let err = ""
        child.stdout.on("data", (chunk) => (out += chunk))
        child.stderr.on("data", (chunk) => (err += chunk))
        child.on("close", (status) => resolve({ status, out, err }))
      })
    const runs = [run("pre-commit"), run("pre-push")]
    const deadline = Date.now() + 5000
    while (!(existsSync(`${started}.pre-commit`) && existsSync(`${started}.pre-push`)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(installCardGuard(root).state, "updated")
    for (const [name, result] of [["pre-commit", await runs[0]], ["pre-push", await runs[1]]]) {
      assert.deepEqual(result, { status: 0, out: `${name} finished\n`, err: "" }, `${name} read its own text to the end`)
    }
    assert.equal(readFileSync(path.join(hooks, "pre-commit"), "utf8"), hookScript())
    assert.equal(readFileSync(path.join(hooks, "pre-push"), "utf8"), prePushHookScript())
    assert.deepEqual(readdirSync(hooks).filter((name) => name.endsWith(".tmp")), [], "no temporary copies are left behind")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a hook whose rename is refused is still written in place, executable, with no temporary copy left", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "hook-write-")))
  try {
    const file = path.join(dir, "pre-commit")
    writeFileSync(file, "#!/bin/sh\nexit 1\n")
    const refuse = () => {
      throw Object.assign(new Error("refused"), { code: "EXDEV" })
    }
    writeHookAtomic(file, "#!/bin/sh\nexit 0\n", { rename: refuse })
    assert.equal(readFileSync(file, "utf8"), "#!/bin/sh\nexit 0\n")
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o111, 0o111)
    assert.deepEqual(readdirSync(dir), ["pre-commit"])
  } finally {
    removeWithRetry(dir, { recursive: true, force: true })
  }
})

test("a hand commit that edits a live card goes ahead, with a note that names task_update and the ToolSearch hint", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    const note = noted(commitAll(root))
    assert.match(note, /greenhouse\/watering-api\/task\.md/)
    assert.match(note, /ToolSearch/)
    const log = sh(root, ["log", "--oneline"]).stdout.trim().split("\n")
    assert.equal(log.length, 2, "the commit went ahead")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("the note names a command that updates the card when the session's Desk tools are down: the real local-recovery script, with the card's track and slug", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    const shown = commitAll(root)
    const command = shown.stderr.split("\n").find((line) => line.includes("local-recovery.js"))
    assert.match(command, /"track":"greenhouse","slug":"watering-api"/)
    assert.match(command, /--operation task_update/)
    const script = /node "([^"]+local-recovery\.js)" --root "([^"]+)"/.exec(command)
    assert.ok(existsSync(script[1]), "the named script exists")
    assert.equal(realpathSync(script[2]), root)
    const help = spawnSync(process.execPath, [script[1], "--help"], { encoding: "utf8" })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /task_update/)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("without the pointer file the note still names the script by its place in the plugin folder, and a card under desks/<alias> names --person", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    rmSync(path.join(root, ".git", "hooks", RECOVERY_POINTER_NAME))
    mkdirSync(path.join(root, "desks", "ari", "greenhouse", "pump"), { recursive: true })
    writeFileSync(path.join(root, "desks", "ari", "greenhouse", "pump", "task.md"), CARD)
    const shown = commitAll(root)
    const command = shown.stderr.split("\n").find((line) => line.includes("local-recovery.js"))
    assert.match(command, /<Desk plugin folder>\/mcp\/scripts\/local-recovery\.js/)
    assert.match(command, /"track":"greenhouse","slug":"pump"/)
    assert.match(command, /--person "ari"/)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a recovery pointer into a folder with no bootstrap.cjs (a source mirror) is ignored, so the note never names a script that cannot start a server", () => {
  const root = makeDesk()
  const mirror = path.join(root, "source-mirror")
  try {
    installCardGuard(root)
    mkdirSync(path.join(mirror, "scripts"), { recursive: true })
    const stale = path.join(mirror, "scripts", "local-recovery.js")
    writeFileSync(stale, "")
    writeFileSync(path.join(root, ".git", "hooks", RECOVERY_POINTER_NAME), `${stale}\n`)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    const shown = commitAll(root)
    const command = shown.stderr.split("\n").find((line) => line.includes("local-recovery.js"))
    assert.ok(!command.includes(mirror), "the mirror script is not named")
    assert.match(command, /<Desk plugin folder>\/mcp\/scripts\/local-recovery\.js/)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a commit with no card change, or with a change to the card's other files, passes", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(path.join(root, "README.md"), "changed\n")
    writeFileSync(path.join(root, "greenhouse", "watering-api", "notes.md"), "notes\n")
    quiet(commitAll(root))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a new card, a card under desks/<alias>, and a rename that edits the card get a note; an archive move and a pure rename do not", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    mkdirSync(path.join(root, "greenhouse", "new-job"), { recursive: true })
    writeFileSync(path.join(root, "greenhouse", "new-job", "task.md"), CARD)
    noted(commitAll(root), "a card born in a hand commit")
    undo(root)

    mkdirSync(path.join(root, "desks", "ari", "garden", "planting"), { recursive: true })
    writeFileSync(path.join(root, "desks", "ari", "garden", "planting", "task.md"), CARD)
    noted(commitAll(root), "a card under desks/<alias>")
    undo(root)

    // A pure rename of the card's folder.
    assert.equal(sh(root, ["mv", "greenhouse/watering-api", "greenhouse/watering-api-2"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "rename"]), "R100 passes")

    // A rename that also edits the card.
    assert.equal(sh(root, ["mv", "greenhouse/watering-api-2", "greenhouse/watering-api-3"]).status, 0)
    writeFileSync(path.join(root, "greenhouse", "watering-api-3", "task.md"), `${CARD}more\n`)
    noted(commitAll(root), "R<100 is a change")
    undo(root)
    assert.equal(sh(root, ["mv", "greenhouse/watering-api-2", "greenhouse/watering-api-3"]).status, 0)

    // Moving the card into the archive.
    mkdirSync(path.join(root, "greenhouse", "_archive"), { recursive: true })
    assert.equal(sh(root, ["mv", "greenhouse/watering-api-3", "greenhouse/_archive/watering-api-3"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "archive"]), "an archive move passes")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("deleting a card passes", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    removeTreeSync(path.join(root, "greenhouse", "watering-api"))
    quiet(commitAll(root))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("Desk's own commit path (commitPaths) sets the marker, so a card it commits passes the hook", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    assert.equal(sh(root, ["add", "--", "greenhouse/watering-api/task.md"]).status, 0)
    const result = commitPaths(root, ["greenhouse/watering-api/task.md"], "task_update: greenhouse/watering-api", spawnSync)
    assert.equal(result.ok, true, result.stderr)
    assert.match(sh(root, ["log", "-1", "--format=%s"]).stdout, /task_update: greenhouse\/watering-api/)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a partial commit (git commit -- <paths>) is judged by what it commits, not by other staged work", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(path.join(root, "README.md"), "changed\n")
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    const partial = sh(root, ["commit", "-q", "-m", "readme only", "--", "README.md"])
    quiet(partial)
    assert.equal(sh(root, ["status", "--porcelain"]).stdout.trim(), "M  greenhouse/watering-api/task.md", "the card stays staged")
    noted(sh(root, ["commit", "-q", "-m", "card", "--", "greenhouse/watering-api/task.md"]))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a repository that is not a desk is not guarded by a shared hook", () => {
  const root = makeDesk({ withMarkers: false })
  try {
    writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), hookScript(), { mode: 0o755 })
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    quiet(commitAll(root), "no _meta folder: not a desk")
    mkdirSync(path.join(root, "_meta"))
    writeFileSync(path.join(root, "_meta", "x.md"), "x\n")
    writeFileSync(cardPath(root), CARD)
    quiet(commitAll(root), "_meta without _archive or desks: not a desk")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a hook that was there before is kept as pre-commit.desk-chained and runs after Desk's check, with git's arguments", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    const log = path.join(root, "..", `chain-${path.basename(root)}.log`)
    writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\necho "ran $@" >> "${log}"\n[ -f "${log}.fail" ] && exit 1\nexit 0\n`, { mode: 0o755 })
    const result = installCardGuard(root)
    assert.equal(result.state, "installed")
    assert.equal(result.chained, true)
    assert.equal(existsSync(path.join(hooks, CHAINED_NAME)), true)
    assert.equal(readFileSync(path.join(hooks, "pre-commit"), "utf8"), hookScript())
    assert.equal(installCardGuard(root).state, "current", "the second install does not chain Desk's own hook")

    writeFileSync(path.join(root, "README.md"), "changed\n")
    quiet(commitAll(root))
    assert.match(readFileSync(log, "utf8"), /^ran/)

    writeFileSync(`${log}.fail`, "")
    writeFileSync(path.join(root, "README.md"), "changed again\n")
    assert.notEqual(commitAll(root).status, 0, "the chained hook's own refusal still stops the commit")
    rmSync(`${log}.fail`)
    rmSync(log)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    noted(commitAll(root), "a hand card change")
    assert.match(readFileSync(log, "utf8"), /^ran/, "the chained hook still runs after the note")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a foreign tool that rewrites pre-commit later (husky regeneration) replaces the stale chained hook, keeps a backup and the guard goes back in front", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho first\nexit 0\n", { mode: 0o755 })
    assert.equal(installCardGuard(root).state, "installed")
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho second\nexit 0\n", { mode: 0o755 })
    const result = installCardGuard(root)
    assert.equal(result.state, "installed")
    assert.equal(result.chained, true)
    assert.equal(readFileSync(path.join(hooks, "pre-commit"), "utf8"), hookScript())
    assert.match(readFileSync(path.join(hooks, CHAINED_NAME), "utf8"), /second/)
    const backups = readdirSync(hooks).filter((name) => name.startsWith(`${CHAINED_NAME}.bak-`))
    assert.equal(backups.length, 1)
    assert.match(readFileSync(path.join(hooks, backups[0]), "utf8"), /first/)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    noted(commitAll(root))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("the pre-commit framework moving Desk's hook to pre-commit.legacy does not loop: the install leaves it, and a commit terminates", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    installCardGuard(root)
    // `pre-commit install` moves the hook it finds to pre-commit.legacy and writes its own, which runs the legacy hook first.
    renameSync(path.join(hooks, "pre-commit"), path.join(hooks, "pre-commit.legacy"))
    const log = path.join(root, "..", `fw-${path.basename(root)}.log`)
    writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/sh\necho framework >> "${log}"\nlegacy="$(dirname "$0")/pre-commit.legacy"\n[ -x "$legacy" ] && { "$legacy" "$@" || exit $?; }\nexit 0\n`, { mode: 0o755 })
    assert.deepEqual(installCardGuard(root), { state: "current", path: path.join(hooks, "pre-commit.legacy"), via: "legacy" })
    writeFileSync(path.join(root, "README.md"), "changed\n")
    quiet(commitAll(root))
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    noted(commitAll(root), "the note still shows through the framework")
    // The worst case: the framework hook sits at pre-commit.desk-chained under Desk's hook, which runs it, which runs Desk's hook again.
    writeFileSync(path.join(hooks, CHAINED_NAME), readFileSync(path.join(hooks, "pre-commit"), "utf8").replace("pre-commit.legacy", "pre-commit"), { mode: 0o755 })
    writeFileSync(path.join(hooks, "pre-commit"), hookScript(), { mode: 0o755 })
    writeFileSync(cardPath(root), CARD)
    writeFileSync(path.join(root, "README.md"), "changed twice\n")
    noted(commitAll(root), "re-entry exits 0 with the note rather than looping")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a chained file that carries the Desk marker is never run", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    installCardGuard(root)
    const log = path.join(root, "..", `marker-${path.basename(root)}.log`)
    writeFileSync(path.join(hooks, CHAINED_NAME), `#!/bin/sh\n${HOOK_MARKER} v1\necho ran >> "${log}"\nexit 1\n`, { mode: 0o755 })
    writeFileSync(path.join(root, "README.md"), "changed\n")
    quiet(commitAll(root))
    assert.equal(existsSync(log), false)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a merge, cherry-pick or revert in progress passes: resolving a card conflict is a git operation", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    sh(root, ["checkout", "-q", "-b", "other"])
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    quiet(commitAll(root, "other side", { [TOOL_COMMIT_ENV]: "1" }))
    sh(root, ["checkout", "-q", "main"])
    writeFileSync(cardPath(root), CARD.replace("processing", "paused"))
    quiet(commitAll(root, "main side", { [TOOL_COMMIT_ENV]: "1" }))
    assert.notEqual(sh(root, ["merge", "other", "-m", "merge"]).status, 0, "the merge conflicts on the card")
    writeFileSync(cardPath(root), CARD)
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "resolve"]), "no marker needed to resolve")
    // A plain card edit after the merge gets the note again.
    writeFileSync(cardPath(root), CARD.replace("processing", "blocked"))
    noted(commitAll(root))
    // Cherry-pick of the same conflicting change.
    sh(root, ["reset", "-q", "--hard"])
    const picked = sh(root, ["cherry-pick", "other"])
    if (picked.status !== 0) {
      writeFileSync(cardPath(root), CARD)
      assert.equal(sh(root, ["add", "-A"]).status, 0)
      assert.equal(sh(root, ["-c", "core.editor=true", "cherry-pick", "--continue"]).status, 0)
    }
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a card whose staged frontmatter does not parse can be repaired by hand; the note names task_update and never the override", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(cardPath(root), "title: x\nstatus: processing\nno fence\n")
    quiet(commitAll(root, "corrupt", { [TOOL_COMMIT_ENV]: "1" }))
    writeFileSync(cardPath(root), "---\ntitle: [unclosed\n")
    quiet(commitAll(root, "still corrupt"), "an unclosed fence is unreadable, so it passes")
    writeFileSync(cardPath(root), "---\r\ntitle: x\r\nstatus: processing\r\n---\r\nbody\r\n")
    const note = noted(commitAll(root, "crlf card"), "a CRLF card that parses")
    assert.doesNotMatch(note, /DESK_TOOL_COMMIT/, "the note never tells an agent about the override")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

for (const [label, failure] of [
  ["times out", { status: null, signal: "SIGTERM", stdout: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }],
  ["fails with partial output", { status: 128, stdout: ".githooks/pre-commit\n", stderr: "index unavailable" }],
  ["reports a spawn error", { status: 0, stdout: "", error: new Error("cannot start git") }],
]) {
  test(`card guard leaves all hooks untouched when ls-files ${label}`, () => {
    const root = makeDesk()
    try {
      const hooks = path.join(root, ".githooks")
      mkdirSync(hooks)
      for (const name of ["pre-commit", "pre-push"]) writeFileSync(path.join(hooks, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      assert.equal(sh(root, ["config", "core.hooksPath", ".githooks"]).status, 0)
      assert.equal(sh(root, ["add", ".githooks"]).status, 0)
      const snapshot = (dir) => readdirSync(dir).sort().map((name) => {
        const file = path.join(dir, name)
        const stat = statSync(file)
        return [name, readFileSync(file, "utf8"), stat.mode, stat.mtimeMs]
      })
      const before = snapshot(hooks)
      const commonBefore = snapshot(path.join(root, ".git", "hooks"))
      const config = readFileSync(path.join(root, ".git", "config"), "utf8")
      const spawnGit = (cmd, args, opts) => args.includes("ls-files") ? failure : spawnSync(cmd, args, opts)
      const result = installCardGuard(root, { spawnGit })
      assert.equal(result.state, "failed")
      assert.match(result.reason, /git ls-files.*Desk left it alone.*Run git ls-files/u)
      assert.ok(result.reason.includes(failure.error?.message || failure.stderr))
      assert.deepEqual(snapshot(hooks), before)
      assert.deepEqual(snapshot(path.join(root, ".git", "hooks")), commonBefore)
      assert.equal(readFileSync(path.join(root, ".git", "config"), "utf8"), config)
    } finally {
      removeWithRetry(root, { recursive: true, force: true })
    }
  })
}

test("a core.hooksPath that holds tracked files is left alone with an inactive common push guard and a remedy", () => {
  const root = makeDesk()
  try {
    assert.equal(sh(root, ["config", "core.hooksPath", ".githooks"]).status, 0)
    mkdirSync(path.join(root, ".githooks"), { recursive: true })
    writeFileSync(path.join(root, ".githooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "hooks", "--no-verify"]))
    const result = installCardGuard(root)
    assert.equal(result.state, "tracked")
    assert.doesNotMatch(result.remedy, /DESK_TOOL_COMMIT/)
    assert.match(result.remedy, /hookScript\(\)/)
    assert.match(result.remedy, /installed but inactive/u)
    assert.equal(readFileSync(result.pushPath, "utf8"), prePushHookScript())
    const mtime = statSync(result.pushPath).mtimeMs
    assert.equal(installCardGuard(root).pushPath, result.pushPath)
    assert.equal(statSync(result.pushPath).mtimeMs, mtime)
    assert.equal(readFileSync(path.join(root, ".githooks", "pre-commit"), "utf8"), "#!/bin/sh\nexit 0\n")
    assert.equal(sh(root, ["status", "--porcelain"]).stdout, "")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a tracked pre-push can delegate to the common card guard without losing either hook's input or failures", () => {
  const { root, remote } = makeDeskWithRemote()
  try {
    const hooks = path.join(root, ".githooks")
    mkdirSync(hooks)
    writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh
input=$(cat)
printf '%s\\n' "$@" > tracked-args.log
printf '%s\\n' "$input" > tracked-input.log
[ ! -f refuse-tracked ] || exit 7
printf '%s\\n' "$input" | "$(git rev-parse --git-common-dir)/hooks/pre-push" "$@"
`, { mode: 0o755 })
    const commonPush = path.join(root, ".git", "hooks", "pre-push")
    writeFileSync(commonPush, `#!/bin/sh
printf '%s\\n' "$@" > common-args.log
cat > common-input.log
[ ! -f refuse-common ] || exit 9
`, { mode: 0o755 })
    assert.equal(sh(root, ["config", "core.hooksPath", ".githooks"]).status, 0)
    quiet(commitAll(root, "repository push hook"))
    const trackedBefore = readFileSync(path.join(hooks, "pre-push"), "utf8")
    assert.equal(installCardGuard(root).state, "tracked")
    writeFileSync(cardPath(root), CARD.replace("processing", "done"))
    quiet(commitAll(root, "done without evidence", { [TOOL_COMMIT_ENV]: "1" }))
    noted(sh(root, ["push", "origin", "main"]))
    assert.equal(readFileSync(path.join(root, "tracked-args.log"), "utf8"), readFileSync(path.join(root, "common-args.log"), "utf8"))
    assert.equal(readFileSync(path.join(root, "tracked-input.log"), "utf8"), readFileSync(path.join(root, "common-input.log"), "utf8"))
    assert.match(readFileSync(path.join(root, "common-input.log"), "utf8"), /refs\/heads\/main/u)
    writeFileSync(path.join(root, "README.md"), "more\n")
    quiet(sh(root, ["add", "README.md"]))
    quiet(sh(root, ["commit", "-q", "-m", "more"]))
    const remoteBefore = sh(remote, ["rev-parse", "main"]).stdout
    for (const flag of ["refuse-tracked", "refuse-common"]) {
      writeFileSync(path.join(root, flag), "")
      assert.notEqual(sh(root, ["push", "origin", "main"]).status, 0)
      assert.equal(sh(remote, ["rev-parse", "main"]).stdout, remoteBefore)
      rmSync(path.join(root, flag))
    }
    assert.equal(readFileSync(path.join(hooks, "pre-push"), "utf8"), trackedBefore)
    assert.equal(uninstallCardGuard(root).state, "removed")
    assert.match(readFileSync(commonPush, "utf8"), /refuse-common/u)
    assert.equal(readFileSync(path.join(hooks, "pre-push"), "utf8"), trackedBefore)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
    removeWithRetry(remote, { recursive: true, force: true })
  }
})

test("a failed tracking check on the common push guard also leaves both hook folders alone", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".githooks")
    mkdirSync(hooks)
    writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n")
    assert.equal(sh(root, ["add", ".githooks"]).status, 0)
    assert.equal(sh(root, ["config", "core.hooksPath", ".githooks"]).status, 0)
    const spawnGit = (cmd, args, opts) => args.includes("ls-files") && args.at(-1) === path.join(root, ".git", "hooks")
      ? { status: null, stdout: "", error: new Error("ETIMEDOUT") }
      : spawnSync(cmd, args, opts)
    assert.equal(installCardGuard(root, { spawnGit }).state, "failed")
    assert.equal(existsSync(path.join(root, ".git", "hooks", "pre-push")), false)
    assert.deepEqual(readdirSync(hooks), ["pre-push"])
    assert.equal(readFileSync(path.join(hooks, "pre-push"), "utf8"), "#!/bin/sh\nexit 0\n")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a common hooks directory alias cannot bypass protection for tracked hooks", () => {
  const root = makeDesk()
  try {
    for (const name of [".githooks", ".teamhooks"]) {
      mkdirSync(path.join(root, name))
      writeFileSync(path.join(root, name, "pre-push"), "#!/bin/sh\nexit 0\n")
    }
    assert.equal(sh(root, ["add", ".githooks", ".teamhooks"]).status, 0)
    assert.equal(sh(root, ["config", "core.hooksPath", ".githooks"]).status, 0)
    const common = path.join(root, ".git", "hooks")
    removeWithRetry(common, { recursive: true, force: true })
    symlinkSync(path.join(root, ".teamhooks"), common, process.platform === "win32" ? "junction" : "dir")
    const before = statSync(path.join(root, ".teamhooks", "pre-push")).mtimeMs
    for (const operation of [installCardGuard, uninstallCardGuard]) {
      const result = operation(root)
      assert.equal(result.state, "failed")
      assert.match(result.reason, /common hooks folder holds tracked files/u)
      assert.deepEqual(readdirSync(common), ["pre-push"])
      assert.equal(readFileSync(path.join(common, "pre-push"), "utf8"), "#!/bin/sh\nexit 0\n")
      assert.equal(statSync(path.join(common, "pre-push")).mtimeMs, before)
    }
    assert.equal(installSessionTrailerHooks(root).state, "tracked")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("both installers check shared hooks from the owning repository in a linked worktree", () => {
  const root = makeDesk()
  const linked = `${root}-linked`
  try {
    assert.equal(sh(root, ["worktree", "add", "-q", "-b", "linked", linked]).status, 0)
    assert.equal(installCardGuard(linked).state, "installed")
    assert.equal(installSessionTrailerHooks(linked).state, "ok")
    const hooks = path.join(linked, ".githooks")
    mkdirSync(hooks)
    writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n")
    assert.equal(sh(linked, ["add", ".githooks"]).status, 0)
    assert.equal(sh(linked, ["config", "core.hooksPath", ".githooks"]).status, 0)
    const result = installCardGuard(linked)
    assert.equal(result.state, "tracked")
    assert.equal(result.pushPath, path.join(root, ".git", "hooks", "pre-push"))
    assert.equal(installSessionTrailerHooks(linked).state, "tracked")
    assert.deepEqual(readdirSync(hooks), ["pre-push"])
    assert.equal(readFileSync(path.join(hooks, "pre-push"), "utf8"), "#!/bin/sh\nexit 0\n")
    const teamHooks = path.join(root, ".teamhooks")
    mkdirSync(teamHooks)
    writeFileSync(path.join(teamHooks, "pre-push"), "#!/bin/sh\nexit 0\n")
    assert.equal(sh(root, ["add", ".teamhooks"]).status, 0)
    assert.equal(sh(linked, ["ls-files", "--", ".teamhooks"]).stdout, "", "the owning worktree's index, not the linked index, protects its hooks")
    const common = path.join(root, ".git", "hooks")
    removeWithRetry(common, { recursive: true, force: true })
    symlinkSync(teamHooks, common, process.platform === "win32" ? "junction" : "dir")
    assert.equal(installCardGuard(linked).state, "failed")
    assert.equal(uninstallCardGuard(linked).state, "failed")
    assert.deepEqual(readdirSync(teamHooks), ["pre-push"])
    assert.equal(readFileSync(path.join(teamHooks, "pre-push"), "utf8"), "#!/bin/sh\nexit 0\n")
  } finally {
    removeWithRetry(linked, { recursive: true, force: true })
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("uninstallCardGuard removes Desk's hook and puts a chained hook back; absent and failed states", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    assert.equal(uninstallCardGuard(root).state, "absent")
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    assert.equal(uninstallCardGuard(root).state, "absent", "a foreign hook is not Desk's to remove")
    installCardGuard(root)
    assert.equal(uninstallCardGuard(root).state, "removed")
    assert.equal(readFileSync(path.join(hooks, "pre-commit"), "utf8"), "#!/bin/sh\nexit 0\n")
    assert.equal(existsSync(path.join(hooks, CHAINED_NAME)), false)
    installCardGuard(root)
    rmSync(path.join(hooks, CHAINED_NAME), { force: true })
    assert.equal(uninstallCardGuard(root).state, "removed")
    assert.equal(existsSync(path.join(hooks, "pre-commit")), false)
    const plain = realpathSync(mkdtempSync(path.join(tmpdir(), "card-guard-plain-")))
    try {
      assert.equal(uninstallCardGuard(plain).state, "absent")
    } finally {
      removeTreeSync(plain)
    }
    assert.equal(uninstallCardGuard(root, { spawnGit: () => { throw new Error("boom") } }).state, "failed")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("the hook text uses LF endings, and an installed copy with CRLF endings is rewritten", () => {
  const root = makeDesk()
  try {
    assert.equal(hookScript().includes("\r"), false)
    installCardGuard(root)
    const file = path.join(root, ".git", "hooks", "pre-commit")
    writeFileSync(file, hookScript().replace(/\n/gu, "\r\n"), { mode: 0o755 })
    assert.equal(installCardGuard(root).state, "updated")
    assert.equal(readFileSync(file, "utf8"), hookScript())
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a path with spaces or non-ASCII characters in a card folder is guarded", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    mkdirSync(path.join(root, "caf\u00e9 track", "my-task"), { recursive: true })
    writeFileSync(path.join(root, "caf\u00e9 track", "my-task", "task.md"), CARD)
    noted(commitAll(root))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a symlinked foreign hook is chained too", () => {
  const root = makeDesk()
  try {
    const hooks = path.join(root, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, "real-hook"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    symlinkSync("real-hook", path.join(hooks, "pre-commit"))
    const result = installCardGuard(root)
    assert.equal(result.state, "installed")
    assert.equal(lstatSync(path.join(hooks, CHAINED_NAME)).isSymbolicLink(), true)
    assert.equal(lstatSync(path.join(hooks, "pre-commit")).isSymbolicLink(), false)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("a core.hooksPath is respected: the hook goes there, and .git/hooks is left alone", () => {
  const root = makeDesk()
  try {
    assert.equal(sh(root, ["config", "core.hooksPath", ".githooks"]).status, 0)
    const result = installCardGuard(root)
    assert.equal(result.state, "installed")
    assert.equal(result.path, path.join(root, ".githooks", "pre-commit"))
    assert.equal(existsSync(path.join(root, ".git", "hooks", "pre-commit")), false)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    noted(commitAll(root))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("the deliberate override is out of scope: the marker or --no-verify lets a hand commit through", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    writeFileSync(cardPath(root), CARD.replace("processing", "validating"))
    quiet(commitAll(root, "override", { [TOOL_COMMIT_ENV]: "1" }))
    writeFileSync(cardPath(root), CARD)
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "skip", "--no-verify"]))
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("install skips a folder that is not a git repository, or not the top of one, and never throws", () => {
  const plain = realpathSync(mkdtempSync(path.join(tmpdir(), "card-guard-plain-")))
  try {
    assert.deepEqual(installCardGuard(plain), { state: "skipped", reason: "not a git repository" })
    const repo = makeDesk()
    try {
      mkdirSync(path.join(repo, "inner"))
      assert.equal(installCardGuard(path.join(repo, "inner")).state, "skipped")
    } finally {
      removeTreeSync(repo)
    }
  } finally {
    removeTreeSync(plain)
  }
})

test("install reports a failure when git cannot say where hooks live, or the hooks folder cannot be written", () => {
  const root = makeDesk()
  try {
    const fake = (answers) => (cmd, args) => {
      const key = args.slice(2).join(" ")
      return answers[key] ?? { status: 1, stdout: "", stderr: "" }
    }
    const top = { status: 0, stdout: `${root}\n`, stderr: "" }
    assert.deepEqual(installCardGuard(root, { spawnGit: fake({ "rev-parse --show-toplevel": top }) }), { state: "failed", reason: "git did not say where its hooks live" })
    assert.deepEqual(installCardGuard(root, { spawnGit: fake({ "rev-parse --show-toplevel": top, "rev-parse --git-path hooks": { status: 0, stdout: "\n", stderr: "" } }) }), { state: "failed", reason: "git did not say where its hooks live" })
    // The hooks path is a file, so the folder cannot be made.
    writeFileSync(path.join(root, "blocker"), "x")
    const blocked = installCardGuard(root, { spawnGit: fake({ "rev-parse --show-toplevel": top, "rev-parse --git-path hooks": { status: 0, stdout: "blocker/hooks\n", stderr: "" } }) })
    assert.equal(blocked.state, "failed")
    assert.equal(typeof blocked.reason, "string")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

test("install treats a top-level it cannot resolve as different from the desk", () => {
  const root = makeDesk()
  try {
    const gone = path.join(root, "not-there")
    const result = installCardGuard(root, { spawnGit: () => ({ status: 0, stdout: `${gone}\n`, stderr: "" }) })
    assert.equal(result.state, "skipped")
    const same = installCardGuard(gone, { spawnGit: () => ({ status: 0, stdout: `${gone}\n`, stderr: "" }) })
    assert.notEqual(same.state, "skipped", "unresolvable paths compare as written")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

// ── #2680: done-evidence pre-commit & pre-push guards ────────────────────────

const CARD_DONE_NO_EVIDENCE = "---\ntitle: x\nstatus: done\n---\n\nbody\n"
const CARD_DONE_WITH_EVIDENCE = "---\ntitle: x\nstatus: done\nevidence:\n  kind: pr\n  ref: https://github.com/org/repo/pull/1\n  recorded_at: '2026-12-14T22:00:00Z'\n---\n\nbody\n"

test("isCardPath and cardCounterpartPath classify live and archived task cards and pair counterparts", () => {
  assert.equal(isCardPath("greenhouse/watering-api/task.md"), true)
  assert.equal(isCardPath("greenhouse/_archive/watering-api/task.md"), true)
  assert.equal(isCardPath("desks/ari/greenhouse/watering-api/task.md"), true)
  assert.equal(isCardPath("desks/ari/greenhouse/_archive/watering-api/task.md"), true)
  assert.equal(isCardPath("greenhouse/other/watering-api/task.md"), false)
  assert.equal(isCardPath("_meta/x/task.md"), false)
  assert.equal(isCardPath("greenhouse/watering-api/notes.md"), false)
  assert.equal(isCardPath("task.md"), false)

  assert.equal(cardCounterpartPath("Greenhouse/Watering-API/task.md"), "Greenhouse/_archive/Watering-API/task.md")
  assert.equal(cardCounterpartPath("Greenhouse/_archive/Watering-API/task.md"), "Greenhouse/Watering-API/task.md")
  assert.equal(cardCounterpartPath("desks/ari/greenhouse/watering-api/task.md"), "desks/ari/greenhouse/_archive/watering-api/task.md")
  assert.equal(cardCounterpartPath("desks/ari/greenhouse/_archive/watering-api/task.md"), "desks/ari/greenhouse/watering-api/task.md")
  assert.equal(cardCounterpartPath("README.md"), null)
  assert.equal(cardCounterpartPath("_meta/a/task.md"), null)
})

test("cardDoneEvidenceState parses YAML frontmatter shapes consistently with DONE_EVIDENCE_AWK", () => {
  assert.equal(cardDoneEvidenceState("no fence\n"), "not_done")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\n"), "not_done")
  assert.equal(cardDoneEvidenceState("---\n---\n"), "not_done")
  assert.equal(cardDoneEvidenceState("---\nstatus: processing\n---\n"), "not_done")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\r\nstatus: \"done\" # comment\r\n---\r\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: 'done'\nevidence: null\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: ~\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: \"\"\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: ''\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: {}\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: []\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { kind: pr, ref: \"\" }\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { kind: pr }\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: [null, \"\"]\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: # comment only\n  # indented comment\n  kind: pr\n  ref: \"\"\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence:\n  kind: pr\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: # unclosed\n  - null\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { broken\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: [ broken\n---\n"), "done_without_evidence")

  assert.equal(cardDoneEvidenceState(CARD_DONE_WITH_EVIDENCE), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: https://example.com/proof # note\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: \"escaped \\\"quote\\\" # hash\"\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: 'it''s proved'\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: \"unclosed quote\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { kind: pr, ref: \"https://github.com/o/r/pull/1#c\", note: \"a, \\\"b\\\"\" } # tail\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { kind: pr, ref: 'it''s/ok', bare }\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { url: \"https://example.com/1\" }\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: [\"https://example.com/1\", 'it''s', \"a\\\"\"] # comment\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence:\n  kind: pr\n  ref:\n    https://github.com/o/r/pull/2\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence:\n  - https://example.com/1\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence:\n  custom: proof\n  continued text\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence:\n  ref: # wrapped after comment\n    https://example.com/wrapped\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: \"# not a comment\"\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: # bare comment\nupdated: 2026-12-14\n---\n"), "done_without_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: # empty\n---\n"), "not_done")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { kind: pr, ref: 'a''b' }\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence: { kind: pr, ref: \"x\", }\n---\n"), "done_with_evidence")
  assert.equal(cardDoneEvidenceState("---\nstatus: done\nevidence:\n  ref:\n    null\n---\n"), "done_without_evidence")
})

test("pre-commit shows a note for moving a task card to status: done without evidence even with DESK_TOOL_COMMIT=1, and stays quiet for evidence and legacy already-done cards", () => {
  const root = makeDesk()
  try {
    installCardGuard(root)
    // Out-of-band edit to status: done without evidence -> note with and without DESK_TOOL_COMMIT=1.
    writeFileSync(cardPath(root), CARD_DONE_NO_EVIDENCE)
    const raw = noted(commitAll(root, "heartbeat done"))
    assert.match(raw, /status: done without evidence/)
    assert.match(raw, /frontmatter: \{ evidence:/)
    assert.match(raw, /greenhouse\/watering-api\/task\.md/)
    assert.doesNotMatch(raw, /changes a task card by hand/, "one note, not two saying the same thing")
    assert.doesNotMatch(raw, /DESK_TOOL_COMMIT/)
    undo(root)

    writeFileSync(cardPath(root), CARD_DONE_NO_EVIDENCE)
    assert.match(noted(commitAll(root, "swept done", { [TOOL_COMMIT_ENV]: "1" })), /status: done without evidence/)
    undo(root)

    // Empty evidence mapping gets it too.
    writeFileSync(cardPath(root), "---\ntitle: x\nstatus: done\nevidence:\n  kind: pr\n  ref: ''\n---\n\nbody\n")
    noted(commitAll(root, "empty ref", { [TOOL_COMMIT_ENV]: "1" }))
    undo(root)

    // Valid evidence with DESK_TOOL_COMMIT=1 succeeds (including CRLF).
    writeFileSync(cardPath(root), CARD_DONE_WITH_EVIDENCE.replace(/\n/gu, "\r\n"))
    const okWithEvidence = commitAll(root, "close with evidence", { [TOOL_COMMIT_ENV]: "1" })
    quiet(okWithEvidence)

    // Legacy already-done card (committed without evidence via --no-verify) can still be updated and archived with DESK_TOOL_COMMIT=1.
    mkdirSync(path.join(root, "greenhouse", "legacy-done"), { recursive: true })
    const legacy = path.join(root, "greenhouse", "legacy-done", "task.md")
    writeFileSync(legacy, CARD_DONE_NO_EVIDENCE)
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "seed legacy", "--no-verify"]))

    writeFileSync(legacy, `${CARD_DONE_NO_EVIDENCE}follow-up note\n`)
    quiet(commitAll(root, "edit legacy done", { [TOOL_COMMIT_ENV]: "1" }))

    // Archiving a legacy done card even with heavy body edits (breaking git -M similarity -> D + A) passes via counterpart lookup.
    mkdirSync(path.join(root, "greenhouse", "_archive", "legacy-done"), { recursive: true })
    rmSync(legacy)
    writeFileSync(path.join(root, "greenhouse", "_archive", "legacy-done", "task.md"), `${CARD_DONE_NO_EVIDENCE}${"relinked ".repeat(60)}\n`)
    quiet(commitAll(root, "archive legacy done", { [TOOL_COMMIT_ENV]: "1" }))

    // Directly adding a new archived card as status: done without evidence gets it too.
    mkdirSync(path.join(root, "greenhouse", "_archive", "fake-archived"), { recursive: true })
    writeFileSync(path.join(root, "greenhouse", "_archive", "fake-archived", "task.md"), CARD_DONE_NO_EVIDENCE)
    const archived = commitAll(root, "fake archive", { [TOOL_COMMIT_ENV]: "1" })
    assert.equal(archived.status, 0)
    assert.match(archived.stderr, /Add the evidence with task_update/)
    assert.doesNotMatch(archived.stderr, /by hand/)

    // A commit that also edits another card by hand names both, each once.
    mkdirSync(path.join(root, "greenhouse", "other"), { recursive: true })
    writeFileSync(path.join(root, "greenhouse", "other", "task.md"), CARD)
    writeFileSync(cardPath(root), CARD)
    quiet(commitAll(root, "reopen", { [TOOL_COMMIT_ENV]: "1" }))
    writeFileSync(cardPath(root), CARD_DONE_NO_EVIDENCE)
    writeFileSync(path.join(root, "greenhouse", "other", "task.md"), `${CARD}more\n`)
    const both = noted(commitAll(root, "two cards"))
    assert.match(both, /without evidence:\n  greenhouse\/watering-api\/task\.md\n/)
    assert.match(both, /changes a task card by hand[^\n]*\n  greenhouse\/other\/task\.md\n/)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
  }
})

function makeDeskWithRemote() {
  const root = makeDesk()
  const remote = realpathSync(mkdtempSync(path.join(tmpdir(), "card-guard-remote-")))
  assert.equal(sh(remote, ["init", "-q", "--bare", "-b", "main"]).status, 0)
  assert.equal(sh(root, ["remote", "add", "origin", remote]).status, 0)
  quiet(sh(root, ["push", "-q", "-u", "origin", "main"]))
  installCardGuard(root)
  return { root, remote }
}

test("pre-push shows a note for --no-verify commits that move a card to status: done without evidence, and stays quiet for evidence, legacy done, renames, and deletes", () => {
  const { root, remote } = makeDeskWithRemote()
  try {
    // 1. Out-of-band --no-verify commit moving card to status: done without evidence -> pre-push note.
    writeFileSync(cardPath(root), CARD_DONE_NO_EVIDENCE)
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "bypass commit", "--no-verify"]))
    const before = sh(root, ["rev-parse", "origin/main"]).stdout.trim()
    // The bare remote is put back after each push, so the next one carries the same commit again.
    const putBack = () => {
      assert.equal(sh(remote, ["update-ref", "refs/heads/main", before]).status, 0)
      sh(remote, ["update-ref", "-d", "refs/heads/bad-branch"])
      assert.equal(sh(root, ["fetch", "-q", "--prune", "origin"]).status, 0)
    }
    const pushed = noted(sh(root, ["push", "origin", "main"]))
    assert.match(pushed, /status: done without evidence/)
    assert.match(pushed, /greenhouse\/watering-api\/task\.md/)
    putBack()

    // 2. Pushing a new branch carrying the bad commit (remote_sha = 0000...) gets it too.
    assert.equal(sh(root, ["checkout", "-q", "-b", "bad-branch"]).status, 0)
    assert.match(noted(sh(root, ["push", "origin", "bad-branch"])), /status: done without evidence/)
    putBack()

    // Pushing by raw path URL (unconfigured remote name) gets it too.
    assert.match(noted(sh(root, ["push", remote, "bad-branch"])), /status: done without evidence/)
    putBack()

    // Evidence added by a later commit in the same push leaves nothing to say.
    writeFileSync(cardPath(root), CARD_DONE_WITH_EVIDENCE)
    quiet(commitAll(root, "add the evidence", { [TOOL_COMMIT_ENV]: "1" }))
    quiet(sh(root, ["push", "origin", "bad-branch"]))
    putBack()

    // 3. Reset back, commit with valid evidence, and push -> allowed!
    assert.equal(sh(root, ["checkout", "-q", "main"]).status, 0)
    assert.equal(sh(root, ["branch", "-D", "bad-branch"]).status, 0)
    assert.equal(sh(root, ["reset", "-q", "--hard", "origin/main"]).status, 0)
    writeFileSync(cardPath(root), CARD_DONE_WITH_EVIDENCE)
    quiet(commitAll(root, "valid done", { [TOOL_COMMIT_ENV]: "1" }))
    const allowed = sh(root, ["push", "origin", "main"])
    quiet(allowed)

    // 4. Pushing a commit that edits or archives an already-committed legacy done card (no evidence) -> allowed!
    mkdirSync(path.join(root, "greenhouse", "legacy"), { recursive: true })
    const legacy = path.join(root, "greenhouse", "legacy", "task.md")
    writeFileSync(legacy, CARD_DONE_NO_EVIDENCE)
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "legacy seed", "--no-verify"]))
    quiet(sh(root, ["push", "-q", "--no-verify", "origin", "main"]))

    mkdirSync(path.join(root, "greenhouse", "_archive"), { recursive: true })
    assert.equal(sh(root, ["mv", "greenhouse/legacy", "greenhouse/_archive/legacy"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "archive legacy"]))
    quiet(sh(root, ["push", "origin", "main"]))

    // 5. Deleting a remote branch and pushing non-card commits both pass.
    assert.equal(sh(root, ["checkout", "-q", "-b", "temp-branch"]).status, 0)
    writeFileSync(path.join(root, "README.md"), "updated\n")
    quiet(commitAll(root, "readme edit"))
    quiet(sh(root, ["push", "origin", "temp-branch"]))
    quiet(sh(root, ["push", "origin", "--delete", "temp-branch"]))
    assert.equal(sh(root, ["checkout", "-q", "main"]).status, 0)

    // 6. Merge commit that introduces evidence-free done when neither parent was done -> note; merge of an already-done parent -> quiet.
    mkdirSync(path.join(root, "greenhouse", "merge-card"), { recursive: true })
    const mergeCard = path.join(root, "greenhouse", "merge-card", "task.md")
    writeFileSync(mergeCard, CARD)
    quiet(commitAll(root, "seed merge-card", { [TOOL_COMMIT_ENV]: "1" }))
    quiet(sh(root, ["push", "origin", "main"]))
    assert.equal(sh(root, ["checkout", "-q", "-b", "side-a"]).status, 0)
    writeFileSync(mergeCard, CARD.replace("processing", "validating"))
    quiet(commitAll(root, "side-a validating", { [TOOL_COMMIT_ENV]: "1" }))
    assert.equal(sh(root, ["checkout", "-q", "main"]).status, 0)
    writeFileSync(mergeCard, CARD.replace("processing", "paused"))
    quiet(commitAll(root, "main paused", { [TOOL_COMMIT_ENV]: "1" }))
    assert.notEqual(sh(root, ["merge", "side-a", "-m", "conflict"]).status, 0)
    writeFileSync(mergeCard, CARD_DONE_NO_EVIDENCE)
    assert.equal(sh(root, ["add", "-A"]).status, 0)
    quiet(sh(root, ["commit", "-q", "-m", "bad merge resolution"]))
    noted(sh(root, ["push", "origin", "main"]), "a merge that introduces evidence-free done")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
    removeWithRetry(remote, { recursive: true, force: true })
  }
})

test("pre-push after a merge of main checks only the commits the remote has on no branch, and still names a card one of them completes without evidence", () => {
  const { root, remote } = makeDeskWithRemote()
  try {
    const card = (name) => path.join(root, "greenhouse", name, "task.md")
    const commitCard = (name, text) => {
      mkdirSync(path.dirname(card(name)), { recursive: true })
      writeFileSync(card(name), text)
      assert.equal(sh(root, ["add", "-A"]).status, 0)
      assert.equal(sh(root, ["commit", "-q", "-m", name, "--no-verify"]).status, 0)
    }
    const trace = path.join(remote, "git-trace.log")
    // Pushes, and counts the commits the hook looked into: it asks for each one's parents once.
    const push = (branch) => {
      rmSync(trace, { force: true })
      const result = sh(root, ["push", "origin", branch], { GIT_TRACE: trace })
      assert.equal(result.status, 0, result.stderr)
      return { looked: readFileSync(trace, "utf8").match(/git rev-list --parents -n 1 /gu)?.length ?? 0, said: /without evidence/u.test(result.stderr) ? result.stderr : "" }
    }
    const checkout = (...args) => assert.equal(sh(root, ["checkout", "-q", ...args]).status, 0)
    const mainMovesOn = (round) => {
      checkout("main")
      for (const n of [1, 2, 3, 4]) commitCard(`main-${round}-${n}`, CARD_DONE_NO_EVIDENCE)
      assert.equal(sh(root, ["push", "-q", "--no-verify", "origin", "main"]).status, 0)
      checkout("mine")
    }

    checkout("-b", "mine")
    commitCard("own", CARD)
    assert.equal(push("mine").looked, 1, "a new branch")

    mainMovesOn("a")
    assert.equal(sh(root, ["merge", "-q", "--no-edit", "main"]).status, 0)
    assert.deepEqual(push("mine"), { looked: 1, said: "" }, "only the merge itself, not main's four")

    mainMovesOn("b")
    commitCard("own", CARD_DONE_NO_EVIDENCE)
    assert.equal(sh(root, ["merge", "-q", "--no-edit", "main"]).status, 0)
    const own = push("mine")
    assert.equal(own.looked, 2, "the branch's own commit and the merge")
    assert.match(own.said, /greenhouse\/own\/task\.md/u)
    assert.doesNotMatch(own.said, /main-/u)

    mainMovesOn("c")
    commitCard("by-merge", CARD)
    assert.equal(push("mine").looked, 1)
    assert.equal(sh(root, ["merge", "-q", "--no-commit", "--no-ff", "main"]).status, 0)
    commitCard("by-merge", CARD_DONE_NO_EVIDENCE)
    const byMerge = push("mine")
    assert.equal(byMerge.looked, 1)
    assert.match(byMerge.said, /greenhouse\/by-merge\/task\.md/u)
    assert.doesNotMatch(byMerge.said, /main-/u)
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
    removeWithRetry(remote, { recursive: true, force: true })
  }
})

test("pre-push installation chains foreign hooks, updates outdated hooks, interoperates with session-trailer without churn, and uninstalls cleanly", () => {
  const { root, remote } = makeDeskWithRemote()
  try {
    const hooks = path.join(root, ".git", "hooks")
    const prePush = path.join(hooks, "pre-push")
    const pushChained = path.join(hooks, PRE_PUSH_CHAINED_NAME)
    assert.equal(readFileSync(prePush, "utf8"), prePushHookScript())
    assert.equal(prePushHookScript().includes("\r"), false)

    // Upgrading an older pre-push hook while pre-commit is current returns "updated".
    writeFileSync(prePush, `#!/bin/sh\n${HOOK_MARKER} pre-push v0\nexit 0\n`, { mode: 0o755 })
    assert.equal(installCardGuard(root).state, "updated")
    assert.equal(readFileSync(prePush, "utf8"), prePushHookScript())

    // Foreign pre-push hook is chained and receives stdin + args; a second foreign rewrite rotates backup.
    uninstallCardGuard(root)
    const log = path.join(root, "..", `push-chain-${path.basename(root)}.log`)
    writeFileSync(prePush, `#!/bin/sh\ncat >> "${log}"\nexit 0\n`, { mode: 0o755 })
    assert.equal(installCardGuard(root).state, "installed")
    assert.equal(existsSync(pushChained), true)
    writeFileSync(path.join(root, "README.md"), "chained push\n")
    quiet(commitAll(root, "readme"))
    quiet(sh(root, ["push", "origin", "main"]))
    assert.match(readFileSync(log, "utf8"), /refs\/heads\/main/)
    rmSync(log)

    // A second foreign overwrite of pre-push backs up the previous chained hook.
    writeFileSync(prePush, "#!/bin/sh\n# foreign-2\nexit 0\n", { mode: 0o755 })
    assert.equal(installCardGuard(root).state, "updated")
    assert.equal(readdirSync(hooks).filter((name) => name.startsWith(`${PRE_PUSH_CHAINED_NAME}.bak-`)).length, 1)

    // Uninstall puts the foreign pre-push hook back.
    assert.equal(uninstallCardGuard(root).state, "removed")
    assert.match(readFileSync(prePush, "utf8"), /foreign-2/)
    assert.equal(existsSync(pushChained), false)
    rmSync(prePush)

    // Interop order 1: cardGuard -> sessionTrailer -> cardGuard -> sessionTrailer (zero backups, both stay active).
    assert.equal(installCardGuard(root).state, "installed")
    assert.equal(installSessionTrailerHooks(root).state, "ok")
    assert.equal(existsSync(pushChained), true)
    assert.equal(installCardGuard(root).state, "current")
    assert.equal(installSessionTrailerHooks(root).hooks[2].state, "current")
    // Outdated chained card-guard pre-push updates in place without churning.
    writeFileSync(pushChained, `#!/bin/sh\n${HOOK_MARKER} pre-push v0\nexit 0\n`, { mode: 0o755 })
    assert.equal(installCardGuard(root).state, "updated")
    assert.equal(readFileSync(pushChained, "utf8"), prePushHookScript())
    assert.equal(readdirSync(hooks).filter((name) => name.startsWith(`${PRE_PUSH_CHAINED_NAME}.bak-`)).length, 1, "no extra backup created")

    // Uninstall removes the chained card-guard pre-push while keeping session-trailer's pre-push intact.
    assert.equal(uninstallCardGuard(root).state, "removed")
    assert.equal(existsSync(pushChained), false)
    assert.match(readFileSync(prePush, "utf8"), /desk-session-trailer/)

    // Interop order 2: sessionTrailer already at pre-push -> cardGuard -> sessionTrailer -> cardGuard.
    assert.equal(installCardGuard(root).state, "installed")
    assert.equal(installSessionTrailerHooks(root).hooks[2].state, "current")
    assert.equal(installCardGuard(root).state, "current")
  } finally {
    removeWithRetry(root, { recursive: true, force: true })
    removeWithRetry(remote, { recursive: true, force: true })
  }
})
