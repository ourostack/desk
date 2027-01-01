import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import * as path from "node:path"
import http from "node:http"
import { mkTempRoot } from "../_temp_roots.js"

const require = createRequire(import.meta.url)
const { imageReadEvidence, attemptVerification, suppliedImages, parseTranscript, judgePrompt, judgeWithImages, runCaseIn } = require("../../../../../scripts/skill-evals-run.cjs")
const { serveModel, modelImageHashes } = require("../../../../../scripts/skill-evals-isolation.cjs")
const fixture = readFileSync(new URL("../../../../../evals/fixtures/core-meeting-capture-diagram.png", import.meta.url))
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const suppliedHash = hash(fixture)
const suppliedHashes = new Set([suppliedHash])
const scenario = {
  id: "image-proof", prompt: "Inspect the supplied image and report the observed shapes.",
  checks: [{ id: "inspect", evidenceType: "tool_call", description: "Actually inspect the supplied image." }, { id: "describe", evidenceType: "response", description: "Observations match the supplied image." }],
}
const jsonl = events => events.map(event => JSON.stringify(event)).join("\n")
const start = (agentId = null) => ({ type: "tool.execution_start", agentId, data: { toolName: "view", toolCallId: "read", arguments: { path: "diagram.png" } } })
const complete = (agentId = null, bytes = fixture, success = true) => ({
  type: "tool.execution_complete", agentId, data: {
    toolCallId: "read", success, result: { content: success ? "Image" : "Read failed", binaryResultsForLlm: [{ type: "image", data: bytes.toString("base64") }] },
  },
})
const reply = (agentId = null, content = "A red rectangle, a right-pointing arrow and a blue rectangle.") => ({
  type: "assistant.message", agentId, data: { model: agentId === null ? "main-model" : "child-model", content },
})
const requests = model => [{ model, images: [suppliedHash], status: 200 }]
const evidence = (events, modelRequests = null) => imageReadEvidence(jsonl(events), suppliedHashes, modelRequests)

test("image evidence retains main and child hashes, outcomes and observed models without a timing check", () => {
  for (const agent of [null, "child"]) {
    const events = [start(agent), complete(agent), reply(agent), ...(agent === null ? [] : [reply()])]
    const found = evidence(events, requests(agent === null ? "main-model" : "child-model"))
    assert.equal(found.reads.length, 1)
    assert.equal(found.reads[0].agent, agent)
    assert.equal(found.reads[0].outcome, "image bytes returned for model")
    assert.deepEqual(found.reads[0].images, [{
      sha256: suppliedHash, supplied: true, modelReplyObserved: true,
      model: agent === null ? "main-model" : "child-model",
      modelSource: "assistant.message",
      acceptedByModels: [agent === null ? "main-model" : "child-model"],
    }])
    assert.equal(attemptVerification(jsonl(events), { suppliedHashes }).supplied, "1/1")
  }
  for (const events of [
    [start(), complete(null, fixture, false), reply(null, "I inspected it.")],
    [start(), complete(null, Buffer.from("different image")), reply()],
    [reply(null, "I inspected it.")],
    [start(), reply(null, "No pixels observed.")],
  ]) {
    const found = evidence(events, [])
    assert.equal(found.reads.flatMap(read => read.images).some(image => image.supplied), false)
    assert.equal(attemptVerification(jsonl(events), { suppliedHashes }).supplied, "0/1")
  }
  const childCollision = evidence([start(), start("child"), complete("child"), reply(), reply("child")], requests("child-model"))
  assert.equal(childCollision.reads[0].outcome, "no completion observed")
  assert.equal(childCollision.reads[1].images[0].model, "child-model")
  const returnedOnly = evidence([start(), complete()], [])
  assert.equal(returnedOnly.reads[0].images[0].modelReplyObserved, false)
  assert.equal(returnedOnly.reads[0].images[0].model, null)
  assert.deepEqual(returnedOnly.reads[0].images[0].acceptedByModels, [])
  const parentScoped = event => ({ ...event, data: { ...event.data, parentToolCallId: "nested-child" } })
  const nested = evidence([
    { type: "subagent.started", data: { toolCallId: "nested-child", model: "nested-model" } },
    parentScoped(start()), parentScoped(complete()), reply(),
  ], requests("nested-model"))
  assert.equal(nested.reads[0].agent, "task:nested-child")
  assert.equal(nested.reads[0].images[0].model, "nested-model")
  assert.equal(nested.reads[0].images[0].modelSource, "subagent.started")
  assert.equal(nested.reads[0].images[0].modelReplyObserved, false)
  const unresolved = evidence([parentScoped(start()), parentScoped(complete()), reply()])
  assert.equal(unresolved.reads[0].agent, "task:nested-child")
  assert.equal(unresolved.reads[0].images[0].model, null)
  assert.equal(unresolved.reads[0].images[0].modelReplyObserved, false)
  const orphan = [start(), parentScoped(complete()), reply()]
  assert.equal(attemptVerification(jsonl(orphan), { suppliedHashes }).supplied, "0/1")
  assert.equal(evidence(orphan).reads[0].images.length, 0)
  const textView = { ...start(), data: { ...start().data, arguments: { path: "notes.txt" } } }
  assert.equal(imageReadEvidence(jsonl([textView, reply()])).reads.length, 0)
})

