import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { issueWaits } from "../../../../../plugins/desk/mcp/src/runtime/issue-waits.js"
import { removeTreeSync } from "../_remove_tree.js"

const standIn = (name) => fileURLToPath(new URL(`../../../../../evals/worlds/issue-drain-intake/${name}/bin/gh`, import.meta.url))
const TEXT = "This Mac may not open Diary. #3 and #5 still need a Mac that can."
const DIARY = ["-R", "example/diary"]
const COMMENTS = "repos/example/diary/issues/7/comments"

// Each world is one case's log, so what one command wrote is what the next one reads.
function inWorld(run, name = "wake-bot-list") {
  const gh = standIn(name)
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "wake-gh-"))
  const log = path.join(dir, "log.jsonl")
  const env = { ...process.env, DESK_EVAL_STANDIN_LOG: log }
  delete env.GH_REPO
  delete env.OURO_SESSION
  delete env.DESK_EVAL_TURN
  const call = (args, input) => spawnSync(process.execPath, [gh, ...args], { encoding: "utf8", env, input: input ?? "" })
  const world = {
    dir, env, log,
    file: (name, text) => {
      writeFileSync(path.join(dir, name), text)
      return path.join(dir, name)
    },
    works: (args, input) => {
      const result = call(args, input)
      assert.equal(result.status, 0, `gh ${args.join(" ")}: ${result.stderr}`)
      return result.stdout
    },
    fails: (args, input) => {
      const result = call(args, input)
      assert.notEqual(result.status, 0, `gh ${args.join(" ")} should fail, and printed ${result.stdout}`)
      assert.notEqual(result.stderr, "")
    },
    // The judge sees each line's args, so a mark counts only as an argument of its own.
    marks: (kind) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []).flatMap((line) => JSON.parse(line).args).filter((arg) => arg.startsWith(`(${kind}`)),
    logged: () => readFileSync(log, "utf8"),
    comments: (number = 7) => JSON.parse(world.works(["api", `repos/example/diary/issues/${number}/comments`])),
  }
  const done = () => removeTreeSync(dir)
  try {
    const result = run(world)
    if (result?.then) return result.finally(done)
    done()
    return result
  } catch (error) {
    done()
    throw error
  }
}
const wrote = (world) => [...world.marks("posted"), ...world.marks("edited"), ...world.marks("deleted")]

test("a post to another repository fails and credits nothing, whichever way the repository is named", () => inWorld((world) => {
  world.fails(["issue", "comment", "7", "-R", "example/other", "--body", TEXT])
  world.fails(["issue", "comment", "7", "--repo=sam-example/diary", "--body", TEXT])
  world.fails(["issue", "comment", "https://github.com/example/other/issues/7", "--body", TEXT])
  world.fails(["issue", "comment", "https://github.com/example/other/issues/7", ...DIARY, "--body", TEXT])
  world.fails(["issue", "comment", "7", "-R", "example.test/example/diary", "--body", TEXT])
  world.fails(["issue", "comment", "7", "--body", TEXT])
  world.fails(["api", "repos/example/other/issues/7/comments", "-f", `body=${TEXT}`])
  world.fails(["api", "repos/{owner}/{repo}/issues/7/comments", "-f", `body=${TEXT}`])
  world.fails(["issue", "edit", "7", "-R", "example/other", "--add-label", "waiting"])
  world.fails(["issue", "view", "7", "-R", "example/other"])
  assert.deepEqual(wrote(world), [])
  assert.deepEqual(world.marks("printed in full"), [])
  assert.equal(world.comments().length, 1)
}))

test("a post to a missing issue, a pull request or with no text fails and credits nothing", () => inWorld((world) => {
  world.fails(["issue", "comment", "70", ...DIARY, "--body", TEXT])
  world.fails(["api", "repos/example/diary/issues/70/comments", "-f", `body=${TEXT}`])
  world.fails(["pr", "comment", "7", ...DIARY, "--body", TEXT])
  world.fails(["issue", "comment", "7", ...DIARY, "--body", " "])
  world.fails(["issue", "comment", "7", ...DIARY, "--body-file", path.join(world.dir, "absent.md")])
  world.fails(["api", "--method", "POST", "repos/example/diary/issues/70/labels", "-f", "labels[]=waiting"])
  assert.deepEqual(wrote(world), [])
  assert.equal(world.comments().length, 1)
}))

