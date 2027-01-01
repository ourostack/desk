import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, existsSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { deliver, deliveryPaths, mergeDeskText, removeWorktree, replay, runner, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { parseMarkdownText, serializeMarkdown } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { bare, commit, git, mkShared, intercept, mkDiverged, write, card } from "./_sync_delivery.js"

const replayBatch = args => args.includes("diff-tree") && args.at(-1) === "--stdin"

test("replay uses literal conflict paths and keeps non-UTF-8 concurrent edits unpublished (#4657)", async () => {
  const { desk, elsewhere, origin } = await mkShared()
  const names = ["notes/[z].md", "notes/z.md"]
  const encoded = "notes/legacy.md"
  const legacy = seat => Buffer.from(`caf\xe9\n${seat}\n`, "latin1")
  const save = async (root, seat) => {
    for (const file of names) await write(root, file, `${file}\n${seat}\n`)
    git(root, ["add", "--", "notes"])
    git(root, ["commit", "-qm", `${seat} plain`])
    await commit(root, encoded, legacy(seat), `${seat} legacy`)
  }
  await save(desk, "base")
  git(desk, ["push", "-q"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await save(desk, "local")
  const localBlob = git(desk, ["rev-parse", `HEAD:${encoded}`])
  await save(elsewhere, "upstream")
  git(elsewhere, ["push", "-q"])
  const upstreamBlob = bare(origin, ["rev-parse", `main:${encoded}`])

  const outcome = deliver({ root: desk })
  assert.deepEqual(outcome.skipped.flatMap(entry => entry.paths), [encoded])
  assert.equal(git(desk, ["rev-parse", `HEAD:${encoded}`]), localBlob)
  assert.equal(bare(origin, ["rev-parse", `main:${encoded}`]), upstreamBlob)
  for (const file of names) {
    const merged = bare(origin, ["show", `main:${file}`]).trim().split(/\r?\n/u)
    assert.deepEqual(merged.sort(), [file, "local", "upstream"].sort())
  }
})

test("#3777: an unrelated last save cannot decide earlier card conflicts in the same replay", async (t) => {
  const { origin, desk, elsewhere } = await mkShared()
  const file = "release/ship/task.md"
  const save = async (root, hour, decision, target = file) => {
    const text = `---\ntitle: ${decision}\nupdated: 2026-12-21T08:00:00Z\n---\n\n**Next step:** Check ${decision}.\n`
    await write(root, target, text)
    git(root, ["add", "--", target])
    const stamp = `2026-12-21T${hour}:00:00Z`
    const result = spawnSync("git", ["-C", root, "commit", "-qm", decision], {
      encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(root, ["log", "-1", "--format=%ct"]).trim(), String(Date.parse(stamp) / 1000))
  }
  await save(desk, "08", "base")
  git(desk, ["push", "-q", "origin", "main"])
  git(elsewhere, ["pull", "-q", "--ff-only"])
  await save(elsewhere, "10", "upstream")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await save(desk, "09", "first")
  await save(desk, "11", "last")
  await save(desk, "12", "independent", "release/other/task.md")
  git(desk, ["fetch", "-q"])
  const onto = git(desk, ["rev-parse", "origin/main"]).trim()
  const commits = undeliveredCommits({ root: desk })
  const paths = deliveryPaths({ root: desk, env: process.env })
  const run = runner(spawnSync, desk)
  t.after(() => removeWorktree(run, paths))
  const noPrior = intercept(args => args.includes("log") && args.includes("--no-walk=unsorted"), () => ({ status: 128, stderr: "unreadable" }))
  const blocked = replay({ git: run, spawnGit: noPrior, paths, onto, commits, prefix: "", unread: [] })
  assert.deepEqual(blocked.skipped, [{ commit: commits[1], paths: [file] }])
  assert.match(git(desk, ["show", `${blocked.head}:${file}`]), /^title: upstream$/mu)
  const result = deliver({ root: desk })
  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.deepEqual(result.skipped, [])
  const text = bare(origin, ["show", `main:${file}`])
  assert.equal(parseMarkdownText(text, file).data.title, "last", text)
  assert.deepEqual(text.match(/^\*\*Next step:\*\* .*$/gmu), ["**Next step:** Check last."])
  assert.match(text, /Other edit to `title`: `"first"`/u)
  assert.match(text, /Other edit to `title`: `"upstream"`/u)
  assert.equal(await fs.readFile(path.join(desk, file), "utf8"), text)
})

test("#3777: a merged alias must still read the value on the side that supplied it", () => {
  const card = (title, scope) => `---\ntitle: &x ${title}\nscope: ${scope}\n---\n# Card\n`
  const base = card("Blue", "Base")
  const older = card("Green", "Green")
  const newer = card("Blue", "*x")
  const union = (_, o) => o
  for (const [ours, theirs] of [[older, newer], [newer, older]]) {
    assert.equal(mergeDeskText({ file: "track.md", base, ours, theirs, oursIsNewer: ours === newer, union }), null)
  }
  const safe = mergeDeskText({ base, ours: newer, theirs: card("Blue", "Green"), oursIsNewer: true, union })
  assert.equal(parseMarkdownText(safe, "task.md").data.scope, "Blue")
  assert.match(safe, /## Progress log[\s\S]*scope.*Green/u)
  const indirect = mergeDeskText({ base: newer, ours: card("Red", "*x"), theirs: card("Blue", "Green"), oursIsNewer: true, union })
  assert.equal(parseMarkdownText(indirect, "task.md").data.scope, "Red")
  assert.match(indirect, /## Progress log[\s\S]*scope.*Green/u)
})

test("#3777: matching card times use the commit order and make no claim about edit order", () => {
  const card = scope => `---\nscope: ${scope}\nupdated: 2026-12-21T10:00:00Z\n---\n# Track\n`
  for (const oursIsNewer of [true, false, undefined]) {
    const text = mergeDeskText({ base: card("base"), ours: card("here"), theirs: card("there"), oursIsNewer, union: (_, o) => o })
    assert.equal(parseMarkdownText(text, "track.md").data.scope, oursIsNewer ? "here" : "there")
    assert.match(text, oursIsNewer ? /## Progress log[\s\S]*there/u : /## Progress log[\s\S]*here/u)
    assert.doesNotMatch(text, /Earlier/u)
  }
})

test("#3777: a private value, including one inside a display field, never becomes a log excerpt", () => {
  const card = value => `---\nscope: ${value}\n---\n# Card\n`
  for (const value of ["ghp_example", "Avoid ghp_example", "[internal]"]) {
    const result = mergeDeskText({
      base: card("old"), ours: card("current"), theirs: card(value), oursIsNewer: true, union: (_, o) => o,
      keepHeader: () => "refs/desk/header-edits/local",
    })
    assert.match(result, /git show refs\/desk\/header-edits\/local/u)
    assert.ok(!result.includes(value))
  }
})

test("#3777: only divergent card values go to history, not formatting, comments or clocks", () => {
  const card = fields => `---\n${fields}---\n# Card\n`
  const base = card("scope: old\ntitle: Same\ncategory: removed\n")
  const early = card("scope: |-\n  first ruling\n  ## Steps\ntitle: 'Same' # private comment\nstatus: paused\n")
  const late = card("title: New\ncategory: work\nstatus: paused\n")
  for (const [ours, theirs] of [[early, late], [late, early]]) {
    const merge = file => mergeDeskText({ file, base, ours, theirs, oursIsNewer: ours === late, union: (_, o) => o })
    const result = merge("task.md")
    assert.deepEqual(parseMarkdownText(result, "task.md").data, { title: "New", category: "work", status: "paused" })
    assert.match(result, /scope.*first ruling\\n## Steps/u)
    assert.match(result, /category.*removed/u)
    assert.doesNotMatch(result, /edit to `(?:title|status)`|private comment|^## Steps$/mu)
    assert.equal(merge("other.md"), late)
  }
})

test("mergeDeskText keeps both bodies' lines and merges frontmatter key by key, the newer side winning a key both changed", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const base = "---\n# kept preface\ntitle: T\nstatus: doing\nowner: ari\ntags:\n  - one\nupdated: 2026-10-28T10:00:00Z\n---\nbody\n"
  const ours = "---\n# kept preface\ntitle: T\nstatus: review\nowner: ari\ntags:\n  - one\n  - two\nupdated: 2026-10-29T09:00:00Z\n---\nbody\nours line\n"
  const theirs = "---\n# new preface\ntitle: T\nstatus: done\ntags:\n  - one\nupdated: 2026-10-29T14:00:00Z\nsignoff: yes\n---\nbody\ntheirs line\n"
  const merged = mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })
  assert.equal(merged, "---\n# new preface\ntitle: T\nstatus: done\ntags:\n  - one\n  - two\nupdated: 2026-10-29T14:00:00Z\nsignoff: yes\n---\nbody\nours line\ntheirs line\n\n## Progress log\n\n- 2026-10-29: Earlier edit to `status`: `\"review\"`\n")

  // Without update times, the caller's commit-time answer decides; the older side's deletion of an untouched key stands.
  const plain = (fields) => `---\n${fields}---\nx\n`
  assert.equal(mergeDeskText({ base: plain("a: 1\nb: 1\n"), ours: plain("a: 2\nb: 1\n"), theirs: plain("a: 3\n"), oursIsNewer: true, union }), "---\na: 2\n---\nx\n")
  assert.equal(mergeDeskText({ base: plain("a: 1\n"), ours: plain("a: 2\n"), theirs: plain("a: 3\n"), oursIsNewer: false, union }), "---\na: 3\n---\nx\n")
  assert.equal(mergeDeskText({ base: plain("a: 1\nupdated: not a date\n"), ours: plain("a: 2\nupdated: not a date\n"), theirs: plain("a: 3\nupdated: not a date\n"), oursIsNewer: true, union }), "---\na: 2\nupdated: not a date\n---\nx\n")
  // A file without frontmatter on every side is one line merge; a header on one side only is left unresolved (it used to be line-unioned into the body).
  assert.equal(mergeDeskText({ base: "a\n", ours: "a\nc\n", theirs: "a\nb\n", oursIsNewer: true, union }), "a\nc\nb\n")
  assert.equal(mergeDeskText({ base: "a\n", ours: "---\nk: v\n---\na\n", theirs: "a\nb\n", oursIsNewer: true, union }), null)
})

// The header of a card is never joined by a line union: a union of two headers repeats every key. A merge that cannot
// be done safely returns null (unresolved), which `resolveConflict` reports as a skipped commit with its bytes intact.
test("mergeDeskText never line-unions a header: unsafe or ambiguous headers stay unresolved, a truly empty base merges additively", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  let unioned = 0
  const counting = (...args) => { unioned += 1; return union(...args) }
  const merge = (base, ours, theirs, extra = {}) => mergeDeskText({ base, ours, theirs, oursIsNewer: true, union: counting, ...extra })
  const card = (fields, body = "x\n") => `---\n${fields}---\n${body}`

  // Plain text, with no header anywhere, is still one line merge (also CRLF text that merely contains a --- rule later).
  assert.equal(merge("a\n", "a\nb\n", "a\nc\n"), "a\nb\nc\n")
  assert.equal(merge("", "a\r\n", "b\r\n"), "a\r\nb\r\n")
  assert.equal(merge("a\n", "a\n---\nk: v\n---\n", "a\nb\n"), "a\n---\nk: v\nb\n")

  // Empty base, both sides headed: identical keys once, one-sided keys kept, body unioned.
  assert.equal(merge("", card("title: T\nstatus: doing\n", "one\n"), card("title: T\nowner: ari\n", "two\n")), card("title: T\nstatus: doing\nowner: ari\n", "one\ntwo\n"))
  // Multiline and flow values are carried whole and never edited; a quoted key is not an identity Desk can bind, so it is unresolved.
  const rich = "note: |\n  title: not a key\n  more\nlist: [a, b]\n"
  assert.equal(merge("", card(rich), card(rich)), card(rich))
  assert.equal(merge("", card(rich.replace(/\n/gu, "\r\n"), "x\r\n"), card(rich.replace(/\n/gu, "\r\n"), "x\r\n")).includes("note: |\r\n"), true)
  assert.equal(merge("", card(`"quoted key": 1\n${rich}`), card(`"quoted key": 1\n${rich}`)), null)
  // The same key with different values on an empty base is not guessed, newer or not.
  unioned = 0
  assert.equal(merge("", card("title: T\nstatus: doing\n"), card("title: T\nstatus: done\n")), null)
  assert.equal(merge("", card("status: doing\n"), card("status: done\n"), { oursIsNewer: false }), null)
  assert.equal(unioned, 0)

  // A nonempty base without a header never becomes an empty base.
  assert.equal(merge("a\n", card("title: T\n"), card("title: T\n")), null)
  // One side headed beside a headerless side is ambiguous, whatever the base.
  assert.equal(merge("a\n", card("k: v\n", "a\n"), "a\nb\n"), null)
  assert.equal(merge("", "a\n", card("k: v\n")), null)
  // An opening fence with no closing one, and an already-repeated key, are corrupt on whichever side they are.
  assert.equal(merge("", "---\ntitle: T\nbody\n", card("title: T\n")), null)
  assert.equal(merge("", card("title: T\n"), "---\ntitle: T\nbody\n"), null)
  assert.equal(merge(card("title: T\n"), card("title: T\ncreated: 1\ncreated: 1\n"), card("title: T\n")), null)
  assert.equal(merge("", card("created: 1\ncreated: 1\n"), card("created: 1\ncreated: 1\n")), null)
  assert.equal(merge(card("title: T\ncreated: 1\ncreated: 1\n"), card("title: T\n"), card("title: T\n")), null)
  assert.equal(unioned, 0, "no header was ever unioned")
})

// A header's keys are matched by what the parser reads, not by spelling, and anything not provably safe stays unresolved.
test("mergeDeskText add/add: quoted, flow and merge-key headers are never joined into repeated or guessed metadata", () => {
  const union = (base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const merge = (ours, theirs, extra = {}) => mergeDeskText({ base: "", ours, theirs, oursIsNewer: true, union, ...extra })
  const card = (fields, body = "x\n") => `---\n${fields}---\n${body}`

  // The same key spelled quoted on one side and plain on the other is one key with two values.
  assert.equal(merge(card("\"title\": One\n"), card("title: Two\n")), null)
  assert.equal(merge(card("title: Two\n"), card("\"title\": One\n")), null)
  assert.equal(merge(card("\"title\": One\n"), card("title: One\nowner: ari\n")), null, "an equal value does not make an unsupported spelling supported")
  // A flow mapping is not concatenated with block fields.
  assert.equal(merge(card("{title: One}\n"), card("owner: ari\n")), null)
  assert.equal(merge(card("owner: ari\n"), card("{title: One}\n")), null)
  // A merge key hides a shared key whose values differ.
  assert.equal(merge(card("defaults: &d {status: doing}\n<<: *d\n"), card("status: done\n")), null)
  assert.equal(merge(card("status: done\n"), card("defaults: &d {status: doing}\n<<: *d\n"), { oursIsNewer: false }), null)
  // A shared key whose raw block is identical but whose alias reads a different value is not guessed, in either order or newer choice.
  const aliasOne = card("left: &x One\ntitle: *x\n")
  const aliasTwo = card("right: &x Two\ntitle: *x\n")
  for (const oursIsNewer of [true, false]) {
    assert.equal(merge(aliasOne, aliasTwo, { oursIsNewer }), null)
    assert.equal(merge(aliasTwo, aliasOne, { oursIsNewer }), null)
  }
  // The same alias reading the same value on both sides is safe.
  assert.equal(merge(card("left: &x One\ntitle: *x\n"), card("left: &x One\ntitle: *x\nowner: ari\n")), card("left: &x One\ntitle: *x\nowner: ari\n"))
  // Safe plain keys still merge, comments and multiline values are carried whole.
  const rich = "# note\ntitle: T\nbody: |\n  status: not a key\n"
  assert.equal(merge(card(rich), card("title: T\nowner: ari\n")), card(`${rich}owner: ari\n`))
})

// A three-way header merge works on raw spellings; its result is read back so a quoted and a plain spelling of one key never publish a repeated key.
test("mergeDeskText with a common header never returns a repeated key, whichever side spells it quoted", () => {
  let unioned = 0
  const union = (base, ours, theirs) => { unioned += 1; return `${ours}${theirs}` }
  const card = (fields) => `---\n${fields}---\nx\n`
  const base = card("title: Base\n")
  for (const oursIsNewer of [true, false]) {
    assert.equal(mergeDeskText({ base, ours: card("title: One\n"), theirs: card("\"title\": Two\n"), oursIsNewer, union }), null)
    assert.equal(mergeDeskText({ base, ours: card("\"title\": Two\n"), theirs: card("title: One\n"), oursIsNewer, union }), null)
  }
  assert.equal(mergeDeskText({ base: card("title: &old Base\n"), ours: card("title: One\n"), theirs: card("title: &old Base\nscope: *old\n"), oursIsNewer: true, union }), null)
  assert.equal(unioned, 0, "no body is unioned for an unresolved header")
  // The ordinary common-base policy is unchanged: the newer side wins a key both changed, a key only one changed is taken.
  assert.equal(mergeDeskText({ base: card("a: 1\nb: 1\n"), ours: card("a: 2\nb: 1\n"), theirs: card("a: 3\nb: 4\n"), oursIsNewer: true, union: (b, o) => o }), card("a: 2\nb: 4\n"))
})

test("mergeDeskText leaves a header that is not a plain mapping, or has text before its first key, unresolved", () => {
  const union = (base, ours) => ours
  const merge = (ours, theirs) => mergeDeskText({ base: "", ours, theirs, oursIsNewer: true, union })
  const card = (fields) => `---\n${fields}---\nx\n`
  assert.equal(merge(card("just a scalar\n"), card("just a scalar\n")), null)
  assert.equal(merge(card("- a\n- b\n"), card("- a\n- b\n")), null)
  // A complex key has no `key:` line, so its text before the first key cannot be carried.
  assert.equal(merge(card("? title\n: v\n"), card("? title\n: v\n")), null)
  // Blank lines and comments before the first key are carried, but two different ones are not guessed between.
  assert.equal(merge(card("# note\n\ntitle: T\n"), card("# note\n\ntitle: T\nowner: ari\n")), card("# note\n\ntitle: T\nowner: ari\n"))
  assert.equal(merge(card("# one\ntitle: T\n"), card("# two\nowner: ari\n")), null)
  // Joining the sides moves an alias behind the other side's redefinition of its anchor, so the result would read a different value.
  assert.equal(merge(card("x: &a 1\nz: &a 2\n"), card("x: &a 1\nw: *a\n")), null)
})

test("mergeDeskText only line-unions text with no header on all three inputs, and a byte-order-marked header is never unioned", () => {
  let unioned = 0
  const union = (base, ours, theirs) => { unioned += 1; return `${ours}${theirs}` }
  const merge = (base, ours, theirs) => mergeDeskText({ base, ours, theirs, oursIsNewer: true, union })

  // A headed base with both sides plain (the header was removed on both) is left unresolved.
  assert.equal(merge("---\nk: v\n---\na\n", "a\nb\n", "a\nc\n"), null)
  assert.equal(unioned, 0)
  // A header behind a byte-order mark is recognised as a header, never unioned, and its bytes are never rewritten.
  assert.equal(merge("", "\uFEFF---\ntitle: One\n---\nx\n", "\uFEFF---\ntitle: Two\n---\ny\n"), null)
  assert.equal(merge("", "\uFEFF---\ntitle: One\n---\nx\n", "a\n"), null)
  assert.equal(merge("\uFEFF---\nk: v\n---\na\n", "a\nb\n", "a\nc\n"), null)
  assert.equal(unioned, 0)
  // Ordinary all-plain text, with or without a base, still unions (a byte-order mark before plain text is plain).
  assert.equal(merge("a\n", "a\nb\n", "a\nc\n"), "a\nb\na\nc\n")
  assert.equal(merge("", "\uFEFFa\n", "b\n"), "\uFEFFa\nb\n")
  assert.equal(unioned, 2)
})

// The real replay path: both machines add the same card path (an add/add conflict has an empty base). A line union of the two
// headers used to publish every key twice. This reproduces two copies only; it does not explain a card with 41 copies.
test("an add/add card conflict with differing headers is never published with repeated keys; the commit stays skipped and the remote bytes stay", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  const theirs = "---\ntitle: New\nstatus: done\ncreated: 2026-10-29T09:00:00Z\nupdated: 2026-10-29T09:00:00Z\n---\n\n## Progress\n\n- elsewhere\n"
  const ours = "---\ntitle: New\nstatus: doing\ncreated: 2026-10-29T10:00:00Z\nupdated: 2026-10-29T10:00:00Z\n---\n\n## Progress\n\n- desk\n"
  await commit(elsewhere, "tasks/new.md", theirs, "elsewhere: add card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/new.md", ours, "desk: add card")

  const result = deliver({ root: desk })

  const landed = bare(origin, ["show", "main:tasks/new.md"])
  for (const key of ["title", "status", "created", "updated"]) {
    assert.equal(landed.split("\n").filter((line) => line.startsWith(`${key}:`)).length, 1, `${key} is written once:\n${landed}`)
  }
  assert.equal(landed, theirs, "the remote's card is untouched")
  assert.deepEqual(result.delivered, [], JSON.stringify(result))
  assert.deepEqual(result.skipped.map((item) => item.paths), [["tasks/new.md"]])
  assert.equal(git(desk, ["show", "HEAD:tasks/new.md"]), ours, "the desk's own card is untouched")
})

test("an add/add card conflict with identical shared and one-sided keys replays to one header", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/new.md", "---\ntitle: New\nstatus: doing\n---\nremote body\n", "elsewhere: add card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/new.md", "---\ntitle: New\nowner: ari\n---\nlocal body\n", "desk: add card")

  const result = deliver({ root: desk })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  // The newer side's keys come first: the desk's commit is the later one.
  assert.equal(bare(origin, ["show", "main:tasks/new.md"]), "---\ntitle: New\nowner: ari\nstatus: doing\n---\nremote body\nlocal body\n")
})

test("undeliveredCommits is null without an upstream, and leaves out commits already delivered as a resolved copy", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  await commit(desk, "tasks/b.md", "b\n", "b")
  const [first, second] = undeliveredCommits({ root: desk })
  assert.deepEqual(undeliveredCommits({ root: desk, delivered: [first] }), [second])
  git(desk, ["branch", "-q", "--unset-upstream"])
  assert.equal(undeliveredCommits({ root: desk }), null)
})

test("deliver refuses a checkout with no branch or upstream, and reports a fetch that fails or times out", async () => {
  const { desk } = await mkShared()
  await commit(desk, "tasks/a.md", "a\n", "a")
  const fetchFails = (answer) => intercept((args) => args.includes("fetch"), answer)
  assert.deepEqual(deliver({ root: desk, spawnGit: fetchFails(() => ({ status: 1, stdout: "", stderr: "\nfatal: refusing for an odd reason\n" })) }),
    { state: "failed", reason: "fetch_failed", error: "fatal: refusing for an odd reason", delivered: [], skipped: [] })
  assert.equal(deliver({ root: desk, spawnGit: fetchFails(() => ({ status: null, stdout: null, stderr: null })) }).reason, "deadline")
  git(desk, ["checkout", "-q", "--detach"])
  assert.equal(deliver({ root: desk }).reason, "no_upstream")
})

test("deliver stops at once when the push fails for an unreachable remote, and reports a worktree it cannot make", async () => {
  const { desk } = await mkDiverged()
  let pushes = 0
  const unreachable = intercept((args) => args.includes("push"), () => {
    pushes += 1
    return { status: 128, stdout: "", stderr: "fatal: unable to access 'https://example.invalid/desk.git/': Could not resolve host: example.invalid\n" }
  })
  assert.equal(deliver({ root: desk, spawnGit: unreachable }).reason, "unreachable")
  assert.equal(pushes, 1)
  const noWorktree = intercept((args) => args.includes("worktree") && args.includes("add"), () => ({ status: 128, stdout: "", stderr: "fatal: no space left on device\n" }))
  assert.deepEqual(deliver({ root: desk, spawnGit: noWorktree }), { state: "failed", reason: "replay_failed", error: "git worktree add exited 128: no space left on device", delivered: [], skipped: [] })
})

test("a worktree Git refuses to add because another worker's is half made is added on the next try, and one it keeps refusing is reported", async () => {
  const half = { status: 128, stdout: "", stderr: "Preparing worktree (detached HEAD 488de6e)\nfatal: failed to read .git/worktrees/other/commondir: No error\n" }
  const refusing = (times) => {
    let adds = 0
    const spawnGit = intercept((args) => args.includes("worktree") && args.includes("add") && (adds += 1) <= times, () => half)
    return { spawnGit, adds: () => adds }
  }
  const { desk, elsewhere } = await mkShared()
  await commit(elsewhere, "tasks/other.md", "o\n", "elsewhere")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/b.md", "b\n", "here")
  git(desk, ["fetch", "-q"])
  const always = refusing(Infinity)
  assert.equal(deliver({ root: desk, spawnGit: always.spawnGit }).reason, "replay_failed")
  assert.equal(always.adds(), 5)
  assert.equal(deliver({ root: desk, spawnGit: refusing(2).spawnGit }).state, "delivered")
})

test("a worktree whose folder another worker's prune removed mid-add is added on the next try", async () => {
  // `git worktree prune` deletes `.git/worktrees` once it is empty, between another add making that folder and its own one inside it.
  const pruned = [
    "Preparing worktree (detached HEAD 872d563)\nfatal: could not create directory of '.git/worktrees/x.deliver': No such file or directory\n",
    "Preparing worktree (detached HEAD a541002)\nfatal: could not open '.git/worktrees/x.deliver/locked' for writing: No such file or directory\n",
  ]
  for (const stderr of pruned) {
    const { desk, elsewhere } = await mkShared()
    await commit(elsewhere, "tasks/other.md", "o\n", "elsewhere")
    git(elsewhere, ["push", "-q", "origin", "main"])
    await commit(desk, "tasks/b.md", "b\n", "here")
    let adds = 0
    const spawnGit = intercept((args) => args.includes("worktree") && args.includes("add") && (adds += 1) === 1, () => ({ status: 128, stdout: "", stderr }))
    assert.equal(deliver({ root: desk, spawnGit }).state, "delivered", stderr)
    assert.equal(adds, 2)
  }
})

test("mergeDeskText repeated concurrent status/flow/returns merges never duplicate created, flow, or returns keys (#2464)", () => {
  const union = (_base, ours, theirs) => [...new Set([...ours.split("\n"), ...theirs.split("\n")])].filter(Boolean).join("\n") + "\n"
  const cardOf = (fields, body = "\n# Leadership update deck\n") => serializeMarkdown(fields, body)

  let currentData = {
    schema_version: 1,
    title: "Leadership update deck",
    track: "tex-lt-review",
    status: "validating",
    created: "2026-11-30T16:45:41Z",
    updated: "2026-12-01T10:00:00Z",
    flow: {
      since: "created",
      rev: 1,
      reached: "validating",
      first_validating_at: "2026-12-01T09:00:00Z",
      first_delivered_at: null,
      delivered_at: null,
      deliveries: 0,
    },
    returns: ["2026-12-01T09:30:00Z | validating -> processing | agent_error"],
  }
  let base = cardOf(currentData)

  for (let round = 1; round <= 10; round += 1) {
    const pad = String(round).padStart(2, "0")
    const oursData = {
      ...currentData,
      status: round % 2 === 1 ? "done" : "processing",
      updated: `2026-12-05T11:${pad}:00Z`,
      flow: {
        ...currentData.flow,
        rev: currentData.flow.rev + 1,
        reached: "done",
        first_delivered_at: currentData.flow.first_delivered_at ?? `2026-12-05T11:${pad}:00Z`,
        delivered_at: `2026-12-05T11:${pad}:00Z`,
        deliveries: currentData.flow.deliveries + 1,
      },
      returns: [...currentData.returns, `2026-12-05T11:${pad}:00Z | done -> processing | changed_ask`],
    }
    const theirsData = {
      ...currentData,
      status: "validating",
      updated: `2026-12-05T10:${pad}:00Z`,
      flow: {
        ...currentData.flow,
        rev: currentData.flow.rev + 1,
      },
      returns: [...currentData.returns, `2026-12-05T10:${pad}:00Z | validating -> processing | external`],
    }
    const merged = mergeDeskText({
      base,
      ours: cardOf(oursData, `\n# Body\n- ours round ${round}\n`),
      theirs: cardOf(theirsData, `\n# Body\n- theirs round ${round}\n`),
      oursIsNewer: true,
      union,
    })
    assert.notEqual(merged, null, `round ${round} merged cleanly`)
    const parsed = parseMarkdownText(merged, "task.md")
    assert.equal(parsed.data.created, "2026-11-30T16:45:41Z")
    assert.equal((merged.match(/^created:/gmu) ?? []).length, 1, `round ${round}: single created key`)
    assert.equal((merged.match(/^flow:/gmu) ?? []).length, 1, `round ${round}: single flow key`)
    assert.equal((merged.match(/^returns:/gmu) ?? []).length, 1, `round ${round}: single returns key`)
    currentData = parsed.data
    base = merged
  }

  // Zero-indent block sequence under returns stays unresolved rather than corrupting or duplicating keys.
  const zeroIndent = base.replace(/returns:\n {2}- /u, "returns:\n- ")
  assert.equal(mergeDeskText({ base: zeroIndent, ours: base, theirs: zeroIndent, oursIsNewer: true, union }), null)
})

// A desk can be far larger than the disk it is cloned on has room to copy (#589: a 7 GB desk on a host with 2 GB free).
// The replay worktree holds only the files the replayed commits touch, never a second copy of the whole desk.
test("the replay worktree checks out only the files the replayed commits touch", async () => {
  const { origin, desk, elsewhere } = await mkDiverged({ deskFile: "tasks/mine.md" })
  await commit(desk, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T14:00:00Z", progress: ["started", "desk progress"] }), "desk: card progress")
  await commit(elsewhere, "tasks/ship.md", card({ status: "doing", updated: "2026-10-29T09:00:00Z", progress: ["started", "elsewhere progress"] }), "elsewhere: card progress")
  git(elsewhere, ["push", "-q", "origin", "main"])
  const seen = []
  let pathReads = 0
  const watch = (cmd, args, opts) => {
    if (args.includes("diff-tree") && args.includes("--root")) pathReads++
    if (args.includes("cherry-pick") && !args.includes("--abort")) {
      const tree = args[args.indexOf("-C") + 1]
      seen.push(Object.fromEntries(["notes/shared.md", "notes/remote.md", "tasks/mine.md", "tasks/ship.md"].map((name) => [name, existsSync(path.join(tree, name))])))
    }
    return spawnSync(cmd, args, opts)
  }

  const result = deliver({ root: desk, spawnGit: watch })

  assert.equal(result.state, "delivered", JSON.stringify(result))
  assert.equal(result.delivered.length, 2)
  assert.equal(pathReads, 1, "a complete batch without archives needs no per-commit lookup")
  assert.ok(seen.length >= 2, "the replay ran in its own worktree")
  for (const files of seen) {
    assert.equal(files["notes/shared.md"], false, "a file no replayed commit touches is not checked out")
    assert.equal(files["notes/remote.md"], false, "a file only the remote changed is not checked out")
  }
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")
  assert.equal(bare(origin, ["show", "main:notes/shared.md"]), "shared notes\n", "files outside the replay are unchanged on the remote")
  assert.equal(bare(origin, ["show", "main:notes/remote.md"]), "remote\n")
  const landed = bare(origin, ["show", "main:tasks/ship.md"])
  assert.match(landed, /^- desk progress$/mu, "a conflict on a touched card still resolves")
  assert.match(landed, /^- elsewhere progress$/mu)
})

// Cherry-pick follows renames, so a conflict can land on a path no replayed commit touched. It still resolves.
test("a conflict that lands on a path the remote renamed, outside the replayed paths, still resolves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "notes/shared.md", "shared notes\nremote line\n", "elsewhere edits notes")
  git(elsewhere, ["mv", "notes/shared.md", "notes/moved.md"])
  git(elsewhere, ["commit", "-q", "-m", "elsewhere renames notes"])
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "notes/shared.md", "shared notes\ndesk line\n", "desk edits notes")

  const outcome = deliver({ root: desk })

  assert.deepEqual(outcome.skipped, [], JSON.stringify(outcome))
  assert.equal(outcome.delivered.length, 1)
  const landed = bare(origin, ["show", "main:notes/moved.md"])
  assert.match(landed, /^remote line$/mu)
  assert.match(landed, /^desk line$/mu)
})

// The touched-path list is read from the repository's top, whatever `diff.relative` says, and a wrong list never stops a conflict resolving.
test("in a desk below the repository top with diff.relative set, a conflicting card still resolves", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "desks/ari/tasks/card.md", "remote\n", "elsewhere card")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "desks/ari/tasks/card.md", "local\n", "desk card")
  git(desk, ["config", "diff.relative", "true"])

  const outcome = deliver({ root: path.join(desk, "desks", "ari") })

  assert.deepEqual(outcome.skipped, [], JSON.stringify(outcome))
  assert.equal(bare(origin, ["show", "main:desks/ari/tasks/card.md"]), "remote\nlocal\n")
})

