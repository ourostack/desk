// The `drains` command line: `poll`, `ack`, `status`, `why`, `schedule`, `stalled`, `relays`, `hooks`, `runtimes` and `lanes`, defined once with Ouro AX, which
// parses the arguments, writes the help and prints a usage error as one line on stderr with its fix (exit 2). Output is one JSON value
// on stdout; a failure is the Desk failure line its code built on stderr (exit 1).
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { withCallbackReceipt } from "../../scripts/drains-launcher.mjs"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { allStuckSaves, ownerWarningLines, stuckLine } from "./unmerged-saves.js"
import { pollRelays, readRelayConfig, readRelayStates, relayPaths, relayStatusLines, relaysOfPull, whyRelay } from "./relays.js"
import { findPluginlessRuntimes, listProcesses as psList, pluginlessRuntimeLines } from "./pluginless-runtimes.js"
import { hostLanes, planLanes } from "./lanes.js"
import { ensureIdentity, loadIdentity } from "./keeper-identity.js"
import { readKeeperInputs } from "./keeper-inputs.js"
import { ackKeepers, keeperPaths, keepersCheck, pollKeepers, readKeeperConfig, readKeeperDefaults } from "./keepers.js"
import { endingsDir, progressOf, readEndings } from "./outcomes.js"
import { runLaunch } from "./launch.js"
import { ackStalled, pollStalled, stalledPaths, stalledStatus } from "./stalled.js"
import { ackHooks, createHook, deleteHook, ghToken, hookPaths, hookStatus, listHooks, pollHooks } from "./hooks.js"
import { ackSchedule, confirmSchedule, pollSchedules, readScheduleConfig, readScheduleStates, retireSchedule, scheduleStatusLines, schedulePaths } from "./schedules.js"
import { signedInAccounts } from "../factory/flush.js"
import { validHoldName, waitsForHold } from "./issue-waits.js"
import { validPickupOperation } from "./issue-pickup.js"
import { ackWake, connectGithub, ghCliEnv, recoverDrainTarget, drainPaths, drainsHome, deskInUse, drainReport, installLauncher, pollDrains, readDrainConfig, readDrainStates, shepherdCommand, whyOf } from "./drains.js"

/** The Desk a poll ran from, for the history: its version, and the release commit when the launcher's own copy ran. */
const deskLabel = ({ version, release }) => (release ? `${version} ${release.slice(0, 8)}` : version)

/** The relays' status lines; a relays.json that cannot be read is one line saying so, never a reason to hide the drains. */
function relayLines(env, at) {
  const files = relayPaths({ env })
  try {
    return relayStatusLines(readRelayConfig(files.config), readRelayStates(files.state), at)
  } catch (error) {
    return [`relays: ${error.message}`]
  }
}

// A launcher that cannot be refreshed (a read-only state folder) never stops a poll; the output says so.
function refreshLauncher(env) {
  try {
    const { path: installed, sha256 } = installLauncher({ env })
    return { path: installed, sha256 }
  } catch (error) {
    return { error: String(error.code) }
  }
}

const CONFIG = { type: "string", description: "The config file to read instead of the default." }
const STATE = { type: "string", description: "The state file to keep instead of the default." }
const CLAIMS = { type: "string", placeholder: "<folder>", description: "A folder that schedule runners on several hosts share, so only one of them offers each due run. Leave it out on a single host." }
const LANDING = {
  occurrence: { type: "string", required: true, description: "The full 16-character occurrence for this due slot." },
  offer: { type: "string", required: true, description: "The original landed offerId (full UUID), never a blocked copy or wake id." },
  config: CONFIG, state: STATE,
}
const KEEPER_STATE = { type: "string", description: "The state file for single-session wakes only. Shared delivery uses delivery.queue." }
const WAKE = { type: "string", required: true, description: "The id of the wake that was delivered, as poll printed it." }
const ERROR = { type: "string", description: "Why delivery failed; leave it out when the wake was delivered." }
const READ = { effect: "private", readOnly: true }
const ACK = (kind, flags, state = STATE) => ({
  effect: "private",
  summary: kind === "repository" ? "Report a wake delivery or a runner’s durable pickup save. Only marked issue comments confirm claims." : `Record that a ${kind} wake was delivered (or failed, with --error).`,
  flags: { ...flags, wake: WAKE, error: ERROR, state },
})
const identityDir = (home) => path.join(home, "keeper-identity")
const identityError = (error) => {
  /* istanbul ignore next -- defensive: the identity code throws only its own refusals, and a raw file error is passed on unchanged. */
  if (typeof error?.keeperIdentityInvalid !== "string") return error
  return new AxError({ code: "keepers-identity-invalid", exit: 1, thing: "keepers", problem: `${error.keeperIdentityInvalid}, so nothing was signed or checked`, fix: "Fix its permissions to 600 (folder 700) if only those are wrong; otherwise move the keeper-identity folder away, run drains keepers identity and pin the new public key on each peer." })
}
const text = (result) => JSON.stringify(result, null, 1)

