import { mock, test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { assertActionable } from "./_guard_text.js"
import { decide, FORCE_PUSH_FIRST_SENTENCE, HELD_FIRST_TRY, SHOWN_LATE, ASSOC_ARRAY_NOTE, WATCH_INTERVAL_NOTE, CREDENTIAL_PRINT_NOTE, SHARED_DESK_NOTE } from "../../../../../plugins/desk/hooks/lib/git-guard.cjs"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const hookScript = path.join(plugin, "hooks", "git-guard.cjs")

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
}

function runGit(cwd, args, extraEnv = {}) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...gitEnv, GIT_CONFIG_GLOBAL: path.join(cwd, "..", "no-global"), ...extraEnv },
    windowsHide: true,
  })
}

function okGit(cwd, args, extraEnv = {}) {
  const res = runGit(cwd, args, extraEnv)
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim()
}

function invokeHook(args, payload, { env = process.env, raw } = {}) {
  const res = spawnSync(process.execPath, [hookScript, ...args], {
    env,
    input: raw ?? JSON.stringify(payload),
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  })
  assert.equal(res.status, 0, res.stderr)
  return { out: JSON.parse(res.stdout), stderr: res.stderr }
}

function tryCreateSymlink(target, linkPath) {
  try {
    symlinkSync(target, linkPath)
    return true
  } catch (error) {
    // Windows without Developer Mode / symlink privilege returns EPERM; caller falls back to Git index mode 120000.
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) return false
    throw error
  }
}

async function initRepo({ remoteUrl = "https://github.com/ourostack/ouro-ui.git", branch = "fix-5810" } = {}) {
  const root = await mkTempRoot("git-guard-")
  const dir = path.join(root, "repo")
  mkdirSync(dir)
  okGit(dir, ["init", "-q", "-b", branch])
  okGit(dir, ["config", "user.email", "fixture@example.invalid"])
  okGit(dir, ["config", "user.name", "Fixture"])
  okGit(dir, ["remote", "add", "origin", remoteUrl])
  writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n")
  writeFileSync(path.join(dir, "README.md"), "hello\n")
  okGit(dir, ["add", ".gitignore", "README.md"])
  okGit(dir, ["commit", "-qm", "initial"])
  return { root, dir }
}

const copilotCall = (command, cwd, toolName = "bash") => ({
  sessionId: "sess-1",
  timestamp: 1,
  cwd,
  toolName,
  toolArgs: { command },
})

const claudeCall = (command, cwd, toolName = "Bash") => ({
  session_id: "sess-1",
  cwd,
  tool_name: toolName,
  tool_input: { command },
})

function makeGraphqlPrPayload({
  viewer = "arimendelow",
  defaultBranch = "main",
  number = 5810,
  state = "OPEN",
  url = "https://github.com/ourostack/ouro-ui/pull/5810",
  baseRefName = "main",
  headRefName = "fix-5810",
  headRefOid = "0123456789abcdef0123456789abcdef01234567",
  isMergeQueueEnabled = true,
  mergeMethod = "REBASE",
  author = viewer,
  commits,
  errors,
} = {}) {
  const defaultCommits = {
    totalCount: 1,
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        commit: {
          oid: headRefOid,
          committedViaWeb: false,
          author: { user: author ? { login: author } : null },
          authors: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [{ user: author ? { login: author } : null }],
          },
          committer: {
            user: author ? { login: author } : null,
            email: author ? `${author}@users.noreply.github.com` : "",
          },
        },
      },
    ],
  }
  const payload = {
    data: {
      viewer: viewer === null ? null : { login: viewer },
      repository: {
        defaultBranchRef: defaultBranch === null ? null : { name: defaultBranch },
        pullRequest: {
          number,
          state,
          url,
          baseRefName,
          headRefName,
          headRefOid,
          isMergeQueueEnabled,
          mergeQueue: mergeMethod ? { configuration: { mergeMethod } } : null,
          author: author === null ? null : { login: author },
          commits: commits ?? defaultCommits,
        },
      },
    },
  }
  if (errors !== undefined) payload.errors = errors
  return payload
}

