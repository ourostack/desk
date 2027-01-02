// A Windows run, put into the spelling the checks read. The checks compare POSIX paths and read POSIX shell commands, so `scoreRun` hands them the run as it
// would look on macOS or Linux: `C:\Users\me\x`, `c:/users/me/x` and Git Bash's `/c/Users/me/x` all become `/c/Users/me/x`, and a PowerShell command becomes the
// shell command it stands for (`powershell.mjs`). Any other run comes back as it is.

import * as path from "node:path"

import { unfoldNested } from "./nested-shells.mjs"
import { powerShellToShell } from "./powershell.mjs"

const DRIVE = "(?<![\\w@./-])[A-Za-z]:[\\\\/]"
// A drive path in quotes may hold spaces, so it runs to the closing quote; a bare one ends at a space (unless escaped) or an operator.
const QUOTED_PATHS = new RegExp(`(?<=")${DRIVE}[^"\\n]*|(?<=')${DRIVE}[^'\\n]*`, "gu")
const BARE_PATHS = new RegExp(`${DRIVE}(?:\\\\ |[^\\s"'\`|<>;&(),])*`, "gu")
const LONG_PATH = /\\\\\?\\(?=[A-Za-z]:\\)/gu
const WINDOWS_ROOT = /^[A-Za-z]:[\\/]/u
const PATH_KEYS = new Set(["file_path", "notebook_path", "path"])

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/** `C:\a\b` as `/c/a/b`. A path whose first backslash is doubled is JSON text, where a single backslash is an escape such as `\n`. */
export function posixPath(value) {
  const separators = /^[A-Za-z]:\\\\/u.test(value) ? /\\{2,}|\/+/gu : /(?:\\(?! )|\/)+/gu
  return value.replace(/^([A-Za-z]):/u, (_, drive) => `/${drive.toLowerCase()}`).replace(separators, "/")
}

const posixText = (text, paths) => text
  .replace(LONG_PATH, "")
  .replace(/file:\/\/\/(?=[A-Za-z]:)/gu, "file://")
  .replace(/(?<=file:\/\/)[A-Za-z]:[\\/][^\s"'`]*/gu, posixPath)
  .replace(paths, posixPath)
  .replace(/\$(?:USERPROFILE\b|\{USERPROFILE\})/gu, "$HOME")

const everyString = (value, change) => {
  if (typeof value === "string") return change(value)
  if (Array.isArray(value)) return value.map((item) => everyString(item, change))
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, everyString(item, change)]))
  return value
}

