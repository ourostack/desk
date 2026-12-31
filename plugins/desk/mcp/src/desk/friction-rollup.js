// Friction rollup: scan all open friction across `_meta/_friction/*.md`, `<track>/_friction/*.md` (excluding `_archive/`), the older
// `_meta/friction.md` log and `_meta/improvement/*.md`, optionally reconcile linked GitHub issues/PRs via ONE batched GraphQL query per repo,
// cluster remaining open items by root cause, compute `drain_due`, and atomically archive resolved entries.
//
// Also exports `frictionBacklogSummary`, the cheap offline summary `desk_status` embeds with zero network calls.

import { promises as fs, constants as fsConstants, lstatSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { MAX_CARD_FILES, readCards, updateCardsBatch } from "./improvement-cards.js"
import { DEFAULT_DRAIN_THRESHOLDS, readDrainConfig } from "./improvement-authority.js"
import { OWNED_TOOLS, ownedToolFor } from "../factory/tool-issue-file.js"
import { ghRunner } from "../factory/flush.js"
import { deskRelativePath } from "../util/paths.js"
import { headHoldsStaged, isGitRepository } from "../util/git-stage.js"
import { placeNames } from "./record-place.js"
import { stageAndCommitFiles, stagingAllowed } from "../tools/_card-commit.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { slugify } from "../util/fm.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { updateFileSync } from "../util/update-file.js"

const HOUR_MS = 60 * 60 * 1000
const DEFAULT_MAX_FILES = 5000
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024
const DEFAULT_CLUSTER_LIMIT = 50
const DEFAULT_GRAPHQL_BATCH = 50
const PREFIX_SEGMENT = /^[A-Za-z0-9._-]+$/u

// A status line as people write it: `Status:`, `**Status**:`, `**Status:**`, optionally as a list item (`- **Status:** resolved`).
const STATUS_PREFIX = String.raw`^\s*(?:[-*+]\s+)?(?:\*\*Status:\*\*|\*{0,2}Status\*{0,2}\s*:)\s*`
const CLOSED_STATUS = new RegExp(`${STATUS_PREFIX}\\*{0,2}(landed|closed|resolved|archived|duplicate|wont_fix|won't fix|reconciled|shipped|fixed|superseded|applied)\\b`, "imu")
const STATUS_LINE = new RegExp(`(${STATUS_PREFIX}).*$`, "imu")
const CARD_KEY_RE = /Improvement card key:\s*`?([a-z_]+:[^\s`.,;)]+)`?/iu
const SYSTEM_META_RE = /System friction:\s*"([^"\n]+)";\s*plugin\s+`([^`\n]+)`,\s*class\s+`([^`\n]+)`,\s*measure\s+(`[^`\n]+`|not chosen)/iu
const ISSUE_FOR_RE = /Issue for "([^"\n]+)" on ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):/u
const KAIZEN_FOR_RE = /Kaizen card for "([^"\n]+)":/u
const DESK_ERROR_RE = /\bDesk error\s+([a-z][a-z0-9_]{2,63})\b/iu
const ERROR_CODE_RE = /\b(commit_unknown|commit_failed|stage_failed|desk_push_blocked|push_blocked|claim_held|headless_session|not_generic|route_unknown|archive_pending|lock_busy|root_unavailable|no_desk_root|unreadable_folder|too_many_cards|EPERM|EBUSY|ENOENT|EACCES)\b/gu
const HEADING_DATE_RE = /^##\s+(\d{4}-\d{2}-\d{2})\s*(?:—|--|-|:)\s*(.+)$/u
const FILE_DATE_RE = /^(\d{4}-\d{2}-\d{2})-/u
const ISO_TS_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/u
const GITHUB_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/([1-9]\d{0,8})\b/gu
const POINTER_REPO_RE = /^(issue|pr):([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d{0,8})$/u
const CARD_REPO_KEY_RE = /^(?:andon|store_build|desk_problem):([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d{0,8})$/u

// Reverse map from owning GitHub repo to primary plugin name.
const REPO_TO_PLUGIN = Object.freeze(Object.entries(OWNED_TOOLS).reduce((acc, [plugin, repo]) => {
  const lower = repo.toLowerCase()
  if (!Object.hasOwn(acc, lower)) acc[lower] = plugin
  return acc
}, {}))

// Known high-signal subsystem detectors (order matters: most specific first).
const SUBSYSTEM_THEMES = Object.freeze([
  { theme: "git-sync", patterns: [/\bcommit_unknown\b/iu, /\bcommit_failed\b/iu, /\bstage_failed\b/iu, /\bdesk_push_blocked\b/iu, /\bpush[_ -]blocked\b/iu, /\bindex\.lock\b/iu, /\bgit[_ -]sync\b/iu, /\bstate[_ -]branch\b/iu, /\bdetached head\b/iu, /\bmerge conflict\b/iu, /\bunpushed\b/iu, /\bbehind origin\b/iu] },
  { theme: "waiting-state", patterns: [/\bheartbeat\b/iu, /\brestarts? waiting\b/iu, /\bwaiting[_ -]state\b/iu, /\bwaiting card\b/iu, /\bstalled[_ -]nudge\b/iu, /\bstalled\b/iu, /\blease[sd]?\b/iu, /\bre-?arm\b/iu] },
  { theme: "mcp-footprint", patterns: [/\bidle[_ -]proxy\b/iu, /\bmemory\b/iu, /\brss\b/iu, /\boom\b/iu, /\bfootprint\b/iu, /\bmcp server\b/iu, /\bbootstrap\.cjs\b/iu, /\bcold start\b/iu, /\brespawn\b/iu] },
  { theme: "task-archive", patterns: [/\btask_archive\b/iu, /\barchive_pending\b/iu, /\barchive_due\b/iu, /\barchive handoff\b/iu, /\blink rewrite\b/iu] },
  { theme: "hook-session", patterns: [/\bsession[_ -]start\b/iu, /\bsession[_ -]end\b/iu, /\bboot[_ -]check\b/iu, /\bcopilot-session-start\b/iu, /\bclaude-session-start\b/iu, /\bturn-end\b/iu, /\bhook\b/iu] },
  { theme: "search-index", patterns: [/\bdesk_search\b/iu, /\bdesk_recall\b/iu, /\bembedding[s]?\b/iu, /\bvector\b/iu, /\breindex\b/iu, /\bsearch index\b/iu, /\bsqlite\b/iu] },
  { theme: "friction-loop", patterns: [/\bfriction_add\b/iu, /\bfriction_rollup\b/iu, /\bimprovement_next\b/iu, /\bimprovement_update\b/iu, /\bkaizen\b/iu, /\bcurator\b/iu, /\bfriction backlog\b/iu] },
  { theme: "card-format", patterns: [/\bfrontmatter\b/iu, /\btask_update\b/iu, /\btask_create\b/iu, /\btask_signoff\b/iu, /\btask_focus\b/iu, /\bcard guard\b/iu] },
  { theme: "skill-routing", patterns: [/\bcontent-routing\b/iu, /\bcontext budget\b/iu, /\bskill\b/iu, /\binstruction[s]?\b/iu] },
])

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "by", "from", "as", "is", "was",
  "are", "were", "be", "been", "being", "it", "its", "this", "that", "these", "those", "not", "no", "into", "out",
  "when", "while", "after", "before", "during", "about", "what", "why", "how", "should", "would", "could", "can",
  "desk", "system", "friction", "setup", "entry", "card", "issue", "open", "status", "happened", "hurt", "proposed",
  "fix", "context", "plugin", "class", "measure", "evidence", "jobs", "none", "yet", "still", "more", "some", "also",
  "other", "using", "used", "use", "only", "just", "over", "under", "instead", "without", "because", "failed", "error",
  "agent", "session", "work", "file", "files", "line", "call", "tool", "tools", "repo", "track",
  // Narrative words: counts, times and generic verbs say how a story was told, not what broke.
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "once", "twice", "again", "every",
  "same", "new", "now", "then", "than", "there", "which", "who", "had", "has", "have", "did", "does", "got", "get",
  "ran", "run", "runs", "running", "found", "reported", "asked", "said", "made", "itself", "own", "through",
  "hour", "hours", "minute", "minutes", "times", "today", "pdt", "pst", "utc",
  // Host names say where something happened, not what broke.
  "claude", "code", "copilot", "codex", "cli",
])