function fakeGh({ prs = [], upstreamPrs = {}, repoMeta = { fork: false }, graphql, graphqlByNumber, exitCode = 0, stdout, stderr = "" } = {}) {
  const calls = []
  const callEnvs = []
  const spawnGh = (args, options) => {
    calls.push(args)
    callEnvs.push(options?.env)
    if (args[0] === "api") {
      if (args[1] === "graphql") {
        const numArg = args.find((a) => typeof a === "string" && a.startsWith("number="))
        const prNum = numArg ? Number(numArg.slice("number=".length)) : null
        const target = (graphqlByNumber && prNum !== null && prNum in graphqlByNumber)
          ? graphqlByNumber[prNum]
          : graphql
        if (typeof target === "function") return target(args, options)
        if (target && typeof target === "object" && "status" in target) return target
        if (target !== undefined) {
          return {
            status: 0,
            stdout: typeof target === "string" ? target : JSON.stringify(target),
            stderr: "",
          }
        }
        return {
          status: 0,
          stdout: JSON.stringify(makeGraphqlPrPayload({ isMergeQueueEnabled: false, mergeMethod: null })),
          stderr: "",
        }
      }
      const endpoint = args[args.length - 1] || ""
      if (endpoint.includes("/pulls?")) {
        const repoKey = endpoint.replace(/^repos\//u, "").split("/pulls?")[0].toLowerCase()
        const matched = upstreamPrs[repoKey] ?? upstreamPrs["*"]
        if (matched && typeof matched === "object" && !Array.isArray(matched)) return matched
        return {
          status: 0,
          stdout: JSON.stringify(Array.isArray(matched) ? matched : []),
          stderr: "",
        }
      }
      if (repoMeta && typeof repoMeta === "object" && "status" in repoMeta) return repoMeta
      return {
        status: 0,
        stdout: JSON.stringify(repoMeta),
        stderr: "",
      }
    }
    return {
      status: exitCode,
      stdout: stdout !== undefined ? stdout : JSON.stringify(prs),
      stderr,
    }
  }
  return { spawnGh, calls, callEnvs }
}

/** The note beside a command that goes ahead. A `permissionDecision` would refuse it, or skip the person's own permission prompt. */
function noteOf(out, label) {
  const shown = out.hookSpecificOutput ?? out
  assert.equal(shown.permissionDecision, undefined, `must go ahead: ${label}`)
  assert.equal(typeof shown.additionalContext, "string", `must show a note: ${label}`)
  return shown.additionalContext
}

/** The first try returns the note instead of the result; the same command from the same agent then runs. */
function assertNoteFirst(payload, options, note, label) {
  const first = decide(payload, options)
  const shown = first.hookSpecificOutput ?? first
  assert.equal(shown.permissionDecision, "deny", label)
  assert.match(shown.permissionDecisionReason, note, label)
  assert.ok(shown.permissionDecisionReason.endsWith(HELD_FIRST_TRY), label)
  assert.deepEqual(decide(payload, options), {}, `the same command again must run: ${label}`)
}

function assertForcePushNote(note) {
  assert.ok(note.startsWith(FORCE_PUSH_FIRST_SENTENCE), note)
  assert.doesNotMatch(note, /nothing ran|refused/iu)
}

test("hooks.json and copilot-hooks.json register git-guard.cjs for PreToolUse and PostToolUse on shell tools", () => {
  const claude = JSON.parse(readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8"))
  const copilot = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8"))
  assert.ok(claude.hooks.PreToolUse.some((g) => g.matcher === "Bash|PowerShell" && g.hooks.some((h) => h.command.includes("git-guard.cjs\" claude pre"))))
  assert.ok(claude.hooks.PostToolUse.some((g) => g.matcher === "Bash|PowerShell" && g.hooks.some((h) => h.command.includes("git-guard.cjs\" claude post"))))
  assert.ok(copilot.hooks.preToolUse.some((h) => h.matcher === "bash|powershell|Bash|PowerShell" && h.bash.includes("git-guard.cjs\" copilot pre")))
  assert.ok(copilot.hooks.postToolUse.some((h) => h.matcher === "bash|powershell|Bash|PowerShell" && h.bash.includes("git-guard.cjs\" copilot post")))
})

test("shows a note for every force-push spelling on an open PR branch and names git rm --cached plus new commit and normal push", async () => {
  const { dir } = await initRepo()
  okGit(dir, ["remote", "add", "upstream", "git@github.com:ourostack/ouro-ui.git"])
  const openPr = [{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "fix-5810" }]

  const spellings = [
    "git push --force",
    "git push -f",
    "git push -uf origin HEAD",
    "git push -fu origin fix-5810",
    "git push -fv origin HEAD:fix-5810",
    "git push --force-with-lease",
    "git push --force-with-lease=fix-5810 origin fix-5810",
    "git push --force-with-lease=fix-5810:0123456789abcdef origin fix-5810",
    "git push --force-if-includes origin fix-5810",
    "git push --mirror origin",
    "git push origin +fix-5810",
    "git push origin +HEAD",
    "git push origin +HEAD:fix-5810",
    "git push origin +HEAD:refs/heads/fix-5810",
    "git push origin -- +HEAD:fix-5810",
    "git push --repo=https://github.com/ourostack/ouro-ui.git +HEAD:fix-5810",
    "git push --force git@github.com:ourostack/ouro-ui.git fix-5810",
    "git push --force upstream HEAD:fix-5810",
    `git -C "${dir}" -c core.autocrlf=false push --force-with-lease origin fix-5810`,
    `git --git-dir="${path.join(dir, ".git")}" --work-tree="${dir}" push -f`,
    `git -c alias.fp="push --force" fp origin fix-5810`,
    `cd "${dir}" && git push --force-with-lease`,
    `FOO=1 env BAR=2 git push -f origin fix-5810`,
    `bash -c 'git push --force origin fix-5810'`,
    `(git push --force-with-lease origin fix-5810)`,
    `echo $(git push -f origin fix-5810)`,
    `git status && git push --force origin fix-5810`,
  ]

  for (const command of spellings) {
    const { spawnGh, calls } = fakeGh({ prs: openPr })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    noteOf(out, `${command}`)
    assert.ok(noteOf(out).startsWith(FORCE_PUSH_FIRST_SENTENCE), `must open with fix: ${command}`)
    assertForcePushNote(noteOf(out))
    assert.match(noteOf(out), /replacement PR/u, `must name replacement-PR route: ${command}`)
    assert.match(noteOf(out), /git rm --cached/u, `must name git rm --cached for stray files: ${command}`)
    assert.match(noteOf(out), /#5810/u, `must name open PR: ${command}`)
    assert.equal(calls.length, 2, `must query gh pr list + batched graphql once for: ${command}`)
    assert.ok(calls[0].includes("ourostack/ouro-ui"), `must resolve repo for: ${command}`)
    assert.ok(calls[0].includes("fix-5810"), `must resolve branch for: ${command}`)
    assert.equal(calls[1][0], "api")
    assert.equal(calls[1][1], "graphql")
  }

  // Claude Code wire format and PowerShell tool spelling.
  const { spawnGh } = fakeGh({ prs: openPr })
  const claudeOut = decide(claudeCall(`Set-Location "${dir}"; & git push --force-with-lease origin fix-5810`, path.dirname(dir), "PowerShell"), {
    host: "claude", phase: "pre", env: {}, spawnGh,
  })
  assert.equal(claudeOut.hookSpecificOutput.hookEventName, "PreToolUse")
  noteOf(claudeOut)
  assertForcePushNote(noteOf(claudeOut))
  assert.match(noteOf(claudeOut), /git rm --cached/u)

  const pwshWrapper = decide(copilotCall(`pwsh -Command "git push -f origin fix-5810"`, dir, "powershell"), {
    host: "copilot", phase: "pre", env: {}, spawnGh,
  })
  noteOf(pwshWrapper)
})

test("the force-push note says how to put each branch back", async () => {
  const headOid = "abcdef0123456789abcdef0123456789abcdef01"
  const other = "1111111111111111111111111111111111111111"
  const { dir } = await initRepo({ remoteUrl: "https://github.com/ourostack/linear-repo.git", branch: "fix-1" })
  const openPr = [{ number: 42, url: "https://github.com/ourostack/linear-repo/pull/42", headRefName: "fix-1", headRefOid: headOid }]
  const noteFor = (command, gh = { prs: openPr }, cwd = dir) =>
    noteOf(decide(copilotCall(command, cwd), { host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh(gh).spawnGh }), command)

  const known = noteFor("git push --force origin fix-1")
  assert.ok(known.includes(`gh api --method PATCH repos/ourostack/linear-repo/git/refs/heads/fix-1 -f sha=${headOid} -F force=true`), known)
  assert.match(known, /first check nobody has pushed since/u)
  assert.match(known, /If it was rejected, nothing changed/u)

  // With no commit from a PR, the note never guesses one from this clone's last fetch: GitHub's activity log has it.
  okGit(dir, ["update-ref", "refs/remotes/origin/main", okGit(dir, ["rev-parse", "HEAD"])])
  const main = noteFor("git push --force origin main")
  assert.match(main, /-f sha=OLD_SHA -F force=true/u)
  assert.ok(main.includes("gh api 'repos/ourostack/linear-repo/activity?ref=refs%2Fheads%2Fmain&per_page=1' --jq '.[0].before'"), main)

  for (const command of ["git push --force origin :fix-1", "git push --force --delete origin fix-1"]) {
    const deleted = noteFor(command)
    assert.match(deleted, /It deletes \S+ branch fix-1/u)
    assert.ok(deleted.includes(`--method POST repos/ourostack/linear-repo/git/refs -f ref=refs/heads/fix-1 -f sha=${headOid}`), deleted)
  }

  // A lease that no longer matches means the remote moved, so the note must not offer the new commit as the next lease.
  const rebase = makeGraphqlPrPayload({ number: 42, headRefName: "fix-1", headRefOid: headOid, mergeMethod: "REBASE" })
  const stale = noteFor(`git push --force-with-lease=fix-1:${other} origin fix-1`, { prs: openPr, graphql: rebase })
  assert.match(stale, /isn't the commit in your lease, so it may hold commits you haven't seen/u)
  assert.match(stale, /settle with what they pushed.*second stale rejection/iu)
  assert.doesNotMatch(stale, /LAST_SHA_YOU_PUSHED/u)
  assert.ok(!stale.includes(`--force-with-lease=fix-1:${headOid}`), stale)

  const ghe = (await initRepo({ remoteUrl: "https://tenant.ghe.com/team/app.git" })).dir
  assert.match(noteFor("git push --force origin main", { prs: [] }, ghe), /gh api --hostname tenant\.ghe\.com --method PATCH repos\/team\/app\//u)

  assert.match(noteFor("git push --mirror origin"), /--mirror also deletes every branch on the remote that this clone doesn't have/u)
  assert.match(noteFor("git push --force origin 'x;id'", { exitCode: 1 }), /heads\/x%3Bid /u, "a branch name can't end the command")

  const many = noteFor("git push --force origin main:a main:b main:c main:d main:e", { exitCode: 1 })
  assert.match(many, /Desk didn't look up the other 2: d, e\./u)

  assert.deepEqual(decide(copilotCall("git push --force --dry-run origin fix-1", dir), { host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: openPr }).spawnGh }), {})
})

test("treats unavailable PR lookup and unresolved targets as unknown and says so", async () => {
  const { dir } = await initRepo()

  // gh returns non-zero exit code.
  const errOut = decide(copilotCall("git push --force origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ exitCode: 1, stdout: "", stderr: "not logged in" }).spawnGh,
  })
  noteOf(errOut)
  assertForcePushNote(noteOf(errOut))
  assert.match(noteOf(errOut), /couldn't tell whether an open PR uses it/u)
  assert.match(noteOf(errOut), /git rm --cached/u)

  // gh returns invalid JSON.
  const badJson = decide(copilotCall("git push --force-with-lease origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ exitCode: 0, stdout: "<html>502</html>" }).spawnGh,
  })
  noteOf(badJson)
  assert.match(noteOf(badJson), /invalid JSON/u)

  // Dynamic shell variable in branch or cd target -> unknown, without assuming no PR.
  for (const command of [
    'git push --force origin "$BRANCH"',
    'cd "$REPO_DIR" && git push -f',
    'git push --force "$REMOTE" fix-5810',
    "git push origin +fix-5810:",
  ]) {
    const { spawnGh, calls } = fakeGh({ prs: [] })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    noteOf(out, `${command}`)
    assert.equal(calls.length, 0)
  }

  // Non-GitHub / local remote cannot be queried for PRs -> unknown.
  const localRepo = await initRepo({ remoteUrl: path.join(path.dirname(dir), "local-bare.git") })
  const localOut = decide(copilotCall("git push --force origin fix-5810", localRepo.dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: [] }).spawnGh,
  })
  noteOf(localOut)
  assert.match(noteOf(localOut), /couldn't tell whether an open PR uses it/u)

  // Detached HEAD without explicit destination branch -> unknown.
  const headSha = okGit(dir, ["rev-parse", "HEAD"])
  okGit(dir, ["checkout", "-q", "--detach", headSha])
  const detachedOut = decide(copilotCall("git push --force origin HEAD", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: [] }).spawnGh,
  })
  noteOf(detachedOut)
})

test("allows normal non-force pushes, confirmed no-open-PR force pushes, and exact operator-scoped allowances only", async () => {
  const { dir } = await initRepo()
  const openPr = [{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "fix-5810" }]

  // Non-force pushes and non-git strings must pass with zero gh calls.
  for (const command of [
    "git push -u origin HEAD",
    "git push origin fix-5810",
    "git push -o force origin fix-5810",
    "git push -oforce origin fix-5810",
    "git push -f --no-force origin fix-5810",
    "git push --force-with-lease --no-force-with-lease origin fix-5810",
    "git push --force origin refs/tags/v1.0.0",
    'echo "git push --force origin fix-5810"',
    'git commit -m "block git push --force-with-lease"',
    'gh issue comment 2465 -b "refuse git push -f"',
  ]) {
    const { spawnGh, calls } = fakeGh({ prs: openPr })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.deepEqual(out, {}, `must allow: ${command}`)
    assert.equal(calls.length, 0, `must not call gh for: ${command}`)
  }

  // Confirmed zero open PRs -> allowed.
  const confirmedNone = decide(copilotCall("git push --force-with-lease origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: [] }).spawnGh,
  })
  assert.deepEqual(confirmedNone, {})

  // Exact operator-scoped allowance on process env -> allowed.
  const exactAllow = decide(copilotCall("git push --force-with-lease origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810" }, spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  assert.deepEqual(exactAllow, {})

  // Exact PR-numbered allowance -> allowed only when the open PR matches that exact PR number.
  const prMatch = decide(copilotCall("git push --force origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810#5810" }, spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  assert.deepEqual(prMatch, {})

  const prMismatch = decide(copilotCall("git push --force origin fix-5810", dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810#9999" }, spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  noteOf(prMismatch)

  // Wildcards, blanket booleans, wrong repo/branch, and inline shell env self-grants are all rejected.
  for (const [envVal, cmd] of [
    ["1", "git push --force origin fix-5810"],
    ["true", "git push --force origin fix-5810"],
    ["ourostack/ouro-ui:*", "git push --force origin fix-5810"],
    ["ourostack/ouro-ui:other-branch", "git push --force origin fix-5810"],
    ["ourostack/desk:fix-5810", "git push --force origin fix-5810"],
    ["", 'DESK_ALLOW_OPEN_PR_FORCE_PUSH="ourostack/ouro-ui:fix-5810" git push --force origin fix-5810'],
  ]) {
    const out = decide(copilotCall(cmd, dir), {
      host: "copilot", phase: "pre", env: envVal ? { DESK_ALLOW_OPEN_PR_FORCE_PUSH: envVal } : {}, spawnGh: fakeGh({ prs: openPr }).spawnGh,
    })
    noteOf(out, `must reject allowance ${envVal} for ${cmd}`)
  }

  // Multi-branch force push: branch 1 allowed, branch 2 has an open PR -> note.
  const multiOut = decide(copilotCall("git push --force origin safe-branch fix-5810", dir), {
    host: "copilot",
    phase: "pre",
    env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:safe-branch" },
    spawnGh: fakeGh({ prs: openPr }).spawnGh,
  })
  noteOf(multiOut)

  // GHE remote resolution and GHE-scoped allowance.
  const gheRepo = await initRepo({ remoteUrl: "https://tenant.ghe.com/corp/app.git", branch: "feat" })
  const { spawnGh: gheGh, calls: gheCalls } = fakeGh({ prs: [{ number: 12, headRefName: "feat" }] })
  const gheDeny = decide(copilotCall("git push -f origin feat", gheRepo.dir), { host: "copilot", phase: "pre", env: {}, spawnGh: gheGh })
  noteOf(gheDeny)
  assert.ok(gheCalls[0].includes("tenant.ghe.com/corp/app"))

  const gheAllow = decide(copilotCall("git push -f origin feat", gheRepo.dir), {
    host: "copilot", phase: "pre", env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: "tenant.ghe.com/corp/app:feat" }, spawnGh: gheGh,
  })
  assert.deepEqual(gheAllow, {})
})

test("prepares host-scoped gh auth and ~/.local/bin PATH for microsoft.ghe.com on POSIX and Windows without leaking tokens", async () => {
  const { root, dir } = await initRepo({
    remoteUrl: "https://microsoft.ghe.com/arimendelow/lobster.git",
    branch: "feat",
  })

  // 1. Inherited github.com GH_HOST/GH_TOKEN/GITHUB_TOKEN + COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_*:
  //    must set GH_HOST=microsoft.ghe.com, GH_ENTERPRISE_TOKEN & GH_TOKEN to the GHE token, and strip GITHUB_TOKEN.
  {
    const { spawnGh, callEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const out = decide(copilotCall("git push --force-with-lease origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_com_token_secret",
        GITHUB_TOKEN: "ghp_github_com_alt_secret",
        COPILOT_GH_ACCOUNT_github_2E_com_arimendelow: "ghu_github_com_copilot",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: "ghu_ghe_copilot_secret",
      },
      spawnGh,
    })
    assert.deepEqual(out, {})
    assert.equal(callEnvs.length, 2)
    for (const env of callEnvs) {
      assert.equal(env.GH_HOST, "microsoft.ghe.com")
      assert.equal(env.GH_ENTERPRISE_TOKEN, "ghu_ghe_copilot_secret")
      assert.equal(env.GH_TOKEN, "ghu_ghe_copilot_secret")
      assert.equal(env.GITHUB_TOKEN, undefined)
    }
  }

  // 2. Explicit GH_ENTERPRISE_TOKEN wins over COPILOT_GH_ACCOUNT_* and overrides github.com GH_TOKEN on *.ghe.com.
  {
    const { spawnGh, callEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const out = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_com_token",
        GH_ENTERPRISE_TOKEN: "ghu_explicit_ent_token",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: "ghu_copilot_fallback",
      },
      spawnGh,
    })
    assert.deepEqual(out, {})
    assert.equal(callEnvs[0].GH_HOST, "microsoft.ghe.com")
    assert.equal(callEnvs[0].GH_ENTERPRISE_TOKEN, "ghu_explicit_ent_token")
    assert.equal(callEnvs[0].GH_TOKEN, "ghu_explicit_ent_token")
  }

  // 3. No GH_ENTERPRISE_TOKEN and no COPILOT_GH_ACCOUNT_*: mismatched github.com GH_TOKEN/GITHUB_TOKEN are unset so gh uses stored credentials instead of 401.
  {
    const { spawnGh, callEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const out = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_only",
        GITHUB_TOKEN: "ghp_github_only",
      },
      spawnGh,
    })
    assert.deepEqual(out, {})
    assert.equal(callEnvs[0].GH_HOST, "microsoft.ghe.com")
    assert.equal(callEnvs[0].GH_TOKEN, undefined)
    assert.equal(callEnvs[0].GITHUB_TOKEN, undefined)
  }

  // 4. Explicit GH_HOST=microsoft.ghe.com + GH_TOKEN (without enterprise/copilot tokens) preserves GH_TOKEN.
  {
    const { spawnGh, callEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const out = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: { GH_HOST: "microsoft.ghe.com", GH_TOKEN: "ghu_direct_ghe_token" },
      spawnGh,
    })
    assert.deepEqual(out, {})
    assert.equal(callEnvs[0].GH_HOST, "microsoft.ghe.com")
    assert.equal(callEnvs[0].GH_TOKEN, "ghu_direct_ghe_token")
  }

  // 5. Multiple COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_* entries: disambiguated by hosts.yml active user, then repo owner; ambiguous leaves token unset.
  {
    const ghCfg = path.join(root, "gh-cfg")
    mkdirSync(ghCfg, { recursive: true })
    writeFileSync(path.join(ghCfg, "hosts.yml"), "microsoft.ghe.com:\n    user: bob_corp\n    users:\n        bob_corp:\n        other:\n")
    const { spawnGh, callEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const out = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_CONFIG_DIR: ghCfg,
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_only",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_bob_5F_corp: "ghu_bob_tok",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_other: "ghu_other_tok",
      },
      spawnGh,
    })
    assert.deepEqual(out, {})
    assert.equal(callEnvs[0].GH_TOKEN, "ghu_bob_tok")
    assert.equal(callEnvs[0].GH_ENTERPRISE_TOKEN, "ghu_bob_tok")

    // Without hosts.yml match, falls back to destination repo owner (arimendelow).
    const { spawnGh: ownerGh, callEnvs: ownerEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const ownerOut = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_CONFIG_DIR: path.join(root, "no-cfg"),
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_only",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: "ghu_ari_tok",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_someone: "ghu_someone_tok",
      },
      spawnGh: ownerGh,
    })
    assert.deepEqual(ownerOut, {})
    assert.equal(ownerEnvs[0].GH_TOKEN, "ghu_ari_tok")

    // Ambiguous multiple accounts with neither hosts.yml nor owner match: strips github.com token instead of guessing.
    const { spawnGh: ambGh, callEnvs: ambEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const ambOut = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_CONFIG_DIR: path.join(root, "no-cfg"),
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_only",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_alice: "ghu_alice_tok",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_carol: "ghu_carol_tok",
      },
      spawnGh: ambGh,
    })
    assert.deepEqual(ambOut, {})
    assert.equal(ambEnvs[0].GH_TOKEN, undefined)
    assert.equal(ambEnvs[0].GH_ENTERPRISE_TOKEN, undefined)
  }

  // 6. Windows case-insensitive env vars, %APPDATA%\GitHub CLI\hosts.yml, and ;-delimited Path with ~/.local/bin/gh.exe.
  {
    const winHome = path.join(root, "win-home")
    const winLocalBin = path.join(winHome, ".local", "bin")
    const winAppData = path.join(winHome, "AppData", "Roaming")
    mkdirSync(winLocalBin, { recursive: true })
    mkdirSync(path.join(winAppData, "GitHub CLI"), { recursive: true })
    writeFileSync(path.join(winLocalBin, "gh.exe"), "stub")
    writeFileSync(path.join(winAppData, "GitHub CLI", "hosts.yml"), "microsoft.ghe.com:\r\n  user: win-user\r\n")

    const { spawnGh, callEnvs } = fakeGh({ prs: [], repoMeta: { fork: false } })
    const out = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      platform: "win32",
      env: {
        USERPROFILE: winHome,
        AppData: winAppData,
        Path: `C:\\Bundled\\gh;${winLocalBin};C:\\Windows\\System32`,
        gh_host: "github.com",
        gh_token: "gho_win_github_only",
        github_token: "ghp_win_github_only",
        copilot_gh_account_microsoft_2e_ghe_2e_com_win_2d_user: "ghu_win_ghe_tok",
        copilot_gh_account_microsoft_2e_ghe_2e_com_other: "ghu_win_other_tok",
      },
      spawnGit: (args, opts) => spawnSync("git", args, { ...opts, env: gitEnv, windowsHide: true }),
      spawnGh,
    })
    assert.deepEqual(out, {})
    const env = callEnvs[0]
    assert.equal(env.GH_HOST, "microsoft.ghe.com")
    assert.equal(env.GH_TOKEN, "ghu_win_ghe_tok")
    assert.equal(env.GH_ENTERPRISE_TOKEN, "ghu_win_ghe_tok")
    assert.equal(env.gh_token, undefined)
    assert.equal(env.github_token, undefined)
    assert.equal(env.GITHUB_TOKEN, undefined)
    assert.equal(env.PATH, undefined, "must preserve Windows Path key name instead of adding duplicate PATH")
    assert.deepEqual(env.Path.split(";"), [winLocalBin, "C:\\Bundled\\gh", "C:\\Windows\\System32"])
  }

  // 7. Zero token leakage and SSO authorization_request URL redaction when gh fails.
  {
    const secret = "ghu_never_leak_this_token_value"
    const ssoUrl = "https://microsoft.ghe.com/enterprises/microsoft/sso?authorization_request=SECRETREQ123"
    const { spawnGh } = fakeGh({
      exitCode: 1,
      stdout: "",
      stderr: `GraphQL: Resource protected by SAML. Authorize in your web browser: ${ssoUrl}`,
    })
    const denied = decide(copilotCall("git push --force origin feat", dir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_HOST: "github.com",
        GH_TOKEN: "gho_other_secret",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: secret,
      },
      spawnGh,
    })
    noteOf(denied)
    assert.ok(!noteOf(denied).includes(secret), "token value must never appear in the note")
    assert.ok(!noteOf(denied).includes("SECRETREQ123"), "expiring SSO URL must be redacted")
    assert.match(noteOf(denied), /<redacted-sso-url>/u)
  }

  // 8. End-to-end live POSIX subprocess: ~/.local/bin/gh wrapper wins even when bundled gh precedes it or ~/.local/bin is missing from PATH.
  if (process.platform !== "win32") {
    const fakeHome = path.join(root, "shim-home")
    const localBin = path.join(fakeHome, ".local", "bin")
    const bundledBin = path.join(root, "bundled-gh")
    mkdirSync(localBin, { recursive: true })
    mkdirSync(bundledBin, { recursive: true })
    writeFileSync(path.join(bundledBin, "gh"), '#!/bin/sh\necho "HTTP 401: Bad credentials (https://api.microsoft.ghe.com/graphql)" >&2\nexit 1\n')
    chmodSync(path.join(bundledBin, "gh"), 0o755)
    writeFileSync(
      path.join(localBin, "gh"),
      '#!/bin/sh\n' +
        '[ "$GH_HOST" = "microsoft.ghe.com" ] || { echo "wrong GH_HOST=$GH_HOST" >&2; exit 1; }\n' +
        '[ "$GH_TOKEN" = "ghu_live_ghe_tok" ] || { echo "wrong GH_TOKEN" >&2; exit 1; }\n' +
        '[ -z "${GITHUB_TOKEN:-}" ] || { echo "GITHUB_TOKEN still set" >&2; exit 1; }\n' +
        'if [ "$1" = "api" ]; then printf \'{"fork":false}\\n\'; else printf \'[]\\n\'; fi\n',
    )
    chmodSync(path.join(localBin, "gh"), 0o755)

    const baseSubEnv = {
      ...gitEnv,
      HOME: fakeHome,
      GH_HOST: "github.com",
      GH_TOKEN: "gho_wrong_github_com",
      GITHUB_TOKEN: "ghp_wrong_github_com",
      COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: "ghu_live_ghe_tok",
    }
    delete baseSubEnv.DESK_ALLOW_OPEN_PR_FORCE_PUSH

    // Case A: bundled gh precedes ~/.local/bin on PATH.
    const preceded = invokeHook(["copilot", "pre"], copilotCall("git push --force-with-lease origin feat", dir), {
      env: { ...baseSubEnv, PATH: `${bundledBin}:${localBin}:${gitEnv.PATH ?? ""}` },
    })
    assert.deepEqual(preceded.out, {}, "must prefer ~/.local/bin/gh ahead of bundled gh")

    // Case B: ~/.local/bin is missing from PATH completely.
    const missing = invokeHook(["copilot", "pre"], copilotCall("git push --force-with-lease origin feat", dir), {
      env: { ...baseSubEnv, PATH: `${bundledBin}:${gitEnv.PATH ?? ""}` },
    })
    assert.deepEqual(missing.out, {}, "must prepend ~/.local/bin/gh even when missing from PATH")
  }
})

