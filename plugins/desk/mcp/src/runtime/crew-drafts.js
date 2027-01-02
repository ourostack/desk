// A verified copy protects the bytes, not the writer. Git has no record of
// which session owns these edits, and index.lock cannot reserve working files.
import { createHash } from "node:crypto"
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { removeWithRetry } from "../util/remove-retry.js"

const unverifiable = () => Object.assign(new Error("Check the staged and working versions before retrying recovery: Desk needs a readable, unchanged copy of both."), { code: "crew_drafts_unverified" })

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
  const mode = stat.isSymbolicLink() ? "120000" : (stat.mode & 0o100n) ? "100755" : "100644"
  return { bytes, mode, at: stat.mtime.toISOString(), stamp: `${stat.dev}:${stat.ino}:${stat.mode}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}` }
}

function unchanged(before, after) {
  return before === null ? after === null : before.stamp === after?.stamp && before.bytes.equals(after.bytes)
}

// A lossy clean filter can also hide an edit from status entirely. Never
// displace bytes that a checkout of the old tree would not reproduce.
export function sameCrewBytes(top, originals, name) {
  const before = contents(top, name)
  const original = contents(originals, name)
  return before && original && before.mode === original.mode && before.bytes.equals(original.bytes)
}

// When Desk first saved each file's present edit, or null when its backups can't say.
// Another file's edit or a new local commit starts a new draft ref, so look through every ref.
function firstSaves(read) {
  const saves = read(["for-each-ref", "--sort=committerdate", "--format=%(objectname) %(committerdate:unix) %(parent) %(refname)", "refs/desk/crew-recovery/drafts-*"])
    .split(/\r?\n/u).map(line => line.split(" ")).filter(save => save.length === 4 && save[2])
  const changes = new Map()
  let commit
  const fields = read(["diff-tree", "--stdin", "--raw", "--no-abbrev", "--no-renames", "-r", "-z"], saves.map(([id, , parent]) => `${parent}\n${id}\n`).join("")).split("\0")
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].startsWith(":")) changes.set(`${commit}:${fields[++i]}`, fields[i - 1])
    else commit = fields[i]
  }
  return (ref, name) => {
    const edit = ([id, , parent]) => [changes.get(`${parent}:${name}`), changes.get(`${id}:${name}`)].join()
    const present = edit(saves.find(save => save[3] === ref))
    // Git's filters can report an edit when the bytes match the commit. That leaves nothing to look for.
    return present === "," ? null : new Date(Number(saves.find(save => edit(save) === present)[1]) * 1000).toISOString()
  }
}

