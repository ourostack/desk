// Rarer ways another session's commit can land during a save: what is kept, and what the answer says (#4310).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { existsSync, mkdirSync, promises as fs, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { THEIRS, commitHere, deskHolding, failing, git, landElsewhere, names, onDisk, putInConflict, realSpawn, runStep, save, saveWhile, stepSaying, stepsOf, withSpawn, write } from "./_other_commits.js"

const adds = (args) => args.includes("add")
const windows = process.platform === "win32"
const edit = (root) => write(root, { "notes/a.md": "base\nour line\n" })

// A save that `act` runs in the middle of: once, right after the files are staged, unless `when` says otherwise.
async function savedAround(root, input, act, { when = adds, after = true } = {}) {
  const { spawn, landed } = failing({ when, after, land: () => act(root) })
  const answer = await withSpawn(spawn, () => save(root, input))
  assert.ok(landed(), JSON.stringify(answer))
  return answer
}

const readsStaged = { when: (args) => args.includes("--name-status") }

test("a tidy's move whose old file another commit deletes still ends as one move", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  git(root, ["mv", "notes/a.md", "notes/moved.md"])
  const input = { paths: ["notes/a.md", "notes/moved.md"], tidy: true }
  let answer = await savedAround(root, input, () => landElsewhere(root, { "notes/a.md": null }), readsStaged)
  if (answer.status !== "committed") {
    assert.ok(stepSaying(stepsOf(answer), /already left notes\/a\.md the way you wanted.*make the same desk_save call again/u), JSON.stringify(answer))
    answer = await save(root, input)
  }
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]), "notes/b.md\nnotes/moved.md")
})

test("two files another commit deletes: the one you were deleting needs nothing, the one you were editing is asked for", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  rmSync(path.join(root, "notes/a.md"))
  write(root, { "notes/b.md": "base\nour line\n" })
  const answer = await savedAround(root, { paths: ["notes/a.md", "notes/b.md"] }, () => assert.ok(commitHere(root, ["rm", "-q", "-f", "notes/a.md", "notes/b.md"])), { after: false })
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  const steps = stepsOf(answer)
  assert.match(stepSaying(steps, /already left notes\/a\.md the way you wanted/u)?.step ?? "", /nothing is left to do there\.$/u, JSON.stringify(answer))
  assert.ok(stepSaying(steps, /no longer has notes\/b\.md.*write it again/u), JSON.stringify(answer))
  assert.ok(!steps.some(({ argv = [] }) => argv.includes("restore") && argv.includes("notes/a.md")), JSON.stringify(steps))
})

test("a file the caller was deleting, put back here with text HEAD doesn't have, is never removed by a step", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  git(root, ["rm", "-q", "notes/a.md"])
  const answer = await savedAround(root, { paths: ["notes/a.md"] }, () => {
    mkdirSync(path.join(root, "notes"), { recursive: true })
    write(root, { "notes/a.md": "only here\n" })
    landElsewhere(root, { "notes/a.md": THEIRS })
  }, readsStaged)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  const step = stepSaying(stepsOf(answer), /You were deleting notes\/a\.md/u)
  assert.ok(step, JSON.stringify(answer))
  assert.equal(step.argv, undefined)
})

test("a new file another session committed and took out of Git again is named, and stays on disk", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  write(root, { "notes/new.md": "ours\n" })
  const answer = await savedAround(root, { paths: ["notes/new.md"] }, () => {
    assert.ok(commitHere(root))
    assert.ok(commitHere(root, ["rm", "-q", "--cached", "notes/new.md"]))
  })
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  assert.ok(names(answer, "notes/new.md"), JSON.stringify(answer))
  assert.equal(await onDisk(root, "notes/new.md"), "ours\n")
})

test("commits that land without pause still get an answer, and every one is kept", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  edit(root)
  let count = 0
  const every = Array.from({ length: 200 }, (_, i) => i + 3)
  const { answer } = await saveWhile(every, () => landElsewhere(root, { "notes/a.md": `theirs ${count += 1}\n` }), () => save(root, { paths: ["notes/a.md"] }))
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), `theirs ${count}`)
  assert.equal(git(root, ["rev-list", "--count", "HEAD"]), String(count + 1))
  assert.equal(await onDisk(root, "notes/a.md"), "base\nour line\n")
})

