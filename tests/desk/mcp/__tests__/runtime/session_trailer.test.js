import { test } from "node:test"
import { strict as assert } from "node:assert"
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { installSessionTrailerHooks } from "../../../../../plugins/desk/mcp/src/runtime/session-trailer.js"

const baseEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }
delete baseEnv.COPILOT_AGENT_SESSION_ID
delete baseEnv.AGENCY_SESSION_ID

function git(cwd, args, env = {}, extra = {}) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...baseEnv, GIT_CONFIG_GLOBAL: path.join(cwd, "..", "no-global"), ...env }, ...extra })
  return result
}
const ok = (result) => {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function repo() {
  const root = await mkTempRoot("session-trailer-")
  const dir = path.join(root, "work")
  mkdirSync(dir)
  ok(git(dir, ["init", "-q", "-b", "main"]))
  const installed = installSessionTrailerHooks(dir)
  assert.equal(installed.state, "ok")
  return dir
}

const message = (dir, ref = "HEAD") => ok(git(dir, ["log", "-1", "--format=%B", ref]))

function commit(dir, subject, env = {}, extra = [], file = "f.txt") {
  writeFileSync(path.join(dir, file), `${Math.random()}\n`)
  ok(git(dir, ["add", "."]))
  return git(dir, ["commit", "-q", "-m", subject, ...extra], env)
}

test("a commit gets the session trailer from COPILOT_AGENT_SESSION_ID", async () => {
  const dir = await repo()
  ok(commit(dir, "first", { COPILOT_AGENT_SESSION_ID: "abc-123" }))
  assert.equal(message(dir), "first\n\nSession: abc-123")
})

test("AGENCY_SESSION_ID is the fallback, and the Copilot id wins when both are set", async () => {
  const dir = await repo()
  ok(commit(dir, "one", { AGENCY_SESSION_ID: "agency-1" }))
  assert.match(message(dir), /Session: agency-1$/u)
  ok(commit(dir, "two", { COPILOT_AGENT_SESSION_ID: "copilot-2", AGENCY_SESSION_ID: "agency-1" }))
  assert.match(message(dir), /Session: copilot-2$/u)
})

test("a human commit (no session id) is left alone", async () => {
  const dir = await repo()
  ok(commit(dir, "by hand"))
  assert.equal(message(dir), "by hand")
})

test("a message that already has a Session trailer is not given a second one, even on amend", async () => {
  const dir = await repo()
  ok(commit(dir, "first\n\nSession: other-9", { COPILOT_AGENT_SESSION_ID: "abc-123" }))
  assert.equal(message(dir), "first\n\nSession: other-9")
  ok(git(dir, ["commit", "-q", "--amend", "--no-edit"], { COPILOT_AGENT_SESSION_ID: "abc-123" }))
  assert.equal(message(dir), "first\n\nSession: other-9")
})

test("an existing trailer block keeps its trailers and gains the Session line", async () => {
  const dir = await repo()
  ok(commit(dir, "first\n\nReviewed-by: Someone <s@example.com>", { COPILOT_AGENT_SESSION_ID: "abc-123" }))
  assert.equal(message(dir), "first\n\nReviewed-by: Someone <s@example.com>\nSession: abc-123")
})

test("a merge commit, a fixup commit and a squash message get no trailer", async () => {
  const dir = await repo()
  const env = { COPILOT_AGENT_SESSION_ID: "abc-123" }
  ok(commit(dir, "base"))
  ok(git(dir, ["checkout", "-q", "-b", "side"]))
  ok(commit(dir, "side work", {}, [], "side.txt"))
  ok(git(dir, ["checkout", "-q", "main"]))
  ok(commit(dir, "main work"))
  ok(git(dir, ["merge", "--no-ff", "-q", "side", "-m", "merge side"], env))
  assert.equal(message(dir), "merge side")
  ok(commit(dir, "more"))
  ok(commit(dir, "fixup! more", env))
  assert.equal(message(dir), "fixup! more")
  ok(git(dir, ["merge", "--squash", "-q", "side"], env))
})

test("a commit made in a linked worktree gets the trailer through the shared hooks", async () => {
  const dir = await repo()
  ok(commit(dir, "base"))
  const linked = path.join(dir, "..", "linked")
  ok(git(dir, ["worktree", "add", "-q", "-b", "lane", linked]))
  ok(commit(linked, "lane work", { COPILOT_AGENT_SESSION_ID: "lane-7" }))
  assert.match(message(linked), /Session: lane-7$/u)
})

test("installing again changes nothing, an older Desk hook is rewritten, and a foreign hook is chained and still runs", async () => {
  const dir = await repo()
  const hooks = path.join(dir, ".git", "hooks")
  assert.deepEqual(installSessionTrailerHooks(dir).hooks.map((hook) => hook.state), ["current", "current", "current"])
  const file = path.join(hooks, "prepare-commit-msg")
  writeFileSync(file, readFileSync(file, "utf8").replace(/ v\d+\n/u, " v0\n"))
  assert.equal(installSessionTrailerHooks(dir).hooks[0].state, "updated")

  const other = path.join(path.dirname(dir), "foreign")
  mkdirSync(other)
  ok(git(other, ["init", "-q", "-b", "main"]))
  const foreign = path.join(other, ".git", "hooks", "prepare-commit-msg")
  writeFileSync(foreign, '#!/bin/sh\necho "foreign ran" >> "$(dirname "$0")/ran.log"\n')
  chmodSync(foreign, 0o755)
  assert.equal(installSessionTrailerHooks(other).hooks[0].chained, true)
  ok(commit(other, "x", { COPILOT_AGENT_SESSION_ID: "abc-123" }))
  assert.match(message(other), /Session: abc-123$/u)
  assert.match(readFileSync(path.join(other, ".git", "hooks", "ran.log"), "utf8"), /foreign ran/u)
})

test("a foreign hook that replaces Desk's later is chained and the stale chained hook is kept as a backup", async () => {
  const dir = await repo()
  const hook = path.join(dir, ".git", "hooks", "prepare-commit-msg")
  for (const body of ["first", "second"]) {
    writeFileSync(hook, `#!/bin/sh\n# ${body}\n`)
    assert.equal(installSessionTrailerHooks(dir).hooks[0].chained, true)
  }
  assert.match(readFileSync(`${hook}.desk-chained`, "utf8"), /second/u)
  assert.equal(readdirSync(path.dirname(hook)).filter((name) => name.startsWith("prepare-commit-msg.desk-chained.bak-")).length, 1)
})

test("a tracked core.hooksPath is left alone and outside a repository nothing happens", async () => {
  const dir = await repo()
  mkdirSync(path.join(dir, ".githooks"))
  writeFileSync(path.join(dir, ".githooks", "pre-commit"), "#!/bin/sh\n")
  ok(git(dir, ["add", ".githooks"]))
  ok(git(dir, ["config", "core.hooksPath", ".githooks"]))
  assert.equal(installSessionTrailerHooks(dir).state, "tracked")
  assert.equal(installSessionTrailerHooks(path.dirname(dir)).state, "skipped")
})

test("a git that cannot run is reported as failed, never thrown", () => {
  const result = installSessionTrailerHooks(".", { spawnGit: () => { throw new Error("no git") } })
  assert.deepEqual(result, { state: "failed", reason: "no git" })
})

for (const [label, failure] of [
  ["times out", { status: null, signal: "SIGTERM", stdout: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }],
  ["fails with partial output", { status: 128, stdout: ".githooks/pre-push\n", stderr: "index unavailable" }],
  ["reports a spawn error", { status: 0, stdout: "", error: new Error("cannot start git") }],
]) {
  test(`session trailer leaves all hooks untouched when ls-files ${label}`, async () => {
    const dir = await repo()
    const hooks = path.join(dir, ".githooks")
    mkdirSync(hooks)
    for (const name of ["prepare-commit-msg", "commit-msg", "pre-push"]) writeFileSync(path.join(hooks, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    ok(git(dir, ["config", "core.hooksPath", ".githooks"]))
    ok(git(dir, ["add", ".githooks"]))
    const snapshot = (folder) => readdirSync(folder).sort().map((name) => {
      const file = path.join(folder, name)
      const stat = statSync(file)
      return [name, readFileSync(file, "utf8"), stat.mode, stat.mtimeMs]
    })
    const before = snapshot(hooks)
    const commonBefore = snapshot(path.join(dir, ".git", "hooks"))
    const config = readFileSync(path.join(dir, ".git", "config"), "utf8")
    const spawnGit = (cmd, args, opts) => args.includes("ls-files") ? failure : spawnSync(cmd, args, opts)
    const result = installSessionTrailerHooks(dir, { spawnGit })
    assert.equal(result.state, "failed")
    assert.match(result.reason, /git ls-files.*Desk left it alone.*Run git ls-files/u)
    assert.ok(result.reason.includes(failure.error?.message || failure.stderr))
    assert.deepEqual(snapshot(hooks), before)
    assert.deepEqual(snapshot(path.join(dir, ".git", "hooks")), commonBefore)
    assert.equal(readFileSync(path.join(dir, ".git", "config"), "utf8"), config)
  })
}

async function pushFixture() {
  const dir = await repo()
  const remote = path.join(path.dirname(dir), "remote.git")
  ok(spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote], { encoding: "utf8", env: baseEnv }))
  ok(git(dir, ["remote", "add", "origin", remote]))
  return dir
}

test("pushing to a feature branch whose tip carries another session's trailer warns, naming it, and still pushes", async () => {
  const dir = await pushFixture()
  ok(git(dir, ["checkout", "-q", "-b", "feature"]))
  ok(commit(dir, "theirs", { COPILOT_AGENT_SESSION_ID: "other-session" }))
  ok(git(dir, ["push", "-q", "origin", "feature"]))
  ok(commit(dir, "mine", { COPILOT_AGENT_SESSION_ID: "my-session" }))
  const push = git(dir, ["push", "origin", "feature"], { COPILOT_AGENT_SESSION_ID: "my-session" })
  assert.equal(push.status, 0, push.stderr)
  assert.equal(push.stderr.match(/Warning: the latest commit on refs\/heads\/feature was made by session other-session/gu)?.length, 1)
  assert.match(push.stderr, /this is session my-session/u)
})

test("pushing to the default branch (main) with another session's trailer prints no warning", async () => {
  const dir = await pushFixture()
  ok(commit(dir, "theirs", { COPILOT_AGENT_SESSION_ID: "other-session" }))
  ok(git(dir, ["push", "-q", "origin", "main"]))
  ok(commit(dir, "mine", { COPILOT_AGENT_SESSION_ID: "my-session" }))
  const push = git(dir, ["push", "origin", "main"], { COPILOT_AGENT_SESSION_ID: "my-session" })
  assert.equal(push.status, 0, push.stderr)
  assert.doesNotMatch(push.stderr, /Warning/u)
})

test("pushing to a feature branch with another session's trailer warns, but main does not", async () => {
  const dir = await pushFixture()
  ok(commit(dir, "base", { COPILOT_AGENT_SESSION_ID: "session-a" }))
  ok(git(dir, ["push", "-q", "origin", "main"]))
  ok(git(dir, ["checkout", "-q", "-b", "feature"]))
  ok(commit(dir, "feature work", { COPILOT_AGENT_SESSION_ID: "session-b" }))
  ok(git(dir, ["push", "-q", "origin", "feature"]))
  ok(commit(dir, "another", { COPILOT_AGENT_SESSION_ID: "session-b" }))
  const pushFeature = git(dir, ["push", "origin", "feature"], { COPILOT_AGENT_SESSION_ID: "session-c" })
  assert.equal(pushFeature.status, 0, pushFeature.stderr)
  assert.match(pushFeature.stderr, /Warning/u)
  ok(git(dir, ["checkout", "-q", "main"]))
  ok(commit(dir, "another main", { COPILOT_AGENT_SESSION_ID: "session-c" }))
  const pushMain = git(dir, ["push", "origin", "main"], { COPILOT_AGENT_SESSION_ID: "session-c" })
  assert.equal(pushMain.status, 0, pushMain.stderr)
  assert.doesNotMatch(pushMain.stderr, /Warning/u)
})

test("pushing onto your own session's tip, a new branch, or without a session id prints no warning", async () => {
  const dir = await pushFixture()
  ok(commit(dir, "theirs", { COPILOT_AGENT_SESSION_ID: "other-session" }))
  const first = git(dir, ["push", "origin", "main"], { COPILOT_AGENT_SESSION_ID: "other-session" })
  assert.doesNotMatch(first.stderr, /Warning/u)
  ok(commit(dir, "again", { COPILOT_AGENT_SESSION_ID: "other-session" }))
  assert.doesNotMatch(git(dir, ["push", "origin", "main"], { COPILOT_AGENT_SESSION_ID: "other-session" }).stderr, /Warning/u)
  ok(commit(dir, "by hand"))
  assert.doesNotMatch(git(dir, ["push", "origin", "main"]).stderr, /Warning/u)
  ok(git(dir, ["checkout", "-q", "-b", "fresh"]))
  assert.doesNotMatch(git(dir, ["push", "origin", "fresh"], { COPILOT_AGENT_SESSION_ID: "my-session" }).stderr, /Warning/u)
})

test("a Session trailer matches none of the attribution checks", async () => {
  const trailer = "Session: 4deb13bb-8332-4832-8448-03b62431711b"
  // ourostack/.github tools/no-ai-trailer/check.sh AI_CREDIT, and the org `no-ai-credit-trailer` ruleset, and Desk's git-hygiene scan.
  const aiCredit = /^[ \t]*[A-Za-z-]+-by[ \t]*:.*(\[bot\]|(^|[^A-Za-z0-9])(copilot|claude|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|devin|aider)([^A-Za-z]|$))/imu
  const ruleset = /co-authored-by:[^\n]*(\[bot\]|copilot)/iu
  const deskScan = /Co-Authored-By:|Co-authored with|Generated (with|by) |Built (by|with) |AI-assisted/iu
  for (const check of [aiCredit, ruleset, deskScan]) assert.doesNotMatch(`subject\n\n${trailer}\n`, check)
})

const CHECKER = `export const findings = (text) => text.split(/\\r?\\n/).flatMap((line, i) => (/^co-authored-by:.*(copilot|claude\\s+(code\\b|3)|gpt)/i.test(line) ? [{ line: i + 1, reason: "Co-authored-by trailer naming an agent" }] : []))\n`

function withChecker(dir, source = CHECKER) {
  mkdirSync(path.join(dir, ".github", "scripts"), { recursive: true })
  writeFileSync(path.join(dir, ".github", "scripts", "attribution.mjs"), source)
}

test("where a repository's attribution checker exists, a commit loses the lines it rejects and keeps a person's", async () => {
  const dir = await repo()
  const body = ["Subject", "", "Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>", "Co-authored-by: Claude 3 Sonnet <noreply@anthropic.com>", "Co-authored-by: Claude Codey <claude@example.org>", "Co-authored-by: Dana Lee <dana@example.com>"].join("\n")
  ok(commit(dir, body))
  assert.match(message(dir), /Copilot App/u)
  withChecker(dir)
  ok(commit(dir, body, {}, [], "g.txt"))
  assert.equal(message(dir), "Subject\n\nCo-authored-by: Claude Codey <claude@example.org>\nCo-authored-by: Dana Lee <dana@example.com>")
})

test("a commit goes ahead, with a note, when the checker cannot run", async () => {
  const dir = await repo()
  withChecker(dir, "throw new Error('broken')\n")
  const result = commit(dir, "Subject")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /could not check this commit message/u)
})

