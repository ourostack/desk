// Desk syncs a desk with the GitHub account that owns its remote, even when the Copilot app's command-line Git config
// resets the credential helpers to the session's own account. A session signed in as one account used to get
// "Repository not found" from a desk whose remote another account owns, and the push stayed local.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { credentialHelperFor, ghEnvFor, hasCredentialOverride, parseHttpsRemote, remoteIdentityEnv, resetIdentityCache, runGhFor } from "../../../../../plugins/desk/mcp/src/runtime/remote-identity.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"

const APP_OVERRIDE = { GIT_CONFIG_PARAMETERS: "'credential.https://github.com.helper=' 'credential.https://github.com.helper=copilot'", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.interactive", GIT_CONFIG_VALUE_0: "never" }
const REMOTE = "https://arimendelow_microsoft@github.com/arimendelow_microsoft/desk.git"
const ORG_REMOTE = "https://github.com/ourostack/desk.git"
const OTHER_ORG_REMOTE = "https://github.com/example-org/example-app.git"

function git(root, args, env) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: env ?? process.env })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

// Answers `git config` reads from `config`, and `gh` for the accounts in `logins`: `gh auth status` lists them, a token
// is held for each of `tokens`, and `gh api repos/...` reports the `access` permissions of each login (missing: 404).
// Records every call.
function fakeSpawn({ config = {}, logins = [], tokens = logins, access = {}, ghMissing = false } = {}) {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push([command, ...args])
    if (command === "gh") {
      if (ghMissing) return { status: null, stdout: null, stderr: null, error: Object.assign(new Error("spawnSync gh ENOENT"), { code: "ENOENT" }) }
      if (args[1] === "status") return { status: 0, stdout: logins.map((login) => `  ✓ Logged in to github.com account ${login} (keyring)\n`).join(""), stderr: "" }
      if (args[1] === "token") {
        const login = args[args.indexOf("--user") + 1]
        return tokens.includes(login) ? { status: 0, stdout: `secret-${login}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" }
      }
      const login = options.env.GH_TOKEN.replace(/^secret-/u, "")
      if (!(login in access)) return { status: 1, stdout: "", stderr: "HTTP 404" }
      const field = args[args.indexOf("--jq") + 1].split(".").pop()
      return { status: 0, stdout: `${access[login][field] === true}\n`, stderr: "" }
    }
    const key = args[args.indexOf("config") + 2]
    if (args.includes("config") && key in config) return { status: 0, stdout: `${config[key]}\n` }
    return { status: 1, stdout: "" }
  }
  return { spawn, calls }
}

test("an HTTPS repository names its login by user, else by owner; anything else names none", () => {
  assert.deepEqual(parseHttpsRemote(REMOTE), { origin: "https://github.com", host: "github.com", user: "arimendelow_microsoft", owner: "arimendelow_microsoft", repo: "desk" })
  assert.deepEqual(parseHttpsRemote(ORG_REMOTE), { origin: "https://github.com", host: "github.com", user: null, owner: "ourostack", repo: "desk" })
  assert.deepEqual(parseHttpsRemote("https://github.com/ourostack/desk"), { origin: "https://github.com", host: "github.com", user: null, owner: "ourostack", repo: "desk" })
  for (const url of ["git@github.com:o/r.git", "/tmp/origin.git", "https://u:secret@github.com/o/r.git", "https://github.com:8443/o/r.git", "https://github.com/", "https://github.com/o", "https://github.com/o/r%20x", ""]) assert.equal(parseHttpsRemote(url), null, url)
})

test("only the Copilot app's credential override counts as an override", () => {
  assert.equal(hasCredentialOverride(APP_OVERRIDE), true)
  assert.equal(hasCredentialOverride({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.https://github.com.helper", GIT_CONFIG_VALUE_0: "copilot" }), true)
  assert.equal(hasCredentialOverride({ GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.interactive", GIT_CONFIG_VALUE_0: "never" }), false)
  assert.equal(hasCredentialOverride({ GIT_CONFIG_COUNT: "x" }), false)
  assert.equal(hasCredentialOverride({}), false)
  assert.equal(hasCredentialOverride({ GIT_CONFIG_COUNT: "1" }), false)
})

test("a session whose helper is overridden pushes as the account its remote names, appended after the override", async () => {
  const root = await mkTempRoot("desk-identity-")
  git(root, ["init", "-q"])
  const { spawn, calls } = fakeSpawn({ config: { "remote.origin.url": REMOTE }, logins: ["arimendelow_microsoft"], access: { arimendelow_microsoft: { pull: true, push: true } } })
  const env = remoteIdentityEnv({ root, args: ["push", "--quiet", "origin", "abc:refs/heads/main"], env: APP_OVERRIDE, spawn, cache: new Map() })

  assert.ok(env.GIT_CONFIG_PARAMETERS.startsWith(APP_OVERRIDE.GIT_CONFIG_PARAMETERS + " "), "the app's own entries stay first")
  assert.equal(env.GIT_CONFIG_COUNT, APP_OVERRIDE.GIT_CONFIG_COUNT)
  assert.match(env.GIT_CONFIG_PARAMETERS, /--user arimendelow_microsoft /u)
  assert.doesNotMatch(JSON.stringify(env), /secret-/u, "no secret is written into config")
  assert.ok(calls.some((call) => call[0] === "gh" && call.includes("repos/arimendelow_microsoft/desk")), "gh checks the account can push to the repository")
  // Git reads the app's override first and ours last, so ours is the helper it uses for the remote.
  assert.equal(git(root, ["config", "--get-urlmatch", "credential.helper", REMOTE], { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: "1" }), credentialHelperFor({ host: "github.com", login: "arimendelow_microsoft" }))
  const named = remoteIdentityEnv({ root, args: ["fetch", REMOTE], env: APP_OVERRIDE, spawn, cache: new Map() })
  assert.match(named.GIT_CONFIG_PARAMETERS, /--user arimendelow_microsoft /u, "a URL given in place of a remote is read as the remote")
})

// Case: a desk in an organization that the personal account owns. The owner is not a login, so Desk asks gh instead.
test("an organization's desk fetches and pushes as the signed-in account that can reach it: the personal one for ourostack/desk", async () => {
  const root = await mkTempRoot("desk-identity-org-")
  const { spawn, calls } = fakeSpawn({ config: { "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow_microsoft", "arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  const env = remoteIdentityEnv({ root, args: ["push", "origin", "HEAD:refs/heads/main"], env: APP_OVERRIDE, spawn, cache: new Map() })

  assert.match(env.GIT_CONFIG_PARAMETERS, /--user arimendelow /u)
  assert.doesNotMatch(env.GIT_CONFIG_PARAMETERS, /arimendelow_microsoft/u, "the account that cannot reach the repository is not used")
  assert.ok(calls.some((call) => call[0] === "gh" && call.includes("repos/ourostack/desk")), "gh is asked whether each account can reach it")
})

// Case: a push to an organization's repository must go as the account that holds push rights, not the one that can only read it.
test("a push to an organization's desk goes as the account with push rights, while a fetch takes the first that can read it", async () => {
  const root = await mkTempRoot("desk-identity-other-org-")
  const { spawn } = fakeSpawn({ config: { "remote.origin.url": OTHER_ORG_REMOTE }, logins: ["arimendelow", "arimendelow_microsoft"], access: { arimendelow: { pull: true, push: false }, arimendelow_microsoft: { pull: true, push: true } } })
  const pushed = remoteIdentityEnv({ root, args: ["push", "origin", "HEAD:refs/heads/main"], env: APP_OVERRIDE, spawn, cache: new Map() })
  assert.match(pushed.GIT_CONFIG_PARAMETERS, /--user arimendelow_microsoft /u)
  const fetched = remoteIdentityEnv({ root, args: ["fetch", "origin"], env: APP_OVERRIDE, spawn, cache: new Map() })
  assert.match(fetched.GIT_CONFIG_PARAMETERS, /--user arimendelow /u)
})

test("what gh says about an account is remembered for five minutes", async () => {
  const root = await mkTempRoot("desk-identity-cache-")
  const { spawn, calls } = fakeSpawn({ config: { "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  const cache = new Map()
  let clock = 0
  const fetch = () => remoteIdentityEnv({ root, args: ["fetch", "origin"], env: APP_OVERRIDE, spawn, cache, now: () => clock })
  const ghCalls = () => calls.filter((call) => call[0] === "gh").length

  fetch()
  const asked = ghCalls()
  fetch()
  assert.equal(ghCalls(), asked, "a second command asks gh nothing")
  clock = 6 * 60_000
  fetch()
  assert.ok(ghCalls() > asked, "after five minutes gh is asked again")
})

test("an environment, command or remote Desk cannot place with confidence is left exactly as it was", async () => {
  const root = await mkTempRoot("desk-identity-none-")
  const unreachable = fakeSpawn({ config: { "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow_microsoft"], access: {} })
  assert.equal(remoteIdentityEnv({ root, args: ["fetch", "origin"], env: APP_OVERRIDE, spawn: unreachable.spawn, cache: new Map() }), APP_OVERRIDE, "no signed-in account can reach the repository")
  assert.ok(unreachable.calls.some((call) => call[0] === "gh"))

  const tokenless = fakeSpawn({ config: { "remote.origin.url": REMOTE }, logins: ["arimendelow_microsoft"], tokens: [], access: { arimendelow_microsoft: { pull: true, push: true } } })
  assert.equal(remoteIdentityEnv({ root, args: ["fetch", "origin"], env: APP_OVERRIDE, spawn: tokenless.spawn, cache: new Map() }), APP_OVERRIDE, "gh holds no token for the account")

  const plain = fakeSpawn({ config: { "remote.origin.url": REMOTE }, logins: ["arimendelow_microsoft"], access: { arimendelow_microsoft: { pull: true, push: true } } })
  const noOverride = { GIT_CONFIG_COUNT: "0" }
  assert.equal(remoteIdentityEnv({ root, args: ["push", "origin"], env: noOverride, spawn: plain.spawn, cache: new Map() }), noOverride)
  assert.equal(remoteIdentityEnv({ root, args: ["status"], env: APP_OVERRIDE, spawn: plain.spawn, cache: new Map() }), APP_OVERRIDE)
  assert.deepEqual(plain.calls, [], "nothing is asked when no override is in play or the command is local")

  const unnamed = fakeSpawn({ config: {}, logins: ["arimendelow_microsoft"], access: { arimendelow_microsoft: { pull: true, push: true } } })
  assert.equal(remoteIdentityEnv({ root, args: ["fetch", "nowhere"], env: APP_OVERRIDE, spawn: unnamed.spawn, cache: new Map() }), APP_OVERRIDE, "a remote with no configured URL")

  const ssh = fakeSpawn({ config: { "remote.origin.url": "git@github.com:o/r.git" }, logins: ["o"], access: { o: { pull: true, push: true } } })
  assert.equal(remoteIdentityEnv({ root, args: ["pull"], env: APP_OVERRIDE, spawn: ssh.spawn, cache: new Map() }), APP_OVERRIDE)

  const noGh = fakeSpawn({ config: { "remote.origin.url": REMOTE }, ghMissing: true })
  assert.equal(remoteIdentityEnv({ root, args: ["fetch", "origin"], env: APP_OVERRIDE, spawn: noGh.spawn, cache: new Map() }), APP_OVERRIDE, "gh is not installed")

  const badLogin = fakeSpawn({ config: { "remote.origin.url": "https://bad.user@github.com/ourostack/desk.git" }, logins: [], access: {} })
  assert.equal(remoteIdentityEnv({ root, args: ["fetch", "origin"], env: APP_OVERRIDE, spawn: badLogin.spawn, cache: new Map() }), APP_OVERRIDE, "a user name that is not a login is not asked about")
})

test("an override that arrives only as numbered config entries gets the helper too", async () => {
  const root = await mkTempRoot("desk-identity-count-")
  const countOnly = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.https://github.com.helper", GIT_CONFIG_VALUE_0: "copilot" }
  const { spawn } = fakeSpawn({ config: { "remote.origin.url": REMOTE }, logins: ["arimendelow_microsoft"], access: { arimendelow_microsoft: { pull: true, push: true } } })
  const env = remoteIdentityEnv({ root, args: ["fetch", "origin"], env: countOnly, spawn, cache: new Map() })
  assert.equal(env.GIT_CONFIG_COUNT, "1")
  assert.match(env.GIT_CONFIG_PARAMETERS, /^'credential\.https:\/\/github\.com\.helper=' 'credential\.https:\/\/github\.com\.helper=!f\(\)/u)
})

test("a pull with no remote named uses the current branch's upstream remote, and a push uses its push URL", async () => {
  const root = await mkTempRoot("desk-identity-upstream-")
  const config = { "remote.fork.url": "https://github.com/someone/desk.git", "remote.fork.pushurl": REMOTE, "branch.main.remote": "fork" }
  const { spawn } = fakeSpawn({ config, logins: ["arimendelow_microsoft", "someone"], access: { someone: { pull: true, push: false }, arimendelow_microsoft: { pull: true, push: true } } })
  const onMain = (command, args, options) => (args.includes("symbolic-ref") ? { status: 0, stdout: "main\n" } : spawn(command, args, options))
  const loginFor = (args) => remoteIdentityEnv({ root, args, env: APP_OVERRIDE, spawn: onMain, cache: new Map() }).GIT_CONFIG_PARAMETERS.match(/--user (\S+)/u)[1]
  assert.equal(loginFor(["pull", "--rebase"]), "someone")
  assert.equal(loginFor(["push", "fork", "x:y"]), "arimendelow_microsoft")
})

test("delivery fetches and pushes with the remote's account, and local commands with the plain environment", async () => {
  const origin = await mkTempRoot("desk-identity-origin-")
  spawnSync("git", ["init", "-q", "--bare", "--initial-branch=main", origin])
  const root = await mkTempRoot("desk-identity-desk-")
  git(root, ["init", "-q", "--initial-branch=main"])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "T"])
  git(root, ["commit", "-q", "--allow-empty", "-m", "seed"])
  // The remote reads as HTTPS to Desk and resolves to the local bare repository for Git itself.
  git(root, ["config", `url.${origin}.insteadOf`, REMOTE])
  git(root, ["remote", "add", "origin", REMOTE])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["commit", "-q", "--allow-empty", "-m", "stranded"])

  const seen = []
  const spawnGit = (command, args, options) => {
    if (command === "gh") return args[0] === "api" ? { status: 0, stdout: "true\n", stderr: "" } : args[1] === "status" ? { status: 0, stdout: "  ✓ Logged in to github.com account arimendelow_microsoft (keyring)\n", stderr: "" } : { status: 0, stdout: "token\n", stderr: "" }
    if (["fetch", "push"].includes(args[2])) seen.push({ command: args[2], key: options.env.GIT_CONFIG_PARAMETERS })
    if (args[2] === "diff" || args[2] === "log") seen.push({ command: args[2], key: options.env.GIT_CONFIG_PARAMETERS })
    return spawnSync(command, args, options)
  }
  const ambient = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
  const saved = Object.fromEntries([...Object.keys(APP_OVERRIDE), ...ambient].map((key) => [key, process.env[key]]))
  for (const name of ambient) delete process.env[name]
  Object.assign(process.env, APP_OVERRIDE)
  try {
    const result = deliver({ root, spawnGit })
    assert.equal(result.state, "delivered", JSON.stringify(result))
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value)
  }
  const network = seen.filter((call) => call.command === "fetch" || call.command === "push")
  assert.ok(network.length >= 2 && network.every((call) => /--user arimendelow_microsoft /u.test(call.key)), JSON.stringify(seen))
  assert.ok(seen.filter((call) => call.command === "log").every((call) => !/--user /u.test(call.key ?? "")))
  assert.equal(spawnSync("git", [`--git-dir=${origin}`, "log", "--format=%s", "-1", "main"], { encoding: "utf8" }).stdout.trim(), "stranded")
})

test("a refused pull tells the agent the probable cause, how to look further, how to file it and what to run, in one AX line", async () => {
  const origin = await mkTempRoot("desk-identity-tell-origin-")
  spawnSync("git", ["init", "-q", "--bare", "--initial-branch=main", origin])
  const root = await mkTempRoot("desk-identity-tell-")
  git(root, ["init", "-q", "--initial-branch=main"])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "T"])
  git(root, ["commit", "-q", "--allow-empty", "-m", "seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-url", "origin", REMOTE])
  const refused = (command, args, options) => (args.includes("fetch") ? { status: 128, stdout: "", stderr: "remote: Repository not found.\nfatal: Authentication failed for 'https://github.com/arimendelow_microsoft/desk.git/'\n" } : spawnSync(command, args, options))
  const result = await syncWorkspace({ root, env: process.env, spawnGit: refused, spawnPull: refused, scheduleDelivery: () => {}, fileProblem: () => {} })

  assert.equal(result.cause, "auth_failed")
  const tell = result.diagnostic
  assert.match(tell, /^desk: sync: the remote refused this host's credentials, probably because no GitHub account signed in to gh can reach https:\/\/github\.com\/arimendelow_microsoft\/desk\.git \(/u)
  assert.match(tell, /local work continues and Desk retries with every write/u)
  assert.match(tell, /run `git -C \S+ ls-remote origin`/u)
  assert.match(tell, /to file a bug with its evidence, call friction_add with \{"error_code":"session_sync_unresolved"\}/u)
  assert.match(tell, / Fix: gh auth login --hostname github\.com\.$/u)
})

test("a refused pull on a branch that tracks a remote other than origin still names the remote it could not reach", async () => {
  const fork = await mkTempRoot("desk-identity-tell-fork-")
  spawnSync("git", ["init", "-q", "--bare", "--initial-branch=main", fork])
  const root = await mkTempRoot("desk-identity-tell-none-")
  git(root, ["init", "-q", "--initial-branch=main"])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "T"])
  git(root, ["commit", "-q", "--allow-empty", "-m", "seed"])
  git(root, ["remote", "add", "fork", fork])
  git(root, ["push", "-q", "-u", "fork", "main"])
  const refused = (command, args, options) => (args.includes("fetch") ? { status: 128, stdout: "", stderr: "fatal: Authentication failed for 'https://github.com/o/r.git/'\n" } : spawnSync(command, args, options))
  const result = await syncWorkspace({ root, env: process.env, spawnGit: refused, spawnPull: refused, scheduleDelivery: () => {}, fileProblem: () => {} })

  assert.equal(result.cause, "auth_failed")
  assert.match(result.diagnostic, /can reach the desk's remote \(/u)
})

test("gh about a work repository runs with the token of the account that can push to it, not the active account", () => {
  const repo = { host: "github.com", owner: "gim-home", repo: "CIT" }
  const { spawn } = fakeSpawn({ logins: ["arimendelow", "arimendelow_microsoft"], access: { arimendelow_microsoft: { pull: true, push: true } } })
  const env = ghEnvFor({ ...repo, env: { PATH: "/usr/bin" }, spawn, cache: new Map() })
  assert.equal(env.GH_TOKEN, "secret-arimendelow_microsoft")
  const set = { GH_TOKEN: "chosen" }
  assert.equal(ghEnvFor({ ...repo, env: set, spawn, cache: new Map() }), set, "a token the caller set is kept")
  const none = { PATH: "/usr/bin" }
  assert.equal(ghEnvFor({ ...repo, env: none, spawn: fakeSpawn({ logins: ["arimendelow"] }).spawn, cache: new Map() }), none, "no account can reach it: gh runs as before")
})

test("gh's environment skips bad names, uses an enterprise host's own token variables and falls back to read access", () => {
  const base = { host: "github.com", owner: "gim-home", repo: "CIT", env: { PATH: "/usr/bin" }, cache: new Map() }
  const { spawn } = fakeSpawn({ logins: ["a"], access: { a: { pull: true, push: false } } })
  assert.equal(ghEnvFor({ ...base, owner: "bad owner", spawn }), base.env)
  assert.equal(ghEnvFor({ ...base, spawn }).GH_TOKEN, "secret-a", "read access is enough when nobody can push")
  const ghe = ghEnvFor({ ...base, host: "example.ghe.com", spawn: fakeSpawn({ logins: ["a"], access: { a: { pull: true, push: true } } }).spawn })
  assert.deepEqual([ghe.GH_ENTERPRISE_TOKEN, ghe.GH_HOST], ["secret-a", "example.ghe.com"])
  assert.equal(ghEnvFor({ ...base, spawn: fakeSpawn({ logins: ["a"], tokens: [], access: { a: { pull: true, push: true } } }).spawn }), base.env, "an account with no token is skipped")
})

test("a gh command runs as the repository's owner without asking GitHub, and as another account only once GitHub says the owner can't push", () => {
  const repo = { host: "github.com", owner: "sam", repo: "desk", env: { PATH: "/usr/bin" } }
  const may = { pull: true, push: true }
  // `works` names the accounts the command succeeds for. Each call has a memory of its own, as each process does.
  const go = (world, works, { cache = new Map(), at = 0, answer, ...more } = {}) => {
    const fake = fakeSpawn(world)
    const spawn = (command, args, options) => (answer !== undefined && args[0] === "api" ? answer : fake.spawn(command, args, options))
    const ran = []
    const asked = []
    const result = runGhFor({
      ...repo, ...more, cache, now: () => at,
      spawn: (command, args, options) => { if (args[0] === "api" || args[1] === "status") asked.push(args[0]); return spawn(command, args, options) },
      run: (env) => { const who = env.GH_TOKEN ?? "nobody"; ran.push(who); return works[who] === undefined ? { status: 1, stderr: `no, ${who}` } : works[who] },
    })
    return { ran, asked: asked.length, result }
  }
  const done = { status: 0, stdout: "ok" }
  const both = { logins: ["sam", "kim"], access: { sam: may, kim: may } }
  assert.deepEqual(go(both, { "secret-sam": done }), { ran: ["secret-sam"], asked: 0, result: done })

  const failed = go(both, {})
  assert.deepEqual([failed.ran, failed.result.stderr], [["secret-sam"], "no, secret-sam"], "a failure that isn't about access is reported as it is, once")

  // The repository moved, or the account lost it: GitHub says so, and the account that can push takes over.
  for (const access of [{ kim: may }, { sam: { pull: true, push: false }, kim: may }]) {
    const cache = new Map()
    const moved = { logins: ["sam", "kim"], access }
    assert.deepEqual(go(moved, { "secret-kim": done }, { cache }).ran, ["secret-sam", "secret-kim"])
    assert.deepEqual(go(moved, { "secret-kim": done }, { cache, at: 1000 }).ran, ["secret-kim"], "the same process doesn't try the owner again")
    assert.deepEqual(go(moved, { "secret-kim": done }, { cache, at: 3_600_000 }).ran, ["secret-sam", "secret-kim"], "until the answer is old")
  }
  assert.equal(go({ logins: ["sam"], access: {} }, {}).result.stderr, "no, secret-sam", "with nobody else, the refusal is what the caller hears")

  // Nothing runs twice when it may have worked: it was cut off, or GitHub can't say.
  const cut = { status: null, stderr: "" }
  assert.deepEqual(go({ logins: ["sam", "kim"], access: { kim: may } }, { "secret-sam": cut }), { ran: ["secret-sam"], asked: 0, result: cut })
  for (const answer of [{ status: null, stdout: null, stderr: null }, { status: 1, stdout: "", stderr: "HTTP 502" }, { status: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)" }]) assert.deepEqual(go(both, { "secret-kim": done }, { answer }).ran, ["secret-sam"])

  // The owner's token is gone by the time Desk asks, so an answer would be about gh's active account.
  let tokens = 0
  const fading = fakeSpawn({ logins: ["sam", "kim"], access: { kim: may } })
  const once = []
  runGhFor({ ...repo, cache: new Map(), now: () => 0, run: (env) => { once.push(env.GH_TOKEN); return { status: 1 } }, spawn: (command, args, options) => (args[1] === "token" && (tokens += 1) > 1 ? { status: 1, stdout: "" } : fading.spawn(command, args, options)) })
  assert.deepEqual(once, ["secret-sam"])

  // An organization, a signed-out owner, another host and a caller's own token go the way they did.
  assert.deepEqual(go({ logins: ["kim"], access: { kim: may } }, { "secret-kim": done }, { owner: "team" }).ran, ["secret-kim"])
  assert.deepEqual(go({ logins: [], access: {} }, { nobody: done }, { owner: "bad owner" }).ran, ["nobody"])
  assert.deepEqual(go(both, { mine: done }, { env: { GH_TOKEN: "mine" } }), { ran: ["mine"], asked: 0, result: done })
  assert.ok(go(both, { nobody: done }, { host: "example.ghe.com" }).asked > 0)
})

// A synthetic partial clone whose lazy fetch reaches a fake `git-remote-https`: it asks Git's real credential protocol for
// the remote's password, records it, and refuses, so what `git write-tree` itself sends is observable without a network.
// `gh` is a fake too: `personal` is signed in and may read the repository; `work` is not.
// The fixture's fake git-remote-https and gh are POSIX shell scripts, so the tests that use it run off Windows; the unit tests below cover the selection everywhere.
async function partialCloneFixture({ ghAccounts = "personal" } = {}) {
  resetIdentityCache()
  const fs = await import("node:fs/promises")
  const base = await mkTempRoot("desk-partial-")
  const origin = `${base}/origin`
  const clone = `${base}/clone`
  const bin = `${base}/bin`
  const record = `${base}/asked.txt`
  await fs.mkdir(bin)
  git(base, ["init", "-q", origin])
  await fs.writeFile(`${origin}/card.md`, "synthetic card\n")
  git(origin, ["add", "."])
  git(origin, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one"])
  git(origin, ["config", "uploadpack.allowFilter", "true"])
  git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"])
  git(base, ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, clone])
  git(clone, ["remote", "set-url", "origin", "https://github.com/arimendelow/desk.git"])
  await fs.writeFile(`${bin}/git-remote-https`, `#!/bin/sh
read first
out=$(printf 'protocol=https\\nhost=github.com\\npath=arimendelow/desk.git\\n\\n' | git credential fill 2>/dev/null)
printf '%s\\n' "$out" | grep '^password=' >> "${record}"
echo "remote: Repository not found." >&2
exit 1
`, { mode: 0o755 })
  await fs.writeFile(`${bin}/gh`, `#!/bin/sh
case "$1 $2" in
  "auth status") for a in ${ghAccounts}; do echo "  ✓ Logged in to github.com account $a (keyring)"; done ;;
  "auth token") u=$6; for a in ${ghAccounts}; do [ "$a" = "$u" ] && { echo "secret-$u"; exit 0; }; done; exit 1 ;;
  *) [ "$GH_TOKEN" = "secret-personal" ] && { echo true; exit 0; }; [ "$GH_TOKEN" = "service-token" ] && { echo true; exit 0; }; echo "HTTP 404" >&2; exit 1 ;;
esac
`, { mode: 0o755 })
  const lines = git(clone, ["ls-tree", "-r", "origin/HEAD"]).split("\n")
  const blob = lines[0].split(/\s+/u)[2]
  const index = `${base}/index`
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT_CONFIG_|GH_|GITHUB_)/u.test(name)))
  const env = {
    ...ambient,
    // A developer's launcher shims for git and gh would add their own accounts, so they stay off this PATH.
    PATH: [bin, ...String(process.env.PATH).split(":").filter((dir) => !dir.includes("/.local/bin"))].join(":"),
    GIT_EXEC_PATH: bin,
    GIT_INDEX_FILE: index,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_PARAMETERS: "'credential.https://github.com.helper=' 'credential.https://github.com.helper=!f() { echo username=work; echo password=$GH_TOKEN; }; f'",
    GH_TOKEN: "work-token",
  }
  const seed = spawnSync("git", ["-C", clone, "update-index", "--add", "--cacheinfo", `100644,${blob},card.md`], { encoding: "utf8", env })
  assert.equal(seed.status, 0, seed.stderr)
  const asked = async () => (await fs.readFile(record, "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
  return { clone, env, asked }
}

const lazyGit = (clone, env) => spawnSync("git", ["-C", clone, "write-tree"], { encoding: "utf8", env: remoteIdentityEnv({ root: clone, args: ["write-tree"], env, spawn: spawnSync }) })

test("a missing blob's lazy fetch during write-tree is made with the account that can reach the desk, not the inherited work token", { skip: process.platform === "win32" }, async () => {
  const { clone, env, asked } = await partialCloneFixture()
  const out = lazyGit(clone, env)
  assert.notEqual(out.status, 0, "the fetch stub always refuses, so write-tree stops there")
  assert.deepEqual(await asked(), ["password=secret-personal"], out.stderr)
})

test("an inherited token that can already reach the desk is kept for a lazy fetch", { skip: process.platform === "win32" }, async () => {
  const { clone, env, asked } = await partialCloneFixture()
  lazyGit(clone, { ...env, GH_TOKEN: "service-token" })
  assert.deepEqual(await asked(), ["password=service-token"])
})

test("with no signed-in account that can reach the desk, the lazy fetch keeps the inherited credential and fails as before", { skip: process.platform === "win32" }, async () => {
  const { clone, env, asked } = await partialCloneFixture({ ghAccounts: "stranger" })
  const out = lazyGit(clone, env)
  assert.notEqual(out.status, 0)
  assert.deepEqual(await asked(), ["password=work-token"])
  assert.doesNotMatch(out.stderr, /secret-|work-token/u)
})

test("a checkout that is not a partial clone, or has no token or override, is left as it was", async () => {
  const root = await mkTempRoot("desk-lazy-none-")
  git(root, ["init", "-q"])
  const { spawn } = fakeSpawn({ config: { "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  const env = { GH_TOKEN: "work-token" }
  assert.equal(remoteIdentityEnv({ root, args: ["write-tree"], env, spawn, cache: new Map() }), env, "not a partial clone")
  const partial = fakeSpawn({ config: { "remote.origin.promisor": "true", "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  const plain = {}
  assert.equal(remoteIdentityEnv({ root, args: ["write-tree"], env: plain, spawn: partial.spawn, cache: new Map() }), plain, "no token and no override")
  assert.match(remoteIdentityEnv({ root, args: ["write-tree"], env, spawn: partial.spawn, cache: new Map() }).GIT_CONFIG_PARAMETERS, /--user arimendelow /u, "a partial clone with a token that cannot reach it")
})

test("an inherited enterprise token that can reach an enterprise desk is probed through its own variable and kept", async () => {
  const root = await mkTempRoot("desk-lazy-ghe-")
  git(root, ["init", "-q"])
  const { spawn: base } = fakeSpawn({ config: { "remote.origin.promisor": "true", "remote.origin.url": "https://example.ghe.com/org/desk.git" }, logins: ["a"], access: { a: { pull: true, push: true } } })
  const spawn = (command, args, options) => (command === "gh" && args[0] === "api" ? { status: 0, stdout: `${options.env.GH_ENTERPRISE_TOKEN === "ghe-token" || options.env.GH_TOKEN === "secret-a"}\n`, stderr: "" } : base(command, args, options))
  const env = { GH_ENTERPRISE_TOKEN: "ghe-token" }
  assert.equal(remoteIdentityEnv({ root, args: ["write-tree"], env, spawn, cache: new Map() }), env)
})

test("a lazy fetch run with leading -c settings, as the replay worktree's read-tree is, is still given the reachable account", async () => {
  const root = await mkTempRoot("desk-lazy-prefixed-")
  git(root, ["init", "-q"])
  const { spawn } = fakeSpawn({ config: { "remote.origin.promisor": "true", "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  const args = ["-c", "core.hooksPath=/x", "-c", "core.sparseCheckout=true", "read-tree", "-mu", "HEAD"]
  assert.match(remoteIdentityEnv({ root, args, env: { GH_TOKEN: "work-token" }, spawn, cache: new Map() }).GIT_CONFIG_PARAMETERS, /--user arimendelow /u)
})

test("pending patch comparisons use the promisor's read account, but local counts never ask for one (#3498)", async () => {
  const root = await mkTempRoot("desk-pending-identity-")
  const { spawn, calls } = fakeSpawn({
    config: { "extensions.partialclone": "objects", "remote.objects.url": OTHER_ORG_REMOTE, "remote.origin.url": ORG_REMOTE },
    logins: ["reader"], access: { reader: { pull: true, push: false } },
  })
  const args = ["rev-list", "--reverse", "--no-merges", "--right-only", "--cherry-pick", "@{u}...HEAD"]
  const local = { ...APP_OVERRIDE, GIT_NO_LAZY_FETCH: "1" }
  const options = { root, spawn, cache: new Map() }
  assert.equal(remoteIdentityEnv({ ...options, args, env: local }), local)
  assert.equal(remoteIdentityEnv({ ...options, args: ["rev-list", "--count", "HEAD"], env: APP_OVERRIDE }), APP_OVERRIDE)
  assert.deepEqual(calls, [])
  const env = remoteIdentityEnv({ ...options, args, env: APP_OVERRIDE })
  assert.match(env.GIT_CONFIG_PARAMETERS, /--user reader /u)
  assert.ok(calls.some(call => call.includes("repos/example-org/example-app") && call.includes(".permissions.pull")))
})

test("an inherited token is probed for push access when the command pushes, and a promisor named by extensions.partialclone is the lazy remote", async () => {
  const root = await mkTempRoot("desk-lazy-named-")
  git(root, ["init", "-q"])
  const { spawn, calls } = fakeSpawn({ config: { "extensions.partialclone": "upstream", "remote.upstream.url": ORG_REMOTE }, logins: ["arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  const env = { GH_TOKEN: "work-token" }
  assert.match(remoteIdentityEnv({ root, args: ["write-tree"], env, spawn, cache: new Map() }).GIT_CONFIG_PARAMETERS, /--user arimendelow /u)
  assert.ok(calls.some((call) => call.includes("remote.upstream.url")))
  const { spawn: pushSpawn, calls: pushCalls } = fakeSpawn({ config: { "remote.origin.url": ORG_REMOTE }, logins: ["arimendelow"], access: { arimendelow: { pull: true, push: true } } })
  remoteIdentityEnv({ root, args: ["push", "origin"], env, spawn: pushSpawn, cache: new Map() })
  assert.ok(pushCalls.some((call) => call.includes(".permissions.push")), "the inherited token was asked about push access")
})
