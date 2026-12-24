// Cloudflare D1 stores (accounts + hooks), D1 HTTP client, Hooks Cloudflare Worker, and public front-door tests.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { httpD1Client, sqliteD1Client, workerD1Client } from "../src/d1-client.js";
import { createD1Store } from "../src/accounts/d1-store.js";
import { Conflict as AccountsConflict, StoreError } from "../src/accounts/core.js";
import { hashToken, issueInvite, seed } from "../src/accounts/invites.js";
import { createHooksD1Store } from "../src/hooks/d1-store.js";
import { Conflict as HooksConflict, EXPIRY_MS, MAX_BODY_BYTES, newEventId } from "../src/hooks/core.js";
import { createHooksWorkerHandler } from "../cloudflare/hooks-worker.js";
import { landingPage } from "../src/auth/pages.js";
import { readConfig } from "../src/main.js";
import { readIdentity } from "../src/identity-config.js";
import { hooksConfig } from "../src/hooks/main.js";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const BINDING = { kind: "github", repo: "arimendelow/desk", installationId: 42, author: { name: "Ari", email: "ari@example.test" } };

function makeSqliteD1() {
  const raw = new DatabaseSync(":memory:");
  return { raw, client: sqliteD1Client(raw) };
}

function barrier(step, count) {
  const waiting = [];
  let open = false;
  return async (name) => {
    if (name !== step || open) return;
    await new Promise((resolve) => {
      waiting.push(resolve);
      if (waiting.length === count) {
        open = true;
        waiting.forEach((go) => go());
      }
    });
  };
}

describe("Cloudflare D1 accounts store", () => {
  test("passes concurrent invite redemption race via atomic ETag compare-and-swap on SQLite", async () => {
    const { client } = makeSqliteD1();
    const store = createD1Store({ client, onStep: barrier("invite-read", 2) });
    await store.ensureTables();

    const { accountId } = await seed({ store, displayName: "CF User", binding: BINDING });
    const { token } = await issueInvite({ store, accountId, now: NOW });
    const tokenHash = hashToken(token);
    const tid = randomUUID();
    const [a, b] = [{ tid, oid: randomUUID() }, { tid, oid: randomUUID() }];

    const results = await Promise.all([a, b].map((who) => store.redeemInvite({ tokenHash, ...who, now: NOW })));
    assert.equal(results.filter((r) => r.accountId === accountId).length, 1);
    assert.deepEqual(results.filter((r) => r.refused), [{ refused: "used" }]);

    const account = await store.getAccount(accountId);
    assert.deepEqual(account, { accountId, displayName: "CF User", deskAccess: true });
    assert.deepEqual(await store.getBinding(accountId), BINDING);
  });

  test("maps duplicate inserts to Conflict and query failures to StoreError without leaking keys", async () => {
    const { client } = makeSqliteD1();
    const store = createD1Store({ client });
    await store.ensureTables();
    const tokenHash = hashToken("duplicate-token");
    await store.putInvite({ tokenHash, accountId: "acct-1", expiresAt: NOW + 60_000 });
    await assert.rejects(store.putInvite({ tokenHash, accountId: "acct-1", expiresAt: NOW + 60_000 }), AccountsConflict);

    const broken = createD1Store({
      client: {
        query: async () => {
          throw Object.assign(new Error("sensitive-key-leak"), { code: "D1Down", statusCode: 503 });
        },
        batch: async () => [],
      },
    });
    await assert.rejects(broken.getAccount("secret-acct-id"), (error) => {
      assert.ok(error instanceof StoreError);
      assert.doesNotMatch(error.message, /secret-acct-id|sensitive-key-leak/);
      return true;
    });
  });
});

