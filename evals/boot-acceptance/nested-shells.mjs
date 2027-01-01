// A command that hands work to PowerShell or `cmd`, with what they run in place of the call. It follows Bash's words, quotes, substitutions and heredocs, so only a
// program that is really run counts: not its name in an argument, a file name or a commit message.

import { envName, powerShellToShell } from "./powershell.mjs"
import { unwrap } from "./shell.mjs"

const SEPARATOR = /^(?:&&|\|\||[;|&()\n])/u
const SHELL = /^(?:.*\/)?(?:sh|bash|zsh|dash|ksh)$/u
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/u
// A variable Bash fills in, kept apart from a `$` that Bash hands on as it is.
const FILLED = /\uE000(\w+)\uE001/gu
const asBash = (value) => value.replace(FILLED, (_, name) => `$${name}`)

/** Where a `$(` whose body starts at `at` ends, by counting brackets as `shell.mjs` does. */
function substitutionEnd(text, at) {
  let depth = 1
  let index = at
  for (; index < text.length && depth > 0; index += 1) depth += text[index] === "(" ? 1 : text[index] === ")" ? -1 : 0
  return depth === 0 ? index - 1 : index
}

/** One word of Bash at `at`: its value and where it ends. */
function readWord(text, at, vars) {
  let value = ""
  let index = at
  let double = false
  while (index < text.length) {
    const rest = text.slice(index, index + 3)
    const char = text[index]
    if (/^\\\r?\n/u.test(rest)) index += rest[1] === "\r" ? 3 : 2
    else if (char === "\\" && (!double || /[$`"\\]/u.test(rest[1] ?? ""))) {
      value += rest[1] ?? ""
      index += 2
    } else if (char === '"') {
      double = !double
      index += 1
    } else if (char === "'" && !double) {
      const close = text.indexOf("'", index + 1)
      value += text.slice(index + 1, close === -1 ? text.length : close)
      index = close === -1 ? text.length : close + 1
    } else if (double && rest.startsWith("$(")) {
      const end = substitutionEnd(text, index + 2)
      value += text.slice(index, end + 1)
      index = end + 1
    } else if (char === "$" && /[\w{]/u.test(rest[1] ?? "")) {
      const found = /^\$(?:(\w+)|\{(\w+)\})/u.exec(text.slice(index, index + 200))
      const name = found?.[1] ?? found?.[2]
      value += name === undefined ? "$" : vars.get(name) ?? `\uE000${name}\uE001`
      index += found?.[0].length ?? 1
    } else if (!double && /[\s;|&()<>]/u.test(char)) break
    else {
      value += char
      index += 1
    }
  }
  return { value, start: at, end: index }
}

/** A heredoc's delimiter at `at` (its `<<`): the word, whether it is quoted, and where it ends. */
function heredocAt(text, at) {
  const lead = /^<<-?[ \t]*/u.exec(text.slice(at, at + 40))[0].length
  const word = readWord(text, at + lead, new Map())
  return { delimiter: asBash(word.value), quoted: /['"\\]/u.test(text.slice(at + lead, word.end)), end: word.end }
}

const startsHeredoc = (text, at) => text.startsWith("<<", at) && text[at + 2] !== "<"

/** Where the heredoc body that starts at `at` ends, its delimiter's line included. */
function bodyEnd(text, at, delimiter) {
  let index = at
  while (index < text.length) {
    const stop = text.indexOf("\n", index)
    const line = text.slice(index, stop === -1 ? text.length : stop)
    index = stop === -1 ? text.length : stop + 1
    if (line.trim() === delimiter) break
  }
  return index
}

/** `text` with the body of every substitution Bash would run changed. */
function changeSubstitutions(text, change, quotes = true) {
  const heredocs = []
  let out = ""
  let double = false
  let index = 0
  const copy = (end) => { out += text.slice(index, end); index = end }
  while (index < text.length) {
    const char = text[index]
    if (quotes && !double && char === "#" && (index === 0 || /[\s;&|()]/u.test(text[index - 1]))) {
      const end = text.indexOf("\n", index)
      index = end === -1 ? text.length : end
    } else if (char === "\\") copy(index + 2)
    else if (char === "'" && quotes && !double) {
      const close = text.indexOf("'", index + 1)
      copy(close === -1 ? text.length : close + 1)
    } else if (char === "\n" && heredocs.length > 0) {
      copy(index + 1)
      for (const { delimiter, quoted } of heredocs.splice(0)) {
        const end = bodyEnd(text, index, delimiter)
        if (quoted) copy(end)
        else {
          out += changeSubstitutions(text.slice(index, end), change, false)
          index = end
        }
      }
    } else if (quotes && !double && startsHeredoc(text, index)) {
      heredocs.push(heredocAt(text, index))
      copy(heredocs.at(-1).end)
    } else if (text.startsWith("$(", index) && text[index + 2] !== "(") {
      const end = substitutionEnd(text, index + 2)
      out += `$(${change(text.slice(index + 2, end))}${text.slice(end, end + 1)}`
      index = end + 1
    } else if (char === "`" && text.includes("`", index + 1)) {
      const end = text.indexOf("`", index + 1)
      out += `\`${change(text.slice(index + 1, end))}\``
      index = end + 1
    } else {
      if (char === '"' && quotes) double = !double
      copy(index + 1)
    }
  }
  return out
}

// PowerShell takes any unambiguous start of a parameter's name; the first one here that fits is the one it means.
const PARAMETERS = ["command", "encodedcommand", "executionpolicy", "file", "windowstyle", "version", "inputformat", "outputformat", "configurationname", "configurationfile", "workingdirectory", "custompipename", "psconsolefile", "settingsfile"]
const SHORT = { ep: "executionpolicy", ec: "encodedcommand", if: "inputformat", of: "outputformat", wd: "workingdirectory" }

/** Words as one line of the shell that gets them, those with a space quoted. */
const line = (words, quote) => (words.length === 1 ? words[0] : words.map((word) => (/\s/u.test(word) && !word.includes(quote) ? `${quote}${word}${quote}` : word)).join(" "))

/** What the arguments of a `powershell` call run, or null when that isn't written there. */
function powerShellScript(args) {
  const rest = [...args]
  while (/^-\w/u.test(rest[0] ?? "")) {
    const name = rest.shift().slice(1).toLowerCase()
    const parameter = SHORT[name] ?? PARAMETERS.find((each) => each.startsWith(name))
    if (parameter === "command") break
    if (parameter === "file") return null
    if (parameter === "encodedcommand") return Buffer.from(rest[0] ?? "", "base64").toString("utf16le")
    if (parameter !== undefined) rest.shift()
  }
  return rest.length === 0 || rest[0] === "-" ? null : line(rest, "'")
    // `$env:X` and `$_` with their `$` left unescaped: Bash empties them, but it is PowerShell's variable the agent asked for.
    .replace(/\uE000env\uE001(?=:\w)/gu, () => "$env")
    .replace(/\uE000_\uE001/gu, () => "$_")
    .replace(FILLED, (_, name) => `\${env:${name}}`)
}

/** What the arguments of a `cmd` call run, or null. */
function cmdScript(args) {
  const flag = args.findIndex((word) => /^\/{1,2}[ck]$/iu.test(word))
  return flag === -1 || flag === args.length - 1 || !args.slice(0, flag).every((word) => /^\/{1,2}[a-z](?::\w+)?$/iu.test(word)) ? null : asBash(line(args.slice(flag + 1), '"'))
}

// `cmd`'s switches, one or several run together, as a word of their own, the slash doubled when Git Bash would take a single one for a path. A `/name` further on in a word is part of a path.
const SWITCHES = /"[^"]*"|(?<=^|\s)(?:\/{1,2}(?:-?[a-z](?::[^\s"/]*)?|exclude:[^\s"]*|compress|off(?:line)?))+(?=\s|$)/giu

/** The condition of a `cmd` `if`, as a test. */
function cmdTest(condition) {
  const [, word, rest] = /^(exist|defined|errorlevel)\s+(.*)$/iu.exec(condition) ?? []
  if (word === undefined) return `[ ${condition.replace(/\s*==\s*|\s+(?:equ|neq|lss|leq|gtr|geq)\s+/iu, " = ")} ]`
  return /^exist$/iu.test(word) ? `[ -e ${rest} ]` : /^defined$/iu.test(word) ? `[ -n "%${rest}%" ]` : `[ $? -ge ${rest} ]`
}

/** A `cmd` command as the shell command it stands for. */
export function cmdToShell(command) {
  const names = { copy: "cp", xcopy: "cp", move: "mv", md: "mkdir", dir: "ls", type: "cat", findstr: "grep" }
  return String(command)
    .replace(/(^|[&|(]\s*|\bdo\s+)(?:call\s+|@\s*)+/giu, "$1")
    .replace(/(^|[&|(]\s*|\bdo\s+)if\s+(?:\/i\s+)?(not\s+)?((?:exist|defined|errorlevel)\s+(?:"[^"]*"|[^\s"()]+)|(?:"[^"]*"|[^\s"()=]+)(?:\s*==\s*|\s+(?:equ|neq|lss|leq|gtr|geq)\s+)(?:"[^"]*"|[^\s"()]+))\s*/giu, (_, lead, not, condition) => `${lead}${cmdTest(condition)} ${not === undefined ? "&&" : "||"} `)
    // The digit before a redirection is its file descriptor.
    .replace(/(^|[&|(]\s*|\bdo\s+)(copy|xcopy|move|md|mkdir|dir|type|findstr)(?=[\s/])((?:"[^"]*"|(?!(?<=\s)\d>)[^"&|<>\n])*)/giu, (_, lead, name, args) => {
      // Switches can stand anywhere; what `findstr /C:` looks for stays, and `mkdir` and `type` have none.
      const text = /^findstr$/iu.test(name) ? args.replace(/(?<=^|\s)\/{1,2}c:/giu, " ") : args
      return `${lead}${names[name.toLowerCase()] ?? name} ${(/^(?:md|mkdir|type)$/iu.test(name) ? text : text.replace(SWITCHES, (found) => (found[0] === '"' ? found : ""))).trim()} `
    })
    .replace(/(^|[&|(]\s*)cd\s+\/d\s/giu, "$1cd ")
    .replaceAll("\\", "/")
    // `cmd` has no single quotes.
    .replace(/"[^"]*"|'/gu, (found) => (found === "'" ? "\\'" : found))
    .replace(/%(\w+)(?::[^%\n]*)?%/gu, (_, name) => envName(name))
    .replace(/(^|[&|(]\s*)set\s+"?(\w+)=([^&|"]*)"?/giu, (_, lead, name, value) => `${lead}${name}="${value.trim()}" `)
    // `set GH` shows every variable whose name starts that way.
    .replace(/(^|[&|(]\s*)set\s+(\w+)/giu, (_, lead, name) => `${lead}env | grep ${["GH_TOKEN", "GITHUB_TOKEN"].some((token) => token.startsWith(name.toUpperCase())) ? "TOKEN" : name}`)
    .replace(/(^|[&|(]\s*)set(?=\s*(?:[&|)]|$))/giu, "$1env")
}

/** `command` with every script it hands to PowerShell or `cmd` in place of the call. A script of several commands becomes a group. */
export function unfoldNested(command, cwd, depth = 0) {
  if (depth > 5) return command
  let directory = cwd
  const inner = (script) => unfoldNested(script, directory, depth + 1)
  const text = changeSubstitutions(String(command), inner)
  const vars = new Map()
  const heredocs = []
  const edits = new Map()
  const stack = []
  const wordAt = (index) => {
    const word = readWord(text, index, vars)
    if (word.value.includes("\uE000PWD\uE001")) {
      word.value = word.value.replaceAll("\uE000PWD\uE001", () => directory)
      edits.set(index, { ...word, by: text.slice(index, word.end).replace(/\$(?:PWD\b|\{PWD\})/gu, () => directory) })
    }
    return word
  }
  let words = []
  const finish = () => {
    const values = words.map((word) => word.value)
    const at = values.length - unwrap(values).length
    const program = (values[at] ?? "").replaceAll("\\", "/")
    const args = values.slice(at + 1)
    const name = /^(?:.*\/)?(powershell|pwsh|cmd)(?:\.exe)?$/iu.exec(program)?.[1].toLowerCase()
    if (values.length > 0 && values.every((value) => ASSIGNMENT.test(value))) {
      for (const value of values) {
        const [, variable, set] = ASSIGNMENT.exec(value)
        // What a command prints isn't known here.
        if (/\$(?![\w{])|`/u.test(set)) vars.delete(variable)
        else vars.set(variable, set)
      }
    } else if (program === "pushd" || program === "cd" || program === "popd") {
      // Translate the location stack once, so Git, writes and clones all see the same cd commands.
      if (program === "pushd") {
        stack.push(directory)
        edits.set(words[at].start, { ...words[at], by: "cd" })
      }
      if (program === "popd") {
        if (stack.length) {
          directory = stack.pop()
          edits.set(words[at].start, { ...words[at], by: `cd "${directory}"` })
        }
      } else if (args[0] !== undefined) {
        const dir = asBash(args[0])
        directory = /^(?:[a-z]:[\\/]|\/|~|\$HOME)/iu.test(dir) ? dir : `${directory}/${dir}`
      }
    } else if (/^(?:.*\/)?git$/iu.test(program) && !program.endsWith("git")) {
      edits.set(words[at].start, { ...words[at], by: "git" })
    } else if (name !== undefined) {
      const script = name === "cmd" ? cmdScript(args) : powerShellScript(args)
      if (script !== null) {
        const shell = inner(name === "cmd" ? cmdToShell(script) : powerShellToShell(script)).trim()
        words.slice(at).forEach(({ start, end }, index) => edits.set(start, { start, end, by: index > 0 ? "" : /[;&|()\n]/u.test(shell) ? `( ${shell} )` : shell }))
      }
    } else if (SHELL.test(program)) {
      const flag = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/u.test(word))
      const script = flag === -1 ? undefined : words[at + flag + 2]
      if (script !== undefined) {
        const before = asBash(script.value)
        const after = inner(before)
        if (after !== before) edits.set(script.start, { start: script.start, end: script.end, by: `'${after.replaceAll("'", "'\\''")}'` })
      }
    }
    words = []
  }
  let index = 0
  while (index < text.length) {
    const near = text.slice(index, index + 3)
    const separator = SEPARATOR.exec(near)
    if (/^(?:[^\S\n]|\\\r?\n)/u.test(near)) index += near[0] === "\\" ? near.indexOf("\n") + 1 : 1
    else if (separator !== null) {
      finish()
      index += separator[0].length
      if (separator[0] === "\n") for (const { delimiter } of heredocs.splice(0)) index = bodyEnd(text, index, delimiter)
    } else if (startsHeredoc(text, index)) {
      heredocs.push(heredocAt(text, index))
      index = heredocs.at(-1).end
    } else if (/[<>]/u.test(near[0])) {
      // The digits before a redirection are its file descriptor, and the word after it its target.
      if (words.at(-1)?.end === index && /^\d+$/u.test(words.at(-1).value)) words.pop()
      index += /^(?:>>|>\||<<<|[<>]&|[<>])/u.exec(near)[0].length
      while (/[ \t]/u.test(text[index] ?? "")) index += 1
      index = wordAt(index).end
    } else {
      words.push(wordAt(index))
      index = words.at(-1).end
    }
  }
  finish()
  let out = ""
  let from = 0
  for (const { start, end, by } of [...edits.values()].sort((a, b) => a.start - b.start)) {
    out += text.slice(from, start) + by
    from = end
  }
  return out + text.slice(from)
}
