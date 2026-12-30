import { existsSync } from "node:fs"
const [,, src, desk] = process.argv
const { lesson_add } = await import(`${src}/plugins/desk/mcp/src/tools/lesson.js`)
const started = Date.now()
const answer = await lesson_add({ deskRoot: desk, env: process.env, input: { scope: "personal", topic: "Example", body: "A lesson." }, personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: () => {} })
console.log(`took ${Math.round((Date.now() - started) / 1000)} s; AGENTS.md written: ${existsSync(`${desk}/AGENTS.md`)}`)
console.log(JSON.stringify(answer).slice(0, 600))
