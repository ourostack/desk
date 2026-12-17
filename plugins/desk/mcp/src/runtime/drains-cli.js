// The `drains` command line: `poll`, `ack`, `status`, `why`, `schedule`, `stalled`, `relays`, `hooks` and `runtimes`, defined once with Ouro AX, which
// parses the arguments, writes the help and prints a usage error as one line on stderr with its fix (exit 2). Output is one JSON value
// on stdout; a failure is the Desk failure line its code built on stderr (exit 1).
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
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
import { initFencedDestination, publishFencedEffect, readDestinationEffects } from "./fenced-destination.js"
import { acceptTransfer, claimCard, initiateTransfer, leasePaths, leaseStatus, recoverAbruptLoss } from "./leases.js"
import { endingsDir, progressOf, readEndings } from "./outcomes.js"
import { runLaunch } from "./launch.js"
import { runRehearsal } from "./rehearse.js"
import { ackStalled, pollStalled, stalledPaths, stalledStatus } from "./stalled.js"
import { ackHooks, createHook, deleteHook, ghToken, hookPaths, hookStatus, listHooks, pollHooks } from "./hooks.js"
import { ackSchedule, pollSchedules, readScheduleConfig, readScheduleStates, scheduleStatusLines, schedulePaths } from "./schedules.js"
import { signedInAccounts } from "../factory/flush.js"
import { ackWake, connectGithub, ghCliEnv, recoverDrainTarget, drainPaths, drainsHome, deskInUse, drainStatusLines, installLauncher, pollDrains, readDrainConfig, readDrainStates, whyOf, withDrainLock } from "./drains.js"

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
function readEffectsFile(filePath) {
  if (filePath === undefined) return undefined
  const trimmed = String(filePath).trim()
  if (!trimmed) throw { leasesEffectsInvalid: "--effects path must not be empty" }
  let raw
  try {
    raw = readFileSync(path.resolve(trimmed), "utf8")
  } catch (error) {
    throw { leasesEffectsInvalid: `${trimmed} cannot be read (${error.code})` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw { leasesEffectsInvalid: `${trimmed} is not valid JSON (${error.message})` }
  }
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.effects)) return parsed.effects
  throw { leasesEffectsInvalid: `${trimmed} must contain a JSON array of effect readback objects (or a drains leases readback JSON object with an "effects" array)` }
}

function resolveCliHost(explicitHost, configPath) {
  if (typeof explicitHost === "string" && explicitHost.trim() !== "") return explicitHost.trim()
  const cfg = readKeeperConfig(configPath)
  if (typeof cfg.host === "string" && cfg.host.trim() !== "") return cfg.host.trim()
  return os.hostname()
}

