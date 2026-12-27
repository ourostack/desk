// A server launched with `--publication deferred` commits desk changes without publishing them: the caller that launched it
// publishes the commit through its own route (`local-recovery.js --publication deferred`). Every entry point that can
// schedule a push sets the mode from its own arguments, so a variable inherited from a shell can never silently stop an
// ordinary session's pushes; a deferred server hands the mode to the children it starts as an argument.
import { AsyncLocalStorage } from "node:async_hooks"

export const PUBLICATION_ENV = "DESK_PUBLICATION"
const PUBLICATION_DEFERRED = "deferred"
const calls = new AsyncLocalStorage()

export function applyPublicationMode(args, env) {
  if (args.publication === PUBLICATION_DEFERRED) env[PUBLICATION_ENV] = PUBLICATION_DEFERRED
  else delete env[PUBLICATION_ENV]
}

// Commits and scheduling can happen deep inside a tool, without its launch environment. Keep the decision
// on this call, never on the shared checkout or a process-wide switch.
export function withPublicationMode(env, run) {
  return calls.run(env?.[PUBLICATION_ENV] === PUBLICATION_DEFERRED, run)
}

export function publicationDeferred(env) {
  return calls.getStore() ?? (env?.[PUBLICATION_ENV] === PUBLICATION_DEFERRED)
}

export function publicationArgs(env) {
  return publicationDeferred(env) ? ["--publication", PUBLICATION_DEFERRED] : []
}
