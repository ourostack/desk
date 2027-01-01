// A worker that was replaced may wake up in the middle of a `git push`, or push again. So Git runs this file before every push of an agent:
// it notes the branch on the desk, as `refs/pushes/<seat>/<worker>/<branch>`, and only then looks whether the seat is still this worker's.
// An issue's note is in the issue's own repository, and its claim takes the seat's place, because not every machine has a desk.
// Whoever takes the seat puts an empty commit on every noted branch before its own agent starts. A push that looked before that is refused
// by Git, because it names what the branch was when it began, and one that looks later is refused here.
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { normalizeRemote } from "../factory/binding.js"
import { LOCATION_VARIABLES } from "../desk/unpushed-work.js"
import { EMPTY_TREE, hashOf, readSeats } from "./seats.js"
import { spawnGitAsync } from "./spawn-git-async.js"
import { openDesk, openRefs, runGit, saidBy } from "./work-ready.js"

const SCRIPT = fileURLToPath(import.meta.url)
const HERE = "desk-work is here"
const notesOf = (seat) => `refs/pushes/${hashOf(seat)}`
const notesBy = (seat, worker) => `${notesOf(seat)}/${hashOf(worker).slice(0, 12)}`
// How `gh ouro-pr status` says who has a claim, on an issue and on a pull request, or that it's closed. What follows that line can be anybody's words.
const CLAIM = /^(?:free |closed |ouro-pr: \S+ (?:has merged|closed without merging)\.$|(?:claimed|lapsed) (\S+) since|ouro-pr: (?:nobody has #|#\d+ is claimed by (\S+) since|the claim on #\d+ by (\S+) since))/mu
const linesOf = (text) => text.split("\n").filter(Boolean).map((line) => line.split(/\s/u))

/** The environment an agent of `worker` gets, so that Git runs this file before its pushes. A Git before 2.54 would leave it out without a word. */
export function watchPushes({ seat, worker, home, holder, log, desks, git, env }) {
  const folders = isFolder(placeOf(git(["ls-remote", "--get-url", "origin"]).stdout.trim()))
  const said = JSON.stringify({ seat, worker, home, holder, log, folders, desks: desks.map(({ repo, branch }) => ({ repo, branch })) })
  // Git runs it with a shell, on Windows too.
  const command = [process.execPath, SCRIPT, "-"].map((arg) => `'${arg.replaceAll("'", String.raw`'\''`)}'`).join(" ")
  const count = Number(env.GIT_CONFIG_COUNT) || 0
  const more = { DESK_WORK_PUSH: said, GIT_CONFIG_COUNT: String(count + 2), [`GIT_CONFIG_KEY_${count}`]: "hook.desk-work.event", [`GIT_CONFIG_VALUE_${count}`]: "pre-push", [`GIT_CONFIG_KEY_${count + 1}`]: "hook.desk-work.command", [`GIT_CONFIG_VALUE_${count + 1}`]: command }
  const probe = git(["hook", "run", "pre-push"], { allowFailure: true, extra: more })
  // A hook's output arrives on the error stream.
  if (!`${probe.stdout}${probe.stderr}`.includes(HERE)) throw new AxError({ code: "work-git-old", exit: 1, thing: seat, problem: `its agent can't start, because ${git(["--version"]).stdout.trim()} doesn't run the hook that holds back a replaced worker's pushes`, fix: "install Git 2.54 or newer on this machine" })
  return { ...env, ...more }
}

/** Takes away what `worker` noted. Once everything it started has ended, none of its pushes is on its way. */
export function forgetPushes({ seat, worker, git }) {
  const names = linesOf(git(["ls-remote", "origin", `${notesBy(seat, worker)}/*`]).stdout).map(([, name]) => `:${name}`)
  if (names.length > 0) git(["push", "-q", "--no-verify", "origin", ...names])
}

export const pendingPushes = ({ seat, git }) => linesOf(git(["ls-remote", "origin", `${notesOf(seat)}/*`]).stdout)

/** Puts an empty commit on each branch that workers before noted for `seat`, and takes each note away after that. `check` throws once the seat is somebody else's. Returns how many there were. */
export function overtakePushes({ seat, home, desks, git, env, say, check }, notes = pendingPushes({ seat, git })) {
  const kept = home ?? desks[0].repo
  if (notes.length > 0) git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", ...notes.map(([, name]) => name)])
  for (const [sha, name] of notes) {
    const note = { repo: home, ...JSON.parse(git(["log", "-1", "--format=%s", sha]).stdout) }
    try { handOver(note, { env, say, check }) } catch (error) {
      if (error.shape?.code !== "work-desk-unreadable") throw error
      throw new AxError({ code: "work-branch-unreachable", exit: 1, thing: seat, problem: `no empty commit could be put on ${note.branch} in ${note.repo}, which holds back a push that the worker before had on its way: ${error.shape.problem}`, fix: `see that this machine can push there, then it is tried again. If nobody can push there, take the note away with git push ${kept} :${name}` })
    }
    git(["push", "-q", "--no-verify", `--force-with-lease=${name}:${sha}`, "origin", `:${name}`], { allowFailure: true })
  }
  return notes.length
}

function handOver({ repo, branch, fresh }, { env, say, check }) {
  if (isFolder(repo) && !existsSync(repo)) return say(`no empty commit on ${branch} in ${repo}, because this machine has no such folder`)
  const ref = `refs/heads/${branch}`
  const dir = mkdtempSync(path.join(os.tmpdir(), "desk-push-"))
  const git = (...args) => runGit(["-C", dir, "-c", "user.name=Desk", "-c", "user.email=desk@localhost", ...args], { env, thing: repo, timeout: 5 * 60_000 }).stdout.trim()
  try {
    git("init", "-q")
    const shown = linesOf(git("ls-remote", "--symref", repo, "HEAD", ref))
    if (shown.some(([what, name]) => what === "ref:" && name === ref)) return say(`no empty commit on ${branch} in ${repo}, because it is the default branch`)
    const there = shown.some(([, name]) => name === ref)
    // One the worker before saw and that is gone now was merged or deleted.
    if (!there && !fresh) return
    const from = there ? ref : shown.some(([, name]) => name === "HEAD") && "HEAD"
    // The files aren't needed, but Git can't leave them out when it fetches from a folder.
    if (from) git("fetch", "-q", "--depth=1", ...(isFolder(repo) ? [] : ["--filter=blob:none"]), "--no-tags", repo, from)
    const tip = from && git("rev-parse", "FETCH_HEAD")
    const commit = git("commit-tree", tip ? `${tip}^{tree}` : EMPTY_TREE, ...(tip ? ["-p", tip] : []), "-m", "Hand this branch to its next worker")
    // Only after the branch was read: whoever took the seat since then may have an agent at work there.
    check()
    git("push", "-q", "--no-verify", `--force-with-lease=${ref}:${there ? tip : ""}`, repo, `${commit}:${ref}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Whether it is a folder and not an address. One letter before the colon is a Windows drive. */
const isFolder = (repo) => !/^[^/\\]{2,}:/u.test(repo)
/** One spelling for a repository: no password in an address, and a folder's real path. */
function placeOf(url) {
  const plain = url.replace(/^file:\/\//u, "").replace(/^(https?:\/\/)[^/]*@/iu, "$1")
  if (!isFolder(plain)) return plain
  try { return realpathSync.native(plain) } catch { return path.resolve(plain) }
}

/** Asks `holder` for `who` has the claim, also when it lapsed, or null, and whether the issue or pull request is `closed`. */
export async function holderOf({ holder: [file, ...args], env, signal }) {
  const done = await spawnGitAsync(file, args, { env, timeout: 60_000, signal, windowsHide: true })
  const says = `${done.stdout}\n${done.stderr}`.match(CLAIM)
  // On a pull request it says the claim first, and can then still fail to read how it merges.
  if (!says) throw new AxError({ code: "push-claim-unread", exit: 1, thing: "work", problem: `GitHub couldn't be read: ${saidBy(done)}`, fix: "try again in a minute" })
  return { who: says.slice(1).find(Boolean) ?? null, closed: /closed|merged/u.test(says[0]) }
}

/** Before one push to `url`: notes its branches and looks at the seat. Throws when it can't go on. */
async function beforePush({ seat, worker, home, holder, folders, desks }, url, lines, env) {
  const repo = placeOf(url)
  // A folder on this machine is nobody else's, such as a test's own repository, unless the desk is shared through one too.
  if (isFolder(repo) && !folders) return
  if (desks.some((desk) => normalizeRemote(placeOf(desk.repo)) === normalizeRemote(repo))) return
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { git } = home ? openRefs(home, env) : openDesk(desks[0], env)
      const ref = `refs/seats/${hashOf(seat)}`
      const look = async () => {
        const who = holder ? (await holderOf({ holder, env })).who : readSeats({ git, host: "", env, staleMs: 0, ref }).get(ref)?.record?.session
        if (who !== worker) throw new AxError({ code: "push-replaced", exit: 1, thing: seat, problem: `${who ? `another worker has ${seat} now (${who})` : `nobody has ${seat} now`}, so Desk held this push back`, fix: "stop here and change nothing else" })
      }
      // Looking first keeps a replaced worker from leaving new notes. One that is there stays: an earlier push to that branch may still be on its way.
      await look()
      // The issue's repository can be public, so a branch elsewhere isn't named there. An address can name GitHub in several ways, but always ends the same.
      const noted = !home || repo.replace(/(?:\.git)?\/?$/u, "").split(/[/\\:]/u).slice(-2).join("/").toLowerCase() === seat.split("#")[0].toLowerCase()
      const notes = lines.map((line) => line.slice(-2)).filter(([ref]) => noted && ref.startsWith("refs/heads/")).map(([ref, before]) => {
        const branch = ref.slice("refs/heads/".length)
        const commit = git(["commit-tree", EMPTY_TREE, "-m", JSON.stringify({ ...(home ? {} : { repo }), branch, fresh: /^0+$/u.test(before) })]).stdout.trim()
        return [commit, `${notesBy(seat, worker)}/${hashOf(`${repo} ${branch}`).slice(0, 12)}`]
      })
      if (notes.length > 0) git(["push", "-q", "--no-verify", "--force", "origin", ...notes.map((note) => note.join(":"))])
      return await look()
    } catch (error) {
      if (error.shape?.code === "push-replaced") throw error
      if (attempt === 3) throw new AxError({ code: "push-unchecked", exit: 1, thing: seat, problem: `Desk held this push back, because it can't be seen whether ${seat} is still yours: ${error.shape?.problem ?? error.message}`, fix: "wait a minute, then push again. Your commits are safe" })
      await sleep(2000)
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SCRIPT)) {
  const [said, , url] = process.argv.slice(2)
  if (!url) console.log(HERE)
  else {
    // Git tells a hook where its repository is, which isn't where the desk's clone is.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !LOCATION_VARIABLES.includes(name)))
    // A worker started before the update still passes its settings as the first argument.
    const told = JSON.parse(said === "-" ? env.DESK_WORK_PUSH : said)
    let text = ""
    for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk
    const lines = linesOf(text)
    try { await beforePush(told, url, lines, env) } catch (error) {
      console.error(error.message)
      process.exitCode = 1
      // The agent's own words go with it, and a machine that was only offline must not look like one that was replaced.
      appendFileSync(told.log, `${new Date().toISOString()} ${lines.map((line) => line.at(-2).replace("refs/heads/", "")).join(" ")}: ${error.message.replace(/\s+/gu, " ")}\n`)
    }
  }
}
