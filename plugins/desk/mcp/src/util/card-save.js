// The ordinary failure route takes over once commitCard returns. Until then only a
// dead writer and the exact files it recorded can authorize a second writer.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { hostname } from "node:os"
import path from "node:path"
import { gitDirs } from "../runtime/fast-refs.js"
import { resolveDeskStateDir } from "../runtime/last-start.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { removeCaptureRecord, waitingCaptures, writeCaptureRecord } from "./capture-record.js"
import { detailsAndPath, git, held, operationAnswer, readCurrentBranch, same, treeLines } from "./cas-commit.js"
import { headOf, indexEntries } from "./git-stage.js"
import { defaultBranchForPublication } from "./main-publish.js"
import { canonicalPath } from "./paths.js"

const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const relative = (root, file) => path.relative(root, file).split(path.sep).join("/")
const real = spawnGit => spawnGit === spawnSync || spawnGit.real === spawnSync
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

const records = (deskRoot, env) => waitingCaptures({ stateDir: resolveDeskStateDir({ env }), deskRoot: realpathSync(deskRoot), interruptedCards: true })

function stopped(file, reason) {
  return Object.assign(new Error(`Desk left ${file} and its index in place: ${reason}. Run git diff and git diff --cached in the checkout. Keep any later edits and retry the card save when the writer has finished.`), { code: "task_update_interrupted_save_unresolved" })
}

export function beginCardSave({ deskRoot, file, text, message, env, spawnGit, policy }) {
  if (!real(spawnGit) || worktreePublication()) return null
  const dirs = gitDirs(realpathSync(path.dirname(file)))
  if (!dirs || dirs.gitDir !== dirs.commonDir || defaultBranchForPublication(dirs.top, spawnGit) !== null) return null
  const root = dirs.top
  const before = headOf(root, spawnGit)
  const { branch } = readCurrentBranch(spawnGit, root)
  if (!branch || before === null) return null
  const stateDir = resolveDeskStateDir({ env })
  const card = { pid: process.pid, host: hostname(), files: [], policy: policy?.policy_sha256 }
  const capture = { before, branch, expected: [], card }
  const paths = []
  let id = null
  const record = () => {
    id = writeCaptureRecord({ stateDir, root, deskRoot: realpathSync(deskRoot), paths, message, capture, id })
  }
  function add(target, content) {
    const absolute = path.join(realpathSync(path.dirname(target)), path.basename(target))
    const name = relative(root, absolute)
    if (name.startsWith("../")) return false
    const previous = disk(absolute)
    const prior = before ? treeLines(spawnGit, root, before, [name]) : []
    const index = staged(root, [name], spawnGit)
    // A pre-existing draft still follows the tool's ordinary save rules. It
    // can never be evidence of an interrupted write by this call.
    if (previous === false || !prior || !index || !same(prior, index) || prior.length !== Number(previous !== null)) return false
    if (previous && !git(spawnGit, root, ["--no-optional-locks", "diff", "--quiet", "--", name]).ok) return false
    const blob = git(spawnGit, root, ["hash-object", "-w", "--stdin", `--path=${name}`], { input: content })
    if (!blob.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(blob.stdout.trim())) throw stopped(name, `Git could not keep the card before writing it: ${blob.stderr}`)
    const mode = previous?.mode ?? "100644"
    card.files.push({ previous, hash: digest(content), mode, prior: prior[0] ?? null })
    paths.push(name)
    capture.expected.push(`${mode} ${blob.stdout.trim()}\t${name}`)
    record()
    return true
  }
  if (!add(file, text)) return null
  return {
    add,
    staged() { card.staged = true; record() },
    finish() { removeCaptureRecord({ stateDir, id }) },
  }
}

function gone({ pid, host }) {
  if (host !== hostname() || !Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return false } catch (error) { return error.code === "ESRCH" }
}

