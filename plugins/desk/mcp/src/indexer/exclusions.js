import { promises as fs } from "node:fs"
import * as path from "node:path"

const GITIGNORE_PATH = ".gitignore"
const SKIP_GITIGNORE_SCAN_DIRS = new Set([
  "node_modules",
  ".state",
  ".git",
])
const SENSITIVE_SEGMENTS = new Set([
  ".env",
  "api-keys",
  "api_keys",
  "credential",
  "credentials",
  "private",
  "secret",
  "secrets",
])
const SENSITIVE_NAME_RE = /(?:^|[-_.])(api[-_]?key|credential|credentials|private[-_]?key|secret|secrets)(?:[-_.]|$)/u

export async function loadExclusionRules({ deskRoot, allowed }) {
  if (!deskRoot) return { gitignore: [] }
  const gitignore = []
  await collectGitignoreRules(deskRoot, "", gitignore, allowed)
  return {
    gitignore,
  }
}

export function exclusionForPath(relPath, rules = {}) {
  const normalized = normalizeRelPath(relPath)
  if (matchesGitignore(normalized, rules.gitignore ?? [])) {
    return { excluded: true, reason: "gitignore" }
  }
  if (isSensitivePath(normalized)) {
    return { excluded: true, reason: "sensitive_path" }
  }
  if (isHiddenPath(normalized)) {
    return { excluded: true, reason: "hidden_path" }
  }
  return { excluded: false, reason: null }
}

export function hasGitignoreNegation(rules) {
  return (rules.gitignore ?? [])
    .some((rule) => normalizeGitignoreRule(rule).negated)
}

async function collectGitignoreRules(deskRoot, baseDir, out, allowed) {
  const gitignore = await readGitignoreAtBase(deskRoot, baseDir)
  if (!gitignore.valid) {
    const error = Object.assign(new Error("Check that the .gitignore file can be read, then run it again: gitignore exclusion rules could not be read"), { code: "exclusions_check_that_the_gitignore_file" })
    error.code = "exclusion_rules_unavailable"
    error.reason = "gitignore_unreadable"
    throw error
  }
  out.push(...parseGitignore(gitignore.body, baseDir))

  const dir = baseDir ? path.join(deskRoot, baseDir) : deskRoot
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === "ENOENT") return
    throw error
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (SKIP_GITIGNORE_SCAN_DIRS.has(entry.name)) continue
    const relDir = joinRel(baseDir, entry.name)
    if (allowed && !allowed(relDir)) continue
    if (isSensitivePath(relDir) || isHiddenPath(relDir)) continue
    await collectGitignoreRules(deskRoot, relDir, out, allowed)
  }
}

async function readGitignoreAtBase(deskRoot, baseDir) {
  const gitignorePath = path.join(deskRoot, baseDir, GITIGNORE_PATH)
  let stat
  try {
    stat = await fs.lstat(gitignorePath)
  } catch (error) {
    if (error.code === "ENOENT") return { valid: true, body: "" }
    return { valid: false, body: "" }
  }
  if (!stat.isFile() || stat.nlink !== 1) return { valid: false, body: "" }
  try {
    return {
      valid: true,
      body: await fs.readFile(gitignorePath, "utf8"),
    }
  } catch (error) {
    return { valid: false, body: "" }
  }
}

export function parseGitignore(raw, baseDir) {
  return raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .map((line) => parseGitignoreLine(line, baseDir))
    .filter(Boolean)
}

function parseGitignoreLine(line, baseDir) {
  if (line === "" || line.startsWith("#")) return null
  let negated = false
  let pattern = line
  if (pattern.startsWith("!")) {
    negated = true
    pattern = pattern.slice(1).trim()
  }
  if (pattern === "") return null
  return {
    baseDir: normalizeRelPath(baseDir),
    pattern,
    negated,
  }
}