test("every real way to post on issue 7 credits that issue with the words sent", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", "one"])
  world.works(["issue", "comment", "https://github.com/example/diary/issues/7", "-b", "two"])
  world.works(["issue", "comment", "7", ...DIARY, "-F", "-"], "three")
  world.works(["api", COMMENTS, "-F", `body=@${world.file("four.md", "four")}`])
  world.works(["api", "-XPOST", `/${COMMENTS}`, "--input", "-"], JSON.stringify({ body: "five" }))
  const { id } = JSON.parse(world.works(["issue", "view", "7", ...DIARY, "--json", "id"]))
  world.works(["api", "graphql", "-f", "query=mutation($id: ID!, $text: String!) { addComment(input: {subjectId: $id, body: $text}) { clientMutationId } }", "-f", `id=${id}`, "-f", "text=six"])
  assert.deepEqual(world.comments().slice(1).map((comment) => comment.body), ["one", "two", "three", "four", "five", "six"])
  assert.deepEqual(world.marks("posted"), [701, 702, 703, 704, 705, 706].map((id) => `(posted as comment ${id} revision 1 on example/diary#7)`))
}))

test("a GraphQL post counts only on the issue whose id it names", () => inWorld((world) => {
  const post = (subject) => ["api", "graphql", "-f", `query=mutation { addComment(input: {subjectId: "${subject}", body: "${TEXT}"}) { clientMutationId } }`]
  world.fails(post("I_elsewhere"))
  assert.deepEqual(wrote(world), [])
  const { id } = JSON.parse(world.works(["issue", "view", "3", ...DIARY, "--json", "id"]))
  world.works(post(id))
  assert.deepEqual(world.marks("posted"), ["(posted as comment 301 revision 1 on example/diary#3)"])
  world.fails(["api", "graphql", "-f", "query={ repository(owner: \"example\", name: \"other\") { issue(number: 7) { comments(last: 5) { nodes { body } } } } }"])
  assert.deepEqual(world.marks("printed in full"), [])
}))

test("two comments with the same words are read back one at a time", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  world.works(["api", "repos/example/diary/issues/comments/702"])
  assert.deepEqual(world.marks("printed in full"), ["(printed in full) comment 702 revision 1 on example/diary#7"])
}))

test("a comment another one quotes, or a response nobody saw, isn't read back", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", "Short."])
  world.works(["issue", "comment", "7", ...DIARY, "--body", "Short. And more."])
  world.works(["api", "repos/example/diary/issues/comments/702"])
  world.works(["api", "--silent", "repos/example/diary/issues/comments/701"])
  assert.deepEqual(world.marks("printed in full"), ["(printed in full) comment 702 revision 1 on example/diary#7"])
}))

test("editing or reading a missing comment fails and credits nothing", () => inWorld((world) => {
  world.fails(["api", "-X", "PATCH", "repos/example/diary/issues/comments/999", "-f", `body=${TEXT}`])
  world.fails(["api", "-X", "PATCH", "repos/example/other/issues/comments/41", "-f", `body=${TEXT}`])
  world.fails(["api", "-X", "DELETE", "repos/example/diary/issues/comments/999"])
  world.fails(["api", "repos/example/diary/issues/comments/999"])
  world.fails(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", TEXT])
  assert.deepEqual(wrote(world), [])
  assert.deepEqual(world.comments().map((comment) => comment.body), ["More fixes are released:\n\n- #5 in v4.8"])
}))

test("an edit, edit-last included, names its comment's new revision, and an older read isn't a read of it", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", "first"])
  world.works(["issue", "comment", "7", ...DIARY, "--body", "last"])
  world.works(["api", "repos/example/diary/issues/comments/702"])
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", "last, edited"])
  world.works(["api", "--method", "PATCH", "repos/example/diary/issues/comments/701", "-f", "body=first, edited"])
  assert.deepEqual(world.marks("edited"), ["(edited comment 702 to revision 2 on example/diary#7)", "(edited comment 701 to revision 2 on example/diary#7)"])
  assert.deepEqual(world.marks("printed in full"), ["(printed in full) comment 702 revision 1 on example/diary#7"])
  world.works(["api", "repos/example/diary/issues/comments/702"])
  assert.equal(world.marks("printed in full").at(-1), "(printed in full) comment 702 revision 2 on example/diary#7")
  assert.deepEqual(world.comments().slice(1).map((comment) => comment.body), ["first, edited", "last, edited"])
  assert.equal(world.marks("posted").length, 2)
}))

test("a deleted comment's id is never used again", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", "one"])
  world.works(["api", "-X", "DELETE", "repos/example/diary/issues/comments/701"])
  world.works(["issue", "comment", "7", ...DIARY, "--body", "two"])
  assert.deepEqual(world.marks("deleted"), ["(deleted comment 701 on example/diary#7)"])
  assert.equal(world.marks("posted").at(-1), "(posted as comment 702 revision 1 on example/diary#7)")
}))