// In a large backlog, a word found in more than this share of items is too common to show a shared root cause.
const COMMON_TOKEN_SHARE = 0.05
const COMMON_TOKEN_MIN_ITEMS = 40

function safeBaseDir(deskRoot, personPrefix) {
  if (typeof deskRoot !== "string" || !path.isAbsolute(deskRoot)) return null
  const segments = personPrefix === "" ? [] : String(personPrefix).split("/")
  if (!segments.every((segment) => PREFIX_SEGMENT.test(segment) && segment !== "." && segment !== "..")) return null
  return path.join(deskRoot, ...segments)
}

function posixRel(deskRoot, absPath) {
  return deskRelativePath(deskRoot, absPath)
}

// Reads a regular, non-symlink file safely up to `maxBytes`. Returns `{ ok, text?, kind? }`.
async function readRegularFileBounded(filePath, maxBytes) {
  let stat
  try {
    stat = await fs.lstat(filePath)
  } catch (error) {
    /* istanbul ignore next -- non-ENOENT lstat failures require OS permission faults */
    return error?.code === "ENOENT" ? { ok: false, kind: "missing" } : { ok: false, kind: "unreadable" }
  }
  if (stat.isSymbolicLink()) return { ok: false, kind: "symlink" }
  if (!stat.isFile()) return { ok: false, kind: "not_regular" }
  if (stat.size > maxBytes) return { ok: false, kind: "too_large" }
  try {
    // Read synchronously: Windows refuses the swap while a file is open, and the swap blocks the event loop that would close an asynchronous read.
    const text = readFileSync(filePath, { encoding: "utf8", flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW })
    return { ok: true, text, mtimeIso: new Date(stat.mtimeMs).toISOString() }
  } catch {
    /* istanbul ignore next -- readFile after lstat fails only on concurrent chmod/unlink races */
    return { ok: false, kind: "unreadable" }
  }
}

/** Extracts unique GitHub issue and PR references from Markdown text. */
function extractGithubUrls(text) {
  const found = new Map()
  GITHUB_URL_RE.lastIndex = 0
  let match
  while ((match = GITHUB_URL_RE.exec(text)) !== null) {
    const owner = match[1]
    const repo = match[2]
    const kind = match[3] === "pull" ? "pull" : "issue"
    const number = Number(match[4])
    const fullRepo = `${owner}/${repo}`
    const url = `https://github.com/${fullRepo}/${kind === "pull" ? "pull" : "issues"}/${number}`
    const id = `${fullRepo.toLowerCase()}#${number}`
    if (!found.has(id)) found.set(id, { id, owner, repo, fullRepo, kind, number, url })
  }
  return [...found.values()]
}

/** Extracts all GitHub issue/PR refs associated with an improvement card (`key`, `kaizen_url`, `evidence`). */
export function cardGithubRefs(card) {
  const found = new Map()
  const add = (owner, repo, kind, number) => {
    const fullRepo = `${owner}/${repo}`
    const url = `https://github.com/${fullRepo}/${kind === "pull" ? "pull" : "issues"}/${number}`
    const id = `${fullRepo.toLowerCase()}#${number}`
    if (!found.has(id)) found.set(id, { id, owner, repo, fullRepo, kind, number, url })
  }
  const keyMatch = CARD_REPO_KEY_RE.exec(card.key)
  if (keyMatch !== null) add(keyMatch[1], keyMatch[2], "issue", Number(keyMatch[3]))
  if (typeof card.kaizen_url === "string") {
    for (const ref of extractGithubUrls(card.kaizen_url)) found.set(ref.id, ref)
  }
  if (typeof card.countermeasure === "string") {
    for (const ref of extractGithubUrls(card.countermeasure)) found.set(ref.id, ref)
  }
  for (const pointer of card.evidence) {
    const m = POINTER_REPO_RE.exec(pointer)
    if (m !== null) add(m[2], m[3], m[1] === "pr" ? "pull" : "issue", Number(m[4]))
  }
  return [...found.values()]
}

function contentHash(raw) {
  return createHash("sha256").update(raw.trim()).digest("hex").slice(0, 16)
}

// The name of a file that holds one entry. No slug has a dot in it, so an older track file, which can hold many, never matches.
const OWN_FILE = /\.[0-9a-f]{8}\.md$/u

/** The name an entry's own file gets: the date, the title and a hash of the text, so two entries never share a file and the same one is kept once. */
export function frictionFileName(text, { date, title }) {
  const slug = [...slugify(title).replace(/^\d{4}-\d{2}-\d{2}-?/u, "")].slice(0, 40).join("").replace(/-+$/u, "")
  return `${date}-${slug || "untitled"}.${contentHash(text).slice(0, 8)}.md`
}

/**
 * Splits a friction markdown file into structured entry objects while preserving exact raw blocks and any leading
 * header/identity comment so archiving can reassemble the remaining live entries without modifying surviving text.
 */
