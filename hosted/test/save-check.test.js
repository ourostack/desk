// What Hosted Desk's own check (infra/save-check.mjs) says when it is cut off, against a stand-in for the desk and for GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../infra/save-check.mjs", import.meta.url));

// Runs before the check and answers for GitHub, which holds what was last saved. `silent` is how many requests go unanswered first.
const github = (saved, silent) => `import { readFileSync } from "node:fs";
let left = ${silent};
const real = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith("https://api.github.com/")) return real(url, options);
  if (String(url) === "https://api.github.com/") return new Response("{}");
  if (options.headers.authorization !== "Bearer made-up") return new Response("{}", { status: 401 });
  if (left-- > 0) throw new TypeError("fetch failed");
  if (String(url).endsWith("/contents/desk-plugin")) return Response.json([{ type: "dir", name: "a-card" }]);
  return Response.json({ sha: "s", content: readFileSync(${JSON.stringify(saved)}, "base64") });
};`;

// A desk that works: it keeps what is saved and shows it again.
const works = (saved) => (response, message) => {
  const section = message.params?.arguments?.replace_section;
  if (section) writeFileSync(saved, section.markdown);
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: readFileSync(saved, "utf8") }] } }));
};

const busy = (response) => response.writeHead(503, { "x-desk-error-code": "busy" }).end();
const awake = (response) => response.writeHead(200, { "x-desk-version": "abc" }).end();

// Runs the check against a desk that sends an empty answer to its first MCP call. `health` answers when the check opens the desk, and `after`
// the calls that follow the empty answer.
async function cutOff(t, after, { health = awake, mcp = awake, args = [], lastGood = false, silent = 0, env = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), "save-check-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const saved = join(home, "saved");
  writeFileSync(saved, "");
  writeFileSync(join(home, "github.mjs"), github(saved, silent));
  const working = works(saved);
  const answer = mcp === works ? working : (response, message) => mcp(response, message, working);
  const calls = [];
  const agents = new Set();
  const server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}${request.headers["x-desk-check-if-quiet"] ? " if quiet" : ""}`);
    if (request.url === "/mcp") agents.add(request.headers["user-agent"]);
    if (request.method === "DELETE") return response.writeHead(204).end();
    if (request.url === "/token") return response.end(JSON.stringify({ access_token: "made-up" }));
    if (request.url === "/mcp" && request.method === "GET") return after(response);
    if (request.url === "/healthz") return health(response);
    if (request.url === "/mcp") return json(request).then((message) => answer(response, message));
    awake(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  mkdirSync(join(home, ".ouro"));
  writeFileSync(join(home, ".ouro", "probe-hosted-check.json"), JSON.stringify({ url, clientInformation: { client_id: "c" }, tokens: { refresh_token: "r" } }));
  writeFileSync(join(home, ".ouro", "hosted-check-crew.json"), JSON.stringify({ url }));
  if (lastGood) writeFileSync(join(home, ".ouro", "hosted-desk-check.last-good"), "");
  // The first token gh gives has just been replaced.
  writeFileSync(join(home, "gh"), `#!/bin/sh\n[ -e "${home}/asked" ] && echo made-up || echo replaced\necho > "${home}/asked"\n`);
  chmodSync(join(home, "gh"), 0o755);
  const child = spawn(process.execPath, ["--import", join(home, "github.mjs"), SCRIPT, ...args], { env: { ...process.env, ...env, HOME: home, PATH: `${home}:${process.env.PATH}` } });
  let said = "";
  child.stdout.on("data", (chunk) => (said += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  return { said, code, calls, agents };
}

test("a check that a desk people use cuts off says it was busy, not that hosted Desk is down", async (t) => {
  const { said, code, calls } = await cutOff(t, busy);
  assert.match(said, /^BUSY no-room: /);
  assert.equal(code, 75);
  assert.equal(calls.filter((call) => call === "POST /token").length, 1, "it doesn't try again beside the desk that needed the room");
});

test("an hourly check that hears a real desk is awake leaves the made-up desks asleep", async (t) => {
  // The last good run was just now, so this one isn't overdue.
  const { said, code, calls } = await cutOff(t, busy, { health: busy, args: ["--watch"], lastGood: true });
  assert.match(said, /^BUSY no-room: /);
  assert.equal(code, 75);
  assert.deepEqual(calls.filter((call) => !call.startsWith("DELETE") && call !== "GET /"), ["GET /healthz if quiet"], "any other call would start a container");
});

test("an empty answer from a desk that nobody needed the room of is a failure", async (t) => {
  const { said, code } = await cutOff(t, (response) => response.writeHead(401).end());
  assert.match(said, /^DOWN desk-not-working: /);
  assert.equal(code, 1);
});

test("a desk that turns away some of the connections Claude opens at once is down", async (t) => {
  let connections = 0;
  const mcp = (response) => {
    if (++connections % 8 > 4) return response.writeHead(503).end();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  };
  const { said, code } = await cutOff(t, awake, { mcp });
  assert.match(said, /^DOWN desk-not-working: .*connect 8 times at once: initialize answered HTTP 503/);
  assert.equal(code, 1);
});

test("a desk that turns away some of 24 calls sent at once is down", async (t) => {
  const mcp = (response, message) => {
    const refused = message.params?.arguments?.scope === "all";
    const text = JSON.stringify(refused ? { code: "admitting" } : {});
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError: refused } }));
  };
  const { said, code } = await cutOff(t, awake, { mcp });
  assert.match(said, /^DOWN desk-not-working: .*24 calls at once: desk_search was refused: admitting/);
  assert.equal(code, 1);
});

