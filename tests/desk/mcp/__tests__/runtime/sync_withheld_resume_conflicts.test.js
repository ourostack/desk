import { testRemoteChange } from "./_withheld_resume.js"

testRemoteChange("deletion", null, { crew: false, prPolicy: false })
testRemoteChange("edit", "from elsewhere\n", { crew: true, prPolicy: true, squash: true })