test("successful, failed and inaccurate descriptions give the judge independent image and read evidence; timing still records the result", () => {
  const render = events => judgePrompt(scenario, parseTranscript(jsonl(events), scenario), "(none)", {
    supplied: [{ attachment: 1, sha256: suppliedHash, extension: ".png" }], ...evidence(events),
  })
  const correct = [start(), complete(), reply()]
  const failed = [start(), complete(null, fixture, false), reply()]
  const wrong = [start(), complete(), reply(null, "Two green circles and no arrow.")]
  assert.notEqual(render(correct), render(failed))
  assert.match(render(correct), /image bytes returned for model/)
  assert.match(render(failed), /"outcome":"failed"/)
  assert.match(render(wrong), /Two green circles and no arrow/)
  assert.match(render(wrong), /Compare the agent's observations with these pixels/)
  assert.equal(evidence(wrong).reads[0].images[0].sha256, suppliedHash)
  assert.equal(scenario.prompt, "Inspect the supplied image and report the observed shapes.")
  assert.doesNotMatch(scenario.prompt, /red|blue|arrow|sha256/)
  const timed = { ...scenario, checks: [{ id: "inspect", evidenceType: "timing" }] }
  const request = { type: "assistant.message", data: { toolRequests: [{ toolCallId: "read", name: "view", arguments: { path: "diagram.png" } }] } }
  assert.match(parseTranscript(jsonl([request, ...correct]), timed).tools.join("\n"), /completed before final reply.*result: returned output/)
  assert.match(parseTranscript(jsonl([request, ...failed]), timed).tools.join("\n"), /result: failed/)
})

test("the judge receives original snapshot bytes after the subject replaces the file, and attachments are cleaned up", async () => {
  const root = await mkTempRoot("eval-image-snapshot-")
  const desk = path.join(root, "desk")
  mkdirSync(desk)
  writeFileSync(path.join(desk, "diagram.png"), fixture)
  const supplied = suppliedImages({ desk, repo: null })
  writeFileSync(path.join(desk, "diagram.png"), "replaced by subject")
  assert.equal(hash(supplied.images[0].bytes), suppliedHash)
  const harness = path.join(root, "judge.cjs")
  writeFileSync(harness, `
    const fs = require("node:fs"), crypto = require("node:crypto");
    const args = process.argv.slice(2), files = args.flatMap((arg, index) => arg === "--attachment" ? [args[index + 1]] : []);
    fs.writeFileSync("attachments.json", JSON.stringify(files.map(file => ({ file, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }))));
    console.log(JSON.stringify({ checks: [{ id: "inspect", evidence: "Synthetic plumbing control.", passed: true }, { id: "describe", evidence: "Synthetic plumbing control.", passed: true }] }));
  `)
  const context = {
    root, command: [process.execPath, harness], options: { keep: null, judgeModel: "fixture", judgeReasoningEffort: "medium" },
    model: null, deadline: Date.now() + 30000, log() {},
  }
  await judgeWithImages(scenario, { response: "", messages: [], tools: [] }, "(none)", { supplied: [{ sha256: suppliedHash }] }, supplied, context, null)
  const attachments = JSON.parse(readFileSync(path.join(root, "attachments.json")))
  assert.deepEqual(attachments.map(attachment => attachment.sha256), [suppliedHash])
  assert.equal(existsSync(attachments[0].file), false)
  const second = { ...supplied.images[0], sha256: "0".repeat(64) }
  await assert.rejects(judgeWithImages(scenario, { response: "", messages: [], tools: [] }, "", null, { images: [second] }, context, null), /original image snapshot changed/)
  const keep = path.join(root, "keep")
  const raw = path.join(keep, "plain.raw")
  mkdirSync(raw, { recursive: true })
  await judgeWithImages(scenario, { response: "", messages: [], tools: [] }, "(none)", null, { images: [] }, {
    ...context, options: { ...context.options, keep },
  }, "plain")
  assert.deepEqual(require("node:fs").readdirSync(raw), [], "non-image attempts keep their existing artifact contract")
})

test("model request receipts hash actual Responses and Anthropic image inputs, not URLs, text or tool schemas", async () => {
  const image = { type: "input_image", image_url: `data:image/png;base64,${fixture.toString("base64")}` }
  const anthropic = { type: "image", source: { type: "base64", media_type: "image/png", data: fixture.toString("base64") } }
  assert.deepEqual(modelImageHashes({ input: [{ content: [image] }] }), [suppliedHash])
  assert.deepEqual(modelImageHashes({ messages: [{ content: [anthropic] }] }), [suppliedHash])
  assert.deepEqual(modelImageHashes({ tools: [image], input: [{ type: "input_text", text: JSON.stringify(image) }] }), [])
  assert.deepEqual(modelImageHashes({ input: [{ type: "input_image", image_url: "https://example.invalid/image.png" }] }), [])
  let status = 200, vision
  const api = http.createServer((request, response) => {
    vision = request.headers["copilot-vision-request"]
    request.resume()
    response.writeHead(status).end("{}")
  })

  await new Promise(resolve => api.listen(0, "127.0.0.1", resolve))
  const observed = []
  const { server, port, key } = await serveModel("synthetic-login", (options, done) => http.request({ ...options, host: "127.0.0.1", port: api.address().port }, done), record => observed.push(record))
  const channel = "a".repeat(32)
  try {
    for (const body of [
      { model: "main-model", input: [{ content: [image] }] },
      { model: "child-model", messages: [{ content: [anthropic] }] },
    ]) {
      const route = body.input ? "responses" : "v1/messages"
      await new Promise((resolve, reject) => {
        const request = http.request({ host: "127.0.0.1", port, path: `/${key}/${channel}/${route}`, method: "POST" }, response => { response.resume(); response.on("end", resolve) })
        request.on("error", reject)
        request.end(JSON.stringify(body))
      })
      assert.equal(vision, "true")
      status = 400
    }
    assert.deepEqual(observed.map(({ model, images, status, channel }) => ({ model, images, status, channel })), [
      { model: "main-model", images: [suppliedHash], status: 200, channel },
      { model: "child-model", images: [suppliedHash], status: 400, channel },
    ])
    const rejected = evidence([start("child"), complete("child"), reply("child")], observed.slice(1))
    assert.deepEqual(rejected.reads[0].images[0].acceptedByModels, [])
  } finally {
    server.close()
    api.close()
  }
})

test("a kept isolated child read retains agent, model, supplied hash and delivery proof through the runner", { skip: process.platform === "win32" }, async () => {
  const root = await mkTempRoot("eval-image-retained-")
  const directory = path.join(root, "case")
  const desk = path.join(directory, "desk")
  const keep = path.join(root, "keep")
  mkdirSync(desk, { recursive: true })
  mkdirSync(keep)
  writeFileSync(path.join(desk, "diagram.png"), fixture)
  const transcript = jsonl([start("child"), complete("child"), reply("child"), reply()])
  const harness = path.join(root, "harness.cjs")
  writeFileSync(harness, `
    const fs = require("node:fs"), crypto = require("node:crypto");
    if (process.argv.includes("-s")) {
      const args = process.argv, file = args[args.indexOf("--attachment") + 1];
      if (crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== ${JSON.stringify(suppliedHash)}) throw new Error("wrong original");
      console.log(JSON.stringify({ checks: [{ id: "inspect", evidence: "Synthetic plumbing.", passed: true }, { id: "describe", evidence: "Synthetic plumbing.", passed: true }] }));
    } else console.log(${JSON.stringify(transcript)});
  `)
  const context = {
    root, inputRoot: root, template: {}, sources: [], source: { head: "fixture", dirty: false }, version: "fixture",
    command: [process.execPath, harness], options: { keep, subjectModel: "main-model", judgeModel: "fixture", judgeReasoningEffort: "medium" },
    deadline: Date.now() + 60000, log() {},
    model: { url: "http://localhost/fixture", forCase: () => ({ url: "http://localhost/case", finish: async () => requests("child-model") }) },
    isolated: {
      pluginDirs: [], allowedSkills: new Set(), environment: () => ({ PATH: process.env.PATH }),
      evidence: () => "(none)",
      confined: (command, directory, env) => ["/usr/bin/env", "-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), ...command],
    },
  }
  await runCaseIn(scenario, context, { directory, desk, repo: null })
  const files = require("node:fs").readdirSync(keep)
  const raw = path.join(keep, files.find(file => file.endsWith(".raw")))
  const reads = JSON.parse(readFileSync(path.join(raw, "image-reads.json")))
  const retained = JSON.parse(readFileSync(path.join(keep, files.find(file => file.endsWith(".json")))))
  assert.deepEqual(retained.images, reads)
  assert.equal(reads.reads[0].agent, "child")
  assert.equal(reads.reads[0].images[0].sha256, suppliedHash)
  assert.equal(reads.reads[0].images[0].model, "child-model")
  assert.deepEqual(reads.reads[0].images[0].acceptedByModels, ["child-model"])
  assert.match(readFileSync(path.join(raw, "judge-prompt.txt"), "utf8"), /acceptedByModels/)
})
