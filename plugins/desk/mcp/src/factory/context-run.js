import { createHash, randomBytes } from "node:crypto"
import { constants, promises as fs, readFileSync } from "node:fs"
import * as path from "node:path"
import { deskPluginRoot, deskVersion } from "../package-metadata.js"
import {
  acceptContextCandidate, acceptContextPrivacy, contextEvidenceCurrent, listContextWork,
} from "./context-outbox.js"
import { RECOMMENDATION_SCHEMA, contextShare, contextSource } from "./context-schema.js"
import {
  factoryStateRoot, readConsent, readStatus, readTaskContextFile,
  taskContextPath, updateStatus, updateTaskContextState,
} from "./outbox.js"
import {
  HEADLESS_TIMEOUT_MS, billingVariableBlocks, findAgentCli, neverReachedModel, probeSignIn, qualifyHeadlessSource, runHeadless,
} from "./headless.js"
import { isHeadlessFactorySession } from "./headless-flag.js"
import { finishAgentLaunch, reserveAgentLaunch } from "./launch-guard.js"
import { dueStep } from "./loop-status.js"
import { CLAIM_SEAMS, asStep, claimIn, claimState } from "./run-claim.js"
import { PATTERNS } from "./schema.js"
import { deskFailure } from "../runtime/desk-failure.js"

const runFailure = (code, thing, probably, fix) => new Error(deskFailure({
  code, thing, probably, look: "call desk_doctor and read its factory section for the context run folder",
  keepWorking: "no context was written for this task and the other tasks carry on", fix,
}))

const MAX_BATCH = 8
const DAY = 24 * 3600 * 1000
const ON = new Set(["1", "true", "on", "yes"])
const idle = (result, ok = true) => ({ ok, result, launched: false, accepted: 0, refused: 0 })
const sourceVersionMatches = (work, version) => work.source.evaluator.plugin_version === version

function due(work) {
  const attempts = work.state.attempts?.[work.phase]
  return Number.isSafeInteger(attempts) && attempts < 3
}

// This work when no step is seen running it, else null; `ended` is the step whose claim on it no longer stands, `unknownOwner` whether that step may still run.
async function unclaimed(work, seams) {
  const claim = claimIn(work.state.run)
  if (claim === null) return { ...work, ended: null }
  const state = await claimState(claim, seams)
  return state === "running" ? null : { ...work, ended: claim.step, unknownOwner: state === "unknown" }
}

async function runnableContextWork(env, status, now, { requested = false, seams = { ...CLAIM_SEAMS, clock: Date.now } } = {}) {
  const stores = Object.entries((await readConsent(env)).stores).filter(([, value]) => value.contribute === true).map(([store]) => store).sort()
  const jobs = []
  for (const store of stores) {
    const readiness = status.context_publication?.[store]
    const checked = Date.parse(readiness?.checked_at)
    if (readiness?.ready !== true || !Number.isFinite(checked) || checked - now > 300000 || now - checked > 3 * DAY) continue
    for (const work of await listContextWork(env, { store })) if (due(work) &&
      (requested || work.source.private_evidence.every(entry => entry.conversation === undefined))) {
      const free = await unclaimed(work, seams)
      if (free !== null) jobs.push({ ...free, store })
    }
  }
  return jobs
}

/** Read the actual eligible phases; a successful phase drains immediately, failures keep the ordinary gap. */
export async function contextEvaluationDue(env, status, now) {
  const at = new Date(now).getTime()
  if (isHeadlessFactorySession(env) || billingVariableBlocks(env) ||
      (env.DESK_FACTORY_HEADLESS_EVALUATOR !== undefined && !ON.has(env.DESK_FACTORY_HEADLESS_EVALUATOR.trim().toLowerCase()))) return false
  const record = status?.loop?.steps?.evaluate
  const context = status?.context_evaluation
  const accepted = record?.last_result === "context_ran" && context?.result === "context_ran" &&
    context.accepted > 0 && context.refused === 0 && Date.parse(context.at) >= Date.parse(record.last_ran_at)
  const labeled = record?.last_result === "ran" && status?.evaluator?.accepted_last_step > 0
  if (!accepted && !labeled && !dueStep(status, "evaluate", at)) return false
  const version = deskVersion(env)
  return version !== null && (await runnableContextWork(env, status, at)).some((work) => sourceVersionMatches(work, version))
}

