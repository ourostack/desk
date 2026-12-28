import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import express from "express";
import { deskFrontDoor } from "../src/main.js";
import { createRelay } from "../src/relay.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/echo-desk.js", import.meta.url));
const PLUGIN = fileURLToPath(new URL("../../plugins/desk", import.meta.url));
const PROTOCOL = "2025-06-18";
const ACCOUNT_A = "0b8e2f4c-1d3a-4e5b-9c7d-6f8a0b1c2d3e";
const ACCOUNT_B = "9f1e3d5c-7b9a-4c2d-8e0f-1a2b3c4d5e6f";
const frontDoor = await deskFrontDoor({ pluginDir: PLUGIN, cloneDir: "/no-clone-yet", issuer: "https://desk.example" });

// Starts a relay behind Express with Desk's real front door and fixture Desk children. The token's login comes from the x-test-login header
// (default arimendelow), or its account from x-test-account. `beforeSpawn(auth)` runs before each child starts.
async function start(t, { beforeSpawn, childEnv = {}, ...options } = {}) {
  const children = [];
  const relay = createRelay({
    frontDoor,
    ...options,
    async spawnDesk({ auth }) {
      await beforeSpawn?.(auth);
      const login = auth.extra.login ?? auth.extra.accountId;
      const child = spawn(process.execPath, [FIXTURE], { stdio: "pipe", env: { ...process.env, ...childEnv, ECHO_LOGIN: login } });
      children.push({ child, login, closed: once(child, "close") });
      return child;
    },
  });
  const app = express();
  const sent = [];
  app.all("/mcp", express.json(), (req, res) => {
    for (const { params } of [req.body ?? []].flat()) if (params?.arguments) sent.push(new WeakRef(params.arguments));
    const account = req.get("x-test-account");
    const login = req.get("x-test-login") ?? "arimendelow";
    return relay.handle(req, res, { extra: account ? { accountId: account } : login === "nobody" ? {} : { login } });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await relay.close();
    server.closeAllConnections();
    server.close();
  });
  return { relay, url: `http://127.0.0.1:${server.address().port}/mcp`, children, sent };
}

const send = (url, message, { login, account, protocol = PROTOCOL, ...options } = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": protocol,
      ...(login ? { "x-test-login": login } : {}),
      ...(account ? { "x-test-account": account } : {}),
    },
    body: JSON.stringify(message),
    ...options,
  });

async function collect(response) {
  const text = await response.text();
  const messages = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)))
    : text ? [JSON.parse(text)] : [];
  return { status: response.status, messages };
}