describe("Cloudflare D1 hooks store", () => {
  test("stores hooks, deduplicates deliveries atomically, round-trips 512 KiB bodies byte-equal, and expires old events", async () => {
    const { client } = makeSqliteD1();
    const store = createHooksD1Store({ client });
    await store.ensure();

    const id = randomBytes(16).toString("base64url");
    const hook = { accountId: "acct-1", name: "ci-hook", id, verify: { preset: "github", scheme: "github", secretFrom: "user" }, sealedSecret: "sealed", createdAt: NOW };
    await store.createHook(hook);
    await assert.rejects(store.createHook({ ...hook, id: randomBytes(16).toString("base64url") }), HooksConflict);

    assert.equal((await store.hookById(id)).name, "ci-hook");
    assert.equal((await store.hookByName("acct-1", "ci-hook")).id, id);
    assert.deepEqual((await store.listHooks("acct-1")).map((h) => h.name), ["ci-hook"]);

    const big = randomBytes(MAX_BODY_BYTES);
    assert.equal(await store.addEvent(id, { eventId: newEventId(NOW), receivedAt: NOW, deliveryId: "del-1", headers: { "x-github-event": "push" }, body: big }), "stored");
    assert.equal(await store.addEvent(id, { eventId: newEventId(NOW + 1), receivedAt: NOW + 1, deliveryId: "del-1", headers: {}, body: Buffer.from("dup") }), "duplicate");
    assert.equal(await store.pending(id), 1);

    const listed = await store.listEvents(id, { limit: 10, now: NOW + 5 });
    assert.equal(listed.expired, 0);
    assert.equal(listed.events.length, 1);
    assert.ok(listed.events[0].body.equals(big));

    await store.noteRejection(id, "bad signature", NOW + 10);
    assert.deepEqual((await store.hookById(id)).lastRejection, { reason: "bad signature", at: new Date(NOW + 10).toISOString() });

    const aged = await store.listEvents(id, { limit: 10, now: NOW + EXPIRY_MS + 100 });
    assert.equal(aged.expired, 1);
    assert.equal(aged.events.length, 0);

    assert.equal(await store.deleteHook("acct-1", "ci-hook"), true);
    assert.equal(await store.hookById(id), null);
  });
});

describe("D1 HTTP & Worker clients", () => {
  test("httpD1Client sends query and batch requests and maps constraint and HTTP errors", async () => {
    const seen = [];
    const fetch = async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      if (seen.length === 1) return Response.json({ success: true, result: [{ results: [{ n: 1 }], meta: { changes: 0 } }] });
      if (seen.length === 2) return Response.json({ success: true, result: [{ results: [], meta: { changes: 1 } }, { results: [], meta: { changes: 1 } }] });
      return Response.json({ success: false, errors: [{ message: "UNIQUE constraint failed: invites.partition_key" }] }, { status: 400 });
    };
    const client = httpD1Client({ accountId: "acct", databaseId: "db", apiToken: "tok", fetch });
    assert.deepEqual(await client.query("SELECT 1 AS n"), { rows: [{ n: 1 }], changes: 0 });
    assert.equal((await client.batch([{ sql: "DELETE FROM a" }, { sql: "DELETE FROM b" }])).length, 2);
    await assert.rejects(client.query("INSERT INTO invites VALUES (1)"), (err) => err.code === "SQLITE_CONSTRAINT");
  });

  test("workerD1Client wraps Cloudflare D1 binding prepare/bind/all/batch", async () => {
    const binding = {
      prepare: (sql) => ({
        bind: (...params) => ({
          sql,
          params,
          all: async () => ({ results: [{ sql, params }], meta: { changes: 1 } }),
        }),
      }),
      batch: async (stmts) => Promise.all(stmts.map((s) => s.all())),
    };
    const client = workerD1Client(binding);
    const one = await client.query("SELECT ?", ["x"]);
    assert.equal(one.rows[0].sql, "SELECT ?");
    const many = await client.batch([{ sql: "A" }, { sql: "B" }]);
    assert.equal(many.length, 2);
  });
});

