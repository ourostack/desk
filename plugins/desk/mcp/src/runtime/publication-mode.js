// A server launched with `--publication deferred` commits desk changes without publishing them: the caller that launched it
// publishes the commit through its own route (`local-recovery.js --publication deferred`). Every entry point that can
// schedule a push sets the mode from its own arguments, so a variable inherited from a shell can never silently stop an
// ordinary session's pushes; a deferred server hands the mode to the children it starts as an argument.
// A session told to push nothing can also defer for itself, while it runs (push-hold.js).
import { AsyncLocalStorage } from "node:async_hooks"

import { LIFT_HOLD, pushesHeld } from "./push-hold.js"

export const PUBLICATION_ENV = "DESK_PUBLICATION"
const PUBLICATION_DEFERRED = "deferred"
const calls = new AsyncLocalStorage()

export function applyPublicationMode(args, env) {
  if (args.publication === PUBLICATION_DEFERRED) env[PUBLICATION_ENV] = PUBLICATION_DEFERRED
  else delete env[PUBLICATION_ENV]
}

/** Whether the launcher deferred publication. No tool call can change that. */
export const launchedDeferred = (env) => env?.[PUBLICATION_ENV] === PUBLICATION_DEFERRED

const deferredNow = (env) => launchedDeferred(env) || pushesHeld(env)

// Commits and scheduling can happen deep inside a tool, without its launch environment. Keep the decision
// on this call, never on the shared checkout or a process-wide switch.
export function withPublicationMode(env, run) {
  return calls.run(deferredNow(env), run)
}

export function publicationDeferred(env) {
  return calls.getStore() ?? deferredNow(env)
}

export function publicationArgs(env) {
  return publicationDeferred(env) ? ["--publication", PUBLICATION_DEFERRED] : []
}

/** What a refusal adds when the session itself chose to defer: how to undo it. Empty when the launcher chose. */
export function liftHoldHint(env) {
  return !launchedDeferred(env) && pushesHeld(env) ? ` This session holds its pushes. ${LIFT_HOLD}` : ""
}
