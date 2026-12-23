import { compareVersions } from "./desk-problem-known.js"
import { isPlainObject } from "./schema.js"

/**
 * Whether a refusal given under `kept` still answers a send under `now`, both `<Desk version> <what else was judged>`. Only a newer Desk asks again:
 * several versions can share one state folder, and each would otherwise undo the other's refusal and send for ever.
 */
export function refusalAnswers(kept, now) {
  if (typeof kept !== "string") return false
  const [keptDesk, keptRest] = kept.split(" ")
  const [desk, rest] = now.split(" ")
  return keptRest === rest && compareVersions(desk, keptDesk) !== 1
}

export async function storeAcceptsContext(client, store, ref, feature = "task_context") {
  if (!["task_context", "loop_context"].includes(feature)) throw Object.assign(new TypeError("Pass task_context or loop_context as the context capability: anything else is unsupported"), { code: "context_capability_pass_task_context_or_loop" })
  const response = await client.api("GET", `repos/${store}/contents/context.json?ref=${encodeURIComponent(ref)}`)
  if (response.status !== 200 || response.json?.type !== "file" || response.json.encoding !== "base64" || typeof response.json.content !== "string") return false
  const bytes = Buffer.from(response.json.content, "base64")
  if (bytes.length > 1024) return false
  try {
    const config = JSON.parse(bytes.toString("utf8"))
    return isPlainObject(config) && config.task_context === 1 &&
      Object.keys(config).every((key) => ["task_context", "loop_context"].includes(key) && config[key] === 1) &&
      config[feature] === 1
  } catch { return false }
}
