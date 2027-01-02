// Shared per-card records. Each replacement is a direct child of the exact remote version read by this clone.
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { spawnGitAsync } from "../runtime/spawn-git-async.js"
import { reachesRemote } from "../runtime/spawn-git-sync.js"

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)

const cutOff = (error) => error?.killed === true || error?.code === "ETIMEDOUT"

export function runWorkCommand(command, args, { input, ...options }) {
  if (command === "git" && reachesRemote(args)) return spawnGitAsync(command, args, { ...options, windowsHide: true })
  return new Promise((resolve) => {
    let inputError = null
    const child = execFile(command, args, { ...options, windowsHide: true }, (error, stdout, stderr) => {
      const failure = error ?? inputError
      resolve({ status: failure ? Number.isInteger(failure.code) ? failure.code : null : 0, stdout, stderr, error: failure })
    })
    child.stdin.on("error", (error) => { inputError = error })
    child.stdin.end(input)
  })
}

export function createWorkJournal({ repo, card, env = process.env, spawn = runWorkCommand, destination, initialCommit, trustedCommit, requireContinuation = false, linearHistory }) {
  const key = createHash("sha256").update(card).digest("hex")
  const ref = `refs/heads/desk-factory/${key}`
  const continuation = `refs/desk-journal-seen/${key}`
  const target = destination ?? "origin"
  const heads = new WeakMap()
  const run = async (args, input, allowed = []) => {
    const result = await spawn("git", ["-C", repo, ...(destination ? ["-c", "http.followRedirects=false"] : []), ...args], {
      input, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", timeout: 30_000,
      windowsHide: true, maxBuffer: 1024 * 1024,
    })
    if (result.status !== 0 && !allowed.includes(result.status)) {
      throw Object.assign(new Error(`Retry keepers poll after checking Git access: ${String(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`), { code: "work_journal_git_failed", timedOut: cutOff(result.error), command: ["git", "-C", repo, ...args] })
    }
    return result
  }
  const historyMismatch = () => Object.assign(new Error("Check the journal history against the trusted initialization and this clone's last verified commit before resuming"), { code: "work_journal_history_mismatch" })
  const lastSeen = async () => (await run(["rev-parse", "--verify", "--quiet", continuation], undefined, [1])).stdout.trim()
  // A root pin alone cannot distinguish the original seed from an old backup. A local ref also keeps the last verified commit reachable.
  const remember = async (head) => {
    const last = await lastSeen()
    if (!last && requireContinuation) throw historyMismatch()
    for (const anchor of new Set([last, trustedCommit, linearHistory?.head])) {
      if (anchor && anchor !== head && (await run(["merge-base", "--is-ancestor", anchor, head], undefined, [1, 128])).status !== 0) throw historyMismatch()
    }
    if (last !== head) {
      const saved = await run(["update-ref", "--no-deref", continuation, head, last], undefined, [1, 128])
      // An overlapping reader can have recorded exactly this head while we checked its ancestry.
      if (saved.status !== 0 && await lastSeen() !== head) throw historyMismatch()
    }
    if (linearHistory && !linearHistory.remember(head)) throw historyMismatch()
    requireContinuation = true
    trustedCommit = undefined
  }
  const read = async () => {
    const remote = await run(["ls-remote", "--exit-code", target, ref], undefined, [2])
    if (remote.status === 2) return null
    const head = remote.stdout.trim().split(/\s/u)[0]
    if (!/^[0-9a-f]{40,64}$/u.test(head) || (destination && remote.stdout.trim() !== `${head}\t${ref}`)) throw Object.assign(new Error(`Inspect the shared card ref ${ref}: its remote response does not identify one exact commit`), { code: "work_journal_head_invalid" })
    await run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", ...(destination ? ["--no-recurse-submodules"] : []), target, head])
    if (initialCommit && (await run(["rev-list", "--max-parents=0", head])).stdout.trim() !== initialCommit) throw historyMismatch()
    // A merge can have our verified head as a parent but substitute the tree of an older branch.
    if (linearHistory && (await run(["rev-list", "--merges", "--max-count=1", head])).stdout.trim()) throw historyMismatch()
    const value = JSON.parse((await run(["show", `${head}:record.json`])).stdout)
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error(`Inspect record.json on ${ref}: the shared card record is not an object`), { code: "work_journal_record_invalid" })
    if (initialCommit) await remember(head)
    heads.set(value, head)
    return value
  }
  return {
    ref, read,
    swap: async (before, after) => {
      const parent = before === null ? null : heads.get(before)
      if (before !== null && parent === undefined) throw Object.assign(new Error("Read the shared card record before replacing it"), { code: "work_journal_read_first" })
      if (initialCommit && await lastSeen() !== parent) return false
      const blob = (await run(["hash-object", "-w", "--stdin"], `${JSON.stringify(after)}\n`)).stdout.trim()
      const tree = (await run(["mktree"], `100644 blob ${blob}\trecord.json\n`)).stdout.trim()
      const head = (await run(["-c", "user.name=Desk Factory", "-c", "user.email=desk-factory@example.invalid",
        "commit-tree", tree, ...(parent === null ? [] : ["-p", parent]), "-m", "Reconcile a Desk card"])).stdout.trim()
      // A plain push can recreate a deleted ref. The explicit lease requires the same parent (or absence on creation).
      // Because commit-tree uses that exact parent, the only permitted update to existing history is a fast-forward.
      const push = ["push", "--porcelain", ...(destination ? ["--no-follow-tags", "--recurse-submodules=no"] : []), `--force-with-lease=${ref}:${parent ?? ""}`, target, `${head}:${ref}`]
      const pushed = await run(push, undefined, [1, 128, null])
      // A transport failure may have happened after the push. Read back before reporting either success or contention.
      const current = await read()
      if (current !== null && heads.get(current) === head && same(current, after)) {
        heads.set(after, head)
        return true
      }
      if (pushed.status === 0 || (current !== null && heads.get(current) !== parent)) return false
      if (/\[rejected\].*(?:fetch first|non-fast-forward|already exists|stale info)|cannot lock ref/iu.test(`${pushed.stdout}\n${pushed.stderr}`)) return false
      throw Object.assign(new Error(`Retry keepers poll after checking Git access: the shared record was not confirmed: ${String(pushed.stderr).trim()}`), { code: "work_journal_push_unconfirmed", timedOut: cutOff(pushed.error), command: ["git", "-C", repo, ...push] })
    },
  }
}