test("a chained commit-msg hook runs first, keeps its failure, and its additions are checked too", async () => {
  const dir = await repo()
  withChecker(dir)
  const hooks = path.join(dir, ".git", "hooks")
  writeFileSync(path.join(hooks, "commit-msg.desk-chained"), "#!/bin/sh\nprintf 'Co-authored-by: GPT Bot <b@example.com>\\n' >> \"$1\"\n")
  chmodSync(path.join(hooks, "commit-msg.desk-chained"), 0o755)
  ok(commit(dir, "Subject"))
  assert.equal(message(dir), "Subject")
  writeFileSync(path.join(hooks, "commit-msg.desk-chained"), "#!/bin/sh\necho nope >&2\nexit 3\n")
  const refused = commit(dir, "Again", {}, [], "h.txt")
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /nope/u)
})

test("a commit goes ahead, with a note, when the chained hook cannot be read", async () => {
  const dir = await repo()
  const chained = path.join(dir, ".git", "hooks", "commit-msg.desk-chained")
  mkdirSync(chained)
  const besideFolder = commit(dir, "Subject")
  assert.equal(besideFolder.status, 0, besideFolder.stderr)
  assert.match(besideFolder.stderr, /could not read .*did not run on this commit/u)
  if (process.platform !== "win32") {
    const modeDir = await repo()
    const unreadable = path.join(modeDir, ".git", "hooks", "commit-msg.desk-chained")
    writeFileSync(unreadable, "#!/bin/sh\nexit 0\n")
    chmodSync(unreadable, 0o111)
    try {
      const besideUnreadable = commit(modeDir, "Again")
      assert.equal(besideUnreadable.status, 0, besideUnreadable.stderr)
      assert.match(besideUnreadable.stderr, /could not read .*did not run on this commit/u)
    } finally {
      chmodSync(unreadable, 0o755)
    }
  }
})

