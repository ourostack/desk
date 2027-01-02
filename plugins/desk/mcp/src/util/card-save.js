// The ordinary failure route takes over once commitCard returns. Until then only a
// dead writer and the exact files it recorded can authorize a second writer.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { hostname } from "node:os"
import path from "node:path"
import { gitDirs } from "../runtime/fast-refs.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { removeCaptureRecord, waitingCaptures, writeCaptureRecord } from "./capture-record.js"
import { cardCommandFiles, cardCommandRunner, cardCommandsEnded } from "./card-command.js"
import { detailsAndPath, git, held, operationAnswer, readCurrentBranch, same, treeLines } from "./cas-commit.js"
import { COMMIT_RETRY_TIMEOUT_MS, commitIndexPaths, findLandedCommit, headOf, indexEntries, indexLockHeld, withLocksNamed } from "./git-stage.js"
import { defaultBranchForPublication, publishCardCommit } from "./main-publish.js"
import { clearDeadLock, lockIndex } from "./index-lock.js"
import { canonicalPath } from "./paths.js"
import { recordToolCommit } from "./tool-commits.js"

const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const relative = (root, file) => path.relative(root, file).split(path.sep).join("/")
const real = spawnGit => spawnGit === spawnSync || spawnGit.real === spawnSync
function destination(root, spawnGit) {
  const fetch = git(spawnGit, root, ["remote", "get-url", "--all", "origin"])
  const push = git(spawnGit, root, ["remote", "get-url", "--push", "--all", "origin"])
  return fetch.ok && push.ok ? digest(`${fetch.stdout}\0${push.stdout}`) : null
}
const entries = lines => new Map(lines.map(line => {
  const [meta, file] = detailsAndPath(line)
  const [mode, sha] = meta.split(" ")
  return [file, { mode, sha }]
}))

function disk(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || realpathSync(file) !== file) return false
  return { hash: digest(readFileSync(file)), mode: stat.mode & 0o100 ? "100755" : "100644" }
}

function staged(root, paths, spawnGit) {
  const index = indexEntries(root, paths, spawnGit)
  if (!index || index.some(entry => entry.stage !== "0")) return null
  return index.map(entry => `${entry.mode} ${entry.sha}\t${entry.path}`).sort()
}

// Keep receipts with their own checkout, like the append lane. A different
// HOME or an unavailable sync status folder must not hide an active writer.
const store = dirs => path.join(dirs.gitDir, "desk-card-saves")
function records(deskRoot) {
  const root = canonicalPath(deskRoot)
  const dirs = gitDirs(root)
  if (!dirs) return []
  return waitingCaptures({ stateDir: store(dirs), deskRoot: root, interruptedCards: true })
    .filter(record => record.root === dirs.top)
}

function stopped(file, reason) {
  return Object.assign(new Error(`Keep later edits and retry the card save once the writer has finished. Desk stopped the save of ${file} because ${reason}. Compare the staged and working versions before reconciling them.`), { code: "task_update_interrupted_save_unresolved" })
}

