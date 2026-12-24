// The Hosted Desk Durable Object's logic (cloudflare/gateway.js), against a stand-in container that sleeps, starts slowly and fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsFor } from "../cloudflare/crews.js";
import { answerPerson, createGateway } from "../cloudflare/gateway.js";

const MINUTE = 60_000;

// A container that answers `startMs` after each start; the starts numbered in `fails` exit instead.
// While `room` says there is none, a start is refused the way Cloudflare does it: it looks like a slow one for ten seconds.
function fakeContainer({ startMs, fails = [], room = () => true }) {
  const calls = { starts: 0, ended: 0, keep: [], signals: [], forwarded: [] };
  let up = 0;
  const container = {
    running: false,
    monitor: () => calls.refusal ?? new Promise(() => {}),
    start(options) {
      container.running = true;
      calls.refusal = undefined;
      if (!room()) {
        up = 0;
        calls.refusal = new Promise((_, refuse) => setTimeout(() => {
          container.running = false;
          refuse(new Error("Maximum number of running container instances exceeded. Try again later, or try configuring a higher value for max_instances"));
        }, 10_000));
        return;
      }
      calls.starts += 1;
      calls.options = options;
      if (fails.includes(calls.starts)) setTimeout(() => (container.running = false), 1_000);
      else up = Date.now() + startMs;
    },
    setInactivityTimeout: async (ms) => void calls.keep.push(ms),
    signal: (n) => {
      calls.signals.push(n);
      setTimeout(() => (container.running = false), 2_000);
    },
    destroy: async () => {
      calls.ended += 1;
      container.running = false;
    },
    getTcpPort: () => ({
      fetch: async (input) => {
        if (!container.running || !up || Date.now() < up) throw new Error("The container is not listening in the TCP address 10.0.0.1:8080");
        if (typeof input === "string") return new Response("ok");
        calls.forwarded.push({ url: input.url, method: input.method, proto: input.headers.get("x-forwarded-proto"), body: await input.text() });
        return new Response("from the gateway", { status: input.url.endsWith("/healthz") ? 200 : 401 });
      },
    }),
  };
  return { container, calls };
}

function setup(t, options) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-24T00:00:00Z") });
  const { container, calls } = fakeContainer(options);
  const alarms = [];
  const kept = new Map();
  const storage = { setAlarm: async (at) => void alarms.push(at), get: async (key) => kept.get(key), put: async (key, value) => void kept.set(key, value) };
  const deploy = (version) => createGateway({ container, storage, env: { DESK_REPO: "someone/desk", DESK_PUBLIC_URL: "https://desk.example", DESK_VERSION: version }, log: () => {} });
  return { gateway: deploy("abc123"), deploy, container, calls, alarms };
}

// Moves the mocked clock on until `promise` settles.
async function elapse(t, promise) {
  let settled = false;
  promise.then(() => (settled = true), () => (settled = true));
  const from = Date.now();
  while (!settled) {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    if (!settled) t.mock.timers.tick(50);
    if (Date.now() - from > 10 * MINUTE) throw new Error("never settled");
  }
  return { value: await promise, ms: Date.now() - from };
}

const open = (gateway, request) => answerPerson(request, gateway.fetch);
const person = (path) => new Request(`https://desk.example${path}`, { headers: { accept: "text/html,application/xhtml+xml" } });

test("a person who opens a sleeping desk sees a page that carries on by itself, never an error", async (t) => {
  const { gateway, calls } = setup(t, { startMs: 50_000 });
  const opened = await elapse(t, open(gateway, person("/authorize?client_id=c")));
  assert.ok(opened.ms <= 3_500, `the page came after ${opened.ms} ms`);
  assert.equal(opened.value.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(opened.value.headers.get("cache-control"), "no-store");
  const reader = opened.value.body.getReader();
  const opening = new TextDecoder().decode((await reader.read()).value);
  assert.match(opening, /Starting Hosted Desk/);
  assert.doesNotMatch(opening, /refresh|TCP|healthz|unavailable/);
  const rest = await elapse(t, reader.read());
  assert.match(new TextDecoder().decode(rest.value.value), /<meta http-equiv="refresh" content="0">/);
  assert.equal((await reader.read()).done, true);
  const again = await elapse(t, open(gateway, person("/authorize?client_id=c")));
  assert.equal(await again.value.text(), "from the gateway");
  assert.deepEqual(calls.forwarded.map(({ url }) => new URL(url).pathname), ["/healthz", "/healthz", "/authorize"], "a sign-in link, which works once, reaches only an awake gateway");
});

test("a Durable Object that sends nothing while its container boots doesn't hold up the page", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-24T00:00:00Z") });
  const stalled = () => new Promise((resolve) => setTimeout(() => resolve(new Response("ok")), 50_000));
  const opened = await elapse(t, answerPerson(person("/authorize"), stalled));
  assert.ok(opened.ms <= 3_500, `the page came after ${opened.ms} ms`);
  assert.match((await elapse(t, opened.value.text())).value, /content="0"/);
});

