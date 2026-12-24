import fs from "node:fs"
import path from "node:path"

// Four host sessions currently need about 430 lines, including both edges of each check.
const MAX_LINES = 512

export function actionsProgress(env) {
  if (env.CI !== "true" || env.GITHUB_ACTIONS !== "true" || !env.RUNNER_TEMP || !["Linux", "Windows"].includes(env.RUNNER_OS)) return () => {}
  const file = path.join(env.RUNNER_TEMP, "blackbox-progress.jsonl")
  let lines = 0
  return (stage, { host, repeat } = {}, check) => {
    if (lines >= MAX_LINES) return
    const row = { at: new Date().toISOString(), stage: "truncated" }
    if (lines < MAX_LINES - 1) {
      row.stage = typeof stage === "string" && /^[a-z_]{1,24}$/u.test(stage) ? stage : "unknown"
      if (host === "copilot" || host === "claude") row.host = host
      if (Number.isSafeInteger(repeat) && repeat > 0) row.repeat = repeat
      if (typeof check === "string" && /^[a-z0-9._]{1,80}$/u.test(check)) row.check = check
    }
    try {
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { flag: lines === 0 ? "wx" : "a", mode: 0o600 })
      lines++
    } catch {
      lines = MAX_LINES
      console.warn("Could not save black-box progress. The checks will continue.")
    }
  }
}
