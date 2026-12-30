import { test } from "node:test";
import assert from "node:assert/strict";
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
    assert.equal(attempts, 3, target);
    assert.equal(sleeps, 2, target);
  });
}

test("a POST with an ambiguous failure or an HTTP response is never repeated", async () => {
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
    for (const outcome of [...ambiguous, 301, 307, 401, 403, 503]) {
      let attempts = 0;
      const redirects = [];
      const graph = createAdminGraph({ tenantId, appId: "app", secret: "s", fresh: () => true, tries: 2, waitMs: 1, sleep: async () => {}, fetch: async (url, options) => {
        if ((url.includes("/token") ? "token" : "graph") !== target) return token();
        attempts += 1;
        redirects.push(options.redirect);
        if (typeof outcome !== "number") throw outcome;
        const answer = target === "token" ? { error: "invalid_client" } : { error: { code: "Forbidden" } };
        return new Response(JSON.stringify(answer), { status: outcome, headers: { location: "https://example.invalid/" } });
      } });
      await assert.rejects(graph.call("POST", graphUrl, "{}"));
      assert.equal(attempts, 1, `${target}: ${outcome}`);
      assert.deepEqual(redirects, ["manual"], `${target}: ${outcome}`);
    }
  }
});