test("the commit-msg hook skips a chained Desk hook and runs a foreign hook without calling grep", async () => {
  const dir = await repo()
  withChecker(dir)
  const hooks = path.join(dir, ".git", "hooks")
  const chained = path.join(hooks, "commit-msg.desk-chained")
  const bin = path.join(dir, "fakebin")
  mkdirSync(bin)
  writeFileSync(path.join(bin, "grep"), "#!/bin/sh\necho fake-grep-ran >&2\nexit 2\n")
  chmodSync(path.join(bin, "grep"), 0o755)
  const pathKey = Object.keys(baseEnv).find((key) => key.toLowerCase() === "path") ?? "PATH"
  const env = { [pathKey]: `${bin}${path.delimiter}${baseEnv[pathKey] ?? ""}` }

  writeFileSync(chained, "#!/bin/sh\r\n# desk-session-trailer commit-msg v1\r\necho desk-chained-ran >&2\r\nexit 9\r\n")
  chmodSync(chained, 0o755)
  const deskSkipped = commit(dir, "First\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>", env)
  assert.equal(deskSkipped.status, 0, deskSkipped.stderr)
  assert.equal(message(dir), "First")
  assert.doesNotMatch(deskSkipped.stderr, /desk-chained-ran|fake-grep-ran/u)

  writeFileSync(chained, "#!/bin/sh\nprintf 'Co-authored-by: GPT Bot <b@example.com>\\n' >> \"$1\"\n")
  chmodSync(chained, 0o755)
  const foreignRan = commit(dir, "Second", env, [], "g.txt")
  assert.equal(foreignRan.status, 0, foreignRan.stderr)
  assert.equal(message(dir), "Second")
  assert.doesNotMatch(foreignRan.stderr, /fake-grep-ran/u)
})

