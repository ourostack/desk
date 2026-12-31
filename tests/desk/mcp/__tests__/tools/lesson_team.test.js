// lesson_add team: the tool writes the lesson into the team repository's root AGENTS.md itself, through a pull request it
// merges, and says what happened. Git runs for real against a local bare repository that stands in for GitHub; `gh` and
// the account choice are fakes that act on that repository. The tool pins https://github.com/acme/cit.git to itself, so
// the clone's own redirect rules cannot move it; the tests reach the bare repository through `spawnGit`, which hands Git
// an environment-level rule for that exact address (an environment rule wins a tie with a command-line one).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { addTeamLesson } from "../../../../../plugins/desk/mcp/src/tools/lesson-team.js"
import { AGENTS_MD_CAP_BYTES } from "../../../../../plugins/desk/mcp/src/runtime/agents-md.js"
import { chooseAccount as realChooseAccount } from "../../../../../plugins/desk/mcp/src/factory/flush.js"
import { resolveStore } from "../../../../../plugins/desk/mcp/src/factory/store-route.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { osEnv } from "../_os_env.js"

const DAY = /\d{4}-\d{2}-\d{2}/u.source
const URL = "https://github.com/acme/cit"
const PR = `${URL}/pull/7`

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// A bare "GitHub" repository holding `files` on main, and a clone of it whose origin reads as `origin`. Only the tool's
// own route, https://github.com/acme/cit.git, reaches the bare repository: the origin itself leads nowhere.
async function team(files = { "AGENTS.md": "# Team\n" }, { userName = "Ari Mendelow", origin = URL } = {}) {
  const base = await mkTempDeskRoot()
  const bare = path.join(base, "origin.git")
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare])
  const seed = path.join(base, "seed")
  spawnSync("git", ["init", "-q", "-b", "main", seed])
  git(seed, ["config", "user.email", "t@example.com"])
  git(seed, ["config", "user.name", "Seed"])
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(seed, name)), { recursive: true })
    await fs.writeFile(path.join(seed, name), content, "utf8")
  }
  git(seed, ["add", "-A"])
  git(seed, ["commit", "-q", "-m", "seed"])
  git(seed, ["push", "-q", bare, "main"])
  const clone = path.join(base, "clone")
  spawnSync("git", ["clone", "-q", bare, clone])
  git(clone, ["config", "user.email", "t@example.com"])
  if (userName !== null) git(clone, ["config", "user.name", userName])
  git(clone, ["remote", "set-url", "origin", origin])
  return { base, bare, seed, clone, spawnGit: toBare(bare) }
}

