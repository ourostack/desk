// Minimal Cloudflare D1 client adapters shared by the accounts store and hooks store.
// Supports three runtimes with zero extra npm dependencies:
//   - workerD1Client(env.DESK_DB): native Cloudflare Worker D1 binding
//   - httpD1Client({ accountId, databaseId, apiToken }): Cloudflare D1 REST API for Node inside Containers
//   - sqliteD1Client(databaseSync): Node 22 built-in node:sqlite for hermetic real-SQLite tests

const DEFAULT_TIMEOUT_MS = 5_000;

function isConstraintMessage(text) {
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed|SQLITE_CONSTRAINT/i.test(String(text ?? ""));
}

function classifyError(error, statusCode) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return Object.assign(new Error("D1 request timed out"), { name: "AbortError", code: "timed out" });
  }
  if (isConstraintMessage(message)) {
    return Object.assign(new Error(message), { code: "SQLITE_CONSTRAINT", statusCode });
  }
  return Object.assign(new Error(message || "D1 query failed"), { code: error?.code ?? "D1Error", statusCode });
}

/** Wraps Cloudflare Workers' native D1 binding (`env.DESK_DB`). */
export function workerD1Client(db) {
  return {
    async query(sql, params = []) {
      try {
        const res = await db.prepare(sql).bind(...params).all();
        return { rows: res.results ?? [], changes: Number(res.meta?.changes ?? 0) };
      } catch (error) {
        throw classifyError(error);
      }
    },
    async batch(statements) {
      try {
        const prepared = statements.map(({ sql, params = [] }) => db.prepare(sql).bind(...params));
        const results = await db.batch(prepared);
        return results.map((res) => ({ rows: res.results ?? [], changes: Number(res.meta?.changes ?? 0) }));
      } catch (error) {
        throw classifyError(error);
      }
    },
  };
}

/**
 * Calls Cloudflare's D1 HTTP query API from Node (e.g. inside a Cloudflare Container).
 * Multi-statement batches are sent sequentially or as one atomic batch endpoint call.
 */
export function httpD1Client({ accountId, databaseId, apiToken, endpoint, timeoutMs = DEFAULT_TIMEOUT_MS, fetch = globalThis.fetch }) {
  const base = endpoint
    ? endpoint.replace(/\/+$/, "")
    : `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

  async function post(payload) {
    let response;
    try {
      response = await fetch(base, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw classifyError(error);
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.success === false) {
      const detail = body.errors?.[0]?.message || `HTTP ${response.status}`;
      throw classifyError(new Error(detail), response.status);
    }
    const results = Array.isArray(body.result) ? body.result : [body.result];
    return results.map((entry) => ({
      rows: Array.isArray(entry?.results) ? entry.results : [],
      changes: Number(entry?.meta?.changes ?? 0),
    }));
  }

  return {
    async query(sql, params = []) {
      const [first] = await post({ sql, params });
      return first ?? { rows: [], changes: 0 };
    },
    async batch(statements) {
      if (statements.length === 0) return [];
      const payload = statements.length === 1
        ? { sql: statements[0].sql, params: statements[0].params ?? [] }
        : { batch: statements.map(({ sql, params = [] }) => ({ sql, params })) };
      return post(payload);
    },
  };
}

function returnsRows(sql) {
  const normalized = sql.trim().toLowerCase();
  return normalized.startsWith("select") || /\breturning\b/.test(normalized);
}

/** Wraps Node 22's `node:sqlite` `DatabaseSync` so unit tests run against real SQLite. */
export function sqliteD1Client(db) {
  function runOne(sql, params = []) {
    try {
      const stmt = db.prepare(sql);
      if (returnsRows(sql)) {
        const rows = stmt.all(...params);
        return { rows, changes: rows.length };
      }
      const info = stmt.run(...params);
      return { rows: [], changes: Number(info.changes ?? 0) };
    } catch (error) {
      throw classifyError(error);
    }
  }

  return {
    async query(sql, params = []) {
      return runOne(sql, params);
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = statements.map(({ sql, params = [] }) => runOne(sql, params));
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