test("a pre-push hook chained back to its own Desk copy by another tool ends instead of recursing", async () => {
  const dir = await repo()
  const hooks = path.join(dir, ".git", "hooks")
  const desk = readFileSync(path.join(hooks, "pre-push"), "utf8")
  writeFileSync(path.join(hooks, "pre-push.before-cit"), desk)
  writeFileSync(path.join(hooks, "pre-push.desk-chained"), `#!/bin/sh\nexec "\${0%/*}/pre-push.before-cit" "$@"\n`)
  chmodSync(path.join(hooks, "pre-push.before-cit"), 0o755)
  chmodSync(path.join(hooks, "pre-push.desk-chained"), 0o755)
  const result = spawnSync("sh", [path.join(hooks, "pre-push"), "origin", "url"], { input: "", encoding: "utf8", env: baseEnv, timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
})

function makeFakeGh(binDir, { exitCode = 0, stdout = "[]", stderr = "", apiStdout = '{"fork":false}', apiExitCode = 0, pullsStdout = "[]", pullsExitCode = 0, pullsStderr = "", graphqlStdout = "", graphqlExitCode = 0, graphqlStderr = "", checkScript = "" }) {
  mkdirSync(binDir, { recursive: true })
  const esc = (s) => s.replace(/'/gu, "'\\''")
  const defaultGraphql = '{"data":{"viewer":{"login":"arimendelow"},"repository":{"defaultBranchRef":{"name":"main"},"pullRequest":{"number":5810,"state":"OPEN","baseRefName":"main","headRefName":"feature","headRefOid":"0000000000000000000000000000000000000000","isMergeQueueEnabled":false,"mergeQueue":null,"author":{"login":"arimendelow"},"commits":{"totalCount":0,"pageInfo":{"hasNextPage":false},"nodes":[]}}}}}'
  const gqlOut = graphqlStdout || (graphqlExitCode === 0 ? defaultGraphql : "")
  const script = [
    "#!/bin/sh",
    checkScript,
    'if [ "$1" = "api" ]; then',
    '  if [ "$2" = "graphql" ]; then',
    `    ${gqlOut ? `printf '%s\\n' '${esc(gqlOut)}'; ` : ""}${graphqlStderr ? `printf '%s\\n' '${esc(graphqlStderr)}' >&2; ` : ""}exit ${graphqlExitCode}`,
    "  fi",
    '  case "$*" in',
    `    */pulls\\?*) ${pullsStdout ? `printf '%s\\n' '${esc(pullsStdout)}'; ` : ""}${pullsStderr ? `printf '%s\\n' '${esc(pullsStderr)}' >&2; ` : ""}exit ${pullsExitCode} ;;`,
    `    *) ${apiStdout ? `printf '%s\\n' '${esc(apiStdout)}'; ` : ""}exit ${apiExitCode} ;;`,
    "  esac",
    "fi",
    stdout ? `printf '%s\\n' '${esc(stdout)}'` : "",
    stderr ? `printf '%s\\n' '${esc(stderr)}' >&2` : "",
    `exit ${exitCode}`,
  ].filter(Boolean).join("\n") + "\n"
  writeFileSync(path.join(binDir, "gh"), script)
  chmodSync(path.join(binDir, "gh"), 0o755)
}

function envWithPathPrefix(dir, extra = {}) {
  const pathKey = Object.keys(baseEnv).find((key) => key.toLowerCase() === "path") ?? "PATH"
  return { [pathKey]: `${dir}${path.delimiter}${baseEnv[pathKey] ?? ""}`, ...extra }
}

async function nonFastForwardFixture() {
  const dir = await pushFixture()
  ok(git(dir, ["checkout", "-q", "-b", "feature"]))
  ok(commit(dir, "first", {}, [], "a.txt"))
  const firstSha = ok(git(dir, ["rev-parse", "HEAD"]))
  ok(commit(dir, "second", {}, [], "b.txt"))
  const secondSha = ok(git(dir, ["rev-parse", "HEAD"]))
  ok(git(dir, ["push", "-q", "origin", "feature"]))
  ok(git(dir, ["reset", "-q", "--hard", firstSha]))
  return { dir, firstSha, secondSha }
}

/** The push goes ahead, and the note opens with what to check. */
function noted(result) {
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /^Make sure this force push dropped nobody's commits\./u)
}

function quiet(result) {
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /force push/u)
}

test("pre-push shows a note for non-fast-forward agent force pushes on open PRs and unknown PR status, and stays quiet for confirmed no-PR, exact allowance, and human pushes", async () => {
  const { dir, firstSha, secondSha } = await nonFastForwardFixture()
  const prePush = path.join(dir, ".git", "hooks", "pre-push")
  const stdinLine = `refs/heads/feature ${firstSha} refs/heads/feature ${secondSha}\n`
  const runHook = (remoteUrl, env) => spawnSync("sh", [prePush, "origin", remoteUrl], {
    cwd: dir, input: stdinLine, encoding: "utf8", env: { ...baseEnv, ...env }, timeout: 60000,
  })

  // Open PR -> note with git rm --cached guidance.
  const openBin = path.join(dir, "..", "gh-open")
  makeFakeGh(openBin, { stdout: JSON.stringify([{ number: 5810, url: "https://github.com/ourostack/ouro-ui/pull/5810", headRefName: "feature" }]) })
  const openRes = runHook("https://github.com/ourostack/ouro-ui.git", envWithPathPrefix(openBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  noted(openRes)
  assert.match(openRes.stderr, /git rm --cached/u)
  assert.match(openRes.stderr, /#5810/u)
  assert.match(openRes.stderr, new RegExp(`gh api --method PATCH 'repos/ourostack/ouro-ui/git/refs/heads/feature' -f sha=${secondSha} -F force=true`, "u"), "how to put the branch back")

  // Unavailable gh lookup -> unknown -> note.
  const failBin = path.join(dir, "..", "gh-fail")
  makeFakeGh(failBin, { exitCode: 1, stdout: "", stderr: "auth required" })
  const failRes = runHook("https://github.com/ourostack/ouro-ui.git", envWithPathPrefix(failBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  noted(failRes)
  assert.match(failRes.stderr, /couldn't tell whether an open PR uses it/u)
  assert.match(failRes.stderr, /git rm --cached/u)

  // Unresolvable / non-GitHub remote -> unknown -> note for agent.
  const localRes = runHook(path.join(path.dirname(dir), "remote.git"), { COPILOT_AGENT_SESSION_ID: "agent-1" })
  noted(localRes)
  assert.match(localRes.stderr, /couldn't tell which repository it goes to/u)

  // Confirmed no open PR -> allowed.
  const noneBin = path.join(dir, "..", "gh-none")
  makeFakeGh(noneBin, { stdout: "[]" })
  const noneRes = runHook("https://github.com/ourostack/ouro-ui.git", envWithPathPrefix(noneBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  quiet(noneRes)

  // Exact operator-scoped allowance -> allowed; wrong branch or wildcard -> still noted.
  const exactRes = runHook("https://github.com/ourostack/ouro-ui.git", envWithPathPrefix(openBin, {
    COPILOT_AGENT_SESSION_ID: "agent-1",
    DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:feature",
  }))
  quiet(exactRes)

  const prExactRes = runHook("https://github.com/ourostack/ouro-ui.git", envWithPathPrefix(openBin, {
    COPILOT_AGENT_SESSION_ID: "agent-1",
    DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:feature#5810",
  }))
  quiet(prExactRes)

  const wildcardRes = runHook("https://github.com/ourostack/ouro-ui.git", envWithPathPrefix(openBin, {
    COPILOT_AGENT_SESSION_ID: "agent-1",
    DESK_ALLOW_OPEN_PR_FORCE_PUSH: "ourostack/ouro-ui:*",
  }))
  noted(wildcardRes)

  // Human push (no session ID) -> untouched by pre-push guard.
  const humanPush = git(dir, ["push", "--force", "origin", "feature"])
  assert.equal(humanPush.status, 0, humanPush.stderr)
})

test("pre-push routes microsoft.ghe.com auth via COPILOT_GH_ACCOUNT_* and ~/.local/bin/gh and catches upstream fork open PRs", async () => {
  const { dir, firstSha, secondSha } = await nonFastForwardFixture()
  ok(git(dir, ["remote", "set-url", "origin", "https://microsoft.ghe.com/bic/lobster.git"]))
  ok(git(dir, ["remote", "add", "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"]))
  const prePush = path.join(dir, ".git", "hooks", "pre-push")
  const stdinLine = `refs/heads/feature ${firstSha} refs/heads/feature ${secondSha}\n`

  const fakeHome = path.join(dir, "..", "ghe-home")
  const localBin = path.join(fakeHome, ".local", "bin")
  const bundledBin = path.join(dir, "..", "bundled-gh")
  makeFakeGh(bundledBin, { exitCode: 1, stdout: "", stderr: "HTTP 401: Bad credentials (https://api.microsoft.ghe.com/graphql)" })

  const authCheck = [
    '[ "$GH_HOST" = "microsoft.ghe.com" ] || { echo "bad GH_HOST=$GH_HOST" >&2; exit 1; }',
    '[ "$GH_TOKEN" = "ghu_prepush_ghe_secret" ] || { echo "bad GH_TOKEN" >&2; exit 1; }',
    '[ "$GH_ENTERPRISE_TOKEN" = "ghu_prepush_ghe_secret" ] || { echo "bad GH_ENTERPRISE_TOKEN" >&2; exit 1; }',
    '[ -z "${GITHUB_TOKEN:-}" ] || { echo "GITHUB_TOKEN still set" >&2; exit 1; }',
  ].join("\n")
  const upstreamPrJson = JSON.stringify([{
    number: 35309,
    html_url: "https://microsoft.ghe.com/bic/lobster/pull/35309",
    head: { ref: "feature", user: { login: "arimendelow" }, repo: { full_name: "arimendelow/lobster" } },
  }])
  makeFakeGh(localBin, {
    stdout: "[]",
    apiStdout: '{"fork":true,"parent":{"full_name":"bic/lobster"}}',
    pullsStdout: upstreamPrJson,
    checkScript: authCheck,
  })

  const userProfileKey = Object.keys(baseEnv).find((key) => key.toLowerCase() === "userprofile") ?? "USERPROFILE"
  const gheEnv = envWithPathPrefix(bundledBin, {
    HOME: fakeHome,
    [userProfileKey]: fakeHome,
    COPILOT_AGENT_SESSION_ID: "agent-ghe",
    GH_HOST: "github.com",
    GH_TOKEN: "gho_wrong_github_com",
    GITHUB_TOKEN: "ghp_wrong_github_com",
    COPILOT_GH_ACCOUNT_microsoft_2E_ghe_2E_com_arimendelow: "ghu_prepush_ghe_secret",
  })

  // Upstream PR found via ~/.local/bin/gh (even though bundledBin precedes it on PATH) -> note naming upstream PR URL, zero token leak!
  const upDeny = spawnSync("sh", [prePush, "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"], {
    cwd: dir, input: stdinLine, encoding: "utf8", env: { ...baseEnv, ...gheEnv }, timeout: 60000,
  })
  noted(upDeny)
  assert.match(upDeny.stderr, /microsoft\.ghe\.com\/bic\/lobster#35309/u)
  assert.match(upDeny.stderr, /https:\/\/microsoft\.ghe\.com\/bic\/lobster\/pull\/35309/u)
  assert.ok(!upDeny.stderr.includes("ghu_prepush_ghe_secret"), "must never leak token")

  // Neither fork nor upstream has an open PR -> ALLOWED!
  makeFakeGh(localBin, {
    stdout: "[]",
    apiStdout: '{"fork":true,"parent":{"full_name":"bic/lobster"}}',
    pullsStdout: "[]",
    checkScript: authCheck,
  })
  const upAllow = spawnSync("sh", [prePush, "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"], {
    cwd: dir, input: stdinLine, encoding: "utf8", env: { ...baseEnv, ...gheEnv }, timeout: 60000,
  })
  quiet(upAllow)

  // Upstream probe error fails closed without leaking tokens.
  makeFakeGh(localBin, {
    stdout: "[]",
    pullsStdout: "",
    pullsStderr: "HTTP 502 Bad Gateway",
    pullsExitCode: 1,
    checkScript: authCheck,
  })
  const upFail = spawnSync("sh", [prePush, "fork", "https://microsoft.ghe.com/arimendelow/lobster.git"], {
    cwd: dir, input: stdinLine, encoding: "utf8", env: { ...baseEnv, ...gheEnv }, timeout: 60000,
  })
  noted(upFail)
  assert.match(upFail.stderr, /couldn't tell whether an open PR uses it.*bic\/lobster/u)
  assert.ok(!upFail.stderr.includes("ghu_prepush_ghe_secret"), "must never leak token")
})

test("pre-push stays quiet for single-writer open PRs on REBASE merge queues when remote HEAD matches, and shows a note for shared, non-rebase, mismatched, protected, or errored pushes", async () => {
  const { dir, firstSha, secondSha } = await nonFastForwardFixture()
  const prePush = path.join(dir, ".git", "hooks", "pre-push")
  const stdinLine = `refs/heads/feature ${firstSha} refs/heads/feature ${secondSha}\n`
  const runHook = (remoteUrl, env, input = stdinLine) => spawnSync("sh", [prePush, "origin", remoteUrl], {
    cwd: dir, input, encoding: "utf8", env: { ...baseEnv, ...env }, timeout: 60000,
  })
  const openPrList = JSON.stringify([{ number: 42, url: "https://github.com/ourostack/linear-repo/pull/42", headRefName: "feature" }])
  const makeGql = ({ mergeMethod = "REBASE", isMergeQueueEnabled = true, headRefOid = secondSha, author = "arimendelow", commitAuthor = "arimendelow", committer = { user: { login: "arimendelow" }, email: "a@x" }, committedViaWeb = false, totalCount = 1, hasNextPage = false } = {}) => JSON.stringify({
    data: {
      viewer: { login: "arimendelow" },
      repository: {
        defaultBranchRef: { name: "main" },
        pullRequest: {
          number: 42,
          state: "OPEN",
          url: "https://github.com/ourostack/linear-repo/pull/42",
          baseRefName: "main",
          headRefName: "feature",
          headRefOid,
          isMergeQueueEnabled,
          mergeQueue: mergeMethod ? { configuration: { mergeMethod } } : null,
          author: { login: author },
          commits: {
            totalCount,
            pageInfo: { hasNextPage },
            nodes: [{
              commit: {
                oid: headRefOid,
                committedViaWeb,
                author: { user: { login: commitAuthor } },
                authors: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ user: { login: commitAuthor } }] },
                committer,
              },
            }],
          },
        },
      },
    },
  })

  // 1. Rebase merge queue + single-writer + matching remote_sha -> ALLOWED!
  const allowBin = path.join(dir, "..", "gh-rebase-allow")
  makeFakeGh(allowBin, { stdout: openPrList, graphqlStdout: makeGql() })
  const allowRes = runHook("https://github.com/ourostack/linear-repo.git", envWithPathPrefix(allowBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  quiet(allowRes)

  // 2. Rebase merge queue + single-writer with GitHub web-flow merge commit -> ALLOWED!
  const webFlowBin = path.join(dir, "..", "gh-rebase-webflow")
  makeFakeGh(webFlowBin, { stdout: openPrList, graphqlStdout: makeGql({ committedViaWeb: true, committer: { user: null, email: "noreply@github.com" } }) })
  const webFlowRes = runHook("https://github.com/ourostack/linear-repo.git", envWithPathPrefix(webFlowBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  quiet(webFlowRes)

  // 3. Non-rebase SQUASH queue -> note with replacement-PR route!
  const squashBin = path.join(dir, "..", "gh-rebase-squash")
  makeFakeGh(squashBin, { stdout: openPrList, graphqlStdout: makeGql({ mergeMethod: "SQUASH" }) })
  const squashRes = runHook("https://github.com/ourostack/linear-repo.git", envWithPathPrefix(squashBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  noted(squashRes)
  assert.match(squashRes.stderr, /squash merge queue/u)
  assert.match(squashRes.stderr, /replacement PR/u)

  // 4. Shared PR (another contributor's commit) -> note!
  const sharedBin = path.join(dir, "..", "gh-rebase-shared")
  makeFakeGh(sharedBin, { stdout: openPrList, graphqlStdout: makeGql({ commitAuthor: "other-dev" }) })
  const sharedRes = runHook("https://github.com/ourostack/linear-repo.git", envWithPathPrefix(sharedBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  noted(sharedRes)
  assert.match(sharedRes.stderr, /not authored by arimendelow/u)

  // 5. Remote SHA mismatch (PR moved on server) -> note!
  const mismatchBin = path.join(dir, "..", "gh-rebase-mismatch")
  makeFakeGh(mismatchBin, { stdout: openPrList, graphqlStdout: makeGql({ headRefOid: "9".repeat(40) }) })
  const mismatchRes = runHook("https://github.com/ourostack/linear-repo.git", envWithPathPrefix(mismatchBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  noted(mismatchRes)
  assert.match(mismatchRes.stderr, /does not match PR #42 head/u)

  // 6. GraphQL error -> note!
  const errBin = path.join(dir, "..", "gh-rebase-err")
  makeFakeGh(errBin, { stdout: openPrList, graphqlExitCode: 1, graphqlStderr: "HTTP 502" })
  const errRes = runHook("https://github.com/ourostack/linear-repo.git", envWithPathPrefix(errBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }))
  noted(errRes)
  assert.match(errRes.stderr, /rebase-merge-queue check failed/u)

  // 7. Protected default branch (`main`) -> note immediately!
  const mainRes = runHook(
    "https://github.com/ourostack/linear-repo.git",
    envWithPathPrefix(allowBin, { COPILOT_AGENT_SESSION_ID: "agent-1" }),
    `refs/heads/main ${firstSha} refs/heads/main ${secondSha}\n`,
  )
  noted(mainRes)
  assert.match(mainRes.stderr, /everyone who works on the repository builds on it/u)
})

test("installSessionTrailerHooks updates its chained hook in place when another hook sits in front of it", async () => {
  const dir = await repo()
  const hooks = path.join(dir, ".git", "hooks")
  const prePush = path.join(hooks, "pre-push")
  const chained = path.join(hooks, "pre-push.desk-chained")
  const original = readFileSync(prePush, "utf8")
  writeFileSync(chained, original, { mode: 0o755 })
  writeFileSync(prePush, "#!/bin/sh\n# desk-card-commit-guard pre-push v9\nexit 0\n", { mode: 0o755 })
  assert.equal(installSessionTrailerHooks(dir).hooks[2].state, "current")
  writeFileSync(chained, original.replace(/ v\d+\n/u, " v0\n"), { mode: 0o755 })
  assert.equal(installSessionTrailerHooks(dir).hooks[2].state, "updated")
  assert.equal(readFileSync(chained, "utf8"), original)
})
