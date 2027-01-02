import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ADMIN_ROLES, createAdminGraph } from "../infra/admin-graph.mjs";

const tenantId = "test-tenant";
const claims = Buffer.from(JSON.stringify({ tid: tenantId, roles: ADMIN_ROLES })).toString("base64url");
const token = () => new Response(JSON.stringify({ access_token: `h.${claims}.t` }));
const disconnected = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
const graphClient = (fetch, sleep = async () => {}) => createAdminGraph({ tenantId, appId: "app", secret: "s", fetch, sleep, tries: 2, waitMs: 1 });
const graphUrl = "https://graph.microsoft.com/v1.0/example";

for (const target of ["token", "graph"]) {
  test(`${target} requests recover from a connection that was never made`, async () => {
    let attempts = 0;
    let sleeps = 0;
    const graph = graphClient(async (url) => {
      if ((url.includes("/token") ? "token" : "graph") === target && ++attempts < 3) throw disconnected();
      return url.includes("/token") ? token() : new Response("{}");
    }, async () => { sleeps += 1; });
    await graph.call("POST", graphUrl, "{}");
    assert.equal(attempts, 3, target);
    assert.equal(sleeps, 2, target);
  });
}

for (const [target, host] of [["token", "login.microsoftonline.com"], ["graph", "graph.microsoft.com"]]) {
  test(`${target} connection retries are bounded and name the host`, async () => {
    let attempts = 0;
    let sleeps = 0;
    const graph = graphClient(async (url) => {
      if ((url.includes("/token") ? "token" : "graph") === target) {
        attempts += 1;
        throw disconnected();
      }
      return token();
    }, async () => { sleeps += 1; });
    await assert.rejects(graph.call("POST", graphUrl, "{}"), (error) => error.message.includes(host));
    assert.equal(attempts, 6, target);
    assert.equal(sleeps, 5, target);
  });
}

test("a POST that may have arrived is never repeated", async () => {
  const ambiguous = [
    new TypeError("fetch failed"),
    new TypeError("fetch failed", { cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }) }),
    new TypeError("fetch failed", { cause: new AggregateError([
      Object.assign(new Error("connect"), { syscall: "connect" }),
      Object.assign(new Error("unknown"), { code: "UND_ERR_SOCKET" }),
    ]) }),
    new TypeError("fetch failed", { cause: Object.assign(new Error("timeout"), {
      code: "UND_ERR_CONNECT_TIMEOUT", cause: Object.assign(new Error("unknown"), { code: "UND_ERR_SOCKET" }),
    }) }),
  ];
  for (const target of ["token", "graph"]) {
    for (const outcome of [...ambiguous, 301, 307, 500, 503]) {
      let attempts = 0;
      const graph = createAdminGraph({ tenantId, appId: "app", secret: "s", fresh: () => true, tries: 2, waitMs: 1, sleep: async () => {}, fetch: async (url) => {
        if ((url.includes("/token") ? "token" : "graph") !== target) return token();
        attempts += 1;
        if (typeof outcome !== "number") throw outcome;
        const answer = target === "token" ? { error: "invalid_client" } : { error: { code: "Forbidden" } };
        return new Response(JSON.stringify(answer), { status: outcome, headers: { location: "https://example.invalid/" } });
      } });
      await assert.rejects(graph.call("POST", graphUrl, "{}"));
      assert.equal(attempts, 1, `${target}: ${outcome}`);
    }
  }
});

test("an answer that breaks off says the change may have been made, without the failure's own words", async () => {
  let attempts = 0;
  const graph = graphClient(async (url) => {
    if (url.includes("/token")) return token();
    attempts += 1;
    return new Response(new ReadableStream({ start: (stream) => stream.error(new Error("The application id app is invalid")) }), { status: 201 });
  });
  await assert.rejects(graph.call("POST", graphUrl, "{}"), (error) => /graph\.microsoft\.com.*may or may not/.test(error.message) && !/application id/.test(error.message));
  assert.equal(attempts, 1);
});

