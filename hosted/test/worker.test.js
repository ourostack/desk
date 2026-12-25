// Which desk the Worker (cloudflare/worker.js) sends a request to, with a stand-in for each desk's Durable Object.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve: (name, context, next) => (/^cloudflare:(workers|node)$/.test(name) ? { url: "data:text/javascript,export class DurableObject {}; export const httpServerHandler = null", shortCircuit: true } : next(name, context)),
});
const { default: worker } = await import("../cloudflare/worker.js");

const KEYS = { check: "c".repeat(32), birch: "b".repeat(32) };

function setup(awake = []) {
  const sent = [];
  const desk = (name) => ({
    fetch: async (request) => (sent.push(`${request.method} ${name}`), new Response(null, { status: request.method === "DELETE" ? 204 : 200 })),
    awake: async () => awake.includes(name),
  });
  const CREWS = JSON.stringify(Object.fromEntries(Object.entries(KEYS).map(([crew, key]) => [crew, { repo: `made/${crew}`, members: { sam: key } }])));
  const env = { CREWS, CREW_HOST: "crew.example", DESK_PUBLIC_URL: "https://desk.example", DESK_GATEWAY: { idFromName: (name) => name, get: desk } };
  return { sent, env, ask: (url, headers = {}, method = "GET") => worker.fetch(new Request(url, { method, headers }), env) };
}

test("an unsigned call wakes nobody's desk, but the check's desk hears that a run has finished", async () => {
  const { sent, ask } = setup();
  assert.equal((await ask("https://desk.example/mcp", {}, "POST")).status, 401);
  assert.deepEqual(sent, []);
  assert.equal((await ask("https://desk.example/mcp", { "x-desk-check": "one" }, "DELETE")).status, 204);
  assert.equal((await ask(`https://crew.example/mcp/${KEYS.check}`, { "x-desk-check": "one" }, "DELETE")).status, 204);
  assert.deepEqual(sent, ["DELETE check", "DELETE crew:check"]);
});

test("the hourly check stays away while a desk people use is awake", async () => {
  const quiet = { "x-desk-check": "one", "x-desk-check-if-quiet": "1" };
  for (const awake of ["primary", "crew:birch"]) {
    const { sent, ask } = setup([awake]);
    for (const url of ["https://desk.example/healthz", `https://crew.example/mcp/${KEYS.check}`]) {
      assert.equal((await ask(url, quiet)).headers.get("x-desk-error-code"), "busy", `${awake} is awake`);
    }
    assert.deepEqual(sent, []);
    await ask("https://desk.example/healthz", { "x-desk-check": "one" });
    assert.deepEqual(sent, ["GET check"], "a deploy's check doesn't wait for quiet");
  }
  const { sent, ask } = setup(["check", "crew:check"]);
  await ask("https://desk.example/healthz", quiet);
  assert.deepEqual(sent, ["GET check"], "made-up desks don't count as people's");
});

test("a web page on another site can use a private link, and only a private link", async () => {
  const { sent, ask } = setup();
  const page = { origin: "https://chat.example" };
  const asked = await ask(`https://crew.example/mcp/${KEYS.birch}`, { ...page, "access-control-request-method": "POST", "access-control-request-headers": "content-type,mcp-protocol-version,mcp-session-id" }, "OPTIONS");
  assert.equal(asked.status, 204);
  assert.match(asked.headers.get("access-control-allow-headers"), /^\*/);
  assert.match(asked.headers.get("access-control-allow-methods"), /POST/);
  assert.deepEqual(sent, [], "the browser's question wakes nobody's desk");
  const saved = await ask(`https://crew.example/mcp/${KEYS.birch}`, page, "POST");
  assert.equal(saved.headers.get("access-control-allow-origin"), "*");
  assert.equal(saved.headers.get("access-control-expose-headers"), "*", "or the page never sees its session id");
  assert.equal((await ask(`https://crew.example/mcp/${"x".repeat(32)}`, page, "POST")).headers.get("access-control-allow-origin"), "*", "a page can tell a dead link from no network");
  for (const method of ["OPTIONS", "POST"]) assert.equal((await ask("https://desk.example/mcp", page, method)).headers.get("access-control-allow-origin"), null);
});

test("a Crew that has moved is answered by the new Worker at the same address, and one that comes back is answered here", async () => {
  const link = `https://crew.example/mcp/${KEYS.birch}`;
  const passed = [];
  const ask = (moved, url = link) => {
    const { sent, env } = setup();
    env.CREWS = JSON.stringify({ birch: { repo: "made/birch", members: { sam: KEYS.birch } }, check: { repo: "made/check", members: { sam: KEYS.check } } });
    env.MOVED = moved;
    env.OPEN = { fetch: async (request) => (passed.push([request.url, request.headers.get("mcp-session-id"), await request.text()]), new Response("new")) };
    return worker.fetch(new Request(url, { method: "POST", headers: { "mcp-session-id": "older" }, body: "hello" }), env).then(async (reply) => ({ sent, text: await reply.text(), any: reply.headers.get("access-control-allow-origin") }));
  };
  assert.deepEqual(await ask("birch other"), { sent: [], text: "new", any: "*" });
  assert.deepEqual(passed.splice(0), [[link, "older", "hello"]]);
  assert.deepEqual((await ask("birch", `https://crew.example/mcp/${KEYS.check}`)).sent, ["POST crew:check"], "the others stay");
  assert.deepEqual((await ask("birch", `https://crew.example/mcp/${"x".repeat(32)}`)).sent, [], "a key that is nobody's goes nowhere");
  for (const back of [undefined, "", "bir"]) assert.deepEqual((await ask(back)).sent, ["POST crew:birch"]);
  assert.deepEqual(passed, []);
});