function template(work) {
  return {
    schema: RECOMMENDATION_SCHEMA, job: work.job, evaluator: work.source.evaluator,
    state: "unavailable", heading: null, events: [], recommendations: [],
    sources: work.source.sources.map((facts) => contextSource(facts, work.job)),
    coverage: { state: "unavailable", reasons: ["not_recorded"], omitted_events: 0 }, privacy: null,
  }
}

async function evidenceOutline(env, work) {
  return Promise.all(work.source.sources.map(async (facts) => {
    const share = contextShare(facts, work.job)
    const eligible = facts.intervals.filter((interval) => share.some((span) => interval.start_ms >= span.start_ms && interval.end_ms <= span.end_ms))
      .sort((left, right) => left.start_ms - right.start_ms || left.end_ms - right.end_ms)
    const waits = eligible.filter((interval) => ["human_wait", "permission_wait", "api_retry"].includes(interval.kind))
    const selected = new Set([...eligible.slice(0, 2), ...eligible.slice(-2), ...waits.slice(0, 4), ...waits.slice(-4)])
    const intervals = eligible.filter((interval) => selected.has(interval))
    const shares = share.length <= 8 ? share : [...share.slice(0, 4), ...share.slice(-4)]
    const evidence = work.source.private_evidence.find((entry) => entry.session === facts.session.id)
    const indexed = evidence.conversation !== undefined
    return {
      session: facts.session.id, source: contextSource(facts, work.job).sha256,
      session_offset_ms: facts.jobs.find((entry) => entry.job === work.job).session_offset_ms,
      duration_ms: facts.session.duration_ms, ended: facts.session.ended,
      clock_origin: evidence.clock_origin, log_path: evidence.log_path,
      ...(indexed ? { evidence_kind: "native_copilot_turn_index", conversation_status: evidence.conversation.status,
        conversation_file: evidence.conversation.file === null ? null : await taskContextPath(env, work.store, work.job, evidence.conversation.file),
        indexed_turns: evidence.conversation.turns_count, excluded_turns: evidence.conversation.excluded_rows } : {}),
      shares: shares.map((span) => [span.start_ms, span.end_ms]), omitted_shares: share.length - shares.length,
      intervals: indexed ? [] : intervals.map((interval) => ({ kind: interval.kind, range: [interval.start_ms, interval.end_ms] })),
      omitted_intervals: eligible.length - (indexed ? 0 : intervals.length),
    }
  }))
}

async function readRunFile(file, maxBytes = 16 * 1024 * 1024) {
  let stat
  try { stat = await fs.lstat(file) } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes)
    throw runFailure("context_run_file_unsafe", "context run file", "it is a link, shared by several links, not a regular file, or larger than the limit", "replace it with a regular file only this run owns")
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat()
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw runFailure("context_run_file_changed", "context run file", "something replaced it while it was being opened", "run again once nothing else writes to that folder")
    return await handle.readFile()
  } finally { await handle.close() }
}

async function stageFile(files, file, bytes) {
  await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 })
  files.set(file, createHash("sha256").update(bytes).digest("hex"))
}

async function unchangedRunFiles(files) {
  for (const [file, expected] of files) {
    const bytes = await readRunFile(file)
    if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== expected) return false
  }
  return true
}

/** One launch, one phase, at most eight jobs. Labels retain priority in the caller. */
export async function runTaskContextStep(env, options = {}) {
  return contextStep(env, options, null)
}

/**
 * Explicit requested work owns one generation/review pair; automatic callers never receive this allowance. A job's phase is claimed in the
 * job's own state (`updateTaskContextState` below), so of two runs that want the same phase one runs it and the other finds nothing due.
 */
