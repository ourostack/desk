// fastGitAnswer and readUpstreamRefs read `.git` files instead of starting Git; every shape of checkout they accept or hand
// back to Git is pinned here against hand-built `.git` folders.

import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { deflateSync } from "node:zlib"
import { CHAINED_NAME, TOOL_COMMIT_ENV, hookScript, installCardGuard } from "../../../../../plugins/desk/mcp/src/desk/card-commit-guard.js"
import { remoteIdentityEnv } from "../../../../../plugins/desk/mcp/src/runtime/remote-identity.js"
import { fetchAhead, startBackgroundFetch, syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { commitOneFile, fastGitAnswer, fastLookup, hasGitDir, readUpstreamRefs, stripspace } from "../../../../../plugins/desk/mcp/src/runtime/fast-refs.js"
import { otherTextState } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { task_archive, task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitPaths, stagePaths } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { removeTreeSync } from "../_remove_tree.js"

const made = []
after(() => made.forEach((dir) => removeTreeSync(dir)))
function mkTempRoot(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)))
  made.push(dir)
  return dir
}

const A = "a".repeat(40)
const B = "b".repeat(40)

function put(file, text) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function checkout(overrides = {}) {
  const root = mkTempRoot("fast-refs-")
  const git = path.join(root, ".git")
  put(path.join(git, "HEAD"), "ref: refs/heads/main\n")
  put(path.join(git, "config"), overrides.config ?? '[remote "origin"]\n\turl = https://example.com/x.git\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n')
  put(path.join(git, "refs/heads/main"), `${A}\n`)
  put(path.join(git, "refs/remotes/origin/main"), `${B}\n`)
  return { root, git }
}

// A HOME with no Git configuration, so the user's own settings cannot change an answer.
async function quiet(run) {
  const keep = { ...process.env }
  const home = mkTempRoot("fast-refs-home-")
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key]
  Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: path.join(home, "none"), GIT_CONFIG_SYSTEM: path.join(home, "none") })
  delete process.env.XDG_CONFIG_HOME
  try {
    return await run(home)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in keep)) delete process.env[key]
    Object.assign(process.env, keep)
  }
}