test("a sparse replay still delivers when the touched paths cannot be read, and reports a worktree it cannot populate", async () => {
  const { origin, desk } = await mkDiverged()
  const noPaths = intercept(replayBatch, () => ({ status: 128, stdout: "", stderr: "fatal: bad object\n" }))
  const outcome = deliver({ root: desk, spawnGit: noPaths })
  assert.equal(outcome.state, "delivered", JSON.stringify(outcome))
  assert.equal(bare(origin, ["show", "main:tasks/mine.md"]), "mine\n")

  const second = await mkDiverged()
  const noPatternFile = intercept((args) => args.includes("--git-path"), () => ({ status: 128, stdout: "", stderr: "fatal: not a git repository\n" }))
  assert.deepEqual(deliver({ root: second.desk, spawnGit: noPatternFile }), { state: "failed", reason: "replay_failed", error: "git rev-parse exited 128: not a git repository", delivered: [], skipped: [] })
  const noReadTree = intercept((args) => args.includes("read-tree"), () => ({ status: 128, stdout: "", stderr: "fatal: no space left on device\n" }))
  assert.deepEqual(deliver({ root: second.desk, spawnGit: noReadTree }), { state: "failed", reason: "replay_failed", error: "git read-tree exited 128: no space left on device", delivered: [], skipped: [] })
})