test("probes same-host upstream repositories on fork pushes (local remotes and GitHub fork parent) and says so on upstream errors", async () => {
  const branch = "arimendelow/context-management-and-team-workspace"
  const upstreamPr = {
    number: 35309,
    html_url: "https://microsoft.ghe.com/bic/lobster/pull/35309",
    head: {
      ref: branch,
      user: { login: "arimendelow" },
      repo: { full_name: "arimendelow/lobster" },
    },
  }

  // 1. Fork remote + local upstream remote (`origin` = bic/lobster): fork has 0 PRs, upstream has #35309 -> note naming the upstream PR URL.
  {
    const { dir } = await initRepo({ remoteUrl: "https://microsoft.ghe.com/bic/lobster.git", branch })
    okGit(dir, ["remote", "add", "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"])
    okGit(dir, ["remote", "add", "unrelated-gh", "https://github.com/other/repo.git"])
    const { spawnGh, calls } = fakeGh({
      prs: [],
      upstreamPrs: { "bic/lobster": [upstreamPr] },
      repoMeta: { fork: true, parent: { full_name: "bic/lobster" } },
    })
    const out = decide(copilotCall(`git push --force-with-lease fork HEAD:${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGh,
    })
    noteOf(out)
    assert.ok(noteOf(out).startsWith(FORCE_PUSH_FIRST_SENTENCE))
    assert.match(noteOf(out), /microsoft\.ghe\.com\/bic\/lobster#35309/u)
    assert.match(noteOf(out), /https:\/\/microsoft\.ghe\.com\/bic\/lobster\/pull\/35309/u)
    // Stopped immediately on finding upstream PR via local remote: 1 fork pr list + 1 upstream pulls API call + 1 batched GraphQL eligibility check (no extra fork metadata call).
    assert.equal(calls.length, 3)
    assert.ok(calls[1].includes("microsoft.ghe.com"))
    assert.match(calls[1][calls[1].length - 1], /^repos\/bic\/lobster\/pulls\?state=open&head=arimendelow%3A/u)
    assert.equal(calls[2][1], "graphql")
    assert.ok(calls[2].includes("microsoft.ghe.com"))

    // PR-scoped operator allowance works with either upstream repo#PR or destination repo#PR, and rejects wrong PR numbers.
    const allowByUpstream = decide(copilotCall(`git push --force-with-lease fork HEAD:${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: `microsoft.ghe.com/bic/lobster:${branch}#35309` },
      spawnGh: fakeGh({ prs: [], upstreamPrs: { "bic/lobster": [upstreamPr] } }).spawnGh,
    })
    assert.deepEqual(allowByUpstream, {})

    const allowByDest = decide(copilotCall(`git push --force-with-lease fork HEAD:${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: `microsoft.ghe.com/arimendelow/lobster:${branch}#35309` },
      spawnGh: fakeGh({ prs: [], upstreamPrs: { "bic/lobster": [upstreamPr] } }).spawnGh,
    })
    assert.deepEqual(allowByDest, {})

    const wrongPr = decide(copilotCall(`git push --force-with-lease fork HEAD:${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: { DESK_ALLOW_OPEN_PR_FORCE_PUSH: `microsoft.ghe.com/bic/lobster:${branch}#99999` },
      spawnGh: fakeGh({ prs: [], upstreamPrs: { "bic/lobster": [upstreamPr] } }).spawnGh,
    })
    noteOf(wrongPr)
  }

  // 2. Standalone fork clone (NO local upstream remote): discovers parent via GitHub fork metadata.
  {
    const { dir } = await initRepo({ remoteUrl: "https://microsoft.ghe.com/arimendelow/lobster.git", branch })
    const { spawnGh, calls } = fakeGh({
      prs: [],
      upstreamPrs: { "bic/lobster": [upstreamPr] },
      repoMeta: { fork: true, parent: { full_name: "bic/lobster" }, source: { full_name: "bic/lobster" } },
    })
    const out = decide(copilotCall(`git push --force-with-lease origin HEAD:${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGh,
    })
    noteOf(out)
    assert.match(noteOf(out), /https:\/\/microsoft\.ghe\.com\/bic\/lobster\/pull\/35309/u)
    assert.equal(calls.length, 4)
  }

  // 3. Fork of a fork: parent has 0 PRs, source has open PR -> note naming the source PR.
  {
    const { dir } = await initRepo({ remoteUrl: "https://microsoft.ghe.com/arimendelow/lobster.git", branch })
    const { spawnGh } = fakeGh({
      prs: [],
      upstreamPrs: { "mid/lobster": [], "root/lobster": [{ ...upstreamPr, number: 77, html_url: "https://microsoft.ghe.com/root/lobster/pull/77" }] },
      repoMeta: { fork: true, parent: { full_name: "mid/lobster" }, source: { full_name: "root/lobster" } },
    })
    const out = decide(copilotCall(`git push --force origin ${branch}`, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    noteOf(out)
    assert.match(noteOf(out), /microsoft\.ghe\.com\/root\/lobster#77/u)
  }

  // 4. Fork push where NEITHER fork NOR upstream has an open PR -> ALLOWED (and upstream is not probed twice when also in parent metadata).
  {
    const { dir } = await initRepo({ remoteUrl: "https://microsoft.ghe.com/bic/lobster.git", branch })
    okGit(dir, ["remote", "add", "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"])
    const { spawnGh, calls } = fakeGh({
      prs: [],
      upstreamPrs: { "bic/lobster": [] },
      repoMeta: { fork: true, parent: { full_name: "bic/lobster" } },
    })
    const out = decide(copilotCall(`git push --force-with-lease fork HEAD:${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGh,
    })
    assert.deepEqual(out, {})
    assert.equal(calls.length, 3, "fork pr list + bic/lobster pulls (once) + fork metadata (deduplicated)")
  }

  // 5. Upstream open PR with same branch name from a DIFFERENT fork repo does not cause a false positive.
  {
    const { dir } = await initRepo({ remoteUrl: "https://microsoft.ghe.com/arimendelow/lobster.git", branch })
    const { spawnGh } = fakeGh({
      prs: [],
      upstreamPrs: {
        "bic/lobster": [{
          number: 999,
          html_url: "https://microsoft.ghe.com/bic/lobster/pull/999",
          head: { ref: branch, user: { login: "arimendelow" }, repo: { full_name: "arimendelow/other-lobster" } },
        }],
      },
      repoMeta: { fork: true, parent: { full_name: "bic/lobster" } },
    })
    const out = decide(copilotCall(`git push --force origin ${branch}`, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.deepEqual(out, {})
  }

  // 6. Upstream probe error and fork metadata error both say the status is unknown.
  {
    const { dir } = await initRepo({ remoteUrl: "https://microsoft.ghe.com/bic/lobster.git", branch })
    okGit(dir, ["remote", "add", "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"])
    const upFail = decide(copilotCall(`git push --force fork ${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGh: fakeGh({
        prs: [],
        upstreamPrs: { "bic/lobster": { status: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" } },
      }).spawnGh,
    })
    noteOf(upFail)
    assert.match(noteOf(upFail), /couldn't tell whether an open PR uses it.*bic\/lobster/u)

    const metaFail = decide(copilotCall(`git push --force fork ${branch}`, dir), {
      host: "copilot",
      phase: "pre",
      env: {},
      spawnGh: fakeGh({
        prs: [],
        upstreamPrs: { "bic/lobster": [] },
        repoMeta: { status: 1, stdout: "", stderr: "HTTP 503 Service Unavailable" },
      }).spawnGh,
    })
    noteOf(metaFail)
    assert.match(noteOf(metaFail), /couldn't tell whether an open PR uses it.*fork metadata/u)
  }
})

test("git add -A warns on symlinks and node_modules (including scoped forms) without unstaging or deleting another writer's work", async () => {
  const { dir } = await initRepo()

  // Another writer already staged a symlink (mode 120000) in other/ BEFORE our command.
  const blobSha = okGit(dir, ["hash-object", "-w", "--stdin"], {}) || okGit(dir, ["rev-parse", "HEAD:README.md"])
  okGit(dir, ["update-index", "--add", "--cacheinfo", `120000,${blobSha},other/existing-link`])
  mkdirSync(path.join(dir, "other"), { recursive: true })
  writeFileSync(path.join(dir, "other", "unrelated.txt"), "writer-b\n")
  okGit(dir, ["add", "other/unrelated.txt"])

  // Clean working tree (only normal file added in sub/): must NOT warn about other/existing-link already staged.
  mkdirSync(path.join(dir, "sub"), { recursive: true })
  writeFileSync(path.join(dir, "sub", "clean.txt"), "clean\n")
  assert.deepEqual(decide(copilotCall("git add -A", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})
  assert.deepEqual(decide(copilotCall("git add -A -- sub", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})

  // Introduce an unignored node_modules file (by removing .gitignore rule) and a symlink (when OS supports symlinks).
  writeFileSync(path.join(dir, ".gitignore"), "")
  mkdirSync(path.join(dir, "sub", "node_modules", "pkg"), { recursive: true })
  writeFileSync(path.join(dir, "sub", "node_modules", "pkg", "index.js"), "module.exports = 1\n")

  const madeSymlink = tryCreateSymlink(path.join("..", "README.md"), path.join(dir, "sub", "stray-link"))

  // Unscoped `git add -A`, `--all`, bundled `-Av`, and scoped `git add -A -- sub` all warn without blocking.
  for (const command of [
    "git add -A",
    "git add --all",
    "git add -Av",
    "git add -A -- sub",
    "git add --all sub",
    `git -C "${path.join(dir, "sub")}" add -A -- .`,
  ]) {
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: gitEnv })
    noteOf(out, command)
    assert.match(out.additionalContext, /node_modules path/u, `must flag node_modules for: ${command}`)
    assert.match(out.additionalContext, /Nothing was unstaged or deleted/u)
    if (madeSymlink) {
      assert.match(out.additionalContext, /symlink mode 120000/u, `must flag symlink for: ${command}`)
    }
  }

  // Scoped `git add -A -- other` does NOT touch sub/ and must NOT warn.
  assert.deepEqual(decide(copilotCall("git add -A -- other", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})

  // Dry-run `git add -n -A` does not stage anything -> no warning.
  assert.deepEqual(decide(copilotCall("git add -n -A", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})

  // Verify another writer's pre-staged symlink and file are completely untouched in index and working tree!
  const stagedRaw = okGit(dir, ["diff", "--cached", "--raw"])
  assert.match(stagedRaw, /120000 .*other\/existing-link/u, "another writer's staged symlink must stay staged")
  assert.match(stagedRaw, /other\/unrelated\.txt/u, "another writer's staged file must stay staged")
  assert.equal(existsSync(path.join(dir, "other", "unrelated.txt")), true)

  // Deleting a tracked node_modules file with `git add -A` must NOT trigger a staging warning.
  okGit(dir, ["add", "sub/node_modules/pkg/index.js"])
  okGit(dir, ["commit", "-qm", "track stray"])
  unlinkSync(path.join(dir, "sub", "node_modules", "pkg", "index.js"))
  if (madeSymlink) unlinkSync(path.join(dir, "sub", "stray-link"))
  assert.deepEqual(decide(copilotCall("git add -A -- sub", dir), { host: "copilot", phase: "pre", env: gitEnv }), {})
})

test("PostToolUse warns when a compound command creates and stages a mode 120000 symlink or node_modules path", async () => {
  const { dir } = await initRepo()
  const blobSha = okGit(dir, ["rev-parse", "HEAD:README.md"])
  // Simulate compound command having created and staged a 120000 symlink named `node_modules` into the index.
  okGit(dir, ["update-index", "--add", "--cacheinfo", `120000,${blobSha},node_modules`])

  // Standalone `git add -A` is handled by PreToolUse so PostToolUse stays quiet (no duplicate warning).
  assert.deepEqual(decide(copilotCall("git add -A", dir), { host: "copilot", phase: "post", env: gitEnv }), {})

  // Compound `ln -s ... && git add -A` warns in PostToolUse from the real index mode 120000 + node_modules path!
  const postCopilot = decide(copilotCall("ln -s ../x node_modules && git add -A", dir), { host: "copilot", phase: "post", env: gitEnv })
  assert.match(postCopilot.additionalContext, /symlink mode 120000/u)
  assert.match(postCopilot.additionalContext, /node_modules path/u)

  const postClaude = decide(claudeCall("ln -s ../x node_modules && git add -A", dir), { host: "claude", phase: "post", env: gitEnv })
  assert.equal(postClaude.hookSpecificOutput.hookEventName, "PostToolUse")
  assert.match(postClaude.hookSpecificOutput.additionalContext, /symlink mode 120000/u)

  // Failed tool call in PostToolUse stays silent.
  assert.deepEqual(
    decide({ ...copilotCall("ln -s ../x node_modules && git add -A", dir), toolResult: { resultType: "failure" } }, { host: "copilot", phase: "post", env: gitEnv }),
    {},
  )

  // Compound `ln -s ... && git add -A && git commit` still warns by inspecting HEAD when staged diff was just committed.
  okGit(dir, ["commit", "-qm", "stray link"])
  const postCommit = decide(copilotCall("ln -s ../x node_modules && git add -A && git commit -m stray", dir), { host: "copilot", phase: "post", env: gitEnv })
  assert.match(postCommit.additionalContext, /symlink mode 120000/u)
  assert.match(postCommit.additionalContext, /node_modules path/u)
})

test("git-guard.cjs CLI entry handles Copilot and Claude payloads end-to-end and fails open on malformed or oversized input", async () => {
  const { dir } = await initRepo({ remoteUrl: path.join("local-unresolved.git") })
  const env = { ...gitEnv }
  delete env.DESK_ALLOW_OPEN_PR_FORCE_PUSH

  // End-to-end note via real hook subprocess (unknown local remote).
  const denied = invokeHook(["copilot", "pre"], copilotCall("git push --force origin fix-5810", dir), { env })
  assert.match(noteOf(denied.out), /git rm --cached/u)

  // End-to-end Claude format note via real hook subprocess.
  const claudeDenied = invokeHook(["claude", "pre"], claudeCall("git push --force-with-lease origin fix-5810", dir), { env })
  assertForcePushNote(noteOf(claudeDenied.out))

  // End-to-end allow for non-force push and non-shell tools.
  assert.deepEqual(invokeHook(["copilot", "pre"], copilotCall("git push -u origin HEAD", dir), { env }).out, {})
  assert.deepEqual(invokeHook(["copilot", "pre"], { toolName: "view", toolArgs: { path: dir } }, { env }).out, {})

  // End-to-end live subprocess fake `gh` on Unix.
  if (process.platform !== "win32") {
    const ghRepo = await initRepo({ remoteUrl: "https://github.com/ourostack/ouro-ui.git", branch: "fix-5810" })
    const fakeBin = path.join(ghRepo.root, "bin")
    mkdirSync(fakeBin)
    writeFileSync(path.join(fakeBin, "gh"), '#!/bin/sh\nprintf \'[{"number":5810,"url":"https://github.com/ourostack/ouro-ui/pull/5810","headRefName":"fix-5810"}]\\n\'\n')
    chmodSync(path.join(fakeBin, "gh"), 0o755)
    const liveEnv = { ...env, PATH: `${fakeBin}:${env.PATH ?? ""}` }
    const liveDeny = invokeHook(["copilot", "pre"], copilotCall("git push --force-with-lease origin fix-5810", ghRepo.dir), { env: liveEnv })
    assert.match(noteOf(liveDeny.out), /#5810/u)

    const liveAllow = invokeHook(["copilot", "pre"], copilotCall("git push --force-with-lease origin fix-5810", ghRepo.dir), {
      env: { ...liveEnv, DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:fix-5810" },
    })
    assert.deepEqual(liveAllow.out, {})
  }

  // Malformed JSON and oversized stdin stay fail-open and report input_too_large.
  assert.deepEqual(invokeHook(["copilot", "pre"], null, { env, raw: "not json" }).out, {})
  const oversized = invokeHook(["copilot", "pre"], null, { env, raw: '{"data":"' + "x".repeat(262145) + '"}' })
  assert.deepEqual(oversized.out, {})
  assert.match(oversized.stderr, /input_too_large.*262144 bytes/u)
})

function bashFirstNote(out, command) {
  const note = out.hookSpecificOutput?.permissionDecisionReason
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: note } }, command)
  assertActionable(assert, note, command)
  assert.match(note, /permission prompt/iu)
  assert.match(note, /nothing ran/iu)
  assert.doesNotMatch(note, /bypass|send the same command|try again|\/dev\/null|\$R|\/fixture\//iu)
  return note
}

test("Claude Bash returns advice before the first call per command and agent, never approval", () => {
  const env = { HOME: process.env.HOME, XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-first"), SystemRoot: process.env.SystemRoot }
  const script = `R=$(mktemp -d)
for item in a b; do
  cat <<'TEXT'
fixture
TEXT
  rm -rf /dev/null
done`
  const run = (payload) => invokeHook(["claude", "pre"], payload, { env }).out
  for (const command of [script, "rmdir $R/TMP", "declare -A seen", "S=/fixture/scratch; rm -rf $S/a $S/{b,c}"]) {
    for (const agent_id of [undefined, "fixture-child"]) {
      const payload = { ...claudeCall(command), agent_id }
      const note = bashFirstNote(run(payload), command)
      if (command === "declare -A seen") assert.match(note, /associative array/iu)
      else assert.match(note, /leave out.*cleanup.*exact paths/iu)
      assert.deepEqual(decide(payload, { env }), {}, "a repeat still goes through the host's own checks")
    }
  }
  assert.deepEqual(run(claudeCall("rm /fixture/scratch")), {})
  const markers = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "notes-shown")
  for (const file of readdirSync(markers)) {
    assert.match(file, /^[0-9a-f]{64}$/u)
    assert.equal(readFileSync(path.join(markers, file), "utf8"), "")
  }
})

test("Claude Bash keeps the credential warning and does not claim to have stopped an untracked call", () => {
  const env = { XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-combined") }
  const payload = claudeCall("cat .env; rmdir $R/TMP")
  const note = bashFirstNote(decide(payload, { env }), "both risks")
  assert.match(note, /passwords and tokens/u)
  assert.match(note, /cleanup/u)
  assert.deepEqual(decide(payload, { env }), {})
  const untracked = { ...claudeCall("rmdir $R/TMP"), session_id: undefined }
  const late = noteOf(decide(untracked, { env }), "no session")
  assert.match(late, /exact paths/u)
  assert.doesNotMatch(late, /nothing ran|secret|dialog/iu)
})

test("Claude Bash recognizes deletions in command position, not examples or single literal paths", () => {
  const env = { XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-targets") }
  for (const command of [
    'rm -f -- "$R/TMP"',
    'rmdir "${ROOT}/scratch"',
    'rm -- "$1"',
    'rmdir "$@"',
    "for item in a b; do rmdir /fixture/scratch; done",
    "echo ready && /bin/rm -f /fixture/scratch",
    "echo ready && rm -- -file",
    "bash -c 'echo ready; rm /fixture/scratch'",
    'sh -c "rmdir $R/TMP"',
    "sh <<'SH'\nrmdir /fixture/scratch\nSH",
    "sh -e <<'SH'\nrmdir $R/TMP\nSH",
    'command -p rm "$target" < "$input"',
    'command -v rm && rm "$target"',
    'rm "<$target"',
    'rm "$target"<"$input"',
    '<"$input" rm "$target"',
    "(rm /fixture/scratch)",
  ]) {
    assert.match(bashFirstNote(decide(claudeCall(command), { env }), command), /cleanup/u)
    assert.deepEqual(decide(claudeCall(command), { phase: "post" }), {}, command)
    assert.deepEqual(decide(claudeCall(command, undefined, "PowerShell")), {}, command)
    assert.deepEqual(decide(copilotCall(command)), {}, command)
  }
  for (const command of [
    "rm /fixture/scratch",
    "rm -- -file",
    'rm -f -- "/fixture/a b"',
    "rmdir /fixture/scratch",
    "rm '$R/TMP'",
    "rm '$1'",
    'rm /fixture/scratch 2>"$log"',
    'rm /fixture/scratch < "$input"',
    'rmdir /fixture/scratch 0<"$input"',
    'rm /fixture/scratch<"$input"',
    'rm /fixture/scratch <<< "$input"',
    "command -v rm && echo present",
    "if command -V rmdir; then echo present; fi",
    "command -pv -- rm; echo done",
    "rm --help | head",
    "rmdir --version; echo done",
    "echo $(command -v rm)",
    "printf '%s' 'rmdir $R/TMP'; echo ready",
    "echo ready # rm $R/TMP; declare -A seen",
    "cat <<'TEXT'\nrm $R/TMP\ndeclare -A seen\nTEXT",
    "sh reader.sh <<'TEXT'\nrm $R/TMP\nTEXT",
    "sh -e reader.sh <<'TEXT'\nrm $R/TMP\nTEXT",
    "bash -ec 'cat' <<'TEXT'\ndeclare -A seen\nrm $R/TMP\nTEXT",
    "git rm --cached $file",
  ]) assert.deepEqual(decide(claudeCall(command), { env }), {}, command)
})

test("Claude Bash recognizes both risks in shell heredocs after interpreter options", () => {
  const env = { XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-heredocs") }
  for (const shell of ["bash -e", "bash -eu", "bash -euo pipefail", "bash -s -- arg"]) {
    const command = `${shell} <<'SH'\ndeclare -A seen\nrm /fixture/scratch\nSH`
    const note = bashFirstNote(decide(claudeCall(command), { env }), command)
    assert.match(note, /associative array/u)
    assert.match(note, /cleanup/u)
    assert.deepEqual(decide(copilotCall(command)), {})
    assert.deepEqual(decide(claudeCall(command, undefined, "PowerShell")), {})
  }
})

test("Claude Bash inspects the effective script on stdin, not quoted data on another descriptor", () => {
  const env = { XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-descriptors") }
  const inspect = (command) => decide({ ...claudeCall(command), agent_id: "fixture-child" }, { env })
  for (const command of [
    "bash 3<<'DATA'\nrm $R/TMP\nDATA",
    "sh -e <<'SCRIPT' 4<<'DATA'\necho ok\nSCRIPT\ndeclare -A seen\nDATA",
    "bash 0<<'UNUSED' <<'SCRIPT'\nrmdir $R/TMP\nUNUSED\necho ok\nSCRIPT",
    "bash <<'UNUSED' </fixture/input\nrm $R/TMP\nUNUSED",
    "bash 3<<'DATA' 3</fixture/input <&3\nrm $R/TMP\nDATA",
    "bash 3<<'DATA' <&3</fixture/input\ndeclare -A example\nDATA",
    "bash 3<<'DATA' <&3<<'SCRIPT'\ndeclare -A example\nDATA\necho ok\nSCRIPT",
  ]) assert.deepEqual(inspect(command), {}, command)

  const script = "bash -eu 0<<'SCRIPT' 3<<'DATA'\nrmdir $R/TMP\nSCRIPT\ndeclare -A seen\nDATA"
  const note = bashFirstNote(inspect(script), script)
  assert.match(note, /cleanup/u)
  assert.doesNotMatch(note, /associative array/u)
  assert.deepEqual(inspect(script), {})
  const copied = "bash 3<<'SCRIPT' <&3 3<&-\ndeclare -A seen\nSCRIPT"
  assert.match(bashFirstNote(inspect(copied), copied), /associative array/u)
  const replaced = "bash 3<<'DATA' <&3<<'SCRIPT'\necho ok\nDATA\ndeclare -A seen\nSCRIPT"
  assert.match(bashFirstNote(inspect(replaced), replaced), /associative array/u)
})

test("Claude Bash first-try advice includes pending watcher and browser warnings without claiming they ran", () => {
  const env = { XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-queued") }
  const command = `gh run watch 123
cat > demo.mjs <<'JS'
await chromium.launch({env: {HOME: scratch}})
JS
rmdir $R/TMP`
  const inspect = () => decide({ ...claudeCall(command), agent_id: "fixture-child" }, { platform: "darwin", env })
  const note = bashFirstNote(inspect(), command)
  assert.match(note, /cleanup/u)
  assert.match(note, /--interval 120/u)
  assert.match(note, /Playwright.*Keychain/u)
  assert.doesNotMatch(note, /watch started|run it now/iu)
  const repeat = noteOf(inspect(), command)
  assert.match(repeat, /--interval 120/u)
  assert.match(repeat, /Playwright.*Keychain/u)
})

test("Claude Bash advice preserves the existing macOS sign-in warning", () => {
  const env = { XDG_STATE_HOME: path.join(process.env.XDG_STATE_HOME, "bash-mac") }
  const inspect = (command) => decide(claudeCall(command), { platform: "darwin", homeDir: "/fixture/home", env })
  const check = "HOME=./private-fixture agent-cli plugin check"
  const mixed = inspect(`${check}; rmdir $R/TMP`)
  assert.equal(mixed.hookSpecificOutput.permissionDecision, "deny")
  assert.match(mixed.hookSpecificOutput.permissionDecisionReason, /cleanup/u)
  assert.equal(mixed.systemMessage, inspect(check).systemMessage)
  const untracked = decide({ ...claudeCall(`${check}; rmdir $R/TMP`), session_id: undefined }, { platform: "darwin", env })
  assert.match(noteOf(untracked), /cleanup/u)
  assert.equal(untracked.systemMessage, mixed.systemMessage)
})

test("shows a note for bash associative arrays in Claude Code pre-tool calls only, since its parser stalls on them", () => {
  const claude = (command, opts = {}) => decide({ tool_name: opts.tool ?? "Bash", tool_input: { command } }, { host: "claude", phase: opts.phase ?? "pre" })
  for (const command of [
    "declare -A seen",
    "while true; do declare -A prev; sleep 90; done",
    "f() { local -A m; m[k]=1; }",
    "declare -gA cache=()",
    "typeset -A x",
    "for p in 1 2; do\n  declare -A s\ndone",
    "bash -eu <<'SH'\ndeclare -A seen\nSH",
  ]) {
    const out = claude(command)
    assert.equal(noteOf(out, command), ASSOC_ARRAY_NOTE)
  }
  for (const command of ["declare -a list", "declare -r X=1", "local -i n=0", "echo declared -A", "ls -A", "grep -A 3 foo file"]) {
    assert.deepEqual(claude(command), {}, command)
  }
  assert.deepEqual(claude("declare -A seen", { phase: "post" }), {})
  assert.deepEqual(claude("declare -A seen", { tool: "PowerShell" }), {})
  assert.deepEqual(decide({ toolName: "bash", toolArgs: { command: "declare -A seen" } }, { host: "copilot", phase: "pre" }), {})
})

const edgeCapture = `HOME="$PWD/browser-home" node --input-type=module <<'NODE'
import { chromium } from "playwright-core"
await chromium.launch({ executablePath: "/fixture/Microsoft Edge" })
NODE`
const keychainProbe = `python3 - <<'PY'
import Security
Security.SecItemCopyMatching(query, None)
Security.SecItemDelete(query)
Security.SecItemAdd(item, None)
PY`

test("macOS shell guard shows its note before an inline Playwright launch with a browser HOME override, then lets it run", async () => {
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("note-first-") }
  for (const command of [
    edgeCapture,
    edgeCapture.replace("<<'NODE'", "<<'NODE' > capture.log"),
    edgeCapture.replace("<<'NODE'", `2>>"capture log" <<'NODE'`),
    `cd fixture && env FOO=1 HOME=./scratch node -e 'require("playwright").chromium.launch()'`,
    `env HOME=./scratch node --input-type module - <<'JS'\nawait chromium.launch()\nJS`,
    `node -e 'chromium.launch({args: ["--use-mock-keychain"], env: {...process.env, HOME: folder}})'`,
    `node -e 'const HOME = scratch; chromium.launch({env: {...process.env, HOME}})'`,
    `node --eval='chromium.launch({env: {HOME: process.env.HOME + "/scratch"}})'`,
    `node <<'JS'\nchromium.launchPersistentContext(profile, { "env": { "HOME": "./capture" } })\nJS`,
    `python3 -c 'p.chromium.launch(env={"HOME": scratch})'`,
    `HOME=./scratch python3 -c 'p.chromium.launch(env={"HOME": os.environ.get("HOME")})'`,
    `python3 -c 'p.chromium.launch(env={"HOME": os.environ.get("HOME") + "/test"})'`,
    `node -e 'process.env.HOME = scratch; chromium.launch()'`,
    `node -e 'process.env["HOME"] = scratch; chromium.launch({env: {...process.env, HOME: process.env.HOME}})'`,
    `node -e 'const real = process.env.HOME; process.env.HOME = real + "/scratch"; chromium.launch()'`,
    `node -e 'process.env.HOME = scratch; const late = process.env.HOME; process.env.HOME = late; chromium.launch()'`,
    `python3 -c 'os.environ["HOME"] = scratch; p.chromium.launch()'`,
    `node -e 'puppeteer.launch({env: {...process.env, HOME: scratch}})'`,
    `node -e 'require("puppeteer-core").launch({executablePath, env: {HOME: scratch}})'`,
    `node -e 'process.env.HOME = scratch; puppeteer.launch()'`,
    `HOME=./scratch node -e 'puppeteer.launch()'`,
    `HOME=./scratch node -e 'const HOME = process.env.HOME; chromium.launch({env: {...process.env, HOME}})'`,
    `HOME=./scratch node -e 'process.env = {...process.env, DEBUG: "1"}; chromium.launch()'`,
    `node -e 'process.env.HOME = scratch; chromium.launch({env: process.env})'`,
  ]) {
    const payload = { ...copilotCall(command), agentId: "reviewer", parentAgentId: "root", toolArgs: JSON.stringify({ command }) }
    assertNoteFirst(payload, { platform: "darwin", env }, /(?=.*Leave HOME as it is.*chromium\.launch\(\).*empty temporary profile)(?=.*temporary HOME.*only.*app).*not a block/isu, command)
    assert.deepEqual(decide(payload, { platform: "linux" }), {})
    assert.deepEqual(decide(payload, { platform: "darwin", phase: "post" }), {})
  }
})

test("macOS shows the note first when one command writes and runs a standalone Playwright capture", async () => {
  const env = { HOME: "/fixture/home", XDG_STATE_HOME: await mkTempRoot("note-first-") }
  const options = { platform: "darwin", env }
  for (const [call, write, run] of [
    [copilotCall, `cat > "private capture.mjs" <<'JS'\nawait chromium.launch({env: {...process.env, HOME: scratch}})\nJS`, `node "./private capture.mjs"`],
    [claudeCall, `cat <<'PY' >private.py\np.chromium.launch(env={"HOME": scratch})\nPY`, `python3 private.py`],
  ]) {
    const command = `${write}\n${run}`
    assertNoteFirst(call(command), options, /Leave HOME as it is.*temporary profile/u, command)
    for (const text of [write, `${write}\nnode other.js`, `${write}\ncd other\n${run}`]) {
      const note = noteOf(decide(call(text), options), text)
      assert.match(note, /temporary HOME only to the app/u)
      assert.doesNotMatch(note, /private|scratch|nothing ran/iu)
    }
    const dir = await mkTempRoot("standalone-source-")
    writeFileSync(path.join(dir, run.startsWith("node") ? "private capture.mjs" : "private.py"), write.split("\n")[1])
    assert.deepEqual(decide(call(run, dir), options), {}, "the hook does not infer a launch from a file on disk")
    assert.deepEqual(decide(call(command), { ...options, phase: "post" }), {})
    assert.deepEqual(decide(call(command), { ...options, platform: "linux" }), {})
  }
  const inherited = `cat >capture.cjs <<JS\nchromium.launch()\nJS\nHOME=./scratch node capture.cjs`
  assertNoteFirst(copilotCall(inherited), options, /Leave HOME as it is/u, inherited)
})

test("macOS recognizes standalone scripts after interpreter flags without mistaking a flag operand for the script", async () => {
  const options = { platform: "darwin", env: { XDG_STATE_HOME: await mkTempRoot("note-first-") } }
  for (const [write, run, other] of [
    [`cat >capture.py <<'PY'\np.chromium.launch(env={"HOME": scratch})\nPY`, "python3 -u capture.py", "python3 -m capture.py"],
    [`cat >capture.mjs <<'JS'\nchromium.launch({env: {...process.env, HOME: scratch}})\nJS`, "node --no-warnings capture.mjs", "node --check capture.mjs"],
  ]) {
    assertNoteFirst(copilotCall(`${write}\n${run}`), options, /Leave HOME as it is/u, run)
    assert.match(noteOf(decide(copilotCall(`${write}\n${other}`), options)), /Leave HOME as it is/u)
  }
})

test("standalone captures leave app-only isolation and inert examples alone", () => {
  const source = `chromium.launch({env: {HOME: scratch}})`
  for (const command of [
    `cat > capture.mjs <<'JS'\nspawn("app", [], {env: {HOME: scratch}}); chromium.launch()\nJS\nnode capture.mjs`,
    `cat > capture.mjs <<'JS'\nchromium.launch({env: {HOME: process.env.HOME}})\nJS\nnode capture.mjs`,
    `cat > capture.mjs <<'JS'
// ${source}
console.log('${source}')
JS
node capture.mjs`,
    `cat > notes.md <<'DOC'\n${source}\nDOC\nnode capture.mjs`,
    `cat 2>capture.mjs <<'JS'\n${source}\nJS\nnode capture.mjs`,
    `cat '>capture.mjs' <<'JS'\n${source}\nJS\nnode capture.mjs`,
  ]) assert.deepEqual(decide(copilotCall(command), { platform: "darwin", homeDir: "/fixture/home" }), {}, command)
})

test("macOS shell guard shows its note before a direct inline native Keychain probe even without HOME, then lets it run", async () => {
  const env = { ...process.env, XDG_STATE_HOME: await mkTempRoot("note-first-") }
  for (const command of [
    keychainProbe,
    `python3 -c 'import os, Security; Security.SecItemAdd(item, None)'`,
    `python3 -c 'import os.path as path, Security as sec; sec.SecItemDelete(query)'`,
    `python3 -c 'from Security import SecItemAdd; SecItemAdd(item, None)'`,
    `python3 -c 'from Security import kSecClass, SecItemAdd; SecItemAdd(item, None)'`,
    `python3 -c 'from Security import SecItemAdd as add; add(item, None)'`,
    `python3 - <<'PY'\nfrom Security import (\nkSecClass,\nSecItemAdd,\n)\nSecItemAdd(item, None)\nPY`,
    `python3 -c 'import Security as sec; sec.SecItemUpdate(query, attrs)'`,
    `python3.9 -c 'import ctypes; sec = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security"); sec.SecItemDelete(query)'`,
  ]) {
    const payload = { ...claudeCall(command), agent_id: "reviewer" }
    assertNoteFirst(payload, { platform: "darwin", env }, /(?=.*mock.*disposable Mac test account)(?=.*never.*reset)/isu, command)
    assert.deepEqual(decide(payload, { platform: "win32" }), {})
    assert.deepEqual(decide(payload, { platform: "darwin", phase: "post" }), {})
  }
})

test("macOS shell guard leaves app isolation, fresh profiles, inert examples and test doubles alone", () => {
  for (const command of [
    `HOME=./scratch node app.js & node -e 'chromium.launchPersistentContext("./profile")'`,
    `HOME="$HOME" node -e 'chromium.launch({env: {...process.env, HOME: process.env.HOME}})'`,
    `HOME=./scratch node -e 'chromium.launchPersistentContext(profile, {env: {HOME: "/fixture/home"}})'`,
    `python3 -c 'p.chromium.launch(env={"HOME": os.environ["HOME"]})'`,
    `python3 -c 'p.chromium.launch(env={"HOME": os.environ.get("HOME")})'`,
    `node -e 'chromium.launch({env: {APP_HOME: process.env.HOME}})'`,
    `HOME=./scratch node -e 'const chromium = { launch() {} }; chromium.launch()'`,
    `node -e 'spawn("app", [], {env: {HOME: scratch}}); chromium.launch({headless: true})'`,
    `node -e 'chromium.launch(); spawn("app", [], {env: {HOME: scratch}})'`,
    `node -e 'chromium.launch(); process.env.HOME = scratch; spawn("app")'`,
    `node -e 'const real = process.env.HOME; process.env.HOME = scratch; spawn("app"); process.env.HOME = real; chromium.launch()'`,
    `node -e 'const real = process.env.HOME; process.env.HOME = scratch; chromium.launch({env: {...process.env, HOME: real}})'`,
    `node -e 'const HOME = process.env.HOME; process.env.HOME = scratch; chromium.launch({env: {...process.env, HOME}})'`,
    `node -e 'const real = os.homedir(); process.env.HOME = scratch; process.env.HOME = real; chromium.launch()'`,
    `node -e 'process.env.HOME = scratch; delete process.env.HOME; chromium.launch()'`,
    `node -e 'process.env.HOME = "/fixture/home"; chromium.launch()'`,
    `node -e 'if (process.env.HOME === scratch) throw 1; child.env.HOME = scratch; chromium.launch({env: {HOME: process.env.HOME!}})'`,
    `python3 -c 'real = os.environ["HOME"]; os.environ["HOME"] = scratch; os.environ["HOME"] = real; p.chromium.launch()'`,
    `node -e 'spawn("app", [], {env: {HOME: scratch}}); puppeteer.launch({headless: true, env: {...process.env}})'`,
    `HOME=./scratch node -e 'const puppeteer = { launch() {} }; puppeteer.launch(); app.launch(); require("./app").launch()'`,
    `cat <<'DOC'\n${edgeCapture}\n${keychainProbe}\nDOC`,
    edgeCapture.replace("<<'NODE'", `> capture.log app.js <<'NODE'`),
    edgeCapture.replace("<<'NODE'", `'>capture.log' <<'NODE'`),
    edgeCapture.replace("<<'NODE'", `-e 'console.log("example")' > capture.log <<'NODE'`),
    "HOME=./scratch node -e 'console.log(\"chromium.launch()\") // chromium.launch()'",
    `HOME=./scratch node --test launch.test.js`,
    `python3 -c 'from Security import SecItemAdd; print("SecItemAdd(item)")'`,
    `python3 -c 'import Security; print(Security.SecItemAdd) # Security.SecItemDelete(query)'`,
    `python3 -c 'import Security; mock.SecItemAdd(item, None)'`,
    `python3 -c 'from doubles import Security; Security.SecItemAdd(item, None)'`,
    `python3 -c 'from tests.doubles import Security; Security.SecItemAdd(item, None)'`,
    `python3 -c 'from tests.doubles import helper, Security as sec; sec.SecItemDelete(query)'`,
    `python3 -c 'from . import Security; Security.SecItemAdd(item, None)'`,
    `python3 -c 'from unittest.mock import Mock; Security = Mock(); Security.SecItemAdd(item, None)'`,
    `python3 -c 'import Security; from unittest.mock import Mock; Security.SecItemAdd = Mock(); Security.SecItemAdd(item, None)'`,
    `python3 -c 'import Security; Security.SecRandomCopyBytes(source, count, buf)'`,
    `HOME=./scratch python3 -c 'print("hello")'`,
    `security help`,
  ]) assert.deepEqual(decide(copilotCall(command), { platform: "darwin", homeDir: "/fixture/home" }), {}, command)
  assert.deepEqual(decide(copilotCall(edgeCapture, undefined, "view"), { platform: "darwin" }), {})
  assert.deepEqual(decide(claudeCall(keychainProbe, undefined, "PowerShell"), { platform: "darwin" }), {})
})

test("macOS shell guard reads child events through both shipped hooks without running their command", async () => {
  const env = { ...process.env, DESK_HOOKS_CURRENT: "0", XDG_STATE_HOME: await mkTempRoot("note-first-") }
  const copilot = invokeHook(["copilot", "pre"], { ...copilotCall(edgeCapture), agentId: "child", parentAgentId: "root" }, { env })
  const claude = invokeHook(["claude", "pre"], { ...claudeCall(keychainProbe), agent_id: "child" }, { env })
  if (process.platform === "darwin") {
    assert.equal(copilot.out.permissionDecision, "deny")
    assert.equal(claude.out.hookSpecificOutput?.permissionDecision, "deny")
  } else {
    assert.deepEqual(copilot.out, {})
    assert.deepEqual(claude.out, {})
  }
})

const pluginCheck = `export HOME="$PWD/home"
agent-cli plugin check
agent-cli plugin list
agent-cli plugin cache info`

test("macOS plugin inspections warn once about an indirect sign-in helper without changing permissions", () => {
  for (const command of [
    pluginCheck,
    `HOME=./private-fixture /fixture/agent-cli plugin check --json`,
    `env HOME="$PRIVATE_FIXTURE" agent-cli plugins list`,
    `export HOME=./private-fixture && cd fixture && agent-cli plugin cache info`,
    `HOME=./private-fixture; export HOME; agent-cli plugin list`,
    `export HOME=./private-fixture; HOME="$HOME" agent-cli plugin list`,
    `export HOME=./private-fixture; git status; agent-cli plugin list`,
  ]) {
    const options = { platform: "darwin", homeDir: "/fixture/normal" }
    const copilot = decide(copilotCall(command), options)
    const claude = decide(claudeCall(command), options)
    assert.deepEqual(copilot, { type: "progress", message: claude.systemMessage }, command)
    assert.deepEqual(claude, { systemMessage: copilot.message }, command)
    assert.match(copilot.message, /mock.*disposable Mac test account/iu)
    assert.match(copilot.message, /sign-in helper/iu)
    assert.match(copilot.message, /HOME.*Library\/Keychains/u)
    assert.doesNotMatch(copilot.message, /fixture|PWD|agent-cli|nothing ran/iu)
    assert.deepEqual(decide(copilotCall(command), { ...options, platform: "linux" }), {})
    assert.deepEqual(decide(claudeCall(command), { ...options, phase: "post" }), {})
  }
})

test("macOS plugin advice stays quiet for unrelated tests, unchanged HOME and examples, and yields to notes about the command itself", async () => {
  const env = { XDG_STATE_HOME: await mkTempRoot("note-first-") }
  const offline = () => ({ status: 1, stdout: "", stderr: "" })
  const inspect = (command) => decide(copilotCall(command), { platform: "darwin", homeDir: "/fixture/normal", env, spawnGit: offline, spawnGh: offline })
  for (const command of [
    `HOME=./scratch node --test plugin.test.js`,
    `export HOME="$PWD/home"; node --test`,
    `HOME=./scratch node --test && agent-cli plugin list`,
    `export HOME=./scratch | cat; agent-cli plugin list`,
    `export HOME=./scratch; export HOME=/fixture/normal; agent-cli plugin list`,
    `HOME="$HOME" agent-cli plugin check`,
    `HOME=/fixture/normal agent-cli plugin cache info`,
    `export HOME=./scratch; printf "agent-cli plugin list"; echo plugin check`,
    `cat <<'DOC'\n${pluginCheck}\nDOC`,
    `HOME=./scratch node plugin list`,
    `HOME=./scratch agent-cli plugin cache clear`,
  ]) assert.deepEqual(inspect(command), {}, command)
  assert.deepEqual(decide(claudeCall(pluginCheck, undefined, "PowerShell"), { platform: "darwin" }), {})
  assert.equal(inspect(`${pluginCheck}\n${edgeCapture}`).permissionDecision, "deny")
  assert.equal(inspect(`${pluginCheck}\n${keychainProbe}`).permissionDecision, "deny")
  assertForcePushNote(noteOf(inspect(`${pluginCheck}\ngit push --force origin main`)))
})

test("shows a note for gh CI watchers that poll faster than once a minute, on every host and shell", () => {
  const hosts = [
    (command) => decide({ tool_name: "Bash", tool_input: { command } }, { host: "claude", phase: "pre" }),
    (command) => decide({ toolName: "bash", toolArgs: { command } }, { host: "copilot", phase: "pre" }),
    (command) => decide({ toolName: "powershell", toolArgs: { command } }, { host: "copilot", phase: "pre" }),
  ]
  const noted = [
    "gh run watch 123",
    "gh run watch 123 --exit-status",
    "gh run watch 123 -i 20",
    "gh run watch 123 -i5",
    "gh -R ourostack/desk run watch 123 --interval=30",
    "gh pr checks 42 --watch",
    "gh pr checks 42 --watch --interval 10",
    "cd repo && GH_PAGER= gh run watch 9 --compact",
    "for id in 1 2; do gh run watch $id; done",
    "out=$(gh run watch 1 -i 59)",
  ]
  const allowed = [
    "gh run watch 123 --interval 120",
    "gh run watch 123 -i 60",
    "gh pr checks 42 --watch -i 120",
    "gh pr checks 42",
    "gh run view 123",
    "gh run watch 123 -i \"$INTERVAL\"",
    "echo 'gh run watch 123'",
    "git commit -m \"gh run watch 1\"",
  ]
  for (const run of hosts) {
    for (const command of noted) {
      const out = run(command)
      assert.equal(noteOf(out, command), WATCH_INTERVAL_NOTE)
    }
    for (const command of allowed) assert.deepEqual(run(command), {}, command)
  }
  assert.deepEqual(decide({ toolName: "bash", toolArgs: { command: "gh run watch 1" } }, { host: "copilot", phase: "post" }), {})
})

test("shows the credential note first, then runs the same command, separately for each agent", async () => {
  const state = await mkTempRoot("note-first-")
  const env = { XDG_STATE_HOME: state }
  const note = /passwords and tokens/u
  const command = "cat .env.local"
  assertNoteFirst(claudeCall(command), { env }, note, "main agent")
  assertNoteFirst({ ...claudeCall(command), agent_id: "helper" }, { env }, note, "its subagent")
  assertNoteFirst({ ...claudeCall(command), session_id: "sess-2" }, { env }, note, "another session")
  assertNoteFirst(claudeCall("cat ~/.npmrc"), { env }, note, "another command")
  assertNoteFirst(copilotCall("cat ~/.netrc"), { env }, note, "Copilot")

  // Only a hash is kept, so no command text is stored.
  const dir = path.join(state, "ouroboros-skills", "desk", "notes-shown")
  const kept = readdirSync(dir)
  assert.equal(kept.length, 5)
  for (const name of kept) {
    assert.match(name, /^[0-9a-f]{64}$/u)
    assert.equal(readFileSync(path.join(dir, name), "utf8"), "")
  }

  // When the hook can't tell whether the note was shown, the command runs with the note beside it.
  const unwritable = path.join(state, "a-file")
  writeFileSync(unwritable, "")
  assert.equal(noteOf(decide(claudeCall(command), { env: { XDG_STATE_HOME: unwritable } })), `${CREDENTIAL_PRINT_NOTE}\n\n${SHOWN_LATE}`)
  assert.equal(noteOf(decide({ ...claudeCall(command), session_id: undefined }, { env })), `${CREDENTIAL_PRINT_NOTE}\n\n${SHOWN_LATE}`)
})

test("shows a note for commands that print a credential file, on every host and shell", () => {
  const hosts = [
    (command) => decide({ tool_name: "Bash", tool_input: { command } }, { host: "claude", phase: "pre" }),
    (command) => decide({ toolName: "bash", toolArgs: { command } }, { host: "copilot", phase: "pre" }),
    (command) => decide({ toolName: "powershell", toolArgs: { command } }, { host: "copilot", phase: "pre" }),
  ]
  const noted = [
    "cat ~/.npmrc",
    "cat /Users/microsoft/.npmrc",
    "cat \"$HOME/.npmrc\"",
    "npm ping; head -20 ${HOME}/.npmrc",
    "grep registry ~/.npmrc",
    "sed -n 1,5p .npmrc 2>/dev/null",
    "cd app && cat .env",
    "cat .env.local",
    "tail ~/.netrc",
    "cat ~/.git-credentials",
    "cat ~/.aws/credentials",
    "/bin/cat ~/.pypirc | head",
    "cat .env*",
    "head .env.*",
    "sudo cat ~/.netrc",
    "grep -e token ~/.npmrc",
    "rg _auth -- ~/.npmrc",
    "Select-String token .env",
  ]
  const allowed = [
    "npm config get registry",
    "cat .env.example",
    "cat package.json",
    "ls -la ~/.npmrc",
    "test -f ~/.npmrc && echo present",
    "echo 'registry=https://example.invalid/' >> .npmrc",
    "cat > .env <<'EOF'\nX=1\nEOF",
    "sed -i '' 's/a/b/' .env",
    "git commit -m \"cat ~/.npmrc\"",
    "grep -rn \".env\" src",
    "rg \"\\.env\" --type ts",
    "rg -l .git-credentials",
    "git grep -n .env",
    "sed 's/.npmrc/x/' notes.md",
  ]
  for (const run of hosts) {
    for (const command of noted) {
      const out = run(command)
      assert.equal(noteOf(out, command), `${CREDENTIAL_PRINT_NOTE}\n\n${SHOWN_LATE}`)
    }
    for (const command of allowed) assert.deepEqual(run(command), {}, command)
  }
  const powershell = decide({ toolName: "powershell", toolArgs: { command: "Get-Content $env:USERPROFILE\\.npmrc" } }, { host: "copilot", phase: "pre" })
  assert.equal(noteOf(powershell), `${CREDENTIAL_PRINT_NOTE}\n\n${SHOWN_LATE}`)
  assert.deepEqual(decide({ toolName: "bash", toolArgs: { command: "cat ~/.npmrc" } }, { host: "copilot", phase: "post" }), {})
})

test("allows explicit --force-with-lease=<branch>:<expected-sha> on single-writer open PRs targeting a REBASE merge queue", async () => {
  const headOid = "abcdef0123456789abcdef0123456789abcdef01"
  const prevOid = "1111111111111111111111111111111111111111"
  const { dir } = await initRepo({ remoteUrl: "https://github.com/ourostack/linear-repo.git", branch: "fix-2703" })
  const openPr = [{ number: 42, url: "https://github.com/ourostack/linear-repo/pull/42", headRefName: "fix-2703" }]
  const rebasePayload = makeGraphqlPrPayload({
    viewer: "arimendelow",
    number: 42,
    url: "https://github.com/ourostack/linear-repo/pull/42",
    headRefName: "fix-2703",
    headRefOid: headOid,
    mergeMethod: "REBASE",
    author: "AriMendelow",
    commits: {
      totalCount: 2,
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          commit: {
            oid: prevOid,
            committedViaWeb: false,
            author: { user: { login: "arimendelow" } },
            authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] },
            committer: { user: { login: "AriMendelow" }, email: "16390116+arimendelow@users.noreply.github.com" },
          },
        },
        {
          // GitHub web-flow merge commit (e.g. "Update branch") authored solely by the viewer.
          commit: {
            oid: headOid,
            committedViaWeb: true,
            author: { user: { login: "arimendelow" } },
            authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] },
            committer: { user: null, email: "noreply@github.com" },
          },
        },
      ],
    },
  })

  for (const command of [
    `git push --force-with-lease=fix-2703:${headOid} origin fix-2703`,
    `git push --force-with-lease=refs/heads/fix-2703:${headOid} origin HEAD:refs/heads/fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid.slice(0, 7)} origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid.toUpperCase()} origin HEAD:fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid}`,
    `git push --force-with-lease=fix-2703:${headOid} --force-if-includes origin fix-2703`,
    `git push --force-with-lease --no-force-with-lease --force-with-lease=fix-2703:${headOid} origin fix-2703`,
  ]) {
    const { spawnGh } = fakeGh({ prs: openPr, graphql: rebasePayload })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.deepEqual(out, {}, `must allow safe rebase-queue leased push: ${command}`)
  }

  // Fork PR on microsoft.ghe.com targeting an upstream REBASE merge queue -> ALLOWED with GHE token routing!
  {
    const branch = "feat-ghe-rebase"
    const forkDir = (await initRepo({ remoteUrl: "https://microsoft.ghe.com/bic/lobster.git", branch })).dir
    okGit(forkDir, ["remote", "add", "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"])
    const upstreamPr = {
      number: 35310,
      html_url: "https://microsoft.ghe.com/bic/lobster/pull/35310",
      head: { ref: branch, user: { login: "arimendelow" }, repo: { full_name: "arimendelow/lobster" } },
    }
    const gheGraphql = makeGraphqlPrPayload({
      viewer: "arimendelow",
      number: 35310,
      url: upstreamPr.html_url,
      headRefName: branch,
      headRefOid: headOid,
      mergeMethod: "REBASE",
      author: "arimendelow",
    })
    const { spawnGh, callEnvs } = fakeGh({
      prs: [],
      upstreamPrs: { "bic/lobster": [upstreamPr] },
      graphql: gheGraphql,
    })
    const out = decide(copilotCall(`git push --force-with-lease=${branch}:${headOid} fork HEAD:${branch}`, forkDir), {
      host: "copilot",
      phase: "pre",
      env: {
        GH_HOST: "github.com",
        GH_TOKEN: "gho_github_only",
        COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: "ghu_ghe_tok",
      },
      spawnGh,
    })
    assert.deepEqual(out, {}, "must allow single-writer fork PR on GHE rebase merge queue")
    assert.equal(callEnvs.length, 3)
    for (const env of callEnvs) {
      assert.equal(env.GH_HOST, "microsoft.ghe.com")
      assert.equal(env.GH_TOKEN, "ghu_ghe_tok")
    }
  }

  // Multiple open PRs on the same branch: ALLOWED only when EVERY open PR passes and agrees on headRefOid.
  {
    const twoPrs = [
      { number: 42, url: "https://github.com/ourostack/linear-repo/pull/42", headRefName: "fix-2703" },
      { number: 43, url: "https://github.com/ourostack/linear-repo/pull/43", headRefName: "fix-2703" },
    ]
    const pr42 = makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "REBASE" })
    const pr43 = makeGraphqlPrPayload({ number: 43, headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "REBASE" })
    const bothOk = decide(copilotCall(`git push --force-with-lease=fix-2703:${headOid} origin fix-2703`, dir), {
      host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: twoPrs, graphqlByNumber: { 42: pr42, 43: pr43 } }).spawnGh,
    })
    assert.deepEqual(bothOk, {})

    // Second open PR has a different headRefOid -> note.
    const pr43Moved = makeGraphqlPrPayload({ number: 43, headRefName: "fix-2703", headRefOid: prevOid, mergeMethod: "REBASE" })
    const movedOut = decide(copilotCall(`git push --force-with-lease=fix-2703:${headOid} origin fix-2703`, dir), {
      host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: twoPrs, graphqlByNumber: { 42: pr42, 43: pr43Moved } }).spawnGh,
    })
    noteOf(movedOut)
    assert.match(noteOf(movedOut), /different head commit SHAs/u)

    // Second open PR targets a non-rebase queue -> note.
    const pr43Squash = makeGraphqlPrPayload({ number: 43, headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "SQUASH" })
    const squashOut = decide(copilotCall(`git push --force-with-lease=fix-2703:${headOid} origin fix-2703`, dir), {
      host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: twoPrs, graphqlByNumber: { 42: pr42, 43: pr43Squash } }).spawnGh,
    })
    noteOf(squashOut)
    assert.match(noteOf(squashOut), /squash merge queue/u)
  }

  // Multi-refspec push where BOTH branches have valid matching leases and pass rebase-queue verification -> ALLOWED.
  {
    const oid2 = "2222222222222222222222222222222222222222"
    const spawnGh = (args) => {
      if (args[0] === "pr") {
        const headIdx = args.indexOf("--head")
        const br = args[headIdx + 1]
        if (br === "fix-2703") return { status: 0, stdout: JSON.stringify([{ number: 42, headRefName: "fix-2703" }]), stderr: "" }
        if (br === "fix-2704") return { status: 0, stdout: JSON.stringify([{ number: 44, headRefName: "fix-2704" }]), stderr: "" }
        return { status: 0, stdout: "[]", stderr: "" }
      }
      if (args[0] === "api" && args[1] === "graphql") {
        const numArg = args.find((a) => a.startsWith("number="))
        const n = Number(numArg.slice("number=".length))
        const payload = n === 42
          ? makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "REBASE" })
          : makeGraphqlPrPayload({ number: 44, headRefName: "fix-2704", headRefOid: oid2, mergeMethod: "REBASE" })
        return { status: 0, stdout: JSON.stringify(payload), stderr: "" }
      }
      return { status: 0, stdout: JSON.stringify({ fork: false }), stderr: "" }
    }
    const bothLeased = decide(
      copilotCall(`git push --force-with-lease=fix-2703:${headOid} --force-with-lease=fix-2704:${oid2} origin fix-2703 fix-2704`, dir),
      { host: "copilot", phase: "pre", env: {}, spawnGh },
    )
    assert.deepEqual(bothLeased, {})
  }
})

test("shows a note for unleased, mismatched, or unsafe force pushes on rebase-merge-queue PRs and names the --force-with-lease=<branch>:<sha> command", async () => {
  const headOid = "abcdef0123456789abcdef0123456789abcdef01"
  const wrongOid = "9999999999999999999999999999999999999999"
  const { dir } = await initRepo({ remoteUrl: "https://github.com/ourostack/linear-repo.git", branch: "fix-2703" })
  const openPr = [{ number: 42, url: "https://github.com/ourostack/linear-repo/pull/42", headRefName: "fix-2703" }]
  const rebasePayload = makeGraphqlPrPayload({
    viewer: "arimendelow",
    number: 42,
    url: "https://github.com/ourostack/linear-repo/pull/42",
    headRefName: "fix-2703",
    headRefOid: headOid,
    mergeMethod: "REBASE",
    author: "arimendelow",
  })

  const nextCmd = "git push --force-with-lease=fix-2703:LAST_SHA_YOU_PUSHED origin fix-2703"
  const unsafeCommands = [
    "git push --force origin fix-2703",
    "git push -f origin fix-2703",
    "git push -uf origin fix-2703",
    "git push origin +fix-2703",
    "git push origin +HEAD:fix-2703",
    "git push --force-with-lease origin fix-2703",
    "git push --force-with-lease=fix-2703 origin fix-2703",
    "git push --force-with-lease=fix-2703: origin fix-2703",
    "git push --force-with-lease=fix-2703:origin/fix-2703 origin fix-2703",
    "git push --force-with-lease=fix-2703:HEAD origin fix-2703",
    "git push --force-with-lease=fix-2703:abcdef origin fix-2703",
    `git push --force-with-lease=fix-2703:${wrongOid} origin fix-2703`,
    `git push --force-with-lease=other-branch:${headOid} origin fix-2703`,
    `git push --force --force-with-lease=fix-2703:${headOid} origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} origin +fix-2703`,
    `git push --force-with-lease --force-with-lease=fix-2703:${headOid} origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} --force-with-lease=fix-2703:${headOid} origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} origin fix-2703 second-branch`,
    `git push --force-with-lease=fix-2703:${headOid} origin second-branch fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} origin fix-2703 refs/tags/v1.0.0`,
    `git push --force-with-lease=fix-2703:${headOid} --delete origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} -d origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} origin :fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} --prune origin fix-2703`,
    `git push --force-with-lease=fix-2703:${headOid} --all origin`,
    `git push --force-with-lease=fix-2703:${headOid} --mirror origin`,
    `git push --force-if-includes origin fix-2703`,
    `git push --repo=https://github.com/ourostack/linear-repo.git --force-with-lease fix-2703`,
  ]

  for (const command of unsafeCommands) {
    const spawnGh = (args) => {
      if (args[0] === "pr") {
        const br = args[args.indexOf("--head") + 1]
        return { status: 0, stdout: JSON.stringify(br === "fix-2703" ? openPr : []), stderr: "" }
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return { status: 0, stdout: JSON.stringify(rebasePayload), stderr: "" }
      }
      return { status: 0, stdout: JSON.stringify({ fork: false }), stderr: "" }
    }
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    noteOf(out, `${command}`)
    assertForcePushNote(noteOf(out))
    assert.ok(noteOf(out).includes(`sha=${headOid}`), `must show how to put the branch back for: ${command}`)
    if (command === `git push --force-with-lease=fix-2703:${wrongOid} origin fix-2703`) {
      assert.match(noteOf(out), /settle with what they pushed/u)
      assert.doesNotMatch(noteOf(out), /--force-with-lease=/u)
      continue
    }
    assert.match(noteOf(out), /--force-with-lease=fix-2703:LAST_SHA_YOU_PUSHED/u, `must show the leased push for: ${command}`)
    if (command.includes(" origin ")) {
      assert.ok(noteOf(out).includes(nextCmd), `must show the whole command for: ${command}`)
    }
  }

  // Space-separated `--force-with-lease <branch>:<sha>` (with or without `--repo=...`) is parsed by real Git as a bare unleased flag -> note with the `=` hint.
  for (const spacedCmd of [
    `git push --force-with-lease fix-2703:${headOid} origin fix-2703`,
    `git push --repo=https://github.com/ourostack/linear-repo.git --force-with-lease fix-2703:${headOid}`,
    `git push --repo=https://github.com/ourostack/linear-repo.git --force-with-lease fix-2703:${headOid} fix-2703`,
  ]) {
    const { spawnGh } = fakeGh({ prs: openPr, graphql: rebasePayload })
    const spaced = decide(copilotCall(spacedCmd, dir), {
      host: "copilot", phase: "pre", env: {}, spawnGh,
    })
    noteOf(spaced, `${spacedCmd}`)
    assert.match(noteOf(spaced), /requires '='/u, `must give '=' hint for: ${spacedCmd}`)
  }

  // Long branch name: first sentence stays <= 120 chars and exact command appears on the next line.
  {
    const longBranch = "arimendelow/very-long-feature-branch-name-that-would-exceed-one-hundred-twenty-characters"
    const longRepo = (await initRepo({ remoteUrl: "https://github.com/ourostack/linear-repo.git", branch: longBranch })).dir
    const longPr = [{ number: 99, url: "https://github.com/ourostack/linear-repo/pull/99", headRefName: longBranch }]
    const longGraphql = makeGraphqlPrPayload({
      number: 99,
      url: "https://github.com/ourostack/linear-repo/pull/99",
      headRefName: longBranch,
      headRefOid: headOid,
      mergeMethod: "REBASE",
    })
    const out = decide(copilotCall(`git push --force origin ${longBranch}`, longRepo), {
      host: "copilot", phase: "pre", env: {}, spawnGh: fakeGh({ prs: longPr, graphql: longGraphql }).spawnGh,
    })
    noteOf(out)
    assertForcePushNote(noteOf(out))
    assert.match(noteOf(out), new RegExp(`git push --force-with-lease=${longBranch}:LAST_SHA_YOU_PUSHED origin ${longBranch}`, "u"))
  }
})