const post = async (url, message, options) => collect(await send(url, message, options));
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "test", version: "0" } } };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const callTool = (id, name, args = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const echo = async (url, text, options) => (await post(url, callTool(3, "echo", { text }), options)).messages[0].result.content[0].text;

function logged(t) {
  const lines = [];
  t.mock.method(process.stderr, "write", (text) => lines.push(String(text)));
  return () => lines.join("");
}

test("connecting and listing the tools wait for neither the clone nor a Desk process, and a call made meanwhile is answered once there is one", async (t) => {
  let cloned;
  const { url, children } = await start(t, { ready: () => new Promise((resolve) => (cloned = resolve)) });
  const hello = await post(url, initialize);
  assert.equal(hello.messages[0].result.serverInfo.name, "desk-mcp");
  assert.match(hello.messages[0].result.instructions, /call desk_status first/);
  assert.equal((await post(url, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.ok((await post(url, list)).messages[0].result.tools.some((tool) => tool.name === "desk_status"));
  const early = echo(url, "early");
  assert.equal(children.length, 0);
  cloned();
  assert.equal(await early, "arimendelow:early");
});

test("a burst of connections shares one Desk process, and each caller gets its own answer", async (t) => {
  const { url, children } = await start(t);
  const answers = await Promise.all(Array.from({ length: 13 }, async (_, n) => {
    await post(url, initialize);
    return echo(url, `caller ${n}`);
  }));
  assert.deepEqual(answers, answers.map((_, n) => `arimendelow:caller ${n}`));
  assert.equal(children.length, 1);
});

test("each person has a Desk of their own, and an account never shares one with a login of the same name", async (t) => {
  const { url, children } = await start(t);
  assert.equal(await echo(url, "hi", { login: "someone" }), "someone:hi");
  assert.equal(await echo(url, "hi", { account: ACCOUNT_A }), `${ACCOUNT_A}:hi`);
  assert.equal(await echo(url, "hi", { login: ACCOUNT_A }), `${ACCOUNT_A}:hi`);
  assert.equal(children.length, 3);
});

test("Claude's try at a newer protocol gets the 400 that has it connect the old way", async (t) => {
  const { url } = await start(t);
  const reply = await post(url, { jsonrpc: "2.0", id: 1, method: "server/discover" }, { protocol: "2026-07-28" });
  assert.equal(reply.status, 400);
  assert.notEqual(reply.messages[0].error.code, -32022);
});

test("anything but a POST, and a token that names nobody, are refused", async (t) => {
  const { url, children } = await start(t);
  for (const method of ["GET", "DELETE"]) assert.equal((await fetch(url, { method })).status, 405);
  assert.equal((await post(url, initialize, { login: "nobody" })).status, 403);
  assert.equal(children.length, 0);
});

test("a call's arguments are freed once Desk has them, alone or in a batch, while Desk still works on it", async (t) => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const { url, sent } = await start(t);
  await echo(url, "started");
  await send(url, callTool(2, "hang", { text: "one" }));
  const batch = await send(url, [callTool(3, "hang", { text: "two" }), callTool(4, "echo", { text: "three" })], { protocol: "2025-03-26" });
  assert.match(Buffer.from((await batch.body.getReader().read()).value).toString(), /arimendelow:three/, "every message of a batch reaches Desk whole");
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  assert.deepEqual(sent.map((ref) => ref.deref()), [undefined, undefined, undefined, undefined]);
});

test("a caller that gives up costs the others nothing", async (t) => {
  const { url, children } = await start(t);
  const gone = new AbortController();
  await send(url, callTool(5, "hang"), { signal: gone.signal });
  gone.abort();
  assert.equal(await echo(url, "still here"), "arimendelow:still here");
  assert.equal(children.length, 1);
});

test("a Desk that dies fails the calls it owes, and the next call gets a new one", async (t) => {
  const { url, children } = await start(t);
  const owed = await send(url, callTool(7, "hang"));
  await echo(url, "after it");
  children[0].child.kill("SIGKILL");
  const { messages } = await collect(owed);
  assert.equal(messages[0].id, 7);
  assert.equal(messages[0].result.isError, true);
  assert.match(messages[0].result.content[0].text, /Desk stopped before answering/);
  assert.equal(await echo(url, "again"), "arimendelow:again");
  assert.equal(children.length, 2);
});

test("a Desk that can't start says so to the caller, and the next call tries again", async (t) => {
  let fail = true;
  const { url } = await start(t, { beforeSpawn: async () => { if (fail) throw new Error("no such desk"); } });
  const text = logged(t);
  const reply = await post(url, callTool(2, "echo", { text: "x" }));
  assert.equal(reply.messages[0].result.isError, true);
  assert.match(text(), /Desk for arimendelow ended \(could not start: no such desk\)/);
  fail = false;
  assert.equal(await echo(url, "now"), "arimendelow:now");
});

test("an error from Desk reaches the caller", async (t) => {
  const { url } = await start(t);
  assert.match((await post(url, callTool(2, "refuse"))).messages[0].result.content[0].text, /no such call/);
});

test("a call Desk does not answer within callTimeoutMs fails, and the next call gets a new Desk", async (t) => {
  const { url, children } = await start(t);
  await echo(url, "started");
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const response = await send(url, callTool(9, "hang"));
  await echo(url, "answered");
  mock.timers.tick(200_000);
  assert.match((await collect(response)).messages[0].result.content[0].text, /no answer within 200 s/);
  assert.equal((await children[0].closed)[1], "SIGTERM");
  assert.equal(await echo(url, "again"), "arimendelow:again");
});

test("close() stops every child, one that ignores SIGTERM with SIGKILL after killAfterMs, and refuses new requests", async (t) => {
  const { relay, url, children } = await start(t, { childEnv: { ECHO_IGNORE_SIGTERM: "1" }, killAfterMs: 300 });
  await echo(url, "started");
  const text = logged(t);
  await relay.close();
  assert.match(text(), /ignored SIGTERM for 0\.3 s; sending SIGKILL/);
  assert.equal((await children[0].closed)[1], "SIGKILL");
  assert.equal((await post(url, initialize)).status, 503);
});

test("a child still starting when close() runs is killed", async (t) => {
  let release;
  const { relay, url, children } = await start(t, { beforeSpawn: () => new Promise((resolve) => (release = resolve)) });
  await post(url, initialize);
  await relay.close();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await children[0].closed)[1], "SIGKILL");
});

test("closeAccount ends that account's Desk and no other's", async (t) => {
  const { relay, url, children } = await start(t);
  for (const account of [ACCOUNT_A, ACCOUNT_B]) await echo(url, "hi", { account });
  assert.deepEqual([...relay.openAccounts()].sort(), [ACCOUNT_A, ACCOUNT_B].sort());
  assert.equal(relay.closeAccount(ACCOUNT_A), 1);
  assert.equal((await children[0].closed)[1], "SIGTERM");
  assert.deepEqual([...relay.openAccounts()], [ACCOUNT_B]);
  assert.equal(await echo(url, "still", { account: ACCOUNT_B }), `${ACCOUNT_B}:still`);
  assert.equal(relay.closeAccount(ACCOUNT_A), 0);
});