export async function runRequestedTaskContext(env, options = {}) {
  const { store, job } = options
  if (typeof store !== "string" || !PATTERNS.prRepo.test(store) || typeof job !== "string" || !PATTERNS.jobId.test(job))
    throw Object.assign(new TypeError("runRequestedTaskContext: Pass a valid store and job"), { code: "context_run_runrequestedtaskcontext_pass_a_valid_store" })
  if (isHeadlessFactorySession(env)) return idle("headless_session", false)
  const clock = options.clock ?? Date.now
  const deadline = options.deadline ?? clock() + 2 * HEADLESS_TIMEOUT_MS + 120000
  if (!Number.isFinite(new Date(deadline).getTime())) throw Object.assign(new TypeError("runRequestedTaskContext: Pass a valid deadline"), { code: "context_run_runrequestedtaskcontext_pass_a_valid_deadline" })
  if (await factoryStateRoot(env, { create: false }) === null) return idle("no_factory_state", false)
  const slots = new Set(["candidate", "privacy"])
  const phases = []
  const reservations = []
  const budget = () => ({ allocated: 2, consumed: 2 - slots.size, remaining: slots.size })
  const cost = () => phases.length > 0 && phases.every(value => Number.isFinite(value.cost_usd) && value.cost_usd >= 0)
    ? phases.reduce((sum, value) => sum + value.cost_usd, 0) : null
  const persist = async (result, ready = false) => updateStatus(env, current => ({
    ...current,
    requested_context: { at: new Date(clock()).toISOString(), store, job, result, ready, budget: budget(), cost_usd: cost(), reservations, phases },
  }))
  const policy = {
    store, job, phase: null,
    reserve: async (phase) => {
      if (!slots.delete(phase)) return { state: "request_budget_exhausted" }
      policy.phase = phase
      reservations.push({ phase, state: "reserved" })
      await persist("running")
      return { state: "reserved", token: phase }
    },
    finish: async ({ token, state }) => {
      reservations.find(value => value.phase === token).state = state
      await persist("checking_output")
    },
  }
  try {
    await persist("running")
    let output = idle("no_context_waiting")
    let ready = false
    for (let turn = 0; turn < 2; turn += 1) {
      policy.phase = null
      output = await contextStep(env, { ...options, deadline }, policy)
      phases.push({ phase: policy.phase, ...output })
      ready = policy.phase === "privacy" && output.ok && output.accepted === 1
      await persist(ready ? "context_requested" : output.result, ready)
      if (ready || !output.ok || output.accepted !== 1 || policy.phase !== "candidate") break
    }
    return {
      ok: ready, result: ready ? "context_requested" : output.result, ready,
      launched: phases.some(value => value.launched), accepted: phases.reduce((sum, value) => sum + value.accepted, 0),
      refused: phases.reduce((sum, value) => sum + value.refused, 0), budget: budget(), cost_usd: cost(), phases,
    }
  } catch (error) {
    await persist("error")
    throw error
  }
}

async function contextStep(env, options, requestPolicy) {
  const seams = { ...CLAIM_SEAMS, clock: Date.now, ...options }
  return asStep(seams, (claimNow) => runContextStep(env, options, requestPolicy, { seams, claimNow }))
}

