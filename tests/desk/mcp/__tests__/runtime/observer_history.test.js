import { strict as assert } from "node:assert"
import { test } from "node:test"
import { observerHistory } from "../../../../../plugins/desk/mcp/src/runtime/observer-history.js"
import { updateLaunchCardBody } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"

const card = "catalog/prices"
const oid = (number) => number.toString(16).padStart(40, "0")
const root = oid(1)
const prior = oid(2)
const candidate = oid(3)
const emptyTree = oid(4)
const gitResult = (stdout = "", status = 0) => ({ status, stdout })

test("a card first attributed at the root has no invented parent; clipped or unreadable ancestry cannot verify", () => {
  for (const overLimit of [false, true]) {
    const records = Array.from({ length: overLimit ? 257 : 1 }, (_, i) => `${oid(i + 1)}\0${card}\0`).join("")
    const git = (args) => {
      if (args[0] === "log" && args.includes(`--grep=${card}`)) return gitResult(records)
      if (args[0] === "log" && args.some((arg) => arg.startsWith("--format=%H%x00"))) {
        assert.ok(!args.some((arg) => arg.startsWith("^")), "A root card must not omit its first commit")
        return gitResult(records)
      }
      if (args[0] === "rev-list") return gitResult(`${root}\n${prior}\n${candidate}\n`)
      if (args[0] === "merge-base") return gitResult("", overLimit && args[2] === root ? 2 : 0)
      if (args[0] === "hash-object") return gitResult(`${emptyTree}\n`)
      if (args[0] === "diff") {
        assert.ok(args.includes(emptyTree))
        return gitResult()
      }
      return gitResult()
    }
    const { history } = observerHistory({ git, card, candidateCommit: candidate, workerStart: null, cardBody: "", expectedFiles: ["prices.txt"] })
    assert.equal(history.baseline, emptyTree)
    assert.equal(history.complete, !overLimit)
    assert.deepEqual(history.problems, overLimit ? [
      "Card attribution search exceeds the commit limit",
      "Card ancestry could not be read",
      "Landed commit list exceeds the commit limit",
    ] : [])
  }
})

test("card references and combined earlier patches can each overrun the evidence budget", () => {
  const refs = Array.from({ length: 33 }, (_, i) => oid(100 + i))
  const referenced = observerHistory({
    git: (args) => args[0] === "cat-file" ? gitResult(refs.map((ref) => `${ref} commit\n`).join("")) : gitResult(),
    card, cardBody: refs.join(" "), candidateCommit: candidate, workerStart: prior, expectedFiles: [],
  })
  assert.equal(referenced.history.complete, false)
  assert.deepEqual(referenced.history.problems, ["Referenced earlier changes exceed the commit limit"])

  const filesRead = []
  const wide = observerHistory({
    git: (args) => {
      if (!args.includes("--follow")) return gitResult()
      filesRead.push(args.at(-1))
      return gitResult(`commit ${root}\n\n${"x".repeat(34_000)}\n`)
    },
    card, cardBody: "", candidateCommit: candidate, workerStart: prior, expectedFiles: ["a.txt", "b.txt", "c.txt"],
  })
  assert.equal(wide.history.complete, false)
  assert.deepEqual(wide.history.problems, ["Earlier context patch exceeds 64 KiB"])
  assert.deepEqual(filesRead, ["a.txt", "b.txt"])
  assert.match(wide.earlierPatch, /\[Evidence truncated at 64 KiB\]/u)
})

test("an unattributed offsite record cannot pass with missing file-list and binary before-state", () => {
  const packet = observerHistory({
    git: (args) => args[0] === "rev-list" ? gitResult(`${candidate} ${prior}\n`)
      : args.includes("--name-status") ? gitResult("", 1)
        : args.includes("--numstat") ? gitResult("-\t-\tprices.dat\n") : gitResult(),
    card, cardBody: "", candidateCommit: candidate, workerStart: null, expectedFiles: ["prices.dat"],
  })
  assert.equal(packet.history.baselineSource, "result_parent_only")
  assert.equal(packet.history.complete, false)
  assert.deepEqual(packet.history.problems, ["Changed files could not be read", "Result changes omit earlier binary contents for an affected file"])
})

test("completing a card preserves a continuation of its next step, but can replace generated status before a heading", () => {
  const pending = "Work on the assigned result."
  const completed = `Verified on main at ${candidate}.`
  const instruction = `**Next step:** ${pending}\nLeave C unchanged.\n`
  assert.equal(updateLaunchCardBody(instruction, completed, pending), instruction)
  const withHeading = `**Next step:** ${pending}\n## Progress log\n`
  assert.equal(updateLaunchCardBody(withHeading, completed, pending), `**Next step:** ${completed}\n## Progress log\n`)
})
