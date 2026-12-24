import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import express from "express";
import { createRelay } from "../src/relay.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/echo-desk.js", import.meta.url));
const PROTOCOL = "2025-06-18";

// Starts a relay behind Express with a fixture Desk child per session. The
// test's token login comes from the x-test-login header (default arimendelow).
// spawnDesk is async, as the gateway's is.
// `beforeSpawn(auth)`, when given, runs (and may delay or fail) before each
// child starts, the way the gateway fetches a token first.
async function start(t, { beforeSpawn, childEnv = {}, ...options } = {}) {
  const children = [];
  const spawned = [];
  const relay = createRelay({
    ...options,
    async spawnDesk({ auth, sessionId }) {
      await beforeSpawn?.(auth);
      const login = auth.extra.login ?? auth.extra.accountId;
      const child = spawn(process.execPath, [FIXTURE], { stdio: "pipe", env: { ...process.env, ...childEnv, ECHO_LOGIN: login } });
      const closed = once(child, "close");
      children.push({ child, closed });
      spawned.push({ login, sessionId });
      return child;
    },
  });
  const app = express();
  const sent = [];
  app.all("/mcp", express.json(), (req, res) => {
    for (const { params } of [req.body ?? []].flat()) if (params?.arguments) sent.push(new WeakRef(params.arguments));
    // x-test-account makes the token an Ouro account's, with no GitHub login.
    const account = req.get("x-test-account");
    const extra = account ? { accountId: account } : { login: req.get("x-test-login") ?? "arimendelow" };
    return relay.handle(req, res, { token: "t", clientId: "c", scopes: [], extra });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  t.after(async () => {
    await relay.close();
    server.closeAllConnections();
    server.close();
  });
  return { relay, url, children, spawned, sent };
}

// POSTs one JSON-RPC message and resolves once the reply's headers arrive.
function send(url, message, { sessionId, login, account } = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = PROTOCOL;
  }
  if (login) headers["x-test-login"] = login;
  if (account) headers["x-test-account"] = account;
  return fetch(url, { method: "POST", headers, body: JSON.stringify(message) });
}

// Collects the JSON-RPC messages in a reply, whether the transport answered
// with an SSE stream or a JSON body.
async function collect(response) {
  const text = await response.text();
  const messages = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)))
    : text ? [JSON.parse(text)] : [];
  return { status: response.status, sessionId: response.headers.get("mcp-session-id"), messages };
}

const post = async (url, message, options) => collect(await send(url, message, options));

const initialize = (id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "test", version: "0" } },
});
const callTool = (id, name, args = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

async function open(url, login, { account } = {}) {
  const reply = await post(url, initialize(), { login, account });
  assert.equal(reply.status, 200);
  await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId: reply.sessionId, login, account });
  return reply.sessionId;
}

test("initialize returns the child's result and a session id", async (t) => {
  const { url, spawned } = await start(t);
  const reply = await post(url, initialize());
  assert.equal(reply.status, 200);
  assert.match(reply.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(reply.messages, [
    {
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "echo-desk", version: "0.0.0" } },
    },
  ]);
  assert.deepEqual(spawned, [{ login: "arimendelow", sessionId: reply.sessionId }]);
});

test("tools/list and tools/call round-trip through the child", async (t) => {
  const { url } = await start(t);
  const sessionId = await open(url);
  const list = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { sessionId });
  assert.deepEqual(list.messages[0].result.tools.map((tool) => tool.name), ["echo", "hang"]);
  const call = await post(url, callTool(3, "echo", { text: "hi" }), { sessionId });
  assert.deepEqual(call.messages, [{ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "arimendelow:hi" }] } }]);
});

test("a call's arguments are freed once Desk has them, alone or in a batch, while Desk still works on it", async (t) => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const { url, sent } = await start(t);
  const sessionId = await open(url);
  const held = [
    await send(url, callTool(2, "hang", { text: "one" }), { sessionId }),
    await send(url, [callTool(3, "hang", { text: "two" }), callTool(4, "echo", { text: "three" })], { sessionId }),
  ];
  const echoed = await held[1].body.getReader().read();
  assert.match(Buffer.from(echoed.value).toString(), /arimendelow:three/, "every message of a batch reaches Desk whole");
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  assert.deepEqual(sent.map((ref) => ref.deref()), [undefined, undefined, undefined]);
});

test("two sessions get two children", async (t) => {
  const { relay, url, children } = await start(t);
  const first = await open(url);
  const second = await open(url);
  assert.notEqual(first, second);
  assert.equal(children.length, 2);
  assert.notEqual(children[0].child.pid, children[1].child.pid);
  assert.equal(relay.size(), 2);
});

