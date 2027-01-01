// The part of Node's fs that isomorphic-git uses, kept in a Durable Object's own database. A file is stored in small parts: finding any
// row reads the whole of each one it is compared with, so parts of 1 MB made every lookup beside them slow (measured 2026-12-25).
const PART = 32_000;
const fail = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });

export function sqlFiles(storage, expand) {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS files (path TEXT NOT NULL, part INTEGER NOT NULL, folder TEXT NOT NULL, data BLOB, PRIMARY KEY (path, part)) WITHOUT ROWID");
  sql.exec("CREATE INDEX IF NOT EXISTS files_folder ON files (folder, path) WHERE part = 0");
  const remove = (path) => sql.exec("DELETE FROM files WHERE path = ?", path);
  // `data` is null for a folder.
  const put = (path, data) => {
    const folder = path.slice(0, path.lastIndexOf("/")) || "/";
    // A shared tree is one row of text (its list of pieces). Replace the first part
    // before retiring any others, so even a stopped conversion leaves it readable.
    if (typeof data === "string") {
      sql.exec("INSERT OR REPLACE INTO files VALUES (?, 0, ?, ?)", path, folder, data);
      sql.exec("DELETE FROM files WHERE path = ? AND part > 0", path);
      return;
    }
    remove(path);
    for (let part = 0; part === 0 || part * PART < data.byteLength; part += 1) {
      sql.exec("INSERT INTO files VALUES (?, ?, ?, ?)", path, part, folder, data && data.slice(part * PART, (part + 1) * PART));
      if (!data) return;
    }
  };
  const read = (path, raw = false) => {
    let bytes;
    let at = 0;
    for (const { data, size } of sql.exec("SELECT data, (SELECT sum(length(data)) FROM files WHERE path = ?1) AS size FROM files WHERE path = ?1 ORDER BY part", path)) {
      if (data === null) throw fail("EISDIR", path);
      if (typeof data === "string") return raw ? data : expand(path, data);
      bytes ??= new Uint8Array(size);
      bytes.set(new Uint8Array(data), at);
      at += data.byteLength;
    }
    if (!bytes) throw fail("ENOENT", path);
    return bytes;
  };
  const stat = async (path) => {
    // isomorphic-git asks for no path, twice for every call, only to see whether a promise comes back.
    if (!path) return null;
    const { size, parts } = sql.exec("SELECT sum(length(data)) AS size, count(*) AS parts FROM files WHERE path = ?", path).one();
    if (!parts) throw fail("ENOENT", path);
    const isFile = size !== null;
    return { mode: isFile ? 0o100644 : 0o40000, size: size ?? 0, mtimeMs: 0, ctimeMs: 0, ino: 0, uid: 0, gid: 0, dev: 0, isFile: () => isFile, isDirectory: () => !isFile, isSymbolicLink: () => false };
  };
  // Each of these reads or replaces a file with no `await` in the middle. A search reads while a save writes, and no lock keeps them apart (no-lock.js).
  return {
    read, put,
    /** Writes at once, for use in a transaction. */
    writeText: (path, text) => put(path, new TextEncoder().encode(text)),
    promises: {
      stat,
      lstat: stat,
      async readFile(path, options) {
        if (!path) return null;
        const bytes = read(path, options?.raw);
        return options === "utf8" || options?.encoding === "utf8" ? new TextDecoder().decode(bytes) : bytes;
      },
      async writeFile(path, data) {
        // Keep the old ref or object on failure, and never let Git retry with half an object.
        storage.transactionSync(() => put(path, typeof data === "string" ? new TextEncoder().encode(data) : data));
      },
      async mkdir(path) {
        if (sql.exec("SELECT 1 FROM files WHERE path = ? LIMIT 1", path).toArray().length) throw fail("EEXIST", path);
        put(path, null);
      },
      async readdir(path) {
        return sql.exec("SELECT path FROM files WHERE folder = ? AND part = 0", path).toArray().map((file) => file.path.slice(file.path.lastIndexOf("/") + 1));
      },
      async unlink(path) { remove(path); },
      async rmdir(path) { remove(path); },
      async rename(from, to) {
        remove(to);
        sql.exec("UPDATE files SET path = ?, folder = ? WHERE path = ?", to, to.slice(0, to.lastIndexOf("/")) || "/", from);
      },
      async readlink(path) { throw fail("EINVAL", path); },
      async symlink(_target, path) { throw fail("EPERM", path); },
      async chmod() {},
    },
  };
}
