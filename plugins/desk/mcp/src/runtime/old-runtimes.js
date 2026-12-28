// Every Desk release runs from its own unpacked copy, `<cache>/<version>/<target>/<pack>/source-mirror/<hash>`, and a change of
// packages adds a new `<pack>`. Each session removes, in the background, the copies nothing uses any more.
//
// A server marks its pack and its copy with `<cache>/in-use/<pid>-<hash>` before it checks that they are whole, so a cleanup either sees
// the mark or the server sees the copy missing and unpacks it again. The copy's own server code marks it once more as it loads, because
// a server from an older release can switch to a newer copy without marking it. A marked copy stays while its process lives.
//
// Releases from before the marks leave none. A copy shows which kind it is: one without this file came from such a release, and it goes
// only while no running process could be a Desk server that left no mark. That check errs towards keeping. Windows has no list of
// command lines that is cheap to read, so nothing is removed there.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { readdir, readFile, rm } from "node:fs/promises"
import * as path from "node:path"
import { promisify } from "node:util"
import { processIsAlive } from "../readiness/leftovers.js"
import { readProcessStart } from "../readiness/process-start.js"

const UNUSED_MS = 24 * 60 * 60 * 1000
const HASH = /^[0-9a-f]{64}$/u
// What an interrupted unpacking or cleanup leaves beside a copy.
const LEFT_BESIDE = /^\.?[0-9a-f]{64}\..+/u
const MARK = /^(\d+)-([0-9a-f]{64})$/u
const NAMED_COPY = /[\\/]source-mirror[\\/]([0-9a-f]{64})/gu
const SERVER = /(?:^|[\s\\/])mcp[\\/]index\.js(?:\s|$)|\s(?:\.[\\/])?index\.js(?:\s|$)/u
const SERVER_FOLDER = /\s(\/\S*\/mcp)\/index\.js(?:\s|$)/u
// The launcher holds no copy: it starts the server as its child, unless DESK_MCP_IDLE_MS=0 makes it the server.
const LAUNCHER = /mcp[\\/]bootstrap\.cjs(?:\s|$)|\s(?:\.[\\/])?bootstrap\.cjs(?:\s|$)|\s-e\s.*DESK_PLUGIN_ROOT/u

