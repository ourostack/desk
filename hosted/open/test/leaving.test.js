// The job that deletes Ouro sign-ins, against a made-up Microsoft and a database made from the real migrations.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { deleteSignIns } from "../src/leaving.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TENANT = randomUUID();
const real = globalThis.fetch;
afterEach(() => (globalThis.fetch = real));

function world() {
  const now = Date.now();
  const db = new DatabaseSync(":memory:");
  const folder = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(folder).sort()) db.exec(readFileSync(new URL(file, folder), "utf8"));
  const prepare = (sql) => ({ bind: (...values) => ({ first: async () => db.prepare(sql).get(...values) ?? null, all: async () => ({ results: db.prepare(sql).all(...values) }), run: async () => db.prepare(sql).run(...values) }) });
  const env = { DB: { prepare, batch: (all) => Promise.all(all.map((one) => one.run())) }, ENTRA_TENANT: TENANT, ENTRA_CLIENT: "desk", LEAVING_CLIENT: "job", LEAVING_SECRET: "made-up", KEEP_PEOPLE: "family@example.com" };
  const people = new Map();
  const signIns = [];
  const deleted = new Set();
  const state = { broken: null, beforeDelete: null };
  globalThis.fetch = async (address, { method = "GET" } = {}) => {
    const url = new URL(address);
    const json = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
    const path = url.pathname.replace("/v1.0", "");
    if (path.endsWith("/token")) return json({ access_token: "t" });
    if (state.broken && path.includes(state.broken)) return json({}, 500);
    if (path === "/auditLogs/signIns") {
      const from = Date.parse(url.searchParams.get("$filter").split(" ge ")[1]);
      const found = signIns.filter(({ at }) => at >= Math.max(from, now + state.ahead - 7 * DAY)).map(({ person, app }) => ({ userId: person, appId: app }));
      // One a page, so that a job reading only the first page fails here.
      const at = Number(url.searchParams.get("page") ?? 0);
      url.searchParams.set("page", at + 1);
      return json({ value: found.slice(at, at + 1), ...(at + 1 < found.length ? { "@odata.nextLink": url.href } : {}) });
    }
    if (path === "/directory/deletedItems/microsoft.graph.user") return json({ value: [...deleted].map((id) => ({ id })) });
    const [, back] = /^\/directory\/deletedItems\/(.+)\/restore$/.exec(path) ?? [];
    if (back) return deleted.delete(back) ? json({}) : json({}, 404);
    const [, id, more] = /^\/users\/([^/]+)\/?(.*)$/.exec(path);
    const them = deleted.has(id) ? null : people.get(id);
    if (!them) return json({}, 404);
    if (more) return json({ value: them[more] ?? [] });
    if (method !== "DELETE") return json(them);
    deleted.add(id);
    state.afterDelete?.(id);
    return json(null, 204);
  };
  state.ahead = 0;
  const rows = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    now, state, signIns, deleted, rows,
    /** Someone whose desk was erased `left` ago. */
    leaver({ left = 5 * HOUR, age = 2 * DAY, app = "desk", ...more } = {}) {
      const id = randomUUID();
      people.set(id, { createdDateTime: new Date(now - age).toISOString(), mail: null, identities: [{ issuerAssignedId: `${id}@example.com` }], ...more });
      signIns.push({ person: id, app, at: now - Math.min(age, DAY) });
      db.prepare("INSERT INTO leaving VALUES (?, ?, ?)").run(TENANT, id, now - left);
      return id;
    },
    desk: (id) => db.prepare("INSERT INTO ways_in VALUES (?, ?, 'a', NULL)").run(TENANT, id),
    run: (ahead = 0) => { state.ahead = ahead; return deleteSignIns(env, now + ahead); },
  };
}

test("A sign-in used only for a desk that is gone is deleted, three hours after", async () => {
  const w = world();
  const [gone, fresh] = [w.leaver(), w.leaver({ left: HOUR })];
  await w.run();
  assert.deepEqual([...w.deleted], [gone]);
  assert.deepEqual(w.rows("SELECT person FROM leaving"), [{ person: fresh }]);
  assert.deepEqual(w.rows("SELECT name, count FROM counts"), [{ name: "sign_in_deleted", count: 1 }]);
});

test("A sign-in that is used for anything else stays", async () => {
  const w = world();
  w.leaver({ app: "another Ouro app" });
  w.leaver({ memberOf: [{ id: "an admin role" }] });
  w.leaver({ appRoleAssignments: [{ id: "an app" }] });
  w.leaver({ oauth2PermissionGrants: [{ id: "an app they agreed to" }] });
  w.leaver({ identities: [{ issuerAssignedId: "Family@example.com" }] });
  w.desk(w.leaver());
  await w.run();
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT person FROM leaving"), []);
  assert.deepEqual(w.rows("SELECT person FROM kept"), []);
});

test("Another app is remembered after Microsoft has forgotten it", async () => {
  const w = world();
  const id = w.leaver({ left: -9 * DAY, app: "another Ouro app" });
  for (let days = 0; days <= 10; days += 1) await w.run(days * DAY);
  assert.ok(!w.deleted.has(id));
  assert.deepEqual(w.rows("SELECT person FROM leaving"), []);
});

test("Whoever is older than the job's own record is kept, and so is everyone after a gap in it", async () => {
  const w = world();
  const old = w.leaver({ age: 6 * DAY });
  await w.run();
  assert.deepEqual(w.rows("SELECT person FROM kept"), [{ person: old }]);
  const after = w.leaver({ left: -9 * DAY });
  await w.run(10 * DAY);
  assert.deepEqual(w.rows("SELECT count(*) AS n FROM kept"), [{ n: 2 }]);
  assert.ok(!w.deleted.has(after));
});

test("When Microsoft can't answer, nothing is deleted and nobody is forgotten", async () => {
  for (const broken of ["memberOf", "ownedObjects"]) {
    const w = world();
    w.leaver();
    w.state.broken = broken;
    await w.run();
    assert.equal(w.deleted.size, 0);
    assert.equal(w.rows("SELECT * FROM leaving").length, 1);
  }
  const w = world();
  w.leaver();
  w.state.broken = "signIns";
  await assert.rejects(w.run());
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT * FROM watched"), []);
});

test("Someone who makes a new desk just as their sign-in goes gets it back", async () => {
  const w = world();
  const id = w.leaver();
  w.state.afterDelete = w.desk;
  await w.run();
  assert.ok(w.deleted.has(id));
  await w.run(HOUR);
  assert.ok(!w.deleted.has(id));
});
