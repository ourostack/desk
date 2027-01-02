import { test } from "node:test"
import assert from "node:assert/strict"
import { askedFor } from "../../../../../plugins/desk/mcp/src/desk/card-text.js"
import { dateAhead, readIssueWait, readWait } from "../../../../../plugins/desk/mcp/src/desk/waits.js"

const at = (text) => ({ at: Date.parse(text) })

test("a card waits for a complete sentence, not a mention or half a condition", () => {
  const cases = {
    "Built. Waits for acme/shop#12 to merge": [{ ref: "acme/shop#12" }],
    "Waits for acme/shop#12.": [{ ref: "acme/shop#12" }],
    "Waits for **acme/shop.js#12** to be released in `v2-*`.": [{ ref: "acme/shop.js#12", tag: "v2-*" }],
    "Waits for [the fix](https://github.com/acme/shop/pull/12#discussion) to close and acme/shop#13": [{ ref: "acme/shop#12", closes: true }, { ref: "acme/shop#13" }],
    "Waits for #7 to merge, 2027-01-05 and #8": [{ ref: "acme/shop#7" }, at("2027-01-05T00:00Z"), { ref: "acme/shop#8" }],
    "Asked the bakery. Look again by: 2027-01-05T10:30Z": [at("2027-01-05T10:30Z")],
    "Look again by: 2027-01-05 10:30 UTC, then ask the bakery.": [at("2027-01-05T10:30Z")],
    "No key yet. Waits for acme/shop#3 to close (was: https://github.com/acme/shop/pull/9)": [{ ref: "acme/shop#3", closes: true }],
    "Built. Waits for acme/shop#12 to merge. Look again by: 2027-01-05": [{ ref: "acme/shop#12", by: Date.parse("2027-01-05") }],
    "Waits for #12 and 2027-01-09, or look again by 2027-01-05": [{ ref: "acme/shop#12", by: Date.parse("2027-01-05") }, at("2027-01-05")],
    "Waits for https://github.com/acme/shop/actions/runs/34/job/5 to end and #8.": [{ ref: "acme/shop/actions/runs/34" }, { ref: "acme/shop#8" }],
    "The text is in https://github.com/acme/shop/issues/4#issuecomment-56. Waits for acme/shop#12 to merge": [{ ref: "acme/shop#12" }],
    "Read https://github.com/acme/shop/pull/4/files! Waits for acme/shop#12 to merge": [{ ref: "acme/shop#12" }],
    "Draft https://github.com/acme/shop/pull/9 (not merged). Waits for https://github.com/acme/shop/actions/runs/34 (does it ever change? Why?) and https://github.com/acme/shop/actions/runs/35 (the fix on macOS 26)": [{ ref: "acme/shop/actions/runs/34" }, { ref: "acme/shop/actions/runs/35" }],
    "Waits for #7 to merge (the API) and 2027-01-05 (the bakery opens). Look again by: 2027-01-09": [{ ref: "acme/shop#7", by: Date.parse("2027-01-09") }, at("2027-01-05")],
    "Waits for #7 (or #8)": null,
    "Waits for #7 (and Robin's answer)": null,
    "Waits for #7 to merge (only when Robin agrees)": null,
    "Waits for #7 (to be released in v2-*)": null,
    "Waits for #7 to merge (the API. Then paint it)": null,
    "Waits for 2027-01-05 (14:00 UTC)": null,
    "Waits for #7 to merge. (Then paint it.)": null,
    "Look again by: 2027-01-05. Then paint it.": null,
    "Waits for acme/shop#12 to merge. Then paint it.": [{ ref: "acme/shop#12" }],
    "Built. Waits for #12 to merge. (Tests passed.) Deploy.": [{ ref: "acme/shop#12" }],
    "(Tests passed.) Waits for #12. Deploy.": [{ ref: "acme/shop#12" }],
    "Built. (See #5.) Waits for #12. Deploy.": [{ ref: "acme/shop#12" }],
    "Waits for #12 to merge. (Only when Robin agrees.) Deploy.": null,
    "Remove the example “Built. Waits for #12 to merge. Then ship.” from the docs.": null,
    'Read "Built. Waits for #12. Then ship." instead. Waits for #8. Test.': [{ ref: "acme/shop#8" }],
    "Row 21 waits for group 18. It waits for #12 to merge. Then paint it.": null,
    "An example (not a request. Waits for #7. Not this time.)": null,
    "Waits for #7 (only when Robin agrees). Then paint it.": null,
    "Waits for #7 and Waits for Robin. Then paint it.": null,
    "Waits for Robin to answer": null,
    "Waits for acme/shop#12 and Robin": null,
    "Waits for 2027-13-45": null,
    "Waiting on acme/shop#12": null,
    "": null,
  }
  for (const [text, waits] of Object.entries(cases)) assert.deepEqual(readWait(text, "acme/shop").waits, waits, text)
  for (const end of ["", "."]) {
    for (const time of ["2 PM UTC", "noon UTC"]) assert.equal(readWait(`Waits for 2099-01-05${end} (${time})`).waits, null)
    for (const condition of ["Also requires manual approval.", "Provided CI passes."]) {
      assert.equal(readWait(`Waits for #7${end} (${condition})`, "acme/shop").waits, null)
    }
  }
  assert.deepEqual(readWait(null), { waits: null, names: [] }, "a card may have no next step")
  assert.equal(readWait("Waits for #7", "shop").waits, null, "a bare number needs a full repository name")
})