// Compare the raw bytes as well as Git's version: clean filters and line
// ending conversion can make two different edits look identical to Git.
function inspect(record, spawnGit) {
  const { root, paths, before, expected, branch, card } = record
  if (!card || !gone(card) || !Array.isArray(card.files) || card.files.length !== paths.length || expected.length !== paths.length ||
      readCurrentBranch(spawnGit, root).branch !== branch || operationAnswer(spawnGit, root)) return null
  const head = headOf(root, spawnGit)
  const now = head === "" ? [] : head && treeLines(spawnGit, root, head, paths)
  const index = staged(root, paths, spawnGit)
  if (!now || !index) return null
  const prior = card.files.map(file => file.prior).filter(Boolean).sort()
  const wanted = [...expected].sort()
  const onDisk = paths.map(name => disk(path.join(root, name)))
  const exact = onDisk.every((file, i) => file && file.hash === card.files[i].hash && file.mode === card.files[i].mode)
  if (same(now, wanted) && same(index, wanted) && exact) return { state: "committed", commit: head }
  if (!same(now, prior) || (head !== before && (!before || !git(spawnGit, root, ["merge-base", "--is-ancestor", before, head]).ok))) return null
  if (!card.staged && same(index, prior) && onDisk.every((file, i) => JSON.stringify(file) === JSON.stringify(card.files[i].previous))) return { state: "unwritten" }
  if (!exact || !(same(index, wanted) || (!card.staged && same(index, prior)))) return null
  return { state: same(index, wanted) ? "staged" : "written", prior, head }
}

export async function recoverCardSave({ deskRoot, file, env, spawnGit, policy }) {
  if (!real(spawnGit) || worktreePublication()) return null
  const absolute = path.join(canonicalPath(path.dirname(file)), path.basename(file))
  const pending = records(deskRoot, env).filter(r => r.paths.some(name => path.join(r.root, name) === absolute))
  if (!pending.length) return null
  const [record] = pending
  const { root, paths, card, expected } = record
  const stop = reason => { throw stopped(paths[0], reason) }
  if (pending.length !== 1 || !card || !gone(card)) stop("another save may still be running")
  if (card.policy && card.policy !== policy?.policy_sha256) stop("the published content policy changed")
  const check = () => inspect(record, spawnGit)
  const state = check()
  if (!state) stop("the file, branch or index no longer matches the interrupted save")
  let answer = { path: paths[0], commit: state.commit }
  if (state.state === "unwritten") {
    const ref = `refs/desk/interrupted-cards/${record.id}`
    const { sha } = entries(expected).get(paths[0])
    if (!git(spawnGit, root, ["update-ref", "--no-deref", ref, sha, "0".repeat(sha.length)]).ok &&
        git(spawnGit, root, ["rev-parse", "--verify", ref]).stdout.trim() !== sha) stop("Git could not keep the interrupted text")
    answer = { path: paths[0], kept: ref, read: `git show ${ref}` }
  } else if (!state.commit) {
    if (state.state === "written") {
      const { stageLocked } = await import("../tools/archive-state.js")
      const update = env => spawnGit("git", ["-C", root, "update-index", "-z", "--index-info"],
        { windowsHide: true, timeout: 10000, encoding: "utf8", env, input: `${expected.join("\0")}\0` })
      const result = await stageLocked({ root, scope: paths, spawnGit }, entries(state.prior), entries(expected), update, false, () => {
        if (check()?.state !== "written") stop("the interrupted save changed before staging")
      })
      if (result?.status !== 0 || result.error) stop("Git could not stage the recorded card")
    }
    const { finishCommit } = await import("./finish-commit.js")
    const checkCard = () => check()?.state === "staged" ? null : held("The card or index changed. Keep both versions and run git status.")
    const finished = finishCommit({ ...record, commit: true, recorded: true, spawnGit, env, checkCard })
    if (!["committed", "finished"].includes(finished.state)) stop(finished.reason)
    const confirmed = check()
    if (!confirmed?.commit) stop("Git could not confirm the interrupted commit")
    answer.commit = confirmed.commit
  }
  removeCaptureRecord({ stateDir: resolveDeskStateDir({ env }), id: record.id })
  return answer
}

// Crew already keeps a verified, named copy of both versions. Use the working
// tree of that copy as the starting point only if it accounts for every edit.
export function interruptedCrewCards({ root, top, env, spawnGit, files }) {
  const saves = records(root, env).filter(record => record.root === path.normalize(top) && record.paths.some(name => files.includes(name)))
  const paths = saves.flatMap(record => record.paths)
  if (!paths.length || !same([...paths].sort(), [...files].sort())) return null
  const current = () => saves.every(record => ["written", "staged"].includes(inspect(record, spawnGit)?.state))
  if (!current()) return null
  return {
    current,
    entries: saves.flatMap(record => record.expected),
    finish() { for (const record of saves) removeCaptureRecord({ stateDir: resolveDeskStateDir({ env }), id: record.id }) },
  }
}
