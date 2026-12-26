// lesson_add — a correction lands where something loads it, and the reply says whether it is in effect.
//
// A lesson is one rule on one line. `scope` says whose behaviour it changes:
//   - personal: one person's preference. It becomes a line on the LESSONS.md shelf beside that person's AGENTS.md
//     (the desk root's, or `desks/<alias>/AGENTS.md` in a shared workspace). It is never appended to AGENTS.md, which is
//     always on and size-bounded: session start lists every shelved topic and task_focus returns the shelved lessons
//     that fit the task (runtime/lessons-shelf.js). The write first fast-forwards the desk to its remote, so a stale
//     copy cannot be written back over a newer one. The reply says it is in effect only when it is committed and
//     session start resolves the same person.
//   - desk: how Desk's tools and installed plugins' skills behave. It is recorded as system friction against the `owner`
//     that carries the behaviour, which opens an improvement card; the lesson is in effect only once that card's change
//     ships, and storing the card is not delivery: the reply never says a curator or drain will act on it, and tells the agent to
//     confirm one that can reach the card before calling the lesson kept. A desk lesson without an owner is refused.
//   - team: how every teammate's agents work in a repository the team shares. The tool writes the line into that
//     repository's root AGENTS.md itself, through a pull request it merges (lesson-team.js).
//
// Before this, lessons went to `_meta/tips/<topic>.md`, which nothing loaded. The tips files that remain stay
// searchable; this tool no longer writes them.

import { promises as fs, existsSync } from "node:fs"
import { deskFailure } from "../runtime/desk-failure.js"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { today, slugify } from "../util/fm.js"
import { deskRelativePath, resolveWriteTarget } from "../util/paths.js"
import { readTextSync, updateFileSync } from "../util/update-file.js"
import { hasUnstagedWork, isGitRepository, keepsUnstagedWork } from "../util/git-stage.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { publicationDeferred } from "../runtime/publication-mode.js"
import { crewWorkspace } from "../desk/crew-roster.js"
import { improvementPerson } from "../desk/improvement-person.js"
import { TOOL_NAMES } from "../tool-names.js"
import { stageAndCommitFiles } from "./_card-commit.js"
import { commitFailureWords, heldFileRouteFor, localHold, UNFINISHED, unfinishedNext, withNext } from "../util/route-around.js"
import { factoryPluginScan } from "./factory-context.js"
import { friction_add } from "./friction.js"
import { activeDeskRepository, installedPlugins } from "./lesson-owners.js"
import { addTeamLesson } from "./lesson-team.js"
import { lead, oneLine, topicOf } from "./lesson-lines.js"
import { fastForwardStateBranch } from "../runtime/desk-health.js"
import { SHELF_FILE, shelve } from "../runtime/lessons-shelf.js"

// Every field lesson_add reads off `input`, kept next to the handler so a
// field added to its reads is a field added here in the same diff.
// __tests__/tool_schema_parity.test.js checks this against the tool's
// declared schema in tool-schemas.js.
export const LESSON_ADD_FIELDS = ["scope", "topic", "body", "owner", "repo", "source"]

const SCOPES = new Set(["personal", "desk", "team"])
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u

/**
 * `ownerOf(owner) -> { owner, plugin, frictionClass }`: where a desk lesson takes effect. `skill:<plugin>:<skill>` is a
 * skill of an installed plugin, `tool:<name>` a Desk tool, `brief` the brief mapper that writes every child brief, and
 * `foundation` the always-on `using-desk` text.
 */