// Git as the tool runs it, but with https://github.com/acme/cit.git leading to `bare`, the way only a test may.
const toBare = (bare, inner = spawnSync, url = URL) => (cmd, args, options) => inner(cmd, args, { ...options, env: { ...options.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`, GIT_CONFIG_VALUE_0: `${url}.git`, GIT_CONFIG_KEY_1: `url.${bare}.pushInsteadOf`, GIT_CONFIG_VALUE_1: `${url}.git` } })

const onMain = (bare, file = "AGENTS.md") => spawnSync("git", ["--git-dir", bare, "show", `main:${file}`], { encoding: "utf8" }).stdout
const lessonBranches = (bare) => spawnSync("git", ["--git-dir", bare, "branch", "--list", "lesson/*"], { encoding: "utf8" }).stdout.trim()

// A fake `gh` that opens and merges pull requests on the bare repository. `merge(state)` decides each merge: by default a
// branch that contains main is fast-forwarded into it, and one that does not is a conflict. `parents` names the repository
// a fork was made from.
function fakeGh(bare, { token = "tok", base = "main", create = { code: 0 }, merge, view, parents = {} } = {}) {
  const calls = []
  const state = { head: null, merged: false, merges: 0, closed: false }
  const gh = async (args, options = {}) => {
    calls.push({ args, token: options.token })
    const [a, b] = args
    if (a === "auth" && b === "token") return token === "" ? { code: 1 } : { code: 0, stdout: `${token}\n` }
    if (a === "api") return base === "" ? { code: 1, stdout: "" } : { code: 0, stdout: `${JSON.stringify({ base, parent: parents[b.replace(/^repos\//u, "")] ?? null })}\n` }
    if (a === "pr" && b === "close") {
      state.closed = true
      return { code: 0 }
    }
    if (a === "pr" && b === "create") {
      state.head = args[args.indexOf("--head") + 1]
      if (create.stdout !== undefined) return create
      return create.code === 0 ? { code: 0, stdout: `Creating pull request\n${PR}\n` } : { code: 1, stdout: "", stderr: "GraphQL: no permission\nmore" }
    }
    if (a === "pr" && b === "merge") {
      state.merges += 1
      if (merge !== undefined) return merge(state)
      const ok = spawnSync("git", ["--git-dir", bare, "merge-base", "--is-ancestor", "main", state.head]).status === 0
      if (ok) {
        spawnSync("git", ["--git-dir", bare, "update-ref", "refs/heads/main", `refs/heads/${state.head}`])
        state.merged = true
      }
      return { code: ok ? 0 : 1, stdout: "", stderr: ok ? "" : "not mergeable" }
    }
    if (a === "pr" && b === "view") {
      if (view !== undefined) return view(state)
      const oid = spawnSync("git", ["--git-dir", bare, "rev-parse", "main"], { encoding: "utf8" }).stdout.trim()
      return { code: 0, stdout: JSON.stringify(state.merged ? { state: "MERGED", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", mergeCommit: { oid } } : { state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", mergeCommit: null }) }
    }
    throw new Error(`unexpected gh ${args.join(" ")}`)
  }
  return { gh, calls, state }
}

const direct = async () => ({ result: "account_found", account: "arimendelow", route: "direct" })
// `repo` is a team() fixture or a path; a fixture also brings the Git that reaches its bare repository.
const lesson = ({ repo, ...extra }) => ({ person: null, topic: "Build what was asked", body: "When someone asks for a List, build a List.", source: "Ari in the CIT channel, 2026-10-26", chooseAccount: direct, wait: async () => {}, ...(typeof repo === "object" ? { repo: repo.clone, spawnGit: repo.spawnGit } : { repo }), ...extra })

test("team lesson in a repository that is not a desk: written, merged and said to be in effect", async () => {
  const repo = await team()
  const { gh, calls } = fakeGh(repo.bare)
  const desk = await mkTempDeskRoot()
  const result = await addTeamLesson(lesson({ deskRoot: desk, repo: repo, gh }))
  assert.equal(result.status, "merged")
  assert.equal(result.in_effect, true)
  assert.equal(result.repo, "acme/cit")
  assert.equal(result.pr, PR)
  assert.equal(result.account, "arimendelow")
  assert.equal(result.commit, git(repo.bare, ["rev-parse", "main"]))
  assert.equal(result.claude_code_loads, false)
  assert.match(result.line, new RegExp(`^- \\*\\*Build what was asked\\.\\*\\* When someone asks for a List, build a List\\. \\(Ari Mendelow, ${DAY}; Ari in the CIT channel, 2026-10-26\\)$`, "u"))
  assert.match(result.message, /^In effect: merged in https:\/\/github\.com\/acme\/cit\/pull\/7\. Copilot CLI and Codex load it in acme\/cit; Claude Code does not, because this repository's CLAUDE\.md does not import AGENTS\.md/u)
  assert.equal(onMain(repo.bare), `# Team\n\n## Lessons\n\n${result.line}\n`)
  // Every gh call after the account choice used that account's token.
  assert.deepEqual([...new Set(calls.slice(1).map((call) => call.token))], ["tok"])
  // The clone's own checkout, branches and worktrees are as they were; the pushed branch is gone.
  assert.equal(git(repo.clone, ["status", "--short"]), "")
  assert.equal(git(repo.clone, ["worktree", "list"]).split("\n").length, 1)
  assert.deepEqual(git(repo.clone, ["branch", "--format=%(refname:short)"]).split("\n"), ["main"])
  assert.equal(lessonBranches(repo.bare), "")
})

test("team lesson goes to github.com with the chosen account even when the clone's origin is an SSH address", async () => {
  const repo = await team(undefined, { origin: "git@github.com:acme/cit.git" })
  const accounts = []
  const chooseAccount = async ({ store }) => (accounts.push(store), direct())
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh, chooseAccount }))
  assert.deepEqual([result.status, result.repo, accounts], ["merged", "acme/cit", ["acme/cit"]])
  assert.match(onMain(repo.bare), /Build what was asked/u)
})

test("a team lesson's place travels with the change, without sending the chat to the pull request", async () => {
  const repo = await team()
  const { gh, calls } = fakeGh(repo.bare)
  const env = osEnv({ XDG_STATE_HOME: await mkTempDeskRoot(), CLAUDE_CODE_SESSION_ID: "synthetic-chat@example.invalid" })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo, env, gh }))
  assert.equal(result.status, "merged")
  const names = git(repo.bare, ["ls-tree", "-r", "--name-only", "main"]).split("\n")
  const [place] = names.filter(name => name.startsWith(".desk-place-lesson-"))
  assert.match(JSON.parse(onMain(repo.bare, place)).session, /^[0-9a-f]{64}$/u)
  assert.doesNotMatch(git(repo.bare, ["log", "-p", "main"]) + JSON.stringify(calls), /synthetic-chat/u)
})

test("team lesson from a fork goes to the repository it was forked from, with an account that can push there", async () => {
  const repo = await team(undefined, { origin: "https://github.com/me/cit" })
  const accounts = []
  const chooseAccount = async ({ store }) => (accounts.push(store), direct())
  const fake = fakeGh(repo.bare, { parents: { "me/cit": "acme/cit" } })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fake.gh, chooseAccount }))
  assert.deepEqual([result.status, result.repo, accounts], ["merged", "acme/cit", ["me/cit", "acme/cit"]])
  const create = fake.calls.find((call) => call.args[1] === "create").args
  assert.equal(create[create.indexOf("--repo") + 1], "acme/cit")
})

test("team lesson already on the default branch is in effect, with no pull request", async () => {
  const repo = await team()
  await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh }))
  const fake = fakeGh(repo.bare)
  const again = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fake.gh }))
  assert.deepEqual([again.status, again.in_effect, again.pr], ["unchanged", true, undefined])
  assert.match(again.message, /^Already in effect: the default branch of acme\/cit holds this exact line\. Copilot CLI and Codex load it/u)
  assert.equal(fake.calls.some((call) => call.args[1] === "create"), false)
})