test("a merge of an older branch that never changed a file doesn't count as changing it", async () => {
  const root = await deskHolding({ "notes/a.md": "older\n", "notes/b.md": "base\n" })
  const old = git(root, ["rev-parse", "HEAD"])
  landElsewhere(root, { "notes/c.md": "side\n" })
  const side = git(root, ["rev-parse", "HEAD"])
  git(root, ["reset", "-q", "--hard", old])
  write(root, { "notes/a.md": "base\n" })
  assert.ok(commitHere(root, ["add", "notes/a.md"]))
  write(root, { "notes/b.md": "base\nour b\n" })
  const answer = await savedAround(root, { paths: ["notes"] }, () => {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "elsewhere-index") }
    git(root, ["read-tree", "HEAD"], { env })
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${git(root, ["rev-parse", `${side}:notes/c.md`])},notes/c.md`], { env })
    git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-p", side, "-m", "merge"])])
  }, { when: (args) => args.includes("--others") })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.ok(!names(answer, "notes/a.md"), JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base")
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "base\nour b")
  assert.equal(git(root, ["show", "HEAD:notes/c.md"]), "side")
})

test("commits that cancel out don't stop the caller's own edit of that file", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  edit(root)
  const answer = await savedAround(root, { paths: ["notes"] }, () => {
    landElsewhere(root, { "notes/a.md": THEIRS })
    landElsewhere(root, { "notes/a.md": "base\n" })
  })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base\nour line")
  assert.ok(!/Another commit changed/u.test(answer.desk_note ?? ""), JSON.stringify(answer))
})

test("text another session left here and then took back in Git is named when the save stops", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  write(root, { "notes/a.md": "base\nour line\n", "notes/b.md": "base\nour b\n" })
  const answer = await savedAround(root, { paths: ["notes"] }, () => {
    landElsewhere(root, { "notes/a.md": THEIRS })
    landElsewhere(root, { "notes/a.md": "base\n", "notes/b.md": THEIRS })
    write(root, { "notes/a.md": THEIRS })
  })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.ok(names(answer, "notes/a.md"), JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:notes/a.md"]), "base")
})

test("a file another session edits and commits in this checkout needs nothing from the caller", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  edit(root)
  const answer = await savedAround(root, { paths: ["notes"] }, () => {
    write(root, { "notes/b.md": THEIRS })
    git(root, ["commit", "-q", "-m", "theirs", "--", "notes/b.md"])
    landElsewhere(root, { "notes/a.md": THEIRS })
  })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.ok(names(answer, "notes/a.md"), JSON.stringify(answer))
  assert.ok(!JSON.stringify(answer).includes("notes/b.md"), JSON.stringify(answer))
})

test("a file another session takes out of Git and leaves on disk is named when the save stops", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
  edit(root)
  const answer = await savedAround(root, { paths: ["notes"] }, () => {
    git(root, ["update-index", "--force-remove", "notes/b.md"])
    landElsewhere(root, { "notes/a.md": THEIRS, "notes/b.md": null })
  })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.ok(names(answer, "notes/b.md"), JSON.stringify(answer))
  assert.equal(await onDisk(root, "notes/b.md"), "base\n")
})

test("a repository's first commit that adds a file where the caller has a folder says how to finish", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n" })
  git(root, ["update-ref", "-d", "HEAD"])
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: THEIRS })
  const theirs = git(root, ["commit-tree", git(root, ["mktree"], { input: `100644 blob ${blob}\tnotes\n` }), "-m", "theirs"])
  const answer = await savedAround(root, { paths: ["notes/a.md"] }, () => git(root, ["update-ref", "HEAD", theirs]), readsStaged)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /notes can't be both a file and a folder/u)
  renameSync(path.join(root, "notes"), path.join(root, "ours"))
  runStep(root, stepSaying(stepsOf(answer), /to take their version/u))
  assert.equal((await save(root, { paths: ["ours"] })).status, "committed")
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]), "notes\nours/a.md")
})

test("a file the caller made into a folder while another commit edited it is not called theirs to move", async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", thing: "base\n" })
  rmSync(path.join(root, "thing"))
  mkdirSync(path.join(root, "thing"))
  write(root, { "thing/x.md": "ours\n" })
  git(root, ["add", "-A"])
  const answer = await savedAround(root, { paths: ["thing", "thing/x.md"] }, () => landElsewhere(root, { thing: THEIRS }), readsStaged)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.equal(stepSaying(stepsOf(answer), /Another commit changed thing/u), undefined, JSON.stringify(answer))
  assert.equal(git(root, ["show", "HEAD:thing"]), THEIRS.trim())
  assert.equal(await onDisk(root, "thing/x.md"), "ours\n")
  const steps = stepsOf(answer).map(({ step }) => step)
  const [ours, move, theirs] = [/^To save yours as well/u, /first move everything of yours at thing /u, /still only to keep the other version/u].map((words) => steps.findIndex((step) => words.test(step)))
  assert.ok(ours >= 0 && ours < move && move < theirs, JSON.stringify(answer))
  assert.equal((await save(root, { paths: ["thing", "thing/x.md"] })).status, "committed")
  assert.equal(git(root, ["show", "HEAD:thing/x.md"]), "ours")
})

for (const [what, act] of [
  ["replaces", (root, files) => {
    write(root, Object.fromEntries(files.map((file) => [file, THEIRS])))
    return commitHere(root, ["add", "notes"])
  }],
  ["deletes", (root, files) => commitHere(root, ["rm", "-q", "-f", ...files])],
]) {
  for (const count of [1, 7]) {
    test(`a commit here that ${what} ${count} of the caller's files is reported without a long list`, async () => {
      const files = Array.from({ length: count }, (_, i) => `notes/${i}.md`)
      const root = await deskHolding({ "notes/keep.md": "base\n", ...Object.fromEntries(files.map((file) => [file, "base\n"])) })
      write(root, Object.fromEntries(files.map((file) => [file, "base\nour line\n"])))
      const answer = await savedAround(root, { paths: ["notes"] }, () => assert.ok(act(root, files)))
      const note = `${answer.desk_note} ${answer.commit?.reason}`
      assert.notEqual(answer.status, "committed", JSON.stringify(answer))
      assert.match(note, /Another commit changed notes\/0\.md/iu)
      if (answer.status === "nothing_to_commit") assert.equal(/ and 2 more/u.test(note), count === 7, note)
    })
  }
}