// Use the index exactly as staged, then replace only its edited paths with
// raw blobs. Even an apparently staged-only path can differ after a clean filter.
export function preserveCrewDrafts({ top, git, local, head, status, current, onVerified }) {
  const files = []
  let reading = "the Git index or status report"
  let scratch
  try {
    const index = contents(top, ".git/index")
    if (!index || index.mode === "120000" || !status.endsWith("\0") || status.includes("\uFFFD")) throw unverifiable()
    for (const line of status.slice(0, -1).split("\0")) {
      const name = line.slice(3)
      reading = `${JSON.stringify(name)} (Git status ${JSON.stringify(line.slice(0, 2))} could not be copied)`
      if (!/^[ MADT][ MADT] /u.test(line) || name.split("/").some(part => !part || part === "." || part === "..")) throw unverifiable()
      // A staged deletion can leave an untracked replacement at the same name.
      // `git add -N` puts that name back in the index, so its working copy is a draft again (#4025).
      const removed = line[0] === "D" && line[1] === " "
      const edit = removed ? null : contents(top, name)
      const staged = line[0] !== " "
      const kinds = [staged && "staged", line[1] !== " " && "unstaged"].filter(Boolean).join(" and ")
      // A tool can keep or set a file's time, and git status alone can renew the index's, so neither dates an edit.
      const seen = removed ? "deletion" : edit ? `unverified file time ${edit.at}` : "file missing"
      files.push({ name, edit, removed, staged, stagedBytes: !" D".includes(line[0]), label: `${JSON.stringify(name)} (${kinds}; ${seen}` })
    }
    reading = null
    const stable = () => current() && unchanged(index, contents(top, ".git/index")) &&
      files.every(file => file.removed || unchanged(file.edit, contents(top, file.name)))
    scratch = mkdtempSync(path.join(top, ".git", "desk-crew-drafts-"))
    // The copy's date is what Desk later reports as the first sighting, so an inherited date must not set it.
    const env = { ...local, GIT_INDEX_FILE: path.join(scratch, "index"), GIT_COMMITTER_DATE: `@${Math.floor(Date.now() / 1000)} +0000` }
    writeFileSync(env.GIT_INDEX_FILE, index.bytes, { flag: "wx" })
    const read = (args, input, raw = false) => {
      const result = git(["-C", top, ...args], undefined, env, input, raw)
      if (result.status !== 0 || result.error || result.signal || result.stderr) throw unverifiable()
      return raw ? result.stdout : result.stdout.trimEnd()
    }
    const oid = (args, input) => {
      const id = read(args, input)
      if (id.length !== head.length || !/^[0-9a-f]+$/u.test(id)) throw unverifiable()
      return id
    }
    const commit = (tree, parent, part) => oid(["-c", "user.name=Desk", "-c", "user.email=desk@localhost",
      "commit-tree", tree, "-p", parent, "-m", `desk: Crew ${part} before recovery`])
    const staged = oid(["write-tree"])
    read(["diff-index", "--cached", "--quiet", "--ita-invisible-in-index", "--ignore-submodules=none", staged, "--"])
    const entries = []
    for (const file of files) {
      if (file.removed) continue
      const blob = file.edit ? oid(["hash-object", "-w", "--stdin"], file.edit.bytes) : "0".repeat(head.length)
      entries.push(`${file.edit?.mode ?? "0"} ${blob}\t${file.name}\0`)
    }
    if (entries.length) read(["update-index", "-z", "--index-info"], entries.join(""))
    const working = oid(["write-tree"])
    // Commit dates change on retry. Key the ref by the old tip and both trees
    // instead, and put an existing ref through the same readback as a new one.
    const key = createHash("sha256").update(`${head}:${staged}:${working}`).digest("hex")
    const ref = `refs/desk/crew-recovery/drafts-${key}`
    const direct = () => read(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref])
    if (!stable()) throw unverifiable()
    let tip
    if (direct()) tip = oid(["rev-parse", "--verify", `${ref}^{commit}`])
    else {
      const parent = commit(staged, head, "index")
      tip = commit(working, parent, "working files")
      read(["update-ref", "--no-deref", ref, tip, "0".repeat(head.length)])
    }
    const verified = () => direct() === `${ref} ${tip}`
    if (!verified() || read(["rev-parse", `${ref}^{tree}`, `${ref}~1^{tree}`, `${ref}~2`]).replaceAll("\r\n", "\n") !== `${working}\n${staged}\n${head}`) throw unverifiable()
    const paths = read(["diff-tree", "-r", "--no-renames", "--name-only", "-z", `${ref}~2`, `${ref}~1`])
    if (paths !== files.filter(file => file.staged).map(file => `${file.name}\0`).join("")) throw unverifiable()
    for (const file of files) {
      if (!file.edit && read(["--literal-pathspecs", "ls-tree", "-z", ref, "--", file.name])) throw unverifiable()
      if (file.removed) continue
      if (file.stagedBytes) {
        const name = `${ref}~1:${file.name}`
        const bytes = read(["cat-file", "blob", name], undefined, true)
        const blob = createHash(head.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
        if (blob !== oid(["rev-parse", "--verify", name])) throw unverifiable()
      }
      if (file.edit && !file.edit.bytes.equals(read(["cat-file", "blob", `${ref}:${file.name}`], undefined, true))) throw unverifiable()
    }
    let firstSaved = () => null
    // An unreadable older backup must not hide the one just verified.
    try { firstSaved = firstSaves(read) } catch {}
    const described = files.map(file => {
      const at = firstSaved(ref, file.name)
      return `${file.label}; ${at ? `Desk first saved this exact edit at ${at}` : "Desk cannot tell when it first saved this edit"})`
    }).join(", ")
    if (!stable() || !verified()) throw unverifiable()
    onVerified?.({ tip, current: () => stable() && verified() })
    const deleted = files.filter(file => file.removed).map(file => file.name)
    return {
      drafts: { ref, files: files.map(file => file.name) },
      detail: `Tracked files have edits. This host cannot confirm every writer has exited and reserve these files against new writers through recovery: ${described}. Desk cannot tell when the edits were made${deleted.length ? `. Any untracked replacement for ${JSON.stringify(deleted)} is not included in the backup and remains in the checkout` : ""}.`,
      fix: "preserve this checkout and use a separate checkout for current work. Have the owner reconcile the drafts before retrying recovery on a clean checkout",
    }
  } catch {
    return { detail: `Desk could not verify the tracked edits or the checkout changed: ${[...files.map(file => `${file.label})`), reading].filter(Boolean).join(", ")}`,
      fix: "preserve the edits, check git status --short and git for-each-ref refs/desk/crew-recovery, then retry with the current token" }
  } finally {
    if (scratch) removeWithRetry(scratch, { recursive: true, force: true })
  }
}
