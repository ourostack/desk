// The odd things a checkout can hold when Desk makes the private repository in which it asks a refusing hook again (#4247).

import { mock, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import fs, { appendFileSync, chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"
import { commit, git, mkShared, subjectsOnOrigin } from "./_sync_delivery.js"
import { BEHIND, good, hookOn, put, upstreamMoves, unsavedRemote, work } from "./_hook_refused.js"

const windows = process.platform === "win32"

// An unsaved deletion makes the checkout refuse; the same history in both copies isolates that edit.
async function lands({ label, prepare, body = "", options }) {
  const made = await mkShared()
  const { origin, desk, elsewhere } = made
  await upstreamMoves(elsewhere, "notes/remote.md")
  git(desk, ["pull", "-q", "--ff-only", "origin", "main"])
  await prepare(desk, elsewhere)
  rmSync(path.join(desk, "notes", "remote.md"))
  await good(desk)
  await hookOn(desk, `${BEHIND}\n${body}`)
  await work(desk, options?.(desk))
  assert.ok(subjectsOnOrigin(origin).includes("mine"), label)
  return made
}

test("odd items in the checkout don't hold good saves", async () => {
  for (const [label, prepare, body] of [
    ["a submodule whose folder is gone", (desk) => {
      git(desk, ["update-index", "--add", "--cacheinfo", `160000,${git(desk, ["rev-parse", "HEAD"]).trim()},gone`])
      git(desk, ["commit", "-q", "-m", "a submodule"])
    }],
    ["a `.git` file that says nothing", (desk) => { put(desk, "odd/.git", "nothing\n", 0o644); put(desk, "odd/in.txt", "in\n", 0o644) }, "[ -f odd/in.txt ] && [ ! -e odd/.git ] || exit 1"],
    ["a checkout whose Git folder is the desk's", (desk) => { put(desk, "other/.git", "gitdir: ../.git/worktrees/other\n", 0o644); put(desk, "other/in.txt", "in\n", 0o644) }, "[ -f other/in.txt ] && [ ! -e other/.git ] || exit 1"],
    ["a checkout whose Git folder is a link", (desk, elsewhere) => {
      put(desk, "linked/in.txt", "in\n", 0o644)
      symlinkSync(path.join(elsewhere, ".git"), path.join(desk, "linked", ".git"), "junction")
    }, "[ -f linked/in.txt ] && [ ! -e linked/.git ] || exit 1"],
    ...(windows ? [] : [["a pipe in a folder", (desk) => { mkdirSync(path.join(desk, "pipes")); spawnSync("mkfifo", [path.join(desk, "pipes", "one")]) }, "[ -p pipes/one ] || exit 1"]]),
  ]) await lands({ label, prepare, body })
})

test("Desk's own state can be kept inside the desk", async () => {
  await lands({
    label: "state", prepare: () => {}, body: "[ -d .state ] || exit 1",
    options: (desk) => ({ env: { ...process.env, XDG_STATE_HOME: path.join(realpathSync(desk), ".state") } }),
  })
})

test("a folder that is private here and has files on the remote doesn't hold good saves", { skip: windows }, async () => {
  let locked
  try {
    await lands({
      label: "locked",
      prepare: async (desk, elsewhere) => {
        await upstreamMoves(elsewhere, "out/in/remote.md")
        git(desk, ["pull", "-q", "--ff-only", "origin", "main"])
        rmSync(path.join(desk, "out", "in", "remote.md"))
        git(desk, ["rm", "-q", "--cached", "--", "out/in/remote.md"])
        put(desk, "out/mine.txt", "mine\n", 0o644)
        put(desk, "out/in/mine.txt", "mine\n", 0o644)
        locked = path.join(desk, "out", "in")
        chmodSync(locked, 0o000)
      },
      body: "[ -f out/mine.txt ] && [ -f out/in/remote.md ] || exit 1",
    })
  } finally { chmodSync(locked, 0o755) }
})

test("a file in a folder the remote replaced with a link is not written through the link", { skip: windows }, async () => {
  await lands({
    label: "replaced",
    prepare: async (desk, elsewhere) => {
      await commit(desk, "kit/tracked.md", "tracked\n", "kit")
      git(desk, ["pull", "-q", "--rebase", "origin", "main"])
      git(desk, ["push", "-q", "origin", "HEAD:main"])
      git(elsewhere, ["pull", "-q", "--rebase", "origin", "main"])
      removeTreeSync(path.join(elsewhere, "kit"))
      symlinkSync("notes", path.join(elsewhere, "kit"))
      git(elsewhere, ["add", "-A"])
      git(elsewhere, ["commit", "-q", "-m", "kit is a link"])
      git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
      git(desk, ["pull", "-q", "--ff-only", "origin", "main"])
      rmSync(path.join(desk, "kit"))
      put(desk, "kit/loose.txt", "loose\n", 0o644)
    },
    body: "[ -L kit ] && [ ! -e notes/loose.txt ] || exit 1",
  })
})

test("a Git folder kept under a name Git uses itself is copied, not shared", async () => {
  const inside = (desk) => path.join(desk, ".git", "modules", "objects")
  const { desk } = await lands({
    label: "objects",
    prepare: (desk) => { git(desk, ["init", "-q", "--bare", inside(desk)]); writeFileSync(path.join(inside(desk), "description"), "mine\n") },
    body: "echo hook >> \"$(git rev-parse --git-dir)/modules/objects/description\"",
  })
  assert.equal(readFileSync(path.join(inside(desk), "description"), "utf8"), "mine\n")
})

test("settings the desk includes can name its own folder without holding good saves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await unsavedRemote(desk, elsewhere, "notes/remote.md")
  writeFileSync(path.join(desk, ".git", "more"), `[core]\n\tworktree = ${realpathSync(desk).replaceAll("\\", "/")}\n`)
  appendFileSync(path.join(desk, ".git", "config"), "[include]\n\tpath = more\n")
  await good(desk)
  await hookOn(desk, BEHIND)
  await work(desk)
  assert.ok(subjectsOnOrigin(origin).includes("mine"))
  assert.equal(git(desk, ["status", "--porcelain"]), " D notes/remote.md\n")
})

test("where files can't have a second name, one too large to copy and what follows it are linked", { skip: windows }, async () => {
  const { linkSync } = fs
  let from = null
  mock.method(fs, "linkSync", (source, target) => {
    if (from !== null && String(source).startsWith(from)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" })
    return linkSync(source, target)
  })
  syncBuiltinESMExports()
  try {
    await lands({
      label: "linked",
      prepare: async (desk) => {
        git(desk, ["init", "-q", "-b", "main", "clone"])
        for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.com"]]) git(path.join(desk, "clone"), ["config", key, value])
        await commit(path.join(desk, "clone"), "own.md", "one\n", "one")
        put(desk, "large/data.bin", "", 0o644)
        truncateSync(path.join(desk, "large", "data.bin"), 6 * 1024 ** 3)
        put(desk, "later/in.txt", "in\n", 0o644)
        from = realpathSync(desk)
      },
      body: "git -C clone cat-file -e HEAD:own.md && [ -s large/data.bin ] && [ -f later/in.txt ] && [ -L later ] || exit 1",
    })
  } finally {
    mock.restoreAll()
    syncBuiltinESMExports()
  }
})
