// What the keeper reads to know whether unfinished work is being attended to: the task cards of the configured Desk roots, read now, light
// enough to run from a bare launcher. Cards are the only durable record of unfinished work, so coverage is exactly the roots given; a root
// that cannot be read is `unavailable`, never an empty one. Nothing here writes, and no card is judged from its age.
import { closeSync, fstatSync, openSync, readSync, readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { nextStepText } from "../desk/card-text.js"
import { loadFrontmatterParser } from "../desk/organization.js"
import { readSteps, readyOf } from "../desk/steps.js"
import { cardRestReason } from "./focused-card.js"

const LIMIT = 64 * 1024
const parseFrontmatter = loadFrontmatterParser()
// An opening `---` line with no closing one is a cut-off card, not an empty one.
const UNCLOSED_FRONTMATTER = /^---[ \t]*\r?\n(?![\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))/u

const defaultReadDir = (dir) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)

/** The first `limit` bytes of a file as text, and whether there was more. */
function defaultReadFile(file, limit) {
  const fd = openSync(file, "r")
  try {
    const size = fstatSync(fd).size
    const buffer = Buffer.alloc(Math.min(size, limit))
    readSync(fd, buffer, 0, buffer.length, 0)
    return { text: buffer.toString("utf8"), truncated: size > limit }
  } finally {
    closeSync(fd)
  }
}

const why = (error) => (error.code ? `${error.code}: ${error.message}` : error.message)
const visible = (name) => !name.startsWith("_") && !name.startsWith(".")

// Only committed snapshots have an order shared by independent clones. Never fetch while inspecting a source.
function localGit(root, args) {
  return spawnSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", root, "-c", "core.fsmonitor=false", ...args], {
    encoding: "utf8", windowsHide: true, timeout: 10_000, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  })
}

function snapshotHead(root) {
  const result = localGit(root, ["rev-parse", "--verify", "HEAD"])
  return result.status === 0 ? result.stdout.trim() : null
}

export function followsSnapshot({ root, head }, before) {
  return head !== null && (!before || head === before || localGit(root, ["merge-base", "--is-ancestor", before, head]).status === 0)
}

/** The state of one open card's work: what is ready, or `unknown` with the reason it could not be judged. */
function judge(raw, now, includeReconcile, delivery) {
  if (UNCLOSED_FRONTMATTER.test(raw.text)) return { status: "unknown", rest: null, work: "unknown", ready: [], partial: "its frontmatter is never closed, so the card is cut off or malformed" }
  let parsed
  try {
    parsed = parseFrontmatter(raw.text)
  } catch (error) {
    return { status: "unknown", rest: null, work: "unknown", ready: [], partial: `its frontmatter could not be parsed (${why(error)})` }
  }
  const status = parsed.data.status ?? "unknown"
  const rest = cardRestReason({ data: parsed.data, content: parsed.content, archived: false }, now)
  if (includeReconcile && raw.truncated) return { status, rest, work: "unknown", ready: [], partial: `the card is longer than ${LIMIT / 1024} KiB, so reconciliation cannot bind its full revision` }
  const reconcile = includeReconcile ? {
    reconcile: { revision: createHash("sha256").update(raw.text).digest("hex"), nudge: parsed.data.nudge !== false && parsed.data.nudge !== "false" },
  } : {}
  if (rest !== null) return { status, rest, work: "none", ready: [], ...reconcile }
  if (raw.truncated) return { status, rest, work: "unknown", ready: [], partial: `the card is longer than ${LIMIT / 1024} KiB, so it was not judged` }
  const steps = readSteps(parsed.content)
  if (!steps.found) {
    const next = nextStepText(parsed.content)
    return { status, rest, work: next === null ? "none" : "next_step", ready: [], ...reconcile,
      ...(delivery && next !== null ? { nextHash: createHash("sha256").update(next).digest("hex") } : {}) }
  }
  if (steps.reason) return { status, rest, work: "unknown", ready: [], partial: `its steps table cannot be read: ${steps.reason}` }
  const ready = readyOf(steps.rows)
  // A step marked in progress that nothing is ready behind was started and not finished; whether anyone still holds it is for the claim to say.
  const in_progress = steps.rows.filter((row) => row.state === "in progress").map((row) => row.id)
  return { status, rest, work: ready.length > 0 ? "ready_steps" : in_progress.length > 0 ? "in_progress_steps" : "none", ready, in_progress, ...reconcile }
}