function ownerOf(owner, { env, scan }) {
  const usage = () =>
    new Error(deskFailure({
      code: "lesson_add_owner_invalid",
      thing: "lesson_add: owner",
      probably: `a desk lesson needs \`owner\`: skill:<plugin>:<skill>, tool:<tool name>, brief or foundation, and got ${JSON.stringify(owner)}`,
      look: "call desk_doctor to see the installed plugins and skills, or read the `lesson_add` tool description",
      keepWorking: "nothing was written, so keep working and call lesson_add again with a valid owner",
      fix: 'call lesson_add with {"owner":"brief", ...}',
    }))
  if (typeof owner !== "string") throw usage()
  if (owner === "brief" || owner === "foundation") return { owner, plugin: "desk", frictionClass: "skill", repository: activeDeskRepository(env) }
  const tool = /^tool:(.+)$/u.exec(owner)
  if (tool) {
    if (!TOOL_NAMES.includes(tool[1])) throw Object.assign(new Error(`lesson_add: Name a Desk tool: Desk has no tool named ${tool[1]}`), { code: "lesson_add_desk_has_no_tool_named" })
    return { owner, plugin: "desk", frictionClass: "mcp_tool", repository: activeDeskRepository(env) }
  }
  const skill = /^skill:([^:]+):(.+)$/u.exec(owner)
  if (!skill || !NAME.test(skill[1]) || !NAME.test(skill[2])) throw usage()
  const plugins = installedPlugins(env, scan)
  const plugin = plugins.get(skill[1])
  if (plugin === undefined) {
    if (publicationDeferred(env)) throw Object.assign(new Error(`lesson_add: Keep the lesson locally. The ${skill[1]} plugin is not installed and publication is deferred. Nothing was written.`), { code: "lesson_add_no_plugin_named_is_installed" })
    throw Object.assign(new Error(`lesson_add: Install the plugin for any host and record the lesson again: no plugin named ${skill[1]} is installed for any host on this machine (installed: ${[...plugins.keys()].sort().join(", ")}). If ${skill[1]} is a real plugin, install it here for any host and record the lesson again, or file the lesson in that plugin's own repository, through its pull requests or issues.`), { code: "lesson_add_no_plugin_named_is_installed" })
  }
  if (!existsSync(path.join(plugin.dir, "skills", skill[2], "SKILL.md"))) throw Object.assign(new Error(`lesson_add: Name a skill the plugin has: the ${skill[1]} plugin has no skill named ${skill[2]}`), { code: "lesson_add_the_plugin_has_no_skill" })
  return { owner, plugin: skill[1], frictionClass: "skill", repository: plugin.repository }
}

// Who might act on a stored card. `state` is about a consumer that can reach the card, which nothing here confirms, so it is always
// "unconfirmed"; the owner's repository is reported separately, with the reason when there is none.
const NO_REPOSITORY = {
  missing: "the owning plugin's manifest names no repository",
  unsupported: "the owning plugin's manifest names a repository that is not on GitHub or can't be read as owner/name",
  invalid: "the owning plugin's manifest has no plugin name, so it can't be trusted",
  unreadable: "the owning plugin's manifest can't be read",
}

function routeOf(repository) {
  return { state: "unconfirmed", repository: repository.repo, ...(repository.repo === null ? { repository_reason: NO_REPOSITORY[repository.reason] } : {}) }
}

function handoffWords(route) {
  const confirm = "First confirm that a running curator or an issue drain that can reach this card will take it (a card stored only in this desk is invisible to a drain on the owner's repository); if one will, do not open another issue or start another drain. Do not report the lesson as kept until that is confirmed."
  return route.repository === null
    ? ` No curator or drain is confirmed, and Desk can't tell which repository carries this owner (${route.repository_reason}). ${confirm} Only if none will: resolve the owner's repository (do not guess one or file elsewhere), then file the owner issue carrying this lesson and get a drain started on it (or ask your coordinator to).`
    : ` No curator or drain is confirmed. ${confirm} Only if none will: file an issue on the owner's repository, ${route.repository}, that carries this lesson AND get a drain started on it (or ask your coordinator to).`
}