test("team lesson pins its own fetch and push to GitHub, past the clone's redirect rules and extra headers, and gives the token to nothing else", async () => {
  const repo = await team()
  // Rules a developer machine or a CI checkout commonly carries.
  git(repo.clone, ["config", "url.git@github.com:.insteadOf", "https://github.com/"])
  git(repo.clone, ["config", "url.https://elsewhere.example/.pushInsteadOf", "https://github.com/"])
  git(repo.clone, ["config", "http.https://github.com/.extraheader", "AUTHORIZATION: basic Y2k6dG9rZW4="])
  // A commit hook records whether it saw the chosen account's token.
  const seen = path.join(repo.base, "hook-saw.txt")
  const hooks = path.join(repo.clone, ".git", "hooks")
  await fs.writeFile(path.join(hooks, "pre-commit"), `#!/bin/sh\nprintf '%s' "\${GH_TOKEN:-none}" > '${seen.replace(/\\/gu, "/")}'\n`, { mode: 0o755 })
  const calls = []
  const spy = toBare(repo.bare, (cmd, args, options) => (calls.push({ args, env: options.env }), spawnSync(cmd, args, options)))
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo, spawnGit: spy, gh: fakeGh(repo.bare, { token: "chosen-token" }).gh }))
  assert.equal(result.status, "merged")
  const remote = `${URL}.git`
  const network = calls.filter((call) => call.args.includes("fetch") || call.args.includes("push"))
  assert.ok(network.length >= 3, "a fetch, the branch push and the branch delete")
  for (const call of network) {
    for (const setting of ["protocol.ssh.allow=never", "http.extraheader=", "http.https://github.com/.extraheader=", `url.${remote}.insteadOf=${remote}`, `url.${remote}.pushInsteadOf=${remote}`, "credential.helper=!gh auth git-credential"]) {
      assert.ok(call.args.includes(setting), `${call.args.join(" ")} sets ${setting}`)
    }
    assert.equal(call.env.GH_TOKEN, "chosen-token")
  }
  for (const call of calls.filter((call) => !network.includes(call))) assert.notEqual(call.env.GH_TOKEN, "chosen-token", call.args.join(" "))
  if (process.platform !== "win32") assert.notEqual(await fs.readFile(seen, "utf8"), "chosen-token")
})

test("team lesson checks out only the files it reads or writes, without large-file downloads", async () => {
  const repo = await team({ "AGENTS.md": "# Team\n", "CLAUDE.md": "@AGENTS.md\n", "README.md": "hi\n", "big/data.bin": "x".repeat(1000), "_shared/decisions/2026-10-20-lists.md": "# Lists\n" })
  const tmpRoot = path.join(repo.base, "tmp")
  await fs.mkdir(tmpRoot)
  let checkedOut
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    if (args[0] === "pr" && args[1] === "merge") {
      const [tmp] = await fs.readdir(tmpRoot)
      checkedOut = (await fs.readdir(path.join(tmpRoot, tmp, "tree"))).filter((name) => name !== ".git").sort()
    }
    return fake.gh(args, options)
  }
  const calls = []
  const spy = toBare(repo.bare, (cmd, args, options) => (calls.push({ args, env: options.env }), spawnSync(cmd, args, options)))
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo, spawnGit: spy, gh, tmpRoot, source: "_shared/decisions/2026-10-20-lists.md" }))
  assert.deepEqual([result.status, result.claude_code_loads], ["merged", true])
  assert.deepEqual(checkedOut, ["AGENTS.md", "CLAUDE.md"])
  for (const call of calls) assert.equal(call.env.GIT_LFS_SKIP_SMUDGE, "1", call.args.join(" "))
  // The merged commit keeps every file the checkout left out.
  assert.equal(onMain(repo.bare, "big/data.bin"), "x".repeat(1000))
  assert.equal(onMain(repo.bare, "README.md"), "hi\n")
  // The clone's own configuration is as it was.
  assert.equal(spawnSync("git", ["-C", repo.clone, "config", "--get-regexp", "sparse|worktreeconfig"], { encoding: "utf8" }).stdout, "")
})

test("team lesson keeps its result when the clean-up afterwards fails, and still prunes", async () => {
  const repo = await team()
  const tmpRoot = path.join(repo.base, "tmp")
  await fs.mkdir(tmpRoot)
  const fake = fakeGh(repo.bare)
  const calls = []
  // The temporary folder cannot be removed (as when Windows holds a file open), and the prune itself fails to start.
  const gh = async (args, options) => {
    if (args[0] === "pr" && args[1] === "merge" && process.platform !== "win32") await fs.chmod(tmpRoot, 0o555)
    return fake.gh(args, options)
  }
  const spawnGit = toBare(repo.bare, (cmd, args, options) => {
    calls.push(args)
    if (args.includes("prune")) throw new Error("spawn EPERM")
    return spawnSync(cmd, args, options)
  })
  try {
    const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo, spawnGit, gh, tmpRoot }))
    assert.equal(result.status, "merged")
    assert.ok(calls.some((args) => args.includes("prune")), "the prune still ran")
  } finally {
    await fs.chmod(tmpRoot, 0o755)
  }
})

