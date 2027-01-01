import assert from "node:assert/strict"
import * as fs from "node:fs"

for (const version of ["1655", "1656"]) {
  const rows = fs.readFileSync(new URL(`./desk-${version}.jsonl`, import.meta.url), "utf8").trim().split("\n").map(JSON.parse)
  assert.equal(rows.length, 16)
  assert.equal(rows[0].version, `3.2.${version}`)
  const kinds = kind => rows.filter(item => item.kind === kind)
  for (const { result } of kinds("timestamp")) {
    assert.deepEqual(result.before.wakes, [])
    const due = result.due.wakes.flatMap(w => w.events.map(event => event.number))
    assert.deepEqual(due, version === "1655" ? [3] : [1, 2, 3])
    assert.deepEqual(result.after.wakes, [])
    const status = result.seed.status.join(" ")
    for (const n of version === "1655" ? [1, 2, 4, 5] : [4, 5]) assert.ok(status.includes(`#${n}: invalid look-again time`))
  }
  for (const { result } of kinds("handoff")) {
    const offers = phase => result[phase].wakes.flatMap(w => w.events.filter(e => e.released || e.why === "ready for pickup").map(e => e.number))
    for (const phase of ["initial", "handoff", "next", "again"]) {
      const offered = offers(phase)
      assert.equal(new Set(offered).size, offered.length)
      for (const protectedIssue of [10, 11, 12, 13, 14]) assert.ok(!offered.includes(protectedIssue))
    }
    if (version === "1655") assert.deepEqual(["handoff", "next", "again"].flatMap(offers), [])
    else {
      assert.ok(offers("handoff").includes(9))
      assert.deepEqual(offers("next"), [7, 8])
      assert.deepEqual(offers("again"), [7, 8])
      const status = result.next.status.join(" ")
      for (const number of [10, 11, 12, 13, 14]) assert.ok(status.includes(`#${number} (`))
    }
  }
  for (const { result } of kinds("late-stop")) {
    assert.deepEqual(result.stopped.wakes, [])
    if (version === "1656") {
      assert.equal(result.first.wakes[0].events[0].why, "ready for pickup")
      assert.match(result.stopped.status.join(" "), /not offered: #20 \(on hold\)/u)
    }
  }
  for (const { result } of kinds("overlap")) {
    assert.ok(!result.changed.wakes.some(w => w.events.some(e => e.why === "ready for pickup")))
    if (version === "1656") assert.match(result.changed.status.join(" "), /not offered: #30 \(on hold\)/u)
  }
  console.log(`Desk 3.2.${version}: verified ${kinds("timestamp").length} timestamp, ${kinds("handoff").length} handoff, ${kinds("late-stop").length} late-stop and ${kinds("overlap").length} edit scenarios`)
}