// Why the reply cannot say "in effect", or null when it can.
function notLoaded(who, prefix) {
  if (who.status !== "ok") return `session start on this desk cannot tell whose desk this is (${who.reason}), so it prints no person's AGENTS.md; set DESK_PERSON to your alias`
  if (who.personPrefix === prefix) return null
  const loaded = who.personPrefix === "" ? "only the desk's AGENTS.md" : `${who.personPrefix}/AGENTS.md`
  return `session start on this desk prints ${loaded}, not this file; set DESK_PERSON to the alias this session writes for`
}

async function addPersonal({ deskRoot, person, env, now, topic, body, spawnGit, schedulePush, search, personOf }) {
  const alias = typeof person === "string" ? person.trim() : ""
  if (alias === "" && crewWorkspace(deskRoot).crew) {
    throw Object.assign(new Error("lesson_add: Call desk_status to see why there is no person, or use scope team: this is a shared workspace and this session has no person, so a personal lesson would land in the team's AGENTS.md; call desk_status to see why there is no person, or use scope team"), { code: "lesson_add_this_is_a_shared_workspace" })
  }
  const file = await resolveWriteTarget({ deskRoot, person, segments: ["AGENTS.md"] })
  const shelfFile = await resolveWriteTarget({ deskRoot, person, segments: [SHELF_FILE] })
  const where = deskRelativePath(deskRoot, file)
  const shelfWhere = deskRelativePath(deskRoot, shelfFile)
  const prefix = deskRelativePath(deskRoot, path.dirname(file))
  // Never write from a copy behind the remote: the write below replaces whole files.
  const sync = await fastForwardStateBranch({ env, root: deskRoot })
  const fresh = sync.result !== "skipped" || ["no_upstream", "not_a_checkout", "no_state_branch"].includes(sync.reason)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const write = () => {
    // Windows can refuse the swap while another call has a file open. The synchronous swap blocks that call's asynchronous close.
    const current = readTextSync(file) ?? ""
    const currentShelf = readTextSync(shelfFile) ?? ""
    const line = `${lead(topic)} ${body} (${today()})`
    // An older lesson on this topic leaves AGENTS.md only from a current copy of it.
    const next = shelve({ agents: current, shelf: currentShelf, line, topic })
    // The shelf is written first: a failure between the two writes can then leave a lesson in both files, never in neither.
    const changes = [[shelfFile, "shelf", next.shelf !== currentShelf], [file, "agents", fresh && next.agents !== current]].filter(([, , differs]) => differs)
    const outcome = { replaced: next.replaced }
    // Checked before this call's own write, so a file another session left dirty is never committed as this call's.
    const git = isGitRepository(path.dirname(file), spawnGit)
    const names = changes.map(([changed]) => path.basename(changed))
    const stage = git && names.length > 0 && !keepsUnstagedWork(path.dirname(file), names, spawnGit)
    // The same lesson again (same words, same day) changes nothing: it is as committed as the files already are.
    const message = `lesson_add: personal ${slugify(topic)}`
    if (changes.length === 0) return { ...outcome, git, committed: git && !hasUnstagedWork(path.dirname(file), [path.basename(file), SHELF_FILE], spawnGit), commit: undefined, held: [where, shelfWhere], heldNames: [path.basename(file), SHELF_FILE], line, message }
    for (const [changed, part] of changes) {
      // Made again from the file as it is now, so a lesson another session records at the same time stays.
      updateFileSync(changed, (text) => shelve({ agents: current, shelf: currentShelf, line, topic, [part]: text ?? "" })[part], { mode: 0o666 })
    }
    const commit = stage ? stageAndCommitFiles(path.dirname(file), names, message, spawnGit, deskRoot) : undefined
    const changed = changes.map(([each]) => deskRelativePath(deskRoot, each))
    return { ...outcome, git, committed: stage && commit === undefined, commit, changed, held: changed, heldNames: names, line, message }
  }
  const written = write()
  const changed = written.changed ?? []
  if (written.committed && changed.length > 0) schedulePush({ root: deskRoot })
  for (const each of changed) search?.noteChange(each)
  const unloaded = notLoaded(await personOf({ deskRoot, env, now: now ?? Date.now() }), prefix)
  const home = shelfWhere
  // A commit Desk cannot read back is unknown in the words and the fields alike (R5): never "not committed", never a false
  // `in_effect` that claims absence.
  const unknownCommit = written.commit?.status === "unknown"
  const uncommitted = written.git && !written.committed && !unknownCommit
    ? `it is not committed (${written.commit === undefined ? `${written.held.join(" or ")} already held changes from elsewhere, so Desk left it for you to commit without them; route_around says how` : commitFailureWords(written.commit)}), so other machines do not have it`
    : null
  const unconfirmed = unknownCommit ? `${commitFailureWords(written.commit)}, so it may not have reached other machines` : null
  // Every lesson that is not committed carries the way to finish it (#561, #623): the commit's own route, or, for a file
  // that already held another session's edit, reads only, then desk_save once the files hold nothing but this lesson's whole
  // change: the line on the shelf, a new shelf file included (R1, R7).
  const routeAround = written.git && !written.committed
    ? written.commit?.route_around ?? heldFileRouteFor({
      dir: path.dirname(file), names: written.heldNames, message: written.message, deskRoot,
      change: `the lesson line ${JSON.stringify(written.line)} on ${SHELF_FILE}`,
    })
    : null
  const problems = [uncommitted, unloaded].filter((problem) => problem !== null)
  const loads = `${home}, the lesson shelf: AGENTS.md stays small, so session start lists this topic and task_focus returns the lesson for the task you focus`
  const result = {
    status: changed.length === 0 ? "unchanged" : written.replaced ? "updated" : "added",
    scope: "personal",
    path: home,
    tier: "shelf",
    in_effect: problems.length > 0 ? false : unconfirmed === null ? true : null,
    message: problems.length > 0
      ? `Written to ${home}, but not in effect: ${[...problems, ...(unconfirmed === null ? [] : [unconfirmed])].join("; and ")}.`
      : unconfirmed === null
        ? `In effect: the lesson is in ${loads}.`
        : `Written to ${home}; whether it is in effect is unknown: ${unconfirmed}.`,
  }
  if (written.commit !== undefined) result.commit = written.commit
  if (routeAround !== null) result.route_around = routeAround
  return withNext(result)
}