test("readUpstreamRefs reads loose and packed refs and gives up on anything unusual", () => {
  const { root, git } = checkout()
  assert.deepEqual(readUpstreamRefs(root), { branch: "main", remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main", head: A, target: B })
  writeFileSync(path.join(git, "refs/remotes/origin/main"), "")
  assert.equal(readUpstreamRefs(root), null)
  writeFileSync(path.join(git, "packed-refs"), `# pack-refs\n${B} refs/remotes/origin/main\n`)
  assert.equal(readUpstreamRefs(root), null, "a damaged file still counts before a packed ref")
  rmSync(path.join(git, "refs/remotes/origin/main"))
  assert.equal(readUpstreamRefs(root).target, B)
  writeFileSync(path.join(git, "HEAD"), `${A}\n`)
  assert.equal(readUpstreamRefs(root), null)
  assert.equal(readUpstreamRefs(mkTempRoot("fast-refs-none-")), null)
  for (const config of ['[branch "main"]\n\tremote = .\n\tmerge = refs/heads/main\n', '[branch "main"]\n\tremote = origin\n\tmerge = refs/tags/x\n', '[branch "other"]\n\tremote = origin\n', ""]) {
    const other = checkout({ config })
    assert.equal(readUpstreamRefs(other.root), null)
  }
})

test("an upstream whose folder became a branch, or can't be opened, is left to Git", (t) => {
  const { root, git } = checkout({ config: '[remote "origin"]\n\turl = u\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/topic/one\n' })
  const folder = path.join(git, "refs/remotes/origin/topic")
  const one = ["rev-parse", "--verify", "-q", "refs/remotes/origin/topic/one"]
  put(path.join(git, "packed-refs"), `${A} refs/remotes/origin/topic/one\n`)
  assert.equal(readUpstreamRefs(root).target, A)
  assert.equal(fastGitAnswer(root, one).stdout, `${A}\n`)
  put(folder, `${B}\n`)
  assert.equal(readUpstreamRefs(root), null)
  assert.equal(fastGitAnswer(root, one), null)
  rmSync(folder)
  put(path.join(folder, "one"), `${B}\n`)
  assert.equal(readUpstreamRefs(root).target, B)
  chmodSync(folder, 0o000)
  t.after(() => chmodSync(folder, 0o755))
  let closed = false
  try { readFileSync(path.join(folder, "one")) } catch { closed = true }
  // Windows and an administrator can still read it.
  assert.equal(readUpstreamRefs(root)?.target, closed ? undefined : B)
})

test("a linked worktree whose repository's drive is gone is left to Git, without waiting for it", () => {
  // Windows gives a drive that isn't there as its own parent.
  const drive = process.platform === "win32" ? [..."ZYXWVUTSRQP"].map((l) => `${l}:/`).find((d) => !existsSync(d)) : "/no-such-drive/"
  const linked = mkTempRoot("fast-refs-gone-")
  put(path.join(linked, ".git"), `gitdir: ${drive}repo/.git/worktrees/w\n`)
  const answer = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { fastGitAnswer, readUpstreamRefs } from ${JSON.stringify(new URL("../../../../../plugins/desk/mcp/src/runtime/fast-refs.js", import.meta.url).href)}
    const root = ${JSON.stringify(linked)}
    console.log(JSON.stringify([fastGitAnswer(root, ["rev-parse", "--verify", "-q", "refs/remotes/origin/main"]), readUpstreamRefs(root)]))
  `], { encoding: "utf8", timeout: 60_000 })
  assert.equal(answer.stdout, "[null,null]\n", answer.stderr)
})

test("a linked worktree's HEAD and shared folder are found through its .git file", () => {
  const main = checkout()
  const linked = mkTempRoot("fast-refs-linked-")
  const gitDir = path.join(main.git, "worktrees", "w")
  put(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")
  put(path.join(gitDir, "commondir"), "../..\n")
  put(path.join(linked, ".git"), `gitdir: ${gitDir}\n`)
  assert.equal(readUpstreamRefs(linked).head, A)
  const lone = mkTempRoot("fast-refs-lone-")
  const loneDir = path.join(lone, "elsewhere")
  put(path.join(loneDir, "HEAD"), "ref: refs/heads/main\n")
  put(path.join(lone, ".git"), `gitdir: ${loneDir}\n`)
  assert.equal(readUpstreamRefs(lone), null)
  const bad = mkTempRoot("fast-refs-bad-")
  put(path.join(bad, ".git"), "nonsense\n")
  assert.equal(readUpstreamRefs(bad), null)
  assert.equal(fastGitAnswer(bad, ["rev-parse", "HEAD"]), null)
  assert.equal(fastGitAnswer(linked, ["rev-parse", "--git-path", "HEAD"]).stdout, `${path.join(gitDir, "HEAD")}\n`)
})

test("fastGitAnswer answers branch, commit and path questions from files", async () => {
  await quiet(() => {
    const { root, git } = checkout()
    const out = (args, input) => fastGitAnswer(root, args, input)?.stdout
    assert.equal(out(["symbolic-ref", "--short", "-q", "HEAD"]), "main\n")
    assert.equal(out(["symbolic-ref", "--quiet", "--short", "HEAD"]), "main\n")
    for (const args of [["rev-parse", "--verify", "-q", "HEAD"], ["rev-parse", "HEAD"], ["rev-parse", "--verify", "HEAD^{commit}"]]) assert.equal(out(args), `${A}\n`)
    assert.equal(out(["rev-parse", "--verify", "-q", "refs/heads/main"]), `${A}\n`)
    assert.equal(fastGitAnswer(root, ["rev-parse", "--verify", "-q", "refs/heads/nope"]), null)
    assert.equal(fastGitAnswer(root, ["rev-parse", "--verify", "-q", "refs/heads/a..b"]), null)
    assert.equal(out(["rev-parse", "--is-inside-work-tree"]), "true\n")
    assert.equal(out(["rev-parse", "--show-toplevel"]), `${realpathSync.native(root).replaceAll("\\", "/")}\n`)
    assert.equal(out(["rev-parse", "--show-prefix"]), "\n")
    assert.equal(out(["rev-parse", "--git-path", "hooks/pre-commit"]), `${path.join(git, "hooks/pre-commit")}\n`)
    assert.equal(out(["rev-parse", "--path-format=absolute", "--git-path", "HEAD", "--git-path", "config"]), `${path.join(git, "HEAD")}\n${path.join(git, "config")}\n`)
    assert.equal(fastGitAnswer(root, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD", "--oops"]), null)
    const indexPath = ["rev-parse", "--path-format=absolute", "--git-path", "index"]
    assert.equal(out(indexPath), `${path.join(git, "index")}\n`)
    const elsewhere = { ...process.env, GIT_INDEX_FILE: path.join(root, "other-index") }
    assert.equal(fastGitAnswer(root, indexPath, undefined, elsewhere), null)
    assert.equal(fastGitAnswer(root, ["rev-parse", "--git-path", "index.lock"], undefined, elsewhere).stdout, `${path.join(git, "index.lock")}\n`)
    assert.equal(out(["stripspace"], "a  \n\n\n\nb\n\n"), "a\n\nb\n")
    assert.equal(fastGitAnswer(root, ["stripspace"]), null)
    assert.equal(out(["config", "--get", "remote.origin.url"]), "https://example.com/x.git\n")
    assert.equal(out(["config", "--get", "branch.main.remote"]), "origin\n")
    assert.equal(fastGitAnswer(root, ["config", "--get", "remote.origin.pushurl"]), null)
    assert.equal(fastGitAnswer(root, ["log"]), null)
    const replacements = ["replace", "--list"]
    assert.equal(out(replacements), "", "a slow Git is not asked when there are none")
    assert.equal(fastGitAnswer(root, replacements, undefined, { ...process.env, GIT_REPLACE_REF_BASE: "refs/other/" }), null)
    const packedRefs = path.join(git, "packed-refs")
    const packed = existsSync(packedRefs) ? readFileSync(packedRefs, "utf8") : ""
    writeFileSync(packedRefs, `${packed}${A} refs/replace/${A}\n`)
    assert.equal(fastGitAnswer(root, replacements), null)
    writeFileSync(packedRefs, packed)
    put(path.join(git, "refs/replace", A), `${A}\n`)
    assert.equal(fastGitAnswer(root, replacements), null)
    rmSync(path.join(git, "refs/replace", A))
    assert.equal(out(replacements), "", "Git leaves the folder behind when the last replacement goes")
    writeFileSync(path.join(git, "config"), '[remote "origin"]\n\turl = a"b\n')
    assert.equal(fastGitAnswer(root, ["config", "--get", "remote.origin.url"]), null)
    writeFileSync(path.join(git, "config"), '[remote "origin"]\n\turl =\n')
    assert.equal(fastGitAnswer(root, ["config", "--get", "remote.origin.url"]), null)
    writeFileSync(path.join(git, "config"), '[include]\n\tpath = x\n[remote "origin"]\n\turl = u\n')
    assert.equal(fastGitAnswer(root, ["config", "--get", "remote.origin.url"]), null)
  })
})

test("a checkout's own refs and the remote's are answered as Git answers them, from the main checkout and a linked one", async () => {
  await quiet(() => {
    const root = initRepo("fast-refs-own-")
    put(path.join(root, "a.md"), "a\n")
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "seed"])
    const linked = path.join(mkTempRoot("fast-refs-own-linked-"), "w")
    run(root, ["worktree", "add", "-q", "--detach", linked])
    run(root, ["update-ref", "refs/worktree/desk-x/one", "HEAD"])
    run(linked, ["update-ref", "refs/worktree/desk-x/two", "HEAD"])
    run(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
    run(root, ["pack-refs", "--all"])
    for (const top of [root, linked]) for (const how of ["-q", "--quiet"]) for (const name of ["refs/worktree/desk-x/one", "refs/worktree/desk-x/two", "refs/worktree/none", "refs/remotes/origin/main"]) {
      const args = ["rev-parse", "--verify", how, name]
      const git = spawnSync("git", ["-C", top, ...args], { encoding: "utf8" }), fast = fastGitAnswer(top, args)
      assert.deepEqual([fast?.status, fast?.stdout], [git.status, git.stdout], `${name} in ${top === root ? "the main checkout" : "a linked one"}`)
    }
    assert.equal(fastGitAnswer(root, ["update-ref", "-d", "refs/worktree/none"])?.status, 0)
    assert.equal(fastGitAnswer(root, ["update-ref", "-d", "refs/worktree/desk-x/one"]), null, "one that is there is Git's to delete")
    // A folder, a name for another ref and the remote's HEAD are Git's to read.
    run(root, ["symbolic-ref", "refs/worktree/desk-x/link", "refs/heads/main"])
    for (const name of ["refs/worktree/desk-x", "refs/worktree/desk-x/link", "refs/worktree/../heads/main", "refs/remotes/origin/HEAD"])
      assert.equal(fastGitAnswer(root, ["rev-parse", "--verify", "-q", name]), null, name)
  })
})

test("a branch in any form is read as Git reads it, or left to Git, with an older packed value beside it or not", async () => {
  await quiet(() => {
    for (const packed of [false, true]) {
      const root = initRepo("fast-refs-form-"), linked = path.join(mkTempRoot("fast-refs-form-linked-"), "w"), refs = ["refs/remotes/origin/main", "refs/heads/other"]
      run(root, ["commit", "-q", "--allow-empty", "-m", "old"])
      for (const ref of refs) run(root, ["update-ref", ref, "HEAD"])
      if (packed) run(root, ["pack-refs", "--all"])
      run(root, ["commit", "-q", "--allow-empty", "-m", "new"])
      run(root, ["update-ref", "refs/remotes/origin/trunk", "HEAD"])
      run(root, ["worktree", "add", "-q", "--detach", linked])
      const now = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout
      for (const [form, text] of [["no file"], ["plain", now], ["symbolic", "ref: refs/remotes/origin/trunk\n"], ["empty", ""], ["damaged", "not a commit\n"], ["a folder"]]) for (const ref of refs) {
        const file = path.join(root, ".git", ref)
        rmSync(file, { force: true })
        if (text !== undefined) put(file, text)
        if (form === "a folder") mkdirSync(file, { recursive: true })
        for (const top of [root, linked]) {
          const args = ["rev-parse", "--verify", "-q", ref], fast = fastGitAnswer(top, args)
          if (form === "plain" || (form === "no file" && packed)) assert.notEqual(fast, null, "an ordinary ref needs no Git")
          if (fast === null) continue
          const real = spawnSync("git", ["-C", top, ...args], { encoding: "utf8" })
          assert.deepEqual([fast.status, fast.stdout], [real.status, real.stdout], `${ref}, ${form}, ${packed}`)
        }
      }
    }
  })
})

test("bytes Git already keeps aren't written again, and get the date a second write gives them", async () => {
  await quiet(() => {
    const root = initRepo("fast-refs-kept-"), bytes = "kept\r\ntwice\n"
    put(path.join(root, "a.md"), "a\n")
    run(root, ["add", "."])
    const plain = ["hash-object", "-w", "--stdin"], named = ["hash-object", "-w", "--path", "t/log.md", "--stdin"]
    for (const args of [plain, named]) assert.equal(fastGitAnswer(root, args, bytes), null, "the first write is Git's")
    const sha = spawnSync("git", ["-C", root, ...plain], { encoding: "utf8", input: bytes }).stdout
    const kept = path.join(root, ".git/objects", sha.slice(0, 2), sha.trim().slice(2)), old = new Date("2020-01-01T00:00:00Z")
    for (const args of [plain, named]) {
      utimesSync(kept, old, old)
      assert.equal(fastGitAnswer(root, args, bytes)?.stdout, sha)
      assert.ok(statSync(kept).mtimeMs > Date.now() - 60000)
    }
    // Rules for the file's name can change what Git stores.
    put(path.join(root, ".gitattributes"), "*.md text\n")
    assert.equal(fastGitAnswer(root, named, bytes), null)
    assert.equal(fastGitAnswer(root, plain, bytes, { GIT_OBJECT_DIRECTORY: path.join(root, "elsewhere") }), null)
    chmodSync(kept, 0o644)
    writeFileSync(kept, "damaged")
    assert.equal(fastGitAnswer(root, plain, bytes), null)
  })
})

test("runGit answers a branch question from files and asks Git for the rest", async () => {
  const { runGit } = await import("../../../../../plugins/desk/mcp/src/runtime/state-branch.js")
  const { root } = checkout()
  assert.deepEqual(await runGit({ cwd: root, args: ["symbolic-ref", "--quiet", "--short", "HEAD"] }), { ok: true, stdout: "main", stderr: "" })
  assert.equal((await runGit({ cwd: root, args: ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/zzz"] })).ok, false)
})

test("origin/HEAD, detached HEAD, a missing ref and a broken path hand the question to Git", async () => {
  await quiet(() => {
    const { root, git } = checkout()
    assert.equal(fastGitAnswer(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]), null)
    assert.equal(fastGitAnswer(root, ["symbolic-ref", "refs/remotes/origin/HEAD"]), null)
    put(path.join(git, "refs/remotes/origin/HEAD"), "ref: refs/remotes/origin/main\n")
    assert.equal(fastGitAnswer(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).stdout, "origin/main\n")
    assert.equal(fastGitAnswer(root, ["symbolic-ref", "refs/remotes/origin/HEAD"]).stdout, "refs/remotes/origin/main\n")
    writeFileSync(path.join(git, "refs/heads/main"), "")
    assert.equal(fastGitAnswer(root, ["rev-parse", "HEAD"]), null)
    assert.equal(fastGitAnswer(root, ["rev-parse", "--verify", "HEAD^{commit}"]), null)
    writeFileSync(path.join(git, "HEAD"), `${A}\n`)
    for (const args of [["symbolic-ref", "--short", "-q", "HEAD"], ["rev-parse", "HEAD"], ["rev-parse", "--verify", "HEAD^{commit}"]]) assert.equal(fastGitAnswer(root, args), null)
    assert.equal(fastGitAnswer(`${root}\0`, ["rev-parse", "HEAD"]), null)
    assert.equal(fastGitAnswer(mkTempRoot("fast-refs-none-"), ["rev-parse", "HEAD"]), null)
  })
})

test("a checkout Git must be asked about is left to Git", async () => {
  await quiet(() => {
    const { root, git } = checkout()
    mkdirSync(path.join(git, "reftable"))
    assert.equal(fastGitAnswer(root, ["rev-parse", "HEAD"]), null)
    const other = checkout()
    process.env.GIT_DIR = other.git
    assert.equal(fastGitAnswer(other.root, ["rev-parse", "HEAD"]), null)
    delete process.env.GIT_DIR
    assert.equal(fastGitAnswer(other.root, ["rev-parse", "HEAD"]).stdout, `${A}\n`)
    const away = checkout({ config: "[extensions]\n\trefstorage = files:///elsewhere\n" })
    for (const args of [["rev-parse", "HEAD"], ["rev-parse", "--verify", "-q", "refs/worktree/desk-x/one"], ["update-ref", "-d", "refs/worktree/desk-x/one"]])
      assert.equal(fastGitAnswer(away.root, args), null, "refs kept in another folder are Git's to read")
  })
})

test("a missing hook and an unset gpgSign are answered from files, any mention anywhere is left to Git", async () => {
  await quiet((home) => {
    const { root, git } = checkout()
    const gpg = ["config", "--type=bool", "--get", "commit.gpgSign"]
    const hook = ["hook", "run", "--ignore-missing", "pre-commit"]
    assert.deepEqual([fastGitAnswer(root, gpg).status, fastGitAnswer(root, gpg).stdout], [1, ""])
    assert.equal(fastGitAnswer(root, hook).skipped, true)
    assert.equal(fastGitAnswer(root, ["hook", "run", "--ignore-missing", "Bad Name"]), null)
    assert.equal(fastGitAnswer(root, ["hook", "run", "--ignore-missing"]), null)
    put(path.join(git, "hooks/pre-commit"), "#!/bin/sh\n")
    assert.equal(fastGitAnswer(root, hook), null)
    const quietHook = ["hook", "run", "--ignore-missing", "commit-msg"]
    writeFileSync(path.join(git, "config"), "[core]\n\thooksPath = h\n")
    assert.equal(fastGitAnswer(root, quietHook), null)
    for (const name of ["hooks", "hooks/pre-push"]) {
      assert.equal(fastGitAnswer(root, ["rev-parse", "--git-path", name]), null, "only Git knows where core.hooksPath leads")
      assert.equal(fastGitAnswer(root, ["rev-parse", "--path-format=absolute", "--git-path", name]), null)
    }
    assert.equal(fastGitAnswer(root, ["rev-parse", "--git-path", "HEAD"]).stdout, `${path.join(git, "HEAD")}\n`)
    writeFileSync(path.join(git, "config"), "[commit]\n\tgpgSign = true\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    writeFileSync(path.join(git, "config"), "")
    put(path.join(git, "config.worktree"), "[commit]\n\tgpgsign = true\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    writeFileSync(path.join(git, "config.worktree"), "")

    put(path.join(home, "inc"), "[commit]\n\tgpgsign = true\n")
    put(path.join(home, ".gitconfig"), "[include]\n\tpath = ~/inc\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    put(path.join(home, ".gitconfig"), "[include]\n\tpath = inc\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    put(path.join(home, "inc"), "[include]\n\tpath = inc\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    writeFileSync(path.join(home, ".gitconfig"), "")

    process.env.XDG_CONFIG_HOME = path.join(home, "xdg")
    put(path.join(home, "xdg/git/config"), "[commit]\n\tgpgsign = true\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    delete process.env.XDG_CONFIG_HOME
    put(path.join(home, ".config/git/config"), "[commit]\n\tgpgsign = true\n")
    assert.equal(fastGitAnswer(root, gpg), null)
    writeFileSync(path.join(home, ".config/git/config"), "")

    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "commit.gpgsign"
    process.env.GIT_CONFIG_VALUE_0 = "true"
    assert.equal(fastGitAnswer(root, gpg), null)
    delete process.env.GIT_CONFIG_COUNT
    delete process.env.GIT_CONFIG_KEY_0
    delete process.env.GIT_CONFIG_VALUE_0

    delete process.env.GIT_CONFIG_SYSTEM
    delete process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_NOSYSTEM = "1"
    fastGitAnswer(root, gpg)

    put(path.join(home, "global"), "[include]\n\tpath = global-inc\n")
    put(path.join(home, "global-inc"), "[user]\n\tname = x\n")
    process.env.GIT_CONFIG_GLOBAL = path.join(home, "global")
    delete process.env.HOME
    fastGitAnswer(root, gpg)
  })
})

test("Git-configured hooks are left to Git while absent hooks stay fast", async () => {
  await quiet((home) => {
    const { root, git } = checkout()
    const names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]
    for (const name of names) {
      const args = ["hook", "run", "--ignore-missing", name]
      writeFileSync(path.join(git, "config"), "")
      assert.equal(fastGitAnswer(root, args).skipped, true)
      writeFileSync(path.join(git, "config"), `[hook "mine"]\n\tevent = ${name}\n\tcommand = refuse\n`)
      assert.equal(fastGitAnswer(root, args), null, `${name} configured in the repository`)
    }

    writeFileSync(path.join(git, "config"), "")
    put(path.join(home, ".gitconfig"), '[hook "mine"]\n\tevent = post-commit\n\tcommand = refuse\n')
    assert.equal(fastGitAnswer(root, ["hook", "run", "--ignore-missing", "post-commit"]), null)
    writeFileSync(path.join(home, ".gitconfig"), "")
    const env = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "hook.mine.event", GIT_CONFIG_VALUE_0: "pre-commit" }
    assert.equal(fastGitAnswer(root, ["hook", "run", "--ignore-missing", "pre-commit"], undefined, env), null)
  })
})

test("whole saves respect configured Git hooks", async (t) => {
  await quiet(async (home) => {
    const git = (root, ...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
    const run = (root, ...args) => {
      const result = git(root, ...args)
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
      return result.stdout.trim()
    }
    const repo = () => {
      const root = mkTempRoot("configured-hook-save-")
      run(root, "init", "-q", "-b", "main")
      run(root, "config", "user.name", "Test")
      run(root, "config", "user.email", "test@example.com")
      put(path.join(root, "card.txt"), "before\n")
      run(root, "add", "card.txt")
      run(root, "commit", "-q", "-m", "seed")
      return root
    }
    const save = (root) => {
      put(path.join(root, "card.txt"), "after\n")
      assert.equal(stagePaths(root, ["card.txt"], spawnSync).ok, true)
      return commitPaths(root, ["card.txt"], "save", spawnSync)
    }
    const root = repo()
    const names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]
    for (const name of names) assert.equal(fastGitAnswer(root, ["hook", "run", "--ignore-missing", name]).skipped, true)
    assert.equal(save(root).ok, true)

    const probe = git(root, "-c", "hook.probe.event=pre-commit", "-c", "hook.probe.command=exit 37", "hook", "run", "--ignore-missing", "pre-commit")
    if (probe.status === 0) {
      t.skip("installed Git does not support configured hooks")
      return
    }
    assert.equal(probe.status, 37, probe.stderr)

    for (const scope of ["local", "global"]) {
      const target = repo()
      if (scope === "global") process.env.GIT_CONFIG_GLOBAL = path.join(home, ".gitconfig")
      run(target, "config", `--${scope}`, "hook.refuse.event", "pre-commit")
      run(target, "config", `--${scope}`, "hook.refuse.command", "echo refused >&2; exit 1")
      const before = run(target, "rev-parse", "HEAD")
      const result = save(target)
      assert.equal(result.ok, false, scope)
      assert.match(result.stderr, /refused/u)
      assert.equal(run(target, "rev-parse", "HEAD"), before, scope)
      assert.notEqual(git(target, "commit", "-m", "direct").status, 0)
      assert.equal(run(target, "rev-parse", "HEAD"), before, scope)
      if (scope === "global") {
        run(target, "config", "--global", "--remove-section", "hook.refuse")
      }
    }

    const target = repo()
    for (const [i, name] of names.entries()) {
      run(target, "config", `hook.event${i}.event`, name)
      run(target, "config", `hook.event${i}.command`, `echo ${name} >> .git/hook-events; :`)
    }
    assert.equal(save(target).ok, true)
    const events = path.join(target, ".git", "hook-events")
    const deadline = Date.now() + 5000
    while ((!readFileSync(events, "utf8").includes("post-commit")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual(readFileSync(events, "utf8").trim().split(/\r?\n/u), names)
  })
})

test("stripspace trims, collapses and ends with one newline", () => {
  assert.equal(stripspace("\n\n  a \t\n\n\n b\n\n\n"), "  a\n\n b\n")
  assert.equal(stripspace("\n \n"), "")
})

test("a remote lookup the files cannot answer still goes to Git", () => {
  const { root, git } = checkout()
  mkdirSync(path.join(git, "reftable"))
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" }
  assert.equal(remoteIdentityEnv({ root, args: ["fetch"], env, spawn: spawnSync, cache: new Map() }), env)
})

test("fetchAhead gives up quietly on a root it cannot read", async () => {
  assert.equal(await fetchAhead({ root: "bad\0root" }), "failed")
  assert.equal(await fetchAhead({ root: mkTempRoot("fast-refs-nofetch-") }), "skipped")
})

test("the background fetch repeats on a timer, once per root, and stops when asked", async () => {
  const calls = []
  const fetchFn = async ({ root }) => { calls.push(root) }
  const root = mkTempRoot("fast-refs-timer-")
  assert.equal(typeof startBackgroundFetch({ root, env: { NODE_TEST_CONTEXT: "child" }, fetchFn }), "function")
  startBackgroundFetch({ root })()
  startBackgroundFetch({ root, env: { NODE_TEST_CONTEXT: "child" }, intervalMs: 5 })()
  const stop = startBackgroundFetch({ root, env: {}, intervalMs: 5, fetchFn })
  startBackgroundFetch({ root, env: {}, intervalMs: 5, fetchFn })()
  for (let waited = 0; calls.length < 2 && waited < 5000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(calls.length >= 2, "the fetch ran more than once")
  stop()
  const seen = calls.length
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(calls.length <= seen + 1)
  const slow = startBackgroundFetch({ root, env: {}, intervalMs: 1, fetchFn: async () => { stop2(); await new Promise((resolve) => setTimeout(resolve, 20)) } })
  const stop2 = () => slow()
  await new Promise((resolve) => setTimeout(resolve, 80))
})

const run = (cwd, args) => {
  const answer = spawnSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" })
  assert.equal(answer.status, 0, `git ${args.join(" ")}: ${answer.stderr}`)
  return answer.stdout.trim()
}

function cloneOf(origin) {
  const dir = mkTempRoot("fast-refs-clone-")
  run(dir, ["clone", "-q", origin, "."])
  return dir
}

test("fetchAhead records a fetch that found nothing, a fast-forward, a divergence and a lost remote", async () => {
  await quiet(async () => {
    const origin = mkTempRoot("fast-refs-origin-")
    run(origin, ["init", "-q", "--bare", "-b", "main"])
    const seed = cloneOf(origin)
    writeFileSync(path.join(seed, "a.txt"), "one\n")
    run(seed, ["add", "."])
    run(seed, ["commit", "-q", "-m", "one"])
    run(seed, ["push", "-q", "origin", "HEAD:main"])
    const mine = cloneOf(origin)
    const env = { ...process.env }
    assert.equal(await fetchAhead({ root: mine, env }), "fetched")

    writeFileSync(path.join(seed, "a.txt"), "two\n")
    run(seed, ["commit", "-q", "-am", "two"])
    run(seed, ["push", "-q", "origin", "HEAD:main"])
    assert.equal(await fetchAhead({ root: mine, env }), "fetched")
    assert.notEqual(readUpstreamRefs(mine).head, readUpstreamRefs(mine).target)

    writeFileSync(path.join(mine, "b.txt"), "mine\n")
    run(mine, ["add", "."])
    run(mine, ["commit", "-q", "-m", "mine"])
    assert.equal(await fetchAhead({ root: mine, env }), "fetched")

    run(mine, ["remote", "set-url", "origin", path.join(origin, "gone")])
    assert.equal(await fetchAhead({ root: mine, env }), "failed")
  })
})

test("a pull whose waiting task log cannot be committed leaves the log for the next pull", async () => {
  await quiet(async () => {
    const root = mkTempRoot("fast-refs-log-")
    run(root, ["init", "-q", "-b", "main"])
    put(path.join(root, "t/task.md"), "card\n")
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "seed"])
    put(path.join(root, "t/log.md"), "entry\n")
    const hook = path.join(root, ".git/hooks/pre-commit")
    put(hook, "#!/bin/sh\nexit 1\n")
    chmodSync(hook, 0o755)
    await syncWorkspace({ root, env: { ...process.env } })
    assert.equal(run(root, ["status", "--porcelain", "--", "t/log.md"]).length > 0, true)
  })
})

test("fastGitAnswer and readUpstreamRefs work from nested subfolders and decline inside .git or missing paths (#2223)", async () => {
  await quiet(() => {
    const { root, git } = checkout()
    const sub = path.join(root, "track", "slug")
    mkdirSync(sub, { recursive: true })
    assert.equal(fastGitAnswer(sub, ["rev-parse", "--show-toplevel"]).stdout, `${realpathSync.native(root).replaceAll("\\", "/")}\n`)
    assert.equal(fastGitAnswer(sub, ["rev-parse", "--show-prefix"]).stdout, "track/slug/\n")
    assert.equal(fastGitAnswer(sub, ["rev-parse", "HEAD"]).stdout, `${A}\n`)
    assert.equal(fastGitAnswer(sub, ["symbolic-ref", "--short", "-q", "HEAD"]).stdout, "main\n")
    assert.equal(readUpstreamRefs(sub).head, A)
    // Inside .git or a missing path must hand back to Git (never misreport as inside work tree).
    assert.equal(fastGitAnswer(git, ["rev-parse", "--is-inside-work-tree"]), null)
    assert.equal(fastGitAnswer(path.join(root, "missing-sub"), ["rev-parse", "HEAD"]), null)
  })
})

test("fastGitAnswer answers absent partial-clone and promisor config from files and falls back when configured", async () => {
  await quiet(() => {
    const { root, git } = checkout()
    const partial = ["config", "--get", "extensions.partialclone"]
    const promisor = ["config", "--get", "remote.origin.promisor"]
    assert.deepEqual([fastGitAnswer(root, partial).status, fastGitAnswer(root, partial).stdout], [1, ""])
    assert.deepEqual([fastGitAnswer(root, promisor).status, fastGitAnswer(root, promisor).stdout], [1, ""])
    writeFileSync(path.join(git, "config"), "[extensions]\n\tpartialClone = origin\n")
    assert.equal(fastGitAnswer(root, partial), null)
    writeFileSync(path.join(git, "config"), '[remote "origin"]\n\tpromisor = true\n')
    assert.equal(fastGitAnswer(root, promisor), null)
  })
})

test("hasGitDir reports repositories and rejects non-git or invalid paths", () => {
  const { root } = checkout()
  const sub = path.join(root, "nested")
  mkdirSync(sub)
  assert.equal(hasGitDir(root), true)
  assert.equal(hasGitDir(sub), true)
  assert.equal(hasGitDir(mkTempRoot("fast-refs-nogit-")), false)
  assert.equal(hasGitDir(`${root}\0`), false)
})

test("fastGitAnswer answers sparseCheckout, filemode, and symlinks from local config and falls back on unusual settings", async () => {
  await quiet((home) => {
    const { root, git } = checkout()
    const sparse = ["config", "--get", "core.sparseCheckout"]
    const cone = ["config", "--get", "core.sparseCheckoutCone"]
    const filemode = ["config", "--bool", "--get", "core.filemode"]
    const symlinks = ["config", "--bool", "--get", "core.symlinks"]
    assert.deepEqual([fastGitAnswer(root, sparse).status, fastGitAnswer(root, sparse).stdout], [1, ""])
    assert.deepEqual([fastGitAnswer(root, cone).status, fastGitAnswer(root, cone).stdout], [1, ""])
    assert.deepEqual([fastGitAnswer(root, filemode).status, fastGitAnswer(root, filemode).stdout], [1, ""])
    assert.deepEqual([fastGitAnswer(root, symlinks).status, fastGitAnswer(root, symlinks).stdout], [1, ""])

    writeFileSync(path.join(git, "config"), "# comment\n; semi\n[core]\n\tfilemode = false\n\tsymlinks = yes\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n[other]\n\tfilemode = true\n")
    assert.equal(fastGitAnswer(root, sparse), null)
    assert.equal(fastGitAnswer(root, cone), null)
    assert.equal(fastGitAnswer(root, filemode).stdout, "false\n")
    assert.equal(fastGitAnswer(root, symlinks).stdout, "true\n")

    for (const bad of [
      "[core]\n\tfilemode\n",
      '[core]\n\tfilemode = "true"\n',
      "[core]\n\tfilemode = true # inline\n",
      "[core]\n\tfilemode = maybe\n",
      "[include]\n\tpath = extra\n[core]\n\tfilemode = true\n",
    ]) {
      writeFileSync(path.join(git, "config"), bad)
      assert.equal(fastGitAnswer(root, filemode), null, bad)
    }

    writeFileSync(path.join(git, "config"), "[core]\n\tfilemode = true\n")
    put(path.join(git, "config.worktree"), "[core]\n\tfilemode = false\n")
    assert.equal(fastGitAnswer(root, filemode), null)
    writeFileSync(path.join(git, "config.worktree"), "")

    put(path.join(home, ".gitconfig"), "[core]\n\tfilemode = false\n")
    assert.equal(fastGitAnswer(root, filemode), null)
    put(path.join(home, "loop"), "[include]\n\tpath = loop\n")
    put(path.join(home, ".gitconfig"), "[include]\n\tpath = loop\n")
    assert.equal(fastGitAnswer(root, filemode), null)
  })
})

test("fastGitAnswer skips Desk's own unmodified pre-commit guard only for tool commits with no chained hook", async () => {
  await quiet(() => {
    const { root, git } = checkout()
    const hookArgs = ["hook", "run", "--ignore-missing", "pre-commit"]
    const toolEnv = { [TOOL_COMMIT_ENV]: "1" }
    const preCommit = path.join(git, "hooks", "pre-commit")
    put(preCommit, hookScript())
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv)?.skipped, true)
    assert.equal(fastGitAnswer(root, hookArgs, undefined, {}), null)
    assert.equal(fastGitAnswer(root, hookArgs), null)

    // Any chained hook must run through real git hook execution.
    const chained = path.join(git, "hooks", CHAINED_NAME)
    put(chained, "#!/bin/sh\nexit 0\n")
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv), null)

    // Modified pre-commit hook must run through real git hook execution.
    const modified = checkout()
    put(path.join(modified.git, "hooks", "pre-commit"), `${hookScript()}# custom\n`)
    assert.equal(fastGitAnswer(modified.root, hookArgs, undefined, toolEnv), null)

    // Non-file pre-commit entry must run through real git hook execution.
    const nonFile = checkout()
    mkdirSync(path.join(nonFile.git, "hooks", "pre-commit"), { recursive: true })
    assert.equal(fastGitAnswer(nonFile.root, hookArgs, undefined, toolEnv), null)
  })
})