const execute = async (file, args) => (await promisify(execFile)(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout
const namesIn = (dir) => readdir(dir).catch(() => [])

// This process's start time, once its cleanup has read it: a later mark then keeps it.
let ownStart = ""
// A pack's folder name says only which packages it holds, so its mark also covers the version and target.
const packKey = (packDir) => createHash("sha256").update(path.resolve(packDir).split(path.sep).slice(-3).join("/")).digest("hex")

/** Marks a copy (by its hash), or without a hash the pack itself, as used by this process. A cache that can't be written, or isn't laid out as Desk's, is left as it is. */
export function markInUse(packDir, hash = packKey(packDir), { pid = process.pid, start = ownStart } = {}) {
  if (!HASH.test(path.basename(packDir)) || !HASH.test(hash)) return
  try {
    const marks = path.join(packDir, "..", "..", "..", "in-use")
    mkdirSync(marks, { recursive: true })
    writeFileSync(path.join(marks, `${pid}-${hash}`), start)
    utimesSync(path.join(packDir, "source-mirror", hash), new Date(), new Date())
  } catch {
    // Nothing to mark yet, or a cache this process can't write and so can't clean either.
  }
}

/** Marks the copy that `serverFile` (`<copy>/src/server.js`) belongs to; a checkout is no copy and gets no mark. */
export function markOwnCopy(serverFile) {
  const copy = path.resolve(serverFile, "..", "..")
  markInUse(path.resolve(copy, "..", ".."), path.basename(copy))
}

/** The running processes as `{ pid, command }`, or null where they can't be listed. */
export async function listProcesses({ platform = process.platform, proc = "/proc", run = execute } = {}) {
  if (platform === "darwin") {
    return (await run("/bin/ps", ["-axww", "-o", "pid=,command="])).split("\n").map((line) => /^\s*(\d+)\s+(.*)$/u.exec(line)).filter(Boolean)
      .map(([, pid, command]) => ({ pid: Number(pid), command }))
  }
  if (platform !== "linux") return null
  const pids = (await namesIn(proc)).filter((name) => /^\d+$/u.test(name))
  const processes = await Promise.all(pids.map(async (pid) => ({ pid: Number(pid), command: (await readFile(path.join(proc, pid, "cmdline"), "utf8").catch(() => "")).replaceAll("\0", " ") })))
  return processes.length === 0 ? null : processes
}

/** The environment of process `pid` as text; empty when it can't be read. */
export async function readEnvironment(pid, { platform = process.platform, proc = "/proc", run = execute } = {}) {
  try {
    if (platform === "darwin") return await run("/bin/ps", ["-Eww", "-o", "command=", "-p", String(pid)])
    return (await readFile(path.join(proc, String(pid), "environ"), "utf8")).replaceAll("\0", " ")
  } catch {
    return ""
  }
}

// Whether an unmarked process could be a Desk server.
async function mayBeServer({ pid, command }, environment) {
  if (LAUNCHER.test(command)) {
    const env = await environment(pid)
    return !/\sPATH=/u.test(` ${env}`) || /\sDESK_MCP_IDLE_MS=\s*0/u.test(` ${env}`)
  }
  if (!SERVER.test(command)) return false
  const folder = SERVER_FOLDER.exec(command)?.[1]
  if (folder === undefined || !existsSync(folder)) return true
  try {
    return JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")).name === "@ourostack/desk-mcp"
  } catch (error) {
    return error.code !== "ENOENT"
  }
}

/** Removes the copies nothing uses, from the cache that holds `mirrorPath`, the copy this session runs. Resolves with `{ removed }`. */
export async function removeOldRuntimes({ mirrorPath, list = listProcesses, environment = readEnvironment, isAlive = processIsAlive, startOf = readProcessStart, now = Date.now }) {
  const ownPack = path.resolve(mirrorPath, "..", "..")
  if (!HASH.test(path.basename(mirrorPath)) || !HASH.test(path.basename(ownPack))) return { removed: 0 }
  const cache = path.resolve(ownPack, "..", "..", "..")
  const marks = path.join(cache, "in-use")
  ownStart = await startOf(process.pid) ?? ""
  for (const hash of [undefined, path.basename(mirrorPath)]) markInUse(ownPack, hash)

  // Drops the marks of processes that ended. Resolves with the hashes running commands name and whether a server without marks may be up; null when that can't be known.
  const look = async () => {
    const known = new Set()
    for (const name of await namesIn(marks)) {
      const pid = Number(MARK.exec(name)?.[1])
      if (!pid) continue
      const file = path.join(marks, name)
      const [recorded, current] = [await readFile(file, "utf8").catch(() => ""), await startOf(pid)]
      if (!isAlive(pid) || (recorded !== "" && current !== null && recorded !== current)) await rm(file, { force: true })
      else if (recorded !== "" && recorded === current) known.add(pid)
    }
    const processes = await list()
    if (processes === null) return null
    const named = new Set(processes.flatMap(({ command }) => [...command.matchAll(NAMED_COPY)].map(([, hash]) => hash)))
    let unknownServer = false
    for (const entry of processes) unknownServer ||= !known.has(entry.pid) && await mayBeServer(entry, environment)
    return { named, unknownServer }
  }
  const isMarked = (hash) => readdirSync(marks).some((name) => name.endsWith(`-${hash}`))
  const isFree = (seen, { hash, leavesMarks }) => seen !== null && !isMarked(hash) && !seen.named.has(hash) && (leavesMarks || !seen.unknownServer)
  const unused = (dir) => statSync(dir).mtimeMs < now() - UNUSED_MS

  let removed = 0
  // Moves each one aside, looks again, and only then deletes it or puts it back.
  const clear = async (candidates) => {
    if (candidates.length === 0) return
    const seen = await look()
    const moved = []
    for (const candidate of candidates) {
      const aside = `${candidate.dir}.old-${process.pid}`
      try {
        if (!isFree(seen, candidate) || !unused(candidate.dir)) continue
        utimesSync(candidate.dir, new Date(), new Date())
        renameSync(candidate.dir, aside)
        moved.push({ ...candidate, aside })
      } catch {
        // Another session is cleaning it, or it can't be moved: the next session tries again.
      }
    }
    if (moved.length === 0) return
    const again = await look().catch(() => null)
    for (const candidate of moved) {
      if (!isFree(again, candidate)) {
        try {
          renameSync(candidate.aside, candidate.dir)
          continue
        } catch {
          // Its server has already unpacked it again.
        }
      }
      await rm(candidate.aside, { recursive: true, force: true }).then(() => { removed += 1 }, () => {})
    }
  }

  const packs = []
  for (const version of await namesIn(cache)) {
    for (const target of await namesIn(path.join(cache, version))) {
      const dir = path.join(cache, version, target)
      for (const name of await namesIn(dir)) {
        if (HASH.test(name)) packs.push({ dir: path.join(dir, name), hash: packKey(path.join(dir, name)), leavesMarks: false })
        else await removeLeftBeside(path.join(dir, name), unused)
      }
    }
  }
  const copies = []
  for (const pack of packs) {
    for (const name of await namesIn(path.join(pack.dir, "source-mirror"))) {
      const dir = path.join(pack.dir, "source-mirror", name)
      if (HASH.test(name)) copies.push({ dir, hash: name, leavesMarks: existsSync(path.join(dir, "src", "runtime", "old-runtimes.js")) })
      else await removeLeftBeside(dir, unused)
    }
  }
  await clear(copies)
  const copiesRemoved = removed
  const empty = []
  for (const pack of packs) if ((await namesIn(path.join(pack.dir, "source-mirror"))).length === 0) empty.push(pack)
  await clear(empty)
  return { removed: copiesRemoved }
}

async function removeLeftBeside(dir, unused) {
  try {
    if (LEFT_BESIDE.test(path.basename(dir)) && unused(dir)) await rm(dir, { recursive: true, force: true })
  } catch {
    // Gone already, or not removable: the next session tries again.
  }
}
