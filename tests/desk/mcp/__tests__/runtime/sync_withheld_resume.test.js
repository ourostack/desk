import { test } from "node:test"
import { racingAttempts, testWaitingCount } from "./_withheld_resume.js"

test("direct: a losing attempt preserves the winning receipt and a fully blocked retry counts only the unsent save", racingAttempts)
testWaitingCount("direct", { crew: false, prPolicy: false })
testWaitingCount("Crew direct", { crew: true, prPolicy: false })