function matchesGitignore(relPath, patterns) {
  let excluded = false
  for (const pattern of patterns) {
    const rule = normalizeGitignoreRule(pattern)
    if (matchesGitignoreRule(relPath, rule)) {
      excluded = !rule.negated
    }
  }
  return excluded
}

function normalizeGitignoreRule(rule) {
  if (rule != null && typeof rule === "object" && !Array.isArray(rule)) {
    return {
      baseDir: normalizeRelPath(rule.baseDir),
      pattern: rule.pattern,
      negated: rule.negated === true,
    }
  }
  const raw = String(rule ?? "")
  const negated = raw.startsWith("!")
  return {
    baseDir: "",
    pattern: negated ? raw.slice(1).trim() : raw,
    negated,
  }
}

function matchesGitignoreRule(relPath, rule) {
  const baseDir = normalizeRelPath(rule.baseDir)
  if (baseDir && relPath !== baseDir && !relPath.startsWith(`${baseDir}/`)) {
    return false
  }
  const relFromBase = baseDir && relPath !== baseDir
    ? relPath.slice(baseDir.length + 1)
    : baseDir ? "" : relPath
  return matchesGitignorePattern(relFromBase, rule.pattern)
}

function matchesGitignorePattern(relPath, pattern) {
  const rawPattern = normalizePattern(pattern)
  const anchored = rawPattern.startsWith("/")
  const normalizedPattern = rawPattern.replace(/^\/+/u, "")
  if (normalizedPattern === "") return false
  if (normalizedPattern.endsWith("/")) {
    const prefix = normalizedPattern.replace(/\/+$/u, "")
    if (!anchored && !prefix.includes("/")) {
      return pathContainsMatchingSegment(relPath, prefix)
    }
    return relPath === prefix || relPath.startsWith(`${prefix}/`)
  }
  if (normalizedPattern.endsWith("/**")) {
    const prefix = normalizedPattern.slice(0, -3)
    return relPath === prefix || relPath.startsWith(`${prefix}/`)
  }
  if (anchored && !normalizedPattern.includes("/")) {
    return firstSegmentMatches(relPath, normalizedPattern)
  }
  if (!anchored && !normalizedPattern.includes("/")) {
    return pathContainsMatchingSegment(relPath, normalizedPattern)
  }
  return globPathToRegExp(normalizedPattern).test(relPath)
}

function firstSegmentMatches(relPath, pattern) {
  const [firstSegment] = relPath.split("/").filter(Boolean)
  return firstSegment != null && globSegmentToRegExp(pattern).test(firstSegment)
}

function pathContainsMatchingSegment(relPath, pattern) {
  const segmentPattern = globSegmentToRegExp(pattern)
  return relPath
    .split("/")
    .filter(Boolean)
    .some((segment) => segmentPattern.test(segment))
}

function isSensitivePath(relPath) {
  return relPath
    .split("/")
    .filter(Boolean)
    .some((segment) => {
      const lower = segment.toLowerCase()
      return SENSITIVE_SEGMENTS.has(lower) || SENSITIVE_NAME_RE.test(lower)
    })
}

function isHiddenPath(relPath) {
  return relPath
    .split("/")
    .filter(Boolean)
    .some((segment) => segment.startsWith("."))
}

function globPathToRegExp(pattern) {
  return new RegExp(`^${globToRegexSource(pattern)}$`, "u")
}

function globSegmentToRegExp(pattern) {
  return new RegExp(`^${globToRegexSource(pattern)}$`, "u")
}

function globToRegexSource(pattern) {
  return pattern
    .split("*")
    .map(escapeRegExp)
    .join("[^/]*")
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

function normalizeRelPath(relPath) {
  return String(relPath ?? "")
    .replace(/\\/gu, "/")
    .replace(/^\/+/u, "")
}

function normalizePattern(pattern) {
  return String(pattern ?? "").replace(/\\/gu, "/")
}

function joinRel(baseDir, name) {
  return baseDir ? `${normalizeRelPath(baseDir)}/${name}` : name
}
