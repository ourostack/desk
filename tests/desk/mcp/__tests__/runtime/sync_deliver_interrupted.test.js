import { test } from "node:test"
import { strict as assert } from "node:assert"
import fsModule, { promises as fs, chmodSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import osModule from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { commit, git, intercept, mkShared, write } from "./_sync_delivery.js"
import { catchUpBehind, lostToCheckout } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncSummary } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"

// Catching up a checkout (#3745) when Git, the disk or another session gets in the way part way through.

const posix = { skip: process.platform === "win32" ? "Windows has no such file names, links or modes" : false }
const timeout = { status: null, signal: "SIGTERM", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }
const branchUpdate = args => args.includes("update-ref") && args.includes("-m")
const second = match => { let seen = 0; return args => match(args) && ++seen === 2 }
const has = (...words) => args => words.every(word => args.includes(word))

async function behind(before, change) {
  const { desk, elsewhere } = await mkShared()
  await before(elsewhere)
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "before", "--allow-empty"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["pull", "-q", "--ff-only"])
  await change(elsewhere)
  git(elsewhere, ["add", "-A"])
  git(elsewhere, ["commit", "-qm", "incoming"])
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  return desk
}

const files = async (root, contents) => { for (const [name, text] of Object.entries(contents)) await write(root, name, text) }
const usual = () => behind(
  root => files(root, { "z.txt": "one\n", "old.txt": "a file to move, long enough for Git to see a rename\n" }),
  async root => {
    await files(root, { "z.txt": "two\n", "new.md": "added\n", "notes/shared.md": "incoming\n" })
    await fs.mkdir(path.join(root, "old"))
    git(root, ["mv", "old.txt", "old/moved.txt"])
  },
)

// Runs `act` once, right before (or after) the first Git call that `match` accepts.
function during(match, act, when = "before") {
  let done = false
  return (cmd, args, opts) => {
    if (done || !match(args)) return spawnSync(cmd, args, opts)
    done = true
    if (when === "before") act()
    const result = spawnSync(cmd, args, opts)
    return when === "before" ? result : act(result) ?? result
  }
}

function save(desk) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(desk, ".git", "a-save") }
  const run = args => {
    const result = spawnSync("git", ["-C", desk, ...args], { env, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  run(["read-tree", "HEAD"])
  const saved = run(["commit-tree", run(["write-tree"]), "-p", "HEAD", "-m", "a save that needs no index"])
  run(["update-ref", "refs/heads/main", saved])
  unlinkSync(env.GIT_INDEX_FILE)
}

const switchBranch = desk => () => {
  git(desk, ["branch", "other"])
  git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"])
}
const lockOf = desk => path.join(desk, ".git", "index.lock")

for (const [local, incoming, ignored, same] of [
  ["clash.md", "clash.md", true, false],
  ["clash.md", "clash.md", true, true],
  ["cache/clash.md", "cache/clash.md", true, false],
  ["cache/clash.md", "cache", true, false],
  ["clash.md", "clash.md", false, false],
]) test(`#4284: catch-up protects ${local} against ${incoming} (${ignored ? "ignored" : "untracked"}, ${same ? "identical" : "different"})`, async () => {
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, incoming, "incoming\n", "incoming")
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  if (ignored) await write(desk, ".git/info/exclude", local.startsWith("cache/") ? "/cache/\n" : "/clash.md\n")
  const content = same ? "incoming\n" : "personal\n"
  await write(desk, local, content)
  const head = git(desk, ["rev-parse", "HEAD"]).trim()
  const result = catchUpBehind({ root: desk })
  if (same) {
    assert.equal(result.state, "caught_up")
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), git(desk, ["rev-parse", "origin/main"]).trim())
  } else {
    assert.equal(result.state, "behind")
    assert.equal(result.reason, "local_changes")
    assert.ok(result.paths.includes(local), JSON.stringify(result))
    assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), head)
  }
  assert.equal(readFileSync(path.join(desk, local), "utf8"), content)
})