test("two concurrent initializes for different logins each get a child of their own login", async (t) => {
  const delays = { arimendelow: 150, someone: 0 };
  const { url, spawned } = await start(t, { beforeSpawn: (auth) => new Promise((resolve) => setTimeout(resolve, delays[auth.extra.login])) });
  const [ari, other] = await Promise.all([post(url, initialize(), { login: "arimendelow" }), post(url, initialize(), { login: "someone" })]);
  assert.equal(ari.status, 200);
  assert.equal(other.status, 200);
  assert.deepEqual(
    spawned.map(({ login, sessionId }) => [login, sessionId]).sort(),
    [["arimendelow", ari.sessionId], ["someone", other.sessionId]].sort(),
  );
  for (const [reply, login] of [[ari, "arimendelow"], [other, "someone"]]) {
    await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId: reply.sessionId, login });
    const call = await post(url, callTool(2, "echo", { text: "hi" }), { sessionId: reply.sessionId, login });
    assert.equal(call.messages[0].result.content[0].text, `${login}:hi`);
  }
});

test("a spawn that fails answers the initialize with 502 and opens no session", async (t) => {
  const { relay, url, children } = await start(t, { beforeSpawn: async () => Promise.reject(new Error("no installation token")) });
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const reply = await post(url, initialize());
  stderr.mock.restore();
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /could not start Desk for a new session: no installation token/);
  assert.equal(reply.status, 502);
  assert.equal(reply.messages[0].error.code, -32000);
  assert.equal(reply.sessionId, null);
  assert.equal(relay.size(), 0);
  assert.equal(children.length, 0);
});

test("an unknown session id answers 404", async (t) => {
  const { url } = await start(t);
  const reply = await post(url, callTool(2, "echo", { text: "hi" }), { sessionId: "00000000-0000-0000-0000-000000000000" });
  assert.equal(reply.status, 404);
  assert.equal(reply.messages[0].error.code, -32001);
});

test("a child killed mid-call yields a JSON-RPC error and drops the session", async (t) => {
  const { relay, url, children } = await start(t);
  const sessionId = await open(url);
  // The reply's headers arrive after the call has been relayed to the child.
  const response = await send(url, callTool(7, "hang"), { sessionId });
  children[0].child.kill("SIGKILL");
  const reply = await collect(response);
  assert.equal(reply.status, 200);
  assert.equal(reply.messages.length, 1);
  assert.equal(reply.messages[0].id, 7);
  assert.equal(typeof reply.messages[0].error.code, "number");
  assert.equal(relay.size(), 0);
  const later = await post(url, callTool(8, "echo", { text: "hi" }), { sessionId });
  assert.equal(later.status, 404);
});

test("a request with another login's token answers 403", async (t) => {
  const { url } = await start(t);
  const sessionId = await open(url, "arimendelow");
  const reply = await post(url, callTool(2, "echo", { text: "hi" }), { sessionId, login: "someone-else" });
  assert.equal(reply.status, 403);
  const owner = await post(url, callTool(3, "echo", { text: "hi" }), { sessionId, login: "arimendelow" });
  assert.equal(owner.messages[0].result.content[0].text, "arimendelow:hi");
});

test("at maxSessions a new session reaps the least recently used idle one", async (t) => {
  const { relay, url, children } = await start(t, { maxSessions: 2 });
  const oldest = await open(url);
  const newer = await open(url);
  await post(url, callTool(2, "echo", { text: "touch" }), { sessionId: oldest });
  // newer is now the least recently used session.
  const third = await open(url);
  const [, signal] = await children[1].closed;
  assert.equal(signal, "SIGTERM");
  assert.equal(relay.size(), 2);
  assert.equal((await post(url, callTool(3, "echo", { text: "x" }), { sessionId: newer })).status, 404);
  assert.equal((await post(url, callTool(4, "echo", { text: "x" }), { sessionId: oldest })).status, 200);
  assert.equal((await post(url, callTool(5, "echo", { text: "x" }), { sessionId: third })).status, 200);
});

test("idle sessions close after idleMs", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { relay, url, children } = await start(t, { idleMs: 60_000 });
  const sessionId = await open(url);
  mock.timers.tick(59_000);
  assert.equal(relay.size(), 1);
  mock.timers.tick(1_000);
  const [, signal] = await children[0].closed;
  assert.equal(signal, "SIGTERM");
  assert.equal(relay.size(), 0);
  assert.equal((await post(url, callTool(2, "echo", { text: "x" }), { sessionId })).status, 404);
});

