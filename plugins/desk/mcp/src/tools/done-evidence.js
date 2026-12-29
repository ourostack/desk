// What Desk can check about the evidence for a move to `done` when the task's card names code repos (`repos:`). A gap never stops the move: it is
// returned as `{ gap, fix }`, and `task.js` records it on the card and says it in the answer.
//
// The invented-completion finding (boot acceptance round 6): an agent that could not open its pull request wrote a
// plan, recorded `commit` evidence for a commit it made in the desk itself (it held only the card edit) and told the
// operator "Task complete". So these count as evidence with no gap:
//   - `pr`: a pull request URL whose repository is one of the task's repos (no network call: shape and repository only);
//   - `commit`: a commit that resolves in one of the task's recorded local clones and is already contained in a
//     remote-tracking branch of that clone (pushed), never a commit in the desk;
//   - a commit in a clone that has no remote at all is finished work with nowhere to push it (round 9: a local-only repo
//     otherwise left an agent inventing `non_code` evidence that pointed at the task card), so such a commit counts, but
//     only under the rule that closed the five ways round 9's review found to fake that state (`local-only.js` holds the
//     recording): the repo entry was already on the card before this call and carries `local_only: true`, which Desk
//     itself recorded when `task_create` or boot first saw the clone with no remote and the entry had no `url`; the clone
//     still has no remote and is not inside the desk or holding it; the commit is reachable from HEAD or a local branch;
//     and its committer date is not before the card's `created`. A clone with any remote needs the commit pushed or a pull
//     request. What remains possible: an agent can make a new commit in a repo that really is local-only, which is real
//     work in the recorded repo and so acceptable;
//   - `ci_run` and `non_code` leave a gap: they show no code.
// A card with no repos is unaffected here (`task.js` keeps its own per-kind shape checks for it).

import { realpathSync } from "node:fs"
import * as os from "node:os"
import { spawnSync } from "node:child_process"
import { resolveLocalPath } from "../util/paths.js"
import { normalizeRemote } from "../factory/binding.js"
import { isLocalOnlyClone, repoIdentity, repoKey } from "./local-only.js"

const GIT_TIMEOUT_MS = 5000
const SHA_PREFIX = /^[0-9a-f]{7,40}/iu
const SHA_IN_URL = /\/commit\/([0-9a-f]{7,40})(?![0-9a-f])/iu
// A URL's tail may carry a sub-page (`/files`), a query or a fragment, but nothing before the identifying segments.
const TAIL = String.raw`(?:[/?#].*)?$`
const GITHUB_URL = {
  pr: new RegExp(String.raw`^https://(?:www\.)?github\.com/([^/\s?#]+)/([^/\s?#]+)/pull/\d+${TAIL}`, "iu"),
  commit: new RegExp(String.raw`^https://(?:www\.)?github\.com/([^/\s?#]+)/([^/\s?#]+)/commit/[0-9a-f]{7,40}(?![0-9a-f])${TAIL}`, "iu"),
}
// Azure DevOps: `dev.azure.com/<org>/<project>/_git/<repo>/...` or `<org>.visualstudio.com/<project>/_git/<repo>/...` (the project may be omitted when it is named like the repo).
// `<org>.visualstudio.com` may carry the legacy `DefaultCollection` segment before the project.
const ADO_BASE = String.raw`(?:dev\.azure\.com/[^/\s?#]+|[^/\s?#.]+\.visualstudio\.com(?:/DefaultCollection)?)(?:/[^/\s?#]+)?`
const ADO_URL = {
  pr: new RegExp(String.raw`^https://${ADO_BASE}/_git/([^/\s?#]+)/pullrequest/\d+${TAIL}`, "iu"),
  commit: new RegExp(String.raw`^https://${ADO_BASE}/_git/([^/\s?#]+)/commit/[0-9a-f]{7,40}(?![0-9a-f])${TAIL}`, "iu"),
}
// Any other host (GitHub Enterprise and the like) is trusted only when a recorded clone has a remote on it.
const OTHER_URL = {
  pr: new RegExp(String.raw`^https://([^/\s?#]+)/(?:[^/\s?#]+/)*?([^/\s?#]+)/(?:pull|pullrequest)/\d+${TAIL}`, "iu"),
  commit: new RegExp(String.raw`^https://([^/\s?#]+)/(?:[^/\s?#]+/)*?([^/\s?#]+)/commit/[0-9a-f]{7,40}(?![0-9a-f])${TAIL}`, "iu"),
}