test("#4284: undoing a refused update leaves an ignored file made where a deleted one goes back", async () => {
  const desk = await usual()
  await write(desk, ".git/info/exclude", "/old.txt\n")
  const spawnGit = (cmd, args, opts) => {
    if (!branchUpdate(args)) return spawnSync(cmd, args, opts)
    writeFileSync(path.join(desk, "old.txt"), "personal\n", { flag: "wx" })
    return { status: 1, signal: null, stdout: "", stderr: "branch busy" }
  }
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.equal(result.state, "behind", JSON.stringify(result))
  assert.match(result.detail, /old\.txt/u)
  assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "personal\n")
})
test("#4284: undoing a refused update keeps an ignored file that was already the incoming one", async () => {
  const desk = await behind(() => {}, root => files(root, { "keep.md": "same\n", "other.md": "incoming\n" }))
  await write(desk, ".git/info/exclude", "/keep.md\n")
  await write(desk, "keep.md", "same\n")
  const result = catchUpBehind({ root: desk, spawnGit: intercept(branchUpdate, () => ({ status: 1, signal: null, stdout: "", stderr: "branch busy" })) })
  assert.equal(result.state, "behind", JSON.stringify(result))
  assert.equal(readFileSync(path.join(desk, "keep.md"), "utf8"), "same\n")
  assert.equal(existsSync(path.join(desk, "other.md")), false)
})
for (const ignored of [true, false]) test(`#4284: a copy of a version the remote has replaced ${ignored ? "stays when it is ignored" : "is updated when it is not ignored"}`, async () => {
  const { desk, elsewhere } = await mkShared()
  for (const text of ["v1\n", "v2\n"]) await commit(elsewhere, "local.json", text, text.trim())
  git(elsewhere, ["push", "-q"])
  git(desk, ["fetch", "-q"])
  if (ignored) await write(desk, ".git/info/exclude", "/local.json\n")
  await write(desk, "local.json", "v1\n")
  const result = catchUpBehind({ root: desk })
  if (ignored) assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: ["local.json"] })
  else assert.equal(result.state, "caught_up", JSON.stringify(result))
  assert.equal(readFileSync(path.join(desk, "local.json"), "utf8"), ignored ? "v1\n" : "v2\n")
})
for (const [text, state] of [["mine\n", "behind"], ["in\n", "caught_up"]]) test(`#4284: a file in an ignored nested repository is kept (${state})`, async () => {
  const desk = await behind(() => {}, root => write(root, "vendor/x", "in\n"))
  await write(desk, ".git/info/exclude", "/vendor/\n")
  await write(desk, "vendor/x", text)
  git(path.join(desk, "vendor"), ["init", "-q"])
  const result = catchUpBehind({ root: desk })
  assert.equal(result.state, state, JSON.stringify(result))
  if (state === "behind") assert.deepEqual(result.paths, ["vendor/x"])
  assert.equal(readFileSync(path.join(desk, "vendor/x"), "utf8"), text)
})
for (const to of ["elsewhere", "missing"]) test(`#4284: an ignored link in place of a tracked folder stays (to a ${to} folder)`, posix, async () => {
  const desk = await behind(root => write(root, "d/f", "one\n"), root => write(root, "d/f", "two\n"))
  await write(desk, ".git/info/exclude", "/d\n/elsewhere/\n")
  await write(desk, "elsewhere/own", "mine\n")
  await removeTree(path.join(desk, "d"))
  symlinkSync(to, path.join(desk, "d"))
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["d"] })
  assert.equal(await fs.readlink(path.join(desk, "d")), to)
  unlinkSync(path.join(desk, "d"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up", "a tracked file that is only missing is written")
  assert.equal(readFileSync(path.join(desk, "d/f"), "utf8"), "two\n")
})
for (const kind of ["file", "link"]) test(`#4284: an ignored ${kind} whose name differs only in case is kept, and a tracked rename goes through`, kind === "link" ? posix : {}, async t => {
  const desk = await behind(root => write(root, "Old.md", "tracked\n"), root => {
    git(root, ["mv", "Old.md", "old.md"])
    return write(root, "foo", "in\n")
  })
  await write(desk, ".git/info/exclude", "/Foo\n")
  if (kind === "link") symlinkSync("nowhere", path.join(desk, "Foo"))
  else await write(desk, "Foo", "mine\n")
  if (!(await fs.lstat(path.join(desk, "foo")).catch(() => null))) return t.skip("this disk tells the two names apart")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["Foo"] })
  if (kind === "link") assert.equal(await fs.readlink(path.join(desk, "Foo")), "nowhere")
  else assert.equal(readFileSync(path.join(desk, "Foo"), "utf8"), "mine\n")
  unlinkSync(path.join(desk, "Foo"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
})
test("#4284: an ignored script keeps its permission", posix, async () => {
  const desk = await behind(() => {}, root => write(root, "run.sh", "#!/bin/sh\n"))
  await write(desk, ".git/info/exclude", "/run.sh\n")
  await write(desk, "run.sh", "#!/bin/sh\n")
  chmodSync(path.join(desk, "run.sh"), 0o755)
  assert.deepEqual(lostToCheckout({ root: desk, from: "HEAD", to: "origin/main" }), ["run.sh"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["run.sh"] })
  assert.equal((await fs.stat(path.join(desk, "run.sh"))).mode & 0o777, 0o755)
})
for (const ignored of [true, false]) test(`#4284: a file outside a sparse checkout holds nothing back (${ignored ? "ignored" : "untracked"})`, async () => {
  const desk = await behind(root => write(root, "in/a", "one\n"), root => files(root, { "in/a": "two\n", "in/b": "incoming\n", "out/c": "incoming\n" }))
  git(desk, ["sparse-checkout", "set", "in"])
  if (ignored) await write(desk, ".git/info/exclude", "/out/\n/in/b\n")
  await write(desk, "out/c", "mine\n")
  await write(desk, "in/b", "mine\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["in/b"] })
  assert.equal(readFileSync(path.join(desk, "in/b"), "utf8"), "mine\n")
  unlinkSync(path.join(desk, "in/b"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, "in/a"), "utf8"), "two\n")
  assert.equal(readFileSync(path.join(desk, "out/c"), "utf8"), "mine\n")
})
test("#4284: an ignored file is compared with what Git would write, so its line endings count", async () => {
  const desk = await behind(() => {}, root => files(root, { ".gitattributes": "*.txt text eol=crlf\n", "a.txt": "in\n", "b.txt": "in\n" }))
  await write(desk, ".git/info/exclude", "/a.txt\n/b.txt\n")
  await files(desk, { "a.txt": "in\r\n", "b.txt": "in\n" })
  assert.deepEqual(lostToCheckout({ root: desk, from: "HEAD", to: "origin/main" }), ["b.txt"])
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, "a.txt"), "utf8"), "in\r\n")
  assert.equal(readFileSync(path.join(desk, "b.txt"), "utf8"), "in\n")
})
test("#4284: an ignored file is what Git would write even when Git would not store it that way", async () => {
  const desk = await behind(root => write(root, ".gitattributes", "*.txt text eol=crlf\n"), async root => {
    const blob = spawnSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: "a\nb\r\n", encoding: "utf8" }).stdout.trim()
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},m.txt`])
    git(root, ["commit", "-qm", "mixed"])
    git(root, ["checkout", "-q", "--", "."])
    await write(root, "other.md", "incoming\n")
  })
  await write(desk, ".git/info/exclude", "/m.txt\n")
  await write(desk, "m.txt", "a\r\nb\r\n")
  const refused = catchUpBehind({ root: desk, spawnGit: intercept(branchUpdate, () => ({ status: 1, signal: null, stdout: "", stderr: "branch busy" })) })
  assert.equal(refused.state, "behind")
  assert.equal(readFileSync(path.join(desk, "m.txt"), "utf8"), "a\r\nb\r\n", "undoing the update leaves it")
  assert.equal(existsSync(path.join(desk, "other.md")), false)
  assert.equal(git(desk, ["diff", "--cached", "--name-only"]), "")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, "m.txt"), "utf8"), "a\r\nb\r\n")
})
for (const [spelling, incoming, local] of [["case", "cache/x.md", "Cache/x.md"], ["accents", "caf\u00e9.md", "cafe\u0301.md"]]) test(`#4284: an identical ignored file holds nothing back when the disk spells it differently (${spelling})`, async t => {
  const desk = await behind(() => {}, root => write(root, incoming, "in\n"))
  await write(desk, ".git/info/exclude", "*.md\n")
  await write(desk, local, "in\n")
  if (!existsSync(path.join(desk, incoming))) return t.skip("this disk tells the two names apart")
  assert.deepEqual(lostToCheckout({ root: desk, from: "HEAD", to: "origin/main" }), [])
  await write(desk, local, "mine\n")
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  assert.equal(readFileSync(path.join(desk, local), "utf8"), "mine\n")
  await write(desk, local, "in\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, local), "utf8"), "in\n")
})

test("#4284: undoing a refused repair leaves an ignored file made where a deleted one goes back, and names it", async () => {
  const other = await usual()
  repairable(other)
  await write(other, ".git/info/exclude", "/old.txt\n")
  const refused = catchUpBehind({ root: other, spawnGit: intercept(branchUpdate, () => {
    writeFileSync(path.join(other, "old.txt"), "personal\n", { flag: "wx" })
    return busy
  }) })
  assert.deepEqual(refused, { state: "behind", reason: "local_changes", paths: ["old.txt"] })
  assert.equal(readFileSync(path.join(other, "old.txt"), "utf8"), "personal\n")
})