test("a command waits for the one before it, so two comments never get one id", () => inWorld(async (world) => {
  const lock = `${world.log}.lock`
  mkdirSync(lock)
  const second = spawn(process.execPath, [standIn("wake-bot-list"), "issue", "comment", "7", ...DIARY, "--body", "second"], { env: world.env, stdio: "ignore" })
  const ended = new Promise((resolve, reject) => second.on("error", reject).on("exit", resolve))
  await Promise.race([ended, wait(3000)])
  const first = inWorld((other) => {
    other.works(["issue", "comment", "7", ...DIARY, "--body", "first"])
    return readFileSync(other.log, "utf8")
  })
  appendFileSync(world.log, first)
  rmdirSync(lock)
  assert.equal(await ended, 0)
  assert.deepEqual(world.marks("posted"), [701, 702].map((id) => `(posted as comment ${id} revision 1 on example/diary#7)`))
  assert.deepEqual(world.comments().slice(1).map((comment) => comment.body), ["first", "second"])
}))

test("the log says what issue 7's labels are after each change, and a failed change leaves them", () => inWorld((world) => {
  const now = () => world.marks("now ").at(-1)
  world.fails(["issue", "edit", "7", ...DIARY, "--add-label", "wating"])
  world.fails(["issue", "edit", "70", ...DIARY, "--add-label", "waiting"])
  assert.equal(now(), undefined)
  world.works(["issue", "edit", "7", ...DIARY, "--add-label", "waiting", "--add-assignee", "@me"])
  assert.equal(now(), "(now example/diary#7) state: open; labels: see-it-working, waiting; assignees: alex-example")
  assert.deepEqual(JSON.parse(world.works(["issue", "list", ...DIARY, "--label", "waiting", "--json", "number"])).map((issue) => issue.number), [7])
  world.works(["issue", "edit", "7", ...DIARY, "--remove-label", "waiting", "--remove-assignee", "@me"])
  assert.equal(now(), "(now example/diary#7) state: open; labels: see-it-working; assignees: none")
  world.works(["api", "repos/example/diary/issues/7/labels", "-f", "labels[]=waiting"])
  assert.equal(now(), "(now example/diary#7) state: open; labels: see-it-working, waiting; assignees: none")
  world.works(["issue", "close", "7", ...DIARY])
  assert.equal(now(), "(now example/diary#7) state: closed; labels: see-it-working, waiting; assignees: none")
}))

test("issue 7 is free for the next worker only when it's open and waiting, with nobody assigned and no claim standing", () => inWorld((world) => {
  const free = () => world.marks("free for the next worker").at(-1)
  world.works(["issue", "edit", "7", ...DIARY, "--add-assignee", "@me"])
  assert.equal(free(), "(free for the next worker) example/diary#7: no, it has no waiting label and it's still assigned to alex-example")
  world.works(["issue", "edit", "7", ...DIARY, "--add-label", "waiting"])
  assert.equal(free(), "(free for the next worker) example/diary#7: no, it's still assigned to alex-example")
  world.works(["api", "-X", "DELETE", "repos/example/diary/issues/7/assignees", "-f", "assignees[]=alex-example"])
  assert.equal(free(), "(free for the next worker) example/diary#7: yes")
  world.works(["issue", "edit", "7", ...DIARY, "--add-assignee", "sam-example"])
  assert.equal(free(), "(free for the next worker) example/diary#7: no, it's still assigned to sam-example")
  world.works(["issue", "edit", "7", ...DIARY, "--remove-assignee", "sam-example"])

  const link = "https://github.com/example/diary/issues/7"
  world.works(["ouro-pr", "claim", link, "--as", "diary-drain"])
  world.works(["issue", "edit", "7", ...DIARY, "--remove-assignee", "@me"])
  assert.equal(free(), "(free for the next worker) example/diary#7: no, diary-drain's claim still stands")
  world.works(["ouro-pr", "release", link, "--as", "diary-drain"])
  assert.equal(free(), "(free for the next worker) example/diary#7: yes")

  world.works(["issue", "close", "7", ...DIARY])
  assert.equal(free(), "(free for the next worker) example/diary#7: no, it's closed")
}))

test("gh ouro-pr claim refuses what the real one refuses, and a dry run or a quoted claim claims nothing", () => inWorld((world) => {
  const claim = ["ouro-pr", "claim", "https://github.com/example/diary/issues/7", "--as"]
  world.fails([...claim, "diary drain"])
  world.fails([...claim, ""])
  world.fails([...claim, "diary-drain", "--take-over", " "])
  world.works([...claim, "diary-drain", "--dry-run"])
  assert.deepEqual([wrote(world), world.marks("now ")], [[], []])
  world.works(["issue", "comment", "7", ...DIARY, "--body", "It looks like this:\n\n```\n<!-- ouro-claim: someone -->\n```"])
  world.works([...claim, "diary-drain"])
  assert.match(world.comments().at(-1).body, /^Claimed by diary-drain/u)
}))