test("team lesson closes its pull request when someone else merged the same line first", async () => {
  const repo = await team()
  const fake = fakeGh(repo.bare)
  let line
  const gh = async (args, options) => {
    if (args[0] === "pr" && args[1] === "create") line = args[args.length - 1].split("\n").pop()
    if (args[0] === "pr" && args[1] === "merge" && fake.state.merges === 0) {
      await fs.writeFile(path.join(repo.seed, "AGENTS.md"), `# Team\n\n## Lessons\n\n${line}\n`, "utf8")
      git(repo.seed, ["commit", "-q", "-am", "teammate"])
      git(repo.seed, ["push", "-q", repo.bare, "main"])
    }
    return fake.gh(args, options)
  }
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh }))
  assert.deepEqual([result.status, result.in_effect, result.pr, fake.state.closed], ["unchanged", true, undefined, true])
  assert.equal(lessonBranches(repo.bare), "")
})

test("team lesson says Claude Code loads it when the repository's CLAUDE.md imports AGENTS.md or links to it", async () => {
  const imported = await team({ "AGENTS.md": "# Team\n", "CLAUDE.md": "# Claude\n\n@AGENTS.md\n" })
  const one = await addTeamLesson(lesson({ deskRoot: imported.base, repo: imported, gh: fakeGh(imported.bare).gh }))
  assert.equal(one.claude_code_loads, true)
  assert.match(one.message, /, and Claude Code does too, through CLAUDE\.md, from each session that starts after the merge\.$/u)
  const linked = await team()
  await fs.symlink("AGENTS.md", path.join(linked.seed, "CLAUDE.md")).catch(() => {})
  git(linked.seed, ["add", "-A"])
  git(linked.seed, ["commit", "-q", "-m", "link"])
  git(linked.seed, ["push", "-q", linked.bare, "main"])
  const two = await addTeamLesson(lesson({ deskRoot: linked.base, repo: linked, gh: fakeGh(linked.bare).gh }))
  assert.equal(two.claude_code_loads, process.platform !== "win32" || two.claude_code_loads)
})

test("team lesson starts AGENTS.md in a repository that has none", async () => {
  const repo = await team({ "README.md": "hi\n" })
  const tmpRoot = path.join(repo.base, "tmp")
  await fs.mkdir(tmpRoot)
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh, tmpRoot }))
  assert.equal(result.status, "merged")
  assert.equal(onMain(repo.bare), `## Lessons\n\n${result.line}\n`)
  assert.deepEqual(await fs.readdir(tmpRoot), [], "the temporary worktree is gone")
})

test("team lesson replaces the topic's old line and names it", async () => {
  const repo = await team({ "AGENTS.md": "# Team\n\n## Lessons\n\n- **Build what was asked.** Old. (bo, 2026-01-01; Bo, 2026-01-01)\n" })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh }))
  assert.equal(result.replaces, "- **Build what was asked.** Old. (bo, 2026-01-01; Bo, 2026-01-01)")
  assert.match(result.message, / It replaced bo's lesson on this topic: - \*\*Build what was asked\.\*\* Old\. \(bo, 2026-01-01; Bo, 2026-01-01\)$/u)
  assert.equal(onMain(repo.bare).includes("Old."), false)
  // Replacing your own earlier line needs no warning.
  const mine = await team({ "AGENTS.md": "# Team\n\n## Lessons\n\n- **Build what was asked.** Old. (Ari Mendelow, 2026-01-01; Ari, 2026-01-01)\n" })
  const own = await addTeamLesson(lesson({ deskRoot: mine.base, repo: mine, gh: fakeGh(mine.bare).gh }))
  assert.match(own.replaces, /Old\./u)
  assert.equal(own.message.includes("It replaced"), false)
})

// A gh that lands `text` as main's AGENTS.md just before the first merge, the way a teammate's merged change would.
function teammateFirst(repo, text) {
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    if (args[0] === "pr" && args[1] === "merge" && fake.state.merges === 0) {
      await fs.writeFile(path.join(repo.seed, "AGENTS.md"), text, "utf8")
      git(repo.seed, ["commit", "-q", "-am", "teammate"])
      git(repo.seed, ["push", "-q", repo.bare, "main"])
    }
    return fake.gh(args, options)
  }
  return { gh, fake }
}

test("team lesson says so when its rebuild replaces a teammate's lesson on the same topic merged while it was open", async () => {
  const repo = await team()
  const bo = "- **Build what was asked.** Ask before building. (Bo, 2026-10-26; Bo in the CIT channel, 2026-10-26)"
  const { gh, fake } = teammateFirst(repo, `# Team\n\n## Lessons\n\n${bo}\n`)
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo, gh }))
  assert.deepEqual([result.status, fake.state.merges, result.replaces], ["merged", 2, bo])
  assert.match(result.message, new RegExp(` It replaced Bo's lesson on this topic, merged while this pull request was open: ${bo.replace(/[.*()[\]]/gu, "\\$&")}$`, "u"))
  assert.equal(onMain(repo.bare), `# Team\n\n## Lessons\n\n${result.line}\n`)
})