test("task_archive with realGit wrapper uses fastGitAnswer and avoids redundant git and pre-commit spawns", async () => {
  await quiet(async () => {
    const root = mkTempRoot("fast-refs-archive-")
    mkdirSync(path.join(root, "_meta"), { recursive: true })
    mkdirSync(path.join(root, "_archive"), { recursive: true })
    writeFileSync(path.join(root, "_meta", "fixture.md"), "seed\n")
    run(root, ["init", "-q", "-b", "main"])
    run(root, ["config", "user.name", "T"])
    run(root, ["config", "user.email", "t@example.com"])
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "baseline"])
    await task_create({ deskRoot: root, input: { track: "t", slug: "s", title: "S", status: "done" }, schedulePush: () => {} })
    assert.equal(installCardGuard(root).state, "installed")
    const calls = []
    const counted = (file, args, options) => {
      calls.push(args.slice(2).join(" "))
      return spawnSync(file, args, options)
    }
    counted.real = spawnSync
    const archived = await task_archive({ deskRoot: root, input: { track: "t", slug: "s" }, spawnGit: counted, schedulePush: () => {} })
    assert.equal(archived.status, "archived")
    assert.equal(calls.some((cmd) => cmd.startsWith("hook run")), false, `unexpected hook spawn: ${JSON.stringify(calls)}`)
    assert.equal(calls.some((cmd) => cmd.startsWith("rev-parse")), false, `unexpected rev-parse spawn: ${JSON.stringify(calls)}`)
    assert.equal(calls.some((cmd) => cmd.startsWith("symbolic-ref")), false, `unexpected symbolic-ref spawn: ${JSON.stringify(calls)}`)
    assert.equal(calls.some((cmd) => cmd.includes("core.filemode") || cmd.includes("core.symlinks") || cmd.includes("core.sparseCheckout")), false,
      `unexpected config spawn: ${JSON.stringify(calls)}`)
    assert.equal(calls.some((cmd) => cmd === "stripspace"), false, `unexpected stripspace spawn: ${JSON.stringify(calls)}`)
  })
})

