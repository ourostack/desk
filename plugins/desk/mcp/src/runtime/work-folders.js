// Removes the folders of finished work, unless something is only there. `serve` starts this file as a process of its own, so it waits for none of it.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs"
import * as path from "node:path"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import { LOCATION_VARIABLES } from "../desk/unpushed-work.js"
import { readStates, writeStates } from "./poll-state.js"
import { cardName, gh, noteFile, openDesk, readRefs, runGit, workHome } from "./work-ready.js"

// Windows may name a folder in two ways, and a clone taken for somebody else's would go unchecked.
const real = realpathSync.native
const FINISHED = ["done", "cancelled", "closed", "merged"]
export const LATER = "its remote can't be read now"
const GITHUB = /(?:^|[/@])github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/iu
const within = (root, file) => !/^\.\.(?:[\\/]|$)/u.test(path.relative(root, file)) && !path.isAbsolute(path.relative(root, file))

/** Every repository in `dir`: the folders with a `.git`, and the bare ones, which may have checkouts in them. */
function repositories(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  const has = (name) => entries.some((entry) => entry.name === name)
  return [...(has(".git") || (has("HEAD") && has("objects") && has("refs")) ? [dir] : []), ...entries.filter((entry) => entry.isDirectory() && entry.name !== ".git").flatMap(({ name }) => repositories(path.join(dir, name)))]
}

/** What is only in `folder`, in words, or null; throws for what Git can't read. `remotes` keeps what each address answered, so many folders ask it once. */
export async function onlyIn(folder, env, remotes) {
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
      if (done.status !== 0) throw new AxError({ code: "work-folder-unreadable", exit: 1, thing: name, problem: "it can't be read by Git", fix: `see what git -C ${dir} status says, or delete the folder if nobody needs what is in it` })
      return done.stdout.trim()
    }
    const ask = (...args) => { try { return git(args) } catch { return null } }
    const lines = (text) => text.split("\n").filter(Boolean)
    const bare = git(["rev-parse", "--is-bare-repository"])
    const changed = bare === "true" ? "" : git(["status", "--porcelain", "--untracked-files=normal"])
    const [gitDir, common] = lines(git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]))
    const names = git(["remote"])
    if (changed) return `${name} has uncommitted changes`
    // These may hold uncommitted changes that Git put aside and shows nowhere.
    if (["rebase-merge", "rebase-apply", "MERGE_AUTOSTASH"].some((file) => existsSync(path.join(gitDir, file)))) return `${name} has a rebase or merge that stopped`
    // A worktree of a clone elsewhere leaves that clone's branches and stashes where they are.
    const own = inside(real(common))
    const trees = lines(own ? git(["worktree", "list", "--porcelain"]) : "").filter((line) => line.startsWith("worktree ")).map((line) => path.resolve(line.slice(9)))
    const away = trees.find((tree) => existsSync(tree) && !inside(real(tree)))
    if (away) return `${name} has a worktree at ${away}`
    // Stashes, tags and every worktree's HEAD too.
    const tips = own ? ["--exclude=refs/remotes/*", "--all"] : ["HEAD"]
    const there = lines(names).map((remote) => {
      const url = git(["remote", "get-url", remote])
      if (!remotes.has(url)) remotes.set(url, ask("ls-remote", remote))
      return remotes.get(url)
    })
    if (there.includes(null)) return LATER
    const not = there.flatMap(lines).map((line) => `^${line.split("\t")[0]}\n`).join("")
    const list = (how) => git(["rev-list", how, "--ignore-missing", "--stdin", ...tips], not)
    // A main that has moved on since isn't known here, and neither is that it has the old one in it.
    // Only brings commits in: without the empty refmap, a clone's own fetch rules could overwrite a branch.
    const fetch = (remote, ref) => ask("fetch", "-q", "--no-tags", "--no-write-fetch-head", "--refmap=", remote, ref)
    if (list("-1")) for (const remote of lines(names)) fetch(remote, "HEAD")
    // Nor is the newest commit of a pull request that went on elsewhere. GitHub keeps those for good, also without their branch.
    for (let last, newest; (newest = list("-1")) && newest !== last; last = newest) {
      for (const remote of lines(names)) {
        const repo = GITHUB.exec(ask("config", "--get", `remote.${remote}.url`))?.[1]
        const pulls = repo ? await gh([`repos/${repo}/commits/${newest}/pulls`], env).catch(() => []) : []
        for (const { number } of pulls) fetch(remote, `refs/pull/${number}/head`)
      }
    }
    const left = list("--count")
    if (left !== "0") return `${name} has commits or stashed changes that are on no remote: ${left}`
  }
  return null
}

/** The state of a card, an issue or a pull request, or nothing when nobody can tell. */
async function stateOf(id, config, env) {
  if (id.includes("#")) {
    return (await readRefs([id], env)).get(id)?.state.toLowerCase()
  }
  const desk = config.desks.find(({ name }) => id.startsWith(`${name}/`))
  if (!desk) return null
  const { read } = openDesk(desk, env)
  const slug = path.posix.basename(id)
  const track = path.posix.dirname(id.slice(desk.name.length + 1))
  const archived = path.posix.join(path.posix.dirname(track), "_archive", path.posix.basename(track))
  for (const dir of [track, `${track}/_archive`, archived, `${archived}/_archive`]) {
    const text = read(`${dir}/${slug}/task.md`)
    if (text !== null) return parseFrontmatterLite(text).data.status
  }
  return null
}

/** Who still works in `folder`, in words, or null. */
export function usedBy(folder, env) {
  /* istanbul ignore next -- Windows only, where a folder in use can't be renamed, and coverage is measured on Linux */
  if (process.platform === "win32") return null
  const { stdout, error } = spawnSync("lsof", ["-w", "-d", "cwd", "-Fn"], { env: { ...env, PATH: `${env.PATH}:/usr/sbin` }, encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28, windowsHide: true })
  const places = String(stdout).split("\n").filter((line) => line.startsWith("n/"))
  if (error || places.length === 0) return "lsof couldn't say whether a process works in it"
  const root = real(folder)
  return places.some((line) => within(root, line.slice(1))) ? "a process still works in it" : null
}

/** One pass over this machine's folders, except those of `open` work. What can't be read now stays for the next one. */
async function tidyFolders({ config, env, open, log }) {
  const home = workHome(env)
  const clear = (dir) => {
    // Some tools store folders nobody may write to, such as Go's modules. Files stay as they are: a clone may share them with another one.
    /* istanbul ignore else -- Windows only, and coverage is measured on Linux */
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
      const end = await stateOf(id, config, env).catch(() => null)
      if (!FINISHED.includes(end)) continue
      stays = await onlyIn(folder, env, remotes) ?? usedBy(folder, env)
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

if (process.argv[2] === "tidy") process.once("message", async ({ config, open }) => {
  for (const ended of ["disconnect", "error"]) process.once(ended, () => process.exit())
  await tidyFolders({ config, env: process.env, open: new Set(open), log: (line) => process.send(line) })
  process.disconnect()
})
