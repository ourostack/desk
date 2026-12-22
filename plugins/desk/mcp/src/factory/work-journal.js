// Shared per-card records. Each replacement is a child commit of the version read; an ordinary fast-forward push
// is the compare-and-swap. Separate clones on separate hosts use the same remote ref, with no lock or lease.
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)

export function runWorkCommand(command, args, { input, ...options }) {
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

export function createWorkJournal({ repo, card, env = process.env, spawn = runWorkCommand }) {
  const ref = `refs/heads/desk-factory/${createHash("sha256").update(card).digest("hex")}`
  const heads = new WeakMap()
  const run = async (args, input, allowed = []) => {
    const result = await spawn("git", ["-C", repo, ...args], {
      input, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", timeout: 30_000,
      windowsHide: true, maxBuffer: 1024 * 1024,
    })
    if (result.status !== 0 && !allowed.includes(result.status)) {
      throw Object.assign(new Error(`Retry keepers poll after checking Git access: ${String(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`), { code: "work_journal_git_failed", command: ["git", "-C", repo, ...args] })
    }
    return result
  }
  const read = async () => {
    const remote = await run(["ls-remote", "--exit-code", "origin", ref], undefined, [2])
    if (remote.status === 2) return null
    const head = remote.stdout.trim().split(/\s/u)[0]
    if (!/^[0-9a-f]{40,64}$/u.test(head)) throw Object.assign(new Error(`Inspect the shared card ref ${ref}: its remote response has no commit id`), { code: "work_journal_head_invalid" })
    await run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", head])
    const value = JSON.parse((await run(["show", `${head}:record.json`])).stdout)
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error(`Inspect record.json on ${ref}: the shared card record is not an object`), { code: "work_journal_record_invalid" })
    heads.set(value, head)
    return value
  }
  return {
    ref, read,
    swap: async (before, after) => {
      const parent = before === null ? null : heads.get(before)
      if (before !== null && parent === undefined) throw Object.assign(new Error("Read the shared card record before replacing it"), { code: "work_journal_read_first" })
      const blob = (await run(["hash-object", "-w", "--stdin"], `${JSON.stringify(after)}\n`)).stdout.trim()
      const tree = (await run(["mktree"], `100644 blob ${blob}\trecord.json\n`)).stdout.trim()
      const head = (await run(["-c", "user.name=Desk Factory", "-c", "user.email=desk-factory@example.invalid",
        "commit-tree", tree, ...(parent === null ? [] : ["-p", parent]), "-m", "Reconcile a Desk card"])).stdout.trim()
      const pushed = await run(["push", "--porcelain", "origin", `${head}:${ref}`], undefined, [1, 128, null])
      // A transport failure may have happened after the push. Read back before reporting either success or contention.
      const current = await read()
      if (current !== null && heads.get(current) === head && same(current, after)) {
        heads.set(after, head)
        return true
      }
      if (pushed.status === 0 || (current !== null && heads.get(current) !== parent)) return false
      if (/\[rejected\].*(?:fetch first|non-fast-forward|already exists)|cannot lock ref/iu.test(`${pushed.stdout}\n${pushed.stderr}`)) return false
      throw Object.assign(new Error(`Retry keepers poll after checking Git access: the shared record was not confirmed: ${String(pushed.stderr).trim()}`), { code: "work_journal_push_unconfirmed", command: ["git", "-C", repo, "push", "--porcelain", "origin", `${head}:${ref}`] })
    },
  }
}
