import { classifyPauseIntent } from "./pause-intent.cjs"
import { readSteps, SETTLED } from "./steps.js"
import { isDeepStrictEqual } from "node:util"
import { objectInput } from "../util/object-input.js"
import { redactCredentialLikeText } from "../util/redact.js"

function singleKey(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  return keys.length === 1 ? keys[0] : undefined
}

function line(value) {
  return typeof value === "string" && !/[\r\n\0]/u.test(value) ? value.trim() : ""
}

export const PAUSE_EXAMPLES = '{"operator_words":{"quote":"Pause this while I review.","timestamp":"2026-04-15T09:12:00Z"}} or {"blocker":{"id":"BUILD-417"}}'

function operatorRequest(value) {
  if (!line(value?.quote) || Object.keys(value).length !== 2 || typeof value.timestamp !== "string") return false
  const { timestamp } = value
  // Date.parse alone silently rolls February 30 into March and treats an absent offset as local time.
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(timestamp)
  if (!match || timestamp.endsWith("-00:00") || !Number.isFinite(Date.parse(timestamp))) return false
  return new Date(match[1]).toISOString().startsWith(match[1])
}

function blockerEvidence(kind, text) {
  if (!text || /^(?:later|eventually|waiting|blocked|unknown|none|tbd|n\/a|error|pending)[.!]?$/iu.test(text)) return false
  switch (kind) {
    case "url": return /^https?:\/\/[^\s/]+/iu.test(text) && URL.canParse(text) && !/\s/u.test(text)
    case "step": return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(text)
    case "id": return /^[a-z0-9#][a-z0-9._:/#-]*$/iu.test(text) && /[0-9]/u.test(text)
    case "error":
      return /^(?:E[A-Z0-9_]{3,}|[A-Z][A-Z0-9]*_[A-Z0-9_]+|(?:HTTP\s+)?[45]\d\d)\b/u.test(text)
        || /^(?:(?:\w*Error|Exception):\s+\S|(?:permission|access) denied\b|connection (?:refused|reset|timed out)\b|failed to \S|\S.* (?:failed|timed out):\s+\S)/iu.test(text)
    default: return false
  }
}

export function checkPauseStep(tool, pause, body) {
  const step = pause?.blocker?.step
  if (!step) return
  const row = readSteps(body).rows?.find((candidate) => candidate.id === step)
  if (!row || SETTLED.includes(row.state)) {
    throw Object.assign(new Error(`${tool}: Pass an unfinished step from this card in \`pause_reason.blocker.step\` or cite the external blocker’s ID or URL. The step is absent or finished. Nothing was written. Examples: ${PAUSE_EXAMPLES}.`), { code: "task_pause_step_unavailable" })
  }
}

// A note or move commits the whole card, including staged edits made outside the task tools.
export function checkCommittedPause(data, committed) {
  if (data.status === "paused" && committed.onGit &&
      (committed.status !== "paused" || !isDeepStrictEqual(committed.data.pause_reason, data.pause_reason))) {
    throw Object.assign(new Error(`task_update: Check the uncommitted pause on the card. Restore the committed pause state or use task_update with \`status: "paused"\` and a fresh \`pause_reason\` before moving it. Nothing was written. Examples: ${PAUSE_EXAMPLES}.`), { code: "task_update_uncommitted_pause" })
  }
}

export function pauseReason(tool, status, input) {
  if (status !== "paused") {
    if (input !== undefined) throw Object.assign(new Error(`${tool}: Omit \`pause_reason\` unless setting \`status\` to \`paused\`. Nothing was written.`), { code: "task_pause_reason_without_pause" })
    return undefined
  }
  const reason = objectInput(input, { tool, field: "pause_reason", example: PAUSE_EXAMPLES })
  const key = singleKey(reason)
  if (key === "operator_words" && operatorRequest(reason.operator_words)) {
    const { quote, timestamp } = reason.operator_words
    if (classifyPauseIntent(quote.trim().replace(/^["“']|["”']$/gu, "")) === "pause") return { operator_words: { quote, timestamp } }
  }
  if (key === "blocker") {
    const kind = singleKey(reason.blocker)
    const text = line(reason.blocker?.[kind])
    if (blockerEvidence(kind, text)) return { blocker: { [kind]: text } }
  }
  throw Object.assign(new Error(`${tool}: Pass a fresh \`pause_reason\` with the exact request to pause and the original message time (Z or UTC offset), or a verified blocker’s error, URL, unfinished step or ID. Examples: ${PAUSE_EXAMPLES}. Without either, omit the pause and keep working. Nothing was written.`), { code: "task_pause_reason_required" })
}

export function shownPauseReason(reason) {
  if (singleKey(reason) === "operator_words") {
    const words = reason.operator_words
    if (line(words)) return { operator_words: { quote: redactCredentialLikeText(words), timestamp: null } }
    if (operatorRequest(words)) return { operator_words: { quote: redactCredentialLikeText(words.quote), timestamp: words.timestamp } }
  }
  if (singleKey(reason) === "blocker") {
    const kind = singleKey(reason.blocker)
    if (["error", "url", "step", "id"].includes(kind) && line(reason.blocker[kind])) return { blocker: { [kind]: redactCredentialLikeText(reason.blocker[kind]) } }
  }
  return undefined
}