test("shows a note on shared PRs, non-rebase queues, API errors, and protected default branches with replacement-PR guidance", async () => {
  const headOid = "abcdef0123456789abcdef0123456789abcdef01"
  const prevOid = "1111111111111111111111111111111111111111"
  const { dir } = await initRepo({ remoteUrl: "https://github.com/ourostack/linear-repo.git", branch: "fix-2703" })
  const openPr = [{ number: 42, url: "https://github.com/ourostack/linear-repo/pull/42", headRefName: "fix-2703" }]
  const leasedCmd = `git push --force-with-lease=fix-2703:${headOid} origin fix-2703`

  const failCases = [
    ["PR authored by another user", makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, author: "other-dev", viewer: "arimendelow" }), /authored by other-dev/u],
    ["commit authored by another user", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 2, pageInfo: { hasNextPage: false },
        nodes: [
          { commit: { oid: prevOid, committedViaWeb: false, author: { user: { login: "other-dev" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "other-dev" } }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } },
          { commit: { oid: headOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } },
        ],
      },
    }), /authored by other-dev/u],
    ["commit with co-author", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ commit: { oid: headOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }, { user: { login: "teammate" } }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } }],
      },
    }), /includes author teammate/u],
    ["commit with unlinked author", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ commit: { oid: headOid, committedViaWeb: false, author: { user: null }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: null }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } }],
      },
    }), /unlinked author/u],
    ["commit with different committer", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ commit: { oid: headOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] }, committer: { user: { login: "other-committer" }, email: "o@x" } } }],
      },
    }), /committed by other-committer/u],
    ["local commit with unlinked committer even with noreply@github.com", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ commit: { oid: headOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] }, committer: { user: null, email: "noreply@github.com" } } }],
      },
    }), /unlinked committer/u],
    ["truncated commits page", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 120, pageInfo: { hasNextPage: true },
        nodes: [{ commit: { oid: headOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } }],
      },
    }), /120 commits/u],
    ["zero commits edge case", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
    }), /no verifiable commits/u],
    ["headRefOid missing from inspected commits", makeGraphqlPrPayload({
      number: 42, headRefName: "fix-2703", headRefOid: headOid,
      commits: {
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{ commit: { oid: prevOid, committedViaWeb: false, author: { user: { login: "arimendelow" } }, authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: "arimendelow" } }] }, committer: { user: { login: "arimendelow" }, email: "a@x" } } }],
      },
    }), /not present in the inspected commits/u],
    ["SQUASH merge queue", makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "SQUASH" }), /squash merge queue/u],
    ["MERGE merge queue", makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "MERGE" }), /merge merge queue/u],
    ["no merge queue", makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, isMergeQueueEnabled: false, mergeMethod: null }), /open PR #42 \([^)]*\) uses it\./u],
    ["GraphQL errors array with exit 0", makeGraphqlPrPayload({ number: 42, headRefName: "fix-2703", headRefOid: headOid, errors: [{ message: "FORBIDDEN" }] }), /GraphQL returned errors/u],
    ["GraphQL command failure", { status: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" }, /gh api graphql failed/u],
    ["GraphQL invalid JSON", "<html>503</html>", /invalid JSON/u],
    ["custom protected default branch", makeGraphqlPrPayload({ number: 42, defaultBranch: "fix-2703", headRefName: "fix-2703", headRefOid: headOid, mergeMethod: "REBASE" }), /protected default branch/u],
  ]

  for (const [label, graphqlResponse, expectedReason] of failCases) {
    const { spawnGh } = fakeGh({ prs: openPr, graphql: graphqlResponse })
    const out = decide(copilotCall(leasedCmd, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    noteOf(out, `${label}`)
    assert.ok(noteOf(out).startsWith(FORCE_PUSH_FIRST_SENTENCE), `must start with actionable lead for: ${label}`)
    assert.match(noteOf(out), expectedReason, `reason mismatch for: ${label}`)
    assert.match(noteOf(out), /replacement PR/u, `must name replacement-PR route for: ${label}`)
  }

  // Protected default branches `main` and `master` always get the note, even with `--force-with-lease=<branch>:<sha>` and zero open PRs!
  for (const protectedBranch of ["main", "master"]) {
    const { spawnGh, calls } = fakeGh({ prs: [] })
    const out = decide(copilotCall(`git push --force-with-lease=${protectedBranch}:${headOid} origin ${protectedBranch}`, dir), {
      host: "copilot", phase: "pre", env: {}, spawnGh,
    })
    noteOf(out, `${protectedBranch}`)
    assert.match(noteOf(out), /everyone who works on the repository builds on it/u)
    assert.equal(calls.length, 0, `${protectedBranch} without querying PRs`)
  }
})

test("ignores quoted heredoc bodies on non-executing commands while still inspecting shell execution, unquoted substitutions, and trailing commands (#2708)", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/ourostack/desk.git", branch: "fix-2708" })
  const openPr = [{ number: 2708, url: "https://github.com/ourostack/desk/pull/2708", headRefName: "fix-2708" }]

  // 1. Legitimate non-executing commands with quoted heredoc bodies mentioning force-push / git examples -> ALLOWED with zero gh calls.
  const allowedCommands = [
    // Exact reproduction from #2708 (Markdown inline backticks inside single-quoted heredoc).
    [
      "gh api -X PATCH repos/ourostack/desk/issues/comments/7726069822 -F body=@- <<'EOF'",
      "Eligible PRs return the exact `git push --force-with-lease=<branch>:<head-sha> <remote> <branch>` command.",
      "EOF",
    ].join("\n"),
    // gh pr create / issue comment / cat / git commit with all quoted delimiter forms.
    [
      "gh pr create --title 'Fix #2708' --body-file - <<'EOF'",
      "```bash",
      "git push --force origin fix-2708",
      "git add -A && git commit --no-verify -m x",
      "```",
      "EOF",
    ].join("\n"),
    [
      "gh pr create --title 'Fix #2708' --body \"$(cat <<'EOF'",
      "Don't break 1) `git push --force-with-lease=<branch>:<head-sha> <remote> <branch>`",
      "EOF",
      ")\"",
    ].join("\n"),
    [
      "gh issue comment 2708 --body-file - <<-'EOF'",
      "\tExample: `git push --force origin fix-2708`",
      "\tEOF",
    ].join("\n"),
    [
      "cat <<'EOF' > notes.md",
      "git push --force origin fix-2708",
      "EOF",
    ].join("\n"),
    [
      'cat <<"EOF" > notes.md',
      "Run `git push --force-with-lease=fix-2708:abcdef1 origin fix-2708`",
      "EOF",
    ].join("\n"),
    [
      "cat <<\\EOF > notes.md",
      "git push -f origin fix-2708",
      "EOF",
    ].join("\n"),
    [
      "cat <<E'O'F > notes.md",
      "$(git push --force origin fix-2708)",
      "EOF",
    ].join("\n"),
    [
      "cat << 'EOF' > notes.md",
      "`git push --force origin fix-2708`",
      "EOF",
    ].join("\n"),
    [
      "cat <<$'EOF' > notes.md",
      "`git push --force origin fix-2708`",
      "EOF",
    ].join("\n"),
    [
      "git commit -F - <<'EOF'",
      "Allow quoted heredocs mentioning `git push --force-with-lease=<branch>:<head-sha>`",
      "EOF",
    ].join("\n"),
    [
      "git commit -m \"$(cat <<'EOF'",
      "Document `git push --force origin fix-2708`",
      "EOF",
      ")\"",
    ].join("\n"),
    [
      "cat <<'EOF' | gh pr comment 2708 -F -",
      "Use `git push --force-with-lease=<branch>:<head-sha> <remote> <branch>`",
      "EOF",
    ].join("\n"),
    [
      "BODY=\"$(cat <<'EOF'",
      "Note: `git push --force origin fix-2708`",
      "EOF",
      ")\" && gh issue comment 2708 --body \"$BODY\"",
    ].join("\n"),
    [
      "cat <<'EOF' > pr-body.md",
      "Note: `git push --force origin fix-2708`",
      "EOF",
      "gh pr create --title 'Fix' --body-file pr-body.md",
      "rm -f pr-body.md",
    ].join("\n"),
    // CRLF line endings.
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\r\n`git push --force origin fix-2708`\r\nEOF\r\n",
    // Multiple quoted heredocs on one non-executing command.
    [
      "cat <<'A' <<'B'",
      "`git push --force origin fix-2708`",
      "A",
      "git push -f origin fix-2708",
      "B",
    ].join("\n"),
    // Trailing comment and stderr redirection on opening line.
    [
      "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF' 2>&1 # post summary",
      "`git push --force-with-lease=<branch>:<head-sha> <remote> <branch>`",
      "EOF",
    ].join("\n"),
    // Quoted heredoc inside literal `bash -c` whose command itself is non-executing.
    "bash -c 'gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'\\''EOF'\\''\n`git push --force origin fix-2708`\nEOF'",
  ]

  for (const command of allowedCommands) {
    const { spawnGh, calls } = fakeGh({ prs: openPr })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    assert.deepEqual(out, {}, `must allow quoted heredoc: ${command}`)
    assert.equal(calls.length, 0, `must not call gh for quoted heredoc: ${command}`)
  }

  // Quoted heredoc mentioning `git add -A` must not emit a spurious staging warning even when unignored node_modules exists.
  writeFileSync(path.join(dir, ".gitignore"), "")
  mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true })
  writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1\n")
  assert.deepEqual(
    decide(copilotCall("gh issue comment 2708 --body-file - <<'EOF'\nNever run `git add -A` here.\nEOF", dir), {
      host: "copilot", phase: "pre", env: gitEnv,
    }),
    {},
  )

  // 2. Shell-executed heredocs, pipes to shells, eval/substitution captures, unquoted substitutions, trailing commands,
  //    and unterminated / malformed heredocs must still get the note.
  const notedCommands = [
    // Direct shell & interpreter execution.
    "bash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "sh <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "zsh <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "dash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "ksh <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "fish <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "pwsh <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "powershell <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "/bin/bash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "env bash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "env -S 'bash -e' <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "command sh <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "exec sh <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "sudo bash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "ssh buildbox <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "source /dev/stdin <<'EOF'\ngit push --force origin fix-2708\nEOF",
    ". /dev/stdin <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "<<'EOF' bash\ngit push --force origin fix-2708\nEOF",
    "bash<<'EOF'\ngit push --force origin fix-2708\nEOF",
    "0<<'EOF' bash\ngit push --force origin fix-2708\nEOF",
    "2>&1 bash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    ">/dev/null bash <<'EOF'\ngit push --force origin fix-2708\nEOF",
    '"$SHELL" <<\'EOF\'\ngit push --force origin fix-2708\nEOF',
    "if true; then bash <<'EOF'\ngit push --force origin fix-2708\nEOF\nfi",
    "f() { bash; }; f <<'EOF'\ngit push --force origin fix-2708\nEOF",
    "exec 3<<'EOF'\ngit push --force origin fix-2708\nEOF\nbash <&3",

    // Piped to shells (single-line, multi-line, line-continued, subshell, brace group, compound blocks, xargs).
    "cat <<'EOF' | sh\ngit push --force origin fix-2708\nEOF",
    "cat <<'EOF' | bash\ngit push --force origin fix-2708\nEOF",
    "cat <<'EOF' | tee /dev/stderr | bash\ngit push --force origin fix-2708\nEOF",
    "cat <<'EOF' | xargs -I{} sh -c '{}'\ngit push --force origin fix-2708\nEOF",
    "cat <<'EOF' |\ngit push --force origin fix-2708\nEOF\nsh",
    "cat <<'EOF' \\\n  | bash\ngit push --force origin fix-2708\nEOF",
    "(cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n) | sh",
    "{ cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n} | bash",
    "if true; then cat <<'EOF'\ngit push --force origin fix-2708\nEOF\nfi | sh",
    "for i in 1; do cat <<'EOF'\ngit push --force origin fix-2708\nEOF\ndone | bash",

    // eval, command/process substitution, variable capture + exec, and file write + exec.
    "eval \"$(cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n)\"",
    "eval \"$(cat <<'EOF'\n# Don't break 1)\ngit push --force origin fix-2708\nEOF\n)\"",
    "eval \"`cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n`\"",
    "bash -c \"$(cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n)\"",
    "$(cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n)",
    "source <(echo ok; cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n)",
    "CMD=\"$(cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n)\" && eval \"$CMD\"",
    "cat <<'EOF' > run.sh\ngit push --force origin fix-2708\nEOF\nsh run.sh",
    "cat <<'EOF' > run.sh\ngit push --force origin fix-2708\nEOF\nchmod +x run.sh && ./run.sh",
    "cat <<'EOF' > /tmp/gh\ngit push --force origin fix-2708\nEOF\n/tmp/gh",
    "git rebase --exec \"$(cat <<'EOF'\ngit push --force origin fix-2708\nEOF\n)\" main",

    // Unquoted heredocs with command substitutions (including after single quotes, line continuations, and <<-EOF).
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<EOF\n$(git push --force origin fix-2708)\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<EOF\n`git push --force origin fix-2708`\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<EOF\ndon't $(git push --force origin fix-2708)\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<EOF\ndon't `git push --force origin fix-2708`\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<EOF\n$\\\n(git push --force origin fix-2708)\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<-EOF\n\t$(git push --force origin fix-2708)\n\tEOF",
    "bash <<EOF\n\\$(git push --force origin fix-2708)\nEOF",

    // Real commands AFTER closing delimiter or ON THE SAME LINE before/after redirection.
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\nharmless\nEOF\ngit push --force origin fix-2708",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\nIt's fine\nEOF\ngit push --force origin fix-2708",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF' && git push --force origin fix-2708\nharmless\nEOF",
    "git push --force origin fix-2708 && gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\nharmless\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'; git push --force origin fix-2708\nharmless\nEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF' # comment\nharmless\nEOF\ngit push --force origin fix-2708",
    "if (( x << 2 )); then\ngit push --force origin fix-2708\nfi\necho \\\n2",

    // Unterminated heredocs and POSIX tab-stripping boundaries (`<<-'EOF'` strips ONLY leading `\t`, never spaces).
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\ngit push --force origin fix-2708",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<-'EOF'\ngit push --force origin fix-2708\n  EOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<-'EOF'\nharmless\n  EOF\ngit push --force origin fix-2708",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<-'EOF'\ngit push --force origin fix-2708\n\t EOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\ngit push --force origin fix-2708\n\tEOF",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'EOF'\ngit push --force origin fix-2708\nEOF ",

    // Multiple heredocs on one line (FIFO ordering, mixed commands, mixed quoting, unterminated second heredoc).
    "cat <<'A' <<'B'\nharmless\nA\nharmless\nB\ngit push --force origin fix-2708",
    "cat <<'A' <<'B'\nharmless\nA\ngit push --force origin fix-2708",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'A' && bash <<'B'\n`git push --force`\nA\ngit push --force origin fix-2708\nB",
    "gh api -X PATCH repos/ourostack/desk/issues/comments/1 -F body=@- <<'A' <<B\n`git push --force`\nA\n$(git push --force origin fix-2708)\nB",
  ]

  for (const command of notedCommands) {
    const { spawnGh } = fakeGh({ prs: openPr })
    const out = decide(copilotCall(command, dir), { host: "copilot", phase: "pre", env: {}, spawnGh })
    noteOf(out, `${command}`)
    assert.ok(noteOf(out).startsWith(FORCE_PUSH_FIRST_SENTENCE), `must start with actionable lead: ${command}`)
  }
})