test("examples in prose neither set waits nor end one early", () => {
  for (const [open, close] of [['"', '"'], ["'", "'"], ["‘", "’"], ["“", "”"], ["`", "`"]]) {
    const quote = text => `${open}${text}${close}`
    assert.equal(readWait(`Remove ${quote("Built. Waits for 2099-01-01. Then ship.")} from the guide.`).waits, null)
    assert.deepEqual(readWait(`Waits for 2099-01-01. Replace ${quote("Look again by: 2000-01-01")} in the guide.`).waits, [at("2099-01-01")])
  }
  assert.equal(readWait("Remove “Built. **Waits** for 2099-01-01. Then ship.” from the guide.").waits, null)
  assert.deepEqual(readWait("Waits for 2099-01-01. Replace ‘Don’t use Look again by: 2000-01-01’ in the guide.").waits, [at("2099-01-01")])
  assert.deepEqual(readWait('Replace "(" with "[". Waits for o/r#12 to merge.'), { waits: [{ ref: "o/r#12" }], names: [] })
})

test("a card keeps work on either side of a wait and waits for every named dependency", () => {
  assert.deepEqual(readWait("Fix #4. Waits for #6 to close (the approval button). Report on #8.", "acme/shop"), {
    waits: [{ ref: "acme/shop#6", closes: true }], names: ["acme/shop#4", "acme/shop#8"],
  })
  const run = "https://github.com/o/r/actions/runs/"
  for (const join of [" and ", ", ", ", and ", "; "]) {
    assert.deepEqual(readWait(`Waits for ${run}1${join}Waits for ${run}2`), {
      waits: [{ ref: "o/r/actions/runs/1" }, { ref: "o/r/actions/runs/2" }], names: [],
    })
  }
  const by = Date.parse("2027-01-05")
  assert.deepEqual(readWait("Waits for #6. Fix #4. Waits for #7 to close. Look again by: 2027-01-05", "acme/shop"), {
    waits: [{ ref: "acme/shop#6", by }, { ref: "acme/shop#7", closes: true, by }], names: ["acme/shop#4"],
  })
  assert.deepEqual(readIssueWait("Waits for #6. Fix #4. Look again by: 2027-01-05", "acme/shop"), [{ at: by }])
})

test("what a card names is not what it only waits for", () => {
  assert.deepEqual(readWait("Fixing acme/shop#4 in https://github.com/acme/shop/pull/5. Waits for acme/shop#6 to close").names, ["acme/shop#4", "acme/shop#5"])
  assert.deepEqual(readWait("Look at #4, then acme/other#6", "acme/shop").names, ["acme/shop#4", "acme/other#6"])
  assert.deepEqual(readWait("Fixing #4. Waits for #6. Look again by: 2027-01-05", "acme/shop").names, ["acme/shop#4"])
})

