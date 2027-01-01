// Which GitHub account Desk's own fetch, pull and push use for a desk's remote.
//
// The Copilot app starts every process with command-line Git config that resets the host's credential helpers and
// installs its own, which answers with the session's account. That outranks the repository's own pinned helper and
// any route in the user's global Git config, so a session signed in as one account got "Repository not found" from
// a desk whose remote another account owns. The account is the signed-in `gh` account that can reach the remote: the
// user named in `https://<login>@github.com/...`, the repository's owner, or any other account `gh` holds. Organizations
// own many desks, so the owner is not always a login; Desk asks `gh` whether each account can read (or push to) the
// repository. When the environment carries such an override and an account can reach the remote, the credential config
// appended here comes last and wins. Anything less certain (no override, a remote that is not HTTPS, no account that can
// reach it) leaves the environment untouched.

import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"

import { fastGitAnswer } from "./fast-refs.js"

const NETWORK_COMMANDS = new Set(["fetch", "pull", "push"])
// Commands that fetch a missing object from a partial clone's promisor remote on their own.
const LAZY_COMMANDS = new Set(["write-tree", "read-tree", "cat-file", "checkout", "merge", "diff", "show", "reset", "restore", "archive"])
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
const REPO = /^[A-Za-z0-9._-]+$/u
const HOST = /^[a-z0-9][a-z0-9.-]*$/iu
const TOKEN_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"]
const LOOKUP_TIMEOUT_MS = 3000
const ACCESS_TIMEOUT_MS = 5000
const CACHE_MS = 5 * 60_000

const lookupCache = new Map()

/** Forgets what gh said, for a caller (a test) that changes the accounts under a running process. */
export function resetIdentityCache() { lookupCache.clear() }

/** `{ origin, host, user, owner, repo }` for an HTTPS repository URL with no embedded password, else `null`. */
export function parseHttpsRemote(url) {
  let parsed
  try { parsed = new URL(String(url).trim()) } catch { return null }
  if (parsed.protocol !== "https:" || parsed.password !== "" || parsed.port !== "" || !HOST.test(parsed.hostname)) return null
  const [owner, name] = parsed.pathname.split("/").filter((part) => part !== "")
  const repo = name?.replace(/\.git$/u, "")
  if (!LOGIN.test(owner ?? "") || !REPO.test(repo ?? "")) return null
  const user = parsed.username === "" ? null : parsed.username
  return { origin: `https://${parsed.hostname}`, host: parsed.hostname, user, owner, repo }
}

/** Whether the environment's command-line Git config sets a credential helper, as the Copilot app's does. */
export function hasCredentialOverride(env) {
  if (/\bcredential\.[^='\s]*helper'?=/u.test(env.GIT_CONFIG_PARAMETERS ?? "")) return true
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10)
  for (let index = 0; index < (Number.isInteger(count) ? count : 0); index += 1) if (/^credential\.(?:.*\.)?helper$/iu.test(env[`GIT_CONFIG_KEY_${index}`] ?? "")) return true
  return false
}

/** A helper that asks `gh` for the login's token when Git asks, so no secret appears in a command line or in config. */
export function credentialHelperFor({ host, login }) {
  const unset = TOKEN_VARIABLES.map((name) => `-u ${name}`).join(" ")
  return `!f() { test "$1" = get || exit 0; t=$(env ${unset} gh auth token --hostname ${host} --user ${login} 2>/dev/null); if test -n "$t"; then echo username=${login}; echo "password=$t"; else echo quit=1; fi; }; f`
}