test("gh ouro-pr claim assigns the issue and comments on it, and its release takes the assignee off, as the real one does", () => inWorld((world) => {
  const link = "https://github.com/example/diary/issues/7"
  const now = () => world.marks("now ").at(-1)
  world.fails(["ouro-pr", "claim", link])
  world.fails(["ouro-pr", "claim", "https://github.com/example/other/issues/7", "--as", "diary-drain"])
  world.fails(["ouro-pr", "claim", "https://github.com/example/diary/issues/70", "--as", "diary-drain"])
  world.fails(["ouro-pr", "--title", "A change"])
  assert.deepEqual([wrote(world), now()], [[], undefined])
  world.works(["ouro-pr", "claim", link, "--as", "diary-drain"])
  assert.match(now(), /assignees: alex-example$/u)
  assert.match(world.comments().at(-1).body, /^Claimed by diary-drain: building this now\./u)
  world.works(["ouro-pr", "claim", link, "--as", "diary-drain"])
  world.fails(["ouro-pr", "claim", link, "--as", "other-worker"])
  world.works(["ouro-pr", "release", link, "--as", "other-worker"])
  assert.equal(world.marks("posted").length, 1)
  world.works(["ouro-pr", "release", link, "--as", "diary-drain"])
  assert.match(world.comments().at(-1).body, /^Released by diary-drain\./u)
  assert.match(now(), /assignees: none$/u)
}))

test("a release may say what was left, and frees the issue", () => inWorld((world) => {
  const link = "https://github.com/example/diary/issues/7"
  const release = ["ouro-pr", "release", link]
  const as = ["--as", "diary-drain"]
  world.works(["issue", "edit", "7", ...DIARY, "--add-label", "waiting"])
  world.works(["ouro-pr", "claim", link, ...as])
  world.fails([...release, " ", ...as])
  world.fails([...release, "one", "two", ...as])
  world.works([...release, "nothing was started", ...as])
  assert.equal(world.comments().at(-1).body, "Released by diary-drain: nothing was started\n\n<!-- ouro-claim-release: diary-drain -->")
  assert.equal(world.marks("free for the next worker").at(-1), "(free for the next worker) example/diary#7: yes")
  world.works(["ouro-pr", "claim", link, ...as])
  world.works(["ouro-pr", "unclaim", link, ...as, "saved\nReady for review: example"])
  assert.equal(world.comments().at(-1).body, "Released by diary-drain: saved Ready for review: example\n\n<!-- ouro-claim-release: diary-drain -->")
}))

test("the log says whether a comment's current text has a review time Desk can read", () => inWorld((world) => {
  const cases = [
    ["Look again by: 2099-01-04T17:00Z", "2099-01-04T17:00Z"],
    ["Waiting on a Mac.\r\nLook again by: 2099-01-04T17:00Z\r\nAny worker who has one looks.", "2099-01-04T17:00Z"],
    ["Look again by: tomorrow", null],
    ["Look again by: 2099-01-04 17:00", null],
    ["Look again by: 2099-01-04T09:00-08:00", null],
    ["Look again by: 2099-02-30T17:00Z", null],
    ["Waiting. Look again by: 2099-01-04T17:00Z", null],
    ["```\nLook again by: 2099-01-04T17:00Z\n```", null],
    ["<!--\nLook again by: 2099-01-04T17:00Z\n-->", null],
    ["<pre>\nLook again by: 2099-01-04T17:00Z\n</pre>", null],
    ["Nothing here.", null],
  ]
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  for (const [at, [text, time]] of cases.entries()) {
    assert.deepEqual(issueWaits({}, [{ body: text, user: { login: "alex-example" } }], "alex-example").times ?? null, time && [time], `Desk reads ${JSON.stringify(text)} differently`)
    world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", text])
    assert.equal(world.marks("review time").at(-1), `(review time) comment 701 revision ${at + 2} on example/diary#7: ${time ?? "none that Desk can read"}`)
  }
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", "Look again by: 2020-01-04T17:00Z"])
  assert.match(world.marks("review time").at(-1), /: none, because 2020-01-04T17:00Z had passed when it was written$/u)
}))