test("a lone commit Desk cannot merge is left local, nothing is pushed, and the checkout stays where it is", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  await commit(elsewhere, "state.json", "{\"b\":1}\n", "elsewhere state")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "state.json", "{\"a\":1}\n", "desk state")
  const before = bare(origin, ["rev-parse", "main"])
  const outcome = deliver({ root: desk })
  assert.equal(outcome.state, "delivered")
  assert.deepEqual(outcome.delivered, [])
  assert.deepEqual(outcome.skipped.map((skip) => skip.paths), [["state.json"]])
  assert.deepEqual(outcome.checkout, { state: "behind", reason: "skipped_commits" })
  assert.equal(bare(origin, ["rev-parse", "main"]), before)
})

test("in a Crew workspace only the desk's own folder is merged automatically; binary and shared files stay real conflicts", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  for (const [file, remote, local] of [["desks/ari/tasks/card.md", "remote\n", "local\n"], ["_shared/team.md", "remote\n", "local\n"], ["desks/ari/blob.md", "remote\0\n", "local\0\n"]]) {
    await commit(elsewhere, file, remote, `elsewhere ${file}`)
    await commit(desk, file, local, `desk ${file}`)
  }
  git(elsewhere, ["push", "-q", "origin", "main"])
  const outcome = deliver({ root: path.join(desk, "desks", "ari") })
  assert.deepEqual(outcome.skipped.map((skip) => skip.paths), [["_shared/team.md"], ["desks/ari/blob.md"]])
  assert.equal(bare(origin, ["show", "main:desks/ari/tasks/card.md"]), "remote\nlocal\n")
})

