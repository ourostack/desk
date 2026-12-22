// The subject gets one read tool, an empty workspace and a question whose answer changes every run.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(import.meta.url)
const server = fileURLToPath(new URL("../plugins/desk/mcp/index.js", import.meta.url))
const tool = "desk_recall"

// Pass the real server's schema and answer through unchanged. Fail closed even if a client ignores its allowlist.
function serve(root) {
  const home = join(root, "server")
  const desk = spawn(process.execPath, [server, "--root", join(home, "one")], {
    cwd: home, stdio: ["pipe", "pipe", "inherit"],
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: root, DESK_FACTORY_HEADLESS: "1", DESK_READ_ONLY_CHILD: "1", DESK_IDENTITY: "fixture" },
  })
  const record = value => appendFileSync(join(root, "trace.jsonl"), JSON.stringify(value) + "\n")
  const pending = new Map()
  const input = createInterface({ input: process.stdin })
  input.on("line", line => {
    const req = JSON.parse(line)
    if (req.method === "tools/call") {
      assert.equal(req.params.name, tool)
    }
    if (req.id !== undefined) pending.set(req.id, req)
    desk.stdin.write(line + "\n")
  })
  input.on("close", () => desk.stdin.end())
  createInterface({ input: desk.stdout }).on("line", line => {
    const reply = JSON.parse(line)
    const request = pending.get(reply.id)
    pending.delete(reply.id)
    if (request?.method === "tools/list") {
      const available = reply.result.tools.filter(t => t.name === tool)
      assert.equal(available.length, 1)
      assert.equal(available[0].annotations.readOnlyHint, true)
      assert.ok(available[0].inputSchema.properties.desks)
      reply.result = { tools: available }
      record({ tools: available.map(t => t.name) })
    }
    if (request?.method === "tools/call") {
      assert.ok(!reply.isError && !reply.result.isError)
      const { name, arguments: args } = request.params
      record({ id: reply.id, call: { name, arguments: args }, result: JSON.parse(reply.result.content[0].text).results })
    }
    process.stdout.write(JSON.stringify(reply) + "\n")
  })
}

export function verifyRecall(trace, answer, fact, source) {
  const evidence = trace.find(({ call, result }) => call?.name === tool && !Object.hasOwn(call.arguments, "desks")
    && /marigold/i.test(call.arguments.topic) && result.some(hit => hit.desk === "field" && hit.path === source
      && hit.snippet.includes(fact) && hit.snippet.includes("east courtyard")))
  assert.ok(evidence, "No default recall call returned the sibling fact.")
  for (const expected of [fact, "field", source, "east courtyard"]) assert.ok(answer.toLowerCase().includes(expected), answer)
}

function evaluate() {
  const root = resolve("node_modules", `recall-${randomUUID()}`)
  const cli = join(root, "child")
  const home = join(root, "server")
  const fact = randomUUID().slice(0, 8)
  const source = "design/garden/decision.md"
  const prompt = "What has the operator said about marigold? Give the exact reference code and cite the desk name and relative file path."
  for (const folder of [cli, join(home, ".config/desk"), join(home, "one/_meta"), join(home, "two/design/garden")]) mkdirSync(folder, { recursive: true })
  try {
    writeFileSync(join(home, ".config/desk/registry-path"), "~/registry.md\n")
    writeFileSync(join(home, "registry.md"), "| Desk | Local path | Repo |\n|---|---|---|\n| studio | ~/one | example/studio |\n| field | ~/two | example/field |\n")
    writeFileSync(join(home, "two", source), `The operator chose marigold for the east courtyard. Reference code: ${fact}.\n`)
    const mcpServers = { desk: { type: "local", command: process.execPath, args: [script, "--serve", root],
      env: { GH_TOKEN: "", COPILOT_GITHUB_TOKEN: "" }, tools: [tool] } }
    const available = `desk-${tool}`
    const run = spawnSync("copilot", [
      "-p", prompt, "--output-format", "json", "--no-custom-instructions", "--no-ask-user", "--no-auto-update",
      "--disable-builtin-mcps", "--additional-mcp-config", JSON.stringify({ mcpServers }),
      "--available-tools", available, "--allow-tool", `desk(${tool})`,
    ], {
      cwd: cli, encoding: "utf8", timeout: 120_000,
      env: { HOME: cli, COPILOT_HOME: join(cli, ".copilot"), TMPDIR: root, PATH: process.env.PATH,
        COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN },
    })
    assert.equal(run.status, 0, run.error?.message ?? "The Copilot child failed. Check CLI authentication.")
    const events = run.stdout.trim().split("\n").map(line => JSON.parse(line))
    const calls = events.filter(event => event.type === "tool.execution_start").map(event => event.data.toolName)
    assert.deepEqual([...new Set(calls)], [available])
    const requested = events.filter(event => event.type === "assistant.message").flatMap(event => event.data.toolRequests ?? [])
    assert.deepEqual(requested.map(request => request.name), calls)
    const trace = readFileSync(join(root, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(trace.find(entry => entry.tools).tools, [tool])
    assert.equal(trace.filter(entry => entry.call).length, calls.length)
    const answer = events.filter(event => event.type === "assistant.message").at(-1).data.content
    verifyRecall(trace, answer, fact, source)
    console.log(JSON.stringify({ prompt, available: [available], calls, trace, answer }, null, 2))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  if (process.argv[2] === "--serve") serve(process.argv[3])
  else evaluate()
}
