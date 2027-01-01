// Removes the folders of finished work, unless something is only there. `serve` starts this file as a worker thread, so it waits for none of it.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs"
import * as path from "node:path"
import { isMainThread, parentPort, workerData } from "node:worker_threads"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import { LOCATION_VARIABLES } from "../desk/unpushed-work.js"
import { readStates, writeStates } from "./poll-state.js"
import { cardName, noteFile, openDesk, readRefs, runGit, workHome } from "./work-ready.js"

// Windows may name a folder in two ways, and a clone taken for somebody else's would go unchecked.
const real = realpathSync.native
const within = (root, file) => !path.relative(root, file).startsWith("..") && !path.isAbsolute(path.relative(root, file))

/** Every repository in `dir`: the folders with a `.git`, and the bare ones. */
function repositories(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  const has = (name) => entries.some((entry) => entry.name === name)
  if (has("HEAD") && has("objects") && has("refs")) return [dir]
  return [...(has(".git") ? [dir] : []), ...entries.filter((entry) => entry.isDirectory() && entry.name !== ".git").flatMap(({ name }) => repositories(path.join(dir, name)))]
}

/** What is only in `folder`, in words, or null. `remotes` keeps what each address answered, so many folders ask it once. */
function onlyIn(folder, env, remotes) {
  // A clone without all its objects would fetch each commit it's asked about and doesn't have.
  const clean = { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" }
  for (const name of LOCATION_VARIABLES) delete clean[name]
  const root = real(folder)
  const inside = (file) => within(root, file)
  for (const dir of repositories(root)) {
    const name = path.relative(root, dir) || "it"
    const git = (args, input) => {
      const done = runGit(["-C", dir, ...args], { env: clean, thing: dir, allowFailure: true, timeout: 60_000, input })
      return done.status === 0 ? done.stdout.trim() : null
    }
    const lines = (text) => text.split("\n").filter(Boolean)
    const bare = git(["rev-parse", "--is-bare-repository"])
    const changed = bare === "true" ? "" : git(["status", "--porcelain"])
    const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"])
    const names = git(["remote"])
    if (changed === null || common === null || names === null) return `${name} can't be read by Git`
    if (changed) return `${name} has uncommitted changes`
    // A worktree of a clone elsewhere leaves that clone's branches and stashes where they are.
    const own = inside(real(common))
    if (own && git(["rev-parse", "-q", "--verify", "refs/stash"])) return `${name} has stashed changes`
    const trees = own ? lines(git(["worktree", "list", "--porcelain"]) ?? "").filter((line) => line.startsWith("worktree ")).map((line) => path.resolve(line.slice(9))) : []
    const away = trees.find((tree) => existsSync(tree) && !inside(real(tree)))
    if (away) return `${name} has a worktree at ${away}`
    const tips = [...(own ? ["--branches"] : []), ...(git(["rev-parse", "-q", "--verify", "HEAD"]) ? ["HEAD"] : [])]
    const there = lines(names).flatMap((remote) => {
      const url = git(["remote", "get-url", remote])
      // One in the same folder goes with it.
      if (!/^[\w+.-]+:/u.test(url) && existsSync(path.resolve(dir, url)) && inside(real(path.resolve(dir, url)))) return []
      if (!remotes.has(url)) remotes.set(url, git(["ls-remote", remote]))
      return [remotes.get(url)]
    })
    if (there.includes(null)) return `${name}'s remote can't be read`
    const left = tips.length === 0 ? "" : git(["rev-list", "--ignore-missing", "--stdin", ...tips], there.flatMap(lines).map((line) => `^${line.split("\t")[0]}\n`).join(""))
    if (left === null) return `${name} can't be read by Git`
    if (left) return `${name} has commits that are on no remote: ${lines(left).length}`
  }
  return null
}

/** What a card or issue ended as, or null while it's open or nobody can tell. */
async function endOf(id, config, env) {
  if (id.includes("#")) {
    const state = (await readRefs([id], env)).get(id)?.state
    return ["CLOSED", "MERGED"].includes(state) ? state.toLowerCase() : null
  }
  const desk = config.desks.find(({ name }) => id.startsWith(`${name}/`))
  if (!desk) return null
  const { read } = openDesk(desk, env)
  const slug = path.posix.basename(id)
  const track = path.posix.dirname(id.slice(desk.name.length + 1))
  const archived = path.posix.join(path.posix.dirname(track), "_archive", path.posix.basename(track))
  for (const dir of [track, `${track}/_archive`, archived, `${archived}/_archive`]) {
    const text = read(`${dir}/${slug}/task.md`)
    if (text === null) continue
    const { status } = parseFrontmatterLite(text).data
    return ["done", "cancelled"].includes(status) ? status : null
  }
  return null
}

/** Who still works in `folder`, in words, or null. */
function usedBy(folder, env) {
  /* istanbul ignore next -- Windows only, where a folder in use can't be renamed, and coverage is measured on Linux */
  if (process.platform === "win32") return null
  const { stdout, error } = spawnSync("lsof", ["-w", "-d", "cwd", "-Fn"], { env: { ...env, PATH: `${env.PATH}:/usr/sbin` }, encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28, windowsHide: true })
  if (error) return `nobody can tell whether a process works in it: ${error.message}`
  const root = real(folder)
  return stdout.split("\n").some((line) => line.startsWith("n/") && within(root, line.slice(1))) ? "a process still works in it" : null
}

/** One pass over this machine's folders, except those of `open` work. What can't be read now stays for the next one. */
export async function tidyFolders({ config, env, open, log }) {
  const home = workHome(env)
  const clear = (dir) => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* the next pass goes on with it */ } }
  for (const name of readdirSync(home)) if (name.startsWith("gone-card-")) clear(path.join(home, name))
  const remotes = new Map()
  for (const name of readdirSync(home)) {
    const { id, kept } = /^card-[0-9a-f]{12}\.json$/u.test(name) ? readStates(path.join(home, name)) : {}
    const folder = path.join(home, path.parse(name).name)
    if (!id || open.has(id) || !existsSync(folder)) continue
    let stays
    try {
      const end = await endOf(id, config, env)
      if (!end) continue
      stays = usedBy(folder, env) ?? onlyIn(folder, env, remotes)
      if (!stays) {
        const gone = path.join(home, `gone-${cardName(id)}`)
        renameSync(folder, gone)
        rmSync(noteFile(env, id), { force: true })
        log(`removed the folder of ${id}, which is ${end}`)
        clear(gone)
        continue
      }
    } catch (error) { stays = error.message }
    if (stays === kept) continue
    log(`kept the folder of ${id}, though it's finished: ${stays}`)
    writeStates(noteFile(env, id), { ...readStates(noteFile(env, id)), kept: stays })
  }
}

if (!isMainThread && workerData?.tidy) await tidyFolders({ ...workerData.tidy, log: (line) => parentPort.postMessage(line) })
