// ax: read-only. Run as a script, it maps a task's Superpowers brief, report and progress paths inside the desk and
// prints them as JSON; it creates no file or folder.
import * as path from "node:path"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { parseDeskTaskLine } from "../factory/desk-task-line.js"
import { factoryStateDir } from "../factory/boot-check.js"
import { LEGACY_LEDGER_SEGMENTS } from "../protected/legacy-ledger.js"
import { expandHome, isPathContained, personPrefix, resolveWriteTarget } from "../util/paths.js"

// What to pass for a missing path, with an example built from the paths already checked (`deskRoot`, then `taskPath`,
// are required before the ones below them). An agent that got a bare "iterationPath is required" invented a
// `fixture/evidence` folder and an empty iteration folder outside the desk.
function missingPathHint(input, name) {
  const trim = (value) => value.trim().replace(/\/+$/u, "")
  switch (name) {
    case "iterationPath":
      return `pass --iteration-path <task folder>/<repo>/<YYYY-MM-DD>-<slug>, a folder under the task's own folder, for example ${trim(input.taskPath)}/<repo>/2026-09-30-<slug>. The mapper only reads and creates nothing, so do not mkdir it first`
    case "taskPath":
      return `pass --task-path <desk>/<track>/<task>, the task's folder (the one that holds task.md), for example ${trim(input.deskRoot)}/<track>/<task>`
    default:
      return `pass --desk-root <the desk's absolute path>, which boot prints as "Desk:"`
  }
}

function requiredPath(input, name) {
  const value = input[name]
  if (typeof value !== "string" || value.trim() === "") {
    throw Object.assign(new Error(`Superpowers context: Pass ${name}: ${name} is required: ${missingPathHint(input, name)}`), { code: "superpowers_context_superpowers_context_pass_is_required" })
  }
  return path.resolve(expandHome(value))
}

function optionalPath(input, name) {
  const value = input[name]
  if (value === undefined || value === null) return null
  if (typeof value !== "string" || value.trim() === "") {
    throw Object.assign(new Error(`Superpowers context: Pass ${name} as a non-empty path: ${name} must be a non-empty path when supplied`), { code: "superpowers_context_superpowers_context_pass_as_a_2" })
  }
  return path.resolve(expandHome(value))
}

async function canonicalFile(deskRoot, person, file, kind, required = true) {
  const root = personPrefix(deskRoot, person)
  const target = await resolveWriteTarget({
    deskRoot,
    person,
    segments: path.relative(root, file).split(path.sep),
    createPersonRoot: false,
  })
  let info
  try {
    info = await stat(target)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    if (!required) return null
    throw Object.assign(new Error(`Superpowers context: Create the canonical file first: canonical ${kind} does not exist: ${target}`), { code: "superpowers_context_superpowers_context_create_the_canonical" })
  }
  if (!info.isFile()) {
    throw Object.assign(new Error(`Superpowers context: Point it at a regular file: canonical ${kind} must be a regular file: ${target}`), { code: "superpowers_context_superpowers_context_point_it_at" })
  }
  return target
}

// work-orchestration's visual-proof sentence, verbatim. It is in every brief because a child follows its brief, and
// a child briefed on "look into" or "review" work otherwise returns no screenshots of what it saw.
export const VISUAL_PROOF_RULE = "Capture visual proof as you go: whenever the work touches something a person sees (a screen, a setting before and after, an agent's reply, a refusal, an error, a result), save bounded screenshots, never secrets or private content, into your own folder `evidence/<brief name>/` beside your brief file, named after the brief file without its extension (or, when the brief is not a file, `evidence/<a short name for your assignment>/` in the task's desk folder), so children whose briefs share a folder never overwrite each other's files, and return an Evidence list beside Resources that names each file and what it shows, or says why nothing was visible. Capture the real running surface; never fabricate an HTML or SVG card, fake window chrome or a text-in-box slide, and say so when a real capture is not possible. For multi-surface or state-backed UI changes, drive privacy-safe synthetic events through the real engine and store path (a hand-authored projection mock cannot prove engine-to-view consistency), include a full-window or surrounding-context capture beside any detail crop, and pair captures with deterministic DOM assertions checking cross-surface agreement and clean human-facing copy. A brief's silence never waives this."

// A child returns its report as text in its reply and the coordinator saves it at the mapped path, so the rule never depends on a host letting a
// subagent write files (Claude Code refuses: "Subagents should return findings as text").
export function reportRule(implementationReportPath, reviewReportPath) {
  return `Return your report as text in your final reply; do not write it to a file, because some hosts refuse a subagent's file write. The coordinator saves your reply at ${implementationReportPath} (implementer) or ${reviewReportPath} (reviewer).`
}

