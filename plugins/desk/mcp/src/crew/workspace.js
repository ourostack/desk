// The Crew workspace engine behind `scripts/crew.js`: tell whether a repository is a Crew workspace, start one in a new
// or existing repository, and join a new teammate to one. Each action is one deterministic step with a plan first:
// no member or shared files are written until `apply`; join may fetch missing Git history while previewing.
//
// Every Crew workspace has the same shape: the root AGENTS.md, `_meta/desks.md` (the roster), `desks/<alias>/`,
// `desks/_template/`, `_shared/landscape/`, `_shared/decisions/` and `_shared/meetings/`. It comes in two setups that differ only in where
// the team's plugin lives: a monorepo keeps it in its own `plugins/<name>/`; a dual-repo workspace names a separate
// tooling repository in `_meta/crew.json`. Starting adds whatever of the shape is missing and deletes, moves and
// overwrites nothing: the root AGENTS.md gains one section, and a Crew file that already exists is refused. Folders
// outside the shape are listed, for the team to move into it.
//
// Every write outside a person's own desk is a shared write. It lands through a pull request the script merges itself,
// as Desk's lesson_add does for a team lesson, so it never depends on a team's own workflow to merge it. When a
// teammate's change conflicts, the change is rebuilt on the new default branch and checked again: a roster row never
// gives one alias or one identity two rows, and a file a teammate added is never overwritten. Run again after a pull
// request was left open, the script reuses that pull request. A joining member's own desk is theirs alone, so it is
// pushed straight to the default branch first, with their identity in the commit, and only then does the roster row
// that points at it land.
//
// The script works in the team's local clone, which must be clean and on the default branch in step with origin. For
// a clone of a GitHub repository it signs in as the signed-in gh account that can push to it (never simply the active
// one), and reaches https://github.com/<owner>/<name> with that account's token, whatever remote spelling the clone uses.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { CREW_ROSTER_FILE, crewEvidence, markdownTables } from "../desk/crew-roster.js"
import { CREW_CONFIG_FILE, parseCrewConfig, readCrewConfig } from "../desk/crew-config.js"
import { ghRunner, signedInAccounts } from "../factory/flush.js"
import { memberMessage, memberSourceLabel, resolveMember } from "../desk/crew-member.js"
import { inCheckoutsWay } from "../runtime/deliver.js"
import { cutOffPush, pushLanded } from "../runtime/push-landed.js"
import { stoppable } from "../runtime/spawn-git-sync.js"
import { hasCloudLine, withCloudLine, withoutAiCredit } from "../runtime/merge-credit.js"
import { resolveActivationConfigPath, resolveDeskRootWithSource } from "../util/paths.js"
import { readOnlyEnv } from "../util/read-only-git.js"
import { shellQuote } from "../util/shell-quote.js"
import { removeWithRetry } from "../util/remove-retry.js"

const GIT_TIMEOUT_MS = 120_000
// Node stops a command after 1 MB of output by default, which a large repository's file list passes.
const GIT_MAX_OUTPUT = 64 * 1024 * 1024
const MERGE_TRIES = 3
const PUSH_TRIES = 3
// After a merge command that succeeded, how many times GitHub is asked whether the pull request merged, 2 s apart.
const MERGE_POLLS = 5
const TEMPLATE = "desks/_template/"
const ROSTER = CREW_ROSTER_FILE.split(path.sep).join("/")
const CONFIG = CREW_CONFIG_FILE.split(path.sep).join("/")
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,63}$/u
// What GitHub puts in a repository it creates, and nothing a team wrote: a repository holding only these can be started.
const STARTER = [/^README(\.md)?$/iu, /^LICEN[SC]E(\.\w+)?$/iu, /^\.gitignore$/u, /^\.gitattributes$/u, /^\.github\//u]
const ROSTER_COLUMNS = ["alias", "identity", "path", "repo", "worker_variant", "write_subtree"]
const FACTS = "_shared/landscape/"
const DECISIONS = "_shared/decisions/"
const MEETINGS = "_shared/meetings/"
// The top-level folders of Crew's shape; `plugins/` belongs to it only in a monorepo.
const SHAPE = ["_meta/", "_shared/", "desks/"]
// The line that records, in a desk's commit and a join's pull request, whose desk it is.
const IDENTITY_TRAILER = "Crew-Identity"
const ADOPTION_TRAILER = "Crew-Adoption"
// The account name an ambient GH_TOKEN stands for when gh has no account signed in, as in Desk's own boot.
const ENV_TOKEN_ACCOUNT = "env-token"
// Agency fetches a plugin locator again on every install instead of keeping a stale copy of the team's plugin.
const AGENCY_FLAGS = "--engine copilot --cache-policy auto --cache-ttl 0"
// Desk (its release channel) and Crew (main), installed the way every crew member and the CIT crew have them: re-running the
// line on an existing install brings its cache flags up to date, so it is both the setup and the upgrade.
const PLATFORM_INSTALL = `agency plugin install github:ourostack/desk:plugins/desk@release ${AGENCY_FLAGS} && agency plugin install github:ourostack/desk:plugins/crew@main ${AGENCY_FLAGS}`
const PLATFORM = { install: { copilot: PLATFORM_INSTALL }, about: "Install or update Desk and Crew with platform.install.copilot: it keeps both on their channels, so every later session starts on the newest release with no restart or further step. Run it once per machine, and again to bring an older install up to date." }

const NOT_CREW_MESSAGE = "This repository is not a Crew workspace yet. To make it one, start a crew in it with crew:start-crew, which adds Crew's layout and keeps everything already here; then teammates join it with crew:join-crew."

class Failed extends Error {
  constructor(stage, reason) {
    super(reason)
    this.stage = stage
  }
}

// An update that stopped because it could replace a file Git has no copy of; `first` is what to do before updating.
class HeldBack extends Failed {
  constructor(stage, reason, first) {
    super(stage, reason)
    this.first = first
  }
}

// The pause between asking GitHub whether a pull request merged.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const firstLine = (text) => String(text).trim().split("\n")[0]
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
const sameIdentity = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase()

// `gh` as Desk's own shared writes run it: prompts off, ambient tokens stripped, a token given per call. As at Desk's
// boot, an ambient GH_TOKEN or GITHUB_TOKEN counts as one signed-in account when gh itself has none.
function personGh(env = process.env) {
  const runner = ghRunner({ env })
  const token = (env.GH_TOKEN || env.GITHUB_TOKEN || "").trim()
  return async (args, options) => {
    if (token !== "" && args[0] === "auth" && args[1] === "token" && args[3] === ENV_TOKEN_ACCOUNT) return { code: 0, stdout: `${token}\n`, stderr: "" }
    const result = await runner(args, options)
    if (token === "" || args[0] !== "auth" || args[1] !== "status" || signedInAccounts(`${result.stdout}\n${result.stderr}`).length > 0) return result
    return { code: 0, stdout: `github.com\n  ✓ Logged in to github.com account ${ENV_TOKEN_ACCOUNT} (environment token)\n  - Active account: true\n`, stderr: "" }
  }
}

// Git's settings for a network call to `remote` with a chosen account: only that account's token, through gh, signs in
// (no other credential helper, no extra header, no SSH), and the exact address is rewritten to itself, which outranks
// any shorter redirect rule the clone or the machine carries. The same settings as lesson_add's team write.
const route = (remote) => [
  "credential.helper=", "credential.helper=!gh auth git-credential", "protocol.ssh.allow=never",
  "http.extraheader=", "http.https://github.com/.extraheader=",
  `url.${remote}.insteadOf=${remote}`, `url.${remote}.pushInsteadOf=${remote}`,
].flatMap((setting) => ["-c", setting])

// Git in `cwd`. Network calls go to `git.remote`: the clone's origin with its own credentials until `git.connect` names
// a GitHub address and the token to reach it with.
function gitIn(cwd, spawnGit) {
  let link = { remote: "origin", token: undefined, config: [] }
  const run = (args, { network = false, input } = {}) => {
    const env = { ...(args[0] === "status" ? readOnlyEnv() : process.env), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" }
    if (network && link.token !== undefined) env.GH_TOKEN = link.token
    const result = stoppable(spawnGit)("git", [...(network ? link.config : []), "-C", cwd, ...args], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT, input, env })
    // A `-z` list keeps its names whole: one may start with a space.
    const stdout = String(result.stdout ?? "")
    return { ok: result.status === 0, status: result.status, stdout: args.includes("-z") || args[0] === "cat-file" ? stdout : stdout.trim(), stderr: String(result.stderr ?? "").trim() }
  }
  run.must = (args, stage, why = "", options) => {
    const result = run(args, options)
    if (!result.ok) throw new Failed(stage, `${why}${firstLine(result.stderr) || `git ${args[0]} failed`}`)
    return result.stdout
  }
  run.inside = (rel) => gitIn(path.join(cwd, ...rel.split("/")), spawnGit)
  // Pushes HEAD to `refs/heads/<branch>`: null when it landed, otherwise why it didn't. A push that was cut off may still have landed.
  run.push = (branch, flags = []) => {
    const ref = `refs/heads/${branch}`
    const pushed = run(["push", "--quiet", ...flags, link.remote, `HEAD:${ref}`], { network: true })
    if (pushed.ok) return null
    if (pushed.status !== null) return `the push was refused: ${firstLine(pushed.stderr) || "git push failed"}`
    const landed = pushLanded((args) => run(args, { network: true }), link.remote, ref, run(["rev-parse", "HEAD"]).stdout)
    return landed === "landed" ? null : cutOffPush(landed)
  }
  run.mustPush = (branch, flags) => {
    const why = run.push(branch, flags)
    if (why !== null) throw new Failed("push", why)
  }
  run.connect = (next) => {
    link = next
  }
  run.inWay = (from, to) => inCheckoutsWay({ root: cwd, from, to, spawnGit })
  // The untracked files a move turned into tracked ones, by path, as they were before it.
  run.adopted = new Map()
  Object.defineProperty(run, "remote", { get: () => link.remote })
  return run
}

// `owner/name` of a GitHub remote, in any spelling people use (https, scp-style, an SSH host alias such as github-emu), or null.
function githubRepo(url) {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/iu.exec(url.trim())
  if (match === null || !/github/iu.test(match[1])) return null
  return `${match[2]}/${match[3]}`
}

function toplevel(repo, spawnGit) {
  if (typeof repo !== "string" || repo === "" || !existsSync(repo)) return null
  const top = gitIn(repo, spawnGit)(["rev-parse", "--show-toplevel"])
  return top.ok ? path.resolve(top.stdout) : null
}

const notGit = (repo) => `${repo} is not a Git clone. Clone the team's repository first, then run this again in the clone.`

function listFiles(dir, prefix = "") {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name))) {
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), `${rel}/`))
    else out.push(rel)
  }
  return out
}

const entriesOf = (text) => text.split("\0").filter(Boolean)
const tracked = (git) => entriesOf(git(["ls-files", "-z"]).stdout)

// Names as this clone's disk compares them: without capitals, or one spelling of an accent, where it ignores those.
function foldFor(git) {
  const on = (key) => git(["config", "--type=bool", "--get", key]).stdout === "true"
  const [capitals, accents] = [on("core.ignorecase"), on("core.precomposeunicode")]
  return (name) => {
    const composed = accents ? name.normalize("NFC") : name
    return capitals ? composed.toLowerCase() : composed
  }
}

const parents = (name) => name.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))

const LINK = "120000"
const SUBMODULE = "160000"

// What Git has at `ref`, or in the index without one: each folded name's own name, mode and object.
function gitTree(git, ref) {
  const fold = foldFor(git)
  const list = ref === undefined ? git.must(["ls-files", "-s", "-z"], "index", "Check the Git index and run start again: ") : git.must(["ls-tree", "-r", "-z", ref], "fetch")
  const tree = new Map(entriesOf(list).map((entry) => {
    const tab = entry.indexOf("\t")
    const fields = entry.slice(0, tab).split(" ")
    const name = entry.slice(tab + 1)
    return [fold(name), { name, mode: fields[0], id: fields.find((field) => /^[0-9a-f]{40,}$/u.test(field)) }]
  }))
  return { entries: tree, fold, folders: new Set([...tree.keys()].flatMap(parents)) }
}

// Look up a folder, or return a file's blob and the repository that holds it. Follow links and submodules
// at their recorded revisions, never into ignored files on this computer.
function holds(git, tree, rel, file = false) {
  const parts = tree.fold(rel).split("/")
  const resolved = []
  let links = 0
  while (parts.length) {
    const part = parts.shift()
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (!resolved.length) return false
      resolved.pop()
      continue
    }
    const here = [...resolved, part].join("/")
    const entry = tree.entries.get(here)
    if (entry?.mode === LINK) {
      const target = tree.fold(git.must(["cat-file", "blob", entry.id], "link"))
      if (++links > 40 || path.posix.isAbsolute(target)) return false
      // "missing/../docs" doesn't reach docs, and a link before ".." changes the parent.
      parts.unshift(...target.split("/"))
      continue
    }
    if (entry?.mode === SUBMODULE) {
      if (parts.length === 0) return !file
      const inner = git.inside(entry.name)
      return inner(["cat-file", "-e", entry.id]).ok && holds(inner, gitTree(inner, entry.id), parts.join("/"), file)
    }
    if (entry) return file && !parts.length && { git, id: entry.id }
    if (!tree.folders.has(here)) return false
    resolved.push(part)
  }
  return !file && { prefix: `${resolved.join("/")}/`, tree, git }
}

