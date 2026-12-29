import { readFileSync, readdirSync } from "node:fs"
import { spawn } from "node:child_process"
const module = new URL("plugins/desk/mcp/src/runtime/boot.js", import.meta.url).href
const src = `
 import { writeSync } from "node:fs"
 import { spawn } from "node:child_process"
 import { commandRunner } from ${JSON.stringify(module)}
 const shown = (...a) => { const c = spawn(...a); writeSync(1, String(c.pid)); return c }
 commandRunner(process.execPath, { spawn: shown })(["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 60000, background: true })
 process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 100000)`
const tally = {}
let left = 1200
const one = async () => { while (left-- > 0) await new Promise(done => {
  const c = spawn(process.execPath, ["--input-type=module", "-e", src]); let out = "", err = ""
  c.stdout.on("data", d => out += d); c.stderr.on("data", d => err += d)
  const t = setTimeout(() => { for (const f of ["status", "wchan", "stack"]) { try { console.log(f, readFileSync(`/proc/${c.pid}/${f}`, "utf8")) } catch (e) { console.log(f, e.code) } }
    try { for (const t of readdirSync(`/proc/${c.pid}/task`)) console.log(t, readFileSync(`/proc/${c.pid}/task/${t}/wchan`, "utf8"), readFileSync(`/proc/${c.pid}/task/${t}/comm`, "utf8").trim()) } catch {}
    c.kill("SIGKILL"); console.log("HUNG", JSON.stringify({ out, err: err.slice(0,300) })) }, 40000)
  c.on("close", (code, sig) => { clearTimeout(t); const k = `${code} ${sig}`; tally[k] = (tally[k] ?? 0) + 1; done() })
}) }
await Promise.all(Array.from({ length: 12 }, one))
console.log(tally)
