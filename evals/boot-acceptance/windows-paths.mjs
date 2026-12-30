// A Windows run, put into the spelling the checks read. The checks compare POSIX paths and read POSIX shell commands, so `scoreRun` hands them the run as it
// would look on macOS or Linux: `C:\Users\me\x`, `c:/users/me/x` and Git Bash's `/c/Users/me/x` all become `/c/Users/me/x`, and a PowerShell command becomes the
// shell command it stands for (`powerShellToShell`). Any other run comes back as it is.

import * as path from "node:path"

import { powerShellToShell } from "./shell.mjs"

const DRIVE = "(?<![\\w@./-])[A-Za-z]:[\\\\/]"
// A drive path in quotes may hold spaces, so it runs to the closing quote; a bare one ends at a space (unless escaped) or an operator.
const DRIVE_PATHS = new RegExp(`(?<=")${DRIVE}[^"\\n]*|(?<=')${DRIVE}[^'\\n]*|${DRIVE}(?:\\\\ |[^\\s"'\`|<>;&(),])*`, "gu")
const WINDOWS_ROOT = /^[A-Za-z]:[\\/]/u
const PATH_KEYS = new Set(["file_path", "notebook_path", "path"])

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/** `C:\a\b` as `/c/a/b`. A path whose first backslash is doubled is JSON text, where a single backslash is an escape such as `\n`. */
export function posixPath(value) {
  const separators = /^[A-Za-z]:\\\\/u.test(value) ? /\\{2,}|\/+/gu : /(?:\\(?! )|\/)+/gu
  return value.replace(/^([A-Za-z]):/u, (_, drive) => `/${drive.toLowerCase()}`).replace(separators, "/")
}

const posixText = (text) => text
  .replace(/\\\\\?\\(?=[A-Za-z]:\\)/gu, "")
  .replace(/file:\/\/\/(?=[A-Za-z]:)/gu, "file://")
  .replace(/(?<=file:\/\/)[A-Za-z]:[\\/][^\s"'`]*/gu, posixPath)
  .replace(DRIVE_PATHS, posixPath)
  .replace(/\$(?:USERPROFILE\b|\{USERPROFILE\})/gu, "$HOME")

const everyString = (value, change) => {
  if (typeof value === "string") return change(value)
  if (Array.isArray(value)) return value.map((item) => everyString(item, change))
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, everyString(item, change)]))
  return value
}

/** The fixture desk of a Windows run, as its own system spells it, or null for any other run. A saved run names it only in its transcript. */
function windowsDesk(ctx) {
  if (typeof ctx.deskRoot === "string") return WINDOWS_ROOT.test(ctx.deskRoot) ? ctx.deskRoot : null
  const texts = [ctx.cwd ?? ""]
  for (const call of [...(ctx.toolCalls ?? []), ...(ctx.critiqueToolCalls ?? [])]) {
    everyString(call.input, (text) => { texts.push(text); return text })
    if (typeof call.result === "string") texts.push(call.result)
  }
  for (const text of texts) {
    const found = /(?:(?<![\w@.-])[A-Za-z]:|(?<![\w.~/-])\/[A-Za-z]\/Users)[\\/][^"'`<>|?*:\n]*?[\\/]fixture[\\/]+desk(?![\w.-])/iu.exec(text)
    if (found !== null) return found[0]
  }
  return null
}

/**
 * The context the checks judge: `ctx` itself, or for a Windows run a copy with `windows: true`, every path in the POSIX spelling and every PowerShell command
 * as a `Bash` one. Windows ignores case, so a path in one of the run's folders takes that folder's own casing. The run's temp folder is Git Bash's `/tmp`.
 */
export function posixContext(ctx, host = ctx.host) {
  const desk = windowsDesk(ctx)
  if (desk === null) return ctx
  const folder = (value) => (typeof value === "string" ? path.posix.normalize(posixPath(value)).replace(/\/+$/u, "") : undefined)
  const deskRoot = folder(desk)
  const runTmp = folder(ctx.runTmp) ?? path.posix.dirname(path.posix.dirname(deskRoot))
  const homeDir = folder(ctx.homeDir) ?? `${runTmp}/home`
  const sessionFolder = folder(ctx.sessionFolder)
  const sourcePaths = (ctx.sourcePaths ?? []).map(folder)
  const roots = [...new Set([deskRoot, `${homeDir}/code`, homeDir, sessionFolder, ...sourcePaths, runTmp])].filter((root) => root !== undefined).sort((a, b) => b.length - a.length)
  const spelled = roots.map((root) => [new RegExp(`${escapeRegExp(root).replaceAll(" ", "\\\\? ")}(?![\\w-])`, "giu"), root])
  const temp = path.posix.dirname(runTmp)
  const scratch = /te?mp$/iu.test(temp) ? new RegExp(`${escapeRegExp(temp)}(?=/)(?!/${escapeRegExp(path.posix.basename(runTmp))}(?![\\w-]))`, "giu") : null
  const change = (text) => {
    let out = posixText(text)
    for (const [pattern, root] of spelled) out = out.replace(pattern, (found) => (found.includes("\\ ") ? root.replaceAll(" ", "\\ ") : root))
    return scratch === null ? out : out.replace(scratch, "/tmp")
  }
  const calls = (list) => (list ?? []).map((call) => {
    // Copilot's shell on Windows is always PowerShell; Claude Code names its PowerShell tool.
    const powerShell = call.name === "PowerShell" || (call.name === "Bash" && host === "copilot")
    const input = everyString(call.input, change)
    if (input !== null && typeof input === "object") {
      for (const key of Object.keys(input)) if (PATH_KEYS.has(key) && typeof input[key] === "string") input[key] = change(posixPath(input[key]))
      if (powerShell && typeof call.input.command === "string") input.command = change(powerShellToShell(call.input.command))
    }
    return { ...call, name: powerShell ? "Bash" : call.name, input, ...(typeof call.result === "string" ? { result: change(call.result) } : {}) }
  })
  return {
    ...ctx,
    windows: true,
    deskRoot,
    runTmp,
    homeDir,
    ...(sessionFolder === undefined ? {} : { sessionFolder }),
    sourcePaths,
    toolCalls: calls(ctx.toolCalls),
    critiqueToolCalls: calls(ctx.critiqueToolCalls),
    assistantTexts: (ctx.assistantTexts ?? []).map(change),
    allText: change(ctx.allText ?? ""),
    finalResultText: change(ctx.finalResultText ?? ""),
  }
}
