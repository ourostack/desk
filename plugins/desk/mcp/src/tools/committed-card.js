import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { fastGitAnswer, readUpstreamRefs } from "../runtime/fast-refs.js"
import { parseMarkdownText } from "../util/fm.js"
import { isGitRepository } from "../util/git-stage.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { archiveReaders } from "./task-archive-due.js"

const isRealGit = (spawnGit) => spawnGit === spawnSync || spawnGit.real === spawnSync

function runReadGit(cwd, args, spawnGit) {
  const fast = isRealGit(spawnGit) ? fastGitAnswer(cwd, args) : null
  return fast ?? spawnGit("git", ["-C", cwd, ...args], { windowsHide: true, encoding: "utf8", timeout: 5000 })
}

// Compare with the committed card rather than an uncommitted working-tree edit. A missing card and an unreadable one are different decisions.
export function readCommittedCard(filePath, spawnGit, revision = "HEAD") {
  const dir = path.dirname(filePath)
  if (!isGitRepository(dir, spawnGit)) return { onGit: false, state: "not_git", status: null, data: null }
  const head = runReadGit(dir, ["rev-parse", "--verify", "-q", revision], spawnGit)
  if (head.status === 1 && String(head.stdout).trim() === "") {
    return { onGit: true, state: "absent", status: null, data: null }
  }
  if (head.status !== 0) return { onGit: true, state: "unreadable", status: null, data: null }
  const headCommit = String(head.stdout).trim()
  const topRes = runReadGit(dir, ["rev-parse", "--show-toplevel"], spawnGit)
  const prefixRes = runReadGit(dir, ["rev-parse", "--show-prefix"], spawnGit)
  if (topRes.status !== 0 || prefixRes.status !== 0) return { onGit: true, state: "unreadable", status: null, data: null }
  const top = String(topRes.stdout).trim()
  const repoRel = `${String(prefixRes.stdout).replace(/\r?\n$/u, "")}${path.basename(filePath)}`
  const listed = runReadGit(top, ["ls-tree", "-r", "-z", headCommit, "--", repoRel], spawnGit)
  if (listed.status !== 0) return { onGit: true, state: "unreadable", status: null, data: null }
  const record = String(listed.stdout).split("\0").find((entry) => {
    const tab = entry.indexOf("\t")
    return tab !== -1 && entry.slice(tab + 1) === repoRel
  })
  if (record === undefined) return { onGit: true, state: "absent", status: null, data: null }
  const [, type, sha] = record.split("\t")[0].split(" ")
  if (type !== "blob") return { onGit: true, state: "unreadable", status: null, data: null }
  const blob = runReadGit(top, ["cat-file", "blob", sha], spawnGit)
  if (blob.status !== 0) return { onGit: true, state: "unreadable", status: null, data: null }
  try {
    const parsed = parseMarkdownText(String(blob.stdout), filePath)
    return { onGit: true, state: "present", revision: headCommit, status: parsed.data.status ?? null, data: parsed.data }
  } catch {
    return { onGit: true, state: "unreadable", status: null, data: null }
  }
}

/**
 * The default branch a write to `filePath` from this other branch publishes to, when that branch doesn't hold the file yet; otherwise null.
 * A linked worktree with its own pull request publishes from its own HEAD, so it never has to wait for the default branch.
 */
export function defaultBranchLacking(filePath, spawnGit) {
  if (worktreePublication()) return null
  const base = defaultBranchForPublication(path.dirname(filePath), spawnGit)
  return base !== null && readCommittedCard(filePath, spawnGit, `refs/remotes/origin/${base}`).state === "absent" ? base : null
}

// The readers named on the committed card, or on the published one when the committed card names none.
// A worktree publishes to the default branch. A default-branch checkout can itself be behind its last fetch.
export function committedReaders(file, spawnGit = spawnSync, committed = readCommittedCard(file, spawnGit)) {
  if (!committed.onGit) return []
  const dir = path.dirname(file)
  const target = defaultBranchForPublication(dir, spawnGit, { includeCurrent: true })
  const revision = target === null
    ? readUpstreamRefs(dir)?.tracking ?? runReadGit(dir, ["rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}"], spawnGit).stdout.trim()
    : `refs/remotes/origin/${target}`
  const versions = [committed]
  if (revision) versions.push(readCommittedCard(file, spawnGit, revision))
  return [...new Set(versions.flatMap((version) => archiveReaders(version.state === "unreadable" ? null : { ...version.data })))]
}

// What task_update says when the card it saved no longer names readers the saved version it replaced did, or that version can't be read.
export function droppedReadersAnswer(replaced, data, { track, slug }) {
  if (replaced.state === "unreadable") return { live_readers_note: "Check `live_readers` on this card if a tool reads its folder: the last saved card in Git isn't readable. Your update is saved, with the list as it is on disk now." }
  const kept = Array.isArray(data.live_readers) ? data.live_readers : []
  const dropped = [...new Set(Array.isArray(replaced.data?.live_readers) ? replaced.data.live_readers : [])].filter((name) => !kept.includes(name))
  if (dropped.length === 0) return {}
  const shown = archiveReaders({ live_readers: dropped })
  const names = shown.every((name, i) => name === dropped[i])
    ? `${shown.join(", ")}. To put them back, call task_update ${JSON.stringify({ track, slug, frontmatter: { live_readers: [...kept, ...dropped] } })}`
    : "some whose names Desk doesn't show here. Read the card's earlier version in Git to put them back"
  return { live_readers_note: `Restore \`live_readers\` on this card if those tools still read its folder. The last saved card named readers that this version doesn't: ${names}.` }
}
