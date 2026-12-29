// lesson_add's team write: a lesson for every teammate's agents goes into the `## Lessons` section of the root AGENTS.md
// of the repository the team works in, through that repository's own contribution path, done by the tool itself.
//
// The repository is the GitHub repository of a local clone: a Crew shared workspace (the desk itself, the default there)
// or a team's code repository that is not a desk at all. The write goes through Crew's shared-write protocol
// (shared-write.js): a temporary sparse worktree that checks out only AGENTS.md and CLAUDE.md, a branch, a pull request
// merged at once, and a rebuild on the new default branch when someone else changed AGENTS.md first.

import { promises as fs, existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { today, slugify } from "../util/fm.js"
import { resolveLocalPath } from "../util/paths.js"
import { chooseAccount as chooseAccountDefault, ghRunner } from "../factory/flush.js"
import { withAmbientToken } from "../runtime/boot.js"
import { printedPart } from "../runtime/agents-md.js"
import { crewWorkspace } from "../desk/crew-roster.js"
import { chatPlace, savePlace } from "../desk/record-place.js"
import { SECTION, lead, lessonLine, oneLine, withLesson } from "./lesson-lines.js"
import { Failed, githubStore, pause, requireSharedPublication, runGit, sharedWrite } from "./shared-write.js"
import { pullRequestRoute, retryRoute, UNFINISHED, withNext } from "../util/route-around.js"

const DATE = /\b\d{4}-\d{2}-\d{2}\b/u

/** The clone the lesson goes to: `repo` when given, else the desk itself when it is a shared workspace. */
function repoRoot({ deskRoot, repo, spawnGit }) {
  if (repo === undefined || repo === null) {
    if (crewWorkspace(deskRoot).crew) return deskRoot
    throw Object.assign(new Error("lesson_add: Pass `repo`, the path of your local clone of the team's repository: a team lesson needs `repo`, the path of your local clone of the team's repository (this desk is not a shared workspace)"), { code: "lesson_add_a_team_lesson_needs_repo" })
  }
  const dir = resolveLocalPath(oneLine(repo, "repo"), { deskRoot })
  const top = runGit(["rev-parse", "--show-toplevel"], { cwd: dir, spawnGit })
  if (!top.ok) throw Object.assign(new Error(`lesson_add: Pass \`repo\` as a Git clone: \`repo\` is not a Git clone: ${dir}`), { code: "lesson_add_repo_is_not_a_git" })
  return path.resolve(top.stdout)
}

/**
 * Where the lesson came from, checked against the default branch checked out in `tree` (which holds only AGENTS.md and
 * CLAUDE.md, so the check reads Git's objects), as `{ source, note? }`. A team decision lives in the repository's decision
 * records, so where the default branch keeps `_shared/decisions/`, a source that names none of its files gets a note.
 * Elsewhere one without a date does: a reader needs who said it, where and when.
 */
function sourceOf(tree, source, spawnGit) {
  const kind = (rel) => runGit(["cat-file", "-t", `HEAD:${rel}`], { cwd: tree, spawnGit }).stdout
  if (kind("_shared/decisions") === "tree") {
    const rel = path.posix.normalize(source.replace(/\\/gu, "/"))
    if (rel.startsWith("_shared/decisions/") && kind(rel) === "blob") return { source: rel }
    return { source, note: "Record the decision in _shared/decisions/, merge it, then call lesson_add again with its path as `source`. This repository keeps team decisions there, and yours names none on its default branch." }
  }
  if (DATE.test(source)) return { source }
  return { source, note: "Say who said this, where and when in `source`, with the date as YYYY-MM-DD. Yours has no date, so a teammate can't look it up; call lesson_add again with the same topic to replace the line." }
}

/** Who the lesson is attributed to: the session's person, else the clone's Git user name. */
function authorOf(person, top, spawnGit) {
  if (typeof person === "string" && person.trim() !== "") return person.trim()
  const name = runGit(["config", "--get", "user.name"], { cwd: top, spawnGit })
  if (name.ok && name.stdout !== "") return name.stdout
  throw Object.assign(new Error("lesson_add: Set the clone's Git user name, or start a session that has a person: a team lesson is attributed to its person, and this session has no person and the clone has no Git user name"), { code: "lesson_add_a_team_lesson_is_attributed" })
}

// Claude Code reads CLAUDE.md, not AGENTS.md; it reads AGENTS.md only when CLAUDE.md imports it (`@AGENTS.md`) or is a
// link to it. Copilot CLI and Codex read AGENTS.md themselves.
function claudeLoads(dir) {
  const file = path.join(dir, "CLAUDE.md")
  try {
    if (lstatSync(file).isSymbolicLink()) return path.basename(readlinkSync(file)) === "AGENTS.md"
    return /(?:^|\s)@(?:\.\/)?AGENTS\.md\b/mu.test(readFileSync(file, "utf8"))
  } catch {
    return false
  }
}

// The lesson written on top of the default branch as it is now: `unprinted` when it falls past what session start prints, and
// `unchanged` when that branch already holds this exact line.
async function writeLesson(tree, line, topic) {
  const file = path.join(tree, "AGENTS.md")
  const current = existsSync(file) ? await fs.readFile(file, "utf8") : ""
  const { text, replaced } = withLesson(current, line, topic)
  const unprinted = !printedPart(text).includes(line)
  if (text === current) return { unprinted, unchanged: true }
  await fs.writeFile(file, text, "utf8")
  return { unprinted, replaces: replaced ? lessonLine(current, topic) : undefined }
}

// Who wrote a lesson line, from its attribution "(<who>, <date>; <source>)".
const authorOfLine = (line) => /\(([^,()]+), \d{4}-\d{2}-\d{2}; /u.exec(line)?.[1].trim()

/**
 * `addTeamLesson({ deskRoot, person, topic, body, repo, source, ... })`: writes the lesson into the repository's root
 * AGENTS.md through a pull request it merges itself. Input errors throw; once the remote work starts, a failure comes
 * back as `status: "failed"` with the stage it stopped at, a pull request that did not merge as `status: "pr_open"` (its
 * branch kept), and a default branch that already holds the exact line as `status: "unchanged"`.
 */
export async function addTeamLesson({ deskRoot, person, topic, body, repo, source, env = process.env, spawnGit = spawnSync, gh = withAmbientToken(ghRunner(), process.env), chooseAccount = chooseAccountDefault, tmpRoot = os.tmpdir(), wait = pause }) {
  requireSharedPublication(env)
  const top = repoRoot({ deskRoot, repo, spawnGit })
  const crew = path.resolve(top) === path.resolve(deskRoot) && crewWorkspace(deskRoot).crew
  if (crew && (typeof person !== "string" || person === "")) throw Object.assign(new Error("lesson_add: Call desk_status to see why this session has no person: a team lesson in a shared workspace is attributed to its person, and this session has no person"), { code: "lesson_add_a_team_lesson_in_a" })
  const cited = oneLine(source, "source")
  const origin = githubStore(top, spawnGit)
  if (origin === null) throw Object.assign(new Error("lesson_add: Use a repository whose origin is on GitHub: a team lesson is written through a GitHub pull request, and this repository's origin is not on GitHub"), { code: "lesson_add_a_team_lesson_is_written" })
  const author = authorOf(person, top, spawnGit)
  const result = { scope: "team", repo: origin, path: "AGENTS.md", section: SECTION, in_effect: false }
  // Whether Claude Code loads the lesson, read from the checkout each build was made on.
  let claude = false
  let unprinted = false
  const loaders = () => {
    result.claude_code_loads = claude
    if (unprinted) result.size_note = "Shorten AGENTS.md, or move this lesson higher in it. The lesson falls after the first 16 KB, and Desk's session start prints no further."
    result.in_effect = !(crew && unprinted)
    return !result.in_effect ? "no session start prints it yet" : crew ? "every teammate's Desk session start prints it" : `Copilot CLI and Codex load it in ${result.repo}${claude ? ", and Claude Code does too, through CLAUDE.md" : "; Claude Code does not, because this repository's CLAUDE.md does not import AGENTS.md (add a line `@AGENTS.md` to it)"}`
  }
  // The line the latest build replaces, if any, kept with whether it landed while the pull request was open.
  let late = false
  let line
  let sourceNote
  const add = ["AGENTS.md"]
  const write = async (tree, rebuilt) => {
    if (!rebuilt) {
      const from = sourceOf(tree, cited, spawnGit)
      line = `${lead(topic)} ${body} (${author}, ${today()}; ${from.source})`
      result.line = line
      sourceNote = from.note
    }
    claude = crew || claudeLoads(tree)
    const built = await writeLesson(tree, line, topic)
    unprinted = built.unprinted
    if (built.unchanged) return null
    // A team repository may be public. Its readers cannot correlate a session
    // or machine with a personal desk using these names.
    const place = await chatPlace(env, deskRoot, `team:${result.repo}`)
    add.splice(1, add.length, ...savePlace(place, path.join(tree, "AGENTS.md"), "lesson", { part: line }))
    if (sourceNote !== undefined) result.source_note = sourceNote
    delete result.replaces
    if (built.replaces !== undefined) result.replaces = built.replaces
    late = rebuilt
    return built
  }
  let outcome
  try {
    outcome = await sharedWrite({
      top, origin, result, write, spawnGit, gh, chooseAccount, tmpRoot, wait, env,
      tmpPrefix: "desk-lesson-",
      sparse: ["/AGENTS.md", "/CLAUDE.md", "/.desk-place-lesson-*.json"],
      add,
      branch: `lesson/${slugify(topic).slice(0, 40)}-${Date.now().toString(36)}`,
      title: `Team lesson: ${topic}`,
      commitMessage: `Team lesson: ${topic}`,
      prBody: () => `Adds a team lesson to the ${SECTION} section of AGENTS.md, written by Desk's lesson_add.\n\n${line}`,
      closeComment: "The default branch already holds this lesson.",
    })
  } catch (error) {
    // Any failure once the remote work starts is reported, not thrown; anything else (a bug) is thrown.
    if (!(error instanceof Failed)) throw error
    const open = result.pr ? ` The pull request ${result.pr} is open, on branch ${result.branch}.` : ""
    // The lesson is in effect only once its line is on the default branch: a pull request that opened is merged by hand, else the same lesson is written again.
    const route = result.pr
      ? pullRequestRoute(result.pr)
      : retryRoute({
        summary: `The lesson did not reach ${SECTION} in AGENTS.md on the default branch of ${result.repo}, so it is not in effect yet.`,
        landed: { argv: ["gh", "api", "-H", "Accept: application/vnd.github.raw", `repos/${result.repo}/contents/AGENTS.md`], expect: `exits 0 and prints the lesson ${JSON.stringify(line ?? topic)}` },
        tool: "lesson_add",
        arguments: { scope: "team", topic, body, source, repo: top },
      })
    return withNext({ ...result, status: "failed", stage: error.stage, reason: error.message, route_around: route, message: `Fix what the parentheses name, then call it again: Not in effect: the team write stopped at ${error.stage} (${error.message}).${open}` }, result.pr ? UNFINISHED.PULL_REQUEST : UNFINISHED.UNPUBLISHED)
  }
  if (outcome.status === "unchanged") {
    const who = loaders()
    const state = result.in_effect ? "Already in effect" : "Already there, but not in effect"
    result.message = `${state}: the default branch of ${result.repo} holds this exact line. ${who}.`
    return { ...result, status: "unchanged" }
  }
  if (outcome.status === "pr_open") {
    const why = outcome.reason
    return withNext({ ...result, status: "pr_open", reason: why, route_around: outcome.route_around, message: `Wait for the pull request to merge, or merge it yourself: Not in effect: the pull request ${result.pr} is open on branch ${result.branch} and has not merged (${why === "QUEUED" ? "it is queued to merge" : why}). It takes effect when it merges.` }, UNFINISHED.PULL_REQUEST)
  }
  result.commit = outcome.commit
  const who = loaders()
  // Someone else's lesson on the same topic is gone now; say so, so it can be taken up with them.
  const owner = result.replaces === undefined ? undefined : authorOfLine(result.replaces)
  const replaced = owner === undefined || owner === author ? "" : ` It replaced ${owner}'s lesson on this topic${late ? ", merged while this pull request was open" : ""}: ${result.replaces}`
  result.message = `${result.in_effect ? "In effect" : "Not in effect"}: merged in ${result.pr}. ${who}${result.in_effect ? ", from each session that starts after the merge" : ""}.${replaced}`
  return { ...result, status: "merged" }
}