test("a PR citation names no work, but an explicit wait still counts", () => {
  const pr = "https://github.com/acme/shop/pull/12"
  assert.deepEqual(readWait(`[review](${pr}#pullrequestreview-45) and ${pr}/files#discussion_r67. Waits for ${pr}#issuecomment-345 to merge`), {
    names: [],
    waits: [{ ref: "acme/shop#12" }],
  })
  const files = "[Files](https://github.com/acme/shop/pull/2/files)"
  assert.deepEqual(readWait(`${pr}/files,${pr}#issuecomment-345`).names, ["acme/shop#12"])
  for (const citation of [`[thread](${pr}/files?diff=split&amp;w=1#discussion_r67)`, `[acme/shop#12](${pr}#issuecomment-345 "comment")`]) {
    assert.deepEqual(readWait(`${files}${citation}`).names, ["acme/shop#2"])
    assert.deepEqual(readWait(`${citation} ${files}`).names, ["acme/shop#2"])
  }
})

test("the newest date counts", () => {
  assert.deepEqual(readIssueWait("Look again by: 2027-01-05T10:00Z\n…\n**Look again by:** 2027-01-07\nThe bakery answers then."), [at("2027-01-07")])
  assert.deepEqual(readIssueWait("Look again by: 2027-01-07\n…\nWaits for #6 to close\nLook again by: 2027-01-05 18:00Z\n", "acme/shop"), [{ ref: "acme/shop#6", closes: true, by: Date.parse("2027-01-05T18:00Z") }], "a later comment can bring it forward")
  assert.equal(readIssueWait("Waits for acme/shop#6. Look again soon"), null)
  const { waits } = readWait("Waits for 2027-01-05 and 2027-01-07")
  assert.equal(dateAhead(waits, Date.parse("2027-01-06")), Date.parse("2027-01-07"))
  assert.equal(dateAhead(waits, Date.parse("2027-01-07")), null)
  assert.equal(dateAhead(readWait("Waits for acme/shop#6. Look again by: 2027-01-05").waits, 0), Date.parse("2027-01-05"))
  assert.equal(dateAhead(readWait("Waits for acme/shop#6. Check it.").waits, 0), null)
})

for (const deadlineFirst of [false, true]) {
  test(`an issue pairs a run with its deadline, deadline ${deadlineFirst ? "first" : "last"}`, () => {
    const deadline = "Look again by: 2027-01-05T10:00Z"
    const run = "Waits for https://github.com/acme/shop/actions/runs/34"
    const text = (wait) => (deadlineFirst ? [deadline, wait] : [wait, deadline]).join("\n")
    assert.deepEqual(readIssueWait(text(run), "acme/shop"), [{ ref: "acme/shop/actions/runs/34", by: Date.parse("2027-01-05T10:00Z") }])
    assert.deepEqual(readIssueWait(`Look again by: 2027-01-04T10:00Z\n${text(run)}`, "acme/shop"), [{ ref: "acme/shop/actions/runs/34", by: Date.parse("2027-01-05T10:00Z") }])
    assert.deepEqual(readIssueWait(text(`${run} and #12 to merge and #13 to close`), "acme/shop"), [
      { ref: "acme/shop/actions/runs/34", by: Date.parse("2027-01-05T10:00Z") },
      { ref: "acme/shop#12", by: Date.parse("2027-01-05T10:00Z") },
      { ref: "acme/shop#13", closes: true, by: Date.parse("2027-01-05T10:00Z") },
    ])
    assert.deepEqual(readIssueWait(text("Waits for 2027-01-09"), "acme/shop"), [at("2027-01-05T10:00Z")])
  })
}

test("a note after an issue's wait leaves it paired with its time", () => {
  const run = "Waits for https://github.com/acme/shop/actions/runs/34 (does it change? Why?)"
  const wait = [{ ref: "acme/shop/actions/runs/34", by: Date.parse("2027-01-05") }]
  assert.deepEqual(readIssueWait(`${run}. Look again by: 2027-01-05`), wait)
  assert.deepEqual(readIssueWait(`Look again by: 2027-01-05. ${run}`), wait)
})

test("an issue's deadline never borrows a wait from another comment", () => {
  const run = "Waits for https://github.com/acme/shop/actions/runs/34"
  const deadline = "Look again by: 2027-01-05T10:00Z"
  for (const bodies of [[run, deadline], [deadline, run], [null, run, deadline, undefined]]) {
    assert.deepEqual(readIssueWait(bodies, "acme/shop"), [at("2027-01-05T10:00Z")])
  }
  assert.deepEqual(readIssueWait([`${run}\n${deadline}`, "Look again by: 2027-01-04T10:00Z"], "acme/shop"), [at("2027-01-04T10:00Z")])
  assert.deepEqual(readIssueWait([run, "No deadline"], "acme/shop"), [{ ref: "acme/shop/actions/runs/34" }], "without a time anywhere, its own line says it")
  assert.deepEqual(readIssueWait(`${deadline}\nUnrelated prose.\n${run}`, "acme/shop"), [at("2027-01-05T10:00Z")])
})