/** Runs a lease operation; corrupt files, broken configs and unreachable shared authorities stop the call instead of falling back to "no claims". */
async function leaseFile(run) {
  try { return await run() } catch (error) {
    if (error?.leasesFileInvalid) throw new AxError({ code: "leases-file-invalid", exit: 1, thing: "leases", problem: `claims.json cannot be read (${error.leasesFileInvalid}), so no claim is judged`, fix: "Repair or remove claims.json in the drains folder, then run the leases command again." })
    if (error?.keepersConfigInvalid) throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "leases", problem: `keepers.json cannot be used (${error.keepersConfigInvalid}), so no lease authority was read`, fix: "Repair keepers.json in the drains folder, then run the leases command again." })
    if (error?.leasesAuthorityRequired) throw new AxError({ code: "leases-authority-required", exit: 1, thing: "leases", problem: `${error.leasesAuthorityRequired}, so no host-local claim was written`, fix: "Set \"repo\" in keepers.json to a clone of a shared Git repository reachable by every participating host, then run the leases command again." })
    if (error?.leasesAuthorityUnavailable) throw new AxError({ code: "leases-authority-unavailable", exit: 1, thing: "leases", problem: `the lease authority is unreachable or rejected the update: ${error.leasesAuthorityUnavailable}, so ownership was not established`, fix: "Check the \"repo\" clone and its origin remote in keepers.json (or claims.lock in the drains folder), then run the leases command again." })
    if (error?.leasesAuthorityInvalid) throw new AxError({ code: "leases-authority-invalid", exit: 1, thing: "leases", problem: `the shared lease authority holds unreadable claim data (${error.leasesAuthorityInvalid}), so no claim is judged`, fix: "Inspect refs/leases/* on the shared Git remote, repair or remove the corrupt ref, then run the leases command again." })
    if (error?.leasesEffectsInvalid) throw new AxError({ code: "leases-effects-invalid", exit: 1, thing: "leases", problem: `effect readback data is invalid (${error.leasesEffectsInvalid}), so the transfer was not changed`, fix: "Pass --effects <file> pointing to a readable JSON array or drains leases readback output, then rerun the leases command." })
    if (error?.leasesTransferInputInvalid) throw new AxError({ code: "leases-transfer-input-invalid", exit: 2, thing: "leases", problem: `${error.leasesTransferInputInvalid}, so nothing was changed`, fix: "Pass valid non-empty --card, --owner, and --token values (and valid scope or release options when opening or updating a handoff), then rerun the leases command." })
    if (error?.leasesRecoveryInputInvalid) throw new AxError({ code: "leases-recovery-input-invalid", exit: 2, thing: "leases", problem: `${error.leasesRecoveryInputInvalid}, so nothing was changed`, fix: "Pass non-empty --card, --owner, --receipt, and --public-key values with either --destination plus --op or --effects, then rerun drains leases recover." })
    if (error?.leasesDestinationInvalid) throw new AxError({ code: "leases-destination-invalid", exit: 2, thing: "leases", problem: `${error.leasesDestinationInvalid}, so nothing was changed`, fix: "Pass valid --destination, --card, and local bare Git --authority (plus --clone, --owner, --token, --op, and --ref for publish or readback), then rerun the leases command." })
    if (error?.leasesDestinationUnavailable) throw new AxError({ code: "leases-destination-unavailable", exit: 1, thing: "leases", problem: `the fenced Git destination is unreachable or rejected the Git operation: ${error.leasesDestinationUnavailable}, so the destination was not updated`, fix: "Check that git is installed and the destination and lease authority paths are writable local bare Git repositories, then rerun the leases command." })
    throw error
  }
}