test("fastGitAnswer honors Git's GIT_CONFIG_COUNT boundary, ignoring stale entries and deferring on malformed env config (#2503)", async () => {
  await quiet(() => {
    const { root } = checkout()
    const gpg = ["config", "--type=bool", "--get", "commit.gpgSign"]
    const clearEnvConfig = () => {
      for (const key of Object.keys(process.env)) {
        if (key === "GIT_CONFIG" || key === "GIT_CONFIG_PARAMETERS" || key === "GIT_CONFIG_COUNT" ||
            key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) {
          delete process.env[key]
        }
      }
    }

    // Leftover GIT_CONFIG_KEY_1/VALUE_1 at index >= GIT_CONFIG_COUNT must be ignored, matching real Git.
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "init.defaultBranch"
    process.env.GIT_CONFIG_VALUE_0 = "main"
    process.env.GIT_CONFIG_KEY_1 = "commit.gpgsign"
    process.env.GIT_CONFIG_VALUE_1 = "true"
    assert.deepEqual([fastGitAnswer(root, gpg)?.status, fastGitAnswer(root, gpg)?.stdout], [1, ""])
    const realStale = spawnSync("git", ["-C", root, ...gpg], { encoding: "utf8", env: process.env })
    assert.equal(realStale.status, 1, "real Git ignores indices >= GIT_CONFIG_COUNT")

    // Raising GIT_CONFIG_COUNT to 2 brings index 1 into range, so fastGitAnswer defers to Git.
    process.env.GIT_CONFIG_COUNT = "2"
    assert.equal(fastGitAnswer(root, gpg), null)

    // Absent, empty, or zero GIT_CONFIG_COUNT ignores all GIT_CONFIG_KEY_* / GIT_CONFIG_VALUE_*.
    clearEnvConfig()
    process.env.GIT_CONFIG_KEY_0 = "commit.gpgsign"
    process.env.GIT_CONFIG_VALUE_0 = "true"
    assert.equal(fastGitAnswer(root, gpg)?.status, 1)
    process.env.GIT_CONFIG_COUNT = ""
    assert.equal(fastGitAnswer(root, gpg)?.status, 1)
    process.env.GIT_CONFIG_COUNT = "0"
    assert.equal(fastGitAnswer(root, gpg)?.status, 1)

    // Invalid GIT_CONFIG_COUNT values fail closed to Git.
    for (const badCount of ["-1", "abc", " 1 ", "+1"]) {
      clearEnvConfig()
      process.env.GIT_CONFIG_COUNT = badCount
      assert.equal(fastGitAnswer(root, gpg), null, `invalid count ${JSON.stringify(badCount)} must defer to Git`)
    }

    // Missing key, missing value, sectionless key, or include directive within count fail closed to Git.
    clearEnvConfig()
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_VALUE_0 = "true"
    assert.equal(fastGitAnswer(root, gpg), null, "missing key must defer to Git")

    clearEnvConfig()
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "init.defaultBranch"
    assert.equal(fastGitAnswer(root, gpg), null, "missing value must defer to Git")

    for (const badKey of ["", "nodot", "include.path", "includeIf.gitdir:/.path"]) {
      clearEnvConfig()
      process.env.GIT_CONFIG_COUNT = "1"
      process.env.GIT_CONFIG_KEY_0 = badKey
      process.env.GIT_CONFIG_VALUE_0 = "x"
      assert.equal(fastGitAnswer(root, gpg), null, `key ${JSON.stringify(badKey)} must defer to Git`)
    }

    // GIT_CONFIG_PARAMETERS respects unrelated keys, defers on matching keys and include directives.
    clearEnvConfig()
    process.env.GIT_CONFIG_PARAMETERS = "'init.defaultBranch=main'"
    assert.equal(fastGitAnswer(root, gpg)?.status, 1)
    process.env.GIT_CONFIG_PARAMETERS = "'commit.gpgsign=true'"
    assert.equal(fastGitAnswer(root, gpg), null)
    process.env.GIT_CONFIG_PARAMETERS = "'include.path=/dev/null'"
    assert.equal(fastGitAnswer(root, gpg), null)

    // GIT_CONFIG file override defers to Git.
    clearEnvConfig()
    process.env.GIT_CONFIG = path.join(root, "override.gitconfig")
    assert.equal(fastGitAnswer(root, gpg), null)
  })
})

