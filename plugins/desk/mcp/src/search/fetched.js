// Read the fetched tree in the file worker. No checkout, filters, hooks, index writes or network.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { posix } from "node:path"
import { parseCrewRoster, readCrewRoster } from "../desk/crew-roster.js"
import { logArgs, parseGitLogTimestamps } from "../desk/freshness.js"
import { inWalk, isIndexable, memberReads, memberRoots } from "../indexer/discover.js"
import { loadExclusionRules, parseGitignore } from "../indexer/exclusions.js"
import { runGitRead } from "../runtime/git-read-worker.js"

export const readEnv = () => ({
  ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
})

export async function fetchedView({ path: root, person, fetched: { head, target } }, file) {
  const git = (args, input) => execFileSync("git", ["-C", root, ...args], {
    env: readEnv(), windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 * 1024, input, stdio: "pipe",
  })
  const roots = person ? memberRoots(person).map(dir => `:(literal)${dir}`) : []
  const allowed = memberReads(person)
  const tree = commit => {
    const entries = new Map()
    const listing = git(["ls-tree", "-rlz", commit, "--", ...roots, ...(person ? [".gitignore", "desks/.gitignore"] : [])])
    for (const line of listing.toString().split("\0")) {
      const match = /^(\d+) blob (\w+) +(\S+)\t([^\\]+)$/u.exec(line)
      if (!match) continue
      const [, mode, oid, size, path] = match
      if (mode === "120000") {
        if (posix.basename(path) === ".gitignore" || path === "_meta/desks.md" || path === "_meta/crew.json") {
          throw Object.assign(new Error("Check the fetched desk's roster and .gitignore files: one is a link."), { code: "fetched_metadata_link" })
        }
        continue
      }
      entries.set(path, { path, oid, size: Number(size) })
    }
    return entries
  }
  const read = batch => {
    if (!batch.length) return
    const data = git(["cat-file", "--batch"], batch.map(entry => `${entry.oid}\n`).join(""))
    let offset = 0
    for (const entry of batch) {
      const end = data.indexOf(10, offset)
      if (data.toString("ascii", offset, end) !== `${entry.oid} blob ${entry.size}`) {
        throw Object.assign(new Error("Check the last fetch of origin/main: the stored file did not match the object ID and size in the fetched tree."), { code: "fetched_blob_unavailable" })
      }
      entry.content = data.toString("utf8", end + 1, end + 1 + entry.size)
      offset = end + 2 + entry.size
    }
  }

  const entries = tree(target)
  const roster = entries.get("_meta/desks.md")
  const rules = { gitignore: [] }
  const metadata = [...entries.values()].filter(entry => entry === roster || posix.basename(entry.path) === ".gitignore")
  read(metadata)
  const members = parseCrewRoster(roster?.content)
  if (person) {
    const identity = readCrewRoster(root).find(row => row.alias === person).identity
    if (!members?.some(row => row.alias === person && row.identity === identity)) {
      throw Object.assign(new Error("Check your membership in the fetched Crew roster."), { code: "fetched_member_changed" })
    }
  } else if (entries.has("_meta/crew.json") || members?.some(row => row.alias)) {
    throw Object.assign(new Error("Check the fetched Crew roster before searching this desk."), { code: "fetched_crew_unbound" })
  }
  for (const entry of metadata) {
    if (entry !== roster) rules.gitignore.push(...parseGitignore(entry.content, posix.parse(entry.path).dir))
  }
  const localRules = await loadExclusionRules({ deskRoot: root, allowed })
  const files = [...entries.values()].filter(({ path }) =>
    (!allowed || allowed(path)) &&
    (file !== undefined ? path === file : isIndexable(path) || (person && path.startsWith("_meta/"))) &&
    inWalk(path.split("/"), path, rules) && inWalk(path.split("/"), path, localRules))
  if (file !== undefined) {
    read(files)
    return files[0]
  }

  const base = tree(git(["merge-base", head, target]).toString().trim())
  // A file left at the common ancestor is a stale copy, even if main removed it. Keep edits to the
  // same path on both sides, but don't count a checkout's CRLF conversion as a local edit.
  const local = (path, raw) => {
    const matches = text => {
      const oid = createHash(target.length === 40 ? "sha1" : "sha256").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex")
      return oid === base.get(path)?.oid || oid === entries.get(path)?.oid
    }
    return !matches(raw) && !(raw.includes("\r\n") && matches(raw.replaceAll("\r\n", "\n")))
  }
  // Dated cards need no history. When one does, let the other desks finish their folder lookups meanwhile.
  let history, dateWarning
  async function readHistory() {
    const { status, stdout } = await runGitRead({ root, args: [...logArgs({ full: true }), target, "--", ...roots], env: readEnv(), timeoutMs: 10_000 })
    if (status !== 0) dateWarning = `Check the history of origin/main at ${target} before relying on dates. Desk could not read commit times, so date filters can miss files.`
    return { commitTimes: status === 0 ? parseGitLogTimestamps(stdout) : new Map(), dirty: new Set() }
  }
  const gitContext = () => history ??= readHistory()
  return { snapshot: { files, read, gitContext }, local, get dateWarning() { return dateWarning } }
}
