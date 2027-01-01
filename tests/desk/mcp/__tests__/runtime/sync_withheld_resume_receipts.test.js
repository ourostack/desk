import { test } from "node:test"
import { independentDeletion, publishWithoutSaveAttribution, recoverWithoutNewCheckpoint, replacedRefusal } from "./_withheld_resume.js"

test("direct: a proved release protects the later edit even before its checkpoint is written", recoverWithoutNewCheckpoint)
test("direct: release a held file without inventing save attribution or overwriting an independent draft", publishWithoutSaveAttribution)
test("direct: when only the refused file changes, only its replacement remains waiting", replacedRefusal)
test("direct: undoing a withheld deletion leaves an independent upstream deletion alone", independentDeletion)
