import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const SQLITE_BUSY = 5;

export function sqliteFiles(store, folder) {
  const at = join(store, "v3", folder);
  return readdirSync(at, { recursive: true })
    .filter((name) => name.endsWith(".sqlite") && !name.endsWith("metadata.sqlite"))
    .map((name) => join(at, name));
}

function inspect(file, sql) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ways_in'").get()) {
      throw new Error("The local D1 database has no ways_in table.");
    }
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

// Inspect the running Worker's D1 file without starting a second workerd for each SELECT.
export function localRows(store, execute, busyTimeout = 2000) {
  return async (sql) => {
    if (!/^\s*SELECT\b/i.test(sql)) return execute(sql);
    const files = sqliteFiles(store, "d1");
    if (files.length !== 1) throw new Error(`Expected one local D1 database, found ${files.length}`);
    const deadline = performance.now() + busyTimeout;
    for (;;) {
      try {
        return inspect(files[0], sql);
      } catch (error) {
        if ((error.errcode & 0xff) !== SQLITE_BUSY || performance.now() >= deadline) throw error;
        // Yield so the relay and sign-in server can still answer the Worker.
        await delay(10);
      }
    }
  };
}