test("a conflict that another session's merge leaves during a save is never committed", { skip: windows ? "the same there, and slow" : false }, async () => {
  let stopped = 0
  for (let nth = 3; nth < 80; nth += 1) {
    const root = await deskHolding({ "notes/a.md": "base\n" })
    edit(root)
    const { answer, raced } = await saveWhile(nth, () => putInConflict(root, "notes/a.md"), () => save(root, { paths: ["notes/a.md"] }))
    if (!raced) break
    const said = `after Git call ${nth}: ${JSON.stringify(answer)}`
    assert.match(git(root, ["show", "HEAD:notes/a.md"]), /^base(?:\nour line)?$/u, said)
    if (/Git holds notes\/a\.md in conflict/u.test(answer.commit?.reason ?? "")) {
      stopped += 1
      assert.notEqual(answer.status, "committed", said)
      assert.equal(git(root, ["log", "--format=%s"]), "seed", said)
    }
  }
  assert.ok(stopped > 0)
})

// Git before 2.36, which has no `git hook run`. It fails when asked where the hook `broken` is, with `older` it is one before 2.31, which prints `--path-format=absolute` back, and with `german` it says so in German unless asked for English.
async function withOldGit(root, { broken, older = false, german = false }, act) {
  const real = realSpawn("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  const bin = await fs.mkdtemp(path.join(root, ".git", "old-"))
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor word in "$@"; do\n  [ "$word" = hook ] && { ${german ? `[ "$LC_ALL" = C ] || { echo "git: 'hook' ist kein Git-Befehl. Siehe 'git --help'." >&2; exit 1; }; ` : ""}echo "git: 'hook' is not a git command. See 'git --help'." >&2; exit 1; }\n  ${broken ? `[ "$word" = hooks/${broken} ] && { echo 'fatal: no answer' >&2; exit 128; }` : ":"}\ndone\n${older ? "for word do\n  shift\n  [ \"$word\" = --path-format=absolute ] && { echo \"$word\"; continue; }\n  set -- \"$@\" \"$word\"\ndone\n" : ""}exec "${real}" "$@"\n`, { mode: 0o755 })
  const before = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${before}`
  try {
    return await act()
  } finally {
    process.env.PATH = before
  }
}

for (const broken of [undefined, "pre-commit", "post-commit"]) {
  test(`on a Git that has no \`git hook run\`, ${broken ? `a ${broken} hook Git can't find the place of stops the commit` : "the hook that follows a commit runs too"}`, { skip: windows ? "the stand-in for an old Git is a shell script" : false }, async () => {
    const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n" })
    git(root, ["rm", "-q", "notes/a.md"])
    // Desk works out where a hook is by itself unless the repository names its own folder for them.
    if (broken) git(root, ["config", "core.hooksPath", ".git/hooks"])
    const ran = path.join(root, ".git/hook-ran")
    for (const hook of ["pre-commit", "post-commit"]) writeFileSync(path.join(root, ".git/hooks", hook), `#!/bin/sh\necho ${hook} >> .git/hook-ran\n`, { mode: 0o755 })
    const answer = await withOldGit(root, { broken }, () => save(root, { paths: ["notes/a.md"] }))
    if (broken) {
      assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
      assert.ok(answer.commit.reason.includes(`Git could not say where the repository's ${broken} hook is: fatal: no answer`), answer.commit.reason)
      assert.equal(git(root, ["log", "--format=%s"]), "seed")
      assert.equal(existsSync(ran) && readFileSync(ran, "utf8").includes(broken), false)
      return
    }
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    const read = () => existsSync(ran) ? readFileSync(ran, "utf8") : ""
    for (let waited = 0; waited < 20_000 && !read().includes("post-commit"); waited += 50) await new Promise((done) => setTimeout(done, 50))
    assert.equal(read(), "pre-commit\npost-commit\n")
  })
}

