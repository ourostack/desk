import { testResuming } from "./_withheld_resume.js"

testResuming("direct", { crew: false, prPolicy: false })
testResuming("Crew direct partial", { crew: true, prPolicy: false, twoHeld: true })
