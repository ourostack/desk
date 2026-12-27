// Git knows the contents of a draft, not who still owns it. Only the owning
// host can release a specific snapshot, including all its writers and consumers.
import { createHash, randomBytes } from "node:crypto"
import { lstatSync, readFileSync, readlinkSync } from "node:fs"
import { hostname } from "node:os"
import path from "node:path"

const handoff = ".git/desk-crew-drafts.json"
const text = value => typeof value === "string" && value.trim() !== ""
const unverifiable = () => Object.assign(new Error("Check the tracked files before retrying recovery: Desk could not verify the drafts."), { code: "crew_drafts_unverified" })

function generation(start) {
  if (!text(start)) return false
  if (process.platform === "linux") return /^linux:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:\d+$/u.test(start)
  const time = start.slice(process.platform.length + 1)
  return ["darwin", "win32"].includes(process.platform) && start.startsWith(`${process.platform}:`) &&
    Number.isFinite(Date.parse(time)) && new Date(time).toISOString() === time
}

function released(top, snapshot) {
  try {
    const file = path.join(top, handoff)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (process.getuid && stat.uid !== process.getuid())) return null
    const raw = readFileSync(file, "utf8")
    const record = JSON.parse(raw)
    const release = record.release
    if (record.version !== 1 || !text(record.owner) || record.snapshot !== snapshot ||
        release?.complete !== true || release.machine !== hostname() || !text(release.host) || !text(release.evidence) ||
        !Array.isArray(release.consumers) || release.consumers.length ||
        !Array.isArray(release.processes) || !release.processes.length) return null
    for (const { pid, start } of release.processes) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || !generation(start)) return null
      // Even a reused PID holds the checkout. Only a definite exit counts.
      try {
        process.kill(pid, 0)
        return null
      } catch (error) {
        if (error.code !== "ESRCH") return null
      }
    }
    return raw
  } catch {
    return null
  }
}

function contents(top, file) {
  let parent = top
  for (const part of file.split("/").slice(0, -1)) {
    parent = path.join(parent, part)
    const dir = lstatSync(parent, { throwIfNoEntry: false })
    if (!dir) return null
    if (!dir.isDirectory()) throw unverifiable()
  }
  const name = path.join(top, file)
  const stat = lstatSync(name, { bigint: true, throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() && !stat.isSymbolicLink()) throw unverifiable()
  const bytes = stat.isFile() ? readFileSync(name) : readlinkSync(name, { encoding: "buffer" })
  return {
    stamp: `${stat.dev}:${stat.ino}:${stat.mode}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`,
    hash: createHash("sha256").update(bytes).digest("hex"), at: stat.mtime.toISOString(),
  }
}

export function crewDrafts({ top, token, status }) {
  const files = []
  const held = { detail: "Desk could not verify the tracked edits", fix: "preserve the edits and check git status --short before retrying recovery" }
  try {
    if (!status.endsWith("\0") || status.includes("\uFFFD")) return held
    for (const line of status.slice(0, -1).split("\0")) {
      const name = line.slice(3)
      if (!/^[ MADT][ MDT] /u.test(line) || name.split("/").some(part => !part || part === "." || part === "..")) return held
      files.push({ name, staged: line[0] !== " ", working: line[1] !== " ", removed: line[0] === "D" })
    }
    // A staged deletion can leave an untracked replacement. Never capture it.
    const read = () => {
      const index = contents(top, ".git/index")
      const edits = files.map(file => file.removed ? null : contents(top, file.name))
      const snapshot = createHash("sha256").update(JSON.stringify([top, token, status, index, edits])).digest("hex")
      return { snapshot, index, edits }
    }
    const { snapshot, index, edits } = read()
    const proof = released(top, snapshot)
    if (!proof) {
      const paths = files.map(({ name, staged, working }, i) => {
        const times = [staged && `index unchanged since ${index.at}`,
          working && (edits[i] ? `file modified since ${edits[i].at}` : `missing, observed since ${new Date().toISOString()}`)]
        return `${JSON.stringify(name)} (${times.filter(Boolean).join("; ")})`
      })
      return {
        detail: `Tracked files have edits and Desk cannot confirm that every writer has exited: ${paths.join(", ")}`,
        fix: `preserve the edits. Ask the owning host to verify and release snapshot ${snapshot} in ${handoff} before retrying. If ownership is unknown, leave this checkout alone and use a separate checkout`,
      }
    }
    return {
      files, edits, indexCurrent: () => contents(top, ".git/index")?.stamp === index.stamp,
      current: () => read().snapshot === snapshot && released(top, snapshot) === proof,
      released: () => released(top, snapshot) === proof,
    }
  } catch {
    return held
  }
}

// The private index starts as an exact copy of the locked index and ends as
// the working tree. Its two commits are reachable through one create-only ref.
export function saveCrewDrafts({ drafts, run, head }) {
  const read = (args, raw = false) => {
    const result = run(args, raw)
    if (result.status !== 0 || result.error || result.signal || result.stderr.length) throw unverifiable()
    return raw ? result.stdout : result.stdout.trimEnd()
  }
  const oid = args => {
    const id = read(args)
    if (id.length !== head.length || !/^[0-9a-f]+$/u.test(id)) throw unverifiable()
    return id
  }
  const commit = (tree, parent, part) => oid(["-c", "user.name=Desk", "-c", "user.email=desk@localhost",
    "commit-tree", tree, "-p", parent, "-m", `desk: Crew ${part} before recovery`])
  const staged = oid(["write-tree"])
  const parent = commit(staged, head, "index")
  const changed = drafts.files.filter(file => file.working).map(file => file.name)
  if (changed.length) read(["--literal-pathspecs", "add", "-u", "--", ...changed])
  const working = oid(["write-tree"])
  const tip = commit(working, parent, "working files")
  const ref = `refs/desk/crew-recovery/drafts-${randomBytes(16).toString("hex")}`
  if (!drafts.current()) return null
  read(["update-ref", "--no-deref", ref, tip, "0".repeat(head.length)])
  if (read(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref]) !== `${ref} ${tip}` ||
      read(["rev-parse", `${ref}^{tree}`, `${ref}~1^{tree}`, `${ref}~2`]).split(/\r?\n/u).join("\n") !== `${working}\n${staged}\n${head}`) return null
  for (const [layer, before, after] of [["staged", `${ref}~2`, `${ref}~1`], ["working", `${ref}~1`, ref]]) {
    const paths = read(["diff-tree", "-r", "--no-renames", "--name-only", "-z", before, after])
    if (paths !== drafts.files.filter(file => file[layer]).map(file => `${file.name}\0`).join("")) return null
    for (const [i, file] of drafts.files.entries()) {
      if (!file[layer] || (layer === "staged" ? file.removed : !drafts.edits[i])) continue
      const name = `${after}:${file.name}`
      const bytes = read(["cat-file", "blob", name], true)
      if (!Buffer.isBuffer(bytes)) return null
      const blob = createHash(head.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
      if (blob !== oid(["rev-parse", "--verify", name])) return null
      // A clean filter may have silently dropped part of the working edit.
      if (layer === "working" && createHash("sha256").update(bytes).digest("hex") !== drafts.edits[i].hash) return null
    }
  }
  return { ref, tip, staged, working, files: drafts.files.map(file => file.name) }
}
