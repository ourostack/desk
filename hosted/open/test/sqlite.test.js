import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { localRows } from "./sqlite.js";

function database(t) {
  const store = mkdtempSync(join(tmpdir(), "desk-d1-"));
  const folder = join(store, "v3", "d1", "miniflare-D1DatabaseObject");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "metadata.sqlite"), "");
  const writer = new DatabaseSync(join(folder, "desk.sqlite"));
  t.after(() => {
    writer.close();
    rmSync(store, { recursive: true });
  });
  writer.exec("PRAGMA journal_mode = DELETE; CREATE TABLE ways_in (account TEXT PRIMARY KEY); INSERT INTO ways_in VALUES ('before')");
  return { store, writer };
}

test("a local D1 inspection waits for a commit and sees the new rows", async (t) => {
  const { store, writer } = database(t);
  const rows = localRows(store, assert.fail);
  const sql = "SELECT account FROM ways_in";
  assert.deepEqual(await rows(sql), [{ account: "before" }]);
  writer.exec("BEGIN EXCLUSIVE; UPDATE ways_in SET account = 'after'");
  await assert.rejects(localRows(store, assert.fail, 0)(sql), { errcode: 5 });
  // The first read runs with the lock held. Only yielding on SQLITE_BUSY lets this thread commit.
  const waiting = rows(sql);
  writer.exec("COMMIT");
  assert.deepEqual(await waiting, [{ account: "after" }]);
  writer.exec("DELETE FROM ways_in");
  assert.deepEqual(await rows(sql), []);
});

test("a local D1 inspection reports persistent locks and invalid SQL", { timeout: 5000 }, async (t) => {
  const { store, writer } = database(t);
  const rows = localRows(store, assert.fail, 20);
  writer.exec("BEGIN EXCLUSIVE");
  await assert.rejects(rows("SELECT * FROM ways_in"), { errcode: 5 });
  writer.exec("ROLLBACK");
  await assert.rejects(rows("SELECT FROM ways_in"), /syntax error/);
});

test("the privacy check cannot pass by inspecting an empty database", async (t) => {
  const { store, writer } = database(t);
  writer.exec("DROP TABLE ways_in");
  await assert.rejects(localRows(store, assert.fail)("SELECT name FROM sqlite_master WHERE type = 'table'"), /ways_in/);
});
