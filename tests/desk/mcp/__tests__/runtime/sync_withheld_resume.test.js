import { test } from "node:test"
import { fullReceiptList, racingAttempts, racingCheckpoint, testWaitingCount } from "./_withheld_resume.js"

test("direct: a losing attempt preserves the winning receipt and a fully blocked retry counts only the unsent save", racingAttempts)
test("direct: a full receipt list prevents publication of a previously withheld file", fullReceiptList)
test("direct: an older worker completing its send cannot replace a newer checkpoint", racingCheckpoint)
testWaitingCount("direct", { crew: false, prPolicy: false })
testWaitingCount("Crew direct", { crew: true, prPolicy: false })