export function parseFrictionMarkdown(text, { filePath, fileMtimeIso = null, track = null }) {
  const normalized = text.replace(/\r\n/gu, "\n")
  // A file of its own is one entry whatever its text looks like.
  const own = OWN_FILE.test(filePath)
  const lines = own ? [""] : normalized.split("\n")
  const prefixLines = []
  let startLine = 0

  // Capture leading identity comment (`<!-- desk-friction:v2 ... -->`), `# ` document title, and intro before first entry.
  if (lines[0].startsWith("<!-- desk-friction:")) {
    prefixLines.push(lines[0])
    startLine = 1
    while (startLine < lines.length && lines[startLine].trim() === "") {
      prefixLines.push(lines[startLine])
      startLine += 1
    }
  }
  if (startLine < lines.length && /^#\s+/u.test(lines[startLine])) {
    prefixLines.push(lines[startLine])
    startLine += 1
    while (startLine < lines.length && !/^##\s+/u.test(lines[startLine]) && !/^---\s*$/u.test(lines[startLine])) {
      prefixLines.push(lines[startLine])
      startLine += 1
    }
    if (startLine < lines.length && /^---\s*$/u.test(lines[startLine])) {
      startLine += 1
    }
  }

  // Split remaining lines into raw entry blocks on `---` rules and `## ` headings (respecting fenced code blocks).
  const blocks = own && normalized.trim() !== "" ? [normalized.trim()] : []
  let current = []
  let inFence = false
  const flush = () => {
    const raw = current.join("\n").trim()
    if (raw !== "") blocks.push(raw)
    current = []
  }
  for (let i = startLine; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*```/u.test(line)) inFence = !inFence
    if (!inFence && /^---\s*$/u.test(line)) {
      flush()
      continue
    }
    if (!inFence && /^##\s+/u.test(line) && current.some((l) => l.trim() !== "")) {
      flush()
    }
    current.push(line)
  }
  flush()

  const fileDate = FILE_DATE_RE.exec(path.posix.basename(filePath))?.[1] ?? null
  const entries = blocks.map((raw, index) => {
    const closed = CLOSED_STATUS.test(raw)
    const firstNonEmpty = raw.split("\n").find((l) => l.trim() !== "").trim()
    const headingMatch = HEADING_DATE_RE.exec(firstNonEmpty)
    const sysMatch = SYSTEM_META_RE.exec(raw)
    const issueForMatch = ISSUE_FOR_RE.exec(raw)
    const kaizenForMatch = KAIZEN_FOR_RE.exec(raw)
    const cardKey = CARD_KEY_RE.exec(raw)?.[1] ?? null
    const linkedUrls = extractGithubUrls(raw)
    const deskErr = DESK_ERROR_RE.exec(raw)?.[1]
    const errorCodes = [...new Set([
      ...(deskErr ? [deskErr.toLowerCase()] : []),
      ...[...raw.matchAll(ERROR_CODE_RE)].map((m) => m[1].toLowerCase()),
    ])]
    const rawTitle = (
      headingMatch?.[2]
      ?? sysMatch?.[1]
      ?? issueForMatch?.[1]
      ?? kaizenForMatch?.[1]
      ?? firstNonEmpty.replace(/^#+\s*/u, "")
    ).trim().slice(0, 120)
    const title = rawTitle || "Untitled friction"

    const rawDate = headingMatch?.[1] ?? ISO_TS_RE.exec(raw)?.[1] ?? fileDate
    let timestamp = null
    if (rawDate !== null) {
      const parsed = Date.parse(rawDate.includes("T") ? rawDate : `${rawDate}T00:00:00.000Z`)
      if (Number.isFinite(parsed)) timestamp = new Date(parsed).toISOString()
    }
    if (timestamp === null) timestamp = fileMtimeIso

    let plugin = sysMatch?.[2].toLowerCase() ?? null
    if (plugin === null && issueForMatch !== null) {
      plugin = REPO_TO_PLUGIN[issueForMatch[2].toLowerCase()] ?? issueForMatch[2].toLowerCase()
    }
    if (plugin === null && linkedUrls.length > 0) {
      plugin = REPO_TO_PLUGIN[linkedUrls[0].fullRepo.toLowerCase()] ?? null
    }
    const detectedSubsystem = detectKnownTheme({ text: `${title} ${raw}`, errorCodes, card: null })
    if (plugin === null && (errorCodes.length > 0 || cardKey !== null || detectedSubsystem !== null || /\bdesk[_ -]?(mcp|status|doctor|search|recall|save)\b/iu.test(raw))) {
      plugin = "desk"
    }
    if (plugin === null) plugin = "setup"
    const normalizedPlugin = ownedToolFor(plugin) ?? plugin

    const frictionClass = sysMatch?.[3].toLowerCase() ?? null
    const rawSignal = sysMatch?.[4] ?? null
    const signal = rawSignal && rawSignal !== "not chosen" ? rawSignal.replace(/^`|`$/gu, "") : null

    return {
      path: filePath,
      track,
      index,
      hash: contentHash(raw),
      raw,
      closed,
      title,
      timestamp,
      card_key: cardKey,
      plugin: normalizedPlugin,
      friction_class: frictionClass,
      signal,
      error_codes: errorCodes,
      linked_urls: linkedUrls,
    }
  })

  return {
    prefix: prefixLines.join("\n").trimEnd(),
    entries,
  }
}

/**
 * Scans `_meta/friction.md`, `_meta/_friction/*.md`, `<track>/_friction/*.md` (excluding `_archive/`), and `_meta/improvement/*.md` locally
 * with strict bounds and no network calls.
 */
export async function scanOpenFriction({
  deskRoot,
  personPrefix = "",
  signal,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
}) {
  const base = safeBaseDir(deskRoot, personPrefix)
  if (base === null) return { entries: [], cards: [], open_cards: [], unreadable: true, truncated: false, skipped: {}, too_large_files: [] }
  if (signal?.aborted) return { entries: [], cards: [], open_cards: [], unreadable: true, truncated: false, skipped: {}, too_large_files: [] }

  const cardsRead = await readCards({ deskRoot, personPrefix, limit: MAX_CARD_FILES })
  const openCards = cardsRead.cards.filter((card) => card.state === "open" || card.state === "claimed")
  const settledCards = cardsRead.cards.filter((card) => card.state !== "open" && card.state !== "claimed")

  const fileTargets = []
  const metaFriction = path.join(base, "_meta", "friction.md")
  fileTargets.push({ abs: metaFriction, track: null })

  let filesNotRead = 0
  let unreadable = cardsRead.unreadable
  const skipped = { ...cardsRead.skipped }
  const noteSkip = (kind) => { skipped[kind] = (skipped[kind] ?? 0) + 1 }

  // Walk `_meta` and the top-level track folders for `_friction/*.md`, strictly skipping `_archive/` and hidden/meta folders.
  let rootEntries = []
  try {
    rootEntries = await fs.readdir(base, { withFileTypes: true })
  } catch (error) {
    /* istanbul ignore next -- non-ENOENT readdir on desk root requires OS permission fault */
    if (error?.code !== "ENOENT") unreadable = true
  }
  rootEntries.sort((a, b) => a.name.localeCompare(b.name))
  for (const dirent of rootEntries) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink() || (dirent.name !== "_meta" && /^[_.]/u.test(dirent.name))) continue
    const frictionDir = path.join(base, dirent.name, "_friction")
    let dirEntries
    try {
      const stat = await fs.lstat(frictionDir)
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      dirEntries = await fs.readdir(frictionDir, { withFileTypes: true })
    } catch {
      continue
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of dirEntries) {
      if (item.name === "_archive" || item.name.startsWith(".") || !item.name.endsWith(".md")) continue
      if (!item.isFile() || item.isSymbolicLink()) {
        noteSkip(item.isSymbolicLink() ? "symlink" : "not_regular")
        continue
      }
      if (fileTargets.length >= maxFiles) {
        filesNotRead += 1
        continue
      }
      fileTargets.push({ abs: path.join(frictionDir, item.name), track: dirent.name === "_meta" ? null : dirent.name })
    }
  }

  const entries = []
  const tooLargeFiles = []
  for (const target of fileTargets) {
    /* istanbul ignore next -- mid-loop abort tested at entry and track loop */
    if (signal?.aborted) return { entries: [], cards: [], open_cards: [], unreadable: true, truncated: false, skipped, too_large_files: tooLargeFiles }
    const read = await readRegularFileBounded(target.abs, maxFileBytes)
    if (!read.ok) {
      if (read.kind !== "missing") {
        noteSkip(read.kind)
        if (read.kind === "too_large") tooLargeFiles.push(posixRel(deskRoot, target.abs))
      }
      continue
    }
    const rel = posixRel(deskRoot, target.abs)
    const parsed = parseFrictionMarkdown(read.text, { filePath: rel, fileMtimeIso: read.mtimeIso, track: target.track })
    for (const entry of parsed.entries) {
      if (!entry.closed) entries.push(entry)
    }
  }

  return {
    entries,
    cards: cardsRead.cards,
    open_cards: openCards,
    settled_cards: settledCards,
    unreadable,
    truncated: cardsRead.truncated || filesNotRead > 0,
    files_not_read: filesNotRead,
    cards_not_read: cardsRead.not_read,
    skipped,
    too_large_files: tooLargeFiles,
  }
}

// ---------------------------------------------------------------------------
// Batched GraphQL GitHub issue/PR reconciliation (1 GraphQL query per repo)

function buildBatchGraphqlQuery(numbers) {
  const selections = numbers.map((num, index) => (
    `i${index}: issueOrPullRequest(number: ${num}) {\n` +
    `      __typename\n` +
    `      ... on Issue { number state stateReason url closedAt closedByPullRequestsReferences(first: 3) { nodes { url merged mergedAt } } }\n` +
    `      ... on PullRequest { number state url merged mergedAt closedAt }\n` +
    `    }`
  )).join("\n    ")
  return `query($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n    ${selections}\n  }\n}`
}

