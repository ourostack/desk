// Finding `git … commit` invocations in a shell command, in memory only.
// Every command here is invented. The function returns only directories
// (never any other part of the command), which the last test proves by
// planting a sentinel in the commit message.

import { test } from "node:test"
import assert from "node:assert/strict"

import { DESK_MARKER, gitCommitCwds, shellEffects } from "../../../../../plugins/desk/mcp/src/factory/shell-git.js"

const BASE = "/base/repo"
const HOME = "/home/someone"
// The POSIX dialect joins and resolves with the host's own path rules, because a bash command on Windows runs against Windows paths (cwd `C:\\base`). On Windows a POSIX-looking answer therefore comes back as `D:\\base\\repo`; `posixSpelling` reads it back as `/base/repo` so these fixtures can state paths one way. Off Windows it changes nothing.
const posixSpelling = (value) => (process.platform === "win32" && typeof value === "string" && value !== DESK_MARKER && !value.startsWith(`${DESK_MARKER}/`) ? value.replace(/^[A-Za-z]:/u, "").replaceAll("\\", "/") : value)
const find = (command, overrides = {}) => gitCommitCwds({ command, cwd: BASE, home: HOME, ...overrides }).map(posixSpelling)

test("a plain or quiet git commit runs in the call's cwd", () => {
  assert.deepEqual(find("git commit -q -m \"update the card\""), [BASE])
  assert.deepEqual(find("git commit"), [BASE])
  assert.deepEqual(find("/usr/bin/git commit -q"), [BASE])
})

test("-C sets the directory, relative -C resolves against the cwd, and several -C options chain", () => {
  assert.deepEqual(find("git -C /abs/desk commit -m x"), ["/abs/desk"])
  assert.deepEqual(find("git -C sub commit -m x"), ["/base/repo/sub"])
  assert.deepEqual(find("git -C a -C b commit"), ["/base/repo/a/b"])
  assert.deepEqual(find("git -C /other -C ../y commit"), ["/y"])
})

test("global options before the subcommand are skipped, with or without a value", () => {
  assert.deepEqual(find("git -c user.name=\"Ari Mendelow\" -c user.email=a@b.c commit -q -m done"), [BASE])
  assert.deepEqual(find("git --no-pager -p commit"), [BASE])
  assert.deepEqual(find("git --namespace ns --config-env a=B --super-prefix p commit"), [BASE])
})

test("other subcommands, git words in arguments, lookalike subcommands and comments never match", () => {
  for (const command of [
    "git status",
    "git log --grep commit",
    "git commit-tree HEAD^{tree}",
    "echo git commit",
    "git show commit",
    "# git commit",
    "git",
    "git -C",
    "git -C commit",
    "gitx commit",
  ]) {
    assert.deepEqual(find(command), [], command)
  }
})

test("cd earlier in the same command moves later commits; separators inside quotes do not split", () => {
  assert.deepEqual(find("cd /desk && git add x && git commit -q -m \"a && b; c | d\""), ["/desk"])
  assert.deepEqual(find("cd /desk; git commit -m 'one; two'"), ["/desk"])
  assert.deepEqual(find("cd /project >/dev/null || exit 1\ngit commit"), ["/project"])
  assert.deepEqual(find("cd sub && git -C inner commit"), ["/base/repo/sub/inner"])
  assert.deepEqual(find("(cd /sub && git commit) & wait"), ["/sub"])
  assert.deepEqual(find("cd -P /dir && git commit"), ["/dir"])
})

test("--git-dir, --work-tree, GIT_DIR and GIT_WORK_TREE point Git elsewhere, so the directory is unknown", () => {
  for (const command of [
    "git --git-dir=/other/.git commit",
    "git --git-dir /other/.git commit",
    "git --work-tree /other commit",
    "git --work-tree=/other commit",
    "GIT_DIR=/other/.git git commit",
    "GIT_WORK_TREE=/other git commit",
    "env GIT_DIR=/other/.git git commit",
    "export GIT_DIR=/other/.git; git commit",
    "GIT_WORK_TREE=/other; git commit",
    "git --git-dir=/other/.git -c a=b --no-pager commit",
    "git --work-tree /other -C sub commit",
  ]) {
    assert.deepEqual(find(command), [null], command)
  }
  assert.deepEqual(find("git --git-dir=/other/.git status && git --work-tree /o log --grep commit"), [])
  assert.deepEqual(find("git --work-tree"), [])
  // A word that only looks like one, inside a message, changes nothing.
  assert.deepEqual(find("git commit -m \"GIT_DIR=x\" && echo GIT_WORK_TREE=y && git commit"), [BASE])
  assert.deepEqual(find("A=1 git commit"), [BASE])
  const ps = (command) => gitCommitCwds({ command, cwd: "C:\\base", home: "C:\\Users\\me", dialect: "powershell" })
  assert.deepEqual(ps("$env:GIT_DIR = \"C:\\other\\.git\"; git commit"), [null])
  assert.deepEqual(ps("$env:git_work_tree='C:\\o'; git commit"), [null])
})