// Git reads GIT_CONFIG_PARAMETERS after GIT_CONFIG_COUNT's entries, and the app's override lives in one or both, so
// only an entry appended to GIT_CONFIG_PARAMETERS is certain to come last.
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`

function appendConfig(env, pairs) {
  const existing = (env.GIT_CONFIG_PARAMETERS ?? "").trim()
  const added = pairs.map(([key, value]) => quoted(`${key}=${value}`))
  return { ...env, GIT_CONFIG_PARAMETERS: [existing, ...added].filter((part) => part !== "").join(" ") }
}

function cleanEnv(env) {
  const clean = { ...env }
  for (const name of TOKEN_VARIABLES) delete clean[name]
  return clean
}

// Answers from `cache` for CACHE_MS, so a Desk process asks gh once per account rather than once per Git command.
function remembered(cache, now, key, compute) {
  const cached = cache.get(key)
  if (cached !== undefined && now() - cached.at < CACHE_MS) return cached.value
  const value = compute()
  cache.set(key, { value, at: now() })
  return value
}

function signedInLogins({ host, env, spawn, cache, now }) {
  return remembered(cache, now, `logins\0${host}`, () => {
    const result = spawn("gh", ["auth", "status", "--hostname", host], { windowsHide: true, encoding: "utf8", timeout: LOOKUP_TIMEOUT_MS, env: cleanEnv(env) })
    const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    return [...new Set([...text.matchAll(/Logged in to \S+ account (\S+)/gu)].map((match) => match[1]))].filter((login) => LOGIN.test(login))
  })
}

function tokenFor({ host, login, env, spawn }) {
  const result = spawn("gh", ["auth", "token", "--hostname", host, "--user", login], { windowsHide: true, encoding: "utf8", timeout: LOOKUP_TIMEOUT_MS, env: cleanEnv(env) })
  return result.status === 0 ? result.stdout.trim() : ""
}

// Whether gh's account for `login` can read the repository, or push to it when `push` is set.
function canUse({ host, login, owner, repo, push, env, spawn, cache, now }) {
  return remembered(cache, now, [host, login, owner, repo, push].join("\0"), () => {
    const token = tokenFor({ host, login, env, spawn })
    if (token === "") return false
    const field = push ? "push" : "pull"
    const result = spawn("gh", ["api", `repos/${owner}/${repo}`, "--hostname", host, "--jq", `.permissions.${field}`], { windowsHide: true, encoding: "utf8", timeout: ACCESS_TIMEOUT_MS, env: { ...cleanEnv(env), GH_TOKEN: token } })
    return result.status === 0 && result.stdout.trim() === "true"
  })
}

/**
 * `env` for a `gh` command about one repository. The Copilot app's `gh` has whichever account is active, which is not
 * always the one that can reach the repository, and the `gh` wrapper that picks by owner is not always on the PATH Desk
 * runs under. When no token variable is set and a signed-in account can push to the repository (else read it), the result
 * carries that account's token for `gh`; otherwise it is `env` itself.
 */
/* istanbul ignore next -- the defaults are the real cache and clock; tests inject both. */
export function ghEnvFor({ host, owner, repo, env, spawn, cache = lookupCache, now = Date.now }) {
  if (TOKEN_VARIABLES.some((name) => name !== "GH_HOST" && (env[name] ?? "") !== "")) return env
  if (!HOST.test(host) || !LOGIN.test(owner) || !REPO.test(repo)) return env
  const candidates = [...new Set([owner, ...signedInLogins({ host, env, spawn, cache, now })])].filter((login) => LOGIN.test(login))
  for (const push of [true, false]) {
    for (const login of candidates) {
      if (!canUse({ host, login, owner, repo, push, env, spawn, cache, now })) continue
      const token = tokenFor({ host, login, env, spawn })
      if (token === "") continue
      return host === "github.com" ? { ...env, GH_TOKEN: token } : { ...env, GH_ENTERPRISE_TOKEN: token, GH_HOST: host }
    }
  }
  return env
}

// Whether GitHub itself says the login can't push here: its answer is no, or it doesn't know the login or show it the
// repository. A timeout says nothing, and neither does a 403, which GitHub also sends when the hourly allowance is used up.
function cannotPush({ host, login, owner, repo, env, spawn, cache, now }) {
  const token = tokenFor({ host, login, env, spawn })
  if (token === "") return false
  const result = spawn("gh", ["api", `repos/${owner}/${repo}`, "--hostname", host, "--jq", ".permissions.push"], { windowsHide: true, encoding: "utf8", timeout: ACCESS_TIMEOUT_MS, env: { ...cleanEnv(env), GH_TOKEN: token } })
  const no = result.status === 0 ? result.stdout.trim() === "false" : /\bHTTP 40[14]\b/u.test(String(result.stderr))
  if (no) cache.set([host, login, owner, repo, true].join("\0"), { value: false, at: now() })
  return no
}

/**
 * Runs one `gh` command about a repository: `run(env)` with the environment `ghEnvFor` would give, and its result. The
 * owner of a personal repository can push to it, so when that account is signed in the command goes first and GitHub is
 * asked only after a failure; each short-lived push worker used to ask before its first command (#4842). Only when
 * GitHub then says the owner can't push does it run again as the account that can. So a command that can do part of its
 * work without push access, such as a comment, must not come here: it would do that part twice.
 */
/* istanbul ignore next -- the defaults are the real cache and clock; tests inject both. */
export function runGhFor({ host, owner, repo, env, spawn, run, cache = lookupCache, now = Date.now }) {
  const about = { host, owner, repo, env, spawn, cache, now }
  const held = cache.get([host, owner, owner, repo, true].join("\0"))
  const refused = held?.value === false && now() - held.at < CACHE_MS
  const chosen = TOKEN_VARIABLES.some((name) => (env[name] ?? "") !== "")
  if (refused || chosen || host !== "github.com" || !LOGIN.test(owner) || !REPO.test(repo)) return run(ghEnvFor(about))
  const token = tokenFor({ host, login: owner, env, spawn })
  if (token === "") return run(ghEnvFor(about))
  const result = run({ ...env, GH_TOKEN: token })
  // A command that was cut off may have done its work, so it isn't run again.
  if (result.status === 0 || result.status === null || !cannotPush({ ...about, login: owner })) return result
  const other = ghEnvFor(about)
  return other === env || other.GH_TOKEN === token ? result : run(other)
}

function gitText(spawn, root, args, env) {
  const result = (spawn === spawnSync || spawn.real === spawnSync ? fastGitAnswer(root, args) : null) ?? spawn("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", timeout: LOOKUP_TIMEOUT_MS, env })
  return result.status === 0 ? result.stdout.trim() : ""
}

// The URL this command talks to: a URL or remote named in its arguments, else the current branch's upstream remote.
function remoteUrl({ spawn, root, args, env }) {
  const named = args.slice(1).find((arg) => !arg.startsWith("-"))
  if (named !== undefined && /^https:\/\//u.test(named)) return named
  const urlKeys = (name) => (args[0] === "push" ? [`remote.${name}.pushurl`, `remote.${name}.url`] : [`remote.${name}.url`])
  const read = (name) => urlKeys(name).map((key) => gitText(spawn, root, ["config", "--get", key], env)).find((text) => text !== "") ?? ""
  if (named !== undefined) {
    const url = read(named)
    if (url !== "") return url
  }
  const branch = gitText(spawn, root, ["symbolic-ref", "--quiet", "--short", "HEAD"], env)
  const upstream = branch === "" ? "" : gitText(spawn, root, ["config", "--get", `branch.${branch}.remote`], env)
  return read(upstream === "" ? "origin" : upstream)
}

// The token variable Git's `gh` helper would answer with for this host, "" when none is set.
function inheritedToken(env, host) {
  const names = host === "github.com" ? ["GH_TOKEN", "GITHUB_TOKEN"] : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
  return names.map((name) => env[name] ?? "").find((value) => value !== "") ?? ""
}

// Whether the token the session inherited can already use the repository: a correctly scoped service or CI token is kept.
function inheritedCanUse({ host, token, owner, repo, push, env, spawn, cache, now }) {
  const digest = createHash("sha256").update(token).digest("hex")
  return remembered(cache, now, ["inherited", host, digest, owner, repo, push].join("\0"), () => {
    const field = push ? "push" : "pull"
    const result = spawn("gh", ["api", `repos/${owner}/${repo}`, "--hostname", host, "--jq", `.permissions.${field}`], { windowsHide: true, encoding: "utf8", timeout: ACCESS_TIMEOUT_MS, env: { ...cleanEnv(env), [host === "github.com" ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN"]: token } })
    return result.status === 0 && result.stdout.trim() === "true"
  })
}

// The remote a lazy fetch goes to: the partial clone's promisor remote, "" when the checkout is not a partial clone.
function promisorRemote({ spawn, root, env }) {
  const named = gitText(spawn, root, ["config", "--get", "extensions.partialclone"], env)
  return named !== "" ? named : gitText(spawn, root, ["config", "--get", "remote.origin.promisor"], env) === "true" ? "origin" : ""
}

/**
 * `env` for one Git command. For a fetch, pull or push, or a command that lazily fetches a partial clone's missing objects,
 * whose remote is an HTTPS repository, and only when `env` already overrides credential helpers or carries a token variable,
 * the result ends with a helper for the first signed-in `gh` account that can reach the repository (the account named in
 * the URL first, then its owner, then the rest). A token the session inherited that can already reach the repository is
 * kept, and when no account can reach it nothing is substituted. Any other command or situation returns `env` itself.
 * `spawn` runs both `git` and `gh`.
 */
export function remoteIdentityEnv({ root, args: given, env, spawn, cache = lookupCache, now = Date.now }) {
  let at = 0
  while (given[at] === "-c") at += 2
  const args = given.slice(at)
  // Comparing patch IDs can fetch blobs even after the branch fetch succeeded. Counting commits doesn't need them.
  const lazy = LAZY_COMMANDS.has(args[0]) ||
    (args[0] === "rev-list" && args.includes("--cherry-pick") && !/^(?:1|true|yes|on)$/iu.test(env.GIT_NO_LAZY_FETCH))
  if (!NETWORK_COMMANDS.has(args[0]) && !lazy) return env
  const tokenSet = TOKEN_VARIABLES.some((name) => name !== "GH_HOST" && (env[name] ?? "") !== "")
  if (!hasCredentialOverride(env) && !tokenSet) return env
  let url
  if (lazy) {
    const promisor = promisorRemote({ spawn, root, env })
    if (promisor === "") return env
    url = gitText(spawn, root, ["config", "--get", `remote.${promisor}.url`], env)
  } else url = remoteUrl({ spawn, root, args, env })
  const remote = parseHttpsRemote(url)
  if (remote === null) return env
  const push = args[0] === "push"
  const token = inheritedToken(env, remote.host)
  if (token !== "" && inheritedCanUse({ ...remote, token, push, env, spawn, cache, now })) return env
  const named = [remote.user, remote.owner, ...signedInLogins({ host: remote.host, env, spawn, cache, now })]
  const candidates = [...new Set(named)].filter((login) => login !== null && LOGIN.test(login))
  const login = candidates.find((candidate) => canUse({ ...remote, login: candidate, push, env, spawn, cache, now }))
  if (login === undefined) return env
  const key = `credential.${remote.origin}.helper`
  return appendConfig(env, [[key, ""], [key, credentialHelperFor({ host: remote.host, login })]])
}