async function defaultGraphqlRunner({ owner, repo, query, env, runGh }) {
  /* istanbul ignore next -- default invokes real gh CLI */
  const gh = runGh ?? ghRunner({ env })
  const res = await gh(["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${repo}`], { timeoutMs: 30_000 })
  if (res.spawnError === "ENOENT") return { ok: false, code: "gh_missing" }
  if (res.timedOut === true) return { ok: false, code: "timeout" }
  let parsed = null
  try {
    parsed = JSON.parse(String(res.stdout ?? ""))
    if (parsed && typeof parsed === "object" && parsed.data?.repository) {
      return { ok: true, data: parsed.data, errors: parsed.errors ?? [] }
    }
  } catch {
    // fall through to failure code
  }
  const failureCode = graphqlFailureCode(parsed, res.stderr)
  if (failureCode) return { ok: false, code: failureCode }
  return { ok: false, code: res.code !== 0 ? "gh_failed" : "unexpected_answer" }
}

// Name the two failures a caller acts on differently: a rate limit (stop asking GitHub, call again after it resets)
// and a repository this gh sign-in cannot see (another account owns it). Everything else stays gh_failed.
function graphqlFailureCode(parsed, stderr) {
  const said = `${JSON.stringify(Array.isArray(parsed?.errors) ? parsed.errors : [])} ${String(stderr)}`
  if (/"type":"RATE_LIMIT|\brate limit\b/iu.test(said)) return "rate_limited"
  if (/Could not resolve to a Repository\b/u.test(said)) return "repo_not_found"
  return null
}

const VALID_PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d{0,8}$/u

export async function reconcileGithubRefs(refs, { env = process.env, graphqlRunner = defaultGraphqlRunner, runGh, batchSize = DEFAULT_GRAPHQL_BATCH }) {
  const byRepo = new Map()
  for (const ref of refs) {
    const repoKey = ref.fullRepo.toLowerCase()
    if (!byRepo.has(repoKey)) byRepo.set(repoKey, { owner: ref.owner, repo: ref.repo, fullRepo: ref.fullRepo, numbers: new Set() })
    byRepo.get(repoKey).numbers.add(ref.number)
  }
  const states = new Map()
  const errors = []
  let queriesRun = 0
  let rateLimited = false

  for (const [repoKey, group] of byRepo.entries()) {
    const allNumbers = [...group.numbers].sort((a, b) => a - b)
    for (let offset = 0; offset < allNumbers.length; offset += batchSize) {
      const chunk = allNumbers.slice(offset, offset + batchSize)
      let response
      // Once GitHub says the limit is spent, every further query fails the same way and only pushes the reset back.
      if (rateLimited) {
        response = { ok: false, code: "rate_limited" }
      } else {
        const query = buildBatchGraphqlQuery(chunk)
        queriesRun += 1
        try {
          response = await graphqlRunner({ owner: group.owner, repo: group.repo, fullRepo: group.fullRepo, numbers: chunk, query, env, ...(runGh ? { runGh } : {}) })
        } catch {
          response = { ok: false, code: "gh_failed" }
        }
      }
      if (!response?.ok || !response.data?.repository) {
        if (response?.code === "rate_limited") rateLimited = true
        errors.push({ repo: group.fullRepo, code: response?.code ?? "gh_failed" })
        for (const num of chunk) states.set(`${repoKey}#${num}`, { state: "unknown", resolved: false, url: null, merged_pr_url: null })
        continue
      }
      const repository = response.data.repository
      for (let i = 0; i < chunk.length; i += 1) {
        const num = chunk[i]
        const id = `${repoKey}#${num}`
        const node = repository[`i${i}`]
        if (!node || typeof node !== "object") {
          states.set(id, { state: "unknown", resolved: false, url: null, merged_pr_url: null })
          continue
        }
        if (node.__typename === "PullRequest") {
          const merged = node.merged === true || node.state === "MERGED"
          const url = typeof node.url === "string" && VALID_PR_URL.test(node.url) ? node.url : null
          states.set(id, {
            kind: "pull",
            state: merged ? "MERGED" : (node.state === "CLOSED" ? "CLOSED_UNMERGED" : "OPEN"),
            resolved: merged,
            url,
            merged_pr_url: merged ? url : null,
            closed_at: node.mergedAt ?? node.closedAt ?? null,
          })
        } else if (node.__typename === "Issue") {
          const closed = node.state === "CLOSED"
          const closingNodes = Array.isArray(node.closedByPullRequestsReferences?.nodes) ? node.closedByPullRequestsReferences.nodes : []
          const mergedPr = closingNodes.find((pr) => pr?.merged === true && typeof pr.url === "string" && VALID_PR_URL.test(pr.url))
          states.set(id, {
            kind: "issue",
            state: closed ? "CLOSED" : "OPEN",
            state_reason: typeof node.stateReason === "string" ? node.stateReason : null,
            resolved: closed,
            url: typeof node.url === "string" ? node.url : null,
            merged_pr_url: mergedPr?.url ?? null,
            closed_at: node.closedAt ?? null,
          })
        } else {
          states.set(id, { state: "unknown", resolved: false, url: null, merged_pr_url: null })
        }
      }
    }
  }
  return { states, errors, queries_run: queriesRun }
}

// ---------------------------------------------------------------------------
// Root-cause clustering

function extractTokens(text) {
  const words = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/gu, " ")
    .replace(/`[^`]*`/gu, (m) => m.slice(1, -1))
    .replace(/[^a-z0-9_-]+/gu, " ")
    .split(/\s+/u)
    .map((w) => w.replace(/^[-_]+|[-_]+$/gu, ""))
    .filter((w) => w.length >= 3 && !/^\d+$/u.test(w) && !/^\d{4}-\d{2}(?:-\d{2})?$/u.test(w) && !STOPWORDS.has(w))
  return [...new Set(words)]
}

function detectKnownTheme({ text, errorCodes, card }) {
  if (card?.source === "andon") return "andon"
  if (card?.source === "reconcile_class") return `reconcile-${card.key.slice("reconcile_class:".length).replace(/_/gu, "-")}`
  if (card?.source === "flush_health") return "factory-flush"
  if (card?.source === "loop_alarm") return `loop-${card.key.slice("loop_alarm:".length).replace(/[:_]/gu, "-")}`
  const combined = `${text} ${errorCodes.join(" ")}`
  for (const detector of SUBSYSTEM_THEMES) {
    if (detector.patterns.some((re) => re.test(combined))) return detector.theme
  }
  return null
}

function refResolution(refs, reconciledStates) {
  if (refs.length === 0) return { resolved: false, merged_pr_url: null, resolved_urls: [] }
  let mergedPrUrl = null
  const resolvedUrls = []
  for (const ref of refs) {
    const info = reconciledStates.get(ref.id)
    if (!info || info.resolved !== true) return { resolved: false, merged_pr_url: null, resolved_urls: [] }
    if (info.merged_pr_url && mergedPrUrl === null) mergedPrUrl = info.merged_pr_url
    resolvedUrls.push(info.url ?? ref.url)
  }
  return { resolved: true, merged_pr_url: mergedPrUrl, resolved_urls: resolvedUrls }
}

/**
 * Links open improvement cards with open friction entries, separates `already_resolved` items (when `reconciledStates`
 * is provided), and clusters remaining open items into ranked root-cause clusters.
 */
export function clusterOpenFriction({
  entries,
  openCards,
  settledCards = [],
  reconciledStates = null,
  thresholds = DEFAULT_DRAIN_THRESHOLDS,
  now = new Date(),
  limit = DEFAULT_CLUSTER_LIMIT,
}) {
  const nowMs = new Date(now).getTime()
  const effectiveThresholds = {
    min_cluster_size: thresholds.min_cluster_size,
    max_open_items: thresholds.max_open_items,
    max_age_hours: thresholds.max_age_hours,
  }

  // Index open cards by key and by linked GitHub issue id so entries link cleanly.
  const cardsByKey = new Map(openCards.map((card) => [card.key, card]))
  const settledCardsByKey = new Map(settledCards.filter((card) => !cardsByKey.has(card.key)).map((card) => [card.key, card]))
  const cardRefsByKey = new Map(openCards.map((card) => [card.key, cardGithubRefs(card)]))
  const cardByIssueId = new Map()
  for (const card of openCards) {
    for (const ref of cardRefsByKey.get(card.key)) {
      if (!cardByIssueId.has(ref.id)) cardByIssueId.set(ref.id, card.key)
    }
  }

  const alreadyResolved = []
  const resolvedCardKeys = new Set()
  const resolvedEntryKeys = new Set()

  // Step 1: Identify already_resolved cards and friction entries under strict evidence rules.
  if (reconciledStates !== null) {
    for (const card of openCards) {
      const linkedEntries = entries.filter((e) => e.card_key === card.key)
      const allRefs = [...cardRefsByKey.get(card.key)]
      for (const e of linkedEntries) {
        for (const r of e.linked_urls) if (!allRefs.some((x) => x.id === r.id)) allRefs.push(r)
      }
      const verdict = refResolution(allRefs, reconciledStates)
      if (verdict.resolved) {
        resolvedCardKeys.add(card.key)
        alreadyResolved.push({
          kind: "card",
          card_key: card.key,
          plugin: card.plugin,
          title: card.title,
          claimed: card.state === "claimed",
          merged_pr_url: verdict.merged_pr_url,
          resolved_urls: verdict.resolved_urls,
          recommended_action: "reconcile_closed",
        })
      }
    }
    for (const entry of entries) {
      const entryId = `${entry.path}#${entry.index}`
      const linkedCardKey = entry.card_key && cardsByKey.has(entry.card_key)
        ? entry.card_key
        : entry.linked_urls.map((r) => cardByIssueId.get(r.id)).find(Boolean) ?? null
      // An entry whose card key names a card already shipped or closed (for example by a triage sweep that did not
      // archive its entries) is settled by that card's disposition.
      const settledCard = linkedCardKey === null && entry.card_key ? settledCardsByKey.get(entry.card_key) ?? null : null
      const cardResolved = (linkedCardKey !== null && resolvedCardKeys.has(linkedCardKey)) || settledCard !== null
      const entryVerdict = refResolution(entry.linked_urls, reconciledStates)
      // Strict evidence: if an entry links directly to GitHub URLs, EVERY linked URL must be resolved;
      // a resolved card key alone resolves an entry only when the entry has no unresolved links of its own.
      const isEntryResolved = entry.linked_urls.length > 0
        ? entryVerdict.resolved
        : cardResolved
      if (isEntryResolved) {
        resolvedEntryKeys.add(entryId)
        const cardRecord = alreadyResolved.find((r) => r.kind === "card" && r.card_key === linkedCardKey)
        alreadyResolved.push({
          kind: "entry",
          path: entry.path,
          index: entry.index,
          hash: entry.hash,
          title: entry.title,
          card_key: linkedCardKey,
          merged_pr_url: entryVerdict.merged_pr_url ?? cardRecord?.merged_pr_url ?? null,
          resolved_urls: entryVerdict.resolved_urls.length > 0 ? entryVerdict.resolved_urls : cardRecord?.resolved_urls ?? [],
          ...(settledCard !== null
            ? { settled_card: { key: settledCard.key, state: settledCard.state, countermeasure: settledCard.countermeasure ?? null } }
            : {}),
          recommended_action: "reconcile_closed",
        })
      }
    }
  }

  // Step 2: Build unified open work items (each entry links to its open card without double counting;
  // unlinked open cards become their own item).
  const linkedCardSet = new Set()
  const items = []
  for (const entry of entries) {
    const entryId = `${entry.path}#${entry.index}`
    if (resolvedEntryKeys.has(entryId)) continue
    let card = entry.card_key && cardsByKey.has(entry.card_key) ? cardsByKey.get(entry.card_key) : null
    if (card === null) {
      const matchedKey = entry.linked_urls.map((r) => cardByIssueId.get(r.id)).find(Boolean)
      if (matchedKey) card = cardsByKey.get(matchedKey)
    }
    if (card !== null && resolvedCardKeys.has(card.key)) continue
    if (card !== null) linkedCardSet.add(card.key)
    const allUrls = [...entry.linked_urls.map((r) => r.url)]
    if (card !== null) {
      for (const r of cardRefsByKey.get(card.key)) if (!allUrls.includes(r.url)) allUrls.push(r.url)
    }
    const plugin = (card?.plugin ?? entry.plugin).toLowerCase()
    // Detect subsystems from what the entry is about (its title and card), not every word of its narrative,
    // so a passing mention of "hook" or "skill" in a long body doesn't misfile it.
    const text = `${entry.title} ${card?.title ?? ""}`
    const knownTheme = detectKnownTheme({ text, errorCodes: entry.error_codes, card })
    const tokens = extractTokens(`${entry.title} ${entry.friction_class ?? ""} ${card?.title ?? ""}`)
    const ts = entry.timestamp ?? card?.opened_at ?? new Date(nowMs).toISOString()
    items.push({
      plugin,
      knownTheme,
      frictionClass: entry.friction_class ?? card?.source ?? "other",
      signal: entry.signal ?? card?.signal ?? null,
      tokens,
      card,
      entry,
      linkedUrls: allUrls,
      timestamp: ts,
      isAndon: card?.source === "andon",
    })
  }
  for (const card of openCards) {
    if (resolvedCardKeys.has(card.key) || linkedCardSet.has(card.key)) continue
    const plugin = card.plugin.toLowerCase()
    const knownTheme = detectKnownTheme({ text: `${card.title} ${card.key}`, errorCodes: [], card })
    const tokens = extractTokens(`${card.title} ${card.signal ?? ""}`)
    items.push({
      plugin,
      knownTheme,
      frictionClass: card.source,
      signal: card.signal,
      tokens,
      card,
      entry: null,
      linkedUrls: cardRefsByKey.get(card.key).map((r) => r.url),
      timestamp: card.opened_at,
      isAndon: card.source === "andon",
    })
  }

  // Words that appear across a large share of a big backlog (a host, an operator's name, a common verb) can't show
  // that two items share a root cause, so they don't count toward token matches or cluster names.
  if (items.length >= COMMON_TOKEN_MIN_ITEMS) {
    const docFreq = new Map()
    for (const item of items) for (const token of item.tokens) docFreq.set(token, (docFreq.get(token) ?? 0) + 1)
    const maxDocFreq = Math.floor(items.length * COMMON_TOKEN_SHARE)
    for (const item of items) item.tokens = item.tokens.filter((token) => docFreq.get(token) <= maxDocFreq)
  }

  // Step 3: Group items by `(plugin, theme)` using known subsystem themes first, then conservative token/issue overlap.
  const buckets = new Map()
  const unmappedByPlugin = new Map()
  const addToBucket = (plugin, theme, item) => {
    const id = `${plugin}:${theme}`
    if (!buckets.has(id)) buckets.set(id, { cluster_id: id, plugin, theme, items: [] })
    buckets.get(id).items.push(item)
  }

  for (const item of items) {
    if (item.knownTheme !== null) {
      addToBucket(item.plugin, item.knownTheme, item)
    } else {
      if (!unmappedByPlugin.has(item.plugin)) unmappedByPlugin.set(item.plugin, [])
      unmappedByPlugin.get(item.plugin).push(item)
    }
  }

  // Complete-linkage clustering within each plugin for non-subsystem items: two items match when they share a card
  // key or a linked GitHub issue URL (a strong link), or >= 2 distinctive tokens (or same signal or non-generic
  // friction_class + >= 1 distinctive token). Groups merge only on a strong link or when every pair across them
  // matches, so loosely similar entries can't chain transitively into one catch-all cluster.
  for (const [plugin, group] of unmappedByPlugin.entries()) {
    const n = group.length
    const strong = (a, b) => (a.card !== null && b.card !== null && a.card.key === b.card.key)
      || a.linkedUrls.some((u) => b.linkedUrls.includes(u))
    const tokenMatch = (a, b) => {
      const sharedTokens = a.tokens.filter((t) => b.tokens.includes(t))
      const sameClass = a.frictionClass !== "other" && a.frictionClass === b.frictionClass
      const sameSignal = a.signal !== null && a.signal === b.signal
      return sharedTokens.length >= 2 || (sameSignal && sharedTokens.length >= 1) || (sameClass && sharedTokens.length >= 1)
    }
    const match = group.map(() => new Uint8Array(n))
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const m = strong(group[i], group[j]) ? 2 : tokenMatch(group[i], group[j]) ? 1 : 0
        match[i][j] = m
        match[j][i] = m
      }
    }
    const componentOf = group.map((_, i) => i)
    const byRoot = new Map(group.map((_, i) => [i, [i]]))
    const merge = (a, b) => {
      for (const k of byRoot.get(b)) componentOf[k] = a
      byRoot.get(a).push(...byRoot.get(b))
      byRoot.delete(b)
    }
    // Strong links first (same card or issue), then token links under complete linkage.
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        if (match[i][j] === 2 && componentOf[i] !== componentOf[j]) merge(componentOf[i], componentOf[j])
      }
    }
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const a = componentOf[i]
        const b = componentOf[j]
        if (match[i][j] === 0 || a === b) continue
        const left = byRoot.get(a)
        const right = byRoot.get(b)
        if (left.every((x) => right.every((y) => match[x][y] !== 0))) merge(a, b)
      }
    }
    const components = new Map()
    for (const [root, indexes] of byRoot.entries()) components.set(root, indexes.map((i) => group[i]))
    for (const members of components.values()) {
      const freq = new Map()
      for (const m of members) {
        for (const token of m.tokens) freq.set(token, (freq.get(token) ?? 0) + 1)
      }
      const topTokens = [...freq.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 2)
        .map(([token]) => token)
      const baseSlug = topTokens.length > 0
        ? topTokens.join("-")
        : (members[0].signal ?? members[0].frictionClass).replace(/[^a-z0-9-]+/gu, "-")
      let theme = baseSlug
      let suffix = 2
      while (buckets.has(`${plugin}:${theme}`)) {
        theme = `${baseSlug}-${suffix}`
        suffix += 1
      }
      for (const m of members) addToBucket(plugin, theme, m)
    }
  }

  // Step 4: Materialize cluster summaries and apply drain thresholds.
  const allClusters = [...buckets.values()].map((bucket) => {
    const timestamps = bucket.items.map((item) => Date.parse(item.timestamp)).filter(Number.isFinite).sort((a, b) => a - b)
    const oldestMs = timestamps[0]
    const newestMs = timestamps.at(-1)
    const oldestAgeHours = Math.max(0, Math.round(((nowMs - oldestMs) / HOUR_MS) * 10) / 10)
    const cardKeys = [...new Set(bucket.items.map((item) => item.card?.key).filter(Boolean))].sort()
    const linkedIssues = [...new Set(bucket.items.flatMap((item) => item.linkedUrls))].sort()
    const frictionRefs = bucket.items
      .filter((item) => item.entry !== null)
      .map((item) => ({ path: item.entry.path, index: item.entry.index, hash: item.entry.hash, title: item.entry.title }))
    const hasAndon = bucket.items.some((item) => item.isAndon)
    const meetsThreshold = hasAndon
      || bucket.items.length >= effectiveThresholds.min_cluster_size
      || oldestAgeHours >= effectiveThresholds.max_age_hours
    return {
      cluster_id: bucket.cluster_id,
      plugin: bucket.plugin,
      theme: bucket.theme,
      count: bucket.items.length,
      oldest_at: new Date(oldestMs).toISOString(),
      newest_at: new Date(newestMs).toISOString(),
      oldest_age_hours: oldestAgeHours,
      has_andon: hasAndon,
      claimed: bucket.items.some((item) => item.card?.state === "claimed"),
      card_keys: cardKeys,
      friction_refs: frictionRefs,
      linked_issues: linkedIssues,
      recommended_action: meetsThreshold ? "drain_cluster" : "single_wait",
    }
  })

  // Sort deterministically: andon first -> count desc -> oldest first -> cluster_id asc.
  allClusters.sort((a, b) => (
    Number(b.has_andon) - Number(a.has_andon)
    || b.count - a.count
    || a.oldest_at.localeCompare(b.oldest_at)
    || a.cluster_id.localeCompare(b.cluster_id)
  ))

  const totalOpen = items.length
  const drainDue = allClusters.some((c) => c.recommended_action === "drain_cluster")
    || totalOpen >= effectiveThresholds.max_open_items

  // Backlog-overflow fallback: if total_open >= max_open_items triggered drain_due with no single cluster above threshold,
  // promote the top-ranked cluster(s) to `drain_cluster` so `ready_clusters` is never empty when `drain_due` is true.
  if (drainDue && !allClusters.some((c) => c.recommended_action === "drain_cluster") && allClusters.length > 0) {
    allClusters[0].recommended_action = "drain_cluster"
  }

  const readyClusters = allClusters.filter((c) => c.recommended_action === "drain_cluster")
  const boundedLimit = Math.min(limit, 200)
  const clustersTruncated = allClusters.length > boundedLimit

  return {
    thresholds: effectiveThresholds,
    totals: {
      open_cards: openCards.length - resolvedCardKeys.size,
      open_entries: entries.length - resolvedEntryKeys.size,
      total_open: totalOpen,
      already_resolved: alreadyResolved.length,
      clusters_total: allClusters.length,
      clusters_ready: readyClusters.length,
    },
    drain_due: drainDue,
    ready_clusters: readyClusters.slice(0, boundedLimit),
    clusters: allClusters.slice(0, boundedLimit),
    clusters_truncated: clustersTruncated,
    already_resolved: alreadyResolved,
  }
}