test("GitHub not answering for a while, or refusing a token that was just replaced, only makes the check wait", { timeout: 90_000 }, async (t) => {
  const { said, code, calls } = await cutOff(t, awake, { mcp: works, silent: 3 });
  assert.match(said, /^OK hosted Desk signed in, saved/);
  assert.equal(code, 0);
  assert.equal(calls.filter((call) => call === "POST /token").length, 1, "it asks GitHub again, not the desk");
});

test("GitHub not answering at all says nothing about hosted Desk", async (t) => {
  const { said, code, calls } = await cutOff(t, awake, { mcp: works, silent: Infinity, env: { DESK_CHECK_SILENT_MS: "1" } });
  assert.match(said, /^UNREAD github-silent: .*GitHub did not answer this machine/);
  assert.equal(code, 78);
  assert.equal(calls.filter((call) => call === "POST /token").length, 1);
});

test("a desk that fails while GitHub is silent is down at once", { timeout: 60_000 }, async (t) => {
  const { said, code } = await cutOff(t, awake, { mcp: (response) => response.writeHead(503).end(), silent: Infinity });
  assert.match(said, /^DOWN desk-not-working: /);
  assert.equal(code, 1);
});

test("a version put back gets longer to connect too, and the desk knows the check by name", { timeout: 60_000 }, async (t) => {
  let connections = 0;
  const mcp = (response, message) => setTimeout(() => {
    response.writeHead(message.method === "initialize" ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  }, message.method === "initialize" && ++connections === 1 ? 11_000 : 0);
  const { said, agents } = await cutOff(t, awake, { mcp, env: { DESK_CHECK_CALL_MS: "30000" } });
  assert.match(said, /^DOWN desk-not-working: .*HTTP 503/, "it got past the slow connection to the call that fails");
  assert.deepEqual([...agents], ["hosted-desk-check"]);
});

test("a dropped connection to the desk is made again, and says nothing about the desk", { timeout: 60_000 }, async (t) => {
  const dropped = new Set();
  const mcp = (response, message, answer) => {
    if (dropped.has(message.method)) return answer(response, message);
    dropped.add(message.method);
    response.destroy();
  };
  const { said, code, calls } = await cutOff(t, awake, { mcp });
  assert.match(said, /^OK hosted Desk signed in, saved/);
  assert.equal(code, 0);
  assert.equal(calls.filter((call) => call === "POST /token").length, 1, "it makes the call again, not the whole check");
});

test("a desk that can't be reached from a machine that reaches GitHub is down", async (t) => {
  const { said, code, calls } = await cutOff(t, awake, { mcp: (response) => response.destroy(), env: { DESK_CHECK_SILENT_MS: "1" } });
  assert.match(said, /^DOWN desk-not-working: .*could not connect to the desk/);
  assert.equal(code, 1);
  assert.ok(!calls.includes("GET /mcp"), "it gives up at once instead of waiting as long again to ask whether the desk was busy");
});

test("a desk that dies halfway through its answers is down, without asking for 15 minutes", { timeout: 90_000 }, async (t) => {
  const mcp = (response) => response.writeHead(200, { "content-type": "application/json", "content-length": 100 }).write("{", () => response.destroy());
  const { said, code } = await cutOff(t, awake, { mcp });
  assert.match(said, /^DOWN desk-not-working: .*the desk's answer broke off/);
  assert.equal(code, 1);
});

test("a real desk that can't be reached is down after one wait, not asked again with the other tools", async (t) => {
  const mcp = (response, message, working) => (message.params?.arguments?.track === "desk-plugin" ? response.destroy() : working(response, message));
  const { said, code } = await cutOff(t, awake, { mcp, args: ["--real"], env: { DESK_CHECK_SILENT_MS: "3000" } });
  assert.match(said, /^DOWN desk-not-working: the real desk, read a card: .*could not connect to the desk/);
  assert.equal(code, 1);
});
