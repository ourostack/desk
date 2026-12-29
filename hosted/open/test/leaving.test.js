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
  const env = { DB: { prepare, batch: (all) => Promise.all(all.map((one) => one.run())) }, ENTRA_TENANT: TENANT, ENTRA_CLIENT: "desk", LEAVING_CLIENT: "job", LEAVING_SECRET: "made-up", KEEP_PEOPLE: "family@example.com,@ours.example" };
  const people = new Map();
  const signIns = [];
  const deleted = new Set();
  // Someone else was here before any of them.
  const state = { broken: null, ahead: 0, before: { person: "someone else", app: "desk", at: now - 6 * DAY } };
  globalThis.fetch = async (address, { method = "GET" } = {}) => {
    const url = new URL(address);
    const json = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status });
    const path = url.pathname.replace(/^\/(v1\.0|beta)/, "");
    if (path.endsWith("/token")) return json({ access_token: "t" });
    if (state.broken && path.includes(state.broken)) return json({}, 500);
    if (path === "/auditLogs/signIns") {
      const [, since, silent] = /^createdDateTime ge (\S+)( and signInEventTypes.any.t: t eq 'nonInteractiveUser'.)?$/.exec(url.searchParams.get("$filter"));
      if (Boolean(silent) !== url.pathname.startsWith("/beta/")) return json({}, 400);
      const from = Date.parse(since);
      const found = (silent && state.silence ? [] : [state.before, ...signIns]).filter(({ app, at, listed = 0, on = app === "desk" ? "both" : "typed" }) => (on === "both" || on === (silent ? "silent" : "typed")) && listed <= now + state.ahead && at >= Math.max(from, now + state.ahead - 7 * DAY)).map(({ person, app, at }) => ({ userId: person, appId: app, createdDateTime: new Date(at).toISOString() }));
      // One a page, so that a job reading only the first page fails here.
      const at = Number(url.searchParams.get("page") ?? 0);
      url.searchParams.set("page", at + 1);
      return json({ value: found.slice(at, at + 1), ...(at + 1 < found.length ? { "@odata.nextLink": url.href } : {}) });
    }
    if (path === "/directory/deletedItems/microsoft.graph.user") return json({ value: [...deleted].map((id) => ({ id })) });
    const [, back] = /^\/directory\/deletedItems\/(.+)\/restore$/.exec(path) ?? [];
    if (back && state.refuses) return json({}, 409);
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
  const rows = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    now, env, db, people, state, signIns, deleted, rows,
    /** Someone whose desk was erased `left` ago. */
    leaver({ left = 2 * DAY + HOUR, age = 3 * DAY, app, ...more } = {}) {
      const id = randomUUID();
      people.set(id, { createdDateTime: new Date(now - age).toISOString(), mail: null, identities: [{ issuerAssignedId: `${id}@example.com` }], ...more });
      for (const one of ["desk", app]) if (one) signIns.push({ person: id, app: one, at: now - Math.min(age, 3 * DAY) + HOUR });
      // Whoever deletes a desk has just signed in to it.
      signIns.push({ person: id, app: "desk", at: now - left - 60_000 });
      db.prepare("INSERT INTO leaving VALUES (?, ?, ?)").run(TENANT, id, now - left);
      return id;
    },
    desk: (id) => db.prepare("INSERT INTO ways_in VALUES (?, ?, 'a', NULL)").run(TENANT, id),
    run: (ahead = 0) => { state.ahead = ahead; return deleteSignIns(env, now + ahead); },
  };
}

test("A sign-in used only for a desk that is gone is deleted, two days after", async () => {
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
  w.leaver({ mail: "Someone@Ours.example" });
  w.env.KEEP_PEOPLE += `,${w.leaver({ identities: [{ issuerAssignedId: "001234.apple" }] })}`;
  w.desk(w.leaver());
  await w.run();
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT person FROM leaving"), []);
  assert.deepEqual(w.rows("SELECT person FROM kept"), []);
});

test("A sign-in that never made a desk goes too, two days after its last use", async () => {
  const w = world();
  const [stopped, back, made, other] = [w.leaver({ left: 0 }), w.leaver({ left: 0 }), w.leaver({ left: 0 }), w.leaver({ left: 0, app: "another Ouro app" })];
  w.db.exec("DELETE FROM leaving");
  w.desk(made);
  await w.run();
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT person FROM leaving").map(({ person }) => person).sort(), [stopped, back].sort());
  // They tried again a day later, and stopped again.
  w.signIns.push({ person: back, app: "desk", at: w.now + DAY });
  await w.run(DAY + HOUR);
  await w.run(2 * DAY + HOUR);
  assert.deepEqual([...w.deleted], [stopped]);
  await w.run(3 * DAY + HOUR);
  assert.deepEqual([...w.deleted], [stopped, back]);
  await w.run(4 * DAY);
  assert.ok(![made, other].some((id) => w.deleted.has(id)));
  assert.deepEqual(w.rows("SELECT * FROM leaving UNION SELECT person, at, 0 FROM kept"), []);
});

test("Nothing here names someone once Microsoft can't bring them back", async () => {
  const w = world();
  const id = w.leaver();
  const named = () => w.rows(`SELECT person FROM seen WHERE person = '${id}' UNION ALL SELECT person FROM removed WHERE person = '${id}'`).length;
  await w.run();
  assert.equal(named(), 2);
  await w.run(31 * DAY);
  assert.equal(named(), 0);
});