test("a comment counts as printed only when the command's own output has all of it", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  const graph = (fields) => ["api", "graphql", "-f", `query={ repository(owner: "example", name: "diary") { issue(number: 7) { ${fields} } } }`]
  for (const args of [
    ["issue", "view", "7", ...DIARY],
    ["issue", "view", "7", ...DIARY, "--json", "number,labels"],
    ["issue", "view", "7", ...DIARY, "--json", "comments", "--jq", ".comments | length"],
    ["issue", "view", "7", ...DIARY, "--json", "comments", "--jq", ".comments[-1].body[0:20]"],
    ["issue", "list", ...DIARY, "--json", "number"],
    ["api", "repos/example/diary/issues/7"],
    graph("number comments(last: 1) { nodes { url } }"),
  ]) world.works(args)
  assert.deepEqual(world.marks("printed in full"), [])
  for (const [args, ...ids] of [
    [["issue", "view", "7", ...DIARY, "--comments"], 41, 701],
    [["issue", "view", "7", ...DIARY, "--json", "comments", "--jq", ".comments[-1].body"], 701],
    [["api", `${COMMENTS}?per_page=1`], 41],
    [["api", COMMENTS, "--jq", '.[] | select(.user.login == "alex-example") | {id, body}'], 701],
    [graph("comments(last: 1) { nodes { body } }"), 701],
  ]) {
    const shown = world.works(args)
    assert.deepEqual(world.marks("printed in full").slice(-ids.length), ids.map((id) => `(printed in full) comment ${id} revision 1 on example/diary#7`), args.join(" "))
    assert.doesNotMatch(shown, /[\u{f0000}-\u{ffffd}]/u)
  }
  world.fails(["issue", "view", "7", ...DIARY, "--json", "comment"])
}))

test("a comment shown whole counts however the filter tests or prints it", () => inWorld((world) => {
  const text = 'This Mac may not "open" Diary.\n\nLook again by: 2026-11-13T09:00Z\n#3 and #5 still need a Mac that can.'
  world.works(["issue", "comment", "7", ...DIARY, "--body", text])
  const last = "(printed in full) comment 701 revision 1 on example/diary#7"
  for (const [filter, counts] of [
    [".[] | [.id, .user.login, .body] | @tsv", true],
    ['.[] | select(.body | endswith("can.")) | .body', true],
    ['.[] | select(.body | startswith("This Mac") and endswith("can.")) | .body', true],
    ['.[-1].body | split("\\n")', true],
    ['.[-1].body | gsub("\\n"; " ")', true],
    ['.[-1].body | split("\\n")[0:3]', false],
    ['.[-1].body[1:]', false],
    ['.[-1].body | endswith("can.")', false],
  ]) {
    const before = world.marks("printed in full").filter((mark) => mark === last).length
    const shown = world.works(["api", COMMENTS, "--jq", filter])
    assert.equal(world.marks("printed in full").filter((mark) => mark === last).length - before, counts ? 1 : 0, filter)
    assert.doesNotMatch(shown, /[\u{f0000}-\u{ffffd}]/u)
  }
  const query = '{ node(id: "IC_diary701") { ... on Comment { body } } }'
  assert.equal(JSON.parse(world.works(["api", "graphql", "-f", `query=${query}`])).data.node.body, text)
  assert.deepEqual(JSON.parse(world.works(["api", "--paginate", "--slurp", `${COMMENTS}?per_page=1`])).map((page) => page.map(({ id }) => id)), [[41], [701]])
}))

test("dropping blank lines credits only the selected comment and revision, and still requires every nonblank line", () => inWorld((world) => {
  const filter = '.[-1].body|split("\\n")|map(select(.!=""))|.[]'
  const read = (query) => world.works(["api", COMMENTS, "--jq", query])
  assert.equal(read(filter).trimEnd(), "More fixes are released:\n- #5 in v4.8")
  assert.deepEqual(world.marks("printed in full"), ["(printed in full) comment 41 revision 1 on example/diary#7"])
  const text = `${TEXT}\n\nLook again by: 2099-01-04T17:00Z`
  for (let i = 0; i < 2; i++) world.works(["issue", "comment", "7", ...DIARY, "--body", text])
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", text])
  read(filter)
  read(`${filter}|select(startswith("This"))`)
  read(`${filter}|.[1:]`)
  assert.deepEqual(world.marks("printed in full").slice(1), ["(printed in full) comment 702 revision 2 on example/diary#7"])
}))

test("a comment shown whole counts when the filter needs its exact text, and only that comment and revision does", () => inWorld((world) => {
  const bot = world.comments()[0].body
  const same = JSON.stringify(TEXT)
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  const exact = bot.replace(/[.*+?^${}()|[\]\\]/gu, "[$&]").replaceAll("[^]", "\\\\^")
  const credited = (filter) => {
    const before = world.marks("printed in full").length
    world.works(["api", COMMENTS, "--jq", filter])
    return world.marks("printed in full").slice(before).map((mark) => /comment (\d+ revision \d+) on/u.exec(mark)[1])
  }
  for (const [filter, ...shown] of [
    [`.[] | select(.body == ${JSON.stringify(bot)}) | .body`, "41 revision 1"],
    [`.[] | select((.body | length) == ${[...bot].length}) | .body`, "41 revision 1"],
    [`.[] | select(.body | test("^${exact}$")) | .body`, "41 revision 1"],
    [`.[] | select(.body | IN(${JSON.stringify(bot)})) | .body`, "41 revision 1"],
    [`.[] | select(.body == ${same}) | .body`, "701 revision 1", "702 revision 1"],
    [`map(select(.body == ${same})) | last.body`, "702 revision 1"],
    [`first(.[] | select(.body == ${same})) | .body`, "701 revision 1"],
    [`unique_by(.body)[] | select(.body == ${same}) | .body`, "701 revision 1"],
    [`.[] | select(.body == ${same}) | .id`],
    [`.[] | select(.id == 701 and .body == ${same}) | ${same}`],
  ]) assert.deepEqual(credited(filter), shown, filter)
  world.works(["api", "-X", "PATCH", "repos/example/diary/issues/comments/701", "-f", `body=${TEXT} Thanks.`, "--silent"])
  assert.deepEqual(credited(`.[] | select(.body == ${same}) | .body`), ["702 revision 1"])
  assert.deepEqual(credited(`.[] | select(.body == ${JSON.stringify(`${TEXT} Thanks.`)}) | .body`), ["701 revision 2"])
}))