// No card is open for a desk lesson: the same lesson_add call is made again once its cause is fixed, and its answer says whether the card is open now.
function notOpenedRoute(added, target, topic, body) {
  return {
    summary: `The improvement card for this lesson did not open (${added.improvement}), so nothing acts on it yet.`,
    steps: [{
      step: `Fix the cause Desk reported (${added.improvement}), then call lesson_add again with the same arguments. It opens the card only when it is missing. Stop and report any answer other than the read-back below.`,
      tool: "lesson_add",
      arguments: { scope: "desk", owner: target.owner, topic, body },
    }],
    landed_when: { tool: "lesson_add", expect: "its answer reports improvement opened, duplicate or reopened" },
  }
}

async function addDesk({ deskRoot, person, env, now, topic, body, owner, addFriction, spawnGit, schedulePush, search, scan }) {
  const target = ownerOf(owner, { env, scan })
  const added = await addFriction({
    deskRoot,
    person,
    env,
    now,
    search,
    spawnGit,
    schedulePush,
    fileIssue: null,
    input: {
      about: "system",
      title: `Lesson for ${target.owner}: ${topic}`,
      plugin: target.plugin,
      friction_class: target.frictionClass,
      body: `Lesson for \`${target.owner}\`: **${topic}.** ${body}`,
    },
    // The card is titled from the lesson, so it can be matched to it from the card alone.
    lesson: { owner: target.owner, topic },
  })
  const opened = ["opened", "duplicate", "reopened"].includes(added.improvement)
  const deferred = publicationDeferred(env)
  const route = opened && !deferred ? routeOf(target.repository) : null
  const result = {
    status: "routed",
    scope: "desk",
    owner: target.owner,
    path: added.path,
    improvement: added.improvement,
    in_effect: false,
    ...(route ? { route } : {}),
    message: deferred
      ? `Not in effect. Publication is deferred. Keep the note at ${added.path} in this isolated checkout. ${opened ? "The improvement card is open locally." : `No improvement card opened (${added.improvement}).`}`
      : opened
      ? `Not in effect yet. ${added.improvement_path === undefined ? "An improvement card" : `Improvement card ${added.improvement_path}`} is open against ${target.owner}; the lesson takes effect when the change it asks for ships.${handoffWords(route)}`
      : `Not in effect, and no improvement card opened (${added.improvement}), so nothing will act on this lesson yet. The note is in ${added.path}.`,
    ...(opened ? {} : withNext({ route_around: deferred ? localHold() : notOpenedRoute(added, target, topic, body) }, UNFINISHED.UNOPENED_CARD)),
  }
  for (const field of ["improvement_key", "improvement_path", "commit", "improvement_commit", "improvement_route_around"]) if (added[field] !== undefined) result[field] = added[field]
  if (result.improvement_route_around !== undefined) return { next: unfinishedNext(result.improvement_route_around, "improvement_route_around"), ...result }
  return withNext(result, UNFINISHED.UNOPENED_CARD)
}