test("a call Desk does not answer within callTimeoutMs gets a JSON-RPC error and the session closes", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { relay, url, children } = await start(t, { callTimeoutMs: 200_000 });
  const sessionId = await open(url);
  const response = await send(url, callTool(9, "hang"), { sessionId });
  mock.timers.tick(199_000);
  assert.equal(relay.size(), 1);
  mock.timers.tick(1_000);
  const reply = await collect(response);
  assert.deepEqual(reply.messages, [
    {
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32001, message: "Desk did not answer within 200 s; the session was closed. Reconnect to start a new one." },
    },
  ]);
  const [, signal] = await children[0].closed;
  assert.equal(signal, "SIGTERM");
  assert.equal(relay.size(), 0);
  assert.equal((await post(url, callTool(10, "echo", { text: "x" }), { sessionId })).status, 404);
});

test("an answered call's deadline does not close the session", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { relay, url } = await start(t, { callTimeoutMs: 1_000 });
  const sessionId = await open(url);
  assert.equal((await post(url, callTool(2, "echo", { text: "x" }), { sessionId })).status, 200);
  mock.timers.tick(5_000);
  assert.equal(relay.size(), 1);
  assert.equal((await post(url, callTool(3, "echo", { text: "y" }), { sessionId })).messages[0].result.content[0].text, "arimendelow:y");
});

test("a request that reaches a session just after it closed gets an error, not silence", async (t) => {
  const { relay, url, children } = await start(t);
  const sessionId = await open(url);
  // The child goes away while the relay is passing it the first of two
  // requests, so the second reaches a session that has already closed.
  const { child } = children[0];
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (data, ...rest) => {
    if (JSON.parse(data).id === 11) {
      child.emit("close", null, "SIGKILL");
      return true;
    }
    return write(data, ...rest);
  };
  const reply = await post(url, [callTool(11, "echo", { text: "x" }), callTool(12, "hang")], { sessionId });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.messages.map((message) => message.id).sort(), [11, 12]);
  for (const message of reply.messages) assert.equal(typeof message.error.code, "number");
  assert.equal(relay.size(), 0);
});

test("close() stops every child, and one that ignores SIGTERM gets SIGKILL after killAfterMs", async (t) => {
  const { relay, url, children } = await start(t, { childEnv: { ECHO_IGNORE_SIGTERM: "1" }, killAfterMs: 300 });
  await open(url);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const started = Date.now();
  await relay.close();
  stderr.mock.restore();
  assert.ok(Date.now() - started >= 250, "SIGTERM came first and was given its time");
  assert.match(stderr.mock.calls.map((call) => String(call.arguments[0])).join(""), /Desk process ignored SIGTERM for 0\.3 s; sending SIGKILL/);
  const [, signal] = await children[0].closed;
  assert.equal(signal, "SIGKILL");
  assert.equal(relay.size(), 0);
});

test("after close() starts, a new session is refused with 503", async (t) => {
  const { relay, url, children } = await start(t);
  await relay.close();
  const reply = await post(url, initialize());
  assert.equal(reply.status, 503);
  assert.match(reply.messages[0].error.message, /shutting down/);
  assert.equal(children.length, 0);
});

test("a session still starting when close() runs is refused with 503 and its child is killed", async (t) => {
  let spawnStarted;
  const started = new Promise((resolve) => (spawnStarted = resolve));
  let releaseSpawn;
  const released = new Promise((resolve) => (releaseSpawn = resolve));
  const { relay, url, children } = await start(t, {
    beforeSpawn: async () => {
      spawnStarted();
      await released;
    },
  });
  const reply = post(url, initialize());
  await started;
  const closing = relay.close();
  releaseSpawn();
  const answer = await reply;
  await closing;
  assert.equal(answer.status, 503);
  assert.match(answer.messages[0].error.message, /shutting down/);
  assert.equal(children.length, 1);
  const [, signal] = await children[0].closed;
  assert.equal(signal, "SIGKILL");
  assert.equal(relay.size(), 0);
});

test("the gateway logs each session's start, with its login, and its end, with the reason", async (t) => {
  const lines = [];
  const stderr = t.mock.method(process.stderr, "write", (text) => { lines.push(String(text)); return true; });
  const { relay, url } = await start(t);
  const id = await open(url, "octocat");
  await relay.close();
  stderr.mock.restore();
  const text = lines.join("");
  assert.match(text, new RegExp(`session ${id} started for octocat`));
  assert.match(text, new RegExp(`session ${id} ended \\(gateway closing\\) after \\d+ s`));
});