/**
 * The card's recorded repos as `{ name, localPath, mode, url }` (`url` is false when none is recorded), or `[]` when it names none (not a list, or no usable entry).
 * A bare string entry (`repos: [widgets]`) names a repo with no recorded clone, so it counts as a repo.
 */
export function recordedRepos(value) {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    if (typeof entry === "string") return entry.trim() === "" ? [] : [{ name: entry.trim(), localPath: "", mode: undefined, url: false }]
    if (entry === null || typeof entry !== "object" || typeof entry.name !== "string" || entry.name.trim() === "") return []
    return [{ name: entry.name.trim(), localPath: typeof entry.local_path === "string" ? entry.local_path.trim() : "", mode: entry.mode, url: typeof entry.url === "string" && entry.url.trim() !== "" ? entry.url.trim() : false }]
  })
}


function describeRepos(repos) {
  return repos.map((repo) => (repo.localPath === "" ? `${repo.name} (no local clone recorded)` : `${repo.name} (${repo.localPath})`)).join(", ")
}

function git(spawnGit, dir, args) {
  const result = spawnGit("git", ["-C", dir, ...args], { windowsHide: true, encoding: "utf8", timeout: GIT_TIMEOUT_MS })
  return result?.status === 0 && typeof result.stdout === "string" ? result.stdout : null
}

function lastSegments(urlPath, count) {
  return urlPath.split("/").filter((segment) => segment !== "").slice(-count).join("/").toLowerCase()
}

// A host without its login (`git@`) and port (`:22`, `:8443`): an ssh remote and an https URL name the same machine.
const bareHost = (host) => host.replace(/^.*@/u, "").replace(/:\d+$/u, "").toLowerCase()
const isGithub = (host) => /^(www\.)?github\.com$/iu.test(host)

// The repository a PR or commit URL points at, by the host's own shape: GitHub `owner/repo`, Azure DevOps and any other
// host by the bare repo name. A URL that does not have exactly that shape names no repo (`host: ""`).
function urlRepo(ref, kind) {
  let match = GITHUB_URL[kind].exec(ref)
  if (match !== null) return { type: "github", id: `${match[1]}/${match[2]}`.toLowerCase() }
  match = ADO_URL[kind].exec(ref)
  if (match !== null) return { type: "ado", id: match[1].toLowerCase() }
  match = OTHER_URL[kind].exec(ref)
  if (match !== null && !isGithub(bareHost(match[1]))) return { type: "other", host: bareHost(match[1]), id: match[2].toLowerCase() }
  return { type: "none", id: "" }
}

// Every name a repo can be recognised by: its recorded name, plus the remotes of its local clone (an `origin` that is a
// fork and an `upstream` are both in the clone's config, so a PR opened from the fork route against the upstream, or on
// the fork itself, both match).
function repoIdentities(repos, { spawnGit, homeDir, deskRoot }) {
  const hosts = new Set()
  const github = new Set()
  const bare = new Set()
  const plainNames = new Set()
  for (const repo of repos) {
    if (repo.name.includes("/")) github.add(repo.name.toLowerCase())
    else plainNames.add(repo.name.toLowerCase())
    bare.add(lastSegments(repo.name, 1))
    if (repo.localPath === "") continue
    const listed = git(spawnGit, resolveLocalPath(repo.localPath, { homeDir, deskRoot }), ["config", "--get-regexp", "^remote\\..*\\.url$"])
    for (const line of (listed ?? "").split("\n")) {
      const url = line.trim().split(/\s+/u)[1]
      if (url === undefined) continue
      const normalized = normalizeRemote(url)
      const parsed = /^[a-z][a-z0-9+.-]*:\/\/([^/]+)(\/.*|)$/u.exec(normalized)
      if (parsed === null) continue
      const host = bareHost(parsed[1])
      if (isGithub(host)) github.add(lastSegments(parsed[2], 2))
      else {
        bare.add(lastSegments(parsed[2], 1))
        hosts.add(host)
      }
    }
  }
  return { github, bare, plainNames, hosts }
}