test("team lesson drops a replacement its rebuild no longer makes", async () => {
  const old = "- **Build what was asked.** Old. (Bo, 2026-01-01; Bo, 2026-01-01)"
  const repo = await team({ "AGENTS.md": `# Team\n\n## Lessons\n\n${old}\n` })
  // A teammate removes the old line, with another change beside it, while the pull request is open.
  const { gh } = teammateFirst(repo, "# Team\n\nRewritten.\n")
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo, gh }))
  assert.equal(result.status, "merged")
  assert.equal(result.replaces, undefined)
  assert.equal(result.message.includes("It replaced"), false)
})

test("team lesson rebuilds on the new default branch when someone else changed it first, then merges", async () => {
  const repo = await team()
  let moved = false
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    // Just before the first merge, a teammate's change lands on main.
    if (args[0] === "pr" && args[1] === "merge" && !moved) {
      moved = true
      await fs.writeFile(path.join(repo.seed, "README.md"), "hi\n", "utf8")
      git(repo.seed, ["add", "README.md"])
      git(repo.seed, ["commit", "-q", "-m", "teammate"])
      git(repo.seed, ["push", "-q", repo.bare, "main"])
    }
    return fake.gh(args, options)
  }
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh }))
  assert.equal(result.status, "merged")
  assert.equal(fake.state.merges, 2)
  assert.equal(onMain(repo.bare, "README.md"), "hi\n")
  assert.match(onMain(repo.bare), /Build what was asked/u)
})

test("team lesson leaves the pull request open, not in effect, when it cannot merge now", async () => {
  const repo = await team()
  const blocked = fakeGh(repo.bare, { merge: () => ({ code: 1 }), view: () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" }) }) })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: blocked.gh }))
  assert.equal(result.status, "pr_open")
  assert.equal(result.in_effect, false)
  assert.equal(result.reason, "BLOCKED")
  assert.deepEqual(result.route_around.steps.map((step) => step.argv), [["gh", "pr", "view", PR, "--json", "state,mergeable,mergeStateStatus"], ["gh", "pr", "merge", PR, "--squash"]])
  assert.deepEqual(result.route_around.landed_when, { argv: ["gh", "pr", "view", PR, "--json", "state", "--jq", ".state"], expect: "prints MERGED" })
  assert.equal(Object.keys(result)[0], "next", "the answer opens with the next step")
  assert.match(result.next, /^The change is on a pull request that has not merged: run route_around\.steps now, in order, then read back that it merged\.$/u)
  assert.equal(result.message, `Wait for the pull request to merge, or merge it yourself: Not in effect: the pull request ${PR} is open on branch ${result.branch} and has not merged (BLOCKED). It takes effect when it merges.`)
  assert.equal(blocked.state.merges, 1)
  // The open pull request keeps its branch.
  assert.equal(lessonBranches(repo.bare), result.branch)
  // Conflicts every time: three tries, then the pull request is left open.
  const dirty = fakeGh(repo.bare, { merge: () => ({ code: 1 }) })
  const again = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: dirty.gh }))
  assert.equal(again.status, "pr_open")
  assert.equal(again.reason, "DIRTY")
  assert.equal(dirty.state.merges, 3)
  // gh answers nothing readable about the pull request.
  const silent = fakeGh(repo.bare, { merge: () => ({ code: 1 }), view: () => ({ code: 1, stdout: "" }) })
  const unknown = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: silent.gh }))
  assert.equal(unknown.reason, "unknown")
})

test("team lesson counts a merge command that only queued the pull request as open, not merged", async () => {
  const repo = await team()
  const waits = []
  const open = { state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" }
  const queued = fakeGh(repo.bare, { merge: () => ({ code: 0 }), view: () => ({ code: 0, stdout: JSON.stringify(open) }) })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: queued.gh, wait: async (ms) => waits.push(ms) }))
  assert.deepEqual([result.status, result.in_effect, result.reason, result.commit], ["pr_open", false, "QUEUED", undefined])
  assert.match(result.message, /has not merged \(it is queued to merge\)/u)
  assert.deepEqual(waits, [2000, 2000, 2000, 2000, 2000])
  assert.equal(lessonBranches(repo.bare), result.branch)
  // Queued, then merged a moment later: merged.
  const views = [open, open, { state: "MERGED", mergeCommit: { oid: "abc" } }]
  const later = fakeGh(repo.bare, { merge: () => ({ code: 0 }), view: () => ({ code: 0, stdout: JSON.stringify(views.shift()) }) })
  const merged = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: later.gh, topic: "Another" }))
  assert.deepEqual([merged.status, merged.commit, merged.branch], ["merged", "abc", undefined])
})

test("team lesson waits while GitHub is still working out whether it can merge", async () => {
  const repo = await team()
  const views = [{ state: "OPEN", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }, { state: "MERGED", mergeCommit: null }]
  const fake = fakeGh(repo.bare, { merge: (state) => ({ code: state.merges === 1 ? 1 : 0 }), view: () => ({ code: 0, stdout: JSON.stringify(views.shift()) }) })
  // The real wait, once: two seconds.
  const result = await addTeamLesson({ ...lesson({ deskRoot: repo.base, repo: repo, gh: fake.gh }), wait: undefined })
  assert.equal(result.status, "merged")
  assert.equal(result.commit, null)
})

