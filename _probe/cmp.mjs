import * as fs from "node:fs"
const old = fs.readFileSync(process.argv[2], "utf8"), neu = fs.readFileSync(process.argv[3], "utf8")
const we = new Function(old.slice(old.indexOf("function writtenEntry"), old.indexOf("// Whether `after` holds")) + ";return writtenEntry")()
const { w, c } = new Function(neu.slice(neu.indexOf("const spaced"), neu.indexOf("// Whether `after` holds")) + ";return {w:writtenEntry,c:countEntry}")()
const O = (p, t) => t.match(we(p))?.length ?? 0, N = (p, t) => c(t, w(p))
console.log("node", process.version)
let s = 7; const r = (n) => (s = (s * 1103515245 + 12345) % 2147483648, Math.floor(s / 65536) % n), pick = (a) => a[r(a.length)]
const H = "## 2026-12-28 16:03", bits = ["A", "B", "a.b", "## x", H, "## 2026-01-01 00:00", "## 2026-01-01", "## 2026-plan", "- Was: A", "Corrected the card.", "\ufeff", "é"], ws = [" ", "\n", "\n\n", "\r\n", "\t", "\u2028", "\u00a0", "\r", "  \n"]
const text = (n) => { let t = pick(bits); for (let i = r(n); i > 0; i--) t += pick(ws) + pick(bits); return t }
let n = 0, hits = 0; const diffs = {}, sample = {}
while (n < 300000) {
  const p = { log: text(4) }; if (!p.log.trim()) continue
  if (r(5) === 0) p.correct = [{ wrong: "A", right: " B\nA ", checked: "c" }]
  if (r(6) === 0) p.child_session = "k"
  const own = [p.child_session && `Child session: k`, p.log.trim(), p.correct && "Corrected the card.\n\n- Was: A\n- Now: B A (checked: c)"].filter(Boolean).join("\n\n")
  let f = pick(["", "seed\n", "# Log\n\n"]); const has = r(3) > 0; const k = r(3), at = r(k + 1)
  for (let i = 0; i <= k; i++) { if (i === at && has) f += `\n${H}\n\n${own}\n`; if (i < k) f += `\n${r(4) ? H : pick(bits)}\n\n${text(3)}\n` }
  const a = O(p, f), b = N(p, f); n++; if (a) hits++
  if (a !== b) { const key = `${a > b ? "old found more" : "new found more"}, own entry ${has ? "in" : "not in"} file`; diffs[key] = (diffs[key] ?? 0) + 1; (sample[key] ??= []).length < 5 && sample[key].push(JSON.stringify({ p, f, a, b })) }
  if (has && !b) { const own2 = JSON.stringify({ p, f, a, b }); diffs["own entry present, new says 0"] = (diffs["own entry present, new says 0"] ?? 0) + 1; (sample.miss ??= []).length < 4 && sample.miss.push(own2) }
}
console.log("fuzz", n, "old matched", hits, JSON.stringify(diffs)); for (const k in sample) for (const x of sample[k]) console.log("  ", k, x)
const go = (name, p, t, want) => { const s = performance.now(); let v; try { v = N(p, t) } catch (e) { v = `${e.name}: ${e.message.slice(0, 80)}` } console.log(v === want ? "ok " : "BAD", name, "->", v, `${Math.round(performance.now() - s)} ms`) }
const D = `\n${H}\n\n`, words = (n) => Array.from({ length: n }, (_, i) => `w${i % 997}`).join(" ")
for (const n of [1e3, 5e3, 1e4, 1e5, 1e6]) go(`${n} words`, { log: words(n) }, `# L\n${D}${words(n)}\n`, 1)
go("900 KB word", { log: "x".repeat(9e5) }, `# L\n${D}${"x".repeat(9e5)}\n`, 1)
go("lone surrogates", { log: "a \ud83d b\udc00", correct: { wrong: "x", right: "y\ud83d", checked: "z" } }, Buffer.from(`${D}a \ud83d b\udc00\n\nCorrected the card.\n\n- Was: x\n- Now: y\ud83d (checked: z)\n`).toString(), 1)
go("starts with a dated heading", { log: `${H}\n\nA` }, `# L\n${D}${H}\n\nA\n`, 1)
go("then a date-only heading by someone else", { log: "A" }, `# L\n${D}A\n\n## 2026-12-29\n\nmine\n`, 1)
const e = words(12000)
go("20 MB, 20,000 entries sharing a 1 KB prefix", { log: "word ".repeat(200) + "end" }, (D + "word ".repeat(200) + "\n").repeat(20000), 0)
go("7 MB, 100 near copies of a 12,000-word entry", { log: e + " end" }, (D + e + "\n").repeat(100), 0)
go("50,000 short entries, no match", { log: "a b" }, (D + "a c\n").repeat(50000), 0)
go("50,000 short entries, all match", { log: "a b" }, (D + "a b\n").repeat(50000), 50000)
go("5 MB blank lines", { log: "a b" }, `${D}a b${"\n".repeat(5e6)}x`, 0)
for (const n of [100, 1000, 5000]) { const own = `x\n${(D + "entry text").repeat(n)}`; go(`pasted log of ${n} dated entries, in a log with ${n} more`, { log: own }, (D + "entry text\n").repeat(n) + D + own + "\n", 1) }
for (const n of [100, 1000, 5000]) { const own = (D + "entry text").repeat(n).trim(); go(`pasted log of ${n} identical dated entries, no lead text`, { log: own }, (D + "entry text\n").repeat(n) + D + own + "\n", 1) }