const WHY_TARGET = /^([^#\s/]+\/[^#\s/]+)#(\d+)$/u
const WHY_NEEDS = "why needs one issue such as owner/name#123, --hold <name> or --relay <relay name>"
const usageError = (code, problem, fix) => new AxError({ code, exit: 2, thing: "why", problem, fix })
/** The paths for a command's files, with `--config` and `--state` taking the place of the defaults. */
const pathsOf = (defaults, flags) => ({
  ...defaults,
  ...(flags.config ? { config: path.resolve(flags.config) } : {}),
  ...(flags.state ? { state: path.resolve(flags.state) } : {}),
  ...(flags.claims ? { claims: path.resolve(flags.claims) } : {}),
})

// `shepherd install --cli` writes this script. Read where it leads; never run it.
const SHEPHERD_SHIM = /^#!\/bin\/sh\n# shepherd-cli-shim\nexec '(?:[^']|'\\'')*' '((?:[^']|'\\'')+)' "\$@"\n?$/u

/** The real `bin/shepherd.mjs` behind a file that is one, links to one or is the installed command; undefined for anything else. */
function shepherdBin(file) {
  const isBin = (target) => path.basename(target) === "shepherd.mjs" && path.basename(path.dirname(target)) === "bin"
  try {
    const target = realpathSync(file)
    if (isBin(target)) return target
    const { size } = statSync(target)
    const shim = size < 16_384 ? SHEPHERD_SHIM.exec(readFileSync(target, "utf8")) : null
    const bin = shim && realpathSync(shim[1].replaceAll("'\\''", "'"))
    return bin && isBin(bin) ? bin : undefined
  } catch {
    return undefined
  }
}

function findShepherd(env, homeDir) {
  const script = shepherdCommand({ env, homeDir }).at(-1)
  if (path.basename(script) !== script) return path.isAbsolute(script) ? shepherdBin(script) : undefined
  const folders = [...(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(path.isAbsolute), path.join(homeDir, ".local", "bin")]
  for (const folder of folders) {
    const bin = shepherdBin(path.join(folder, script))
    if (bin) return bin
  }
  return undefined
}

function shepherdVersion(bin) {
  try {
    const { version } = JSON.parse(readFileSync(path.resolve(path.dirname(bin), "../package.json"), "utf8"))
    return typeof version === "string" ? version : "(version unknown)"
  } catch {
    return "(version unknown)"
  }
}

// Use the installed Shepherd library in this process. Never load code from the offer or run its old callback.
async function localShepherd(env, action) {
  const retiring = action === "retire"
  const code = retiring ? "schedule-retire-unavailable" : "schedule-confirm-unavailable"
  const thing = `schedule ${action}`
  const hold = `Leave the ${retiring ? "run" : "finding"} held.`
  const homeDir = os.homedir()
  if (env.SHEPHERD_HOME && env.SHEPHERD_HOME !== homeDir) {
    throw new AxError({ code, exit: 1, thing, problem: `SHEPHERD_HOME is ${env.SHEPHERD_HOME}, so Shepherd's records there are not this home's`,
      fix: `${hold} Unset SHEPHERD_HOME, or sign in as the user whose home it is, then retry the same command.` })
  }
  const bin = findShepherd(env, homeDir)
  if (!bin && env.DESK_DRAINS_SHEPHERD) {
    throw new AxError({ code, exit: 1, thing, problem: `DESK_DRAINS_SHEPHERD is ${env.DESK_DRAINS_SHEPHERD}, which does not lead to a Shepherd`,
      fix: `${hold} Set it to the full path of Shepherd's bin/shepherd.mjs or of the command that shepherd install --cli made, or unset it, then retry the same command.` })
  }
  if (!bin) {
    throw new AxError({ code, exit: 1, thing, problem: "Desk found no Shepherd it recognizes on PATH or in ~/.local/bin",
      fix: `${hold} Install Shepherd's command on this home with shepherd install --cli, or set DESK_DRAINS_SHEPHERD to the full path of its bin/shepherd.mjs, then retry the same command.` })
  }
  const found = `Shepherd ${shepherdVersion(bin)} at ${bin}`
  const module = path.resolve(path.dirname(bin), "../src", retiring ? "schedule-retirement.mjs" : "index.mjs")
  let check
  if (existsSync(module)) {
    try {
      const partner = await import(pathToFileURL(module))
      check = retiring ? partner.retireLegacySchedule : partner.confirmScheduleReceipt
    } catch (error) {
      throw new AxError({ code, exit: 1, thing, problem: `Desk found ${found}, but its ${path.basename(module)} fails to load with ${error.code ?? error.name}`,
        fix: `${hold} Reinstall that Shepherd, or set DESK_DRAINS_SHEPHERD to one that works, then retry the same command.` })
    }
  }
  if (typeof check === "function") return check
  throw new AxError({ code, exit: 1, thing, problem: `Desk found ${found}, which is too old: it has no ${retiring ? "way to retire a legacy run" : "check-only schedule receipts"}`,
    fix: `${hold} Update that Shepherd, or set DESK_DRAINS_SHEPHERD to a newer one, then retry the same command.` })
}

/** A poll or status result with the Desk it ran from, its status line first and the refreshed launcher. */
function withDesk(result, { script, env, launcher = refreshLauncher(env) }) {
  const { line, ...desk } = deskInUse({ script, env })
  return { ...result, desk, status: [line, ...result.status], launcher }
}

/** Ends a pass that is still running when its lease ends: a newer pass may already own the state. */
/* istanbul ignore next -- it ends the process; tests pass their own */
function outlivedLease(thing) {
  const stop = { code: "relays_lease_outlived", message: `Wait for the next poll, which carries on from what each relay saved: this ${thing} outlived its lease, so it stopped` }
  // Written at once: an ordinary stderr write to a pipe can be lost when the process exits straight after.
  writeSync(2, `${stop.message} (${stop.code})\n`)
  process.exit(1)
}

/** The github.com logins signed in to the GitHub CLI, active first; empty when it cannot be asked. */
function ghSignedIn(env) {
  const result = spawnSync("gh", ["auth", "status", "--hostname", "github.com"], { encoding: "utf8", timeout: 10_000, env: ghCliEnv(env), windowsHide: true })
  return signedInAccounts(`${result.stdout}\n${result.stderr}`)
}

const HOOK_PRESETS = ["standard", "svix", "resend", "clerk", "stripe", "github", "sentry", "linear", "none"]
const ACCOUNT = { type: "string", placeholder: "<login>", description: "The GitHub login whose token signs in; defaults to the one account hooks.json names, else the GitHub CLI's active account." }
const SERVER = { type: "string", placeholder: "<https origin>", description: "The hooks receiver, when hooks.json has no \"server\" yet." }

function drainsCli({ argv, script, env, now, connect, listProcesses, signedIn, fetchHooks, hookToken, lanes, outlived }) {
  const ackFlags = (flags, paths) => (flags.state ? ["--state", paths.state] : [])
  const ackCommand = [process.execPath, path.resolve(script)]
  const scheduleArgs = input => {
    const paths = pathsOf(schedulePaths({ env }), input)
    const claims = paths.claims ? ["--claims", paths.claims] : []
    return { paths, ackCommand, passConfig: Boolean(input.config), ackFlags: [...ackFlags(input, paths), ...claims], dir: drainsHome({ env }) }
  }
  const command = (name, def, run) => defineCommand({ name, output: "one JSON value", text, ...def,
    run: (...args) => withCallbackReceipt([...ackCommand, ...argv], () => run(...args)) })
  const runKeeper = async (input, run) => {
    const home = drainsHome({ env })
    const paths = pathsOf(keeperPaths({ env }), input)
    let config
    try { config = readKeeperConfig(paths.config) } catch (error) {
      throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "keepers", problem: `${paths.config} cannot be used (${error.keepersConfigInvalid}), so no peer was checked`, fix: error.keepersConfigFix ?? "Repair keepers.json at the named setting, keep each host and key unique, then run drains keepers check again." })
    }
    const t = now()
    let identity
    try { identity = loadIdentity(identityDir(home)) } catch (error) { throw identityError(error) }
    const args = { paths, config, heartbeatDir: path.join(endingsDir(env), "..", "heartbeats"), endings: readEndings(endingsDir(env)), inputs: readKeeperInputs({ desks: config.desks ?? [], deskIds: config.delivery?.deskIds, now: t }), now: t, clock: now, identity }
    try { return await run(args) } catch (error) {
      /* istanbul ignore next -- defensive: keepersCheck throws only its own ambiguity refusal, and anything else is passed on unchanged. */
      if (typeof error?.keepersConfigInvalid !== "string") throw error
      throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "keepers", problem: `${paths.config} is ambiguous (${error.keepersConfigInvalid}), so no peer was checked`, fix: "Give each peer its own host name and its own pinned publicKey, then run drains keepers check again." })
    }
  }
  return defineCli({
    name: "drains",
    about: [
      "poll lists each configured repository's open issues, records what changed and prints the wakes to deliver. Take shared pickups directly and include the supplied marker in your claim or answer on the issue.",
      "A runner delivers each wake's message to its session, then runs the wake's `done` command, adding --error <text> when delivery failed.",
    ],
    groups: {
      schedule: "The prompts due from schedules.json and schedules.d/*.json, at most one per schedule however many intervals were missed; see docs/schedules.md.",
      stalled: "The nudges due to sessions that went idle with their focused task card unfinished and nothing running, once per idle stretch; see docs/stalled-nudges.md.",
      keepers: "The check that runs outside every agent session on two hosts that watch each other; see docs/keep-the-work-moving.md.",
      relays: "The dispatch and merge-when-green relays in relays.json: poll acts on what it finds and prints no wakes; see docs/relays.md.",
      hooks: "Webhooks: events any service posts to the hooks receiver become wakes for the session hooks.json names; see docs/webhooks.md.",
      lanes: "Lanes (an agent session in its own worktree) that are finished and may end, read from Git, GitHub and the cards their desk pushed; see docs/lanes.md.",
      runtimes: "Copilot server runtimes started without Desk's plugin, whose sessions have no desk-* tools, and how to recover; see docs/schedules.md.",
    },
    commands: [
      command("poll", { effect: "private", summary: "List each configured repository's open issues, record changes and print wakes and shared pickups.", flags: {
        config: CONFIG, state: STATE,
        "pickup-receipts": { type: "boolean", description: "Repeat unsaved pickups. Save each pickup and its operation before running its ack. With --resume, check only that pickup before dispatch." },
        resume: { type: "string", placeholder: "<owner/name#123>", description: "Recover this observer’s previous pickup in resumed. Check for an existing worker first. Without --pickup-receipts this also runs the ordinary poll." },
        "pickup-operation": { type: "string", placeholder: "<json>", description: "With --pickup-receipts --resume, bind an exact worker, report a refused post, or request a successor for a definitively ended worker. A saved successor rechecks in pickupDispatch, not resumed. See Shared pickup in the issue drains guide." },
      }, examples: ["poll"] }, async (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        const resume = input.resume?.toLowerCase()
        if (resume !== undefined && !WHY_TARGET.test(resume)) throw new AxError({ code: "poll-resume", exit: 2, thing: "poll", problem: "--resume needs one issue", fix: "Run drains poll --resume owner/name#123 on the original observer." })
        const pickupReceipts = input["pickup-receipts"]
        let pickupOperation
        if (input["pickup-operation"] !== undefined) {
          try { pickupOperation = JSON.parse(input["pickup-operation"]) } catch { pickupOperation = null }
          if (!resume || !pickupReceipts || !input.config || !input.state || !validPickupOperation(pickupOperation)) {
            throw new AxError({ code: "poll-pickup-operation", exit: 2, thing: "poll", problem: "No pickup operation was run", fix: "Use --pickup-receipts --resume owner/name#123 with the runner's --config and --state and JSON for bind, posting-refused, or successor as described in the issue drains guide." })
          }
        }
        const launcher = pickupReceipts ? installLauncher({ env }) : undefined
        return withDesk(await pollDrains({ paths, connect, now: now(), ackCommand, env, resume, pickupReceipts, pickupOperation, desk: deskLabel(deskInUse({ script, env })) }), { script, env, launcher })
      }),
      command("ack", ACK("repository", {
        repo: { type: "string", required: true, placeholder: "<owner/name>", description: "The repository the wake was for." },
        session: { type: "string", placeholder: "<id>", description: "The session named in the wake. If it changed, the events stay pending." },
        config: CONFIG,
      }), async (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        // An older poll's explicit --state can match this home's default even when the poll used another config.
        if (input.state !== undefined && !input.config && !input.session) paths.config = null
        const pickup = input.wake.startsWith("pickup-")
        if (pickup && (!input.config || !input.state)) paths.config = null
        const acked = await ackWake({ paths, repo: input.repo, session: input.session, wake: input.wake, error: input.error, now: now(), env })
        return input.error && !pickup && !input.wake.startsWith("alert-") ? { ...acked, recovery: recoverDrainTarget({ paths, repo: input.repo, now: now(), env }) } : acked
      }),
      command("status", { effect: "private", summary: "List each drain's state, the relays and any unmerged save; refresh the local launcher without updating drain state.", flags: { config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        const report = drainReport(paths, readDrainConfig(paths.config), readDrainStates(paths.state), now(), undefined, env)
        report.status.push(...relayLines(env, now()), ...allStuckSaves({ env, now }).map((save) => `unmerged save: ${stuckLine(save)}`), ...ownerWarningLines({ env }))
        return withDesk(report, { script, env })
      }),
      command("why", { ...READ, summary: "Show an issue's wakes and merge decisions, every open issue waiting on a hold, or a relay's latest actions and waits.",
        args: [{ name: "target", description: "The issue, as owner/name#123.", unless: ["relay", "hold"], missing: WHY_NEEDS }],
        flags: { state: STATE, config: { ...CONFIG, description: "With --hold, use the same repository list as the poll." },
          relay: { type: "string", placeholder: "<relay name>", description: "A relay's name, instead of an issue." },
          hold: { type: "string", placeholder: "<name>", description: "List all parts of this hold across the last issue inventory. Use the public alias alone, e.g. h7." } },
        examples: ["why owner/name#123", "why --hold h7", "why --relay <relay name>"] }, (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        if (input.hold !== undefined) {
          if (input.target || input.relay || !validHoldName(input.hold)) throw usageError("why-target", WHY_NEEDS, "run drains why --hold h7 with just the public alias")
          const states = readDrainStates(paths.state, null)
          if (!states || Object.values(states).some(state => !state?.seen || typeof state.seen !== "object" || Array.isArray(state.seen))) throw new AxError({ code: "desk-drains-state-invalid", exit: 1, thing: "why", problem: "The wait inventory is unreadable", fix: "Restore the original --state file and retry drains why --hold h7." })
          const result = waitsForHold(states, input.hold, readDrainConfig(paths.config))
          if (!result) throw new AxError({ code: "desk-drains-state-invalid", exit: 1, thing: "why", problem: "The wait inventory is missing or incomplete", fix: "Use the same --config and --state as drains poll and let it finish reading every repository before retrying." })
          return result
        }
        if (input.config) throw usageError("why-target", "--config selects repositories only for a hold lookup", "run drains why --hold h7 --config <file>")
        const files = relayPaths({ env })
        const relays = readRelayConfig(files.config)
        const relayStates = readRelayStates(files.state)
        if (input.relay) return whyRelay(relays, relayStates, input.relay)
        const target = WHY_TARGET.exec(input.target)
        if (!target) throw usageError("why-target", `${WHY_NEEDS}, not ${JSON.stringify(input.target)}`, "run drains why owner/name#123 or drains why --relay <relay name>")
        return { ...whyOf(readDrainStates(paths.state), target[1], Number(target[2])), relays: relaysOfPull(relays, relayStates, target[1], Number(target[2])) }
      }),
      command("schedule poll", { effect: "private", summary: "Check all schedule files and print at most one due prompt per schedule. Selecting a schedules.d file runs only that owner.", flags: { config: CONFIG, state: STATE, claims: CLAIMS } }, async (input) => {
        return withDesk(await pollSchedules({ ...scheduleArgs(input), now: now() }), { script, env })
      }),
      command("schedule ack", ACK("schedule", { name: { type: "string", required: true, placeholder: "<schedule>", description: "The schedule the wake was for." }, config: CONFIG, claims: CLAIMS }), (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return ackSchedule({ paths, name: input.name, wake: input.wake, error: input.error, now: now() })
      }),
      command("schedule confirm", {
        effect: "private", summary: "Ask Shepherd to check one landed follow-up and confirm its receipt without resending. Use the original IDs from shepherd wakes status --json.",
        flags: LANDING,
      }, async (input) => confirmSchedule({
        ...scheduleArgs(input), occurrence: input.occurrence, offer: input.offer, confirm: await localShepherd(env, "confirm"),
      })),
      command("schedule retire", {
        effect: "private", summary: "Give up one landed legacy run without a receipt or delivery credit. Use the original IDs from shepherd wakes status --json.",
        flags: { ...LANDING, "omitted-receipt": { type: "boolean", description: "Retire only a legacy record that omits the receipt field, not one marked missing." } },
      }, async (input) => retireSchedule({
        occurrence: input.occurrence, offer: input.offer, paths: pathsOf(schedulePaths({ env }), input),
        omittedReceipt: input["omitted-receipt"], dir: drainsHome({ env }), now, retire: await localShepherd(env, "retire"),
      })),
      command("schedule status", { effect: "private", summary: "List the schedules and refresh the local launcher without updating schedule state.", flags: { config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return withDesk({ status: scheduleStatusLines(readScheduleConfig(paths.config), readScheduleStates(paths.state), now()) }, { script, env })
      }),
      command("stalled poll", { effect: "private", summary: "Record and print the nudges due, once per idle stretch.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(stalledPaths({ env }), input)
        return withDesk(await pollStalled({ paths, now: now(), ackCommand, ackFlags: ackFlags(input, paths), env, homeDir: os.homedir() }), { script, env })
      }),
      command("stalled ack", ACK("stalled-session", { session: { type: "string", required: true, placeholder: "<id>", description: "The session the nudge was for." } }), (input) => {
        const paths = pathsOf(stalledPaths({ env }), input)
        return ackStalled({ paths, session: input.session, wake: input.wake, error: input.error, now: now() })
      }),
      command("stalled status", { effect: "private", summary: "List the nudges due and refresh the local launcher without updating nudge state.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(stalledPaths({ env }), input)
        return withDesk(await stalledStatus({ paths, now: now(), env, homeDir: os.homedir() }), { script, env })
      }),
      command("progress", { ...READ, summary: "Count what shipped for a card: merged pull requests GitHub confirms, never messages, commits or busy.", flags: { card: { type: "string", required: true, placeholder: "<card>", description: "The card as the turn-end ledger names it." } } }, (input) => {
        if (!String(input.card).trim()) throw usageError("progress-card-missing", "no card was given, so nothing was counted", "run drains progress --card <card> with a card id from the turn-end ledger")
        const result = progressOf({ card: input.card, endings: readEndings(endingsDir(env)) })
        return withDesk({ ...result, status: [`${input.card}: ${result.count} shipped, ${result.unverified.length} claimed but not confirmed`] }, { script, env })
      }),
      command("launch", {
        effect: "private",
        exit: (result) => (result.ok || ["left_to_owner", "stood_down"].includes(result.action) ? "ok" : "error"),
        summary: "Reconcile a mission: resume what is verified, leave each seat its GitHub owner has or a live session is working on, and start what is missing with a disposable desk:worker and a blind desk:observer. Any host can run it at any time, on a single job or a multi-role organization.",
        flags: {
          mission: { type: "string", placeholder: "<file>", description: "Path to a single-job mission JSON ({ card, title, brief, verify, work? }) or multi-role organization mission JSON ({ mission, resources, judgment, roles }); work is the GitHub issue or pull request URL whose assignee or author owns it; leave out to run the built-in synthetic coding job." },
          workspace: { type: "string", placeholder: "<dir>", description: "Isolated empty directory (or existing launch workspace containing desk.git and repo.git); leave out to clean up a temporary folder." },
          desk: { type: "string", placeholder: "<dir|url>", description: "The shared Desk Git repository every host launches from: a URL, a bare repository or a clean clone of one; pair with --repo." },
          repo: { type: "string", placeholder: "<dir|url>", description: "The shared target Git repository, given the same way; verified work is pushed to the mission branch there. Pair with --desk." },
          host: { type: "enum", values: ["auto", "copilot", "claude"], default: "auto", description: "Supported host CLI for the disposable desk:worker and desk:observer processes." },
          "timeout-ms": { type: "number", min: 1000, max: 1800000, default: 180000, placeholder: "<ms>", description: "Per-agent process timeout in milliseconds." },
        },
        examples: ["launch", "launch --workspace ./trial", "launch --desk ./trial/desk.git --repo ./trial/repo.git --mission mission.json"],
      }, async (input) => {
        return runLaunch({ missionPath: input.mission, workspace: input.workspace, desk: input.desk, repo: input.repo, host: input.host, timeoutMs: input["timeout-ms"], now: now(), env })
      }),
      command("keepers check", { effect: "private", summary: "Show the heartbeat, unfinished work and peer findings.", flags: { config: CONFIG } }, async (input) => {
        return withDesk(await runKeeper(input, (args) => keepersCheck(args)), { script, env })
      }),
      command("keepers poll", { effect: "private", summary: "Publish the heartbeat and report findings. With delivery configured, retry queued findings until receivers confirm handling them. With session, print one wake for the runner.", flags: { config: CONFIG, state: KEEPER_STATE } }, async (input) => {
        return withDesk(await runKeeper(input, (args) => pollKeepers({ ...args, ackCommand, ackFlags: ackFlags(input, args.paths) })), { script, env })
      }),
      command("keepers ack", ACK("keeper", {}, KEEPER_STATE), (input) => {
        const paths = pathsOf(keeperPaths({ env }), input)
        return ackKeepers({ paths, wake: input.wake, error: input.error, now: now() })
      }),
      command("keepers identity", { effect: "private", summary: "Create this host's keeper identity if it has none and print its public key and fingerprint for peers to pin; an existing identity is kept.", flags: {} }, async () => {
        const home = drainsHome({ env })
        let id
        try { id = ensureIdentity(identityDir(home)) } catch (error) { throw identityError(error) }
        return withDesk({ ...id, status: [id.created ? "created this host's keeper identity" : "this host's keeper identity already exists and was kept", `publicKey: ${id.publicKey}`, `fingerprint: ${id.fingerprint}`, 'Pin it on each peer as { "host": "<this host>", "publicKey": "<publicKey>" } in keepers.json over a channel you already trust; this prints no private key.'] }, { script, env })
      }),
      command("relays poll", { effect: "private", summary: "Poll the relays in relays.json, act on what is found and print no wakes.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(relayPaths({ env }), input)
        // A pass whose runner was restarted keeps running under launchd; it stops when its lease ends, so it never runs beside the next one.
        let stop
        try {
          return withDesk(await pollRelays({ paths, drainFiles: drainPaths({ env }), connect, now: now(), signedIn, env, startedAt: Number(env.DESK_DRAINS_POLL_STARTED_AT) || undefined,
            onLease: (until) => {
              stop = setTimeout(() => outlived("relays poll"), Math.max(0, until - Date.now()))
              stop.unref()
            } }), { script, env })
        } finally {
          clearTimeout(stop)
        }
      }),
      command("relays status", { effect: "private", summary: "List the relays and refresh the local launcher without acting on relays.", flags: { config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(relayPaths({ env }), input)
        return withDesk({ status: relayStatusLines(readRelayConfig(paths.config), readRelayStates(paths.state), now()) }, { script, env })
      }),
      command("hooks poll", { effect: "private", summary: "Save each configured hook's pending events and print one wake per hook that has any.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return withDesk(await pollHooks({ paths, now: now(), ackCommand, ackFlags: [...(input.config ? ["--config", paths.config] : []), ...ackFlags(input, paths)], fetchImpl: fetchHooks, token: hookToken, env }), { script, env })
      }),
      command("hooks ack", { effect: "private", summary: "Acknowledge the events a delivered wake listed (or keep them all, with --error).", flags: { name: { type: "string", required: true, placeholder: "<hook>", description: "The hook the wake was for." }, events: { type: "string", required: true, placeholder: "<id,id>", description: "The event ids the wake listed, comma-separated." }, error: ERROR, config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return ackHooks({ paths, name: input.name, events: input.events, error: input.error, now: now(), fetchImpl: fetchHooks, token: hookToken, env })
      }),
      command("hooks create", { effect: "private", summary: "Make a hook and print its address and, when the receiver makes it, its signing secret, once.", args: [{ name: "name", required: true, description: "The hook's name: lower-case letters, digits and hyphens." }], flags: { verify: { type: "enum", values: HOOK_PRESETS, default: "standard", description: "How the sender signs its events." }, "secret-stdin": { type: "boolean", description: "Read the sender's signing secret from stdin (stripe, sentry, linear, svix, resend, clerk)." }, account: ACCOUNT, server: SERVER, config: CONFIG }, examples: ["hooks create spoonjoy-sentry --verify sentry --secret-stdin"] }, async (input, ctx) => {
        const paths = pathsOf(hookPaths({ env }), input)
        const secret = input["secret-stdin"] ? await ctx.stdin() : undefined
        return createHook({ name: input.name, verify: input.verify, secret, paths, account: input.account, server: input.server, env, fetchImpl: fetchHooks, token: hookToken })
      }),
      command("hooks list", { ...READ, summary: "List your hooks on the receiver: scheme, last event, pending count and last refusal.", flags: { account: ACCOUNT, server: SERVER, config: CONFIG } }, (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return listHooks({ paths, account: input.account, server: input.server, env, fetchImpl: fetchHooks, token: hookToken })
      }),
      command("hooks delete", { effect: "private", summary: "Delete a hook and its pending events from the receiver.", args: [{ name: "name", required: true, description: "The hook to delete." }], flags: { account: ACCOUNT, server: SERVER, config: CONFIG } }, (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return deleteHook({ name: input.name, paths, account: input.account, server: input.server, env, fetchImpl: fetchHooks, token: hookToken })
      }),
      command("hooks status", { effect: "private", summary: "List each hook's route, pending count and last error, and any hook nobody routes; refresh the local launcher without saving or acknowledging events.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return withDesk({ status: await hookStatus({ paths, now: now(), fetchImpl: fetchHooks, token: hookToken, env }) }, { script, env })
      }),
      command("runtimes status", { ...READ, summary: "Name the Copilot server runtimes started without Desk's plugin, and how to recover." }, () => {
        let processes
        try {
          processes = listProcesses()
        } catch (error) {
          throw new AxError({ code: "process-list-failed", exit: 1, thing: "runtimes status", problem: `ps could not list this host's processes, probably because ps is missing or blocked here (${error.message})`, fix: "Run ps -axo pid=,command= yourself to see why it fails, then run runtimes status again." })
        }
        return { status: pluginlessRuntimeLines(findPluginlessRuntimes(processes)) }
      }),
      command("lanes plan", { ...READ, summary: "List each lane on this host that would end because a pushed done card says its work is finished and nothing in it is unsaved, and each held lane with why and what to do; it only fetches, and ends or removes nothing.", flags: { desk: { type: "string", repeat: true, placeholder: "<desk path>", description: "A desk whose cards may prove a lane done; defaults to the desks keepers.json names." } }, examples: ["lanes plan", "lanes plan --desk ~/desk"] }, async (input) => {
        let desks = input.desk
        // An unreadable keepers.json leaves only pull requests as proof, which the status line below says.
        if (!desks) try { desks = readKeeperDefaults(keeperPaths({ env }).config).desks ?? [] } catch { desks = [] }
        const found = await lanes.listProcesses()
        const { cards, problems } = await lanes.readCards(desks)
        const plan = await planLanes({ ...found, git: lanes.git, gh: lanes.gh, cards, cardProblems: problems, readText: lanes.readText })
        const brief = (lane) => ({ worktree: lane.worktree, agent: lane.agents[0] ?? null, rssMb: Math.round(lane.rssKb / 1024), why: lane.why, ...(lane.fix ? { fix: lane.fix } : {}) })
        return withDesk({ status: [...plan.status, ...(desks.length ? [] : ["cards: no desk given here or in keepers.json, so only pull requests can prove a lane delivered; pass --desk <desk path> to let done cards count."])], end: plan.end.map(brief), hold: plan.hold.map(brief) }, { script, env })
      }),
    ],
  })
}

export async function runDrainsCli({ argv, script, env = process.env, io = process, now = Date.now, connect, listProcesses = psList, signedIn, fetchHooks = fetch, hookToken = ghToken, lanes = hostLanes({ ...ghCliEnv(env), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" }), outlived = outlivedLease }) {
  const connectWithEnv = connect ?? ((account, options) => connectGithub(account, { env, ...options }))
  const signedInWithEnv = signedIn ?? (() => ghSignedIn(env))
  return runCli(drainsCli({ argv, script, env, now, connect: connectWithEnv, listProcesses, signedIn: signedInWithEnv, fetchHooks, hookToken, lanes, outlived }), argv, { stdout: io.stdout, stderr: io.stderr, stdin: io.stdin })
}
