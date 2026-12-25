// Process measurements that need no Desk code: the resident memory (RSS) of a process and all its children, sampled while it runs.

import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const WINDOWS = process.platform === "win32"
const SAMPLE_MS = WINDOWS ? 2000 : 400

// Join intervals only after the host session, so neither reading the records nor waiting for workers enters a hook.
export function workerProbe(root, lower) {
  const dir = path.join(root, lower ? "push-below-normal" : "push-normal")
  fs.mkdirSync(dir)
  const windows = new Map()
  const gitPriority = { seen: 0, belowNormal: 0 }
  const preload = path.join(import.meta.dirname, "worker-load.cjs").split(path.sep).join("/")
  const env = base => base.NODE_OPTIONS !== undefined ? base : ({ ...base, NODE_OPTIONS: `--require="${preload}"`,
    DESK_BLACKBOX_WORKER_DIR: dir, DESK_BLACKBOX_LOWER_PUSH: lower ? "1" : "0" })
  function collect() {
    const records = []
    let incomplete = 0
    let files
    try { files = fs.readdirSync(dir) } catch { files = []; incomplete++ }
    for (const name of files.slice(0, 128)) {
      try {
        const file = path.join(dir, name)
        const stat = fs.lstatSync(file)
        if (!stat.isFile() || stat.size > 300000) throw new Error()
        const row = JSON.parse(fs.readFileSync(file, "utf8"))
        if (!["push", "server"].includes(row.role) || !Number.isFinite(row.start) || !Number.isFinite(row.end) ||
            !Array.isArray(row.intervals) || !row.intervals.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) throw new Error()
        if (row.truncated || (row.role === "push" && typeof row.lowered !== "boolean")) incomplete++
        records.push(row)
      } catch { incomplete++ }
    }
    const pushes = records.filter(r => r.role === "push")
    const totalGitCalls = pushes.reduce((sum, r) => sum + r.intervals.length, 0)
    const totalLowered = pushes.filter(r => r.lowered === true).length
    for (const [stages, [start, end]] of windows) {
      const load = { trial: lower, pushes: pushes.length, totalLowered, totalGitCalls, gitPriority: { ...gitPriority },
        workers: 0, lowered: 0, gitCalls: 0, gitMs: 0,
        serverCpuUpperMs: null, serverSpanMs: 0, incomplete: incomplete + Math.max(0, files.length - 128) }
      for (const row of records) {
        if (row.end <= start || row.start >= end) continue
        if (row.role === "push") {
          load.workers++
          if (row.lowered === true) load.lowered++
          for (const [a, b] of row.intervals) {
            if (a >= end || b <= start) continue
            load.gitCalls++
            load.gitMs += Math.max(0, Math.min(b, end) - Math.max(a, start))
          }
        } else {
          // Include the whole sampling intervals straddling each boundary. A stalled server may report a long span.
          const left = row.intervals.findLast(([at]) => at <= start)
          const right = row.intervals.find(([at]) => at >= end)
          if (!left || !right) { load.incomplete++; continue }
          load.serverCpuUpperMs = (load.serverCpuUpperMs ?? 0) + right[1] - left[1]
          load.serverSpanMs = Math.max(load.serverSpanMs, right[0] - left[0])
        }
      }
      stages.load = load
    }
  }
  return { env, windows, gitPriority, collect }
}

function listProcesses(gitPriority) {
  return new Promise((resolve) => {
    if (WINDOWS) {
      const priority = gitPriority ? " $([int]($_.Name -eq 'git.exe') * [int]$_.Priority)" : ""
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([math]::Round($_.WorkingSetSize / 1024))${priority}" }`],
      { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? [] : parse(stdout, gitPriority ? 4 : 3)))
    } else {
      execFile("ps", ["-A", "-o", "pid=,ppid=,rss="], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? [] : parse(stdout)))
    }
  })
}

function parse(text, width = 3) {
  return text.split(/\r?\n/u).map((line) => line.trim().split(/\s+/u).map(Number)).filter((row) => row.length === width && row.every(Number.isFinite))
}

/** RSS in KiB of `pid` and every descendant, or null when the process is gone. */
export async function treeRssKiB(pid, gitPriority) {
  const rows = await listProcesses(gitPriority)
  const children = new Map()
  let found = false
  for (const [child, parent] of rows) {
    if (child === pid) found = true
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(child)
  }
  if (!found) return null
  const rss = new Map(rows.map(([child, , kib]) => [child, kib]))
  let total = 0
  const stack = [pid]
  const seen = new Set()
  while (stack.length > 0) {
    const next = stack.pop()
    if (seen.has(next)) continue
    seen.add(next)
    total += rss.get(next) ?? 0
    for (const child of children.get(next) ?? []) stack.push(child)
  }
  if (gitPriority) for (const [child, , , priority] of rows) {
    if (priority > 0 && seen.has(child)) {
      gitPriority.seen++
      if (priority < 8) gitPriority.belowNormal++
    }
  }
  return total
}

export class RssSampler {
  constructor(pid) {
    this.peakKiB = 0
    this.samples = 0
    this.started = 0
    this.finished = 0
    this.stopped = false
    const tick = async () => {
      if (this.stopped || pid === undefined) return
      this.started++
      const kib = await treeRssKiB(pid, this.gitPriority)
      this.finished++
      if (kib !== null) {
        this.samples += 1
        this.peakKiB = Math.max(this.peakKiB, kib)
      }
      if (!this.stopped) this.timer = setTimeout(tick, SAMPLE_MS)
    }
    this.timer = setTimeout(tick, 50)
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
  }
}
