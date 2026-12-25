"use strict"

// Preloaded only in the tester's synthetic skill commands. Keep the hook's stdin, stdout and stderr intact.
const startupMs = performance.now()
const file = process.env.DESK_BLACKBOX_HOOK_TIMING
delete process.env.DESK_BLACKBOX_HOOK_TIMING
delete process.env.NODE_OPTIONS

let readyMs, inputMs
process.nextTick(() => {
  readyMs = performance.now()
  process.stdin.prependOnceListener("end", () => { inputMs = performance.now() })
})
process.once("exit", () => {
  try {
    const exitMs = performance.now()
    const { user, system } = process.cpuUsage()
    const values = [performance.timeOrigin, startupMs, readyMs, inputMs, exitMs, (user + system) / 1000]
    require("node:fs").writeFileSync(file, JSON.stringify(values), { flag: "wx" })
  } catch { /* Missing evidence must not change the hook's result. */ }
})
