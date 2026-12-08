// The hooks store on Cloudflare D1 (SQLite), implementing the exact 7-operation backend seam of hooksStoreOn
// (core.js) with atomic batch writes for delivery deduplication and byte-equal binary body round-tripping.
import { Conflict, HooksStoreError, hooksStoreOn, tableNames } from "./core.js";

function encodeEntity(entity) {
  const out = {};
  for (const [key, value] of Object.entries(entity)) {
    if (value instanceof Uint8Array) out[key] = { __b64: Buffer.from(value).toString("base64") };
    else out[key] = value;
  }
  return JSON.stringify(out);
}

function decodeEntity(json, select) {
  const parsed = JSON.parse(json);
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value && typeof value === "object" && typeof value.__b64 === "string" && Object.keys(value).length === 1) {
      out[key] = new Uint8Array(Buffer.from(value.__b64, "base64"));
    } else {
      out[key] = value;
    }
  }
  if (!select) return out;
  const picked = { partitionKey: out.partitionKey, rowKey: out.rowKey };
  for (const field of select) {
    const normalized = field === "PartitionKey" ? "partitionKey" : field === "RowKey" ? "rowKey" : field;
    if (normalized in out) picked[normalized] = out[normalized];
  }
  return picked;
}

function hooksD1Error(operation, table, error) {
  if (error?.name === "AbortError" || error?.code === "timed out") return new HooksStoreError(operation, table, { code: "timed out" });
  return new HooksStoreError(operation, table, {
    statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : undefined,
    code: typeof error?.code === "string" && /^[A-Za-z_]{1,64}$/.test(error.code) ? error.code : undefined,
  });
}

export function createHooksD1Store({ client, tablePrefix = "" } = {}) {
  if (!client) throw new Error("createHooksD1Store needs a D1 client");
  const names = tableNames(tablePrefix);
  const allowed = new Set(Object.values(names));

  function checkTable(table) {
    if (!allowed.has(table)) throw new Error(`no table named ${table}`);
    return table;
  }

  async function call(operation, table, fn) {
    try {
      return await fn(checkTable(table));
    } catch (error) {
      if (error instanceof Conflict) throw error;
      throw hooksD1Error(operation, table, error);
    }
  }

  const backend = {
    async ensure() {
      for (const table of allowed) {
        await call("create table", table, (physical) =>
          client.query(
            `CREATE TABLE IF NOT EXISTS ${physical} (
              partition_key TEXT NOT NULL,
              row_key TEXT NOT NULL,
              entity_json TEXT NOT NULL,
              PRIMARY KEY (partition_key, row_key)
            )`,
          ),
        );
      }
    },

    get(table, pk, rk) {
      return call("get", table, async (physical) => {
        const { rows } = await client.query(`SELECT entity_json FROM ${physical} WHERE partition_key = ? AND row_key = ?`, [pk, rk]);
        return rows.length ? decodeEntity(rows[0].entity_json) : null;
      });
    },

    create(table, entity) {
      return call("create", table, async (physical) => {
        try {
          await client.query(`INSERT INTO ${physical} (partition_key, row_key, entity_json) VALUES (?, ?, ?)`, [
            entity.partitionKey,
            entity.rowKey,
            encodeEntity(entity),
          ]);
        } catch (error) {
          if (error?.code === "SQLITE_CONSTRAINT") throw new Conflict(table);
          throw error;
        }
      });
    },

    createAll(table, entities) {
      return call("create", table, async (physical) => {
        try {
          await client.batch(
            entities.map((entity) => ({
              sql: `INSERT INTO ${physical} (partition_key, row_key, entity_json) VALUES (?, ?, ?)`,
              params: [entity.partitionKey, entity.rowKey, encodeEntity(entity)],
            })),
          );
        } catch (error) {
          if (error?.code === "SQLITE_CONSTRAINT") throw new Conflict(table);
          throw error;
        }
      });
    },

    merge(table, entity) {
      return call("merge", table, async (physical) => {
        const { rows } = await client.query(
          `UPDATE ${physical} SET entity_json = json_patch(entity_json, ?) WHERE partition_key = ? AND row_key = ? RETURNING row_key`,
          [encodeEntity(entity), entity.partitionKey, entity.rowKey],
        );
        return rows.length > 0;
      });
    },

    remove(table, pk, rk) {
      return call("delete", table, async (physical) => {
        const { rows } = await client.query(`DELETE FROM ${physical} WHERE partition_key = ? AND row_key = ? RETURNING row_key`, [pk, rk]);
        return rows.length > 0;
      });
    },

    query(table, pk, { from, below, select }) {
      return call("query", table, async (physical) => {
        const { rows } = await client.query(
          `SELECT entity_json FROM ${physical} WHERE partition_key = ? AND row_key >= ? AND row_key < ? ORDER BY row_key ASC`,
          [pk, from, below],
        );
        return rows.map((row) => decodeEntity(row.entity_json, select));
      });
    },
  };

  return hooksStoreOn(backend, names);
}