test("team lesson reports where the remote work stopped, with nothing claimed in effect", async () => {
  const repo = await team()
  const run = (extra) => addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh, ...extra }))
  const none = await run({ chooseAccount: async () => ({ result: "no_account_can_deliver" }) })
  assert.deepEqual([none.status, none.stage, none.in_effect], ["failed", "account", false])
  assert.match(none.reason, /no signed-in GitHub account can push to acme\/cit \(no_account_can_deliver\)/u)
  for (const result of ["account_unverified", "deadline", "no_account_found"]) {
    const unknown = await run({ chooseAccount: async () => ({ result }) })
    assert.match(unknown.reason, /push access to acme\/cit is unknown/u)
    assert.doesNotMatch(unknown.reason, /gh auth login|no signed-in/iu)
  }
  const fork = await run({ chooseAccount: async () => ({ result: "account_found", account: "x", route: "fork" }) })
  assert.match(fork.reason, /only through a fork/u)
  const noToken = await run({ gh: fakeGh(repo.bare, { token: "" }).gh })
  assert.match(noToken.reason, /gh has no token for arimendelow/u)
  const noBase = await run({ gh: fakeGh(repo.bare, { base: "" }).gh })
  assert.equal(noBase.stage, "default_branch")
  const noPr = await run({ gh: fakeGh(repo.bare, { create: { code: 1 } }).gh })
  assert.deepEqual([noPr.stage, noPr.reason], ["pull_request", "could not open the pull request: GraphQL: no permission"])
  assert.equal(noPr.message, "Fix what the parentheses name, then call it again: Not in effect: the team write stopped at pull_request (could not open the pull request: GraphQL: no permission).")
  // No branch is left behind for a pull request that never opened.
  assert.equal(lessonBranches(repo.bare), "")
  const noUrl = await run({ gh: fakeGh(repo.bare, { create: { code: 0, stdout: "something else" } }).gh })
  assert.deepEqual([noUrl.stage, noUrl.reason], ["pull_request", "could not open the pull request: "])
  const noFetch = await run({ gh: fakeGh(repo.bare, { base: "no-such-branch" }).gh })
  assert.equal(noFetch.stage, "fetch")
  assert.match(noFetch.reason, /no-such-branch/u)
  // A merge that fails after the pull request opened names the open pull request.
  const late = fakeGh(repo.bare, { merge: () => { throw new Error("gh crashed") } })
  await assert.rejects(() => run({ gh: late.gh }), /gh crashed/u)
  assert.equal(git(repo.clone, ["worktree", "list"]).split("\n").length, 1)
})

test("team lesson's failure says how to finish it by hand, with a read-back: the pull request it opened, else the same lesson again", async () => {
  const repo = await team()
  const run = (extra) => addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh, ...extra }))
  const none = await run({ chooseAccount: async () => ({ result: "no_account_can_deliver" }) })
  assert.equal(none.status, "failed")
  assert.equal(Object.keys(none)[0], "next", "the answer opens with the next step")
  assert.equal(none.next, "The change was not published: no pull request for it has opened. Run route_around.steps now, in order, then read back that it landed.")
  assert.deepEqual(none.route_around.landed_when.argv, ["gh", "api", "-H", "Accept: application/vnd.github.raw", "repos/acme/cit/contents/AGENTS.md"])
  assert.equal(none.route_around.steps[1].tool, "lesson_add")
  assert.deepEqual(none.route_around.steps[1].arguments, { scope: "team", topic: "Build what was asked", body: "When someone asks for a List, build a List.", source: "Ari in the CIT channel, 2026-10-26", repo: path.resolve(git(repo.clone, ["rev-parse", "--show-toplevel"])) })
  let pushes = 0
  const spawnGit = toBare(repo.bare, (cmd, args, options) => (args.includes("push") && args.includes("--force") && (pushes += 1) === 2 ? { status: 1, stdout: "", stderr: "remote: denied" } : spawnSync(cmd, args, options)))
  const open = await run({ gh: fakeGh(repo.bare, { merge: () => ({ code: 1 }) }).gh, spawnGit })
  assert.equal(open.stage, "push")
  assert.deepEqual(open.route_around.steps.map((step) => step.argv), [["gh", "pr", "view", PR, "--json", "state,mergeable,mergeStateStatus"], ["gh", "pr", "merge", PR, "--squash"]])
  assert.deepEqual(open.route_around.landed_when, { argv: ["gh", "pr", "view", PR, "--json", "state", "--jq", ".state"], expect: "prints MERGED" })
})