test("the page keeps trying when a start takes longer than the wait", async (t) => {
  const { gateway } = setup(t, { startMs: 5 * MINUTE });
  const { value } = await elapse(t, open(gateway, person("/authorize")));
  const html = (await elapse(t, value.text())).value;
  assert.match(html, /longer than usual/);
  assert.match(html, /<meta http-equiv="refresh" content="5">/);
});

test("a client that calls a sleeping desk is held until it answers, with its request unchanged", async (t) => {
  const { gateway, calls } = setup(t, { startMs: 50_000 });
  const request = new Request("https://desk.example/mcp?x=1", { method: "POST", headers: { accept: "application/json, text/event-stream" }, body: "{}" });
  const { value } = await elapse(t, gateway.fetch(request));
  assert.equal(value.status, 401);
  assert.deepEqual(calls.forwarded, [{ url: "http://desk.example/mcp?x=1", method: "POST", proto: "https", body: "{}" }]);
  assert.equal(calls.starts, 1);
});

test("a failed start is started again within the same wait", async (t) => {
  const { gateway, calls } = setup(t, { startMs: 40_000, fails: [1] });
  const { value } = await elapse(t, gateway.fetch(new Request("https://desk.example/mcp")));
  assert.equal(value.status, 401);
  assert.equal(calls.starts, 2);
});

test("a client whose wait runs out gets an answer in its own protocol that says to try again", async (t) => {
  const { gateway } = setup(t, { startMs: 5 * MINUTE });
  const mcp = (await elapse(t, gateway.fetch(new Request("https://desk.example/mcp", { method: "POST", body: "{}" })))).value;
  assert.equal(mcp.status, 503);
  assert.equal(mcp.headers.get("retry-after"), "5");
  assert.equal((await mcp.json()).error.data.code, "starting");
  const token = (await elapse(t, gateway.fetch(new Request("https://desk.example/token", { method: "POST", body: "a=b" })))).value;
  assert.equal((await token.json()).error, "temporarily_unavailable");
});

test("the container is kept past the idle stop, so SIGTERM always reaches it with time to push", async (t) => {
  const { gateway, container, calls, alarms } = setup(t, { startMs: 1_000 });
  await gateway.alarm();
  assert.deepEqual(calls.signals, [], "a stopped container is left alone");
  await elapse(t, gateway.fetch(new Request("https://desk.example/mcp")));
  const idle = alarms.at(-1) - Date.now();
  assert.ok(calls.keep.at(-1) >= idle + 2 * MINUTE, "Cloudflare keeps it for longer than the idle stop plus the shutdown push");
  assert.equal(container.running, true);
  await gateway.alarm();
  assert.deepEqual(calls.signals, [15]);
});

test("the container runs the code its Worker was deployed with", async (t) => {
  const { gateway, calls } = setup(t, { startMs: 1_000 });
  await elapse(t, gateway.fetch(new Request("https://desk.example/mcp")));
  const { env, entrypoint } = calls.options;
  assert.equal(env.DESK_REPO, "someone/desk");
  assert.match(entrypoint.at(-1), /tar -xzf code\.tgz\nexec node hosted\/src\/main\.js$/);
});

test("after a deploy or a rollback, the next request stops the old version's container once and starts the new one's", async (t) => {
  const { gateway, deploy, calls } = setup(t, { startMs: 3_000 });
  const request = () => new Request("https://desk.example/mcp");
  await elapse(t, gateway.fetch(request()));
  await elapse(t, deploy("abc123").fetch(request()));
  assert.deepEqual([calls.starts, calls.signals], [1, []], "the same version keeps its container");
  const next = deploy("def456");
  const answers = await elapse(t, Promise.all([next.fetch(request()), next.fetch(request())]));
  assert.deepEqual(answers.value.map(({ status }) => status), [401, 401]);
  assert.deepEqual([calls.starts, calls.signals], [2, [15]], "SIGTERM, so its saves are pushed first");
  assert.equal(calls.options.env.DESK_VERSION, "def456");
});

