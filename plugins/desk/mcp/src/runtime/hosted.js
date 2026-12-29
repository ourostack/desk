// The hosted Desk: what changes when Desk's MCP server runs as a service (DESK_HOSTED=1) behind a gateway, not on the operator's own machine.
//
// Four things live here: the flag, the short list of tools and doctor repairs a hosted Desk refuses (each with the reason a person can act on), the MCP annotations every tool carries so a host such as claude.ai can tell reading from writing, and the MCP instructions that stand in for session start in a hosted chat.
//
// The front door imports this before the runtime pack is restored, so it imports only `node:` modules, the tool names and the dependency-free AGENTS.md reader.

import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { ACTION_TOOLS } from "../actions/served.js"
import { readCrewRoster } from "../desk/crew-roster.js"
import { TOOL_NAMES } from "../tool-names.js"
import { readAgentsMd } from "./agents-md.js"

/** True when `env.DESK_HOSTED` is set and is neither empty nor `0`, compared exactly as given (no trimming). */
export function isHosted(env) {
  const value = String(env?.DESK_HOSTED ?? "")
  return value !== "" && value !== "0"
}

const NO_EMBEDDINGS = "Hosted Desk has no embedding endpoint; use desk_search."

// Tools a hosted Desk refuses outright.
export const HOSTED_UNAVAILABLE = Object.freeze({
  improvement_next: "A claimed improvement card needs a coding harness to work it; a hosted chat claim would only hold the card.",
  desk_recall: NO_EMBEDDINGS,
})

// Skills whose body needs a shell, git, gh or the plugin's own scripts: a hosted chat has none of them.
const NEEDS_SHELL = "This skill runs shell commands, git or plugin scripts, which a hosted chat does not have."
export const HOSTED_SHELL_SKILLS = Object.freeze({
  "session-start": "Session start runs the plugin's boot script, which a hosted chat cannot run; use desk_status for the same picture.",
  "git-hygiene": "Git hygiene works on local clones of code repositories, which a hosted chat does not have.",
  "repo-handling": "Repo handling finds and clones code repositories on the machine, which a hosted chat does not have.",
  "first-run-bootstrap": NEEDS_SHELL,
  "add-workspace-mcp": NEEDS_SHELL,
  "factory-evaluator": NEEDS_SHELL,
  "using-superpowers-with-desk": NEEDS_SHELL,
  "session-start-migrations": NEEDS_SHELL,
  "pr-feedback-on-own-pr": NEEDS_SHELL,
  "archive-workflow": "Archiving by hand commits with git; use task_archive.",
})

/** The refusal payload for `name` in a hosted Desk, or null when the call may go ahead. Carries no input text. */
export function hostedRefusal(name, input, env) {
  if (!isHosted(env)) return null
  const reason = HOSTED_UNAVAILABLE[name]
  return reason === undefined ? null : { status: "refused", code: "hosted_unavailable", tool: name, reason }
}

const READ_ONLY = new Set(["desk_search", "desk_recall", "desk_status", "desk_skill"])
// Tools that can remove or overwrite what was there: archive relocates a task and desk_save replaces files.
const DESTRUCTIVE = new Set(["task_archive", "desk_save"])
// Tools that carry what the caller writes beyond the desks registered here: friction_add can file a GitHub issue,
// lesson_add can open a pull request on another repository, as note does from a fork, and an improvement card's fields
// are copied to its GitHub issue. Saving to another registered desk (`desk`), syncing a desk with its own remote and
// reading GitHub to check a card's evidence don't count. Nor do the fixed outcome codes that session reporting
// publishes where somebody opted in: they hold none of the caller's words.
const OPEN_WORLD = new Set(["friction_add", "lesson_add", "note", "improvement_open", "improvement_update"])

// A tool declared in actions/ serves its generated annotations, so the declaration is the one truth; the lists above
// cover only tools without one. desk_doctor is not read-only even though a read-only session may call it: its repairs change state.
export const TOOL_ANNOTATIONS = Object.freeze(Object.fromEntries(TOOL_NAMES.map((name) => [
  name,
  ACTION_TOOLS[name]?.annotations ?? Object.freeze({ readOnlyHint: READ_ONLY.has(name), destructiveHint: DESTRUCTIVE.has(name), openWorldHint: OPEN_WORLD.has(name) }),
])))

// A hosted client's own memory (claude.ai's, ChatGPT's) would split durable context between the client and the desk.
const CLIENT_MEMORY = "Don't use this client's built-in memory. Durable context, preferences and task state live in the desk, written through Desk's tools, and the desk wins over anything the client's memory recalls. Never save to that memory. If the client lets you turn its memory off, do so. If it doesn't and its memory is on, tell the user once that Desk keeps their memory in the desk and that they can turn the client's memory off in its settings."
const DESK_STATUS_FIRST = "Start by calling desk_status: it is this session's startup status block."
// The opening of the instructions. OpenAI's MCP server guide (https://developers.openai.com/plugins/build/mcp-server) advises putting key details in the first 512 characters, so this holds the rules that matter most; the password rule is copied from the using-desk foundation. A test keeps it inside 512 characters.
const LEAD = "Desk keeps this user's work, memory and task state in their desk. Call desk_status first: it is this session's startup status block. Don't use this client's built-in memory; write what lasts through Desk's tools. Never type a password into a page or put a secret in context, a log, a transcript or Git; piping one from a page or the clipboard into its store, unread, is allowed. Skip the session-start procedure (it needs a shell) and the shell-only skills named under \"Hosted Desk\" below."
const SKILLS = "Desk's skills are its working procedures. When these instructions or a tool answer name a skill, read it with desk_skill (no name lists them all) and follow it; this client cannot load them any other way."