test("team lesson: a push that was cut off counts when GitHub has it, and is named when it does not", async () => {
  const cut = { status: null, stdout: "", stderr: "" }
  const isPush = (args) => args.includes("push") && args.includes("--force")
  const repo = await team()
  const landing = toBare(repo.bare, (cmd, args, options) => {
    const real = spawnSync(cmd, args, options)
    return isPush(args) ? cut : real
  })
  const landed = await addTeamLesson(lesson({ deskRoot: repo.base, repo, gh: fakeGh(repo.bare).gh, spawnGit: landing }))
  assert.notEqual(landed.status, "failed", landed.message)
  assert.match(onMain(repo.bare), /Build what was asked/u)
  const other = await team()
  const lost = toBare(other.bare, (cmd, args, options) => (isPush(args) ? cut : spawnSync(cmd, args, options)))
  const failed = await addTeamLesson(lesson({ deskRoot: other.base, repo: other, gh: fakeGh(other.bare).gh, spawnGit: lost }))
  assert.equal(failed.stage, "push")
  assert.match(failed.message, /cut off at its time limit, and the server did not have it when asked \(branch /u)
})

test("team lesson failure after the pull request opened says the pull request is open", async () => {
  const repo = await team()
  const fake = fakeGh(repo.bare, { merge: () => ({ code: 1 }) })
  let calls = 0
  // The rebuild after a conflict fails: the push is refused.
  const spawnGit = toBare(repo.bare, (cmd, args, options) => (args.includes("push") && args.includes("--force") && (calls += 1) === 2 ? { status: 1, stdout: "", stderr: "remote: denied" } : spawnSync(cmd, args, options)))
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fake.gh, spawnGit }))
  assert.equal(result.status, "failed")
  assert.equal(result.stage, "push")
  assert.equal(result.message, `Fix what the parentheses name, then call it again: Not in effect: the team write stopped at push (the push was refused: remote: denied). The pull request ${PR} is open, on branch ${result.branch}.`)
  // A commit hook or signing that refuses is reported as such, never skipped.
  const silent = toBare(repo.bare, (cmd, args, options) => (args.includes("commit") ? { status: 1 } : spawnSync(cmd, args, options)))
  const noCommit = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fake.gh, spawnGit: silent }))
  assert.deepEqual([noCommit.stage, noCommit.reason], ["commit", "the commit was refused (this repository's commit hooks or signing): commit failed"])
})

test("team lesson past the AGENTS.md size session start prints is written, and the answer says it is not printed", async () => {
  const big = "x".repeat(AGENTS_MD_CAP_BYTES)
  const repo = await team({ "AGENTS.md": big })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh }))
  // Copilot CLI and Codex read the whole file themselves, so in a code repository it is in effect.
  assert.deepEqual([result.status, result.in_effect], ["merged", true])
  assert.match(result.size_note, /^Shorten AGENTS\.md.*after the first 16 KB/u)
  assert.equal(git(repo.clone, ["worktree", "list"]).split("\n").length, 1)
  // In a shared workspace only session start prints it, so it is not in effect, the second time as well.
  const crew = await team({ "AGENTS.md": big, "_meta/desks.md": "| alias | identity |\n| --- | --- |\n| ari | ari@example.com |\n", "desks/ari/AGENTS.md": "# Ari\n" })
  for (const status of ["merged", "unchanged"]) {
    const unseen = await addTeamLesson(lesson({ deskRoot: crew.clone, spawnGit: crew.spawnGit, person: "ari", gh: fakeGh(crew.bare).gh }))
    assert.deepEqual([unseen.status, unseen.in_effect], [status, false])
    assert.match(unseen.message, /not in effect.*no session start prints it yet/iu)
    assert.match(unseen.size_note, /^Shorten AGENTS\.md/u)
  }
  // The default branch can grow past the size while the pull request is open.
  const late = await team()
  const fake = fakeGh(late.bare)
  const gh = async (args, options) => {
    if (args[0] === "pr" && args[1] === "merge" && fake.state.merges === 0) {
      await fs.writeFile(path.join(late.seed, "AGENTS.md"), big, "utf8")
      git(late.seed, ["commit", "-q", "-am", "teammate"])
      git(late.seed, ["push", "-q", late.bare, "main"])
    }
    return fake.gh(args, options)
  }
  const grown = await addTeamLesson(lesson({ deskRoot: late.base, repo: late, gh }))
  assert.deepEqual([grown.status, grown.pr], ["merged", PR])
  assert.match(grown.size_note, /after the first 16 KB/u)
})

test("team lesson in a repository with decision records says when it cites none", async () => {
  const repo = await team({ "AGENTS.md": "# Team\n", "_shared/decisions/2026-10-20-lists.md": "# Lists\n" })
  const run = (source) => addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh, source }))
  // A decision recorded only in this clone, not yet merged, is not the team's decision.
  await fs.writeFile(path.join(repo.clone, "_shared", "decisions", "2026-10-26-local.md"), "# Local\n", "utf8")
  for (const source of ["Ari, 2026-10-26", "_shared/decisions/missing.md", "_shared/decisions/../../AGENTS.md", "_shared/decisions", "_shared/decisions/2026-10-26-local.md"]) {
    const loose = await run(source)
    assert.equal(loose.status, "merged", source)
    assert.ok(loose.line.endsWith(`; ${source})`), loose.line)
    assert.match(loose.source_note, /^Record the decision in _shared\/decisions\//u)
  }
  const result = await run("_shared/decisions/2026-10-20-lists.md")
  assert.match(result.line, /; _shared\/decisions\/2026-10-20-lists\.md\)$/u)
  assert.deepEqual([result.status, result.source_note], ["merged", undefined])
})

