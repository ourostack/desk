// The accounts store on Cloudflare D1 (SQLite), implementing the exact same 6-operation backend seam as Azure Table
// Storage (store.js) so invite redemption, optimistic ETag compare-and-swap, bindings, and identities share core.js.
import { randomBytes } from "node:crypto";
import { Conflict, PreconditionFailed, StoreError, storeOn, tableNames } from "./core.js";

const newEtag = () => randomBytes(12).toString("base64url");

function d1StoreError(operation, table, error) {
  if (error?.name === "AbortError" || error?.code === "timed out") return new StoreError(operation, table, { code: "timed out" });
  return new StoreError(operation, table, {
    statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : undefined,
    code: typeof error?.code === "string" && /^[A-Za-z_]{1,64}$/.test(error.code) ? error.code : undefined,
  });
}

export function createD1Store({ client, tablePrefix = "", onStep } = {}) {
  if (!client) throw new Error("createD1Store needs a D1 client");
  const names = tableNames(tablePrefix);

  function sqlTable(table) {
    const physical = names[table];
    if (!physical) throw new Error(`no table named ${table}`);
    return physical;
  }

  async function call(operation, table, fn) {
    try {
      return await fn(sqlTable(table));
    } catch (error) {
      if (error instanceof Conflict || error instanceof PreconditionFailed) throw error;
      throw d1StoreError(operation, table, error);
    }
  }

  const backend = {
    async ensure() {
      for (const table of Object.keys(names)) {
        await call("create table", table, (physical) =>
          client.query(
            `CREATE TABLE IF NOT EXISTS ${physical} (
              partition_key TEXT NOT NULL,
              row_key TEXT NOT NULL,
              entity_json TEXT NOT NULL,
              etag TEXT NOT NULL,
              PRIMARY KEY (partition_key, row_key)
            )`,
          ),
        );
      }
    },

    async get(table, partitionKey, rowKey) {
      return call("get", table, async (physical) => {
        const { rows } = await client.query(`SELECT entity_json, etag FROM ${physical} WHERE partition_key = ? AND row_key = ?`, [partitionKey, rowKey]);
        if (rows.length === 0) return null;
        return { entity: JSON.parse(rows[0].entity_json), etag: rows[0].etag };
      });
    },

    async create(table, entity) {
      return call("create", table, async (physical) => {
        const etag = newEtag();
        try {
          await client.query(`INSERT INTO ${physical} (partition_key, row_key, entity_json, etag) VALUES (?, ?, ?, ?)`, [
            entity.partitionKey,
            entity.rowKey,
            JSON.stringify(entity),
            etag,
          ]);
        } catch (error) {
          if (error?.code === "SQLITE_CONSTRAINT") throw new Conflict(table);
          throw error;
        }
        return etag;
      });
    },

    async update(table, entity, etag) {
      return call("update", table, async (physical) => {
        const nextEtag = newEtag();
        const { rows } = await client.query(
          `UPDATE ${physical} SET entity_json = ?, etag = ? WHERE partition_key = ? AND row_key = ? AND etag = ? RETURNING etag`,
          [JSON.stringify(entity), nextEtag, entity.partitionKey, entity.rowKey, etag],
        );
        if (rows.length === 0) throw new PreconditionFailed(table);
        return nextEtag;
      });
    },

    async upsert(table, entity) {
      return call("upsert", table, async (physical) => {
        const etag = newEtag();
        await client.query(
          `INSERT INTO ${physical} (partition_key, row_key, entity_json, etag) VALUES (?, ?, ?, ?)
           ON CONFLICT (partition_key, row_key) DO UPDATE SET entity_json = excluded.entity_json, etag = excluded.etag`,
          [entity.partitionKey, entity.rowKey, JSON.stringify(entity), etag],
        );
        return etag;
      });
    },

    async list(table) {
      return call("list", table, async (physical) => {
        const { rows } = await client.query(`SELECT entity_json FROM ${physical}`);
        return rows.map((row) => JSON.parse(row.entity_json));
      });
    },
  };

  return storeOn(backend, { onStep });
}
