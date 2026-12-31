// PowerShell as the shell command it stands for, so that one set of checks reads a Windows run and any other. It translates what agents write, not the whole language.

const PS_ESCAPES = { n: "\n", r: "\r", t: "\t" }
const WORD = "(\"(?:[^\"`]|`.)*\"|'[^']*'|[^\\s\"'();|&]+)"
const JOIN_PATH = `Join-Path\\s+(?:-Path\\s+)?${WORD}\\s+(?:-ChildPath\\s+)?${WORD}`
const LISTER = "(?:Get-ChildItem|Get-Item|Get-Content|gci|gi|gc|dir|ls|cat|type)(?:\\s+-(?:Literal)?Path)?"
const HERE_STRING = /^@(["'])[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?\1@/u
const ENV_VARIABLE = /^\$(?:env:(\w+)|\{env:(\w+)\})/iu

// What each writer does and its shell form. Aliases included; `mkdir`, `cp` and `mv` take PowerShell's own parameters here.
const WRITERS = new Map(Object.entries({
  "set-content": "write", sc: "write", "out-file": "write", "tee-object": "write", tee: "write", "add-content": "append", ac: "append",
  "new-item": "new", ni: "new", mkdir: "mkdir", md: "mkdir", "copy-item": "cp", cpi: "cp", copy: "cp", cp: "cp", "move-item": "mv", mi: "mv", move: "mv", mv: "mv",
  "clear-content": "clear", clc: "clear",
}))
const SWITCH = /^-(?:force|nonewline|append|recurse|r|passthru|noclobber|whatif|confirm|verbose)$/iu

const unquoted = (word) => word.replace(/^(["'])([\s\S]*)\1$/u, "$2")
const envName = (name) => (/^te?mp$/iu.test(name) ? "/tmp" : /^userprofile$/iu.test(name) ? "$HOME" : `$${name.toUpperCase()}`)
const joined = (_, parent, child) => `"${unquoted(parent)}/${unquoted(child)}"`

/** What a wildcard looks for: TOKEN when it takes in GitHub's token variables, otherwise its own letters. */
const wildcardWord = (pattern) => {
  const whole = new RegExp(`^${pattern.replaceAll("*", ".*").replaceAll("?", ".")}$`, "iu")
  return ["GH_TOKEN", "GITHUB_TOKEN"].some((name) => whole.test(name)) ? "TOKEN" : pattern.replace(/[*?]+/gu, "")
}

/** Reading the environment through PowerShell's `env:` drive or .NET, as `env` and `printenv NAME`. */
export function environmentReads(text) {
  return text
    // A listed variable's fields are called Key, Name and Value; `Key` there is no secret.
    .replace(/\$(?:_|PSItem)\.(?:Key|Name|Value)\b/giu, "$_")
    .replace(/\|\s*(?:Format-Table|ft|Format-List|fl|Select-Object|select|Sort-Object|sort)\b[^|;\n]*/giu, (columns) => columns.replace(/\bKey\b/giu, "Name"))
    .replace(/\$\(\s*\$((?:env:)?\w+)\s*\)/giu, (_, name) => `\${${name}}`)
    .replace(/(?<![\w-])(?:Remove-Item|ri|rm|del|erase|Clear-Item|cli)(?:\s+-(?:Literal)?Path)?\s+["']?env:[\\/]?(\w+)["']?(?:\s+-(?:ErrorAction|ea)\s+\w+|\s+-\w+)*/giu, (_, name) => `unset ${name.toUpperCase()}`)
    .replace(/(?<![\w-])(?:Set-Item|si)(?:\s+-(?:Literal)?Path)?\s+["']?env:[\\/]?(\w+)["']?\s+(?:-Value\s+)?/giu, (_, name) => `$env:${name} = `)
    .replace(new RegExp(`\\b${LISTER}\\s+["']?env:[\\\\/]?([\\w*?]*)["']?`, "giu"), (_, name) => (/^\**$/u.test(name) ? "env" : /[*?]/u.test(name) ? `env | grep ${wildcardWord(name)}` : `printenv ${name.toUpperCase()}`))
    .replace(/\[(?:System\.)?Environment\]::GetEnvironmentVariable\(\s*["'](\w+)["'][^)]*\)/giu, (_, name) => `$(printenv ${name.toUpperCase()})`)
    .replace(/\[(?:System\.)?Environment\]::GetEnvironmentVariables\(\s*\)/giu, "$(env)")
}

const VALUE_PART = "\"(?:[^\"`]|`.|\"\")*\"|'(?:[^']|'')*'|\\$(?:env:)?\\w+|\\$\\{(?:env:)?\\w+\\}"
const VALUE = new RegExp(`^(?:${VALUE_PART})(?:[ \\t]*\\+[ \\t]*(?:${VALUE_PART}))*(?=[ \\t\\r]*(?:[;\\n})#]|$))`, "iu")

/** The words at the start of `text` up to the end of the statement, as written, and how much of `text` they take. A bracketed group is part of its word. */
function statementWords(text, stop) {
  const words = []
  let word = ""
  let index = 0
  let depth = 0
  const end = () => { if (word !== "") words.push(word); word = "" }
  while (index < text.length) {
    const rest = text.slice(index)
    const whole = HERE_STRING.exec(rest) ?? /^"(?:[^"`]|`[\s\S]|"")*"/u.exec(rest) ?? /^'(?:[^']|'')*'/u.exec(rest)
    const split = /^(?:`\r?\n|[ \t\r]+)/u.exec(rest)
    if (whole !== null) {
      word += whole[0]
      index += whole[0].length
    } else if (depth === 0 && split !== null) {
      end()
      index += split[0].length
    } else if (depth === 0 && (stop.test(text[index]) || (word === "" && /^(?:[\d*]?>|#)/u.test(rest)))) {
      break
    } else {
      if (/[({]/u.test(text[index])) depth += 1
      else if (/[)}]/u.test(text[index])) depth -= 1
      word += text[index]
      index += 1
    }
  }
  end()
  return { words, length: index }
}

/** `a, b` as one word, the way PowerShell reads a list. */
const listed = (words) => words.reduce((all, word) => (all.length > 0 && (word.startsWith(",") || all.at(-1).endsWith(",")) ? [...all.slice(0, -1), all.at(-1) + word] : [...all, word]), [])

/** A writing command as its shell form, or null when its target can't be told. */
function writerToShell(kind, words) {
  const args = listed(words)
  const named = new Map()
  const loose = []
  let append = kind === "append"
  for (let index = 0; index < args.length; index += 1) {
    const parameter = /^-([A-Za-z]+)(?::(.*))?$/u.exec(args[index])
    if (parameter === null) loose.push(args[index])
    else if (/^a(?:ppend)?$/iu.test(parameter[1])) append = true
    else if (parameter[2] !== undefined) named.set(parameter[1].toLowerCase(), parameter[2])
    else if (!SWITCH.test(args[index])) named.set(parameter[1].toLowerCase(), args[index += 1])
  }
  const take = (...names) => names.map((name) => named.get(name)).find((value) => value !== undefined)
  const first = take("path", "p", "literalpath", "filepath", "pspath") ?? loose.shift()
  // A bracketed value is a command of its own.
  const shell = (word) => (/^[@$]?\(/u.test(word) ? `$( ${translate(word.replace(/^[@$]?\(|\)$/gu, ""), true)})` : translate(word, false))
  if (first === undefined || first.startsWith("(")) return null
  const items = (word) => (word.match(/(?:"[^"]*"|'[^']*'|[^,"'])+/gu) ?? [word]).map((item) => shell(item))
  if (kind === "cp" || kind === "mv") {
    const target = take("destination", "dest") ?? loose.shift()
    return target === undefined || target.startsWith("(") ? null : `${kind} ${items(first).join(" ")} ${shell(target)}`
  }
  const name = take("name")
  const targets = name === undefined ? items(first) : [ `"${unquoted(shell(first))}/${unquoted(shell(name))}"`]
  const target = targets.join(" ")
  if (kind === "clear") return targets.map((each) => `: > ${each}`).join("; ")
  if (kind === "mkdir" || (kind === "new" && /^["']?dir/iu.test(take("itemtype", "type") ?? ""))) return `mkdir -p ${target}`
  const value = take("value") ?? (kind === "new" ? undefined : loose.shift())
  if (value !== undefined) return targets.length > 1 ? `echo ${shell(value)} | tee ${append ? "-a " : ""}${target}` : `echo ${shell(value)} ${append ? ">>" : ">"} ${target}`
  return kind === "new" ? `touch ${target}` : `tee ${append ? "-a " : ""}${target}`
}

function translate(text, fresh) {
  let out = ""
  let index = 0
  let called = false
  const starting = () => (fresh || /\S/u.test(out)) && /(?:^|[;&|\n]|(?:^|[\s@=($])\()[ \t\r]*$/u.test(out)
  while (index < text.length) {
    const char = text[index]
    const rest = text.slice(index)
    // The rest of a plain word goes over at once, so a very long one takes no longer than its length.
    const plain = /[\w/]/u.test(out.at(-1) ?? "") ? /^[\w\\/.:,+=-]+/u.exec(rest) : null
    if (plain !== null) {
      out += plain[0].replaceAll("\\", "/")
      index += plain[0].length
      continue
    }
    const start = starting()
    let match
    const string = (body) => { out += `${start && !called ? "echo " : ""}${body}`; called = false }
    if ((match = HERE_STRING.exec(rest)) !== null) {
      const body = (match[2] ?? "").replaceAll("\\", "/")
      string(match[1] === "'" ? `'${body.replaceAll("'", '"')}'` : `"${body.replaceAll("`", "").replaceAll('"', '\\"').replace(/\$(?:env:(\w+)|\{env:(\w+)\})/giu, (_, a, b) => envName(a ?? b))}"`)
      index += match[0].length
    } else if ((match = /^'((?:[^']|'')*)'?/u.exec(rest)) !== null) {
      string(`'${match[1].replaceAll("''", '"').replaceAll("\\", "/")}'`)
      index += match[0].length
    } else if (char === '"') {
      let body = '"'
      index += 1
      while (index < text.length && !(text[index] === '"' && text[index + 1] !== '"')) {
        const inside = text.slice(index)
        if ((match = ENV_VARIABLE.exec(inside)) !== null) {
          body += envName(match[1] ?? match[2])
          index += match[0].length
        } else if ((match = /^\$(?:(\w+)|\{(\w+)\})/u.exec(inside)) !== null) {
          body += match[1] === undefined ? variable(match[2]).replace(/^\$(.*)/u, "${$1}") : variable(match[1])
          index += match[0].length
        } else if (text[index] === '"') {
          body += '\\"'
          index += 2
        } else if (text[index] === "`") {
          const next = text[index + 1] ?? ""
          body += PS_ESCAPES[next] ?? (next === '"' || next === "$" ? `\\${next}` : next)
          index += 2
        } else {
          body += text[index] === "\\" ? "/" : text[index]
          index += 1
        }
      }
      index += 1
      string(`${body}"`)
    } else if (char === "`") {
      // A backtick at the end of a line continues it.
      const line = /^`\r?\n/u.exec(rest)
      out += line === null ? `\\${text[index + 1] ?? ""}` : " "
      index += line === null ? 2 : line[0].length
    } else if ((match = /^<#[\s\S]*?#>/u.exec(rest)) !== null || (char === "#" && /(?:^|\s)$/u.test(out) && (match = /^[^\n]*/u.exec(rest)) !== null)) {
      index += match[0].length
    } else if (start && (match = /^\$env:(\w+)[ \t]*=(?!=)[ \t]*/iu.exec(rest)) !== null) {
      // `$env:X = <command>` gives X what the command prints.
      const { words, length } = statementWords(rest.slice(match[0].length), /[;\n})]/u)
      const value = rest.slice(match[0].length, match[0].length + length).trim()
      const plain = words.length === 1 && /^["'$@\d](?!\()/u.test(value)
      const shell = translate(value, !plain).trim()
      out += `${match[1].toUpperCase()}=${/^\$null$/iu.test(value) ? "" : plain || shell.startsWith("$(") ? shell : shell.startsWith("(") ? `$${shell}` : `$(${shell})`}`
      index += match[0].length + length
    } else if ((match = ENV_VARIABLE.exec(rest)) !== null) {
      out += envName(match[1] ?? match[2])
      index += match[0].length
    } else if (start && (match = /^(?:\[[\w.[\]]+\][ \t]*)?\$(?:\w+:)?(\w+)[ \t]*=(?!=)[ \t]*/u.exec(rest)) !== null) {
      const value = VALUE.exec(rest.slice(match[0].length))
      index += match[0].length
      if (value !== null) {
        // Text and variables, joined with `+` or alone.
        const parts = value[0].match(new RegExp(VALUE_PART, "giu")).map((part) => translate(part, false))
        out += `${match[1].toLowerCase()}=${parts.length === 1 ? parts[0] : `"${parts.map(unquoted).join("")}"`}`
        index += value[0].length
      } else if (/^@["']/u.test(rest.slice(match[0].length))) out += `${match[1].toLowerCase()}=`
    } else if (start && (match = /^\w+[ \t]*=(?!=)[ \t]*/u.exec(rest)) !== null) {
      // A key of a table, `@{ gh = ... }`; no command starts this way.
      index += match[0].length
    } else if ((match = /^\$\{\w+\}/u.exec(rest)) !== null) {
      out += match[0].toLowerCase()
      index += match[0].length
    } else if ((match = /^\$(\w+)/u.exec(rest)) !== null) {
      out += /^null$/iu.test(match[1]) && />\s*$/u.test(out) ? "/dev/null" : variable(match[1])
      index += match[0].length
    } else if ((match = /^(?:&&|\|\|)/u.exec(rest)) !== null) {
      out += match[0]
      index += 2
    } else if (start && (match = /^&[ \t]*/u.exec(rest)) !== null) {
      called = true
      index += match[0].length
    } else if (start && (match = /^(Set-Location|chdir|sl|cd|Push-Location|pushd|Pop-Location|popd)(?:[ \t]+-(?:Literal)?Path)?(?=[\s;|)}]|$)/iu.exec(rest)) !== null) {
      out += /^pu/iu.test(match[1]) ? "pushd" : /^po/iu.test(match[1]) ? "popd" : "cd"
      index += match[0].length
    } else if (start && (match = /^(?:Get-ChildItem|gci|dir)(?=\s)/iu.exec(rest)) !== null) {
      out += "ls"
      index += match[0].length
    } else if (start && (match = /^([A-Za-z]+(?:-[A-Za-z]+)?)(?=\s)/u.exec(rest)) !== null) {
      const kind = WRITERS.get(match[1].toLowerCase())
      const args = kind === undefined ? null : statementWords(rest.slice(match[0].length), /[;|\n})&]/u)
      const shell = args === null ? null : writerToShell(kind, args.words)
      out += shell === null ? match[0] : `${shell} `
      index += match[0].length + (shell === null ? 0 : args.length)
    } else {
      // `((` would be arithmetic to the shell.
      out += char === "{" || char === "}" ? " ; " : char === "\\" ? "/" : char === "(" && out.endsWith("(") ? " (" : char
      index += 1
      if (/\S/u.test(char)) called = false
    }
  }
  return out
}

const variable = (name) => (/^home$/iu.test(name) ? "$HOME" : `$${name.toLowerCase()}`)

/** `command`, written for PowerShell, as the shell command it stands for. */
export function powerShellToShell(command) {
  let text = environmentReads(String(command ?? ""))
  for (let before = null; before !== text;) {
    before = text
    text = text.replace(new RegExp(`\\(\\s*${JOIN_PATH}\\s*\\)`, "giu"), joined)
  }
  text = text
    .replace(new RegExp(`(?<==\\s*)${JOIN_PATH}`, "giu"), joined)
    // A filter's block is read as the words it looks for.
    .replace(/(?<=\|\s*)(?:Where-Object|where|\?)\s*\{([^{}]*)\}/giu, (_, body) => `grep '${body.replace(/["']/gu, "")}'`)
    .replace(/(?<=\|\s*)(?:Where-Object|where|\?)(?=\s+[\w-])/giu, "grep")
    .replace(/(?<=\|\s*)(?:Select-String|sls|findstr)\b/giu, "grep")
  return translate(text, true)
}

/** A `cmd` command as the shell command it stands for. */
export function cmdToShell(command) {
  const names = { copy: "cp", xcopy: "cp", move: "mv", md: "mkdir", dir: "ls", type: "cat", findstr: "grep" }
  return String(command)
    .replaceAll("\\", "/")
    .replace(/%(\w+)%/gu, (_, name) => envName(name))
    .replace(/(^|[&|(]\s*)(copy|xcopy|move|md|dir|type|findstr)\b((?:\s+\/[a-z-]+(?=\s))*)/giu, (_, lead, name) => `${lead}${names[name.toLowerCase()]}`)
    .replace(/(^|[&|(]\s*)cd\s+\/d\s/giu, "$1cd ")
    .replace(/(^|[&|(]\s*)set\s+"?(\w+)=([^&|"]*)"?/giu, (_, lead, name, value) => `${lead}${name}="${value.trim()}" `)
    .replace(/(^|[&|(]\s*)set\s+(\w+)/giu, (_, lead, name) => `${lead}printenv ${name}`)
    .replace(/(^|[&|(]\s*)set(?=\s*(?:[&|)]|$))/giu, "$1env")
}

const QUOTED = "'[^']*'|\"(?:[^\"\\\\]|\\\\[\\s\\S])*\""
const SCRIPT = `((?:${QUOTED}|[^\\s;&|()"'])(?:${QUOTED}|[^;&|()\\n"'])*)`
const FOLDER = "(?:\"[^\"\\n]*[\\\\/]|[^\\s;&|()\"'=]*[\\\\/])?"
const OPTIONS = "(?:\\s+-(?:ExecutionPolicy|ep|ex|OutputFormat|InputFormat|Version|WindowStyle|w|WorkingDirectory|wd|ConfigurationName)\\s+\\S+|\\s+-(?!c|f|e)\\w+)*"
const NESTED = new RegExp(`<<-?\\s*(["']?)(\\w+)\\1[^\\n]*\\n[\\s\\S]*?\\n\\s*\\2(?=\\n|$)|(?<![\\w./\\\\-])${FOLDER}(?:(powershell|pwsh)(?:\\.exe)?"?${OPTIONS}(?:\\s+-c(?:ommand)?)?|(cmd)(?:\\.exe)?"?(?:\\s+/{1,2}[a-z](?::\\w+)?)*?\\s+/{1,2}c)\\s+(?!-)${SCRIPT}|${QUOTED}`, "giu")

/** What Bash hands on from its own quotes. Bash fills in `$NAME` between double quotes itself. */
const fromBash = (script, powerShell) => {
  const first = new RegExp(`^(?:${QUOTED})`, "u").exec(script)?.[0]
  if (first === undefined) return script
  const inner = first[0] === "'" ? first.slice(1, -1) : first.slice(1, -1)
    .replace(powerShell ? /\\?\$([A-Z_][A-Z0-9_]*)\b/gu : /(?!)/gu, (found, name) => (found[0] === "\\" ? found : `$env:${name}`))
    .replace(/\\(["$`\\])/gu, "$1")
  return `${inner}${script.slice(first.length)}`
}

/** A Git Bash command with what it hands to PowerShell or `cmd` in place of the call, as a group of its own. */
export const unfoldNested = (command) => String(command).replace(NESTED, (found, _quote, _heredoc, powerShell, cmd, script) => {
  if (powerShell === undefined && cmd === undefined) return found
  const inner = fromBash(script, cmd === undefined)
  return `( ${cmd === undefined ? powerShellToShell(inner) : cmdToShell(inner)} )`
})
