import { testResuming, testWaitingCount } from "./_withheld_resume.js"

testResuming("Crew PR squash", { crew: true, prPolicy: true, squash: true })
testWaitingCount("Crew PR", { crew: true, prPolicy: true })
