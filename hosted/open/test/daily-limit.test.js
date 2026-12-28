import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { NEW_A_DAY, NEW_DESKS } from "../src/accounts.js";
import { browser, client, connect, person, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
beforeEach(() => service.renew());
afterEach(() => service.rows("DELETE FROM counts WHERE name IN ('new_person', 'desk_made', 'unfinished')"));
after(() => service?.close());

// Tomorrow's count is filled too, so midnight UTC passing halfway changes nothing.
const day = (ahead) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
const fill = (name, less = 0) => service.rows(`INSERT OR REPLACE INTO counts VALUES ('${day(0)}', 0, '${name}', ${NEW_A_DAY - less}), ('${day(1)}', 0, '${name}', ${NEW_A_DAY - less})`);
const counted = async (name) => (await service.rows(`SELECT coalesce(sum(count), 0) AS n FROM counts WHERE name = '${name}'`))[0].n;
const arrive = async (who) => {
  const web = browser(service);
  service.ouro.person = who;
  return { web, page: await web.press(await web.visit((await client(service)).address), "Continue") };
};
const told = async (what) => (await service.tick(), service.ouro.news.filter((one) => one.what === what));
const WHEN = /Places open again (in about \d+ hours|within an hour)\./;
const titleOf = async (answer) => (await answer.json()).data.actions[0].title;

test("once the day's new people or new desks are reached, newcomers are told when to come back and people with desks still get in", async () => {
  const sam = person();
  await connect(service, sam);
  for (const [name, what] of [["new_person", "new_people_full"], ["desk_made", "new_desks_full"]]) {
    await fill(name);
    const late = person();
    const { html } = (await arrive(late)).page;
    assert.match(html, /^Desk is full for today/);
    assert.match(html, WHEN);
    assert.ok(!service.ouro.signedUp.has(late.oid), "no sign-in was made for them, so Microsoft bills nothing");
    await connect(service, sam);
    const web = browser(service);
    service.ouro.person = sam;
    const adding = await web.press(await web.visit(`${service.url}/account`), "Add a way to sign in");
    assert.match(adding.html, /The way you sign in now still works/);

    const [first] = await told(what);
    assert.match(first.event, /^100 new (sign-ins|desks) in one day, the daily limit/);
    const { length } = await told(what);
    assert.equal((await told(what)).length, length, "said once");
    await service.rows(`DELETE FROM counts WHERE name = '${name}'`);
  }
});

test("a full day makes room again the next", async () => {
  for (const name of ["new_person", "desk_made"]) await service.rows(`INSERT OR REPLACE INTO counts VALUES ('${day(-1)}', 0, '${name}', ${NEW_A_DAY})`);
  await connect(service, person());
});

test("someone who has a sign-in but no desk is told when to come back, and can make one when there is room", async () => {
  const kim = person();
  const { web, page } = await arrive(kim);
  await fill("desk_made");
  const refused = await web.press(page, "Make my desk");
  assert.equal(refused.status, 429);
  assert.match(refused.html, WHEN);
  await service.rows("DELETE FROM counts WHERE name = 'desk_made'");
  await connect(service, kim);
});

test("a new person counts once however often they sign in, and many at once can't pass either limit", async () => {
  const sam = person();
  await arrive(sam);
  await service.ouro.askAbout(sam);
  assert.equal(await counted("new_person"), 1);

  await fill("new_person", 2);
  const answers = await Promise.all(Array.from({ length: 8 }, async () => (await service.ouro.askAbout(person())).json()));
  assert.equal(answers.filter(({ data }) => !data.actions[0].title).length, 2);
  assert.ok(!(await (await service.ouro.askAbout(sam)).json()).data.actions[0].title, "someone counted already can finish");

  await service.rows("DELETE FROM counts WHERE name = 'new_person'");
  const waiting = [];
  for (let one = 0; one < 5; one += 1) waiting.push(await arrive(person()));
  await fill("desk_made", 2);
  const made = await Promise.all(waiting.map(({ web, page }) => web.press(page, "Make my desk")));
  assert.equal(made.filter(({ left }) => left).length, 2);
});

test("one network can't take every place, and someone Microsoft doesn't name still counts", async () => {
  const ip = "2001:db8:1:2::7";
  for (let one = 0; one < NEW_DESKS; one += 1) assert.equal(await titleOf(await service.ouro.askAbout({ ...person(), ip })), undefined);
  assert.match(await titleOf(await service.ouro.askAbout({ ...person(), ip: "2001:db8:1:ff::8" })), /from your connection/);
  assert.equal(await titleOf(await service.ouro.askAbout({ ...person(), ip: "2001:db8:1:100::8" })), undefined, "the next home along");
  assert.equal(await titleOf(await service.ouro.askAbout(person())), undefined);
  assert.equal(await counted("new_person"), NEW_DESKS + 2);
  await service.ouro.askAbout({});
  await service.ouro.askAbout({});
  assert.equal(await counted("new_person"), NEW_DESKS + 4);
});

test("newcomers turned away don't look like a sign-in that stopped working", async () => {
  await fill("new_person");
  for (let one = 0; one < 7; one += 1) await arrive(person());
  assert.equal(await counted("unfinished"), 0);
});

test("when the count can't be taken, newcomers are turned away in our words, not with Microsoft's error", async () => {
  await service.rows("ALTER TABLE counts RENAME TO counts_away");
  try {
    assert.match(await titleOf(await service.ouro.askAbout(person())), /can't take new people right now/);
  } finally {
    await service.rows("ALTER TABLE counts_away RENAME TO counts");
  }
});

test("only Microsoft can ask about a newcomer", async () => {
  const status = async (...how) => (await service.ouro.askAbout(person(), ...how)).status;
  assert.equal(await status(), 200);
  assert.equal(await status({ azp: "someone-else" }), 401);
  assert.equal(await status({ tid: "another-tenant" }), 401);
  assert.equal(await status({}, "00000000-0000-4000-8000-000000000002"), 401);
  assert.equal(await status({}, undefined, true), 401);
  assert.equal((await fetch(`${service.url}/newcomer`, { method: "POST", body: "{}" })).status, 401);
  assert.equal(await counted("new_person"), 1);
});
