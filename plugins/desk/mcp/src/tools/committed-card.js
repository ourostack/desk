import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { fastGitAnswer, readUpstreamRefs } from "../runtime/fast-refs.js"
import { parseMarkdownText } from "../util/fm.js"
import { isGitRepository } from "../util/git-stage.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { archiveBlock, UNREADABLE_CARD } from "./task-archive-due.js"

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
  const repoRel = `${String(prefixRes.stdout).trim()}${path.basename(filePath)}`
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

// A worktree publishes to the default branch. A default-branch checkout can itself be behind its last fetch.
export function committedArchiveBlock(file, spawnGit = spawnSync, committed = readCommittedCard(file, spawnGit)) {
  if (!committed.onGit) return null
  const dir = path.dirname(file)
  const target = defaultBranchForPublication(dir, spawnGit, { includeCurrent: true })
  const revision = target === null
    ? readUpstreamRefs(dir)?.tracking ?? runReadGit(dir, ["rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}"], spawnGit).stdout.trim()
    : `refs/remotes/origin/${target}`
  const versions = [committed]
  if (revision) versions.push(readCommittedCard(file, spawnGit, revision))
  for (const version of versions) {
    if (version.state === "unreadable") return UNREADABLE_CARD
    const block = archiveBlock(version.data?.live_readers)
    if (block) return block
  }
  return null
}