test("Another app is remembered after Microsoft has forgotten it", async () => {
  const w = world();
  const id = w.leaver({ left: -7 * DAY, app: "another Ouro app" });
  for (let days = 0; days <= 10; days += 1) await w.run(days * DAY);
  assert.ok(!w.deleted.has(id));
  assert.deepEqual(w.rows("SELECT person FROM leaving"), []);
});

test("Whoever is older than the job's own record is kept, and so is everyone after a gap in it", async () => {
  const w = world();
  const old = w.leaver({ age: 6 * DAY });
  await w.run();
  assert.deepEqual(w.rows("SELECT person FROM kept"), [{ person: old }]);
  const after = w.leaver({ left: -7 * DAY });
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

test("Someone whose own sign-in to Desk isn't on Microsoft's list is kept", async () => {
  const w = world();
  const id = w.leaver();
  w.signIns.length = 0;
  await w.run();
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT person FROM kept"), [{ person: id }]);
});

test("Another app that Microsoft lists late saves the sign-in, or brings it back", async () => {
  const w = world();
  const id = w.leaver({ left: 0 });
  w.signIns.push({ person: id, app: "another Ouro app", at: w.now - HOUR, listed: w.now + 60 * HOUR });
  await w.run();
  await w.run(49 * HOUR);
  assert.ok(w.deleted.has(id));
  await w.run(60 * HOUR);
  await w.run(61 * HOUR);
  assert.ok(!w.deleted.has(id));
  assert.deepEqual(w.rows("SELECT * FROM removed"), []);
});

test("Whoever can't be put back is counted, and holds nobody else up", async () => {
  const w = world();
  const id = w.leaver();
  w.state.afterDelete = w.desk;
  await w.run();
  w.state.afterDelete = null;
  w.state.refuses = true;
  const next = w.leaver();
  await w.run(HOUR);
  assert.ok(w.deleted.has(next));
  assert.deepEqual(w.rows("SELECT person FROM removed WHERE failed > 0"), [{ person: id }]);
  // Being put back doesn't wait for the list of sign-ins either.
  w.state.refuses = false;
  w.state.broken = "signIns";
  await assert.rejects(w.run(2 * HOUR));
  assert.ok(!w.deleted.has(id));
});

test("Someone an admin deleted stays deleted", async () => {
  const w = world();
  const id = w.leaver();
  w.desk(id);
  w.deleted.add(id);
  await w.run();
  assert.ok(w.deleted.has(id));
});

test("Without a list of people to keep, the job doesn't start", async () => {
  const w = world();
  w.leaver();
  w.env.KEEP_PEOPLE = " ";
  await assert.rejects(w.run(), /KEEP_PEOPLE/);
  assert.equal(w.deleted.size, 0);
});

test("A list of sign-ins that stopped working for a while deletes nobody", async () => {
  // It showed them once, then showed nobody for days, and works again for the next person.
  const w = world();
  const id = w.leaver({ left: -6 * DAY });
  w.signIns.splice(1);
  for (let days = 0; days <= 8; days += 1) await w.run(days * DAY + HOUR);
  assert.ok(!w.deleted.has(id));
  assert.deepEqual(w.rows("SELECT person FROM kept"), [{ person: id }]);
  // The same, when others are on the list but nobody from around the time they left.
  const v = world();
  const other = v.leaver({ age: 4.5 * DAY });
  v.signIns.pop();
  v.signIns[0].at = v.now - 4 * DAY;
  for (const at of [v.now, v.now - 2 * DAY - 3 * HOUR]) v.signIns.push({ person: "someone else", app: "desk", at });
  await v.run();
  assert.ok(!v.deleted.has(other));
});

test("Another run about to delete them doesn't make this one forget them", async () => {
  const w = world();
  const id = w.leaver({ left: 0 });
  w.desk(id);
  w.db.prepare("INSERT INTO removed VALUES (?, ?, NULL)").run(id, w.now);
  await w.run();
  w.deleted.add(id);
  await w.run(HOUR);
  assert.ok(!w.deleted.has(id));
  await w.run(2 * HOUR);
  assert.deepEqual(w.rows("SELECT * FROM removed"), []);
});

test("Another app that let them straight in counts too", async () => {
  const w = world();
  const id = w.leaver();
  w.signIns.push({ person: id, app: "another Ouro app", at: w.now - 2 * DAY - 2 * HOUR, on: "silent" });
  await w.run();
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT person FROM seen WHERE elsewhere = 1"), [{ person: id }]);
});

test("The job's record starts with the oldest sign-in it read", async () => {
  const w = world();
  // Within the days it looks back, but older than anything on the list.
  const id = w.leaver({ age: 4.5 * DAY });
  w.state.before.at = w.now - 4 * DAY;
  await w.run();
  assert.equal(w.deleted.size, 0);
  assert.deepEqual(w.rows("SELECT person FROM kept"), [{ person: id }]);
});

test("Either of Microsoft's lists missing around the time they left deletes nobody", async () => {
  for (const on of ["silent", "typed"]) {
    const w = world();
    w.leaver();
    w.signIns.at(-1).on = on;
    await w.run();
    assert.equal(w.deleted.size, 0);
    assert.equal(w.rows("SELECT * FROM kept").length, 1);
  }
});

test("What one list shows is remembered while the other is empty", async () => {
  const w = world();
  w.signIns.push({ person: "someone", app: "another Ouro app", at: w.now - DAY });
  w.state.silence = true;
  await w.run();
  assert.deepEqual(w.rows("SELECT person FROM seen WHERE elsewhere = 1"), [{ person: "someone" }]);
  assert.deepEqual(w.rows("SELECT * FROM watched"), []);
});