test("#4284: when Git doesn't answer, a file that differs is still named or nothing is said to be safe", posix, async () => {
  const odd = [" space.md", "two\nlines.md"]
  const desk = await behind(() => {}, async root => {
    for (const name of [...odd, "in.md", "out/away.md", "vendor/x", "mine.md"]) await write(root, name, "in\n")
    symlinkSync("in.md", path.join(root, "link"))
    git(root, ["add", "-A"])
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${git(root, ["rev-parse", "HEAD"]).trim()},module`])
    git(root, ["commit", "-qm", "module"])
    await write(root, "last.md", "in\n")
    await fs.mkdir(path.join(root, "module"))
  })
  git(desk, ["sparse-checkout", "set", "--no-cone", "/*", "!/out/"])
  await write(desk, ".git/info/exclude", "*\n")
  for (const name of [...odd, "in.md", "vendor/x"]) await write(desk, name, "in\n")
  await write(desk, "mine.md", "mine\n")
  await write(desk, "out/away.md", "mine\n")
  symlinkSync("in.md", path.join(desk, "link"))
  await fs.mkdir(path.join(desk, "module"))
  git(path.join(desk, "vendor"), ["init", "-q"])
  const lost = failing => {
    let call = 0
    const named = lostToCheckout({ root: desk, from: "HEAD", to: "origin/main", spawnGit: (cmd, args, opts) => ++call === failing ? { status: 128, signal: null, stdout: "", stderr: "" } : spawnSync(cmd, args, opts) })
    return { named, calls: call }
  }
  const { named, calls } = lost(0)
  assert.deepEqual(named, ["mine.md"])
  for (let failing = 1; failing <= calls; failing += 1) {
    const answer = lost(failing).named
    assert.ok(answer === null || answer.includes("mine.md"), `call ${failing}: ${JSON.stringify(answer)}`)
  }
  // Git can't be asked about these names in a list, so Desk compares them itself, or names one it can't read.
  await write(desk, odd[0], "mine\n")
  chmodSync(path.join(desk, odd[1]), 0o000)
  assert.deepEqual(lost(0).named, process.getuid() === 0 ? [odd[0], "mine.md"] : [odd[0], "mine.md", odd[1]])
})

test("#4284: any one Git call failing leaves an ignored script's permission and an ignored older copy alone", posix, async () => {
  const desk = await behind(() => {}, async root => {
    await commit(root, "local.json", "v1\n", "v1")
    await files(root, { "local.json": "v2\n", "run.sh": "in\n" })
  })
  await write(desk, ".git/info/exclude", "/local.json\n/run.sh\n")
  await files(desk, { "local.json": "v1\n", "run.sh": "in\n" })
  chmodSync(path.join(desk, "run.sh"), 0o755)
  let calls = Infinity
  for (let failing = 0; failing <= calls; failing += 1) {
    let call = 0
    const result = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => ++call === failing ? { status: 128, signal: null, stdout: "", stderr: "fatal: this call failed" } : spawnSync(cmd, args, opts) })
    if (failing === 0) {
      calls = call
      assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: ["local.json", "run.sh"] })
    }
    assert.equal(readFileSync(path.join(desk, "local.json"), "utf8"), "v1\n", `call ${failing}`)
    assert.equal((await fs.stat(path.join(desk, "run.sh"))).mode & 0o777, 0o755, `call ${failing}`)
  }
})

test("#4284: a file in a folder that can't be listed is kept and named", { skip: process.platform === "win32" || process.getuid() === 0 }, async t => {
  const desk = await behind(() => {}, root => files(root, { "locked/x.md": "in\n", "new.md": "added\n" }))
  await write(desk, ".git/info/exclude", "/locked/\n")
  // The untracked file makes Desk repair the checkout rather than update it in one step.
  await files(desk, { "locked/x.md": "mine\n", "new.md": "added\n" })
  const locked = path.join(desk, "locked")
  t.after(() => chmodSync(locked, 0o755))
  chmodSync(locked, 0o311)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["locked/x.md"] })
  assert.equal(readFileSync(path.join(locked, "x.md"), "utf8"), "mine\n")
  writeFileSync(path.join(locked, "x.md"), "in\n")
  assert.deepEqual(lostToCheckout({ root: desk, from: "HEAD", to: "origin/main" }), [])
})

test("#4284: a file whose name is not UTF-8 is never written over", { skip: process.platform !== "linux" }, async () => {
  const name = root => Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0x66, 0xff])])
  const desk = await behind(() => {}, root => writeFileSync(name(root), "in\n"))
  await write(desk, ".git/info/exclude", "*\n")
  writeFileSync(name(desk), "mine\n")
  assert.deepEqual(lostToCheckout({ root: desk, from: "HEAD", to: "origin/main" }), ["a file whose name is not UTF-8"])
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  assert.equal(readFileSync(name(desk), "utf8"), "mine\n")
})

test("#4284: a link is compared in a repository that uses SHA-256 too", posix, async () => {
  const root = await mkTempRoot("desk-deliver-sha256-")
  git(root, ["init", "-q", "--object-format=sha256"])
  const save = () => git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "x", "--allow-empty"])
  save()
  symlinkSync("there", path.join(root, "link"))
  git(root, ["add", "link"])
  save()
  git(root, ["rm", "-q", "--cached", "link"])
  assert.deepEqual(lostToCheckout({ root, from: "HEAD~1", to: "HEAD" }), [])
  unlinkSync(path.join(root, "link"))
  symlinkSync("elsewhere", path.join(root, "link"))
  assert.deepEqual(lostToCheckout({ root, from: "HEAD~1", to: "HEAD" }), ["link"])
})

test("#4284: a repair stops at an ignored file and names it", async () => {
  const desk = await usual()
  repairable(desk)
  await write(desk, ".git/info/exclude", "/new.md\n")
  await write(desk, "new.md", "personal\n")
  const result = catchUpBehind({ root: desk })
  assert.equal(result.reason, "local_changes", JSON.stringify(result))
  assert.deepEqual(result.paths, ["new.md"])
  assert.equal(readFileSync(path.join(desk, "new.md"), "utf8"), "personal\n")
})

function repairable(desk) {
  writeFileSync(path.join(desk, "notes", "shared.md"), "staged only\n")
  git(desk, ["add", "notes/shared.md"])
  writeFileSync(path.join(desk, "notes", "shared.md"), "incoming\n")
}

const busy = { status: 1, signal: null, stdout: "", stderr: "branch busy" }
// Ignored files that already hold what comes in.
function beside(desk) {
  writeFileSync(path.join(desk, ".git/info/exclude"), "/new.md\n")
  writeFileSync(path.join(desk, "new.md"), "added\n")
}

// A move that stopped after staging a rename onto a path upstream now fills, and put its files back.
function abandonRename(desk) {
  const [mode, sha] = git(desk, ["ls-files", "--stage", "old.txt"]).split(" ")
  git(desk, ["update-index", "--force-remove", "old.txt"])
  git(desk, ["update-index", "--add", "--cacheinfo", `${mode},${sha},new.md`])
}

for (const [name, prepare, meanwhile] of [
  ["an ordinary move", () => {}, () => spawnSync],
  ["a repair", repairable, () => spawnSync],
  ["clearing an abandoned rename", abandonRename, () => spawnSync],
  ["an ordinary move that a save overtakes", () => {}, desk => during(has("read-tree"), () => save(desk))],
  ["an update beside ignored files", beside, () => spawnSync],
  ["undoing an update beside ignored files", beside, () => intercept(branchUpdate, () => busy)],
  ["undoing a repair beside ignored files", desk => { beside(desk); repairable(desk) }, () => intercept(branchUpdate, () => busy)],
  ["a repair whose branch update landed unconfirmed, with a save on top", repairable, desk => during(branchUpdate, () => { save(desk); return timeout }, "after")],
]) test(`#3745: any one Git call failing during ${name} loses no work and leaves no lock behind`, async () => {
  const original = await usual()
  await files(original, { "draft.md": "untracked draft\n", "keep.md": "staged\n" })
  git(original, ["add", "keep.md"])
  prepare(original)
  const copies = await mkTempRoot("desk-deliver-each-call-")
  let calls = Infinity
  // Windows starts processes slowly, so it tries every sixth call.
  for (let failing = 0; failing <= calls; failing += process.platform === "win32" ? 6 : 1) {
    const desk = path.join(copies, String(failing))
    await fs.cp(original, desk, { recursive: true, preserveTimestamps: true })
    spawnSync("git", ["-C", desk, "update-index", "-q", "--refresh"])
    const real = meanwhile(desk)
    let call = 0
    let failed = ""
    const result = catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => {
      call += 1
      if (call !== failing) return real(cmd, args, opts)
      failed = args.slice(2).join(" ")
      return { status: 128, signal: null, stdout: "", stderr: "fatal: this call failed" }
    } })
    // The first pass fails nothing and says how many calls there are.
    if (failing === 0) calls = call
    const at = `call ${failing}: ${failed} -> ${JSON.stringify(result)}`
    assert.match(result.state, /^(?:behind|caught_up|current|diverged|other_branch|no_upstream)$/u, at)
    assert.equal(readFileSync(path.join(desk, "draft.md"), "utf8"), "untracked draft\n", at)
    assert.equal(readFileSync(path.join(desk, "keep.md"), "utf8"), "staged\n", at)
    assert.equal(git(desk, ["show", ":keep.md"]), "staged\n", at)
    // What was staged is still staged, or in a backup of the index.
    const isKept = (file, text) => {
      const backups = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim().split("\n").filter(Boolean)
      assert.ok(["", ...backups].some(id => spawnSync("git", ["-C", desk, "show", `${id}:${file}`], { encoding: "utf8" }).stdout === text), at)
    }
    if (prepare === repairable) {
      assert.equal(readFileSync(path.join(desk, "notes/shared.md"), "utf8"), "incoming\n", at)
      isKept("notes/shared.md", "staged only\n")
    }
    if (prepare === abandonRename) isKept("new.md", "a file to move, long enough for Git to see a rename\n")
    if (name.includes("ignored")) assert.equal(readFileSync(path.join(desk, "new.md"), "utf8"), "added\n", at)
    if (failing === 0 && name.includes("undoing")) {
      assert.equal(result.state, "behind", at)
      assert.equal(existsSync(path.join(desk, "old/moved.txt")), false, at)
    } else if (failing === 0 && !name.includes("save")) assert.equal(result.state, "caught_up", at)
    if (failing === 0 && name === "an ordinary move that a save overtakes") {
      assert.equal(git(desk, ["log", "-1", "--format=%s"]), "a save that needs no index\n")
      assert.equal(git(desk, ["diff", "--cached", "--name-only"]), "keep.md\n")
    }
    if (existsSync(lockOf(desk))) assert.equal(result.reason, "index_unverified", at)
  }
  assert.ok(calls > 10)
})