export function beginCardSave({ deskRoot, file, text, message, spawnGit, policy, updateRow = false, original }) {
  if (!real(spawnGit) || worktreePublication()?.prepareOnly) return null
  const dirs = gitDirs(canonicalPath(path.dirname(file)))
  if (!dirs || dirs.top !== gitDirs(canonicalPath(deskRoot))?.top) return null
  const root = dirs.top
  const before = headOf(root, spawnGit)
  const { branch } = readCurrentBranch(spawnGit, root)
  if (!branch || before === null) return null
  const stateDir = store(dirs)
  const card = { pid: process.pid, host: hostname(), commands: [], files: [], policy: policy?.policy_sha256, updateRow, publish: defaultBranchForPublication(root, spawnGit), linked: Boolean(worktreePublication()) }
  card.destination = destination(root, spawnGit)
  if (card.publish && !card.destination) throw stopped(file, "Git could not identify the publication destination")
  const capture = { before, branch, expected: [], card }
  const paths = []
  let id = null
  const record = () => {
    id = writeCaptureRecord({ stateDir, root, deskRoot: canonicalPath(deskRoot), paths, message, capture, id })
  }
  function checkOwner() {
    if (records(deskRoot).some(r => r.id !== id && r.paths.some(name => paths.includes(name)))) throw stopped(paths[0], "another save is pending")
  }
  function add(target, content, read) {
    const absolute = path.join(canonicalPath(path.dirname(target)), path.basename(target))
    const name = relative(root, absolute)
    if (name.startsWith("../")) return false
    if (records(deskRoot).some(r => r.paths.includes(name))) throw stopped(name, "another save is pending")
    const previous = disk(absolute)
    if (read !== undefined && previous !== false && previous?.hash !== digest(read)) throw stopped(name, "the file changed after Desk read it")
    const prior = before ? treeLines(spawnGit, root, before, [name]) : []
    const index = staged(root, [name], spawnGit)
    // A pre-existing draft still follows the tool's ordinary save rules. It
    // can never be evidence of an interrupted write by this call.
    if (previous === false || !prior || !index || !same(prior, index) || prior.length !== Number(previous !== null)) return false
    if (previous && !git(spawnGit, root, ["--no-optional-locks", "diff", "--quiet", "--", name]).ok) return false
    if (!previous && git(spawnGit, root, ["check-ignore", "-q", "--", name]).status !== 1) return false
    const blob = git(spawnGit, root, ["hash-object", "-w", "--stdin", `--path=${name}`], { input: content })
    if (!blob.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(blob.stdout.trim())) throw stopped(name, `Git could not keep the card before writing it: ${blob.stderr}`)
    const mode = previous?.mode ?? "100644"
    card.files.push({ previous, hash: digest(content), mode, prior: prior[0] ?? null, content })
    paths.push(name)
    capture.expected.push(`${mode} ${blob.stdout.trim()}\t${name}`)
    checkOwner()
    record()
    return true
  }
  if (!add(file, text, original)) return null
  spawnGit = cardCommandRunner(spawnGit, stateDir, card, record)
  return {
    add,
    root, paths,
    dropUnwritten(target) {
      if (paths.length < 2 || paths.at(-1) !== relative(root, canonicalPath(target))) return
      if (!same(disk(path.join(root, paths.at(-1))), card.files.at(-1).previous)) return
      paths.pop()
      capture.expected.pop()
      card.files.pop()
      record()
    },
    temporary: statSync(stateDir).dev === statSync(path.dirname(file)).dev ? path.join(stateDir, `${id}.tmp`) : undefined,
    beforeReplace() {
      checkOwner()
      const i = paths.length - 1
      if (headOf(root, spawnGit) !== before || !same(disk(path.join(root, paths[i])), card.files[i].previous) ||
          !same(staged(root, paths, spawnGit), card.files.map(item => item.prior).filter(Boolean).sort())) throw stopped(paths[i], "the file or index changed while Desk was writing")
    },
    async stage() {
      const commands = cardCommandRunner(spawnGit, stateDir, card, record)
      const head = headOf(root, spawnGit)
      const prior = card.publish && head && head !== before ? treeLines(spawnGit, root, head, paths) : card.files.map(item => item.prior).filter(Boolean)
      if (!prior) throw stopped(paths[0], "Git could not read the published version")
      if (card.publish && head && head !== before) {
        capture.before = head
        for (const [i, name] of paths.entries()) card.files[i].prior = prior.find(line => detailsAndPath(line)[1] === name) ?? null
        record()
      }
      let result
      try {
        result = await stageRecorded(root, paths, prior, capture.expected, commands, () => {
          checkOwner()
          if (readCurrentBranch(spawnGit, root).branch !== branch || !paths.every((name, i) => {
            const file = disk(path.join(root, name))
            return file?.hash === card.files[i].hash && file.mode === card.files[i].mode
          })) throw stopped(paths[0], "the branch or card changed before staging")
        }, true)
      } catch (error) {
        if (error.code !== "task_update_interrupted_save_unresolved") throw error
        return { ok: false, stderr: error.message }
      }
      if (result?.status !== 0 || result.error) return { ok: false, stderr: withLocksNamed(root, result?.stderr || "The index changed before staging. Keep the staged edits and check the card.", spawnGit) }
      card.staged = true
      record()
      return { ok: true }
    },
    commit() {
      const commands = cardCommandRunner(spawnGit, stateDir, card, record)
      const expected = [...capture.expected].sort()
      if (!same(staged(root, paths, spawnGit), expected) || destination(root, spawnGit) !== card.destination) {
        return { ok: false, readback: "absent", stderr: "The index or destination changed after staging. Keep the card and compare the staged edits." }
      }
      if (card.publish) return publishCardCommit({ root, relPaths: paths, message, defaultBranch: card.publish,
        expectedEntries: expected, keepNewer: [paths[0]], spawnGit: commands, publicationGuard: publicationGuard(root, card, commands, record) })
      const files = [...entries(expected)].map(([name, entry]) => ({ ...entry, path: name, stage: "0" }))
      return commitIndexPaths(root, paths, files, message, commands, branch, { head: before, budgetMs: COMMIT_RETRY_TIMEOUT_MS })
    },
    finish() {
      if (!cardCommandsEnded(stateDir, card)) throw stopped(paths[0], "a Git command may still be running")
      removeCaptureRecord({ stateDir, id })
      for (const file of cardCommandFiles(stateDir, card)) rmSync(file, { force: true })
    },
  }
}