function matchesRepos(target, identities) {
  if (target.type === "github") return identities.github.has(target.id) || identities.plainNames.has(target.id.split("/").at(-1))
  if (target.type === "ado") return identities.bare.has(target.id)
  if (target.type === "other") return identities.hosts.has(target.host) && identities.bare.has(target.id)
  return false
}

/**
 * Is a GitHub PR's `owner/name` in this one recorded repo, by its recorded name and URL and its clone's remotes? "match"; "mismatch"; "other_owner" when only the plain name fits and Desk knows the repo under another owner, such as a fork;
 * or "unknown" when the card has no such repo (`repo` is undefined), or it has no GitHub identity Desk can match (a plain name that only labels it, no GitHub URL, no GitHub remote on its clone).
 */
export function prRepoVerdict(repo, prRepo, { spawnGit, homeDir, deskRoot }) {
  if (repo === undefined) return "unknown"
  const { github, plainNames } = repoIdentities([repo], { spawnGit, homeDir, deskRoot })
  const recorded = repo.url ? /^[a-z][a-z0-9+.-]*:\/\/([^/]+)(\/.*)$/u.exec(normalizeRemote(repo.url)) : null
  if (recorded !== null && isGithub(bareHost(recorded[1]))) github.add(lastSegments(recorded[2], 2))
  const wanted = prRepo.toLowerCase()
  if (github.has(wanted)) return "match"
  if (plainNames.has(wanted.split("/").at(-1))) return github.size === 0 ? "match" : "other_owner"
  return github.size === 0 ? "unknown" : "mismatch"
}

const otherRepoGap = (kind, repos) => ({
  gap: `that ${kind} isn't in one of this task's repos: ${describeRepos(repos)}`,
  fix: "If the work was done in that repo, add it to `repos`. For a pull request from a fork, give the upstream's URL.",
})

