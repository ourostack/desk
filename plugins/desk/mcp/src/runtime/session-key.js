// The key every process of one session shares: its hooks, its Desk server, and the boots and push workers they start.

import * as path from "node:path"

const hasText = (value) => typeof value === "string" && value.trim() !== ""

/**
 * The session's key, or null when there is nothing to key on. A Copilot session id wins; Claude has no id the server shares with
 * its hook, so the project folder stands in, and every Claude session in that folder has the same key.
 */
export function bootKey({ sessionId, folder }) {
  if (hasText(sessionId)) return `s:${sessionId}`
  return hasText(folder) && path.isAbsolute(folder) ? `f:${path.resolve(folder)}` : null
}

/** The key the Desk server computes from its own environment; it must equal the one the hook computed. */
export function serverBootKey(env) {
  return bootKey({ sessionId: env.COPILOT_AGENT_SESSION_ID, folder: env.CLAUDE_PROJECT_DIR })
}