// The gateway names a person (DESK_PERSON) only when they came by private link (hosted/src/links.js). That alone doesn't mean they have no
// GitHub account: the roster row of someone who has one names it, and of someone who doesn't says `<alias>-by-link`.
const withoutGitHub = (root, person) => {
  const identity = readCrewRoster(root)?.find((row) => row.alias === person)?.identity
  return !identity || identity.endsWith("-by-link")
}
const PRIVATE_LINK = "The person in this chat joined by private link and may have no GitHub account. Talk about their notes the way you would about a paper note: a save that worked is \"saved\", with nothing about syncing, and a note is named by what it holds, such as \"your grocery list\". Leave out GitHub links (they can't open them), file names and paths, and words such as desk, sync, repository and commit, unless they ask how it works. This replaces the rule to link sources."

/**
 * The MCP instructions a hosted Desk sends with its initialize answer, in place of the session-start hook a hosted chat does not have: a short lead with the rules that matter most, the using-desk foundation (frontmatter stripped), the desk's AGENTS.md, then what this hosted Desk refuses and why, how to talk with `person` when they joined a Crew by private link and have no GitHub account, ending with the desk_status line.
 * Synchronous and built from file reads only, so the handshake never waits. A file that is missing or unreadable is left out.
 */
export function hostedInstructions({ root, pluginRoot, person }) {
  const sections = [LEAD]
  const foundation = typeof pluginRoot === "string" ? readText(path.join(pluginRoot, "skills", "using-desk", "SKILL.md")) : null
  if (foundation !== null) sections.push(foundation.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "").trim())
  const agents = typeof root === "string" ? readOptional(() => readAgentsMd(root)) : null
  if (agents !== null) {
    const note = agents.truncated ? `\n\n(AGENTS.md is longer than 16 KiB; the rest stays in ${agents.path}.)` : ""
    sections.push(`# This desk's AGENTS.md\n\n${agents.text.trim()}${note}`)
  }
  const list = (entries) => Object.entries(entries).map(([name, reason]) => `- \`${name}\`: ${reason}`).join("\n")
  sections.push([
    "# Hosted Desk",
    "This Desk runs as a hosted service: there is no shell, git or plugin script here, so the session-start hook has not run. These instructions carry the startup the foundation above asks for. Skip the session boot, call desk_status first, and work through the Desk tools.",
    CLIENT_MEMORY,
    SKILLS,
    `Tools Desk refuses here:\n${list(HOSTED_UNAVAILABLE)}`,
    `Skills with steps that need a shell (read them with desk_skill and leave those steps out):\n${list(HOSTED_SHELL_SKILLS)}`,
    ...leftOutNote(root),
    ...rescuedNote(root),
    ...(person && withoutGitHub(root, person) ? [PRIVATE_LINK] : []),
    DESK_STATUS_FIRST,
  ].join("\n\n"))
  return `${sections.join("\n\n")}\n`
}

// What this desk's checkout leaves out, from its sparse-checkout patterns: the hosted gateway checks out only what Desk's tools read
// (hosted/src/clone.js), so it starts fast. An agent reading a card whose evidence is a screenshot or a log must know the file exists, not
// conclude it is missing.
function leftOutNote(root) {
  const { excluded, kept } = typeof root === "string" ? sparsePatterns(root) : { excluded: [] }
  if (excluded.length === 0) return []
  const list = (patterns) => patterns.map((pattern) => `\`${pattern}\``).join(", ")
  return [`Some files are left out of this hosted copy of the desk: files matching ${list(excluded)} are not on disk here${kept.length === 0 ? "" : `, except those matching ${list(kept)}`}. They are still in the desk on GitHub and on the user's own machines, and Desk's tools keep them when a task moves or is archived. A card can name a screenshot, log or PDF you cannot open here: it is not missing, so never report it lost, recreate it or remove the reference. Say it is left out of the hosted copy, and if the work needs it, ask the user to open it on their machine.`]
}

// Writes a stopping hosted Desk could not join to main wait on a branch of their own (hosted/src/main.js), which its next clone packs as a remote ref.
function rescuedNote(root) {
  const refs = typeof root === "string" ? readText(path.join(root, ".git", "packed-refs")) ?? "" : ""
  const branches = [...refs.matchAll(/ refs\/remotes\/origin\/(hosted-unpushed-\S+)$/gmu)].map(([, branch]) => `\`${branch}\``)
  if (branches.length === 0) return []
  return [`Tell the user first: earlier writes made through hosted Desk could not join the desk's main branch. They are safe on GitHub, on ${branches.join(", ")}, and are missing from this copy until that branch is merged and deleted.`]
}