test("pushd, popd and subshells are not modeled: the directory becomes unknown until an absolute cd", () => {
  assert.deepEqual(find("cd /other && pushd $DESK && popd && git commit"), [null])
  assert.deepEqual(find("pushd /other && popd && git commit"), [null])
  assert.deepEqual(find("pushd /p >/dev/null || exit 1\ngit commit"), [null])
  assert.deepEqual(find("(cd /other && git commit); git commit"), ["/other", null])
  assert.deepEqual(find("cd /d && (git commit)"), [null])
  assert.deepEqual(find("(true); cd /again && git commit"), ["/again"])
  const ps = (command) => gitCommitCwds({ command, cwd: "C:\\base", home: "C:\\Users\\me", dialect: "powershell" })
  assert.deepEqual(ps("Push-Location D:\\x; Pop-Location; git commit"), [null])
})

test("two commits in one command are both found, and the same directory is reported once", () => {
  assert.deepEqual(find("git commit -m a && git -C /other commit -m b"), [BASE, "/other"])
  assert.deepEqual(find("git commit -m a; git commit -m b"), [BASE])
})

test("assignments and wrapper words before git are skipped", () => {
  assert.deepEqual(find("GIT_AUTHOR_DATE=now GIT_COMMITTER_DATE=now git commit"), [BASE])
  assert.deepEqual(find("env A=1 git commit"), [BASE])
  assert.deepEqual(find("command git commit"), [BASE])
  assert.deepEqual(find("time nohup git commit"), [BASE])
})

test("a heredoc body is never read as commands, quoted or not", () => {
  const quoted = "git commit -F - <<'EOF'\ncd /evil\ngit -C /other commit\nEOF\ngit -C /next commit"
  assert.deepEqual(find(quoted), [BASE, "/next"])
  const unquoted = "git commit -F - <<-EOF\n\tgit -C /other commit\n\tEOF\n"
  assert.deepEqual(find(unquoted), [BASE])
  const doubleQuoted = "cat <<\"END\" > f\ngit -C /other commit\nEND\ngit commit"
  assert.deepEqual(find(doubleQuoted), [BASE])
  // The Claude Code habit: a heredoc inside a double-quoted command substitution.
  const substituted = "git commit -q -m \"$(cat <<'EOF'\nsubject; git -C /other commit\n\nbody\nEOF\n)\""
  assert.deepEqual(find(substituted), [BASE])
  // A here-string (`<<<`) is not a heredoc.
  assert.deepEqual(find("git commit -F - <<< msg\ngit -C /last commit"), [BASE, "/last"])
  // An unterminated heredoc swallows the rest.
  assert.deepEqual(find("git commit -F - <<EOF\ngit -C /never commit"), [BASE])
  // Space before the delimiter is allowed.
  assert.deepEqual(find("git commit -F - << END\ngit -C /o commit\nEND"), [BASE])
  // A heredoc operator with no delimiter word is ignored.
  assert.deepEqual(find("git commit <<"), [BASE])
})

test("$DESK and its braced form become the desk marker, which later relative steps extend", () => {
  assert.deepEqual(find("git -C \"$DESK\" commit"), [DESK_MARKER])
  assert.deepEqual(find("git -C ${DESK}/sub commit"), [`${DESK_MARKER}/sub`])
  assert.deepEqual(find("cd $DESK && git -C track commit"), [`${DESK_MARKER}/track`])
  assert.deepEqual(find("cd \"$DESK\" && cd .. && git commit"), [null])
  assert.deepEqual(find("cd $DESK && git -C /abs commit"), ["/abs"])
})