// ---------------------------------------------------------------------------
// Single-motion friction archiving

function withUpdatedStatusLine(rawEntry, statusText) {
  const statusLine = `**Status**: ${statusText}`
  if (STATUS_LINE.test(rawEntry)) return rawEntry.replace(STATUS_LINE, `$1${statusText}`)
  return `${rawEntry.trimEnd()}\n\n${statusLine}`
}

export async function archiveFrictionEntries({
  deskRoot,
  personPrefix = "",
  targets,
  statusTextFor,
  spawnGit = spawnSync,
  schedulePush = schedulePushDefault,
  commit = true,
  extraCommitPaths = [],
  commitMessage = "friction: archive resolved entries",
  search = null,
}) {
  if (targets.length === 0) {
    return { status: "no_change", archived_count: 0, modified_paths: [] }
  }
  const base = safeBaseDir(deskRoot, personPrefix)
  if (base === null) return { status: "refused", result: "invalid_location", archived_count: 0, modified_paths: [] }

  const byFile = new Map()
  for (const target of targets) {
    if (!byFile.has(target.path)) byFile.set(target.path, [])
    byFile.get(target.path).push(target)
  }

  const absFilesToTouch = []
  for (const rel of byFile.keys()) {
    const abs = path.resolve(deskRoot, ...rel.split("/"))
    if (!abs.startsWith(base + path.sep)) {
      return { status: "refused", result: "invalid_location", archived_count: 0, modified_paths: [] }
    }
    const companions = OWN_FILE.test(rel) && lstatSync(abs, { throwIfNoEntry: false })?.isFile()
      ? ["friction", "lesson"].flatMap(kind => placeNames(abs, kind).map(name => path.join(path.dirname(abs), name)))
      : []
    for (const file of companions) {
      const stat = lstatSync(file)
      const dest = path.join(path.dirname(file), "_archive", path.basename(file))
      if (!stat.isFile() || stat.nlink !== 1 || lstatSync(dest, { throwIfNoEntry: false })) {
        return { status: "refused", result: "dirty_friction_file", archived_count: 0, modified_paths: [] }
      }
    }
    absFilesToTouch.push({ rel, abs, companions })
  }

  const isGit = commit && isGitRepository(deskRoot, spawnGit)
  if (isGit) {
    for (const { abs, companions } of absFilesToTouch) {
      if (!stagingAllowed(abs, spawnGit) || companions.some(file => !stagingAllowed(file, spawnGit) || !headHoldsStaged(path.dirname(file), [path.basename(file)], spawnGit))) {
        return { status: "refused", result: "dirty_friction_file", archived_count: 0, modified_paths: [] }
      }
    }
  }

  const modifiedRelPaths = new Set(extraCommitPaths)
  const movedPlaces = []
  let archivedCount = 0

  for (const { rel, abs, companions } of absFilesToTouch) {
    const read = await readRegularFileBounded(abs, DEFAULT_MAX_FILE_BYTES)
    if (!read.ok) continue
    const wanted = new Map(byFile.get(rel).map((target) => [target.hash, target]))
    const leaves = (entry) => wanted.has(entry.hash) && !entry.closed
    const parse = (text) => parseFrictionMarkdown(text, { filePath: rel, fileMtimeIso: read.mtimeIso })
    const moved = parse(read.text).entries.filter(leaves)
    if (moved.length === 0) continue
    const settled = (raw, entry) => `${withUpdatedStatusLine(raw.trimEnd(), statusTextFor(entry, wanted.get(entry.hash)))}\n`

    // `<track>/_friction/x.md` and `_meta/_friction/x.md` go to the `_archive` beside them, and entries of `_meta/friction.md` to `_meta/_friction/_archive`.
    const folder = path.dirname(abs)
    const archive = path.join(path.basename(folder) === "_friction" ? folder : path.join(folder, "_friction"), "_archive")
    await fs.mkdir(archive, { recursive: true })
    if (OWN_FILE.test(rel)) {
      const dest = path.join(archive, path.basename(abs))
      try {
        renameWithRetry(abs, dest)
      } catch (error) {
        if (error.code === "ENOENT") continue // Another session archived it first.
        throw error
      }
      updateFileSync(dest, (text) => settled(text, moved[0]), { newestWins: true })
      for (const file of companions) {
        const target = path.join(archive, path.basename(file))
        renameWithRetry(file, target)
        movedPlaces.push(posixRel(deskRoot, file), posixRel(deskRoot, target))
      }
      modifiedRelPaths.add(posixRel(deskRoot, dest))
    } else {
      // An older log with many entries. Each gets its own archive file first, so stopping halfway leaves an entry in both places, never in neither.
      for (const entry of moved) {
        const dest = path.join(archive, frictionFileName(entry.raw, { date: entry.timestamp.slice(0, 10), title: entry.title }))
        updateFileSync(dest, () => settled(entry.raw, entry), { mode: 0o666, newestWins: true })
        modifiedRelPaths.add(posixRel(deskRoot, dest))
      }
      updateFileSync(abs, (text) => {
        const { prefix, entries } = parse(text ?? "")
        const left = [prefix, entries.filter((entry) => !leaves(entry)).map((entry) => entry.raw).join("\n\n---\n\n")].filter((part) => part !== "").join("\n\n")
        return entries.some(leaves) ? left && `${left}\n` : null
      })
    }
    modifiedRelPaths.add(rel)
    archivedCount += moved.length
  }

  const relList = [...modifiedRelPaths]
  for (const rel of relList) search?.noteChange(rel)

  if (!commit || relList.length === 0) {
    return { status: archivedCount > 0 ? "archived" : "no_change", archived_count: archivedCount, modified_paths: relList }
  }
  if (!isGit) {
    return { status: "archived", archived_count: archivedCount, modified_paths: relList, commit: "not_git" }
  }
  const commitErr = stageAndCommitFiles(deskRoot, [...relList, ...movedPlaces], commitMessage, spawnGit, deskRoot)
  if (commitErr) {
    return { status: "archived", archived_count: archivedCount, modified_paths: relList, commit: commitErr }
  }
  schedulePush({ root: deskRoot })
  return { status: "archived", archived_count: archivedCount, modified_paths: relList, commit: "committed" }
}