test("#3731: a draft at a path upstream deleted is named and kept, also once it is no longer tracked", async () => {
  const desk = await usual()
  await write(desk, "old.txt", "my edit\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["old.txt"] })
  git(desk, ["update-index", "--force-remove", "old.txt"])
  await write(desk, "z.txt", "another edit\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["old.txt", "z.txt"])
  assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "my edit\n")
})

test("#3731: an ignored file where upstream deleted one, beside a matching file, does not stop the move and is kept", async () => {
  const desk = await usual()
  await write(desk, ".git/info/exclude", "old.txt\n")
  git(desk, ["rm", "-q", "--cached", "old.txt"])
  await write(desk, "old.txt", "my own copy\n")
  await write(desk, "new.md", "added\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "my own copy\n")
})

test("#3731: a rename that changes only capitals, staged here and upstream, does not stop the move", async () => {
  const rename = root => {
    git(root, ["mv", "case.md", "between.md"])
    git(root, ["mv", "between.md", "Case.md"])
  }
  const desk = await behind(root => files(root, { "case.md": "capitals\n" }), async root => {
    rename(root)
    await files(root, { "new.md": "added\n" })
  })
  rename(desk)
  await write(desk, "new.md", "added\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(readFileSync(path.join(desk, "Case.md"), "utf8"), "capitals\n")
})

test("#3731: an untracked link where upstream deleted a file is named with the other drafts, and kept", posix, async () => {
  const desk = await usual()
  git(desk, ["rm", "-q", "old.txt"])
  symlinkSync("z.txt", path.join(desk, "old.txt"))
  await write(desk, "z.txt", "my edit\n")
  assert.deepEqual(catchUpBehind({ root: desk }).paths, ["old.txt", "z.txt"])
  assert.equal(await fs.readlink(path.join(desk, "old.txt")), "z.txt")
})

test("#3745: an abandoned rename whose source was edited since is left as it is", async () => {
  const desk = await usual()
  abandonRename(desk)
  await write(desk, "old.txt", "my edit\n")
  const staged = git(desk, ["ls-files", "--stage"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["new.md", "old.txt"] })
  assert.equal(git(desk, ["ls-files", "--stage"]), staged)
  assert.equal(readFileSync(path.join(desk, "old.txt"), "utf8"), "my edit\n")
})

test("#3745: a draft beside an abandoned rename is still named", async () => {
  const desk = await usual()
  abandonRename(desk)
  await write(desk, "z.txt", "my edit\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "my edit\n")
})

test("#3745: links and oddly named files that already match do not stop the move, and ones that differ are named", posix, async () => {
  const names = ['"quoted".md', "two\nlines.md"]
  const desk = await behind(() => {}, async root => {
    for (const name of names) await write(root, name, "incoming\n")
    symlinkSync("notes/shared.md", path.join(root, "link"))
    symlinkSync("notes/shared.md", path.join(root, "other-link"))
  })
  for (const name of names) await write(desk, name, "incoming\n")
  symlinkSync("notes/shared.md", path.join(desk, "link"))
  symlinkSync("tasks/ship.md", path.join(desk, "other-link"))
  await write(desk, names[0], "a draft\n")
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: [names[0], "other-link"] })
  await write(desk, names[0], "incoming\n")
  unlinkSync(path.join(desk, "other-link"))
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3745: a file in a folder nobody can open is named, not a crash", { skip: posix.skip || process.getuid() === 0 }, async () => {
  const link = (root, to) => symlinkSync(to, path.join(root, "shut", "link"))
  const desk = await behind(async root => {
    await files(root, { "shut/x.md": "one\n", "shut/gone.md": "one\n" })
    link(root, "x.md")
  }, async root => {
    await files(root, { "shut/x.md": "two\n" })
    for (const name of ["gone.md", "link"]) unlinkSync(path.join(root, "shut", name))
    link(root, "gone.md")
  })
  const folder = path.join(desk, "shut")
  chmodSync(folder, 0)
  try {
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "behind", reason: "local_changes", paths: ["shut/gone.md", "shut/link", "shut/x.md"] })
  } finally {
    chmodSync(folder, 0o755)
  }
  assert.equal(readFileSync(path.join(folder, "x.md"), "utf8"), "one\n")
})

test("#3745: a save of a staged file that overtakes a move stays as saved, and staged deletions stay staged", async () => {
  const desk = await usual()
  await files(desk, { "both.md": "staged\n" })
  git(desk, ["add", "both.md"])
  git(desk, ["rm", "-q", "tasks/ship.md"])
  assert.equal(catchUpBehind({ root: desk, spawnGit: during(branchUpdate, () => {
    writeFileSync(path.join(desk, "both.md"), "saved\n")
    git(desk, ["commit", "-qm", "a save", "--", "both.md"])
  }) }).reason, "moved")
  assert.equal(git(desk, ["diff", "--cached", "--name-status"]), "D\ttasks/ship.md\n")
  assert.equal(readFileSync(path.join(desk, "both.md"), "utf8"), "saved\n")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "one\n")
})