test("~ and $HOME expand to the home folder; no home means unresolved", () => {
  assert.deepEqual(find("git -C ~/desk commit"), ["/home/someone/desk"])
  assert.deepEqual(find("git -C ~ commit"), [HOME])
  assert.deepEqual(find("git -C \"$HOME/desk\" commit"), ["/home/someone/desk"])
  assert.deepEqual(find("cd && git commit"), [HOME])
  assert.deepEqual(find("git -C ~/desk commit", { home: undefined }), [null])
  assert.deepEqual(find("cd && git commit", { home: null }), [null])
})

test("an unresolvable directory gives a null cwd, never a guess", () => {
  assert.deepEqual(find("git -C \"$OTHER\" commit"), [null])
  assert.deepEqual(find("git -C `pwd` commit"), [null])
  assert.deepEqual(find("cd - && git commit"), [null])
  assert.deepEqual(find("git -C rel commit", { cwd: null }), [null])
  assert.deepEqual(find("git commit", { cwd: undefined }), [null])
  assert.deepEqual(find("git -C /abs commit", { cwd: null }), ["/abs"])
})

test("escapes and mixed quoting are unquoted like a shell would", () => {
  assert.deepEqual(find("git -C my\\ dir commit"), ["/base/repo/my dir"])
  assert.deepEqual(find("git -C \"a \\\"b\\\"\" commit"), ["/base/repo/a \"b\""])
  // A backslash inside a POSIX word is a literal character, but the host's path rules read it as a separator on Windows.
  if (process.platform !== "win32") assert.deepEqual(find("git -C \"x\\y\" commit"), ["/base/repo/x\\y"])
  assert.deepEqual(find("git commit -m 'it'\"'\"'s' && git -C '/q r' commit"), [BASE, "/q r"])
  assert.deepEqual(find("git commit -m \"line\\\nnext\""), [BASE])
  assert.deepEqual(find("git -C \"\" commit"), [BASE])
  assert.deepEqual(find("git commit # trailing comment -C /x"), [BASE])
  assert.deepEqual(find("git commit -m x#y"), [BASE])
  assert.deepEqual(find("git commit -m \"unterminated"), [BASE])
  assert.deepEqual(find("git commit 2>&1 | tail -1"), [BASE])
})

test("command substitutions are one unknown word, and nothing inside them is read as a command", () => {
  assert.deepEqual(find("git -C $(pwd) commit"), [null])
  assert.deepEqual(find("git -C $(cd /x && git -C /y commit; pwd) commit"), [null])
  assert.deepEqual(find("git -C $(dirname $(pwd)) commit"), [null])
  assert.deepEqual(find("git -C `echo a b` commit"), [null])
  assert.deepEqual(find("git -C \"`pwd`/x\" commit"), [null])
  assert.deepEqual(find("git commit -m $(unclosed"), [BASE])
  assert.deepEqual(find("git commit -m `unclosed"), [BASE])
})

test("line continuations, a trailing backslash, bare assignments and lone redirections are harmless", () => {
  assert.deepEqual(find("git \\\ncommit -q"), [BASE])
  assert.deepEqual(find("git commit \\"), [BASE])
  assert.deepEqual(find("A=1; > out.txt; git commit"), [BASE])
})

test("an unknown dialect is read as a POSIX shell", () => {
  assert.deepEqual(gitCommitCwds({ command: "git -C sub commit", cwd: BASE, home: HOME, dialect: "fish" }).map(posixSpelling), ["/base/repo/sub"])
})

test("a non-string command finds nothing", () => {
  for (const command of [undefined, null, 42, {}]) assert.deepEqual(find(command), [])
})