function publicationGuard(root, card, spawnGit, record) {
  return {
    current: () => destination(root, spawnGit) === card.destination,
    published(commit) {
      card.published = commit
      record()
    },
  }
}

async function stageRecorded(root, paths, prior, expected, spawnGit, recheck, wait) {
  const { stageLocked } = await import("../tools/archive-state.js")
  const update = env => spawnGit("git", ["-C", root, "update-index", "-z", "--index-info"],
    { windowsHide: true, timeout: 10000, encoding: "utf8", env, input: `${expected.join("\0")}\0` })
  return stageLocked({ root, scope: paths, spawnGit }, entries(prior), entries(expected), update, wait, recheck)
}

function retire(record) {
  const stateDir = store(gitDirs(record.root))
  if (!cardCommandsEnded(stateDir, record.card)) throw stopped(record.paths[0], "a Git command may still be running")
  removeCaptureRecord({ stateDir, id: record.id })
  for (const file of cardCommandFiles(stateDir, record.card)) rmSync(file, { force: true })
  const temporary = path.join(stateDir, `${record.id}.tmp`)
  const bytes = disk(temporary)
  if (bytes && record.card.files.some(file => file.hash === bytes.hash)) rmSync(temporary, { force: true })
}

function gone({ pid, host }) {
  if (host !== hostname() || !Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return false } catch (error) { return error.code === "ESRCH" }
}

// A kill before installing the companion left only the card to finish. Never
// stage the planned row over what is still the original track file.
function writtenPart(record, spawnGit) {
  const { root, paths, card, expected } = record
  if (card?.staged || paths.length < 2 || card?.files?.length !== paths.length) return record
  const companion = paths.at(-1)
  const { previous, prior } = card.files.at(-1)
  if (!same(disk(path.join(root, companion)), previous) || !same(staged(root, [companion], spawnGit), prior ? [prior] : [])) return record
  return { ...record, paths: paths.slice(0, -1), expected: expected.slice(0, -1), card: { ...card, files: card.files.slice(0, -1) } }
}

// Compare the raw bytes as well as Git's version: clean filters and line
// ending conversion can make two different edits look identical to Git.
function inspect(record, spawnGit) {
  const { root, paths, before, expected, branch, card } = record
  if (!card || !gone(card) || !cardCommandsEnded(store(gitDirs(root)), card) || !Array.isArray(card.files) || card.files.length !== paths.length || expected.length !== paths.length ||
      paths.some((name, i) => name !== detailsAndPath(expected[i])[1] || relative(root, path.join(root, name)) !== name || name.startsWith("../") ||
        typeof card.files[i]?.content !== "string" || digest(card.files[i].content) !== card.files[i].hash ||
        !card.files[i].prior && git(spawnGit, root, ["check-ignore", "--no-index", "-q", "--", name]).status !== 1) ||
      readCurrentBranch(spawnGit, root).branch !== branch || operationAnswer(spawnGit, root)) return null
  const head = headOf(root, spawnGit)
  const now = head === "" ? [] : head && treeLines(spawnGit, root, head, paths)
  const index = staged(root, paths, spawnGit)
  if (!now || !index) return null
  const prior = card.files.map(file => file.prior).filter(Boolean).sort()
  const wanted = [...expected].sort()
  const onDisk = paths.map(name => disk(path.join(root, name)))
  const exact = onDisk.every((file, i) => file && file.hash === card.files[i].hash && file.mode === card.files[i].mode)
  if (card.published && exact && (same(index, wanted) || same(index, prior)) &&
      same(treeLines(spawnGit, root, card.published, paths), wanted)) return { state: "committed", commit: card.published }
  if (same(now, wanted) && same(index, wanted) && exact) return { state: "committed", commit: head }
  if (!same(now, prior) || (head !== before && (!before || !git(spawnGit, root, ["merge-base", "--is-ancestor", before, head]).ok))) return null
  if (!card.staged && same(index, prior) && onDisk.every((file, i) => same(file, card.files[i].previous))) return { state: "unwritten" }
  if (!exact || !(same(index, wanted) || (!card.staged && same(index, prior)))) return null
  return { state: same(index, wanted) ? "staged" : "written", prior, head }
}

