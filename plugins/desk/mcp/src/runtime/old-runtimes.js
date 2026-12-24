// Every Desk release runs from its own unpacked copy, `<cache>/desk/<version>/<target>/<pack>/source-mirror/<hash>`, and a change of
// packages adds a new `<pack>`. Each session removes, in the background, the copies nothing uses any more.
//
// A server marks the copy it loads with `<pack>/in-use/<pid>-<hash>`, and its scripts name the copy in their command line. A copy goes
// only when no live process has marked or named it and no server has loaded it for a day. Servers from before the marks can't say
// which copy they run, so while one is running nothing is removed. The same goes for Windows, which has no `ps`.

import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { readdir, rm, stat } from "node:fs/promises"
import * as path from "node:path"
import { promisify } from "node:util"
import { processIsAlive } from "../readiness/leftovers.js"

const UNUSED_MS = 24 * 60 * 60 * 1000
const HASH = /^[0-9a-f]{64}$/u
const MARK = /^(\d+)-([0-9a-f]{64})$/u
const NAMED_COPY = /[\\/]source-mirror[\\/]([0-9a-f]{64})/gu
const SERVER = /^\s*(\d+)\s+\S*node\S*\s(?:.*\s)?(\S*)[\\/]mcp[\\/]index\.js(?:\s|$)/u

const packOf = (mirrorPath) => path.resolve(mirrorPath, "..", "..")

/** Records that this process runs from `mirrorPath`. A cache that can't be written is left as it is. */
export function markRuntimeInUse(mirrorPath, pid = process.pid) {
  try {
    const marks = path.join(packOf(mirrorPath), "in-use")
    mkdirSync(marks, { recursive: true })
    writeFileSync(path.join(marks, `${pid}-${path.basename(mirrorPath)}`), "")
    utimesSync(mirrorPath, new Date(), new Date())
  } catch {
    // The session marks it again before it removes anything.
  }
}

async function listProcesses() {
  if (process.platform === "win32") return ""
  return (await promisify(execFile)("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })).stdout
}

const namesIn = (dir) => readdir(dir).catch(() => [])
const unusedSince = async (dir, cutoff) => (await stat(dir)).mtimeMs < cutoff

// A Desk server whose release does not mark its copy. One that does, and has no mark here, runs from another cache.
function cannotSay(pluginRoot) {
  const mcp = path.join(pluginRoot, "mcp")
  if (existsSync(path.join(mcp, "src", "runtime", "old-runtimes.js"))) return false
  try {
    return JSON.parse(readFileSync(path.join(mcp, "package.json"), "utf8")).name === "@ourostack/desk-mcp"
  } catch {
    return true
  }
}

/** Removes the copies nothing uses, beside the one at `mirrorPath` that this session runs. Resolves with `{ removed }`. */
export async function removeOldRuntimes({ mirrorPath, list = listProcesses, isAlive = processIsAlive, now = Date.now }) {
  const ownPack = packOf(mirrorPath)
  if (!HASH.test(path.basename(mirrorPath)) || !HASH.test(path.basename(ownPack))) return { removed: 0 }
  markRuntimeInUse(mirrorPath)
  const cache = path.resolve(ownPack, "..", "..", "..")
  const packs = []
  for (const version of await namesIn(cache)) {
    for (const target of await namesIn(path.join(cache, version))) {
      for (const pack of await namesIn(path.join(cache, version, target))) {
        if (HASH.test(pack)) packs.push(path.join(cache, version, target, pack))
      }
    }
  }
  const processes = await list()
  if (processes.trim() === "") return { removed: 0 }

  const used = new Set([path.basename(mirrorPath)])
  const marked = new Set()
  for (const pack of packs) {
    for (const name of await namesIn(path.join(pack, "in-use"))) {
      const [, pid, hash] = MARK.exec(name) ?? []
      if (pid === undefined) continue
      if (isAlive(Number(pid))) {
        used.add(hash)
        marked.add(pid)
      } else await rm(path.join(pack, "in-use", name), { force: true })
    }
  }
  for (const line of processes.split("\n")) {
    for (const [, hash] of line.matchAll(NAMED_COPY)) used.add(hash)
    const [, pid, pluginRoot] = SERVER.exec(line) ?? []
    if (pid !== undefined && !marked.has(pid) && cannotSay(pluginRoot)) return { removed: 0 }
  }

  let removed = 0
  const cutoff = now() - UNUSED_MS
  for (const pack of packs) {
    const copies = path.join(pack, "source-mirror")
    for (const hash of await namesIn(copies)) {
      if (!HASH.test(hash) || used.has(hash) || !await unusedSince(path.join(copies, hash), cutoff)) continue
      await rm(path.join(copies, hash), { recursive: true, force: true })
      removed += 1
    }
    if (pack !== ownPack && (await namesIn(copies)).length === 0 && await unusedSince(pack, cutoff)) await rm(pack, { recursive: true, force: true })
  }
  return { removed }
}
