// Removes the folders of finished work, unless something is only there. `serve` starts this file as a process of its own, so it waits for none of it.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs"
import * as path from "node:path"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import { LOCATION_VARIABLES } from "../desk/unpushed-work.js"
import { readStates, writeStates } from "./poll-state.js"
import { cardName, noteFile, openDesk, readRefs, runGit, workHome } from "./work-ready.js"

// Windows may name a folder in two ways, and a clone taken for somebody else's would go unchecked.
const real = realpathSync.native
const LATER = "its remote can't be read now"
const within = (root, file) => !/^\.\.(?:[\\/]|$)/u.test(path.relative(root, file)) && !path.isAbsolute(path.relative(root, file))

/** Every repository in `dir`: the folders with a `.git`, and the bare ones, which may have checkouts in them. */
function repositories(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  const has = (name) => entries.some((entry) => entry.name === name)
  return [...(has(".git") || (has("HEAD") && has("objects") && has("refs")) ? [dir] : []), ...entries.filter((entry) => entry.isDirectory() && entry.name !== ".git").flatMap(({ name }) => repositories(path.join(dir, name)))]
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
    // Without the ceiling, Git takes a repository above a damaged one for it.
    const git = (args, input) => {
      const done = runGit(["-C", dir, ...args], { env: { ...clean, GIT_CEILING_DIRECTORIES: path.dirname(dir) }, thing: dir, allowFailure: true, timeout: 60_000, input })
      return done.status === 0 ? done.stdout.trim() : null
    }
    const lines = (text) => text.split("\n").filter(Boolean)
    const bare = git(["rev-parse", "--is-bare-repository"])
    const changed = bare === "true" ? "" : git(["status", "--porcelain", "--untracked-files=normal"])
    const [gitDir, common] = lines(git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]) ?? "")
    const names = git(["remote"])
    if (changed === null || !common || names === null) return `${name} can't be read by Git`
    if (changed) return `${name} has uncommitted changes`
    // These may hold uncommitted changes that Git put aside and shows nowhere.
    if (["rebase-merge", "rebase-apply", "MERGE_AUTOSTASH"].some((file) => existsSync(path.join(gitDir, file)))) return `${name} has a rebase or merge that stopped`
    // A worktree of a clone elsewhere leaves that clone's branches and stashes where they are.
    const own = inside(real(common))
    const listed = own ? git(["worktree", "list", "--porcelain"]) : ""
    if (listed === null) return `${name} can't be read by Git`
    const trees = lines(listed).filter((line) => line.startsWith("worktree ")).map((line) => path.resolve(line.slice(9)))
    const away = trees.find((tree) => existsSync(tree) && !inside(real(tree)))
    if (away) return `${name} has a worktree at ${away}`
    // Stashes, tags and every worktree's HEAD too.
    const tips = own ? ["--exclude=refs/remotes/*", "--all"] : ["HEAD"]
    const there = lines(names).map((remote) => {
      const url = git(["remote", "get-url", remote])
      if (!remotes.has(url)) remotes.set(url, git(["ls-remote", remote]))
      return remotes.get(url)
    })
    if (there.includes(null)) return LATER
    const not = there.flatMap(lines).map((line) => `^${line.split("\t")[0]}\n`).join("")
    const count = () => git(["rev-list", "--count", "--ignore-missing", "--stdin", ...tips], not)
    let left = count()
    // A main that has moved on since isn't known here, and neither is that it has the old one in it.
    if (left > 0) {
      for (const remote of lines(names)) git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", remote, "HEAD"])
      left = count()
    }
    if (left === null) return `${name} can't be read by Git`
    if (left !== "0") return `${name} has commits or stashed changes that are on no remote: ${left}`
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
  const places = (stdout ?? "").split("\n").filter((line) => line.startsWith("n/"))
  if (error || places.length === 0) return "lsof couldn't say whether a process works in it"
  const root = real(folder)
  return places.some((line) => within(root, line.slice(1))) ? "a process still works in it" : null
}

/** One pass over this machine's folders, except those of `open` work. What can't be read now stays for the next one. */
async function tidyFolders({ config, env, open, log }) {
  const home = workHome(env)
  const clear = (dir) => {
    // Some tools store folders nobody may write to, such as Go's modules. Files stay as they are: a clone may share them with another one.
    if (process.platform !== "win32") spawnSync("find", [dir, "-type", "d", "!", "-perm", "-700", "-exec", "chmod", "u+rwx", "{}", ";"], { env, stdio: "ignore", windowsHide: true })
    try { rmSync(dir, { recursive: true, force: true }) } catch (error) { return error.message }
  }
  for (const name of readdirSync(home)) if (name.startsWith("gone-card-")) clear(path.join(home, name))
  const remotes = new Map()
  for (const name of readdirSync(home)) {
    // Lets this process hear that `serve` has ended.
    await new Promise((go) => setImmediate(go))
    const { id, kept } = /^card-[0-9a-f]{12}\.json$/u.test(name) ? readStates(path.join(home, name)) : {}
    const folder = path.join(home, path.parse(name).name)
    if (!id || open.has(id) || !existsSync(folder)) continue
    let stays
    try {
      const end = await endOf(id, config, env).catch(() => null)
      if (!end) continue
      stays = onlyIn(folder, env, remotes) ?? usedBy(folder, env)
      if (!stays) {
        const gone = path.join(home, `gone-${cardName(id)}`)
        renameSync(folder, gone)
        rmSync(noteFile(env, id), { force: true })
        log(`removed the folder of ${id}, which is ${end}`)
        const left = clear(gone)
        if (left) log(`couldn't remove all of ${gone}: ${left}`)
        continue
      }
    } catch (error) { stays = error.message }
    if (stays === kept || stays === LATER) continue
    log(`kept the folder of ${id}, though it's finished: ${stays}`)
    writeStates(noteFile(env, id), { ...readStates(noteFile(env, id)), kept: stays })
  }
}

process.once("message", async ({ config, open }) => {
  for (const ended of ["disconnect", "error"]) process.once(ended, () => process.exit())
  await tidyFolders({ config, env: process.env, open: new Set(open), log: (line) => process.send(line) })
  process.disconnect()
})
