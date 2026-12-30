// The evidence a bug report about a Desk failure carries, gathered for `friction_add` with an `error_code`:
// the failure's code, message and stack, the Desk version, the host, the desk path and the recent sync status.
// Credentials are redacted; Desk's own paths stay, because the entry is written to the desk and the public card holds structured fields only.
import { readFileSync, readdirSync, lstatSync } from "node:fs"
import * as path from "node:path"
import { deskVersion } from "../package-metadata.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { recentFailure } from "./desk-failure.js"
import { endingsDir } from "./outcomes.js"
import { hostFromEnv, readSyncStatus } from "./sync-worker.js"

const LEDGER_FILES = 20

// The turn-end hook runs in its own process, so an ending it could not judge leaves its reason in the turn-end ledger, not here.
// Returns the newest ledger record for `code` among the most recently written session ledgers, or null.
export function lastTurnEndRecord(code, env) {
  const why = `Desk could not judge this ending (${code})`
  const dir = endingsDir(env)
  let files
  try {
    files = readdirSync(dir).filter(name => name.endsWith(".jsonl")).map(name => {
      const file = path.join(dir, name)
      const info = lstatSync(file)
      return info.isFile() ? { file, mtime: info.mtimeMs } : null
    }).filter(Boolean).sort((a, b) => b.mtime - a.mtime).slice(0, LEDGER_FILES)
  } catch {
    return null
  }
  let newest = null
  for (const { file } of files) {
    let lines
    try { lines = readFileSync(file, "utf8").split("\n") } catch { continue }
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry
      try { entry = JSON.parse(lines[i]) } catch { continue }
      if (entry?.ending?.why !== why || typeof entry.at !== "string") continue
      if (!newest || entry.at > newest.at) newest = entry
      break
    }
  }
  return newest
}

export function failureEvidence({ code, deskRoot, env }) {
  const failure = recentFailure(code)
  const sync = readSyncStatus({ root: deskRoot, env })
  // Waiting log receipts belong to individual writers, not to the desk-wide diagnostics.
  if (sync) delete sync.log_conflicts
  const ending = failure === null ? lastTurnEndRecord(code, env) : null
  const lines = [
    `Desk error \`${code}\`${failure !== null ? ` at ${failure.at}` : ending !== null ? ": the turn-end hook recorded it in its own process, so there is no message or stack" : ": this process holds no record of it (it came from another Desk process, such as session start), so the message and stack are missing"}`,
    ...(failure === null ? [] : [`Message: ${failure.message}`, `Stack:\n${failure.stack}`]),
    ...(ending === null ? [] : [`Last turn-end record of it: ${ending.at}, host ${ending.host}, session ${ending.session}, card ${ending.card ?? "none"}`, `Why: ${typeof ending.detail === "string" && ending.detail ? ending.detail : "not recorded (the hook that wrote it predates recorded reasons)"}`]),
    `Desk version: ${deskVersion(env) ?? "unknown"}`,
    `Host: ${hostFromEnv(env)}`,
    `Desk path: ${deskRoot}`,
    `Recent sync status: ${sync === null ? "none recorded" : JSON.stringify(sync)}`,
  ]
  return redactCredentialLikeText(lines.join("\n"))
}