// An orphaned pull request has no findable owner unless it names the session that opened it. The child reads its own id from its
// environment; the coordinator's id is written into the rule here, because the child cannot look it up.
export function sessionRule(env) {
  const parent = (env.COPILOT_AGENT_SESSION_ID ?? env.AGENCY_SESSION_ID ?? "").replace(/[^\x21-\x7e]/gu, "")
  const parentLine = parent === "" ? "" : ` and \`Desk-Parent-Session: ${parent}\``
  return `Name yourself on every pull request you open: put \`Desk-Session: <your session id>\`${parentLine} on their own lines in the pull-request body, beside any Desk-Task line. Read your id from COPILOT_AGENT_SESSION_ID, else AGENCY_SESSION_ID; if neither is set, write \`Desk-Session: unknown\`. When you hand work to a child of your own, give it the same rule with your id as its parent.`
}

// Two children sharing one scratchpad both wrote pr-body.md and one published the other's text as a live pull request body.
export function scratchRule(name) {
  return `Write scratch and pull-request bodies only under a folder named for your task, node and attempt (\`${name}\`, made under the session scratchpad or with mktemp), never at the scratchpad's root, and use a uniquely named body file there (\`${name}/pr-body-${name}.md\`); pass that exact path to \`gh pr create\` or \`gh pr edit\` with --body-file.`
}

// A lane once filed a support request signed in as the person because its coordinator, another agent, had said yes.
export const SEND_RULE = "Send a message, support request or contact form in the operator's name only when the brief quotes their own words asking for it, or a standing grant of theirs that names that kind of send, such as replies on their pull requests: an agent's yes, the root's included, isn't theirs. Otherwise look for the answer without contacting anyone outside, then return the exact text and recipient for the operator to approve."

// A relayed go satisfies a project's confirm-first rule for its scope; it never satisfies a managed tool safeguard, and it is never the operator's own message.
export function authorityRule(goQuote, goScope) {
  const quoted = goQuote === null
    ? "If the root's brief quotes the operator's go, treat it as that go, relayed by the root."
    : `The operator said, in the root session, verbatim: "${goQuote}" (scope: ${goScope}). The root relays it; it is not a message the operator sent you.`
  return `${quoted} A go relayed this way satisfies a project rule to confirm before file changes (a CLAUDE.md or AGENTS.md) for that scope only, so do not stop to ask again in your own thread. It extends to no other scope, grants no new authority, and never overrides a managed tool safeguard, a permission prompt or a denial: when one refuses, stop and report it. When your report mentions the go, name both who gave it and who passed it on, such as "the operator's go, relayed by the root". ${SEND_RULE}`
}

// The person-scoped write authority resolves symlinks against the person root, not this task, so a
// same-person link inside the task can still name a neighbouring task's record. Compare resolved
// paths so an escaping link is refused rather than adopted as this task's progress and rulings.
async function assertTaskLocal(taskPath, file, name) {
  const [realTaskPath, realFile] = await Promise.all([realpath(taskPath), realpath(file)])
  if (!isPathContained(realTaskPath, realFile)) {
    throw Object.assign(new Error(`Superpowers context: Keep ${name} within taskPath: ${name} must be within taskPath`), { code: "superpowers_context_superpowers_context_keep_within_taskpath" })
  }
}

// The factory binder reads this line from every spawn prompt. It names the task relative to the person prefix,
// and only when that is exactly `<track>/<slug>` and the binder would accept it; anything else omits the rule
// rather than naming the wrong task.
function deskTaskRules(deskRoot, person, taskPath) {
  const task = path.relative(personPrefix(deskRoot, person), taskPath).split(path.sep).join("/")
  const line = `Desk-Task: ${task}`
  const signoff = "Never call task_signoff."
  if (parseDeskTaskLine(line) === null) return [signoff]
  return [
    line, "Never call task_focus; your work is credited through the Desk-Task line.", signoff,
    `Before implementation or follow-up edits, read desk_context for ${task}. Check task.before_editing against your assignment; coordinate with the lead if work overlaps.`,
  ]
}

// Real path of the deepest part of `target` that exists, plus the rest, so a link into a private folder is seen.
async function realpathOfExisting(target) {
  let rest = ""
  let current = target
  for (;;) {
    try {
      return path.join(await realpath(current), rest)
    } catch (error) {
      const parent = path.dirname(current)
      if (parent === current) return target
      rest = path.join(path.basename(current), rest)
      current = parent
    }
  }
}