// The top-level entries of tracked files that are not what GitHub creates: what makes a repository "already has content".
function teamContent(files) {
  const tops = new Set()
  for (const file of files) {
    if (STARTER.some((pattern) => pattern.test(file))) continue
    const slash = file.indexOf("/")
    tops.add(slash === -1 ? file : `${file.slice(0, slash)}/`)
  }
  return [...tops].sort()
}

const hasManifest = (dir) => existsSync(path.join(dir, "plugin.json")) || existsSync(path.join(dir, ".claude-plugin", "plugin.json"))

function listPluginFolders(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((entry) => entry.isDirectory() && hasManifest(path.join(dir, entry.name))).map((entry) => entry.name).sort()
}

// A monorepo's plugin, found in its plugins/ folder when _meta/crew.json does not name it: the only plugin there, none
// (null), or, when there are several, none chosen and the names of all of them, since which is the team's is not
// something to guess.
function inRepoPlugin(top, base) {
  const names = listPluginFolders(path.join(top, "plugins"))
  if (names.length === 0) return null
  if (names.length > 1) return { repo: null, path: null, plugin: null, ref: base, marketplace: null, several: names }
  return { repo: null, path: `plugins/${names[0]}`, plugin: names[0], ref: base, marketplace: null }
}

const quoted = (items) => items.map((item) => `\`${item}\``).join(", ")
const severalMessage = (names) => `This workspace has several plugins in plugins/ (${names.join(", ")}), and _meta/crew.json does not say which one is the team's, so none is installed. Ask the team which one it is; it is recorded as tooling.path and tooling.plugin in _meta/crew.json.`

// How a member gets the team's tooling: the install commands for each host, or why there is nothing to install.
function installFor(tooling, origin) {
  if (tooling.several) return { install: null, message: severalMessage(tooling.several) }
  if (tooling.repo !== null) {
    if (tooling.plugin === null) return { install: null, message: `The team's tooling repository ${tooling.repo} declares no plugin yet, so there is nothing to install. Read it at https://github.com/${tooling.repo}.` }
    const claude = tooling.marketplace === null ? null : [`claude plugin marketplace add ${tooling.repo}`, `claude plugin install ${tooling.plugin}@${tooling.marketplace}`]
    return { install: { copilot: `agency plugin install github:${tooling.repo}${tooling.path === "" ? "" : `:${tooling.path}`}@${tooling.ref} ${AGENCY_FLAGS}`, claude }, message: `Install the team's tooling, plugin ${tooling.plugin} from ${tooling.repo}.` }
  }
  if (origin === null) return { install: null, message: `The team's tooling is ${tooling.path} inside this workspace; this clone's origin is not on GitHub, so install it from the clone.` }
  return { install: { copilot: `agency plugin install github:${origin}:${tooling.path}@${tooling.ref} ${AGENCY_FLAGS}`, claude: null }, message: `Install the team's tooling, plugin ${tooling.plugin} from ${tooling.path} in this workspace.` }
}

function currentBranch(git) {
  const branch = git(["symbolic-ref", "--short", "HEAD"])
  return branch.ok ? branch.stdout : null
}

function workspaceFacts(top, spawnGit) {
  const git = gitIn(top, spawnGit)
  const url = git(["config", "--get", "remote.origin.url"])
  const origin = url.ok ? githubRepo(url.stdout) : null
  const remoteHead = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
  const base = remoteHead.ok ? remoteHead.stdout.replace(/^origin\//u, "") : currentBranch(git)
  return { git, origin, base, hasOrigin: url.ok }
}

const deskOf = (alias) => `desks/${alias}`

export function workspaceForActions(top, git = gitIn(top, spawnSync)) {
  const blocked = (problem, state = "refused") => ({ crew: false, state, problem, message: `${problem}.` })
  const workspace = crewEvidence(top)
  if (workspace.obstacle) return blocked(`Check ${workspace.obstacle.split(path.sep).join("/")} with the team before setting up desks. Restore regular, readable Crew files and run status again before starting or joining`)

  // A sparse checkout can hide the roster. With core.symlinks=false even a
  // linked registry looks like an ordinary file with no members.
  const paths = [ROSTER, CONFIG, workspace.crew ? TEMPLATE : ":(icase)desks"]
  const index = git(["ls-files", "-t", "--stage", "-z", "--", ...paths])
  if (!index.ok) return blocked("Check the Git index and run status again before starting or joining. Crew could not check whether Git already tracks desks")
  let trackedDesks, missingTemplate
  for (const line of index.stdout.split("\0")) {
    const file = line.slice(line.indexOf("\t") + 1)
    if (/^desks(?:\/|$)/iu.test(file)) trackedDesks = file.split("/")[0]
    if (workspace.crew && line.startsWith("S ") && file.startsWith(TEMPLATE)) {
      if (exists(top, file)) continue
      const obstacle = parents(file).find((dir) => exists(top, dir) && !lstatSync(path.join(top, dir)).isDirectory())
      if (obstacle) return blocked(`Move ${obstacle} out of the way first: the team's template has a folder there, and getting its files back would replace yours`)
      missingTemplate = `Run git sparse-checkout disable in a clean clone, then run status again before joining. This checkout leaves out ${file}, so Crew cannot copy the whole desk template`
      if (git(["config", "--type=bool", "--get", "core.sparseCheckout"]).stdout !== "true") {
        missingTemplate = `Put back the missing file with git checkout --ignore-skip-worktree-bits -- ${shellQuote(file)}: the team committed it, and this copy doesn't have it`
      }
      continue
    }
    if (file !== ROSTER && file !== CONFIG && file !== `${TEMPLATE}AGENTS.md`) continue
    if (line.startsWith("S ")) return blocked(`Run git sparse-checkout disable in a clean clone, then run status again before starting or joining. This checkout leaves out ${file}, so Crew cannot verify the desks`)
    if (line.startsWith("H 120000 ")) return blocked(`Ask the team to restore ${file} as a regular file and run status again before starting or joining. Crew cannot verify the desks through a link`)
  }
  if (workspace.crew) {
    // A failed start can leave all three markers on disk or even staged. Only a committed marker counts.
    const fold = foldFor(git)
    const listing = git(["ls-tree", "-r", "-z", "--name-only", "HEAD"])
    if (!listing.ok && git(["rev-parse", "--verify", "--quiet", "HEAD"]).ok) return blocked("Check Git history and run status again: Crew could not verify the committed workspace")
    const names = new Map(entriesOf(listing.stdout).map((name) => [fold(name), name]))
    let unreadable
    const committed = crewEvidence(top, (file) => {
      const rel = names.get(fold(path.relative(top, file).split(path.sep).join("/")))
      if (!rel) return null
      const blob = git(["cat-file", "blob", `HEAD:${rel}`])
      if (!blob.ok) unreadable = rel
      return blob.stdout
    })
    if (unreadable) return blocked(`Check ${unreadable} in Git and run status again: Crew could not read the committed file`)
    if (!committed.crew) return blocked("Check the uncommitted Crew files with the team and move them aside before running start again. This copy has no committed Crew workspace", "not_crew")
    return { ...workspace, missingTemplate }
  }
  const name = rootName(top, "desks") ?? trackedDesks
  if (!name) return { crew: false, state: "not_crew", message: NOT_CREW_MESSAGE }
  return blocked(`Use another repository, or ask the team to rename ${name} and commit the change before running crew:start-crew again. Crew needs desks for members' files, but ${name} already exists`, "not_crew")
}

/**
 * crewStatus({ repo, identity? }) -> { state: "not_git" | "not_crew" | "refused" | "crew", ... }
 *
 * For a Crew workspace: its origin (`owner/name` or null), default branch, setup ("monorepo" or "dual-repo"), the
 * team's tooling with its install commands, roster aliases, whether the desk template exists, and, given `identity`,
 * the member it names (`{ alias, desk }`) or null.
 */
export async function crewStatus({ repo, identity, spawnGit = spawnSync, session = false, env = process.env, memberFn = resolveMember }) {
  const top = toplevel(repo, spawnGit)
  if (top === null) return { state: "not_git", repo, message: notGit(repo) }
  const { git, origin, base } = workspaceFacts(top, spawnGit)
  const workspace = workspaceForActions(top, git)
  if (!workspace.crew) return { state: workspace.state, repo: top, message: workspace.message }
  const config = readCrewConfig(top)
  const declared = config.tooling ?? inRepoPlugin(top, base)
  const tooling = declared === null ? null : { ...declared, ...installFor(declared, origin) }
  const rows = workspace.roster.filter((row) => row.alias !== "")
  const aliases = rows.map((row) => row.alias)
  let member
  let about = ""
  if (typeof identity === "string" && identity.trim() !== "") {
    const row = rows.find((candidate) => sameIdentity(candidate.identity, identity))
    member = row === undefined ? null : { alias: row.alias, desk: deskOf(row.alias) }
    about = row === undefined ? ` ${identity.trim()} has no roster row yet; join with crew:join-crew.` : ` ${row.identity} is on the roster as ${row.alias}.`
  }
  const desks = aliases.length === 0 ? "no desks yet" : `${plural(aliases.length, "desk")} (${aliases.join(", ")})`
  const binding = session ? await sessionIn(top, { identity, member, env, memberFn }) : undefined
  return {
    state: "crew",
    repo: top,
    origin,
    base,
    setup: config.setup,
    tooling,
    platform: PLATFORM,
    roster: aliases,
    template: !workspace.missingTemplate && listFiles(path.join(top, ...TEMPLATE.split("/"))).length > 0,
    member,
    ...(binding === undefined ? {} : { session: binding }),
    problems: workspace.missingTemplate ? [...config.problems, workspace.missingTemplate] : config.problems,
    message: `This is a Crew workspace with ${desks}.${about}${binding === undefined ? "" : ` ${binding.message}`}`,
  }
}

/**
 * What a Desk session started in the clone at `top` binds, from Desk's own resolvers with the real environment: the root
 * the host would bind with this clone as its project folder (`util/paths.js`), and the person it writes as
 * (`desk/crew-member.js`, which may ask GitHub when several signed-in accounts are on the roster). `ready` is true when
 * the root is this clone and the person is `identity`'s roster alias (any person when no identity is given): the
 * member's next session is set up. This is the activation check a join can run in the same session.
 */
async function sessionIn(top, { identity, member, env, memberFn }) {
  let bound
  let here = false
  try {
    bound = resolveDeskRootWithSource({ env, activationConfigPath: resolveActivationConfigPath({ env }), hostProjectRoot: top, cwd: top, homeDir: env.HOME || os.homedir() })
    // The resolver returns only a folder that exists, so both resolve to their real paths.
    here = realpathSync(bound.root) === realpathSync(top)
  } catch {
    bound = { root: null, source: null }
  }
  const found = here ? await memberFn({ deskRoot: top, env }) : null
  const person = found?.person ?? null
  const expected = identity === undefined || identity === null || String(identity).trim() === "" ? undefined : member?.alias ?? null
  const ready = here && person !== null && (expected === undefined || person === expected)
  let message
  if (!here) message = `A Desk session started in this clone would bind ${bound.root ?? "no desk"} (${bound.source ?? "nothing found"}), not this clone.`
  else if (person === null) message = memberMessage(found)
  else if (!ready) message = `A Desk session started in this clone writes as ${person} (${memberSourceLabel(found)}), not as ${expected ?? `${identity}, who has no roster row`}.`
  else message = `A Desk session started in this clone binds it and writes to desks/${person}/ (${memberSourceLabel(found)}).`
  return {
    ready,
    root: bound.root,
    root_source: bound.source,
    person,
    person_source: found?.source ?? null,
    identity: found?.identity ?? null,
    write_path: person === null ? null : `desks/${person}`,
    message,
  }
}


// ── Content Crew adds ────────────────────────────────────────────────────────────────────────────────────────────

const TEMPLATE_FILES = {
  "AGENTS.md": "# {{alias}}'s desk\n\nThis is {{alias}}'s own desk in this Crew workspace. Agents working for {{alias}} read the root `AGENTS.md` first, then this file. Personal preferences and lessons for {{alias}}'s agents go here; a lesson for everyone here goes in the root `AGENTS.md`.\n",
  "README.md": "# {{alias}}\n\n{{alias}}'s working desk: tracks, tasks and notes. Everything here is {{alias}}'s own view unless it says otherwise.\n",
  "_meta/friction.md": "# Friction\n\nWhat got in the way of {{alias}}'s agents. Each entry is a file of its own in `_friction/`, beside this one.\n",
}

const HOME_README = {
  facts: "# Facts\n\nExternally true facts, each with its source and the date it was checked. One person's view belongs in their own desk, attributed to them.\n",
  decisions: "# Decisions\n\nWhat was actually agreed together, one file per decision, each naming who agreed it and when. Until something is agreed, \"not decided yet\" is the honest answer.\n",
  meetings: "# Shared meetings\n\nIndex of shared meeting series (such as `weekly/`) and buckets (such as `ad-hoc/`). Keep each occurrence in `_shared/meetings/<series-or-bucket>/<YYYY-MM-DD>-<slug>/` so shared prep, recaps, transcripts and visuals stay in one folder and recurring series never mix with one-offs.\n",
}

// The line ending a file already uses, so text added to it keeps that ending.
const eolOf = (text) => (text.includes("\r\n") ? "\r\n" : "\n")
const withEol = (text, eol) => (eol === "\n" ? text : text.replace(/\r?\n/gu, eol))

const rosterHeader = () => `| ${ROSTER_COLUMNS.join(" | ")} |\n|${ROSTER_COLUMNS.map(() => "---").join("|")}|\n`
const rosterFile = () => `# Desks\n\nEach row binds one person's account to their own desk in \`desks/\`. Crew's join-crew adds a row for a new person once their desk is in place.\n\n${rosterHeader()}`

function rosterRow(header, { alias, identity, origin }) {
  const values = { alias, identity, path: deskOf(alias), repo: origin ?? "", worker_variant: "crew", write_subtree: deskOf(alias) }
  return `| ${header.map((column) => values[column] ?? "").join(" | ")} |`
}

// `_meta/desks.md` with the row added at the end of the roster table; the text around the table, and its line ending,
// are kept as they are.
function withRosterRow(current, member) {
  if (current === null) return `${rosterFile()}${rosterRow(ROSTER_COLUMNS, member)}\n`
  const eol = eolOf(current)
  const lines = current.split("\n")
  const table = markdownTables(current).find((candidate) => candidate.header.includes("alias") && candidate.header.includes("identity"))
  if (table === undefined) return `${current.replace(/(?:\r?\n)*$/u, eol)}${eol}${withEol(rosterHeader(), eol)}${rosterRow(ROSTER_COLUMNS, member)}${eol}`
  const start = lines.findIndex((line) => {
    const trimmed = line.trim()
    return trimmed.startsWith("|") && trimmed.toLowerCase().includes("alias") && trimmed.toLowerCase().includes("identity")
  })
  let end = start
  while (end + 1 < lines.length && lines[end + 1].trim().startsWith("|")) end += 1
  lines.splice(end + 1, 0, `${rosterRow(table.header, member)}${eol === "\r\n" ? "\r" : ""}`)
  return lines.join("\n")
}

function crewSection({ tooling, outside }) {
  const lines = [
    "## Crew workspace",
    "",
    "This repository is also a Crew shared workspace. Each person's agents keep their own working state in `desks/<alias>/`; everything outside a person's own desk is shared. `_meta/desks.md` binds each person's account to their desk, and `_meta/crew.json` holds Crew's settings.",
    "",
    `- **Facts** go in \`${FACTS}\`: externally true material, each with its source and the date it was checked.`,
    `- **Agreed decisions** go in \`${DECISIONS}\`: only what was actually agreed together, with who agreed it and when. One person's view stays in their own desk, attributed to them.`,
    `- **Shared meetings** go in \`${MEETINGS}\`: one folder per recurring series (such as \`weekly/\`) or bucket (\`ad-hoc/\`), each with a \`README.md\` and dated \`<YYYY-MM-DD>-<slug>/\` occurrence folders.`,
    "- **Anything else you keep together**, such as a shopping list or a trip plan, goes in `_shared/<topic>/`, one Markdown file each.",
  ]
  if (tooling?.repo) lines.push(`- **Team tooling**: the team's plugin lives in the separate [${tooling.repo}](https://github.com/${tooling.repo}) repository, not in this one.`)
  else if (tooling?.path) lines.push(`- **Team tooling**: the team's plugin is in \`${tooling.path}/\`.`)
  lines.push("- **Shared writes** (anything outside your own desk) land through a pull request that the writer merges at once; the pull request serializes concurrent writes and is not a review. In a chat with no shell, save with `desk_save` `files` and Desk delivers it.")
  if (outside.length > 0) lines.push(`- **Not yet in Crew's shape**: ${quoted(outside)}. Their content stays where it is until you agree to move it into the folders above (Crew's \`start-crew\` says how); until then, read it where it is.`)
  lines.push("- **To join**, a new person's agent runs Crew's `join-crew`, which adds their desk and then their roster row.")
  return `${lines.join("\n")}\n`
}

function startAgents() {
  return "# Agents in this workspace\n\nRead the README first. This file holds the shared conventions and lessons for everyone's agents.\n"
}

function startReadme(team) {
  return `# ${team}\n\nThis is a shared workspace. Start with \`AGENTS.md\`. Facts are in \`${FACTS}\`, agreed decisions in \`${DECISIONS}\`, shared meetings in \`${MEETINGS}\`, and each person's own desk in \`desks/<alias>/\`.\n`
}

const render = (text, { alias, identity }) => text.replaceAll("{{alias}}", alias).replaceAll("{{identity}}", identity)

function validIdentity(identity) {
  return typeof identity === "string" && identity.trim() !== "" && identity.length <= 100 && !/[|\r\n]/u.test(identity)
}

function aliasProblem(alias) {
  if (typeof alias !== "string" || alias === "") return "an alias is required"
  if (!ALIAS.test(alias)) return `${JSON.stringify(alias)} is not a valid alias: use lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit`
  return null
}

const exists = (top, rel) => {
  try {
    lstatSync(path.join(top, ...rel.split("/")))
    return true
  } catch {
    return false
  }
}

// The name a top-level file has in this clone, compared without case (a repository may hold \`readme.md\` or
// \`Agents.md\`), or null. On a case-sensitive file system the exact name wins.
function rootName(top, name) {
  const entries = readdirSync(top)
  if (entries.includes(name)) return name
  return entries.find((entry) => entry.toLowerCase() === name.toLowerCase()) ?? null
}

// Whether a file Crew would add is already there: a top-level one in any case.
const present = (top, rel) => (rel.includes("/") ? exists(top, rel) : rootName(top, rel) !== null)

// Why Git would not commit `paths`, naming each one its ignore rules cover, or null. Git reports no file it already tracks.
function ignoredProblem(git, paths, advice = "", options = []) {
  const ignored = git([...options, "check-ignore", "--stdin", "-z"], { input: `${paths.join("\0")}\0` })
  if (ignored.status === 1) return null
  if (!ignored.ok) return `Could not check whether Git ignores the files Crew adds (${firstLine(ignored.stderr) || "git check-ignore failed"}); fix that and run the same command again`
  const names = entriesOf(ignored.stdout).sort()
  const [are, them] = names.length === 1 ? ["is", "it"] : ["are", "them"]
  return `${names.join(", ")} ${are} ignored by Git, so Crew cannot share ${them}. ${advice}Change the ignore rules to allow ${them}, move any personal file out of the way, then run the same command again`
}

// The same for a preview, which reads the clone as it is: only the apply brings its ignore rules up to date.
const previewAdvice = "If the default branch may have newer ignore rules, run with --apply: it gets those first, replaces no personal file, and stops if they still ignore any of these. Otherwise: "

// Let Git evaluate the rules a template would install, including exceptions to parent rules.
// Only the ignore files need a temporary work tree; keep this clone's index and excludes.
function additionsProblem(top, git, files, required, advice = "") {
  const paths = [...Object.keys(files), ...required]
  if (!Object.keys(files).some((name) => path.posix.basename(name) === ".gitignore")) return ignoredProblem(git, paths, advice)
  const scratch = mkdtempSync(path.join(os.tmpdir(), "crew-ignore-"))
  try {
    for (const dir of new Set(["", ...paths.flatMap(parents)])) {
      const rel = path.posix.join(dir, ".gitignore")
      const source = path.join(top, rel)
      mkdirSync(path.join(scratch, dir), { recursive: true })
      if (Object.hasOwn(files, rel)) writeFileSync(path.join(scratch, rel), files[rel])
      else if (lstatSync(source, { throwIfNoEntry: false })?.isFile()) writeFileSync(path.join(scratch, rel), readFileSync(source))
    }
    return ignoredProblem(git, paths, advice, [`--work-tree=${scratch}`])
  } finally {
    removeWithRetry(scratch, { recursive: true, force: true })
  }
}

// Writes `files` and adds to `created` each folder it had to make, outermost first, so a failure can remove them.
// Writes nothing when Git ignores any of them: the commit would fail, and Git's own clean-up leaves ignored files behind.
function writeFiles(top, git, files, created, required = []) {
  const problem = additionsProblem(top, git, files, required)
  if (problem !== null) throw new Failed("rebuild", problem)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(top, ...rel.split("/"))
    const made = mkdirSync(path.dirname(abs), { recursive: true })
    if (made !== undefined) created.add(path.relative(top, made).split(path.sep).join("/"))
    writeFileSync(abs, content)
  }
}