// Two desks and one place: the check's desk, and one that people use.
function shared(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-24T00:00:00Z") });
  const desk = (other, options) => {
    const made = fakeContainer({ startMs: 1_000, room: () => !other()?.container.running });
    const kept = new Map();
    const storage = { setAlarm: async () => {}, get: async (key) => kept.get(key), put: async (key, value) => void kept.set(key, value) };
    return { ...made, gateway: createGateway({ container: made.container, storage, env: {}, log: () => {}, ...options }) };
  };
  let people;
  const check = desk(() => people, { givesWay: true });
  people = desk(() => check, { makeRoom: () => check.gateway.giveWay() });
  const ask = (run, method = "GET") => check.gateway.fetch(new Request("https://desk.example/mcp", { method, headers: { "x-desk-check": run } }));
  const open = () => people.gateway.fetch(new Request("https://desk.example/mcp"));
  return { check, people, ask, open };
}

test("a desk people use takes the room the check has, and the check hears that it was busy", async (t) => {
  const { check, people, ask, open } = shared(t);
  await elapse(t, ask("one"));
  const { value: [opened, halfway], ms } = await elapse(t, Promise.all([open(), new Promise((resolve) => setTimeout(resolve, 500)).then(() => ask("one"))]));
  assert.equal(opened.status, 401, "the gateway answered the person");
  assert.ok(ms < 3_000, `no longer than a start with room to spare: ${ms} ms`);
  assert.equal(halfway.headers.get("x-desk-error-code"), "busy");
  assert.equal(check.calls.ended, 1);
  const { value: next, ms: waited } = await elapse(t, ask("two"));
  assert.ok(waited < 15_000, `it doesn't keep asking for room: ${waited} ms`);
  assert.equal(next.headers.get("x-desk-error-code"), "busy", "a new run finds no room either");
  assert.deepEqual([people.container.running, people.calls.signals, people.calls.ended], [true, [], 0], "a desk people use is never stopped");
});

test("the check's desk stops when the last run using it has finished", async (t) => {
  const { check, ask } = shared(t);
  await elapse(t, Promise.all([ask("one"), ask("two")]));
  assert.equal((await ask("one", "DELETE")).status, 204);
  assert.equal(check.calls.ended, 0, "the other run still uses it");
  assert.equal((await elapse(t, ask("two"))).value.status, 401);
  await ask("two", "DELETE");
  assert.equal(check.calls.ended, 1);
  assert.equal((await elapse(t, ask("three"))).value.status, 401, "and it starts again for the next one");
  assert.equal(check.calls.starts, 2);
});

// Last, because it uses the real clock and network, which the tests above replace.
test("the object hands a started container, a Crew's included, this version's code, and its answers name the version", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "hosted", "src"), { recursive: true });
  writeFileSync(join(dir, "hosted", "src", "main.js"), 'require("node:http").createServer((q, s) => s.end("from " + process.env.DESK_VERSION)).listen(process.env.PORT);');
  execFileSync("tar", ["-czf", "sent.tgz", "hosted"], { cwd: dir });
  const port = 20_000 + (process.pid % 20_000);
  let child;
  t.after(() => child?.kill());
  const container = {
    running: false,
    monitor: () => new Promise(() => {}),
    start({ entrypoint, env }) {
      container.running = true;
      const script = entrypoint.at(-1).replaceAll("/tmp/app", join(dir, "app"));
      child = spawn("sh", ["-c", script], { env: { PATH: process.env.PATH, ...env, PORT: String(port) } });
    },
    setInactivityTimeout: async () => {},
    getTcpPort: () => ({ fetch: (input, init) => (typeof input === "string" ? fetch(input.replace("container", `127.0.0.1:${port}`), { ...init, duplex: "half" }) : fetch(`http://127.0.0.1:${port}/`)) }),
  };
  const asked = [];
  const ASSETS = { fetch: async (url) => (asked.push(url), new Response(readFileSync(join(dir, "sent.tgz")))) };
  const storage = { setAlarm: async () => {}, get: async () => undefined, put: async () => {} };
  const env = settingsFor("crew:birch", { DESK_VERSION: "abc123", ASSETS, CREWS: JSON.stringify({ birch: { repo: "made/birch", members: {} } }) });
  const answer = await createGateway({ container, storage, env, log: () => {} }).fetch(new Request("https://desk.example/mcp"));
  assert.equal(await answer.text(), "from abc123");
  assert.equal(answer.headers.get("x-desk-version"), "abc123");
  assert.deepEqual(asked, ["https://assets/code/abc123.tgz"]);
});