test("PowerShell: backslashes are literal, backtick escapes, Windows paths and $env:DESK resolve", () => {
  const ps = (command, cwd = "C:\\base") => gitCommitCwds({ command, cwd, home: "C:\\Users\\me", dialect: "powershell" })
  assert.deepEqual(ps("git -C C:\\Users\\me\\desk commit -m \"x\""), ["C:\\Users\\me\\desk"])
  assert.deepEqual(ps("git -C sub commit"), ["C:\\base\\sub"])
  assert.deepEqual(ps("Set-Location -Path D:\\d; git commit -m 'it''s'"), ["D:\\d"])
  assert.deepEqual(ps("sl $env:DESK; git commit"), [DESK_MARKER])
  assert.deepEqual(ps("Set-Location \"$env:DESK\\track\"; git commit"), [`${DESK_MARKER}/track`])
  assert.deepEqual(ps("git -C $env:USERPROFILE\\desk commit"), ["C:\\Users\\me\\desk"])
  assert.deepEqual(ps("git -C $HOME commit"), ["C:\\Users\\me"])
  assert.deepEqual(ps("git -C ~\\desk commit"), ["C:\\Users\\me\\desk"])
  assert.deepEqual(ps("git commit -m \"a`\"b\" && git.exe -C E:\\e commit"), ["C:\\base", "E:\\e"])
  assert.deepEqual(ps("& git commit"), ["C:\\base"])
  assert.deepEqual(ps("git -C $other commit"), [null])
  assert.deepEqual(ps("cd; git commit"), [null])
  assert.deepEqual(ps("git commit -m `$x"), ["C:\\base"])
  assert.deepEqual(ps("git -C `$lit commit"), ["C:\\base\\$lit"])
})

test("nothing but directories ever comes back: the commit message and other arguments are not returned", () => {
  const MESSAGE_SENTINEL = "COMMIT-MESSAGE-SENTINEL-9b1e"
  const result = find(`git add ${MESSAGE_SENTINEL}.md && git -c user.name="${MESSAGE_SENTINEL}" commit -q -m "${MESSAGE_SENTINEL}" --author="${MESSAGE_SENTINEL} <x@y>"`)
  assert.deepEqual(result, [BASE])
  assert.equal(JSON.stringify(result).includes(MESSAGE_SENTINEL), false)
})

// ---------------------------------------------------------------------------
// shellEffects: git-named paths and shell writes.
// ---------------------------------------------------------------------------

const spellEntry = (entry) => (typeof entry === "string" ? posixSpelling(entry) : { ...entry, cwd: posixSpelling(entry.cwd), paths: entry.paths.map(posixSpelling) })
const effects = (command, overrides = {}) => {
  const found = shellEffects({ command, cwd: "/desk", home: HOME, ...overrides })
  // The PowerShell dialect always uses Windows paths, so its fixtures state them as they are.
  if (overrides.dialect === "powershell") return found
  return { commits: found.commits.map(spellEntry), adds: found.adds.map(spellEntry), writes: found.writes.map(spellEntry) }
}

test("git add and git commit report the files they name, resolved against the cwd", () => {
  assert.deepEqual(effects("git add a/b/task.md && git commit -m x"), {
    commits: [{ cwd: "/desk", paths: [] }],
    adds: [{ cwd: "/desk", paths: ["/desk/a/b/task.md"] }],
    writes: [],
  })
  assert.deepEqual(effects("git -C /desk commit -m x -- t/s/task.md").commits, [{ cwd: "/desk", paths: ["/desk/t/s/task.md"] }])
  assert.deepEqual(effects("cd /desk && git commit -q -m x t/s/task.md t/s/notes.md").commits, [
    { cwd: "/desk", paths: ["/desk/t/s/task.md", "/desk/t/s/notes.md"] },
  ])
  assert.deepEqual(effects("git -C sub add x.md", { cwd: "/desk" }).adds, [{ cwd: "/desk/sub", paths: ["/desk/sub/x.md"] }])
})

test("Git Bash and native drives name the same working folder, git paths and writes on Windows", () => {
  const run = (root) => shellEffects({
    platform: "win32",
    command: `cd '${root}' && git add track/task/task.md && git commit -m x -- '${root}/track/task/task.md'`
      + ` && echo x >> '${root}/log.md' && echo x | tee '${root}/notes.md'`,
  })
  const cwd = "C:\\Work Space\\desk"
  const entry = { cwd, paths: [`${cwd}\\track\\task\\task.md`] }
  const expected = { commits: [entry], adds: [entry], writes: [`${cwd}\\log.md`, `${cwd}\\notes.md`] }
  for (const root of ["/c/Work Space/desk", "c:/Work Space/desk", cwd]) assert.deepEqual(run(root), expected, root)
  const { commits, writes } = shellEffects({
    platform: "win32", dialect: "posix", cwd: "/c/desk",
    command: "git commit -- task.md; git -C /D/other -C ../desk commit -- a\\ b.md; echo x > out.md",
  })
  assert.deepEqual(commits, [
    { cwd: "C:\\desk", paths: ["C:\\desk\\task.md"] },
    { cwd: "D:\\desk", paths: ["D:\\desk\\a b.md"] },
  ])
  assert.deepEqual(writes, ["C:\\desk\\out.md"])
})