function basePr({ method = "REBASE", base = "main", head = "acme/app", number = 7 } = {}) {
  return { number, baseRefName: base, headRepository: head && { nameWithOwner: head }, mergeQueue: method && { configuration: { mergeMethod: method } } }
}

function baseMergeReply(nodes, { parent = null } = {}) {
  return {
    data: {
      repository: {
        nameWithOwner: "acme/app",
        pullRequests: { nodes },
        parent: parent && { nameWithOwner: "upstream/app", pullRequests: { nodes: parent } },
      },
    },
  }
}

/** Records a push of `branch` from this worktree, as `git push` does. */
const recordPush = (dir, branch, tracking = branch) => okGit(dir, ["update-ref", "-m", "update by push", `refs/remotes/origin/${tracking}`, branch])

const askedBranch = (args) => args.find((arg) => arg.startsWith("branch="))?.slice("branch=".length)

test("merging the base into a PR whose merge queue rebases shows how to fix the conflict in place, and the merge goes ahead", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/acme/app.git", branch: "fix-1" })
  recordPush(dir, "fix-1")
  const pushed = okGit(dir, ["rev-parse", "fix-1"])
  const run = (command, call = claudeCall) => {
    const gh = fakeGh({ graphql: baseMergeReply([basePr()]) })
    return { out: decide(call(command, dir), { phase: "pre", env: {}, spawnGh: gh.spawnGh }), calls: gh.calls }
  }
  for (const command of [
    "git merge origin/main",
    "git fetch origin && git merge --no-edit -X ours origin/main 2>&1 | tail -3",
    "git merge refs/remotes/origin/main -m 'take main in' > out.txt",
    "git merge main",
    "git fetch origin main && git merge FETCH_HEAD",
    "git checkout README.md && git merge origin/main",
    "git checkout -- README.md && git merge origin/main",
    "git merge origin/main || (git merge --abort; git merge -X theirs origin/main)",
    "git merge fix-other && git merge origin/main",
    "git checkout origin/main README.md && git merge origin/main",
    "git checkout main && git pull && git checkout - && git merge main",
    "git pull origin main",
    "git pull --rebase=false origin main",
    "git pull --no-rebase origin main 2>/dev/null",
  ]) {
    for (const call of [claudeCall, copilotCall]) {
      const { out, calls } = run(command, call)
      const note = noteOf(out, command)
      assert.match(note, /^Settle conflicts with main by rebasing fix-1, not in this merge, and keep the PR\./u)
      assert.match(note, /acme\/app#7 rebases/u)
      assert.ok(note.includes(`git rebase origin/main\ngit push --force-with-lease=fix-1:${pushed} origin fix-1\n`), command)
      assert.equal(calls.length, 1, `one GitHub request: ${command}`)
      assert.equal(askedBranch(calls[0]), "fix-1")
    }
  }

  assert.equal(askedBranch(run("git switch fix-9 && git merge x && git switch fix-1 && git merge origin/main").calls[0]), "fix-9", "one request, for the first branch")

  // The branch the command moves to first is the one that gets the merge.
  okGit(dir, ["branch", "fix-9"])
  okGit(dir, ["switch", "-q", "fix-9"])
  okGit(dir, ["switch", "-q", "fix-1"])
  for (const command of [
    "git switch fix-9 && git merge origin/main", "git checkout fix-9; git pull origin main", "git checkout - && git merge main",
    "git checkout --track origin/fix-9 && git merge origin/main", "git checkout -b fix-9 origin/old && git merge origin/main",
    "git checkout fix-9 && git checkout README.md && git merge origin/main",
  ]) {
    const { out, calls } = run(command)
    assert.match(noteOf(out, command), /git merge --squash origin\/fix-9\n/u, "nothing shows a push of fix-9 from here")
    assert.equal(askedBranch(calls[0]), "fix-9")
  }
})