async function runContextStep(env, options, requestPolicy, { seams, claimNow }) {
  const impl = { runHeadless, probeSignIn, qualifyHeadlessSource, findAgentCli, reserveAgentLaunch, finishAgentLaunch, clock: Date.now, ...options }
  if (isHeadlessFactorySession(env)) return idle("headless_session", false)
  if (env.DESK_FACTORY_HEADLESS_EVALUATOR !== undefined && !ON.has(env.DESK_FACTORY_HEADLESS_EVALUATOR.trim().toLowerCase())) return idle("disabled")
  const now = options.now === undefined ? impl.clock() : new Date(options.now).getTime()
  const deadline = new Date(options.deadline).getTime()
  if (!Number.isFinite(now) || !Number.isFinite(deadline)) throw Object.assign(new TypeError("runTaskContextStep: Pass a valid now and deadline"), { code: "context_run_runtaskcontextstep_pass_a_valid_now" })
  const status = await readStatus(env)
  const waiting = (await runnableContextWork(env, status, now, { requested: requestPolicy !== null, seams })).filter(work => requestPolicy === null ||
    work.store.toLowerCase() === requestPolicy.store.toLowerCase() && work.job === requestPolicy.job)
  if (waiting.length === 0) return idle("no_context_waiting")
  const version = deskVersion(env)
  if (version === null) return idle("context_source_unavailable", false)
  const pluginRoot = deskPluginRoot(env)
  if (options.pluginVersion !== undefined && options.pluginVersion !== version) return idle("context_source_mismatch", false)
  const jobs = waiting.filter((work) => sourceVersionMatches(work, version))
  if (jobs.length === 0) return idle("context_source_stale")
  jobs.sort((left, right) => Number(right.phase === "privacy") - Number(left.phase === "privacy") || left.job.localeCompare(right.job))
  const selected = jobs.filter((work) => work.phase === jobs[0].phase).slice(0, MAX_BATCH)
  if (impl.clock() + HEADLESS_TIMEOUT_MS > deadline) return idle("no_time_for_a_run", false)
  if (billingVariableBlocks(env)) return idle("disabled_would_bill", false)
  const cli = impl.findAgentCli({ env })
  if (cli === null) return idle("no_agent_cli", false)
  const signIn = await impl.probeSignIn({ cli, env, onChild: impl.onChild, onChildExit: impl.onChildExit })
  if (signIn?.state !== "subscription") return idle(signIn?.state ?? "sign_in_unknown", false)
  if (impl.clock() + HEADLESS_TIMEOUT_MS > deadline) return idle("no_time_for_a_run", false)
  let instructions
  try {
    instructions = readFileSync(path.join(pluginRoot, "skills", "factory-task-context", "SKILL.md"), "utf8").split(/\r?\n/u)
  } catch (error) {
    if (error.code === "ENOENT") return idle("context_source_unavailable", false)
    throw error
  }
  const root = await factoryStateRoot(env)
  const scratch = path.join(root, "scratch", "context")
  await fs.mkdir(scratch, { recursive: true, mode: 0o700 })
  const workDir = await fs.mkdtemp(path.join(scratch, "run-"))
  const selectedDirs = new Set([workDir])
  for (const work of selected) {
    for (const entry of work.source.private_evidence) if (entry.log_path !== null) selectedDirs.add(path.dirname(entry.log_path))
  }
  const sourceOptions = {
    env, cli, pluginRoot, pluginVersion: version, workDir,
    evaluationDir: workDir, logDirs: [...selectedDirs],
    onChild: impl.onChild, onChildExit: impl.onChildExit,
  }
  const qualify = async (options) => {
    const remaining = deadline - impl.clock()
    return remaining > 0 && (await impl.qualifyHeadlessSource({ ...options, timeoutMs: remaining }))?.state === "qualified"
  }
  if (!await qualify(sourceOptions)) return idle("context_source_unqualified", false)
  if (impl.clock() + HEADLESS_TIMEOUT_MS > deadline) return idle("no_time_for_a_run", false)
  const phase = selected[0].phase
  const reservation = requestPolicy === null
    ? await impl.reserveAgentLaunch(env, { now })
    : await requestPolicy.reserve(phase)
  if (reservation.state !== "reserved") return idle(reservation.state)
  const briefs = []
  const logDirs = new Set(selectedDirs)
  const runFiles = new Map()
  let run
  let requested = false
  let sourceQualified = true
  const claim = await claimNow()
  try {
    for (const work of selected) {
      const token = randomBytes(8).toString("hex")
      const claimed = await updateTaskContextState(env, work.store, work.job, (state) => {
        if (state.basis !== work.basis || state.phase !== phase || !due({ ...work, state }) || ![null, work.ended].includes(claimIn(state.run)?.step ?? null)) return state
        return {
          ...state, attempts: { ...state.attempts, [phase]: state.attempts[phase] + 1 }, run: claim,
        }
      })
      if (claimIn(claimed.run)?.step !== claim.step) continue
      if (work.unknownOwner) impl.onUnknownOwner?.()
      const outputName = `${token}.${phase}.json`
      const input = structuredClone(work.source)
      const outline = await evidenceOutline(env, work)
      for (const evidence of input.private_evidence) {
        if (!evidence.conversation?.file) continue
        const bytes = await readTaskContextFile(env, work.store, work.job, evidence.conversation.file)
        if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== evidence.conversation.projection_sha256)
          throw runFailure("context_projection_changed", "conversation projection", "the stored projection is missing or differs from the one the work was planned with", "run again so the work is planned afresh")
        const name = `${work.job}-${evidence.conversation.file}`
        const staged = path.join(workDir, name)
        await stageFile(runFiles, staged, bytes)
        evidence.conversation.file = name
        outline.find(entry => entry.session === evidence.session).conversation_file = staged
      }
      let card = work.source.task_card
      if (card !== null) {
        const bytes = await readRunFile(card.path, 1024 * 1024)
        if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== card.sha256) throw runFailure("context_card_changed", "task card", "the card was edited or removed after the work was planned", "run again so the work is planned from the current card")
        const file = path.join(workDir, `${work.job}.task.md`)
        await stageFile(runFiles, file, bytes)
        card = { ...card, path: file }
        input.task_card = card
      }
      const inputFile = path.join(workDir, `${work.job}.input.json`)
      await stageFile(runFiles, inputFile, `${JSON.stringify(input, null, 2)}\n`)
      const brief = {
        schema: "desk.factory.context-brief/1", phase, job: work.job, evaluator: work.source.evaluator,
        input_file: inputFile, task_card: card,
        task_card_status: work.source.task_card_status ?? (work.source.task_card === null ? "not_associated" : "associated"),
        source_selection: work.source.source_selection ?? "all",
        output: path.join(workDir, outputName),
        instructions, template: template(work), evidence_outline: outline,
        ...(phase === "privacy" ? { candidate: work.state.candidate, payload_sha256: work.state.candidate_hash } : {}),
      }
      const file = path.join(workDir, `${token}.brief.json`)
      await stageFile(runFiles, file, `${JSON.stringify(brief, null, 2)}\n`)
      briefs.push({ ...work, file, output: brief.output })
    }
    run = { state: "not_started", cost_usd: null }
    if (briefs.length > 0) {
      const actualSourceOptions = { ...sourceOptions, evaluationDir: path.dirname(briefs[0].file), logDirs: [...logDirs] }
      sourceQualified = await qualify(actualSourceOptions)
      if (!sourceQualified) run = { state: "context_source_unqualified", cost_usd: null }
      else if (!(await Promise.all(briefs.map(work => contextEvidenceCurrent(env, {
        store: work.store, job: work.job, basis: work.basis, phase,
      })))).every(Boolean)) run = { state: "context_source_changed", cost_usd: null }
      else if (impl.clock() + HEADLESS_TIMEOUT_MS > deadline) run = { state: "no_time_for_a_run", cost_usd: null }
      else {
        requested = true
        run = await impl.runHeadless({
          env, job: { host: "claude-code" }, briefPaths: briefs.map((brief) => brief.file),
          purpose: phase === "privacy" ? "context_privacy" : "task_context",
          evaluationDir: actualSourceOptions.evaluationDir, logDirs: actualSourceOptions.logDirs, workDir, cli, signIn, pluginRoot,
          onChild: impl.onChild, onChildExit: impl.onChildExit,
        })
        sourceQualified = await qualify(actualSourceOptions)
        if (run.state === "ran" && !await unchangedRunFiles(runFiles)) run = { ...run, state: "context_source_changed" }
      }
    }
  } finally {
    if (requestPolicy !== null) await requestPolicy.finish({ token: reservation.token, state: run?.state === "ran" ? "ran" : !requested ? "not_started" : "failed" })
    else if (!requested) await impl.finishAgentLaunch(env, { token: reservation.token })
  }
  const quota = run.state === "quota_reached"
  if (quota && requestPolicy === null) await impl.finishAgentLaunch(env, { token: reservation.token, quotaAt: impl.clock() })
  let accepted = 0
  let refused = 0
  if (run.state === "ran" && sourceQualified) {
    for (const work of briefs) {
      const bytes = await readRunFile(work.output, 128 * 1024)
      const checked = await (phase === "privacy" ? acceptContextPrivacy : acceptContextCandidate)(env, {
        store: work.store, job: work.job, basis: work.basis, bytes,
      })
      if (["context_accepted", "candidate_accepted"].includes(checked.result)) accepted += 1
      else refused += 1
    }
  } else refused = briefs.length
  // The outcome is in: the claim goes. The usage limit, or a failure before the model worked, ended the run, not the work: that attempt is taken back.
  const unreached = neverReachedModel(run)
  for (const work of briefs) {
    await updateTaskContextState(env, work.store, work.job, (state) => claimIn(state.run)?.step !== claim.step ? state : {
      ...state, run: null, ...(quota || unreached ? { attempts: work.state.attempts } : {}),
    })
  }
  if (requestPolicy === null && requested && !quota) await impl.finishAgentLaunch(env, { token: reservation.token, ...(accepted > 0 ? { accepted: true } : { endedAt: impl.clock() }) })
  const output = {
    ok: quota || sourceQualified && run.state === "ran" && refused === 0,
    result: !quota && !sourceQualified ? "context_source_unqualified" : run.state === "ran" ? "context_ran" : run.state,
    launched: requested, accepted, refused,
  }
  if (requestPolicy !== null) output.cost_usd = Number.isFinite(run.cost_usd) && run.cost_usd >= 0 ? run.cost_usd : null
  if (requestPolicy === null) await updateStatus(env, (current) => ({
    ...current,
    context_evaluation: {
      at: new Date(impl.clock()).toISOString(), phase, result: output.result, accepted, refused,
      cost_usd: Number.isFinite(run.cost_usd) && run.cost_usd >= 0 ? run.cost_usd : null,
      // Runs since the last accepted one that never reached the model, and why the last did not: session start says it. It holds nothing.
      given_back: accepted > 0 ? null
        : unreached ? { count: (current.context_evaluation?.given_back?.count ?? 0) + 1, reason: run.detail }
          : current.context_evaluation?.given_back ?? null,
    },
  }))
  return output
}