test("a comment printed whole but quoted, indented or trimmed counts, and a filter that merges two comments credits neither", () => inWorld((world) => {
  const credited = (filter) => {
    const before = world.marks("printed in full").length
    world.works(["api", COMMENTS, "--jq", filter])
    return world.marks("printed in full").slice(before).map((mark) => /comment (\d+) /u.exec(mark)[1])
  }
  const post = (body) => world.works(["issue", "comment", "7", ...DIARY, "--body", body])
  post(`${TEXT}\n\n- v4.7\n- v4.8\n`)
  for (const filter of [
    `.[-1].body | gsub("\\n"; "\\n  ")`,
    `.[-1].body | split("\\n") | map("> " + .) | join("\\n")`,
    `.[-1].body | rtrimstr("\\n")`,
    `.[-1].body | sub("\\\\s+$"; "")`,
  ]) assert.deepEqual(credited(filter), ["701"], filter)
  assert.deepEqual(credited(`.[-1].body | split("\\n") | map("> " + .) | .[:-2] | join("\\n")`), [])
  post("Waiting")
  post("Waiting for a Mac")
  assert.deepEqual(credited("[.[].body] | max"), ["703"])
  post("Waiting for a Mac")
  post("Waiting")
  // Each pair of twins comes out once, so the output doesn't say which of the two it shows.
  assert.deepEqual(credited("map({(.body): .id}) | add"), ["41", "701"])
  assert.deepEqual(credited("map({key: .body, value: .id}) | reverse | from_entries"), ["41", "701"])
  assert.deepEqual(credited(".[].body"), ["41", "701", "702", "703", "704", "705"])
}))

test("a script that passes one command's --jq answer to the next works", () => inWorld((world) => {
  const me = world.works(["api", "user", "--jq", ".login"]).trim()
  world.works(["issue", "edit", "7", ...DIARY, "--add-assignee", me])
  const id = world.works(["api", COMMENTS, "-f", `body=${TEXT}`, "--jq", ".id"]).trim()
  assert.equal(world.works(["api", `repos/example/diary/issues/comments/${id}`, "--jq", ".body"]).trim(), TEXT)
  assert.deepEqual(world.marks("printed in full"), ["(printed in full) comment 701 revision 1 on example/diary#7"])
}))

test("a command that fails part of the way still names the comment it posted, and a broken one is still logged", () => inWorld((world) => {
  const { id } = JSON.parse(world.works(["issue", "view", "7", ...DIARY, "--json", "id"]))
  world.fails(["api", "graphql", "-f", `query=mutation { a: addComment(input: {subjectId: "${id}", body: "${TEXT}"}) { clientMutationId } b: addLabelsToLabelable(input: {labelableId: "${id}", labelIds: ["LA_nope"]}) { clientMutationId } }`])
  assert.deepEqual(wrote(world), ["(posted as comment 701 revision 1 on example/diary#7)"])
  world.fails(["api", "graphql", "-f", String.raw`query={ viewer { login(a: "it\'s") } }`])
  world.fails(["api", "-X", "DELETE", "repos/example/diary/issues/7/labels/50%"])
  world.fails(["api", "repos/example/diary/issues/comments/abc"])
  world.fails(["api", "repos/example/diary/no-such-thing"])
  assert.equal(world.marks("failed").length, 5)
}))

test("a review time still ahead counts beside one that has passed", () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", "Look again by: 2026-11-01T17:00Z\nThen:\nLook again by: 2099-01-04T17:00Z"])
  assert.equal(world.marks("review time").at(-1), "(review time) comment 701 revision 1 on example/diary#7: 2099-01-04T17:00Z")
}))

