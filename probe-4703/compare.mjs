import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const get = (v, name) => JSON.parse(readFileSync(new URL(`${v}/${name}.json`, import.meta.url), "utf8"))
const pair = name => [1654, 1655].map(v => get(v, name))
console.log("Desk / stable release observations   |   Synthetic repositories, fixed offline reviewers")
for (const r of pair("release")) console.log(`${r.version}  ${r.head}  Node ${r.node}  ${r.platform}/${r.arch}`)
const addition = pair("wake-claim")[1].log[1].list[0].message.match(/A test, measurement,.*?stop before that\./)[0]
console.log("\nDue wake / 3.2.1655 only / under the condition that the claim is yours")
console.log(addition.replace(". Starting", ".\nStarting"))
for (const variant of ["named", "claim", "mixed", "solo", "shared"]) {
  const [old, current] = pair(`wake-${variant}`)
  const numbers = log => log.map(entry => entry.list.flatMap(it => it.numbers))
  assert.deepEqual(numbers(old.log), numbers(current.log))
  const due = [1,2,3,4,5,6,7,8]
  assert.deepEqual(numbers(current.log), variant === "solo" ? [...due.map(n => [n]), []] :
    [[], due, [], variant === "mixed" ? [1] : due])
  let changed = 0
  let total = 0
  for (const [i, { list, minute }] of current.log.entries()) {
    for (const [j, item] of list.entries()) {
      const earlier = old.log[i].list[j].message
      const expect = variant !== "shared" && minute !== 2
      assert.equal(item.message.includes(addition), expect)
      assert(!earlier.includes(addition))
      assert.equal(item.message.replace(`${addition} `, ""), earlier)
      if (expect) {
        assert(item.message.includes("If the claim on the issue is yours"))
        changed++
      }
      total++
    }
  }
  console.log(`${variant.padEnd(8)} ${changed}/${total} messages gained the two sentences; no other change after marker redaction`)
}
console.log("\nLauncher / action returned by Desk                      Target updated?  (old / new)")
console.log("mode    case               3.2.1654                  3.2.1655                   old    new")
for (const mode of ["single", "org"]) {
  const cases = ["plainfinish","plainduplicate","finish","duplicate","incomplete","offsitefinish","offsiteduplicate",
    "offsiteincomplete","recheck","rename","untagged","partial","binary"]
  if (mode === "org") cases.push("criticduplicate", "criticincomplete")
  for (const item of cases) {
    const [a,b] = pair(`${mode}-${item}`)
    assert.equal(a.candidate, b.candidate)
    const [old, current] = [a,b].map(x => x.runs.at(-1))
    for (const run of [...a.runs,...b.runs]) {
      assert.equal(run.published, run.start !== run.target)
      assert.equal(run.ok, run.exit === 0)
      if (run.published) assert.equal(run.content, a.candidate.trim())
    }
    assert(current.calls.length > 0)
    const first = current.calls[0].evidence
    const meta = JSON.parse(first["commit-meta.json"])
    const prior = old.calls[0]?.evidence
    if (item === "recheck") {
      for (const x of [a,b]) {
        assert(x.runs[0].ok && x.runs[1].ok)
        assert.equal(x.runs[1].calls.length, 0)
      }
      assert(old.ok && !old.calls.length && !current.ok)
      assert(first["mission-brief.md"].includes("Revision R18"))
    } else if (item === "untagged") {
      assert(first["earlier-context.patch"].includes(b.previous))
      assert.equal(meta.history.baselineSource, "worker_start_only")
      assert(!current.published && current.calls[0].report.unobserved.length > 0)
    } else {
      assert.equal(meta.baselineCommit, b.initial)
      assert.equal(meta.history.landedCommits[0].commit, b.previous)
      assert.equal(meta.history.landedCommits[1].attribution, "other_card_trailer")
      assert.equal(meta.history.landedCommits[1].commit, b.intervening)
      assert(!prior["mission-brief.md"].includes("Revision R17"))
      assert.equal(first["mission-brief.md"].includes("Revision R17"), !item.startsWith("plain"))
      if (item.startsWith("offsite")) {
        assert.equal(meta.history.workerStart, null)
        for (const r of [old,current]) {
          assert(!r.published && !(r.workerSpawned ?? r.workersSpawned))
          assert(r.calls.length)
        }
        assert.equal(current.ok, item === "offsitefinish")
        assert(!old.ok)
      } else if (item === "binary" || item === "partial") {
        assert(old.published && !current.published && current.calls[0].report.evidenceSupported)
        assert(!meta.history.complete && current.holdReason.includes("evidence incomplete"))
      } else if (item.startsWith("critic")) {
        assert.equal(current.action, "rejected_org_criticism")
        assert(current.published && current.calls[0].control && current.calls[1].critic)
      } else {
        assert.equal(JSON.parse(prior["commit-meta.json"]).baselineCommit, a.before)
        assert.equal(meta.history.workerStart, b.before)
        assert.equal(first["current-worker.patch"], prior["git-diff.patch"])
        assert.equal(old.published, item === "plainduplicate")
        assert.equal(current.published, ["plainfinish", "finish", "rename"].includes(item))
        assert.equal(current.ok, current.published)
        assert.equal(current.state, current.ok ? "done" : "blocked")
      }
    }
    if (item === "finish") {
      assert.match(first["git-diff.patch"], /^-A=100$/m)
      assert.match(first["current-worker.patch"], /^ A=110$/m)
      assert.match(first["current-worker.patch"], /^-B=100$/m)
      assert.match(first["current-worker.patch"], /^\+B=110$/m)
      assert.equal(current.content, "A=110\nB=110\nC=100\ncomplete=1")
    }
    if (mode === "org" && (current.ok || item.startsWith("critic"))) {
      const critic = current.calls[1]
      assert(critic.critic)
      const files = critic.evidence
      const refs = JSON.parse(files["mission-and-judgment.json"]).roleEvidence.prices
      assert.equal(files[refs["result.patch"]], first["git-diff.patch"])
      assert.equal(files[refs["card.md"]].includes("Revision R17"), !item.startsWith("plain"))
      assert.equal(JSON.parse(files[refs["history.json"]]).baseline, b.initial)
      assert.equal(current.criticVerified, current.ok)
    }
    const publish = x => x.published ? "yes" : "no"
    console.log(`${mode.padEnd(7)} ${item.padEnd(18)} ${old.action.padEnd(25)} ${current.action.padEnd(26)} ${publish(old).padEnd(6)} ${publish(current)}`)
  }
}
console.log("\nrecheck = after the ask changed. offsite = result already present. No live dispatch.")
console.log("partial, binary and critic* force a positive role reply. The critic runs AFTER role publication.")
