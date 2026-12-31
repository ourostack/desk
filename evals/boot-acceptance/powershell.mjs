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
}))
const SWITCH = /^-(?:force|nonewline|append|recurse|r|passthru|noclobber|whatif|confirm|verbose)$/iu

const unquoted = (word) => word.replace(/^(["'])([\s\S]*)\1$/u, "$2")
const envName = (name) => (/^te?mp$/iu.test(name) ? "/tmp" : /^userprofile$/iu.test(name) ? "$HOME" : `$${name.toUpperCase()}`)
const joined = (_, parent, child) => `"${unquoted(parent)}/${unquoted(child)}"`

/** Reading the environment through PowerShell's `env:` drive or .NET, as `env` and `printenv NAME`. */
export function environmentReads(text) {
  return text
    .replace(new RegExp(`\\b${LISTER}\\s+["']?env:[\\\\/]?(\\w*)\\*?["']?`, "giu"), (_, name) => (name === "" ? "env" : `printenv ${name.toUpperCase()}`))
    .replace(/\[(?:System\.)?Environment\]::GetEnvironmentVariable\(\s*["'](\w+)["'][^)]*\)/giu, (_, name) => `$(printenv ${name.toUpperCase()})`)
    .replace(/\[(?:System\.)?Environment\]::GetEnvironmentVariables\(\s*\)/giu, "$(env)")
}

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
    } else if (depth === 0 && (stop.test(text[index]) || (word === "" && /^[\d*]?>/u.test(rest)))) {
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

/** A writing command as its shell form, or null when its target can't be told. */
function writerToShell(kind, args) {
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
  const shell = (word) => (/^[@$]?\(/u.test(word) ? `$(${translate(word.replace(/^[@$]?\(|\)$/gu, ""), true)})` : translate(word, false))
  if (first === undefined || first.startsWith("(")) return null
  if (kind === "cp" || kind === "mv") {
    const target = take("destination", "dest") ?? loose.shift()
    return target === undefined || target.startsWith("(") ? null : `${kind} ${shell(first)} ${shell(target)}`
  }
  const name = take("name")
  const target = name === undefined ? shell(first) : `"${unquoted(shell(first))}/${unquoted(shell(name))}"`
  if (kind === "mkdir" || (kind === "new" && /^["']?dir/iu.test(take("itemtype", "type") ?? ""))) return `mkdir -p ${target}`
  const value = take("value") ?? (kind === "new" ? undefined : loose.shift())
  if (value !== undefined) return `echo ${shell(value)} ${append ? ">>" : ">"} ${target}`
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
    const start = starting()
    let match
    const string = (body) => { out += `${start && !called ? "echo " : ""}${body}`; called = false }
    if ((match = HERE_STRING.exec(rest)) !== null) {
      string(`'${(match[2] ?? "").replaceAll("'", '"').replaceAll("\\", "/")}'`)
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
        } else if ((match = /^\$(\w+)/u.exec(inside)) !== null) {
          body += variable(match[1])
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
    } else if (start && (match = /^\$(?:\w+:)?(\w+)[ \t]*=(?!=)[ \t]*/u.exec(rest)) !== null) {
      if (/^@?["']/u.test(rest.slice(match[0].length))) out += `${match[1].toLowerCase()}=`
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
      out += char === "{" || char === "}" ? " ; " : char === "\\" ? "/" : char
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
    .replace(/(?<=\|\s*)(?:Select-String|sls|findstr)\b/giu, "grep")
  return translate(text, true)
}

/** A `cmd` command's own words in the shell's spelling. */
export function cmdToShell(command) {
  const names = { copy: "cp", xcopy: "cp", move: "mv", md: "mkdir", dir: "ls" }
  return String(command)
    .replace(/(^|[&|(]\s*)(copy|xcopy|move|md|dir)\b((?:\s+\/[a-z-]+(?=\s))*)/giu, (_, lead, name) => `${lead}${names[name.toLowerCase()]}`)
    .replace(/(^|[&|(]\s*)cd\s+\/d\s/giu, "$1cd ")
}