export async function resolveSuperpowersContext(input) {
  const deskRoot = requiredPath(input, "deskRoot")
  const taskPath = requiredPath(input, "taskPath")
  const iterationPath = requiredPath(input, "iterationPath")
  const planPath = optionalPath(input, "planPath")
  const requestedProgressPath = optionalPath(input, "progressPath")
  const evidenceRoot = optionalPath(input, "evidenceRoot")
  const person = input.person ?? null
  const goQuote = input.goQuote ?? null
  const goScope = input.goScope ?? null
  for (const [name, value] of [["goQuote", goQuote], ["goScope", goScope]]) {
    if (value !== null && (typeof value !== "string" || value.trim() === "" || value.length > 1000)) {
      throw Object.assign(new Error(`Superpowers context: Pass ${name} as a short non-empty string: ${name} must be a non-empty string of at most 1000 characters when supplied`), { code: "superpowers_context_pass_as_a_short_string" })
    }
  }
  if ((goQuote === null) !== (goScope === null)) {
    throw Object.assign(new Error("Superpowers context: Pass goQuote and goScope together: the operator's go is quoted with the scope it covers, or neither is given"), { code: "superpowers_context_pass_go_quote_and_scope_together" })
  }
  for (const name of ["step", "attempt"]) {
    if (!Number.isInteger(input[name]) || input[name] < 1) {
      throw Object.assign(new Error(`Superpowers context: Pass ${name} as a positive integer: ${name} must be a positive integer`), { code: "superpowers_context_superpowers_context_pass_as_a" })
    }
  }
  if (!isPathContained(personPrefix(deskRoot, person), taskPath)) {
    throw Object.assign(new Error("Superpowers context: Keep taskPath within the effective Desk scope: taskPath must be within the effective Desk scope"), { code: "superpowers_context_superpowers_context_keep_taskpath_within" })
  }
  if (!isPathContained(taskPath, iterationPath)) {
    throw Object.assign(new Error("Superpowers context: Keep iterationPath within taskPath: iterationPath must be within taskPath"), { code: "superpowers_context_superpowers_context_keep_iterationpath_within" })
  }
  if (planPath !== null && !isPathContained(deskRoot, planPath)) {
    throw Object.assign(new Error("Superpowers context: Keep planPath within Desk: planPath must be within Desk"), { code: "superpowers_context_superpowers_context_keep_planpath_within" })
  }
  // Progress and rulings are written, so they stay inside the effective person prefix even though a plan may be a shared read reference.
  if (requestedProgressPath !== null && !isPathContained(personPrefix(deskRoot, person), requestedProgressPath)) {
    throw Object.assign(new Error("Superpowers context: Keep progressPath within the effective Desk scope: progressPath must be within the effective Desk scope"), { code: "superpowers_context_superpowers_context_keep_progresspath_within_2" })
  }
  // Rulings follow the progress record, so another task's canonical state can never become this task's progress store.
  if (requestedProgressPath !== null && !isPathContained(taskPath, requestedProgressPath)) {
    throw Object.assign(new Error("Superpowers context: Keep progressPath within taskPath: progressPath must be within taskPath"), { code: "superpowers_context_superpowers_context_keep_progresspath_within" })
  }
  if (evidenceRoot !== null) {
    const resolvedRoot = await realpathOfExisting(evidenceRoot)
    // Briefs and reports may live in the desk. Only Desk's own private state folders are off limits.
    const factoryDir = factoryStateDir(process.env)
    for (const [name, folder] of [["factory", factoryDir], ["work-ledger", path.join(path.dirname(factoryDir), LEGACY_LEDGER_SEGMENTS.at(-1))]]) {
      if (isPathContained(folder, evidenceRoot) || isPathContained(await realpathOfExisting(folder), resolvedRoot)) {
        throw Object.assign(new Error(`Superpowers context: Leave evidenceRoot out to keep the files in the task's folder: evidenceRoot must not be inside Desk's private ${name} folder (${folder}); leave it out to keep the files in the task's folder`), { code: "superpowers_context_superpowers_context_leave_evidenceroot_out" })
      }
    }
  }
  const taskCardPath = await canonicalFile(deskRoot, person, path.join(taskPath, "task.md"), "task card")
  const progressPath = requestedProgressPath === null
    ? (await canonicalFile(deskRoot, person, path.join(iterationPath, "doing.md"), "progress", false)) ?? taskCardPath
    : await canonicalFile(deskRoot, person, requestedProgressPath, "progress")
  await assertTaskLocal(taskPath, progressPath, "progressPath")
  // A plan is a read reference and may live outside the person prefix, but must remain within this Desk root.
  const canonicalPlan = planPath === null ? null : await canonicalFile(deskRoot, null, planPath, "plan")
  const artifactBase = evidenceRoot === null ? iterationPath : path.join(evidenceRoot, path.relative(deskRoot, iterationPath))
  const artifactDirectory = path.join(artifactBase, "superpowers", `step-${input.step}`, `attempt-${input.attempt}`)
  // Scratchpads are shared across tasks in a session, so the name carries the task: its slug for reading, plus a hash of
  // its desk-relative path (which includes the person scope and track) so equal slugs under different tracks still differ.
  const taskId = path.relative(deskRoot, taskPath).split(path.sep).join("/")
  const taskSlug = path.basename(taskPath).replace(/[^A-Za-z0-9._-]+/gu, "-").slice(0, 40)
  const scratchName = `${taskSlug}-${createHash("sha256").update(taskId).digest("hex").slice(0, 8)}-step-${input.step}-attempt-${input.attempt}`
  return {
    taskCardPath,
    iterationPath,
    planPath: canonicalPlan,
    progressPath,
    rulingsPath: progressPath,
    artifactDirectory,
    briefPath: path.join(artifactDirectory, "brief.md"),
    implementationReportPath: path.join(artifactDirectory, "implementation-report.md"),
    reviewPackagePath: path.join(artifactDirectory, "review.patch"),
    reviewReportPath: path.join(artifactDirectory, "review-report.md"),
    reportWrittenBy: "coordinator",
    scratchFolderName: scratchName,
    prBodyFileName: `pr-body-${scratchName}.md`,
    briefRules: [
      ...deskTaskRules(deskRoot, person, taskPath),
      authorityRule(goQuote === null ? null : goQuote.trim(), goScope === null ? null : goScope.trim()),
      reportRule(path.join(artifactDirectory, "implementation-report.md"), path.join(artifactDirectory, "review-report.md")),
      scratchRule(scratchName),
      "verify or validate in your own worktree; never in a checkout your task does not own",
      // work-orchestration's scratch sentence, verbatim: a reviewer dispatched from a review skill never reads that skill.
      "Write down the exact path of everything you create when you create it. Delete only those paths, each by that exact path written out in full in the delete command, never through a shell variable or a command substitution; leave anything else in place and list it in your return.",
      "Respect cleanup restrictions even for throwaway files. If rm is forbidden or needs approval, leave the file in your scratch folder and report its path. Record each process you start and give it a deadline. Stop only your own process by exact PID after rechecking its identity. Never use pkill, killall or pattern kills. Verify exit or report cleanup_pending.",
      "on return list every created worktree and branch, its exact repository/path/ref, current state, owner and verified disposition in the mapped Resources record; close out only exact-owned safe resources through desk:git-hygiene",
      "when you change something people or agents use (a screen, an email, a command, an MCP tool, an error), follow desk:work-orchestration \"Every seat\" and return the evidence of walking it for real; unit tests alone are not a walk",
      sessionRule(process.env),
      VISUAL_PROOF_RULE,
    ],
    cleanupPaths: [],
  }
}

