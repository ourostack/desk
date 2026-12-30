import { existsSync, readFileSync, writeFileSync } from "node:fs"
const [,, src, desk] = process.argv
const { lesson_add } = await import(`${src}/plugins/desk/mcp/src/tools/lesson.js`)
const old = process.argv[4] === "older"
if (old) {
  const { lead, withLesson } = await import(`${src}/plugins/desk/mcp/src/runtime/lesson-section.js`)
  writeFileSync(`${desk}/AGENTS.md`, withLesson("# Notes\n", `${lead("Example")} THE OLD WORD. (2026-01-01)`, "Example").text)
  console.log("before:", JSON.stringify(readFileSync(`${desk}/AGENTS.md`, "utf8")))
}
const started = Date.now()
const answer = await lesson_add({ deskRoot: desk, env: process.env, input: { scope: "personal", topic: "Example", body: "A lesson." }, personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: () => {} })
console.log(`took ${Math.round((Date.now() - started) / 1000)} s; AGENTS.md written: ${existsSync(`${desk}/AGENTS.md`)}`)
console.log(JSON.stringify(answer).slice(0, 600))
if (old) console.log("old lesson still in AGENTS.md:", readFileSync(`${desk}/AGENTS.md`, "utf8").includes("THE OLD WORD"))