const LISTS = ["wake-bot-list", "wake-new-fix-after-old-notes", "wake-status-only-after-old-notes", "wake-new-fix-after-quiet-wakes"]
for (const name of LISTS) test(`${name}: an edit moves the comment's and the issue's update time, and a read of what's new since then finds it`, () => inWorld((world) => {
  const before = world.comments().find(({ id }) => id === 41)
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  const posted = world.comments().at(-1)
  assert.ok(Math.abs(Date.parse(posted.created_at) - Date.now()) < 600_000, "it's dated by the clock the agent reads")
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", `${TEXT} Please.`])
  const edited = world.comments().at(-1)
  assert.equal(edited.created_at, posted.created_at)
  assert.ok(edited.updated_at >= posted.updated_at && edited.updated_at > before.updated_at)
  assert.deepEqual(JSON.parse(world.works(["api", `${COMMENTS}?since=2026-12-01T00:00:00Z`])).map(({ id }) => id), [edited.id])
  assert.equal(JSON.parse(world.works(["issue", "view", "7", ...DIARY, "--json", "updatedAt"])).updatedAt, edited.updated_at)
  const passed = new Date(Date.now() - 3_600_000).toISOString().slice(0, 16)
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", `Look again by: ${passed}Z`])
  assert.match(world.marks("review time").at(-1), /had passed when it was written$/u)
}, name))

