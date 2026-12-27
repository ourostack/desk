// What a merge message says about who made the change. Every AI and bot credit stays out but one: Copilot's cloud requires
// this exact line on each commit it makes, so a squash of such a commit carries it too, once (ourostack/.github#749).

export const CLOUD_LINE = "Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>"
const AI_CREDIT = /^[ \t]*[A-Za-z-]+-by[ \t]*:.*(?:\[bot\]|(?:^|[^A-Za-z0-9])(?:copilot|claude|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|devin|aider)(?:[^A-Za-z]|$))/iu
// GitHub's own rule looks for the name anywhere in a co-author line, inside another word too (GitHubCopilot, ClaudeCode).
const AI_COAUTHOR = /^[ \t]*co-authored-by[ \t]*:.*(?:copilot|claude|anthropic|openai|chatgpt|codex|gemini|cursor|devin)/iu
// Ari is a person, whatever is in front of the @ in his address (as in ourostack/.github's tools/no-ai-trailer/check.sh).
const PERSON = /^[ \t]*[A-Za-z-]+-by[ \t]*:[ \t]*Ari Mendelow <[^<>@\s]+@mendelow\.me>[ \t]*$/iu

const linesOf = (text) => String(text ?? "").replace(/\r/gu, "").split("\n")

/** Whether a commit message has the cloud's line. */
export const hasCloudLine = (message) => linesOf(message).includes(CLOUD_LINE)

/** `body` without AI or bot credit. */
export const withoutAiCredit = (body) => linesOf(body).filter((line) => PERSON.test(line) || !(AI_CREDIT.test(line) || AI_COAUTHOR.test(line))).join("\n").replace(/\n{3,}/gu, "\n\n").trim()

/** `body` without AI or bot credit, then the cloud's line, beside any trailers the body ends with. */
export function withCloudLine(body) {
  const clean = withoutAiCredit(body)
  if (!clean) return CLOUD_LINE
  const trailers = clean.split("\n\n").at(-1).split("\n").every((line) => /^[A-Za-z0-9-]+: /u.test(line))
  return `${clean}${trailers ? "\n" : "\n\n"}${CLOUD_LINE}`
}
