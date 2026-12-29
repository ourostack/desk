// A stand-in for the model: asks for each tool of SCRIPT in turn, then answers with text. Listens on this machine only.
import http from "node:http"
import fs from "node:fs"
const script = JSON.parse(process.env.SCRIPT), log = process.env.LOG
http.createServer((req, res) => {
  let body = ""
  req.on("data", (c) => body += c).on("end", () => {
    if (!req.url.endsWith("/chat/completions")) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ object: "list", data: [{ id: "scripted", object: "model" }] })) }
    const ask = JSON.parse(body), last = ask.messages.map((m) => m.role).lastIndexOf("user")
    const text = (m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
    const wake = ask.messages.map((m) => m.role === "user" && text(m).includes("Run the script.")).lastIndexOf(true)
    const done = ask.messages.slice(wake + 1).filter((m) => m.role === "tool").length
    fs.appendFileSync(log, JSON.stringify({ tools: ask.tools?.map((t) => t.function?.name), messages: ask.messages.slice(Math.max(1, wake)) }) + "\n")
    const names = new Set(ask.tools?.map((t) => t.function?.name)), next = script[done]
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (next && names.has(next[0])) { send({ role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${wake}_${done}`, type: "function", function: { name: next[0], arguments: JSON.stringify(next[1]) } }] }); send({}, "tool_calls") }
    else { send({ role: "assistant", content: next ? `NO TOOL ${next[0]}` : "SCRIPT DONE" }); send({}, "stop") }
    res.end("data: [DONE]\n\n")
  })
}).listen(Number(process.env.PORT), "127.0.0.1")