/**
 * lesson_add
 *
 * Input: { scope: "personal" | "desk" | "team", topic: string, body: string, owner?: string, repo?: string,
 * source?: string }. `topic`, `body` and `source` are one line each; `owner` is required for a desk lesson; `source` is
 * required for a team lesson, and `repo` names the team's clone when the desk is not itself the shared workspace.
 *
 * Returns, by scope:
 *   personal: { status: "added" | "updated" | "unchanged", scope, path, tier: "shelf", in_effect, message, commit? }
 *   desk:     { status: "routed", scope, owner, path, improvement, in_effect: false, route? ({ state: "unconfirmed", repository: owner/name from the plugin's manifest or null, repository_reason? }), message, improvement_key?, improvement_path?, commit?,
 *               improvement_commit? }
 *   team:     { status: "merged" | "pr_open" | "failed", scope, repo, path, section, line, in_effect, message, pr?,
 *               commit?, account?, replaces?, stage?, reason?, claude_code_loads? }
 *
 * A personal write on a Git desk is committed by itself, AGENTS.md and LESSONS.md in one commit, when the files it changes
 * held no unstaged changes before it; a commit
 * failure never loses the write and comes back as `commit: { status: "failed", reason }`. A personal lesson is in effect
 * only when it is committed (on a Git desk) and session start resolves the same person the write used.
 */
export async function lesson_add({ deskRoot, input, person = null, search, env = process.env, now, addFriction = friction_add, spawnGit = spawnSync, schedulePush = schedulePushDefault, personOf = improvementPerson, scan = factoryPluginScan, team = addTeamLesson }) {
  const values = input ?? {}
  if (!SCOPES.has(values.scope)) throw Object.assign(new Error("lesson_add: Pass `scope`: `scope` is required: personal (this person's preference), desk (how Desk's tools and installed plugins' skills behave) or team (every teammate's agents in a repository the team shares)"), { code: "lesson_add_scope_is_required_personal_this" })
  const topic = topicOf(values.topic)
  const body = oneLine(values.body, "body")
  if (values.scope === "personal") return addPersonal({ deskRoot, person, env, now, topic, body, spawnGit, schedulePush, search, personOf })
  if (values.scope === "desk") return addDesk({ deskRoot, person, env, now, topic, body, owner: values.owner, addFriction, spawnGit, schedulePush, search, scan })
  return team({ deskRoot, person, topic, body, repo: values.repo, source: values.source, spawnGit, env })
}