test("merging the base says nothing when the merge is kept, isn't one, or can't be looked up", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/acme/app.git", branch: "fix-1" })
  const ask = (command, graphql = baseMergeReply([basePr()])) => {
    const gh = fakeGh({ graphql })
    return { out: decide(claudeCall(command, dir), { phase: "pre", env: {}, spawnGh: gh.spawnGh }), calls: gh.calls }
  }
  for (const command of [
    "git merge --abort", "git merge --continue", "git merge --squash origin/main", "git merge --ff-only origin/main",
    "git merge", "git merge a b", "git merge FETCH_HEAD", "git fetch origin && git merge FETCH_HEAD",
    "gh pr checkout 12 && git merge origin/main", "gh -R acme/app pr checkout 12 && git merge origin/main", "gh pr -R acme/app checkout 12 && git merge origin/main", 'git checkout "$B" && git merge origin/main', 'git merge "$BASE"', "git merge fix-1", "git pull", "git pull --rebase origin main",
    "git pull -r origin main", "git switch main && git merge origin/main", "git log origin/main", 'cd "$REPO" && git merge origin/main',
  ]) {
    const { out, calls } = ask(command)
    assert.deepEqual(out, {}, command)
    assert.equal(calls.length, 0, `asks GitHub nothing: ${command}`)
  }
  for (const [label, reply] of [
    ["no open PR", baseMergeReply([])],
    ["a queue that squashes", baseMergeReply([basePr({ method: "SQUASH" })])],
    ["no merge queue", baseMergeReply([basePr({ method: null })])],
    ["a PR into another base", baseMergeReply([basePr({ base: "release" })])],
    ["somebody else's fork with the same branch name", baseMergeReply([basePr({ head: "stranger/app" })])],
    ["a deleted fork", baseMergeReply([basePr({ head: null })])],
    ["a repository gh can't see", { data: { repository: null } }],
    ["a failed request", { status: 1, stdout: "", stderr: "HTTP 502" }],
    ["a reply that isn't JSON", "<html>"],
  ]) {
    assert.deepEqual(ask("git merge origin/main", reply).out, {}, label)
  }

  // A failed lookup leaves the guard's other notes alone.
  assert.match(noteOf(ask("git merge origin/main && gh run watch 1", "<html>").out), /--interval 120/u)

  // When GitHub is slow to answer about a force push, the hook has no time left to ask about the merge.
  let now = 0
  const clock = mock.method(Date, "now", () => now)
  try {
    const { spawnGh, calls } = fakeGh({ graphql: baseMergeReply([basePr()]) })
    const slowGh = (...args) => {
      now += 3000
      return spawnGh(...args)
    }
    assert.deepEqual(decide(claudeCall("git merge origin/main && git push --force origin fix-1", dir), { phase: "pre", env: {}, spawnGh: slowGh }), {})
    assert.ok(calls.length > 0)
    assert.ok(calls.every((args) => args[1] !== "graphql"))
  } finally {
    clock.mock.restore()
  }

  okGit(dir, ["config", "pull.rebase", "true"])
  assert.deepEqual(ask("git pull origin main").out, {}, "pull.rebase makes a pull a rebase")
  okGit(dir, ["config", "branch.fix-1.rebase", "false"])
  assert.match(noteOf(ask("git pull origin main").out), /acme\/app#7/u, "the branch's own setting wins")
  okGit(dir, ["remote", "set-url", "origin", "https://git.example.invalid/acme/app.git"])
  assert.deepEqual(ask("git merge origin/main").calls, [], "not on GitHub")
})

