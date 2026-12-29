// A session that was told to push nothing holds Desk's pushes with `desk_doctor` (`hold_pushes`). The hold is one file named after the
// session's key, so it outlives the server (a crash, an idle restart, a resumed session), and the push workers and boots of the same
// session look for it themselves. Nothing expires it: only `hold_pushes: false` ends it.

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { resolveDeskStateDir } from "./last-start.js"
import { bootKey, serverBootKey } from "./session-key.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const holdFile = (key, env) => path.join(resolveDeskStateDir({ env }), "push-holds", createHash("sha256").update(key).digest("hex").slice(0, 32))

/** Whether the session `env` belongs to holds its pushes. A hook that knows the session id only from its input passes it. */
export function pushesHeld(env, sessionId = env?.COPILOT_AGENT_SESSION_ID) {
  if (!env) return false
  const key = bootKey({ sessionId, folder: env.CLAUDE_PROJECT_DIR })
  return key !== null && existsSync(holdFile(key, env))
}

/** Whether this host gives Desk anything to keep a hold under. */
export const canHoldPushes = (env) => serverBootKey(env) !== null

/** Starts or ends the hold. Throws when the file can't be written or removed. */
export function setPushHold(env, held) {
  const file = holdFile(serverBootKey(env), env)
  assertNotRealStateUnderTest(path.dirname(file), { env })
  if (!held) return rmSync(file, { force: true })
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, "", { mode: 0o600 })
}

/** Which sessions a hold covers, in words. */
export const heldBy = (env, sessionId = env.COPILOT_AGENT_SESSION_ID) => bootKey({ sessionId })?.startsWith("s:") ? "This session holds" : "Claude sessions in this folder hold"

export const LIFT_HOLD = "Once the person allows pushing, call desk_doctor with `hold_pushes: false`."

/** What a session is told as it starts: how to hold Desk's pushes, or that they are already held. */
export function pushHoldLine(env, sessionId) {
  return pushesHeld(env, sessionId)
    ? `Desk pushes: ${heldBy(env, sessionId)} Desk's pushes, so saves stay on this machine. ${LIFT_HOLD}`
    : "Desk pushes: Desk pushes its own saves in the background. If the person or their standing authority says to push, publish or send nothing at all, that covers Desk too: call desk_doctor with `hold_pushes: true` before your first Desk write. A rule about pushing project code doesn't."
}