// ── Signing in ───────────────────────────────────────────────────────────────────────────────────────────────────

async function tokenOf(gh, account) {
  const answer = await gh(["auth", "token", "--user", account])
  const token = String(answer.stdout).trim()
  return answer.code === 0 && token !== "" ? token : null
}

const NOT_SEEN = /\(HTTP 40[34]\)/u

// The login GitHub says `token` belongs to, for an ambient token that gh lists under a placeholder name; the
// placeholder when GitHub does not say. Pull requests are listed and matched by this login.
async function tokenLogin(gh, token) {
  const me = ghJson(await gh(["api", "user"], { token }))
  return typeof me.login === "string" && me.login !== "" ? me.login : ENV_TOKEN_ACCOUNT
}

// Every account signed in to gh, asked about `store` with its own token, the active account first: whether it sees the
// repository and may push to it. The same choice as Desk's `chooseAccount`, which lesson_add uses, without that
// function's limit to the owner names Desk's factory records allow: an Enterprise Managed Users login has an underscore.
async function accountsFor(store, gh) {
  const status = await gh(["auth", "status", "--hostname", "github.com"])
  if (status.code === null) return { why: "gh is not installed or could not start" }
  const accounts = []
  for (const listed of signedInAccounts(`${status.stdout}\n${status.stderr}`)) {
    const token = await tokenOf(gh, listed)
    if (token === null) {
      accounts.push({ account: listed, why: "its token failed; sign it in again with gh auth login" })
      continue
    }
    const account = listed === ENV_TOKEN_ACCOUNT ? await tokenLogin(gh, token) : listed
    const answer = await gh(["api", `repos/${store}`], { token })
    if (answer.code !== 0 && !NOT_SEEN.test(String(answer.stderr))) {
      accounts.push({ account, why: `GitHub could not be asked: ${firstLine(answer.stderr) || "no answer"}` })
      continue
    }
    const info = ghJson(answer)
    accounts.push({ account, token, seen: answer.code === 0, push: answer.code === 0 && info?.permissions?.push === true })
  }
  if (accounts.length === 0) return { why: "no gh account is signed in" }
  return { accounts }
}

// Why none of the accounts will do: the first account's trouble, when one had trouble.
const troubleOf = (accounts) => accounts.find((entry) => entry.why !== undefined)?.why

// The signed-in account that can push to `store`, and its token.
async function writerFor(store, gh, identity) {
  const { accounts, why } = await accountsFor(store, gh)
  const writer = accounts?.find((entry) => entry.push && (identity === undefined || sameIdentity(entry.account, identity)))
  if (writer === undefined) throw new Failed("account", `no signed-in GitHub account${identity === undefined ? "" : ` matching ${identity}`} can push to ${store} (${why ?? troubleOf(accounts) ?? "none of them has write access to it"}). Sign in to gh as an account with write access to it (gh auth login), then run this again`)
  if (identity !== undefined) {
    const answer = await gh(["api", "user"], { token: writer.token })
    const me = ghJson(answer)
    if (answer.code !== 0 || typeof me.login !== "string" || !sameIdentity(me.login, identity)) throw new Failed("account", `could not verify the authenticated member as ${identity}; nothing may be adopted with another account${answer.code === 0 ? "" : ` (${firstLine(answer.stderr)})`}`)
  }
  return writer
}

// Whether a GitHub link to the workspace can be made: the clone's origin is a GitHub repository.
async function connectTo(git, origin, { gh, result, identity }) {
  if (origin === null) return undefined
  const { account, token } = await writerFor(origin, gh, identity)
  result.account = account
  const remote = `https://github.com/${origin}.git`
  git.connect({ remote, token, config: route(remote) })
  return (args) => gh(args, { token })
}

// ── The tooling a start records ──────────────────────────────────────────────────────────────────────────────────

const contentOf = async (hub, repo, file, ref) => {
  const answer = await hub(["api", `repos/${repo}/contents/${file}?ref=${encodeURIComponent(ref)}`])
  if (answer.code !== 0) return null
  try {
    const json = JSON.parse(String(answer.stdout))
    return json?.type === "file" ? json : null
  } catch {
    return null
  }
}

