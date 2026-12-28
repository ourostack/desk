import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { NEW_A_DAY } from "../src/accounts.js";
import { browser, client, connect, KNOWN, person, startService } from "./service.js";

let service;
before(async () => { service = await startService(); });
beforeEach(() => service.renew());
afterEach(() => service.rows("DELETE FROM counts WHERE name IN ('new_person', 'desk_made')"));
after(() => service?.close());

// Tomorrow's count is filled too, so midnight UTC passing halfway changes nothing.
const day = (ahead) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
const fill = (name) => service.rows(`INSERT OR REPLACE INTO counts VALUES ('${day(0)}', 0, '${name}', ${NEW_A_DAY}), ('${day(1)}', 0, '${name}', ${NEW_A_DAY})`);
const arrive = async (who) => {
  const web = browser(service);
  service.ouro.person = who;
  return { web, page: await web.press(await web.visit((await client(service)).address), "Continue") };
};
const told = async (what) => (await service.tick(), service.ouro.news.filter((one) => one.what === what));

test("once a day's worth of new people have signed in, newcomers are told to come back tomorrow, and people with desks still get in", async () => {
  const sam = person();
  await connect(service, sam);
  await fill("new_person");
  service.ouro.asked = null;
  const { web, page } = await arrive(person());
  assert.equal(page.status, 429);
  assert.match(page.html, /Come back tomorrow for a new desk/);
  assert.equal(service.ouro.asked, null, "nobody was sent to the sign-in that costs money");
  assert.match((await web.press(page, "I already have a desk")).html, /couldn't find an account/, "Microsoft takes no new person there");

  const known = await arrive(sam);
  const connecting = await known.web.press(known.page, "I already have a desk");
  assert.equal(service.ouro.asked.client_id, KNOWN);
  assert.ok((await known.web.press(connecting, "Connect")).left, "Sam's app is connected");
  assert.match((await browser(service).visit(`${service.url}/account`)).html, /Add a way to sign in/);

  assert.match((await told("new_people_full"))[0].event, /^100 new people signed in, the most for one day/);
  const deliveries = (await told("new_people_full")).map(({ delivery }) => delivery);
  assert.equal(new Set(deliveries).size, deliveries.length, "said once");
});

test("once a day's worth of desks are made, a newcomer who has signed in is told to come back tomorrow, and people with desks still get in", async () => {
  const sam = person();
  await connect(service, sam);
  await fill("desk_made");
  await assert.rejects(connect(service, person()), /Come back tomorrow for a new desk/);
  await connect(service, sam);
  assert.match((await told("new_desks_full"))[0].event, /^100 new desks were made, the most for one day/);
});

test("a new person counts once a day however often they sign in, and so does one added as another way in", async () => {
  const counted = async () => (await service.rows("SELECT coalesce(sum(count), 0) AS n FROM counts WHERE name = 'new_person'"))[0].n;
  const sam = person();
  await arrive(sam);
  await arrive(sam);
  assert.equal(await counted(), 1);
  await connect(service, sam);
  assert.equal(await counted(), 1);
  const web = browser(service);
  const page = await web.visit(`${service.url}/account`);
  service.ouro.person = person();
  await web.press(page, "Add a way to sign in");
  assert.equal(await counted(), 2);
  await fill("new_person");
  assert.match((await web.press(page, "Add a way to sign in")).html, /Try again tomorrow[\s\S]*way you sign in today still works/);
});