// Sessions keyed by Ouro account (spec item 21, pulled into v1b-1): an Apple sign-in has no GitHub login.
const ACCOUNT_A = "0b8e2f4c-1d3a-4e5b-9c7d-6f8a0b1c2d3e";
const ACCOUNT_B = "9f1e3d5c-7b9a-4c2d-8e0f-1a2b3c4d5e6f";

test("a session opened by account A refuses account B's token with 403", async (t) => {
  const { url } = await start(t);
  const sessionId = await open(url, undefined, { account: ACCOUNT_A });
  const other = await post(url, callTool(2, "echo", { text: "hi" }), { sessionId, account: ACCOUNT_B });
  assert.equal(other.status, 403);
  // A legacy login that happens to equal the account id doesn't pass either.
  const login = await post(url, callTool(3, "echo", { text: "hi" }), { sessionId, login: ACCOUNT_A });
  assert.equal(login.status, 403);
  const owner = await post(url, callTool(4, "echo", { text: "hi" }), { sessionId, account: ACCOUNT_A });
  assert.equal(owner.status, 200);
  assert.equal(owner.messages[0].result.content[0].text, `${ACCOUNT_A}:hi`);
});

test("closeAccount ends every session of that account and none of another's", async (t) => {
  const { relay, url, children } = await start(t, { maxSessions: 4 });
  const a1 = await open(url, undefined, { account: ACCOUNT_A });
  const b = await open(url, undefined, { account: ACCOUNT_B });
  const a2 = await open(url, undefined, { account: ACCOUNT_A });
  assert.deepEqual([...relay.openAccounts()].sort(), [ACCOUNT_A, ACCOUNT_B].sort());
  assert.equal(relay.closeAccount(ACCOUNT_A), 2);
  for (const index of [0, 2]) assert.equal((await children[index].closed)[1], "SIGTERM");
  assert.equal(relay.size(), 1);
  assert.deepEqual([...relay.openAccounts()], [ACCOUNT_B]);
  for (const sessionId of [a1, a2]) assert.equal((await post(url, callTool(5, "echo", { text: "x" }), { sessionId, account: ACCOUNT_A })).status, 404);
  assert.equal((await post(url, callTool(6, "echo", { text: "x" }), { sessionId: b, account: ACCOUNT_B })).status, 200);
  assert.equal(relay.closeAccount(ACCOUNT_A), 0);
});

test("a token with neither an account nor a login can't open a session", async (t) => {
  const { url, relay } = await start(t);
  const app = express();
  app.all("/mcp", express.json(), (req, res) => relay.handle(req, res, { token: "t", clientId: "c", scopes: [], extra: {} }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const reply = await post(`http://127.0.0.1:${server.address().port}/mcp`, initialize());
  assert.equal(reply.status, 403);
  assert.ok(url);
});

test("at maxSessions, one account's new session never reaps another account's idle session", async (t) => {
  const { relay, url } = await start(t, { maxSessions: 1 });
  const a = await open(url, undefined, { account: ACCOUNT_A });
  const refused = await post(url, initialize(), { account: ACCOUNT_B });
  assert.equal(refused.status, 503);
  assert.equal((await post(url, callTool(2, "echo", { text: "x" }), { sessionId: a, account: ACCOUNT_A })).status, 200);
  // The same account's own idle session is reaped to make room.
  const again = await open(url, undefined, { account: ACCOUNT_A });
  assert.notEqual(again, a);
  assert.equal(relay.size(), 1);
});

test("clients that give up while the desk is still being cloned don't use up the session slots", async (t) => {
  let cloned;
  const clone = new Promise((resolve) => (cloned = resolve));
  const { url, spawned } = await start(t, { maxSessions: 1, ready: () => clone });
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(fetch(url, { method: "POST", headers, body: JSON.stringify(init), signal: AbortSignal.timeout(100) }));
  }
  const waiting = send(url, init);
  setTimeout(cloned, 100);
  assert.equal((await collect(await waiting)).status, 200);
  assert.equal(spawned.length, 1, "only the client still there got a Desk");
});

test("a desk that can't be opened answers the session with an error that says to try again", async (t) => {
  const { url } = await start(t, { ready: () => Promise.reject(new Error("clone failed")) });
  const { status, messages } = await collect(await send(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "t", version: "1" } } }));
  assert.equal(status, 503);
  assert.match(messages[0].error.message, /try again shortly/);
});