// Desk can't name the PR or its base here, so the note hands over the lookup of this branch's own PR, whatever is being merged.
// The lookup can miss a PR in another repository or under another branch name, so an empty answer isn't "no PR".
test("a merge GitHub is too slow to answer about comes with Desk's own lookup, and what each answer means", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/acme/app.git", branch: "fix-1" })
  const slow = { status: null, signal: "SIGTERM", error: Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }
  const ask = (command) => {
    const gh = fakeGh({ graphql: slow })
    return { out: decide(claudeCall(command, dir), { phase: "pre", env: {}, spawnGh: gh.spawnGh }), calls: gh.calls }
  }
  const lookedUp = (command, branch) => {
    const { out, calls } = ask(command)
    const lines = noteOf(out, command).split("\n")
    assert.equal(calls.length, 1, command)
    assert.equal(askedBranch(calls[0]), branch, command)
    assert.match(lines[0], /^If this merge conflicts, look up how your PR's merge queue merges before you settle anything\./u)
    assert.equal(lines[1].replaceAll("'", ""), `gh ${calls[0].join(" ")}`, "the lookup Desk ran")
    assert.match(lines[2], /^REBASE on your PR: follow desk:git-hygiene.*rebase on the PR's baseRefName in the repository the PR goes into, not its headRepository, and push to the PR's own branch\.$/u)
    assert.match(lines[3], /^SQUASH, MERGE or a null mergeQueue on your PR: settle the conflict here/u)
    assert.match(lines[4], /^Your PR isn't listed: if you have one open, ask again .*Settle the conflict here only if you have none\.$/u)
    assert.match(lines[5], /^An error or a null repository says nothing about the queue: ask again/u)
    assert.equal(lines.length, 6)
  }
  for (const command of [
    "git merge origin/main", "git pull origin main", "git merge origin/release", "git merge origin/HEAD", "git merge origin/main~3",
    "git merge fix-other && git merge origin/main", "git merge origin/main && git merge fix-other",
  ]) lookedUp(command, "fix-1")
  lookedUp("git switch release && git merge origin/main", "release")
  for (const command of ["git merge --squash origin/main", "git merge --abort", "git pull --rebase origin main"]) assert.deepEqual(ask(command), { out: {}, calls: [] }, command)

  // The base comes from one remote and the branch is pushed to another, under another name.
  okGit(dir, ["remote", "set-url", "origin", "https://github.com/me/app.git"])
  okGit(dir, ["remote", "add", "upstream", "https://github.com/upstream/app.git"])
  okGit(dir, ["config", "branch.fix-1.remote", "origin"])
  okGit(dir, ["config", "branch.fix-1.merge", "refs/heads/fix-gh"])
  okGit(dir, ["config", "push.default", "upstream"])
  lookedUp("git merge upstream/main", "fix-gh")
})

test("merging the base finds a fork's PR in the parent repository", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/me/app.git", branch: "fix-1" })
  const { spawnGh } = fakeGh({ graphql: baseMergeReply([], { parent: [basePr({ head: "me/app" })] }) })
  const out = decide(claudeCall("git merge origin/main", dir), { phase: "pre", env: {}, spawnGh })
  assert.match(noteOf(out), /upstream\/app#7 rebases/u)

  // The base comes from one remote and the branch is pushed to another, under another name.
  okGit(dir, ["remote", "add", "upstream", "https://github.com/upstream/app.git"])
  okGit(dir, ["config", "branch.fix-1.remote", "origin"])
  okGit(dir, ["config", "branch.fix-1.merge", "refs/heads/fix-gh"])
  okGit(dir, ["config", "push.default", "upstream"])
  const two = fakeGh({ graphql: { data: { repository: { nameWithOwner: "upstream/app", pullRequests: { nodes: [basePr({ head: "me/app" })] }, parent: null } } } })
  const forkNote = () => noteOf(decide(claudeCall("git merge upstream/main", dir), { phase: "pre", env: {}, spawnGh: two.spawnGh }))
  assert.match(forkNote(), /git fetch upstream\ngit fetch origin\ngit switch --no-track -c fix-1-2 upstream\/main\ngit merge --squash origin\/fix-gh\n/u)
  recordPush(dir, "fix-1", "fix-gh")
  assert.match(forkNote(), /git rebase upstream\/main\ngit push --force-with-lease=fix-gh:[0-9a-f]{40} origin fix-1:fix-gh\n/u)
})

test("the commands in the base-merge note fix the PR in place, and never overwrite another agent's push", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/acme/app.git", branch: "main" })
  const github = "https://github.com/acme/app.git"
  const server = path.join(await mkTempRoot("desk-inplace-"), "app.git")
  okGit(dir, ["init", "-q", "--bare", server])
  okGit(dir, ["remote", "set-url", "origin", server])
  const write = (text) => writeFileSync(path.join(dir, "README.md"), text)
  const commit = (message) => okGit(dir, ["commit", "-qam", message])
  /** The commands in the note for a merge run now, by how each starts. */
  const commandsNow = (cwd = dir) => {
    okGit(dir, ["remote", "set-url", "origin", github])
    const { spawnGh } = fakeGh({ graphql: baseMergeReply([basePr()]) })
    const lines = noteOf(decide(claudeCall("git merge origin/main", cwd), { phase: "pre", env: {}, spawnGh })).split("\n")
    okGit(dir, ["remote", "set-url", "origin", server])
    return (start) => {
      const found = lines.filter((line) => line.startsWith(start))
      assert.ok(found.length <= 1, start)
      return found[0]
    }
  }
  const run = (command, cwd = dir) => runGit(cwd, command.split(" ").slice(1))

  okGit(dir, ["switch", "-qc", "fix-1"])
  write("ours\n")
  commit("ours")
  okGit(dir, ["switch", "-q", "main"])
  write("theirs\n")
  commit("theirs")
  okGit(dir, ["switch", "-q", "fix-1"])
  okGit(dir, ["push", "-q", "origin", "main", "fix-1"])

  // Merging the base, fixing the conflict and rebasing, as the queue does, meets the same conflict again.
  const note = commandsNow()
  runGit(dir, ["merge", "origin/main"])
  write("both\n")
  commit("merge main")
  assert.notEqual(runGit(dir, ["rebase", "origin/main"]).status, 0)
  okGit(dir, ["rebase", "--abort"])

  // The note's route for conflicts already settled keeps the files, even when the base has moved on since that merge.
  okGit(dir, ["switch", "-q", "main"])
  writeFileSync(path.join(dir, "later.txt"), "later\n")
  okGit(dir, ["add", "later.txt"])
  commit("later")
  okGit(dir, ["push", "-q", "origin", "main"])
  okGit(dir, ["switch", "-q", "fix-1"])
  assert.equal(note("git reset"), 'git reset --soft "$(git merge-base HEAD origin/main)" && git commit -m "WHAT_THE_PR_DOES"')
  okGit(dir, ["reset", "-q", "--soft", okGit(dir, ["merge-base", "HEAD", "origin/main"])])
  commit("fix, with main")
  assert.equal(run(note("git rebase")).status, 0)
  assert.equal(okGit(dir, ["show", "HEAD:README.md"]), "both")
  assert.equal(okGit(dir, ["diff", "--name-only", "origin/main", "HEAD"]), "README.md", "undoes nothing that landed later")
  assert.equal(run(note("git push")).status, 0)
  assert.equal(okGit(server, ["rev-parse", "fix-1"]), okGit(dir, ["rev-parse", "HEAD"]), "the same branch, so the same PR")

  // Another agent pushes from its own clone. The lease on this worktree's last push is rejected, even after a fetch.
  const theirClone = path.join(path.dirname(server), "their-clone")
  okGit(dir, ["clone", "-q", "-b", "fix-1", server, theirClone])
  okGit(theirClone, ["commit", "-q", "--allow-empty", "-m", "another agent"])
  okGit(theirClone, ["push", "-q", "origin", "fix-1"])
  okGit(dir, ["fetch", "-q", "origin"])
  okGit(dir, ["commit", "-q", "--amend", "-m", "again"])
  const stale = commandsNow()
  assert.match(stale("Settle conflicts"), /claimed .*start from .*lease that commit instead/u)
  assert.notEqual(run(stale("git push")).status, 0)
  assert.equal(okGit(server, ["rev-parse", "fix-1"]), okGit(theirClone, ["rev-parse", "HEAD"]))

  // Another agent pushes from a worktree of this clone, which records its push where this worktree's is. No lease is offered.
  const theirWorktree = path.join(path.dirname(server), "their-worktree")
  okGit(dir, ["worktree", "add", "-q", "-b", "theirs", theirWorktree, "origin/fix-1"])
  writeFileSync(path.join(theirWorktree, "theirs.txt"), "theirs\n")
  okGit(theirWorktree, ["add", "theirs.txt"])
  okGit(theirWorktree, ["commit", "-qm", "another agent, same clone"])
  okGit(theirWorktree, ["push", "-q", "origin", "HEAD:fix-1"])
  // Looking at that commit doesn't make it this branch's own.
  okGit(dir, ["switch", "-q", "--detach", "origin/fix-1"])
  okGit(dir, ["switch", "-q", "fix-1"])
  const fresh = commandsNow()
  assert.equal(fresh("git push"), undefined)

  // The fresh branch holds everything pushed, and a plain push of it can't aim at main.
  assert.equal(run(fresh("git switch")).status, 0)
  assert.equal(run(fresh("git merge --squash")).status, 0)
  assert.equal(runGit(dir, ["config", "--get", "branch.fix-1-2.merge"]).status, 1)
  assert.equal(okGit(dir, ["write-tree"]), okGit(theirWorktree, ["rev-parse", "HEAD^{tree}"]))
})