describe("Hooks Cloudflare Worker", () => {
  test("handles /healthz, hook creation, signed webhook receipt, event polling, and deletion on D1", async () => {
    const { client } = makeSqliteD1();
    const store = createHooksD1Store({ client });
    await store.ensure();
    const worker = createHooksWorkerHandler({
      store,
      identity: async (auth) => (auth === "Bearer valid" ? { accountId: "acct-1" } : { status: 401, error: "unauthorized" }),
      now: () => NOW,
    });
    const env = {
      DESK_CLIENT_KEY: "hooks-test-client-key-0123456789abcdef",
      DESK_HOOKS_PUBLIC_URL: "https://hooks.ouro.bot",
      DESK_GITHUB_ACCOUNTS: "16390116=acct-1",
      DESK_GITHUB_LOGINS: "16390116=arimendelow",
    };

    const health = await worker.fetch(new Request("https://hooks.example/healthz"), env);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");

    // Unauthenticated management fails with 401
    assert.equal((await worker.fetch(new Request("https://hooks.example/hooks"), env)).status, 401);

    // Create GitHub-verified hook (verify github generates its own secret once)
    const createRes = await worker.fetch(
      new Request("https://hooks.example/hooks", {
        method: "POST",
        headers: { authorization: "Bearer valid", "content-type": "application/json" },
        body: JSON.stringify({ name: "gh-events", verify: "github" }),
      }),
      env,
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.name, "gh-events");
    assert.ok(typeof created.secret === "string" && created.secret.length > 10);
    const hookId = created.url.split("/").at(-1);

    // Receive valid signed webhook
    const payload = JSON.stringify({ action: "opened" });
    const sig = `sha256=${createHmac("sha256", created.secret).update(payload).digest("hex")}`;
    const recvRes = await worker.fetch(
      new Request(`https://hooks.example/hooks/${hookId}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": sig, "x-github-delivery": "d-1", "x-github-event": "issues" },
        body: payload,
      }),
      env,
    );
    assert.equal(recvRes.status, 202);

    // Duplicate delivery returns 200 duplicate: true
    const dupRes = await worker.fetch(
      new Request(`https://hooks.example/hooks/${hookId}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": sig, "x-github-delivery": "d-1", "x-github-event": "issues" },
        body: payload,
      }),
      env,
    );
    assert.equal(dupRes.status, 200);
    assert.deepEqual(await dupRes.json(), { accepted: true, duplicate: true });

    // Poll and acknowledge event
    const eventsRes = await worker.fetch(new Request("https://hooks.example/hooks/gh-events/events", { headers: { authorization: "Bearer valid" } }), env);
    assert.equal(eventsRes.status, 200);
    const { events } = await eventsRes.json();
    assert.equal(events.length, 1);
    assert.equal(Buffer.from(events[0].body, "base64").toString("utf8"), payload);

    const ackRes = await worker.fetch(
      new Request(`https://hooks.example/hooks/gh-events/events/${events[0].eventId}`, {
        method: "DELETE",
        headers: { authorization: "Bearer valid" },
      }),
      env,
    );
    assert.equal(ackRes.status, 204);

    // Delete hook
    assert.equal((await worker.fetch(new Request("https://hooks.example/hooks/gh-events", { method: "DELETE", headers: { authorization: "Bearer valid" } }), env)).status, 204);
  });
});

