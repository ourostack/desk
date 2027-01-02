import { readFileSync, realpathSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createWorkJournal, runWorkCommand } from "../factory/work-journal.js"
import { GIT_SIGN_IN_TEXT, GIT_UNREACHABLE_TEXT } from "../util/git-sign-in.js"
import { dispatchCard, validDispatch } from "./dispatch-journal.js"

export const MERGE_RECEIPT = "desk.merge-queue/1"
export const mergeCard = (repo) => `merge-when-green:github.com/${repo.toLowerCase()}`
export const relayCard = (relay) => relay.type === "dispatch" ? dispatchCard(relay) : mergeCard(relay.repo)

const repository = /^[\w-]+\/[\w-][\w.-]*$/u
const address = /^https:\/\/github\.com\/[\w-]+\/[\w-][\w.-]*\.git$/u
const revision = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

const commit = value => typeof value === "string" && revision.test(value)
const absolute = value => typeof value === "string" && path.isAbsolute(value)

export function validateRelayJournal(entry, at, bad) {
  const dispatch = entry.type === "dispatch"
  const field = dispatch ? "dispatchJournal" : "mergeJournal"
  const binding = entry[field]
  if (entry[dispatch ? "mergeJournal" : "dispatchJournal"] !== undefined || !/^[\w-]+$/u.test(entry.account ?? "") ||
      !(dispatch ? repository.test(entry.watch?.repo) && repository.test(entry.fire?.repo) : repository.test(entry.repo))) {
    throw bad(`${at} requires ${field}, owner/name repositories and an explicit writing account`)
  }
  validateJournalBinding(binding, `${at}.${field}`, bad, dispatch)
  return { [field]: binding }
}

export function validateJournalBinding(binding, at, bad, dispatch = false) {
  const fields = ["clone", "origin", "initialCommit", "trustedCommit"]
  if (dispatch) fields.push("evidence")
  if (!binding || typeof binding !== "object" || Object.keys(binding).some((key) => !fields.includes(key)) ||
      !absolute(binding.clone) || typeof binding.origin !== "string" ||
      !(address.test(binding.origin) || binding.origin.startsWith("file:///")) || !commit(binding.initialCommit) ||
      (binding.trustedCommit !== undefined && !commit(binding.trustedCommit)) || (dispatch && !absolute(binding.evidence))) {
    throw bad(`${at} needs an absolute clone path, an exact credential-free origin, full commit IDs${dispatch ? " and an absolute evidence file path" : ""}`)
  }
}

const invalid = () => Object.assign(new Error("Check the relay journal clone, its single fetch and push origin, and the initialized record before polling"), { code: "relays_journal_invalid" })

const unreachable = () => Object.assign(new Error("Wait for the next poll, which tries again: Git got no usable answer from the journal's repository, probably because its server or this machine's network is down. That doesn't mean the journal is damaged. If it keeps happening, check this machine's network and the address in the clone's origin."), { code: "work_journal_unreachable" })

/** What Git says when the journal's server broke off or failed inside an answer. Never add these to the pattern delivery shares: a push hook may print the same words, and its refusal would read as an outage. */
const SERVER_FAILED = /Internal Server Error|fatal error in commit_refs|expected flush after ref listing|expected '(?:acknowledgments|packfile)'|bad pack header|early EOF|remote end hung up/iu
/** When the far side's Git ran and couldn't use the repository, it says the repository may be corrupt, or its own "fatal:" line comes before one of these. That is damage, not an outage. */
const REPOSITORY_UNUSABLE = /possible repository corruption|fatal: (?!the remote end hung up|early EOF).*\n(?:.*\n)*fatal: (?:Could not read from remote|expected flush after ref listing|expected 'packfile'|protocol error: bad pack header|early EOF|the remote end hung up)/iu

/** The journal's own failure when Git was refused at the remote or got no answer, or undefined for any other. Git's words stay out: they can quote a URL with credentials. */
export function journalGitFailure(error) {
  if (["work_journal_sign_in", "work_journal_unreachable"].includes(error.code)) return error
  if (!["work_journal_git_failed", "work_journal_push_unconfirmed"].includes(error.code)) return undefined
  if (GIT_SIGN_IN_TEXT.test(error.message)) return Object.assign(new Error("Sign Git in to the journal's repository with an account that can read and push to it, then poll again. For GitHub, run these in the journal clone: git config --replace-all credential.https://github.com.helper '' && git config --add credential.https://github.com.helper '!gh auth git-credential'. The remote refused this machine's Git sign-in, that account has no access to the repository, or the clone's origin names the wrong one."), { code: "work_journal_sign_in" })
  if (error.timedOut || ((GIT_UNREACHABLE_TEXT.test(error.message) || SERVER_FAILED.test(error.message)) && !REPOSITORY_UNUSABLE.test(error.message))) return unreachable()
  return undefined
}