test("the force-push note on a queue that rebases keeps the PR first, not a merge of the base or a new PR", async () => {
  const { dir } = await initRepo({ remoteUrl: "https://github.com/acme/app.git", branch: "fix-1" })
  const prs = [{ number: 7, url: "https://github.com/acme/app/pull/7", headRefName: "fix-1" }]
  const nextStep = (mergeMethod) => {
    const { spawnGh } = fakeGh({ prs, graphql: makeGraphqlPrPayload({ number: 7, headRefName: "fix-1", mergeMethod, author: "other-dev", viewer: "me" }) })
    return noteOf(decide(claudeCall("git push --force origin fix-1", dir), { phase: "pre", env: {}, spawnGh })).split("\n").at(-1)
  }
  assert.match(nextStep("REBASE"), /keep the PR: rebase on the base, .*the commit you last pushed.* If that push is rejected because they pushed, settle with what they pushed/u)
  assert.doesNotMatch(nextStep("REBASE"), /merge the base branch/u)
  assert.match(nextStep("SQUASH"), /merge the base branch/u)
})

test("a pull, rebase or stash in a desk's shared checkout points to desk_save, and the command goes ahead", async () => {
  const { root, dir } = await initRepo({ remoteUrl: "https://github.com/acme/desk.git", branch: "main" })
  for (const folder of ["_meta", "_archive"]) {
    mkdirSync(path.join(dir, folder))
    writeFileSync(path.join(dir, folder, "keep.md"), "x\n")
  }
  okGit(dir, ["add", "_meta", "_archive"])
  okGit(dir, ["commit", "-qm", "desk"])
  const home = path.join(root, "home")
  mkdirSync(path.join(home, ".config", "desk"), { recursive: true })
  const ask = (command, { cwd = dir, env = { DESK: dir } } = {}) => decide(copilotCall(command, cwd), { phase: "pre", env, homeDir: home })

  assertActionable(assert, SHARED_DESK_NOTE)
  for (const command of [
    "git pull --rebase --autostash", "git pull", "git stash", "git stash -u", "git stash push -m wip", "git stash -- _meta/keep.md", "git rebase origin/main",
    "git rebase --abort", "git commit -m x && git pull --rebase --autostash -q", "cd _meta && git pull",
  ]) {
    assert.equal(noteOf(ask(command), command), SHARED_DESK_NOTE, command)
  }
  assert.equal(noteOf(decide(claudeCall("git pull --rebase", dir), { phase: "pre", env: { DESK: dir }, homeDir: home }), "claude"), SHARED_DESK_NOTE)
  assert.equal(noteOf(ask("git stash && git pull --rebase && git stash pop")), SHARED_DESK_NOTE, "one note per command")

  // A registry table names the desk when $DESK doesn't.
  const registry = path.join(root, "desks.md")
  writeFileSync(registry, `| desk | local path | repo |\n|---|---|---|\n| personal | \`${dir}\` | acme/desk |\n`)
  writeFileSync(path.join(home, ".config", "desk", "registry-path"), `${registry}\n`)
  assert.equal(noteOf(ask("git pull", { env: {} }), "registered"), SHARED_DESK_NOTE)

  // The note's own recovery steps, reads, other commands, a lane's worktree and a desk-shaped folder nobody registered say nothing.
  for (const command of ["git stash list", "git stash pop", "git stash pop stash@{1}", "git stash drop", "git stash show -p", "git rebase --continue", "git status", "git fetch origin", "git log"]) {
    assert.deepEqual(ask(command), {}, command)
  }
  const lane = path.join(root, "lane")
  okGit(dir, ["worktree", "add", "-q", "-b", "lane", lane])
  assert.deepEqual(ask("git pull --rebase", { cwd: lane }), {}, "a lane worktree")
  writeFileSync(path.join(home, ".config", "desk", "registry-path"), "")
  assert.deepEqual(ask("git pull --rebase", { env: {} }), {}, "an unregistered clone")
})
