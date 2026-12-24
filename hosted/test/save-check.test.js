// What Hosted Desk's own check (infra/save-check.mjs) says when it is cut off, against a stand-in for the desk and for gh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../infra/save-check.mjs", import.meta.url));

// Runs the check against a desk that sends an empty answer to its first MCP call; `after` answers the calls that follow.
async function cutOff(t, after) {
  const home = mkdtempSync(join(tmpdir(), "save-check-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    request.resume();
    if (request.method === "DELETE") return response.writeHead(204).end();
    if (request.url === "/token") return response.end(JSON.stringify({ access_token: "made-up" }));
    if (request.url === "/mcp" && request.method === "GET") return after(response);
    response.writeHead(200, { "x-desk-version": "abc" }).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  mkdirSync(join(home, ".ouro"));
  writeFileSync(join(home, ".ouro", "probe-hosted-check.json"), JSON.stringify({ url, clientInformation: { client_id: "c" }, tokens: { refresh_token: "r" } }));
  writeFileSync(join(home, ".ouro", "hosted-check-crew.json"), JSON.stringify({ url }));
  writeFileSync(join(home, "gh"), "#!/bin/sh\necho made-up\n");
  chmodSync(join(home, "gh"), 0o755);
  const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}` } });
  let said = "";
  child.stdout.on("data", (chunk) => (said += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { said, code, calls };
}

test("a check that a desk people use cuts off says it was busy, not that hosted Desk is down", async (t) => {
  const { said, code, calls } = await cutOff(t, (response) => response.writeHead(503, { "x-desk-error-code": "busy" }).end());
  assert.match(said, /^BUSY no-room: /);
  assert.equal(code, 75);
  assert.equal(calls.filter((call) => call === "POST /token").length, 1, "it doesn't try again beside the desk that needed the room");
});

test("an empty answer from a desk that nobody needed the room of is a failure", async (t) => {
  const { said, code } = await cutOff(t, (response) => response.writeHead(401).end());
  assert.match(said, /^DOWN desk-not-working: /);
  assert.equal(code, 1);
});