test("on an old Git that answers in German, a deletion runs the repository's hooks and commits, and an edit is told to update Git", { skip: windows ? "the stand-in for an old Git is a shell script" : false }, async () => {
  const root = await deskHolding({ "notes/a.md": "base\n", "notes/b.md": "base\n", "notes/c.md": "base\n" })
  git(root, ["config", "core.hooksPath", ".husky"])
  await fs.mkdir(path.join(root, ".husky"))
  const attempt = (file) => withOldGit(root, { german: true }, () => save(root, { paths: [file] }))
  git(root, ["rm", "-q", "notes/a.md"])
  const unhooked = await attempt("notes/a.md")
  assert.equal(unhooked.status, "committed", JSON.stringify(unhooked))
  const hooks = ["pre-commit", "prepare-commit-msg", "commit-msg"]
  for (const hook of hooks) writeFileSync(path.join(root, ".husky", hook), `#!/bin/sh\necho ${hook} >> .git/hook-ran\n`, { mode: 0o755 })
  git(root, ["rm", "-q", "notes/b.md"])
  const hooked = await attempt("notes/b.md")
  assert.equal(hooked.status, "committed", JSON.stringify(hooked))
  assert.equal(readFileSync(path.join(root, ".git/hook-ran"), "utf8"), `${hooks.join("\n")}\n`)
  write(root, { "notes/c.md": "mine\n" })
  const edit = await attempt("notes/c.md")
  assert.equal(edit.status, "commit_failed", JSON.stringify(edit))
  assert.match(edit.commit.reason, /needs Git 2\.36 or later/u)
})

const HOOK_HOMES = {
  "the default folder": { folder: ".git/hooks" },
  "a relative `core.hooksPath`": { folder: ".husky", hooksPath: ".husky" },
  "an absolute `core.hooksPath`": { folder: ".husky", hooksPath: (root) => path.join(root, ".husky") },
  "a relative `core.hooksPath` and a desk inside the repository": { folder: ".husky", hooksPath: ".husky", desk: "desk" },
  "a linked worktree": { folder: ".git/hooks", linked: true },
  "a linked worktree with a relative `core.hooksPath`": { folder: ".husky", hooksPath: ".husky", linked: true },
  "a `core.hooksPath` with a line break in its name": { folder: "hu\nsky", hooksPath: "hu\nsky" },
}
for (const [name, { folder, hooksPath, desk = "", linked }] of Object.entries(HOOK_HOMES)) {
  test(`on a Git older than 2.31, a hook in ${name} still stops the commit, and with no hook it is made`, { skip: windows ? "the stand-in for an old Git is a shell script" : false }, async () => {
    const root = await deskHolding({ [path.posix.join(desk, "notes/a.md")]: "base\n", "other.md": "base\n" })
    if (hooksPath) git(root, ["config", "core.hooksPath", typeof hooksPath === "string" ? hooksPath : hooksPath(root)])
    const checkout = linked ? path.join(root, ".git", "linked") : root
    if (linked) git(root, ["worktree", "add", "-q", "-b", "linked", checkout])
    const home = path.join(hooksPath === undefined ? root : checkout, folder)
    await fs.mkdir(home, { recursive: true })
    const hook = path.join(home, "pre-commit")
    writeFileSync(hook, "#!/bin/sh\necho 'not today' >&2\nexit 1\n", { mode: 0o755 })
    git(checkout, ["rm", "-q", path.posix.join(desk, "notes/a.md")])
    await fs.mkdir(path.join(checkout, desk), { recursive: true })
    const attempt = () => withOldGit(root, { older: true }, () => save(path.join(checkout, desk), { paths: ["notes/a.md"] }))
    const refused = await attempt()
    assert.equal(refused.status, "commit_failed", JSON.stringify(refused))
    assert.match(refused.commit.reason, /pre-commit hook refused the commit: not today/u)
    assert.equal(git(checkout, ["log", "--format=%s"]), "seed")
    await fs.rm(hook)
    const made = await attempt()
    assert.equal(made.status, "committed", JSON.stringify(made))
  })
}
