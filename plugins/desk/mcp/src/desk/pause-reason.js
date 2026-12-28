import { classifyPauseIntent } from "./pause-intent.cjs"
import { readSteps, SETTLED } from "./steps.js"
import { objectInput } from "../util/object-input.js"
import { redactCredentialLikeText } from "../util/redact.js"

function singleKey(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  return keys.length === 1 ? keys[0] : undefined
}

function line(value) {
  return typeof value === "string" && !value.includes("\0") ? value.trim().replace(/\s*\r?\n\s*/gu, " ") : ""
}

function blockerEvidence(kind, text) {
  if (!text || /^(?:later|eventually|waiting|blocked|unknown|none|tbd|n\/a|error|pending)[.!]?$/iu.test(text)) return false
  switch (kind) {
    case "url": return /^https?:\/\/[^\s/]+/iu.test(text) && URL.canParse(text) && !/\s/u.test(text)
    case "step": return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(text)
    case "id": return /^[a-z0-9#][a-z0-9._:/#-]*$/iu.test(text) && /[0-9]/u.test(text)
    // An error, the only other kind `pauseReason` passes on.
    default:
      return /^(?:E[A-Z0-9_]{3,}|[A-Z][A-Z0-9]*_[A-Z0-9_]+|(?:HTTP\s+)?[45]\d\d)\b/u.test(text)
        || /^(?:(?:\w*Error|Exception):\s+\S|(?:permission|access) denied\b|connection (?:refused|reset|timed out)\b|failed to \S|\S.* (?:failed|timed out):\s+\S)/iu.test(text)
  }
}

// What is missing from a pause that waits on a step, or undefined when the step is on the card and unfinished.
export function pauseStepGap(pause, body) {
  const step = pause?.blocker?.step
  if (!step) return undefined
  const row = readSteps(body).rows?.find((candidate) => candidate.id === step)
  if (!row) return `the card has no step ${step}`
  return SETTLED.includes(row.state) ? `the step it waits on, ${step}, is already ${row.state}` : undefined
}

// The reason to write on the card and, when it is missing or doesn't show why the work must wait, what is missing. A reason that falls short is still recorded as given.
export function pauseReason(input) {
  let reason
  try {
    reason = objectInput(input, { tool: "pause", field: "pause_reason" })
  } catch {
    return { gap: "`pause_reason` is not an object, so no reason was recorded" }
  }
  if (reason === undefined) return { gap: "no reason was given" }
  const key = singleKey(reason)
  if (key === "operator_words") {
    const words = line(reason.operator_words)
    if (words) {
      // Only quotes around the whole request come off: a quoted example inside it stays quoted.
      const request = /^(?:"[^"]*"|“[^“”]*”|'.*'|‘.*’)$/u.test(words) ? words.slice(1, -1) : words
      const asked = classifyPauseIntent(request) === "pause"
      return { reason: { operator_words: words }, ...(!asked && { gap: "the quoted words don't read as a request to pause this task" }) }
    }
  }
  if (key === "blocker") {
    const kind = singleKey(reason.blocker)
    const text = line(reason.blocker?.[kind])
    if (["error", "url", "step", "id"].includes(kind) && text) return { reason: { blocker: { [kind]: text } }, ...(!blockerEvidence(kind, text) && { gap: `the blocker's \`${kind}\` doesn't show anything that can be checked` }) }
  }
  return { gap: "`pause_reason` needs `operator_words` or one `blocker`, so no reason was recorded" }
}

// What the answer says beside a pause that went ahead with something missing.
export function pauseNote(gap, { track, slug, resume }) {
  return `Keep working unless the person asked to pause this task or something stops it: ${gap}. The task is paused. To carry on, call task_update ${JSON.stringify({ track, slug, status: resume })}. If it should wait, call task_update with \`status: "paused"\` and a \`pause_reason\`: \`operator_words\` quoting their request, or a \`blocker\` you checked.`
}

export function shownPauseReason(reason) {
  if (singleKey(reason) === "operator_words" && line(reason.operator_words)) return { operator_words: redactCredentialLikeText(reason.operator_words) }
  if (singleKey(reason) === "blocker") {
    const kind = singleKey(reason.blocker)
    if (["error", "url", "step", "id"].includes(kind) && line(reason.blocker[kind])) return { blocker: { [kind]: redactCredentialLikeText(reason.blocker[kind]) } }
  }
  return undefined
}
