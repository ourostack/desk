// Asking the hook again in a private copy writes nothing that the person's own repositories and files share with it (#4247).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { BEHIND, good, hookOn, put, status, unsavedRemote, work } from "./_hook_refused.js"

const windows = process.platform === "win32"
const inCopy = (desk, body) => `if [ "$(pwd -P)" != '${realpathSync(desk)}' ]; then\n${body}\nfi`

// The layout Git's own `git-new-workdir` makes: a Git folder whose parts are links into another repository's.
async function linkedInto(gitDir, names = ["config", "refs", "logs/refs", "objects", "info", "hooks", "packed-refs"]) {
  const outside = await mkTempRoot("desk-linked-git-")
  for (const name of names) {
    if (!existsSync(path.join(gitDir, name))) continue
    mkdirSync(path.dirname(path.join(outside, name)), { recursive: true })
    renameSync(path.join(gitDir, name), path.join(outside, name))
    symlinkSync(path.join(outside, name), path.join(gitDir, name))
  }
  return outside
}

const held = (dir) => [["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/stash"], ["stash", "list"], ["status", "--porcelain"]].map((args) => git(dir, args)).join("\n--\n")
const WRITES = "git branch by-hook\ngit tag by-hook\ngit config by.hook yes\necho edited >> notes/shared.md\ngit stash -q"

test("a Git folder made of links to another repository keeps its branches, settings and stash", { skip: windows }, async () => {
  for (const [end, lands] of [["exit 1", false], [BEHIND, true]]) {
    const { origin, desk, elsewhere } = await mkShared()
    await unsavedRemote(desk, elsewhere, "notes/remote.md")
    await good(desk)
    git(desk, ["restore", "--worktree", "notes/remote.md"])
    writeFileSync(path.join(desk, "notes", "shared.md"), "older\n")
    git(desk, ["stash", "-q"])
    rmSync(path.join(desk, "notes", "remote.md"))
    git(desk, ["branch", "kept"])
    git(desk, ["pack-refs", "--all"])
    const outside = await linkedInto(path.join(desk, ".git"))
    const hook = await hookOn(desk, `answer=0\n[ -f notes/remote.md ] || answer=1\n${inCopy(desk, WRITES)}\n${lands ? 'exit "$answer"' : end}`)
    const before = held(desk), settings = readFileSync(path.join(outside, "config"), "utf8")
    await work(desk)
    assert.ok(hook.runs() > 1, end)
    assert.equal(subjectsOnOrigin(origin).includes("mine"), lands, end)
    if (!lands) assert.equal(status(desk).reason, "hook_refused")
    if (!lands) assert.equal(held(desk), before)
    assert.equal(git(desk, ["stash", "list"]).trim().split("\n").length, 1, end)
    assert.equal(git(desk, ["status", "--porcelain"]), " D notes/remote.md\n", end)
    assert.equal(git(desk, ["for-each-ref", "refs/heads/by-hook", "refs/tags/by-hook"]), "", end)
    assert.equal(readFileSync(path.join(outside, "config"), "utf8"), settings, end)
  }
})

test("settings, folders and dead links that lead out of the Git folder are read, never written", { skip: windows }, async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await unsavedRemote(desk, elsewhere, "notes/remote.md")
  await good(desk)
  const outside = await linkedInto(path.join(desk, ".git"), ["config"])
  const file = path.join(outside, "config")
  appendFileSync(file, `[core]\n\tfsmonitor = true\n[includeIf "gitdir:${realpathSync(desk)}/"]\n\tpath = ${path.join(outside, "who")}\n`)
  writeFileSync(path.join(outside, "who"), "[user]\n\temail = here@example.com\n")
  mkdirSync(path.join(outside, "own"))
  writeFileSync(path.join(outside, "own", "log"), "mine\n")
  symlinkSync(path.join(outside, "own"), path.join(outside, "own", "round"))
  symlinkSync(path.join(outside, "own"), path.join(desk, ".git", "own"))
  symlinkSync(path.join(outside, "nowhere"), path.join(desk, ".git", "gone"))
  symlinkSync("description", path.join(desk, ".git", "said"))
  symlinkSync(path.join(desk, ".git", "description"), path.join(desk, ".git", "said-in-full"))
  symlinkSync(path.join("own", "log"), path.join(desk, ".git", "through"))
  symlinkSync("missing", path.join(desk, ".git", "unborn"))
  symlinkSync("loop", path.join(desk, ".git", "loop"))
  const settings = readFileSync(file, "utf8"), said = readFileSync(path.join(desk, ".git", "description"), "utf8")
  await hookOn(desk, `${inCopy(desk, ["own/log", "said", "said-in-full", "through"].map((name) => `echo hook >> "$(git rev-parse --git-dir)/${name}"`).join("\n"))}\n[ "$(git config user.email)" = here@example.com ] || exit 1\n${BEHIND}`)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
  assert.equal(readFileSync(file, "utf8"), settings)
  assert.equal(readFileSync(path.join(outside, "own", "log"), "utf8"), "mine\n")
  assert.equal(readFileSync(path.join(desk, ".git", "description"), "utf8"), said)
  assert.equal(existsSync(path.join(outside, "nowhere")), false)
})

test("a repository inside the desk that is made of links, or has checkouts elsewhere, is left as it was", { skip: windows }, async () => {
  for (const [label, prepare, body] of [
    ["links", (clone) => linkedInto(path.join(clone, ".git")), "git -C clone reset -q --soft HEAD~1"],
    ["objects only", (clone) => linkedInto(path.join(clone, ".git"), ["objects"]), "git -C clone commit -q --allow-empty -m by-hook"],
    ["packs only", (clone) => { git(clone, ["repack", "-adq"]); return linkedInto(path.join(clone, ".git"), ["objects/pack"]) }, "git -C clone log -q >/dev/null || exit 1\ngit -C clone commit -q --allow-empty -m by-hook"],
    ["a checkout elsewhere", async (clone) => { git(clone, ["worktree", "add", "-q", path.join(await mkTempRoot("desk-other-"), "other")]) }, "for at in $(git -C clone worktree list --porcelain | sed -n 's/^worktree //p' | grep '/other$'); do git -C clone worktree remove --force \"$at\"; done"],
  ]) {
    const { origin, desk, elsewhere } = await mkShared()
    await unsavedRemote(desk, elsewhere, "notes/remote.md")
    await good(desk)
    git(desk, ["init", "-q", "-b", "main", "clone"])
    const clone = path.join(desk, "clone")
    for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"]]) git(clone, ["config", key, value])
    await commit(clone, "own.md", "one\n", "one")
    await commit(clone, "own.md", "two\n", "two")
    await prepare(clone)
    const seen = () => `${held(clone)}\n${git(clone, ["worktree", "list"])}`
    const before = seen()
    await hookOn(desk, `${inCopy(desk, body)}\n${BEHIND}`)
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
    assert.equal(seen(), before, label)
  }
})

test("a hook that writes to a file nobody has saved changes it in the checkout only", async () => {
  for (const [label, body] of [["writes", "echo generated > report.txt"], ["appends", "echo generated >> report.txt"], ["empties", ": > report.txt"]]) {
    const { origin, desk, elsewhere } = await mkShared()
    await unsavedRemote(desk, elsewhere, "notes/remote.md")
    await good(desk)
    put(desk, "report.txt", "mine\n", 0o644)
    await hookOn(desk, `[ -f notes/remote.md ] || exit 1\n${body}`)
    await work(desk)
    assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
    assert.equal(readFileSync(path.join(desk, "report.txt"), "utf8"), "mine\n", label)
  }
})