/** The paths for a command's files, with `--config` and `--state` taking the place of the defaults. */
const pathsOf = (defaults, flags) => ({
  ...defaults,
  ...(flags.config ? { config: path.resolve(flags.config) } : {}),
  ...(flags.state ? { state: path.resolve(flags.state), lock: `${path.resolve(flags.state)}.lock` } : {}),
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

function drainsCli({ script, env, now, connect, listProcesses, signedIn, fetchHooks, hookToken }) {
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
    const { leases } = await leaseFile(() => leaseStatus({ paths: leasePaths({ env, config: paths.config }), now: t, env }))
    const args = { paths, config, heartbeatDir: path.join(endingsDir(env), "..", "heartbeats"), endings: readEndings(endingsDir(env)), leases, inputs: readKeeperInputs({ desks: config.desks ?? [], now: t }), now: t, identity }
    try { return await run(args) } catch (error) {
      /* istanbul ignore next -- defensive: keepersCheck throws only its own ambiguity refusal, and anything else is passed on unchanged. */
      if (typeof error?.keepersConfigInvalid !== "string") throw error
      throw new AxError({ code: "keepers-config-invalid", exit: 1, thing: "keepers", problem: `${paths.config} is ambiguous (${error.keepersConfigInvalid}), so no peer was checked`, fix: "Give each peer its own host name and its own pinned publicKey, then run drains keepers check again." })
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
      leases: "Card claims that lapse after two hours with nothing pushed, scoped durable planned handoffs (`handoff` / `accept`), verifiable abrupt-loss recovery (`recover`), and opt-in disposable fenced Git destinations (`fence` / `publish` / `readback`); see docs/keep-the-work-moving.md.",
      relays: "The dispatch and merge-when-green relays in relays.json: poll acts on what it finds and prints no wakes; see docs/relays.md.",
      hooks: "Webhooks: events any service posts to the hooks receiver become wakes for the session hooks.json names; see docs/webhooks.md.",
      runtimes: "Copilot server runtimes started without Desk's plugin, whose sessions have no desk-* tools, and how to recover; see docs/schedules.md.",
    },
    commands: [
      command("poll", { effect: "private", summary: "List each configured repository's open issues, record what changed and print the wakes to deliver.", flags: { config: CONFIG, state: STATE }, examples: ["poll"] }, async (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        return withDesk(await withDrainLock(paths.lock, () => pollDrains({ paths, connect, now: now(), ackCommand, ackFlags: ackFlags(input, paths), desk: deskLabel(deskInUse({ script, env })) })), { script, env })
      }),
      command("ack", ACK("repository", { repo: { type: "string", required: true, placeholder: "<owner/name>", description: "The repository the wake was for." } }), (input) => {
        const paths = pathsOf(drainPaths({ env }), input)
        return withDrainLock(paths.lock, () => {
          const acked = ackWake({ paths, repo: input.repo, wake: input.wake, error: input.error, now: now() })
          return input.error ? { ...acked, recovery: recoverDrainTarget({ paths, repo: input.repo, now: now() }) } : acked
        })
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
      command("schedule poll", { effect: "private", summary: "Record and print the prompts due to a session, at most one per schedule, emitting verified lease-backed cutovers and holding fail-closed when a bound lease cannot be verified.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return withDesk(await withDrainLock(paths.lock, async () => pollSchedules({ paths, now: now(), ackCommand, ackFlags: ackFlags(input, paths), env })), { script, env })
      }),
      command("schedule ack", ACK("schedule", { name: { type: "string", required: true, placeholder: "<schedule>", description: "The schedule the wake was for." } }), (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return withDrainLock(paths.lock, async () => ackSchedule({ paths, name: input.name, wake: input.wake, error: input.error, now: now() }))
      }),
      command("schedule status", { effect: "private", summary: "List the schedules and refresh the local launcher without updating schedule state.", flags: { config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(schedulePaths({ env }), input)
        return withDesk({ status: scheduleStatusLines(readScheduleConfig(paths.config), readScheduleStates(paths.state), now()) }, { script, env })
      }),
      command("stalled poll", { effect: "private", summary: "Record and print the nudges due, once per idle stretch.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(stalledPaths({ env }), input)
        return withDesk(await withDrainLock(paths.lock, () => pollStalled({ paths, now: now(), ackCommand, ackFlags: ackFlags(input, paths), env, homeDir: os.homedir() })), { script, env })
      }),
      command("stalled ack", ACK("stalled-session", { session: { type: "string", required: true, placeholder: "<id>", description: "The session the nudge was for." } }), (input) => {
        const paths = pathsOf(stalledPaths({ env }), input)
        return withDrainLock(paths.lock, async () => ackStalled({ paths, session: input.session, wake: input.wake, error: input.error, now: now() }))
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
      command("leases status", { ...READ, summary: "List each card claim as held, lapsed, ownerless, unknown, transferring (ready for scoped acceptance), transfer_held (held fail-closed on host release, effect readback, or unfenced destinations), or recovery_held (abrupt-loss recovery frozen pending reconciliation).", flags: { config: CONFIG } }, async (input) => {
        return withDesk(await leaseFile(() => leaseStatus({ paths: leasePaths({ env, config: input.config }), now: now(), env })), { script, env })
      }),
      command("leases take", { effect: "private", summary: "Atomically claim a card for a session; held, unverified, and transferring claims stay untouched, and claiming again does not restart a lease.", flags: { card: { type: "string", required: true, placeholder: "<card>", description: "The card to claim." }, owner: { type: "string", required: true, placeholder: "<session id>", description: "The session that will own it." }, repo: { type: "string", placeholder: "<owner/name>", description: "The repository its work is pushed to." }, branch: { type: "string", placeholder: "<branch>", description: "The branch its work is pushed to." }, config: CONFIG } }, async (input) => {
        if (!String(input.card).trim() || !String(input.owner).trim()) throw usageError("lease-owner-missing", "a claim needs both a card and the session that owns it", "run drains leases take --card <card> --owner <session id>")
        return withDesk(await leaseFile(() => claimCard({ paths: leasePaths({ env, config: input.config }), card: input.card, owner: input.owner, repo: input.repo, branch: input.branch, now: now(), env })), { script, env })
      }),
      command("leases handoff", {
        effect: "private",
        summary: "Freeze an active card claim and open or update a scoped durable planned handoff (rotating the lease token and recording host release and pre-transfer effect readback).",
        flags: {
          card: { type: "string", required: true, placeholder: "<card>", description: "The card to hand off." },
          owner: { type: "string", required: true, placeholder: "<session id>", description: "The current owning session initiating or updating the handoff." },
          token: { type: "string", required: true, placeholder: "<token>", description: "The exact live leaseToken (to open) or active transferToken (to update)." },
          "to-owner": { type: "string", repeat: true, placeholder: "<session id>", description: "Allowed successor session id; required when opening a handoff, repeat to scope multiple contenders, or pass on update to retarget." },
          "to-host": { type: "string", repeat: true, placeholder: "<host>", description: "Allowed successor host; required when opening a handoff on a shared Git authority, repeat for multiple target hosts, or pass on update to retarget." },
          "host-release": { type: "enum", values: ["released", "incomplete", "unknown"], description: "Host-layer release state for the predecessor (defaults to incomplete when opening; preserved on update)." },
          effects: { type: "string", placeholder: "<file>", description: "JSON file of pre-transfer effect readback entries ([{ key, destination, fencing, state, ref? }]); omit on open to hold until readback is recorded." },
          config: CONFIG,
        },
        examples: ["leases handoff --card track/task --owner s1 --token <leaseToken> --to-owner s2 --to-host host-b --host-release released --effects old-effects.json"],
      }, async (input) => {
        return withDesk(await leaseFile(() => initiateTransfer({
          paths: leasePaths({ env, config: input.config }),
          card: input.card,
          owner: input.owner,
          leaseToken: input.token,
          toOwners: input["to-owner"],
          toHosts: input["to-host"],
          hostRelease: input["host-release"],
          oldEffects: readEffectsFile(input.effects),
          now: now(),
          env,
        })), { script, env })
      }),
      command("leases accept", {
        effect: "private",
        summary: "Atomically accept a scoped planned handoff as the successor after verifying host release and reconciling old and new external effect readback.",
        flags: {
          card: { type: "string", required: true, placeholder: "<card>", description: "The card being transferred." },
          owner: { type: "string", required: true, placeholder: "<session id>", description: "The successor session accepting exclusive ownership." },
          token: { type: "string", required: true, placeholder: "<transfer token>", description: "The exact active transferToken read from the lease authority." },
          effects: { type: "string", placeholder: "<file>", description: "JSON file of post-transfer effect readback entries (or drains leases readback output); required for acceptance (use [] when zero external effects exist)." },
          repo: { type: "string", placeholder: "<owner/name>", description: "The repository its work is pushed to; defaults to the prior claim's repository." },
          branch: { type: "string", placeholder: "<branch>", description: "The branch its work is pushed to; defaults to the prior claim's branch." },
          config: CONFIG,
        },
        examples: ["leases accept --card track/task --owner s2 --token <transferToken> --effects new-effects.json"],
      }, async (input) => {
        return withDesk(await leaseFile(() => acceptTransfer({
          paths: leasePaths({ env, config: input.config }),
          card: input.card,
          owner: input.owner,
          transferToken: input.token,
          newEffects: readEffectsFile(input.effects),
          repo: input.repo,
          branch: input.branch,
          now: now(),
          env,
        })), { script, env })
      }),
      command("leases recover", {
        effect: "private",
        summary: "Atomically recover one abruptly lost active lease to a single cold successor after verifying a signed Shepherd abrupt host-release receipt and frozen fenced-destination readback.",
        flags: {
          card: { type: "string", required: true, placeholder: "<card>", description: "The card whose abruptly lost lease is being recovered." },
          owner: { type: "string", required: true, placeholder: "<session id>", description: "The cold successor session taking exclusive ownership." },
          receipt: { type: "string", required: true, placeholder: "<file>", description: "Path to the Ed25519-signed Shepherd abrupt host-release receipt JSON file." },
          "public-key": { type: "string", required: true, placeholder: "<file>", description: "Path to the trusted Shepherd Ed25519 recovery public key PEM file." },
          destination: { type: "string", placeholder: "<dir>", description: "Path to the opt-in disposable fenced bare Git destination for live frozen readback." },
          op: { type: "string", repeat: true, placeholder: "<operation id>", description: "Operation id to read back from --destination; repeat for multiple operations." },
          ref: { type: "string", placeholder: "<refs/heads/...>", description: "Optional expected target branch ref to lock and verify inside --destination." },
          effects: { type: "string", placeholder: "<file>", description: "JSON file containing [] when zero external effects exist; omit when using --destination." },
          schedule: { type: "string", placeholder: "<schedule>", description: "Optional schedule name that the signed receipt must match." },
          repo: { type: "string", placeholder: "<owner/name>", description: "The repository its work is pushed to; defaults to the prior claim's repository." },
          branch: { type: "string", placeholder: "<branch>", description: "The branch its work is pushed to; defaults to the prior claim's branch." },
          config: CONFIG,
        },
        examples: ["leases recover --card work/task --owner s3 --receipt receipt.json --public-key public.pem --destination ./dest.git --op op-1 --op op-2 --ref refs/heads/work"],
      }, async (input) => {
        return withDesk(await leaseFile(() => recoverAbruptLoss({
          paths: leasePaths({ env, config: input.config }),
          card: input.card,
          owner: input.owner,
          receipt: input.receipt,
          publicKeyPath: input["public-key"],
          destination: input.destination,
          operations: input.op,
          targetRef: input.ref,
          effects: readEffectsFile(input.effects),
          schedule: input.schedule,
          repo: input.repo,
          branch: input.branch,
          now: now(),
          env,
        })), { script, env })
      }),
      command("leases fence", {
        effect: "private",
        summary: "Opt-in initialize one disposable local bare Git destination with a repo-local atomic generation/operation receive gate bound to a local bare Git lease authority (never touches global hooks or hosted GitHub).",
        flags: {
          destination: { type: "string", required: true, placeholder: "<dir>", description: "Path to the disposable bare Git repository (or empty/new directory) to fence." },
          card: { type: "string", required: true, placeholder: "<card>", description: "The single card id this disposable fenced destination enforces." },
          authority: { type: "string", placeholder: "<dir>", description: "Local bare Git lease authority (or clone with a local bare origin); defaults to repo in keepers.json." },
          ref: { type: "string", repeat: true, placeholder: "<refs/heads/...>", description: "Target branch ref or refs/heads/* protected by the fence; defaults to refs/heads/*." },
          config: CONFIG,
        },
        examples: ["leases fence --destination ./dest.git --authority ./authority.git --card work/task"],
      }, async (input) => {
        const paths = leasePaths({ env, config: input.config })
        return withDesk(await leaseFile(() => initFencedDestination({
          destination: input.destination,
          card: input.card,
          authority: input.authority,
          targetRefs: input.ref,
          configPath: paths.config,
          now: now(),
          env,
        })), { script, env })
      }),
      command("leases publish", {
        effect: "private",
        summary: "Atomically push one commit, its create-only operation receipt, and its fence chain update to an opt-in fenced Git destination under a live lease token.",
        flags: {
          destination: { type: "string", required: true, placeholder: "<dir>", description: "Path to the initialized disposable fenced bare Git destination." },
          clone: { type: "string", required: true, placeholder: "<dir>", description: "Local Git clone containing the target commit to publish." },
          card: { type: "string", required: true, placeholder: "<card>", description: "The leased card id." },
          owner: { type: "string", required: true, placeholder: "<session id>", description: "The owning session id." },
          token: { type: "string", required: true, placeholder: "<leaseToken>", description: "The live exclusive leaseToken for this generation." },
          op: { type: "string", required: true, placeholder: "<operation id>", description: "Unique operation id bound atomically to the target commit." },
          ref: { type: "string", required: true, placeholder: "<refs/heads/...>", description: "Target branch ref inside the fenced destination." },
          commit: { type: "string", default: "HEAD", placeholder: "<oid|ref>", description: "Commit in --clone to publish; defaults to HEAD." },
          host: { type: "string", placeholder: "<host>", description: "Host name matching the active lease; defaults to host in keepers.json or this machine's hostname." },
          config: CONFIG,
        },
        examples: ["leases publish --destination ./dest.git --clone ./work --card work/task --owner s1 --token <leaseToken> --op op-1 --ref refs/heads/work"],
      }, async (input) => {
        const paths = leasePaths({ env, config: input.config })
        return withDesk(await leaseFile(() => publishFencedEffect({
          destination: input.destination,
          clone: input.clone,
          card: input.card,
          owner: input.owner,
          host: resolveCliHost(input.host, paths.config),
          leaseToken: input.token,
          operationId: input.op,
          targetRef: input.ref,
          commit: input.commit,
          now: now(),
          env,
        })), { script, env })
      }),
      command("leases readback", {
        effect: "private",
        summary: "Inspect a Git destination's opt-in fence and durable refs, atomically sync or freeze its card fence, and emit verifiable effect readback JSON for drains leases handoff and accept.",
        flags: {
          destination: { type: "string", required: true, placeholder: "<dir>", description: "Path to the bare Git destination to inspect." },
          card: { type: "string", required: true, placeholder: "<card>", description: "The card id whose effects are read back." },
          op: { type: "string", required: true, repeat: true, placeholder: "<operation id>", description: "Operation id to read back; repeat for multiple operations." },
          ref: { type: "string", placeholder: "<refs/heads/...>", description: "Optional expected target branch ref to lock and verify." },
          authority: { type: "string", placeholder: "<dir>", description: "Optional expected local bare Git lease authority; defaults to repo in keepers.json when present." },
          config: CONFIG,
        },
        examples: ["leases readback --destination ./dest.git --card work/task --op op-1 --ref refs/heads/work"],
      }, async (input) => {
        const paths = leasePaths({ env, config: input.config })
        return withDesk(await leaseFile(() => readDestinationEffects({
          destination: input.destination,
          card: input.card,
          operations: input.op,
          targetRef: input.ref,
          authority: input.authority,
          configPath: paths.config,
          now: now(),
          env,
        })), { script, env })
      }),
      command("rehearse", { effect: "private", exit: (result) => (result.ok ? "ok" : "error"), summary: "Rehearse a mission-to-agent-organization launch in an isolated dry-run with shared Git CAS leases, independent desk:observer evaluation, cold successor handoff, reciprocal observation and failure-domain fencing.", flags: { mission: { type: "string", placeholder: "<file>", description: "Path to a generic mission spec JSON file; leave out to run the built-in synthetic multi-domain fixture." }, workspace: { type: "string", placeholder: "<dir>", description: "Isolated empty directory (or existing rehearsal workspace) to keep durable Desk cards and the bare Git lease authority; leave out to clean up a temporary folder." } }, examples: ["rehearse", "rehearse --mission mission.json", "rehearse --workspace ./rehearsal"] }, async (input) => {
        return leaseFile(() => runRehearsal({ missionPath: input.mission, workspace: input.workspace, now: now(), env }))
      }),
      command("launch", {
        effect: "private",
        exit: (result) => (result.ok ? "ok" : "error"),
        summary: "Run a disposable desk:worker and blind desk:observer on an isolated single-job or multi-role organization mission, adopt existing leaders or launch missing roles, expose the live org chart and missing seats, and resume cold from ordinary shared Desk and Git state.",
        flags: {
          mission: { type: "string", placeholder: "<file>", description: "Path to a single-job mission JSON ({ card, title, brief, verify }) or multi-role organization mission JSON ({ mission, resources, judgment, roles }); leave out to run the built-in synthetic coding job." },
          workspace: { type: "string", placeholder: "<dir>", description: "Isolated empty directory (or existing launch workspace containing desk.git and repo.git); leave out to clean up a temporary folder." },
          desk: { type: "string", placeholder: "<dir>", description: "Existing local shared bare Desk Git repository (or clean clone with a local bare origin); pair with --repo." },
          repo: { type: "string", placeholder: "<dir>", description: "Existing local shared bare target Git repository (or clean clone with a local bare origin); pair with --desk." },
          host: { type: "enum", values: ["auto", "copilot", "claude"], default: "auto", description: "Supported host CLI for the disposable desk:worker and desk:observer processes." },
          "timeout-ms": { type: "number", min: 1000, max: 1800000, default: 180000, placeholder: "<ms>", description: "Per-agent process timeout in milliseconds." },
        },
        examples: ["launch", "launch --workspace ./trial", "launch --desk ./trial/desk.git --repo ./trial/repo.git --mission mission.json"],
      }, async (input) => {
        return leaseFile(() => runLaunch({ missionPath: input.mission, workspace: input.workspace, desk: input.desk, repo: input.repo, host: input.host, timeoutMs: input["timeout-ms"], now: now(), env }))
      }),
      command("keepers check", { effect: "private", summary: "Show this host's heartbeat and list what needs a job: expired or endlessly renewed waits, unverified endings, lapsed, ownerless or unverified claims, unfinished card work without a verified active claim and a silent peer.", flags: { config: CONFIG } }, async (input) => {
        return withDesk(await runKeeper(input, (args) => keepersCheck(args)), { script, env })
      }),
      command("keepers poll", { effect: "private", summary: "Run the keeper check, publish this host's heartbeat and print at most one bounded wake for the owner session when actionable findings are unacknowledged.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        return withDesk(await runKeeper(input, (args) => withDrainLock(args.paths.lock, () => pollKeepers({ ...args, ackCommand, ackFlags: ackFlags(input, args.paths) }))), { script, env })
      }),
      command("keepers ack", ACK("keeper", {}), (input) => {
        const paths = pathsOf(keeperPaths({ env }), input)
        return withDrainLock(paths.lock, () => ackKeepers({ paths, wake: input.wake, error: input.error, now: now() }))
      }),
      command("keepers identity", { effect: "private", summary: "Create this host's keeper identity if it has none and print its public key and fingerprint for peers to pin; an existing identity is kept.", flags: {} }, async () => {
        const home = drainsHome({ env })
        let id
        try { id = ensureIdentity(identityDir(home)) } catch (error) { throw identityError(error) }
        return withDesk({ ...id, status: [id.created ? "created this host's keeper identity" : "this host's keeper identity already exists and was kept", `publicKey: ${id.publicKey}`, `fingerprint: ${id.fingerprint}`, 'Pin it on each peer as { "host": "<this host>", "publicKey": "<publicKey>" } in keepers.json over a channel you already trust; this prints no private key.'] }, { script, env })
      }),
      command("relays poll", { effect: "private", summary: "Poll the relays in relays.json, act on what is found and print no wakes.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(relayPaths({ env }), input)
        return withDesk(await withDrainLock(paths.lock, () => pollRelays({ paths, drainFiles: drainPaths({ env }), connect, now: now(), signedIn })), { script, env })
      }),
      command("relays status", { effect: "private", summary: "List the relays and refresh the local launcher without acting on relays.", flags: { config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(relayPaths({ env }), input)
        return withDesk({ status: relayStatusLines(readRelayConfig(paths.config), readRelayStates(paths.state), now()) }, { script, env })
      }),
      command("hooks poll", { effect: "private", summary: "Save each configured hook's pending events and print one wake per hook that has any.", flags: { config: CONFIG, state: STATE } }, async (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return withDesk(await withDrainLock(paths.lock, () => pollHooks({ paths, now: now(), ackCommand, ackFlags: [...(input.config ? ["--config", paths.config] : []), ...ackFlags(input, paths)], fetchImpl: fetchHooks, token: hookToken, env })), { script, env })
      }),
      command("hooks ack", { effect: "private", summary: "Acknowledge the events a delivered wake listed (or keep them all, with --error).", flags: { name: { type: "string", required: true, placeholder: "<hook>", description: "The hook the wake was for." }, events: { type: "string", required: true, placeholder: "<id,id>", description: "The event ids the wake listed, comma-separated." }, error: ERROR, config: CONFIG, state: STATE } }, (input) => {
        const paths = pathsOf(hookPaths({ env }), input)
        return withDrainLock(paths.lock, () => ackHooks({ paths, name: input.name, events: input.events, error: input.error, now: now(), fetchImpl: fetchHooks, token: hookToken, env }))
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

export async function runDrainsCli({ argv, script, env = process.env, io = process, now = Date.now, connect, listProcesses = psList, signedIn, fetchHooks = fetch, hookToken = ghToken }) {
  const connectWithEnv = connect ?? ((account, options) => connectGithub(account, { env, ...options }))
  const signedInWithEnv = signedIn ?? (() => ghSignedIn(env))
  return runCli(drainsCli({ script, env, now, connect: connectWithEnv, listProcesses, signedIn: signedInWithEnv, fetchHooks, hookToken }), argv, { stdout: io.stdout, stderr: io.stderr, stdin: io.stdin })
}