function signIndex(body) {
  return Buffer.concat([body, createHash("sha1").update(body).digest()])
}

function makeIndexEntry(entryPath, { mode = 0o100644, sha = A, flags = 0 } = {}) {
  const name = Buffer.from(entryPath, "utf8")
  const rawLen = 62 + name.length
  const total = (rawLen + 8) & ~7
  const buf = Buffer.alloc(total)
  buf.writeUInt32BE(mode, 24)
  Buffer.from(sha, "hex").copy(buf, 40)
  buf.writeUInt16BE(flags | (name.length & 0x0fff), 60)
  name.copy(buf, 62)
  return buf
}

function makeIndex(entries, { version = 2, count = entries.length, tail = Buffer.alloc(0) } = {}) {
  const header = Buffer.alloc(12)
  header.write("DIRC", 0, "ascii")
  header.writeUInt32BE(version, 4)
  header.writeUInt32BE(count, 8)
  return signIndex(Buffer.concat([header, ...entries, tail]))
}

function writeLooseObject(gitDir, type, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8")
  const raw = Buffer.concat([Buffer.from(`${type} ${payload.length}\0`, "ascii"), payload])
  const sha = createHash("sha1").update(raw).digest("hex")
  const file = path.join(gitDir, "objects", sha.slice(0, 2), sha.slice(2))
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, deflateSync(raw))
  return sha
}

function initRepo(prefix) {
  const root = mkTempRoot(prefix)
  run(root, ["init", "-q", "-b", "main"])
  run(root, ["config", "user.name", "T"])
  run(root, ["config", "user.email", "t@example.com"])
  return root
}

test("fastGitAnswer answers ls-files -s, ls-tree, hash-object, diff --cached, ls-files --others, and clean diff --name-only from .git", async () => {
  await quiet((home) => {
    const root = initRepo("fast-refs-preflight-")
    const gitDir = path.join(root, ".git")
    put(path.join(root, "t/card/task.md"), "card\n")
    put(path.join(root, "t/card/companion.txt"), "peer\n")
    put(path.join(root, "t/card/nested/deep.txt"), "deep\n")
    put(path.join(root, "t/track.md"), "track\n")
    put(path.join(root, "other/skip.txt"), "skip\n")
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "seed"])
    const head = run(root, ["rev-parse", "HEAD"])
    const headTree = run(root, ["rev-parse", "HEAD^{tree}"])

    const real = (args, input) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", input, env: process.env })
    const parity = (args, input) => {
      const fast = fastGitAnswer(root, args, input)
      assert.notEqual(fast, null, `expected fast answer for ${args.join(" ")}`)
      const actual = real(args, input)
      assert.equal(fast.status, actual.status, args.join(" "))
      assert.equal(fast.stdout, actual.stdout, args.join(" "))
    }

    // ls-files -s -z
    parity(["ls-files", "-s", "-z", "--", "t/card"])
    parity(["ls-files", "-s", "-z", "--", "t/_archive/card"])
    parity(["ls-files", "-s", "-z", "--", "t/track.md"])
    parity(["ls-files", "-s", "-z", "--", "t/card", "t/track.md"])

    // ls-tree -r -z (commit SHA and direct tree SHA, including missing archive path and sibling dir skip)
    parity(["ls-tree", "-r", "-z", head, "--", "t/card"])
    parity(["ls-tree", "-r", "-z", head, "--", "t/_archive/card"])
    parity(["ls-tree", "-r", "-z", head, "--", "t/track.md"])
    parity(["ls-tree", "-r", "-z", headTree, "--", "t/card"])
    parity(["ls-tree", "-r", "-z", head, "--", "t/card/nested"])
    // One folder, its folders included.
    parity(["ls-tree", "-z", "--full-tree", head])
    parity(["ls-tree", "-z", "--full-tree", run(root, ["rev-parse", `${head}:t`])])

    // hash-object --stdin and --path --stdin (string and Buffer)
    parity(["hash-object", "--stdin"], "card\n")
    parity(["hash-object", "--stdin"], Buffer.from("peer\n"))
    parity(["hash-object", "--path", "t/card/companion.txt", "--stdin"], Buffer.from("peer\n"))
    parity(["hash-object", "--path", "t/card/companion.txt", "--stdin"], "peer\n")

    // Comments and blank lines in attributes files do not disable the fast path.
    put(path.join(root, ".gitattributes"), "\n# comment only\n")
    put(path.join(gitDir, "info/attributes"), "# empty\n")
    parity(["hash-object", "--path", "t/card/companion.txt", "--stdin"], "peer\n")

    // Clean diff --cached, ls-files --others, and diff --name-only (-z and newline)
    parity(["diff", "--cached", "--name-only", "-z", "--", "t/card"])
    parity(["diff", "--cached", "--name-only", "--", "t/track.md"])
    parity(["ls-files", "--others", "-z", "--", "t/card"])
    parity(["ls-files", "--others", "--", "t/track.md"])
    parity(["ls-files", "--others", "--", "t/absent.md"])
    parity(["diff", "--name-only", "-z", "--", "t/card"])
    parity(["diff", "--name-only", "--", "t/track.md"])
    parity(["diff", "--name-only", "--", "t/_archive/card"])

    // Staged modification, staged addition, and staged deletion in diff --cached
    put(path.join(root, "t/card/task.md"), "card v2\n")
    run(root, ["add", "t/card/task.md"])
    parity(["diff", "--cached", "--name-only", "-z", "--", "t/card"])
    parity(["diff", "--cached", "--name-only", "--", "t/card"])
    put(path.join(root, "t/card/added.txt"), "new\n")
    run(root, ["add", "t/card/added.txt"])
    parity(["diff", "--cached", "--name-only", "-z", "--", "t/card"])
    run(root, ["reset", "-q", "HEAD", "--", "t/card"])
    rmSync(path.join(root, "t/card/added.txt"))
    run(root, ["checkout", "-q", "--", "t/card/task.md"])
    run(root, ["rm", "-q", "--cached", "t/card/companion.txt"])
    parity(["diff", "--cached", "--name-only", "--", "t/card"])
    run(root, ["reset", "-q", "HEAD", "--", "t/card/companion.txt"])

    // Untracked files (including nested and symlink) in ls-files --others
    put(path.join(root, "t/card/extra.txt"), "untracked\n")
    put(path.join(root, "t/card/sub/b.txt"), "b\n")
    put(path.join(root, "t/card/sub/a.txt"), "a\n")
    parity(["ls-files", "--others", "-z", "--", "t/card"])
    parity(["ls-files", "--others", "--", "t/card"])
    if (process.platform !== "win32") {
      symlinkSync("extra.txt", path.join(root, "t/card/link.txt"))
      parity(["ls-files", "--others", "-z", "--", "t/card"])
      rmSync(path.join(root, "t/card/link.txt"))
    }
    rmSync(path.join(root, "t/card/extra.txt"))
    removeTreeSync(path.join(root, "t/card/sub"))

    // Submodule (160000) in loose tree object
    const subSha = "c".repeat(40)
    const subTree = writeLooseObject(gitDir, "tree", Buffer.concat([
      Buffer.from("160000 sub\0", "ascii"),
      Buffer.from(subSha, "hex"),
    ]))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", subTree, "--", "sub"])?.stdout, `160000 commit ${subSha}\tsub\0`)

    // Unset core.filemode defaults to true; core.filemode = false ignores execute bit.
    run(root, ["config", "--unset", "core.filemode"])
    parity(["diff", "--name-only", "--", "t/card"])
    run(root, ["config", "core.filemode", "false"])
    if (process.platform !== "win32") chmodSync(path.join(root, "t/card/task.md"), 0o755)
    parity(["diff", "--name-only", "--", "t/card"])
    run(root, ["config", "core.filemode", "true"])
    if (process.platform !== "win32") {
      assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
      chmodSync(path.join(root, "t/card/task.md"), 0o644)
    }

    // XDG_CONFIG_HOME global attributes file check (empty/missing passes, rule defers to Git).
    process.env.XDG_CONFIG_HOME = path.join(home, "xdg-attrs")
    parity(["hash-object", "--path", "t/card/companion.txt", "--stdin"], "peer\n")
    put(path.join(home, "xdg-attrs/git/attributes"), "*.txt text\n")
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/companion.txt", "--stdin"], "peer\n"), null)
    delete process.env.XDG_CONFIG_HOME
    put(path.join(home, ".config/git/attributes"), "*.txt text\n")
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/companion.txt", "--stdin"], "peer\n"), null)
    rmSync(path.join(home, ".config/git/attributes"))
  })
})

