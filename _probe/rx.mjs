import { execFileSync } from "node:child_process"; import * as fs from "node:fs"
const src = process.argv[2] ? fs.readFileSync(process.argv[2], "utf8") : execFileSync("git", ["show", "7d1c7d101:plugins/desk/mcp/scripts/local-recovery.js"], { encoding: "utf8" })
const writtenEntry = new Function(src.slice(src.indexOf("function writtenEntry"), src.indexOf("// Whether `after` holds this call's")) + ";return writtenEntry")()
console.log("node", process.version)
const H = "\n## 2026-12-28 16:03\n\n"
const go = (name, p, text) => { const t = performance.now(); let r; try { r = text.match(writtenEntry(p))?.length ?? 0 } catch (e) { r = `${e.name}: ${e.message.slice(-60)}` } console.log(name, "->", r, `${Math.round(performance.now() - t)} ms`) }
for (const n of [1e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5]) { const log = Array.from({ length: n }, (_, i) => `w${i % 997}`).join(" "); go(`${n} words, ${log.length} bytes`, { log }, `# Log\n${H}${log}\n`) }
for (const n of [1e4, 1e5, 9e5]) go(`one word of ${n} bytes`, { log: "x".repeat(n) }, `# Log\n${H}${"x".repeat(n)}\n`)
const e = "word ".repeat(200).trim()
go("20 MB log, same long prefix, no match", { log: e + " end" }, (H + e + "\n").repeat(20000))
go("5 MB of blank lines after a match", { log: "a b" }, H + "a b" + "\n".repeat(5e6) + "x")
go("20,000 headings, 200 blanks each, no match", { log: "a b" }, (H + "a" + " ".repeat(200) + "c\n").repeat(20000))
go("2 MB blanks between headings", { log: "a" }, ("## 2026-12-28 16:03" + " ".repeat(2e6) + "b\n"))
for (const [n, log] of [["regex characters", "a.*+?^${}()|[]\\/-#&~`'\"<>=!:@%,;"], ["emoji and accents", "né 👩‍👩‍👧 e\u0301"], ["nbsp, BOM, U+2028, tab", "\ufeffa\u00a0b\u2028c\td\u0085e"], ["Markdown heading inside", "A\n\n## 2026-01-01 00:00\n\nB\n## Notes\nx"], ["lone surrogate", "a \ud800 b"], ["NUL and control", "a\0b \x07"], ["lone CR", "a\rb"]]) go(n, { log }, Buffer.from(`# Log\n${H}${log.trim()}\n`, "utf8").toString("utf8"))
for (const [n, w] of [["short words", (i) => `w${i % 97}`], ["long words", (i) => `consideration${i}`]]) { let lo = 1, hi = 5000; while (lo < hi) { const m = (lo + hi) >> 1; try { "x".match(writtenEntry({ log: Array.from({ length: m }, (_, i) => w(i)).join(" ") })); "## 2026-12-28 16:03\n\n".match(writtenEntry({ log: Array.from({ length: m }, (_, i) => w(i)).join(" ") })); lo = m + 1 } catch { hi = m } } console.log(`first failing word count, ${n}: ${lo}`) }