test("#3745: a checkout with no files or index yet is put back when the branch refuses to move", async () => {
  const desk = await behind(() => {}, root => files(root, { "new.md": "added\n" }))
  git(desk, ["rm", "-rqf", "."])
  unlinkSync(path.join(desk, ".git", "index"))
  const result = catchUpBehind({ root: desk, spawnGit: intercept(branchUpdate, () => ({ status: 1, stderr: "branch busy" })) })
  assert.equal(result.reason, "moved")
  assert.ok(!existsSync(path.join(desk, ".git/index.desk-unfinished")))
  assert.equal(existsSync(path.join(desk, "new.md")), false)
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

for (const [name, repair, match, reason, moved = false] of [
  ["an ordinary move, once its files are written", false, has("read-tree"), "moved"],
  ["a repair, once its files are written", true, second(has("read-tree")), "index_unverified"],
  ["a repair, as its branch moves", true, branchUpdate, "index_unverified", true],
  ["a repair, before it writes any file", true, has("update-index", "--index-info"), "moved"],
]) test(`#3745: a branch switch during ${name} advances only the branch the move was for`, async () => {
  const desk = await usual()
  if (repair) repairable(desk)
  const head = git(desk, ["rev-parse", "HEAD"])
  git(desk, ["branch", "other"])
  const result = catchUpBehind({ root: desk, spawnGit: during(match, () => { git(desk, ["symbolic-ref", "HEAD", "refs/heads/other"]) }, "after") })
  assert.equal(result.state, "behind")
  assert.equal(result.reason, reason)
  assert.equal(git(desk, ["rev-parse", "other"]), head)
  assert.equal(git(desk, ["rev-parse", "main"]), moved ? git(desk, ["rev-parse", "origin/main"]) : head)
  if (repair) assert.equal(readFileSync(path.join(desk, "notes/shared.md"), "utf8"), "incoming\n")
})

test("#3745: a branch switch after a repair's update landed unconfirmed is not reported as caught up", async () => {
  const desk = await usual()
  repairable(desk)
  let landed = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (branchUpdate(args)) { landed = true; return timeout }
    if (landed && args.includes("refs/heads/main") && args.includes("--verify")) switchBranch(desk)()
    return result
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "index_unverified")
})

test("#3745: a branch switch while file times are refreshed ends the move", async () => {
  const desk = await usual()
  const later = new Date(Date.now() + 5_000)
  await fs.utimes(path.join(desk, "z.txt"), later, later)
  const head = git(desk, ["rev-parse", "HEAD"])
  const result = catchUpBehind({ root: desk, spawnGit: during(has("update-index", "--refresh"), switchBranch(desk)) })
  assert.deepEqual(result, { state: "behind", reason: "moved" })
  assert.equal(git(desk, ["rev-parse", "main"]), head)
})

test("#3745: a repair whose branch update landed unconfirmed under a new save installs its index", async () => {
  const desk = await usual()
  repairable(desk)
  assert.equal(catchUpBehind({ root: desk, spawnGit: during(branchUpdate, () => { save(desk); return timeout }, "after") }).reason, "moved")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(existsSync(lockOf(desk)), false)
})

test("#3745: Git's own refusal is passed on when no draft explains it, and a checkout another process finished is current", async () => {
  const desk = await usual()
  const refusal = { status: 128, stdout: "", stderr: "error: Entry 'z.txt' not uptodate. Cannot merge.\n" }
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: intercept(has("read-tree"), () => refusal) }), { state: "behind", reason: "local_changes", paths: ["z.txt"] })
  writeFileSync(lockOf(desk), "")
  const finish = during(has("ls-files"), () => {
    unlinkSync(lockOf(desk))
    git(desk, ["merge", "-q", "--ff-only", "origin/main"])
  })
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit: finish }), { state: "current" })
})

test("#3745: a checkout another process moves while this one waits for the index is current", async t => {
  const desk = await usual()
  let moved = false
  const link = fsModule.linkSync
  t.mock.method(fsModule, "linkSync", (from, to) => {
    if (!moved && path.relative(lockOf(desk), to) === "") {
      git(desk, ["merge", "-q", "--ff-only", "origin/main"])
      moved = true
    }
    return link(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
    assert.ok(moved)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test("#3745: a Git writer that takes the index before a repair does keeps it", async () => {
  const desk = await usual()
  repairable(desk)
  const result = catchUpBehind({ root: desk, spawnGit: during(has("ls-files"), () => writeFileSync(lockOf(desk), "")) })
  assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: ["notes/shared.md"] })
  assert.equal(readFileSync(lockOf(desk), "utf8"), "")
  assert.equal(git(desk, ["show", ":notes/shared.md"]), "staged only\n")
})

const held = (pid, target, kind = "repairing") => `Desk process ${pid} is ${kind} this checkout to ${target.trim()}. Its prepared index is index.desk-${pid}.\n`
const DEAD = 2 ** 30

test("#3745: a current checkout stays current beside a running Desk's lock, or a lock whose index already matches", async () => {
  const { desk } = await mkShared()
  const head = git(desk, ["rev-parse", "HEAD"])
  for (const pid of [process.ppid, process.pid]) {
    writeFileSync(lockOf(desk), held(pid, head))
    assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
    assert.ok(existsSync(lockOf(desk)))
  }
  // Without the index's place, Desk cannot tell.
  const lost = intercept(has("--git-path", "index"), () => ({ status: 128, stderr: "fatal: broken" }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: lost }).reason, "index_unverified")
  assert.equal(catchUpBehind({ root: desk, spawnGit: lost, inspectOnly: true }).reason, "index_unverified")
})

const archiving = pid => `Desk process ${pid} is archiving in this checkout. Its prepared index is index.desk-${pid}.\n`

test("#4031: sync leaves a running archive's lock and clears a dead one's without taking it for a stopped move", async () => {
  const { desk } = await mkShared()
  writeFileSync(path.join(desk, "staged.md"), "staged\n")
  git(desk, ["add", "staged.md"])
  writeFileSync(lockOf(desk), archiving(DEAD))
  assert.deepEqual(catchUpBehind({ root: desk, inspectOnly: true }), { state: "current" })
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "current" })
  assert.equal(existsSync(lockOf(desk)), false)
  assert.equal(git(desk, ["diff", "--cached", "--name-only"]), "staged.md\n")

  const behind = await usual()
  writeFileSync(lockOf(behind), archiving(process.ppid))
  assert.equal(catchUpBehind({ root: behind }).state, "behind")
  assert.equal(readFileSync(lockOf(behind), "utf8"), archiving(process.ppid))
  writeFileSync(lockOf(behind), archiving(DEAD))
  assert.equal(catchUpBehind({ root: behind }).state, "caught_up")
  assert.equal(existsSync(lockOf(behind)), false)
  assert.equal(existsSync(path.join(behind, ".git", "index.desk-unfinished")), false)
})

test("#3745: a dead repair's lock stays when Git cannot say whether its branch moved, and goes when no prepared index is left", async () => {
  const desk = await usual()
  const head = git(desk, ["rev-parse", "HEAD"])
  const text = held(DEAD, head)
  writeFileSync(lockOf(desk), text)
  catchUpBehind({ root: desk, spawnGit: intercept(has("merge-base", "HEAD"), () => ({ status: 128, stderr: "fatal: unreadable" })) })
  assert.equal(readFileSync(lockOf(desk), "utf8"), text)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(existsSync(lockOf(desk)), false)
})