/** Use the verified URL, never a mutable remote name, for subsequent transport. */
export async function openPinnedJournal({ clone, origin, initialCommit, trustedCommit }, card, env, requireContinuation, invalid, linearHistory, signal, run = runWorkCommand) {
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" }
  const spawn = (command, args, options) => {
    signal?.throwIfAborted()
    return run(command, args, { ...options, signal })
  }
  const read = async (...args) => {
    const result = await spawn("git", ["-C", clone, ...args], { env: gitEnv, encoding: "utf8", timeout: 10_000, windowsHide: true })
    if (result.error?.killed) throw unreachable()
    if (result.status !== 0) throw invalid()
    return result.stdout.replace(/\r?\n$/u, "")
  }
  try {
    if (Object.keys(env).some((key) => /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE)$/iu.test(key))) throw invalid()
    if (origin.startsWith("file:///") && pathToFileURL(realpathSync(fileURLToPath(origin))).href !== origin) throw invalid()
    // An explicit pushurl can hide pushInsteadOf from get-url even when a literal URL would be redirected.
    if (path.resolve(await read("rev-parse", "--show-toplevel")) !== realpathSync(clone) || await read("remote") !== "origin" ||
        await read("config", "--get-regexp", "^remote\\.origin\\.(url|pushurl|mirror|receivepack|uploadpack)$") !== `remote.origin.url ${origin}` ||
        await read("remote", "get-url", "--all", "origin") !== origin ||
        await read("remote", "get-url", "--push", "--all", "origin") !== origin) throw invalid()
    const shared = createWorkJournal({ repo: clone, card, env: gitEnv, spawn, destination: origin, initialCommit, trustedCommit, requireContinuation, linearHistory })
    const reported = call => (...args) => call(...args).catch(error => { throw journalGitFailure(error) ?? error })
    const journal = { ...shared, read: reported(shared.read), swap: reported(shared.swap) }
    const current = await journal.read()
    const seed = JSON.parse(await read("show", `${initialCommit}:record.json`))
    return { journal, current, seed }
  } catch (error) {
    if (error.code === "work_journal_history_mismatch") throw error
    // Git diagnostics may echo a misconfigured URL, including its credentials.
    throw journalGitFailure(error) ?? invalid()
  }
}

export async function openRelayJournal(relay, env, requireContinuation, signal) {
  const binding = relay.mergeJournal ?? relay.dispatchJournal
  const { evidence } = binding
  const card = relayCard(relay)
  const { journal, current, seed } = await openPinnedJournal(binding, card, env, requireContinuation, invalid, undefined, signal)
  try {
    if (evidence) {
      if (!current || !validDispatch(current, card) || !validDispatch(seed, card) || seed.pending ||
          seed.published.generation !== seed.confirmed.generation) throw invalid()
      return { ...journal, observe: () => {
        try {
          return JSON.parse(readFileSync(evidence, "utf8"))
        } catch (error) {
          // A parser diagnostic may quote private data from the evidence file.
          if (error instanceof SyntaxError) throw Object.assign(new Error("Fix the file named by dispatchJournal.evidence, then run relays poll again. The file contains invalid JSON."), { code: "relays_evidence_invalid" })
          throw Object.assign(new Error(`Check the path and read permissions for dispatchJournal.evidence, then run relays poll again. The file read returned ${error.code}.`), { code: "relays_evidence_invalid" })
        }
      } }
    }
    if (current?.schema !== MERGE_RECEIPT || !current.pulls || typeof current.pulls !== "object" || Array.isArray(current.pulls) ||
        Object.values(current.pulls).some((entry) => typeof entry?.pending !== "boolean")) throw invalid()
    if (seed.schema !== MERGE_RECEIPT || JSON.stringify(seed.pulls) !== "{}" || Object.keys(seed).length !== 2) throw invalid()
    return journal
  } catch {
    throw invalid()
  }
}
