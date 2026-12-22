// Desk's own fallback for a session an always-on runtime does not watch (docs/stalled-nudges.md): a desk_status call made while the
// session's focused task card is unfinished and has gone quiet leads with the nudge, once per session. The session's focus is the one it
// declared in this process, else the last `task_focus` in its own history (a session resumed after an app restart has declared nothing
// yet). Each call starts the check in the background and reads the answer of the one before it, so desk_status never waits for a
// history that can run to hundreds of MB.
import * as path from "node:path"
import { personPrefix } from "../util/paths.js"
import { findFocusedCard, staleCardLead } from "./focused-card.js"
import { findFocus, sessionStateDir } from "./session-activity.js"
import { keeperPaths, readKeeperConfig } from "./keepers.js"
import { readKeeperInputs } from "./keeper-inputs.js"
import { reconcileKeeperWork } from "./keeper-reconcile.js"
import { redactCredentialLikeText } from "../util/redact.js"

/** `{ lead() }`: the nudge text the first time a finished check had one, else null. `context` is the session's (`context.root.root` is its desk, `context.person` who it writes as). */
export function createStaleCardLead({ env, focus, context, now = Date.now, reconcileImpl = reconcileKeeperWork }) {
  let running = false
  let delivered = false
  let text = null
  let checked = null
  let history = null
  const declared = async () => {
    const held = focus.get()
    if (held !== null || focus.declared()) return held
    const id = env.COPILOT_AGENT_SESSION_ID
    if (typeof id !== "string" || id === "") return null
    history ??= findFocus(path.join(sessionStateDir(env), id, "events.jsonl")).then((found) => found.focus)
    return history
  }
  const check = async () => {
    const task = await declared()
    if (task === null) return null
    const desk = context.root.root
    const bases = [...new Set([personPrefix(desk, context.person), desk])]
    const at = now()
    const candidate = staleCardLead({ bases, focus: task, now: at })
    if (candidate === null) return null
    checked = { desk, person: context.person, task, bases }
    try {
      const keeper = readKeeperConfig(keeperPaths({ env }).config)
      if (keeper.reconcile?.mode !== "act") return candidate
      const card = findFocusedCard(bases, task)
      if (card === null) return null
      const reconciliation = await reconcileImpl({
        config: keeper, inputs: readKeeperInputs({ desks: keeper.desks ?? [], now: at, includeReconcile: true, files: new Set([card.file]) }),
        now: at, env, inspectionOnly: true,
      })
      const managed = reconciliation?.mode === "act" && reconciliation.managed.some((entry) => path.resolve(entry.root, entry.card, "task.md") === path.resolve(card.file))
      const errors = (reconciliation?.entries ?? []).filter((entry) => entry.error).map((entry) =>
        `Run drains keepers check to repair card reconciliation: ${redactCredentialLikeText(entry.error)}`)
      return [...(managed ? [] : [candidate]), ...errors].join("\n") || null
    } catch (error) {
      return `${candidate}\nRun drains keepers check after repairing the keeper config or host binding: ${redactCredentialLikeText(error.keepersConfigInvalid ?? error.message)}`
    }
  }
  return {
    lead() {
      if (delivered) return null
      if (text !== null) {
        const task = focus.declared() ? focus.get() : checked?.task
        if (checked === null || context.root?.root !== checked.desk || context.person !== checked.person ||
          task?.track !== checked.task.track || task?.slug !== checked.task.slug ||
          staleCardLead({ bases: checked.bases, focus: checked.task, now: now() }) === null) {
          text = null
          checked = null
          return null
        }
        delivered = true
        return text
      }
      if (!running) {
        running = true
        check().then((found) => {
          text = found
        }, () => {
          text = null
        }).finally(() => {
          running = false
        })
      }
      return null
    },
  }
}

/** The status answer with the nudge first, when there is one. */
export const withStaleCardLead = (answer, lead) => (lead === null ? answer : { nudge: lead, ...answer })
