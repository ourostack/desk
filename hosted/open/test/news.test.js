import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { cost, reached } from "../src/news.js";
import { connect, person, startService } from "./service.js";

test("news comes at the first few people, then at each doubling", () => {
  const steps = [1, 2, 3, 5, 10, 25, 50, 100];
  assert.deepEqual([0, 1, 4, 24, 100, 199, 200, 500, 800].map((n) => reached(steps, n)), [0, 1, 3, 10, 100, 100, 200, 400, 800]);
});

test("the month costs only its sign-ins until the plan's allowances run out", () => {
  assert.equal(cost({ saves: 8_000, looks: 25_000, bytes: 1e9, signIns: 100 }), 3);
  assert.equal(cost({ saves: 20_000, looks: 80_000, bytes: 11e9, signIns: 0 }).toFixed(2), "18.30");
});

test("recreating a news row gets a new delivery while a lost reply retries the same one", async (t) => {
  const service = await startService();
  t.after(() => service.close());
  await connect(service, person());
  service.ouro.newsReplyLost = true;
  await service.tick();
  assert.equal((await service.rows("SELECT sent FROM news WHERE name = 'people-1'"))[0].sent, 0);
  await service.stop();
  await service.start();
  await service.tick();
  await service.tick();
  const attempts = service.ouro.newsAttempts;
  assert.equal(attempts.length, 2, "a delivered row is not sent again");
  assert.equal(attempts[1], attempts[0], "a retry keeps the delivery ID");
  assert.equal(service.ouro.news.length, 1, "the relay stores a retry only once");
  await service.rows("DELETE FROM news WHERE name = 'people-1'");
  await service.tick();
  assert.notEqual(attempts[2], attempts[0], "a recreated milestone is a new delivery");
  assert.equal(service.ouro.news.length, 2, "the relay stores the recreated milestone too");
});

test("the delivery migration preserves existing news and their original retry IDs", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const migration = (name) => db.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  migration("0001_start");
  db.exec("INSERT INTO news (name, what, number, sent) VALUES ('people-1', 'people', 1, 123), ('people-2', 'people', 2, 0)");
  const rows = () => db.prepare("SELECT name, what, number, sent FROM news ORDER BY name").all();
  const before = rows();
  migration("0006_news_delivery");
  assert.deepEqual(rows(), before, "neither sent nor waiting news is reset");
  assert.deepEqual(db.prepare("SELECT delivery FROM news ORDER BY name").all().map(({ delivery }) => delivery), ["people-1", "people-2"], "a pre-migration lost reply keeps its relay ID");
  db.exec("DELETE FROM news WHERE name = 'people-1'; INSERT INTO news (name, what, number) VALUES ('people-1', 'people', 1)");
  assert.notEqual(db.prepare("SELECT delivery FROM news WHERE name = 'people-1'").get().delivery, "people-1");
});
