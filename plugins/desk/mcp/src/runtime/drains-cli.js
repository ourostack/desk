// The `drains` command line: `poll`, `ack`, `status`, `why`, `schedule`, `stalled`, `relays`, `hooks`, `unworked` and `runtimes`, defined once with Ouro AX, which
// parses the arguments, writes the help and prints a usage error as one line on stderr with its fix (exit 2). Output is one JSON value
// on stdout; a failure is the Desk failure line its code built on stderr (exit 1).
import { spawnSync } from "node:child_process"
import * as os from "node:os"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { allStuckSaves, ownerWarningLines, stuckLine } from "./unmerged-saves.js"
import { pollRelays, readRelayConfig, readRelayStates, relayPaths, relayStatusLines, relaysOfPull, whyRelay } from "./relays.js"
import { findPluginlessRuntimes, listProcesses as psList, pluginlessRuntimeLines } from "./pluginless-runtimes.js"
import { ensureIdentity, loadIdentity } from "./keeper-identity.js"
import { readKeeperInputs } from "./keeper-inputs.js"
import { ackKeepers, keeperPaths, keepersCheck, pollKeepers, readKeeperConfig } from "./keepers.js"
import { endingsDir, progressOf, readEndings } from "./outcomes.js"
import { runLaunch } from "./launch.js"
import { launchUnworked, readUnworked, unworkedLines } from "./unworked.js"
import { ackStalled, pollStalled, stalledPaths, stalledStatus } from "./stalled.js"
import { ackHooks, createHook, deleteHook, ghToken, hookPaths, hookStatus, listHooks, pollHooks } from "./hooks.js"
import { ackSchedule, pollSchedules, readScheduleConfig, readScheduleStates, scheduleStatusLines, schedulePaths } from "./schedules.js"
import { signedInAccounts } from "../factory/flush.js"
import { ackWake, connectGithub, ghCliEnv, recoverDrainTarget, drainPaths, drainsHome, deskInUse, drainStatusLines, installLauncher, pollDrains, readDrainConfig, readDrainStates, whyOf } from "./drains.js"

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
const WAKE = { type: "string", required: true, description: "The id of the wake that was delivered, as poll printed it." }
const ERROR = { type: "string", description: "Why delivery failed; leave it out when the wake was delivered." }
const DESKS = { type: "string", repeat: true, placeholder: "<dir>", description: "A desk folder to read, repeated for several; defaults to the desks in keepers.json." }
const READ = { effect: "private", readOnly: true }
const ACK = (kind, flags) => ({ effect: "private", summary: `Record that a ${kind} wake was delivered (or failed, with --error).`, flags: { ...flags, wake: WAKE, error: ERROR, state: STATE } })
const identityDir = (home) => path.join(home, "keeper-identity")
const identityError = (error) => {
  /* istanbul ignore next -- defensive: the identity code throws only its own refusals, and a raw file error is passed on unchanged. */
  if (typeof error?.keeperIdentityInvalid !== "string") return error
  return new AxError({ code: "keepers-identity-invalid", exit: 1, thing: "keepers", problem: `${error.keeperIdentityInvalid}, so nothing was signed or checked`, fix: "Fix its permissions to 600 (folder 700) if only those are wrong; otherwise move the keeper-identity folder away, run drains keepers identity and pin the new public key on each peer." })
}
const text = (result) => JSON.stringify(result, null, 1)