test("only literal single-letter Git Bash drive prefixes change, and only on Windows", () => {
  const command = "git -C /c/desk commit -- /c/desk/a.md; echo x > /c/desk/b.md"
  const posix = { commits: [{ cwd: "/c/desk", paths: ["/c/desk/a.md"] }], adds: [], writes: ["/c/desk/b.md"] }
  assert.deepEqual(shellEffects({ command, platform: "linux" }), posix)
  for (const dialect of ["powershell", "native"]) {
    assert.deepEqual(shellEffects({ command, dialect, platform: "win32" }), {
      commits: [{ cwd: "\\c\\desk", paths: ["\\c\\desk\\a.md"] }], adds: [], writes: ["\\c\\desk\\b.md"],
    })
  }
  const { commits } = shellEffects({
    platform: "win32", command: "git -C /c/ commit; git -C /cc/desk commit; git -C //host/share/desk commit; git -C /c/$UNKNOWN commit",
  })
  assert.deepEqual(commits.map(({ cwd }) => cwd), ["C:\\", "\\cc\\desk", "\\\\host\\share\\desk", null])
  assert.deepEqual(gitCommitCwds({ command }), [process.platform === "win32" ? "C:\\desk" : "/c/desk"])
})

test("a bare Git Bash drive root anchors subsequent relative steps", () => {
  for (const root of ["/c", "/c/", "C:/"]) {
    const { commits, writes } = shellEffects({
      platform: "win32", command: `cd ${root} && cd work/desk && git -C ${root} -C work/desk commit -- task.md && echo x >> log.md`,
    })
    assert.deepEqual(commits, [{ cwd: "C:\\work\\desk", paths: ["C:\\work\\desk\\task.md"] }], root)
    assert.deepEqual(writes, ["C:\\work\\desk\\log.md"], root)
  }
})

test("whole-tree forms and a bare dot name no path", () => {
  for (const command of ["git add -A", "git add .", "git add --all", "git add -u", "git add --update", "git add -A t/s/task.md"]) {
    assert.deepEqual(effects(command).adds, [{ cwd: "/desk", paths: [] }], command)
  }
  for (const command of ["git commit -a -m x", "git commit -am x", "git commit --all -m x", "git commit -qam x"]) {
    assert.deepEqual(effects(command).commits, [{ cwd: "/desk", paths: [] }], command)
  }
})

test("option values are not paths, and -- ends the options without being a path", () => {
  assert.deepEqual(effects("git commit -m 'a b' --author 'N <n@x>' -F msg.txt t/s/task.md").commits[0].paths, ["/desk/t/s/task.md"])
  assert.deepEqual(effects("git commit --message=hello --file=m.txt --amend --no-edit t/s/task.md").commits[0].paths, ["/desk/t/s/task.md"])
  assert.deepEqual(effects("git commit -mfix t/s/task.md").commits[0].paths, ["/desk/t/s/task.md"])
  assert.deepEqual(effects("git commit -m x -- -odd.md t/s/task.md").commits[0].paths, ["/desk/-odd.md", "/desk/t/s/task.md"])
  assert.deepEqual(effects("git commit --trailer 'a: b' --date now -c HEAD t/s/task.md").commits[0].paths, ["/desk/t/s/task.md"])
  assert.deepEqual(effects("git add --pathspec-from-file list.txt x.md").adds[0].paths, ["/desk/x.md"])
  assert.deepEqual(effects("git add --chmod=+x x.md x.md").adds[0].paths, ["/desk/x.md"])
  assert.deepEqual(effects("git add -f -- x.md").adds[0].paths, ["/desk/x.md"])
  assert.deepEqual(effects("git commit -m").commits[0].paths, [])
  assert.deepEqual(effects("git commit -m x ''").commits[0].paths, [])
})

