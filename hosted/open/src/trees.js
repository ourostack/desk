// Git keeps a folder's entire list of names in every version. Split it at entry boundaries
// chosen by the entries themselves, so inserting a name changes only the piece around it.
import { Buffer } from "node:buffer";
import { deflateSync, inflateSync } from "node:zlib";
import { sha1 } from "./pack.js";

// Leave small listings loose, and bound the work and memory for any one imported tree.
export const MIN_LOOSE = 256;
const SMALL = 320;
const LARGE = 2_000_000;

export function sharedTrees(sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS pieces (id INTEGER PRIMARY KEY, data BLOB NOT NULL)");

  // A download of a lost piece must put it back under the same name for every
  // listing, including a save GitHub hasn't got yet. Use 52 bits (exact in JS)
  // for the lookup, but only share identical bytes.
  function piece(data) {
    let id = parseInt(sha1(data).slice(0, 13), 16);
    for (;;) {
      const found = sql.exec("SELECT data = ? AS same FROM pieces WHERE id = ?", data, id).toArray()[0];
      if (!found) {
        sql.exec("INSERT INTO pieces VALUES (?, ?)", id, data);
        return id;
      }
      if (found.same) return id;
      id += 1;
    }
  }

  function split(bytes) {
    if (bytes.byteLength < SMALL || bytes.byteLength > LARGE) return null;
    // Share runs of piece names too: copying a long list of those on every
    // save would fill the desk again, especially with long UTF-8 filenames.
    const runs = [];
    let ids = [];
    const short = bytes.byteLength < 4000;
    let start = 0;
    // mode, space, name, NUL, twenty-byte object name. Long entries break more often.
    for (let at = 0; at < bytes.byteLength; ) {
      const end = bytes.indexOf(0, at);
      if (end < 0 || end + 21 > bytes.byteLength) throw new Error("A folder listing is cut off");
      const mask = end + 21 - at > 80 ? 3 : 7;
      at = end + 21;
      const last = bytes[at - 1];
      if (at !== bytes.byteLength && (short ? at - start < 110 : at - start < 16_000 && (last & mask))) continue;
      ids.push(piece(bytes.subarray(start, at)));
      start = at;
      if (at === bytes.byteLength || (!short && !(last & 127)) || ids.length >= 128) {
        runs.push(piece(JSON.stringify(ids)));
        ids = [];
      }
    }
    return JSON.stringify(runs);
  }

  function open(ids) {
    const parts = [];
    let size = 0;
    for (const { data } of sql.exec(`SELECT pieces.data FROM json_each(?) AS list
      LEFT JOIN pieces AS run ON run.id = list.value LEFT JOIN json_each(run.data) AS part
      LEFT JOIN pieces ON pieces.id = part.value ORDER BY list.key, part.key`, ids)) {
      if (!data) throw Object.assign(new Error("A piece of a folder is missing"), { code: "NotFoundError" });
      parts.push(Buffer.from(data));
      size += data.byteLength;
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
      sql.exec("DELETE FROM pieces WHERE typeof(data) = 'text' AND id NOT IN (SELECT part.value FROM files, json_each(files.data) AS part WHERE typeof(files.data) = 'text')");
      sql.exec("DELETE FROM pieces WHERE typeof(data) = 'blob' AND id NOT IN (SELECT part.value FROM pieces, json_each(pieces.data) AS part WHERE typeof(pieces.data) = 'text')");
    },
  };
}
