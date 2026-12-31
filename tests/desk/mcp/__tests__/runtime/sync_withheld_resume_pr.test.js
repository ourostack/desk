import { test } from "node:test"
import { testResuming, testWaitingCount, waitingAfterSquash } from "./_withheld_resume.js"

testResuming("Crew PR squash", { crew: true, prPolicy: true, squash: true })
testWaitingCount("Crew PR", { crew: true, prPolicy: true })
test("Crew PR: count only unsent saves when a published older edit is followed by a refusal", waitingAfterSquash)