function scanDesk({ source, base, desk, isRoot, readDir, readFile, now, problems, includeReconcile, files, delivery }) {
  const cards = []
  for (const track of readDir(base).filter(visible)) {
    if (isRoot && track === "desks") continue
    let slugs
    try {
      slugs = readDir(path.join(base, track)).filter(visible)
    } catch (error) {
      problems.push(`${path.join(base, track)}: ${why(error)}`)
      continue
    }
    for (const slug of slugs) {
      const file = path.join(base, track, slug, "task.md")
      if (files !== null && !files.has(path.resolve(file))) continue
      const id = `${track}/${slug}`
      let raw
      try {
        raw = readFile(file, LIMIT)
      } catch (error) {
        if (error?.code === "ENOENT") continue
        problems.push(`${file}: ${why(error)}`)
        cards.push({ desk, root: base, card: id, status: "unknown", rest: null, work: "unknown", ready: [], partial: `the card could not be read (${why(error)})` })
        continue
      }
      const verdict = judge(raw, now, includeReconcile, delivery)
      if (delivery && !raw.truncated) verdict.revision = createHash("sha256").update(raw.text).digest("hex")
      if (verdict.partial) problems.push(`${file}: ${verdict.partial}`)
      if (verdict.reconcile) Object.assign(verdict.reconcile, { source, relative: path.relative(source, file).split(path.sep).join("/") })
      cards.push({ desk, root: base, card: id, ...verdict })
    }
  }
  return cards
}

/**
 * `{ inputs: "read" | "unconfigured", at, sources: [{ root, state: "ok" | "unavailable" | "partial", reason?, cards }], cards: [{ desk, card: "track/slug", root, status, rest, work: "none" | "ready_steps" | "in_progress_steps" | "next_step" | "unknown", ready, in_progress?, partial? }] }`
 * for each Desk root in `desks` and its `desks/<alias>/` subtrees. `readDir` and `readFile` are test seams; real callers never pass them.
 */
export function readKeeperInputs({ desks, now, readDir = defaultReadDir, readFile = defaultReadFile, includeReconcile = false, files, deskIds }) {
  if (desks.length === 0) return { inputs: "unconfigured", at: now, sources: [], cards: [] }
  const selected = files === undefined ? null : new Set([...files].map((file) => path.resolve(file)))
  const sources = []
  const cards = []
  for (const [index, root] of desks.entries()) {
    const head = deskIds && snapshotHead(root)
    const problems = []
    const found = []
    try {
      found.push(...scanDesk({ source: root, base: root, desk: path.basename(root), isRoot: true, readDir, readFile, now, problems, includeReconcile, files: selected, delivery: deskIds }))
    } catch (error) {
      sources.push({ root, state: "unavailable", reason: why(error), cards: 0, ...(deskIds ? { id: deskIds[index], head: null } : {}) })
      continue
    }
    let aliases = []
    try {
      aliases = readDir(path.join(root, "desks")).filter(visible)
    } catch (error) {
      if (error?.code !== "ENOENT") problems.push(`${path.join(root, "desks")}: ${why(error)}`)
    }
    for (const alias of aliases) {
      try {
        found.push(...scanDesk({ source: root, base: path.join(root, "desks", alias), desk: alias, isRoot: false, readDir, readFile, now, problems, includeReconcile, files: selected, delivery: deskIds }))
      } catch (error) {
        problems.push(`${path.join(root, "desks", alias)}: ${why(error)}`)
      }
    }
    const source = { root, state: problems.length > 0 ? "partial" : "ok", ...(problems.length > 0 ? { reason: problems.slice(0, 3).join("; ") } : {}), cards: found.length }
    if (deskIds) {
      source.id = deskIds[index]
      const status = localGit(root, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored", "--", ":(glob)**/task.md"])
      source.head = status.status === 0 && !status.stdout && snapshotHead(root) === head ? head : null
      for (const card of found) card.source = [source.id, ...path.relative(root, card.root).split(path.sep).filter(Boolean)].join("/")
    }
    cards.push(...found)
    sources.push(source)
  }
  return { inputs: "read", at: now, sources, cards }
}