test("#3745: a lock another session takes while a dead one is being cleared is left with that session", async t => {
  const desk = await usual()
  const head = git(desk, ["rev-parse", "HEAD"])
  const theirs = held(process.ppid, head, "moving")
  writeFileSync(lockOf(desk), held(DEAD, head))
  catchUpBehind({ root: desk, spawnGit: during(has("merge-base", "HEAD"), () => writeFileSync(lockOf(desk), theirs)) })
  assert.equal(readFileSync(lockOf(desk), "utf8"), theirs)

  // The same, in the instant between the last look at the lock and taking it away.
  writeFileSync(lockOf(desk), held(DEAD, git(desk, ["rev-parse", "@{u}"]), "moving"))
  const rename = fsModule.renameSync
  t.mock.method(fsModule, "renameSync", (from, to) => {
    if (to.endsWith("index.desk-unfinished")) writeFileSync(lockOf(desk), theirs)
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    catchUpBehind({ root: desk })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(readFileSync(lockOf(desk), "utf8"), theirs)
})

test("#3745: an unreadable note of an unfinished move is dropped", async () => {
  const desk = await usual()
  const note = path.join(desk, ".git", "index.desk-unfinished")
  writeFileSync(note, "not a commit\n")
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(existsSync(note), false)
})

for (const failure of ["branch check", "ref readback", "rollback"]) test(`#3802: failed ${failure} keeps the installed index recoverable through a revert`, async () => {
  const desk = await usual()
  const marker = path.join(desk, ".git/index.desk-unfinished")
  const target = git(desk, ["rev-parse", "origin/main"]).trim()
  const refused = { status: 128, stderr: "cannot complete update" }
  let installed = false
  const spawnGit = (cmd, args, opts) => {
    if (installed && (
      (failure === "branch check" && args.includes("symbolic-ref")) ||
      branchUpdate(args) ||
      (failure === "ref readback" && has("rev-parse", "--verify", "refs/heads/main")(args)) ||
      (failure === "rollback" && args.includes("read-tree"))
    )) return refused
    const result = spawnSync(cmd, args, opts)
    if (args.includes("read-tree") && result.status === 0) installed = true
    return result
  }
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "behind")
  assert.equal(git(desk, ["show", "HEAD:z.txt"]), "one\n")
  assert.equal(git(desk, ["show", ":z.txt"]), "two\n")
  assert.equal(readFileSync(marker, "utf8").split("\n")[0], target)
  const revert = git(desk, ["commit-tree", "HEAD^{tree}", "-p", target, "-m", "undo the update"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/main", revert])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), revert)
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.ok(!existsSync(marker))
})

for (const repair of [false, true]) test(`#3802: a timed-out ${repair ? "repair" : "checkout"} keeps its recovery target even before publishing the index`, async () => {
  const desk = await usual()
  if (repair) repairable(desk)
  const move = has("read-tree")
  const spawnGit = during(repair ? second(move) : move, () => timeout, "after")
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, repair ? "moved" : "index_unverified")
  assert.equal(git(desk, ["show", ":z.txt"]), "one\n")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  assert.ok(existsSync(path.join(desk, ".git/index.desk-unfinished")))
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

// A Git that is killed outright leaves the lock it took on the index it was writing.
const killed = match => (cmd, args, opts) => {
  const result = spawnSync(cmd, args, opts)
  if (!match(args, opts)) return result
  writeFileSync(`${opts.env.GIT_INDEX_FILE}.lock`, "")
  return { ...timeout, signal: "SIGKILL", error: undefined }
}

for (const repair of [false, true]) test(`#4113: a sync whose Git was killed during a ${repair ? "repair" : "checkout"} can catch up in the same process`, async () => {
  const desk = await usual()
  if (repair) repairable(desk)
  let moves = 0
  const spawnGit = killed(args => args.includes("read-tree") && ++moves === (repair ? 2 : 1))
  assert.equal(catchUpBehind({ root: desk, spawnGit }).state, "behind")
  assert.equal(moves, repair ? 2 : 1)
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#4113: a Git killed while a refused move is put back leaves no lock behind", async () => {
  const desk = await usual()
  const refuse = intercept(branchUpdate, () => ({ status: 128, stdout: "", stderr: "fatal: refused" }))
  const kill = killed((args, opts) => args.includes("write-tree") && opts.env.GIT_INDEX_FILE?.endsWith("-before"))
  catchUpBehind({ root: desk, spawnGit: (cmd, args, opts) => (branchUpdate(args) ? refuse : kill)(cmd, args, opts) })
  assert.deepEqual((await fs.readdir(path.join(desk, ".git"))).filter(name => name.endsWith(".lock")), [])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
})

for (const full of [false, true]) test(`#3802: a failed repair rollback survives an upstream revert${full ? " even if the marker write fails" : ""}`, async t => {
  const desk = await usual()
  repairable(desk)
  const head = git(desk, ["rev-parse", "HEAD"]).trim()
  const target = git(desk, ["rev-parse", "origin/main"]).trim()
  let rejected = false
  const fail = intercept(args => branchUpdate(args) || (args.includes("read-tree") && args.at(-2) === target), () => {
    rejected = true
    return { status: 128, stderr: "update refused" }
  })
  const rename = fsModule.renameSync
  t.mock.method(fsModule, "renameSync", (from, to) => {
    if (full && rejected && to.endsWith("index.desk-unfinished")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(catchUpBehind({ root: desk, spawnGit: fail }).reason, full ? "index_unverified" : "moved")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(git(desk, ["rev-parse", "HEAD"]).trim(), head)
  assert.equal(git(desk, ["show", ":notes/shared.md"]), "staged only\n")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  if (full) {
    assert.ok(readFileSync(lockOf(desk), "utf8").includes(target))
    // Simulate the next boot: the repair's lock is now older than this process.
    await fs.utimes(lockOf(desk), 1, 1)
  } else {
    assert.ok(!existsSync(lockOf(desk)))
    assert.equal(readFileSync(path.join(desk, ".git/index.desk-unfinished"), "utf8").split("\n")[0], target)
  }

  const revert = git(desk, ["commit-tree", "HEAD^{tree}", "-p", target, "-m", "undo the update"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/main", revert])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  const backups = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim().split("\n")
  assert.ok(backups.some(id => git(desk, ["show", `${id}:notes/shared.md`]) === "staged only\n"))
  assert.ok(!existsSync(path.join(desk, ".git/index.desk-unfinished")))
  assert.ok(!existsSync(lockOf(desk)))
})

for (const method of ["writeFileSync", "renameSync"]) test(`#3802: a marker ${method} failure stops the checkout before any files change`, async t => {
  const desk = await usual()
  const original = fsModule[method]
  t.mock.method(fsModule, method, (file, ...args) => {
    if (String(file).includes("index.desk-unfinished-")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
    return original(file, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(catchUpBehind({ root: desk }).reason, "index_unverified")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(git(desk, ["show", ":z.txt"]), "one\n")
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "one\n")
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.deepEqual((await fs.readdir(path.join(desk, ".git"))).filter(name => name.startsWith("index")), ["index"])
  assert.deepEqual(catchUpBehind({ root: desk }), { state: "caught_up" })
  assert.equal(git(desk, ["status", "--porcelain"]), "")
})

test("#3745: a disk without links, a Git folder nobody can write and a host that hides its uptime are all handled", async t => {
  const desk = await usual()
  const refuse = code => () => { throw Object.assign(new Error(code), { code }) }
  const with_ = (module, method, code, run) => {
    t.mock.method(module, method, refuse(code))
    syncBuiltinESMExports()
    try { return run() } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    }
  }
  // Another writer's lock still refuses the move without links.
  writeFileSync(lockOf(desk), "")
  assert.equal(with_(fsModule, "linkSync", "EPERM", () => catchUpBehind({ root: desk })).state, "behind")
  assert.equal(readFileSync(lockOf(desk), "utf8"), "")
  unlinkSync(lockOf(desk))
  const head = git(desk, ["rev-parse", "HEAD"])
  const write_ = fsModule.writeFileSync
  t.mock.method(fsModule, "writeFileSync", (file, ...rest) => String(file).endsWith("-claim") ? refuse("EACCES")() : write_(file, ...rest))
  syncBuiltinESMExports()
  try {
    assert.equal(catchUpBehind({ root: desk }).state, "behind")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  // Without an uptime the lock's process still decides.
  writeFileSync(lockOf(desk), held(DEAD, head))
  assert.equal(with_(osModule, "uptime", "EPERM", () => with_(fsModule, "linkSync", "EPERM", () => catchUpBehind({ root: desk }))).state, "caught_up")
  assert.equal(existsSync(lockOf(desk)), false)
})

// A sync in a process of its own, killed once the checkout's files are written and before its index is installed.
function killSync(desk) {
  const module = new URL("../../../../../plugins/desk/mcp/src/runtime/deliver.js", import.meta.url)
  spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process"
    import { catchUpBehind } from ${JSON.stringify(module.href)}
    catchUpBehind({ root: ${JSON.stringify(desk)}, spawnGit: (cmd, args, opts) => {
      const result = spawnSync(cmd, args, opts)
      if (args.includes("read-tree") && args.includes("-u")) process.kill(process.pid, "SIGKILL")
      return result
    } })
  `], { timeout: 60_000, windowsHide: true })
  assert.match(readFileSync(lockOf(desk), "utf8"), /^Desk process \d+ is moving this checkout/u)
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
}
const saveTo = (desk, input) => desk_save({ deskRoot: desk, input: { message: "save after a killed sync", ...input }, schedulePush: () => {} })
const headFiles = desk => git(desk, ["show", "--format=%s", "--name-only", "HEAD"]).split("\n").filter(Boolean)

test("#3995: a save right after a killed sync commits only its own file, and the next sync delivers it with the files that sync had written", async () => {
  const desk = await usual()
  killSync(desk)
  const saved = await saveTo(desk, { files: [{ path: "saved.md", content: "saved\n" }] })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.deepEqual(headFiles(desk), ["save after a killed sync", "saved.md"])
  assert.equal(existsSync(lockOf(desk)), false)

  assert.equal((await runPushWorker({ root: desk, clock: { sleep: async () => {} } })).result, "ok")
  git(desk, ["fetch", "-q"])
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "origin/main"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  assert.equal(git(desk, ["show", "HEAD:saved.md"]), "saved\n")
  assert.equal(git(desk, ["show", "HEAD:z.txt"]), "two\n")
})

for (const kind of ["moving", "repairing"]) test(`#3995: a deletion staged before a sync was killed ${kind} the checkout is still saved`, async () => {
  const desk = await usual()
  await commit(desk, "gone.md", "going\n", "a file to delete")
  git(desk, ["rm", "-q", "gone.md"])
  writeFileSync(lockOf(desk), held(DEAD, git(desk, ["rev-parse", "@{u}"]), kind))
  const saved = await saveTo(desk, { paths: ["gone.md"] })
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.deepEqual(headFiles(desk), ["save after a killed sync", "gone.md"])
  assert.equal(existsSync(lockOf(desk)), false)
})

test("#3995: a save never removes the lock of a running Desk or of anyone else's Git", async () => {
  const desk = await usual()
  const head = git(desk, ["rev-parse", "HEAD"])
  for (const lock of [held(process.ppid, head, "moving"), ""]) {
    writeFileSync(lockOf(desk), lock)
    const saved = await saveTo(desk, { files: [{ path: "saved.md", content: "saved\n" }] })
    assert.match(saved.commit.reason, /index\.lock': File exists/u)
    assert.equal(readFileSync(lockOf(desk), "utf8"), lock)
    assert.equal(git(desk, ["rev-parse", "HEAD"]), head)
  }
})

test("#3995: while a killed sync's Git may still be writing, the save's reply says when to save again, and that save commits", async () => {
  const desk = await usual()
  killSync(desk)
  const pid = /^Desk process (\d+)/u.exec(readFileSync(lockOf(desk), "utf8"))[1]
  const writing = path.join(desk, ".git", `index.desk-${pid}.lock`)
  writeFileSync(writing, "")
  const refused = await saveTo(desk, { files: [{ path: "saved.md", content: "saved\n" }] })
  assert.equal(refused.status, "nothing_to_commit")
  const [, at, paths] = /After (\S+Z), call desk_save again with `paths`: (\[.*?\])/u.exec(refused.next)
  assert.ok(Date.parse(at) > Date.now() && Date.parse(at) <= Date.now() + 600_000, at)
  assert.ok(existsSync(lockOf(desk)))

  const old = (Date.now() - 601_000) / 1000
  await fs.utimes(writing, old, old)
  assert.equal((await saveTo(desk, { paths: JSON.parse(paths) })).status, "committed")
  assert.deepEqual(headFiles(desk), ["save after a killed sync", "saved.md"])
})

test("#3995: only one process clears a dead lock, and a claim left by one that died lapses", async () => {
  const desk = await usual()
  const lock = held(DEAD, git(desk, ["rev-parse", "@{u}"]), "moving")
  const claim = path.join(desk, ".git", `index.desk-${DEAD}-clearing`)
  writeFileSync(lockOf(desk), lock)
  writeFileSync(claim, "")
  await saveTo(desk, { files: [{ path: "saved.md", content: "saved\n" }] })
  assert.equal(readFileSync(lockOf(desk), "utf8"), lock)

  await fs.utimes(claim, 1, 1)
  assert.equal((await saveTo(desk, { paths: ["saved.md"] })).status, "committed")
  assert.equal(existsSync(lockOf(desk)), false)
  assert.equal(existsSync(claim), false)

  const other = await usual()
  writeFileSync(lockOf(other), held(DEAD, git(other, ["rev-parse", "@{u}"]), "moving"))
  const old = path.join(other, ".git", `index.desk-${DEAD}-clearing`)
  writeFileSync(old, "")
  await fs.utimes(old, 1, 1)
  assert.deepEqual(catchUpBehind({ root: other }), { state: "caught_up" })
})

// A checkout whose move stopped after its files were written, on a machine where Git answers no question about history within `needs` milliseconds.
async function interruptedAndSlow(needs) {
  const desk = await usual()
  catchUpBehind({ root: desk, spawnGit: during(has("read-tree"), () => timeout, "after") })
  assert.equal(readFileSync(path.join(desk, "z.txt"), "utf8"), "two\n")
  const history = args => ["merge-base", "rev-list", "log", "cherry"].some(word => args.includes(word))
  return { desk, spawnGit: (cmd, args, opts) => (history(args) && opts.timeout < needs ? timeout : spawnSync(cmd, args, opts)) }
}

test("#4057: a sync that Git never answered names the command, replaces an older reason and leaves the rest to one worker", async () => {
  const { desk, spawnGit } = await interruptedAndSlow(Infinity)
  const env = process.env
  const since = "2026-12-20T08:00:00.000Z"
  updateSyncStatus(desk, env, { checkout: { state: "behind", reason: "local_changes", paths: ["gone.md"], since } })
  let workers = 0
  const sync = () => syncWorkspace({ root: desk, env, spawnGit, scheduleDelivery: () => { workers += 1 } })

  const result = await sync()
  assert.equal(result.cause, "git_timed_out")
  assert.match(result.checkout_warning, /`git [^`]*merge-base[^`]*` did not answer within \d+ seconds/u)
  assert.ok(result.checkout_warning.includes(since))
  assert.doesNotMatch(JSON.stringify(result), /gone\.md|local_changes/u)
  assert.ok(syncSummary({ sync: result }).startsWith(result.checkout_warning))
  assert.equal(readSyncStatus({ root: desk, env }).checkout.reason, "git_timed_out")
  await sync()
  assert.equal(workers, 1)
  const status = compactStatus({ status: "ok", sync: { checkout: readSyncStatus({ root: desk, env }).checkout, checkout_warning: result.checkout_warning } })
  assert.match(status.fix, /desk_doctor/u)
  assert.doesNotMatch(status.fix, /local edits/u)

  // A later sync that Git answers says what it answered, not that Git is slow.
  git(desk, ["reset", "-q", "--hard"])
  await commit(desk, "mine.md", "mine\n", "a save")
  const answered = await syncWorkspace({ root: desk, env, scheduleDelivery: () => {} })
  assert.equal(answered.checkout_warning, undefined)
  assert.notEqual(readSyncStatus({ root: desk, env }).checkout?.reason, "git_timed_out")
})

for (const [name, slow, command] of [
  ["check of the files in the way", has("ls-files", "--modified"), /ls-files/u],
  ["check of what is already staged", has("diff-index", "--cached", "--name-only"), /diff-index/u],
  ["check before staging what the stopped move wrote", has("diff-index", "--name-only", "--no-relative"), /diff-index/u],
]) {
  test(`#4057: a slow ${name} blames Git, not the files`, async () => {
    const { desk } = await interruptedAndSlow(Infinity)
    const result = catchUpBehind({ root: desk, spawnGit: intercept(slow, () => timeout) })
    assert.equal(result.reason, "git_timed_out")
    assert.match(result.detail, command)
    assert.equal(result.paths, undefined)
  })
}

test("#4057: a history question Git never answered isn't called synced when the next one fails another way", async () => {
  const { desk } = await interruptedAndSlow(Infinity)
  const failed = { status: 128, stdout: "", stderr: "fatal: made-up failure", signal: null }
  const spawnGit = (cmd, args, opts) => args.includes("merge-base") ? timeout : args.includes("rev-list") ? failed : spawnSync(cmd, args, opts)
  const result = catchUpBehind({ root: desk, spawnGit })
  assert.equal(result.reason, "git_timed_out")
  assert.match(result.detail, /merge-base/u)
})

test("#4057: a checkout with nothing interrupted also names the question about history Git never answered", async () => {
  const desk = await usual()
  const failed = { status: 128, stdout: "", stderr: "fatal: made-up failure", signal: null }
  const both = (cmd, args, opts) => args.includes("merge-base") ? timeout : args.includes("rev-list") ? failed : spawnSync(cmd, args, opts)
  assert.match(catchUpBehind({ root: desk, spawnGit: both }).detail, /merge-base/u)

  await commit(desk, "mine.md", "mine\n", "a save")
  const unsent = catchUpBehind({ root: desk, spawnGit: intercept(has("rev-list"), () => timeout) })
  assert.equal(unsent.reason, "git_timed_out")
  assert.match(unsent.detail, /`git rev-list` did not answer in time/u)
})

test("#4057: the worker waits minutes for answers about history and finishes the interrupted move", async () => {
  const { desk, spawnGit } = await interruptedAndSlow(300_000)
  assert.equal(catchUpBehind({ root: desk, spawnGit }).reason, "git_timed_out")
  updateSyncStatus(desk, process.env, { checkout: catchUpBehind({ root: desk, spawnGit }), last_pull: { state: "unresolved", cause: "git_timed_out" } })
  await runPushWorker({ root: desk, env: process.env, debounceMs: 0, spawnGit })
  assert.equal(git(desk, ["rev-parse", "HEAD"]), git(desk, ["rev-parse", "origin/main"]))
  assert.equal(git(desk, ["status", "--porcelain"]), "")
  const status = readSyncStatus({ root: desk, env: process.env })
  assert.notEqual(status.checkout?.state, "behind")
  assert.equal(status.last_pull ?? null, null)
})

for (const doubt of ["Git can't read what the repair saved", "Git can't compare the file Desk wrote", "somebody staged another version since", "somebody staged another version since and Git can't compare the file again"]) test(`#4384: after a failed repair and an upstream revert, a staged version stays when ${doubt}`, async () => {
  const desk = await usual()
  repairable(desk)
  const target = git(desk, ["rev-parse", "origin/main"]).trim()
  const fail = intercept(args => branchUpdate(args) || (args.includes("read-tree") && args.at(-2) === target), () => ({ status: 128, stderr: "update refused" }))
  assert.equal(catchUpBehind({ root: desk, spawnGit: fail }).reason, "moved")
  const revert = git(desk, ["commit-tree", "HEAD^{tree}", "-p", target, "-m", "undo the update"]).trim()
  git(desk, ["update-ref", "refs/remotes/origin/main", revert])
  const saved = git(desk, ["for-each-ref", "--format=%(objectname)", "refs/desk/abandoned-index/"]).trim().split("\n")
  let spawnGit = intercept(args => args.includes("diff-index") && args.some(arg => saved.includes(arg)), () => ({ status: 128, stderr: "fatal: unreadable" }))
  let staged = "staged only\n"
  if (doubt.includes("compare")) spawnGit = intercept(has("hash-object"), () => ({ status: 128, stderr: "fatal: unreadable" }))
  if (doubt.startsWith("somebody")) {
    spawnGit = spawnSync
    staged = "staged later\n"
    writeFileSync(path.join(desk, "later.txt"), staged)
    const blob = git(desk, ["hash-object", "-w", "later.txt"]).trim()
    unlinkSync(path.join(desk, "later.txt"))
    git(desk, ["update-index", "--cacheinfo", `100644,${blob},notes/shared.md`])
    // A backup made at another commit says nothing about this one.
    const elsewhere = git(desk, ["commit-tree", git(desk, ["write-tree"]).trim(), "-p", target, "-m", "saved at another commit"]).trim()
    git(desk, ["update-ref", "refs/desk/abandoned-index/0-elsewhere", elsewhere])
  }
  if (doubt.endsWith("again")) {
    let compared = 0
    spawnGit = intercept(args => args.includes("hash-object") && (compared += 1) > 1, () => ({ status: 128, stderr: "fatal: unreadable" }))
  }
  assert.deepEqual(catchUpBehind({ root: desk, spawnGit }), doubt.includes("compare") ? { state: "behind", reason: "moved" } : { state: "behind", reason: "local_changes", paths: ["notes/shared.md"] })
  assert.equal(git(desk, ["show", ":notes/shared.md"]), staged)
  assert.equal(readFileSync(path.join(desk, "notes/shared.md"), "utf8"), "incoming\n")
})