// Whether Node was asked to run this file. `import.meta.url` is the real path while `argv[1]` keeps the
// spelling the caller used, which can run through a symlink (the macOS `$TMPDIR`, a linked plugin cache).
// Comparing the two unresolved made the CLI exit 0 with no output, so both are compared as real paths
// (round 5: an agent lost the artifact map to that silence).
export function isEntrypoint(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

if (isEntrypoint()) {
  try {
    const names = {
      "--desk-root": "deskRoot",
      "--person": "person",
      "--task-path": "taskPath",
      "--iteration-path": "iterationPath",
      "--plan-path": "planPath",
      "--progress-path": "progressPath",
      "--evidence-root": "evidenceRoot",
      "--step": "step",
      "--attempt": "attempt",
      "--go-quote": "goQuote",
      "--go-scope": "goScope",
    }
    const input = {}
    for (let index = 2; index < process.argv.length; index += 2) {
      const flag = process.argv[index]
      if (!Object.hasOwn(names, flag)) throw Object.assign(new Error(`Superpowers context: Remove the unknown argument: unknown argument ${flag}`), { code: "superpowers_context_superpowers_context_remove_the_unknown" })
      const name = names[flag]
      const value = process.argv[index + 1]
      if (value === undefined || value.startsWith("--")) {
        throw Object.assign(new Error(`Superpowers context: Pass a value for the flag: value required for ${flag}`), { code: "superpowers_context_superpowers_context_pass_a_value" })
      }
      input[name] = name === "step" || name === "attempt" ? Number(value) : value
    }
    process.stdout.write(`${JSON.stringify(await resolveSuperpowersContext(input))}\n`)
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    // A stable code, when the error has one, follows on its own line in the kebab-case spelling its census card uses.
    if (typeof error.code === "string") process.stderr.write(["code:", error.code.replaceAll("_", "-")].join(" ") + "\n")
    process.exitCode = 1
  }
}