const WHY_TARGET = /^([^#\s/]+\/[^#\s/]+)#(\d+)$/u
const WHY_NEEDS = "why needs an issue such as owner/name#123 or --relay <relay name>"
const usageError = (code, problem, fix) => new AxError({ code, exit: 2, thing: "why", problem, fix })
/** The paths for a command's files, with `--config` and `--state` taking the place of the defaults. */
const pathsOf = (defaults, flags) => ({
  ...defaults,
  ...(flags.config ? { config: path.resolve(flags.config) } : {}),
  ...(flags.state ? { state: path.resolve(flags.state) } : {}),
})

/** A poll or status result with the Desk it ran from, its status line first and the refreshed launcher. */
function withDesk(result, { script, env }) {
  const { line, ...desk } = deskInUse({ script, env })
  return { ...result, desk, status: [line, ...result.status], launcher: refreshLauncher(env) }
}

/** The github.com logins signed in to the GitHub CLI, active first; empty when it cannot be asked. */
function ghSignedIn(env) {
  const result = spawnSync("gh", ["auth", "status", "--hostname", "github.com"], { encoding: "utf8", timeout: 10_000, env: ghCliEnv(env), windowsHide: true })
  return signedInAccounts(`${result.stdout}\n${result.stderr}`)
}

const HOOK_PRESETS = ["standard", "svix", "resend", "clerk", "stripe", "github", "sentry", "linear", "none"]
const ACCOUNT = { type: "string", placeholder: "<login>", description: "The GitHub login whose token signs in; defaults to the one account hooks.json names, else the GitHub CLI's active account." }
const SERVER = { type: "string", placeholder: "<https origin>", description: "The hooks receiver, when hooks.json has no \"server\" yet." }

function drainsCli({ script, env, now, connect, listProcesses, signedIn, fetchHooks, hookToken, unworkedRun }) {
  const ackFlags = (flags, paths) => (flags.state ? ["--state", paths.state] : [])
  const ackCommand = [process.execPath, path.resolve(script)]
  const command = (name, def, run) => defineCommand({ name, output: "one JSON value", text, ...def, run })
  const runKeeper = async (input, run) => {
    const home = drainsHome({ env })
    const paths = pathsOf(keeperPaths({ env }), input)
    let config
    try { config = readKeeperConfig(paths.config) } catch (error) {
      throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "keepers", problem: `${paths.config} cannot be used (${error.keepersConfigInvalid}), so no peer was checked`, fix: "Repair keepers.json as { \"host\": \"<name>\", \"repo\": \"<clone path>\", \"peers\": [{ \"host\": \"<name>\", \"publicKey\": \"<its keepers identity>\" }] } with each host and key named once and run drains keepers check again." })
    }
    const t = now()
    let identity
    try { identity = loadIdentity(identityDir(home)) } catch (error) { throw identityError(error) }
    const args = { paths, config, heartbeatDir: path.join(endingsDir(env), "..", "heartbeats"), endings: readEndings(endingsDir(env)), inputs: readKeeperInputs({ desks: config.desks ?? [], now: t }), now: t, identity }
    try { return await run(args) } catch (error) {
      /* istanbul ignore next -- defensive: keepersCheck throws only its own ambiguity refusal, and anything else is passed on unchanged. */
      if (typeof error?.keepersConfigInvalid !== "string") throw error
      throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "keepers", problem: `${paths.config} is ambiguous (${error.keepersConfigInvalid}), so no peer was checked`, fix: "Give each peer its own host name and its own pinned publicKey, then run drains keepers check again." })
    }
  }
  const pass = (input, act) => {
    let desks = input.desk?.map((dir) => path.resolve(dir))
    try { desks ??= readKeeperConfig(keeperPaths({ env }).config).desks } catch (error) {
      throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "unworked", problem: `keepers.json cannot be used (${error.keepersConfigInvalid}), so no desk was read`, fix: "Pass --desk <desk folder>, or repair keepers.json." })
    }
    if (!desks?.length) throw new AxError({ code: "unworked-no-desk", exit: 2, thing: "unworked", problem: "no desk was named, so nothing was read", fix: 'Pass --desk <desk folder>, or list them once as "desks" in keepers.json.' })
    try {
      const { unworked, attended, resting, outside, problems, launched, failed } = act({ desks, only: input.only, agent: input.agent, now: now(), env, run: unworkedRun })
      const result = { unworked: unworked.map(({ work, status, repo, issues, resume }) => ({ work, status, repo, ...(issues ? { issues } : {}), ...(resume ? { resume: resume.path } : {}) })), attended, resting, outside, problems, ...(launched ? { launched, failed } : {}) }
      return { ...result, status: unworkedLines({ unworked, attended, resting, outside, problems, launched, failed }) }
    } catch (error) {
      throw new AxError({ code: "unworked-unread", exit: 1, thing: "unworked", problem: `${error.message}, so nobody can say what is unworked and no lane was started`, fix: "Fix that and run it again; running it twice is safe." })
    }
  }
  return defineCli({
    name: "drains",
    about: [
      "poll lists each configured repository's open issues, records what changed and prints the wakes to deliver.",
      "A runner delivers each wake's message to its session, then runs the wake's `done` command, adding --error <text> when delivery failed.",
    ],
    groups: {
      schedule: "The prompts due to a session (schedules.json), at most one per schedule however many intervals were missed; see docs/schedules.md.",
      stalled: "The nudges due to sessions that went idle with their focused task card unfinished and nothing running, once per idle stretch; see docs/stalled-nudges.md.",
      keepers: "The check that runs outside every agent session on two hosts that watch each other; see docs/keep-the-work-moving.md.",
      unworked: "Open cards and issues no lane, session or pull request is on; launch starts a lane on each. See docs/keep-the-work-moving.md, part 7.",
      relays: "The dispatch and merge-when-green relays in relays.json: poll acts on what it finds and prints no wakes; see docs/relays.md.",
      hooks: "Webhooks: events any service posts to the hooks receiver become wakes for the session hooks.json names; see docs/webhooks.md.",
      runtimes: "Copilot server runtimes started without Desk's plugin, whose sessions have no desk-* tools, and how to recover; see docs/schedules.md.",
    },
    commands: [
      command("poll", { effect: "private", summary: "List each configured repository's open issues, record what changed and print the wakes to deliver.", flags: { config: CONFIG, state: STATE }, examples: ["poll"] }, async (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        return withDesk(await pollDrains({ paths, connect, now: now(), ackCommand, ackFlags: ackFlags(input, paths), desk: deskLabel(deskInUse({ script, env })) }), { script, env })
      }),
      command("ack", ACK("repository", { repo: { type: "string", required: true, placeholder: "<owner/name>", description: "The repository the wake was for." } }), (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        const acked = ackWake({ paths, repo: input.repo, wake: input.wake, error: input.error, now: now() })
        return input.error ? { ...acked, recovery: recoverDrainTarget({ paths, repo: input.repo, now: now() }) } : acked
      }),
      command("status", { effect: "private", summary: "List each drain's state, the relays and any unmerged save; refresh the local launcher without updating drain state.", flags: { config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        const status = [...drainStatusLines(readDrainConfig(paths.config), readDrainStates(paths.state), now()), ...relayLines(env, now()), ...allStuckSaves({ env, now }).map((save) => `unmerged save: ${stuckLine(save)}`), ...ownerWarningLines({ env })]
        return withDesk({ status }, { script, env })
      }),
      command("why", { ...READ, summary: "Print the recorded reason for each wake made for one issue, newest first, and what a merge relay decided about it; with --relay, that relay's recent fires, merges and what it waits on instead.", args: [{ name: "target", description: "The issue, as owner/name#123.", unless: "relay", missing: "needs an issue such as owner/name#123 or --relay <relay name>" }], flags: { state: STATE, relay: { type: "string", placeholder: "<relay name>", description: "A relay's name, instead of an issue." } }, examples: ["why owner/name#123", "why --relay <relay name>"] }, (input) => {
        const files = relayPaths({ env })
        const relays = readRelayConfig(files.config)
        const relayStates = readRelayStates(files.state)
        if (input.relay) return whyRelay(relays, relayStates, input.relay)
        const target = WHY_TARGET.exec(input.target)
        if (!target) throw usageError("why-target", `${WHY_NEEDS}, not ${JSON.stringify(input.target)}`, "run drains why owner/name#123 or drains why --relay <relay name>")
        const paths = pathsOf(drainPaths({ env }), input)
        return { ...whyOf(readDrainStates(paths.state), target[1], Number(target[2])), relays: relaysOfPull(relays, relayStates, target[1], Number(target[2])) }
      }),
      command("schedule poll", { effect: "private", summary: "Record and print the prompts due to a session, at most one per schedule.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return withDesk(await pollSchedules({ paths, now: now(), ackCommand, ackFlags: ackFlags(input, paths) }), { script, env })
      }),
      command("schedule ack", ACK("schedule", { name: { type: "string", required: true, placeholder: "<schedule>", description: "The schedule the wake was for." } }), (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return ackSchedule({ paths, name: input.name, wake: input.wake, error: input.error, now: now() })
      }),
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
      command("keepers check", { effect: "private", summary: "Show this host's heartbeat and list what needs a job: expired or endlessly renewed waits, unverified endings, unfinished card work and a silent peer.", flags: { config: CONFIG } }, async (input) => {
        return withDesk(await runKeeper(input, (args) => keepersCheck(args)), { script, env })
      }),
      command("keepers poll", { effect: "private", summary: "Run the keeper check, publish this host's heartbeat and print at most one bounded wake for the owner session when actionable findings are unacknowledged.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        return withDesk(await runKeeper(input, (args) => pollKeepers({ ...args, ackCommand, ackFlags: ackFlags(input, args.paths) })), { script, env })
      }),
      command("keepers ack", ACK("keeper", {}), (input) => {
        const paths = pathsOf(keeperPaths({ env }), input)
        return ackKeepers({ paths, wake: input.wake, error: input.error, now: now() })
      }),
      command("keepers identity", { effect: "private", summary: "Create this host's keeper identity if it has none and print its public key and fingerprint for peers to pin; an existing identity is kept.", flags: {} }, async () => {
        const home = drainsHome({ env })
        let id
        try { id = ensureIdentity(identityDir(home)) } catch (error) { throw identityError(error) }
        return withDesk({ ...id, status: [id.created ? "created this host's keeper identity" : "this host's keeper identity already exists and was kept", `publicKey: ${id.publicKey}`, `fingerprint: ${id.fingerprint}`, 'Pin it on each peer as { "host": "<this host>", "publicKey": "<publicKey>" } in keepers.json over a channel you already trust; this prints no private key.'] }, { script, env })
      }),
      command("unworked status", { ...READ, summary: "List every open card and repository with open issues that nobody is on, who is on the rest, and what rests; start nothing.", flags: { desk: DESKS } }, (input) => pass(input, readUnworked)),
      command("unworked launch", {
        effect: "public",
        exit: (result) => (result.failed.length === 0 ? "ok" : "error"),
        summary: "Start a lane on every open card, and one drain lane per repository with open issues, that nobody is on; run it at every pass, as often as you like.",
        flags: { desk: DESKS, only: { type: "string", repeat: true, placeholder: "<track/slug|owner/repo>", description: "Start only this card's or repository's lane; repeat for several." }, agent: { type: "string", default: "claude", placeholder: "<id>", description: "The Orca agent to start." } },
        examples: ["unworked launch", "unworked launch --only desk-plugin/some-card"],
      }, (input) => pass(input, launchUnworked)),
      command("relays poll", { effect: "private", summary: "Poll the relays in relays.json, act on what is found and print no wakes.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(relayPaths({ env }), input)
        return withDesk(await pollRelays({ paths, drainFiles: drainPaths({ env }), connect, now: now(), signedIn }), { script, env })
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
    ],
  })
}

export async function runDrainsCli({ argv, script, env = process.env, io = process, now = Date.now, connect, listProcesses = psList, signedIn, fetchHooks = fetch, hookToken = ghToken, unworkedRun }) {
  const connectWithEnv = connect ?? ((account, options) => connectGithub(account, { env, ...options }))
  const signedInWithEnv = signedIn ?? (() => ghSignedIn(env))
  return runCli(drainsCli({ script, env, now, connect: connectWithEnv, listProcesses, signedIn: signedInWithEnv, fetchHooks, hookToken, unworkedRun }), argv, { stdout: io.stdout, stderr: io.stderr, stdin: io.stdin })
}