export function recognizeCardCommit({ deskRoot, env, spawnGit }) {
  if (!real(spawnGit)) return
  for (const record of records(deskRoot)) {
    if (!record.card?.policy || inspect(record, spawnGit)?.state !== "committed") continue
    const landed = findLandedCommit(record.root, record.paths, record.message, record.before, [...record.expected].sort(), spawnGit)
    if (landed.commit) recordToolCommit(record.root, env, landed.commit)
  }
}

function keepText(record, spawnGit) {
  const { root, card, id } = record
  const ref = `refs/desk/interrupted-cards/${id}`
  const blob = git(spawnGit, root, ["hash-object", "-w", "--stdin"], { input: card.files[0].content })
  const sha = blob.stdout.trim()
  if (!blob.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sha)) return null
  git(spawnGit, root, ["update-ref", "--no-deref", ref, sha, "0".repeat(sha.length)])
  const verified = git(spawnGit, root, ["for-each-ref", "--format=%(objectname) %(symref)", ref])
  return verified.ok && verified.stdout.trim() === sha ? ref : null
}

export async function recoverCardSave({ deskRoot, file, env, spawnGit, policy }) {
  if (!real(spawnGit) || worktreePublication()?.prepareOnly) return null
  const absolute = path.join(canonicalPath(path.dirname(file)), path.basename(file))
  const pending = records(deskRoot).filter(r => r.paths.some(name => path.join(r.root, name) === absolute))
  if (!pending.length) return null
  const [saved] = pending
  const stop = reason => { throw stopped(saved.paths[0], reason) }
  if (pending.length !== 1 || !saved.card || !gone(saved.card) || !cardCommandsEnded(store(gitDirs(saved.root)), saved.card) ||
      indexLockHeld(saved.root, spawnGit)) stop("another save may still be running")
  const lock = path.join(store(gitDirs(saved.root)), `${saved.id}.recovery`)
  clearDeadLock(args => git(spawnGit, saved.root, args), lock)
  const acquired = lockIndex(lock, "archiving in this checkout")
  if (acquired !== "locked") stop(acquired === "held" ? "another recovery is running" : `the recovery lock could not be taken: ${acquired.message}`)
  try {
    if (!same(records(deskRoot).find(record => record.id === saved.id), saved)) stop("the interrupted save changed before recovery acquired it")
    return await recoverSavedCard({ saved, env, spawnGit, policy })
  } finally {
    rmSync(`${lock}.lock`, { force: true })
  }
}