// Why the tooling repository a dual-repo start names cannot be installed from as declared, or null when it can.
async function toolingRepoProblem(tooling, gh) {
  const { repo, plugin, marketplace, ref } = tooling
  const { accounts, why } = await accountsFor(repo, gh)
  const reader = accounts?.find((entry) => entry.seen)
  if (reader === undefined) {
    const trouble = why ?? troubleOf(accounts)
    if (trouble !== undefined) return `could not check the tooling repository ${repo} (${trouble})`
    return `the tooling repository ${repo} does not exist, or no signed-in gh account can see it. Create it on GitHub first (private is fine, with read access for the whole team), or correct --tooling-repo, then run start again`
  }
  if (plugin === null) return null
  const hub = (args) => gh(args, { token: reader.token })
  const where = tooling.path === "" ? "" : `${tooling.path}/`
  const manifests = [`${where}plugin.json`, `${where}.claude-plugin/plugin.json`]
  const found = []
  for (const file of manifests) if ((await contentOf(hub, repo, file, ref)) !== null) found.push(file)
  if (found.length === 0) return `${repo} has no plugin at ${where === "" ? "its root" : where} on ${ref}: add ${manifests[0]} (for Copilot through Agency) and ${manifests[1]} (for Claude Code) there, or correct --tooling-path and --tooling-ref, then run start again`
  if (marketplace === null) return null
  const file = await contentOf(hub, repo, ".claude-plugin/marketplace.json", ref)
  let listed = null
  try {
    listed = JSON.parse(Buffer.from(String(file?.content ?? ""), "base64").toString("utf8"))
  } catch {
    listed = null
  }
  const plugins = Array.isArray(listed?.plugins) ? listed.plugins : []
  if (listed?.name !== marketplace || !plugins.some((entry) => entry?.name === plugin)) {
    return `${repo} has no .claude-plugin/marketplace.json on ${ref} named ${marketplace} that lists the plugin ${plugin}: add one, or leave out --tooling-marketplace (Claude Code then has no install command), then run start again`
  }
  return null
}

// ── Landing a change ─────────────────────────────────────────────────────────────────────────────────────────────

// Whether the remote has any commit, and the branch its HEAD names.
function remoteHead(git) {
  const head = git(["ls-remote", "--symref", git.remote, "HEAD"], { network: true })
  if (!head.ok) throw new Failed("fetch", `could not reach origin: ${firstLine(head.stderr)}`)
  return { empty: !/^[0-9a-f]{40,}\s+HEAD$/mu.test(head.stdout), named: /^ref: refs\/heads\/(\S+)\s+HEAD$/mu.exec(head.stdout)?.[1] }
}

const fetchBase = (git, base) => git.must(["fetch", "--quiet", git.remote, `+refs/heads/${base}:refs/remotes/origin/${base}`], "fetch", "", { network: true })

// Runs `args`, which moves the clone's files to origin's `base`, unless a file Git has no copy of is in the way: Git
// writes over an ignored one without a word (#4284).
function moveToBase(git, args, base, stage) {
  // A clone with no commit yet starts from the empty tree.
  const from = git(["rev-parse", "--verify", "--quiet", "HEAD"]).stdout || git.must(["hash-object", "-t", "tree", "--stdin"], stage)
  const inWay = git.inWay(from, `origin/${base}`)
  if (inWay === null) throw new HeldBack(stage, "Git did not say whether the update would replace a file it has no copy of, so nothing was updated", "Run `git status --ignored` in this copy of the workspace and move any file of yours that the team's branch also has out of it")
  const names = inWay.lost.join(", ")
  if (names !== "") throw new HeldBack(stage, `updating this clone would replace ${names}, and Git has no other copy; move what is named here out of this clone first`, `Move ${names} out of this copy of the workspace, because updating it would replace what is there and Git has no other copy`)
  for (const name of inWay.same) {
    const file = path.join(inWay.top, name)
    const stat = lstatSync(file)
    git.adopted.set(file, stat.isSymbolicLink() ? { link: readlinkSync(file) } : { bytes: readFileSync(file), mode: stat.mode })
  }
  git.must(args, stage)
}

// Going back to an older commit deletes a file a newer one had made tracked, even one that was here before the run.
function putBackAdopted(git) {
  for (const [file, { link, bytes, mode }] of git.adopted) {
    if (lstatSync(file, { throwIfNoEntry: false })) continue
    mkdirSync(path.dirname(file), { recursive: true })
    if (link !== undefined) symlinkSync(link, file)
    else writeFileSync(file, bytes, { mode })
  }
}

// Checks the clone can take a write, signs in (`connect`), and brings the clone up to date with origin. Returns how
// the change can land.
async function prepareCheckout(git, connect) {
  if (git(["status", "--porcelain"]).stdout !== "") return { refused: "Commit or stash this clone's uncommitted changes, then run this again: this clone has uncommitted changes" }
  const url = git(["config", "--get", "remote.origin.url"])
  const branch = currentBranch(git)
  if (!url.ok) return { mode: "local", branch }
  const hub = await connect()
  const { empty, named = branch } = remoteHead(git)
  // A repository with no commits yet has no branch for a pull request to merge into.
  if (empty) return { mode: "first", branch: named, hub }
  const base = named
  if (branch !== base) return { refused: `Switch this clone to ${base} first: it is on ${branch ?? "a detached HEAD"}, not the default branch ${base}` }
  fetchBase(git, base)
  // A clone with no commit (a first push GitHub took although its answer was lost) simply takes origin's branch.
  const born = git(["rev-parse", "--verify", "--quiet", "HEAD"]).ok
  if (born && !git(["merge-base", "--is-ancestor", "HEAD", `origin/${base}`]).ok) return { refused: `Push or drop this clone's commits first: it has commits that are not on origin/${base}` }
  moveToBase(git, ["merge", "--quiet", "--ff-only", `origin/${base}`], base, "fetch")
  return { mode: "remote", base, hub }
}

function commitAll(git, paths, message) {
  if (paths.length > 0) git.must(["add", "--", ...paths], "commit")
  git.must(["commit", "--quiet", ...(paths.length === 0 ? ["--allow-empty"] : []), "-m", message], "commit", "the commit was refused (this repository's commit hooks or signing): ")
}

// Puts the clone back on `base` at `ref` (or with no commit at all when `ref` is null), dropping only what this run
// wrote: its files and the folders it made.
function restore(git, base, ref, paths, folders, branch) {
  git(["reset", "--quiet", "--hard"])
  if (branch !== undefined) {
    git(["switch", "--quiet", base])
    git(["branch", "-D", branch])
  }
  if (ref === null) {
    git(["update-ref", "-d", "HEAD"])
    git(["read-tree", "--empty"])
  } else git(["reset", "--quiet", "--hard", ref])
  // The outermost folders first, on their own: Git keeps a folder it is asked to clean together with something inside it.
  const outermost = [...folders].filter((folder) => ![...folders].some((other) => folder.startsWith(`${other}/`)))
  if (outermost.length > 0) git(["clean", "-fdq", "--", ...outermost])
  if (paths.length > 0) git(["clean", "-fdq", "--", ...paths])
  putBackAdopted(git)
}