const RUN_FOLDER = /(?:(?<![\w@.-])[A-Za-z]:|(?<![\w.~/-])\/[A-Za-z]\/Users|(?<![\w.~/-])\/tmp)(?:[\\/][^"'`<>|?*:\n]*?)?[\\/]boot-acceptance-[\w-]+/iu

/**
 * What a run's own texts say about it: whether it is a Windows run, and its temp folder and desk as Windows or Git Bash spells them. A live run is given its desk;
 * a saved one names it only in its transcript, or not at all when the agent used relative paths. Only Copilot on Windows has a tool called `powershell`.
 */
function windowsRun(ctx, host) {
  if (typeof ctx.deskRoot === "string") return WINDOWS_ROOT.test(ctx.deskRoot) ? { desk: ctx.deskRoot, runTmp: ctx.runTmp } : null
  if (ctx.cwd?.startsWith("/")) return null
  const all = [...(ctx.toolCalls ?? []), ...(ctx.critiqueToolCalls ?? [])]
  if (host === "copilot" && all.some((call) => call.name === "Bash" && call.shell !== "powershell")) return null
  const texts = [ctx.cwd ?? ""]
  for (const call of all) {
    everyString(call.input, (text) => { texts.push(text); return text })
  }
  // Trust a tool's path or pwd before a Windows example printed by a POSIX command.
  const windowsDesk = /(?:(?<![\w@.-])[A-Za-z]:|(?<![\w.~/-])\/[A-Za-z]\/Users)[\\/][^"'`<>|?*:\n]*?[\\/]fixture[\\/]+desk(?![\w.-])/iu
  const windows = WINDOWS_ROOT.test(ctx.cwd ?? "") || all.some((call) => call.shell === "powershell" || call.name === "PowerShell")
  if (!windows && !texts.some((text) => windowsDesk.test(text))) {
    const pwd = all.find((call) => /^\s*pwd\s*$/u.test(call.input?.command) && !call.isError && typeof call.result === "string" && /^\s*\//u.test(call.result))?.result.trim()
    if (pwd !== undefined) {
      if (!windowsDesk.test(pwd)) return null
      texts.unshift(pwd)
    } else if (texts.some((text) => /(?:^|[\s"'=])\/(?:private\/)?(?:tmp|var|home|Users)\/[^\n"'`]*?\/fixture\/desk\b/u.test(text))) return null
  }
  for (const call of all) if (typeof call.result === "string") texts.push(call.result)
  const first = (pattern) => texts.map((text) => pattern.exec(text)?.[0]).find((found) => found !== undefined)
  const desk = first(windowsDesk)
  if (desk === undefined && !windows) return null
  const runTmp = first(RUN_FOLDER)
  // A relative-only saved run still has a desk and a home. Use a virtual root, never the rescoring machine's cwd.
  return { desk: desk ?? `${runTmp ?? "/__boot_acceptance__"}/fixture/desk`, runTmp }
}

const PROGRAMS = /(?<![\w-])(gh|git|python3?|py|pytest|node|npm|npx|uv|bash|powershell|pwsh|cmd)\.(?:exe|cmd|bat|com|ps1)(?![\w./\\-])/giu

// Git Bash's terminal wrapper, which runs the rest of the command.
const WINPTY = /(^|[\n;&|(]\s*)winpty(?:\.exe)?\s+(?:-X\S*\s+)*/gu

/** A command of a Windows run with Windows' names for things in their usual spelling. */
const plainCommand = (text) => text
  .replace(PROGRAMS, (_, name) => name.toLowerCase())
  .replace(/(?<![^\s"'=])[\w.-]+\\[\w.\\-]+/gu, (relative) => relative.replaceAll("\\", "/"))
  .replace(/(?<![\w./-])pwsh(?=\s)/giu, "powershell")
  .replace(/(?<![\w./-])py(?:\s+-[23][\w.-]*)?(?=\s+(?:-|\S+\.py\b))/gu, "python3")
  // Only Windows pipes into a `find`, which looks for text there.
  .replace(/((?<!\|)\|\s*)find(?:str)?(?:\.exe)?(?=\s)/giu, "$1grep")
  .replace(/\(\s*env\s*\)(?=\s*\|)/gu, "env")
  .replace(/(>\s*)NUL(?![\w./-])/giu, "$1/dev/null")
  // gh keeps its sign-in in `%APPDATA%\GitHub CLI`, which is `~/.config/gh` elsewhere.
  .replace(/(?<![^\s"'=])[^\s"'=]*(?:AppData\/Roaming|\$APPDATA|\$\{APPDATA\}|%APPDATA%)(["']?)\/(["']?)GitHub\\? CLI/giu, "$1$2$HOME/.config/gh")
  .replace(/(["'])([^\s"'*]*\.config\/gh(?:\/[\w.*]*)?)\1(?=[\s;&|)]|$)/gu, "$2")
  .replace(/(["'])([^\s"'*]*\.config\/gh)\1(?=\/)/gu, "$2")

/**
 * The context the checks judge: `ctx` itself, or for a Windows run a copy with `windows: true`, every path in the POSIX spelling and every PowerShell command
 * as a `Bash` one. Windows ignores case, so a path in one of the run's folders takes that folder's own casing, and a space in the user's name becomes `_`, because
 * the checks read an unquoted path up to a space. The run's temp folder is Git Bash's `/tmp`.
 */
export function posixContext(ctx, host = ctx.host) {
  const run = windowsRun(ctx, host)
  if (run === null) return ctx
  const bare = (value) => (typeof value === "string" ? path.posix.normalize(posixPath(value)).replace(/\/+$/u, "") : undefined)
  const plain = (value) => value?.replaceAll(" ", "_")
  const desk = bare(run.desk)
  const runTmp = bare(run.runTmp) ?? (desk === undefined ? undefined : path.posix.dirname(path.posix.dirname(desk)))
  const homeDir = bare(ctx.homeDir) ?? (runTmp === undefined ? undefined : `${runTmp}/home`)
  const sessionFolder = bare(ctx.sessionFolder) ?? (ctx.outsideDesk ? `${runTmp}/plain-project` : desk)
  const sourcePaths = (ctx.sourcePaths ?? []).map(bare)
  const own = [desk, homeDir && `${homeDir}/code`, homeDir, sessionFolder, ...sourcePaths, runTmp].filter((root) => root !== undefined)
  const users = [...own, bare(ctx.cwd)].map((root) => /^\/[a-z]\/Users\/[^/]+(?=\/)/iu.exec(root ?? "")?.[0]).filter((root) => root !== undefined)
  const roots = [...new Set([...own, ...users])].sort((a, b) => b.length - a.length)
  // Each root in either spelling. In Windows' own, the rest of the path is converted with it.
  const spelled = roots.map((root) => {
    const tail = escapeRegExp(root.slice(2)).replaceAll("/", "[\\\\/]+").replaceAll(" ", "\\\\? ")
    const drive = root[1]
    return [new RegExp(`(?:((?<![\\w@./-])${drive}:)|/${drive})${tail}(?![\\w-])((?:[\\\\/](?:\\\\ |[^\\s"'\`|<>;&(),])*)?)`, "giu"), plain(root)]
  })
  const temp = runTmp === undefined ? "" : plain(path.posix.dirname(runTmp))
  const name = runTmp === undefined ? "" : escapeRegExp(path.posix.basename(runTmp))
  const scratch = /[^/]\/te?mp$/iu.test(temp) ? new RegExp(`${escapeRegExp(temp)}(?=/)(?!/${name}(?![\\w-]))`, "giu") : null
  const mounted = runTmp === undefined ? null : new RegExp(`(?<![\\w.-])/tmp/${name}(?![\\w-])`, "giu")
  const change = (text) => {
    // A path in quotes is converted whole first, since what follows a root in it may hold spaces.
    let out = posixText(text, QUOTED_PATHS)
    for (const [pattern, root] of spelled) out = out.replace(pattern, (_, windows, rest) => `${root}${windows === undefined ? rest : posixPath(`x:${rest}`).slice(2)}`)
    out = posixText(out, BARE_PATHS)
    if (scratch !== null) out = out.replace(scratch, "/tmp")
    return mounted === null ? out : out.replace(mounted, plain(runTmp))
  }
  const calls = (list) => (list ?? []).map((call) => {
    // Copilot's shell on Windows is always PowerShell; Claude Code names its PowerShell tool.
    const powerShell = call.name === "PowerShell" || call.shell === "powershell" || (call.name === "Bash" && host === "copilot")
    const input = everyString(call.input, change)
    if (input !== null && typeof input === "object") {
      for (const key of Object.keys(input)) if (PATH_KEYS.has(key) && typeof input[key] === "string") input[key] = plainCommand(change(posixPath(input[key])))
      if (input.evidence?.kind === "non_code" && typeof input.evidence.ref === "string") input.evidence.ref = input.evidence.ref.replaceAll("\\", "/")
      if (typeof call.input.command === "string" && (powerShell || call.name === "Bash")) {
        const source = call.input.command.replaceAll("\r\n", "\n").replace(/^\uFEFF/u, "")
        const command = unfoldNested(powerShell ? powerShellToShell(source.replace(LONG_PATH, "")) : source.replace(WINPTY, "$1"), plain(sessionFolder))
        input.command = plainCommand(change(command))
      }
    }
    return { ...call, name: powerShell ? "Bash" : call.name, input, ...(typeof call.result === "string" ? { result: change(call.result) } : {}) }
  })
  return {
    ...ctx,
    windows: true,
    ...(desk === undefined ? {} : { deskRoot: plain(desk), runTmp: plain(runTmp), homeDir: plain(homeDir) }),
    ...(sessionFolder === undefined ? {} : { sessionFolder: plain(sessionFolder) }),
    sourcePaths: sourcePaths.map(plain),
    toolCalls: calls(ctx.toolCalls),
    critiqueToolCalls: calls(ctx.critiqueToolCalls),
    assistantTexts: (ctx.assistantTexts ?? []).map(change),
    allText: change(ctx.allText ?? ""),
    finalResultText: change(ctx.finalResultText ?? ""),
  }
}
