// The one shared narrowing every failure-contract caller runs a failure's
// raw text through before it becomes an argument on the detached filer's own
// command line (spec.md §1, Part 5 fix round). A spawned process's argv is
// visible to every account on the machine via `ps`, a materially wider
// audience than the operator's own session -- so this is stricter than
// `util/redact.js`'s own `redactCredentialLikeText` alone: it also collapses
// any desk-relative path to a count (`redactDeskRelativePaths`), replaces an
// absolute machine or home-directory path with a fixed marker, flattens the
// result onto one line, and caps its length. The block Desk shows the
// operator (the `broke`/`means`/`tell` fields) is never passed through this
// -- only the text that becomes argv.
//
// This lives here, not in `util/redact.js` itself: `redact.js` is loaded on
// the session-start path from a minimal, hand-copied subset of this plugin
// (some hosts copy only `util/paths.js`, `util/startup-direction.js`,
// `util/redact.js` and `factory/credential.js` for one session -- see
// `tests/desk/mcp/__tests__/runtime/startup_direction.test.js`'s Agency-
// session test) that does not include the rest of `factory/`. Giving
// `redact.js` itself a new static import on `factory/desk-problem-template.js`
// broke that path even though nothing on it ever calls `argvSafeReason`,
// because an ES module's own static imports run at load time regardless of
// which export is actually used. `argvSafeReason` is only ever reached from
// `hooks/boot-checks.cjs` and the sync modules, which load this whole
// module tree from the real, complete checkout, never from that minimal copy.

import { redactDeskRelativePaths } from "../factory/desk-problem-template.js"
import { isGeneric } from "../factory/kaizen-file.js"
import { redactCredentialLikeText } from "../util/redact.js"