test("an issue's wait without a time is the newest line that only says what it waits for", () => {
  const closes = (number) => [{ ref: `acme/shop#${number}`, closes: true }]
  assert.deepEqual(readIssueWait(["The door sticks.", "**Waits for #6 to close**\nThe hinge comes first.", null], "acme/shop"), closes(6))
  assert.deepEqual(readIssueWait(["Waits for #6 to close", "Waits for #7 to close\n\nWaits for #8 to close", "Still true."], "acme/shop"), closes(8))
  assert.deepEqual(readIssueWait(["Look again by: 2027-01-05", "Waits for #6 to close"], "acme/shop"), [at("2027-01-05")], "a time stays in charge")
  for (const body of ["It waits for #6 to close", "This door waits for #6 to close.", "Waits for the bakery", "Waits for #6 to close\nWaits for the bakery"]) assert.equal(readIssueWait(body, "acme/shop"), null)
})

test("on an issue, a newer wait replaces an older one with its time, and a time that had already passed", () => {
  const run = (number) => `Waits for https://github.com/acme/shop/actions/runs/${number}`
  const [early, late] = ["2027-01-05T09:00Z", "2027-01-05T11:00Z"].map(Date.parse)
  const deadline = "Look again by: 2027-01-05T10:00Z"
  const newest = [{ ref: "acme/shop/actions/runs/35" }]
  assert.deepEqual(readIssueWait([null, `${run(34)}\n\n${deadline}`, run(35), "Released."], "acme/shop"), newest)
  for (const older of [`Waits for 2027-01-08\n${deadline}`, `${run(34)}\n\nIt is slow.\n\n${deadline}`]) assert.deepEqual(readIssueWait([null, older, run(35)], "acme/shop"), newest)
  assert.deepEqual(readIssueWait([null, deadline, run(35)], "acme/shop", [NaN, early, late]), newest)
  assert.deepEqual(readIssueWait([null, deadline, run(35)], "acme/shop", [NaN, early, early]), [at("2027-01-05T10:00Z")], "a date still ahead stays in charge")
  assert.deepEqual(readIssueWait([null, run(34), deadline], "acme/shop", [NaN, late, late]), [at("2027-01-05T10:00Z")], "an older line replaces nothing")
})

test("what is asked for: unticked items and people's own words, not the agent's notes", () => {
  const card = "## Outcome\n\n> A blue door, please.\n\n## Asked for\n\n> And a roof.\n- [ ] A red roof\n- [x] A door\n\n```\n- [ ] an example\n```\n\n## Progress log\n\n> a quote\n- [ ] mine\n"
  assert.deepEqual(askedFor(card), { on: 0, open: ["A red roof"], quotes: ["A blue door, please.", "And a roof."] })
  assert.deepEqual(askedFor("Nothing here"), { on: 0, open: [], quotes: [] })
})

test("when something was asked is the item's own date, or the last one above it, and never one ahead", () => {
  const on = (asked) => askedFor(`## Asked for\n\n${asked}\n`, Date.parse("2027-01-02")).on
  assert.equal(on('- **28 December 2026, 7:38pm Lagos, Robin:** "a door"\n  - [ ] A door'), new Date(2026, 11, 28, 19, 38).getTime())
  assert.equal(on("- [ ] Old, 2026-12-20\n- [ ] New, 2026-12-31T10:00:00Z\n- [x] Done, 2027-01-01"), Date.parse("2026-12-31T10:00Z"))
  assert.equal(on("Robin, 2026-12-20:\n- [ ] A gate by 2027-01-09"), new Date(2026, 11, 20).getTime())
  assert.equal(on("- [ ] A pond, 29 December 2026, 7:38pm UTC"), Date.parse("2026-12-29T19:38Z"))
  assert.equal(on("- [ ] A gate by 31 Smarch 2026"), 0)
})