async function recoverSavedCard({ saved, env, spawnGit, policy }) {
  const stop = reason => { throw stopped(saved.paths[0], reason) }
  const { root, card } = saved
  if (card.policy && card.policy !== policy?.policy_sha256) stop("the published content policy changed")
  if (Boolean(worktreePublication()) !== card.linked || defaultBranchForPublication(root, spawnGit) !== card.publish ||
      destination(root, spawnGit) !== card.destination) stop("the publication destination changed")
  spawnGit = cardCommandRunner(spawnGit, store(gitDirs(root)), card, () => writeCaptureRecord({
    stateDir: store(gitDirs(root)), deskRoot: saved.desk_root, root, paths: saved.paths, id: saved.id, message: saved.message, capture: saved, now: Date.parse(saved.created),
  }))
  const part = writtenPart(saved, spawnGit)
  if (part !== saved && inspect(part, spawnGit)?.state === "written") {
    const { writeFileAtomic } = await import("./fm.js")
    const companion = path.join(root, saved.paths.at(-1))
    await writeFileAtomic(companion, card.files.at(-1).content, {
      create: !card.files.at(-1).previous,
      save: { beforeReplace() {
        if (writtenPart(saved, spawnGit) === saved || inspect(part, spawnGit)?.state !== "written") stop("the companion changed before recovery")
      } },
    })
  }
  const record = writtenPart(saved, spawnGit)
  const { paths, expected } = record
  const check = () => same(writtenPart(saved, spawnGit).paths, paths) && inspect(record, spawnGit)
  const state = check()
  if (!state) stop("the file, branch or index no longer matches the interrupted save")
  for (const [i, name] of paths.entries()) {
    const blob = git(spawnGit, root, ["hash-object", "-w", "--stdin", `--path=${name}`], { input: card.files[i].content })
    if (!blob.ok || entries(expected).get(name)?.sha !== blob.stdout.trim()) stop("the Git copy differs from the recorded card")
  }
  let answer = { path: paths[0], commit: state.commit }
  if (card.updateRow && !paths.some(name => path.basename(name) === "track.md")) answer.update_track = true
  if (state.state === "unwritten") {
    const ref = keepText(record, spawnGit)
    if (!ref) stop("Git could not keep the interrupted text")
    answer = { path: paths[0], kept: ref, read: `git show ${ref}` }
  } else if (state.commit) {
    // The branch can move just before the original writer records its commit.
    // A matching card alone cannot vouch for the other files in that commit.
    const landed = findLandedCommit(root, paths, record.message, record.before, [...expected].sort(), spawnGit)
    if (landed.commit) {
      recordToolCommit(root, env, landed.commit)
      answer.commit = landed.commit
    }
  } else {
    if (state.state === "written") {
      const result = await stageRecorded(root, paths, state.prior, expected, spawnGit, () => {
        if (check()?.state !== "written") stop("the interrupted save changed before staging")
      }, false)
      if (result?.status !== 0 || result.error) stop("Git could not stage the recorded card")
    }
    if (card.publish) {
      if (check()?.state !== "staged") stop("the staged card changed")
      const published = publishCardCommit({ root, relPaths: paths, message: record.message, defaultBranch: card.publish,
        expectedEntries: [...expected].sort(), cardBase: record.before, requireUnchanged: true, spawnGit,
        publicationGuard: publicationGuard(root, card, spawnGit, () => writeCaptureRecord({
          stateDir: store(gitDirs(root)), deskRoot: saved.desk_root, root, paths, id: saved.id, message: saved.message, capture: saved,
        })) })
      if (!published.ok || !published.commit) stop(published.stderr)
      answer.commit = published.commit
    } else {
      const { finishCommit } = await import("./finish-commit.js")
      const checkCard = () => check()?.state === "staged" ? null : held("The card or index changed. Keep both versions and run git status.")
      const finished = finishCommit({ ...record, commit: true, recorded: true, spawnGit, env, checkCard })
      if (!["committed", "finished"].includes(finished.state)) stop(finished.reason)
      const confirmed = check()
      if (!confirmed?.commit) stop("Git could not confirm the interrupted commit")
      answer.commit = confirmed.commit
    }
  }
  retire(saved)
  return answer
}

// Crew already keeps a verified, named copy of both versions. Use the working
// tree of that copy as the starting point only if it accounts for every edit.
export function interruptedCrewCards({ root, spawnGit, files }) {
  const pending = records(root)
  if (!pending.length && !files.length) return { current: () => !records(root).length }
  if (pending.some(record => !record.card || !gone(record.card) || !cardCommandsEnded(store(gitDirs(root)), record.card))) return null
  const runners = pending.map(record => cardCommandRunner(spawnGit, store(gitDirs(root)), record.card, () => writeCaptureRecord({
    stateDir: store(gitDirs(root)), deskRoot: record.desk_root, root, paths: record.paths, id: record.id, message: record.message, capture: record, now: Date.parse(record.created),
  })))
  const saves = pending.map((record, i) => writtenPart(record, runners[i]))
  const states = saves.map((record, i) => inspect(record, runners[i])?.state)
  if (states.some(state => !state)) return null
  const untracked = (record, i) => states[i] === "written" && record.card.files.every(file => !file.previous)
  const dirty = saves.filter((record, i) => ["written", "staged"].includes(states[i]) && !untracked(record, i))
  if (!same(dirty.flatMap(record => record.paths).sort(), [...files].sort())) return null
  const kept = saves.flatMap((record, i) => states[i] === "unwritten" || untracked(record, i) ? [keepText(record, runners[i])] : [])
  if (kept.some(ref => !ref)) return null
  const current = () => same(records(root), pending) && saves.every((record, i) => inspect(record, runners[i])?.state === states[i])
  return {
    current, kept,
    entries: dirty.flatMap(record => record.expected),
    finish() { for (const record of pending) retire(record) },
  }
}