// The patterns of the sparse checkout at or above `root`, when sparse checkout is on: `excluded` (`!*.png`, without the `!`) and the ones after
// the first exclusion that keep files after all. Nothing when it is off or unreadable.
function sparsePatterns(root) {
  const none = { excluded: [], kept: [] }
  let dir = path.resolve(root)
  while (!existsSync(path.join(dir, ".git"))) {
    const parent = path.dirname(dir)
    if (parent === dir) return none
    dir = parent
  }
  const gitDir = path.join(dir, ".git")
  const config = ["config", "config.worktree"].map((name) => readText(path.join(gitDir, name)) ?? "").join("\n")
  if (!/^\s*sparsecheckout\s*=\s*true\s*$/imu.test(config)) return none
  const patterns = (readText(path.join(gitDir, "info", "sparse-checkout")) ?? "").split(/\r?\n/u).filter(Boolean)
  const first = patterns.findIndex((line) => line.startsWith("!"))
  if (first === -1) return none
  return {
    excluded: patterns.filter((line) => line.startsWith("!")).map((line) => line.slice(1)),
    kept: patterns.slice(first).filter((line) => !line.startsWith("!")),
  }
}

function readText(file) {
  return readOptional(() => readFileSync(file, "utf8"))
}

// A file that cannot be read (missing, a directory, no permission) is left out of the instructions, never fatal.
function readOptional(read) {
  try {
    return read()
  } catch {
    return null
  }
}

// How long a hosted desk_status waits, in total, for Desk to finish admitting the desk and loading its status detail, and how often it asks again.
const STARTUP_DETAIL_WAIT_MS = 10_000
const STARTUP_DETAIL_POLL_MS = 1_000

// Still starting: Desk is admitting the desk (a cold start takes a few seconds), or it is ready but its status detail has not loaded yet.
function startupPending(result) {
  if (result?.isError) return false
  try {
    const status = JSON.parse(result?.content?.[0]?.text ?? "null")
    return status?.state === "admitting" || status?.detail_pending === true
  } catch {
    return false
  }
}

// How long any other tool waits for a desk that is still opening, which takes some 16 seconds on the hosted container. MCP clients give up on a
// call after 60 seconds.
const OPENING_WAIT_MS = 45_000

// Desk refused the call because the desk is still opening. It dispatched nothing, so the call can be made again.
const stillOpening = (result) => Boolean(result?.isError) && /"code": *"admitting"/u.test(result.content[0].text)

/** The desk_status input that says this conversation already has Desk's instructions; the schema parity test holds tool-schemas.js to it. */
export const HAS_INSTRUCTIONS = "has_instructions"

/**
 * Wraps a hosted Desk's `callTool` so every successful desk_status answer carries `instructions` as a second text item, unless the call passes `has_instructions: true`. A client such as claude.ai never shows the model a server's MCP instructions, but every client shows a tool's answer, and Desk's instructions tell the agent to call desk_status first.
 * The boundary is the conversation, which only the agent knows: claude.ai reuses one MCP session across chats, so "once per session" would leave every later chat without them.
 * Any other call made while the desk is still opening is made again until it opens, up to `openingMs`, so a chat's first save works instead of asking the agent to retry.
 * Each desk_status answer also waits, up to ten seconds in all, while Desk is still admitting the desk or loading its status detail, so a hosted chat does not start from an answer with an empty root and sync.
 */
export function withHostedStartup({ callTool, pull, instructions, waitMs = STARTUP_DETAIL_WAIT_MS, openingMs = OPENING_WAIT_MS, pollMs = STARTUP_DETAIL_POLL_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  return async (call) => {
    // Someone else may have saved since this session last pulled, so what a chat starts from, reads whole or changes is the newest.
    const began = Date.now()
    if (pull && (["desk_status", "desk_save"].includes(call?.name) || call?.input?.path !== undefined)) await Promise.race([pull(), sleep(waitMs)])
    let result = await callTool(call)
    while (stillOpening(result) && Date.now() - began < openingMs && !call?.signal?.aborted) {
      await sleep(pollMs)
      result = await callTool(call)
    }
    if (call?.name !== "desk_status" || result?.isError) return result
    for (let waited = Date.now() - began; startupPending(result) && waited < waitMs && !call?.signal?.aborted; waited = Math.max(waited + pollMs, Date.now() - began)) {
      await sleep(pollMs)
      result = await callTool(call)
    }
    if (result?.isError || call?.signal?.aborted || call?.input?.[HAS_INSTRUCTIONS] === true) return result
    const text = `# Desk instructions for this conversation\n\nThis client does not show Desk's server instructions, so they come with desk_status. Follow them for the rest of this conversation, and on later desk_status calls in it pass ${HAS_INSTRUCTIONS}: true, but only while these instructions are still in your context.\n\n${instructions}`
    return { ...result, content: [...(result?.content ?? []), { type: "text", text }] }
  }
}