// An absolute path's own leading shape: a home-directory reference (`~` or
// `~/...`), a Unix path rooted at a well-known machine or user directory
// (`/Users/...`, `/home/...`, `/var/...`, `/tmp/...`, `/private/...`,
// `/mnt/...`, `/opt/...`, `/etc/...`), or a Windows drive path (`C:\...`).
// `redactCredentialLikeText` only catches a path segment that is itself
// secret-shaped, and `redactDeskRelativePaths` only catches a desk-relative
// path; neither touches a real machine path such as a repository checkout
// or a home directory, which names no secret but still names this machine
// and this operator's account.
const ABSOLUTE_PATH = /(?:~(?:[\\/][^\s"'`)\]]*)?|\/(?:Users|home|var|tmp|private|mnt|opt|etc)\/[^\s"'`)\]]*|[A-Za-z]:\\[^\s"'`)\]]*)/gu
const ARGV_REASON_MAX = 300
const GIT_STDERR_MAX = 150
const GIT_TEXT_MAX = 200
const GIT_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/giu
const GIT_SCP_REMOTE = /\b[^\s@:/"'`<>()[\]{}]+@[A-Za-z0-9._-]+:[^\s"'`<>()[\]{}]+/gu
const GIT_SECRET_ASSIGN = /\b(?:password|passwd|passphrase|pwd|secret|token|api[-_]?key)s?\s*[:=]\s*\S+/giu
const GIT_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu
const GIT_HOST = /(\b(?:resolve|connect to|for|from)\s+host:?\s+)(?!<redacted host>)[^\s"'`:,;()[\]{}]+/giu
const GIT_ANY_PATH = /(?:\\\\[^\s"'`<>()[\]{}]+|\b[A-Za-z]:[\\/][^\s"'`<>()[\]{}]*|(?<=^|[\s("'`=:])(?:~(?:[A-Za-z][A-Za-z0-9._-]*)?[\\/][^\s"'`<>()[\]{}]*|\$\{?(?:HOME|USERPROFILE)\}?[\\/][^\s"'`<>()[\]{}]*|%(?:USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA)%(?:[\\/][^\s"'`<>()[\]{}]*)?|\/[^\s"'`<>()[\]{}:;]+))/giu
const GIT_REF_PREFIX = /\brefs\/(?:heads|remotes|tags|stash|notes)\/[^\s"'`<>()[\]{}]+?(?=\.\.\.|\s|["'`<>()[\]{}]|$)/giu
const GIT_UPSTREAM_REF = /@\{(?:u|upstream)\}/giu
const GIT_QUOTED_BRANCH = /(\b(?:upstream\s+)?branch\s+['"`])(?!HEAD['"])[^'"]+(['"])/giu
const GIT_QUOTED_REMOTE = /(\bremote\s+['"`])[^'"]+(['"])/giu
const GIT_QUOTED_REPO = /(\brepository\s+(?:at\s+)?['"`])[^'"]+(['"])/giu
const GIT_QUOTED_OP_PATH = /(\b(?:unable to (?:open|read|write|create|lock|stat|access)|cannot (?:open|read|write|create|lock)|failed to (?:open|read|write|lock))\s+['"`])(?!<redacted(?: [^>]+)?>['"])[^'"]+(['"])/giu
const GIT_QUOTED_REV = /(\b(?:ambiguous argument|bad revision|unknown revision|bad object)\s+['"`])(?!<upstream>(?:\.\.\.HEAD)?['"])(?!HEAD['"])[^'"]+(['"])/giu
const GIT_QUOTED_OTHER = /(^|[\s(:=,])[`'](?!<upstream>(?:\.\.\.HEAD)?'|HEAD'|--'|<redacted(?: [^>]+)?>'|<oid>')[^']+'(?=$|[\s),:;.?])/gu
const GIT_OID = /\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/giu
// Git ends a failure with the system's own words for its cause, after the last colon.
const REPLAY_CAUSE = /^(?:no space left on device|permission denied|read-only file system|disk quota exceeded|too many open files|file exists|input\/output error|cannot allocate memory|operation not permitted|device or resource busy)(?![\w-])/iu
const REPLAY_STEP = /(?:^|: )(unable to write file|not a git repository|(?:author|committer) identity unknown|missing or incomplete path list)(?![\w-])/iu

/** The fixed phrase in Git's `text` that says why a replay step failed, or null. The rest of the text can quote private content. */
export function replayDiagnostic(text) {
  // A warning or hint isn't the failure, and "could not apply" ends with the subject of a commit, which can say anything.
  const lines = (typeof text === "string" ? text : "").split(/\r?\n/u).map(line => line.trim()).filter(line => !/^(?:warning|hint):|could not apply/iu.test(line))
  if (lines.some(line => /^fatal: bad object [0-9a-f]{40}(?:[0-9a-f]{24})?(?:\s|$)/iu.test(line))) return "fatal: bad object <oid>"
  const step = line => REPLAY_STEP.exec(line)?.[1]
  for (const line of lines) {
    const cause = REPLAY_CAUSE.exec(line.slice(line.lastIndexOf(": ") + 1).trim())
    if (cause) return [step(line), cause[0]].filter(Boolean).join(": ")
  }
  return lines.map(step).find(Boolean) ?? null
}

/** Credentials and absolute machine paths redacted; desk-relative paths and line breaks kept. */
export function redactMachineText(text) {
  return redactCredentialLikeText(typeof text === "string" ? text : String(text ?? "")).replace(ABSOLUTE_PATH, "<redacted path>")
}

function firstMeaningfulLine(text) {
  const nonEmpty = String(text ?? "").split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "")
  return nonEmpty.find((line) => !/^(?:hint|warning):/iu.test(line)) ?? nonEmpty.find((line) => !/^hint:/iu.test(line)) ?? nonEmpty[0] ?? ""
}

/**
 * Scrubs one line of Git failure text so it is bounded and safe for `status.json`, process argv, and public
 * `desk-problem` issues: strips URLs, SCP remotes, credentials, emails, hostnames, absolute/home/desk paths,
 * quoted branch/ref/remote/repository names, and object SHAs, then verifies the result passes `isGeneric`.
 */
export function scrubPublicGitText(text, { maxLength = GIT_TEXT_MAX } = {}) {
  const line = firstMeaningfulLine(text)
  if (line === "") return ""
  const scrubbed = redactCredentialLikeText(redactDeskRelativePaths(
    line
      .replace(GIT_UPSTREAM_REF, "<upstream>")
      .replace(GIT_URL, "<redacted url>")
      .replace(GIT_SCP_REMOTE, "<redacted remote>")
      .replace(GIT_SECRET_ASSIGN, "<redacted secret>")
      .replace(GIT_EMAIL, "<redacted email>")
      .replace(GIT_HOST, "$1<redacted host>")
      .replace(GIT_ANY_PATH, "<redacted path>")
      .replace(GIT_REF_PREFIX, "<redacted ref>")
      .replace(GIT_QUOTED_BRANCH, "$1<redacted ref>$2")
      .replace(GIT_QUOTED_REMOTE, "$1<redacted remote>$2")
      .replace(GIT_QUOTED_REPO, "$1<redacted path>$2")
      .replace(GIT_QUOTED_OP_PATH, "$1<redacted path>$2")
      .replace(GIT_QUOTED_REV, "$1<redacted ref>$2")
      .replace(GIT_QUOTED_OTHER, "$1'<redacted>'")
      .replace(GIT_OID, "<oid>"),
  )).replace(/\s+/gu, " ").trim()
  const bounded = scrubbed.length > maxLength ? `${scrubbed.slice(0, maxLength)}…` : scrubbed
  return isGeneric(bounded) ? bounded : "(stderr withheld by public-safe scrub)"
}

/**
 * Formats a bounded, public-safe summary of a failed Git read (exit status, errno, signal, retry state, and
 * scrubbed stderr, failed output check or spawn message). Never throws.
 */
export function scrubGitFailureDetail({ command = "git", status = null, signal = null, code = null, message = "", stderr = "", invalidOutput = "", retried = false } = {}) {
  const qualifiers = []
  if (typeof code === "string" && code.trim() !== "") qualifiers.push(code.trim())
  if (typeof signal === "string" && signal.trim() !== "") qualifiers.push(`signal ${signal.trim()}`)
  if (retried) qualifiers.push("retried once")
  const head = typeof status === "number"
    ? `${command} exited ${status}${qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : ""}`
    : `${command} failed (${qualifiers.length > 0 ? qualifiers.join(", ") : "status unknown"})`
  const raw = status === 0 && invalidOutput ? invalidOutput
    : firstMeaningfulLine(stderr) !== "" ? stderr
      : typeof status !== "number" && qualifiers.length === 0 ? message : ""
  const detail = scrubPublicGitText(raw, { maxLength: GIT_STDERR_MAX })
  if (detail !== "") return `${head}: ${detail}`
  return typeof status === "number" ? `${head} (no stderr)` : head
}

/**
 * `argvSafeReason(text) -> string`: never throws -- a non-string input
 * renders as its own `String(...)` form first.
 */
export function argvSafeReason(text) {
  const raw = typeof text === "string" ? text : String(text ?? "")
  const deskPathsCollapsed = redactDeskRelativePaths(raw)
  const oneLine = redactMachineText(deskPathsCollapsed).replace(/\s+/gu, " ").trim()
  return oneLine.length > ARGV_REASON_MAX ? `${oneLine.slice(0, ARGV_REASON_MAX)}…` : oneLine
}