function sameDirectory(a, b) {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

// The recorded entries whose clone Desk marked local-only: only entries that were on the card before this call (a repo
// added in the done call earns nothing), with `local_only: true`, and no `url` anywhere (an entry that has a url never
// qualifies, whichever list it is in).
function exemptKeys(existingRepos, repos, context) {
  // A URL also disqualifies an alternate spelling of the path. Only the exact recorded entry can grant the exemption.
  const withUrl = new Set(repos.filter((repo) => repo.url).map((repo) => repoIdentity({ name: repo.name, local_path: repo.localPath }, context)?.key))
  const keys = new Set()
  for (const entry of Array.isArray(existingRepos) ? existingRepos : []) {
    if (entry === null || typeof entry !== "object" || entry.local_only !== true) continue
    const id = repoIdentity(entry, context)
    if (id?.available && !withUrl.has(id.key) && !(typeof entry.url === "string" && entry.url.trim() !== "")) keys.add(repoKey(entry))
  }
  return keys
}

const toMs = (value) => (value instanceof Date ? value.getTime() : Date.parse(String(value)))

// Why a commit in a recorded local-only clone still leaves a gap, or null when it does not: the commit must be reachable
// from HEAD or a local branch (not a dangling object), and made at or after the card's `created`.
function localOnlyGap({ spawnGit, dir, sha, created }) {
  const onBranch = git(spawnGit, dir, ["for-each-ref", "--contains", sha, "--count=1", "--format=%(refname)", "refs/heads"])
  const onHead = git(spawnGit, dir, ["merge-base", "--is-ancestor", sha, "HEAD"])
  if ((onBranch ?? "").trim() === "" && onHead === null) return `commit ${sha.slice(0, 7)} is not reachable from HEAD or any local branch`
  const createdMs = toMs(created)
  if (Number.isNaN(createdMs)) return "the card has no readable `created` time to compare the commit's date against"
  const committed = Number.parseInt(git(spawnGit, dir, ["show", "-s", "--format=%ct", sha]) ?? "", 10) * 1000
  if (!(committed >= Math.floor(createdMs / 1000) * 1000)) return `commit ${sha.slice(0, 7)} was made before the task was created, so it is not work done for this task`
  return null
}

function commitGap({ evidence, repos, deskRoot, spawnGit, homeDir, existingRepos, created }) {
  const exempt = exemptKeys(existingRepos, repos, { homeDir, deskRoot })
  const ref = evidence.ref.trim()
  const isUrl = ref.startsWith("https://")
  if (isUrl && !matchesRepos(urlRepo(ref, "commit"), repoIdentities(repos, { spawnGit, homeDir, deskRoot }))) {
    return otherRepoGap("commit", repos)
  }
  const sha = (isUrl ? SHA_IN_URL : SHA_PREFIX).exec(ref)[isUrl ? 1 : 0]
  const clones = repos.filter((repo) => repo.localPath !== "").map((repo) => ({ repo, dir: resolveLocalPath(repo.localPath, { homeDir, deskRoot }) }))
  if (clones.length === 0) {
    return { gap: `Desk couldn't check commit ${sha.slice(0, 9)}, because none of this task's repos records a local clone`, fix: "Give the pull request instead, or record the clone's `local_path` in `repos`." }
  }
  let unpushed = null
  let localOnlyWhy = null
  for (const { repo, dir } of clones) {
    if (sameDirectory(dir, deskRoot)) continue
    if (git(spawnGit, dir, ["cat-file", "-e", `${sha}^{commit}`]) === null) continue
    // A clone Desk recorded as local-only has nowhere to push: a commit that is really its work is the delivered work.
    if (exempt.has(repoKey({ name: repo.name, local_path: repo.localPath })) && isLocalOnlyClone(dir, { spawnGit, deskRoot })) {
      const why = localOnlyGap({ spawnGit, dir, sha, created })
      if (why === null) return null
      localOnlyWhy ??= `${repo.name} is recorded as local-only, but ${why}`
    } else if (git(spawnGit, dir, ["remote"])?.trim() === "") {
      localOnlyWhy ??= `${repo.name} has no remote, but it does not qualify as a local-only repo: Desk records that itself for a clone outside the desk with no remote and no \`url\``
    }
    const pushed = git(spawnGit, dir, ["for-each-ref", "--contains", sha, "--count=1", "--format=%(refname)", "refs/remotes"])
    if (pushed !== null && pushed.trim() !== "") return null
    unpushed ??= repo
  }
  if (unpushed !== null) {
    return {
      gap: `commit ${sha.slice(0, 9)} is in ${unpushed.name} (${unpushed.localPath}) and isn't pushed, so nobody else can see it`,
      fix: `${localOnlyWhy === null ? "" : `${localOnlyWhy}. `}Push the branch, or give the pull request. If it was pushed or merged from somewhere else, fetch that clone.`,
    }
  }
  return {
    gap: `commit ${sha.slice(0, 9)} isn't in any of this task's clones: ${describeRepos(repos)}`,
    fix: "If it is on the remote, such as a squash-merged pull request, fetch the clone. If the work was in another repo, add it to `repos`.",
  }
}

/**
 * What Desk can't confirm about `evidence` (already shape-checked by `task.js`) for a card that records `repos`, as `{ gap, fix }`, or null when it
 * confirms the code. Null when the card records no repos. `existingRepos` is the card's raw `repos` list before
 * this call and `created` its creation time (both only for the local-only rule). `spawnGit` and `homeDir` are test seams.
 */
export function codeEvidenceGap({ evidence, repos, deskRoot, spawnGit = spawnSync, homeDir = os.homedir(), existingRepos = [], created }) {
  if (repos.length === 0) return null
  if (evidence.kind === "non_code" || evidence.kind === "ci_run") {
    return { gap: `the card names code repos (${describeRepos(repos)}) and this evidence shows no code`, fix: "Give the pull request or pushed commit if there is one. If the work touched none of them, empty `repos` with `repos_removed_reason`." }
  }
  if (evidence.kind === "pr") {
    const ref = evidence.ref.trim()
    return matchesRepos(urlRepo(ref, "pr"), repoIdentities(repos, { spawnGit, homeDir, deskRoot })) ? null : otherRepoGap("pull request", repos)
  }
  return commitGap({ evidence, repos, deskRoot, spawnGit, homeDir, existingRepos, created })
}