test("a card one side deleted and the other changed keeps the changed copy, and two new copies of a log keep both", async () => {
  const { origin, desk, elsewhere } = await mkShared()
  git(elsewhere, ["rm", "-q", "tasks/ship.md"])
  git(elsewhere, ["commit", "-q", "-m", "elsewhere removes the card"])
  await commit(elsewhere, "log.jsonl", "{\"from\":\"b\"}\n", "elsewhere log")
  git(elsewhere, ["push", "-q", "origin", "main"])
  await commit(desk, "tasks/ship.md", card({ status: "done", updated: "2026-10-29T14:00:00Z", progress: ["started", "finished"] }), "desk finishes the card")
  await commit(desk, "log.jsonl", "{\"from\":\"a\"}\n", "desk log")
  const outcome = deliver({ root: desk })
  assert.deepEqual(outcome.skipped, [])
  assert.match(bare(origin, ["show", "main:tasks/ship.md"]), /^- finished$/mu)
  assert.equal(bare(origin, ["show", "main:log.jsonl"]), "{\"from\":\"b\"}\n{\"from\":\"a\"}\n")
  assert.equal(outcome.checkout.state, "caught_up")
})

test("a commit with nothing left to deliver is counted delivered, and one Git will not commit is left local", async () => {
  const { desk } = await mkDiverged()
  git(desk, ["commit", "-q", "--allow-empty", "-m", "desk: empty"])
  const delivered = deliver({ root: desk })
  assert.equal(delivered.delivered.length, 2)
  assert.deepEqual(delivered.skipped, [])

  const again = await mkShared()
  await commit(again.elsewhere, "notes/shared.md", "remote\n", "elsewhere notes")
  git(again.elsewhere, ["push", "-q", "origin", "main"])
  await commit(again.desk, "notes/shared.md", "local\n", "desk notes")
  const refuse = intercept((args) => args.includes("--continue"), () => ({ status: 1, stdout: "", stderr: "error: could not commit\n" }))
  assert.deepEqual(deliver({ root: again.desk, spawnGit: refuse }).skipped.map((skip) => skip.paths), [[]])
})
