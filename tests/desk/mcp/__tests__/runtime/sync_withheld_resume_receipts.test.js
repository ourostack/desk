import { test } from "node:test"
import { publishWithoutSaveAttribution, recoverWithoutNewCheckpoint } from "./_withheld_resume.js"

test("direct: a proved release protects the later edit even before its checkpoint is written", recoverWithoutNewCheckpoint)
test("direct: release a held file without inventing save attribution or overwriting an independent draft", publishWithoutSaveAttribution)