const ghText = (answer) => String(answer.stdout).trim()
const ghJson = (answer) => {
  try {
    return JSON.parse(ghText(answer))
  } catch {
    return {}
  }
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

// The identities a pull request body names on lines of their own.
const identityLines = (body) => [...String(body).matchAll(new RegExp(`^[ \\t]*${IDENTITY_TRAILER}:[ \\t]*(\\S.*?)[ \\t]*$`, "gmu"))].map((match) => match[1])

/**
 * The open pull request an earlier run of this script left behind, or undefined. Only one that is certainly this
 * run's own work is reused, because it is then merged as it is: opened by `account`, from a branch in this repository
 * (not a fork) named by `branch`, aimed at `base`, naming `identity` on a line of its own when one is given, and
 * changing exactly `paths`. Anyone else's pull request is left alone.
 */
async function openPullRequest(hub, origin, { account, base, branch, identity, paths }) {
  const answer = await hub(["pr", "list", "--repo", origin, "--state", "open", "--author", account, "--json", "url,headRefName,body,author,isCrossRepository,baseRefName,files", "--limit", "100"])
  if (answer.code !== 0) throw new Failed("pull_request", `could not list the open pull requests: ${firstLine(answer.stderr)}`)
  const list = ghJson(answer)
  const wanted = [...paths].sort().join("\n")
  const filesOf = (pr) => (Array.isArray(pr?.files) ? pr.files.map((file) => String(file?.path)).sort().join("\n") : null)
  const found = (Array.isArray(list) ? list : []).find(
    (pr) =>
      sameIdentity(pr?.author?.login, account) &&
      pr?.isCrossRepository === false &&
      pr?.baseRefName === base &&
      branch.test(String(pr?.headRefName)) &&
      (identity === undefined || identityLines(pr?.body).some((named) => sameIdentity(named, identity))) &&
      filesOf(pr) === wanted,
  )
  return found === undefined ? undefined : { url: found.url, branch: found.headRefName }
}

// The commit origin's branch `name` points at, or "" when origin has no such branch.
function remoteBranch(git, name) {
  const seen = git(["ls-remote", "--heads", git.remote, `refs/heads/${name}`], { network: true })
  if (!seen.ok) throw new Failed("fetch", `could not reach origin: ${firstLine(seen.stderr)}`)
  return seen.stdout.split(/\s/u)[0]
}

// A branch name `prefix<stamp>` that no branch on origin has yet, counting the stamp up from `stamp`.
function freeBranch(git, prefix, stamp) {
  for (let next = stamp; ; next += 1) {
    const name = `${prefix}${next.toString(36)}`
    if (remoteBranch(git, name) === "") return name
  }
}

const MERGE_METHODS = [
  ["--squash", "squashMergeAllowed"],
  ["--merge", "mergeCommitAllowed"],
  ["--rebase", "rebaseMergeAllowed"],
]

// The `gh pr merge` flag for a merge method `origin` allows: squash first, then a merge commit, then rebase.
async function mergeMethod(hub, origin) {
  const answer = await hub(["repo", "view", origin, "--json", MERGE_METHODS.map(([, field]) => field).join(",")])
  if (answer.code !== 0) throw new Failed("pull_request", `could not read which merge methods ${origin} allows: ${firstLine(answer.stderr)}`)
  const allowed = ghJson(answer)
  const method = MERGE_METHODS.find(([, field]) => allowed[field] === true)
  if (method === undefined) throw new Failed("pull_request", `${origin} allows no merge method gh can use (squash, merge commit or rebase)`)
  return method[0]
}

// The `gh pr merge` arguments that give the commit an explicit message: "<title> (#n)" and the body without credit
// lines. GitHub's default message copies the branch commits' co-author trailers, which a rule on the default branch
// can reject. A squash keeps the one line it accepts, when `committed`, the message of the commit being squashed, has it.
// A rebase merge has no message.
function mergeMessage(method, url, title, body, committed) {
  if (method === "--rebase") return []
  const clean = method === "--squash" && hasCloudLine(committed) ? withCloudLine(body) : withoutAiCredit(body)
  return ["--subject", `${title} (#${url.split("/").pop()})`, "--body", clean]
}

// Commits what `write` writes and pushes it to the default branch; when the branch moved, rebuilds on it and pushes
// again. `write` returns the paths it wrote, or null when the default branch needs nothing from it.
async function landByPush({ git, base, write, message, created }) {
  const start = git(["rev-parse", "HEAD"]).stdout
  let paths = []
  try {
    let refusal
    for (let attempt = 1; attempt <= PUSH_TRIES; attempt += 1) {
      if (attempt > 1) {
        fetchBase(git, base)
        moveToBase(git, ["reset", "--quiet", "--hard", `origin/${base}`], base, "reset")
      }
      paths = write()
      if (paths === null) return { unchanged: true }
      commitAll(git, paths, message)
      refusal = git.push(base)
      if (refusal === null) return { commit: git(["rev-parse", "HEAD"]).stdout }
    }
    throw new Failed("push", refusal)
  } catch (error) {
    restore(git, base, start, paths, created)
    throw error
  }
}

// Whether the default branch publishes only through pull requests: it carries a .desk/publication.json (one this
// reader cannot parse counts too, the safe side). A push to such a branch is refused by the team's own guard.
function pullRequestOnly(git, base) {
  const read = git(["show", `origin/${base}:.desk/publication.json`])
  if (!read.ok) return false
  try {
    return JSON.parse(read.stdout)?.mode === "pull-request"
  } catch {
    return true
  }
}

const prView = async (hub, url) => ghJson(await hub(["pr", "view", url, "--json", "state,mergeable,mergeStateStatus,mergeCommit"]))

/**
 * Lands what `write` writes through a pull request merged at once, the shared-path protocol, or reuses the open pull
 * request `reuse` names. `write` returns the paths it wrote, or null when the default branch already has what it
 * would add; it throws a Failed when a teammate's change makes the write wrong. On a conflict it runs again on the new
 * default branch; a rebuild with nothing left to add, or that fails, closes the pull request.
 */
async function landByPullRequest({ git, base, origin, write, message, body, commitMessage = message, prefix, stamp, hub, wait, result, reuse, created, validate }) {
  if (origin === null) throw new Failed("pull_request", "this workspace's shared writes land through a GitHub pull request, and this clone's origin is not on GitHub")
  const start = git(["rev-parse", "HEAD"]).stdout
  const method = await mergeMethod(hub, origin)
  const name = reuse?.branch ?? freeBranch(git, prefix, stamp)
  // A previous switch may have left a local branch with work that must never go into the reused PR.
  let local = name
  for (let n = 1; reuse && git(["show-ref", "--verify", "--quiet", `refs/heads/${local}`]).ok; n += 1) local = `${name}-retry-${n}`
  let paths = []
  let pushed = false
  const unpush = () => git(["push", "--quiet", git.remote, "--delete", name], { network: true })
  const back = async (pushedTip) => {
    const args = ["switch", "--quiet", "--no-overwrite-ignore", base]
    try {
      git.must(args, "branch")
    } catch (error) {
      if (!error.message.includes("index.lock")) throw error
      await wait(250)
      git.must(args, "branch")
    }
    // A writer can commit on this branch while we wait for the index. Only remove our own tip.
    if (pushedTip) git(["update-ref", "-d", `refs/heads/${local}`, pushedTip])
    else git(["branch", "-D", local])
    putBackAdopted(git)
  }
  // The pull request has nothing left to do: close it and its branch.
  const abandon = async (why) => {
    await hub(["pr", "close", result.pr, "--comment", why])
    unpush()
    delete result.pr
  }
  // The commit this run pushed for the pull request: what the default branch must hold once it merged.
  let ours = null
  // Builds the change again from `write` on the default branch as GitHub has it now and force-pushes it to the pull
  // request's branch, leased to what that branch holds now, so the pull request carries exactly this run's commit
  // whatever was pushed onto it before. False when the default branch already has the change: the pull request closes.
  const rebuild = async () => {
    fetchBase(git, base)
    moveToBase(git, ["reset", "--quiet", "--hard", `origin/${base}`], base, "reset")
    let rebuilt
    try {
      rebuilt = write()
    } catch (error) {
      await abandon(`Closed by Crew's crew.js: ${error.message}.`)
      throw error
    }
    if (rebuilt === null) {
      await abandon("Closed by Crew's crew.js: the default branch already has this change.")
      await back()
      return false
    }
    paths = rebuilt
    commitAll(git, paths, commitMessage)
    const lease = remoteBranch(git, name)
    git.mustPush(name, [`--force-with-lease=refs/heads/${name}:${lease}`])
    pushed = true
    ours = git(["rev-parse", "HEAD"]).stdout
    return true
  }
  let state = {}
  let refusal = ""
  // Switching back from the desk PR can carry someone else's edits with it. Don't commit or reset them in the row PR.
  if (result.deskPr && git.must(["status", "--porcelain"], "roster") !== "") throw new Failed("roster", "this clone has new edits; stash them before joining and restore them afterwards")
  try {
    git.must(["switch", "--quiet", "-c", local], "branch")
    if (reuse === undefined) {
      paths = write()
      if (paths === null) {
        await back()
        return { unchanged: true }
      }
      commitAll(git, paths, commitMessage)
      git.mustPush(name)
      pushed = true
      ours = git(["rev-parse", "HEAD"]).stdout
      const opened = await hub(["pr", "create", "--repo", origin, "--base", base, "--head", name, "--title", message, "--body", body])
      const url = ghText(opened).split("\n").pop()
      if (opened.code !== 0 || !/^https:\/\/github\.com\//u.test(url)) throw new Failed("pull_request", `could not open the pull request: ${firstLine(opened.stderr)}`)
      result.pr = url
    } else {
      // An earlier run's own pull request: merged only once it holds this run's write, never as it stands.
      result.pr = reuse.url
      result.reused = true
      if (!(await rebuild())) return { unchanged: true }
    }
    for (let attempt = 1; ; attempt += 1) {
      if (validate !== undefined) {
        fetchBase(git, base)
        validate(`origin/${base}`)
      }
      const answer = await hub(["pr", "merge", result.pr, method, ...mergeMessage(method, result.pr, message, body, git.must(["show", "--no-patch", "--format=%B", ours], "pull_request"))])
      refusal = answer.code === 0 ? "" : firstLine(answer.stderr)
      state = await prView(hub, result.pr)
      // A merge command that succeeded may only have queued the pull request: only GitHub's own state says it merged.
      for (let poll = 0; answer.code === 0 && state.state !== "MERGED" && poll < MERGE_POLLS; poll += 1) {
        await wait(2000)
        state = await prView(hub, result.pr)
      }
      if (state.state === "MERGED" || answer.code === 0 || attempt === MERGE_TRIES) {
        if (state.state !== "MERGED" && answer.code === 0) state = { ...state, mergeStateStatus: "QUEUED" }
        break
      }
      if (state.mergeable === "CONFLICTING" || state.mergeStateStatus === "BEHIND") {
        // A teammate changed the default branch first: build the change again on top of theirs, checked again.
        if (!(await rebuild())) return { unchanged: true }
      } else if (state.mergeable === "UNKNOWN") await wait(2000)
      else break
    }
  } catch (error) {
    if (pushed && result.pr === undefined) unpush()
    restore(git, base, start, paths, created, currentBranch(git) === base ? undefined : local)
    throw error
  }

  // GitHub has answered. A local switch can't change that answer, and rollback could discard a concurrent edit.
  const open = state.state === "MERGED" ? null : { open: state.mergeStateStatus ?? "unknown", refusal }
  const commit = state.mergeCommit?.oid ?? null
  try {
    if (open) result.branch = name
    else unpush()
    await back(ours)
    if (open) return open
    const fetched = git(["fetch", "--quiet", git.remote, `+refs/heads/${base}:refs/remotes/origin/${base}`], { network: true })
    if (!fetched.ok) {
      return { commit, unfetched: firstLine(fetched.stderr) || "git fetch failed", first: "Put right what stopped Git from downloading the merged change, such as a lost connection or a locked file: `reason` has Git's own words" }
    }
    moveToBase(git, ["merge", "--quiet", "--ff-only", `origin/${base}`], base, "fetch")
    return { commit: commit ?? git(["rev-parse", "HEAD"]).stdout, ours }
  } catch (error) {
    if (open || error.stage === "branch") {
      const fix = error.message.includes("index.lock") ? "Wait for Git to finish. If index.lock remains, have its owner verify it's stale before moving it aside" : `Fix what stopped Git switching branches (${error.message})`
      const first = `${fix}. Stash any edits in this clone, then run \`git switch --no-overwrite-ignore ${shellQuote(base)}\``
      if (open) return { ...open, first }
      return { commit, unfetched: error.message, first, branch: local }
    }
    return { commit, unfetched: error.message, first: error.first ?? `Fix what stopped Git from updating this copy of the workspace (${error.message})` }
  }
}

// A step before the run's first write. An earlier run's change may be on GitHub already, so a failure here can't say that it isn't.
async function beforeWriting(step) {
  try {
    return await step()
  } catch (error) {
    error.wroteNothing = true
    throw error
  }
}

function failedResult(result, error, extra = "") {
  if (!(error instanceof Failed)) throw error
  let effect = "Not in effect: the shared write"
  if (error.wroteNothing) effect = "This run sent nothing to GitHub: it"
  else if (result.deskPr) effect = `Not joined yet: GitHub merged ${result.deskPr}, so ${result.desk}/ is in, but the roster row`
  const open = result.pr ? ` The pull request ${result.pr} is open.` : ""
  return { ...result, state: "failed", stage: error.stage, reason: error.message, message: `Fix what the parentheses name, then run the same command again. ${effect} stopped at ${error.stage} (${error.message}).${open}${extra}` }
}

// GitHub reports the pull request merged, yet the default branch, read back, does not hold `missing` (`what`, in plain
// words); `next` is the person's next step.
const notConfirmed = (result, base, missing, what, next) => ({ ...result, state: "failed", stage: "verify", reason: `${base} does not hold ${missing.join(", ")}`, message: `Check what the team's ${base} branch holds, then run the same command again. Not confirmed: GitHub says the pull request ${result.pr} merged, but that branch does not have ${what}. ${next}` })

// GitHub merged the pull request, and this clone could not fetch the default branch to read it back, or could not be
// updated. After what stopped it (`first`), the next step is a rerun (`again`), which looks for files in the way before it updates
// the clone: `git pull` would replace one without a word. Git's own words go in `reason`, not in the message a person reads.
const unconfirmedResult = (result, landed, state, done, next, again = "run the same command again") => {
  let lead = `${landed.first}. Then ${again} to update this copy without replacing a file of yours.`
  let why = "This computer's copy was left as it was."
  if (result.stage === "verify") {
    lead = `Fix what stopped the local check (${landed.unfetched}), then check the roster and desk before continuing.`
    why = "This computer could not verify the join."
  } else if (landed.branch) {
    const review = result.adoption ? " If the desk changed, review a fresh join preview and confirm --adopt-existing again." : ""
    lead = `${landed.first}. Once that succeeds, run the same command again to update this copy.${review} Restore any stashed edits afterwards.`
    why = `This clone could not switch back from ${landed.branch}.`
  }
  return { ...result, state, confirmed: false, commit: landed.commit, reason: landed.unfetched, message: `${lead} ${done}: GitHub merged the pull request ${result.pr}, so the change is in effect. ${why} ${next}`.trimEnd() }
}

// The desk's own pull request merged, and this clone couldn't take it in, so the run stopped before the roster row: the
// person isn't on the roster yet. The rerun updates the clone itself, with the look for files in the way; an adopter's reviewed inventory is then out of date.
const rowMissingResult = (result, landed, desk, again) => ({ ...result, state: "failed", stage: "fetch", confirmed: false, commit: landed.commit, reason: landed.unfetched, message: `${landed.first}. Then ${again} to add the roster row. Not joined yet: GitHub merged the pull request ${result.pr}, so ${desk}/ is in, but this computer's copy was left as it was, so the roster row was not added.` })

// A pull request left open, with GitHub's reason in plain words and the next step.
function openResult(result, landed, base, lead) {
  const reasons = {
    QUEUED: "it is queued to merge, and takes effect when GitHub merges it",
    BLOCKED: `GitHub's rules for ${base} block merging it (a required review, a required check or a merge restriction). Someone allowed to merge into ${base} merges it; for Crew's writes to land at once, the team lets its members merge Crew's crew/ pull requests`,
  }
  const why = reasons[landed.open] ?? `GitHub reports ${landed.open}`
  const said = landed.refusal ? ` GitHub said: ${landed.refusal.replace(/\.$/u, "")}.` : ""
  const first = landed.first ? `${landed.first}. Restore any stashed edits after the retry. ` : ""
  return { ...result, state: "pr_open", reason: landed.open, message: `${first}Run the same command again to retry the merge, or merge the pull request ${result.pr} yourself. ${lead}the pull request ${result.pr} is open on branch ${result.branch} and has not merged: ${why}.${said} Running the same command again reuses this pull request and tries to merge it again; it never opens a second one.` }
}

// ── start ────────────────────────────────────────────────────────────────────────────────────────────────────────

function declarationFor({ tooling }) {
  const declaration = { schema_version: 1 }
  const given = Object.fromEntries(Object.entries(tooling ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== ""))
  if (Object.keys(given).length > 0) declaration.tooling = given
  return declaration
}

// A clone that already holds a Crew workspace whose origin has no commits: a start whose first push never happened.
// A rerun pushes it; any other Crew workspace has nothing to start.
const alreadyCrew = (action, top) => ({ action, state: "already_crew", repo: top, changes: [], message: "This repository is already a Crew workspace; nothing to change. Teammates join it with crew:join-crew." })

async function finishStart({ action, top, git, apply, connect, result, origin }) {
  const already = alreadyCrew(action, top)
  // A clone that ever fetched a commit from its origin has a remote-tracking branch: that origin is not empty.
  const fetched = git(["for-each-ref", "--count=1", "refs/remotes/origin/"]).stdout !== ""
  if (fetched || !git(["config", "--get", "remote.origin.url"]).ok) return already
  try {
    const { empty, named = currentBranch(git) } = await beforeWriting(async () => {
      await connect()
      return remoteHead(git)
    })
    if (!empty) {
      // Origin has commits: this start is on GitHub only if origin's branch holds it. Fetched without a
      // remote-tracking branch, so a rerun asks again.
      await beforeWriting(() => git.must(["fetch", "--quiet", git.remote, `refs/heads/${named}`], "fetch", "could not fetch from origin: ", { network: true }))
      if (git(["merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"]).ok) return already
      return { ...result, state: "refused", changes: [], message: `Create the GitHub repository empty and run start again, or clone it and run start in that clone. Nothing was pushed: this clone holds a Crew workspace that is not on GitHub, and ${origin}'s ${named} already has commits this clone does not share (GitHub's "Add a README" option makes one).` }
    }
    if (!apply) return { ...result, state: "plan", changes: [], message: `Plan only: nothing was written. This clone already holds a Crew workspace that is not on GitHub yet: its origin has no commits. Run again with --apply to push it to ${named}.` }
    git.mustPush(named)
    return { ...result, state: "published", changes: [], commit: git(["rev-parse", "HEAD"]).stdout, message: `Started: this clone's Crew workspace, which was not on GitHub yet, is pushed to ${named}. Teammates join it with crew:join-crew.` }
  } catch (error) {
    return failedResult(result, error)
  }
}

/**
 * startWorkspace({ repo, apply?, tooling?, founder?: { alias, identity }, team? }) -> { state, changes, ... }
 *
 * Adds Crew's shape to a new or existing repository; `tooling.repo` makes it dual-repo, and that repository must exist
 * and hold what is declared. `state`: "plan" (nothing written), "published" (landed on the default branch),
 * "committed" (a clone with no origin), "pr_open", "already_crew", "not_git", "refused" (before any write) or "failed" (with
 * `stage`; the clone is put back as it was).
 */
export async function startWorkspace({ repo, apply = false, tooling, founder, team, spawnGit = spawnSync, gh = personGh(), wait = sleep, now = Date.now }) {
  const action = "start"
  const refuse = (message) => ({ action, state: "refused", repo, message: `${message}. Nothing was written.` })
  const top = toplevel(repo, spawnGit)
  if (top === null) return { action, state: "not_git", repo, message: notGit(repo) }
  const { git, origin, base, hasOrigin } = workspaceFacts(top, spawnGit)
  const declaration = declarationFor({ tooling })
  const parsed = parseCrewConfig(JSON.stringify(declaration))
  const result = { action, repo: top, setup: parsed.setup, declaration: { tooling: parsed.tooling } }
  const connect = () => connectTo(git, origin, { gh, result })
  const workspace = workspaceForActions(top, git)
  if (workspace.crew) return finishStart({ action, top, git, apply, connect, result, origin })
  if (workspace.problem) return refuse(workspace.problem)
  if (parsed.problems.length > 0) return refuse(parsed.problems.join("; "))
  if (founder !== undefined) {
    const problem = aliasProblem(founder.alias)
    if (problem !== null) return refuse(problem)
    if (!validIdentity(founder.identity)) return refuse(`Pass a valid identity: ${JSON.stringify(founder.identity)} is not one`)
  }

  // Every file Crew adds, by repository-relative path.
  const files = {}
  let tree
  const refreshPaths = () => {
    tree = gitTree(git)
    for (const [dir, content] of [[FACTS, HOME_README.facts], [DECISIONS, HOME_README.decisions], [MEETINGS, HOME_README.meetings]]) {
      if (holds(git, tree, dir.slice(0, -1))) delete files[`${dir}README.md`]
      else files[`${dir}README.md`] = content
    }
  }
  try {
    refreshPaths()
  } catch (error) {
    return failedResult(result, error)
  }
  if (rootName(top, "README.md") === null) files["README.md"] = startReadme(team ?? path.basename(top))
  files[CONFIG] = `${JSON.stringify(declaration, null, 2)}\n`
  for (const [rel, content] of Object.entries(TEMPLATE_FILES)) files[`${TEMPLATE}${rel}`] = content
  if (founder !== undefined) {
    for (const [rel, content] of Object.entries(TEMPLATE_FILES)) files[`${deskOf(founder.alias)}/${rel}`] = render(content, founder)
  }
  const agentsAtPlan = rootName(top, "AGENTS.md")
  // What is in the way of Crew's files: one already there, or a file or link where its folder has to be.
  const entryAt = (folder) => tree.entries.get(tree.fold(folder))
  const elsewhere = (folder) => entryAt(folder)?.mode === SUBMODULE || (exists(top, folder) && !lstatSync(path.join(top, ...folder.split("/"))).isDirectory())
  const blocker = (rel) => parents(rel).find(elsewhere) ?? (present(top, rel) ? rel : undefined)
  const inPlace = () => [...new Set([...Object.keys(files), ROSTER].map(blocker).filter(Boolean))].sort()
  const conflicts = inPlace()
  const wanted = () => [rootName(top, "AGENTS.md") ?? "AGENTS.md", ROSTER, ...Object.keys(files)]
  // A fetch can lift an ignore rule, but that doesn't make personal notes ours to publish.
  const protectNotes = apply && hasOrigin && agentsAtPlan && ignoredProblem(git, [agentsAtPlan])
  if (!apply || !hasOrigin || protectNotes || conflicts.length) {
    // Git refuses to check a path through a link or submodule. Name that obstacle below instead.
    const candidates = wanted().filter((rel) => !parents(rel).some(elsewhere))
    const ignored = ignoredProblem(git, candidates, hasOrigin ? previewAdvice : "")
    if (ignored) return refuse(ignored)
  }
  const linked = conflicts.filter((name) => [FACTS, DECISIONS, MEETINGS].some((dir) => dir.startsWith(`${name}/`)) && ([LINK, SUBMODULE].includes(entryAt(name)?.mode) || lstatSync(path.join(top, ...name.split("/"))).isSymbolicLink()))
  const named = (names) => names.map((name) => entryAt(name)?.name ?? name).join(", ")
  // Its advice names no command: updating a submodule replaces files Git ignores in it without a word.
  if (conflicts.length > 0) return refuse(`Move ${named(conflicts)} out of the way and run start again: it already exists, and starting a crew never overwrites a file${linked.length === 0 ? "" : `. As a link or submodule, ${named(linked)} can stay once ${[FACTS, DECISIONS, MEETINGS].join(", ")} are committed where it leads and fetched to this computer. Updating a submodule can replace files that Git ignores in it, so copy those first`}`)
  const agentsProblem = (name) => {
    if (name && (!lstatSync(path.join(top, name)).isFile() || entryAt(name)?.mode === LINK)) {
      return `Restore ${name} as a regular file and run start again: Crew cannot append instructions through a link or directory`
    }
    return null
  }
  const obstacle = agentsProblem(agentsAtPlan)
  if (obstacle) return { ...refuse(obstacle), code: "crew_instructions_not_regular" }

  // Where the team's plugin is: the tooling repository must hold what is declared; a monorepo's plugin must be there.
  let plugin = parsed.tooling
  if (parsed.setup === "dual-repo") {
    const problem = await toolingRepoProblem(parsed.tooling, gh)
    if (problem !== null) return refuse(problem)
  } else if (plugin !== null) {
    if (plugin.plugin !== null && !hasManifest(path.join(top, ...plugin.path.split("/")))) return refuse(`Add the plugin there first, or correct --tooling-path: ${plugin.path}/ in this repository has no plugin.json or .claude-plugin/plugin.json`)
  } else {
    plugin = inRepoPlugin(top, base)
    if (plugin?.several) return refuse(`Name the team's plugin with --tooling-path plugins/<name> --tooling-plugin <name>: this repository has several plugins in plugins/ (${plugin.several.join(", ")})`)
  }

  const planned = (agents) => [{ path: agents ?? "AGENTS.md", change: agents === null ? "add" : "append" }, { path: ROSTER, change: "add" }, ...Object.keys(files).map((rel) => ({ path: rel, change: "add" }))]
    .sort((a, b) => (a.path < b.path ? -1 : 1))
  const changes = planned(agentsAtPlan)
  const shape = parsed.setup === "dual-repo" ? SHAPE : [...SHAPE, "plugins/"]
  const outside = teamContent(tracked(git)).filter((entry) => entry.endsWith("/") && !shape.includes(entry))
  Object.assign(result, { changes, outside })
  if (!apply) {
    const added = changes.filter((change) => change.change === "add").length
    const appended = agentsAtPlan === null ? "" : ` and appends a section to ${agentsAtPlan}`
    const loose = outside.length > 0 ? ` These top-level folders are outside Crew's shape, and nothing in them is moved: ${outside.join(", ")}. Move their content into the shape with the team afterwards.` : ""
    return { ...result, state: "plan", message: `Plan only: nothing was written. Starting a ${parsed.setup} crew adds ${plural(added, "file")}${appended}.${loose} Run again with --apply to make the change.` }
  }

  const created = new Set()
  const section = (eol) => withEol(crewSection({ tooling: plugin, outside }), eol)
  let written = {}
  const write = () => {
    // Rebuilt on a newer default branch, the change still never overwrites a file a teammate added meanwhile, and
    // appends to an AGENTS.md a teammate added rather than replacing it.
    const currentLayout = workspaceForActions(top, git)
    if (currentLayout.problem) throw new Failed("rebuild", currentLayout.problem)
    refreshPaths()
    const appeared = inPlace()
    if (appeared.length > 0) throw new Failed("rebuild", `${appeared.join(", ")} appeared on the default branch meanwhile, and starting a crew never overwrites a file`)
    const agents = rootName(top, "AGENTS.md")
    result.changes = planned(agents)
    const problem = agentsProblem(agents)
    if (problem) throw new Failed("rebuild", problem)
    const current = agents === null ? startAgents() : readFileSync(path.join(top, agents), "utf8")
    const eol = eolOf(current)
    const separator = current.endsWith("\n") ? eol : `${eol}${eol}`
    const roster = founder === undefined ? rosterFile() : withRosterRow(null, { ...founder, origin })
    written = { ...files, [agents ?? "AGENTS.md"]: `${current}${separator}${section(eol)}`, [ROSTER]: roster }
    writeFiles(top, git, written, created)
    return Object.keys(written).sort()
  }
  // What the fetched default branch lacks of this run's commit `ours`: every file the start wrote, compared as Git
  // stores it (a clone that converts line endings shows other bytes than GitHub holds).
  const blob = (ref, rel) => git(["rev-parse", "--verify", "--quiet", `${ref}:${rel}`]).stdout
  const notHeld = (ours, held) =>
    Object.keys(written)
      .sort()
      .flatMap((rel) => {
        const there = blob(held, rel)
        if (there === "") return [rel]
        return there === blob(ours, rel) ? [] : [`${rel} as this run wrote it`]
      })
  const message = "Crew: start this Crew workspace"
  try {
    const checkout = await beforeWriting(() => prepareCheckout(git, connect))
    if (checkout.refused) return refuse(checkout.refused)
    // Brought up to date, the clone may show the workspace is already on GitHub (a start whose answer was lost).
    if (checkout.mode === "remote" && workspaceForActions(top, git).crew) return alreadyCrew(action, top)
    if (hasOrigin) refreshPaths()
    const ignored = hasOrigin ? ignoredProblem(git, wanted()) : null
    if (ignored !== null) return refuse(ignored)
    if (checkout.mode === "local" || checkout.mode === "first") {
      // No pull request is possible: commit here, and push to an empty repository. A failure takes the commit back.
      const before = git(["rev-parse", "--verify", "--quiet", "HEAD"])
      let paths = []
      try {
        paths = write()
        commitAll(git, paths, message)
        if (checkout.mode === "first") git.mustPush(checkout.branch)
      } catch (error) {
        restore(git, checkout.branch, before.ok ? before.stdout : null, paths, created)
        throw error
      }
      const commit = git(["rev-parse", "HEAD"]).stdout
      if (checkout.mode === "local") return { ...result, state: "committed", commit, message: `Started: committed on ${checkout.branch}. This clone has no origin, so nothing was pushed; add the team's GitHub repository as origin, then run start again to push it.` }
      return { ...result, state: "published", commit, message: `Started: this repository is now a ${parsed.setup} Crew workspace. The repository had no commits for a pull request to merge into, so the first commit was pushed straight to ${checkout.branch}. Teammates join it with crew:join-crew.` }
    }
    const reuse = origin === null ? undefined : await openPullRequest(checkout.hub, origin, { account: result.account, base: checkout.base, branch: /^crew\/start-[0-9a-z]+$/u, paths: wanted() })
    const body = `${message}.\n\nOpened by Crew's crew.js. It is merged at once: a pull request to a shared path here serializes concurrent writes and is not a review.`
    const landed = await landByPullRequest({ git, base: checkout.base, origin, write, message, body, prefix: "crew/start-", stamp: now(), hub: checkout.hub, wait, result, reuse, created })
    if (landed.open !== undefined) return openResult(result, landed, checkout.base, "Not in effect yet: ")
    const next = "Teammates join it with crew:join-crew."
    if (landed.unfetched !== undefined) return unconfirmedResult(result, landed, "published", "Started", next)
    const missing = notHeld(landed.ours, `origin/${checkout.base}`)
    if (missing.length > 0) return notConfirmed(result, checkout.base, missing, "what this start wrote", "Someone may have changed it since.")
    return { ...result, state: "published", commit: landed.commit, message: `Started: this repository is now a ${parsed.setup} Crew workspace. The change merged in ${result.pr}. ${next}` }
  } catch (error) {
    return failedResult(result, error)
  }
}

// ── join ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function shallowHistory(git) {
  const shallow = git.must(["rev-parse", "--is-shallow-repository"], "history", "could not verify whether ownership history is complete: ")
  if (shallow !== "true" && shallow !== "false") throw new Failed("history", "Git did not report whether ownership history is complete; no desk or registry changes can be made")
  return shallow === "true"
}

function requireCompleteHistory(git) {
  if (shallowHistory(git)) throw new Failed("history", "ownership history is incomplete; no claim can be inferred from this shallow history")
}

// Who claimed a desk, from file-addition commits and desk-scoped adoption checkpoints.
function deskOwners(git, desk, ref = "HEAD") {
  requireCompleteHistory(git)
  const log = git.must(["log", ref, "--diff-filter=A", "--format=%B", "--", `${desk}/`], "verify", "could not verify existing desk claims: ")
  return [...identityLines(log), ...adoptionClaims(git, desk, ref).flat()]
}

// A complete folder needs an empty adoption checkpoint, which a path-filtered log would omit.
function adoptionClaims(git, desk, ref = "HEAD") {
  requireCompleteHistory(git)
  const log = git.must(["log", ref, "--format=%B%x00", "--extended-regexp", `--grep=^${ADOPTION_TRAILER}: ${escaped(desk)}$`], "verify", "could not verify adoption checkpoints: ")
  return log.split("\0").filter((body) => body.trim() !== "").map(identityLines)
}

const recordedAdoption = (git, desk) => adoptionClaims(git, desk).length > 0

function adoptionOwnershipProblem(git, desk, identity, ref = "HEAD") {
  if (adoptionClaims(git, desk, ref).some((owners) => owners.length !== 1)) return `${desk}/ has an unverifiable pending adoption claim; reconcile that claim first`
  const other = deskOwners(git, desk, ref).find((owner) => !sameIdentity(owner, identity))
  return other === undefined ? null : `${desk}/ has a pending claim for ${other}; reconcile that claim first`
}

// Why `desk`, already on the default branch with no roster row, is not this identity's to resume; or null.
function deskClaimProblem(git, desk, identity) {
  if (recordedAdoption(git, desk)) return `${desk}/ has an unfinished explicit adoption; review a fresh inventory and continue with --adopt-existing`
  const owners = deskOwners(git, desk)
  if (owners.some((owner) => sameIdentity(owner, identity))) return null
  if (owners.length > 0) return `${desk}/ is already on the default branch, added for ${owners[0]}, whose roster row has not landed; choose another alias`
  return `${desk}/ is already on the default branch with no roster row, and nothing records whose it is; choose another alias`
}

function adoptionReservationProblem(roster, desk, identity) {
  const table = markdownTables(roster).find((candidate) => candidate.header.includes("alias") && candidate.header.includes("identity"))
  const alias = desk.slice("desks/".length)
  for (const cells of table?.rows ?? []) {
    const owner = cells[table.header.indexOf("identity")] ?? ""
    const registered = cells[table.header.indexOf("alias")] ?? ""
    if (registered === alias && sameIdentity(owner, identity)) continue
    if (registered === alias) return `the alias ${alias} belongs to ${owner}; reconcile that reservation first`
    if (sameIdentity(owner, identity)) return `${identity} is already registered as ${registered}; use the registered alias rather than add another row`
    for (const field of ["path", "write_subtree"]) {
      const value = cells[table.header.indexOf(field)] ?? ""
      const reserved = value === "" ? "" : path.posix.normalize(value.replaceAll("\\", "/")).replace(/\/+$/u, "")
      if (reserved !== "" && (reserved === desk || reserved.startsWith(`${desk}/`) || desk.startsWith(`${reserved}/`))) return `${desk}/ overlaps a registered path for ${owner || "another member"}; reconcile that reservation first`
    }
  }
  return null
}

// Adoption is explicit authority over a reviewed tree, not an inference from who authored a document.
function adoptionProblem(top, git, desk, identity, expected) {
  if ((exists(top, "_meta") && !lstatSync(path.join(top, "_meta")).isDirectory()) ||
    (exists(top, ROSTER) && !lstatSync(path.join(top, ...ROSTER.split("/"))).isFile())) return "the registry must use a regular directory and file; adoption never follows registry links"
  const roster = exists(top, ROSTER) ? readFileSync(path.join(top, ...ROSTER.split("/")), "utf8") : ""
  const reservation = adoptionReservationProblem(roster, desk, identity)
  if (reservation !== null) return reservation
  const ownership = adoptionOwnershipProblem(git, desk, identity)
  if (ownership !== null) return ownership
  if (git(["status", "--porcelain"]).stdout !== "") return "this clone has uncommitted changes; preserve and commit them before previewing adoption"
  for (const root of [desk, TEMPLATE.replace(/\/$/u, "")]) {
    const parts = root.split("/")
    for (let i = 1; i <= parts.length; i += 1) {
      const rel = parts.slice(0, i).join("/")
      if (!exists(top, rel) || !lstatSync(path.join(top, ...rel.split("/"))).isDirectory()) return `${rel} is not a regular directory; adoption never follows links`
    }
    for (const rel of listFiles(path.join(top, ...parts))) {
      if (!lstatSync(path.join(top, ...parts, ...rel.split("/"))).isFile()) return `${root}/${rel} is not a regular file; adoption never follows links`
    }
    const untracked = git(["ls-files", "--others", "--exclude-standard", "--", `${root}/`]).stdout !== "" ||
      git(["ls-files", "--others", "--ignored", "--exclude-standard", "--", `${root}/`]).stdout !== ""
    if (untracked) return `${root}/ has untracked or ignored files outside the reviewed commit; preserve them and reconcile the inventory before adoption`
  }
  for (const [root, tree] of Object.entries(expected)) {
    if (tree === "" || git(["rev-parse", "--verify", `HEAD:${root}`]).stdout !== tree) return `${root}/ changed since the adoption preview; preview again and confirm the new contents`
  }
  for (const rel of listFiles(path.join(top, ...TEMPLATE.split("/")))) {
    const target = `${desk}/${rel}`
    if (exists(top, target) && !lstatSync(path.join(top, ...target.split("/"))).isFile()) return `${target} collides with a template file; preserve both and reconcile it before adoption`
    const parts = target.split("/")
    for (let i = 2; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join("/")
      if (exists(top, parent) && !lstatSync(path.join(top, ...parts.slice(0, i))).isDirectory()) return `${parent} collides with a template directory; preserve both and reconcile it before adoption`
    }
  }
  return null
}

/**
 * joinWorkspace({ repo, identity, alias, adoptExisting?: reviewed commit, apply? }) -> { state, ... }
 *
 * `state`: "plan", "joined", "member" (the identity already has a row; nothing written), "pr_open" (the desk is pushed
 * and the roster row waits in an open pull request), "not_crew", "refused" or "failed" (with `stage`).
 */
export async function joinWorkspace({ repo, identity, alias, adoptExisting, apply = false, spawnGit = spawnSync, gh = personGh(), wait = sleep, now = Date.now }) {
  const refuse = (message, adoption) => ({ action: "join", state: "refused", repo, identity, alias, ...(adoption === undefined ? {} : { adoption }), message: `${message}. Nothing was written.` })
  const status = await crewStatus({ repo, identity, spawnGit })
  if (status.state !== "crew") return { action: "join", ...status }
  if (!validIdentity(identity)) return refuse("Pass an identity, the stable account login this member signs in with, with no | or line break: it is required")
  const memberResult = (row, extra = "") => ({ action: "join", state: "member", repo: status.repo, identity, alias: row.alias, desk: deskOf(row.alias), tooling: status.tooling, platform: status.platform, message: `${identity} is already on the roster as ${row.alias}; nothing to add.${extra} A Desk session started in this clone writes to ${deskOf(row.alias)}/ while gh is signed in as ${identity}; Desk checks this before it reports the join as done.` })
  if (status.member !== null) return memberResult(status.member)
  const problem = aliasProblem(alias)
  if (problem !== null) return refuse(problem)
  const top = status.repo
  const git = gitIn(top, spawnGit)
  // Who holds what on the roster now: this identity's row, or another identity's row for the alias.
  const holders = () => {
    const { crew, roster: rows, problem, missingTemplate } = workspaceForActions(top, git)
    if (!crew) throw new Failed("roster", problem ?? "the default branch on GitHub no longer has a Crew declaration, roster or desk template; check with the team before joining")
    return { mine: rows.find((row) => row.alias !== "" && sameIdentity(row.identity, identity)), other: rows.find((row) => row.alias === alias && !sameIdentity(row.identity, identity)), missingTemplate }
  }
  const taken = (row) => `the alias ${alias} belongs to ${row.identity}; choose another alias`
  const initial = holders()
  if (initial.other !== undefined) return refuse(taken(initial.other))
  const desk = deskOf(alias)
  const inTemplate = path.join(top, ...TEMPLATE.split("/"))
  if (initial.missingTemplate && (!apply || listFiles(inTemplate).length === 0)) return refuse(initial.missingTemplate)
  let template
  let files
  let leftOut
  const sources = new Map()
  // Read again whenever the clone moves. The template is what the team committed: a file only on this disk, such as an
  // ignored .DS_Store, is not part of it, nor is a link to one.
  const readTemplate = () => {
    const tree = gitTree(git, "HEAD")
    sources.clear()
    leftOut = []
    for (const rel of listFiles(inTemplate)) {
      const source = holds(git, tree, `${TEMPLATE}${rel}`, true)
      if (source) sources.set(rel, source.git.must(["cat-file", "blob", source.id], "template", `Could not read the committed ${TEMPLATE}${rel}: `))
      else if (lstatSync(path.join(inTemplate, rel)).isSymbolicLink()) leftOut.push(`${TEMPLATE}${rel}`)
    }
    template = [...sources.keys()]
    files = template.map((rel) => `${desk}/${rel}`)
    if (template.length === 0) throw new Failed("desk", `Add the missing files to ${TEMPLATE} first: it is missing or empty, so there is no desk to copy`)
  }
  const leftNote = () => (leftOut.length === 0 ? "" : ` Not copied into ${desk}/: ${leftOut.join(", ")}, because a link is copied only when it leads to a file the team committed.`)
  const noted = (answer) => ({ ...answer, message: `${answer.message}${leftNote()}` })
  const additionsFor = (missing) => Object.fromEntries(missing.map((rel) => [`${desk}/${rel}`, render(sources.get(rel), member)]))
  const checkJoin = (advice) => {
    const missing = exists(top, desk) && !adopting ? [] : template.filter((rel) => !exists(top, `${desk}/${rel}`))
    return additionsProblem(top, git, additionsFor(missing), [ROSTER], advice)
  }
  try {
    readTemplate()
  } catch (error) {
    return refuse(error.message)
  }
  const adopting = adoptExisting !== undefined
  const historyResult = { action: "join", repo: top, identity, alias }
  let historyRecoveryAttempted = false
  const recoverHistory = async (base = status.base) => {
    if (!shallowHistory(git)) return
    if (historyRecoveryAttempted) throw new Failed("history", "ownership history is still incomplete after this run's recovery attempt; no further history fetch will be attempted")
    historyRecoveryAttempted = true
    if (status.origin === null || typeof base !== "string" || base === "") throw new Failed("history", "ownership history is incomplete and this clone has no authenticated GitHub default-branch route for recovery; no desk or registry changes were written")
    await connectTo(git, status.origin, { gh, result: historyResult, identity })
    git.must(["fetch", "--quiet", "--unshallow", "--no-tags", git.remote, `+refs/heads/${base}:refs/remotes/origin/${base}`], "history", "ownership history is incomplete; fetching complete history failed: ", { network: true })
    if (shallowHistory(git)) throw new Failed("history", "ownership history remains incomplete: the upstream did not supply a complete history; no desk or registry changes were written")
  }
  try {
    if (exists(top, desk)) await beforeWriting(() => recoverHistory())
  } catch (error) {
    return failedResult(historyResult, error)
  }
  const revision = adopting ? adoptExisting : git(["rev-parse", "HEAD"]).stdout
  if (adopting && (typeof revision !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(revision) || git(["rev-parse", "--verify", `${revision}^{commit}`]).stdout !== revision)) return refuse("Run the join preview again and pass the full reviewed commit from it: adoption needs the full reviewed commit from a fresh join preview")
  const roots = [desk, TEMPLATE.replace(/\/$/u, "")]
  const expected = Object.fromEntries(roots.map((root) => [root, git(["rev-parse", "--verify", `${revision}:${root}`]).stdout]))
  const adoption = () => ({ revision, preserved: listFiles(path.join(top, ...desk.split("/"))).map((rel) => `${desk}/${rel}`), missing: files.filter((rel) => !exists(top, rel)) })
  let ownDesk = [desk]
  const deskProblem = () => {
    if (adopting) return adoptionProblem(top, git, desk, identity, expected)
    if (!git(["rev-parse", "--verify", "--quiet", `HEAD:${desk}`]).ok) return `Move ${desk}/ out of the way first: it is only on this computer, not in the team's repository`
    // Their own desk stays theirs when the template changes after it was pushed.
    const claim = deskClaimProblem(git, desk, identity)
    if (claim !== null) return files.every((rel) => exists(top, rel)) ? claim : `${desk}/ already exists and does not match the template; it may be someone else's`
    const [added, message] = git.must(["log", "--reverse", "--diff-filter=A", "--format=%H%x00%B%x00", "--", `${desk}/`], "verify").split("\0")
    const owners = identityLines(message)
    if (owners.length !== 1 || !sameIdentity(owners[0], identity)) return `Check the history of ${desk}/ before joining: the original desk commit could not be verified`
    const original = gitTree(git, added)
    const required = new Set(entriesOf(git.must(["ls-tree", "-r", "-z", "--name-only", added, "--", `${desk}/`], "verify")))
    const folder = holds(git, original, TEMPLATE.slice(0, -1))
    if (!folder.tree) return `Check the history of ${desk}/ before joining: the original template could not be verified`
    for (const [key, { name }] of folder.tree.entries) {
      if (key.startsWith(folder.prefix) && holds(folder.git, folder.tree, name, true)) required.add(`${desk}/${name.slice(folder.prefix.length)}`)
    }
    ownDesk = [...required]
    const current = gitTree(git, "HEAD")
    const lost = ownDesk.filter((rel) => !current.entries.get(current.fold(rel))?.mode.startsWith("100"))
    return lost.length ? `Restore ${lost.join(", ")} before joining: the previously pushed desk is incomplete` : null
  }
  const resumed = exists(top, desk)
  if (adopting && !resumed) return refuse(`Run the join preview again before choosing how to join: ${desk}/ is absent`)
  const resumeProblem = resumed && deskProblem()
  if (resumeProblem) {
    const blocked = adopting ? null : adoptionProblem(top, git, desk, identity, expected)
    const offer = !adopting && blocked === null ? adoption() : undefined
    const next = offer === undefined ? (blocked === null ? "" : `; adoption cannot proceed: ${blocked}`) : `; review the adoption inventory, verify authority over this folder and confirm reuse, then preview with --adopt-existing ${revision}`
    return refuse(`${resumeProblem}${next}`, offer)
  }
  const member = { alias, identity, origin: status.origin }
  const roster = exists(top, ROSTER) ? readFileSync(path.join(top, ...ROSTER.split("/")), "utf8") : null
  const header = markdownTables(roster ?? "").find((table) => table.header.includes("alias") && table.header.includes("identity"))?.header ?? ROSTER_COLUMNS
  const result = { ...historyResult, desk, files, row: rosterRow(header, member), tooling: status.tooling, platform: status.platform, ...(adopting ? { adoption: adoption() } : {}) }
  if (!apply) {
    const ignored = checkJoin(status.origin !== null ? previewAdvice : "")
    if (ignored !== null) return refuse(ignored)
    const deskPart = adopting ? `Adopting ${desk}/ preserves every existing file, adds ${plural(result.adoption.missing.length, "missing template file")} and then` : resumed ? `${desk}/ is already in place, so joining adds` : `Joining adds ${desk}/ (${plural(files.length, "file")}) and then`
    return { ...result, state: "plan", message: `Plan only: nothing was written. ${deskPart} the roster row for ${identity}.${leftNote()} Run again with --apply to make the change.` }
  }
  const toolingNote = status.tooling === null ? "" : ` ${status.tooling.message}`
  const created = new Set()
  // An adoption keeps to the template that was reviewed.
  const refreshTemplate = () => {
    if (adopting) return
    readTemplate()
    result.files = files
  }
  let deskPushed = false
  let mergedRow
  try {
    const checkout = await beforeWriting(() => prepareCheckout(git, () => connectTo(git, status.origin, { gh, result, ...(adopting ? { identity } : {}) })))
    if (checkout.refused) return refuse(checkout.refused)
    if (checkout.mode !== "remote") return refuse("Add the team's GitHub repository as origin, with a default branch, then run join again: this clone has no origin with a default branch to push the desk to")
    // The clone is now the default branch as it is: someone may have joined, or taken the alias or the desk, meanwhile.
    const now0 = holders()
    if (now0.mine !== undefined) return memberResult(now0.mine)
    if (now0.other !== undefined) return refuse(taken(now0.other))
    const incomplete = now0.missingTemplate ?? initial.missingTemplate
    if (incomplete) return refuse(incomplete)
    refreshTemplate()
    const problem = await beforeWriting(async () => {
      if (!exists(top, desk)) return null
      await recoverHistory(checkout.base)
      return deskProblem()
    })
    if (problem !== null) return refuse(problem)
    const ignored = checkJoin()
    if (ignored !== null) return refuse(ignored)
    deskPushed = exists(top, desk)
    // A completed adoption needs only the roster row. Its earlier branch can still exist after a blocked switch.
    const byPullRequest = (!deskPushed || adopting) && pullRequestOnly(git, checkout.base)
    const adopted = byPullRequest && adopting && files.every((rel) => exists(top, rel)) && recordedAdoption(git, desk)
    if (!deskPushed || (adopting && !adopted)) {
      const writeDesk = () => {
        if (adopting) {
          const current = holders()
          if (current.mine !== undefined) return null
          if (current.other !== undefined) throw new Failed("alias", taken(current.other))
        }
        refreshTemplate()
        // Rebuilt after a teammate's push: the same desk pushed from this identity's other machine is reused.
        if (exists(top, desk)) {
          const claim = deskProblem()
          if (claim !== null) throw new Failed("desk", claim)
          if (!adopting) return null
        } else if (adopting) {
          throw new Failed("desk", `${desk}/ changed since the adoption preview; preview again`)
        }
        const missing = template.filter((rel) => !adopting || !exists(top, `${desk}/${rel}`))
        if (missing.length === 0) return adopting && !recordedAdoption(git, desk) ? [] : null
        const additions = additionsFor(missing)
        writeFiles(top, git, additions, created, [ROSTER])
        ownDesk = Object.keys(additions)
        return ownDesk
      }
      const deskMessage = `Crew: ${adopting ? "adopt" : "add"} ${alias}'s desk`
      // After a rebase or merge commit, a retry reads ownership from the original commit, not the PR body.
      const deskMark = `${IDENTITY_TRAILER}: ${identity}${adopting ? `\n${ADOPTION_TRAILER}: ${desk}` : ""}`
      const deskCommit = `${deskMessage}\n\n${deskMark}`
      if (byPullRequest) {
        // The team's .desk/publication.json requires a pull request for every write to the default branch, so the desk goes through one too.
        const deskPrefix = `crew/join-desk-${alias}-`
        const deskBody = `${deskMessage}.\n\nOpened by Crew's crew.js. It is merged at once: this team publishes through pull requests, and the desk's only writer is its owner.\n\n${deskMark}`
        const deskReuse = adopting ? undefined : await openPullRequest(checkout.hub, status.origin, { account: result.account, base: checkout.base, branch: new RegExp(`^${escaped(deskPrefix)}[0-9a-z]+$`, "u"), identity, paths: files })
        const landedDesk = await landByPullRequest({ git, base: checkout.base, origin: status.origin, write: writeDesk, message: deskMessage, body: deskBody, commitMessage: deskCommit, prefix: deskPrefix, stamp: now(), hub: checkout.hub, wait, result, reuse: deskReuse, created })
        if (landedDesk.open !== undefined) return openResult(result, landedDesk, checkout.base, `Not joined yet: ${desk}/ is not in ${checkout.base} yet, and `)
        if (landedDesk.branch !== undefined) return unconfirmedResult({ ...result, stage: "branch" }, landedDesk, "failed", "The desk is in", `Not joined yet: the roster row for ${desk}/ is still missing.`)
        if (landedDesk.unfetched !== undefined) return rowMissingResult(result, landedDesk, desk, `run the same command again${adopting ? " to update this copy, review a fresh adoption preview and confirm --adopt-existing again" : ""}`)
        result.deskPr = result.pr
        delete result.pr
        delete result.reused
      } else {
        // The member's own desk: they are its only writer, so it goes straight to the default branch.
        await landByPush({ git, base: checkout.base, write: writeDesk, message: deskCommit, created })
      }
      deskPushed = true
    }
    if (adopting) expected[desk] = git(["rev-parse", "--verify", `HEAD:${desk}`]).stdout
    let settled
    const writeRow = () => {
      const now1 = holders()
      if (now1.mine !== undefined) {
        settled = now1.mine
        return null
      }
      if (now1.other !== undefined) throw new Failed("alias", `${taken(now1.other)}. ${desk}/ is pushed and unused`)
      if (adopting) {
        const problem = deskProblem()
        if (problem !== null) throw new Failed("desk", problem)
      }
      const current = exists(top, ROSTER) ? readFileSync(path.join(top, ...ROSTER.split("/")), "utf8") : null
      writeFiles(top, git, { [ROSTER]: withRosterRow(current, member) }, created)
      return [ROSTER]
    }
    const mark = `${IDENTITY_TRAILER}: ${identity}`
    const prefix = `crew/join-${alias}-`
    const reuse = await openPullRequest(checkout.hub, status.origin, { account: result.account, base: checkout.base, branch: new RegExp(`^${escaped(prefix)}[0-9a-z]+$`, "u"), identity, paths: [ROSTER] })
    const message = `Crew: add ${alias} to the roster`
    const body = `${message}.\n\nOpened by Crew's crew.js. It is merged at once: a pull request to a shared path here serializes concurrent writes and is not a review.\n\n${mark}`
    const changedAdoption = (ref) => roots.some((root) => git(["rev-parse", "--verify", `${ref}:${root}`]).stdout !== expected[root])
    const reservationAt = (ref) => {
      const roster = git(["show", `${ref}:${ROSTER}`])
      return roster.ok ? adoptionReservationProblem(roster.stdout, desk, identity) : `${ROSTER} could not be verified; reconcile the registry before continuing`
    }
    const validate = adopting ? (ref) => {
      if (changedAdoption(ref)) throw new Failed("verify", "the adopted desk or template changed since the preview; the roster row was not merged by this run; review the new contents before continuing")
      const reservation = reservationAt(ref)
      if (reservation !== null) throw new Failed("verify", reservation)
      const ownership = adoptionOwnershipProblem(git, desk, identity, ref)
      if (ownership !== null) throw new Failed("verify", ownership)
    } : undefined
    const landed = await landByPullRequest({ git, base: checkout.base, origin: status.origin, write: writeRow, message, body, prefix, stamp: now(), hub: checkout.hub, wait, result, reuse, created, validate })
    if (resumed) result.resumed = true
    if (landed.unchanged) {
      const unused = settled.alias === alias ? "" : ` It joined as ${settled.alias} from another machine meanwhile, so ${desk}/ is unused.`
      return memberResult(settled, `${unused}${leftNote()}`)
    }
    if (landed.open !== undefined) return noted(openResult(result, landed, checkout.base, `Not joined yet: ${desk}/ is pushed, and `))
    mergedRow = landed
    const next = `A Desk session started in this clone writes to ${desk}/ while gh is signed in as ${identity}; Desk checks this before it reports the join as done. ${PLATFORM.about}${toolingNote}${leftNote()}`
    if (landed.unfetched !== undefined) return unconfirmedResult(result, landed, "joined", "Joined", next, adopting ? "review a fresh adoption preview and confirm --adopt-existing again" : undefined)
    if (adopting && (changedAdoption("HEAD") || reservationAt("HEAD") !== null || adoptionOwnershipProblem(git, desk, identity) !== null)) return { ...result, state: "failed", stage: "verify", reason: "the adopted desk, template, registry reservations or pending claims changed during the roster merge", message: "Keep onboarding open and review the current contents and authority before continuing: the registry row merged, but the adopted desk, template, registry reservations or pending claims changed during the merge." }
    // Read back: the default branch must now hold this identity's row under this alias, and the whole desk.
    const missing = [
      [holders().mine?.alias !== alias, `the roster row for ${identity} as ${alias}`, "roster row"],
      [!ownDesk.every((rel) => exists(top, rel)), `${desk}/`, "desk"],
    ].filter(([gone]) => gone)
    if (missing.length > 0) return notConfirmed(result, checkout.base, missing.map(([, item]) => item), `${identity}'s ${missing.map(([, , plain]) => plain).join(" and ")}`, "The join adds only what is missing.")
    return { ...result, state: "joined", commit: landed.commit, message: `Joined: ${identity} is on the roster as ${alias}, with an own desk at ${desk}/. The roster row merged in ${result.pr}. ${next}` }
  } catch (error) {
    if (mergedRow && error instanceof Failed) return unconfirmedResult({ ...result, stage: "verify" }, { ...mergedRow, unfetched: error.message }, "failed", "The roster row is in", "")
    return failedResult(result, error, deskPushed && error.stage !== "alias" ? ` ${desk}/ is pushed; ${adopting ? "review a fresh adoption preview and confirm --adopt-existing again to finish the roster row" : "run join again to add the roster row"}.` : "")
  }
}
