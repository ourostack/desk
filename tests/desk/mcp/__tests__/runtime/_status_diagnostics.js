import { AsyncLocalStorage } from "node:async_hooks"
import { performance } from "node:perf_hooks"

const limitations = "Interval measurements, not request-only CPU: process CPU includes worker/background threads; main-thread CPU and event-loop active/idle include unrelated callbacks. Overlapping stages cannot be summed. Active time does not distinguish synchronous blocking from descheduling. Unsupported metrics are null."

// A full workflow rerun can remove the artifact while the failed job's log survives.
export function statusProcessDiagnostic(slowest, trace, capMs) {
  if (!slowest || slowest.wallMs < capMs) return { slowest }
  if (!trace) return { slowest, overlap: null }
  const request = trace.requests.find(entry => entry.requestId === slowest.call) ?? null
  const stages = !request || request.endMs === null ? null : trace.stages.filter(stage =>
    stage.startMs < request.endMs && (stage.endMs === null || stage.endMs > request.startMs))
  return { slowest, overlap: { request, stages, dropped: trace.dropped } }
}

export async function finishStatusFixture({ close, publish, children }) {
  const errors = []
  let childrenAtClose
  try {
    await close()
    // Waiting for diagnostic IPC first would give a leaked reader time to exit.
    childrenAtClose = children?.size
    if (childrenAtClose) throw new Error(`status qualification leaked ${childrenAtClose} owned children`)
  } catch (error) { errors.push(error) }
  try { if (publish) await publish() } catch (error) { errors.push(error) }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, errors.map(error => error.message).join("; and "))
  return childrenAtClose
}

export function createStatusDiagnostics({ enabled = false, metrics = {
  now: () => performance.now(),
  cpuUsage: () => process.cpuUsage(),
  threadCpuUsage: typeof process.threadCpuUsage === "function" ? () => process.threadCpuUsage() : null,
  eventLoopUtilization: typeof performance.eventLoopUtilization === "function" ? () => performance.eventLoopUtilization() : null,
} } = {}) {
  const requests = new Map()
  const stages = []
  const dropped = { requests: 0, stages: 0, unattributedStages: 0, unrecordedRequestStages: 0 }
  const scope = enabled ? new AsyncLocalStorage() : null
  const origin = enabled ? metrics.now() : null
  const read = (fn) => {
    try { return typeof fn === "function" ? fn() : null } catch { return null }
  }
  const sample = () => ({
    at: metrics.now() - origin,
    processCpu: read(metrics.cpuUsage),
    threadCpu: read(metrics.threadCpuUsage),
    eventLoop: read(metrics.eventLoopUtilization),
  })
  const cpuDelta = (start, end) => start && end ? { user: end.user - start.user, system: end.system - start.system } : null
  const delta = (start, end) => {
    const active = start.eventLoop && end.eventLoop ? end.eventLoop.active - start.eventLoop.active : null
    const idle = start.eventLoop && end.eventLoop ? end.eventLoop.idle - start.eventLoop.idle : null
    return {
      processCpuUs: cpuDelta(start.processCpu, end.processCpu),
      mainThreadCpuUs: cpuDelta(start.threadCpu, end.threadCpu),
      mainThreadEventLoop: active === null ? null : { activeMs: active, idleMs: idle, utilization: active + idle === 0 ? 0 : active / (active + idle) },
    }
  }
  const complete = (entry, start) => {
    const end = sample()
    entry.endMs = end.at
    entry.metrics = delta(start, end)
  }
  const beginStage = (name, synchronous) => {
    if (!enabled) return
    const requestId = scope.getStore()
    // Admission can block the answering thread without being started by any request.
    if (requestId === null || (requestId === undefined && !synchronous)) {
      dropped.stages++
      if (requestId === undefined) dropped.unattributedStages++
      else dropped.unrecordedRequestStages++
      return
    }
    if (stages.length >= 2048) { dropped.stages++; return }
    const start = sample()
    const entry = { requestId: requestId ?? null, stage: name, ...(synchronous ? { synchronous } : {}),
      startMs: start.at, endMs: null, metrics: null, outcome: "pending" }
    stages.push(entry)
    return (outcome) => {
      entry.outcome = outcome
      complete(entry, start)
    }
  }
  return {
    enabled,
    start(requestId) {
      if (!enabled || requests.has(requestId)) return
      if (requests.size >= 128) { dropped.requests++; return }
      const start = sample()
      requests.set(requestId, { start, entry: { requestId, startMs: start.at, endMs: null, metrics: null } })
    },
    finish(requestId) {
      const request = requests.get(requestId)
      if (request && request.entry.endMs === null) complete(request.entry, request.start)
    },
    run(requestId, operation) {
      return enabled ? scope.run(requests.has(requestId) ? requestId : null, operation) : operation()
    },
    stage(name, operation) {
      const finish = beginStage(name, false)
      if (!finish) return operation()
      return (async () => {
        try {
          const value = await operation()
          finish("ok")
          return value
        } catch (error) {
          finish("error")
          throw error
        }
      })()
    },
    stageSync(name, operation) {
      const finish = beginStage(name, true)
      if (!finish) return operation()
      try {
        const value = operation()
        finish("ok")
        return value
      } catch (error) {
        finish("error")
        throw error
      }
    },
    snapshot() {
      return { schemaVersion: 1, enabled, limitations, timeOrigin: "fixture-relative monotonic milliseconds",
        requests: [...requests.values()].map(({ entry }) => ({ ...entry })), stages: stages.map((entry) => ({ ...entry })), dropped: { ...dropped } }
    },
  }
}