test("fastGitAnswer defers index, tree, hash-object, diff, and untracked edge cases to real Git", async () => {
  await quiet(() => {
    const root = initRepo("fast-refs-fallbacks-")
    const gitDir = path.join(root, ".git")
    put(path.join(root, "t/card/task.md"), "card\n")
    put(path.join(root, "t/card/companion.txt"), "peer\n")
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "seed"])
    const head = run(root, ["rev-parse", "HEAD"])

    // Env overrides (process.env and per-call env)
    assert.equal(fastGitAnswer(root, ["rev-parse", "HEAD"], undefined, { GIT_DIR: gitDir }), null)
    assert.equal(fastGitAnswer(root, ["rev-parse", "HEAD"], undefined, { GIT_COMMON_DIR: gitDir }), null)
    assert.equal(fastGitAnswer(root, ["rev-parse", "HEAD"], undefined, { GIT_WORK_TREE: root }), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "t/card"], undefined, { GIT_INDEX_FILE: path.join(gitDir, "index") }), null)
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", head, "--", "t/card"], undefined, { GIT_OBJECT_DIRECTORY: path.join(gitDir, "objects") }), null)
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", head, "--", "t/card"], undefined, { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(gitDir, "objects") }), null)
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n", { GIT_ATTR_SOURCE: "HEAD" }), null)

    // Non-plain pathspecs and subfolder cwd
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "t/*"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", ":(literal)t/card"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "../t"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "--", "t/card"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "t/card"]), null)
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", head, "--", "t/*"]), null)
    assert.equal(fastGitAnswer(path.join(root, "t"), ["ls-files", "-s", "-z", "--", "card"]), null)

    // Clean-filter / attributes / CR-with-system-config fallbacks
    put(path.join(root, "t/.gitattributes"), "*.md text\n")
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n"), null)
    rmSync(path.join(root, "t/.gitattributes"))
    put(path.join(root, ".gitattributes"), "*.md text\n")
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n"), null)
    rmSync(path.join(root, ".gitattributes"))
    put(path.join(gitDir, "info/attributes"), "*.md text\n")
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n"), null)
    rmSync(path.join(gitDir, "info/attributes"))

    const savedSys = process.env.GIT_CONFIG_SYSTEM
    const savedHome = process.env.HOME
    delete process.env.GIT_CONFIG_SYSTEM
    delete process.env.GIT_CONFIG_NOSYSTEM
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "line\r\n"), null)
    delete process.env.HOME
    fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n")
    process.env.HOME = savedHome
    process.env.GIT_CONFIG_NOSYSTEM = "1"
    assert.notEqual(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "line\r\n"), null)
    process.env.GIT_CONFIG_SYSTEM = savedSys
    delete process.env.GIT_CONFIG_NOSYSTEM

    // Config guards (autocrlf, objectformat, filemode in outer config)
    run(root, ["config", "core.autocrlf", "true"])
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n"), null)
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    run(root, ["config", "--unset", "core.autocrlf"])

    const savedConfig = readFileSync(path.join(gitDir, "config"), "utf8")
    writeFileSync(path.join(gitDir, "config"), `${savedConfig}\n[extensions]\n\tobjectformat = sha256\n`)
    assert.equal(fastGitAnswer(root, ["hash-object", "--stdin"], "card\n"), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "t/card"]), null)
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", head, "--", "t/card"]), null)
    writeFileSync(path.join(gitDir, "config"), savedConfig)

    // Dirty worktree, missing file, non-100644 mode, unmerged entry, potential rename, non-ASCII without -z
    put(path.join(root, "t/card/task.md"), "dirty\n")
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    rmSync(path.join(root, "t/card/task.md"))
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    run(root, ["checkout", "-q", "--", "t/card/task.md"])

    // Potential rename (both add and delete under same pathspec) defers diff --cached to Git
    put(path.join(root, "t/card/moved.txt"), "peer\n")
    run(root, ["add", "t/card/moved.txt"])
    run(root, ["rm", "-q", "--cached", "t/card/companion.txt"])
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "-z", "--", "t/card"]), null)
    run(root, ["reset", "-q", "HEAD", "--", "t/card"])
    rmSync(path.join(root, "t/card/moved.txt"))

    // Non-ASCII names without -z defer to Git (formatPaths); UTF-8 byte order matches Git (U+FF01 < U+1F600 in UTF-8, opposite in UTF-16).
    put(path.join(root, "t/card/café.txt"), "x\n")
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "--", "t/card"]), null)
    assert.notEqual(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card"]), null)
    rmSync(path.join(root, "t/card/café.txt"))
    put(path.join(root, "t/card/😀.txt"), "a\n")
    put(path.join(root, "t/card/！.txt"), "b\n")
    const utf8Others = fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card"])
    assert.equal(utf8Others?.stdout, spawnSync("git", ["-C", root, "ls-files", "--others", "-z", "--", "t/card"], { encoding: "utf8", env: process.env }).stdout)
    run(root, ["add", "t/card/😀.txt", "t/card/！.txt"])
    const utf8Cached = fastGitAnswer(root, ["diff", "--cached", "--name-only", "-z", "--", "t/card"])
    assert.equal(utf8Cached?.stdout, spawnSync("git", ["-C", root, "diff", "--cached", "--name-only", "-z", "--", "t/card"], { encoding: "utf8", env: process.env }).stdout)
    run(root, ["reset", "-q", "HEAD", "--", "t/card"])
    rmSync(path.join(root, "t/card/😀.txt"))
    rmSync(path.join(root, "t/card/！.txt"))

    // Per-call env config overrides (including lowercase keys and empty-string overrides) and GIT_ICASE_PATHSPECS defer to Git.
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\r\n", { GIT_CONFIG_PARAMETERS: "'core.autocrlf=true'" }), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "t/card"], undefined, { git_index_file: "/nonexistent" }), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "t/card"], undefined, { GIT_INDEX_FILE: "" }), null)
    assert.equal(fastGitAnswer(root, ["rev-parse", "HEAD"], undefined, { GIT_DIR: "" }), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "t/card"], undefined, { GIT_ICASE_PATHSPECS: "1" }), null)
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", head, "--", "t/card"], undefined, { GIT_ICASE_PATHSPECS: "1" }), null)

    // Windows drive-letter pathspecs, attr.tree, diff.orderFile, core.worktree, core.bare, and NFD filenames defer to Git.
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "C:/repo/t/card"]), null)
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n", { GIT_CONFIG_PARAMETERS: `'attr.tree=${head}'` }), null)
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"], undefined, { GIT_CONFIG_PARAMETERS: `'core.worktree=${root}'` }), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "--", "t/card"], undefined, { GIT_CONFIG_PARAMETERS: `'core.worktree=${root}'` }), null)
    run(root, ["config", "core.bare", "true"])
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "--", "t/card"]), null)
    run(root, ["config", "core.bare", "false"])

    put(path.join(root, "t/card/z.txt"), "z\n")
    put(path.join(root, "t/card/a.txt"), "a\n")
    run(root, ["add", "t/card/z.txt", "t/card/a.txt"])
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "-z", "--", "t/card"], undefined, { GIT_CONFIG_PARAMETERS: "'diff.orderFile=order.txt'" }), null)
    run(root, ["reset", "-q", "HEAD", "--", "t/card"])
    rmSync(path.join(root, "t/card/z.txt"))
    rmSync(path.join(root, "t/card/a.txt"))

    // NFD pathspec or NFD on-disk entry defers fastUntracked to Git (macOS core.precomposeunicode).
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card/cafe\u0301.txt"]), null)
    if (process.platform !== "win32") {
      put(path.join(root, "t/card/cafe\u0301.txt"), "nfd\n")
      assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card"]), null)
      assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card/task.md"]), null)
      rmSync(path.join(root, "t/card/cafe\u0301.txt"))
    }

    // .git pathspecs and case-differing untracked pathspecs defer to Git.
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "--", ".git/config"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "--", ".git"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "--", "T/Card"]), null)

    // Index-only .gitattributes defers hash-object --path and diff --name-only to Git.
    put(path.join(root, "t/.gitattributes"), "*.md ident\n")
    run(root, ["add", "t/.gitattributes"])
    rmSync(path.join(root, "t/.gitattributes"))
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "t/card/task.md", "--stdin"], "card\n"), null)
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    run(root, ["reset", "-q", "HEAD", "--", "t/.gitattributes"])

    // Case-insensitive collision in ls-files -s, ls-files --others, diff --cached, diff --name-only
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "T/Card"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "T/Card/Task.md"]), null)
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "T/Card"]), null)
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "T/Card"]), null)
    if (process.platform !== "win32") {
      // Nested .git dir (child and ancestor), symlinked ancestor in others & worktree diff, case-differing untracked file, and FIFO
      mkdirSync(path.join(root, "t/card/subrepo/.git"), { recursive: true })
      put(path.join(root, "t/card/subrepo/inner/u.txt"), "u\n")
      assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card"]), null)
      assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card/subrepo/inner"]), null)
      removeTreeSync(path.join(root, "t/card/subrepo"))

      symlinkSync(path.join(root, "t/card"), path.join(root, "t/alias"))
      assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/alias/task.md"]), null)
      rmSync(path.join(root, "t/alias"))

      // Symlinked tracked directory in fastWorktreeCleanDiff must defer to Git.
      const realCard = path.join(root, "real_card")
      mkdirSync(realCard)
      put(path.join(realCard, "task.md"), "card\n")
      put(path.join(realCard, "companion.txt"), "peer\n")
      removeTreeSync(path.join(root, "t/card"))
      symlinkSync(realCard, path.join(root, "t/card"))
      assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
      rmSync(path.join(root, "t/card"))
      removeTreeSync(realCard)
      run(root, ["checkout", "-q", "--", "t/card"])

      // A Mac's disk usually takes TASK.md for task.md, so only a disk that tells them apart gets a second, untracked file here.
      const oneFile = existsSync(path.join(root, "t/card/TASK.md"))
      put(path.join(root, "t/card/TASK.md"), "upper\n")
      const others = ["ls-files", "--others", "-z", "--", "t/card"]
      if (oneFile) assert.equal(fastGitAnswer(root, others)?.stdout, run(root, others))
      else assert.equal(fastGitAnswer(root, others), null)
      rmSync(path.join(root, "t/card/TASK.md"))
      if (oneFile) run(root, ["checkout", "-q", "--", "t/card/task.md"])

      const fifo = path.join(root, "t/card/pipe")
      if (spawnSync("mkfifo", [fifo]).status === 0) {
        assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "t/card"]), null)
        rmSync(fifo)
      }
    }

    // Detached HEAD and unborn HEAD defer diff --cached to Git
    writeFileSync(path.join(gitDir, "HEAD"), `${head}\n`)
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "t/card"]), null)
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/unborn\n")
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "t/card"]), null)
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")

    // Unreadable outer config makes plainWorktree return null; malformed local core.filemode makes localCoreBool return null.
    process.env.GIT_CONFIG = path.join(root, "missing")
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    delete process.env.GIT_CONFIG
    run(root, ["config", "core.filemode", "maybe"])
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "t/card"]), null)
    run(root, ["config", "core.filemode", "true"])

    // Packed objects (after git gc) defer ls-tree and diff --cached to Git
    run(root, ["gc", "-q"])
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", head, "--", "t/card"]), null)
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "t/card"]), null)
  })
})

test("fastGitAnswer validates binary .git/index and loose object integrity before answering", async () => {
  await quiet(() => {
    const { root, git: gitDir } = checkout()
    const indexPath = path.join(gitDir, "index")

    // Missing index
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "a.txt"]), null)
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "a.txt"]), null)
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "a.txt"]), null)

    // Short / bad magic / wrong version / corrupt checksum
    writeFileSync(indexPath, "short")
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    writeFileSync(indexPath, signIndex(Buffer.alloc(12)))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    writeFileSync(indexPath, makeIndex([], { version: 4 }))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    const valid = makeIndex([makeIndexEntry("a.txt")])
    valid[valid.length - 1] ^= 0xff
    writeFileSync(indexPath, valid)
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)

    // Truncated entry (count=1 with 0 bytes), extended flag bit, missing NUL before bodyEnd
    writeFileSync(indexPath, makeIndex([], { count: 1 }))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    writeFileSync(indexPath, makeIndex([makeIndexEntry("a.txt", { flags: 0x4000 })]))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    const noNul = Buffer.alloc(64, 0x41)
    noNul.writeUInt16BE(2, 60)
    writeFileSync(indexPath, makeIndex([noNul]))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)

    // Trailing extensions: safe TREE passes; truncated, unknown (link), and oversized fail closed
    const safeExt = Buffer.concat([Buffer.from("TREE", "ascii"), Buffer.from([0, 0, 0, 2]), Buffer.from("ok")])
    writeFileSync(indexPath, makeIndex([makeIndexEntry("a.txt")], { tail: safeExt }))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"])?.stdout, `100644 ${A} 0\ta.txt\0`)
    writeFileSync(indexPath, makeIndex([], { tail: Buffer.from("TRE") }))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    const linkExt = Buffer.concat([Buffer.from("link", "ascii"), Buffer.from([0, 0, 0, 0])])
    writeFileSync(indexPath, makeIndex([], { tail: linkExt }))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)
    const bigExt = Buffer.concat([Buffer.from("TREE", "ascii"), Buffer.from([0, 0, 0, 99])])
    writeFileSync(indexPath, makeIndex([], { tail: bigExt }))
    assert.equal(fastGitAnswer(root, ["ls-files", "-s", "-z", "--", "a.txt"]), null)

    // Stage != 0 (conflict), 160000 submodule, quoted names without -z, and non-100644 mode defer appropriately
    const blob = writeLooseObject(gitDir, "blob", "x\n")
    const tree = writeLooseObject(gitDir, "tree", Buffer.concat([Buffer.from("100644 a.txt\0", "ascii"), Buffer.from(blob, "hex")]))
    const commit = writeLooseObject(gitDir, "commit", `tree ${tree}\n`)
    writeFileSync(path.join(gitDir, "refs/heads/main"), `${commit}\n`)
    writeFileSync(indexPath, makeIndex([makeIndexEntry("a.txt", { sha: blob, flags: 0x2000 })]))
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "a.txt"]), null)
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "a.txt"]), null)
    writeFileSync(indexPath, makeIndex([makeIndexEntry("a.txt", { mode: 0o100755, sha: blob })]))
    assert.equal(fastGitAnswer(root, ["diff", "--name-only", "--", "a.txt"]), null)
    // Quoted path without -z tested cross-platform via synthetic index entry (no illegal Windows NTFS filename).
    writeFileSync(indexPath, makeIndex([makeIndexEntry('a"b.txt', { sha: blob })]))
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", 'a"b.txt']), null)
    // Tracked 160000 gitlink (exact and differing case) defers ls-files --others and diff --cached.
    put(path.join(root, "mod/sub/u.txt"), "u\n")
    writeFileSync(indexPath, makeIndex([makeIndexEntry("Mod", { mode: 0o160000, sha: A })]))
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "mod"]), null)
    assert.equal(fastGitAnswer(root, ["ls-files", "--others", "-z", "--", "mod/sub"]), null)
    writeFileSync(indexPath, makeIndex([makeIndexEntry("mod", { mode: 0o160000, sha: A })]))
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "mod"]), null)
    const subHeadTree = writeLooseObject(gitDir, "tree", Buffer.concat([Buffer.from("160000 mod\0", "ascii"), Buffer.from(A, "hex")]))
    const subHeadCommit = writeLooseObject(gitDir, "commit", `tree ${subHeadTree}\n`)
    writeFileSync(path.join(gitDir, "refs/heads/main"), `${subHeadCommit}\n`)
    writeFileSync(indexPath, makeIndex([]))
    assert.equal(fastGitAnswer(root, ["diff", "--cached", "--name-only", "--", "mod"]), null)
    writeFileSync(path.join(gitDir, "refs/heads/main"), `${commit}\n`)
    // Index-only root .gitattributes and missing index defer cleanFiltersSilent.
    writeFileSync(indexPath, makeIndex([makeIndexEntry(".gitattributes", { sha: blob })]))
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "a.txt", "--stdin"], "x\n"), null)
    rmSync(indexPath)
    assert.equal(fastGitAnswer(root, ["hash-object", "--path", "a.txt", "--stdin"], "x\n"), null)

    // Loose object integrity: wrong SHA, missing NUL, wrong size, blob OID, commit without tree, corrupt tree entries, non-tree child
    const badSha = "d".repeat(40)
    put(path.join(gitDir, "objects", badSha.slice(0, 2), badSha.slice(2)), deflateSync(Buffer.from("blob 1\0x")))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", badSha, "--", "a.txt"]), null)

    const writeRaw = (raw) => {
      const sha = createHash("sha1").update(raw).digest("hex")
      put(path.join(gitDir, "objects", sha.slice(0, 2), sha.slice(2)), deflateSync(raw))
      return sha
    }
    const noHeaderNul = writeRaw(Buffer.from("tree 0"))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", noHeaderNul, "--", "a.txt"]), null)
    const wrongSize = writeRaw(Buffer.from("tree 99\0"))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", wrongSize, "--", "a.txt"]), null)
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", blob, "--", "a.txt"]), null)
    const badCommit = writeLooseObject(gitDir, "commit", "not-a-tree-header\n")
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", badCommit, "--", "a.txt"]), null)
    const badTreeNoSpace = writeLooseObject(gitDir, "tree", Buffer.from("nospace"))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", badTreeNoSpace, "--", "a.txt"]), null)
    const badTreeTrunc = writeLooseObject(gitDir, "tree", Buffer.from("100644 a.txt\0short"))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", badTreeTrunc, "--", "a.txt"]), null)
    const nonTreeChild = writeLooseObject(gitDir, "tree", Buffer.concat([Buffer.from("40000 dir\0", "ascii"), Buffer.from(blob, "hex")]))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", nonTreeChild, "--", "dir/a.txt"]), null)
    const missingChild = writeLooseObject(gitDir, "tree", Buffer.concat([Buffer.from("40000 dir\0", "ascii"), Buffer.from("e".repeat(40), "hex")]))
    assert.equal(fastGitAnswer(root, ["ls-tree", "-r", "-z", missingChild, "--", "dir/a.txt"]), null)
  })
})

test("task_archive performs zero pre-rename Git spawns on a plain Git desk (#2657)", async () => {
  await quiet(async () => {
    const root = initRepo("fast-refs-archive-zero-prerename-")
    mkdirSync(path.join(root, "_meta"), { recursive: true })
    mkdirSync(path.join(root, "_archive"), { recursive: true })
    put(path.join(root, "_meta/fixture.md"), "seed\n")
    await task_create({ deskRoot: root, input: { track: "t", slug: "s", title: "S", status: "done" }, schedulePush: () => {} })
    put(path.join(root, "t/s/companion.txt"), "peer\n")
    put(path.join(root, "t/track.md"), "---\nschema_version: 1\ntitle: T\n---\n\n| Slug | State | Doing doc |\n|---|---|---|\n| `s` | done | [task](s/task.md) |\n")
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "baseline"])
    assert.equal(installCardGuard(root).state, "installed")

    let moved = false
    const preMove = []
    const postMove = []
    const counted = (file, args, options) => {
      const cmd = args.slice(2).join(" ")
      ;(moved ? postMove : preMove).push(cmd)
      return spawnSync(file, args, options)
    }
    counted.real = spawnSync

    const archived = await task_archive({
      deskRoot: root,
      input: { track: "t", slug: "s" },
      spawnGit: counted,
      schedulePush: () => {},
      async moveArchive(src, dst, atUse) {
        await atUse()
        moved = true
        const { renameSync } = await import("node:fs")
        mkdirSync(path.dirname(dst), { recursive: true })
        renameSync(src, dst)
      },
    })
    assert.equal(archived.status, "archived")
    assert.deepEqual(preMove, [], `expected zero pre-rename git spawns, got: ${JSON.stringify(preMove)}`)
    for (const forbidden of ["ls-files", "ls-tree", "hash-object", "diff ", "hook run", "rev-parse", "symbolic-ref", "config ", "stripspace"]) {
      // Writing the rewritten card's blob is the archive's own work; reading a hash is what the fast path answers.
      assert.equal(postMove.some((cmd) => (cmd.startsWith(forbidden) && !cmd.startsWith("hash-object -w")) || cmd === forbidden.trim()), false,
        `unexpected post-move git spawn (${forbidden.trim()}): ${JSON.stringify(postMove)}`)
    }
  })
})

test("fastGitAnswer serves loose cat-file blobs and enforces the pre-commit done-evidence guard before skipping (#2680)", async () => {
  await quiet(() => {
    const root = initRepo("fast-refs-done-guard-")
    const gitDir = path.join(root, ".git")
    const hookArgs = ["hook", "run", "--ignore-missing", "pre-commit"]
    const toolEnv = { [TOOL_COMMIT_ENV]: "1" }
    put(path.join(root, "_meta/x.md"), "x\n")
    put(path.join(root, "t/s/task.md"), "---\ntitle: S\nstatus: processing\n---\n\nbody\n")
    run(root, ["add", "."])
    run(root, ["commit", "-q", "-m", "seed"])
    put(path.join(gitDir, "hooks/pre-commit"), hookScript())

    // cat-file blob reads loose blob and returns null for non-blob/missing/custom object dir.
    const blobShaVal = run(root, ["rev-parse", "HEAD:t/s/task.md"])
    const treeShaVal = run(root, ["rev-parse", "HEAD^{tree}"])
    assert.match(fastGitAnswer(root, ["cat-file", "blob", blobShaVal])?.stdout, /status: processing/)
    assert.equal(fastGitAnswer(root, ["cat-file", "blob", treeShaVal]), null)
    assert.equal(fastGitAnswer(root, ["cat-file", "blob", "f".repeat(40)]), null)
    assert.equal(fastGitAnswer(root, ["cat-file", "blob", blobShaVal], undefined, { GIT_OBJECT_DIRECTORY: gitDir }), null)

    // _meta without _archive or desks is not a desk -> skips directly.
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv)?.skipped, true)

    // Add _archive so this is a real desk repo.
    mkdirSync(path.join(root, "_archive"), { recursive: true })
    // Unchanged processing card -> skips!
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv)?.skipped, true)

    // MERGE_HEAD present -> skips!
    put(path.join(gitDir, "MERGE_HEAD"), `${A}\n`)
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv)?.skipped, true)
    rmSync(path.join(gitDir, "MERGE_HEAD"))

    // Card staged with status: done and NO evidence -> MUST NOT skip (returns null so the real pre-commit shows its note).
    put(path.join(root, "t/s/task.md"), "---\ntitle: S\nstatus: done\n---\n\nbody\n")
    run(root, ["add", "t/s/task.md"])
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv), null)

    // Card staged with status: done WITH evidence -> skips!
    put(path.join(root, "t/s/task.md"), "---\ntitle: S\nstatus: done\nevidence:\n  kind: pr\n  ref: https://github.com/o/r/pull/1\n---\n\nbody\n")
    run(root, ["add", "t/s/task.md"])
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv)?.skipped, true)

    // Already-committed legacy done card edited in place (no evidence) -> skips!
    put(path.join(root, "t/legacy/task.md"), "---\ntitle: L\nstatus: done\n---\n\nbody\n")
    run(root, ["add", "t/legacy/task.md"])
    run(root, ["commit", "-q", "-m", "legacy", "--no-verify"])
    put(path.join(root, "t/legacy/task.md"), "---\ntitle: L\nstatus: done\n---\n\nupdated\n")
    run(root, ["add", "t/legacy/task.md"])
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv)?.skipped, true)

    // Index with no task cards at all -> skips!
    const emptyIdx = path.join(root, "empty.idx")
    writeFileSync(emptyIdx, makeIndex([]))
    assert.equal(fastGitAnswer(root, hookArgs, undefined, { ...toolEnv, GIT_INDEX_FILE: emptyIdx })?.skipped, true)
    // Unreadable index -> defers to real hook.
    assert.equal(fastGitAnswer(root, hookArgs, undefined, { ...toolEnv, GIT_INDEX_FILE: path.join(root, "missing.idx") }), null)

    // Detached HEAD, malformed/non-SHA1 ref, missing staged blob, packed HEAD tree/blob, and unborn HEAD all handle safely.
    const headVal = run(root, ["rev-parse", "HEAD"])
    writeFileSync(path.join(gitDir, "HEAD"), `${headVal}\n`)
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv), null)
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")

    writeFileSync(path.join(gitDir, "refs/heads/main"), `${"a".repeat(64)}\n`)
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv), null)
    writeFileSync(path.join(gitDir, "refs/heads/main"), `${headVal}\n`)

    // Unborn branch with staged done-without-evidence card defers to real hook.
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/unborn\n")
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv), null)
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n")

    // Missing loose blob for staged card defers to real hook.
    const badBlobIdx = path.join(root, "bad-blob.idx")
    writeFileSync(badBlobIdx, makeIndex([makeIndexEntry("t/s/task.md", { sha: "b".repeat(40) })]))
    assert.equal(fastGitAnswer(root, hookArgs, undefined, { ...toolEnv, GIT_INDEX_FILE: badBlobIdx }), null)

    // Packed HEAD objects (after git gc) defer to real hook for both tree read and HEAD blob read.
    const legacyHeadBlob = run(root, ["rev-parse", "HEAD:t/legacy/task.md"])
    run(root, ["gc", "-q"])
    assert.equal(fastGitAnswer(root, hookArgs, undefined, toolEnv), null)
    // Re-stage a fresh loose done-without-evidence blob while HEAD tree is loose but HEAD's old blob is packed -> headWasDone returns null -> defers!
    const root2 = initRepo("fast-refs-packed-old-blob-")
    const git2 = path.join(root2, ".git")
    mkdirSync(path.join(root2, "_meta"), { recursive: true })
    mkdirSync(path.join(root2, "desks"), { recursive: true })
    put(path.join(git2, "hooks/pre-commit"), hookScript())
    const doneNoEvSha = writeLooseObject(git2, "blob", "---\ntitle: L\nstatus: done\n---\n\nnew\n")
    const fakeTree = writeLooseObject(git2, "tree", Buffer.concat([Buffer.from("100644 task.md\0", "ascii"), Buffer.from(legacyHeadBlob, "hex")]))
    const slugTree = writeLooseObject(git2, "tree", Buffer.concat([Buffer.from("40000 s\0", "ascii"), Buffer.from(fakeTree, "hex")]))
    const trackTree = writeLooseObject(git2, "tree", Buffer.concat([Buffer.from("40000 t\0", "ascii"), Buffer.from(slugTree, "hex")]))
    const headCommit = writeLooseObject(git2, "commit", `tree ${trackTree}\n`)
    put(path.join(git2, "refs/heads/main"), `${headCommit}\n`)
    writeFileSync(path.join(git2, "index"), makeIndex([makeIndexEntry("t/s/task.md", { sha: doneNoEvSha })]))
    assert.equal(fastGitAnswer(root2, hookArgs, undefined, toolEnv), null)
  })
})

test("a quick lookup is only for the real Git, a branch or one of Desk's own refs, and keeps Git's bytes", () => {
  const { root, git } = checkout()
  put(path.join(git, "HEAD"), "ref: refs/heads/caf\u00e9\n")
  const name = ["symbolic-ref", "--quiet", "--short", "HEAD"]
  const wrapped = (...args) => spawnSync(...args)
  assert.equal(fastLookup(root, name, wrapped), null)
  wrapped.real = spawnSync
  for (const spawn of [spawnSync, wrapped]) assert.equal(Buffer.from(fastLookup(root, name, spawn).stdout, "latin1").toString("utf8"), "caf\u00e9\n")
  assert.equal(fastLookup(root, ["rev-parse", "--verify", "--quiet", "refs/worktree/desk-made-from/a"], spawnSync).status, 1)
  // Git itself says where a checkout is, and what its commits are.
  for (const args of [["rev-parse", "--show-toplevel"], ["rev-parse", "--show-toplevel", "--show-prefix"], ["rev-parse", "--verify", "@{upstream}^{commit}"], ["rev-parse", "HEAD"], ["stripspace"]]) assert.equal(fastLookup(root, args, spawnSync), null, args.join(" "))
})

test("a log's other text is unknown, never an error, when there is no Git to ask", () => {
  const { root } = checkout()
  put(path.join(root, "work", "job", "log.md"), "a line\n")
  assert.equal(otherTextState(root, "work/job/log.md", undefined), null)
})

const HEARTBEAT = { file: "heartbeat.json", text: '{"host":"é"}\n', message: "heartbeat mini", name: "keeper", email: "keeper@localhost" }
const QUIET_GIT = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), "no-such-gitconfig"), HOME: os.tmpdir(), XDG_CONFIG_HOME: path.join(os.tmpdir(), "no-such-config") }

function repository() {
  const root = mkTempRoot("one-file-")
  const env = { ...process.env, ...QUIET_GIT }
  for (const key of Object.keys(env)) if (/^GIT_(?:AUTHOR|COMMITTER)_/iu.test(key)) delete env[key]
  const git = (args, options = {}) => {
    const run = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, ...options, env: { ...env, ...options.env } })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout
  }
  git(["init", "-q"])
  return { root, env, git }
}

test("a one-file commit made without Git has the ids Git gives it, and Git finds nothing wrong with it", () => {
  const { root, env, git } = repository()
  for (const identity of [{}, { GIT_AUTHOR_NAME: "keeper 0123456789ab", GIT_AUTHOR_EMAIL: "1+a@example.com", GIT_COMMITTER_EMAIL: "1+a@example.com" }]) {
    const commit = commitOneFile(root, HEARTBEAT, { ...env, ...identity })
    assert.match(commit, /^[0-9a-f]{40}$/u)
    const [seconds, zone] = git(["log", "-1", "--format=%ad", "--date=raw", commit]).trim().split(" ")
    const date = `${seconds} ${zone}`
    const blob = git(["hash-object", "-w", "--stdin"], { input: HEARTBEAT.text }).trim()
    const tree = git(["mktree"], { input: `100644 blob ${blob}\theartbeat.json\n` }).trim()
    const byGit = git(["-c", "user.name=keeper", "-c", "user.email=keeper@localhost", "commit-tree", tree, "-m", HEARTBEAT.message], { env: { ...identity, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim()
    assert.equal(commit, byGit)
    assert.equal(git(["cat-file", "-p", `${commit}:heartbeat.json`]), HEARTBEAT.text)
    git(["update-ref", "refs/heads/kept", commit])
  }
  git(["fsck", "--strict"])
})

test("a one-file commit takes the time zone Git would, on either side of Greenwich", () => {
  const { root, env, git } = repository()
  const before = process.env.TZ
  try {
    for (const [zone, offset] of [["UTC", "+0000"], ["Asia/Kolkata", "+0530"], ["America/Phoenix", "-0700"]]) {
      process.env.TZ = zone
      assert.equal(git(["log", "-1", "--format=%ad", "--date=raw", commitOneFile(root, HEARTBEAT, env)]).trim().split(" ")[1], offset)
    }
  } finally {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  }
})

test("a one-file commit is left to Git wherever Git could do it differently, and a failed write leaves nothing behind", () => {
  const { root, env, git } = repository()
  const made = (at, extra = {}) => commitOneFile(at, HEARTBEAT, { ...env, ...extra })
  mkdirSync(path.join(root, "below"))
  assert.equal(made(path.join(root, "below")), null, "not the top of a checkout")
  for (const extra of [
    { GIT_DIR: path.join(root, ".git") }, { GIT_OBJECT_DIRECTORY: root }, { GIT_AUTHOR_DATE: "1 +0000" }, { GIT_COMMITTER_DATE: "1 +0000" },
    { GIT_AUTHOR_NAME: "" }, { GIT_COMMITTER_NAME: "Ann <b>" }, { GIT_AUTHOR_EMAIL: "a@b." }, { GIT_COMMITTER_EMAIL: "a\nb@c" },
  ]) assert.equal(made(root, extra), null, JSON.stringify(extra))
  for (const [key, value] of [["author.name", "Ann"], ["committer.email", "a@b"], ["i18n.commitEncoding", "latin1"], ["core.sharedRepository", "group"]]) {
    git(["config", key, value])
    assert.equal(made(root), null, key)
    git(["config", "--unset", key])
  }
  const config = path.join(root, ".git", "config")
  const plain = readFileSync(config, "utf8")
  put(path.join(root, ".git", "inc"), "[author]\n\tname = Zed\n")
  for (const include of ["[include]\n\tpath = inc", '[include]\n\tpath = "inc"', "[include] path = inc", "[include]\n\tpath = inc ; mine", "[include]\n\tpath = inc # mine", "[include]\n\tpath = in\\\nc"]) {
    writeFileSync(config, `${plain}${include}\n`)
    assert.equal(made(root), null, include)
  }
  writeFileSync(config, plain)
  for (const TZ of ["IST-5:30", "<+03>-3", ":UTC", ""]) assert.equal(made(root, { TZ }), null, TZ)
  const empty = path.join(root, "empty")
  mkdirSync(path.join(empty, ".git"), { recursive: true })
  assert.equal(made(empty), null, "a .git folder with no repository in it")
  assert.ok(made(root), "nothing above was left in the way")
  const blob = git(["hash-object", "--stdin"], { input: "another\n" }).trim()
  const folder = path.join(root, ".git", "objects", blob.slice(0, 2))
  mkdirSync(path.join(folder, blob.slice(2), "in-the-way"), { recursive: true })
  assert.equal(commitOneFile(root, { ...HEARTBEAT, text: "another\n" }, env), null)
  assert.deepEqual(readdirSync(folder), [blob.slice(2)])
})