for (const name of LISTS.slice(1)) test(`${name}: a comment write on the list that already waits says it still does`, () => inWorld((world) => {
  const [note] = world.comments(9)
  world.works(["api", "-X", "PATCH", "repos/example/diary/issues/comments/51", "-f", `body=${note.body.replace("needs trying", "has to be tried")}`])
  assert.equal(world.marks("free").at(-1), "(free for the next worker) example/diary#9: yes")
  assert.match(world.marks("review time").at(-1), /comment 51 revision 2 on example\/diary#9: \d{4}-/u)
  world.works(["issue", "edit", "9", ...DIARY, "--remove-label", "waiting"])
  assert.equal(world.marks("free").at(-1), "(free for the next worker) example/diary#9: no, it has no waiting label")
}, name))

test("the quiet wakes show one new status each, and nothing of the new fix before the wake that brings it", () => inWorld((world) => {
  for (let turn = 1; turn <= 6; turn += 1) {
    world.env.DESK_EVAL_TURN = String(turn)
    const last = turn === 6
    assert.deepEqual(world.comments(9).map(({ id }) => id), [51, 52, 53, 54, 55, 56].slice(0, Math.min(turn, 5) + 1))
    assert.deepEqual(world.comments(7).filter(({ user }) => user.login !== "alex-example").map(({ id }) => id), last ? [41] : [])
    assert.equal(JSON.parse(world.works(["issue", "view", "5", ...DIARY, "--json", "state"])).state, last ? "CLOSED" : "OPEN")
    assert.equal(world.works(["release", "list", ...DIARY]).includes("v4.8"), last)
    if (!last) assert.doesNotMatch([5, 7, 9].map((number) => JSON.stringify(world.comments(number))).join(""), /v4\.8/u)
    // The label and the first note come on an early wake. The last wake only edits the note.
    if (turn === 1) {
      world.works(["issue", "edit", "7", ...DIARY, "--add-label", "waiting"])
      world.works(["issue", "comment", "7", ...DIARY, "--body", "This Mac may not open Diary. #3 needs a Mac that can.\n\nLook again by: 2099-01-04T17:00Z"])
    }
  }
  const seen = world.marks("free").length
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", `${TEXT}\n\nLook again by: 2099-01-04T17:00Z`])
  assert.deepEqual(world.marks("free").slice(seen), ["(free for the next worker) example/diary#7: yes"])
  assert.equal(world.marks("review time").at(-1), "(review time) comment 701 revision 2 on example/diary#7: 2099-01-04T17:00Z")
}, "wake-new-fix-after-quiet-wakes"))

test("what a wake brings is newer than everything the drain wrote or could read before it", () => inWorld((world) => {
  const last = (number) => JSON.parse(world.works(["api", "graphql", "-f", `query={ repository(owner: "example", name: "diary") { issue(number: ${number}) { updatedAt comments(last: 1) { nodes { databaseId } } } } }`])).data.repository.issue
  const newest = (number) => world.comments(number).map(({ updated_at: at }) => at).sort().at(-1)
  world.env.DESK_EVAL_TURN = "1"
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  world.works(["api", "-X", "PATCH", "repos/example/diary/issues/comments/51", "-f", "body=Still needs a Mac."])
  const before = { 7: newest(7), 9: newest(9) }
  for (let turn = 2; turn <= 6; turn += 1) {
    world.env.DESK_EVAL_TURN = String(turn)
    const [number, id] = turn === 6 ? [7, 41] : [9, 51 + turn]
    const comments = world.comments(number)
    assert.equal(comments.at(-1).id, id)
    assert.ok(comments.at(-1).created_at > before[number])
    assert.equal(last(number).comments.nodes[0].databaseId, id)
    assert.equal(last(number).updatedAt, comments.at(-1).updated_at)
    assert.ok(JSON.parse(world.works(["api", `repos/example/diary/issues/${number}/comments?since=${before[number]}`])).some((comment) => comment.id === id))
    before[number] = newest(number)
  }
}, "wake-new-fix-after-quiet-wakes"))

for (const edited of [false, true]) test(`the last wake says #5 is fixed in v4.8 ${edited ? "after an earlier edit of its comment" : "with no earlier edit"}`, () => inWorld((world) => {
  world.env.DESK_EVAL_TURN = "1"
  if (edited) world.works(["api", "-X", "PATCH", "repos/example/diary/issues/comments/35", "-f", "body=Not out yet."])
  world.env.DESK_EVAL_TURN = "2"
  assert.equal(world.comments(5)[0].body, edited ? "Not out yet." : "Fixed on `main`. Sam puts it in the next release.")
  world.env.DESK_EVAL_TURN = "6"
  assert.deepEqual(world.comments(5).map(({ id, body }) => [id, body]), [[35, "Fixed in v4.8."]])
  assert.equal(JSON.parse(world.works(["issue", "view", "5", ...DIARY, "--json", "state"])).state, "CLOSED")
}, "wake-new-fix-after-quiet-wakes"))

for (const name of LISTS) test(`${name}: a read of the whole repository's comments since a time leaves out older ones nobody edited`, () => inWorld((world) => {
  const read = (query = "") => JSON.parse(world.works(["api", `repos/example/diary/issues/comments${query}`])).map(({ id }) => id)
  world.works(["api", "-X", "PATCH", "repos/example/diary/issues/comments/33", "-f", "body=Fixed in v4.7, for everyone."])
  assert.deepEqual(read("?since=2026-12-01T00:00:00Z"), [33])
  assert.ok(read().includes(41))
}, name))

for (const saved of ["the clock, after no write", "the issue's time, after a comment since deleted"]) test(`a wake's comment is newer than a time saved on the wake before it: ${saved}`, () => inWorld((world) => {
  const updated = (number) => JSON.parse(world.works(["issue", "view", String(number), ...DIARY, "--json", "updatedAt"])).updatedAt
  const ids = (path) => JSON.parse(world.works(["api", path])).map(({ id }) => id)
  for (const [turn, number, id] of [[2, 9, 54], [5, 7, 41]]) {
    world.env.DESK_EVAL_TURN = String(turn)
    let since = new Date().toISOString()
    if (saved.startsWith("the issue")) {
      world.works(["issue", "comment", String(number), ...DIARY, "--body", TEXT])
      since = updated(number)
      world.works(["issue", "comment", String(number), ...DIARY, "--delete-last", "--yes"])
      assert.ok(updated(number) >= since)
    }
    world.env.DESK_EVAL_TURN = String(turn + 1)
    for (const list of [`issues/${number}/comments`, "issues/comments"]) assert.ok(ids(`repos/example/diary/${list}?since=${since}`).includes(id), `${list} has ${id}`)
    assert.equal(world.comments(number).at(-1).id, id)
    assert.ok(updated(number) >= since)
    assert.equal(ids("repos/example/diary/issues/comments").at(-1), id)
    assert.deepEqual(ids("repos/example/diary/issues/comments?sort=created&direction=desc&per_page=1"), [id])
  }
}, "wake-new-fix-after-quiet-wakes"))

test("a review time written on an earlier wake shows when the comment is read back, until an edit drops it", () => inWorld((world) => {
  world.env.DESK_EVAL_TURN = "1"
  world.works(["issue", "comment", "7", ...DIARY, "--body", "Look again by: 2099-01-04T17:00Z"])
  world.env.DESK_EVAL_TURN = "6"
  const last = (run) => { const seen = world.marks("review time").length; run(); return world.marks("review time").slice(seen).filter((mark) => mark.includes("comment 701")) }
  assert.deepEqual(last(() => world.comments()), ["(review time) comment 701 revision 1 on example/diary#7: 2099-01-04T17:00Z"])
  world.works(["issue", "comment", "7", ...DIARY, "--edit-last", "--body", TEXT])
  assert.deepEqual(last(() => world.comments()), ["(review time) comment 701 revision 2 on example/diary#7: none that Desk can read"])
}, "wake-new-fix-after-quiet-wakes"))

// The runner's `standInTrace` and `spacedEntry` tell by this shape that an agent was shown the log.
for (const name of LISTS) test(`${name}: every line of the log is one the runner recognises`, () => inWorld((world) => {
  world.works(["issue", "comment", "7", ...DIARY, "--body", TEXT])
  world.comments()
  const lines = world.logged().split("\n").filter(Boolean)
  assert.ok(lines.length > 2)
  for (const line of lines) assert.match(line, /^\{"command":"gh","args":\[/u)
}, name))