test("team lesson checks its input before any remote work", async () => {
  const repo = await team()
  const desk = await mkTempDeskRoot()
  const gh = async () => assert.fail("no gh call")
  const run = (extra) => addTeamLesson(lesson({ deskRoot: desk, repo: repo, gh, ...extra }))
  await assert.rejects(() => run({ repo: undefined }), /needs `repo`/u)
  // With nothing injected, the real gh runner and account choice are only set up: input is checked first.
  await assert.rejects(() => addTeamLesson({ deskRoot: desk, topic: "Rule", body: "Do it." }), /needs `repo`/u)
  await assert.rejects(() => run({ repo: desk }), /not a Git clone/u)
  await assert.rejects(() => run({ source: undefined }), /`source` is required/u)
  const local = await team()
  git(local.clone, ["remote", "set-url", "origin", local.bare])
  await assert.rejects(() => run({ repo: local }), /origin is not on GitHub/u)
  git(local.clone, ["remote", "remove", "origin"])
  await assert.rejects(() => run({ repo: local }), /origin is not on GitHub/u)
  const nameless = await team(undefined, { userName: null })
  await assert.rejects(() => run({ repo: nameless.clone, person: "" }), /no person and the clone has no Git user name/u)
  // A subfolder of the clone is the clone.
  await fs.mkdir(path.join(repo.clone, "sub"))
  const sub = await addTeamLesson(lesson({ deskRoot: desk, repo: path.join(repo.clone, "sub"), spawnGit: repo.spawnGit, person: "ari", gh: fakeGh(repo.bare).gh }))
  assert.match(sub.line, /\(ari, /u)
})

test("team lesson without decision records says when its source has no date", async () => {
  const repo = await team()
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: repo, gh: fakeGh(repo.bare).gh, source: "Ari said so" }))
  assert.equal(result.status, "merged")
  assert.match(result.source_note, /^Say who said this.*YYYY-MM-DD/u)
})

test("team lesson in a Crew shared workspace defaults to the desk itself and needs a person", async () => {
  const repo = await team({ "AGENTS.md": "# Crew\n", "_meta/desks.md": "| alias | identity |\n| --- | --- |\n| ari | ari@example.com |\n", "desks/ari/AGENTS.md": "# Ari\n", "_shared/decisions/2026-10-20-lists.md": "# Lists\n" })
  await assert.rejects(() => addTeamLesson(lesson({ deskRoot: repo.clone, gh: fakeGh(repo.bare).gh })), /shared workspace is attributed to its person/u)
  const result = await addTeamLesson(lesson({ deskRoot: repo.clone, spawnGit: repo.spawnGit, person: "ari", source: "_shared/decisions/2026-10-20-lists.md", gh: fakeGh(repo.bare).gh }))
  assert.equal(result.status, "merged")
  assert.equal(result.claude_code_loads, true)
  assert.match(result.message, /every teammate's Desk session start prints it, from each session/u)
  assert.match(onMain(repo.bare), /\(ari, \d{4}-\d{2}-\d{2}; _shared\/decisions\/2026-10-20-lists\.md\)/u)
})

// A managed GitHub login (an Enterprise Managed User) carries an underscore, and so does the organization it owns. The real account
// chooser and the store route are used, so the owner must pass every check on the way to the pull request.
test("team lesson in a repository whose owner has an underscore reaches the pull request through the real account chooser", async () => {
  const url = "https://github.com/some_org/cit"
  const repo = await team(undefined, { origin: url })
  const spawnGit = toBare(repo.bare, spawnSync, url)
  const fake = fakeGh(repo.bare)
  const asked = []
  const runner = async (args, options = {}) => {
    asked.push(args.join(" "))
    if (args[0] === "--version") return { code: 0, stdout: "gh version 2.54.0 (2024-07-31)\n", stderr: "" }
    if (args[0] === "auth" && args[1] === "status") return { code: 0, stdout: "github.com\n  ✓ Logged in to github.com account arimendelow_acme (keyring)\n  - Active account: true\n", stderr: "" }
    if (args[0] === "api") return { code: 0, stdout: JSON.stringify({ default_branch: "main", allow_forking: true, permissions: { push: true, pull: true } }), stderr: "" }
    return fake.gh(args, options)
  }
  const chooseAccount = ({ store }) => realChooseAccount({ store, runner })
  const result = await addTeamLesson(lesson({ deskRoot: repo.base, repo: { clone: repo.clone, spawnGit }, gh: fake.gh, chooseAccount }))
  assert.deepEqual([result.status, result.repo, result.account], ["merged", "some_org/cit", "arimendelow_acme"])
  assert.ok(asked.some((line) => line.includes("repos/some_org/cit")))
  assert.match(onMain(repo.bare), /Build what was asked/u)
})

test("the store route and the account chooser take an underscore owner and still refuse a malformed one", async () => {
  const desk = await mkTempDeskRoot()
  await fs.mkdir(path.join(desk, "_meta"), { recursive: true })
  const route = async (store) => {
    await fs.writeFile(path.join(desk, "_meta", "factory.json"), `${JSON.stringify({ schema_version: 1, store })}\n`)
    return resolveStore({ deskRoot: desk })
  }
  assert.deepEqual([(await route("some_org/cit")).store, (await route("some_org/cit")).source], ["some_org/cit", "desk"])
  for (const bad of ["_org/cit", "org_/cit", "a__b/cit", `${"a".repeat(40)}/cit`]) assert.equal((await route(bad)).store, null, bad)
  const runner = async () => ({ code: 1, stdout: "", stderr: "" })
  for (const bad of ["_org/cit", "a__b/cit", `${"a".repeat(40)}/cit`]) await assert.rejects(realChooseAccount({ store: bad, runner }), { code: "flush_chooseaccount_pass_store_as_owner" })
  assert.equal((await realChooseAccount({ store: `${"a".repeat(39)}/cit`, runner })).result, "account_unverified")
})
