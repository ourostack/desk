// Git keeps a folder's entire list of names in every version. Split it at entry boundaries
// chosen by the entries themselves, so inserting a name changes only the piece around it.
import { Buffer } from "node:buffer";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { sha1 } from "./pack.js";

// Leave small listings loose, and bound the work and memory for any one imported tree.
export const MIN_LOOSE = 512;
const SMALL = 800;
const LARGE = 2_000_000;

export function sharedTrees(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS pieces (id INTEGER PRIMARY KEY, sum INTEGER NOT NULL, data BLOB NOT NULL)");
  sql.exec("CREATE INDEX IF NOT EXISTS pieces_sum ON pieces (sum)");

  function piece(bytes) {
    const data = deflateSync(bytes, { level: 1 });
    const sum = crc32(data);
    const found = sql.exec("SELECT id FROM pieces WHERE sum = ? AND data = ?", sum, data).toArray()[0];
    if (found) return found.id;
    sql.exec("INSERT INTO pieces (sum, data) VALUES (?, ?)", sum, data);
    return sql.exec("SELECT last_insert_rowid() AS id").one().id;
  }

  function split(bytes) {
    if (bytes.byteLength < SMALL || bytes.byteLength > LARGE) return null;
    const ids = [];
    // Even a folder of forty notes can have thousands of versions. Leave several
    // pieces in short listings so changing one entry needn't copy the rest.
    const longest = bytes.byteLength < 4000 ? 512 : 16_000;
    let start = 0;
    // mode, space, name, NUL, twenty-byte object name. About one in sixteen ends a piece.
    for (let at = 0; at < bytes.byteLength; ) {
      const end = bytes.indexOf(0, at);
      if (end < 0 || end + 21 > bytes.byteLength) throw new Error("A folder listing is cut off");
      at = end + 21;
      if (at - start >= 256 && (!(bytes[at - 1] & 15) || at - start >= longest)) {
        ids.push(piece(bytes.subarray(start, at)));
        start = at;
      }
    }
    if (start < bytes.byteLength) ids.push(piece(bytes.subarray(start)));
    return JSON.stringify(ids);
  }

  function open(ids) {
    const parts = [];
    let size = 0;
    for (const { data } of sql.exec("SELECT pieces.data FROM json_each(?) AS part LEFT JOIN pieces ON pieces.id = part.value ORDER BY part.key", ids)) {
      if (!data) throw Object.assign(new Error("A piece of a folder is missing"), { code: "NotFoundError" });
      const bytes = inflateSync(data, { chunkSize: 2048, maxOutputLength: LARGE - size });
      parts.push(bytes);
      size += bytes.byteLength;
    }
    return Buffer.concat([Buffer.from(`tree ${size}\0`), ...parts]);
  }

  function checked(path, bytes) {
    const oid = path.split("/").slice(-2).join("");
    if (sha1(bytes) !== oid) throw new Error(`The folder ${oid} is damaged`);
    return bytes;
  }

  return {
    split, open,
    loose: (path, ids) => deflateSync(checked(path, open(ids))),
    // An old desk has the same loose objects as a clone. Only replace a verified tree.
    compact(path, data, legacy = false) {
      if (data.byteLength < MIN_LOOSE || data.byteLength > LARGE) return null;
      let bytes;
      try {
        bytes = inflateSync(data, { maxOutputLength: LARGE });
      } catch (error) {
        if (error.code === "ERR_BUFFER_TOO_LARGE") return null;
        // A loose object left by an interrupted write may not even be in the
        // history. Leave it untouched; a read that needs it still has to fail.
        if (legacy && (error.code === "Z_BUF_ERROR" || error.code === "Z_DATA_ERROR")) {
          console.error(error);
          return null;
        }
        throw error;
      }
      if (bytes.toString("latin1", 0, 5) !== "tree ") return null;
      checked(path, bytes);
      return split(bytes.subarray(bytes.indexOf(0) + 1));
    },
    prune() {
      sql.exec("DELETE FROM pieces WHERE id NOT IN (SELECT part.value FROM files, json_each(files.data) AS part WHERE typeof(files.data) = 'text')");
    },
  };
}
