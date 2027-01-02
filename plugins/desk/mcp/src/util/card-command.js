import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { linkSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renameWithRetry } from "./rename-retry.js"

const child = fileURLToPath(new URL("./card-command-child.js", import.meta.url))
const job = fileURLToPath(new URL("./card-command-job.ps1", import.meta.url))
const ID = /^[0-9a-f-]{36}$/u
const reads = new Set(["rev-parse", "symbolic-ref", "remote", "ls-tree", "rev-list", "merge-base", "check-ignore", "for-each-ref", "cat-file", "stripspace"])
const fileOf = (directory, id) => path.join(directory, `${id}.command.json`)

function processGone(pid, group = false) {
  try { process.kill(group ? -pid : pid, 0); return false } catch (error) { return error.code === "ESRCH" }
}

function ownerOf(file, cancelAfterReturn = false) {
  const pending = JSON.parse(readFileSync(file, "utf8"))
  if (pending.pending !== true) return pending
  if (pending.host !== hostname() || !Number.isSafeInteger(pending.pid) || pending.pid <= 0) return null
  const owner = `${file}.owner`
  try { return JSON.parse(readFileSync(owner, "utf8")) } catch (error) {
    if (error.code !== "ENOENT" || !cancelAfterReturn && !processGone(pending.pid)) return null
  }
  // Exactly one of cancellation and the child's registration can win this link.
  // A delayed child must register before launching Git and cannot pass a cancellation.
  const cancelled = `${file}.cancel-${randomUUID()}`
  writeFileSync(cancelled, JSON.stringify({ cancelled: true, host: hostname() }), { flag: "wx", mode: 0o600 })
  try {
    try { linkSync(cancelled, owner) } catch (error) { if (error.code !== "EEXIST") throw error }
    return JSON.parse(readFileSync(owner, "utf8"))
  } finally {
    rmSync(cancelled, { force: true })
  }
}

function commandOf(args) {
  let at = 0
  while (["-C", "-c", "--git-dir", "--work-tree"].includes(args[at])) at += 2
  while (args[at]?.startsWith("--") && !["--git-dir", "--work-tree"].includes(args[at])) at++
  return args[at]
}

export function cardCommandsEnded(directory, card) {
  if (!Array.isArray(card.commands)) return false
  return card.commands.every(id => {
    if (typeof id !== "string" || !ID.test(id)) return false
    let owner
    try { owner = ownerOf(fileOf(directory, id)) } catch { return false }
    if (!owner || owner.host !== hostname()) return false
    if (owner.cancelled === true) return true
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false
    if (process.platform === "win32" && owner.contained !== true) return false
    if (owner.complete === true) return true
    return processGone(owner.pid, process.platform !== "win32")
  })
}

export function cardCommandFiles(directory, card) {
  const prefixes = (card.commands ?? []).filter(id => typeof id === "string" && ID.test(id)).map(id => `${id}.command.json`)
  return readdirSync(directory).filter(name => prefixes.some(prefix => name === prefix || name.startsWith(`${prefix}.`))).map(name => path.join(directory, name))
}

// Register before launching. A missing answer is never evidence that Git or its hooks stopped.
export function cardCommandRunner(spawnGit, directory, card, record) {
  if (spawnGit !== spawnSync) return spawnGit
  const run = (command, args, options) => {
    const gitCommand = commandOf(args)
    const configRead = gitCommand === "config" && args.some(arg => ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list"].includes(arg))
    if (command !== "git" || reads.has(gitCommand) || configRead) return spawnGit(command, args, options)
    if (!cardCommandsEnded(directory, card)) throw Object.assign(new Error("Preserve the card and retry after its earlier Git command has stopped. Desk could not prove that command's custody ended."), { code: "task_update_interrupted_save_unresolved" })
    const id = randomUUID()
    const file = fileOf(directory, id)
    writeFileSync(file, JSON.stringify({ pending: true, pid: process.pid, host: hostname() }), { flag: "wx", mode: 0o600 })
    card.commands.push(id)
    record()
    const { input, timeout = 10000, ...rest } = options
    const windows = process.platform === "win32"
    const executable = windows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : process.execPath
    const argsForChild = windows ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", job] : [child, file]
    const result = spawnSync(executable, argsForChild, {
      ...rest, detached: !windows, encoding: "utf8",
      ...(windows ? { env: { ...(rest.env ?? process.env), DESK_CARD_COMMAND_NODE: process.execPath, DESK_CARD_COMMAND_CHILD: child, DESK_CARD_COMMAND_FILE: file } } : {}),
      input: JSON.stringify({ command, args, options: { ...rest, input, timeout } }),
      timeout: timeout + 15000,
    })
    const owner = ownerOf(file, true)
    if (result.status === 0 && !result.error && !result.signal) {
      if (owner && !owner.cancelled && (process.platform === "win32" || cardCommandsEnded(directory, { commands: [id] }))) {
        const completed = `${file}.complete`
        writeFileSync(completed, JSON.stringify({ ...owner, complete: true }), { flag: "wx", mode: 0o600 })
        renameWithRetry(completed, `${file}.owner`)
      }
    }
    try {
      const answer = JSON.parse(result.stdout)
      return { ...answer, ...(answer.error ? { error: Object.assign(new Error(answer.error.message), { code: answer.error.code }) } : {}) }
    } catch {
      return { ...result, status: null, error: result.error ?? Object.assign(new Error("Git's command answer was lost. Preserve the card and retry after its command has stopped."), { code: "card_command_answer_lost" }) }
    }
  }
  run.real = spawnSync
  run.cardCustody = true
  return run
}
