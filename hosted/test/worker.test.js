// Which desk the Worker (cloudflare/worker.js) sends a request to, with a stand-in for each desk's Durable Object.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve: (name, context, next) => (name === "cloudflare:workers" ? { url: "data:text/javascript,export class DurableObject {}", shortCircuit: true } : next(name, context)),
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
  return { sent, ask: (url, headers = {}, method = "GET") => worker.fetch(new Request(url, { method, headers }), env) };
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