test("quoted paths with spaces, the desk marker and home resolve; dynamic and unknown-cwd paths are skipped", () => {
  assert.deepEqual(effects("git add 'my track/a task/task.md' \"x y.md\"").adds[0].paths, ["/desk/my track/a task/task.md", "/desk/x y.md"])
  assert.deepEqual(effects("git add $DESK/t/s/task.md ~/n.md $VAR/x.md $(pwd)/y.md").adds[0].paths, [`${DESK_MARKER}/t/s/task.md`, `${HOME}/n.md`])
  assert.deepEqual(effects("git add rel.md /abs/a.md", { cwd: undefined }).adds, [{ cwd: null, paths: ["/abs/a.md"] }])
  assert.deepEqual(effects("cd $UNKNOWN && git commit -m x rel.md /abs/a.md").commits, [{ cwd: null, paths: ["/abs/a.md"] }])
  assert.deepEqual(effects("git --git-dir=/g add rel.md /abs/a.md").adds, [{ cwd: null, paths: ["/abs/a.md"] }])
  assert.deepEqual(effects("git --work-tree /w commit -m x").commits, [{ cwd: null, paths: [] }])
  assert.deepEqual(effects("GIT_DIR=/g git add /abs/a.md").adds, [{ cwd: null, paths: ["/abs/a.md"] }])
  assert.deepEqual(effects("export GIT_WORK_TREE=/w; git commit -m x").commits, [{ cwd: null, paths: [] }])
})

test("other git subcommands and unreadable git lines report nothing", () => {
  for (const command of ["git status", "git -C", "git", "git -C x log add", "echo add"]) {
    const found = effects(command)
    assert.deepEqual(found.commits, [], command)
    assert.deepEqual(found.adds, [], command)
  }
  assert.deepEqual(effects("git add").adds, [{ cwd: "/desk", paths: [] }])
})

test("> , >> and tee report literal targets only", () => {
  assert.deepEqual(effects("cat >> /desk/t/s/task.md <<'EOF'\nbody\nEOF").writes, ["/desk/t/s/task.md"])
  assert.deepEqual(effects("echo x | tee -a /desk/t/s/log.md").writes, ["/desk/t/s/log.md"])
  assert.deepEqual(effects("echo x > out.txt >| other.txt >> out.txt").writes, ["/desk/out.txt", "/desk/other.txt"])
  assert.deepEqual(effects("cd sub && echo x > out.txt && echo y | tee -- -dash.txt b.txt").writes, ["/desk/sub/out.txt", "/desk/sub/-dash.txt", "/desk/sub/b.txt"])
  assert.deepEqual(effects("> only.txt").writes, ["/desk/only.txt"])
  assert.deepEqual(effects("echo x | tee").writes, [])
  assert.deepEqual(effects("make 2>/dev/null >/dev/null; make >&2 2>&1; echo x > $OUT; echo y > $(mktemp) ; cat > >(sort)").writes, [])
  assert.deepEqual(effects("echo x > ").writes, [])
  assert.deepEqual(effects("(cd /sub && echo x > a.txt); echo y > b.txt").writes, ["/sub/a.txt"])
  assert.deepEqual(effects("echo x > rel.txt", { cwd: undefined }).writes, [])
  assert.deepEqual(effects("echo x > $DESK/t/s/task.md").writes, [`${DESK_MARKER}/t/s/task.md`])
})

test("PowerShell and unreadable input never throw and give no writes for Out-File", () => {
  assert.deepEqual(effects("'x' | Out-File -FilePath t\\s\\task.md -Append", { dialect: "powershell", cwd: "C:\\d" }).writes, [])
  assert.deepEqual(effects("Set-Location C:\\d; git add t\\s\\task.md; git commit -m x", { dialect: "powershell", cwd: "C:\\x" }).adds, [
    { cwd: "C:\\d", paths: ["C:\\d\\t\\s\\task.md"] },
  ])
  const empty = { commits: [], adds: [], writes: [] }
  for (const command of [undefined, null, 42, {}, "", "ls -la", "echo 'unterminated > x", "git commit \"unterminated", "`", "$(", "<<", "git add \\"]) {
    assert.doesNotThrow(() => effects(command))
  }
  for (const command of [undefined, null, 42, "", "ls -la"]) assert.deepEqual(effects(command), empty)
})

test("gitCommitCwds still lists each directory once, in order", () => {
  assert.deepEqual(find("git commit -m a t/s/task.md && git commit -m b && git -C /other commit"), [BASE, "/other"])
})

test("shellEffects returns paths and directories only, never message text", () => {
  const found = effects("git commit -m 'SENTINEL-secret' --author 'SENTINEL <s@x>' t/s/task.md; echo SENTINEL > out.md")
  assert.ok(!JSON.stringify(found).includes("SENTINEL"))
})