test("a POST turned down while a new role takes effect is still tried again", async () => {
  let attempts = 0;
  const graph = createAdminGraph({ tenantId, appId: "app", secret: "s", fresh: () => true, tries: 2, waitMs: 1, sleep: async () => {}, fetch: async (url) => {
    if (url.includes("/token")) return token();
    return ++attempts < 3 ? new Response(JSON.stringify({ error: { code: "Forbidden" } }), { status: 403 }) : new Response("{}");
  } });
  await graph.call("POST", graphUrl, "{}");
  assert.equal(attempts, 3);
});

test("a host that can't be looked up isn't reported as something Graph doesn't have", async () => {
  const graph = graphClient(async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND login.microsoftonline.com"), { syscall: "getaddrinfo", code: "ENOTFOUND" }) }); });
  await assert.rejects(graph.call("GET", graphUrl), (error) => error.code === "no-connection" && !/not.?found|404/i.test(`${error.message} ${error.stderr}`));
});

test("a real redirect forwards only reads, never token requests, POSTs or PATCHes", async (t) => {
  const arrived = [];
  let target = "token";
  const server = createServer((request, response) => {
    arrived.push(request.url);
    if (request.url === "/forwarded") response.end("{}");
    else if (request.url === "/token" && target === "graph") {
      response.end(JSON.stringify({ access_token: `h.${claims}.t` }));
    } else {
      response.writeHead(307, { location: "/forwarded" }).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const graph = graphClient((url, options) => fetch(`${address}${url.includes("/token") ? "/token" : "/graph"}`, options));
  await assert.rejects(graph.call("POST", graphUrl, "{}"));
  assert.deepEqual(arrived, ["/token"]);
  arrived.length = 0;
  target = "graph";
  await assert.rejects(graph.call("POST", graphUrl, "{}"));
  assert.deepEqual(arrived, ["/token", "/graph"]);
  arrived.length = 0;
  await assert.rejects(graph.call("PATCH", graphUrl, "{}"), /may or may not have been made/);
  assert.deepEqual(arrived, ["/graph"]);
  arrived.length = 0;
  await graph.call("GET", graphUrl);
  assert.deepEqual(arrived, ["/graph", "/forwarded"]);
});

test("only wholly unconnected address failures are retried", async () => {
  const failures = [
    { syscall: "connect", code: "ECONNREFUSED" },
    { syscall: "getaddrinfo", code: "ENOTFOUND" },
    { code: "ECONNRESET", message: "Client network socket disconnected before secure TLS connection was established" },
    new AggregateError([{ syscall: "connect" }, { code: "UND_ERR_CONNECT_TIMEOUT" }]),
  ];
  for (const cause of failures) {
    let attempts = 0;
    const graph = graphClient(async () => {
      if (++attempts === 1) throw new TypeError("fetch failed", { cause });
      return token();
    });
    await graph.token();
    assert.equal(attempts, 2);
  }
});

for (const [what, status, body] of [["a failure on Graph's side", 503, JSON.stringify({ error: { code: "x", message: "y" } })], ["an answer nobody can read", 201, "The application id app is invalid"]]) {
  test(`${what} to a change names the host and says to check before running again`, async () => {
    let attempts = 0;
    const graph = graphClient(async (url) => {
      if (url.includes("/token")) return token();
      attempts += 1;
      return new Response(body, { status });
    });
    await assert.rejects(graph.call("POST", graphUrl, "{}"), (error) => /graph\.microsoft\.com/.test(error.message) && /may or may not have been made\. Check before/.test(error.message) && !/application id/.test(error.message));
    assert.equal(attempts, 1);
  });
}

test("a confirmed refusal of a change keeps Graph's reason and doesn't say it may have worked", async () => {
  const graph = graphClient(async (url) => (url.includes("/token") ? token() : new Response(JSON.stringify({ error: { code: "BadRequest", message: "no such scope" } }), { status: 400 })));
  await assert.rejects(graph.call("POST", graphUrl, "{}"), (error) => /no such scope/.test(error.message) && !/may or may not/.test(error.message));
});