describe("Public front door & Cloudflare config", () => {
  test("landingPage builds read-only Hosted Desk front door with MCP endpoint and OAuth metadata link", () => {
    const ready = landingPage({ issuer: "https://desk.ouro.bot", resource: "https://desk.ouro.bot/mcp", entra: false });
    assert.equal(ready.status, 200);
    assert.match(ready.html, /Hosted Desk/);
    assert.match(ready.html, /https:\/\/desk\.ouro\.bot\/mcp/);
    assert.match(ready.html, /\/\.well-known\/oauth-authorization-server/);
    assert.match(ready.html, /GitHub sign-in/);

    const pending = landingPage({ issuer: "https://desk.ouro.bot", resource: "https://desk.ouro.bot/mcp", unavailable: "Not set up yet.", entra: true });
    assert.equal(pending.status, 200);
    assert.match(pending.html, /Not set up yet\./);
  });

  test("readConfig accepts DESK_APP_KEY_PEM and readIdentity/hooksConfig accept Cloudflare D1 settings", () => {
    const cfg = readConfig({
      DESK_SIGNING_KEY: "signing-key-0123456789abcdef0123456789",
      DESK_APP_ID: "123",
      DESK_APP_KEY_PEM: "-----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----",
      DESK_APP_CLIENT_ID: "cid",
      DESK_APP_CLIENT_SECRET: "csec",
      DESK_CLONE_DIR: "/data/desk",
      DESK_PLUGIN_DIR: "/app/plugins/desk",
      DESK_MULTI_TENANT: "1",
    });
    assert.equal(cfg.appReady, true);
    assert.equal(cfg.multiTenant, true);
    assert.match(cfg.appKeyPem, /\nabc\n/);

    const id = readIdentity(
      {
        DESK_ENTRA_TENANT_ID: "11111111-1111-1111-1111-111111111111",
        DESK_ENTRA_SUBDOMAIN: "ouro",
        DESK_ENTRA_CLIENT_ID: "22222222-2222-2222-2222-222222222222",
        DESK_ENTRA_CLIENT_SECRET: "entra-secret",
        DESK_D1_DATABASE_ID: "eda54708-ec25-4735-974f-ffd9f4c76658",
        CLOUDFLARE_ACCOUNT_ID: "4b157323bc7b08c0f6b0dc9c23b1e2b1",
        CLOUDFLARE_API_TOKEN: "cf-tok",
      },
      "https://desk.ouro.bot",
    );
    assert.equal(id.d1.databaseId, "eda54708-ec25-4735-974f-ffd9f4c76658");
    assert.equal(id.accountsEndpoint, undefined);

    const hcfg = hooksConfig({
      DESK_CLIENT_KEY: "client-key-0123456789abcdef",
      DESK_GITHUB_ACCOUNTS: "16390116=d3a1a4f4-2e74-4f52-837a-54fbca0d9f36",
      DESK_GITHUB_LOGINS: "16390116=arimendelow",
      DESK_HOOKS_PUBLIC_URL: "https://hooks.ouro.bot",
      DESK_D1_DATABASE_ID: "eda54708-ec25-4735-974f-ffd9f4c76658",
      CLOUDFLARE_ACCOUNT_ID: "4b157323bc7b08c0f6b0dc9c23b1e2b1",
      CLOUDFLARE_API_TOKEN: "cf-tok",
    });
    assert.equal(hcfg.d1.databaseId, "eda54708-ec25-4735-974f-ffd9f4c76658");
  });

  test("wrangler configs bind custom domains desk.ouro.bot, crew.ouro.bot and hooks.ouro.bot and map the live D1 account", () => {
    const parseJsonc = (relPath) =>
      JSON.parse(
        readFileSync(new URL(relPath, import.meta.url), "utf8")
          .split("\n")
          .filter((line) => !line.trimStart().startsWith("//"))
          .join("\n"),
      );

    const hosted = parseJsonc("../cloudflare/wrangler.jsonc");
    assert.deepEqual(hosted.routes.map((route) => route.pattern), ["desk.ouro.bot", hosted.vars.CREW_HOST]);
    assert.equal(hosted.vars.CREW_HOST, "crew.ouro.bot");
    assert.equal(hosted.vars.DESK_PUBLIC_URL, "https://desk.ouro.bot");

    const hooks = parseJsonc("../cloudflare/wrangler.hooks.jsonc");
    assert.deepEqual(hooks.routes, [{ pattern: "hooks.ouro.bot", custom_domain: true }]);
    assert.equal(hooks.vars.DESK_HOOKS_PUBLIC_URL, "https://hooks.ouro.bot");
    assert.equal(hooks.vars.DESK_GITHUB_ACCOUNTS, "16390116=d3a1a4f4-2e74-4f52-837a-54fbca0d9f36");
  });
});