function commitPathsOutcome({ deskRoot, relPaths, commitMessage, spawnGit, schedulePush, okOutcome = "committed" }) {
  if (!isGitRepository(deskRoot, spawnGit)) return "not_git"
  const err = stageAndCommitFiles(deskRoot, relPaths, commitMessage, spawnGit, deskRoot)
  if (err) return err
  schedulePush({ root: deskRoot })
  return okOutcome
}

export async function rollupFriction({
  deskRoot,
  personPrefix = "",
  reconcile = false,
  apply = false,
  archiveCluster = null,
  resolution = "",
  minClusterSize,
  maxOpenItems,
  maxAgeHours,
  limit = DEFAULT_CLUSTER_LIMIT,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  env = process.env,
  now = new Date(),
  signal,
  graphqlRunner = defaultGraphqlRunner,
  runGh,
  spawnGit = spawnSync,
  schedulePush = schedulePushDefault,
  search = null,
}) {
  const config = readDrainConfig({ deskRoot, personPrefix })
  if (apply && !reconcile && archiveCluster === null) {
    return {
      status: "refused",
      code: "apply_requires_reconcile",
      message: "Call friction_rollup with reconcile: true or archive_cluster when apply is true.",
    }
  }
  const thresholds = {
    min_cluster_size: minClusterSize ?? config.thresholds.min_cluster_size,
    max_open_items: maxOpenItems ?? config.thresholds.max_open_items,
    max_age_hours: maxAgeHours ?? config.thresholds.max_age_hours,
  }

  const scanned = await scanOpenFriction({ deskRoot, personPrefix, signal, maxFiles, maxFileBytes })
  if (scanned.unreadable) {
    return { status: "refused", code: "unreadable_folder", message: "Check the desk's _meta/improvement and friction folders, then call friction_rollup again." }
  }
  const warnings = scanned.too_large_files.length > 0
    ? [`Skipped ${scanned.too_large_files.length} friction file(s) exceeding ${maxFileBytes} bytes (${scanned.too_large_files.join(", ")}); archive resolved entries so friction_rollup can scan them.`]
    : []
  if (scanned.files_not_read > 0) {
    warnings.push(`${scanned.files_not_read} friction file(s) past the limit of ${maxFiles} were not read, so every count here is too low; archive resolved entries, then call friction_rollup again.`)
  }
  if (scanned.cards_not_read > 0) {
    warnings.push(`${scanned.cards_not_read} improvement card file(s) past the limit of ${MAX_CARD_FILES} were not read, so a cluster shown here may already have a card; archive finished cards, then call friction_rollup again.`)
  }
  const warningFields = {
    ...(warnings.length > 0 ? { warnings, skipped: scanned.skipped } : {}),
    ...(scanned.truncated ? { truncated: true, files_not_read: scanned.files_not_read, cards_not_read: scanned.cards_not_read } : {}),
  }

  let reconciledStates = null
  let reconcileErrors = []
  let queriesRun = 0
  if (reconcile) {
    const allRefs = []
    const seen = new Set()
    const pushRef = (ref) => {
      if (!seen.has(ref.id)) {
        seen.add(ref.id)
        allRefs.push(ref)
      }
    }
    for (const card of scanned.open_cards) for (const ref of cardGithubRefs(card)) pushRef(ref)
    for (const entry of scanned.entries) for (const ref of entry.linked_urls) pushRef(ref)
    if (allRefs.length > 0) {
      const rec = await reconcileGithubRefs(allRefs, { env, graphqlRunner, runGh })
      reconciledStates = rec.states
      reconcileErrors = rec.errors
      queriesRun = rec.queries_run
    } else {
      reconciledStates = new Map()
    }
  }

  const clustered = clusterOpenFriction({
    entries: scanned.entries,
    openCards: scanned.open_cards,
    settledCards: scanned.settled_cards,
    reconciledStates,
    thresholds,
    now,
    limit,
  })

  if (archiveCluster !== null) {
    const cluster = clustered.clusters.find((c) => c.cluster_id === archiveCluster)
    if (!cluster) {
      return { status: "refused", code: "cluster_not_found", message: "Call friction_rollup without archive_cluster first, then pass an existing cluster_id." }
    }
    const resolved = resolution.trim()
    const archived = await archiveFrictionEntries({
      deskRoot,
      personPrefix,
      targets: cluster.friction_refs,
      statusTextFor: () => resolved || "closed, with no resolution given.",
      spawnGit,
      schedulePush,
      commit: true,
      commitMessage: `friction: archive cluster ${cluster.cluster_id}`,
      search,
    })
    if (archived.status === "refused") {
      return { status: "refused", code: "dirty_friction_file", message: "Commit or stash uncommitted friction edits, then call friction_rollup again." }
    }
    return {
      status: "ok",
      summary: `Archived ${archived.archived_count} friction item(s) from cluster ${cluster.cluster_id}.`,
      archived_cluster: { cluster_id: cluster.cluster_id, archived_entries: archived.archived_count, commit: archived.commit },
      ...(cluster.card_keys.length > 0 ? { cards_note: `Call improvement_update with ${JSON.stringify({ key: cluster.card_keys[0], card_keys: cluster.card_keys, state: "closed_unverified", close_reason: "reconciled" })} if the work is done. This cluster's improvement cards are still open, so they can still be picked up.` } : {}),
      ...(resolved === "" && archived.archived_count > 0 ? { resolution_note: "Pass `resolution` next time, as a pull request link or one line: these entries say only that they were closed, so a reader can't tell why." } : {}),
      ...clustered,
      ...warningFields,
    }
  }

  let applied = null
  if (apply && reconcile) {
    const cardEntries = clustered.already_resolved
      .filter((item) => item.kind === "card")
      .map((item) => ({
        key: item.card_key,
        patch: item.merged_pr_url
          ? { state: "shipped", countermeasure: item.merged_pr_url }
          : { state: "closed_unverified", close_reason: "reconciled" },
      }))
    const shippedCards = []
    const closedCards = []
    const cardRelPaths = []
    if (cardEntries.length > 0) {
      const batch = await updateCardsBatch({ deskRoot, personPrefix, entries: cardEntries, systemReconcile: true, now })
      /* istanbul ignore else -- another session settling the same cards since the scan */
      if (batch.result === "updated") {
        for (const card of batch.cards) {
          if (card.state === "shipped") shippedCards.push(card.key)
          else closedCards.push(card.key)
        }
        for (const abs of batch.files) {
          const rel = posixRel(deskRoot, abs)
          cardRelPaths.push(rel)
          search?.noteChange(rel)
        }
      }
    }

    const entryTargets = clustered.already_resolved
      .filter((item) => item.kind === "entry")
      .map((item) => ({ path: item.path, index: item.index, hash: item.hash, resolved_urls: item.resolved_urls, merged_pr_url: item.merged_pr_url, settled_card: item.settled_card ?? null }))

    let archivedEntries = 0
    let commitOutcome = "no_change"
    if (entryTargets.length > 0) {
      const archived = await archiveFrictionEntries({
        deskRoot,
        personPrefix,
        targets: entryTargets,
        statusTextFor: (_entry, target) => (
          target.merged_pr_url
            ? `reconciled — resolved by merged PR ${target.merged_pr_url}.`
            : target.settled_card !== null && target.resolved_urls.length === 0
              ? `reconciled — improvement card ${target.settled_card.key} already ${target.settled_card.state}${target.settled_card.countermeasure ? ` (${target.settled_card.countermeasure})` : ""}.`
              : `reconciled — linked GitHub issue already closed (${target.resolved_urls.join(", ")}).`
        ),
        now,
        spawnGit,
        schedulePush,
        commit: true,
        extraCommitPaths: cardRelPaths,
        commitMessage: `friction: reconcile ${shippedCards.length + closedCards.length} card(s) and ${entryTargets.length} entry/entries`,
        search,
      })
      if (archived.status === "refused") {
        commitOutcome = cardRelPaths.length > 0
          ? commitPathsOutcome({ deskRoot, relPaths: cardRelPaths, commitMessage: `improvement: reconcile ${cardRelPaths.length} card(s)`, spawnGit, schedulePush, okOutcome: "committed_cards_only" })
          : archived.result
      } else {
        archivedEntries = archived.archived_count
        commitOutcome = archived.commit
      }
    } else if (cardRelPaths.length > 0) {
      commitOutcome = commitPathsOutcome({ deskRoot, relPaths: cardRelPaths, commitMessage: `improvement: reconcile ${cardRelPaths.length} card(s)`, spawnGit, schedulePush })
    }

    applied = {
      shipped_cards: shippedCards,
      closed_cards: closedCards,
      archived_entries: archivedEntries,
      commit: commitOutcome,
    }
  }

  const baseSummary = clustered.drain_due
    ? `Drain due: ${clustered.totals.clusters_ready} ready cluster(s) across ${clustered.totals.total_open} open item(s); top cluster is ${clustered.ready_clusters[0].cluster_id}.`
    : clustered.totals.already_resolved > 0 && !apply
      ? `Found ${clustered.totals.already_resolved} already-resolved item(s); call friction_rollup with reconcile: true and apply: true to clear them.`
      : `No drain due (${clustered.totals.total_open} open item(s) across ${clustered.totals.clusters_total} cluster(s)).`
  const summary = warnings.length > 0 ? `${baseSummary} Warning: ${warnings.join(" ")}` : baseSummary

  return {
    status: "ok",
    summary,
    ...clustered,
    ...warningFields,
    ...(reconcile ? { reconcile: { queries_run: queriesRun, errors: reconcileErrors } } : {}),
    ...(applied !== null ? { applied } : {}),
  }
}

export async function frictionBacklogSummary({ deskRoot, personPrefix = "", now = new Date(), signal, maxFiles = DEFAULT_MAX_FILES }) {
  const config = readDrainConfig({ deskRoot, personPrefix })
  const scanned = await scanOpenFriction({ deskRoot, personPrefix, signal, maxFiles })
  if (scanned.unreadable) return { status: "unavailable" }
  const clustered = clusterOpenFriction({
    entries: scanned.entries,
    openCards: scanned.open_cards,
    thresholds: config.thresholds,
    now,
  })
  return {
    open_cards: clustered.totals.open_cards,
    open_entries: clustered.totals.open_entries,
    clusters_ready: clustered.totals.clusters_ready,
    drain_due: clustered.drain_due,
    ...(scanned.truncated ? { truncated: true, files_not_read: scanned.files_not_read, cards_not_read: scanned.cards_not_read } : {}),
  }
}
