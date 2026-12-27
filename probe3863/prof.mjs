import cp from "node:child_process"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { promisify } from "node:util"
const calls = {}
const start = performance.now()
const where = () => {
  const s = new Error().stack
  if (/_crew_sync_fixtures\.js/.test(s) && /at (async )?(crew|buildCrew) \(/.test(s)) return "setup"
  if (/plugins.desk.mcp.src/.test(s)) return "product"
  return "test"
}
const note = (cmd, args, ms, w, async) => {
  const a = Array.isArray(args) ? args : []
  const g = a[0] === "-C" ? a.slice(2) : a
  let i = 0
  while (i < g.length && String(g[i]).startsWith("-")) i += g[i] === "-c" ? 2 : 1
  const key = `${w}${async ? "-async" : ""}|${String(cmd).split(/[\\/]/).pop()}|${g[i] ?? ""}`
  const c = calls[key] ??= { n: 0, ms: 0 }
  c.n++; c.ms += ms
}
for (const name of ["spawnSync", "execFileSync"]) {
  const real = cp[name]
  cp[name] = (cmd, args, ...rest) => {
    const w = where(), t = performance.now()
    try { return real(cmd, args, ...rest) } finally { note(cmd, args, performance.now() - t, w) }
  }
}
for (const name of ["spawn", "execFile"]) {
  const real = cp[name]
  cp[name] = (cmd, args, ...rest) => {
    const w = where(), t = performance.now()
    const child = real(cmd, args, ...rest)
    child.once("close", () => note(cmd, args, performance.now() - t, w, true))
    return child
  }
  if (real[promisify.custom]) cp[name][promisify.custom] = real[promisify.custom]
}
syncBuiltinESMExports()
if (process.env.PROF_OUT && !process.env.PROF_CHILD) {
  process.env.PROF_CHILD = "1"
  process.once("exit", () => {
    const rows = Object.entries(calls).map(([k, v]) => ({ k, n: v.n, s: +(v.ms / 1000).toFixed(1), avg: Math.round(v.ms / v.n) })).sort((a, b) => b.s - a.s)
    const by = {}
    for (const r of rows) { const w = r.k.split("|")[0]; by[w] ??= { n: 0, s: 0 }; by[w].n += r.n; by[w].s += r.s }
    fs.writeFileSync(process.env.PROF_OUT, JSON.stringify({ wall: (performance.now() - start) / 1000, by, rows }, null, 1))
  })
}
