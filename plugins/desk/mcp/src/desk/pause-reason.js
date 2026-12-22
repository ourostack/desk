import { classifyPauseIntent } from "./pause-intent.cjs"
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

function blockerEvidence(kind, text) {
  if (!text || /^(?:later|eventually|waiting|blocked|unknown|none|tbd|n\/a|error|pending)[.!]?$/iu.test(text)) return false
  switch (kind) {
    case "url": return /^https?:\/\/[^\s/]+/iu.test(text) && URL.canParse(text) && !/\s/u.test(text)
    case "step": return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(text)
    case "id": return /^[a-z0-9#][a-z0-9._:/#-]*$/iu.test(text) && /[0-9]/u.test(text)
    case "error": return /\b(?:[A-Z][A-Z0-9_]{2,}|[45]\d\d)\b/u.test(text) || /\b(?:error|failed|denied|unavailable|refused|forbidden|missing|not found|timed out|timeout|cannot|could not)\b/iu.test(text)
    default: return false
  }
}

export function pauseReason(tool, status, input) {
  if (status !== "paused") {
    if (input !== undefined) throw Object.assign(new Error(`${tool}: Omit \`pause_reason\` unless setting \`status\` to \`paused\`. Nothing was written.`), { code: "task_pause_reason_without_pause" })
    return undefined
  }
  const reason = objectInput(input, { tool, field: "pause_reason", example: '{"operator_words":"<the exact request to pause>"}' })
  const key = singleKey(reason)
  if (key === "operator_words") {
    const words = line(reason.operator_words)
    if (classifyPauseIntent(words.replace(/^["“']|["”']$/gu, "")) === "pause") return { operator_words: words }
  }
  if (key === "blocker") {
    const kind = singleKey(reason.blocker)
    const text = line(reason.blocker?.[kind])
    if (blockerEvidence(kind, text)) return { blocker: { [kind]: text } }
  }
  throw Object.assign(new Error(`${tool}: Pass a fresh \`pause_reason\` with \`operator_words\` quoting an explicit request to pause or \`blocker\` with one verified \`error\`, \`url\`, \`step\` or \`id\`. Nothing was written. Without either, omit the pause and keep working.`), { code: "task_pause_reason_required" })
}

export function shownPauseReason(reason) {
  if (singleKey(reason) === "operator_words" && line(reason.operator_words)) return { operator_words: redactCredentialLikeText(reason.operator_words) }
  if (singleKey(reason) === "blocker") {
    const kind = singleKey(reason.blocker)
    if (["error", "url", "step", "id"].includes(kind) && line(reason.blocker[kind])) return { blocker: { [kind]: redactCredentialLikeText(reason.blocker[kind]) } }
  }
  return undefined
}
